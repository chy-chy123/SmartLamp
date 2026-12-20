# SmartLamp Phase 1.1 前端专项整改与实证报告（2026-12-19）

> **工作分支**：`frontend-phase11`（基于 `backend@b373609`，基线 `main@50c17e0`；暂未合入 `main`、未推送、未部署）
> **整改范围**：仅前端领地（`static/js/`、`hardware/3d_viewer/`、`WORKSPACE_MAP.md` 与本报告）；未改动任何后端、单元测试、嵌入式固件、正式 STL/PCB 资产及历史证据目录。
> **测试环境说明**：全部浏览器联调均指向当前实际工作树 `D:\项目\SmartLamp`，采用本机回环 Flask、两台虚拟 TCP 设备（`lamp-main`、`lamp-b`）、独立隔离 `SMARTLAMP_CONFIG_PATH` / `SMARTLAMP_DEVICES_PATH` / 抓拍目录、禁用实体串口与服务端摄像头、拦截外部推送，使用真实 Headless Edge 与产品前端 JS，**未代填或替换任何产品 `source_id` / `frame_id`**。

---

## 一、变更文件清单

| 文件路径 | 整改归属 | 变更摘要 |
| :--- | :--- | :--- |
| `static/js/smartlamp.js` | R1 | 新增统一写入上下文 `captureWriteContext()`、409 冲突恢复锁 `deviceConflictLock`、`postBoundConfig()`；移除旧接口 `legacyLampRejectsDeviceId` 去 ID 重试；全部 6 处配置写入口统一附 `?v=2&device_id=...`；按操作代数/令牌校验 catch/finally/滑块锁/409 恢复回调；区分配置持久化成功、设备执行成功与部分生效（含两步中途切灯与 502/503/504）；`pollOnce` 携带 `device_id`、`online` 恢复与 409 恢复重校准目标并仅监听新目标 SSE。 |
| `static/js/hub_cloud.js` | R1 | 设备删除后改调 `startLiveSync()` 重新校准当前权威设备与 SSE，避免流残留绑定已删除设备。 |
| `hardware/3d_viewer/cad_entity_bridge.js` | R1 | 移除 `legacyLampRejectsDeviceId` 去 ID 重试；已确认态轮询与写操作均附 `device_id`；409 与切灯时严格保留 URL 原目标绑定语义并进入 `mismatch` 只读态，绝不静默切换控制对象；`finally` 按操作令牌释放写锁。 |
| `static/js/client_vision.js` | R2 / R3 | `crypto.randomUUID()`（兜底 `getRandomValues`）生成跨页面唯一 `source_id`（≤64 字符）与每源从 `0` 严格递增 `frame_id`；`BroadcastChannel` + `localStorage` 跨标签摄像头/手势控制权协调（旧页礼让停机零重抢）；摄像头与手动调试硬互斥、切灯/409 自动停止清缓存；严格 `rVFC` 停帧判定（支持 `rVFC` 时不穿透回退看 `currentTime`）；`pendingInference` 令牌隔离迟到 `onResults`；推理输入同步冻结独立不可变离屏 `Canvas`，有界缓存（上限 8 帧）按 `(deviceId, sourceId, frameId)` 绑定，仅凭响应非空 `event_id` 编码上传（≤2 MiB），无 `event_id` 绝不退化上传，断网重试仅发原图原事件绝不二次报警；持续延迟 >300ms 重置并显式反馈。 |
| `WORKSPACE_MAP.md` | 文档同步 | 登记 Phase 1.1 前端整改状态、独立报告索引及 `backups/` 双留存轮转记录。 |

---

## 二、R1 / R2 / R3 逐项验收矩阵（整改前后对比）

### 1. R1｜所有配置与控制入口锁定已确认目标

| 编号 | 验收场景 | 整改前 | 整改后实测结果 | 虚拟设备收包（`lamp-main` / `lamp-b`） | 结论 |
| :--- | :--- | :--- | :--- | :--- | :---: |
| R1-A | 同目标 `lamp-b` 正常写入恒照度开关、手势映射、系统配置 | 后端收不到目标，云网关/多设备下直接 409 阻断 | `POST /api/vision/config?v=2&device_id=lamp-b` 与 `POST /api/config?v=2&device_id=lamp-b` 均 HTTP 200；映射 `open_palm=toggle_auto`、冷却 `75` 均落盘且不含 `device_id`；横幅诚实区分“配置已持久化（不代表设备已确认）” | `0` / `MODE:AUTO` 确认 | **PASS** |
| R1-B | 跨标签反向切灯（8 入口独立重建初始态）：恒照度开关、交互模式按钮、场景按钮、亮度滑块退出自动、保存映射、保存配置、电源开关、手动抓拍 | 旧页开启恒照度曾返回 200 并误向 `lamp-main` 下发 `CMD:MODE:AUTO` | 全部 8 入口过期请求到达后端均返回 HTTP **409**；每次 `postCount=1`（无去 ID 重试）；隔离配置文件 SHA256 100% 未变；无残留禁用/滑块锁；恢复后均切至 `lamp-main` 且 SSE 仅连 `/api/stream?v=2&device_id=lamp-main` | 全部 8 项均 `0` / `0` | **PASS** |
| R1-C | 前端主动拦截（切换中 / 未确认目标） | 未区分本地拦截与后端 409 | 切灯中触发恒照度、交互模式、保存映射、电源开关均被本地拦截，`writeAllowed=false`，发出 POST 请求数 = **0** | `0` / `0` | **PASS** |
| R1-D | 连续请求中途切灯（`brightSlider` 退出自动：步骤 1 `/api/vision/config` 成功 → 中途切灯 → 步骤 2 `/api/lamp` 冲突） | 未提示部分生效，存在旧恢复覆盖横幅问题 | 步骤 1 配置落盘 `interaction_mode=manual`，步骤 2 返回 HTTP **409** 并中止后续、未重放；横幅保留诚实提示：“部分生效：已保存退出自动模式配置，但后续亮度调节因设备变化（409）被中止，未自动重放；已刷新当前目标状态” | `0` / 步骤 2 零写入 | **PASS** |
| R1-E | 异常状态码与部分生效（502 拒绝 / 503 离线未发送 / 504 超时未知 / 404 缺失设备 / 401 鉴权失效） | 配置接口未处理 502/503/504 部分生效文案 | 502/503/504 均如实反映配置已落盘且设备未确认（“配置已保存（部分生效）：……”），不留残留锁；404 返回 404；401 立刻弹出登录框并置 `writeAllowed=false`，两灯 0 写入 | 401 时 `0` / `0` | **PASS** |
| R1-F | 3D 拆解页 URL 绑定 `/3d/?device_id=lamp-b` 后跨标签切灯 | 含旧接口去 `device_id` 重试回退代码 | 触发亮度调节返回 HTTP **409**（`postCount=1` 无重试），进入 `targetState=mismatch` 只读态（`brightDisabled=true`），保留 `confirmedDeviceId=lamp-b` 绝不静默切换控制对象 | `0` / `0` | **PASS** |

### 2. R2｜来源生命周期、跨标签协调与严格停帧

| 编号 | 验收场景 | 整改前 | 整改后实测结果 | 报警/设备指令 | 结论 |
| :--- | :--- | :--- | :--- | :--- | :---: |
| R2-A | 同一已登录会话两次页面重载，产品自生成 `source_id` 与 `frame_id` | `cam_1` 撞旧水位线，刷新后 22 次握拳进度恒 0、触发 0 次 | 两次分别生成 `cam_6196659e-2f39-4d4e-9d27-db43a67fb668`（frame `0..21`，触发 1 次）与 `cam_d570c25b-ada1-44f5-adca-72e9eee0facd`（frame `0..19`，触发 1 次）；严格从 `0` 递增，停机后缓存为 `0` | 各触发 1 次 | **PASS** |
| R2-B1 | 摄像头与手动调试硬互斥及返回重开 | 并发冲突导致旧镜头退役沉默 | 勾选解锁手动调试立即停止摄像头（`true→false`），手动调试分配 `man_a8a70fda-...`（frame 0 起算、松手发 `camera_ready:false`）；返回重开摄像头获新 `cam_69b86df3-...`（frame 0 起算）并正常触发 1 次 | 正常 1 次 | **PASS** |
| R2-B2 | 切灯停流与切灯后重开 | 切灯未停摄像头易跨灯残留 | 从 `lamp-main` 切至 `lamp-b` 时摄像头立即停止（`activeRightAfterSwitch=false`）；在 `lamp-b` 重开获新 `cam_790fdbfb-...`（frame 0 起算） | `lamp-b` 收 `ALARM:1` ×1，`lamp-main` ×0 | **PASS** |
| R2-C | 同会话双标签 `BroadcastChannel` 控制权转移 + 旧来源旧帧/旧停流干扰 | 旧页持续发退役源 200 死循环 | `tabB` 开镜头（`cam_885d3b50-...`）后，`tabA`（`cam_46163bb6-...`）即时停机并提示“摄像头控制权已转移至其他标签页，本页已停止上报”，转移后 `tabA` 上报次数 = **0**；穿插旧源帧/旧停流均不增进度、不清 `camera_ready`，`tabB` 触发 1 次 | 触发 1 次 | **PASS** |
| R2-D | 严格 `rVFC` 停帧 2.3s（同时 `<video>.currentTime` 从 0.266s 推进到 2.571s） | 穿透回退看 `currentTime` 存在停帧误报漏洞 | `usingRvfc=true`，冻结 2.3s 内新增有效握拳 = **0**，发出停流重置帧（`camera_ready:false`），触发 = **0** | `0` / `0` | **PASS** |
| R2-E | 迟到 MediaPipe `onResults` 跨会话隔离 | 未绑定推理会话令牌 | 在旧会话停机并开启新会话后注入迟到 `fist_sos` 回调，被 `pendingInference` 令牌丢弃，`reportedFistOnNew=0` | `0` | **PASS** |

### 3. R3｜触发时刻不可变原始帧抓拍与持续延迟

| 编号 | 验收场景 | 整改前 | 整改后实测结果（服务端实际落盘 JPEG OpenCV 像素实测） | 报警/通知次数 | 结论 |
| :--- | :--- | :--- | :--- | :--- | :---: |
| R3-A (0 ms) | 纯红触发 → 实呈确认 `<video>` 蓝像素占比 1.00 → 延迟 0 ms 交付响应 | 现抓实时视频易采到蓝帧 | 落盘 `snap_...jpg`（320×240, 8365 B）：`mean_rgb=[252.81, 2.40, 2.37]`，**`red_ratio=0.9899`, `blue_ratio=0.0000`** | `ALARM:1` ×1；通知带抓拍 URL | **PASS** |
| R3-A (180 ms) | 纯红触发 → 实呈确认 `<video>` 蓝像素占比 1.00 → 延迟 180 ms 交付响应 | 实测抓拍为蓝帧 `RGB(0,0,254)` | 落盘 `snap_...jpg`（320×240, 8368 B）：`mean_rgb=[252.80, 2.41, 2.38]`，**`red_ratio=0.9899`, `blue_ratio=0.0000`** | `ALARM:1` ×1；通知带抓拍 URL | **PASS** |
| R3-A (500 ms) | 纯红触发 → 实呈确认 `<video>` 蓝像素占比 1.00 → 延迟 500 ms 交付响应 | 实测抓拍为蓝帧 | 落盘 `snap_...jpg`（320×240, 8360 B）：`mean_rgb=[252.80, 2.42, 2.39]`，**`red_ratio=0.9899`, `blue_ratio=0.0000`** | `ALARM:1` ×1；通知带抓拍 URL | **PASS** |
| R3-B | 无 `event_id` 响应 & 首次上传断网（503）后手动重试 | 无 ID 仍退化调用普通相册上传 | 无 `event_id` 时 `/api/snapshot` 调用 = **0**；断网失败后点击重试按钮复用同一原 `event_id` 与原纯红帧落盘（`red_ratio=0.9899`），报警次数保持 **1**（绝不二次报警） | 重试全程 `ALARM:1` ×1 | **PASS** |
| R3-C | 持续网络延迟 360 ms（> 300 ms 连续性阈值）持续 2.6 s | 无高延迟重置提示 | 发出 8 帧，`maxProgress=0`、`triggers=0`、`alarmCmds=0`、`highDelayResetCount=6`，无积压回放维持虚假持续握拳 | `0` | **PASS** |
| R3-D | 真实离线 MediaPipe Hands WASM 接收冻结 `HTMLCanvasElement` 冒烟 | 原直接传 `<video>` | 未 mock `window.Hands`，真实加载本地 `/static/vendor/mediapipe/hands.js` + WASM + TFLite：首帧冷启动 `5778 ms`（无 GPU SwiftShader），总计 7.0s 内成功连续推理 **5 帧**（稳态 `FPS 5.9`），`ready=true`，停机后缓存 = **0**，0 JS 异常 | — | **PASS** |

---

## 三、整改前后性能与内存实测对比（同一 10 秒 30fps 合成流基准）

脚本：`archive/temp/phase11_frontend_b373609/perf_bench.cjs`（640×480 @ 30fps 合成视频流，Edge `--headless=new --disable-gpu --enable-precise-memory-info`，运行 10 秒并每 2 秒采样）。

| 实测指标 | 整改前（`VIDEO` 直传，`perf_before.json`） | 整改后（冻帧 `CANVAS`，`perf_after.json`） | 客观变化分析 |
| :--- | :---: | :---: | :--- |
| 推理输入类型 | `VIDEO` | `CANVAS` | 确认每帧已冻结为独立离屏 Canvas |
| 10 秒总推理帧数 | 296 帧 | 258 帧 | 减少 38 帧（-12.8%） |
| 有效平均 FPS | 29.57 FPS | 25.75 FPS（稳态 26.6–27.7 FPS） | 因新增每帧 640×480 `drawImage` 拷贝存在可观测开销，但仍显著高于 8–10 Hz 手势上报节拍 |
| 推理回调耗时（均值 / P95） | 0.079 ms / 0.200 ms | 0.218 ms / 0.300 ms | 新增帧所有权交接与及时释放，单帧开销增约 0.14 ms |
| JS 堆内存（启动 → 采样区间 → 停机后） | 0.97 MB → 1.16–1.30 MB → 1.30 MB | 1.01 MB → 1.26–1.42 MB → 1.29 MB | 运行期内存平稳无爬升，停机后基本回落到基线水平 |
| 停机后在途冻结帧缓存数 | — | **0**（全程采样均为 0） | 有界缓存（上限 8）与及时置零回收生效，未见泄漏 |
| 未捕获 JS 异常 | 0 | 0 | 无报错 |

> **客观声明**：本轮在无 GPU 的无头合成流下实测可见约 12.8% 的 FPS 降幅（29.57 → 25.75 FPS），并非“零性能损耗”；实机开启硬件 GPU 加速且叠加真实 MediaPipe 推理时，瓶颈主要在 WASM/WebGL 推理本身，离屏拷贝占比会进一步降低，但具体端到端实机帧率仍需在实机摄像头下另测。

---

## 四、基础检查与后端全量回归原始输出摘要

1. **前端 JS 语法检查（5/5 exit 0）**
   - `node --check static/js/smartlamp.js` → exit 0
   - `node --check static/js/client_vision.js` → exit 0
   - `node --check static/js/hub_cloud.js` → exit 0
   - `node --check hardware/3d_viewer/app.js` → exit 0
   - `node --check hardware/3d_viewer/cad_entity_bridge.js` → exit 0
2. **工程自检（`.\.venv\Scripts\python.exe scripts/check_project.py` → exit 0）**
   - 全部核心文件存在性检查 `OK`，全部 Python 模块语法编译 `OK`；`WARN no serial ports detected; demo_mode is available`。
3. **后端全量 pytest 回归（`.\.venv\Scripts\python.exe -m pytest -p no:cacheprovider --tb=short -q -W error::pytest.PytestUnhandledThreadExceptionWarning` → exit 0）**
   - `134 passed, 11 subtests passed in 20.07s`
4. **后端全量 unittest 回归（`.\.venv\Scripts\python.exe -m unittest discover -s tests -q` → exit 0）**
   - `Ran 55 tests in 3.497s` / `OK`

---

## 五、证据目录、备份与回滚路径

- **本轮隔离实证目录（Git 忽略区，未覆盖任何旧证据）**：`archive/temp/phase11_frontend_b373609/`
  - 夹具与脚本：`live_server_harness.py`、`perf_bench.cjs`、`e2e_phase11_r1.cjs`、`e2e_phase11_r2_r3.cjs`
  - 原始 JSON 实测结果：`perf_before.json`、`perf_after.json`、`report_r1.json`、`report_r2_r3.json`
  - 浏览器截图：`screenshots/r1_after_409_recovery.png`、`screenshots/r1_3d_mismatch_readonly.png`、`screenshots/r2_tabA_control_transferred.png`、`screenshots/r3_sos_uploaded_banner.png`
- **改前备份与双留存状态**：
  - 较早的 `SmartLamp_before_phase1_merge_20261219.zip` 已轮转移入 `archive/backups/`。
  - `backups/` 现严格保留最近 2 份：
    1. `backups/SmartLamp_before_phase11_backend_20261219.zip`（Codex 后端改前）
    2. `backups/SmartLamp_before_phase11_frontend_20261219.zip`（本轮前端改前 `b373609` 完整归档，SHA256：`A09784C5FACEE04068F1181946F36374679919D310508702955DB2D689D3F588`）
- **一键回滚方案**：
  - Git 回滚（不破坏 `backend@b373609`）：`git checkout backend` 或在 `frontend-phase11` 上执行 `git reset --hard b373609`。
  - 离线压缩包回滚：解压 `backups/SmartLamp_before_phase11_frontend_20261219.zip` 覆盖 `static/js/` 与 `hardware/3d_viewer/cad_entity_bridge.js`。

---

## 六、未验证事项与剩余风险

1. **未验证事项（待后续实物/部署阶段独立验证）**：
   - 真人多角度手势误报率与弱光/背光条件下的物理摄像头实测；
   - 真实 USB 物理摄像头在硬件驱动级卡帧/拔线场景下的浏览器 `rVFC` 实际表现；
   - STM32F407 / ESP32 实体板联调、10 ms 回执时延、BH1750 光学标定及公网 HTTPS/阿里云公网抖动实测；
   - 原整机审查遗留硬件项 E1（保险丝网络）、E2（雷达线序）及 3D 打印外壳 STL 尺寸校准仍须在制板与上电前关闭。
2. **已知边界与剩余风险**：
   - 跨标签摄像头协调依赖同源 `BroadcastChannel` 与 `localStorage` 事件；若同一登录 Cookie 跨不同浏览器进程或禁用存储分区，旧页无法收到即时广播，仍需依靠后端退役机制（旧源返回进度 0、不触发动作）兜底。
   - 当浏览器禁用或不支持 `requestVideoFrameCallback` 时，回退分支仍依赖 `video.currentTime` 推进检测。
   - 本轮仅完成软件层 R1/R2/R3 整改与隔离回环联调，待 Codex 独立交叉终审通过并获赤鸢兄批准后再行合流至 `main`。

---

## 七、Phase 1.1 二轮精准整改与独立复核补测实证（基于 `4fa73df`）

针对 Codex 对 `frontend-phase11@4fa73df` 独立交叉复核（`archive/temp/phase11_reaudit_4fa73df_01/独立终审复核单.md`）查出的 A–E 五项可复现缺陷及批准开工时追加的四项工程要求，本轮在 `frontend-phase11` 分支仅修改前端源码 `static/js/smartlamp.js` 与 `static/js/client_vision.js`（及本报告与 `WORKSPACE_MAP.md`），未修改任何后端契约、未降低 1.8 s SOS 阈值、未禁用任何功能，且完整保留了历史证据目录 `archive/temp/phase11_frontend_b373609/` 与 `archive/temp/phase11_reaudit_4fa73df_01/`（一字节未动）。

### 1. 本轮产品源码改动摘要

- `static/js/smartlamp.js`（问题 B + 追加要求三）：
  - 引入显式停机态 `syncHalted`、离线态 `networkOffline` 与重校准锁 `syncRevalidating`；在离线及 `startLiveSync()` 尚未重新确认权威目标前，`isWriteAllowed()` / `captureWriteContext()` / `isWriteContextValid()` 全面拦截旧目标控制与配置写入；
  - 保留 `render()` 发现外部换灯时递增 `deviceEpoch` 并执行 `cancelPendingDeviceWork({ reason: "device_changed" })` 的防陈旧写保护，同时让 `render()` 返回本次提交后的有效 `deviceEpoch`；`startLiveSync()` 与 `finishDeviceSwitch()` 接管该有效代数后继续完成 `loadConfig`、`loadSnapshots` 与 `connectStream`，不再把本轮有效切换误判过期；
  - 恢复请求失败（非 401）时保持禁止旧目标写入，切至 `offline` 状态并调度 `scheduleLiveSyncRetry` 自动/可重试恢复；401、主动登出、页面卸载（`pagehide`）置 `syncHalted = true` 后彻底屏蔽 `online`/`offline` 自动重连。
- `static/js/client_vision.js`（问题 A、C、D、E + 追加要求一、二）：
  - **A + D**：以统一互斥手动会话状态机 `activeManualSession` 与单调操作身份 `manualOpSeq` 替代分散的 `hold` / `pinch` 标志；`pointerdown` 在任何 `await` 前同步登记操作身份与指针，接入松手、移出、取消、`window` 级 `pointerup`/`pointercancel`、失焦、隐藏、撤销总解锁与撤销 SOS 二次解锁、切灯、409、跨标签接管、重开摄像头及新按压接管全量取消路径；每个 `await` 后及每次定时 tick 复检 `isManualSessionStillValid()`；`stopManualControls()` 按当前活动类型仅收尾一次，失活帧使用原 `man_` 来源严格递增 `frame_id`，并将捏合单飞锁收敛至 `session.inFlight`；
  - **C + 追加要求一**：按摄像头会话 `camSessionToken` 隔离独立 `Hands` 实例，回调闭包静态绑定 `(sessionToken, instance)`，结合推理对象引用锁 `activeInferenceToken` 与单次消费约束（`!token.received`），彻底隔绝新/旧回调两种交错顺序、旧异常与旧 `finally` 串扰；退役实例由 `retireHandsInstance()` 跟踪并在 `inFlightPromise.then(onSettled, onSettled)` 后安全 `close()`，设置上限 `MAX_PENDING_RETIRED_HANDS = 4` 与 `RETIRED_HANDS_FORCE_CLOSE_MS = 4000 ms` 防长期挂起无限累积；
  - **追加要求二**：对 `startCamera()` 内 `pickCameraDeviceId`、`openCameraStream`（含物理镜头回切）、`refreshCameraList`、`video.play`、`ensureMediaPipeForSession` 五个异步节点的成功/失败/异常路径全部校验 `sessionToken === camSessionToken`，旧启动失败仅释放局部私有流/实例，绝不触碰新会话的 `stream`、`active`、`camSourceId`、`hands` 与推理锁；同时将手动接管与切灯/409 对摄像头的互斥判断扩展至 `active || stream || camSourceId`；
  - **E**：封装 `isSosSourceStillActive()` 与 `clearFailedSosRetry()`，所有 `stopCamera()`（含普通手动停流）与 `startCamera()` 换源均清除 `lastFailedSosSnapshot` 并隐藏失败重试入口；上传前、成功返回后及失败 `catch` 分支均校验原来源会话仍活跃，停流/换源后晚到的 503 失败绝不重建旧缓存，当前有效来源的合法重试仍仅传原红图与原 `event_id`、绝不二次报警。

### 2. A–E 修前（`4fa73df`）与修后隔离复测实证对照

隔离实证目录：`archive/temp/phase11_rework_verify_20261219/`（将新版本代码导出至 `work/` 隔离运行，原样执行 Codex `confirm.cjs` 与新增 `rework_verify.cjs`）。

| 编号 | 缺陷项 | 修前（`4fa73df` 独立复核 `confirm.json`） | 修后（新隔离 `confirm.json` + `rework_verify_report.json`） | 结论 |
| :---: | :--- | :--- | :--- | :---: |
| **A** | 手动 SOS 短按（400 ms 停流延迟）异步恢复误报警 | 84 ms 短按，松手 355 ms 后起定时上报 18 帧；`lamp-main` 收 `CMD:1:ALARM:1` ×1、通知 ×1（`unexpected[0]=true`） | `confirm.cjs`：81 ms 短按仅发摄像头停流帧，**0 手动帧 / 0 指令 / 0 通知**（`unexpected[0]=false`）；`rework_verify.cjs`：15 项按住 SOS 与捏合全取消路径（松手/移出/取消/失焦/隐藏/撤总锁/撤 SOS 锁/切灯/跨标签/重开镜头/新按压）均 **0 报警 / 0 通知 / 0 SOS 帧**；合法持续按住 ≥1.8 s 对照仍恰好触发 **1 次 `ALARM:1` + 1 次通知** | **PASS** |
| **B** | 离线跨标签换灯后联网恢复未建 SSE + 恢复期写入保护 | `onlineSwitch`：恢复后 `device=lamp-b`、`writable=true`，但状态卡在「已暂停」，无 `/api/stream`，亮度停在 55（后端已 78）（`unexpected[4]=true`） | `confirm.cjs`：完整执行 `/api/state?v=2` → `/api/config` → `/api/snapshots` → `/api/stream?v=2&device_id=lamp-b`，状态「SSE 实时」，页面亮度实时更新为 **78**（`unexpected[4]=false`）；`rework_verify.cjs`：离线及恢复确认前 `isWriteAllowed()=false`、0 写 POST / 0 误写；503 失败后自动重试恢复且亮度实时更新为 **91**；恢复途中切灯不回滚且主灯遥测更新为 **44**；连发 3 次 `online` 仅连 `lamp-b` SSE 且亮度更新为 **67**；删当前临时灯后校准回 `lamp-main` 且亮度更新为 **73**；401/登出/`pagehide` 后 `online` 严格 **0 重连请求** | **PASS** |
| **C** | 旧 MediaPipe 推理回调串入新会话 + 独立实例生命周期 | `overlap`：`new empty → old fist` 后新源 frame 0 上报 `fist_sos`（`unexpected[1]=true`） | `confirm.cjs`：精确复现同事件序列，新源 frame 0..3 全为 `g:null`（**0 握拳**，`unexpected[1]=false`）；`rework_verify.cjs`：`new_then_old`、`old_then_new`、`old_throws_mid_new` 三路径均 **0 握拳**、0 异常、不清锁；12 轮压力测试（6 挂起 + 2 异常 + 4 正常）12/12 正常启停、挂起实例受有界上限 `<=4` 约束并在超时后 `12/12` 调用 `close()`（强制回收 5 次）、每次停机后活跃轨道 `0` / 缓存 `0`、JS 堆实测 `2.008 → 2.517 MB`；真实离线 MediaPipe WASM 双回合冒烟 Round 1 首帧 `3023 ms`（5 帧）/ Round 2 首帧 `555 ms`（4 帧），停机轨道/缓存归 `0` | **PASS** |
| **D** | 手动捏合失焦后未发失活帧，服务端保留满进度 | `blurPinch`：4 帧后无失活帧，服务端 `camera_ready=true, detected_gesture=pinch_dim, gesture_progress=1`（`unexpected[2]=true`） | `confirm.cjs`：失焦后原 `man_` 源严格递增发 frame 4 `ready:false`，服务端 `ready=false, detected=null, progress=0`（`unexpected[2]=false`）；`rework_verify.cjs`：`blur`/`hidden`/`pointerup`/`pointercancel` 四路径均发唯一递增失活帧且服务端归零；快速重开新源时迟到旧失活不误清新源 | **PASS** |
| **E** | 手动停镜头后未清失败 SOS 抓拍缓存 | `stopAfterFailure`：停流后 `active=false`，但 `hasFailedSosRetry=true`、`uploadState="failed"`（`unexpected[3]=true`） | `confirm.cjs`：停流后 `hasFailedSosRetry=false`、`uploadState="idle"`、`activeVideoTrackCount=0`、`retiredHandsClosedCount=1`（`unexpected[3]=false`）；`rework_verify.cjs`：换源清缓存、上传中停流后晚到 503 绝不重建缓存、有效源合法重试复用同一 `event_id` 上传原红帧（`red_ratio=0.9897, blue_ratio=0`）且不重复报警 | **PASS** |
| **追加二** | `startCamera()` 5 节点异步竞争 | 存在旧 `openCameraStream`/`video.play`/`ensureMediaPipe` 失败或迟到覆盖全局 `stream`/`active` 风险 | `rework_verify.cjs` 6 项回归全过：3 次并发快启仅末次胜出且旧轨道均 `live=0`；旧 `openCameraStream`/`video.play`/`ensureMediaPipe` 迟到失败均不破坏新会话 `active`/`ready`/`liveTracks`；启动途中关闭迟到流轨道 `live=0`；切镜头与停流延迟下立即重开保持新会话活跃 | **PASS** |

### 3. 全量回归与夹具遥测修正汇总

1. **隔离副本夹具遥测协议修正（不改写上一轮历史目录）**：
   - 将上一轮 `e2e_phase11_r1.cjs` / `e2e_phase11_r2_r3.cjs` 复制为新隔离目录下的 `fixed_orig_r1.cjs` / `fixed_orig_r2_r3.cjs`，修正全部 5 处 `TEL2:...,lux_ok=1,...` 为标准 `TEL:` 并新增显式首帧、亮度（`lamp-main=60/480 lx`、`lamp-b=55/320 lx`）与有效质量（`quality.fresh=true, quality.lux_valid=true`）断言，两套均 exit 0、0 JS 异常。
2. **全套浏览器实证退出码（全部基于隔离 `work/`）**：
   - `confirm.cjs`（Codex 原样脚本）：**exit 0**，`unexpected = [false, false, false, false, false]`
   - `rework_verify.cjs`（A–E 扩展边界 + 四项追加要求）：**exit 0**，0 JS 异常
   - `expanded.cjs`（14 项跨标签 409 + R1 全矩阵）：**exit 0**，14/14 零误写，3D `mismatch` 只读，0 JS 异常
   - `valid_r2_r3.cjs`（R2/R3 + 真实离线 WASM）：**exit 0**，0/180/500 ms `inputTags` 全 `['CANVAS']`，红占比 `0.9898 / 0.9899 / 0.9900`、蓝占比 `0`，重试红占比 `0.9902`，真实 WASM 5 帧，0 JS 异常
   - `fixed_orig_r1.cjs` / `fixed_orig_r2_r3.cjs`：**exit 0 / exit 0**，0 JS 异常
3. **基础检查与后端全量回归**：
   - `node --check` 5 个前端 JS：5/5 exit 0
   - `scripts/check_project.py`：exit 0
   - `pytest -p no:cacheprovider --tb=short -q -W error::pytest.PytestUnhandledThreadExceptionWarning`：`134 passed, 11 subtests passed`（exit 0）
   - `unittest discover -s tests -q`：`Ran 55 tests / OK`（exit 0）
   - `git diff --check b373609 HEAD`：0 告警
4. **二轮备份轮转与客观边界声明**：
   - 较旧的 `SmartLamp_before_phase11_backend_20261219.zip` 已按军规轮转移入 `archive/backups/`；`backups/` 现保留 `SmartLamp_before_phase11_frontend_20261219.zip` 与本轮基线 `SmartLamp_before_phase11_rework_4fa73df_20261219.zip`（SHA256：`81BEBFB6EE89A3354835CB2C52F28EF9FE57473E81947E0A7A841237188396F8`）。
   - **客观声明**：本轮压力测试实测了受控模拟 `Hands` 实例的 `close()` 调度、有界挂起集合、轨道释放、Canvas 缓存归零与 V8 JS 堆变化（`2.008 → 2.517 MB`），并在真实离线 WASM 下完成了双回合兼容性冒烟；**未对浏览器底层 Emscripten/WASM C++ 线性内存做长时多小时级压测，故不对底层 WASM 内存宣称“绝对零泄漏”**。

---

## 八、Phase 1.1 三轮交错时序精准整改与复测实证（基于 `c1bc170`）

针对 Codex 对 `frontend-phase11@c1bc170` 第二轮独立交叉终审（`archive/temp/phase11_reaudit_c1bc170_01/独立终审复核单.md`）新发现的三项交错时序缺陷（B1、B2、E1）及两项工程质量项，本轮在 `frontend-phase11` 分支严格限定修改前端产品源码 `static/js/smartlamp.js`、`static/js/hub_cloud.js`、`static/js/client_vision.js`（以及本报告与 `WORKSPACE_MAP.md`）。保持已有全部整改成果，未改动后端接口/协议、固件、防误触阈值或页面视觉，且未修改任何历史实证目录。

### 1. 本轮产品源码与夹具改动摘要

- **`static/js/smartlamp.js` + `static/js/hub_cloud.js`（B1 / B2）**：
  - **网络状态与选灯分离（B1）**：`hub_cloud.js` 的 `selectDevice()` 在 `isSyncHalted()`、`isNetworkOffline()` 或 `navigator.onLine === false` 时直接本地拦截选灯并调用 `markNetworkOffline()` 维持离线写锁，不发 `/api/devices/.../select`；`smartlamp.js` 的 `beginDeviceSwitch()` 不再清零 `networkOffline` / `syncRevalidating` / `deviceConflictLock`，改将切换上下文封装为与 `deviceEpoch` 绑定的 `activeDeviceSwitch = { epoch, targetDeviceId, needsRevalidateOnFail }`；选灯失败时，离线态严格维持 `networkOffline=true` 与禁止写入、不重连旧流；恢复/冲突中或网络/5xx 失败时保持 `syncRevalidating=true` 不可写并触发 `startLiveSync({ allowResumeFromHalted: false })` 重新校准权威目标，确认前禁止一切控制/配置/手势写入且恢复后绝不自动重放。
  - **切换锁与操作代数绑定、联网恢复接管旧切换（B2）**：以 `isDeviceSwitching() => Boolean(activeDeviceSwitch && activeDeviceSwitch.epoch === deviceEpoch)` 取代裸布尔 `deviceSwitching` / `switchingTargetDeviceId`；`markNetworkOffline()`（`offline` 事件）与 `startLiveSync()`（`online` 恢复）均主动取代并清理旧 `activeDeviceSwitch`、推进 `deviceEpoch` 并同步刷新横幅提示；`startLiveSync()` 获取权威目标并完成渲染后解除重校准锁、更新已恢复提示并重建新目标 SSE；迟到的旧 `finishDeviceSwitch(oldEpoch, ...)` 因代数过期直接丢弃，既不覆盖新目标也不清除更新操作的切换锁；保留 401/登出/`pagehide` 停机后 0 重连。
- **`static/js/client_vision.js`（E1 + 工程质量项 2）**：
  - **SOS 上传写权限隔离（E1）**：新增单调递增上传令牌 `sosUploadOpSeq` 与 `activeSosUploadToken`，封装 `isSosUploadOwner(op)` 与 `matchesSosSnapshotIdentity(snap, op)`；`clearFailedSosRetry()` 与 `clearFrozenFrameCaches({ clearFailedRetry: true })` 同步吊销所有在途上传写权限；`uploadSosSnapshot()` 在来源过期入口、成功返回和异常分支均严禁覆盖或清空新事件缓存与横幅（仅在 `isSosUploadOwner(myOp)` 为真时写缓存与横幅；409 仅限当前有效 `deviceEpoch` 生效，401 仅限停机或当前拥有者清理）；`#retrySosSnapshotBtn` 仅定向清理匹配自身身份的失效缓存。
  - **`safeCloseHandsEntry` 统计拆分与异常诊断（质量项 2）**：移除在调用 `close()` 前递增 `retiredHandsClosedCount` 的旧写法，拆分为 `retiredHandsCloseAttemptCount`、`retiredHandsClosingCount`、`retiredHandsClosedCount`（仅同步无异常返回或异步 Promise resolve 后递增）、`retiredHandsCloseFailedCount`（同步 throw 或异步 reject 后递增）、`retiredHandsForceCloseAttemptCount`、`retiredHandsForceClosedCount`、`retiredHandsNoCloseMethodCount` 与 `lastRetiredHandsCloseError`（保留 `{ forced, phase, message, at }` 并输出 `console.warn`，不静默吞错）。
- **测试夹具稳定性加固（质量项 1，位于新隔离目录 `archive/temp/phase11_rework2_verify_20261220/`）**：
  - 针对后端 3 秒遥测有效期窗口，改进版 `rework_verify.cjs` 引入 `TelemetryKeeper`（登录完成后发送初始双灯遥测并按 1000 ms 周期保活，场景切亮度时同步更新保活帧）；`fixed_orig_r2_r3.cjs` 同步将初始双灯遥测推迟至登录后发送、在 8000 ms 首帧等待循环内增加每 900 ms 按需补帧，并追加 3 个 Edge 防后台节流启动参数；
  - Edge 启动参数补充防后台节流标志，为 `CDPConn.send`/`eval`/`waitFor` 增加操作步骤标签与分段超时诊断，将双回合真实离线 MediaPipe WASM 拆为独立轮次执行，并追加本轮 B1/B2 全象限、E1 跨会话与同源不同事件返回顺序、`safeCloseHandsEntry` 五模式关闭诊断专项断言。

### 2. B1 / B2 / E1 修前（`c1bc170`）与修后隔离复测实证对照

隔离实证目录：`archive/temp/phase11_rework2_verify_20261220/`（导出全部 146 个跟踪文件至 `work/`；7 份原样复跑脚本 `live_server_harness.py`、`gate.cjs`、`sequence.cjs`、`confirm.cjs`、`expanded.cjs`、`valid_r2_r3.cjs`、`fixed_orig_r1.cjs` 与 `phase11_reaudit_c1bc170_01` 逐字节 SHA256 一致，详见 `copied_files_sha256.json`）。

| 编号 | 缺陷 / 质量项 | 修前（`c1bc170` 复核证据） | 修后（`phase11_rework2_verify_20261220` 实证） | 结论 |
| :---: | :--- | :--- | :--- | :---: |
| **B1** | 离线选灯失败提前解除旧目标写锁 | `gate.json`：`offlineUnlocked=true`，离线选灯失败后 `offline=false, write=true`，发出 `POST /api/lamp?v=2&device_id=lamp-main`；`sequencing.json` 中 `lamp-main` 实收 `POWER:1` ×1 | `gate.cjs` & `sequence.cjs`：`offlineUnlocked=false`，离线选灯被拦截且维持 `offline=true, write=false, sync="连接断开"`，电源/配置 POST 均 **0**，双灯 **0**；恢复后 `write=true, sync="SSE 实时"`；`rework_verify.cjs` 额外验证恢复中选灯遇网络异常 / 503 失败后不解锁写入、主动重校准并仅在确认后精准命中权威目标 ×1 | **PASS** |
| **B2** | 先选灯后恢复联网卡死在“正在切换” | `gate.json` / `sequencing.json`：`stuckAfterOnline=true`，`afterOnline` 已 `id=lamp-b, sync="SSE 实时"` 但 `write=false`、残留“正在切换目标设备至 lamp-b...”，点击电源 0 收包 | `gate.cjs` & `sequence.cjs`：`stuckAfterOnline=false`，恢复后 `id="lamp-b", write=true, sync="SSE 实时", brightness=87`，提示更新为已恢复，迟到选灯放行不污染，点击电源 `lamp-b` 实收 `CMD:3:POWER:0` ×1、`lamp-main` 0；`rework_verify.cjs` 完整覆盖先选后联成功/失败、先联后选与旧回调不清更新锁四路径，以及 401/登出/`pagehide` 0 重连 | **PASS** |
| **E1** | 旧抓拍上传结果清除新事件重试缓存 | `gate.json`（旧成功）& `sequencing.json`（旧 503）：`staleUploadLostRetry=true`，放行旧结果后 `cached: true → false`，点重试无第 3 次请求 | `gate.cjs` & `sequence.cjs`：`staleUploadLostRetry=false`，放行旧成功/旧 503 后 `cached=true, buttonHidden=false` 完好，第 3 次重试准确复用第 2 份 `event_id` 归档（`state="uploaded", cached=false, buttonHidden=true`）；`rework_verify.cjs` 额外验证跨会话与**同源不同事件** 3 组返回交错（原红图 `red_ratio=0.9899–0.9904, blue_ratio=0`、无重复报警） | **PASS** |
| **质量 1** | `rework_verify.cjs` 夹具稳定性 | 原版 3 次均出现首帧 3 秒窗口过期或 CDP 30 s 超时 | 改进版 `rework_verify.cjs` **连续两轮独立运行均一次 exit 0**（Run 1：`2m14s`，保活 267 帧 0 错，双回合真 WASM `3.69s / 1.46s`；Run 2：`2m18s`，保活 273 帧 0 错，双回合真 WASM `5.89s / 1.47s`），0 未捕获异常 | **PASS** |
| **质量 2** | `safeCloseHandsEntry` 统计口径与异常处理 | 先加 `retiredHandsClosedCount` 且空 `catch` 吞掉同步/异步异常 | `handsCloseDiagnostics` 5 场景实测：`created=5, attempt=4, closed=2, failed=2, noClose=1, pending=0, closing=0`；异步 Promise 在 resolve 前 `closed=0, closing=1`、resolve 后 `closed=1, closing=0`；同步/异步失败准确计入 `failed` 并留存 `lastRetiredHandsCloseError`（`phase="sync"/"async"` 及错误消息） | **PASS** |

### 3. 本轮全量门禁、回归与备份记录

1. **原样 Codex 门禁与既有浏览器回归（基于 `archive/temp/phase11_rework2_verify_20261220/work/`）**：
   - `node gate.cjs`（原样逐字节）：**exit 0**，`failed = { staleUploadLostRetry: false, offlineUnlocked: false, stuckAfterOnline: false }`
   - `node sequence.cjs`（原样逐字节）：**exit 0**，`failed = { staleUploadLostRetry: false, offlineUnlocked: false, stuckAfterOnline: false }`
   - `node confirm.cjs`（原样逐字节）：**exit 0**，`unexpected = [false, false, false, false, false]`
   - `node expanded.cjs`（原样逐字节）：**exit 0**（14/14 跨标签 409 零误写、3D `mismatch` 只读、0 JS 异常；首次连跑时因 `[R1-F]` 100ms 窗口内 3D 轮询抢先进入只读拦截出现单次响应等待超时，独立复跑 47s 内与 `fixed_orig_r1.cjs` 双双一次 exit 0 通过）
   - `node valid_r2_r3.cjs`（原样逐字节）：**exit 0**，0/180/500 ms 落盘 JPEG 红占比 `0.9901–0.9903`、蓝占比 `0`，真实离线 WASM 5 帧
   - `node fixed_orig_r1.cjs`（原样逐字节）：**exit 0**，0 JS 异常
   - `node fixed_orig_r2_r3.cjs`（推迟首帧遥测至登录后、首帧等待期 900 ms 按需补帧并追加 3 个 Edge 防后台节流参数）：**exit 0**，首帧与质量断言一次通过，0 JS 异常
   - `node rework_verify.cjs`（稳定版 + 本轮新专项）：**连续 2 轮 exit 0**（`rework_verify_run1.log` / `rework_verify_run2.log`），0 JS 异常
2. **静态检查与后端全量基线回归**：
   - `node --check` 5 份前端 JS（`smartlamp.js` / `hub_cloud.js` / `client_vision.js` / `app.js` / `cad_entity_bridge.js`）：**5/5 exit 0**
   - `git diff --check`：**exit 0**
   - `.\.venv\Scripts\python.exe scripts/check_project.py`：**exit 0**（无串口，`demo_mode` 可用）
   - `.\.venv\Scripts\python.exe -m pytest -p no:cacheprovider --tb=short -q -W error::pytest.PytestUnhandledThreadExceptionWarning`：**`134 passed, 11 subtests passed`**（exit 0）
   - `.\.venv\Scripts\python.exe -m unittest discover -s tests -q`：**`Ran 55 tests / OK`**（exit 0）
3. **双留存备份轮转与未验证边界**：
   - 较早的 `SmartLamp_before_phase11_frontend_20261219.zip` 已轮转移入 `archive/backups/`；`backups/` 严格保持最近 2 份：
     1. `backups/SmartLamp_before_phase11_rework_4fa73df_20261219.zip`
     2. `backups/SmartLamp_before_phase11_rework2_c1bc170_20261220.zip`（SHA256：`BDB32909DDB05577CE587CD1B2B586D61BA156A181C55083A2C67642BF05224F`）
   - 本轮仍不涵盖实物上电联调、真人摄像头误报率、公网通知实测与浏览器底层 WASM 长时间多小时内存压测；暂不合入 `main`、不推送、不部署，移交 Codex 再次独立复核。

---

## 九、Phase 1.1 四轮导航与弹窗异步副作用整改及综合脚本稳定化复测（基于 `0c06975`）

针对 Codex 对 `frontend-phase11@0c06975` 第二轮独立终审复核单（`archive/temp/phase11_reaudit_0c069753_01/独立终审复核单.md`）唯一回派的产品问题（旧选灯响应迟到仍能触发 3D 导航/弹窗副作用）以及综合测试脚本 `rework_verify.cjs` 稳定性问题，本轮在 `frontend-phase11` 分支严格限定仅修改前端产品源码 `static/js/smartlamp.js` 与 `static/js/hub_cloud.js`（及本报告与 `WORKSPACE_MAP.md`），不改动后端接口/协议、3D 桥接 `hardware/3d_viewer/cad_entity_bridge.js`、固件、防误触阈值或任何历史实证目录。

### 1. 产品源码最小精准改动摘要

- **`static/js/smartlamp.js`（`finishDeviceSwitch` 结构化互斥返回值与提交后代际锚定）**：
  - `finishDeviceSwitch(epoch, nextState, ok, options)` 全分支统一返回语义互斥、零状态矛盾的结构化对象 `{ status, accepted, stale, reason, epoch, deviceId, revalidatePromise }`，其中 `status` 严格取值于 `"committed" | "stale" | "halted" | "offline" | "revalidating" | "failed"`，`accepted === (status === "committed")`，`stale === (status === "stale")`。
  - 针对跨设备成功 `render()` 会推进 `deviceEpoch`（`N+1 → N+2`）的既有行为，提交成功后明确返回 `render()` 产出的提交后 `committedEpoch` 作为 `epoch`，同时校验 `nextState.active_device_id` 一致性、`render` 拒收及 `smartlamp:state` 同步回调期重入取代/停机/断网边界；无 `state` 响应走 `revalidating` 并返回 `revalidatePromise`。既有 409、离线写锁、网络恢复与停机零重连语义保持不变。
- **`static/js/hub_cloud.js`（双令牌、目标快照与弹窗/配置防串扰门控）**：
  - 新增 `navActionSeq` 与 `actionModalSeq` 双令牌和 `snapshotDevice()` 快照工具；`openActionModal`、`closeActionModal(expectedModalSeq)`、`clearSensitiveUi` 以及顶栏 `#navHubBtn`/`#navControlBtn` 均推进令牌取消在途导航意图，并在关闭弹窗时按归属序号定向关闭且清空 `selectedActionDevice`。
  - `selectDevice()` 消费 `finishDeviceSwitch()` 的结构化结果：对 `stale` 静默返回（`errorMessage: null`，不抛错不弹旧 `toast`）；在途断网或停机阻断导航；无 `state` 兜底等待 `revalidatePromise` 并复核权威目标与可写态；未过期 409/5xx/网络失败继续触发重校准。
  - 新增统一入口 `runDeviceNavigation(device, action, { fromModal, modalSeq })`：点击瞬间固定目标设备快照与操作/弹窗令牌，仅当仍属最新操作、弹窗归属一致、`status === "committed"`、目标与提交后 `committedEpoch` 一致且处于已确认可写状态时，才执行 3D 跳转、切控制视图或关闭当前弹窗；旧成功与旧失败均不覆盖新弹窗、新 `toast`、控制反馈条与设备配置展示。
  - 同步将设备操作弹窗内的重命名（`#actionRenameBtn`）、重置令牌（`#actionRotateTokenBtn`）、删除（`#actionDeleteBtn`）的跨 `await` 调用改为点击瞬间快照目标设备，按 `modalSeq` 定向关弹窗并在渲染前校验停机/切灯/代际状态。（**更正**：本轮仅对 `#addDeviceForm` 的后续状态刷新做了 `epoch` 守卫，未将 `#addDeviceModal` / `#addDeviceForm` 本身纳入窗口/请求归属与取消旧导航校验，该遗漏已按 Codex 独立复核单在第十章完整补齐。）

### 2. Edge 60s 崩溃根因对照与综合脚本稳定化（严格区分已证实事实与待验证归因）

隔离实证目录：`archive/temp/phase11_rework3_verify_20261220/`（详细修前/修后对照见 `edge_crash_before_baseline.json` 与 `edge_crash_before_after_comparison.json`）。

- **已证实事实（只读提取自 `archive/temp/phase11_reaudit_0c069753_01`）**：
  1. Codex 复核目录中全部 8 份 9.6 MB Crashpad `.dmp`（含 4 次 `rework_verify.cjs` / `diagnostic_C_onward.cjs` 超时及 4 次短脚本残留进程）均发生在 `msedge.exe 159.0.4402.55` 启动后 `60.46s–65.32s`，主线程 `CrBrowserMain` 抛出未捕获 MSVC C++ 异常 `0xe06d7363`（RTTI `.?AUhresult_access_denied@winrt@@`，`HRESULT=0x80070005 / E_ACCESSDENIED`），调用链经过 `edge_search_indexer` / `PinRecommendationsIndexer`（检查默认启用的 `LocalBrowserDataShare`、`msPinRecommendationsIndexer`、`msEnableOsUpgradePinIndexer`）及 WinRT `Windows.System.UserProfile.FirstSignInSettings`。
  2. 原版 `rework_verify.cjs` 存在 4 处夹具隐患：`CDPConn` 缺少 `ws.onclose`/`onerror`/`readyState` 校验与 `edgeProc` 退出/`Inspector.targetCrashed` 快速失败（导致浏览器崩溃伪装为 45s CDP 超时）；`edgeProc.stderr` 管道未消费；`freshTab()` 与 `tabB` 导航未等待 `Page.loadEventFired` 及本次唯一 URL 标记与 `document.readyState === 'complete'`；Windows Edge 兼容层重拉导致简单 `edgeProc.kill()` 遗留孤儿进程。
- **针对性稳定化改造（仅改新目录 `rework_verify.cjs`，零删减既有断言）**：
  - 仅在测试实例隔离配置与启动参数中预置 `Default/Preferences`（`local_browser_data_share.enabled = false`）、添加 `--edge-skip-compat-layer-relaunch`、关停上述实证定位的 Edge 后台索引/站点固定特性组与自动化抑噪开关；
  - 加固 `CDPConn` 断连/崩溃 fail-fast 与 `edgeProc.stderr` 环形消费；加固 `freshTab()` 及 `tabB` 的单调 `navToken` + `Page.loadEventFired` + `location.search` & `readyState === 'complete'` 校验，并在 `C.wasm` 后将 `tabB` 导回 `about:blank` 释放闲置 SSE；
  - 进程清理严格限定为本轮独立测试实例 PID（先 `Browser.close` 优雅退出，仅在存活时按精准 `edgeProc.pid` / `harnessProc.pid` 执行 `taskkill /PID ... /T /F`，绝不按进程名泛杀）；
  - 追加 `NavModalRaces` 专项补验：卡片旧 3D 迟到 200、弹窗 A→3D 迟到 200 不扰动新弹窗 B（不发新 select 与 B 确认控制终端双路径）、弹窗旧 503 与网络异常迟到不覆写新 `toast`/反馈/弹窗/设备配置展示、弹窗旧重命名 `PATCH` 200/500 迟到不误关新弹窗、结构化返回值无状态矛盾及正常弹窗 3D 入口对照。
- **待 Codex 沙箱实测验证的归因边界**：
  - 本机非受限桌面令牌下，修前运行本就未触发 60s WinRT `E_ACCESSDENIED` 崩溃（上一轮 2/2 均 0 份 `.dmp`）。因此本机 3 轮连跑已实证 `CDPConn`/`freshTab`/`stderr`/精准 PID 优雅退出（`code=0`）、`0` 份 `.dmp` 及新增导航弹窗断言稳定通过；而“禁用上述 Edge 特性组与 `local_browser_data_share` 首选项能够彻底消除 Codex 受限 Windows 沙箱内的 60s 崩溃”需由 Codex 在其独立沙箱内复跑新版 `rework_verify.cjs` 最终确认。

### 3. 本轮全量门禁、连续三轮综合实测与基线回归（`archive/temp/phase11_rework3_verify_20261220/`）

10 份原样复跑脚本（`live_server_harness.py`、`navigation_gate.cjs`、`navigation_normal.cjs`、`gate.cjs`、`sequence.cjs`、`confirm.cjs`、`expanded.cjs`、`valid_r2_r3.cjs`、`fixed_orig_r1.cjs`、`fixed_orig_r2_r3.cjs`）均逐字节复制自 `archive/temp/phase11_reaudit_0c069753_01/`，SHA256 10/10 一致（见 `copied_files_sha256.json`）。

1. **原样导航门禁与既有原样门禁（9/9 全部一次 exit 0）**：
   - `node navigation_gate.cjs`（原样）：**exit 0**，放行旧 `lamp-b -> 3d` 响应后仍停留在 `/` 控制页，`ui="lamp-main"`、`server="lamp-main"`、仅 2 次 `/select`（`lamp-b/select → lamp-main/select`）、双灯 0 指令、0 JS 异常（见 `navigation_gate.json` 与修后 `screenshots/nav_before.png`、`screenshots/nav_after.png`）
   - `node navigation_normal.cjs`（原样）：**exit 0**，正常进入 `/3d/?device_id=lamp-b&preset=pcb_compact`，3D 桥接与服务端均确认 `lamp-b`，双灯 0 指令、0 JS 异常（见 `navigation_normal.json`）
   - `node gate.cjs` / `node sequence.cjs`（原样）：**双 exit 0**，`failed = { staleUploadLostRetry: false, offlineUnlocked: false, stuckAfterOnline: false }`
   - `node confirm.cjs`（原样）：**exit 0**，`unexpected = [false, false, false, false, false]`
   - `node expanded.cjs`（原样）：**exit 0**，14/14 跨标签旧目标 409 零误写，3D `mismatch` 只读，0 JS 异常
   - `node valid_r2_r3.cjs`（原样）：**exit 0**，0/180/500 ms 落盘 JPEG 红占比 `0.9901 / 0.9901 / 0.9902`、蓝占比 `0`，真实离线 WASM 5 帧，0 JS 异常
   - `node fixed_orig_r1.cjs` / `node fixed_orig_r2_r3.cjs`（原样）：**双 exit 0**，0 JS 异常
2. **升级版 `rework_verify.cjs` 连续 3 轮完整实跑（3/3 全部 exit 0，逐轮独立日志与 JSON）**：
   - **Run 1**（`rework_verify_run1.log` / `rework_verify_run1.json`）：**exit 0**，耗时 `143.05s`，`edgePid=10104` 优雅退出 `code=0`，Crashpad `0` 份 `.dmp`，双回合真 WASM `5.13s / 1.59s`，保活 289 帧 0 错，`NavModalRaces` 7 组全过，0 异常
   - **Run 2**（`rework_verify_run2.log` / `rework_verify_run2.json`）：**exit 0**，耗时 `142.12s`，`edgePid=45276` 优雅退出 `code=0`，Crashpad `0` 份 `.dmp`，双回合真 WASM `4.19s / 1.49s`，保活 287 帧 0 错，`NavModalRaces` 7 组全过，0 异常
   - **Run 3**（`rework_verify_run3.log` / `rework_verify_run3.json`）：**exit 0**，耗时 `140.91s`，`edgePid=44080` 优雅退出 `code=0`，Crashpad `0` 份 `.dmp`，双回合真 WASM `3.81s / 1.25s`，保活 285 帧 0 错，`NavModalRaces` 7 组全过，0 异常
3. **静态检查、后端全量基线回归与备份轮转**：
   - `node --check` 5 份前端 JS：**5/5 exit 0**（`node_checks.log`）
   - `scripts/check_project.py`：**exit 0**（`check_project.log`，无串口，`demo_mode` 可用）
   - `pytest -p no:cacheprovider --tb=short -q -W error::pytest.PytestUnhandledThreadExceptionWarning`：**`134 passed, 11 subtests passed in 17.32s`**（exit 0，`pytest.log`）
   - `unittest discover -s tests -q`：**`Ran 55 tests in 3.600s / OK`**（exit 0，`unittest.log`）
   - `backups/` 双留存轮转：较旧 `SmartLamp_before_phase11_rework_4fa73df_20261219.zip` 已移入 `archive/backups/`，`backups/` 现保留 `SmartLamp_before_phase11_rework2_c1bc170_20261220.zip` 与本轮基线 `SmartLamp_before_phase11_rework3_0c06975_20261220.zip`（SHA256：`A682C81394F755852E261728E640A7AE1672086AC7AF922DC236488629510C22`）。
   - 仍不涵盖实物上电联调、真人摄像头误报率、公网通知与长时多小时底层 WASM 内存压测；已提交至 `frontend-phase11`，暂不合入 `main`、不推送、不部署，移交 Codex 最终独立复核。

---

## 十、Phase 1.1 五轮新增设备弹窗互斥闭环（方案 A+）与综合脚本导航清理加固实证（基于 `637579b`）

针对 Codex 对 `frontend-phase11@637579b` 独立终审复核单（`archive/temp/phase11_reaudit_637579bf_01/独立终审复核单.md`）唯一定向回派的产品范围（新增设备弹窗的异步操作归属）及独立测试脚本稳定性问题，经赤鸢兄与 Codex 交叉拍板采用**方案 A+（最小闭环、不引入待领取配置队列）**，本轮严格限定仅改动前端领地 `static/js/hub_cloud.js`、`templates/index.html`、`static/css/smartlamp.css`（及本报告与 `WORKSPACE_MAP.md`），未改动 `static/js/smartlamp.js`、后端、3D 桥接、通信协议、固件、防误触阈值或任何历史实证目录。

### 1. 产品源码最小闭环改动摘要（方案 A+）

- **`static/js/hub_cloud.js`**：
  - **独立序号与双入口取消旧导航**：引入独立的 `addModalSeq`、`addSubmitSeq`、`rotateTokenSeq` 及状态机 `addModalState`（`"closed" | "form" | "submitting" | "verifying" | "token"`）与 `activeAddSubmit` / `activeTokenDisplay` / `activeRotateOp`；顶栏 `#hubAddDeviceBtn` 与卡片 `.hub-add-card` 两个新增入口打开时均立即调用 `cancelPendingNavigation()`，取消任何在途选灯/3D 导航意图。
  - **创建期间互斥锁、防重提与超时核实解锁**：提交期间锁定表单输入、禁用 `#submitAddDeviceBtn` 与 `#closeAddDeviceBtn`，阻止重复提交、普通关闭、`Escape` 关闭、跨入口重开、切换设备操作弹窗与触发选灯导航，并提供清晰等待提示；引入有界请求超时（默认 `15000 ms`，受控测试可通过只读覆盖缩短验证），超时绝不永久锁死——立即解锁关闭并转入 `verifying` 主动拉取 `/api/state?v=2` 核实服务端设备状态：
    - 核实到设备已在服务端创建成功：明确提示前往该设备菜单执行「重置 ESP32 连接令牌」，锁定重复提交直到修改表单或关闭重开；
    - 核实确认尚未创建：解锁表单与提交按钮允许重试或关闭；
    - 核实亦失败（结果仍未知）：解除关闭锁定并诚实提示先核实设备中心列表再决定是否重试；
    - 所有在途/超时后的迟到成功或失败响应均经 `addModalSeq` + `addSubmitSeq` + `settled` 校验，绝不覆写新窗口、草稿或提示。
  - **设备归属展示与确认保存后关闭**：新增设备与重置令牌展示一次性 `config.py` 片段时，保持 `#esp32SnippetPre` 文本纯净不变，同时在 `#tokenResultMeta` 明确显示 `归属设备：<名称>（ID: <id>） · <新增设备签发/重置连接令牌>` 并动态切换弹窗标题；未点击「一键复制」或勾选 `#confirmTokenSavedCheckbox` 确认保存前，阻止 `#doneTokenBtn`、`#closeAddDeviceBtn`、`Escape` 误关及跨入口覆盖，确认保存后关闭并清空明文。
  - **重置令牌与新增设备共用展示区互斥**：`#actionRotateTokenBtn` 在途期间锁定 `#deviceActionModal` 关闭/重开/重复点击及其他操作按钮，阻止打开 `#addDeviceModal`；成功时关闭操作弹窗、推进 `addModalSeq` 并切入带明确归属的令牌展示与确认保存闭环；超时不永久锁死并核实当前设备状态；新增提交或未确认令牌展示期间同样阻止打开 `#deviceActionModal` 或发起重置令牌。
  - **登出 / 401 / 停机清理最高优先级**：`clearSensitiveUi()`（及 `#logoutBtn` 点击首行同步触发、`smartlamp:auth-required` 事件）无条件取消全部超时计时器、推进全部序号、清除所有锁与明文 DOM、关闭业务弹窗，绝不受提交锁或未确认保存阻拦；登出/401 后越过超时阈值仍严格 **0 核实请求**、迟到响应 **0 副作用**。
- **`templates/index.html`、`static/css/smartlamp.css`**：仅在 `#addDeviceForm`、`#tokenResultBox` 和 `#deviceActionModal` 内增补 `#addDeviceStatusText`、`#tokenResultMeta`、`#confirmTokenSavedCheckbox`、`#tokenResultHint`、`#actionModalStatusText` 及配套深炭暖光样式，零多余业务模块。

### 2. 新增弹窗原样复核脚本与独立方案 A+ 互斥实证对照

隔离实证目录：`archive/temp/phase11_rework4_verify_20261220/`（12 份原样复核脚本 `live_server_harness.py`、`add_gate.cjs`、`add_handlers.cjs`、`navigation_gate.cjs`、`navigation_normal.cjs`、`gate.cjs`、`sequence.cjs`、`confirm.cjs`、`expanded.cjs`、`valid_r2_r3.cjs`、`fixed_orig_r1.cjs`、`fixed_orig_r2_r3.cjs` 均逐字节复制自 `phase11_reaudit_637579bf_01`，SHA256 12/12 一致，见 `copied_files_sha256.json`）。

| 脚本与命令 | 实测退出码 | 实证结果说明 |
| :--- | :---: | :--- |
| `node add_gate.cjs nav`（原样复核脚本） | **exit 0** | 放行迟到 `lamp-b/select` 响应后仍停留在 `/`、新增窗口与表单草稿 `Demo-B` 完好、仅 1 次 `/api/devices/lamp-b/select`、双灯 0 指令、0 JS 异常（见 `add_nav.json`、`screenshots/nav_after.png`） |
| `node add_gate.cjs order`（原样并发脚本，按实测保留） | **exit 1** | 因方案 A+ 明确在 Demo-A 创建在途期间阻止普通关闭与发起并发提交 Demo-B，脚本等待 `DEMO-ONLY: Demo-B` 超时按实际行为失败，**未将其认定为通过**，完整保留 `add_gate_order.log` |
| `node add_handlers.cjs`（原样并发处理器脚本，按实测保留） | **exit 1** | 零运行异常，在断言 `before.display === 'DEMO-ONLY: Demo-B'` 处实际得到 `''`，证明 Demo-A 挂起期间并发关闭重开提交 Demo-B 已被阻止，完整保留 `add_handlers.log` |
| `node add_mutex_handlers.cjs`（新增方案 A+ 独立处理器回归） | **exit 0** | 零网络交叉验证顶栏/卡片双入口取消旧 3D 导航、创建在途阻止重复提交/关闭/Esc/重开/切操作弹窗、首份归属可见与确认保存后关闭、后续正常创建 Demo-B、超时核实三路径（已创建/未创建/核实失败）与迟到旧响应零副作用、重置令牌全互斥及 401/登出最高优先级清理（401 后核实请求 = `0`） |
| `node add_mutex_gate.cjs`（新增方案 A+ 真实 Edge 端到端互斥门禁） | **exit 0** | 真实 Headless Edge + 本地 Flask + 双虚拟灯全通过 7 大场景：顶栏与卡片双入口取消旧 3D 导航；创建锁定全阻止 + 真实 HTTP 201 签发归属展示（`书房一号新灯 / lamp-mutex-1`）+ 未确认保存阻止误关 + 勾选确认后关闭并刷新卡片 + 后续正常创建 `卧室二号新灯 / lamp-mutex-2`；超时核实三路径（真实后端已建 `lamp-timeout-exists` 提示重置令牌禁重提 / 未建解锁 / 核实 503 解锁不锁死）；重置 `lamp-b` 令牌全程互斥、归属切换与超时核实解锁；提交中 401 最高优先级清密（`stateCallsAfter401=0`）与未确认令牌态主动登出强制清密；正常 3D 入口进入 `/3d/?device_id=lamp-b&preset=pcb_compact`；全程双灯 0 指令、0 JS 异常（见 `add_mutex_gate.json` 与 `mutex_screenshots/`） |

### 3. 综合脚本 `rework_verify.cjs` 导航/清理加固与连续三轮完整实证

- **仅修测试夹具（零删减原 311 条 `assert.` 断言、未放宽业务时限）**：
  - `CDPConn` 新增 `eventWaiters` 集合与可取消 `createEventWaiter()`，`failAll()` / `close()` / 显式取消立即清除监听器与计时器；
  - 新增统一协调函数 `navigateAndWaitLoad()` 与 `runActionAndWaitLoad()`，替换全部 6 处裸 `once + await send`（`login`、`freshTab`、`B.tabB`、`C.wasm`、`C.wasm.tabBBlank`、`NavModal.4.3d`），立即合并处理导航 RPC 与 `Page.loadEventFired` 的成功/失败，消除未捕获 Promise rejection 绕开 `finally` 的根因，并逐次记录导航阶段统计与详细 `[CLEANUP]` 进程退出/清理摘要；同时将 `harnessProc` 启动等待纳入 `try ... finally` 保护。
- **本机连续三轮完整实测（3/3 全部一次 exit 0，见 `matrix.status`）**：
  - **Run 1**（`rework_verify_run1.json` / `rework_verify_run1.log`）：**exit 0**，耗时 `141.06s`，53/53 导航阶段记录完整，遥测保活 285 帧 0 错，双回合真 WASM `3156 ms / 556 ms`，`edgePid=5072` `graceful_browser_close` 退出 `code=0`，Crashpad `0` 份 `.dmp`，双标签 0 异常；
  - **Run 2**（`rework_verify_run2.json` / `rework_verify_run2.log`）：**exit 0**，耗时 `140.87s`，53/53 导航阶段记录完整，遥测保活 285 帧 0 错，双回合真 WASM `3188 ms / 546 ms`，`edgePid=49520` `graceful_browser_close` 退出 `code=0`，Crashpad `0` 份 `.dmp`，双标签 0 异常；
  - **Run 3**（`rework_verify_run3.json` / `rework_verify_run3.log`）：**exit 0**，耗时 `141.94s`，53/53 导航阶段记录完整，遥测保活 287 帧 0 错，双回合真 WASM `3016 ms / 599 ms`，`edgePid=15704` `graceful_browser_close` 退出 `code=0`，Crashpad `0` 份 `.dmp`，双标签 0 异常。
- **客观环境声明**：本机在受限工具沙箱内实测 Headless Edge 渲染器启动受阻于 `CDP timeout on Page.enable`（因此全部浏览器验证在本机桌面非沙箱模式下完成）；受限沙箱环境内 Edge 首次导航偶发停住及独立三连稳定性仍需由 Codex 在其独立沙箱内复跑新版 `rework_verify.cjs` 最终确认，本轮已确保任何导航失败/超时 100% 走入清理并输出完整诊断阶段。

### 4. 原样回归门禁、静态检查、后端基线与交付卫生

1. **9 份原样回归门禁（9/9 全部首跑 exit 0，见 `gates.status`）**：
   - `node navigation_gate.cjs` / `node navigation_normal.cjs`：**双 exit 0**（竞态停 `/` 仅 2 次 select，正常 3D 确认 `lamp-b`，双灯 0 指令）
   - `node gate.cjs` / `node sequence.cjs`：**双 exit 0**（`failed = { staleUploadLostRetry: false, offlineUnlocked: false, stuckAfterOnline: false }`）
   - `node confirm.cjs`：**exit 0**（`unexpected = [false, false, false, false, false]`）
   - `node expanded.cjs`：**exit 0**（14/14 跨标签旧目标 409 零误写，3D `mismatch` 只读，0 JS 异常）
   - `node valid_r2_r3.cjs`：**exit 0**（0/180/500 ms 落盘 JPEG 红占比 `0.9902 / 0.9899 / 0.9899`、蓝占比 `0`，真实离线 WASM 5 帧）
   - `node fixed_orig_r1.cjs` / `node fixed_orig_r2_r3.cjs`：**双 exit 0**
2. **静态检查与后端全量回归（均在隔离 `work/` 执行）**：
   - `git diff --check`：**exit 0**（`git_diff_check.log`）
   - 5 份 `node --check`：**5/5 exit 0**（`node_checks.log`）
   - `scripts/check_project.py`：**exit 0**（`check_project.log`，无串口，`demo_mode` 可用）
   - `pytest -p no:cacheprovider --tb=short -q -W error::pytest.PytestUnhandledThreadExceptionWarning`：**`134 passed, 11 subtests passed in 17.09s`**（exit 0，`pytest.log`）
   - `unittest discover -s tests -q`：**`Ran 55 tests in 3.601s / OK`**（exit 0，`unittest.log`）
3. **备份双留存与交付目录卫生**：
   - 较旧 `SmartLamp_before_phase11_rework2_c1bc170_20261220.zip` 已按军规轮转移入 `archive/backups/`；`backups/` 现严格保留最近 2 份：
     1. `backups/SmartLamp_before_phase11_rework3_0c06975_20261220.zip`
     2. `backups/SmartLamp_before_phase11_rework4_637579b_20261220.zip`（SHA256：`55BE6D3EF2946CDDF1C45BFFEED5121C36E01B50FF80A4E63C12EEC71034AA4D`）
   - 隔离目录 `archive/temp/phase11_rework4_verify_20261220/` 已清除全部 22 份 `profile_*` 与 22 份 `runtime_*`（清除前审计转储总计 `0` 份 `.dmp`，见 `cleanup_and_dump_audit.json`），仅保留脚本、日志、JSON 实证与测试截图，无 profile、运行时配置或转储残留；不合入 `main`、不推送、不部署，移交 Codex 最终复核。


---

## 十一、Phase 1.1 六轮独立终审缺陷定向收口与夹具加固实证（基于 `22daf1d0`）

针对 Codex 对 `frontend-phase11@22daf1d0` 独立终审复核单（`archive/temp/phase11_reaudit_22daf1d0_01/独立终审复核单.md`）查出的 5 项产品问题（3 项 P1 + 2 项 P2）及 2 处测试夹具缺陷，经赤鸢兄确认方案后，本轮严格按“定向修复、不重做选灯状态机、不改冻结协议、不动后端/固件/历史实证目录”的边界完成整改，并在全新隔离目录 `archive/temp/phase11_rework5_verify_20261220/` 内跑通全量验证（暂未合入 `main`、未推送、未部署）。

### 1. 本轮产品与夹具改动摘要

- **`static/js/hub_cloud.js`（5 项产品缺陷全量闭环）**：
  1. **P1｜重复 ID 双层防护与超时核实精准归属**：提交前先校验自定义 ID 格式（`^[A-Za-z0-9_-]{1,32}$`）并拦截 `latestState.devices` 中已知重复 ID（本地直拦 **0 次 POST**，不引导重置已有设备）；若本地状态落后/跨标签并发撞 ID 触发超时核实，`classifyVerifiedDevice()` 严格只按精确 `d.id === targetId` 匹配、**绝不回退按 `name` 猜测**，明确区分 `existing_conflict`（提交前已存在）、`ambiguous_conflict`（ID 已被不同名称/类型/模型设备占用，来源不明，不报成功、不引导重置）、`created_this_request` / `created_matching_explicit`（新增精确命中）与 `not_found_yet`。
  2. **P1｜留空自动 ID 同创建意图复用与双向竞态幂等（零协议变更）**：留空 ID 提交时，前端沿用现有可选 `id` 字段，为当前创建意图生成 48-bit 熵固定 ID（`<lamp|gps>-<12位hex>`，避开已知 ID）；超时未查到时文案明确区分“此刻尚未查到”与“不能确定未创建”，保留关闭能力；点击重试严格复用同一 ID——原 POST 后到时撞后端 `_LOCK` 唯一约束返回 400（服务端仅 1 台设备），原 POST 先到使重试收 400 时前端自动二次核实确认由先前在途请求建出并拦停重复建灯（若 SSE 已推回该 ID 亦直接拦截 0 POST）。
  3. **P1｜弹窗焦点陷阱与顶栏离页入口四态门控**：新增模态框 `Tab`/`Shift+Tab` 捕获级焦点环与 `focusin` 兜底（保留 `#logoutBtn` 最高优先级），打开弹窗或切换至 `#tokenResultBox` 自动聚焦弹窗内控件，杜绝焦点泄漏到 `BODY` / `navHubBtn` / `navControlBtn` / `nav3dLink`；同时给 `#nav3dLink`、`#navHubBtn`、`#navControlBtn` 及应用内同页链接统一挂接 `isTokenFlowBlockingNavigation()` 拦截与 `aria-disabled` 提示，覆盖 **创建中**、**重置中**、**未确认保存**（全阻断留守 `/`）与 **已确认保存 / 正常态**（解除阻塞、清密后正常进 `/3d/`）。
  4. **P2｜`pagehide` 与停机统一强制清理**：`hub_cloud.js` 的 `pagehide` 与新接通的 `smartlamp:sync-halted` 事件统一调用幂等、零网络请求的 `clearSensitiveUi()`，覆盖在途态（`submitting`/`verifying`/`rotating`）与展示态（`token`），清空明文/元数据/确认勾选、销毁全部定时器并维持 `online` 零自动重连。
  5. **P2｜重置令牌超时核实绑定 `rotateTokenSeq` 与独立定时器纳管**：新增 `activeRotateVerify` 跟踪对象与 `cancelActiveRotateVerify()`，在启动新一轮重置、同窗其他操作、关窗及停机时立即销毁旧核实定时器并令旧回包失效；回调同时核对 `modalSeq === actionModalSeq && myRotateSeq === rotateTokenSeq && !isRotateBusy()`，彻底杜绝旧核实回包覆盖新重置提示。
- **`static/js/smartlamp.js`、`templates/index.html`、`static/css/smartlamp.css`**：`stopAllSync()` 同步派发纯本地 `smartlamp:sync-halted` 事件；三处 `.modal-card` 增补 `tabindex="-1"` 兜底承接焦点环；增补 `.hub-nav-link.is-nav-blocked` 禁用反馈样式。
- **测试夹具加固（仅写入新隔离目录 `archive/temp/phase11_rework5_verify_20261220/`，原历史目录零改动）**：
  - `rework_verify.cjs`：`createEventWaiter` 标注 `err.code = "CDP_EVENT_TIMEOUT"`，`navigateAndWaitLoad()` 在任何 `await` 前即接好 `loadWaiter.promise` 的错误处理分支，仅在 `swallowLoadTimeout === true` 且确为预期加载超时时按需消化（`stage=load_swallowed`），彻底消除 `unhandledRejection` 绕过 `[CLEANUP]`；311 行原 `assert.` 断言全部保留。
  - `add_mutex_gate.cjs`：`loginAndOpenHub()` 在 `readyState === 'complete'` 后先等待“已确认设备 ID 或 `#authModal` 可见”再分支，消除首跑采样竞态；同步更新 4b 诚实文案断言。

### 2. 五项产品缺陷与夹具修复全量实证矩阵

隔离实证目录：`archive/temp/phase11_rework5_verify_20261220/`（12 份历史原样只读脚本逐字节复制并验 SHA256 12/12 一致，见 `copied_files_sha256.json`）。

| 验收项目与命令 | 实测退出码 | 实证结果与客观说明 |
| :--- | :---: | :--- |
| `node waiter_default.cjs false` / `true` & `node waiter.cjs` | **3/3 exit 0** | `false` → `outcome="caught"` + `[CLEANUP]`；`true` → `stage=load_swallowed` + `outcome="resolved"` + `[CLEANUP]`；`unhandled=[]`、`handledLater=0`（见 `waiter_false.log`、`waiter_true.log`、`waiter.log`） |
| `node add_mutex_handlers.cjs`（含五轮新增白盒 6a–6f） | **exit 0** | 全覆盖方案 A+ 互斥 + 本地重复 ID 直拦 0 POST + 跨标签重复 ID `ambiguous_conflict` + 显式 ID 不回退同名 + 自动 ID 复用与 400 反向核实 + `pagehide` 双态清密 + 顶栏 3D 四态门控 + 同窗二次重置旧核实零覆盖（见 `add_mutex_handlers.json`） |
| `node rework5_gate.cjs`（600 ms 加速真实 Edge 全场景） | **exit 0** | 5 项缺陷 `failed` 全 `false`：已知 `lamp-b` 本地 0 POST；跨标签 `lamp-race-dup` 真实 400 延迟核实判冲突/来源不明且不引导重置；显式 ID 不回退同名；自动 ID 原 POST 后到与先到双向均 `[201, 400]`、严格 **1 台设备**（`lamp-c4f0ad304300` / `lamp-88fc560186bf`）；创建中/重置中/未确认（35 次 Tab 全程只在弹窗 4 控件循环，0 次 `BODY`/`nav3dLink`）全拦截，已确认与正常态均可正常进入 `/3d/`（`confirmed`）；`pagehide` 在途/展示双态清密且 `online` 0 重连；同窗二次重置旧核实零覆盖；双灯 0 指令、0 JS 异常（见 `rework5_gate_fast.json`） |
| `node rework5_gate.cjs --default-timeout`（15 s 真实默认超时） | **exit 0** | 全部同上全场景在真实默认 15 秒超时下首跑一次全绿：原 POST 后到/先到均 `[201, 400]`、严格 1 台设备（`lamp-af75a09a574d` / `lamp-e023bcf62102`），`failed` 五项全 `false`，双灯 0 指令、0 JS 异常（见 `rework5_gate_default.json`） |
| `node add_mutex_gate.cjs` & `node add_gate.cjs nav` | **2/2 exit 0** | `add_mutex_gate.cjs` 含登录等待加固首跑即 exit 0，7 大互斥场景与 `normal3d` 全绿；原样 `add_gate.cjs nav` exit 0（原样 `add_handlers.cjs` 仍按方案 A+ 互斥策略实测 exit 1 并留档 `add_handlers.log`） |
| 9 份原样历史回归门禁（`navigation_gate`/`navigation_normal`/`gate`/`sequence`/`confirm`/`expanded`/`valid_r2_r3`/`fixed_orig_r1`/`fixed_orig_r2_r3`） | **9/9 首跑 exit 0** | 全部顺序首跑一次通过，无任何重跑补录 |
| `node rework_verify.cjs` 连续 3 轮（保留 311 行原断言） | **3/3 exit 0** | R1 `141576 ms` / R2 `142034 ms` / R3 `142410 ms`，均 `53/53 load_fired`、`285` 帧遥测保活、`graceful_browser_close code=0`、`crashDumpsAfterClose=0`、双标签 0 异常（见 `rework_verify_report_r1..r3.json`） |
| 静态与后端全量基线（隔离 `work/` 执行） | **全 exit 0** | `git diff --check`、5 份 `node --check`、`scripts/check_project.py`、`pytest` **`134 passed, 11 subtests passed in 17.46s`**、`unittest` **`Ran 55 tests in 3.574s / OK`** |

> **关于原样 `extra_default.cjs` / `extra.cjs` 用例 1 的客观接口差异说明**：因本轮按复核单建议启用了“提交前本地直接拦截已知重复 ID `lamp-b`（0 POST）”，原样旧脚本 `extra_default.cjs:12` 中 `await wait('window.http && ...')` 假设前端必须对已知 `lamp-b` 发出 POST，故会等待发包超时；本轮以 `rework5_gate.cjs`（默认 15s + 600ms 双版）同时完整覆盖“已知重复 ID 本地直拦（0 POST）”和“跨标签未知重复 ID 真实 POST 400 + 延迟响应超时核实（不误报成功、不引导重置）”两条路径，绝不放开本地直拦，亦未改动历史目录任何脚本。

### 3. 备份轮转、临时态清理与提交一致性

- **改前备份双留存**：改前已将 `frontend-phase11@22daf1d0` 全量跟踪文件归档至 `backups/SmartLamp_before_phase11_rework5_22daf1d0_20261220.zip`（SHA256：`7F5F1AD773688F4F34E0589AD6B88AB0EEED7652372479CA8029DBCFA9CC5B85`），较早的 `SmartLamp_before_phase11_rework3_0c06975_20261220.zip` 已按规移入 `archive/backups/`，`backups/` 严格仅保留最近 2 份。
- **隔离运行态清理审计**：清理前全隔离目录共统计 `18` 份 `profile_*`、`18` 份 `runtime_*`，实测 `.dmp` 转储数总计 **`0`**（记录于 `disposable_counts.json`），随后已全部清除至 `0` 残留；交由 Codex 复核时仅需参考报告与脱敏 JSON/日志，不直接分发截图。


---

## 十二、第六轮独立复核通过与 `main` 主分支正式合流收口（2026-12-20）

- **第六轮独立终审结论**：Codex 对 `frontend-phase11@ea51b1e` 出具 [独立终审复核单](file:///D:/项目/SmartLamp/archive/temp/phase11_reaudit_ea51b1e_01/独立终审复核单.md)，结论明确为**“上轮 5 项产品缺陷全部通过本轮定向复测，建议结束本轮产品返工，交朱鸢兄验收”**（直接逐字段验算 600ms 全量记录及 15s 默认超时分段合并记录，146 项文件与 12 份历史原样夹具 SHA256 全部一致，双灯 0 指令、0 未捕获 JS 异常；不阻断收尾的测试维护备注如 `handlers_complete.cjs` 已如实登记）。
- **主线合流与备份双留存**：
  - 合流前已将原 `main@50c17e0` 全量跟踪文件打包备份至 `backups/SmartLamp_before_phase11_merge_50c17e0_20261220.zip`（SHA256：`4F8100F60EA738CBE54455ED5B338FCE05D486208FD03FB57FDF22C0A5DEF850`），较早的 `SmartLamp_before_phase11_rework4_637579b_20261220.zip` 已按双留存规则轮转移入 `archive/backups/`。
  - 已在本地将 `frontend-phase11@ea51b1e`（完整涵盖 `backend@b373609` 与全部前端六轮收口成果）通过 `--no-ff` 无冲突合入 `main` 主分支（未推送远端、未部署），并在 `main` 主分支完成合流后静态检查、工程自检、`pytest` 与 `unittest` 全量实证复核。
