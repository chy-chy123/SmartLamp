from dataclasses import dataclass, field
import logging
import re
import socket
import threading
import time

from .device_link import DeviceLink, PendingAck, fresh_sample, record_sample
from .protocol import CommandBuilder, parse_ack_line, parse_telemetry_line

AUTH = re.compile(rb"AUTH:([A-Za-z0-9_-]{1,32}):([A-Za-z0-9._-]{8,128})")


@dataclass
class Session:
    sock: socket.socket
    write_lock: object = field(default_factory=threading.Lock)
    pending: dict = field(default_factory=dict)
    closed: threading.Event = field(default_factory=threading.Event)


class CloudDeviceGateway:
    heartbeat_interval = 2.0

    def __init__(self, registry, host="0.0.0.0", port=9000, ack_timeout=1.5,
                 on_telemetry=None, on_ack=None, on_status_change=None, logger=None, clock=time.time,
                 max_connections: int = 64):
        self.monotonic = time.monotonic
        self.max_connections = max_connections
        self._auth_lock = threading.Lock()
        self.registry, self.host, self.port, self.ack_timeout = registry, host, port, ack_timeout
        self.on_telemetry, self.on_ack, self.on_status_change = on_telemetry, on_ack, on_status_change
        self.logger, self.clock = logger, clock
        self.bound_port = None
        self._lock = threading.RLock()
        self._listener = None
        self._sockets, self._workers = set(), set()
        self._sessions, self._runtime = {}, {}
        self._builder = CommandBuilder(initial_seq=2000000000)

    def _log(self, message, level="WARN"):
        if self.logger:
            self.logger(message, level)
        else:
            logging.getLogger(__name__).log(getattr(logging, level), message)

    def _launch(self, target, *args):
        def run():
            try:
                target(*args)
            finally:
                with self._lock:
                    self._workers.discard(threading.current_thread())
        with self._lock:
            worker = threading.Thread(target=run, daemon=True)
            self._workers.add(worker)
            worker.start()

    def start(self):
        with self._lock:
            if self._listener is not None:
                return
            listener = socket.socket()
            try:
                listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                listener.bind((self.host, self.port))
                listener.listen()
                listener.settimeout(0.25)
            except OSError:
                listener.close()
                raise
            self._listener = listener
            self.bound_port = listener.getsockname()[1]
            self._launch(self._accept, listener)

    def _accept(self, listener):
        while True:
            try:
                sock, _ = listener.accept()
            except socket.timeout:
                continue
            except OSError as exc:
                if self._listener is listener:
                    self._log(f"Cloud accept failed: {type(exc).__name__}")
                return
            with self._lock:
                stopped = self._listener is not listener
                if not stopped and len(self._sockets) < self.max_connections:
                    # Count unauthenticated connections too, before creating a worker.
                    self._sockets.add(sock)
                    self._launch(self._serve, listener, sock)
                    continue
            if not stopped:
                self._log("Cloud connection limit reached; rejected new socket.")
            sock.close()
            if stopped:
                return

    def _authenticate(self, sock):
        line = bytearray()
        deadline = time.monotonic() + 3.0
        try:
            while len(line) < 180:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError
                sock.settimeout(remaining)
                char = sock.recv(1)
                if not char or char == b"\n":
                    break
                line.extend(char)
        except TimeoutError:
            sock.settimeout(0.25)
            sock.sendall(b"AUTH_ERR:UNAUTHORIZED\n")
            return None
        sock.settimeout(0.25)
        match = AUTH.fullmatch(line.rstrip(b"\r")) if char == b"\n" else None
        if not match:
            sock.sendall(b"AUTH_ERR:BAD_FORMAT\n")
            sock.shutdown(socket.SHUT_WR)
            return None
        return tuple(part.decode("ascii") for part in match.groups())

    def _serve(self, listener, sock):
        device_id = session = None
        try:
            credentials = self._authenticate(sock)
            if not credentials:
                return
            device_id, token = credentials
            try:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
            except OSError as exc:
                self._log(f"Cloud keepalive unavailable: {type(exc).__name__}")

            candidate = Session(sock)
            # Serialize the first write with commands, never with other devices' I/O.
            with candidate.write_lock:
                # Token rotation/deletion must not race verification and publication.
                with self._auth_lock:
                    if self.registry.verify_token(device_id, token):
                        with self._lock:
                            if self._listener is not listener:
                                return
                            old = self._sessions.get(device_id)
                            session = self._sessions[device_id] = candidate
                            self._runtime[device_id] = dict(online=True, last_seen_at=self.clock())
                if session is None:
                    sock.sendall(b"AUTH_ERR:UNAUTHORIZED\n")
                    return
                if old:
                    self._terminate(old)
                sock.sendall(f"AUTH_OK:{device_id}\n".encode("ascii"))
            with self._lock:
                if self._sessions.get(device_id) is not session:
                    return
                self._launch(self._heartbeat, device_id, session)
            if self.on_status_change:
                self.on_status_change(device_id, True)
            self._receive(device_id, session)
        except OSError as exc:
            self._log(f"Cloud socket closed: {type(exc).__name__}", "DEBUG")
        finally:
            if session:
                self._drop(device_id, session)
            with self._lock:
                self._sockets.discard(sock)
            sock.close()

    def _receive(self, device_id, session):
        line = bytearray()
        discard = False
        while not session.closed.is_set():
            try:
                chunk = session.sock.recv(4096)
            except socket.timeout:
                continue
            if not chunk:
                return
            for byte in chunk:
                if byte == 10:
                    if not discard and line:
                        self._line(device_id, session, line.decode("ascii").rstrip("\r"))
                    line.clear()
                    discard = False
                elif not discard:
                    if len(line) >= 179 or not (32 <= byte <= 126 or byte == 13):
                        discard = True
                    else:
                        line.append(byte)

    def _line(self, device_id, session, line):
        try:
            telemetry = parse_telemetry_line(line) if line.startswith(("TEL:", "TEL2:")) else None
            ack = None if telemetry else parse_ack_line(line)
            if ack and ((ack["type"] == "ACK" and ack["status"] not in {"OK", "PONG"})
                        or (ack["type"] == "ERR" and ack["code"] not in {"BAD_FORMAT", "OUT_OF_RANGE"})):
                raise ValueError("Invalid MCU response")
        except ValueError as exc:
            self._log(f"Invalid cloud protocol frame: {type(exc).__name__}", "DEBUG")
            return
        if not (telemetry or ack):
            return
        with self._lock:
            if self._sessions.get(device_id) is not session:
                return
            runtime = self._runtime[device_id]
            runtime["last_seen_at"] = self.clock()
            if telemetry:
                record_sample(runtime, telemetry, runtime["last_seen_at"], self.monotonic())
            else:
                runtime["last_ack"] = line
                pending = session.pending.get(ack["seq"])
                if pending and not pending.event.is_set():
                    if ack["type"] == "ERR":
                        pending.result = "err"
                    elif ack["status"] == pending.expected:
                        pending.result = "ack"
                    if pending.result:
                        runtime["matched_ack"] = True
                        pending.event.set()
        if telemetry and self.on_telemetry:
            self.on_telemetry(device_id, telemetry)
        if ack and ack["type"] == "ERR":
            self._log(f"Cloud device {device_id} rejected command: {ack['code']}", "WARN")
        if ack and self.on_ack:
            self.on_ack(device_id, line)

    def _heartbeat(self, device_id, session):
        while not session.closed.wait(self.heartbeat_interval):
            with self._lock:
                if self._sessions.get(device_id) is not session:
                    return
            if self.exchange(device_id, session, self._builder.build_ping()) != "ack":
                self._drop(device_id, session)
                return

    def exchange(self, device_id, session, frame):
        seq, expected = DeviceLink._frame_info(frame)
        pending = PendingAck(session, expected)
        with self._lock:
            if self._sessions.get(device_id) is not session:
                return "not_sent"
            if seq in session.pending:
                raise ValueError("Cloud command sequence already pending")
            session.pending[seq] = pending
        try:
            with session.write_lock:
                if self.session_for(device_id) is not session:
                    return 'not_sent'
                session.sock.sendall(frame.encode("ascii"))
            pending.event.wait(self.ack_timeout)
            return pending.result or "unknown"
        except OSError as exc:
            self._log(f"Cloud write failed: {type(exc).__name__}")
            self._drop(device_id, session)
            return "unknown"
        finally:
            with self._lock:
                session.pending.pop(seq, None)

    def _terminate(self, session):
        session.closed.set()
        with self._lock:
            for pending in session.pending.values():
                pending.event.set()
        self._shutdown(session.sock)

    def _shutdown(self, sock):
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError as exc:
            self._log(f"Cloud shutdown: {type(exc).__name__}", "DEBUG")
        sock.close()

    def _drop(self, device_id, session):
        with self._lock:
            if self._sessions.get(device_id) is not session:
                return
            del self._sessions[device_id]
            self._runtime[device_id] = dict(online=False, last_seen_at=self._runtime[device_id]["last_seen_at"])
        self._terminate(session)
        if self.on_status_change:
            self.on_status_change(device_id, False)

    def session_for(self, device_id):
        with self._lock:
            return self._sessions.get(device_id)

    def is_online(self, device_id):
        with self._lock:
            return device_id in self._sessions

    def connected_device_ids(self):
        with self._lock:
            return sorted(self._sessions)

    def send_command(self, device_id, frame):
        with self._lock:
            session = self._sessions.get(device_id)
        return self.exchange(device_id, session, frame) == "ack" if session else False

    def disconnect_device(self, device_id):
        with self._auth_lock, self._lock:
            session = self._sessions.get(device_id)
        if session:
            self._drop(device_id, session)

    def device_runtime(self, device_id):
        from copy import deepcopy
        with self._lock:
            runtime = deepcopy(self._runtime.get(device_id, {"online": False}))
        return fresh_sample(runtime, self.monotonic()) if 'sample_time' in runtime else runtime

    def close(self):
        with self._lock:
            listener, self._listener = self._listener, None
            self.bound_port = None
            sessions, sockets, workers = list(self._sessions.items()), list(self._sockets), list(self._workers)
        if listener:
            listener.close()
        for device_id, session in sessions:
            self._drop(device_id, session)
        for sock in sockets:
            if sock.fileno() != -1:
                self._shutdown(sock)
        for worker in workers:
            if worker is not threading.current_thread():
                worker.join(timeout=0.3)
