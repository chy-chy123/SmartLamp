# SmartLamp v2.5 第一阶段双线合流与全链路真实联调终审报告

- **日期**：2026-12-19
- **验收结论**：**软件与跨端真实联调全绿通过（放行合入 `main`）；实物上板、光学指标、真人摄像头误报率与公网生产部署仍按原交接边界单列待验。**
- **基线与合流链路**：
  - 共同基线：`main@05cb96e`
  - 后端初版交付：`backend@3d31882`（29 个后端/视觉/固件/测试/文档文件，零前端越界）
  - 前端初版交付：`frontend-v25-stage1@01b4a9e` + `3bacf93`（9 个前端资产，零后端越界）
  - 集成验收分支：`integrate/v25-phase1`
    - 双线零冲突合流：`c9e0f4a`
    - 联调前端整改（FE-INT-01/02/03）：`c84fc63`
    - 联调后端回派整改（B-01，由 Codex 提交于 `backend@a382982`）：合流提交 `c44683e`

---

## 一、合流边界与备份核查

1. **文件领地隔离核查**：
   - `05cb96e..3d31882`（29 文件）与 `05cb96e..3bacf93`（9 文件）改动文件交集为空（0 冲突、0 越界）。
   - B-01 回派修复 `3d31882..a382982` 仅涉及 `backend/alarm_photos.py` 与 `tests/test_reliability.py`（2 文件，+33 / -6），未触碰任何前端资产与冻结协议 Schema。
2. **合流前备份轮转**：
   - 将较早的 `backups/SmartLamp_before_phase1_reliability_20261219.zip` 移入 `archive/backups/`。
   - 生成合流前备份 `backups/SmartLamp_before_phase1_merge_20261219.zip`（154 个文件，SHA256：`80c71aa997f2ae5c2573f69b9e6381d1d2c890b21c352df30cabca968a367c30`）。
   - `backups/` 目录严格维持最近 2 份限额（`SmartLamp_before_fe_stage1_20261219.zip` + `SmartLamp_before_phase1_merge_20261219.zip`）。

---

## 二、合流联调发现缺陷与闭环记录

本轮通过全量回归与真浏览器双会话联调共发现并闭环 **4 处真实缺陷**，严格按前后端领地分流修复：

| 编号 | 归属 | 涉及文件 | 根因说明 | 修复与复测结果 |
| :--- | :--- | :--- | :--- | :--- |
| **B-01** | 后端（Codex） | `backend/alarm_photos.py`、`tests/test_reliability.py` | `Capture.notification_url()` 在 2s 等待超时返回 `None` 后未持锁置 `expired`，Windows 15.6ms 时钟粒度或高并发负载下早醒数毫秒会导致无图通知已发但后续 `attach()` 仍判未超时并发布迟图至 `last_snapshot_url`（首次全量 `pytest` 2/2 稳定复现失败）。 | `Capture` 与 `AlarmPhotos` 共享互斥锁，超时返回 `None` 时原子置 `expired=True`，`attach()` 持锁判 `not slot.expired and monotonic() <= slot.created + 2`；补确定性单测 `test_v3_early_timeout_then_immediate_attach_only_archives`。全量 `pytest` 连续 3 遍 **119 passed, 11 subtests passed**（`backend@a382982`）。 |
| **FE-INT-01** | 前端（朱鸢兄） | `static/js/smartlamp.js`、`hardware/3d_viewer/cad_entity_bridge.js` | 后端遥测超 3s 过期时会清空 `lamp` 8 字段为 `null` 但保留 `links.mcu_last_telemetry_at`；前端此前仅凭 `allLampFieldsNull` 判定导致过期态误显示为“等待 MCU 首帧遥测”。 | 结合 `links.mcu_last_telemetry_at != null` 精准区分“网关在线 · 等待首帧”与“真机在线 · 遥测过期”，过期态仍维持数值显示 `—`。Edge 实测 1D/1E 全绿（`c84fc63`）。 |
| **FE-INT-02** | 前端（朱鸢兄） | `static/js/smartlamp.js` | 后端 `/api/stream` 绑定建立时目标设备；主面板在命中 HTTP 409 或 G HUB 切灯时未关闭旧 SSE 并按新目标重连，导致旧 SSE 持续推来旧设备帧覆回界面和 `currentDeviceId`。 | 在 `handleDeviceMismatch409` 及 `beginDeviceSwitch`/`finishDeviceSwitch` 中显式执行 `closeStream()` 关旧流，目标更新后重连 `/api/stream?v=2&device_id=<id>`。Edge 跨标签 409 实测主面板稳定刷新并保持至 `lamp-b`（`c84fc63`）。 |
| **FE-INT-03** | 前端（朱鸢兄） | `static/js/smartlamp.js` | 联调截图核查发现 `stale`/`offline` 且 `lamp.power`/`lamp.presence` 为 `null` 时，按钮误显示“光源已关闭”、入座误显示“离座”、离线通道拼出 `"null"`。 | 明确区分未知/过期/离线态，分别展示“遥测已过期 / 设备离线”、“入座检测: —”及“未连接”。经重跑与截图复核通过（`c84fc63`）。 |

---

## 三、全链路自动化与真浏览器实证结果

所有临时实证产物、脚本与截图留档于本地忽略目录 `archive/temp/phase1_integration_20261219/`（未覆盖此前 `phase1_reliability_05cb96e_01` 与 `fe_stage1_20261219` 证据目录）。

### 1. 后端、固件与前端静态回归

| 检查项 | 实际执行命令 | 结果（退出码） |
| :--- | :--- | :--- |
| 后端全量 `pytest`（连跑 3 遍） | `.\.venv\Scripts\python.exe -m pytest -p no:cacheprovider --tb=short -q -W error::pytest.PytestUnhandledThreadExceptionWarning` | Run 1/2/3 全部 **`119 passed, 11 subtests passed`**（15.39s / 16.52s / 16.68s，exit 0） |
| 后端 `unittest` | `.\.venv\Scripts\python.exe -m unittest discover -s tests -q` | **`Ran 55 tests in 3.620s — OK`**（exit 0） |
| 工程自检 & 依赖校验 | `scripts/check_project.py` + `pip check` | 全部文件/语法 OK，无依赖冲突（提示本机无串口属正常，exit 0） |
| C99 核心协议/PID/PWM | `ziglang cc -std=c99 -Wall -Wextra -Werror -DLAMP_PWM_HOST_TEST ... tests/test_f407_core.c` | **`PASS`**（exit 0） |
| C99 模拟 HAL F1/F2 | `ziglang cc -std=c99 -Wall -Wextra -Werror ... tests/hal/test_app.c` 运行 `sensor` & `burst` | **`PASS F1`**（失效→重初始化→恢复→二次失效）；**`PASS F2`**（双 UART 24+24 按序回执，exit 0） |
| C99 F3 控制一致性 | `tests/hal/trajectory.c` + `tests/test_control_parity.py` | **13 点数字状态轨迹 0 差异 OK**（exit 0） |
| 前端 5 个自有 JS 语法检查 | `node --check` 逐一校验 `smartlamp.js`、`hub_cloud.js`、`client_vision.js`、`app.js`、`cad_entity_bridge.js` | **5/5 `SYNTAX_OK`**（exit 0） |

### 2. Edge 真浏览器前后端合流真实联调（`phase1_live_e2e.cjs` + `live_server_harness.py`）

测试拓扑：拉起合流后真实云端版 Flask 服务（启用访问密码与云端反向 TCP 网关、接入 2 台真实 `AUTH:` 握手回环虚拟台灯 `lamp-main`/`lamp-b`、通知拦截桩零外发）+ 独立离线 Demo 服务；使用 `msedge.exe --headless=new` 通过 CDP 创建 2 个独立 Cookie 浏览器上下文（Session A / B）共 4 个标签页实测，**全部 5 项跨端契约 PASS、4 个标签页 0 未捕获 JS 异常**（详见 `archive/temp/phase1_integration_20261219/live_e2e_report.json`）：

1. **契约 ①：`state.quality`（`?v=2` 轮询 & SSE 一致性）**
   - 首帧前：`quality={source:"cloud", fresh:false, lux_valid:null}`，`lamp` 8 字段全 `null`，UI 展示 `—`、`— K`、`待首帧`、`等待首帧状态`（截图 `01_contract1_pre_first_frame.png`）。
   - 真零照度：`TEL:` `lux=0` 实时经 SSE 推送后 `quality={fresh:true, lux_valid:true, mcu_ack:true}`，`current_lux=0`，UI 展示 `0 Lux`、`45`、`4000K`。
   - BH1750 传感器故障：`TEL2:` `lux_valid=0` 后 `quality={fresh:true, lux_valid:false}`，`current_lux=null`，UI 展示 `传感器故障` / `BH1750 读数失效，PID 已暂停`（截图 `02_contract1_bh1750_fault.png`）。
   - 超 3s 过期与重连：3.3s 无遥测切换 `fresh=false` 与 `遥测已过期`；设备重连后重置 `mcu_ack=false`、8 字段归 `null` 并回到 `待首帧`。
2. **契约 ②：`result.status` 六态与 HTTP 502/503/504 真实界面反馈**
   - `/api/lamp` `200 confirmed` → `色温调节已获设备确认`
   - `/api/security` `200 confirmed` → `开启布防已获设备确认`
   - `/api/alarm` `502 rejected` → `报警触发被设备拒绝：设备拒绝了指令`
   - `/api/lamp`（多帧阅读场景）`502 partial` → `场景切换部分命令确认，请核对最新状态`
   - `/api/lamp`（应答超时）`504 unknown` → `色温调节应答超时或中断，执行结果未知，请观察最新遥测`（截图 `03_contract2_504_unknown.png`，滑块锁正常释放）
   - `/api/lamp`（设备断连）`503 not_sent` → `关灯未发送：目标设备不可用`
   - `/api/lamp`（独立 Demo 实例）`200 simulated` → `色温调节已在仿真模式执行`
3. **契约 ③：`/api/vision/client_gesture`（`source_id`+`frame_id`）→ SOS `event_id` → `/api/snapshot` 绑定**
   - 重复 `frame_id` 间隔 2.15s 上报：`triggered=null`、`gesture_progress=0`（0 误报）。
   - 连续新帧 15–16 帧递增 `frame_id` 触发 `fist_sos`，返回非空 `event_id`；携带同 `device_id` + `event_id` 上传合成 JPEG 返回 HTTP 200；重复提交同 `event_id` 返回 HTTP 400。
   - 后端通知拦截桩收到 1 条通知且正文精准包含本次抓拍 URL；`lamp-main` 收到 `ALARM:1`（1 条），`lamp-b` 收到 0 条。
4. **契约 ④：`device_id` 绑定、跨会话并发隔离与跨标签 HTTP 409**
   - 双独立 Cookie 会话并发控灯（Session A 对 `lamp-main` 延迟 400ms 等 ACK 期间 Session B 对 `lamp-b` 控灯）：`lamp-main` 仅收 `CCT:3600`，`lamp-b` 仅收 `CCT:5500`（0 串灯）。
   - 同会话跨标签切灯后，3D 拆解页发写请求真实命中 HTTP 409，进入 `mismatch` 禁写态并禁用按钮/滑块，两台虚拟灯收包 0 条（截图 `04_contract4_3d_409_and_stl_degrade.png`）。
   - 主面板发写请求真实命中 HTTP 409 后自动取消本次写入、刷新目标并重连 SSE 锁定至 `lamp-b`，两台虚拟灯收包 0 条（截图 `05_contract4_main_409_refresh.png`）。
5. **契约 ⑤：3D 旧 STL 校验降级、纯演示 0 写入、登出 5s 零泄漏与断网重连**
   - 3D 页检测旧 STL（`146×116×36.8mm ≠ 174×136×58.8mm`、`146×116×6.7mm ≠ 174×136×7.2mm`），`isCadAssemblyValid()===false`，保留示意外壳并明示尺寸差。
   - 纯演示 5 手势及 `/api/sim/event` 对 `lamp-main`/`lamp-b` 硬件写入均为 `0`、通知 `0`。
   - 模拟断网立即切换 `连接断开`，恢复后自动回到 `SSE 实时`。
   - 登出后静置 5.3s 后台泄漏请求为 `0`。

---

## 四、后续实物与投产待办边界（本阶段明确不越权宣称）

1. **STM32F407 实板与交叉编译**：生成对应实物引脚的 CubeMX 工程、交叉编译烧录并冷启动实测双串口突发回执时延、BH1750 断接恢复、雷达 60s、旋钮与蜂鸣器。
2. **ESP32 与链路升级顺序**：部署更新顺序须遵循“先后端 → 再客户端 → 再 ESP32 透传（放行 `TEL2`）→ 最后 STM32”。
3. **光学、真人视觉与结构资产**：桌面照度/PID 阶跃/温升实测、真人摄像头低照度与长时误报率统计、新版 `174×136×62mm` 正式 STL 替换旧 STL、配重与电源保护核验，以及公网 HTTPS/图片访问鉴权。
