from __future__ import annotations

import json
import os
from pathlib import Path
import tempfile
from threading import RLock
from typing import Any
from urllib.parse import urlsplit


DEFAULT_MAPPING = {
    "open_palm": "power_on",
    "victory": "power_off",
    "thumb_up": "cycle_cct",
    "fist_sos": "trigger_alarm",
}

DEFAULT_CONFIG: dict[str, Any] = {
    "esp32_url": "",
    "serial_port": "AUTO",
    "alert_cooldown_seconds": 60,
    "notification_provider": "pushplus",
    "pushplus_token": "",
    "serverchan_key": "",
    "min_confidence": 0.75,
    "interaction_mode": "gesture",
    "mapping": DEFAULT_MAPPING,
}

SECRET_FIELDS = {"pushplus_token", "serverchan_key"}
CONFIG_FIELDS = set(DEFAULT_CONFIG)


class ConfigStore:
    def __init__(self, path: str | Path | None = None):
        root = Path(__file__).resolve().parents[1]
        self.path = Path(path) if path is not None else root / "config" / "smartlamp_config.json"
        self._lock = RLock()

    def load(self) -> dict[str, Any]:
        with self._lock:
            config = dict(DEFAULT_CONFIG)
            config["mapping"] = dict(DEFAULT_MAPPING)
            if not self.path.exists():
                return config
            try:
                stored = json.loads(self.path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                raise ValueError(f"Unable to load config {self.path}: {exc}") from exc
            if not isinstance(stored, dict):
                raise ValueError("Config root must be a JSON object")
            config.update({key: value for key, value in stored.items() if key in CONFIG_FIELDS})
            if isinstance(config["mapping"], dict):
                config["mapping"] = {**DEFAULT_MAPPING, **config["mapping"]}
            return self._validate(config)

    def save(self, updates: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(updates, dict):
            raise ValueError("Config update must be a JSON object")
        unknown = set(updates) - CONFIG_FIELDS
        if unknown:
            raise ValueError(f"Unknown config fields: {', '.join(sorted(unknown))}")

        with self._lock:
            merged = self.load()
            for key, value in updates.items():
                if key in SECRET_FIELDS:
                    if not isinstance(value, str):
                        raise ValueError(f"{key} must be a string")
                    if not value:
                        continue
                if key == "mapping":
                    if not isinstance(value, dict):
                        raise ValueError("mapping must be an object")
                    merged[key] = {**merged[key], **value}
                    continue
                merged[key] = value
            merged = self._validate(merged)
            self.path.parent.mkdir(parents=True, exist_ok=True)
            temp_name: str | None = None
            try:
                with tempfile.NamedTemporaryFile(
                    mode="w",
                    encoding="utf-8",
                    dir=self.path.parent,
                    prefix=f".{self.path.name}.",
                    suffix=".tmp",
                    delete=False,
                ) as temp_file:
                    temp_name = temp_file.name
                    json.dump(merged, temp_file, ensure_ascii=False, indent=2)
                    temp_file.write("\n")
                    temp_file.flush()
                    os.fsync(temp_file.fileno())
                os.replace(temp_name, self.path)
            except OSError:
                if temp_name is not None:
                    Path(temp_name).unlink(missing_ok=True)
                raise
            return merged

    def public_view(self) -> dict[str, Any]:
        config = self.load()
        return {
            key: value
            for key, value in config.items()
            if key not in SECRET_FIELDS
        } | {
            "pushplus_token_configured": bool(config["pushplus_token"]),
            "serverchan_key_configured": bool(config["serverchan_key"]),
        }

    @staticmethod
    def _validate(config: dict[str, Any]) -> dict[str, Any]:
        cooldown = config["alert_cooldown_seconds"]
        if isinstance(cooldown, bool) or not isinstance(cooldown, int) or not 10 <= cooldown <= 3600:
            raise ValueError("alert_cooldown_seconds must be an integer from 10 to 3600")

        confidence = config["min_confidence"]
        if isinstance(confidence, bool) or not isinstance(confidence, (int, float)) or not 0.50 <= confidence <= 0.95:
            raise ValueError("min_confidence must be from 0.50 to 0.95")
        config["min_confidence"] = float(confidence)

        if config["notification_provider"] not in {"pushplus", "serverchan"}:
            raise ValueError("notification_provider must be pushplus or serverchan")
        if config["interaction_mode"] not in {"gesture", "manual", "auto"}:
            raise ValueError("interaction_mode must be gesture, manual, or auto")
        url = config["esp32_url"]
        if not isinstance(url, str):
            raise ValueError("esp32_url must be a string")
        if url:
            parsed = urlsplit(url)
            if (parsed.scheme not in {"http", "https"} or not parsed.hostname
                    or parsed.username or parsed.password or parsed.query or parsed.fragment
                    or parsed.path not in {"", "/"}):
                raise ValueError("esp32_url must be an HTTP origin without credentials")
        if not isinstance(config["serial_port"], str) or not config["serial_port"]:
            raise ValueError("serial_port must be a non-empty string")
        if any(not isinstance(config[field], str) for field in SECRET_FIELDS):
            raise ValueError("Notification credentials must be strings")
        if not isinstance(config["mapping"], dict) or any(
            not isinstance(key, str) or not isinstance(value, str)
            for key, value in config["mapping"].items()
        ):
            raise ValueError("mapping must contain string keys and values")
        return config
