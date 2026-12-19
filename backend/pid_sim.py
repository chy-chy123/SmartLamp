from __future__ import annotations

import threading
import time
from typing import Callable


PERIOD_SECONDS = 0.2
DEADBAND_LUX = 15


class PidSimulator:
    def __init__(self, clock: Callable[[], float] = time.monotonic):
        self.clock = clock
        self.power = True
        self.brightness = 75
        self.cct = 4200
        self.target_lux = 500
        self.ambient_lux = 120
        self.current_lux = self._measure_lux()
        self.mode = "AUTO"
        self.presence = True
        self._absent_since = None
        self._auto_off = False
        self.alarm = False
        self.armed = False
        self._previous_error = 0.0
        self._previous_previous_error = 0.0
        self._model_time = self.clock()
        self._next_tick = self._model_time + PERIOD_SECONDS
        self._lock = threading.RLock()

    def sync_clock(self, now: float | None = None) -> None:
        with self._lock:
            self._model_time = self.clock() if now is None else now
            self._next_tick = self._model_time + PERIOD_SECONDS

    def _presence_step(self, now):
        if self.presence:
            self._absent_since = None
            if self._auto_off:
                self.power, self._auto_off = True, False
        elif self.power:
            if self._absent_since is None:
                self._absent_since = now
            if now - self._absent_since + 1e-9 >= 60.0:
                self.power, self._auto_off = False, True
                self._absent_since = None
        self.current_lux = self._measure_lux()

    def tick(self, now: float | None = None, *, max_steps: int = 50) -> int:
        now = self.clock() if now is None else now
        count = 0
        with self._lock:
            self._model_time = now
            self._presence_step(now)
            while count < max_steps and now + 1e-9 >= self._next_tick:
                self._step()
                self._next_tick += PERIOD_SECONDS
                count += 1
            if now + 1e-9 >= self._next_tick:
                self.sync_clock(now)
        return count

    def step(self) -> dict[str, int | bool | str]:
        with self._lock:
            # step() is deterministic even with a frozen clock; tick() uses elapsed time.
            self._model_time += PERIOD_SECONDS
            self._presence_step(self._model_time)
            self._step()
            return self.telemetry()

    def run(self, stop_event: threading.Event) -> None:
        while not stop_event.wait(PERIOD_SECONDS):
            self.tick()

    def set_lamp(self, **updates: object) -> None:
        allowed = {"power", "brightness", "cct", "target_lux", "mode"}
        unknown = set(updates) - allowed
        if unknown:
            raise ValueError(f"Unknown lamp fields: {', '.join(sorted(unknown))}")
        with self._lock:
            # Match the wire order POWER -> BRIGHT -> MODE -> CCT -> TARGET_LUX.
            previous = self.power, self.brightness, self.mode
            if 'power' in updates:
                self._auto_off, self._absent_since = False, None
                self.power = bool(updates['power'])
                self._presence_step(max(self.clock(), self._model_time))
            if 'brightness' in updates:
                self.brightness = int(updates['brightness'])
                self.mode = 'MANUAL'
            if 'mode' in updates:
                self.mode = str(updates['mode'])
                if self.mode == 'FOCUS':
                    self.cct, self.target_lux = 5200, 600
                elif self.mode == 'NIGHT':
                    self.cct, self.brightness = 2700, 18
            if previous != (self.power, self.brightness, self.mode):
                self._previous_error = self._previous_previous_error = 0.0
            if "cct" in updates:
                self.cct = int(updates["cct"])
            if "target_lux" in updates:
                self.target_lux = int(updates["target_lux"])
            self.current_lux = self._measure_lux()

    def set_alarm(self, active: bool) -> None:
        with self._lock:
            self.alarm = active

    def set_armed(self, armed: bool) -> None:
        with self._lock:
            self.armed = armed

    def apply_event(self, event: str, value: int | None = None) -> None:
        with self._lock:
            if event == "dark":
                self.ambient_lux = 35
            elif event == "bright":
                self.ambient_lux = 220
            elif event == "toggle_presence":
                self.presence = not self.presence
                self._presence_step(max(self.clock(), self._model_time))
            elif event == "pinch_demo":
                self.brightness = 65 if value is None else value
                self.mode = "MANUAL"
            else:
                raise ValueError(f"Unknown simulation event: {event}")
            self.current_lux = self._measure_lux()

    def pwm_split(self) -> dict[str, float]:
        with self._lock:
            alpha = (self.cct - 2700) / (6500 - 2700)
            total = 100.0 * self._flux()
            return {
                "warm": total * (1.0 - alpha),
                "cool": total * alpha,
            }

    def telemetry(self) -> dict[str, int | bool | str]:
        with self._lock:
            return {
                "power": self.power,
                "brightness": self.brightness,
                "cct": self.cct,
                "lux": round(self.current_lux),
                "target_lux": self.target_lux,
                "mode": self.mode,
                "presence": self.presence,
                "alarm": self.alarm,
                "armed": self.armed,
            }

    def telemetry_line(self) -> str:
        values = self.telemetry()
        return (
            f"TEL:power={int(values['power'])},bright={values['brightness']},"
            f"cct={values['cct']},lux={values['lux']},target_lux={values['target_lux']},"
            f"mode={values['mode']},presence={int(values['presence'])},"
            f"alarm={int(values['alarm'])},armed={int(values['armed'])}\n"
        )

    def _step(self) -> None:
        self.current_lux = self._measure_lux()
        if self.mode in {"AUTO", "FOCUS"} and self.power:
            error = self.target_lux - self.current_lux
            if abs(error) >= DEADBAND_LUX:
                delta = (
                    0.008 * (error - self._previous_error)
                    + 0.04 * error
                    + 0.0005 * (error - 2 * self._previous_error + self._previous_previous_error)
                )
                self.brightness = max(5, min(100, round(self.brightness + delta)))
            self._previous_previous_error = self._previous_error
            self._previous_error = error
        self.current_lux = self._measure_lux()

    def _flux(self) -> float:
        return (self.brightness / 100.0) ** 2.2 if self.power else 0.0

    def _measure_lux(self) -> float:
        lamp_lux = 800.0 * self._flux()
        return max(0.0, self.ambient_lux + lamp_lux)
