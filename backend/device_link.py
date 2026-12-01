from __future__ import annotations

import logging
import json
import threading
import time
from typing import Callable
from urllib import error as urlerror
from urllib import request as urlrequest

import serial
import serial.tools.list_ports

from .protocol import parse_ack_line, parse_telemetry_line


_SERIAL_IDENTIFIERS = ("F055:9800", "0483:", "1A86:", "10C4:", "STM32", "CH340", "CP2102", "SILICON LABS")


def select_serial_port(ports=None, requested: str = "AUTO") -> str | None:
    if requested and requested.upper() != "AUTO":
        return requested
    available = list(serial.tools.list_ports.comports() if ports is None else ports)
    for port in available:
        description = " ".join(
            str(getattr(port, field, "") or "")
            for field in ("device", "description", "hwid", "manufacturer", "product")
        ).upper()
        if any(identifier in description for identifier in _SERIAL_IDENTIFIERS):
            return str(port.device)
    return None


def _http_route_for_frame(frame: str) -> tuple[str, dict] | None:
    parts = frame.rstrip("\n").split(":")
    if len(parts) < 3 or parts[0] != "CMD" or not parts[1].isdigit():
        raise ValueError("Invalid v2 command frame")
    command = parts[2]
    if command == "PING" and len(parts) == 3:
        return None
    if len(parts) != 4:
        raise ValueError("Invalid v2 command frame")
    value = parts[3]
    if command == "POWER" and value in {"0", "1"}:
        return "/api/lamp", {"power": value == "1"}
    if command == "BRIGHT" and value is not None and value.isdigit() and 0 <= int(value) <= 100:
        return "/api/lamp", {"brightness": int(value)}
    if command == "CCT" and value is not None and value.isdigit() and 2700 <= int(value) <= 6500:
        return "/api/lamp", {"cct": int(value)}
    if command == "MODE" and value in {"MANUAL", "AUTO", "FOCUS", "NIGHT"}:
        return "/api/lamp", {"mode": value}
    if command == "TARGET_LUX" and value is not None and value.isdigit() and 100 <= int(value) <= 800:
        return "/api/lamp", {"target_lux": int(value)}
    if command == "ALARM" and value in {"0", "1"}:
        return "/api/alarm", {"active": value == "1"}
    if command == "ARM" and value in {"0", "1"}:
        return "/api/security", {"armed": value == "1"}
    raise ValueError("Unsupported or invalid v2 command frame")


class DeviceLink:
    def __init__(
        self,
        esp32_url: str = "",
        serial_port: str = "AUTO",
        on_telemetry: Callable[[dict], None] | None = None,
        on_ack: Callable[[str], None] | None = None,
        logger: Callable[[str, str], None] | None = None,
        clock: Callable[[], float] = time.time,
    ):
        self.esp32_url = esp32_url.rstrip("/")
        self.requested_serial_port = serial_port
        self.on_telemetry = on_telemetry
        self.on_ack = on_ack
        self.logger = logger
        self.clock = clock
        self._lock = threading.RLock()
        self._serial = None
        self._serial_port: str | None = None
        self._esp32_connected = False
        self._active_transport = "demo"
        self._mcu_last_ack: str | None = None
        self._mcu_last_telemetry_at: float | None = None
        self._demo_mode = True
        self._serial_warning_reported = False
        self._stop = threading.Event()
        self._reader: threading.Thread | None = None

    def start(self) -> None:
        if self._reader and self._reader.is_alive():
            return
        self._stop.clear()
        self._reader = threading.Thread(target=self._reader_loop, name="smartlamp-serial", daemon=True)
        self._reader.start()

    def close(self) -> None:
        self._stop.set()
        reader = self._reader
        if reader and reader.is_alive() and reader is not threading.current_thread():
            reader.join(timeout=1.0)
        with self._lock:
            self._close_serial_locked()
            self._active_transport = "demo"
            self._demo_mode = True

    def configure(self, esp32_url: str | None = None, serial_port: str | None = None) -> None:
        with self._lock:
            if esp32_url is not None:
                self.esp32_url = esp32_url.rstrip("/")
                self._esp32_connected = False
            if serial_port is not None and serial_port != self.requested_serial_port:
                self.requested_serial_port = serial_port
                self._close_serial_locked()
                self._serial_warning_reported = False
            self._refresh_transport_locked()

    def send_command(self, frame: str) -> bool:
        if not isinstance(frame, str) or not frame.startswith("CMD:") or not frame.endswith("\n"):
            raise ValueError("send_command requires a complete v2 CMD frame")
        route = _http_route_for_frame(frame)

        with self._lock:
            url = self.esp32_url
        if url and route is not None:
            try:
                path, payload = route
                request = urlrequest.Request(
                    f"{url}{path}",
                    data=json.dumps(payload).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urlrequest.urlopen(request, timeout=1.5) as response:
                    response.read()
                with self._lock:
                    self._esp32_connected = True
                    self._active_transport = "esp32"
                    self._demo_mode = False
                return True
            except (urlerror.URLError, TimeoutError, OSError) as exc:
                with self._lock:
                    self._esp32_connected = False
                    self._log(f"ESP32 command failed; trying USB serial: {exc}", "WARN")
                    self._refresh_transport_locked()

        if self._ensure_serial():
            try:
                with self._lock:
                    device = self._serial
                if device is None:
                    return False
                device.write(frame.encode("ascii"))
                with self._lock:
                    self._active_transport = "serial"
                    self._demo_mode = False
                return True
            except (serial.SerialException, OSError, UnicodeEncodeError) as exc:
                with self._lock:
                    self._log(f"USB serial send failed; switching to demo_mode: {exc}", "ERROR")
                    self._close_serial_locked()
                    self._refresh_transport_locked()

        with self._lock:
            self._active_transport = "demo"
            self._demo_mode = True
            self._log("No usable ESP32 or USB serial link; command handled by demo_mode only.", "WARN")
        return False

    def snapshot(self) -> dict:
        with self._lock:
            return {
                "active_transport": self._active_transport,
                "serial_port": self._serial_port or self.requested_serial_port,
                "serial_connected": self._serial is not None and bool(getattr(self._serial, "is_open", True)),
                "esp32_url": self.esp32_url,
                "esp32_connected": self._esp32_connected,
                "mcu_last_ack": self._mcu_last_ack,
                "mcu_last_telemetry_at": self._mcu_last_telemetry_at,
                "demo_mode": self._demo_mode,
            }

    def _ensure_serial(self) -> bool:
        with self._lock:
            if self._serial is not None and bool(getattr(self._serial, "is_open", True)):
                return True
            requested = self.requested_serial_port
        try:
            port_name = select_serial_port(requested=requested)
        except (serial.SerialException, OSError) as exc:
            self._warn_serial_once(f"Serial port enumeration failed: {exc}")
            port_name = None
        if port_name is None:
            self._warn_serial_once("No STM32/CH340/CP2102 serial port detected; demo_mode remains active.")
            return False
        try:
            device = serial.Serial(port_name, 115200, timeout=0.2, write_timeout=1.0)
        except (serial.SerialException, OSError) as exc:
            self._warn_serial_once(f"Unable to open serial port {port_name}; demo_mode remains active: {exc}")
            return False
        with self._lock:
            self._serial = device
            self._serial_port = port_name
            self._serial_warning_reported = False
            self._refresh_transport_locked()
        self._log(f"Serial port {port_name} connected.", "INFO")
        return True

    def _reader_loop(self) -> None:
        while not self._stop.is_set():
            if not self._ensure_serial():
                self._stop.wait(1.0)
                continue
            with self._lock:
                device = self._serial
            if device is None:
                continue
            try:
                raw = device.readline()
            except (serial.SerialException, OSError) as exc:
                with self._lock:
                    self._log(f"Serial receive failed; demo_mode active: {exc}", "ERROR")
                    self._close_serial_locked()
                    self._refresh_transport_locked()
                continue
            if not raw:
                continue
            try:
                line = raw.decode("ascii").rstrip("\r\n")
                if line.startswith("TEL:"):
                    telemetry = parse_telemetry_line(line)
                    with self._lock:
                        self._mcu_last_telemetry_at = self.clock()
                    if self.on_telemetry:
                        self.on_telemetry(telemetry)
                else:
                    acknowledgement = parse_ack_line(line)
                    with self._lock:
                        self._mcu_last_ack = line
                    if self.on_ack:
                        self.on_ack(line)
                    if acknowledgement["type"] == "ERR":
                        self._log(f"MCU rejected command: {line}", "WARN")
            except (UnicodeDecodeError, ValueError) as exc:
                self._log(f"Discarding invalid serial frame: {exc}", "WARN")

    def _close_serial_locked(self) -> None:
        device = self._serial
        self._serial = None
        self._serial_port = None
        if device is not None and bool(getattr(device, "is_open", True)):
            device.close()

    def _refresh_transport_locked(self) -> None:
        serial_connected = self._serial is not None and bool(getattr(self._serial, "is_open", True))
        if self._esp32_connected:
            self._active_transport = "esp32"
            self._demo_mode = False
        elif serial_connected:
            self._active_transport = "serial"
            self._demo_mode = False
        else:
            self._active_transport = "demo"
            self._demo_mode = True

    def _warn_serial_once(self, message: str) -> None:
        with self._lock:
            if self._serial_warning_reported:
                return
            self._serial_warning_reported = True
        self._log(message, "WARN")

    def _log(self, message: str, level: str) -> None:
        if self.logger:
            self.logger(message, level)
        else:
            numeric_level = getattr(logging, level, logging.INFO)
            logging.getLogger("smartlamp.device_link").log(numeric_level, message)
