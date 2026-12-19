from __future__ import annotations

import os
import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from collections import OrderedDict
from pathlib import Path
import sys

BASE_DIR = Path(__file__).resolve().parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

import cv2
import numpy as np
from flask import Flask, session

from backend.api import register_routes
from backend.alarm_photos import AlarmPhotos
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
        )
    builder = CommandBuilder()
    security = SecurityManager(store, logger=hub.add_log)
    device = DeviceLink(
        config["esp32_url"],
        config["serial_port"],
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
    photos = services["photos"] = AlarmPhotos()
    notify_worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="smartlamp-notify")
    hub_close = hub.close

    def close_all() -> None:
        try:
            hub_close()
        finally:
            notify_worker.shutdown(wait=False)

    hub.close = close_all

    def send_lamp_updates(updates: dict, *, queued=False):
        commands = {
            "power": builder.build_power, "brightness": builder.build_brightness,
            "cct": builder.build_cct, "mode": builder.build_mode, "target_lux": builder.build_target_lux,
        }
        # BRIGHT forces MANUAL; apply the requested mode afterward.
        # Set explicit CCT/target overrides after MODE loads its presets.
        fields = ("power", "brightness", "mode", "cct", "target_lux")
        target = device.target()
        frames = [commands[k](updates[k]) for k in fields if k in updates]
        if queued:
            if target.transport == 'demo':
                hub.update_lamp(updates)
                return {'status': 'simulated'}
            for frame in frames:
                device.enqueue_command(frame, target=target)
            return {'status': 'queued'}
        result = device.execute(frames, target)
        if result['status'] == 'simulated':
            hub.update_lamp(updates)
        return result

    def save_snapshot(uploaded_image=None, *, allow_demo=True, publish=True) -> str | None:
        camera = services["camera"]
        jpeg = camera.frame_jpeg() if camera and camera.camera_ready else None
        if uploaded_image is not None:
            image = uploaded_image
        elif jpeg is None and not allow_demo:
            return None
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
        if publish:
            hub.update_security(last_snapshot_url=url)
        return url

    def submit_notification(title: str, content: str, pending: dict, capture=None) -> None:
        owner = hub.active_device_id
        hub.update_security(device_id=owner, last_notification=pending.copy())
        def deliver():
            message = content
            if capture is not None:
                url = capture.notification_url()
                message = content.rsplit('\n截图：', 1)[0] + '\n截图：' + (url or '无现场图片')
            return security.dispatch_notification(title, message)

        future = notify_worker.submit(deliver)

        def completed(task):
            error = task.exception()
            if error is not None:
                hub.add_log(f"Background alarm notification failed: {type(error).__name__}", "ERROR")
                result = dict(pending, mode="failed", message=type(error).__name__)
                security.last_notification = result
            else:
                result = task.result()
            hub.update_security(device_id=owner, last_notification=result)

        future.add_done_callback(completed)

    def trigger_alarm(reason: str, *, queued: bool = False, client_event=None) -> dict:
        target = device.target()
        frame = builder.build_alarm(True)
        if target.transport == 'demo':
            simulator.set_alarm(True)
            hub.apply_telemetry(simulator.telemetry())
        if queued:
            device.enqueue_command(frame, target=target)
        snapshot, capture = None, None
        if client_event is not None:
            client_event['event_id'], capture = photos.issue((session['client'], target.device_id))
        hub.update_security(intrusion_state='alarm', last_snapshot_url=None)
        if client_event is None:
            try:
                camera = services['camera']
                demo = target.transport == 'demo' and not queued and not (camera and camera.camera_ready)
                url = save_snapshot(allow_demo=demo)
                if not demo:
                    snapshot = url
            except (OSError, ValueError, cv2.error) as exc:
                hub.add_log(f'Alarm capture failed: {exc}', 'ERROR')
        alert = security.trigger_alert(reason, snapshot_url=snapshot,
                                       submit=lambda *args: submit_notification(*args, capture=capture))
        if queued:
            alert['result'] = {'status': 'queued'}
        else:
            alert['result'] = device.execute([frame], target)
        return alert

    def dispatch_gesture(gesture: str, *, queued=False, simulation=None, client_event=None) -> str:
        view = simulation or hub
        state = view.get_snapshot()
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
            if simulation:
                simulation.simulator.set_alarm(True)
                simulation.update_security(intrusion_state='alarm')
                simulation.add_log('仿真：触发紧急报警（不推送）')
                return '触发紧急报警'
            outcome = trigger_alarm("长持握拳 SOS", queued=queued or client_event is not None, client_event=client_event)['result']
            if outcome['status'] not in ('confirmed','queued','simulated'):
                return '已触发求助，声光报警未确认'
            if outcome['status'] == 'queued':
                hub.add_log(f'Gesture {gesture} -> 已提交求助，声光报警待确认')
                return '已提交求助，声光报警待确认'
            hub.update_vision(last_action="触发紧急报警")
            hub.add_log(f"Gesture {gesture} -> 触发紧急报警")
            return "触发紧急报警"
        else:
            hub.add_log(f"Unsupported gesture mapping: {action}", "WARN")
            return "未配置手势动作"
        if simulation:
            simulation.update_lamp(updates)
            return label
        result = send_lamp_updates(updates, queued=queued)
        if result['status'] == 'queued':
            label = '已提交：' + label
        elif result['status'] not in ('confirmed', 'simulated'):
            label = '执行未确认：' + label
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
            if device.target().transport == 'demo':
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

    demo_gestures = GestureStateMachine(dropout_tolerance_seconds=0, max_frame_gap=None)

    sandbox = SmartLampHub(store, PidSimulator())

    def simulation_view():
        # Only the local standalone demo may share its simulated state. A live
        # client's preview never writes to the device-facing hub.
        if not hub.cloud_gateway and hub.active_device_id == 'lamp-main' and device.target().transport == 'demo':
            return hub
        config = hub.get_snapshot()['vision']
        sandbox.update_vision(interaction_mode=config['interaction_mode'], mapping=config['mapping'])
        return sandbox

    def observe(payload, machine, now):
        gesture = payload.get("gesture")
        active = payload.get("active")
        if (not isinstance(active, bool) or
                ((not isinstance(gesture, str) or gesture not in GESTURES) and not (gesture is None and not active))):
            raise ValueError("gesture event requires a valid gesture and boolean active")
        brightness = payload.get("brightness")
        if gesture == "pinch_dim" and active:
            if isinstance(brightness, bool) or not isinstance(brightness, int) or not 5 <= brightness <= 100:
                raise ValueError("brightness must be an integer from 5 to 100")
        return machine.update(gesture if active else None, brightness=brightness, now=now)

    def dispatch_update(update, simulation=None):
        view = simulation or hub
        view.update_vision(detected_gesture=update.gesture, gesture_progress=update.progress)
        gesture_mode_active = view.get_snapshot()["vision"]["interaction_mode"] == "gesture"
        action_label = None
        ignored_by_mode = False
        extra = {}
        if update.triggered:
            view.update_vision(last_triggered_gesture=update.triggered)
            action_label = dispatch_gesture(update.triggered, simulation=simulation, client_event=extra)
            ignored_by_mode = not gesture_mode_active
            view.update_vision(last_action=action_label)
        if update.brightness is not None:
            if gesture_mode_active:
                if simulation:
                    simulation.update_lamp({'brightness':update.brightness, 'mode':'MANUAL'})
                    outcome = {'status':'simulated'}
                else:
                    outcome = send_lamp_updates({'brightness':update.brightness})
                action_label = (f"捏合调光 {update.brightness}%" if outcome['status'] in ('confirmed','simulated')
                                else '调光执行未确认')
                view.update_vision(last_action=action_label)
            else:
                ignored_by_mode = True
                action_label = "手势模式未启用"
        return {
            **extra,
            "gesture": update.gesture,
            "gesture_progress": update.progress,
            "triggered": update.triggered,
            "action": action_label,
            "ignored_by_mode": ignored_by_mode,
        }

    def handle_simulated_gesture(payload, simulation):
        with client_lock:
            update = observe(payload, demo_gestures, None)
        return dispatch_update(update, simulation)

    client_lock = threading.Lock()
    clients = OrderedDict()

    def handle_client_gesture(payload):
        source, frame = payload.get('source_id'), payload.get('frame_id')
        if 'source_id' in payload or 'frame_id' in payload:
            if (not isinstance(source, str) or not 1 <= len(source) <= 64
                    or type(frame) is not int or frame < 0):
                raise ValueError('source_id and nonnegative integer frame_id required together')
        with client_lock:
            now = time.monotonic()
            key = session['client']
            context = (source, hub.gesture_context())
            previous, last, seen, machine = clients.pop(key, (None, None, None, None))
            if previous != context:
                machine, seen = GestureStateMachine(), None
            elif now - last > 0.30 or now < last:
                machine.reset()
            if payload.get('camera_ready') is False or (seen is not None and frame <= seen):
                machine.reset()
                payload = dict(payload, gesture=None, active=False)
            clients[key] = (context, now, frame if seen is None else max(seen, frame), machine)
            if len(clients) > 256:
                clients.popitem(last=False)
            update = observe(payload, machine, now)
        # No hardware ACK waits under the client observation lock.
        return dispatch_update(update)

    services["handle_client_gesture"] = handle_client_gesture
    services["send_lamp_updates"] = send_lamp_updates
    services["save_snapshot"] = save_snapshot
    services["trigger_alarm"] = trigger_alarm
    services["handle_simulated_gesture"] = handle_simulated_gesture
    services["simulation_view"] = simulation_view
    register_routes(flask_app, services)
    flask_app.extensions["smartlamp"] = services
    return flask_app


def main():
    app = create_app()
    app.extensions["smartlamp"]["hub"].start()
    app.run(host=os.getenv("SMARTLAMP_HOST", "127.0.0.1"), port=int(os.getenv("SMARTLAMP_PORT", "5000")), debug=False, use_reloader=False, threaded=True)


if __name__ == "__main__":
    main()
