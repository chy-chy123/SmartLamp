from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import re
import threading

import pytest

from desktop import smartlamp_hub as bridge


@pytest.fixture
def proxy(tmp_path, monkeypatch):
    monkeypatch.setenv("SMARTLAMP_DESKTOP_CONFIG_DIR", str(tmp_path))
    state = bridge.ProxyState("https://lamp.example", "original-secret")
    with ThreadingHTTPServer(("127.0.0.1", 0), bridge.make_handler(state)) as server:
        thread = threading.Thread(target=server.serve_forever, args=(0.01,))
        thread.start()
        port = server.server_port

        def request(path, body=None, **headers):
            conn = HTTPConnection("127.0.0.1", port, timeout=2)
            try:
                if isinstance(body, dict):
                    body = json.dumps(body)
                conn.request("GET" if body is None else "POST", path, body, headers)
                response = conn.getresponse()
                return response.status, response.read().decode()
            finally:
                conn.close()

        try:
            yield state, port, request
        finally:
            server.shutdown()
            thread.join()


def test_save_requires_local_host_origin_and_csrf(proxy):
    state, port, request = proxy
    status, page = request("/_desktop/setup")
    assert status == 200 and "original-secret" not in page
    token = re.search(r'name="csrf_token" value="([\w-]+)"', page)[1]
    body = {"server_url": "https://new.example", "csrf_token": token}
    save = "/_desktop/save"
    assert request(save, body, Origin="https://other.example")[0] == 403
    assert request(save, body, Host=f"other.example:{port}")[0] == 403
    assert request(save, dict(body, csrf_token="错误"))[0] == 403
    assert request(save, {"server_url": body["server_url"]})[0] == 403
    assert state.access_password == "original-secret"
    assert request(save, body, Origin=f"http://localhost:{port}")[0] == 200
    assert state.access_password == bridge.load_desktop_config()["access_password"] == ""
    assert request(save, body)[0] == 403


def test_save_rejects_bad_json_invalid_targets_and_loops(proxy):
    state, port, request = proxy
    save = "/_desktop/save"
    for data in ("{", "[]", "null", b"\xff"):
        status, body = request(save, data)
        assert status == 400 and json.loads(body)["ok"] is False
    for url in ("", "ftp://lamp", "http:///empty", "http://host:bad", "http://host:65536",
                "https://user@host", f"http://localhost:{port}", f"http://127.0.0.1:{port}",
                f"http://[::1]:{port}", f"http://127.1:{port}"):
        assert request(save, {"server_url": url, "csrf_token": state.csrf_token})[0] == 400
    assert state.access_password == "original-secret"


def test_password_stays_only_for_same_origin_or_explicit_replacement(proxy):
    state, _, request = proxy
    for url, updates, expected in (
        ("https://LAMP.example:443", {}, "original-secret"),
        ("http://lamp.example", {}, ""),
        ("https://lamp.example", {"access_password": "replacement"}, "replacement"),
        ("https://lamp.example:444", {}, ""),
    ):
        body = {"server_url": url, "csrf_token": state.csrf_token, **updates}
        assert request("/_desktop/save", body)[0] == 200
        assert state.access_password == expected


@pytest.mark.parametrize("old_url", ["", "https://lamp.example:bad"])
def test_save_drops_password_without_valid_previous_origin(proxy, old_url):
    state, _, request = proxy
    # Starting with --password alone can leave the proxy without a server URL.
    state.server_url = old_url
    assert state.access_password == "original-secret"
    url = "https://new.example"
    body = {"server_url": url, "access_password": "", "csrf_token": state.csrf_token}
    status, response = request("/_desktop/save", body)
    assert status == 200
    assert json.loads(response) == {"ok": True, "server_url": url}
    assert state.server_url == url
    assert state.access_password == ""
    assert bridge.load_desktop_config() == {"server_url": url, "access_password": ""}


def test_setup_and_502_escape_dynamic_html(proxy, monkeypatch):
    state, _, request = proxy
    state.server_url = 'http://lamp.example/<script>"&'

    def fail(*args, **kwargs):
        raise OSError('<img src=x onerror="oops">')

    class BrokenConnection:
        request = fail

        def close(self):
            return None

    monkeypatch.setattr(bridge, "HTTPConnection", lambda *args, **kwargs: BrokenConnection())
    for path, expected in (("/_desktop/setup", 200), ("/", 502)):
        status, page = request(path)
        assert status == expected
        assert "&lt;script&gt;&quot;&amp;" in page
        assert "<img" not in page
    assert "&lt;img" in page


def test_proxy_delimits_chunked_body_and_flushes_short_event(proxy):
    state, _, request = proxy
    release = threading.Event()

    class Upstream(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self):
            stream = self.path == "/events"
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream" if stream else "text/plain")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            self.wfile.write(b"9\r\ndata: 1\n\n\r\n")
            if stream:
                release.wait(3)
            self.wfile.write(b"0\r\n\r\n")

    with ThreadingHTTPServer(("127.0.0.1", 0), Upstream) as server:
        state.server_url = f"http://127.0.0.1:{server.server_port}"
        worker = threading.Thread(target=server.serve_forever, args=(0.01,))
        worker.start()
        conn = HTTPConnection("127.0.0.1", proxy[1], timeout=1)
        try:
            assert request("/") == (200, "data: 1\n\n")
            conn.request("GET", "/events")
            response = conn.getresponse()
            assert response.readline() == b"data: 1\n"
            release.set()
            assert response.read() == b"\n"
        finally:
            release.set()
            conn.close()
            server.shutdown()
            worker.join()


def test_config_warning_and_startup_override_do_not_leak_password(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("SMARTLAMP_DESKTOP_CONFIG_DIR", str(tmp_path))
    bridge.config_file_path().write_text("{", encoding="utf-8")
    assert bridge.load_desktop_config()["server_url"] == ""
    assert "Warning" in capsys.readouterr().err
    bridge.save_desktop_config("https://lamp.example", "original-secret")
    assert bridge.ProxyState("https://lamp.example:443").access_password == "original-secret"
    assert bridge.ProxyState("https://other.example").access_password == ""
