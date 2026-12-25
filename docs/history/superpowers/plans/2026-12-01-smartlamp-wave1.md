# SmartLamp Wave 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver a runnable SmartLamp v2.0 PC prototype on `chy-chy123/小弟`, strictly following the frozen protocol and supporting no-hardware simulation.

**Architecture:** `create_app()` constructs a thread-safe `SmartLampHub` and injects config, protocol, device, simulation, vision, and security services. Hardware link priority is ESP32 HTTP, USB serial, then explicitly reported demo mode. The unmodified HTML/CSS is driven by native ES6 in `static/js/smartlamp.js`.

**Tech Stack:** Python 3, Flask, OpenCV, MediaPipe, NumPy, pyserial, pytest, unittest, browser EventSource, Canvas2D.

---

### Task 1: Engineering foundation

**Files:**
- Delete: `TEST_HANDOFF.md`
- Create: `tests/__init__.py` (empty), `pytest.ini`
- Modify: `requirements.txt`, `scripts/check_project.py`

- [ ] Remove `TEST_HANDOFF.md`; create empty `tests/__init__.py`.
- [ ] Add pytest root discovery configuration:

```ini
[pytest]
pythonpath = .
testpaths = tests
```

- [ ] Set `requirements.txt` to the required runtime and test dependencies: `flask`, `opencv-python`, `mediapipe`, `numpy`, `pyserial`, `pytest`.
- [ ] Update `check_project.py` to require both frozen docs, all seven backend modules plus `backend/__init__.py`, and `static/js/smartlamp.js`; compile `app.py` and every `backend/*.py` with `py_compile`; retain pyserial enumeration and report no-device status without failing.
- [ ] Run `python -m unittest discover -s tests -v`, `pytest -q`, and `python scripts/check_project.py` from the repository root. Fix import/path and checker errors before continuing.

### Task 2: Config, protocol, and deterministic simulation

**Files:**
- Create: `backend/__init__.py`, `backend/config_store.py`, `backend/protocol.py`, `backend/pid_sim.py`
- Create: `tests/test_protocol.py`, `tests/test_pid_sim.py`
- Modify: `tests/test_serial_config.py`, `tests/test_device_protocol.py`

- [ ] Implement config defaults, field/range validation, partial merges, atomic temporary-file replacement, and secret-safe public views. Preserve existing token/key unless a non-empty replacement is explicitly supplied.
- [ ] Implement thread-safe `CommandBuilder` for `POWER`, `BRIGHT`, `CCT`, `MODE`, `TARGET_LUX`, `ALARM`, `ARM`, and `PING`; enforce the frozen ranges and emit `CMD:<seq>:...\\n` without clamping. Parse `ACK:<seq>:<STATUS>`, `ERR:<seq>:<CODE>`, and `TEL:power=...,bright=...,cct=...,lux=...,target_lux=...,mode=...,presence=...,alarm=...,armed=...` into typed values; reject malformed or extra/missing fields.
- [ ] Implement the incremental dead-zone PID and warm/cool Gamma 2.2 PWM split. Inject a clock into the 200ms simulation loop; support `dark`, `bright`, `toggle_presence`, and `pinch_demo`; serialize telemetry in the frozen TEL shape.
- [ ] Replace legacy `L:/B:/A:` tests with v2 protocol/config checks. Use virtual time for PID stability and ambient transitions.
- [ ] Run `pytest tests/test_protocol.py tests/test_pid_sim.py tests/test_serial_config.py tests/test_device_protocol.py -q`; all tests pass without hardware and no v1 frame assertion remains.

### Task 3: Device link, vision, security, and state hub

**Files:**
- Create: `backend/device_link.py`, `backend/gesture_engine.py`, `backend/security.py`, `backend/state.py`
- Create: `tests/test_gesture_engine.py`

- [ ] Implement ESP32 HTTP → auto-scanned STM32/CH340/CP2102 serial → demo fallback. Record transport errors and connection state; run a serial reader that routes ACK/ERR/TEL frames to the hub.
- [ ] Implement `classify_landmarks(landmarks_21)` using 3D vector angles and gestures `open_palm`, `victory`, `pinch_dim`, `thumb_up`, `fist_sos`. Implement a clock-injected `GestureStateMachine`: stable holds at 0.45s/0.50s/1.80s, immediate progress reset on release, 1.2s cooldown, and pinch EMA alpha 0.35 with minimum 125ms output interval.
- [ ] Implement an optional camera worker, honoring `SMARTLAMP_DISABLE_CAMERA=1`; rebuild the MediaPipe Hands instance when confidence changes; encode annotated JPEG frames and accurately publish camera/FPS/gesture status.
- [ ] Implement default-disarmed P1 security, normalized MOG2 motion with presence confirmation, cooldown, timestamped snapshots, snapshot listing, and simulated notification responses when credentials are absent.
- [ ] Implement thread-safe hub snapshots with exact top-level keys `ok`, `timestamp`, `lamp`, `vision`, `security`, `links`, `telemetry_history`, `optional_gps`, `logs`; cap histories at 60 telemetry points and 120 logs.
- [ ] Test generated 21-point poses, 1.0s non-triggering fist, 1.85s SOS, release reset, pinch 8Hz cap, and service snapshots with a fake clock.
- [ ] Run `pytest tests/test_gesture_engine.py tests/test_pid_sim.py -q`; no sleeps are used for timing assertions.

### Task 4: Flask application and API contract

**Files:**
- Modify: `app.py` (maximum 250 lines)
- Create: `tests/test_api_and_config.py`

- [ ] Implement `create_app(enable_camera=None)` with injected services and deterministic test setup. Add only the frozen routes: `/`, `/api/state`, `/api/stream`, `/video_feed`, `/api/lamp`, `/api/alarm`, `/api/security`, `/api/vision/config`, `/api/config`, `/api/snapshot`, `/api/snapshots`, `/api/notification/test`, `/api/sim/event`. `POST /api/lamp` accepts partial `power`, `brightness`, `cct`, `mode`, and `target_lux` updates.
- [ ] Validate JSON object types and numeric/enumerated ranges; return HTTP 400 for invalid values and do not clamp invalid input. `/api/stream` emits valid SSE `data:` events at 250ms pacing.
- [ ] Preserve every frozen state field: lamp power/brightness/CCT/mode/target/current lux/presence/alarm; vision camera/FPS/mode/detected gesture/progress/last trigger/action/confidence/mapping; security armed/intrusion/cooldown/snapshot/notification; link transport/port/connection/ESP32/ACK/telemetry/demo status; telemetry, optional GPS, and logs. Never expose token/key values in responses. Config writes partially merge atomically and return `vision.min_confidence` for UI refill.
- [ ] Generate a labeled OpenCV/NumPy demo snapshot when camera is unavailable; return 503 JSON from `/video_feed` if no camera frame is available.
- [ ] Implement simulation events for four environment controls and five gesture demo cards, including clock-driven SOS progress for browser state.
- [ ] Test state schema, partial lamp updates, range failures, secret redaction, cooldown, persistence, snapshots, simulation events, and SSE event format.
- [ ] Run `pytest tests/test_api_and_config.py -q`.

### Task 5: Frontend, full verification, and handoff

**Files:**
- Create: `static/js/smartlamp.js`, `HANDOFF_WAVE1.md`
- Modify: `WORKSPACE_MAP.md`
- Keep unchanged: `templates/index.html`, `static/css/smartlamp.css`

- [ ] Implement EventSource state synchronization, polling fallback/reconnect, lamp readouts/glow, three sliders, auto-mode coupling, scene buttons, and drag-safe SSE updates.
- [ ] Implement a DPR-aware three-series Canvas2D Lux/target/PWM chart; gesture progress ring and all five simulation cards; dirty-group focus protection and save actions.
- [ ] Connect all three top interaction modes, tabs, connection topology, log list/clear view, snapshot capture/history, security controls, notification test, four simulation controls, shutdown request, demo badge, and toast status to implemented endpoints.
- [ ] Update `WORKSPACE_MAP.md` with the final backend, JS, and test files.
- [ ] Run `python -m unittest discover -s tests -v`, `pytest -q`, and `python scripts/check_project.py`; retain their real outputs.
- [ ] Start Flask with `SMARTLAMP_DISABLE_CAMERA=1`, request `/`, `/api/state`, `/api/stream`, and POST `/api/lamp`; record actual status/body snippets, stop the server, and include commands/results plus changed files and backend/frontend review lists in `HANDOFF_WAVE1.md`.
- [ ] Verify `templates/index.html` and `static/css/smartlamp.css` are unchanged; commit the implementation on `chy-chy123/小弟` without merging to main.
