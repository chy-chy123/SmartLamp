"""SmartLamp Hub — Logitech G HUB 风格 Windows 桌面客户端启动器（含 127.0.0.1 本地安全上下文代理桥）。

核心价值：
1. 将用户配置的阿里云公网 IP 后端（纯 HTTP，无需买域名或 ICP 备案）透明代理到本机 127.0.0.1 随机端口；
2. 完整流式透传 SSE (/api/stream) 与 Cookie/密码头，同时利用 127.0.0.1 安全上下文彻底解锁电脑摄像头 getUserMedia 手势识别；
3. 优先使用 pywebview 原生桌面窗口；未安装 pywebview 时自动降级到 Windows Edge/Chrome 独立无地址栏 App 窗口，零依赖开箱即用。
"""
from __future__ import annotations

import argparse
import hmac
import html
from http.client import HTTPConnection, HTTPException, HTTPSConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
from urllib.parse import urlsplit


APP_TITLE = "SmartLamp Hub · 智能护眼台灯控制中心"


def config_file_path() -> Path:
    override = os.getenv("SMARTLAMP_DESKTOP_CONFIG_DIR")
    base = Path(override) if override else (Path(os.getenv("APPDATA") or Path.home()) / "SmartLampHub")
    base.mkdir(parents=True, exist_ok=True)
    return base / "config.json"


def load_desktop_config() -> dict:
    try:
        path = config_file_path()
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(data, dict) or not all(
                    isinstance(data.get(key, ""), str) for key in ("server_url", "access_password")):
                raise ValueError("Invalid desktop settings")
            return data
    except (OSError, ValueError) as exc:
        print(f"Warning: failed to read desktop settings: {exc}", file=sys.stderr)
    return {"server_url": "", "access_password": ""}


def server_origin(url: str, local_port: int | None = None) -> tuple[str, str, int]:
    if not isinstance(url, str) or any(ch.isspace() or ord(ch) < 32 or ch == "\\" for ch in url):
        raise ValueError("Invalid server URL")
    url.encode("utf-8")  # Reject unpaired surrogates before writing JSON to disk.
    parsed = urlsplit(url)
    host = parsed.hostname
    if (parsed.scheme not in {"http", "https"} or not host or parsed.username is not None
            or parsed.netloc.endswith(":") or parsed.port == 0 or parsed.query or parsed.fragment):
        raise ValueError("Invalid server URL")
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    if any(ch in host for ch in '<>"%'):
        raise ValueError("Invalid server hostname")
    if port == local_port:
        # Include IPv4 shorthand, IPv6 and host aliases resolving to loopback.
        for *_, address in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM):
            ip = address[0].removeprefix("::ffff:")
            if ip.startswith("127.") or ip in {"0.0.0.0", "::", "::1"}:
                raise ValueError("Server URL points to the desktop proxy")
    return parsed.scheme, host, port


def save_desktop_config(server_url: str, access_password: str = "") -> dict:
    cleaned = server_url.strip().rstrip("/")
    server_origin(cleaned)
    data = {"server_url": cleaned, "access_password": access_password}
    config_file_path().write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    return data


SETUP_HTML = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>SmartLamp Hub · 连接云服务器</title>
<style>
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:#0b0d12; color:#f1f5f9;
         font-family:"Microsoft YaHei UI","Segoe UI",sans-serif;
         background-image:radial-gradient(ellipse 60% 45% at 50% -10%, rgba(245,166,35,.18), transparent 70%); }
  .card { width:min(460px,92vw); background:#141925; border:1px solid rgba(255,255,255,.12);
          border-radius:18px; padding:28px; box-shadow:0 28px 65px rgba(0,0,0,.6); }
  .eyebrow { font-size:11px; letter-spacing:.14em; color:#38bdf8; font-family:Consolas,monospace; margin-bottom:6px; }
  h1 { margin:0 0 8px; font-size:21px; }
  p { margin:0 0 18px; font-size:13px; color:#94a3b8; line-height:1.6; }
  label { display:block; font-size:12px; color:#cbd5e1; margin:12px 0 6px; }
  input { width:100%; box-sizing:border-box; padding:10px 12px; border-radius:10px;
          border:1px solid rgba(255,255,255,.14); background:#0a0d14; color:#f8fafc; font-size:13px; }
  button { margin-top:18px; width:100%; padding:11px; border:none; border-radius:10px; cursor:pointer;
           font-weight:700; font-size:14px; color:#0b0d12;
           background:linear-gradient(135deg,#f5a623,#f59e0b); }
  .hint { margin-top:12px; font-size:11.5px; color:#64748b; }
  .err { margin-top:10px; padding:8px 10px; border-radius:8px; background:rgba(244,63,94,.16);
         color:#fda4af; font-size:12px; display:none; }
</style>
</head>
<body>
  <div class="card">
    <div class="eyebrow">SMARTLAMP HUB DESKTOP · G HUB EDITION</div>
    <h1>连接到你的 SmartLamp 后端</h1>
    <p>填写阿里云服务器公网地址（如 <code>http://47.93.90.247</code>）或本地 <code>http://127.0.0.1:5000</code>。桌面端已内置安全代理桥，可直接解锁电脑摄像头手势识别。</p>
    <form id="f">
      <input type="hidden" name="csrf_token" value="__CSRF_TOKEN__" />
      <label for="url">服务器地址</label>
      <input id="url" name="server_url" required placeholder="例如 http://47.93.90.247 或 http://127.0.0.1:5000" value="__SERVER_URL__" />
      <label for="pwd">访问口令（可选，若服务器启用了密码保护可填）</label>
      <input id="pwd" name="access_password" type="password" placeholder="同一服务器留空保留口令，切换服务器请重新输入" autocomplete="new-password" />
      <div id="err" class="err"></div>
      <button type="submit">保存并启动 SmartLamp Hub</button>
    </form>
    <div class="hint">配置将保存在本机用户目录，下次双击直接免配进入；随时访问 <code>/_desktop/setup</code> 可更换服务器。</div>
  </div>
<script>
document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = document.getElementById('err');
  err.style.display = 'none';
  const res = await fetch('/_desktop/save', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({
      csrf_token: e.target.elements.csrf_token.value,
      server_url: document.getElementById('url').value,
      access_password: document.getElementById('pwd').value
    })
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    err.textContent = data.error || '连接失败';
    err.style.display = 'block';
    return;
  }
  window.location.href = '/';
});
</script>
</body>
</html>
"""


def load_bundled_default_server() -> str:
    env_url = os.getenv("SMARTLAMP_DEFAULT_SERVER", "").strip()
    if env_url:
        return env_url.rstrip("/")
    candidates = []
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        candidates.append(Path(meipass) / "default_server.json")
    candidates.append(Path(__file__).resolve().parent / "default_server.json")
    for path in candidates:
        if path.is_file():
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                if not isinstance(data, dict) or not isinstance(data.get("server_url"), str):
                    raise ValueError("Invalid default server configuration")
                url = data["server_url"].strip().rstrip("/")
                if url:
                    return url
            except (OSError, ValueError) as exc:
                print(f"Warning: failed to read {path}: {exc}", file=sys.stderr)
    return ""


class ProxyState:
    def __init__(self, initial_url: str = "", initial_password: str = ""):
        saved = load_desktop_config()
        default_url = load_bundled_default_server()
        self.server_url = (initial_url or saved.get("server_url") or default_url or "").strip().rstrip("/")
        self.access_password = initial_password
        if not initial_password and saved.get("server_url"):
            try:
                if server_origin(self.server_url) == server_origin(saved["server_url"]):
                    self.access_password = saved.get("access_password", "")
            except ValueError as exc:
                print(f"Warning: invalid saved server: {exc}", file=sys.stderr)
        self.csrf_token = secrets.token_urlsafe(24)
        self.lock = threading.Lock()


def make_handler(proxy_state: ProxyState):
    hop_headers = {
        "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
        "te", "trailer", "transfer-encoding", "upgrade", "host",
    }

    class DesktopBridgeHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format, *args):
            return

        def _send_json(self, code: int, payload: dict):
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            if self.close_connection:
                self.send_header("Connection", "close")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _handle_setup_page(self):
            with proxy_state.lock:
                page = (SETUP_HTML
                        .replace("__CSRF_TOKEN__", html.escape(proxy_state.csrf_token, quote=True))
                        .replace("__SERVER_URL__", html.escape(proxy_state.server_url, quote=True)))
            raw = page.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _local_request(self):
            port = self.server.server_port
            allowed = {f"127.0.0.1:{port}", f"localhost:{port}"}
            hosts = self.headers.get_all("Host", [])
            origins = self.headers.get_all("Origin", [])
            return (len(hosts) == 1 and hosts[0] in allowed and
                    (not origins or (len(origins) == 1 and origins[0] in {f"http://{h}" for h in allowed})))

        def _handle_save(self):
            self.close_connection = True
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 16384 or self.headers.get("Transfer-Encoding"):
                    raise ValueError("Invalid body length")
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                if not isinstance(body, dict):
                    raise ValueError("Expected JSON object")
            except (ValueError, RecursionError):
                return self._send_json(400, {"ok": False, "error": "无效的 JSON 请求"})

            token = body.get("csrf_token")
            url = body.get("server_url")
            pwd = body.get("access_password", "")
            with proxy_state.lock:
                if not (isinstance(token, str) and token.isascii()
                        and hmac.compare_digest(token, proxy_state.csrf_token)):
                    return self._send_json(403, {"ok": False, "error": "无效的 CSRF 令牌"})
            try:
                origin = server_origin(url, self.server.server_port)
                if not isinstance(pwd, str) or "\r" in pwd or "\n" in pwd:
                    raise ValueError("Invalid password")
                pwd.encode("utf-8")
            except (ValueError, OSError):
                return self._send_json(400, {"ok": False, "error": "服务器地址或口令无效"})

            try:
                with proxy_state.lock:
                    # A concurrent save may have consumed this token during resolution.
                    if not hmac.compare_digest(token, proxy_state.csrf_token):
                        return self._send_json(403, {"ok": False, "error": "配置页面已过期"})
                    if proxy_state.server_url and not pwd and proxy_state.access_password:
                        try:
                            previous_origin = server_origin(proxy_state.server_url)
                        except ValueError:
                            print("Warning: invalid previous server URL; discarding password", file=sys.stderr)
                            previous_origin = None
                        if origin == previous_origin:
                            pwd = proxy_state.access_password
                    saved = save_desktop_config(url, pwd)
                    proxy_state.server_url = saved["server_url"]
                    proxy_state.access_password = saved["access_password"]
                    proxy_state.csrf_token = secrets.token_urlsafe(24)
            except (OSError, ValueError) as exc:
                print(f"Warning: failed to save desktop settings: {exc}", file=sys.stderr)
                return self._send_json(500, {"ok": False, "error": "保存配置失败"})
            self._send_json(200, {"ok": True, "server_url": saved["server_url"]})

        def _proxy(self):
            if not self._local_request():
                self.close_connection = True
                return self._send_json(403, {"ok": False, "error": "请求来源无效"})
            if self.path.startswith("/_desktop/setup"):
                return self._handle_setup_page()
            if self.path == "/_desktop/save" and self.command == "POST":
                return self._handle_save()

            with proxy_state.lock:
                target_base = proxy_state.server_url
                access_pwd = proxy_state.access_password

            if not target_base:
                self.send_response(302)
                self.send_header("Location", "/_desktop/setup")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

            try:
                scheme, host, port = server_origin(target_base, self.server.server_port)
                length = int(self.headers.get("Content-Length", "0"))
                if length < 0 or self.headers.get("Transfer-Encoding"):
                    raise ValueError("Invalid request framing")
            except (OSError, ValueError):
                self.close_connection = True
                return self._send_json(400, {"ok": False, "error": "服务器地址或请求长度无效"})
            is_sse = self.path.startswith("/api/stream")
            req_body = self.rfile.read(length) if length else None

            out_headers = {}
            for key, value in self.headers.items():
                if key.lower() not in hop_headers:
                    out_headers[key] = value
            out_headers["Host"] = urlsplit(target_base).netloc
            if access_pwd and "X-SmartLamp-Password" not in out_headers:
                out_headers["X-SmartLamp-Password"] = access_pwd

            conn_cls = HTTPSConnection if scheme == "https" else HTTPConnection
            conn = conn_cls(host, port, timeout=60 if is_sse else 12)
            started = False
            try:
                conn.request(self.command, self.path, body=req_body, headers=out_headers)
                resp = conn.getresponse()
                is_sse = resp.headers.get_content_type() == "text/event-stream"
                self.send_response(resp.status, resp.reason)
                for key, value in resp.getheaders():
                    if key.lower() not in hop_headers and not (resp.chunked and key.lower() == "content-length"):
                        self.send_header(key, value)
                if is_sse and resp.getheader("Cache-Control") is None:
                    self.send_header("Cache-Control", "no-cache")
                if is_sse or resp.chunked or resp.getheader("Content-Length") is None:
                    self.send_header("Connection", "close")
                    self.close_connection = True
                started = True
                self.end_headers()
                while True:
                    chunk = resp.read1(512) if is_sse else resp.read(16384)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    if is_sse:
                        self.wfile.flush()
            except (OSError, HTTPException, ValueError) as exc:
                self.close_connection = True
                if started:
                    print(f"Warning: proxy stream interrupted: {type(exc).__name__}", file=sys.stderr)
                    return
                msg = (f"<h3>服务器连接失败：{html.escape(target_base, quote=True)}</h3>"
                       f"<p>{html.escape(str(exc), quote=True)}</p>"
                       "<p><a href='/_desktop/setup'>重新配置服务器地址</a></p>").encode("utf-8")
                self.send_response(502)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(msg)))
                self.end_headers()
                self.wfile.write(msg)
            finally:
                conn.close()

        do_GET = _proxy
        do_POST = _proxy
        do_PATCH = _proxy
        do_DELETE = _proxy
        do_PUT = _proxy
        do_OPTIONS = _proxy

    return DesktopBridgeHandler


def find_chromium_app_browser() -> str | None:
    candidates = [
        shutil.which("msedge"),
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        shutil.which("chrome"),
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    ]
    for path in candidates:
        if path and Path(path).is_file():
            return path
    return None


def ensure_camera_permission(profile_dir: Path, port: int) -> None:
    """在 SmartLampHub 专属隔离浏览器目录中为本地代理端口写入摄像头允许权限，避免无地址栏模式下被静默拒绝。"""
    default_dir = profile_dir / "Default"
    default_dir.mkdir(parents=True, exist_ok=True)
    prefs_path = default_dir / "Preferences"
    prefs = {}
    if prefs_path.is_file():
        try:
            loaded = json.loads(prefs_path.read_text(encoding="utf-8"))
            if not isinstance(loaded, dict):
                raise ValueError("Invalid browser preferences")
            prefs = loaded
        except (OSError, ValueError) as exc:
            print(f"Warning: failed to read browser preferences: {exc}", file=sys.stderr)
            return
    exceptions = (
        prefs.setdefault("profile", {})
        .setdefault("content_settings", {})
        .setdefault("exceptions", {})
    )
    camera_map = exceptions.setdefault("media_stream_camera", {})
    camera_map[f"http://127.0.0.1:{port},*"] = {
        "last_modified": "13380000000000000",
        "setting": 1,
    }
    prefs_path.write_text(json.dumps(prefs, ensure_ascii=False), encoding="utf-8")


def bind_local_proxy(state: ProxyState) -> ThreadingHTTPServer:
    """优先固定绑定 127.0.0.1:18520（便于浏览器持久记住站点权限），被占用时顺延兜底。"""
    handler = make_handler(state)
    for candidate_port in (18520, 18521, 18522, 0):
        try:
            return ThreadingHTTPServer(("127.0.0.1", candidate_port), handler)
        except OSError:
            if candidate_port == 0:
                raise
    raise OSError("Unable to bind local proxy port")


def launch_ui(local_url: str, port: int) -> None:
    try:
        import webview  # type: ignore

        webview.create_window(APP_TITLE, local_url, width=1440, height=900, min_size=(1024, 680))
        webview.start(gui="edgechromium")
        return
    except ImportError as exc:
        print(f"Warning: webview unavailable, trying browser: {exc}", file=sys.stderr)

    browser = find_chromium_app_browser()
    if browser:
        profile_dir = config_file_path().parent / "app_profile"
        profile_dir.mkdir(parents=True, exist_ok=True)
        ensure_camera_permission(profile_dir, port)
        proc = subprocess.Popen([
            browser,
            f"--app={local_url}",
            f"--user-data-dir={profile_dir}",
            "--window-size=1440,900",
        ])
        proc.wait()
        return

    print(f"SmartLamp Hub 桌面代理已就绪，请用浏览器打开: {local_url}")
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        return


def main():
    parser = argparse.ArgumentParser(description="SmartLamp Hub 桌面客户端")
    parser.add_argument("--server", default="", help="指定远端或本地 SmartLamp 后端地址，例如 http://47.93.90.247")
    parser.add_argument("--password", default="", help="可选：服务器访问密码")
    parser.add_argument("--setup", action="store_true", help="强制打开服务器配置向导")
    args = parser.parse_args()

    state = ProxyState(args.server, args.password)
    if args.server:
        save_desktop_config(state.server_url, state.access_password)

    server = bind_local_proxy(state)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    start_path = "/_desktop/setup" if (args.setup or not state.server_url) else "/"
    try:
        launch_ui(f"http://127.0.0.1:{port}{start_path}", port)
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
