# SmartLamp v2.0 司令部任务看板与交接工单

> **总负责人 & 前端主程 & 验收官**：朱鸢兄（Antigravity）
> **后端 & 嵌入式主力**：Codex (GPT)
> **轻量工程任务**：DSH
> **文档 / 采购 / 运维杂活**：WorkBuddy

---

## 项目定位与优先级（赤鸢兄已拍板定稿）
- **正式毕设题目**：《基于 STM32 的视觉手势交互与恒照度自适应护眼台灯系统设计》
- **P0 核心主线（优先做到极致落地）**：STM32F407（CubeMX + HAL 库）双色温 20kHz 调光 + BH1750 恒照度 PID 闭环 + LD2410C 人体感知 + EC11/OLED 本地闭环 + PC 高精度防误触视觉手势交互 + ESP32 Wi-Fi 透传 + 新一代 Web 控制台。
- **P1 可选扩展（不阻塞主线）**：安防布防联动报警通知、独立便携贵重物品 GPS 防丢节点。

## 协作铁律（所有人必须遵守，详情见根目录 `AGENTS.md`）
1. **唯一真相源**：一切硬件引脚以 `docs/V2_硬件架构与完整BOM清单.md` 为准；一切串口帧与 Web API 以 `docs/V2_系统架构与协议冻结.md` 为准；文件目录与分工状态以 `WORKSPACE_MAP.md` 为准。
2. **八荣八耻与方案确认**：严禁瞎猜接口、臆想业务或盲目修改；重大改动前必须先说明方案与优劣并获确认（下属 Agent 严格在总负责人派发工单的边界内执行）。
3. **禁止假成功与静默吞错**：严禁类似 `except Exception: return NullPwm()` 的自欺欺人代码，出错必须显式记录与上报。
4. **改前备份与双留存归档**：结构性改动前先备份至 `backups/`，`backups/` 仅留最近 2 次，更早备份和临时文件放入 `archive/`。
5. **交付必须过测**：每次提交必须附带真实测试与运行核验结果，改动重要文件后同步更新 `WORKSPACE_MAP.md`，由朱鸢兄验收打分，不合格直接打回重做。

---

## 工单 #1（发给 DSH — 轻量工程地基清理，最先做）

> **可直接复制以下内容发给 DSH：**

```text
请帮我整理 d:\项目\SmartLamp 的 Python 工程地基，严格按以下 4 点执行，不要修改 app.py 业务逻辑：
1. 在 tests/ 目录下新增空文件 __init__.py，并在根目录新增 pytest.ini（或修复测试导入路径），确保在项目根目录直接运行 `python -m unittest discover -s tests -v` 不再报 ModuleNotFoundError: No module named 'app'。
2. 检查本机已安装的 Python 解释器/虚拟环境，在项目根目录创建 .venv 并安装 requirements.txt（以及 pytest），确保 `check_project.py` 能正常执行不缺 pyserial。
3. 更新 scripts/check_project.py，补充检查 docs/V2_硬件架构与完整BOM清单.md 和 docs/V2_系统架构与协议冻结.md 是否存在。
4. 把旧的遗留日志文件 smartlamp.log 和 smartlamp.err.log 加入 .gitignore（若没有 .gitignore 则新建标准 Python + STM32CubeMX + VSCode 忽略规则）。
完成后回报每一步命令的真实输出结果，等总负责人验收。
```

**验收标准**：
- `.venv\Scripts\python.exe -m unittest discover -s tests -v` 全绿通过。
- `.venv\Scripts\python.exe scripts/check_project.py` 退出码 0。

---

## 工单 #2（发给 Codex — PC 后端核心重构，与前端并行）

> **可直接复制以下内容发给 Codex：**

```text
你是 SmartLamp v2.0 的后端与嵌入式工程师。请先通读：
- docs/V2_系统架构与协议冻结.md
- docs/V2_硬件架构与完整BOM清单.md

请按 v2.0 冻结规范重构 PC 端后端（拆分清晰的模块结构，例如 backend/ 下的 vision.py、device_link.py、security.py、config_store.py，app.py 作为 Flask 入口保持可运行 `python app.py`），严格完成以下要求：
1. 【协议升级】完全实现 docs/V2_系统架构与协议冻结.md 第二节的 `CMD:<seq>:...` 下行帧和 `TEL:...` 上行遥测帧解析；支持 ESP32 HTTP 主链路 + USB 串口备用 + 无硬件时的 Demo 仿真闭环（Demo 模式下能仿真照度随亮度与色温变化，方便前端和答辩演示）。
2. 【高精度防误触手势引擎】重写手势识别，彻底解决旧版单帧 y 坐标误报：
   - 实现 5 种手势：open_palm、victory、pinch_dim（双指捏合连续无级调光，相对掌宽归一化 + EMA 平滑 + 8Hz 限频）、thumb_up、fist_sos。
   - 必须实现多帧持续防抖状态机：普通手势 ≥0.45s 触发，fist_sos 紧急求救必须持续 ≥1.8s 才触发，并实时输出 `gesture_progress`（0.0~1.0）供前端绘制倒计时环。
   - 删除无效的 `hands._min_detection_confidence = sensitivity` 写法，改为真正生效的置信度过滤与安全重建机制。
3. 【防误报安防检测（P1 扩展模块）】替换掉纯灰度帧差（避免台灯开关灯造成光线突变误报），改为光照鲁棒的运动检测 + 人体/手部目标校验，支持联动 F407 上报的 presence 字段；默认关闭不干扰台灯日常手势与恒照度主流程。
4. 【完整 Web API】严格按 docs/V2_系统架构与协议冻结.md 第四节实现：
   - `GET /api/state`、`GET /api/stream`（SSE 推送，不要破坏性修改旧前端或新前端契约）
   - `POST /api/lamp`、`POST /api/alarm`、`POST /api/security`、`POST /api/vision/config`、`POST /api/config`（持久化写入 config/smartlamp_config.json）、`POST /api/snapshot`、`GET /api/snapshots`、`POST /api/notification/test`、`GET /video_feed`
   - 维护最近 60 个点的 `telemetry_history` 用于前端实时曲线。
5. 【严格单测】在 tests/ 补全覆盖协议编解码、遥测解析、手势状态机防抖（验证短时间握拳不会误触发、持续 1.8s 才触发、捏合调光限频）、API 契约和配置持久化的单元测试，全部跑通。

约束：禁止动 templates/index.html（前端由总负责人亲自重写）；禁止吞异常。完成后输出改动清单与完整测试结果。
```

**验收标准**：
- 模块拆解干净，无单文件 1000 行大泥球。
- 所有新增与旧有单元测试 100% 通过。
- 实测打开接口 `/api/state` 与 `/api/stream` 字段与冻结规范一字不差。

---

## 工单 #3（发给 Codex — STM32F407 CubeMX + HAL 库固件骨架）

> **等工单 #2 验收通过后再发给 Codex：**

```text
请严格按照 docs/V2_硬件架构与完整BOM清单.md 第三节（引脚冻结表）和 docs/V2_系统架构与协议冻结.md 第二、五节，在 `firmware/stm32f407_hal/` 下构建规范的 STM32F407 HAL 库 C 语言应用层固件工程（适配 STM32CubeMX 生成的标准结构）：
1. 提供详细的 `CUBEMX_SETUP.md`（逐步说明时钟树、TIM4 20kHz PWM [PD12/PD13]、TIM3 编码器 [PC6/PC7]、USART1/USART2 DMA+IDLE、I2C1 400kHz、GPIO Input/Output 配置）。
2. 在 `firmware/stm32f407_hal/Core/App/` 下编写可编译、解耦的 C 模块（.h/.c）：
   - `lamp_pwm.c/h`：双路 20kHz 暖/冷光 PWM、Gamma 2.2 校正、300ms 平滑渐变。
   - `bh1750.c/h`：I2C1 驱动与照度读取（带超时错误码，不死等）。
   - `pid_lux.c/h`：带 15 Lux 死区和抗饱和限幅的离散增量式 PID 恒照度控制器。
   - `protocol.c/h`：基于环形缓冲区/DMA IDLE 的 `CMD:<seq>:...` 解析器（10ms 内回 ACK）与 1Hz `TEL:...` 遥测打包。
   - `alarm_mgr.c/h`：基于 `HAL_GetTick()` 的纯非阻塞蜂鸣器与指示灯状态机（严禁 `HAL_Delay`）。
   - `oled_ui.c/h`：SSD1306 I2C 刷新（显示亮度、色温、Lux、模式、人体状态、报警）。
   - `app_main.c/h`：统一调度入口（供 CubeMX 生成的 `main.c` 调用，不污染 CubeMX 用户代码区之外的内容）。
3. 编写一份可在 PC 上用 gcc/python 跑的协议与 PID 算法主机侧单元测试，验证帧解析与 PID 收敛无溢出。
```

---

## 工单 #4（发给 WorkBuddy — 文档与采购杂活）

> **可直接复制以下内容发给 WorkBuddy：**

```text
请协助完成 SmartLamp v2.0 的外围文档与素材杂活（不要修改任何 .py / .c / .html 代码）：
1. 根据 docs/V2_硬件架构与完整BOM清单.md，整理一份可直接打印/下单核对的《采购核对清单表格》（带勾选框、店铺选型检查点、收货上电前检测清单）。
2. 将 docs/交付清单_文件设备连接.md、docs/演示脚本.md 中过期的旧协议（如 `1/2/3`、旧版 F407 MicroPython 主线、把 GPS 硬绑在台灯上）标记为历史存档或同步更新为 v2.0 架构（核心为 STM32F407 HAL 库 + 双色温恒照度 + 防误触手势交互 + 独立便携 GPS 防丢扩展概念）。
3. 整理一份毕设开题报告大纲（围绕题目《基于 STM32 的视觉手势交互与恒照度自适应护眼台灯系统设计》，以台灯主系统为核心、安防联动与独立防丢节点作为扩展章节），列出 5 个主要章节与关键实验测试表格模板。
```

---

## 朱鸢兄（总负责人）负责项
- [x] 全面代码审查与现有架构排雷
- [x] 冻结 v2.0 硬件架构、完整 BOM 清单与 STM32F407 引脚表（`docs/V2_硬件架构与完整BOM清单.md`）
- [x] 冻结 v2.0 通信协议、防误触手势状态机、PID 恒照度与前后端 API 契约（`docs/V2_系统架构与协议冻结.md`）
- [x] 建立团队分工与首轮可执行工单（`docs/TASK_BOARD.md`）
- [x] **第三棒前端主攻**：独立设计并精修新一代“深夜书房 · 暖光科技”SmartLamp v2.0 Web 中控台（纯本地化零 CDN 依赖，含真实拟物双色温光晕控制台、实时手势骨架与 SOS 倒计时环、照度/PID 实时折线图、硬件链路拓扑健康监控、安防抓拍画廊、优雅的防覆盖表单交互）
- [x] **第四棒最终合流总验收**：合流前后端与嵌入式固件至 `main`，完成 42 项 Python 单测、12 个 REST/SSE 实盘接口与 Headless Edge 真浏览器全链路零报错验收
- [x] **第四棒后深度复核返工与全量收口**：修复捏合调光模式门控绕过、通知通道切换弹跳、实时置信度覆写、ESP32 拓扑误报、Canvas 高频重建、STM32 循环 DMA 满圈丢包与双串口遥测连坐卡死、BH1750/OLED/PWM 边界、ESP32 Wi-Fi 断线重连等 8 处缺陷；安装 `ziglang` 编译器实跑通过 STM32 C99 单测及 7 个 HAL 应用层模块零警告编译；Python 单测扩充至 44/44 全绿；同步升级 `README.md`、`config/`、`交付清单` 与 `演示脚本` 至 v2.0
