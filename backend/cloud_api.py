import base64
import binascii
import hmac
import math
import secrets
import os
from pathlib import Path

import cv2
import numpy as np
from flask import g, Response, abort, jsonify, request, session, send_from_directory

LIMIT = 2 * 1024 * 1024
HARDWARE = Path(__file__).resolve().parents[1] / "hardware"


def decode_snapshot(value):
    if not isinstance(value, str):
        raise ValueError("image_base64 must be a string")
    if value.startswith("data:"):
        prefix, _, value = value.partition(",")
        if not prefix.startswith("data:" + "image/") or not prefix.endswith(";base64"):
            raise ValueError("Invalid image data URL")
    if not value or len(value) > 4 * ((LIMIT + 2) // 3):
        raise ValueError("Image exceeds 2 MB or is empty")
    try:
        data = base64.b64decode(value, validate=True)
        if not data or len(data) > LIMIT:
            raise ValueError("Image exceeds 2 MB or is empty")
        image = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_COLOR)
    except (binascii.Error, cv2.error) as exc:
        raise ValueError("Invalid image") from exc
    if image is None:
        raise ValueError("Invalid image")
    return image


def register_cloud_routes(app, services, json_object):
    hub, password = services["hub"], services["password"]
    registry, gateway = hub.registry, hub.cloud_gateway

    def matches(value):
        return isinstance(value, str) and hmac.compare_digest(value.encode("utf-8"), password.encode("utf-8"))

    def authenticated():
        return not password or session.get("authenticated") is True or matches(request.headers.get("X-SmartLamp-Password"))

    @app.before_request
    def protect_api():
        protected = request.path.startswith("/api/") or request.path == "/video_feed"
        if protected and request.endpoint not in {"auth_status", "auth_login", "auth_logout"}:
            if not authenticated():
                return jsonify(ok=False, error="authentication required"), 401

            if 'client' not in session:
                session['client'] = secrets.token_hex(16)
            g.lamp_id = session.setdefault('lamp_id', hub.active_device_id)
            device_ids = {row['id'] for row in registry.list_public(None, {})}
            if g.lamp_id not in device_ids:
                if request.method == 'POST' and request.endpoint != 'select_device':
                    return missing()
                g.lamp_id = hub._default_id
            if request.endpoint in {'api_state', 'api_stream', 'api_lamp', 'api_security',
                                    'api_alarm', 'client_gesture', 'api_snapshot', 'api_vision_config', 'api_config'}:
                payload = request.get_json(silent=True) if request.is_json else None
                ids = request.args.getlist('device_id')
                if isinstance(payload, dict) and 'device_id' in payload:
                    ids.append(payload['device_id'])
                # Both config routes can issue MODE, even though they look like
                # settings. Reject before persistence, link reconfiguration or I/O.
                writing_config = (request.endpoint in {'api_config', 'api_vision_config'}
                                  and isinstance(payload, dict) and bool(payload))
                require_target = writing_config and (gateway is not None or len(device_ids) > 1)
                if (require_target and not ids) or any(value != g.lamp_id for value in ids):
                    return jsonify(ok=False, error='device selection mismatch', state=hub.get_snapshot()), 409
            if request.endpoint in {'api_lamp','api_alarm','api_security','client_gesture',
                                    'api_config','api_vision_config'}:
                g.target = services['device'].bind(g.lamp_id)

    @app.get("/api/auth/status")
    def auth_status():
        return jsonify(ok=True, auth_required=bool(password), authenticated=authenticated())

    @app.post("/api/auth/login")
    def auth_login():
        if password and not matches(json_object().get("password")):
            return jsonify(ok=False, error="invalid password"), 401
        services["gesture_sources"].forget(session.get("client"))
        session.clear()
        if password:
            session["authenticated"] = True
        return jsonify(ok=True)

    @app.post("/api/auth/logout")
    def auth_logout():
        services["gesture_sources"].forget(session.get("client"))
        session.clear()
        return jsonify(ok=True)

    def missing():
        return jsonify(ok=False, error="device not found"), 404

    def device_view(device_id):
        device = next((row for row in hub.get_snapshot()["devices"] if row["id"] == device_id), None)
        if device is None:
            abort(app.make_response(missing()))
        return device

    def issued(device, token, status=200):
        response = jsonify(ok=True, device=device_view(device["id"]), token=token,
                           esp32_config_snippet=registry.build_esp32_config_snippet(
                               device["id"], token, os.getenv("SMARTLAMP_PUBLIC_HOST", ""),
                               (gateway.bound_port or gateway.port) if gateway else 9000))
        response.headers["Cache-Control"] = "no-store"
        return response, status

    @app.get("/api/devices")
    def devices():
        state = hub.get_snapshot()
        return jsonify(ok=True, active_device_id=state["active_device_id"], devices=state["devices"])

    @app.post("/api/devices")
    def create_device():
        data = json_object()
        if set(data) - {"name", "type", "id", "model_preset"}:
            raise ValueError("Invalid device fields")
        device, token = registry.create_device(data.get("name"), data.get("type", "smartlamp"),
                                               data.get("id"), data.get("model_preset", "pcb_compact"))
        return issued(device, token, 201)

    @app.patch("/api/devices/<device_id>")
    def update_device(device_id):
        data = json_object()
        if not data or set(data) - {"name", "model_preset"} or None in data.values():
            raise ValueError("Invalid device metadata")
        try:
            registry.update_device(device_id, **data)
        except KeyError:
            return missing()
        return jsonify(ok=True, device=device_view(device_id))

    @app.delete("/api/devices/<device_id>")
    def delete_device(device_id):
        try:
            hub.delete_device(device_id)
        except KeyError:
            return missing()
        services["gesture_sources"].remove_device(device_id)
        if gateway:
            gateway.disconnect_device(device_id)
        if session.get('lamp_id') == device_id:
            session['lamp_id'] = hub.active_device_id
        return jsonify(ok=True, active_device_id=hub.active_device_id)

    @app.post("/api/devices/<device_id>/select")
    def select_device(device_id):
        try:
            hub.select_device(device_id)
            if session.get("lamp_id") != device_id:
                services["gesture_sources"].reset(session["client"])
            session["lamp_id"] = device_id
        except KeyError:
            return missing()
        return jsonify(ok=True, active_device_id=device_id, state=hub.get_snapshot())

    @app.post("/api/devices/<device_id>/token/rotate")
    def rotate_device(device_id):
        try:
            device, token = registry.rotate_token(device_id)
        except KeyError:
            return missing()
        if gateway:
            gateway.disconnect_device(device_id)
        return issued(device, token)

    @app.post("/api/vision/client_gesture")
    def client_gesture():
        data = json_object()
        updates = {}
        for key, upper in (("confidence", 1), ("fps", 1000)):
            if key in data:
                value = data[key]
                if type(value) not in (int, float) or not 0 <= value <= upper or not math.isfinite(value):
                    raise ValueError(f"Invalid {key}")
                updates[key] = value
        if "camera_ready" in data:
            if type(data["camera_ready"]) is not bool:
                raise ValueError("camera_ready must be boolean")
            updates["camera_ready"] = data["camera_ready"]
        result = services["handle_client_gesture"](data, updates)
        return jsonify(ok=True, **result, state=hub.get_snapshot())

    @app.get("/3d")
    @app.get("/3d/")
    def viewer_index():
        directory = HARDWARE / "3d_viewer"
        if request.path == "/3d":
            # The frozen viewer uses relative CSS/JS and model URLs.
            page = (directory / "index.html").read_bytes().replace(b"<head>", b'<head><base href="/3d/">', 1)
            return Response(page, mimetype="text/html")
        return send_from_directory(directory, "index.html")

    def model(filename, directory, allowed):
        if "/" in filename or "\\" in filename or Path(filename).suffix.lower() not in allowed:
            abort(404)
        return send_from_directory(directory, filename)

    @app.get("/3d/stl/<path:filename>")
    def stl(filename):
        return model(filename, HARDWARE / "openscad/stl", {".stl"})

    @app.get("/3d/models/<path:filename>")
    def models(filename):
        return model(filename, HARDWARE / "3d_viewer/models", {".glb", ".gltf", ".obj", ".stl"})

    @app.get("/3d/<path:filename>")
    def viewer_asset(filename):
        if any(part in ("", ".", "..") for part in filename.split("/")) or "\\" in filename:
            abort(404)
        return send_from_directory(HARDWARE / "3d_viewer", filename)
