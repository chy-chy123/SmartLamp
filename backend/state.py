from __future__ import annotations

from collections import deque
from copy import deepcopy
from datetime import datetime
import threading
import time
from typing import Callable

from .config_store import ConfigStore
from .pid_sim import PERIOD_SECONDS, PidSimulator
from .protocol import parse_telemetry_line


class SmartLampHub:
    def __init__(
        self,
        config_store: ConfigStore | None = None,
        simulator: PidSimulator | None = None,
        clock: Callable[[], float] = time.time,
        monotonic: Callable[[], float] = time.monotonic,
    ):
        self.config_store = config_store or ConfigStore()
        self.simulator = simulator or PidSimulator()
        self.clock = clock
        self._monotonic = monotonic
        config = self.config_store.load()
        self._lock = threading.RLock()
        self._logs = deque(maxlen=120)
        self._telemetry_history = deque(maxlen=60)
        self.device_link = None
        self.registry = self.cloud_gateway = None
        self.active_device_id = "lamp-main"
        self.server_mode = "local"
        self.auth_required = False
        self._local_telemetry = None
        self.camera_worker = None
        self.security = None
        self._frame_jpeg: bytes | None = None
        self._stop = threading.Event()
        self._was_demo = True
        self._armed_guard_until = 0.0
        self._simulation_thread: threading.Thread | None = None
        self._last_history_tick: float | None = None
        self._state = {
            "ok": True,
            "timestamp": self.clock(),
            "lamp": {
                "power": self.simulator.power,
                "brightness": self.simulator.brightness,
                "cct": self.simulator.cct,
                "mode": self.simulator.mode,
                "target_lux": self.simulator.target_lux,
                "current_lux": round(self.simulator.current_lux),
                "presence": self.simulator.presence,
                "alarm_active": self.simulator.alarm,
            },
            "vision": {
                "camera_ready": False,
                "fps": 0.0,
                "interaction_mode": config["interaction_mode"],
                "detected_gesture": None,
                "gesture_progress": 0.0,
                "last_triggered_gesture": None,
                "last_action": "无",
                "confidence": 0.0,
                "mapping": dict(config["mapping"]),
            },
            "security": {
                "armed": False,
                "intrusion_state": "idle",
                "alert_cooldown_seconds": config["alert_cooldown_seconds"],
                "last_snapshot_url": None,
                "last_notification": {
                    "sent": False,
                    "mode": "simulated",
                    "provider": config["notification_provider"],
                    "message": "未发送",
                },
            },
            "links": {
                "active_transport": "demo",
                "serial_port": config["serial_port"],
                "serial_connected": False,
                "esp32_url": config["esp32_url"],
                "esp32_connected": False,
                "mcu_last_ack": None,
                "mcu_last_telemetry_at": None,
                "demo_mode": True,
                "cloud_gateway_enabled": False,
                "cloud_tcp_port": None,
                "cloud_connected_devices": [],
            },
            "telemetry_history": [],
            "optional_gps": {
                "enabled": False,
                "status": "独立标签未接入",
                "last_location": None,
            },
            "logs": [],
        }
        self.add_log("系统就绪，当前硬件状态待检测", "INFO")
        self._initial_telemetry = parse_telemetry_line(self.simulator.telemetry_line())
        self.apply_telemetry(self._initial_telemetry)

    def attach_device_link(self, device_link) -> None:
        self.device_link = device_link

    def attach_camera(self, camera_worker) -> None:
        self.camera_worker = camera_worker

    def attach_security(self, security) -> None:
        self.security = security

    def start(self) -> None:
        if self.cloud_gateway:
            self.cloud_gateway.start()
        if not self._simulation_thread or not self._simulation_thread.is_alive():
            self._stop.clear()
            self._simulation_thread = threading.Thread(
                target=self._simulation_loop,
                name="smartlamp-simulation",
                daemon=True,
            )
            self._simulation_thread.start()
        if self.device_link:
            self.device_link.start()
        if self.camera_worker:
            self.camera_worker.start()

    def close(self) -> None:
        self._stop.set()
        if self.cloud_gateway:
            self.cloud_gateway.close()
        if self._simulation_thread and self._simulation_thread.is_alive():
            self._simulation_thread.join(timeout=1.0)
        if self.camera_worker:
            self.camera_worker.close()
        if self.device_link:
            self.device_link.close()

    def select_device(self, device_id):
        with self._lock:
            if device_id not in {row["id"] for row in self.registry.list_public(None, {})}:
                raise KeyError(device_id)
            if self.active_device_id != device_id:
                self.active_device_id = device_id
                self._armed_guard_until = 0.0
                self._telemetry_history.clear()
                self._state["telemetry_history"] = []
                self._last_history_tick = None

    def delete_device(self, device_id):
        with self._lock:
            self.registry.delete_device(device_id)
            if self.active_device_id == device_id:
                self.select_device(self.registry.list_public(None, {})[0]["id"])

    def apply_local_telemetry(self, telemetry):
        with self._lock:
            self._local_telemetry = telemetry
            if not self.cloud_gateway or not self.cloud_gateway.is_online(self.active_device_id):
                self.apply_telemetry(telemetry)

    def apply_cloud_telemetry(self, device_id, telemetry):
        with self._lock:
            if self.active_device_id == device_id:
                self.apply_telemetry(telemetry)

    @staticmethod
    def _lamp_from_telemetry(telemetry):
        return {key: telemetry[source] for key, source in (
            ("power", "power"), ("brightness", "brightness"), ("cct", "cct"), ("mode", "mode"),
            ("target_lux", "target_lux"), ("current_lux", "lux"), ("presence", "presence"),
            ("alarm_active", "alarm"))}

    def _devices(self, active, links):
        if not self.registry:
            return []
        rows = self.registry.list_public(active, {})
        for row in rows:
            runtime = self.cloud_gateway.device_runtime(row["id"]) if self.cloud_gateway else {}
            online = runtime.get("online", False)
            telemetry = runtime.get("telemetry")
            row.update(online=online, transport="cloud" if online else "demo",
                       last_seen_at=runtime.get("last_seen_at"),
                       lamp=self._lamp_from_telemetry(telemetry) if telemetry else None)
            if row["is_active"]:
                transport = links["active_transport"]
                row.update(online=transport != "demo", transport=transport, lamp=dict(self._state["lamp"]))
                if transport in ("esp32", "serial"):
                    row["last_seen_at"] = links["mcu_last_telemetry_at"]
        return rows

    def gesture_context(self) -> tuple[str, str]:
        with self._lock:
            return self.active_device_id, self._state["vision"]["interaction_mode"]

    def _tick_locked(self, demo: bool) -> int:
        # Snapshots and the simulation thread must observe the same transition.
        if not demo:
            self._was_demo = False
            return 0
        now = self._monotonic()
        if not self._was_demo:
            self.simulator.sync_clock(now)
            self._was_demo = True
            return 0
        return self.simulator.tick(now)

    def get_snapshot(self) -> dict:
        # DeviceLink invokes telemetry callbacks under its lock. Never take that
        # lock while holding the hub lock; retry if the selected device changed.
        while True:
            active = self.active_device_id
            links = self.device_link.snapshot(active) if self.device_link else None
            with self._lock:
                if active == self.active_device_id:
                    return self._snapshot_locked(active, links or self._state["links"])

    def _snapshot_locked(self, active, links) -> dict:
        self._tick_locked(links["demo_mode"])
        if links["demo_mode"]:
            telemetry = parse_telemetry_line(self.simulator.telemetry_line())
        elif links["active_transport"] == "cloud":
            telemetry = (self.cloud_gateway.device_runtime(active).get("telemetry")
                         or self._initial_telemetry)
        else:
            telemetry = self._local_telemetry or self._initial_telemetry
        self.apply_telemetry(telemetry, append_history=False)
        self._state.update(active_device_id=active, devices=self._devices(active, links),
                           server_mode=self.server_mode, auth_required=self.auth_required)
        self._state["timestamp"] = self.clock()
        self._state["links"] = links
        return deepcopy(self._state)

    def apply_telemetry(self, telemetry: dict, append_history: bool = True) -> None:
        with self._lock:
            lamp = self._state["lamp"]
            lamp["power"] = telemetry["power"]
            lamp["brightness"] = telemetry["brightness"]
            lamp["cct"] = telemetry["cct"]
            lamp["mode"] = telemetry["mode"]
            lamp["target_lux"] = telemetry["target_lux"]
            lamp["current_lux"] = telemetry["lux"]
            lamp["presence"] = telemetry["presence"]
            lamp["alarm_active"] = telemetry["alarm"]
            if self._monotonic() >= self._armed_guard_until:
                self._state["security"]["armed"] = telemetry["armed"]
            if append_history:
                self._append_telemetry_locked(telemetry)

    def update_lamp(self, updates: dict) -> None:
        if self.device_link and not self.device_link.snapshot()["demo_mode"]:
            return
        self.simulator.set_lamp(**updates)
        telemetry = parse_telemetry_line(self.simulator.telemetry_line())
        self.apply_telemetry(telemetry)

    def update_vision(self, **updates) -> None:
        with self._lock:
            self._state["vision"].update(updates)
            self._state["timestamp"] = self.clock()

    def update_security(self, **updates) -> None:
        online = "armed" in updates and self.device_link and not self.device_link.snapshot()["demo_mode"]
        with self._lock:
            if "armed" in updates:
                self._armed_guard_until = self._monotonic() + 1.5 if online else 0.0
            self._state["security"].update(updates)
            self._state["timestamp"] = self.clock()

    def update_links(self, **updates) -> None:
        with self._lock:
            self._state["links"].update(updates)
            self._state["timestamp"] = self.clock()

    def update_config_view(self, config: dict) -> None:
        with self._lock:
            self._state["vision"]["interaction_mode"] = config["interaction_mode"]
            self._state["vision"]["mapping"] = dict(config["mapping"])
            self._state["security"]["alert_cooldown_seconds"] = config["alert_cooldown_seconds"]
            self._state["security"]["last_notification"]["provider"] = config["notification_provider"]
            self._state["links"]["esp32_url"] = config["esp32_url"]
            self._state["links"]["serial_port"] = config["serial_port"]

    def set_frame(self, jpeg: bytes | None) -> None:
        with self._lock:
            self._frame_jpeg = jpeg

    def get_frame(self) -> bytes | None:
        if self.camera_worker:
            frame = self.camera_worker.frame_jpeg()
            if frame is not None:
                return frame
        with self._lock:
            return self._frame_jpeg

    def add_log(self, message: str, level: str = "INFO") -> None:
        entry = {
            "time": datetime.fromtimestamp(self.clock()).strftime("%H:%M:%S"),
            "level": level,
            "message": message,
        }
        with self._lock:
            self._logs.append(entry)
            self._state["logs"] = list(self._logs)
            self._state["timestamp"] = self.clock()

    def _simulation_loop(self) -> None:
        while not self._stop.wait(PERIOD_SECONDS):
            demo = not self.device_link or self.device_link.snapshot()["demo_mode"]
            with self._lock:
                if self._tick_locked(demo):
                    self.apply_telemetry(parse_telemetry_line(self.simulator.telemetry_line()))

    def _append_telemetry_locked(self, telemetry: dict) -> None:
        now = self.clock()
        if self._last_history_tick is not None and now - self._last_history_tick < PERIOD_SECONDS:
            return
        self._last_history_tick = now
        point = {
            "t": datetime.fromtimestamp(now).strftime("%H:%M:%S"),
            "lux": telemetry["lux"],
            "brightness": telemetry["brightness"],
            "cct": telemetry["cct"],
        }
        self._telemetry_history.append(point)
        self._state["telemetry_history"] = list(self._telemetry_history)
