from __future__ import annotations

import re
from threading import Lock
from typing import Any


MODES = {"MANUAL", "AUTO", "FOCUS", "NIGHT"}
TELEMETRY_FIELDS = (
    "power",
    "bright",
    "cct",
    "lux",
    "target_lux",
    "mode",
    "presence",
    "alarm",
    "armed",
)


class CommandBuilder:
    def __init__(self, initial_seq: int = 0):
        if isinstance(initial_seq, bool) or not isinstance(initial_seq, int) or initial_seq < 0:
            raise ValueError("initial_seq must be a non-negative integer")
        self._seq = initial_seq
        self._lock = Lock()

    def _encode(self, command: str, value: str | int | None = None) -> str:
        with self._lock:
            self._seq += 1
            suffix = "" if value is None else f":{value}"
            return f"CMD:{self._seq}:{command}{suffix}\n"

    def build_power(self, value: bool | int) -> str:
        return self._encode("POWER", _binary(value))

    def build_brightness(self, value: int) -> str:
        return self._bounded("BRIGHT", value, 0, 100)

    def build_cct(self, value: int) -> str:
        return self._bounded("CCT", value, 2700, 6500)

    def build_mode(self, value: str) -> str:
        if not isinstance(value, str) or value not in MODES:
            raise ValueError("mode must be MANUAL, AUTO, FOCUS, or NIGHT")
        return self._encode("MODE", value)

    def build_target_lux(self, value: int) -> str:
        return self._bounded("TARGET_LUX", value, 100, 800)

    def build_alarm(self, value: bool | int) -> str:
        return self._encode("ALARM", _binary(value))

    def build_arm(self, value: bool | int) -> str:
        return self._encode("ARM", _binary(value))

    def build_ping(self) -> str:
        return self._encode("PING")

    def _bounded(self, command: str, value: int, low: int, high: int) -> str:
        if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
            raise ValueError(f"{command} must be an integer from {low} to {high}")
        return self._encode(command, value)


def _binary(value: bool | int) -> int:
    if value is True:
        return 1
    if value is False:
        return 0
    if isinstance(value, int) and not isinstance(value, bool) and value in (0, 1):
        return value
    raise ValueError("binary value must be 0 or 1")


def parse_ack_line(line: str) -> dict[str, Any]:
    text = _line_text(line)
    match = re.fullmatch(r"ACK:(\d+):([A-Z_]+)", text)
    if match:
        return {"type": "ACK", "seq": int(match.group(1)), "status": match.group(2)}
    match = re.fullmatch(r"ERR:(\d+):([A-Z_]+)", text)
    if match:
        return {"type": "ERR", "seq": int(match.group(1)), "code": match.group(2)}
    raise ValueError("Invalid ACK/ERR frame")


def parse_telemetry_line(line: str) -> dict[str, Any]:
    text = _line_text(line)
    invalid_lux = text.startswith('TEL2:')
    if invalid_lux:
        if not text.endswith(',lux_valid=0'):
            raise ValueError('TEL2 requires lux_valid=0')
        text = 'TEL:' + text[5:].removesuffix(',lux_valid=0')
    if not text.startswith("TEL:"):
        raise ValueError("Telemetry frame must start with TEL:")
    pairs = text[4:].split(",")
    if len(pairs) != len(TELEMETRY_FIELDS):
        raise ValueError("Telemetry frame has an invalid field count")
    values: dict[str, str] = {}
    for pair, expected in zip(pairs, TELEMETRY_FIELDS):
        key, separator, value = pair.partition("=")
        if not separator or key != expected or not value:
            raise ValueError("Telemetry fields are missing, extra, or out of order")
        values[key] = value

    integers: dict[str, int] = {}
    for key in ("power", "bright", "cct", "lux", "target_lux", "presence", "alarm", "armed"):
        if not values[key].isdigit():
            raise ValueError(f"Telemetry field {key} must be an integer")
        integers[key] = int(values[key])

    _range(integers["power"], 0, 1, "power")
    _range(integers["bright"], 0, 100, "bright")
    _range(integers["cct"], 2700, 6500, "cct")
    if integers["lux"] < 0 or (invalid_lux and values["lux"] != "0"):
        raise ValueError("Telemetry field lux is out of range")
    _range(integers["target_lux"], 100, 800, "target_lux")
    for key in ("presence", "alarm", "armed"):
        _range(integers[key], 0, 1, key)
    if values["mode"] not in MODES:
        raise ValueError("Telemetry mode is invalid")

    return {
        "power": bool(integers["power"]),
        "brightness": integers["bright"],
        "cct": integers["cct"],
        "lux": None if invalid_lux else integers["lux"],
        "target_lux": integers["target_lux"],
        "mode": values["mode"],
        "presence": bool(integers["presence"]),
        "alarm": bool(integers["alarm"]),
        "armed": bool(integers["armed"]),
    }


def _range(value: int, low: int, high: int, name: str) -> None:
    if not low <= value <= high:
        raise ValueError(f"Telemetry field {name} is out of range")


def _line_text(line: str) -> str:
    if not isinstance(line, str):
        raise ValueError("Frame must be text")
    text = line.removesuffix("\n").removesuffix("\r")
    if not text or "\n" in text or "\r" in text:
        raise ValueError("Frame must contain exactly one line")
    return text
