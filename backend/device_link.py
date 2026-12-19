from __future__ import annotations

import logging
import math
import os
from collections import deque
from dataclasses import dataclass, field
import re
import socket
import threading
import time
from typing import Callable

from flask import g, has_request_context

import serial
import serial.tools.list_ports

from .config_store import parse_esp32_endpoint
from .protocol import CommandBuilder, parse_ack_line, parse_telemetry_line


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


ACK_TIMEOUT = 0.30
_MAX_LINE = 180
_CMD_PATTERN = re.compile(r"CMD:([0-9]{1,10}):([A-Z_]+)(?::([A-Z0-9_]+))?\n")


@dataclass
class PendingAck:
    connection: object
    expected: str
    event: threading.Event = field(default_factory=threading.Event)
    result: str | None = None


@dataclass(frozen=True)
class Target:
    device_id: str
    transport: str
    connection: object = None


def record_sample(runtime, telemetry, now, sample_time):
    if sample_time - runtime.get('sample_time', sample_time) >= 3.0:
        runtime.pop('history', None)
    runtime.update(telemetry=telemetry, telemetry_at=now, sample_time=sample_time)
    if telemetry['lux'] is not None:
        runtime.setdefault('history', deque(maxlen=60)).append({
            't': time.strftime('%H:%M:%S', time.localtime(now)), 'lux':telemetry['lux'],
            'brightness':telemetry['brightness'], 'cct':telemetry['cct']})


def fresh_sample(runtime, now):
    if 'sample_time' not in runtime or not 0 <= now - runtime['sample_time'] < 3.0:
        runtime.pop('telemetry', None)
        runtime.pop('history', None)
    return runtime


class DeviceLink:
    def __init__(self, esp32_url: str = "", serial_port: str = "AUTO",
                 on_telemetry: Callable[[dict], None] | None = None,
                 on_ack: Callable[[str], None] | None = None,
                 logger: Callable[[str, str], None] | None = None,
                 clock: Callable[[], float] = time.time, *, ack_timeout=None,
                 cloud_gateway=None, active_device_id="lamp-main"):
        self.ack_timeout = float(os.getenv("SMARTLAMP_ACK_TIMEOUT", ACK_TIMEOUT) if ack_timeout is None else ack_timeout)
        if not math.isfinite(self.ack_timeout) or self.ack_timeout <= 0:
            raise ValueError("ACK timeout must be positive and finite")
        self.cloud_gateway, self.active_device_id = cloud_gateway, active_device_id
        self.esp32_url = esp32_url
        self._endpoint = parse_esp32_endpoint(esp32_url)
        self.requested_serial_port = serial_port
        self.on_telemetry, self.on_ack, self.logger, self.clock = on_telemetry, on_ack, logger, clock
        self._lock = threading.RLock()
        self._condition = threading.Condition(self._lock)
        self._queue = deque()
        self._batches = [threading.RLock() for _ in range(32)]
        self._stop = threading.Event()
        self._workers = set()
        self._running = False
        self._tcp = self._serial = None
        self._serial_port = None
        self._serial_ready = self._esp32_connected = False
        self._connect_locks = {name: threading.Lock() for name in ("esp32", "serial")}
        self._write_locks = {name: threading.Lock() for name in ("esp32", "serial")}
        self._heartbeat = CommandBuilder(initial_seq=1000000000)
        self.pending_acks: dict[int, PendingAck] = {}
        self.breaker_cooldown = 5.0
        self._breaker_until = 0.0
        self._mcu_last_ack = self._mcu_last_telemetry_at = None
        self._serial_warning_reported = False
        self._samples = {'esp32':{}, 'serial':{}}
        self._had_local_link = False

    def _launch(self, name, target, *args):
        def run():
            try:
                target(*args)
            finally:
                with self._lock:
                    self._workers.discard(threading.current_thread())

        thread = threading.Thread(name=name, target=run, daemon=True)
        self._workers.add(thread)
        thread.start()

    def start(self):
        with self._lock:
            if self._running:
                return
            self._stop.clear()
            self._running = True
            self._launch("smartlamp-cmd-tx", self._command_loop)
            if not self.cloud_gateway:
                self._launch("smartlamp-heartbeat", self._heartbeat_loop, "esp32")
                self._launch("smartlamp-serial-heartbeat", self._heartbeat_loop, "serial")

    def close(self):
        with self._condition:
            self._stop.set()
            self._running = False
            self._queue.clear()
            self._condition.notify_all()
            self._disconnect("esp32", self._tcp)
            self._disconnect("serial", self._serial)
            workers = list(self._workers)
        for worker in workers:
            if worker is not threading.current_thread():
                worker.join(timeout=1.0)

    def configure(self, esp32_url=None, serial_port=None):
        endpoint = parse_esp32_endpoint(esp32_url) if esp32_url is not None else None
        with self._lock:
            if esp32_url is not None:
                self.esp32_url = esp32_url
                if endpoint != self._endpoint:
                    self._disconnect("esp32", self._tcp)
                    self._endpoint = endpoint
                    self._breaker_until = 0.0
            if serial_port is not None and serial_port != self.requested_serial_port:
                self._disconnect("serial", self._serial)
                self.requested_serial_port = serial_port
                self._serial_warning_reported = False

    @staticmethod
    def _frame_info(frame):
        match = _CMD_PATTERN.fullmatch(frame) if isinstance(frame, str) else None
        if not match or len(frame) > _MAX_LINE or int(match[1]) > 0xffffffff:
            raise ValueError("send_command requires a complete v2 CMD frame")
        return int(match[1]), "PONG" if match[2] == "PING" else "OK"

    def bind(self, device_id):
        gateway = self.cloud_gateway
        if gateway:
            session = gateway.session_for(device_id)
            if session:
                return Target(device_id, 'cloud', session)
            # No device identity in the legacy UART/LAN protocol. A lost
            # authenticated cloud link is never proof of local ownership.
            return Target(device_id, 'offline')
        if device_id != 'lamp-main':
            return Target(device_id, 'offline')
        with self._lock:
            if self._tcp is not None and self._esp32_connected:
                return Target(device_id, 'esp32', self._tcp)
            if self._serial is not None and self._serial_ready:
                return Target(device_id, 'serial', self._serial)
            if self._tcp is not None:
                return Target(device_id, 'esp32', self._tcp)
            configured = (self._endpoint or self._had_local_link or self._serial is not None
                          or self.requested_serial_port.upper() != 'AUTO')
            return Target(device_id, 'offline' if configured else 'demo')

    def target(self):
        if has_request_context() and hasattr(g, 'target'):
            return g.target
        return self.bind(self._active_id())

    def batch_lock(self, target):
        return self._batches[hash(target.device_id) % len(self._batches)]

    def enqueue_command(self, frame, *, coalesce_key=None, target=None):
        """Safely enqueue before start(); start() drains the queue in FIFO order."""
        self._frame_info(frame)
        if target is None and (self.cloud_gateway or self._tcp or self._serial or callable(self.active_device_id)):
            target = self.target()
        with self._condition:
            if self._stop.is_set():
                return
            if coalesce_key is not None:
                for i, (key, _, queued_id) in enumerate(self._queue):
                    if key == coalesce_key and queued_id == target:
                        self._queue[i] = (coalesce_key, frame, target)
                        return
            self._queue.append((coalesce_key, frame, target))
            self._condition.notify()

    def _command_loop(self):
        while True:
            with self._condition:
                self._condition.wait_for(lambda: self._queue or self._stop.is_set())
                if self._stop.is_set():
                    return
                _, frame, target = self._queue.popleft()
            if target is None:
                self.send_command(frame)
            else:
                if not self.send_command(frame, target) and target.transport != "demo":
                    self._log(f'Queued command not confirmed for {target.device_id}: {frame.strip()}', 'WARN')

    def _connection(self, transport):
        attr = "_tcp" if transport == "esp32" else "_serial"
        with self._lock:
            current = getattr(self, attr)
            if self._stop.is_set():
                return None
            if transport == "esp32" and (not self._endpoint or time.monotonic() < self._breaker_until):
                return None
            if current is not None:
                return current
        with self._connect_locks[transport]:
            with self._lock:
                current = getattr(self, attr)
                endpoint, requested = self._endpoint, self.requested_serial_port
                if self._stop.is_set():
                    return None
                if transport == "esp32" and (not endpoint or time.monotonic() < self._breaker_until):
                    return None
                if current is not None:
                    return current
            try:
                if transport == "esp32":
                    connection = socket.create_connection(endpoint, timeout=self.ack_timeout)
                    connection.settimeout(0.1)
                else:
                    port = select_serial_port(requested=requested)
                    if port is None:
                        return None
                    connection = serial.Serial(port, 115200, timeout=0.05, write_timeout=self.ack_timeout)
            except OSError as exc:
                with self._lock:
                    if transport == "esp32" and endpoint == self._endpoint and not self._stop.is_set():
                        self._open_breaker(type(exc).__name__)
                    elif transport == "serial" and not self._serial_warning_reported:
                        self._serial_warning_reported = True
                        self._log(f"USB connection failed: {type(exc).__name__}", "WARN")
                return None
            with self._lock:
                stale = (endpoint != self._endpoint if transport == "esp32" else requested != self.requested_serial_port)
                if stale or self._stop.is_set():
                    self._close_io(connection)
                    return None
                setattr(self, attr, connection)
                self._had_local_link = True
                if transport == "serial":
                    self._serial_port = port
                    self._serial_warning_reported = False
                self._launch("smartlamp-tcp" if transport == "esp32" else "smartlamp-serial",
                             self._receive_loop, transport, connection)
                return connection

    def _open_breaker(self, reason):
        self._esp32_connected = False
        self._breaker_until = time.monotonic() + self.breaker_cooldown
        self._log(f"ESP32 offline; circuit opened ({reason}).", "WARN")

    def _close_io(self, connection):
        try:
            connection.close()
        except OSError as exc:
            self._log(f"Transport close failed: {type(exc).__name__}", "WARN")

    def _disconnect(self, transport, connection, reason=None):
        with self._lock:
            attr = "_tcp" if transport == "esp32" else "_serial"
            if connection is None or getattr(self, attr) is not connection:
                return
            setattr(self, attr, None)
            self._samples[transport].clear()
            self._mcu_last_ack = self._mcu_last_telemetry_at = None
            if transport == "esp32":
                self._esp32_connected = False
                if reason:
                    self._open_breaker(reason)
            else:
                self._serial_ready = False
                self._serial_port = None
                if reason:
                    self._log(f"USB serial disconnected ({reason}).", "WARN")
            for pending in self.pending_acks.values():
                if pending.connection is connection and pending.result is None:
                    pending.result = "disconnected"
                    pending.event.set()
            self._close_io(connection)

    def _exchange(self, transport, connection, frame, seq, expected):
        pending = PendingAck(connection, expected)
        with self._lock:
            current = self._tcp if transport == "esp32" else self._serial
            if current is not connection or self._stop.is_set():
                return "not_sent"
            if seq in self.pending_acks:
                raise ValueError("Command sequence is already pending")
            self.pending_acks[seq] = pending
        try:
            for attempt in range(1 if expected == "PONG" else 2):
                if pending.event.is_set():
                    return pending.result
                try:
                    with self._write_locks[transport]:
                        data = frame.encode("ascii")
                        if transport == "esp32":
                            connection.sendall(data)
                        elif connection.write(data) != len(data):
                            raise OSError("short serial write")
                except OSError as exc:
                    self._disconnect(transport, connection, type(exc).__name__)
                    return "disconnected"
                if pending.event.wait(self.ack_timeout):
                    return pending.result
                self._log(f"{transport} ACK timeout: seq={seq}, attempt={attempt + 1}", "WARN")
            self._disconnect(transport, connection, "ACK timeout")
            return "timeout"
        finally:
            with self._lock:
                del self.pending_acks[seq]

    def _active_id(self):
        return self.active_device_id() if callable(self.active_device_id) else self.active_device_id

    def send_command(self, frame, target=None):
        if target is None and not self.cloud_gateway and not has_request_context():
            return self._send_for_device(frame, self._active_id())
        target = target or self.target()
        with self.batch_lock(target):
            return self.send_bound(frame, target) == "ack"

    def send_bound(self, frame, target):
        seq, expected = self._frame_info(frame)
        if target.transport == 'cloud':
            return self.cloud_gateway.exchange(target.device_id, target.connection, frame)
        if target.transport in ('esp32', 'serial'):
            return self._exchange(target.transport, target.connection, frame, seq, expected)
        return 'simulated' if target.transport == 'demo' else 'not_sent'

    def execute(self, frames, target=None):
        """Stop at first unconfirmed command; never send the remainder elsewhere."""
        target = target or self.target()
        results = []
        failed = False
        with self.batch_lock(target):
            for frame in frames:
                seq, _ = self._frame_info(frame)
                raw = 'not_sent' if failed else self.send_bound(frame, target)
                status = {'ack': 'confirmed', 'err': 'rejected', 'simulated': 'simulated',
                          'not_sent': 'not_sent'}.get(raw, 'unknown')
                failed = status not in ('confirmed', 'simulated')
                results.append(dict(seq=seq, status=status))
        status = 'partial' if failed and results[0]['status'] == 'confirmed' else results[0]['status']
        if failed:
            self._log(f'Control {target.device_id}: {status} {results}', 'WARN')
        return dict(device_id=target.device_id, status=status, commands=results)

    def _send_for_device(self, frame, device_id):
        if self.cloud_gateway or device_id != 'lamp-main':
            return self.send_command(frame, self.bind(device_id))
        seq, expected = self._frame_info(frame)
        for transport in ('esp32', 'serial'):
            connection = self._connection(transport)
            if connection is not None:
                return self._exchange(transport, connection, frame, seq, expected) == 'ack'
        self._log('No MCU link confirmed command.', 'WARN')
        return False

    def _heartbeat_loop(self, transport):
        while not self._stop.is_set():
            connection = self._connection(transport)
            if connection is not None:
                frame = self._heartbeat.build_ping()
                seq, expected = self._frame_info(frame)
                self._exchange(transport, connection, frame, seq, expected)
            self._stop.wait(1.0)

    def _receive_loop(self, transport, connection):
        line = bytearray()
        overflow = False
        try:
            while not self._stop.is_set():
                with self._lock:
                    if (self._tcp if transport == "esp32" else self._serial) is not connection:
                        return
                try:
                    data = connection.recv(512) if transport == "esp32" else connection.readline()
                except socket.timeout:
                    continue
                if not data:
                    if transport == "esp32":
                        self._disconnect(transport, connection, "peer closed")
                        return
                    continue
                for byte in data:
                    if byte == 10:
                        if not overflow:
                            try:
                                self._receive_frame(line.decode("ascii").removesuffix("\r"), transport, connection)
                            except (UnicodeError, ValueError):
                                self._log(f"Discarding invalid {transport} frame", "WARN")
                        line.clear()
                        overflow = False
                    elif not overflow:
                        if len(line) >= _MAX_LINE:
                            overflow = True
                            self._log(f"Discarding oversized {transport} frame", "WARN")
                        else:
                            line.append(byte)
        except OSError as exc:
            self._disconnect(transport, connection, type(exc).__name__)

    def _receive_frame(self, line, transport, connection=None):
        telemetry = parse_telemetry_line(line) if line.startswith(("TEL:", "TEL2:")) else None
        ack = parse_ack_line(line) if telemetry is None else None
        if ack and ((ack["type"] == "ACK" and ack["status"] not in {"OK", "PONG"})
                    or (ack["type"] == "ERR" and ack["code"] not in {"BAD_FORMAT", "OUT_OF_RANGE"})):
            raise ValueError("Invalid MCU response")
        with self._lock:
            current = self._tcp if transport == "esp32" else self._serial
            if connection is not None and current is not connection:
                return
            if telemetry is not None:
                self._had_local_link = True
                record_sample(self._samples[transport], telemetry, self.clock(), time.monotonic())
                if transport == "serial":
                    self._serial_ready = True
                if transport == "esp32" or not self._esp32_connected:
                    self._mcu_last_telemetry_at = self.clock()
                    if self.on_telemetry:
                        self.on_telemetry(telemetry)
                return
            self._mcu_last_ack = line
            if self.on_ack:
                self.on_ack(line)
            pending = self.pending_acks.get(ack["seq"])
            if pending and pending.connection is connection and not pending.event.is_set():
                if ack["type"] == "ERR":
                    pending.result = "err"
                elif ack["status"] == pending.expected:
                    pending.result = "ack"
                    if transport == "esp32":
                        self._esp32_connected = True
                        self._breaker_until = 0.0
                    else:
                        self._serial_ready = True
                if pending.result is not None:
                    self._had_local_link = True
                    self._samples[transport]['last_ack'] = line
                    pending.event.set()
            if ack["type"] == "ERR":
                self._log("MCU rejected command: " + ack["code"], "WARN")

    def local_runtime(self, transport):
        with self._lock:
            data = self._samples.get(transport, {}).copy()
            data['history'] = list(data.get('history', ()))
            return fresh_sample(data, time.monotonic())

    def snapshot(self, device_id=None):
        gateway = self.cloud_gateway
        ids = gateway.connected_device_ids() if gateway else []
        device_id = self._active_id() if device_id is None else device_id
        runtime = gateway.device_runtime(device_id) if gateway else {}
        cloud = runtime.get("online", False)
        with self._lock:
            local = not gateway and device_id == 'lamp-main'
            active = ('cloud' if cloud else 'esp32' if local and self._esp32_connected else
                      'serial' if local and self._serial_ready else
                      'esp32' if local and self._tcp is not None else
                      'serial' if local and self._serial is not None else 'demo')
            return {
                "active_transport": active,
                "serial_port": self._serial_port or self.requested_serial_port,
                "serial_connected": local and self._serial is not None,
                "esp32_url": self.esp32_url,
                "esp32_connected": cloud or (local and self._esp32_connected),
                "mcu_last_ack": runtime.get("last_ack") if not local else self._mcu_last_ack,
                "mcu_last_telemetry_at": runtime.get("telemetry_at") if not local else self._mcu_last_telemetry_at,
                "cloud_gateway_enabled": gateway is not None,
                "cloud_tcp_port": gateway.bound_port if gateway else None,
                "cloud_connected_devices": ids,
                "demo_mode": active == "demo",
            }

    def _log(self, message, level):
        if self.logger:
            self.logger(message, level)
        else:
            logging.getLogger("smartlamp.device_link").log(getattr(logging, level, logging.INFO), message)
