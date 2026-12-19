import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import runpy
import socket
import threading
from unittest.mock import Mock
import time

import cv2
import numpy as np
import pytest

import app as app_module
from backend.cloud_gateway import CloudDeviceGateway
from backend.device_registry import DeviceRegistry


def test_registry(tmp_path):
    path = tmp_path / "devices.json"
    registry = DeviceRegistry(path, "default-test-token")
    assert registry.verify_token("lamp-main", "default-test-token")
    assert registry.list_public("lamp-main", {})[0]["has_token"]
    with pytest.raises(ValueError):
        registry.delete_device("lamp-main")
    view, token = registry.create_device("  Tracker  ", "gps_tag")
    device_id = view["id"]
    assert device_id.startswith("gps-")
    assert view["name"] == "Tracker"
    assert "token" not in view
    with pytest.raises(ValueError):
        registry.create_device("x", device_id="../bad")
    with pytest.raises(ValueError):
        registry.create_device("x", device_type=[])
    assert registry.update_device(device_id, "Desk", "loose_case")["name"] == "Desk"
    view, new_token = registry.rotate_token(device_id)
    assert not registry.verify_token(device_id, token)
    assert registry.verify_token(device_id, new_token)
    assert "token" not in view
    scope = {}
    exec(registry.build_esp32_config_snippet(device_id, new_token, "lamp.example", 9001), scope)
    assert (scope["DEVICE_ID"], scope["DEVICE_TOKEN"], scope["CLOUD_HOST"], scope["CLOUD_PORT"]) == (
        device_id, new_token, "lamp.example", 9001)
    registry.delete_device("lamp-main")
    assert [item["id"] for item in DeviceRegistry(path).list_public(device_id, {})] == [device_id]


@pytest.fixture
def setup_app(tmp_path, monkeypatch):
    monkeypatch.delenv("SMARTLAMP_ACCESS_PASSWORD", raising=False)
    monkeypatch.delenv("SMARTLAMP_CLOUD_TCP_PORT", raising=False)
    instances = []

    def factory(**kwargs):
        flask_app = app_module.create_app(enable_camera=False, devices_path=tmp_path / "devices.json", **kwargs)
        flask_app.config["TESTING"] = True
        services = flask_app.extensions["smartlamp"]
        services["security"].snapshot_dir = tmp_path / "snapshots"
        instances.append(services)
        return flask_app.test_client(), services

    yield factory
    for services in instances:
        services["hub"].close()


@contextmanager
def connected(gateway):
    with socket.create_connection(("127.0.0.1", gateway.bound_port), timeout=4) as sock:
        with sock.makefile("rb") as reader:
            yield sock, reader


def until(test, timeout=2):
    end = time.monotonic() + timeout
    while not test():
        assert time.monotonic() < end, "condition did not become true"
        time.sleep(0.01)


def auth(sock, reader, device_id, token):
    sock.sendall(f"AUTH:{device_id}:{token}\n".encode())
    assert reader.readline() == f"AUTH_OK:{device_id}\n".encode()


def test_cloud_auth_rejects_bad_format_bad_token_and_timeout(setup_app):
    _, services = setup_app(cloud_tcp_port=0)
    gateway = services["hub"].cloud_gateway
    services["hub"].start()
    for request, expected in [
        (b"AUTH:lamp-main:bad\x00format\n", b"BAD_FORMAT"),
        (b"AUTH:lamp-main:incorrect-token\n", b"UNAUTHORIZED"),
        (b"AUTH:lamp-main:", b"UNAUTHORIZED"),
    ]:
        with connected(gateway) as (sock, reader):
            sock.sendall(request)
            assert reader.readline() == b"AUTH_ERR:" + expected + b"\n"
            assert reader.read() == b""
    assert gateway.connected_device_ids() == []


def test_multiple_cloud_sessions_replace_pending_ack_and_publish_telemetry(setup_app, monkeypatch):
    monkeypatch.setenv("SMARTLAMP_DEVICE_TOKEN", "default-test-token")
    client, services = setup_app(cloud_tcp_port=0)
    hub, device = services["hub"], services["device"]
    gateway = hub.cloud_gateway
    gateway.heartbeat_interval = 10
    hub.start()
    created = client.post("/api/devices", json={"name": "Second", "id": "lamp-second"})
    token = created.json["token"]
    with connected(gateway) as (old, old_reader), ThreadPoolExecutor() as executor:
        auth(old, old_reader, "lamp-main", "default-test-token")
        until(lambda: gateway.is_online("lamp-main"))
        waiting = executor.submit(device.send_command, "CMD:123:POWER:1\n")
        assert old_reader.readline() == b"CMD:123:POWER:1\n"
        with connected(gateway) as (main, main_reader), connected(gateway) as (other, other_reader):
            auth(main, main_reader, "lamp-main", "default-test-token")
            auth(other, other_reader, "lamp-second", token)
            assert not waiting.result(timeout=0.8)
            assert old_reader.read() == b""
            waiting = executor.submit(device.send_command, "CMD:124:POWER:1\n")
            assert main_reader.readline() == b"CMD:124:POWER:1\n"
            main.sendall(b"ACK:123:OK\nACK:124:PONG\n")
            time.sleep(0.03)
            assert not waiting.done()
            main.sendall(b"ACK:124:OK\n")
            assert waiting.result(timeout=1)
            services["simulator"].set_lamp(brightness=61)
            main.sendall(services["simulator"].telemetry_line().strip().encode() + b"\n")
            services["simulator"].set_lamp(brightness=72)
            other.sendall(services["simulator"].telemetry_line().strip().encode() + b"\n")
            until(lambda: client.get("/api/state").json["lamp"]["brightness"] == 61)
            until(lambda: gateway.device_runtime("lamp-second").get("telemetry"))
            state = client.post("/api/devices/lamp-second/select", json={}).json["state"]
            assert state["lamp"]["brightness"] == 72
            assert state["links"]["active_transport"] == "cloud"
            assert state["links"]["cloud_tcp_port"] == gateway.bound_port
            assert state["links"]["cloud_connected_devices"] == ["lamp-main", "lamp-second"]
            assert "token" not in client.get("/api/devices").json["devices"][1]
            assert client.post("/api/devices/lamp-second/token/rotate", json={}).json["token"] != token
            assert other_reader.read() == b""
            assert client.delete("/api/devices/lamp-second").json["active_device_id"] == "lamp-main"
            assert client.delete("/api/devices/lamp-main").status_code == 400
    until(lambda: not gateway.is_online("lamp-main"))


def test_heartbeat_requires_pong(setup_app, monkeypatch):
    monkeypatch.setenv("SMARTLAMP_DEVICE_TOKEN", "default-test-token")
    monkeypatch.setenv("SMARTLAMP_ACK_TIMEOUT", "0.15")
    _, services = setup_app(cloud_tcp_port=0)
    gateway = services["hub"].cloud_gateway
    gateway.heartbeat_interval = 0.1
    gateway.start()
    with connected(gateway) as (sock, reader):
        auth(sock, reader, "lamp-main", "default-test-token")
        ping = reader.readline().split(b":")
        assert ping[0] == b"CMD" and ping[2] == b"PING\n"
        sock.sendall(b"ACK:" + ping[1] + b":PONG\n")
        assert reader.readline().endswith(b":PING\n")
        until(lambda: not gateway.is_online("lamp-main"))


def test_password_cookie_and_header(setup_app, monkeypatch):
    monkeypatch.setenv("SMARTLAMP_ACCESS_PASSWORD", "smart-密码")
    client, _ = setup_app()
    assert client.get("/api/auth/status").json["authenticated"] is False
    assert client.get("/api/stream").status_code == 401
    assert client.get("/video_feed").status_code == 401
    assert client.get("/api/state").status_code == 401
    assert client.post("/api/auth/login", json={"password": "wrong"}).status_code == 401
    login = client.post("/api/auth/login", json={"password": "smart-密码"})
    assert login.status_code == 200
    assert "HttpOnly" in login.headers["Set-Cookie"] and "SameSite=Lax" in login.headers["Set-Cookie"]
    assert client.get("/api/state").json["auth_required"]
    client.post("/api/auth/logout")
    assert client.get("/api/state").status_code == 401
    assert client.get("/api/state", headers={"X-SmartLamp-Password": "smart-密码"}).status_code == 200
    assert client.get("/3d/").status_code == 200


def test_client_gesture_requires_continuous_reports(setup_app, monkeypatch):
    client, services = setup_app()
    now = [0.0]
    monkeypatch.setattr(app_module.time, "monotonic", lambda: now[0])
    endpoint = "/api/vision/client_gesture"
    fist = {"gesture": "fist_sos", "active": True, "camera_ready": True, "confidence": 0.93}
    assert not client.post(endpoint, json=fist).json["triggered"]
    now[0] = 2
    assert not client.post(endpoint, json=fist).json["triggered"]
    assert not client.post(endpoint, json={"gesture": None, "active": False}).json["triggered"]
    palm = {"gesture": "open_palm", "active": True, "fps": 27}
    assert not client.post(endpoint, json=palm).json["triggered"]
    now[0] = 2.25
    assert not client.post(endpoint, json=palm).json["triggered"]
    now[0] = 2.5
    result = client.post(endpoint, json=palm).json
    assert result["triggered"] == "open_palm"
    assert not result["ignored_by_mode"]
    assert result["state"]["lamp"]["power"]


def test_image_and_viewer_routes(setup_app):
    client, services = setup_app()
    ok, jpeg = cv2.imencode(".jpg", np.zeros((100, 100, 3), dtype=np.uint8))
    assert ok
    encoded = base64.b64encode(jpeg.tobytes()).decode()
    response = client.post("/api/snapshot", json={"image_base64": "data:" + "image/jpeg;base64," + encoded})
    assert response.status_code == 200
    assert (services["security"].snapshot_dir / response.json["url"].split("/")[-1]).is_file()
    assert client.get("/api/state").json["security"]["last_snapshot_url"] == response.json["url"]
    for invalid in ("!!!", "YQ==", "A" * (4 * 699052)):
        assert client.post("/api/snapshot", json={"image_base64": invalid}).status_code == 400
    for url in ("/3d", "/3d/", "/3d/style.css", "/3d/stl/smartlamp_v2_pcb_compact_base_bottom.stl"):
        assert client.get(url).status_code == 200
    for url in ("/3d/%2e%2e/app.py", "/3d/stl/../app.py", "/3d/models/../index.html"):
        assert client.get(url).status_code in (400, 404)


def test_stream_quota_released_on_close_and_stop(setup_app, monkeypatch):
    monkeypatch.setenv("SMARTLAMP_MAX_SSE_CLIENTS", "1")
    client, services = setup_app()
    client.head("/api/stream").close()
    with client.get("/api/stream", buffered=False) as first:
        assert first.status_code == 200
        with client.get("/api/stream", buffered=False) as refused:
            assert refused.status_code == 429
            assert refused.json == {"ok": False, "error": "SSE 连接数已达上限，请降级轮询"}
    with client.get("/api/stream", buffered=False) as second:
        assert second.status_code == 200
        assert next(second.response).startswith(b"data:")
        services["hub"]._stop.set()
        assert next(second.response, None) is None


def test_gateway_limits_handshakes_accepts_crlf_and_validates_frames(tmp_path):
    registry = DeviceRegistry(tmp_path / "devices.json", "default-test-token")
    logs, frames = [], []
    gateway = CloudDeviceGateway(registry, host="127.0.0.1", port=0, max_connections=1,
                                 logger=lambda msg, level: logs.append((level, msg)),
                                 on_ack=lambda device, line: frames.append(line))
    gateway.start()
    try:
        with connected(gateway) as (sock, reader):
            sock.sendall(b"AUTH:lamp-main:")
            with connected(gateway) as (_, extra):
                assert extra.read(1) == b""
            until(lambda: any(level == "WARN" for level, _ in logs))
            sock.sendall(b"default-test-token\r\n")
            assert reader.readline() == b"AUTH_OK:lamp-main\n"
            sock.sendall(b"ACK:1:INVALID\nERR:2:INVALID\nERR:3:BAD_FORMAT\nACK:4:PONG\n")
            until(lambda: "ACK:4:PONG" in frames)
            assert frames == ["ERR:3:BAD_FORMAT", "ACK:4:PONG"]
            assert any(level == "WARN" and "BAD_FORMAT" in msg for level, msg in logs)
    finally:
        gateway.close()


def test_device_deleted_before_view_returns_404(setup_app, monkeypatch):
    client, services = setup_app()
    monkeypatch.setattr(services["hub"], "get_snapshot", lambda: {"devices": []})
    assert client.patch("/api/devices/lamp-main", json={"name": "Desk"}).status_code == 404
    assert client.post("/api/devices", json={"name": "New"}).status_code == 404


def test_factory_import_does_not_create_registry_or_executor(tmp_path, monkeypatch):
    path = tmp_path / "import-devices.json"
    monkeypatch.setenv("SMARTLAMP_DEVICES_PATH", str(path))
    pool = Mock()
    monkeypatch.setattr("concurrent.futures.ThreadPoolExecutor", pool)
    namespace = runpy.run_path(app_module.__file__)
    assert callable(namespace["create_app"])
    pool.assert_not_called()
    assert not path.exists()


@pytest.mark.parametrize("valid", [True, False])
def test_gateway_handshake_write_does_not_hold_global_lock(valid):
    registry, sock = Mock(), Mock()
    registry.verify_token.return_value = valid
    gateway = CloudDeviceGateway(registry)
    listener = gateway._listener = Mock()
    gateway._authenticate = Mock(return_value=("lamp-main", "test-token"))
    gateway._receive = Mock()
    entered, release = threading.Event(), threading.Event()

    def stalled_write(data):
        entered.set()
        release.wait(3)

    sock.sendall.side_effect = stalled_write
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            serving = pool.submit(gateway._serve, listener, sock)
            try:
                assert entered.wait(1)
                assert not pool.submit(gateway.is_online, "unrelated").result(timeout=1)
            finally:
                release.set()
            serving.result(timeout=1)
    finally:
        gateway.close()
    sock.sendall.assert_called_once_with(b"AUTH_OK:lamp-main\n" if valid else b"AUTH_ERR:UNAUTHORIZED\n")
