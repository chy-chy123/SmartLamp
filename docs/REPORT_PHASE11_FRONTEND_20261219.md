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
