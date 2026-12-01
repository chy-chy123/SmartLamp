# SmartLamp ESP32 MicroPython Wi-Fi gateway.
# Copy config.example.py to config.py, fill Wi-Fi credentials, then upload both.

import json
import socket
import time

import network
from machine import UART

try:
    import config
except ImportError:
    class config:
        WIFI_SSID = ""
        WIFI_PASSWORD = ""
        F407_UART_ID = 1
        F407_UART_TX = 17
        F407_UART_RX = 16
        F407_BAUDRATE = 115200
        GPS_UART_ID = 2
        GPS_UART_TX = 25
        GPS_UART_RX = 26
        GPS_BAUDRATE = 9600
        DEVICE_NAME = "SmartLamp-ESP32"


state = {
    "device": config.DEVICE_NAME,
    "lamp": False,
    "brightness": 80,
    "security_armed": False,
    "last_f407_ack": "none",
    "last_location": None,
    "wifi_ip": "0.0.0.0",
}


f407 = UART(
    config.F407_UART_ID,
    baudrate=config.F407_BAUDRATE,
    tx=config.F407_UART_TX,
    rx=config.F407_UART_RX,
    timeout=100,
)

gps = UART(
    config.GPS_UART_ID,
    baudrate=config.GPS_BAUDRATE,
    tx=config.GPS_UART_TX,
    rx=config.GPS_UART_RX,
    timeout=0,
)


def connect_wifi():
    """Connect ESP32 to Wi-Fi and return its LAN IP address."""
    wlan = network.WLAN(network.STA_IF)
    wlan.active(True)
    if not wlan.isconnected():
        wlan.connect(config.WIFI_SSID, config.WIFI_PASSWORD)
        start = time.time()
        while not wlan.isconnected() and time.time() - start < 15:
            time.sleep(0.3)
    if wlan.isconnected():
        state["wifi_ip"] = wlan.ifconfig()[0]
    return state["wifi_ip"]


def send_f407(line):
    """Send one newline protocol command to STM32F407 and read an ACK."""
    f407.write((line.strip() + "\n").encode())
    time.sleep(0.08)
    ack = f407.readline()
    if ack:
        state["last_f407_ack"] = ack.decode().strip()
    else:
        state["last_f407_ack"] = "no_ack"
    return state["last_f407_ack"]


def nmea_to_decimal(raw_value, hemisphere):
    """Convert NMEA coordinates to decimal degrees."""
    number = float(raw_value)
    degrees = int(number // 100)
    minutes = number - degrees * 100
    value = degrees + minutes / 60
    return -value if hemisphere in ("S", "W") else value


def parse_gprmc(sentence):
    """Parse a GPS $GPRMC sentence from NEO-6M/ATGM336H modules."""
    parts = sentence.strip().split(",")
    if len(parts) < 7 or not parts[0].endswith("RMC") or parts[2] != "A":
        return None
    return {
        "lat": round(nmea_to_decimal(parts[3], parts[4]), 6),
        "lon": round(nmea_to_decimal(parts[5], parts[6]), 6),
        "source": "gps",
        "raw": sentence.strip(),
        "updated_at": time.time(),
    }


def poll_gps():
    """Read available GPS lines and keep the newest valid location."""
    while gps.any():
        line = gps.readline()
        if not line:
            return
        try:
            text = line.decode().strip()
        except UnicodeError:
            continue
        if text.startswith("$GPRMC") or text.startswith("$GNRMC"):
            parsed = parse_gprmc(text)
            if parsed:
                state["last_location"] = parsed


def parse_http_request(client):
    """Read a minimal HTTP request and JSON body from a socket."""
    raw = client.recv(2048)
    if not raw:
        return "GET", "/", {}
    head, _, body = raw.partition(b"\r\n\r\n")
    lines = head.decode().split("\r\n")
    method, path, _ = lines[0].split(" ", 2)
    length = 0
    for line in lines[1:]:
        if line.lower().startswith("content-length:"):
            length = int(line.split(":", 1)[1].strip())
    while len(body) < length:
        body += client.recv(1024)
    payload = json.loads(body.decode() or "{}") if body else {}
    return method, path, payload


def response(client, status, payload):
    """Write a JSON HTTP response."""
    body = json.dumps(payload).encode()
    client.send(b"HTTP/1.1 " + status + b"\r\n")
    client.send(b"Content-Type: application/json\r\n")
    client.send(b"Connection: close\r\n")
    client.send(b"Content-Length: " + str(len(body)).encode() + b"\r\n\r\n")
    client.send(body)


def handle_lamp(payload):
    """Map PC HTTP lamp commands to F407 UART protocol."""
    command = payload.get("command")
    if command == "on":
        state["lamp"] = True
        ack = send_f407("L:1")
    elif command == "off":
        state["lamp"] = False
        ack = send_f407("L:0")
    elif command == "brightness":
        value = max(0, min(100, int(payload.get("brightness", 80))))
        state["brightness"] = value
        state["lamp"] = value > 0
        ack = send_f407("B:" + str(value))
    elif command == "alarm":
        ack = send_f407("A:1")
    else:
        return False, {"ok": False, "error": "invalid command"}
    return True, {"ok": True, "ack": ack, "status": state}


def handle_client(client):
    """Route the tiny HTTP API."""
    method, path, payload = parse_http_request(client)
    poll_gps()
    if method == "POST" and path == "/api/lamp":
        ok, data = handle_lamp(payload)
        response(client, b"200 OK" if ok else b"400 Bad Request", data)
    elif method == "POST" and path == "/api/security":
        state["security_armed"] = bool(payload.get("armed"))
        response(client, b"200 OK", {"ok": True, "status": state})
    elif method == "GET" and path == "/api/status":
        response(client, b"200 OK", {"ok": True, "status": state})
    elif method == "GET" and path == "/api/location":
        response(client, b"200 OK", {"ok": True, "location": state["last_location"]})
    else:
        response(client, b"404 Not Found", {"ok": False, "error": "not found"})


def serve():
    """Start the ESP32 HTTP server on port 80."""
    ip = connect_wifi()
    print("SmartLamp ESP32 ready at http://" + ip)
    sock = socket.socket()
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("0.0.0.0", 80))
    sock.listen(2)
    while True:
        poll_gps()
        client, _addr = sock.accept()
        try:
            handle_client(client)
        finally:
            client.close()


serve()
