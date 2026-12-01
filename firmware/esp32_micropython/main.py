"""SmartLamp v2 gateway: local LAN HTTP/JSON, UART ASCII lines."""
import json
import socket
import time

import network
from machine import UART
import config

MODES = ("MANUAL", "AUTO", "FOCUS", "NIGHT")
FIELDS = (
    ("power", "POWER", 0, 1), ("brightness", "BRIGHT", 0, 100),
    ("cct", "CCT", 2700, 6500), ("target_lux", "TARGET_LUX", 100, 800),
    ("mode", "MODE", None, None),
)
uart = UART(config.F407_UART_ID, baudrate=115200, tx=config.F407_UART_TX,
            rx=config.F407_UART_RX, timeout=0)
seq = 0
rx = b""
telemetry = None
telemetry_at = None
ack = None


def pump_uart():
    global rx, telemetry, telemetry_at, ack
    if uart.any():
        rx += uart.read(min(uart.any(), 512)) or b""
    while b"\n" in rx:
        raw, rx = rx.split(b"\n", 1)
        try:
            line = raw.decode("ascii").rstrip("\r")
            if line.startswith("TEL:") and len(line) <= 180:
                telemetry = line
                telemetry_at = time.ticks_ms()
            elif line.startswith(("ACK:", "ERR:")):
                ack = line
            else:
                print("Discarded unknown UART frame")
        except UnicodeError:
            print("Discarded non-ASCII UART frame")
    if len(rx) > 512:
        rx = b""
        print("UART line overflow")


def command(name, value=None):
    global seq, ack
    pump_uart()
    seq = (seq + 1) % 1000000000
    ack = None
    frame = "CMD:{}:{}".format(seq, name)
    if value is not None:
        frame += ":{}".format(value)
    uart.write((frame + "\n").encode())
    deadline = time.ticks_add(time.ticks_ms(), 250)
    expected = "PONG" if name == "PING" else "OK"
    while time.ticks_diff(deadline, time.ticks_ms()) > 0:
        pump_uart()
        if ack == "ACK:{}:{}".format(seq, expected):
            return ack
        if ack in ("ERR:{}:BAD_FORMAT".format(seq), "ERR:{}:OUT_OF_RANGE".format(seq)):
            raise ValueError("MCU rejected command")
        time.sleep_ms(2)
    raise OSError("MCU ACK timeout")


def controls(path, payload):
    if not isinstance(payload, dict) or not payload:
        raise ValueError("Expected nonempty JSON object")
    if path == "/api/lamp":
        fields = FIELDS
    elif path == "/api/alarm":
        fields = (("active", "ALARM", 0, 1),)
        payload = {k: v for k, v in payload.items() if k != "reason"}
    elif path == "/api/security":
        fields = (("armed", "ARM", 0, 1),)
    else:
        raise ValueError("Unknown control route")
    if not payload or any(k not in [f[0] for f in fields] for k in payload):
        raise ValueError("Unknown control field")
    commands = []
    for key, name, low, high in fields:
        if key not in payload:
            continue
        value = payload[key]
        if name in ("POWER", "ALARM", "ARM"):
            if type(value) is not bool:
                raise ValueError("Expected boolean")
            value = int(value)
        elif name == "MODE":
            if value not in MODES:
                raise ValueError("Invalid mode")
        elif type(value) is not int or not low <= value <= high:
            raise ValueError("Out of range")
        commands.append((name, value))
    return commands


def read_request(client):
    data = b""
    deadline = time.ticks_add(time.ticks_ms(), 900)
    while b"\r\n\r\n" not in data:
        if len(data) >= 4096 or time.ticks_diff(deadline, time.ticks_ms()) <= 0:
            raise ValueError("Header too large or timed out")
        chunk = client.recv(512)
        if not chunk:
            raise ValueError("Incomplete request")
        data += chunk
        pump_uart()
    header, body = data.split(b"\r\n\r\n", 1)
    lines = header.decode().split("\r\n")
    method, raw_path, _ = lines[0].split(" ", 2)
    path = raw_path.split("?", 1)[0]
    length = 0
    for line in lines[1:]:
        if line.lower().startswith("content-length:"):
            length = int(line.split(":", 1)[1])
    if not 0 <= length <= 2048:
        raise ValueError("Invalid body length")
    while len(body) < length:
        if time.ticks_diff(deadline, time.ticks_ms()) <= 0:
            raise ValueError("Request timed out")
        chunk = client.recv(min(512, length - len(body)))
        if not chunk:
            raise ValueError("Incomplete body")
        body += chunk
        pump_uart()
    return method, path, json.loads(body[:length].decode()) if length else {}


def respond(client, status, payload):
    body = json.dumps(payload).encode()
    header = ("HTTP/1.1 {}\r\nContent-Type: application/json\r\n"
              "Connection: close\r\nContent-Length: {}\r\n\r\n").format(status, len(body))
    client.sendall(header.encode() + body)


def handle(client):
    try:
        method, path, payload = read_request(client)
        if method == "GET" and path == "/api/state":
            result = command("PING")
        elif method == "POST" and path in ("/api/lamp", "/api/alarm", "/api/security"):
            result = None
            for name, value in controls(path, payload):
                result = command(name, value)
        else:
            respond(client, "404 Not Found", {"ok": False, "error": "Unknown route"})
            return
        pump_uart()
        fresh = telemetry_at is not None and time.ticks_diff(time.ticks_ms(), telemetry_at) < 3000
        respond(client, "200 OK", {"ok": True, "ack": result, "telemetry": telemetry if fresh else None})
    except (ValueError, UnicodeError):
        respond(client, "400 Bad Request", {"ok": False, "error": "Invalid request or MCU rejection"})
    except OSError:
        print("Gateway request or MCU timeout")
        try:
            respond(client, "503 Service Unavailable", {"ok": False, "error": "MCU unavailable"})
        except OSError:
            print("HTTP client disconnected")


def serve():
    wlan = network.WLAN(network.STA_IF)
    wlan.active(True)
    wlan.connect(config.WIFI_SSID, config.WIFI_PASSWORD)
    deadline = time.ticks_add(time.ticks_ms(), 15000)
    while not wlan.isconnected():
        if time.ticks_diff(deadline, time.ticks_ms()) <= 0:
            raise OSError("Wi-Fi connection timeout")
        pump_uart()
        time.sleep_ms(50)
    print("SmartLamp gateway ready at", wlan.ifconfig()[0])
    server = socket.socket()
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind(("0.0.0.0", 80))
    server.listen(2)
    server.settimeout(0.05)
    last_reconnect = time.ticks_ms()
    while True:
        pump_uart()
        if not wlan.isconnected():
            now = time.ticks_ms()
            if time.ticks_diff(now, last_reconnect) >= 5000:
                last_reconnect = now
                print("Wi-Fi dropped; reconnecting...")
                try:
                    wlan.connect(config.WIFI_SSID, config.WIFI_PASSWORD)
                except OSError:
                    print("Wi-Fi reconnect attempt failed")
            time.sleep_ms(50)
            continue
        try:
            client, _ = server.accept()
        except OSError as exc:
            if exc.args[0] not in (11, 110, 116):
                print("Accept error:", exc.args[0])
            continue
        try:
            client.settimeout(0.2)
            handle(client)
        except OSError:
            print("HTTP client error")
        finally:
            client.close()


if __name__ == "__main__":
    serve()
