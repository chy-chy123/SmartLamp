import hmac
import json
import os
from pathlib import Path
import re
import secrets
import tempfile
import threading
import time

DEVICE_ID = re.compile(r"[A-Za-z0-9_-]{1,32}")
TOKEN = re.compile(r"[A-Za-z0-9._-]{8,128}")
TYPES = {"smartlamp": "lamp", "gps_tag": "gps"}
PRESETS = ("pcb_compact", "loose_case", "custom_glb")
_LOCK = threading.RLock()


class DeviceRegistry:
    def __init__(self, path=None, default_token=None):
        self.path = Path(path or os.getenv("SMARTLAMP_DEVICES_PATH") or
                         Path(__file__).resolve().parents[1] / "config/smartlamp_devices.json")
        with _LOCK:
            if not self._read():
                token = default_token or os.getenv("SMARTLAMP_DEVICE_TOKEN") or secrets.token_urlsafe(24)
                if not TOKEN.fullmatch(token):
                    raise ValueError("Invalid default device token")
                self._write([dict(id="lamp-main", name="SmartLamp v2.0 护眼台灯", type="smartlamp",
                                  model_preset="pcb_compact", token=token, created_at=time.time())])

    def _read(self):
        raw = self.path.read_text(encoding="utf-8") if self.path.exists() else ""
        records = json.loads(raw) if raw.strip() else []
        if not isinstance(records, list):
            raise ValueError("Device registry must contain an array")
        return records

    def _write(self, records):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        name = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=self.path.parent,
                                             prefix=".devices-", delete=False) as handle:
                name = handle.name
                json.dump(records, handle, ensure_ascii=False, indent=2)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(name, self.path)
        finally:
            if name:
                Path(name).unlink(missing_ok=True)

    @staticmethod
    def _public(record, active=None, runtime=None):
        runtime = runtime or {}
        online = bool(runtime.get("online"))
        return {k: record[k] for k in ("id", "name", "type", "model_preset", "created_at")} | {
            "online": online, "transport": runtime.get("transport", "cloud" if online else "demo"),
            "last_seen_at": runtime.get("last_seen_at"), "is_active": record["id"] == active,
            "has_token": True, "lamp": runtime.get("lamp"),
        }

    def list_public(self, active_device_id, runtime_states):
        with _LOCK:
            return [self._public(r, active_device_id, runtime_states.get(r["id"])) for r in self._read()]

    @staticmethod
    def _metadata(name, preset):
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 48:
            raise ValueError("name must contain 1–48 characters")
        if preset not in PRESETS:
            raise ValueError("Invalid model_preset")
        return name.strip()

    def create_device(self, name, device_type="smartlamp", device_id=None, model_preset="pcb_compact"):
        name = self._metadata(name, model_preset)
        if not isinstance(device_type, str) or device_type not in TYPES:
            raise ValueError("Invalid device type")
        with _LOCK:
            records = self._read()
            ids = {r["id"] for r in records}
            if device_id is None:
                while True:
                    device_id = f"{TYPES[device_type]}-{secrets.token_hex(3)}"
                    if device_id not in ids:
                        break
            if not isinstance(device_id, str) or not DEVICE_ID.fullmatch(device_id) or device_id in ids:
                raise ValueError("Invalid or duplicate device ID")
            token = secrets.token_urlsafe(24)
            record = dict(id=device_id, name=name, type=device_type, model_preset=model_preset,
                          token=token, created_at=time.time())
            self._write([*records, record])
            return self._public(record), token

    @staticmethod
    def _find(records, device_id):
        for record in records:
            if record["id"] == device_id:
                return record
        raise KeyError(device_id)

    def update_device(self, device_id, name=None, model_preset=None):
        with _LOCK:
            records = self._read()
            record = self._find(records, device_id)
            preset = record["model_preset"] if model_preset is None else model_preset
            record.update(name=self._metadata(record["name"] if name is None else name, preset), model_preset=preset)
            self._write(records)
            return self._public(record)

    def rotate_token(self, device_id):
        with _LOCK:
            records = self._read()
            record = self._find(records, device_id)
            record["token"] = secrets.token_urlsafe(24)
            self._write(records)
            return self._public(record), record["token"]

    def delete_device(self, device_id):
        with _LOCK:
            records = self._read()
            record = self._find(records, device_id)
            if len(records) == 1:
                raise ValueError("At least one device must remain")
            records.remove(record)
            self._write(records)

    def verify_token(self, device_id, token):
        if not isinstance(token, str) or not TOKEN.fullmatch(token):
            return False
        with _LOCK:
            record = next((r for r in self._read() if r["id"] == device_id), None)
            matched = hmac.compare_digest(record["token"] if record else "?" * len(token), token)
            return record is not None and matched

    @staticmethod
    def build_esp32_config_snippet(device_id, token, cloud_host="", cloud_port=9000):
        return (f"CLOUD_HOST = {cloud_host!r}\nCLOUD_PORT = {cloud_port or 9000}\n"
                f"DEVICE_ID = {device_id!r}\nDEVICE_TOKEN = {token!r}\n")
