# SmartLamp 第一阶段｜后端、视觉与固件整改交接（2026-12-19）

**状态：软件回归通过，前端、实物、生产均未签收。** 本文承接 [原始审查及待办](HANDOFF_READINESS_20261219.md)，原件与原探针保持不变。以本文件记录第一阶段实施状态。赤鸢兄已批准 A–F 具体增量，未编辑冻结文档正文。前端验收见 [联调工单](WORKORDER_PHASE1_INTEGRATION_20261219.md)。

## 基线与受控范围

Windows，工作树 `D:\项目\SmartLamp`。原 `main=05cb96e4cef7fe14fffa5b18c8d304d76042f52d`，`backend=6e5b50d`。`git rev-list --left-right --count backend...main` 由 `0 38` 经 `git switch backend`、`git merge --ff-only main --quiet` 变为 `0 0`。交付限定为 backend 本地单提交，未推送、合入 main 或部署。未刷新远程引用。分支同步首次遇到 `.git/index.lock` 权限限制，批准提权后完成；`desktop/build_exe.ps1` 和 `hardware/openscad/export_stl.ps1` 已核对 blob 与 HEAD 相同，再按 .gitattributes 还原工作区 CRLF，Git 状态干净，不纳入差异。`docs/HANDOFF_READINESS_20261219.md` 与 `docs/WORKORDER_GEMINI_FRONTEND_20261219.md` 是原有未跟踪文件，另请负责人收录。

证据目录 [phase1_reliability_05cb96e_01](../archive/temp/phase1_reliability_05cb96e_01/)（本机忽略区，下称 `$d`）。每份测试日志首行为实际命令、末行为进程 exit。历史证据在 `archive/temp/readiness_05cb96e_01/`。测试输入见本次 tests 源码；按顺序分项先失败后修复，非所有红灯都基于同一时间点。未连接实体、未发送真实通知、未部署公网。

## 故障对照与验收结论

| 项 | 根因与改动 | 修复前 → 本机结果（日志相对 `$d`） |
|---|---|---|
| C1 | 全局选灯、逐帧再取目标；按会话选灯，请求绑定设备和实际连接对象，批次串行、分设备合并队列，限制无身份凭据的回落。后台本机相机不跟随浏览器抢灯。 | 双回环 TCP：A 等 ACK，B 选灯导致错发；新连接还收到旧指令 → A 收 POWER/CCT，B 收 0，重连不重放；`C1/red.log` → `green.log`。另测双灯亮度合并、安防视图和图片隔离。 |
| C2 | 发送布尔值被丢弃；保留每帧 seq 与结果，首个未确认即停止后续命令；不把实际发出后的断线说成未执行。 | 拒绝、超时、断线、部分执行、报警及布防 7 个失败用例误报成功 → 对应 502/503/504，保留 error、state、result；`C2/red.log`、`C4/contracts-red.log` → `C4/recheck.log`、最终 pytest。显式串口无连接不当 Demo。ACK 不是光学实测。 |
| C3 | 仿真与真机共用派发出口；联机模拟走独立模拟器和状态，不调用硬件或推送；纯本机离线 Demo 保留原交互。 | 五手势都曾写设备 → 五手势及四环境事件各自断言两端 0 写入、0 通知、真实状态不变；`C3/red.log` → `green.log`。 |
| C4 | 用仿真初值补实机空窗；使用连接级采样时间、独立历史和质量信息；重连清空，单调时钟达到 3 s 过期，未确认的 PONG 不冒充匹配回执。 | 初始 545 lx、开灯、有人 → 未知为 null，真实 0 lx 保留；仅应答、过期、重连、串口和局域网已测；`C4/red.log` → `recheck.log`、`local-green.log`。`C4/green.log` 实为时钟夹具递归失败，已保留。 |
| V1 | 本机 MediaPipe 0.10.21 原生绝对路径加载失败；Windows 非 ASCII 路径使用 Python 读 binarypb，按同一 Hands 图配置及相对资源根创建实例；缺资源显式报错。 | `FileNotFoundError` → 真实 TFLite CPU 推理 480×640×3 空白合成帧，未检出手，摄像头为桩；`V1/red.log` → `green.log`。依赖 Solutions 内部初始化钩子和可用的 ASCII 相对路径，升级版本或更换启动目录须复验。 |
| V2 | 旧逻辑把帧间空窗当有效保持时间；本地 SOS 超过 0.30 s 无帧重置，断流、重建和推理异常清候选及缓存。按客户端、来源、设备和模式隔离，重复帧不计时。 | 10 s、12 s 两帧误报 → 不触发；新帧持续 1.80 s 仅触发一次，保留 0.15 s 短丢检；`V2/red.log` → `green.log`。服务器无法证明旧客户端反复上报的是不是真新帧。 |
| V3 | 无相机占位图及全局最后一张串图；事件按会话、设备一次性绑定；先排队报警，不等待硬件 ACK，后台最多等图 2 s，超时无图通知，迟图只归档。 | 旧联动阻塞约 0.35 s，历史探针误用占位图 → 模拟设备不应答时接口仍在 250 ms 断言内返回 event_id；实图迟到、缺失、并发、冷却、错用户、重复上传均测；`V3/red.log` → `green.log`、`regression/bridge-green.log`。 |
| F1 | 读失败旧值留存；首读前及失效期标记无效、停 PID、OLED 显示 LUX ERR，初始化成功不等于有效采样；新读数恢复时重置 PID；ESP32 放行 TEL2。 | 2、3 秒仍为 500 lx → 1200 ms 失效、3200 ms 重初始化仍无效、3400 ms 正常、3600 ms 二次失效；`F1/baseline.log` → `green.log`，另见 `py-red/py-green` 和双模式透传回归。 |
| F2 | 八槽环形队列可用七槽，先执行后丢回执；改为回执有空间才消费 RX，TX 忙留队、各端口独立。 | 单次 7 PING＋关灯 7/8 → 8/8，忙发送、DMA 回绕、双口各 24 条按序匹配；`F2/red.log` → `green.log`。RX 环 512 字节仅 511 字节可用，持久超载仍可溢出并计错；未证明无限突发或 10 ms。 |
| F3 | 模拟器无离座逻辑，模式默认值与命令优先级相反；统一 POWER→BRIGHT→MODE→CCT→TARGET，显式关灯清自动唤醒，定步与时钟推进均测试。 | Python 与实际 protocol.c 13 点数字轨迹从 6 处差异到 0；第 299 步仍开、第 300 步关、305 步仍关、重新入座唤醒。`F3/red.log` → `final.log`，`step-red.log` → `step-green.log`。只比较数字状态，不宣称 PID 光学行为完全一致。 |

## 验证命令与输出

冻结后使用新文件名 `regression/freeze-*` 复跑 11 项，均 exit 0：pytest `118 passed, 11 subtests passed in 17.07s`；unittest `Ran 55 tests in 3.410s`、`OK`；仍未发现串口。另有 15 份回环实采，见 `$d/contract_samples.json` 和 `$d/regression/probe.log`。前端 `01b4a9e` 的 Edge 首轮测试为朱鸢兄反馈，未在本工作树复验。下列为首次完整通过时的命令与结果。

在项目根目录执行。完整命令、原始输出和退出状态见 [合并验证记录](../archive/temp/phase1_reliability_05cb96e_01/verification.txt)。重跑时另建临时输出目录，避免覆盖本轮证据。`run.py` 将临时目录、设备表、图形及 Zig 缓存指向本轮隔离目录，禁用自动打开摄像头；直接运行时务必隔离配置、串口、图库及通知。

```powershell
$py='.\.venv\Scripts\python.exe'; $a='firmware/stm32f407_hal/Core/App'
& $py -m pytest -p no:cacheprovider --tb=short -q --durations=5 -W error::pytest.PytestUnhandledThreadExceptionWarning
# 118 passed, 11 subtests passed in 15.61s ; exit 0
& $py -m unittest discover -s tests -v # Ran 55 tests in 3.544s ; OK ; exit 0，和 pytest 有重叠
& $py scripts/check_project.py # WARN no serial ports detected; demo_mode is available ; exit 0
& $py -m pip check # No broken requirements found. ; exit 0
# 以下 $d 指向本轮归档，复测请替换为新的输出目录。
$d='archive/temp/phase1_reliability_05cb96e_01'
& $py -m ziglang cc -std=c99 -Wall -Wextra -Werror -DLAMP_PWM_HOST_TEST -I $a tests/test_f407_core.c $a/protocol.c $a/pid_lux.c $a/lamp_pwm.c -lm -o $d/core.exe
& "$d/core.exe" # PASS: protocol commands, ranges, fragmented line, telemetry, modes, presence, PWM conservation, PID deadband/step/saturation
$src=(Get-ChildItem $a/*.c).FullName
& $py -m ziglang cc -std=c99 -Wall -Wextra -Werror -I tests/hal -I $a tests/hal/test_app.c @src -lm -o $d/hal.exe
& "$d/hal.exe" sensor # PASS F1: valid -> read/init failures -> init only -> new sample -> second failure
& "$d/hal.exe" burst # PASS F2: two UARTs, 24+24 ordered replies, TX busy and DMA wrap
& $py -m ziglang cc -std=c99 -Wall -Wextra -Werror -I $a tests/hal/trajectory.c $a/protocol.c -o $d/trajectory.exe
$env:PYTHONPATH=$PWD.Path; & $py tests/test_control_parity.py $d/trajectory.exe # 13 OK
# 上述最终编译、运行各自 exit 0；仅主机编译。
```

保留中间失败：Zig 首轮重命名缓存失败（`F1/red-build.log`，经单独批准重编）；安防隔离、显式串口离线、迟图只归档、ESP32 透传、局域网首帧等增补试验先红后绿。一次全量回归出现心跳恢复过早、测试线程连接重置（`regression/pytest.log`），已恢复 ACK/PONG 确认条件并将未处理的线程异常警告升级为测试错误。旧握拳阈值测试补连续帧；布防保护窗用确认 ACK 及串口采样；NIGHT 增加预设与后续显式调光断言，未删原断言。未改前端三个保护目录，未加 GPS、MaixCAM。

## 文件清单、备份与回滚

- 业务：`app.py`；`backend/{api,cloud_api,cloud_gateway,device_link,gesture_engine,pid_sim,protocol,security,state}.py`，新增 `backend/alarm_photos.py`。
- 固件：`firmware/esp32_micropython/main.py`；`firmware/stm32f407_hal/Core/App/{app_main.c,oled_ui.c,protocol.c,protocol.h}`。
- 测试：`tests/{test_api_and_config,test_esp32_bridge,test_gesture_engine,test_pid_sim}.py`，新增 `tests/{test_control_parity,test_reliability,test_vision_reliability}.py`、`tests/hal/{stm32f4xx_hal.h,test_app.c,trajectory.c}`。模拟头严禁纳入实板工程。
- 文档：`WORKSPACE_MAP.md`、本文、`docs/WORKORDER_PHASE1_INTEGRATION_20261219.md`。历史交接及 Gemini 工单原件不覆盖。
- `backups/SmartLamp_before_phase1_reliability_20261219.zip`：175 项校验，SHA256 `522d5e4ba6f50737655123342ccb8d0e1f08052a4c9e7a4fc2caf5c727071283`。保留同日 audit 包，旧 `SmartLamp_before_pcb_guide_upgrade_20261204.zip` 移至 `archive/backups/`。备份含本地私有资料，切勿外发。版本库、虚拟环境、历史备份、缓存和可再生成构建目录不在包内。
- 提交后撤销版本时优先在干净工作树核对本次哈希后执行 `git revert <本次后端提交>`，不要与工作树恢复叠用。只恢复源码工作树：从根目录先运行 `& $py "$d/rollback.py" --check`。停服务，核对工作树及分支后，确需撤回时再运行 `& $py "$d/rollback.py" --apply`。仅回退清单文件；新文件移入本次留档，后续被修改的文件将触发保护。已在隔离副本演练；不重置 Git、分支、备份轮转、运行配置或实体设备。回退线上组件前务必考虑旧桥接及后端不识别 TEL2。补丁及交付 ZIP 不包含本地配置或旧抓拍。

## 剩余验收和限制

1. 朱鸢兄执行独立联调工单。旧前端仍可能把缺失值补成 0、显示假成功、重发旧帧、不上传事件 ID。需先更新后端，复测新客户端，再升级 ESP32 透传，最后升级 STM32。旧 TEL 没有传感器有效位，后端无法识别旧固件伪正常值。
2. 本机连接只归默认单灯；云端无同灯身份凭据时拒绝跨链路回落。确认设备删除、重连、换令牌、双浏览器与桌面代理 Cookie 保持。服务单进程内保存事件及候选；重启丢失在途事件。报警冷却为服务级，图片历史和日志仍是共享资源，不是多租户隔离。通知内图片是现有站内路径，不保证外部可达；公网前解决 HTTPS、设备链路保护、图片访问与保留期限。
3. 生成匹配实物的 CubeMX 工程，锁定 HAL 和编译器，交叉编译、烧录、冷启动；测双串口在 OLED 刷新/I²C 超时/连续控制下从收齐指令到回执的时延分布与最大值，10 ms 单列判定。断接 BH1750、重连、再失效，检查 OLED、PID、PWM、双口 TEL2、ESP32 及恢复突跳；独立核实雷达 60 秒、手动关灯、旋钮和蜂鸣器。
4. 真人摄像头测停帧、拔插、切换、低照度、手型与距离，统计误报/小时及漏报；经许可另测真实通知与迟图。完成阅读面照度、PID 阶跃、温升和波形实测。旧 STL、配重、保险丝网络、雷达线序沿用原交接阻断条件，不放行投产或 SOS 承诺。
