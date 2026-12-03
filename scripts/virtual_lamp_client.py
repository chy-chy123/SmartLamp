"""SmartLamp v2.5 虚拟实体台灯 TCP 客户端（硬件在环全链路模拟器）。

用于在 STM32 + ESP32 实体硬件尚未到货前，完整模拟一台真实台灯：
1. 主动拨号连接云服务器 TCP:9000 并发送 AUTH:<device_id>:<token>；
2. 连接成功后，网页和 SmartLampHub.exe 会立即切为绿色「云端在线 · ESP32」；
3. 实时接收云端下发的 CMD:<seq>:... 指令、校验范围并秒回 ACK:<seq>:OK / PONG / ERR；
4. 内置与下位机同源的 200ms PidSimulator 闭环，每 1 秒上报真实 TEL:... 遥测帧，终端逐帧打印回显。

用法示例：
  .venv\\Scripts\\python.exe scripts/virtual_lamp_client.py --host 47.93.90.247 --port 9000 --device-id lamp-main --token <你的设备令牌>
"""
from __future__ import annotations

import argparse
from pathlib import Path
import re
import socket
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.pid_sim import PERIOD_SECONDS, PidSimulator

CMD_RE = re.compile(r"^CMD:([0-9]{1,10}):([A-Z_]+)(?::([A-Z0-9_]+))?$")
VALID_MODES = {"MANUAL", "AUTO", "FOCUS", "NIGHT"}


def process_command_line(line: str, sim: PidSimulator) -> tuple[str, bool]:
    """解析单条 v2 CMD 帧并更新仿真器，返回 (响应帧, 是否需要立即补发遥测)。"""
    match = CMD_RE.fullmatch(line.strip())
    if not match:
        return "ERR:0:BAD_FORMAT\n", False
    seq, verb, arg = match.group(1), match.group(2), match.group(3)
    if verb == "PING" and arg is None:
        return f"ACK:{seq}:PONG\n", False
    if arg is None:
        return f"ERR:{seq}:BAD_FORMAT\n", False
    try:
        if verb == "POWER":
            if arg not in {"0", "1"}:
                return f"ERR:{seq}:OUT_OF_RANGE\n", False
            sim.set_lamp(power=(arg == "1"))
        elif verb == "BRIGHT":
            val = int(arg)
            if not 0 <= val <= 100:
                return f"ERR:{seq}:OUT_OF_RANGE\n", False
            sim.set_lamp(brightness=val, mode="MANUAL")
        elif verb == "CCT":
            val = int(arg)
            if not 2700 <= val <= 6500:
                return f"ERR:{seq}:OUT_OF_RANGE\n", False
            sim.set_lamp(cct=val)
        elif verb == "MODE":
            if arg not in VALID_MODES:
                return f"ERR:{seq}:OUT_OF_RANGE\n", False
            sim.set_lamp(mode=arg)
        elif verb == "TARGET_LUX":
            val = int(arg)
            if not 100 <= val <= 800:
                return f"ERR:{seq}:OUT_OF_RANGE\n", False
            sim.set_lamp(target_lux=val)
        elif verb == "ALARM":
            if arg not in {"0", "1"}:
                return f"ERR:{seq}:OUT_OF_RANGE\n", False
            sim.set_alarm(arg == "1")
        elif verb == "ARM":
            if arg not in {"0", "1"}:
                return f"ERR:{seq}:OUT_OF_RANGE\n", False
            sim.set_armed(arg == "1")
        else:
            return f"ERR:{seq}:BAD_FORMAT\n", False
    except ValueError:
        return f"ERR:{seq}:OUT_OF_RANGE\n", False
    return f"ACK:{seq}:OK\n", True


def run_once(host: str, port: int, device_id: str, token: str, sim: PidSimulator, verbose_ping: bool = False) -> None:
    print(f"[虚拟台灯] 正在拨号云端网关 {host}:{port} (device_id={device_id}) ...")
    with socket.create_connection((host, port), timeout=5.0) as sock:
        sock.settimeout(3.0)
        sock.sendall(f"AUTH:{device_id}:{token}\n".encode("ascii"))
        banner = b""
        while len(banner) < 180 and not banner.endswith(b"\n"):
            ch = sock.recv(1)
            if not ch:
                break
            banner += ch
        reply = banner.decode("ascii", errors="replace").strip()
        if reply != f"AUTH_OK:{device_id}":
            raise ConnectionError(f"云端认证失败：{reply or '<连接关闭>'}")

        print(f"[虚拟台灯] ✅ 认证通过！网页端现应立即显示「云端在线 · ESP32」。按 Ctrl+C 退出。")
        sock.settimeout(0.05)
        buf = bytearray()
        last_tel = 0.0
        last_pid = time.monotonic()

        # 上线立即上报一帧初始遥测
        sock.sendall(sim.telemetry_line().encode("ascii"))
        last_tel = time.monotonic()

        while True:
            now = time.monotonic()
            if now - last_pid >= PERIOD_SECONDS:
                sim.tick(now)
                last_pid = now
            if now - last_tel >= 1.0:
                sock.sendall(sim.telemetry_line().encode("ascii"))
                last_tel = now
            try:
                chunk = sock.recv(4096)
            except socket.timeout:
                continue
            if not chunk:
                raise ConnectionError("云端主动关闭了连接")
            buf.extend(chunk)
            while b"\n" in buf:
                raw, _, rest = buf.partition(b"\n")
                buf = bytearray(rest)
                line = raw.decode("ascii", errors="replace").strip()
                if not line:
                    continue
                resp, push_tel = process_command_line(line, sim)
                sock.sendall(resp.encode("ascii"))
                if push_tel:
                    tel = sim.telemetry_line()
                    sock.sendall(tel.encode("ascii"))
                    last_tel = time.monotonic()
                    print(f"  [RX] {line}  ==>  [TX] {resp.strip()} | {tel.strip()}")
                elif verbose_ping:
                    print(f"  [PING] {line}  ==>  {resp.strip()}")


def main() -> None:
    parser = argparse.ArgumentParser(description="SmartLamp v2.5 虚拟实体台灯 TCP 客户端")
    parser.add_argument("--host", required=True, help="云服务器公网 IP 或域名，例如 47.93.90.247")
    parser.add_argument("--port", type=int, default=9000, help="云端 TCP 网关端口（默认 9000）")
    parser.add_argument("--device-id", default="lamp-main", help="设备 ID（默认 lamp-main）")
    parser.add_argument("--token", required=True, help="云端设备中心签发的连接令牌")
    parser.add_argument("--verbose-ping", action="store_true", help="打印每秒心跳 PING/PONG 日志")
    args = parser.parse_args()

    sim = PidSimulator()
    try:
        while True:
            try:
                run_once(args.host, args.port, args.device_id, args.token, sim, args.verbose_ping)
            except KeyboardInterrupt:
                raise
            except (OSError, ConnectionError) as exc:
                print(f"[虚拟台灯] 链路断开：{exc}，3 秒后自动重连...")
                time.sleep(3.0)
    except KeyboardInterrupt:
        print("\n[虚拟台灯] 已安全断开退出。")


if __name__ == "__main__":
    main()
