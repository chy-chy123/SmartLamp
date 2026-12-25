# SmartLamp v2.5｜整机审查结果与第一阶段整改交接

**项目**：《基于 STM32 的视觉手势交互与恒照度自适应护眼台灯系统设计》  
**审查基线**：2026-12-19，`main` / `05cb96e4cef7fe14fffa5b18c8d304d76042f52d`，Windows / Python 3.11.4。  
**交接状态**：审查和故障复现已完成，第一阶段整改尚未开始。可以继续单灯台架原型，暂缓按旧 STL 送印、PCB 投产、远控交付和 SOS 可靠性承诺。

## 给新窗口的提示词（复制整个文本框）

```text
你是 SmartLamp 的后端、视觉与嵌入式工程师 Codex。请在 D:\项目\SmartLamp 接手第一阶段整改，先解决后端、Python 视觉和 STM32 固件的阻塞问题。本轮是修复任务，不是重做全库审查。

先读 AGENTS.md、WORKSPACE_MAP.md、docs/V2_系统架构与协议冻结.md、docs/V2_硬件架构与完整BOM清单.md、docs/TASK_BOARD.md、docs/V2.5_云端多设备与G_HUB架构冻结.md，再读 docs/HANDOFF_READINESS_20261219.md 的验收表和证据。核对 Git 分支、工作区和审查基线 05cb96e 的差异；交接时 backend 落后 main 38 个提交，勿直接在旧代码上修。按军规先用简体中文提出基线同步方案、修改范围、取舍和待决接口问题，等赤鸢兄确认关键改动。确认后按规定备份、轮转并在后端分支实施，不停留在方案阶段。

先做 C1–C4：同一请求固定目标设备，拒绝或超时不得报成功，模拟操作不得控制实灯或推送，首帧前和过期遥测不得冒充实测。再做 V1–V3：本机 MediaPipe 加载、断帧 SOS、报警抓拍关联。最后做 F1–F3：BH1750 故障与恢复、突发命令回执、Demo 与固件行为一致。每项先用失败回归测试复现，再最小修复并复跑。原探针只作证据，不用“退出码 0”代替功能断言。

只改所属后端、固件和测试，不改 templates/、static/、hardware/3d_viewer/ 或硬件资料，不私改冻结接口。涉及跨端识别新鲜帧、报警事件关联、遥测有效性等契约变更时，列出兼容方案与朱鸢兄的配套工单，等确认；继续完成独立项。默认只用本机隔离测试，不操作实灯、不发真实通知、不部署公网。交付改动清单、逐项前后证据、完整测试命令及真实结果、备份与回滚方法、未验证项和前端交接单。主机测试与实物验收分开报告。
```

## 第一阶段验收表（全部待办）

|顺序|负责人及目标|修复完成的证据|
|---|---|---|
|C1|后端：设备归属|两个独立客户端，A 第一帧待确认时另一客户端选择 B；该批次后续帧和结果仍归 A，B 收到 0 条。排队命令、切换、断线及回落链路一并验证。|
|C2|后端：命令结果|覆盖 ACK、ERR、无 ACK、断线、部分成功；只有已确认的实机命令报执行成功。超时标为未知，不宣称未执行。含灯控、报警和布防。|
|C3|后端：模拟隔离|有在线设备时模拟五种手势与环境事件，硬件写入、真实推送均为 0；明确调试与仿真的边界。|
|C4|后端：真实遥测|覆盖首帧前、仅心跳、正常 TEL、超时和重连；区分连接、数据新鲜度与传感器有效性，杜绝仿真初值冒充实测。|
|V1|Python 视觉：启动|当前环境下真实初始化 Hands 并完成合成空白帧推理。模型缺失时有明确诊断，不以跳过识别或临时补丁代替修复。|
|V2|Python 视觉：SOS 连续性|两帧相隔 2 秒、相机失败重连、切换来源均不续算；连续有效握拳达到冻结的 1.8 秒才触发一次。保留短时丢检规则。浏览器重复上报旧帧另交前端。|
|V3|后端：SOS 图片|无服务端摄像头时立即处理报警，但不把占位图作为现场证据。验证实图迟到、缺失、并发报警和冷却，不串图；跨端关联需评审。|
|F1|固件：照度失效|正常读数→读取失败→初始化失败→恢复→再次失败。无效期不按旧值调节，失效可辨识；明确本地与远端各自验证范围。此编号与电路保险丝 F1 无关。|
|F2|固件：应答队列|同次接收 7 条 PING 和 1 条关灯应有 8 条匹配回执；覆盖双口、队列临界及忙发送。10 ms 实板时延另测。|
|F3|仿真与固件：同一输入同一结果|验证无人满 60 秒、重新入座、手动关灯、BRIGHT 后切 NIGHT 等同一轨迹。记录 Demo 和 C 结果对照。|

**分工界限**：本轮不做 PCB、外壳、3D、前端、生产部署或完整 CubeMX 工程。第 1、5 节保留这些发现供后续负责人接手。前端还需修复 `loadConfig()`、停帧重发及抓拍时序。协议不足时明确标注“待联调”，不要把前端问题算作已修复。

## 审查证据怎么用

- 第 1–6 节为上一窗口的报告，定位行号以审查基线为准。第 7 节内嵌原始日志摘录，即使换机缺少本地归档也能重建测试。上轮只审查，没有修改产品代码、正式模型或冻结协议。
- [原始探针与日志目录](../archive/temp/readiness_05cb96e_01/) 位于 Git 忽略区。保持原始日志不变，复测输出写入新的独立目录。旧 `probe.py` 主动等待 B 收到误发指令；修好后它可能等待超时，应拆成断言正确行为的回归测试。
- **关键区别**：原套件 78 项与 11 个子测试通过，C99 核心测试也通过；额外故障实验仍复现下列问题。模拟 HAL 和 Node 隔离函数不代表实板或浏览器端到端验证。

## 1. 先处理会导致打样返工或损坏的事项

|编号与证据|落地影响|放行条件|
|---|---|---|
|M1 【实测】`hardware/openscad/stl/` 的下壳包围盒 **146×116×36.8 mm**，顶盖 **146×116×6.7 mm**。Git 对象哈希与检出文件一致。按当前 SCAD 的 `VARIANT_ID=0` 分件导出，分别是 **174×136×58.8**、**174×136×7.2 mm**（顶盖含下凸结构）。见 `geometry.log`。|150×110 mm 的板按设计方向连旧下壳外宽都超过 4 mm。三个既有 STL 均未发现边计数异常，但闭合与装得下是两回事。|由结构负责人重导并做尺寸回归；用 1:1 板样核对 142×102 mm 安装孔距、USB 插头、雷达插头、线束弯折和盖内净高。|
|M2 【计算】`docs/V2_终极采购清单与可行性验算.md:37,114` 用 450 g 算稳定性，采购示例为 500 g、85×30×8 mm。按普通钢 7.85 g/cm³，实际约 **160 g**。即使按 `smartlamp_v2_enclosure.scad:195–201` 的名义 90×32×8 mm 也只有 **181 g**；同底面积要 500 g 约需 22.1 mm 厚，超过 13 mm 板下架空。|现有防倾覆系数 >1.8 缺少依据；并非证明一定会倒。|用称重后的零件和实测重心，以前脚垫支撑边为转轴重算力矩，核对最远伸展和侧向姿态。调整底座/配重平面或缩短悬臂，不在板下硬塞厚钢块。|
|E1 【文档风险】`docs/V2_嘉立创EDA集成转接底板PCB设计规格书.md:115,184,392` 要求 F1 串联，但分步连线漏写 F1.2，汇总表把两端列在同一个网名下。|照抄可能形成旁路；仓库未见可核对的正式 PCB 网表，不判定实物已接错。|入口到 F1.1 与 F1.2 到 INA/旁路应为独立网络。导出网表复查；断电、断开其他供电且未装 F1 时检查无直通旁路；确认跳帽、USB 供电隔离、极性和带载电压。|
|E2 【需核线】同一规格书 :106,225,348 把雷达座 1 定为 5V、5 定为 TX，并称 1:1 直通；海凌科 LD2410C 模组说明书 V1.09 §4.2 表 1 为 1 TX、2 RX、3 OUT、4 GND、5 VCC。|可能只是观察方向或线束编号相反。不要仅凭数字直连，也不要据此盲目反转。|断电按实际丝印和插头定位逐根测通，归档两端照片、线序及 VCC/GND 对照。|
|E3 【待测】采购验算 :19,92,159–162 用固定导通电阻及 5V 手工点亮推断 3.3V、20 kHz 下温升和光输出。|没有覆盖开关损耗、实购板驱动级、低占空比波形和灯条实测。|核验实物型号及驱动电路。先脱开 LED 量 PWM，再限流、分路带载，记录栅源/漏源波形、电流、温升和光输出；不要把点亮当成热与频闪验证。|

**3D 预览也需修正。** `hardware/3d_viewer/cad_entity_bridge.js:112–175` 取的是上述旧 STL，三个零件共享底座偏移。SCAD :330–342 对打印顶盖做了翻转，法兰单独在原点导出。装配时需逐件恢复方向和安装位置，再做爆炸动画。当前预览不宜用作干涉验收。采购预算也需更新：按硬件 BOM 第一批 18 行全部计入、两片单路 MOS 计 16 元，表内金额合计 311–351 元，并非文末 205 元；这不是市场询价。

## 2. 控制链路：先保证知道在控哪盏灯、命令有没有执行

使用 Flask 测试客户端和同机 127.0.0.1 两条真实 TCP 连接，设备端为受控仿真，禁用串口与摄像头，拦截通知。详见 `probe.py` / `probe.log`。

|编号 / 实际表现|定位与建议验收|
|---|---|
|C1 【阻断】同一次请求 `power=true,cct=5100`，A 收到 `CMD:3:POWER:1`。在回复前另一客户端切到 B，B 收到 `CMD:4:CCT:5100`。最终 HTTP 200、ok=true。|`backend/state.py:143–151` 全局选中设备，`app.py:89–100` 逐字段发送，`backend/device_link.py:284–300` 每帧重取活动设备。一次操作只解析一次目标，固定到批次和回执。跨浏览器选择须隔离；断线只允许回落到能确认属于同一灯的链路。先评审契约。|
|C2 【阻断】关灯被虚拟设备明确拒绝，这里故意返回 `ERR:1:OUT_OF_RANGE`；另一次调色温静默不答。两次均 HTTP 200、ok=true，灯仍开、色温仍为 4200。|`app.py:97–100` 丢弃发送结果，`backend/api.py:116–118,120–155` 未对硬件失败分支作区分。明确区分已确认、拒绝、超时未知、部分执行、离线仿真。覆盖灯控、报警和布防；不把 ACK 等同光学实测。|
|C3 【阻断】在线时调用 `/api/sim/event` 模拟 V 手势，B 收到 `CMD:5:POWER:0`。|`backend/api.py:228–244`、`app.py:215–240`、`static/js/smartlamp.js:1055–1064`。仿真与真机调试分开，验收要求模拟动作产生 0 个硬件写入、0 次真实通知。|
|C4 【数据真实性】已认证、首帧 TEL 尚未到达：显示 cloud、遥测时间 None，却有 545 lux、有人、开灯。|`backend/state.py:103,220–231` 回填仿真初值。区分网关在线、主控应答、遥测新鲜、传感器有效四种状态。验证首帧前、设备重连、只有心跳无 TEL、过期时不再把仿真值当实测。|

## 3. 固件和恒照度

- **可构建性**：`firmware/stm32f407_hal/CUBEMX_SETUP.md:3–8` 明说未提交生成工程和 HAL；仓库只有集成说明和七组应用层 C/H。补可复现的 CubeMX 配置、固定工具链/HAL 版本、链接与烧录步骤，至少完成一次干净检出到目标板启动。主机编译不等于 MCU 编译。
- **传感器故障被旧值掩盖**：模拟 HAL 先读到 500 lx，再让 BH1750 读数和重初始化均失败。2 s、3 s 仍报 `lux=500,mode=AUTO`。`Core/App/app_main.c:158–181` 停算 PID 是合理的，但主机看不出读数已冻结。给出本地故障指示、数据有效性和恢复策略；协议扩展需评审。验收：断开传感器、恢复、再次故障均能辨别。
- **连续命令丢确认**：在一次 RX 事件中投入 7 个 PING 和 1 个关灯，模拟主循环只得到 `ack_count=7/8`，后续遥测确认已关灯。`app_main.c:76–84,98–113` 的八槽环形队列实际容量七，满时动作已发生。应先保证回复空间再消费完整命令，定义支持的突发负载。此实验是主机注入，不是实测丢包率。上板另测 OLED 刷新、双串口及 I²C 故障下的 ACK 时延，按冻结目标 10 ms 验收。
- **仿真偏差**：Demo 无人 61 秒仍开灯。`brightness=90,mode=NIGHT` 时 Demo 为 90%，实际 C 经 `BRIGHT` 再 `MODE:NIGHT` 为 18%。`backend/pid_sim.py`、`app.py:94–100`、`Core/App/protocol.c`。把同一轨迹喂给仿真和 C，覆盖离座、回来、手动关闭、模式与亮度组合。
- **论文证据**：BH1750 位于底座，不等于阅读面。建议固定灯高、灯臂和参考测点，分别测暖、中、冷色及不同环境光，在可达到的目标下记录阅读面参考照度、传感器照度、阶跃超调、稳定时间、稳态误差和饱和。15 lx 是控制死区，不是实测误差保证。PWM 占空比之和守恒也不证明光通量或色温已标定。

## 4. 视觉与报警

1. **本机 Python 视觉启动失败。** MediaPipe 0.10.21 默认 Hands 初始化抛 FileNotFoundError，发生在 `backend/gesture_engine.py:284–303` 打开相机之前。文件实际存在，2901 字节。同一个图文件，当前含中文目录的绝对路径失败，相对路径成功；只在诊断进程内临时改用相对资源根后，空白帧完成推理。属本机路径兼容问题的强证据，不推定所有中文路径或 JS 版均失败。加入模型初始化和合成帧冒烟检查，优先验证受支持的纯英文路径环境。未移动环境。见 `vision_compare.log`。
2. **握拳持续时间可被无新帧的间隔填满。** Python 本地状态机仅在 10、12 秒收到两次握拳，第二次触发 SOS；相机读失败分支未清空候选。Node 提取原始 `frameLoop`，假设最后一帧是拳头、视频 readyState=0，2160 ms 的 18 次循环仍发 18 次有效拳头，camera_ready=true。见 `backend/gesture_engine.py:142–199,305–329` 和 `static/js/client_vision.js:275–325`。这不是实测误报率。为每帧记录新鲜度，超时、视频停滞、切镜头、推理失败重置，确保断流不报警。上板前真人按不同照度/距离/手型记录识别率与每小时误报数。
3. **前端配置没有可靠地应用到模型。** `static/js/smartlamp.js:765–779` 的 `loadConfig()` 引用了未定义的 `vision`。隔离执行结果 `ReferenceError: vision is not defined`，setter 调用 0 次；保存分支 :975–981 只同步表单，`backend/state.py` 快照未带 min_confidence。由朱鸢兄修复读取、保存、重启后实际引擎参数回读。`multiHandedness.score` 属于左右手分类，不能用作动作准确率。
4. **云端 SOS 通知指向占位图。** `app.py:102–118,136–146` 在服务器无镜头时先生成 Demo 图并提交通知，`static/js/client_vision.js:291–296` 收到结果后才上传。拦截通知正文对应第一张图而非上传图，落盘两张。应立即报警但明确图片待上传/缺失，通过事件关联真实图片，测试上传失败与通知冷却。未对外推送。

## 5. 部署边界与放行顺序

- `deploy/ubuntu24/DEPLOY_ALIYUN.md:3–5` 已指出 HTTP 与设备 TCP 均明文，安装脚本没有自动完成 HTTPS 或设备私网。`desktop/smartlamp_hub.py:73–76,317–323` 保存本地口令并依目标 URL 选择传输；本地代理不替远端加密。`backend/security.py:28,95–102` 抓拍位于静态目录，`backend/cloud_api.py:47–52` 登录保护范围仅 API 与视频。公网使用前落实 HTTPS、设备私网或加密通道、受控抓拍存储与保留期限，验收未登录时图片不可读。未对生产站点或真实图片进行探测。
- `firmware/esp32_micropython/main.py:102–109` 云端与 LAN 二选一，不是同时在线。`config.example.py:4–7` 配 UART ID 1、TX17/RX16；依实际接线验证。Wi-Fi 恢复、服务器重启、UART 断线和串口兜底需上板实测。
- **推荐顺序**：① 结构/PCB 负责人撤回旧 STL 的送印用途，确认物料与电源网表；② Codex 在方案确认后先补 C1–C4 回归、修复执行结果和目标绑定，朱鸢兄并行处理视觉、3D；③ 构建可烧录工程，先单灯离线台架，后串口、ESP32、局域网，最后云端与桌面；④ 留存实测波形、光学与温升表、断线恢复和误报日志，再安排答辩。GPS 与外部通知不阻塞单灯主线。

## 6. 实际命令与产物索引

以下为历史命令，非一键整改脚本。工作目录 `D:\项目\SmartLamp`。`$d='archive/temp/readiness_05cb96e_01'`，`$a='firmware/stm32f407_hal/Core/App'`，`$py='.\.venv\Scripts\python.exe'`。脚本、日志和对照 STL 仅存于此忽略目录，非产品代码；换机需另行保留。临时 HAL 头仅用于诊断，不要加入上板工程。

```powershell
$env:SMARTLAMP_DISABLE_CAMERA='1'; $env:SMARTLAMP_DEVICES_PATH="$PWD/$d/devices.json"
& $py scripts/check_project.py  # exit 0，WARN no serial ports detected; demo_mode is available
& $py -m pip check  # No broken requirements found.
& $py -m pytest -q -p no:cacheprovider --durations=5  # 78 passed, 11 subtests passed in 8.88s
$env:ZIG_GLOBAL_CACHE_DIR="D:/项目/SmartLamp/$d/zig-cache"; $env:ZIG_LOCAL_CACHE_DIR="D:/项目/SmartLamp/$d/zig-local"
& $py -m ziglang cc -std=c99 -Wall -Wextra -Werror -DLAMP_PWM_HOST_TEST -I $a tests/test_f407_core.c $a/protocol.c $a/pid_lux.c $a/lamp_pwm.c -lm -o "$d/core.exe"
& "$d/core.exe"  # exit 0；core.log
$src=(Get-ChildItem $a/*.c).FullName
& $py -m ziglang cc -std=c99 -Wall -Wextra -Werror -I $d -I $a "$d/hal_probe.c" @src -lm -o "$d/hal_probe.exe"
& "$d/hal_probe.exe"  # exit 0；hal_probe.log
& $py -X utf8 "$d/probe.py"  # probe.log，含 27 个本地页面/资源/状态请求均 HTTP 200
& $py "$d/vision_probe.py"  # vision_compare.log；原始错误另见 vision.log
foreach ($js in (Get-ChildItem static/js/*.js,hardware/3d_viewer/*.js)){node --check $js.FullName} # 5/5 exit 0
node "$d/ui_probe.cjs"  # ui_probe.log，Node 隔离函数试验，不是浏览器端到端
foreach($n in 1,2,3){& 'D:\openscad\openscad.com' -D 'VARIANT_ID=0' -D "PART_ID=$n" -o "$d/audit_only_$n.stl" 'hardware/openscad/smartlamp_v2_enclosure.scad'} # 三次 exit 0，Simple: yes
$env:PYTHONPATH=$PWD.Path; & $py -X utf8 "$d/geometry.py" # geometry.log，模型包围盒和 SHA256
& 'C:\Program Files\Git\bin\bash.exe' -n deploy/ubuntu24/install.sh # exit 0
$tok=$null;$err=$null; [void][System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path desktop/build_exe.ps1).Path,[ref]$tok,[ref]$err); $err.Count # 0
git diff --check; git status --short --branch # exit 0；## main...origin/main
```

`check.log`、`pytest.log`、`core.log`、`hal_probe.log`、`probe.log`、`geometry.log`、`vision_compare.log`、`ui_probe.log`、`openscad_1.log` 至 `openscad_3.log` 为同目录实测输出。Zig、OpenSCAD、Git Bash 初次因本机沙箱限制失败，最后重试成功。未做真实摄像头、浏览器全流程、STM32 交叉编译/烧录、ESP32 实板、实体装配、正式 PCB ERC/DRC、Linux 服务运行、桌面 EXE 打包、公网或真实通知验收。

外部复核资料：SSAB《20 questions about steel》第 3 问；海凌科《HLK LD2410C 生命存在感应模组说明书》V1.09 第 8 页；AOS《AOD4184A》参数表（仅作同系列示例，具体实物待核型号）；Google AI Edge MediaPipe Hand Landmarker 结果说明。外部资料不替代本批次实物检查。

## 7. 本轮关键日志摘录（原始输出）

### pytest.log

```text
78 passed, 11 subtests passed in 8.88s
```

### core.log

```text
PASS: protocol commands, ranges, fragmented line, telemetry, modes, presence, PWM conservation, PID deadband/step/saturation
```

### probe.log

```text
Cloud device lamp-main rejected command: OUT_OF_RANGE
smartlamp_v2_pcb_compact_arm_collar.stl triangles= 1800 bbox_mm= (46.0, 36.0, 30.5) edges_with_count_not_2= 0
smartlamp_v2_pcb_compact_base_bottom.stl triangles= 4692 bbox_mm= (146.0, 116.0, 36.8) edges_with_count_not_2= 0
smartlamp_v2_pcb_compact_top_lid.stl triangles= 6628 bbox_mm= (146.0, 116.0, 6.7) edges_with_count_not_2= 0
mass_g: listed block 160.14 nominal slot 8mm 180.86399999999998 500g needs thickness_mm 22.12
BOM all 18 min,max (2 single MOS): 311 351
local SOS two observations only: GestureUpdate(gesture='fist_sos', progress=0.0, triggered=None, brightness=None) GestureUpdate(gesture='fist_sos', progress=1.0, triggered='fist_sos', brightness=None)
demo 61s unoccupied: False power: True
Flask GET assets/pages/state: {200: 27}
before first TEL: cloud None {'alarm_active': False, 'brightness': 75, 'cct': 4200, 'current_lux': 545, 'mode': 'AUTO', 'power': True, 'presence': True, 'target_lux': 500}
lamp-main received CMD:1:POWER:0
lamp-main sent ERR:1:OUT_OF_RANGE
ERR response: 200 True ERR:1:OUT_OF_RANGE power: True
lamp-main received CMD:2:CCT:3600
no ACK response: 200 True cct: 4200
one request: power=True, cct=5100
lamp-main received CMD:3:POWER:1
second browser selected: lamp-b
lamp-main sent ACK:3:OK
lamp-b received CMD:4:CCT:5100
lamp-b sent ACK:4:OK
split response: 200 True
lamp-b received CMD:5:POWER:0
lamp-b sent ACK:5:OK
sim/event online triggered: victory
client SOS test, no server camera, notification intercepted
lamp-b received CMD:6:ALARM:1
lamp-b sent ACK:6:OK
client triggered: fist_sos
initial capture shape: (480, 640, 3)
notification points to first placeholder: True points to uploaded: False snapshot count: 2
```

### vision_compare.log

```text
graph True 2901 bytes; same file: True
absolute FileNotFoundError('The path does not exist: D:\\项目\\SmartLamp\\.venv\\Lib\\site-packages\\mediapipe\\modules\\hand_landmark\\hand_landmark_tracking_cpu.binarypb')
relative graph loaded
stock FileNotFoundError('The path does not exist: D:\\项目\\SmartLamp\\.venv\\Lib\\site-packages\\mediapipe/modules/hand_landmark/hand_landmark_tracking_cpu.binarypb')
relative_resource_root_in_memory blank processed; detected hand: False
```

### ui_probe.log

```text
loadConfig: ReferenceError: vision is not defined
client setMinConfidence calls: 0
video.readyState=0 after last fist, 18 ticks/2160ms; active fist reports: 18 last camera_ready: true
```

### hal_probe.log

```text
t=0 TEL:power=1,bright=75,cct=4200,lux=0,target_lux=500,mode=AUTO,presence=1,alarm=0,armed=0
t=1000 TEL:power=1,bright=75,cct=4200,lux=500,target_lux=500,mode=AUTO,presence=1,alarm=0,armed=0
BH1750 read and init now fail
t=2000 TEL:power=1,bright=75,cct=4200,lux=500,target_lux=500,mode=AUTO,presence=1,alarm=0,armed=0
t=3000 TEL:power=1,bright=75,cct=4200,lux=500,target_lux=500,mode=AUTO,presence=1,alarm=0,armed=0
eight commands in one RX event
t=3020 ACK:1:PONG
t=3022 ACK:2:PONG
t=3024 ACK:3:PONG
t=3026 ACK:4:PONG
t=3028 ACK:5:PONG
t=3030 ACK:6:PONG
t=3032 ACK:7:PONG
ack_count=7/8
t=3100 ACK:9:OK
t=3102 ACK:10:OK
t=3104 TEL:power=0,bright=18,cct=2700,lux=500,target_lux=500,mode=NIGHT,presence=1,alarm=0,armed=0
```
