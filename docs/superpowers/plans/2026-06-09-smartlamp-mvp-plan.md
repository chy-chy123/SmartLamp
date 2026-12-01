# SmartLamp MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver a minimum demonstrable SmartLamp chain with PC vision/control, STM32F407 MicroPython execution, and clear project documentation.

**Architecture:** Keep the existing Flask/MediaPipe app as the PC control node. Add a small tested serial-port selector and provide MicroPython firmware for F407 that maps `1/2/3` bytes to GPIO actions. Documentation explains the optimized proposal, file inventory, equipment list, wiring, and learning notes.

**Tech Stack:** Python, Flask, OpenCV, MediaPipe, pyserial, MicroPython, STM32F407.

---

### Task 1: Backup

**Files:**
- Create: `backups/SmartLamp_full_backup_20260609-185024.zip`

- [x] Create a full ZIP backup before editing.
- [x] Move the ZIP into `backups/` so it stays inside the project folder.

### Task 2: Serial Auto-Detection

**Files:**
- Modify: `app.py`
- Test: `tests/test_serial_config.py`

- [x] Write failing tests for environment-variable priority and USB serial auto-selection.
- [x] Run `python -m unittest tests.test_serial_config -v` and confirm failure because `select_serial_port` is missing.
- [x] Implement `select_serial_port(ports=None)` in `app.py`.
- [x] Run the tests again and confirm they pass.

### Task 3: F407 MicroPython Firmware

**Files:**
- Create: `firmware/f407_micropython/main.py`
- Create: `firmware/f407_micropython/README.md`

- [x] Add a MicroPython `main.py` that reads USB CDC/stdin or UART bytes.
- [x] Map `1` to lamp on, `2` to lamp off, and `3` to alarm blink.
- [x] Add comments explaining the functions and syntax used.

### Task 4: Documentation

**Files:**
- Create: `README.md`
- Create: `requirements.txt`
- Create: `docs/项目申报书优化稿.md`
- Create: `docs/交付清单_文件设备连接.md`
- Create: `docs/代码学习注释.md`

- [x] Summarize the project as PC high-compute control plus F407 edge execution.
- [x] Document the minimum equipment and wiring.
- [x] Record every project file's purpose.
- [x] Add code-learning notes for Python and MicroPython.

### Task 5: Verification

**Files:**
- Read/check: `app.py`, `firmware/f407_micropython/main.py`, documentation files.

- [x] Run Python syntax checks.
- [x] Run unit tests.
- [x] Run the project verification script.
- [x] Start Flask and check `/get_status`.
