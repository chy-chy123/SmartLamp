from __future__ import annotations

import json
import os
import threading
import time

from flask import Response, jsonify, render_template, request, session


from .cloud_api import decode_snapshot, register_cloud_routes


LAMP_FIELDS = {"power", "brightness", "cct", "mode", "target_lux"}
LAMP_MODES = {"MANUAL", "AUTO", "FOCUS", "NIGHT"}


def _json_object() -> dict:
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        raise ValueError("Request body must be a JSON object")
    return payload


def _bounded_int(value, name: str, low: int, high: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise ValueError(f"{name} must be an integer from {low} to {high}")
    return value


def register_routes(flask_app, services: dict) -> None:
    hub = services["hub"]
    store = services["store"]
    builder = services["builder"]
    device = services["device"]
    security = services["security"]
    simulator = services["simulator"]
    camera = services["camera"]
    register_cloud_routes(flask_app, services, _json_object)

    @flask_app.errorhandler(ValueError)
    def bad_request(error):
        return jsonify({"ok": False, "error": str(error)}), 400

    @flask_app.get("/")
    def index():
        return render_template("index.html")

    @flask_app.get("/api/state")
    def api_state():
        return jsonify(hub.get_snapshot(enhanced=request.args.get('v') == '2'))

    max_sse_clients = int(os.getenv("SMARTLAMP_MAX_SSE_CLIENTS") or 8)
    streams = set()
    streams_lock = threading.Lock()

    @flask_app.get("/api/stream")
    def api_stream():
        selected = hub.active_device_id
        enhanced = request.args.get('v') == '2'
        slot = object()
        with streams_lock:
            if len(streams) >= max_sse_clients:
                return jsonify(ok=False, error="SSE 连接数已达上限，请降级轮询"), 429
            streams.add(slot)

        def release():
            with streams_lock:
                streams.discard(slot)

        def events():
            try:
                while not hub._stop.is_set():
                    yield f"data: {json.dumps(hub.get_snapshot(selected, enhanced=enhanced), ensure_ascii=False)}\n\n"
                    if hub._stop.wait(0.25):
                        break
            finally:
                release()

        response = Response(events(), mimetype="text/event-stream",
                            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})
        # HEAD and early disconnects can close an iterator before its first yield.
        response.call_on_close(release)
        return response

    @flask_app.get("/video_feed")
    def video_feed():
        if camera is None or not camera.camera_ready:
            return jsonify({"ok": False, "error": "camera is not ready"}), 503

        def frames():
            while camera.camera_ready:
                jpeg = camera.frame_jpeg()
                if jpeg is None:
                    break
                yield b"--frame\r\nContent-Type: image/jpeg\r\n\r\n" + jpeg + b"\r\n"
                time.sleep(0.03)
        return Response(frames(), mimetype="multipart/x-mixed-replace; boundary=frame")

    def control_response(result, **extra):
        status = result['status']
        ok = status in ('confirmed', 'simulated')
        failures = {'rejected': (502, '设备拒绝了指令'), 'partial': (502, '部分命令确认，详见逐帧结果'),
                    'unknown': (504, '应答超时或连接中断，执行结果未知'), 'not_sent': (503, '目标设备不可用，未发送')}
        if not ok:
            code, extra['error'] = failures[status]
        return jsonify(ok=ok, result=result, state=hub.get_snapshot(enhanced=request.args.get('v') == '2'),
                       **extra), 200 if ok else code

    @flask_app.post("/api/lamp")
    def api_lamp():
        payload = dict(_json_object())
        payload.pop('device_id', None)
        unknown = set(payload) - LAMP_FIELDS
        if unknown or not payload:
            raise ValueError("Provide one or more valid lamp fields")
        updates = dict(payload)
        if "power" in updates and not isinstance(updates["power"], bool):
            raise ValueError("power must be boolean")
        if "brightness" in updates:
            updates["brightness"] = _bounded_int(updates["brightness"], "brightness", 0, 100)
            updates.setdefault("mode", "MANUAL")
        if "cct" in updates:
            updates["cct"] = _bounded_int(updates["cct"], "cct", 2700, 6500)
        if "target_lux" in updates:
            updates["target_lux"] = _bounded_int(updates["target_lux"], "target_lux", 100, 800)
        if "mode" in updates and (not isinstance(updates["mode"], str) or updates["mode"] not in LAMP_MODES):
            raise ValueError("mode must be MANUAL, AUTO, FOCUS, or NIGHT")
        return control_response(services["send_lamp_updates"](updates))

    @flask_app.post("/api/alarm")
    def api_alarm():
        payload = _json_object()
        active = payload.get("active")
        if not isinstance(active, bool):
            raise ValueError("active must be boolean")
        if active:
            result = services["trigger_alarm"](str(payload.get("reason", "手动测试报警")))
        else:
            command = device.execute([builder.build_alarm(False)])
            if command['status'] == 'simulated':
                simulator.set_alarm(False)
            current = hub.get_snapshot()['security']
            if command['status'] in ('confirmed', 'simulated'):
                next_state = 'armed' if current['armed'] else 'idle'
                if hub.active_device_id == hub._default_id:
                    security.intrusion_state = next_state
                hub.update_security(intrusion_state=next_state)
            result = {'result':command, 'cooldown':False, 'notification':current['last_notification']}
        return control_response(result['result'], cooldown=result['cooldown'], notification=result['notification'])

    @flask_app.post("/api/security")
    def api_security():
        payload = _json_object()
        armed = payload.get("armed")
        if not isinstance(armed, bool):
            raise ValueError("armed must be boolean")
        command = device.execute([builder.build_arm(armed)])
        if command['status'] == 'simulated':
            simulator.set_armed(armed)
        if command['status'] in ('confirmed','simulated'):
            if hub.active_device_id == hub._default_id:
                security.arm(armed)
            hub.update_security(armed=armed, intrusion_state='armed' if armed else 'idle')
        return control_response(command)

    def apply_vision_config(payload, config):
        if "interaction_mode" in payload or "mapping" in payload:
            # A hold must not survive a round trip through another mapping/mode.
            services["gesture_sources"].reset()
        if camera and "min_confidence" in payload:
            camera.set_min_confidence(config["min_confidence"])
        result = None
        if payload.get("interaction_mode") == "auto":
            result = services["send_lamp_updates"]({"mode": "AUTO"})
        elif (payload.get("interaction_mode") in {"manual", "gesture"}
              and hub.get_snapshot()["lamp"]["mode"] == "AUTO"):
            result = services["send_lamp_updates"]({"mode": "MANUAL"})
        hub.update_config_view(config)
        if result and result['status'] not in ('confirmed','simulated'):
            return control_response(result)
        return None

    @flask_app.post("/api/vision/config")
    def api_vision_config():
        payload = dict(_json_object())
        payload.pop("device_id", None)  # checked by protect_api, never persisted
        allowed = {"interaction_mode", "min_confidence", "mapping"}
        if not payload or set(payload) - allowed:
            raise ValueError("Provide valid vision configuration fields")
        config = store.save(payload)
        failure = apply_vision_config(payload, config)
        if failure:
            return failure
        return jsonify({"ok": True, "vision": hub.get_snapshot()["vision"]})

    @flask_app.post("/api/config")
    def api_config():
        payload = dict(_json_object())
        payload.pop("device_id", None)
        allowed = {
            "esp32_url", "serial_port", "alert_cooldown_seconds", "notification_provider",
            "pushplus_token", "serverchan_key", "min_confidence", "interaction_mode", "mapping",
        }
        if set(payload) - allowed:
            raise ValueError("Provide valid config fields")
        if not payload:
            config = store.load()
            hub.update_config_view(config)
            return jsonify({
                "ok": True,
                "config": store.public_view(),
                "vision": {"min_confidence": config["min_confidence"]},
            })
        config = store.save(payload)
        if "esp32_url" in payload or "serial_port" in payload:
            device.configure(payload.get("esp32_url"), payload.get("serial_port"))
        failure = apply_vision_config(payload, config)
        if failure:
            return failure
        return jsonify({
            "ok": True,
            "config": store.public_view(),
            "vision": {"min_confidence": config["min_confidence"]},
        })

    @flask_app.post("/api/snapshot")
    def api_snapshot():
        payload = _json_object()
        if 'event_id' in payload:
            image = decode_snapshot(payload.get('image_base64'))
            url = services['photos'].attach(payload['event_id'], (session['client'], hub.active_device_id),
                                            lambda: services['save_snapshot'](image, publish=False),
                                            lambda url: hub.update_security(last_snapshot_url=url))
            return jsonify(ok=True, url=url)
        if "image_base64" not in payload:
            return jsonify(ok=True, url=services["save_snapshot"]())
        return jsonify(ok=True, url=services["save_snapshot"](decode_snapshot(payload["image_base64"])))

    @flask_app.get("/api/snapshots")
    def api_snapshots():
        return jsonify({"ok": True, "snapshots": security.list_snapshots()})

    @flask_app.post("/api/notification/test")
    def api_notification_test():
        payload = _json_object()
        title = payload.get("title", "SmartLamp 通知测试")
        content = payload.get("content", "这是一条 SmartLamp 报警通知测试。")
        if not isinstance(title, str) or not isinstance(content, str):
            raise ValueError("title and content must be strings")
        result = security.dispatch_notification(title, content)
        hub.update_security(last_notification=result)
        return jsonify({"ok": True, "notification": result})

    @flask_app.post("/api/sim/event")
    def api_sim_event():
        payload = _json_object()
        view = services["simulation_view"]()
        event = payload.get("event")
        if not isinstance(event, str):
            raise ValueError("event must be a string")
        if event in {"dark", "bright", "toggle_presence", "pinch_demo"}:
            brightness = payload.get("brightness")
            if event == "pinch_demo" and brightness is not None:
                brightness = _bounded_int(brightness, "brightness", 5, 100)
            view.simulator.apply_event(event, brightness)
            view.update_lamp({})
            view.add_log(f"Simulation event: {event}")
            return jsonify({"ok": True, "state": view.get_snapshot()})
        if event == "gesture":
            result = services["handle_simulated_gesture"](payload, simulation=view)
            return jsonify({"ok": True, **result, "state": view.get_snapshot()})
        raise ValueError("Unsupported simulation event")
