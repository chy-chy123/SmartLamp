from __future__ import annotations

from datetime import datetime
import json
import logging
from pathlib import Path
import time
from threading import Lock
from typing import Callable
from urllib import error as urlerror
from urllib import request as urlrequest

import cv2
import numpy as np

from .config_store import ConfigStore, validate_notification_key


class SecurityManager:
    def __init__(
        self,
        config_store: ConfigStore,
        snapshot_dir: str | Path | None = None,
        logger: Callable[[str, str], None] | None = None,
        clock: Callable[[], float] = time.time,
    ):
        root = Path(__file__).resolve().parents[1]
        self.snapshot_dir = Path(snapshot_dir) if snapshot_dir else root / "static" / "snapshots"
        self.config_store = config_store
        self.logger = logger
        self.clock = clock
        self.armed = False
        self.intrusion_state = "idle"
        self.last_snapshot_url: str | None = None
        self.last_notification = {
            "sent": False,
            "mode": "simulated",
            "provider": "pushplus",
            "message": "未发送",
        }
        self._last_alert_at: float | None = None
        self._alert_lock = Lock()
        self._motion_started_at: float | None = None
        self._background = cv2.createBackgroundSubtractorMOG2(
            history=240,
            varThreshold=28,
            detectShadows=False,
        )

    def arm(self, armed: bool) -> None:
        self.armed = bool(armed)
        self._motion_started_at = None
        self.intrusion_state = "armed" if self.armed else "idle"

    def detect_motion(self, frame, presence: bool, now: float | None = None) -> str:
        current_time = self.clock() if now is None else now
        if not self.armed:
            self._motion_started_at = None
            self.intrusion_state = "idle"
            return self.intrusion_state

        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        gray = cv2.resize(gray, (160, 120), interpolation=cv2.INTER_AREA)
        mean_luminance = float(np.mean(gray))
        if mean_luminance > 0:
            normalized = cv2.convertScaleAbs(gray, alpha=128.0 / mean_luminance)
        else:
            normalized = gray
        foreground = self._background.apply(normalized, learningRate=0.01)
        movement_ratio = float(np.count_nonzero(foreground)) / foreground.size
        if presence and movement_ratio >= 0.035:
            if self._motion_started_at is None:
                self._motion_started_at = current_time
            if current_time - self._motion_started_at >= 2.0:
                self.intrusion_state = "intrusion"
            else:
                self.intrusion_state = "motion_confirming"
        else:
            self._motion_started_at = None
            self.intrusion_state = "armed"
        return self.intrusion_state

    def save_snapshot(self, frame, overlay: dict | None = None) -> str:
        if frame is None:
            raise ValueError("A camera or simulation frame is required")
        self.snapshot_dir.mkdir(parents=True, exist_ok=True)
        image = frame.copy()
        overlay = overlay or {}
        timestamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        lux_text = f"{overlay.get('lux', '--')} Lux"
        cct_text = f"{overlay.get('cct', '--')} K"
        cv2.putText(image, timestamp, (16, 28), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (245, 245, 245), 1)
        cv2.putText(image, f"{lux_text} | {cct_text}", (16, 54), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (245, 245, 245), 1)
        filename = f"snap_{datetime.now().strftime('%Y%m%d_%H%M%S_%f')}.jpg"
        path = self.snapshot_dir / filename
        ok, encoded = cv2.imencode(".jpg", image)
        if not ok:
            raise OSError(f"OpenCV failed to encode snapshot: {path}")
        path.write_bytes(encoded.tobytes())
        self.last_snapshot_url = f"/static/snapshots/{filename}"
        self._log(f"Snapshot saved: {self.last_snapshot_url}", "INFO")
        return self.last_snapshot_url

    def list_snapshots(self) -> list[dict[str, str]]:
        self.snapshot_dir.mkdir(parents=True, exist_ok=True)
        snapshots = []
        for path in sorted(self.snapshot_dir.glob("snap_*.jpg"), key=lambda item: item.stat().st_mtime, reverse=True):
            snapshots.append({
                "url": f"/static/snapshots/{path.name}",
                "filename": path.name,
                "timestamp": datetime.fromtimestamp(path.stat().st_mtime).isoformat(timespec="seconds"),
            })
        return snapshots

    def dispatch_notification(self, title: str, content: str) -> dict:
        config = self.config_store.load()
        provider = config["notification_provider"]
        token = config["serverchan_key"] if provider == "serverchan" else config["pushplus_token"]
        validate_notification_key(token)
        if not token:
            result = {
                "sent": False,
                "mode": "simulated",
                "provider": provider,
                "message": "未配置通知密钥，已模拟记录",
            }
            self.last_notification = result
            self._log("Notification simulated", "WARN")
            return result

        if provider == "serverchan":
            url = f"https://sctapi.ftqq.com/{token}.send"
            payload = {"title": title, "desp": content}
        else:
            url = "https://www.pushplus.plus/send"
            payload = {"token": token, "title": title, "content": content, "template": "txt"}
        request = urlrequest.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urlrequest.urlopen(request, timeout=5) as response:
                body = response.read()
            provider_response = json.loads(body.decode("utf-8"))
            expected_code = 0 if provider == "serverchan" else 200
            if not isinstance(provider_response, dict) or type(provider_response.get("code")) is not int or provider_response.get("code") != expected_code:
                result = {
                    "sent": False,
                    "mode": "failed",
                    "provider": provider,
                    "message": "Provider did not confirm notification delivery",
                }
                self._log(f"Notification provider rejected request: {provider}", "ERROR")
            else:
                result = {"sent": True, "mode": "live", "provider": provider, "message": "通知已发送"}
                self._log("Notification sent", "INFO")
        except (urlerror.URLError, TimeoutError, OSError) as exc:
            result = {"sent": False, "mode": "failed", "provider": provider, "message": type(exc).__name__}
            self._log(f"Notification failed: {type(exc).__name__}", "ERROR")
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            result = {"sent": False, "mode": "failed", "provider": provider, "message": type(exc).__name__}
            self._log(f"Notification response was invalid: {type(exc).__name__}", "ERROR")
        self.last_notification = result
        return result

    def trigger_alert(self, reason: str, snapshot_url: str | None = None, force: bool = False,
                      *, submit: Callable[[str, str, dict], None] | None = None) -> dict:
        config = self.config_store.load()
        now = self.clock()
        cooldown = config["alert_cooldown_seconds"]
        with self._alert_lock:
            self.intrusion_state = "alarm"
            self.last_snapshot_url = snapshot_url or self.last_snapshot_url
            if not force and self._last_alert_at is not None and now - self._last_alert_at < cooldown:
                self._log("Alert suppressed by cooldown.", "WARN")
                return {"ok": False, "cooldown": True, "notification": self.last_notification}
            self._last_alert_at = now
            snapshot = self.last_snapshot_url
            if submit is not None:
                provider = config["notification_provider"]
                key = "serverchan_key" if provider == "serverchan" else "pushplus_token"
                pending = {"sent": False, "mode": "live" if config[key] else "simulated",
                           "provider": provider, "message": "通知已排队"}
                self.last_notification = pending

        title = "SmartLamp 安防报警"
        content = f"{reason}\n时间：{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}\n截图：{snapshot or '无'}"
        if submit is None:
            result = self.dispatch_notification(title, content)
        else:
            submit(title, content, pending)
            result = pending
        return {"ok": True, "cooldown": False, "notification": result}

    def _log(self, message: str, level: str) -> None:
        if self.logger:
            self.logger(message, level)
        else:
            logging.getLogger("smartlamp.security").log(getattr(logging, level, logging.INFO), message)
