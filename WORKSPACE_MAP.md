# SmartLamp 工作区结构与功能地图（WORKSPACE_MAP.md）

> **正式毕设题目**：《基于 STM32 的视觉手势交互与恒照度自适应护眼台灯系统设计》
> **用途**：供赤鸢兄本人及所有协同 Agent（朱鸢兄 / Codex / DSH / WorkBuddy）在任意新开会话中 10 秒理清项目结构、文件职责、当前状态与权限归属。
> **维护规则**：每次新增、删除、归档或重构重要模块时，必须同步更新本文件。

---

## 2026-12-20 Phase 1.1 双线合流与六轮独立终审全绿收口（已合入 `main`，待按需推送/部署）

基于 `backend@b373609` 与 `frontend-phase11@ea51b1e` 完成全部 Phase 1.1 跨端整改及第六轮独立终审复核（`archive/temp/phase11_reaudit_ea51b1e_01/独立终审复核单.md`，5 项产品缺陷全量定向复测通过，正式建议结束返工），经赤鸢兄拍板已完成本地 `--no-ff` 合流回 `main`（详见 [REPORT_PHASE11_FRONTEND_20261219](docs/REPORT_PHASE11_FRONTEND_20261219.md) 第十一章及合流收口附录；暂未推送远端、未部署）。

- 后端侧（`backend@b373609`）：`app.py`、`backend/api.py`、`backend/cloud_api.py`、`backend/config_store.py`、`backend/gesture_sources.py`、`tests/test_phase11.py`（配置写入目标绑定与手势来源全生命周期隔离）。
- 前端侧（`frontend-phase11@ea51b1e`）：`static/js/smartlamp.js`、`static/js/hub_cloud.js`、`static/js/client_vision.js`、`hardware/3d_viewer/cad_entity_bridge.js`、`templates/index.html`、`static/css/smartlamp.css`（R1 目标绑定与网络恢复锁、R2 跨标签/硬互斥/严格 `rVFC` 停帧/独立 `Hands` 生命周期、R3 触发时刻不可变原始帧抓拍与重试令牌隔离、选灯导航/弹窗副作用闭环、方案 A+ 新增/重置令牌互斥与重复 ID 双层防误报/自动 ID 幂等复用/焦点陷阱与顶栏四态门控/`pagehide` 停机清密/重置核实序号绑定）。
- 实证与备份状态：保留全部历史实证目录一字节未动；最新交付隔离目录 `archive/temp/phase11_rework5_verify_20261220/`（18 份 profile/runtime 清理前全目录 0 转储）与 Codex 第六轮独立复核目录 `archive/temp/phase11_reaudit_ea51b1e_01/` 完整留存；`main` 合流前已归档备份 `backups/SmartLamp_before_phase11_merge_50c17e0_20261220.zip`（SHA256 `4F8100F6...`）并完成双留存轮转。

## 2026-12-20 Phase 1.1 前端六轮独立终审缺陷收口与夹具加固（`frontend-phase11@ea51b1e`，已合入 `main`）

基于 `frontend-phase11@22daf1d0` 针对 Codex 独立终审复核单（`archive/temp/phase11_reaudit_22daf1d0_01/独立终审复核单.md`）5 项产品问题（3 项 P1 + 2 项 P2）及 2 处测试夹具缺陷完成定向整改，详见 [REPORT_PHASE11_FRONTEND_20261219](docs/REPORT_PHASE11_FRONTEND_20261219.md) 第十一章。本轮仅改动 `static/js/hub_cloud.js`、`static/js/smartlamp.js`、`templates/index.html`、`static/css/smartlamp.css` 及两份文档，未改动后端、冻结协议、选灯状态机、固件或任何历史实证目录，暂未合入 `main`、未推送、未部署。

- `static/js/hub_cloud.js`、`static/js/smartlamp.js`、`templates/index.html`、`static/css/smartlamp.css`：提交前校验格式并本地直拦已知重复 ID（0 POST），超时核实严格按精确 ID 分类归属（绝不把既有/元数据不符冲突误报新建或引导重置，显式 ID 绝不回退同名猜测）；留空自动 ID 由前端每创建意图生成固定 48-bit 随机 ID（`<lamp|gps>-<12位hex>`）并在重试时严格复用，区分“此刻尚未查到”与“不能确定未创建”，同时闭环原 POST 后到与先到（400 自动二次核实）双向竞态确保服务端仅建 1 台设备；补齐弹窗捕获级 `Tab`/`Shift+Tab` 焦点陷阱、`focusin` 兜底与顶栏 `#nav3dLink`/`#navHubBtn`/`#navControlBtn` 四态离页拦截（保留 `#logoutBtn` 最高优先级及已确认/正常态 3D 跳转对照）；`pagehide` 与 `smartlamp:sync-halted` 统一走 `clearSensitiveUi()` 强制清密（覆盖在途与展示双态、零自动重连）；重置令牌超时核实引入独立 `activeRotateVerify` 纳管定时器并绑定 `rotateTokenSeq` 校验，杜绝旧核实覆写新重置提示。
- 实证留档：保留全部历史实证目录未动；新建独立隔离实证目录 `archive/temp/phase11_rework5_verify_20261220/`（导出 146 项跟踪文件至 `work/` 并与最终提交逐字节一致，已清除全部 18 份 `profile_*` 与 18 份 `runtime_*` 且清除前全目录转储数均为 `0`，见 `disposable_counts.json`），12 份历史原样夹具 SHA256 12/12 一致；加固版 `rework_verify.cjs`（保留 311 行原断言，修复 `swallowLoadTimeout` rejection 竞态，`waiter_default false/true` 与 `waiter.cjs` 3/3 exit 0、`0` unhandledRejection）本机连续 3 轮全 exit 0（`141.58s / 142.03s / 142.41s`，53/53 `load_fired`，285 保活帧，`graceful_browser_close code=0`，0 转储）；新增 `rework5_gate.cjs` 加速 600ms 与默认 15s 双版全 exit 0（5 项缺陷 `failed` 全 `false`、双灯 0 指令、0 异常）；加固登录等待的 `add_mutex_gate.cjs`、`add_mutex_handlers.cjs`、原样 `add_gate.cjs nav` 与 9 份原样历史回归门禁 9/9 全部首跑 exit 0；`git diff --check`、5 份 `node --check`、`check_project.py`、`pytest` 134 passed + 11 subtests、`unittest` 55 OK 全绿。

## 2026-12-20 Phase 1.1 前端五轮新增设备弹窗互斥闭环（方案 A+）与综合脚本加固（`frontend-phase11`，已被六轮整改接续）

基于 `frontend-phase11@637579b` 针对 Codex 独立终审复核单（`archive/temp/phase11_reaudit_637579bf_01/独立终审复核单.md`）唯一产品回派范围与测试脚本稳定性问题，按赤鸢兄与 Codex 交叉确认的**方案 A+ 最小闭环**完成精准整改，详见 [REPORT_PHASE11_FRONTEND_20261219](docs/REPORT_PHASE11_FRONTEND_20261219.md) 第十章。本轮仅改动 `static/js/hub_cloud.js`、`templates/index.html`、`static/css/smartlamp.css` 及两份文档，未改动 `static/js/smartlamp.js`、后端、3D 桥接、协议、固件或任何历史实证目录，暂未合入 `main`、未推送、未部署。

- `static/js/hub_cloud.js`、`templates/index.html`、`static/css/smartlamp.css`：引入独立 `addModalSeq` / `addSubmitSeq` / `rotateTokenSeq` 序号与互斥状态机；顶栏 `#hubAddDeviceBtn` 与卡片 `.hub-add-card` 双入口打开均立即取消旧导航；创建及重置令牌在途期间锁定防重提/防普通关闭/防 `Escape` 关闭/防跨入口覆盖与共用展示区踩踏；超时不永久锁死，自动解锁关闭并先拉取 `/api/state?v=2` 核实服务端设备状态（已建禁重提引导重置令牌 / 未建解锁 / 核实失败诚实提示先核实列表）；成功后清晰展示设备归属（名称+ID+签发来源）与纯净一次性 `config.py`，须复制或勾选确认已保存后方可关闭；登出 / 401 / 停机清理优先级最高，同步销毁计时器并强制清密关窗。
- 实证留档：保留全部历史实证目录未动；新建独立隔离实证目录 `archive/temp/phase11_rework4_verify_20261220/`（导出 146 项跟踪文件至 `work/` 并与最终提交逐字节一致，已清除全部 22 份 `profile_*` 与 22 份 `runtime_*` 且清除前转储计数全 `0`），12 份原样复核脚本 SHA256 一致（`copied_files_sha256.json`）：原样 `add_gate.cjs nav` exit 0；原样并发脚本 `add_gate.cjs order` 与 `add_handlers.cjs` 按方案 A+ 互斥策略实测 exit 1 并原样保留日志；新增独立方案 A+ 互斥门禁 `add_mutex_handlers.cjs` 与 `add_mutex_gate.cjs` 双 exit 0（覆盖双入口取消导航、创建锁/归属/确认保存关闭/后续正常创建、超时核实三路径、重置令牌互斥、401/登出最高优先级清理与正常 3D 入口）；9 份原样回归门禁 9/9 首跑 exit 0；加固版 `rework_verify.cjs`（311/311 原断言保留，修复 `CDPConn` 事件等待器与 6 处导航协调器杜绝未捕获 rejection 绕开清理）本机连续 3 轮全 exit 0（3/3 优雅退出 `code=0`、`0` 份 `.dmp`）；`git diff --check`、5 份 `node --check`、`check_project.py`、`pytest` 134 passed + 11 subtests、`unittest` 55 OK 全绿。

## 2026-12-20 Phase 1.1 前端四轮导航/弹窗副作用整改与综合脚本稳定化复测（`frontend-phase11`，已被五轮整改接续）

基于 `frontend-phase11@0c06975` 针对 Codex 第二轮独立终审复核单（`archive/temp/phase11_reaudit_0c069753_01/独立终审复核单.md`）唯一回派的旧选灯迟到导航/弹窗副作用问题及 `rework_verify.cjs` 稳定性问题完成限定范围精准整改，详见 [REPORT_PHASE11_FRONTEND_20261219](docs/REPORT_PHASE11_FRONTEND_20261219.md) 第九章。本轮仅改动 `static/js/smartlamp.js`、`static/js/hub_cloud.js` 及两份文档，未改动后端接口/协议、3D 桥接、固件、防误触阈值或历史实证目录，暂未合入 `main`、未推送、未部署。

- `static/js/smartlamp.js`、`static/js/hub_cloud.js`：`finishDeviceSwitch()` 全分支返回语义互斥、零状态矛盾的结构化采纳对象（锚定 `render()` 提交后的 `committedEpoch`）；`hub_cloud.js` 引入 `navActionSeq` / `actionModalSeq` 双令牌、`snapshotDevice()` 快照与统一 `runDeviceNavigation()` 门控，`selectDevice()` 对 `stale` 静默忽略不弹旧 `toast`，仅在仍属最新操作、弹窗归属一致、`status === "committed"`、目标与 `committedEpoch` 一致且已确认可写时才触发 3D 导航、切控制视图或定向关弹窗；同步加固弹窗重命名/重置令牌/删除的跨 `await` 快照与归属关闭。
- 实证留档：保留全部历史证据目录未动；新建独立隔离实证目录 `archive/temp/phase11_rework3_verify_20261220/`（导出 146 项跟踪文件至 `work/` 且与最终提交逐字节一致），原样逐字节复跑 10 份门禁夹具（`navigation_gate.cjs`、`navigation_normal.cjs`、`gate.cjs`、`sequence.cjs`、`confirm.cjs`、`expanded.cjs`、`valid_r2_r3.cjs`、`fixed_orig_r1.cjs`、`fixed_orig_r2_r3.cjs` 9/9 一次 exit 0），升级版 `rework_verify.cjs`（追加 Edge 159 索引/固定特性关停、`CDPConn` 断连 fail-fast、`freshTab` 唯一导航标记、精准本实例 PID 清理与 `NavModalRaces` 7 组补验）连续 3 轮完整 exit 0（3/3 均为 `0` 份 Crashpad `.dmp`、Edge 优雅退出 `code=0`），并留存修前/修后客观对照 `edge_crash_before_after_comparison.json`（明确区分已证实事实与待 Codex 沙箱复跑验证归因）；全量 `node --check` 5/5、`check_project.py` exit 0、`pytest` 134 passed + 11 subtests、`unittest` 55 OK。

## 2026-12-20 Phase 1.1 前端三轮交错时序精准整改与复测（`frontend-phase11`，已被四轮整改接续）

基于 `frontend-phase11@c1bc170` 针对 Codex 第二轮独立交叉终审发现的三项交错时序缺陷（B1、B2、E1）与两项工程质量问题完成限定范围精准整改，详见 [REPORT_PHASE11_FRONTEND_20261219](docs/REPORT_PHASE11_FRONTEND_20261219.md) 第八章。本轮仅改动 `static/js/smartlamp.js`、`static/js/hub_cloud.js`、`static/js/client_vision.js` 及两份文档，未动后端/固件/防误触阈值/历史实证目录，暂未合入 `main`、未推送、未部署。

- `static/js/smartlamp.js`、`static/js/hub_cloud.js`（B1 / B2）：`selectDevice()` 离线/停机直拦并保留写锁；`activeDeviceSwitch` 与 `deviceEpoch` 绑定，分离网络状态与选灯操作，恢复/冲突/网络异常下选灯失败保持不可写并自动重校准权威目标（恢复后不自动重放）；`offline` 与 `startLiveSync()` 主动接管被取代的旧切换锁并刷新提示文案，迟到旧选灯回调绝不覆写新目标或误清更新切换锁；保留 401/登出/`pagehide` 零重连。
- `static/js/client_vision.js`（E1 + `safeCloseHandsEntry` 诊断修正）：引入单调上传请求令牌 `sosUploadOpSeq` / `activeSosUploadToken` 与 `isSosUploadOwner()`，按会话、来源、事件、设备代数与请求身份严格限制 SOS 重试缓存和横幅写权限，杜绝跨会话及同源不同事件迟到成功/503 清除新缓存；`safeCloseHandsEntry` 拆分关闭尝试、异步进行中、实际成功、同步/异步失败与无 `close` 方法计数，保留 `lastRetiredHandsCloseError` 诊断信息并打 `console.warn` 不再吞错。
- 实证留档：保留全部历史证据目录未动；新建独立隔离实证目录 `archive/temp/phase11_rework2_verify_20261220/`（导出 146 项跟踪文件至 `work/`），原样逐字节复跑 `gate.cjs`（三项 `failed` 全 `false`，exit 0）、`sequence.cjs`（三项 `failed` 全 `false`，exit 0）、`confirm.cjs`（五项 `unexpected` 全 `false`，exit 0）、`expanded.cjs` / `valid_r2_r3.cjs` / `fixed_orig_r1.cjs`（全 exit 0），以及解决 3 秒遥测有效期与分段 CDP 超时的稳定版 `rework_verify.cjs` 连续两轮 exit 0 和 `fixed_orig_r2_r3.cjs` exit 0；全量 `node --check` 5/5、`check_project.py` exit 0、`pytest` 134 passed + 11 subtests、`unittest` 55 OK。

## 2026-12-19 Phase 1.1 前端专项整改与二轮精准返工（`frontend-phase11`，已被 2026-12-20 三轮整改接续）

基于 `backend@b373609` 在独立分支 `frontend-phase11` 完成 R1/R2/R3 前端专项整改（`4fa73df`）及针对 Codex 独立交叉终审 5 项缺陷（A–E）与 4 项追加要求的二轮精准整改，详见 [REPORT_PHASE11_FRONTEND_20261219](docs/REPORT_PHASE11_FRONTEND_20261219.md)。本轮未修改任何后端/测试/固件/正式 STL/PCB 资产，完整保留上一轮与 Codex 原始复核证据目录，暂未合入 `main`、未推送。

- `static/js/smartlamp.js`、`static/js/hub_cloud.js`、`hardware/3d_viewer/cad_entity_bridge.js`（R1 + 二轮 B 与网络恢复写入保护）：统一写入上下文（`deviceId` + `deviceEpoch` + 操作令牌）与 409 冲突恢复锁；新增 `syncHalted` / `networkOffline` / `syncRevalidating` 保护离线与恢复未确认前零误写；`render()` 返回提交后的有效 `deviceEpoch` 供 `startLiveSync()` / `finishDeviceSwitch()` 接管，支持离线跨标签换灯、失败自动重试、恢复中途切灯、连续 `online` 事件、删当前设备后正常重建新目标 SSE，且 401/登出/`pagehide` 后零自动重连；3D 页面严格维持 URL 目标绑定与 `mismatch` 只读态。
- `static/js/client_vision.js`（R2 + R3 + 二轮 A/C/D/E 与启动异步竞争）：统一互斥手动会话状态机与操作身份/指针登记（覆盖 0/400 ms 停流延迟下按住与捏合全部取消路径，按活动类型单次收尾并发送递增失活帧）；按 `camSessionToken` 隔离独立 `Hands` 实例、静态闭包绑定与推理对象引用锁（防新旧回调交错、旧异常与旧 `finally` 串扰，退役实例有界跟踪与超时强制 `close()`）；`startCamera()` 5 个异步节点全路径核实会话归属；停流/换源彻底清除 `lastFailedSosSnapshot` 与重试入口，晚到上传失败不重建旧缓存。
- 实证留档：保留历史证据 `archive/temp/phase11_frontend_b373609/` 与 Codex 原始复核证据 `archive/temp/phase11_reaudit_4fa73df_01/` 未改动；本轮新隔离实证存于 `archive/temp/phase11_rework_verify_20261219/`（含原样 `confirm.cjs` 5 项全 `false`、新增 `rework_verify.cjs`、`expanded.cjs` 14 项 409、`valid_r2_r3.cjs`、及修正 5 处遥测与首帧质量断言的原夹具副本 `fixed_orig_r1.cjs`/`fixed_orig_r2_r3.cjs`）。全量回归 `node --check` 5/5、`check_project.py` exit 0、`pytest` 134 passed + 11 subtests、`unittest` 55 OK。

## 2026-12-19 Phase 1.1 后端补充整改（backend，待前端联验）

原终审的通过结论仅限原覆盖场景。R1 跨标签配置误控、R2 重载来源冲突、R3 触发帧抓拍需按 [前端联验工单](docs/WORKORDER_PHASE11_FRONTEND_20261219.md) 复测。前端未配套前，云网关或多设备的无目标配置写会返回 409；旧页面重复使用同一来源的小帧号仍会被去重。暂不作为整机放行依据。

- `backend/cloud_api.py`、`backend/api.py`：在持久化及发令前校验两条配置入口的查询和 JSON 目标；`backend/config_store.py` 支持 `SMARTLAMP_CONFIG_PATH`（显式构造路径优先）。
- `app.py`、新增 `backend/gesture_sources.py`：按会话及设备管理当前来源、序号、退役来源和手势状态，登录/登出、切灯、模式或映射写入、删除设备分别处理。单进程最多 256 个上下文，每个记住最近 32 个退役来源；不是永久身份认证或多租户隔离。
- 新增 `tests/test_phase11.py`：15 条专项检查；基线 11 failed / 4 passed → 15 passed。全量 134 passed + 11 subtests，unittest 55 OK。本机 `archive/temp/phase11_backend_50c17e0/` 留存隔离复测、交付及回滚证据；原复核材料 `archive/temp/phase1_reaudit_50c17e0_01/` 保留。

## 2026-12-19 第一阶段双线合流与真实联调终审通过（已合入 `main`）

以下状态优先于旧版“已验收”标记。原始审查 [HANDOFF_READINESS_20261219](docs/HANDOFF_READINESS_20261219.md)、前端工单 [WORKORDER_GEMINI_FRONTEND_20261219](docs/WORKORDER_GEMINI_FRONTEND_20261219.md)、后端交接 [HANDOFF_PHASE1_20261219](docs/HANDOFF_PHASE1_20261219.md)、跨端联调工单 [WORKORDER_PHASE1_INTEGRATION_20261219](docs/WORKORDER_PHASE1_INTEGRATION_20261219.md) 及本次终审报告 [REPORT_PHASE1_INTEGRATION_20261219](docs/REPORT_PHASE1_INTEGRATION_20261219.md) 均已纳入 Git 跟踪。

- `app.py`、`backend/`：会话目标隔离、连接绑定、分帧结果六态、纯模拟隔离、遥测有效性与 `state.quality`（`?v=2`）、手势连续性、中文资源加载；新增 `backend/alarm_photos.py` 原子化绑定客户端 SOS 事件与抓拍（含 B-01 2s 超时竞态互斥锁修复）。
- `templates/`、`static/`、`hardware/3d_viewer/`：完成 FE01–FE09 加固及 5 处新契约对齐，并在合流真实联调中修复遥测过期态识别（FE-INT-01）、409/切灯 SSE 重连（FE-INT-02）与未知态电源/入座文案（FE-INT-03）。
- `firmware/stm32f407_hal/Core/App/`：失效照度、OLED、TEL2、双口应答背压；`firmware/esp32_micropython/main.py` 放行 TEL2。先升级后端，再升级桥接和主控。
- `tests/test_reliability.py`、`tests/test_vision_reliability.py`、`tests/test_control_parity.py`；`tests/hal/stm32f4xx_hal.h`、`test_app.c`、`trajectory.c` 仅用于主机故障注入及数字轨迹对照，不得用于上板。
- 实证留档：`archive/temp/phase1_integration_20261219/`（合流真浏览器联调报告、5 张实测截图与双虚拟设备套壳）；原 `archive/temp/phase1_reliability_05cb96e_01/`、`fe_stage1_20261219/`、`readiness_05cb96e_01/` 保持未覆盖。当前 `pytest` 三连 119 passed + 11 subtests、`unittest` 55 OK、C99 核心/F1/F2/F3、Edge 5 项跨端契约联调全绿；MCU 交叉编译、实板时延、光学/真人视觉与结构件替换待实物阶段另验。

## 一、顶层目录总览

```text
SmartLamp/
├── .gitignore                       # Git 忽略规则（排除敏感申报 PDF、密钥、日志、缓存、编译产物与本地备份包）
├── .gitattributes                   # 跨平台与多 Agent 协同换行符及二进制资源规则
├── AGENTS.md                        # 多 Agent 协同军规、八荣八耻、三分支流水线与文件领地红线（必读）
├── WORKSPACE_MAP.md                 # 本文件：工作区目录层级与全文件功能地图
├── HANDOFF_WAVE1.md                 # v2.0 第一阶段实测结果与前后端复核交接清单
├── README.md                        # v2.0 项目总览、快速启动与全套测试说明
├── requirements.txt                 # PC 端运行及测试依赖（flask, opencv-python, mediapipe, numpy, pyserial, pytest）
├── requirements-server.txt          # 阿里云 Linux 无摄像头精简依赖（flask, gunicorn, opencv-python-headless, numpy, pyserial）
├── pytest.ini                       # pytest 根路径与 tests/ 发现配置
├── app.py                           # Flask 工厂入口，组装 backend 与云端多设备服务
├── wsgi.py                          # Gunicorn 单进程多线程生产入口（自动拉起后台心跳与云端 TCP 网关）
├── backend/                         # v2.5 配置、协议、仿真、多设备注册表、云端反向 TCP 网关、视觉、安防与 API 模块
├── templates/                       # Web 控制台 HTML 模板（Logitech G HUB 设备中心 + 三栏控制台）
├── static/                          # 前端静态资源（G HUB 样式/脚本、本机摄像头 MediaPipe JS 手势引擎与抓拍目录）
├── deploy/                          # 阿里云 Ubuntu 24.04 一键部署脚本、systemd 服务、Nginx 配置与零基础部署文档
├── desktop/                         # SmartLamp Hub Windows 桌面双形态客户端（127.0.0.1 安全代理桥 + 一键打包 .exe 脚本）
├── config/                          # 本地配置模板与环境变量说明
├── docs/                            # v2.0 冻结基准文档、任务看板及 v1.0 历史资料
├── firmware/                        # 下位机固件目录（v2.0 HAL 应用层与 ESP32 网关）
├── hardware/                        # 3D 打印外壳 OpenSCAD 源码与 STL 模型
├── scripts/                         # 工程自检与维护脚本
├── tests/                           # v2.0 协议、PID、手势、API/配置及串口单元测试
├── backups/                         # 最近 2 次关键修改前备份包（严格限留 2 份）
├── archive/                         # 长期归档区（超出 2 次的旧备份 + 临时/淘汰产物）
├── generated-images/                # 早期官网视觉设计素材图（PNG）
├── .workbuddy/                      # WorkBuddy 历史记忆日志
└── 附件*.pdf                         # 大创原始申报书与中期检查表 PDF（只读参考）
```

---

## 二、逐文件功能与状态清单

### 1. 根目录核心与协同入口

| 路径 | 功能说明 | 当前状态 | 负责角色 |
| :--- | :--- | :--- | :--- |
| `.gitignore` / `.gitattributes` | Git 忽略规则（屏蔽敏感 PDF、密钥、日志、本地备份包与编译产物）与跨平台换行符规范 | **v2.0 现行规范** | 朱鸢兄维护 |
| `AGENTS.md` | 多 Agent 协同军规、分支分工（`main` / `assistant` / `backend` / `frontend`）、八荣八耻与验收制度 | **v2.0 现行规范** | 朱鸢兄维护 / 全员遵守 |
| `WORKSPACE_MAP.md` | 工作区层级树与每个文件的功能说明书 | **v2.0 现行规范** | 朱鸢兄主导 / 全员同步 |
| `app.py` | Flask `create_app(enable_camera=None)` 工厂与服务组装（已移除模块顶层重复实例化） | **v2.5 发审加固已验收** | 朱鸢兄 / `backend`（Codex） |
| `backend/` | 配置原子存储、严格 v2 协议、PID 仿真、云端反向 TCP 网关、ESP32/串口链路、手势/摄像头、安防、状态中枢及 REST/SSE API | **v2.5 发审加固全绿通过** | 朱鸢兄 / `backend`（Codex） |
| `requirements.txt` | PC 端依赖：`flask`、`opencv-python`、`mediapipe`、`numpy`、`pyserial`、`pytest` | **已更新** | `assistant` / `backend` |
| `pytest.ini`、`tests/_smartlamp_test_path.py` | pytest 测试发现与本地隔离 Python 的项目路径引导 | **已配置** | `assistant` |
| `HANDOFF_WAVE1.md` | 第一阶段改动清单、真实验证命令/输出及前后端复核待办 | **已交接** | `assistant` |
| `README.md` | v2.5 系统分层架构、快速启动、Python/C99 单元测试与安全红线说明 | **v2.5 已同步** | 朱鸢兄 |
| `smartlamp.log` / `smartlamp.err.log` | 历史运行控制台输出（日志显示旧版握拳频繁误报问题） | **已纳入 `.gitignore`** | 本地忽略 |
| `附件2：...申报书.pdf` / `附件4：...中期检查表.pdf` | 原始大学生创新训练项目申报与中期材料（含敏感信息，仅本地留存） | **已纳入 `.gitignore`** | 本地只读 |

### 2. `docs/` 文档与设计规范区

| 路径 | 功能说明 | 当前状态 | 负责角色 |
| :--- | :--- | :--- | :--- |
| `docs/V2_硬件架构与完整BOM清单.md` | v2.0 零基础完整硬件架构、双色温+BH1750+雷达+编码器+OLED 采购 BOM、STM32F407 引脚冻结总表与电源红线 | **v2.0 唯一硬件基准** | 朱鸢兄 |
| `docs/V2_终极采购清单与可行性验算.md` | 含 2020 铝型材灯架+30mm 铝灯槽 COB 无颗粒光源、全链路电学/电流/发热/防翻倒数学验算、精准开票下单关键词与零烧板 4 步上电 SOP | **v2.0 实操采购圣经** | 朱鸢兄 |
| `docs/V2_嘉立创EDA集成转接底板PCB设计规格书.md` | 嘉立创 EDA 专业版 150×110mm 全直插转接底板全流程实操手册（按实拍图校准 D4184、69.9×60.8mm 2×20P 天空星、1N5822+跳线帽防倒灌、全板尺寸跨距表与 18 组网络表） | **v2.5 实物校准版** | 朱鸢兄 / 队友 A |
| `docs/WORKORDER_AUDIT_HARDENING.md` | 派发给 Codex 的发审前后端/桌面代理/云端网关/部署/ESP32 固件 P0+P1+P2 加固保姆级工单 | **已实证验收合流** | 朱鸢兄 / Codex |
| `docs/V2_系统架构与协议冻结.md` | v2.0 `CMD:<seq>`/`TEL:` TCP:9000 原样透传与串口统一帧协议、先 Gamma 后色温分配公式、`FOCUS`/`NIGHT`/雷达联动规则、防误触手势状态机与 Web REST/SSE 契约 | **v2.0 唯一协议基准（已同步 Opus 评审修订）** | 朱鸢兄 |
| `docs/V2.5_云端多设备与G_HUB架构冻结.md` | v2.5 云端反向 TCP 认证握手（`AUTH:`）、多设备注册表、G HUB 设备中心 API、客户端摄像头手势上报、访问密码鉴权与阿里云 Ubuntu 24.04 部署契约 | **v2.5 云端与 G HUB 冻结契约** | 朱鸢兄 |
| `docs/WORKORDER_V25_CLOUD_BACKEND.md` | 派发给 Codex CLI 的 v2.5 云端后端、ESP32 双模拨号网关与阿里云部署套件保姆级工单 | **已实证验收合流** | 朱鸢兄 / Codex |
| `docs/WORKORDER_OPUS_REVIEW_REWORK.md` | 派发给 Codex 的软件封板前最后一轮深度返工工单（Gamma、PID 分段渐变、模式/雷达联动、握拳防误报、摄像头解耦、TCP 透传与 `seq` 校验） | **已验收合流（软件封板）** | 朱鸢兄 / Codex |
| `docs/V2_项目总作战计划书与团队分工.md` | SmartLamp v2.0 落地总作战计划书：第一棒重构规格工单、可开票硬件/仪器采购清单、线下 4 人团队分工与核心学习路线 | **v2.0 现行作战总纲** | 朱鸢兄 |
| `docs/superpowers/specs/2026-12-01-smartlamp-wave1-design.md` | SmartLamp v2.0 第一阶段模块化设计记录 | **已记录** | `assistant` |
| `docs/superpowers/plans/2026-12-01-smartlamp-wave1.md` | 第一阶段任务顺序与验收计划 | **已记录** | `assistant` |
| `docs/TASK_BOARD.md` | 团队任务看板与发给 DSH / Codex / WorkBuddy 的可执行标准工单 | **v2.0 现行看板** | 朱鸢兄 |
| `docs/BOM_采购清单.md` | v1.0 早期简化 BOM 清单 | 历史版本（以 `V2_硬件架构...` 为准） | WorkBuddy 整理 |
| `docs/接线图_接口冻结.md` | v1.0 MicroPython 原型接线说明（未冻结具体 STM32 UART 引脚） | 历史版本（已由 V2 替代） | WorkBuddy 整理 |
| `docs/交付清单_文件设备连接.md` | v2.0 交付文件清单、核心器材核对、STM32F407 引脚速查表与实机联调顺序 | **v2.0 已同步** | 朱鸢兄 |
| `docs/演示脚本.md` | v2.0 8 分钟答辩黄金演示顺序（P0 主线 + P1 扩展）与评委高频问答 | **v2.0 已同步** | 朱鸢兄 |
| `docs/GPS防丢定位方案.md` | 早期防丢方案说明（v2.0 已调整为“独立便携挂件节点”扩展） | P1 扩展参考 | WorkBuddy |
| `docs/项目申报书优化稿.md` | 基于大创申报书优化的文字方案 | 参考文档 | WorkBuddy |
| `docs/代码学习注释.md` | 解释 v1.0 `app.py` 与 `f407_micropython/main.py` 语法与函数的学习笔记 | v1.0 学习资料 | 只读参考 |
| `docs/superpowers/specs/2026-06-09-smartlamp-mvp-design.md` | 2026-06-09 v1.0 MVP 设计备忘 | 历史记录 | 只读参考 |
| `docs/superpowers/plans/2026-06-09-smartlamp-mvp-plan.md` | 2026-06-09 v1.0 MVP 实施计划 | 历史记录 | 只读参考 |

### 3. `templates/` 与 `static/` 前端视觉区（朱鸢兄专属领地）

| 路径 | 功能说明 | 当前状态 | 负责角色 |
| :--- | :--- | :--- | :--- |
| `templates/index.html` | SmartLamp Hub v2.5（Logitech G HUB 风格设备中心大厅 + 深夜书房三栏控制台 + 添加设备/ESP32 令牌生成弹窗 + 云端密码解锁浮层 + 本机镜头手势舞台） | **v2.5 已验收** | 朱鸢兄 |
| `static/css/smartlamp.css` | 零外网 CDN 依赖的深炭暖光样式表 + Logitech G HUB 设备卡片发光、模态框与本机摄像头画布样式 | **v2.5 已验收** | 朱鸢兄 |
| `static/js/smartlamp.js` | 原生 ES6 控制台核心逻辑：SSE 断线重连/轮询、滑块保护、四场景防抖、DPR 三曲线、SOS 倒计时、云端链路状态与鉴权拦截 | **v2.5 已验收** | 朱鸢兄 |
| `static/js/hub_cloud.js` | Logitech G HUB 设备中心交互：设备画廊、点击台灯选【控制终端 / 3D 实体拆解】、增删改设备、令牌轮换与 ESP32 `config.py` 一键复制、密码锁解锁 | **v2.5 新增** | 朱鸢兄 |
| `static/js/client_vision.js` | 前端本机电脑摄像头多镜头选择（自动避开虚拟镜头）+ 离线 MediaPipe Hands JS 21 点防误触手势识别、五指角度诊断 HUD、手动按住/捏合调试台与抓拍上传 | **v2.5 已完善** | 朱鸢兄 |
| `static/vendor/mediapipe/` | 纯本地离线 `@mediapipe/hands` JS / WASM / TFLite 资产（11 个文件，彻底零外网 CDN 依赖） | **v2.5 新增** | 朱鸢兄 |
| `static/snapshots/` | 报警与手动抓拍截图输出目录（含 `.gitkeep`） | 运行期产物目录 | 后端写入 / 前端展示 |

### 4. `backend/`、`deploy/` 与 `desktop/` 服务与双形态模块

| 路径 | 功能说明 | 当前状态 | 负责角色 |
| :--- | :--- | :--- | :--- |
| `backend/config_store.py` | 本地配置默认值、字段校验、局部合并、原子替换与密钥脱敏 | **v2.5 已验收** | `backend`（Codex） |
| `backend/device_registry.py` | 多设备持久化注册表（原子写盘、令牌脱敏与轮换、ESP32 `config.py` 片段生成） | **v2.5 新增已验收** | `backend`（Codex） |
| `backend/cloud_gateway.py` | 云端反向 TCP 接入网关（`AUTH:` 首帧 3s 超时握手、顶掉僵尸连接、多设备独立会话与心跳） | **v2.5 新增已验收** | `backend`（Codex） |
| `backend/cloud_api.py` | 云端密码鉴权、多设备 CRUD、客户端手势上报、2MB 图像抓拍解码与 `/3d` 安全静态托管 | **v2.5 新增已验收** | `backend`（Codex） |
| `backend/protocol.py` | v2 `CMD` 编码、自增序号、ACK/ERR/TEL 严格解析 | **v2.5 已验收** | `backend`（Codex） |
| `backend/pid_sim.py` | 可注入时钟的 200ms PID 闭环、仿真事件、双色温 Gamma PWM | **v2.5 已验收** | `backend`（Codex） |
| `backend/device_link.py` | 云端反向 TCP → ESP32 局域网 TCP → USB 串口 → Demo 四级链路与异步发令队列 | **v2.5 已验收** | `backend`（Codex） |
| `backend/gesture_engine.py` | 21 点手势分类、可注入时钟状态机、MediaPipe 摄像头后台工作线程 | **v2.5 已验收** | `backend`（Codex） |
| `backend/security.py` | P1 布防/运动检测、Unicode 路径安全抓拍历史、通知提供方校验与冷却 | **v2.5 已验收** | `backend`（Codex） |
| `backend/state.py` | 线程安全快照、多设备活动状态切换、遥测/日志环形历史、SSE 数据源 | **v2.5 已验收** | `backend`（Codex） |
| `backend/api.py` | 冻结 HTTP 路由、输入校验、SSE 及无摄像头演示接口 | **v2.5 已验收** | `backend`（Codex） |
| `deploy/ubuntu24/` | 阿里云 ECS Ubuntu 24.04 一键部署脚本 `install.sh`、`smartlamp.service`、`nginx-smartlamp.conf` 与 `DEPLOY_ALIYUN.md` | **v2.5 新增已验收** | `backend`（Codex） |
| `desktop/` | Windows 桌面客户端 `smartlamp_hub.py`（`127.0.0.1` 安全代理桥解锁公网 IP 摄像头手势）、`build_exe.ps1` 与说明 | **v2.5 新增已验收** | `backend`（Codex） |

### 5. `firmware/` 下位机固件区

| 路径 | 功能说明 | 当前状态 | 负责角色 |
| :--- | :--- | :--- | :--- |
| `firmware/f407_micropython/main.py` | v1.0 STM32F407 MicroPython 固件（存在 `NullPwm` 吞错、阻塞报警等缺陷） | **历史原型（将被 HAL 库替代）** | Codex |
| `firmware/f407_micropython/README.md` | v1.0 F407 MicroPython 上传和 `L/B/A` 协议说明 | 历史原型文档 | - |
| `firmware/esp32_micropython/main.py` | v2.5 ESP32 双模（阿里云反向 TCP:9000 + 局域网 TCP:9000）与 UART 原样透传网关 | **v2.5 已修复 `recv()` None 边界与波特率配置，待实体联调** | Codex |
| `firmware/esp32_micropython/config.example.py` | ESP32 Wi-Fi 账号密码及 UART/GPS 引脚模板 | 模板文件 | Codex |
| `firmware/esp32_micropython/README.md` | ESP32 MicroPython v2.0 上传、引脚与网关接口说明 | 待实体联调 | Codex |
| `firmware/openmv/main.py` / `README.md` | OpenMV 帧差入侵节点示例脚本与说明 | 预留扩展（暂不接入 P0） | 只读参考 |
| `firmware/stm32f407_hal/` | **v2.0 核心目标**：STM32CubeMX + HAL 库 C 语言台灯主控固件（工单 #3 交付） | 应用层骨架及 CubeMX 指南已创建，待编译烧录和实体联调 | Codex |

### 6. `hardware/`、`config/`、`scripts/`、`tests/` 工程支撑区

| 路径 | 功能说明 | 当前状态 | 负责角色 |
| :--- | :--- | :--- | :--- |
| `config/smartlamp_config.example.json` | 本地配置示例（ESP32 URL、报警冷却、PushPlus/Server酱密钥字段） | 模板有效 | Codex / DSH |
| `config/README.md` | 本地配置文件与环境变量优先级说明 | 有效 | - |
| `hardware/3d_viewer/index.html`、`style.css`、`app.js`、`cad_entity_bridge.js`、`vendor/STLLoader.js`、`models/` | **v2.5 实体 CAD STL 装配 + 云端实时同步 3D 拆解页**（加载 OpenSCAD 1:1 真实 STL 实体外壳、51 根逐针接线导航、预留嘉立创 3D PCB 热替换槽位、与云端台灯实时双向联动） | **v2.5 现行装机图谱** | 朱鸢兄 |
| `hardware/openscad/smartlamp_v2_enclosure.scad`、`export_stl.ps1`、`stl/*.stl` | **v2.5 零穿模重构分件 3D 打印外壳模型**（默认 `174×136×62mm` 适配 `150×110mm` PCB + `13mm` 架空配重槽 + 参数化 USB-C 沉台，可切换 `210×150×62mm` 散装版） | **v2.5 重构版** | 朱鸢兄 / 队友 A |
| `hardware/openscad/README.md` | OpenSCAD 分件参数说明、一键导出脚本与嘉立创树脂/尼龙 3D 打印工艺指南 | **v2.0 现行文档** | 朱鸢兄 |
| `scripts/check_project.py` | 检查冻结文档/backend/前端 JS、编译 app/backend 并枚举串口 | **v2.5 已更新** | DSH / Codex |
| `scripts/virtual_lamp_client.py` | **v2.5 虚拟实体台灯 TCP 客户端**：硬件未到货前主动拨号云端 `TCP:9000` 模拟 ESP32+STM32 全链路 `AUTH`/`CMD`/`ACK`/`TEL` 闭环 | **v2.5 新增** | `backend`（Codex） |
| `tests/test_protocol.py` | v2 CMD/ACK/ERR/TEL 帧与越界测试 | **全套测试之一** | `backend`（Codex） |
| `tests/test_pid_sim.py` | PID 死区、扰动收敛、PWM 分配与事件时钟测试 | **全套测试之一** | `backend`（Codex） |
| `tests/test_gesture_engine.py` | 合成 21 点分类、保持阈值、松手清零、捏合限频测试 | **全套测试之一** | `backend`（Codex） |
| `tests/test_api_and_config.py` | 状态契约、局部更新、密钥脱敏、报警、抓拍、仿真及 SSE 测试 | **全套测试之一** | `backend`（Codex） |
| `tests/test_device_protocol.py`、`tests/test_serial_config.py`、`tests/test_cloud_hub.py`、`tests/test_desktop_bridge.py`、`tests/test_esp32_bridge.py` | v2/v2.5 TCP:9000 长连接/熔断、云端反向握手/配额与多设备鉴权、桌面安全代理 CSRF/XSS/换域清密/SSE、ESP32 `None`/EOF 透传边界、串口 `seq` 应答校验与异步队列合并测试 | **78 项 Python 单测 (+11 subtests) 全绿** | `backend`（Codex） / 朱鸢兄 |
| `tests/test_f407_core.c` | STM32F407 协议、在席状态、PID 与 PWM 主机侧 C99 单元测试 | **已通过 `ziglang cc -std=c99 -Wall -Wextra -Werror` 实编全绿** | `backend`（Codex） / 朱鸢兄 |

### 7. `backups/`、`archive/` 与辅助资产区

| 路径 | 功能说明 | 当前状态 | 负责角色 |
| :--- | :--- | :--- | :--- |
| `archive/backups/SmartLamp_before_pcb_guide_upgrade_20261204.zip` | PCB 规格书升级前文档备份 | **已归档** | 自动/规范轮转 |
| `archive/backups/SmartLamp_before_audit_hardening_20261219.zip` | 2026-12-19 发审前全库魔鬼审计加固前完整备份 | **已归档** | 自动/规范轮转 |
| `archive/backups/SmartLamp_before_phase1_reliability_20261219.zip` | 第一阶段后端整改前备份（175 项，含本地私有资料，禁止外发） | **本轮已归档** | 自动/规范轮转 |
| `archive/backups/SmartLamp_before_fe_stage1_20261219.zip` | 第一阶段前端加固前备份 | 已归档 | 自动/规范轮转 |
| `archive/backups/SmartLamp_before_phase1_merge_20261219.zip` | 2026-12-19 第一阶段双线合流前完整备份（154 项，SHA256 `80c71aa9...`，本轮按双留存规则轮转归档） | **已归档** | 自动/规范轮转 |
| `archive/backups/SmartLamp_before_phase11_backend_20261219.zip` | Phase 1.1 后端改前 142 个 Git 跟踪文件（`09b41ee9...`，本轮按双留存规则轮转归档） | **已归档** | 自动/规范轮转 |
| `archive/backups/SmartLamp_before_phase11_frontend_20261219.zip` | Phase 1.1 前端改前 `b373609` 全量跟踪文件归档（SHA256 `A09784C5...`，本轮按双留存规则轮转归档） | **已归档** | 朱鸢兄 |
| `archive/backups/SmartLamp_before_phase11_rework_4fa73df_20261219.zip` | Phase 1.1 二轮返工改前 `4fa73df` 全量跟踪文件归档（SHA256 `81BEBFB6...`，本轮按双留存规则轮转归档） | **已归档** | 朱鸢兄 |
| `archive/backups/SmartLamp_before_phase11_rework2_c1bc170_20261220.zip` | Phase 1.1 三轮交错时序整改改前 `c1bc170` 全量跟踪文件归档（SHA256 `BDB32909...`，本轮按双留存规则轮转归档） | **已归档** | 朱鸢兄 |
| `archive/backups/SmartLamp_before_phase11_rework3_0c06975_20261220.zip` | Phase 1.1 四轮导航与弹窗副作用整改改前 `0c06975` 全量跟踪文件归档（SHA256 `A682C813...`，本轮按双留存规则轮转归档） | **已归档** | 朱鸢兄 |
| `archive/backups/SmartLamp_before_phase11_rework4_637579b_20261220.zip` | Phase 1.1 五轮新增弹窗方案 A+ 互斥整改改前 `637579b` 全量跟踪文件归档（SHA256 `55BE6D3E...`，本轮按双留存规则轮转归档） | **已归档** | 朱鸢兄 |
| `backups/SmartLamp_before_phase11_rework5_22daf1d0_20261220.zip` | Phase 1.1 六轮独立终审五项缺陷定向收口改前 `22daf1d0` 全量跟踪文件归档（SHA256 `7F5F1AD7...`，最近第 2 新） | **保留（限额 2 份内）** | 朱鸢兄 |
| `backups/SmartLamp_before_phase11_merge_50c17e0_20261220.zip` | Phase 1.1 正式合入 `main` 前基线 `main@50c17e0` 全量跟踪文件归档（SHA256 `4F8100F6...`，最新第 1 新） | **保留（限额 2 份内）** | 朱鸢兄 |
| `archive/backups/README.md` | 历史备份归档区说明文档 | 现行目录 | - |
| `archive/backups/SmartLamp_before_v25_cloud_hub_20261203.zip` | 2026-12-03 v2.5 云端反向长连接与 Logitech G HUB 双形态升级前完整备份（已按“仅留最近 2 次”规则轮转归档至此） | **已归档** | - |
| `archive/backups/SmartLamp_before_skystar_pin_freeze_20261202.zip` | 2026-12-02 切换立创·天空星 VET6/VGT6 零冲突冻结引脚前完整备份（已按“仅留最近 2 次”规则轮转归档至此） | **已归档** | - |
| `archive/backups/SmartLamp_before_opus_review_rework_20261201.zip` | 2026-12-01 Opus 深度评审收口返工前备份（已按“仅留最近 2 次”规则轮转归档至此） | **已归档** | - |
| `archive/backups/SmartLamp_before_post_wave4_rework_20261201.zip` | 2026-12-01 第四棒后深度复核 8 处返工精修与文档同步前备份（已按“仅留最近 2 次”规则轮转归档至此） | **已归档** | - |
| `archive/backups/SmartLamp_before_wave4_merge_20261201.zip` | 2026-12-01 第四棒主线合流前备份（已按“仅留最近 2 次”规则轮转归档至此） | **已归档** | - |
| `archive/backups/SmartLamp_docs_before_title_sync_20261124.zip` | 2026-11-24 同步定稿题目前历史文档备份（已按“仅留最近 2 次”规则轮转归档至此） | **已归档** | - |
| `archive/backups/SmartLamp_before_real_lamp_upgrade_20260609-195715.zip` | 2026-06-09 真实台灯升级前历史备份（已按“仅留最近 2 次”规则轮转归档至此） | **已归档** | - |
| `archive/backups/SmartLamp_full_backup_20260609-185024.zip` | 最早期完整项目备份（已按“仅留最近 2 次”规则从 `backups/` 轮转归档至此） | **已归档** | - |
| `archive/temp/README.md` | 临时生成物与淘汰草稿存放区说明文档 | 现行目录 | - |
| `generated-images/*.png` | 2026-10-16 生成的 7 张视觉概念与界面设计图 | 参考素材 | WorkBuddy |
| `.workbuddy/memory/2026-10-16.md`、`10-22.md`、`10-23.md` | 过往工作记录（含云上 DSH 部署与 Azure 评估记录） | 历史记忆 | WorkBuddy |
