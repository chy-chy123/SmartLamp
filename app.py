from __future__ import annotations

import os
import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sys

BASE_DIR = Path(__file__).resolve().parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

import cv2
import numpy as np
from flask import Flask

from backend.api import register_routes
from backend.cloud_gateway import CloudDeviceGateway
from backend.device_registry import DeviceRegistry
from backend.config_store import ConfigStore
from backend.device_link import DeviceLink
from backend.gesture_engine import CameraVisionWorker, GestureStateMachine, GESTURES
from backend.pid_sim import PidSimulator
from backend.protocol import CommandBuilder
from backend.security import SecurityManager
from backend.state import SmartLampHub


def create_app(enable_camera=None, *, cloud_tcp_port=None, devices_path=None):
    flask_app = Flask(__name__)
    store = ConfigStore()
    config = store.load()
    simulator = PidSimulator()
    hub = SmartLampHub(store, simulator)
    password = os.getenv("SMARTLAMP_ACCESS_PASSWORD", "")
    flask_app.config.update(SECRET_KEY=os.getenv("SMARTLAMP_SECRET_KEY") or secrets.token_hex(32),
                            SESSION_COOKIE_HTTPONLY=True, SESSION_COOKIE_SAMESITE="Lax")
    hub.auth_required = bool(password)
    hub.registry = DeviceRegistry(devices_path)
    ids = [row["id"] for row in hub.registry.list_public(None, {})]
    if "lamp-main" not in ids:
        hub.active_device_id = ids[0]
    if cloud_tcp_port is None:
        env_port = int(os.getenv("SMARTLAMP_CLOUD_TCP_PORT") or 0)
        cloud_tcp_port = env_port if env_port > 0 else None
    if cloud_tcp_port is not None:
        if type(cloud_tcp_port) is not int or not 0 <= cloud_tcp_port <= 65535:
            raise ValueError("Invalid cloud TCP port")
        hub.cloud_gateway = CloudDeviceGateway(
            hub.registry, port=cloud_tcp_port, ack_timeout=float(os.getenv("SMARTLAMP_ACK_TIMEOUT") or 1.5),
            on_telemetry=hub.apply_cloud_telemetry,
        )
    builder = CommandBuilder()
    security = SecurityManager(store, logger=hub.add_log)
    device = DeviceLink(
        config["esp32_url"],
        config["serial_port"],
        on_telemetry=hub.apply_local_telemetry,
        cloud_gateway=hub.cloud_gateway,
        active_device_id=lambda: hub.active_device_id,
        on_ack=lambda ack: hub.update_links(mcu_last_ack=ack),
        logger=hub.add_log,
    )
    services = {
        "store": store,
        "simulator": simulator,
        "hub": hub,
        "builder": builder,
        "security": security,
        "device": device,
        "camera": None,
        "password": password,
    }
    hub.attach_device_link(device)
    hub.attach_security(security)
    notify_worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="smartlamp-notify")
    hub_close = hub.close

    def close_all() -> None:
        try:
            hub_close()
        finally:
            notify_worker.shutdown(wait=False)

    hub.close = close_all

    def send_lamp_updates(updates: dict, *, queued=False) -> None:
        commands = {
            "power": builder.build_power, "brightness": builder.build_brightness,
            "cct": builder.build_cct, "mode": builder.build_mode, "target_lux": builder.build_target_lux,
        }
        # BRIGHT forces MANUAL; apply the requested mode afterward.
        # Set explicit CCT/target overrides after MODE loads its presets.
        fields = ("power", "brightness", "mode", "cct", "target_lux")
        send = device.enqueue_command if queued else device.send_command
        for field in fields:
            if field in updates:
                send(commands[field](updates[field]))

    def save_snapshot(uploaded_image=None) -> str:
        camera = services["camera"]
        jpeg = camera.frame_jpeg() if camera and camera.camera_ready else None
        if uploaded_image is not None:
            image = uploaded_image
        elif jpeg is None:
            image = np.zeros((480, 640, 3), dtype=np.uint8)
            cv2.rectangle(image, (0, 0), (639, 479), (37, 42, 52), 2)
            cv2.putText(image, "SmartLamp DEMO SNAPSHOT", (36, 210), cv2.FONT_HERSHEY_SIMPLEX, 0.9, (235, 235, 235), 2)
        else:
            image = cv2.imdecode(np.frombuffer(jpeg, dtype=np.uint8), cv2.IMREAD_COLOR)
            if image is None:
                raise ValueError("Camera returned an invalid JPEG frame")
        lamp = hub.get_snapshot()["lamp"]
        url = security.save_snapshot(image, {"lux": lamp["current_lux"], "cct": lamp["cct"]})
        hub.update_security(last_snapshot_url=url)
        return url

    def submit_notification(title: str, content: str, pending: dict) -> None:
        hub.update_security(last_notification=pending.copy())
        future = notify_worker.submit(security.dispatch_notification, title, content)

        def completed(task):
            error = task.exception()
            if error is not None:
                hub.add_log(f"Background alarm notification failed: {type(error).__name__}", "ERROR")
                result = dict(pending, mode="failed", message=type(error).__name__)
                security.last_notification = result
            else:
                result = task.result()
            hub.update_security(last_notification=result)

        future.add_done_callback(completed)

    def trigger_alarm(reason: str, *, queued: bool = False) -> dict:
        simulator.set_alarm(True)
        frame = builder.build_alarm(True)
        if queued:
            device.enqueue_command(frame)
        else:
            device.send_command(frame)
        if device.snapshot()["demo_mode"]:
            hub.apply_telemetry(simulator.telemetry())
        hub.update_security(intrusion_state="alarm")
        return security.trigger_alert(reason, snapshot_url=save_snapshot(), submit=submit_notification)

    def dispatch_gesture(gesture: str, *, queued=False) -> str:
        state = hub.get_snapshot()
        if state["vision"]["interaction_mode"] != "gesture":
            hub.add_log(f"Ignored {gesture}; gesture interaction is not active.", "WARN")
            return "手势模式未启用"
        action = state["vision"]["mapping"].get(gesture)
        if action == "power_on":
            updates, label = {"power": True}, "开启灯光"
        elif action == "power_off":
            updates, label = {"power": False}, "关闭灯光"
        elif action == "toggle_auto":
            mode = "MANUAL" if state["lamp"]["mode"] == "AUTO" else "AUTO"
            updates, label = {"mode": mode}, "切换恒照度模式"
        elif action == "cycle_cct":
            cct = {3000: 4500, 4500: 6000, 6000: 3000}.get(state["lamp"]["cct"], 3000)
            updates, label = {"cct": cct}, "切换色温"
        elif action == "trigger_alarm":
            trigger_alarm("长持握拳 SOS", queued=queued)
            hub.update_vision(last_action="触发紧急报警")
            hub.add_log(f"Gesture {gesture} -> 触发紧急报警")
            return "触发紧急报警"
        else:
            hub.add_log(f"Unsupported gesture mapping: {action}", "WARN")
            return "未配置手势动作"
        send_lamp_updates(updates, queued=queued)
        hub.update_lamp(updates)
        hub.update_vision(last_action=label)
        hub.add_log(f"Gesture {gesture} -> {label}")
        return label

    def camera_update(**updates) -> None:
        pinch_brightness = updates.pop("pinch_brightness", None)
        hub.update_vision(**updates)
        if pinch_brightness is not None:
            if hub.get_snapshot()["vision"]["interaction_mode"] != "gesture":
                return
            device.enqueue_command(builder.build_brightness(pinch_brightness), coalesce_key="BRIGHT")
            hub.update_lamp({"brightness": pinch_brightness, "mode": "MANUAL"})
            hub.update_vision(last_action=f"捏合调光 {pinch_brightness}%")

    def camera_trigger(gesture: str) -> None:
        hub.update_vision(last_triggered_gesture=gesture, gesture_progress=1.0)
        dispatch_gesture(gesture, queued=True)

    def camera_frame(image, visual_presence: bool) -> None:
        presence = visual_presence or hub.get_snapshot()["lamp"]["presence"]
        previous_state = security.intrusion_state
        intrusion_state = security.detect_motion(image, presence)
        hub.update_security(intrusion_state=intrusion_state)
        if intrusion_state == "intrusion" and previous_state != "intrusion":
            trigger_alarm("布防模式下检测到持续运动", queued=True)

    camera_enabled = os.getenv("SMARTLAMP_DISABLE_CAMERA") != "1" and (enable_camera is None or bool(enable_camera))
    hub.server_mode = "cloud" if hub.cloud_gateway or not camera_enabled else "local"
    if camera_enabled:
        camera = CameraVisionWorker(
            on_update=camera_update,
            on_trigger=camera_trigger,
            on_frame=camera_frame,
            min_confidence=config["min_confidence"],
            logger=hub.add_log,
        )
        services["camera"] = camera
        hub.attach_camera(camera)

    demo_gestures = GestureStateMachine(dropout_tolerance_seconds=0)

    def handle_simulated_gesture(payload: dict, machine=demo_gestures, *, now=None) -> dict:
        gesture = payload.get("gesture")
        active = payload.get("active")
        if (not isinstance(active, bool) or
                ((not isinstance(gesture, str) or gesture not in GESTURES) and not (gesture is None and not active))):
            raise ValueError("gesture event requires a valid gesture and boolean active")
        brightness = payload.get("brightness")
        if gesture == "pinch_dim" and active:
            if isinstance(brightness, bool) or not isinstance(brightness, int) or not 5 <= brightness <= 100:
                raise ValueError("brightness must be an integer from 5 to 100")
        update = machine.update(gesture if active else None, brightness=brightness, now=now)
        hub.update_vision(detected_gesture=update.gesture, gesture_progress=update.progress)
        gesture_mode_active = hub.get_snapshot()["vision"]["interaction_mode"] == "gesture"
        action_label = None
        ignored_by_mode = False
        if update.triggered:
            hub.update_vision(last_triggered_gesture=update.triggered)
            action_label = dispatch_gesture(update.triggered)
            ignored_by_mode = not gesture_mode_active
            hub.update_vision(last_action=action_label)
        if update.brightness is not None:
            if gesture_mode_active:
                device.send_command(builder.build_brightness(update.brightness))
                hub.update_lamp({"brightness": update.brightness, "mode": "MANUAL"})
                action_label = f"捏合调光 {update.brightness}%"
                hub.update_vision(last_action=action_label)
            else:
                ignored_by_mode = True
                action_label = "手势模式未启用"
        return {
            "gesture": update.gesture,
            "gesture_progress": update.progress,
            "triggered": update.triggered,
            "action": action_label,
            "ignored_by_mode": ignored_by_mode,
        }

    client_lock = threading.Lock()
    client_gestures = GestureStateMachine()

    last_client_frame = None
    client_context = None

    def handle_client_gesture(payload):
        nonlocal client_gestures, last_client_frame, client_context
        with client_lock:
            now = time.monotonic()
            context = hub.gesture_context()
            if last_client_frame is None or now - last_client_frame > 0.30 or context != client_context:
                client_gestures = GestureStateMachine()
            result = handle_simulated_gesture(payload, client_gestures, now=now)
            last_client_frame, client_context = now, context
            return result

    services["handle_client_gesture"] = handle_client_gesture
    services["send_lamp_updates"] = send_lamp_updates
    services["save_snapshot"] = save_snapshot
    services["trigger_alarm"] = trigger_alarm
    services["handle_simulated_gesture"] = handle_simulated_gesture
    register_routes(flask_app, services)
    flask_app.extensions["smartlamp"] = services
    return flask_app


def main():
    app = create_app()
    app.extensions["smartlamp"]["hub"].start()
    app.run(host=os.getenv("SMARTLAMP_HOST", "127.0.0.1"), port=int(os.getenv("SMARTLAMP_PORT", "5000")), debug=False, use_reloader=False, threaded=True)


if __name__ == "__main__":
    main()
