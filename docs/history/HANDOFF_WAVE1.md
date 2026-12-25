# SmartLamp v2.0 第一棒交接

## 当前状态

- 工作分支：`chy-chy123/小弟`；未合并到 `main`。
- 原型状态：无摄像头/串口时进入显式 `demo_mode`；摄像头可用时启用 MediaPipe Hands；HTTP、SSE、模拟抓拍和手势演示已实测。
- 冻结协议与 JSON 字段以 `docs/V2_系统架构与协议冻结.md` 为准。`templates/index.html` 与 `static/css/smartlamp.css` 未修改。
- 当前环境的 Python 为 isolated 模式。依赖安装在工作区被忽略的 `.deps/`；该目录不提交。unittest/checker 有项目内路径引导，pytest 通过下方 PowerShell wrapper 运行。
- MediaPipe 固定为 `0.10.21`，因为当前实现依赖 `mp.solutions.hands.Hands`；实测 MediaPipe 1.2.3 和 0.10.35 均无 `solutions` API。
- 本机未检测到串口；真实摄像头、ESP32、通知提供方均未连接验证，不能据本次仿真测试推断硬件实测通过。

## 改动文件

**新增**

- `backend/__init__.py`
- `backend/api.py`
- `backend/config_store.py`
- `backend/device_link.py`
- `backend/gesture_engine.py`
- `backend/pid_sim.py`
- `backend/protocol.py`
- `backend/security.py`
- `backend/state.py`
- `static/js/smartlamp.js`
- `pytest.ini`
- `tests/__init__.py`（空文件）
- `tests/_smartlamp_test_path.py`
- `tests/test_api_and_config.py`
- `tests/test_gesture_engine.py`
- `tests/test_pid_sim.py`
- `tests/test_protocol.py`
- `docs/superpowers/plans/2026-12-01-smartlamp-wave1.md`
- `HANDOFF_WAVE1.md`

**修改**

- `.gitignore`：忽略本机依赖目录 `.deps/`
- `WORKSPACE_MAP.md`
- `app.py`：拆为 Flask 工厂与服务组装入口（194 行）
- `requirements.txt`
- `scripts/check_project.py`
- `tests/test_device_protocol.py`
- `tests/test_serial_config.py`

**删除**

- `TEST_HANDOFF.md`

设计记录 `docs/superpowers/specs/2026-12-01-smartlamp-wave1-design.md` 已在此前单独提交，当前工作分支包含该记录。

## 实跑验证

### 单元测试

命令：

```powershell
python -m unittest discover -s tests -v
```

输出：

```text
test_alarm_cooldown_and_security_arm_state (test_api_and_config.ApiAndConfigTests.test_alarm_cooldown_and_security_arm_state) ... ok
test_config_persists_partial_merge_and_redacts_secrets (test_api_and_config.ApiAndConfigTests.test_config_persists_partial_merge_and_redacts_secrets) ... ok
test_home_and_camera_unavailable_responses (test_api_and_config.ApiAndConfigTests.test_home_and_camera_unavailable_responses) ... ok
test_lamp_api_supports_partial_updates_and_rejects_out_of_range (test_api_and_config.ApiAndConfigTests.test_lamp_api_supports_partial_updates_and_rejects_out_of_range) ... ok
test_simulated_snapshot_and_snapshot_history (test_api_and_config.ApiAndConfigTests.test_simulated_snapshot_and_snapshot_history) ... ok
test_simulation_events_and_offline_gesture_progress (test_api_and_config.ApiAndConfigTests.test_simulation_events_and_offline_gesture_progress) ... ok
test_sse_stream_emits_json_data_event (test_api_and_config.ApiAndConfigTests.test_sse_stream_emits_json_data_event) ... ok
test_state_snapshot_matches_frozen_top_level_and_nested_fields (test_api_and_config.ApiAndConfigTests.test_state_snapshot_matches_frozen_top_level_and_nested_fields) ... ok
test_esp32_http_is_preferred_and_uses_frozen_lamp_fields (test_device_protocol.DeviceLinkTests.test_esp32_http_is_preferred_and_uses_frozen_lamp_fields) ... ok
test_http_failure_falls_back_to_serial_frame (test_device_protocol.DeviceLinkTests.test_http_failure_falls_back_to_serial_frame) ... ok
test_http_ping_does_not_invent_an_esp32_endpoint (test_device_protocol.DeviceLinkTests.test_http_ping_does_not_invent_an_esp32_endpoint) ... ok
test_missing_hardware_stays_explicitly_in_demo_mode (test_device_protocol.DeviceLinkTests.test_missing_hardware_stays_explicitly_in_demo_mode) ... ok
test_fist_sos_triggers_at_1_8_seconds (test_gesture_engine.GestureStateMachineTests.test_fist_sos_triggers_at_1_8_seconds) ... ok
test_one_second_fist_never_triggers_sos_and_release_resets_progress (test_gesture_engine.GestureStateMachineTests.test_one_second_fist_never_triggers_sos_and_release_resets_progress) ... ok
test_open_palm_and_thumb_up_use_frozen_hold_times (test_gesture_engine.GestureStateMachineTests.test_open_palm_and_thumb_up_use_frozen_hold_times) ... ok
test_pinch_activates_at_300ms_and_is_limited_to_8hz_with_ema (test_gesture_engine.GestureStateMachineTests.test_pinch_activates_at_300ms_and_is_limited_to_8hz_with_ema) ... ok
test_classifies_fist_sos (test_gesture_engine.LandmarkClassificationTests.test_classifies_fist_sos) ... ok
test_classifies_open_palm (test_gesture_engine.LandmarkClassificationTests.test_classifies_open_palm) ... ok
test_classifies_pinch_and_maps_distance_to_brightness (test_gesture_engine.LandmarkClassificationTests.test_classifies_pinch_and_maps_distance_to_brightness) ... ok
test_classifies_thumb_up (test_gesture_engine.LandmarkClassificationTests.test_classifies_thumb_up) ... ok
test_classifies_victory (test_gesture_engine.LandmarkClassificationTests.test_classifies_victory) ... ok
test_cct_distributes_pwm_and_gamma_corrects_both_channels (test_pid_sim.PidSimulatorTests.test_cct_distributes_pwm_and_gamma_corrects_both_channels) ... ok
test_clock_drives_200ms_steps_and_converges_after_ambient_changes (test_pid_sim.PidSimulatorTests.test_clock_drives_200ms_steps_and_converges_after_ambient_changes) ... ok
test_deadband_prevents_brightness_jitter (test_pid_sim.PidSimulatorTests.test_deadband_prevents_brightness_jitter) ... ok
test_events_update_ambient_presence_and_pinch (test_pid_sim.PidSimulatorTests.test_events_update_ambient_presence_and_pinch) ... ok
test_ack_and_err_frames (test_protocol.ProtocolTests.test_ack_and_err_frames) ... ok
test_all_v2_command_frames (test_protocol.ProtocolTests.test_all_v2_command_frames) ... ok
test_invalid_ranges_and_modes_raise_without_clamping (test_protocol.ProtocolTests.test_invalid_ranges_and_modes_raise_without_clamping) ... ok
test_sequence_is_thread_safe (test_protocol.ProtocolTests.test_sequence_is_thread_safe) ... ok
test_telemetry_rejects_malformed_or_out_of_range_fields (test_protocol.ProtocolTests.test_telemetry_rejects_malformed_or_out_of_range_fields) ... ok
test_telemetry_returns_typed_values (test_protocol.ProtocolTests.test_telemetry_returns_typed_values) ... ok
test_explicit_serial_selection_takes_precedence (test_serial_config.SerialPortSelectionTests.test_explicit_serial_selection_takes_precedence) ... ok
test_returns_none_when_no_supported_port_is_present (test_serial_config.SerialPortSelectionTests.test_returns_none_when_no_supported_port_is_present) ... ok
test_selects_supported_mcu_or_usb_serial_adapter (test_serial_config.SerialPortSelectionTests.test_selects_supported_mcu_or_usb_serial_adapter) ... ok

----------------------------------------------------------------------
Ran 34 tests in 0.157s

OK
```

### pytest

该 Python 发行版忽略 `PYTHONPATH`，因此在当前 PowerShell 会话中为本地 pytest 建立临时函数，再执行 `pytest -q`：

```powershell
function pytest { python -c "import sys; sys.path[:0] = ['.deps', '.']; import pytest; raise SystemExit(pytest.main(sys.argv[1:]))" @args }
pytest -q
```

真实输出：

```text
..................................                            [100%]
============================== warnings summary ===============================
D:\joyclaw\resources\python-win\Lib\site-packages\anyio\pytest_plugin.py:14
  D:\joyclaw\resources\python-win\Lib\site-packages\anyio\pytest_plugin.py:14: PytestRemovedIn10Warning: _pytest.python.CallSpec2 has been renamed to CallSpec.
  The CallSpec2 alias will be removed in pytest 10.
  Update imports to use CallSpec instead.
  See https://docs.pytest.org/en/stable/deprecations.html#callspec2-renamed
    from _pytest.python import CallSpec2

-- Docs: https://docs.pytest.org/en/stable/how-to/capture-warnings.html
=========================== short test summary info ===========================
34 passed, 1 warning, 11 subtests passed in 0.89s
```

### 工程检查

命令：

```powershell
python scripts/check_project.py
```

真实输出：

```text
OK file: requirements.txt
OK file: docs/V2_系统架构与协议冻结.md
OK file: docs/V2_硬件架构与完整BOM清单.md
OK file: app.py
OK file: backend/__init__.py
OK file: backend/api.py
OK file: backend/config_store.py
OK file: backend/protocol.py
OK file: backend/pid_sim.py
OK file: backend/device_link.py
OK file: backend/gesture_engine.py
OK file: backend/security.py
OK file: backend/state.py
OK file: templates/index.html
OK file: static/js/smartlamp.js
OK syntax: app.py
OK syntax: backend\__init__.py
OK syntax: backend\api.py
OK syntax: backend\config_store.py
OK syntax: backend\device_link.py
OK syntax: backend\gesture_engine.py
OK syntax: backend\pid_sim.py
OK syntax: backend\protocol.py
OK syntax: backend\security.py
OK syntax: backend\state.py
WARN no serial ports detected; demo_mode is available
```

另行实跑 `node --check static\js\smartlamp.js`，退出码 0；确认 `app.py` 为 194 行。`git diff --exit-code -- templates\index.html static\css\smartlamp.css` 退出码 0。

MediaPipe 兼容性实测：当前实现要求 `mp.solutions.hands.Hands`，所以将依赖固定为 `0.10.21`。从中文目录直接加载本地 `.deps` 时，MediaPipe 原生图资源路径无法解析；临时用 `subst Z:` 将同一工作区映射到 ASCII 盘符后，实例成功初始化，并处理 NumPy 合成黑帧：

```text
MediaPipe 0.10.21 NumPy 2.5.2 processed= True
```

临时 `Z:` 映射已移除。未连接实体摄像头；标准安装应将依赖放入 ASCII 路径的 Python 环境。

### 无摄像头 HTTP / SSE

启动命令（`.deps` 只用于当前 isolated Python 环境）：

```powershell
$env:SMARTLAMP_DISABLE_CAMERA='1'
python -c "import runpy, sys; sys.path[:0] = ['.deps', '.']; runpy.run_path('app.py', run_name='__main__')"
```

真实探针输出：

```text
GET / => 200, bytes=29279
GET /api/state => ok=True, fields=lamp,links,logs,ok,optional_gps,security,telemetry_history,timestamp,vision, demo=True, camera=False
POST /api/lamp {brightness:62} => ok=True, brightness=62, mode=MANUAL
GET /video_feed => 503, {"error":"camera is not ready","ok":false}
GET /api/stream => 200 text/event-stream; charset=utf-8 data: fields=ok,timestamp,lamp,vision,security,links,telemetry_history,optional_gps,logs
```

探针完成后 Flask 进程已停止。服务无物理串口时报告 `demo_mode`，没有伪报连接成功。

## 后端 Codex 复核清单

- 接入实际 ESP32/F407 后，逐项核对 HTTP 请求字段、串口波特率、ACK/ERR/TEL 行为与冻结文档，并实测链路优先级及断线恢复。
- 使用真实摄像头核验 MediaPipe 置信度热更新、五种手势识别、MJPEG 骨架叠加及布防运动检测的光照鲁棒性。
- 用专用测试密钥验证 PushPlus / Server酱响应码；避免在日志、状态响应及交付输出中记录密钥或其明文。
- 检查硬件遥测到状态中枢的并发更新和真实报警冷却行为；当前单测为无硬件环境。

## 前端朱鸢精修清单

- 在真实浏览器校对现有视觉骨架下的间距、响应式布局、手势进度环与三曲线图显示；本阶段未改 HTML/CSS，未做真实浏览器截图验收。
- 重点联调 EventSource 断线/恢复、拖拽期间状态更新、四场景防抖，以及顶部 `gesture/manual/auto` 与恒照度开关的一致性。
- 校准双色温光晕、PWM 曲线视觉比例与暗/亮/人体/捏合仿真反馈；检查历史抓拍缩略图及通知/布防状态展示。
- 检查小屏右侧三 Tab、日志清空视图、未保存提示及配置回填的可用性。

**交接结论：第一棒已完成，待小朱鸢核验并推送至 `chy-chy123/小弟`。**
