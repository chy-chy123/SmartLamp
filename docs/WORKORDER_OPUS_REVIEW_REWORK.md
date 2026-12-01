# SmartLamp v2.0 返工工单：Opus 评审 6 大核心缺陷收口（派发给 Codex）

> **派发人**：朱鸢兄（技术总监 & 验收把关官）  
> **执行人**：Codex（后端 / 嵌入式主力）  
> **项目阶段声明**：**未发布原型开发阶段（软件封板前最后一轮深度整改）**。严禁堆砌无意义形式主义代码、严禁私写向后兼容遮丑层、严禁静默吞异常（`except Exception: pass`）、严禁伪造假成功。  
> **唯一接口基准**：[docs/V2_系统架构与协议冻结.md](V2_系统架构与协议冻结.md)（已于本轮更新并提交至 `main`）。  
> **禁止触碰领地**：严禁修改 `templates/`、`static/` 下任何前端文件；严禁私自变更 `GET /api/state`、`GET /api/stream`、`POST /api/*` 对外 JSON 字段名。

---

## 第 0 步：同步最新主线基线（必须先执行）

1. 当前后端 worktree 分支 `chy-chy123/后端` 落后于 `main`（`main` 已合流第四棒验收修复、本轮修订后的冻结协议文档及本工单）。
2. 在工作目录 `C:/Users/20948/orca/workspaces/SmartLamp/后端` 中**先执行**：
   ```powershell
   git status --short
   git merge main
   ```
   确认干净合入 `main` 后再开始编码。
3. 本机已建立标准 Python 3.11 虚拟环境（含 `pytest`、`opencv-python`、`mediapipe==0.10.21`、`pyserial`、`flask`、`ziglang`），路径为：
   `D:\项目\SmartLamp\.venv\Scripts\python.exe`
   可直接用它运行全套 Python 与 C99 单元测试。

---

## 任务 1：修复双色温 Gamma 顺序 Bug + 分段平滑渐变（STM32 固件 + PC 仿真器）

### 涉及文件
- `firmware/stm32f407_hal/Core/App/lamp_pwm.h`
- `firmware/stm32f407_hal/Core/App/lamp_pwm.c`
- `firmware/stm32f407_hal/Core/App/app_main.c`
- `backend/pid_sim.py`
- `tests/test_pid_sim.py`
- `tests/test_f407_core.c`

### 具体改动规格
1. **修正 Gamma 校正顺序（先 Gamma、后色温线性分配）**：
   - 在 `lamp_pwm.h` / `lamp_pwm.c` 中提取纯 C99 可测函数：
     `void lamp_pwm_compute_duties(bool power, uint16_t bright, uint16_t cct, float *warm_out, float *cool_out);`
   - 计算公式：
     - `alpha = clamp((cct - 2700.0f) / 3800.0f, 0.0f, 1.0f)`
     - `b = power ? clamp(bright / 100.0f, 0.0f, 1.0f) : 0.0f`
     - `g = powf(b, 2.2f)`
     - `*warm_out = g * (1.0f - alpha);`
     - `*cool_out = g * alpha;`
   - 确保任意色温下 `warm + cool == g`（彻底消除中间色温亮度腰斩至 44% 的缺陷）。
2. **区分开关灯渐变与 PID 微调渐变时间**：
   - 在 `LampPwm` 结构体增加 `uint32_t ramp_ms;` 字段；
   - 提供 `void lamp_pwm_set_ramp(LampPwm *p, bool power, uint16_t bright, uint16_t cct, uint32_t ramp_ms);`（`lamp_pwm_set` 内部调用它默认传 `300u`）；
   - `lamp_pwm_tick` 中用 `p->ramp_ms`（若为 0 则立即到位）计算插值进度 `t`；
   - `app_main.c` 中：当本轮是因为 `AUTO` / `FOCUS` PID 闭环更新亮度时，使用 `120u` ms 平滑过渡（短于 `200ms` 采样周期，消除相位滞后）；开关灯/手动调光/模式切换仍使用 `300u` ms 呼吸渐变。
3. **对齐 PC 仿真器 `backend/pid_sim.py`**：
   - `pwm_split()` 同样改为先算总光通量 `total = 100.0 * ((self.brightness / 100.0) ** 2.2) if self.power else 0.0`，再按 `warm = total * (1.0 - alpha)`、`cool = total * alpha` 分配；
   - `_measure_lux()` 按 Gamma 后的实际物理光通量趋势建模（如 `lamp_lux = 800.0 * ((self.brightness / 100.0) ** 2.2) if self.power else 0.0`），确认 `PidSimulator` 在暗/亮环境扰动下仍能于 20 秒内稳定收敛至 `|current_lux - target_lux| <= 15` 舒适死区内。
4. **单元测试补强**：
   - `tests/test_pid_sim.py` 新增断言：在同亮度下，`4600K`（中间色温）时 `warm + cool` 与 `2700K` / `6500K` 端点之和几乎相等（`assertAlmostEqual(..., places=4)`）；
   - `tests/test_f407_core.c` 链接并测试 `lamp_pwm_compute_duties`（可用轻量 stub 或把纯数学计算放入无 HAL 依赖的独立/条件编译段），验证端点与中间色温总占空比守恒。

---

## 任务 2：补齐 `FOCUS`/`NIGHT` 模式语义与 LD2410C 雷达联动（STM32 固件 + 仿真器）

### 涉及文件
- `firmware/stm32f407_hal/Core/App/protocol.h` / `protocol.c`
- `firmware/stm32f407_hal/Core/App/app_main.c`（以及可选拆出的纯 C99 状态模块如 `presence_mgr.h/.c`）
- `backend/pid_sim.py`
- `tests/test_f407_core.c`
- `tests/test_pid_sim.py`

### 具体改动规格
1. **`MODE` 切换本地行为（固件与仿真器一致）**：
   - 切入 `FOCUS`：设 `mode = FOCUS`、`cct = 5200`、`target_lux = 600`（并运行 BH1750 恒照度 PID 闭环）；
   - 切入 `NIGHT`：设 `mode = NIGHT`、`cct = 2700`、`bright = 18`（不运行 PID）；
   - 切入 `AUTO` / `MANUAL`：仅切模式，保持原 `cct`/`bright`/`target_lux`。
   - 注意：在 `app_main.c` 中，PID 闭环执行条件更新为 `state.power && (state.mode == AUTO || state.mode == FOCUS)`；在 `backend/pid_sim.py` 中，`set_lamp(mode=...)` 若调用方同时传了显式 `cct`/`brightness`/`target_lux` 则尊重调用方显式值，未传时套用上述模式默认值，且 `FOCUS` 模式同样运行 PID 步进。
2. **LD2410C 雷达“离座延时渐灭 / 入座自动唤醒”（纯 C99 可单测）**：
   - 定义顶部常量 `#define PRESENCE_OFF_DELAY_MS 60000u`；
   - 实现无 HAL 依赖的纯状态逻辑（例如 `presence_step(LampState *s, PresenceCtrl *c, bool present, uint32_t now_ms)`）：
     - 有人（`present == true`）：清除无人计时；若 `!s->power && c->auto_off_by_presence`，自动恢复 `s->power = true` 并置 `c->auto_off_by_presence = false`（返回 `true` 通知 `mark_dirty()`）；
     - 无人（`present == false`）：若 `s->power`，记录首次无人时间，当 `now_ms - c->absent_since >= PRESENCE_OFF_DELAY_MS` 时执行 `s->power = false`、`c->auto_off_by_presence = true`（返回 `true` 通知 `mark_dirty()`）；
     - 任何人工显式开关灯（EC11 短按、上位机 `CMD:...:POWER:0` 或 `POWER:1`）必须调用 `presence_on_manual_power(&presence_ctrl)`，清除 `auto_off_by_presence = false` 且重置无人计时，确保**用户主动关灯后雷达绝不会强行重新开灯**。
   - `tests/test_f407_core.c` 补全测试用例：
     - `MODE:FOCUS` 自动应用 `5200K / 600Lux`、`MODE:NIGHT` 自动应用 `2700K / 18%`；
     - 离座 59.9s 不关灯、达到 60.0s 自动关灯、再入座自动唤醒；
     - 人工 `POWER:0` 关灯后，离座再入座绝不强行开灯。

---

## 任务 3：收紧握拳 SOS 防误报判定 + ROI 有效区 + 短时容错状态机

### 涉及文件
- `backend/gesture_engine.py`
- `tests/test_gesture_engine.py`

### 具体改动规格
1. **`classify_landmarks(landmarks_21)` 收紧握拳判定并解决优先级冲突**：
   - 定义 `thumb_extended_up = thumb_angle > 150 and points[4][1] < points[2][1] - 0.03`；
   - 定义掌心中心 `cx = (points[0][0] + points[9][0]) * 0.5`，`cy = (points[0][1] + points[9][1]) * 0.5`，有效检测区 ROI：`in_roi = (0.15 <= cx <= 0.85) and (0.15 <= cy <= 0.85)`；
   - `fist_sos` 必须同时满足以下全部条件：
     - `in_roi` 为 `True`；
     - `not thumb_extended_up`（严禁抢占 `thumb_up`）；
     - 四指深度弯曲：`all(angle < 115 for angle in finger_angles.values())`；
     - 四指指尖真正收拢贴近掌心：对四指 `(tip, pip) in ((8, 6), (12, 10), (16, 14), (20, 18))`，满足 `_distance(points[tip], points[0]) <= _distance(points[pip], points[0]) * 1.05`（防止自然放松微曲手误判）；
     - 拇指扣合于指侧：`_distance(points[4], points[5]) / palm_size < 0.60 or _distance(points[4], points[6]) / palm_size < 0.55`。
   - 保持 `open_palm`、`victory`、`pinch_dim`、`thumb_up` 原有清晰几何定义与稳定性。
2. **`GestureStateMachine` 短时丢检容错（防单帧抽风清零）**：
   - 构造函数新增参数 `dropout_tolerance_seconds: float = 0.15`；
   - 当已有 `self._candidate is not None` 且本帧传入 `gesture is None`：
     - 首次进入丢失态时记录 `self._missing_since = current_time`；
     - 若 `current_time - self._missing_since <= self.dropout_tolerance_seconds`，**保留 `self._candidate`、`_started_at` 与当前 `self.progress` 不归零**（本帧返回 `GestureUpdate(self._candidate, self.progress, None, None)`，不推进完成触发，也不清零）；
     - 一旦 `current_time - self._missing_since > self.dropout_tolerance_seconds`，立即清零全部候选与进度状态，返回 `GestureUpdate(None, 0.0, None, None)`；
   - 当本帧回到同一 `self._candidate` 时，清除 `self._missing_since = None` 继续累积；
   - 当本帧切换为另一个明确的**非 None**手势时，立即重置旧候选并开始新手势计时。
3. **单元测试补强（`tests/test_gesture_engine.py`）**：
   - 新增“自然放松微曲手（角度 130°、指尖未收进掌心）不被判为 `fist_sos`”；
   - 新增“画面边缘 ROI 外握拳不被判为 `fist_sos`”；
   - 新增“竖大拇指即使拇指贴近食指根也不会被 `fist_sos` 抢占”；
   - 新增“1.8s 握拳中间 0.08s 瞬时丢检不重置，真正松手超过 0.15s（如 0.20s）立即清零且不触发 SOS”。

---

## 任务 4：摄像头线程非阻塞解耦（异步发令队列 + 异步报警推送）

### 涉及文件
- `app.py`
- `backend/device_link.py`
- `backend/security.py`
- `tests/test_api_and_config.py`
- `tests/test_device_protocol.py`

### 具体改动规格
1. **异步命令派发队列（在 `DeviceLink` 中实现）**：
   - 在 `DeviceLink` 中增加后台发令工作线程 `smartlamp-cmd-tx`（随 `start()` 启动、`close()` 优雅停止）和 `enqueue_command(frame: str, *, coalesce_key: str | None = None) -> None`；
   - 支持合并语义：若传入 `coalesce_key`（如 `"BRIGHT"`），且队列中已有未发出的同 key 指令，则**直接用最新帧覆盖替换**，绝不积压过期的捏合调光指令；
   - 普通指令（如 `POWER`、`MODE`、`ALARM`）不合并，按入队 FIFO 顺序发出；
   - 若 `DeviceLink` 未调用 `start()`（如纯单测直接调 `enqueue_command`），也必须保证线程安全且不会抛错（可自动按需启动或明确文档化，建议 `start()` 启动、`app.py` 经 `hub.start()` 启动；若未启动调用 `enqueue_command` 时自动拉起发令线程或安全入队）。
2. **解耦摄像头线程阻塞（`app.py`）**：
   - `camera_update` 中的捏合调光改调 `device.enqueue_command(builder.build_brightness(pinch_brightness), coalesce_key="BRIGHT")`；
   - `camera_trigger` / `dispatch_gesture` 中来自摄像头的指令下发走 `device.enqueue_command(...)`，绝不在摄像头线程同步等待 socket/串口超时；
   - `trigger_alarm(reason, *, async_notify: bool = False)`：
     - 当由摄像头线程触发（`fist_sos` 或 `camera_frame` 入侵）时传 `async_notify=True`：立刻更新 `simulator`/抓拍并异步入队 `ALARM:1`，把耗时的 `security.trigger_alert(...)`（含 5s 超时 Webhook）提交给后台通知线程执行，完成后回写 `hub.update_security(...)`；
     - 当由 HTTP API `POST /api/alarm` 同步调用时保留原有返回值结构（或等待返回结果），确保已有 API 契约与单测完全通过。
3. **验证要求**：
   - 补单测验证：即使模拟慢速传输/慢速 Webhook，摄像头回调 `camera_update` / `camera_trigger` 也能在 `< 50ms` 内立即返回，高频 `coalesce_key="BRIGHT"` 入队 20 次只下发最新合并值。

---

## 任务 5：ESP32 升级为 TCP:9000 长连接原样透传 + 全链路 `seq` ACK 校验 + 离线熔断

### 涉及文件
- `firmware/esp32_micropython/main.py`
- `firmware/esp32_micropython/config.example.py`
- `firmware/esp32_micropython/README.md`
- `backend/config_store.py`
- `backend/device_link.py`
- `tests/test_device_protocol.py`
- `tests/test_api_and_config.py`

### 具体改动规格
1. **ESP32 MicroPython 原样 TCP 透传网关（`firmware/esp32_micropython/main.py`）**：
   - 删除原有 HTTP/JSON 二次翻译逻辑；
   - 监听 `0.0.0.0:TCP_PORT`（`getattr(config, "TCP_PORT", 9000)`），维护单客户端长连接（新连接到来时安全关闭旧连接替换，避免僵尸连接占死端口）；
   - **双向原样行透传**：
     - 非阻塞读取 TCP 客户端数据按 `\n` 分行，校验为合法 ASCII 行（长度 ≤ 180）后**原样写入 `UART`** 传给 STM32F407；
     - 非阻塞 `pump_uart()` 从 `UART` 读出每一行 `ACK:` / `ERR:` / `TEL:`，若有活跃 TCP 客户端则**原样 `sendall` 发回上位机**；
   - 保持 Wi-Fi 断线每 5 秒非阻塞重连，任何 `OSError` 仅关闭失效客户端 socket 并打印日志，绝不崩溃退出主循环；
   - 同步更新 `firmware/esp32_micropython/config.example.py`（增加 `TCP_PORT = 9000`）与 `firmware/esp32_micropython/README.md`。
2. **PC 端 `esp32_url` 解析与校验（`backend/config_store.py` + `backend/device_link.py`）**：
   - 保持配置键名 `esp32_url` 不变（前端零改动）；
   - 支持空字符串（禁用 ESP32）、`192.168.1.88`、`192.168.1.88:9000`、`tcp://192.168.1.88:9000`、`http://192.168.1.88`（旧写法自动提取 host，若未显式指定端口或端口为 80 且 scheme 为 http 则默认连 `9000`，若显式带端口如 `tcp://127.0.0.1:19000` 或 `127.0.0.1:19000` 则严格使用指定端口，方便单测绑定本地随机端口！）；
   - 非法格式/越界端口继续抛出清晰 `ValueError`。
3. **统一 TCP + USB 串口的 `seq` ACK 校验与 ESP32 离线熔断（`backend/device_link.py`）**：
   - **TCP 长连接链路**：
     - 维护持久 TCP socket 与独立接收线程 `smartlamp-tcp`（按 `\n` 拆帧交由 `_receive_frame(line, "esp32")` 处理 `TEL:`、`ACK:`、`ERR:`，实时推送遥测而非 1Hz 轮询）；
     - 心跳探测发送 `CMD:<seq>:PING\n` 并校验 `ACK:<seq>:PONG`。
   - **按 `seq` 等待应答（TCP 与 USB 串口共用机制）**：
     - 维护 `pending_acks: dict[int, PendingAck]`（线程安全 `Event` + 结果槽）；
     - `_receive_frame` 收到 `ACK:<seq>:...` 或 `ERR:<seq>:...` 时，按 `seq` 唤醒对应等待者；
     - `send_command(frame)` 提取 `<seq>`，发出后等待对应 `ACK:<seq>:OK`（`PING` 对应 `PONG`），单次等待超时 `0.30s`；
     - 非心跳控制指令超时时在同一链路最多重试 `1` 次；若收到 `ERR:<seq>:BAD_FORMAT` / `OUT_OF_RANGE` 则立即记录 `WARN` 日志并返回 `False`；
     - 注意向后兼容单测中的 fake serial（若 fake serial 收到 `CMD:<seq>:...` 并回吐 `ACK:<seq>:OK\n`，校验通过返回 `True`；若超时未回 ACK 则记 `WARN` 日志并判定发送失败/降级）。
   - **ESP32 离线熔断（Circuit Breaker）**：
     - 当配置了 `esp32_url` 且 TCP 连接或发令超时/断开失败时，立即置 `self._esp32_connected = False` 并开启熔断冷却窗口（`breaker_cooldown = 5.0` 秒）；
     - 冷却期内，所有非心跳 `send_command` **直接跳过 ESP32，立即走 USB 串口或 `demo_mode`**（零阻塞等待）；
     - 后台心跳线程在冷却到期后自动尝试 TCP 重连 + `PING/PONG`，成功后自动解除熔断并切回 `active_transport = "esp32"`。
4. **单元测试补强（`tests/test_device_protocol.py`）**：
   - 用本机 `127.0.0.1:<ephemeral_port>` 启动真实轻量 TCP 模拟网关线程，实测：
     - TCP 原样收发 `CMD:<seq>` → `ACK:<seq>:OK` 与实时 `TEL:` 遥测上报；
     - `seq` 不匹配/超时重发与 `ERR:<seq>:OUT_OF_RANGE` 拒绝处理；
     - ESP32 掉线后立刻触发离线熔断，冷却期内后续命令在 `< 50ms` 内直接降级至串口/demo_mode，不反复阻塞；
     - USB 串口同样完成 `seq` 匹配的 ACK 校验。

---

## 验收与交付标准（必须附真实命令与输出）

全部修改完成后，在 `C:/Users/20948/orca/workspaces/SmartLamp/后端` 执行以下命令并贴出**完整真实输出**：

1. **Python 全套单元测试（全部全绿）**：
   ```powershell
   $env:SMARTLAMP_DISABLE_CAMERA = "1"
   D:\项目\SmartLamp\.venv\Scripts\python.exe -m pytest -v
   ```
2. **STM32F407 C99 单测 + 全应用层零警告编译**：
   ```powershell
   $env:ZIG_GLOBAL_CACHE_DIR = "D:\项目\SmartLamp\archive\temp\zig-global"
   $env:ZIG_LOCAL_CACHE_DIR = "D:\项目\SmartLamp\archive\temp\zig-local"
   D:\项目\SmartLamp\.venv\Scripts\python.exe -m ziglang cc -std=c99 -Wall -Wextra -Werror -I firmware/stm32f407_hal/Core/App tests/test_f407_core.c firmware/stm32f407_hal/Core/App/protocol.c firmware/stm32f407_hal/Core/App/pid_lux.c -lm -o D:\项目\SmartLamp\archive\temp\f407_core_test.exe
   D:\项目\SmartLamp\archive\temp\f407_core_test.exe
   ```
   （如拆出 `lamp_pwm.c` 纯函数或 `presence_mgr.c`，请一并加入编译命令中零警告通过并运行！）
3. **工程自检脚本**：
   ```powershell
   D:\项目\SmartLamp\.venv\Scripts\python.exe scripts/check_project.py
   ```
4. **Git 干净提交**：
   - 确认 `git diff --stat` 仅包含允许领地的文件（严禁动 `templates/`、`static/`）；
   - 在 `chy-chy123/后端` 分支提交干净的 commit（说明改动清单与测试结果），并回复我（朱鸢兄）进入总验收与合流！
