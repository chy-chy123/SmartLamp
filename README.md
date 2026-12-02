# SmartLamp v2.0 — 基于 STM32 的视觉手势交互与恒照度自适应护眼台灯系统

> **正式项目名称**：《基于 STM32 的视觉手势交互与恒照度自适应护眼台灯系统设计》
> **当前状态**：PC 端前后端、防误触手势引擎、PID 物理仿真、STM32F407 HAL 应用层固件、ESP32 透传网关及 3D 结构/PCB 规格已完成 v2.0 合流与验收，支持无硬件离线仿真演示与真机无缝接入。

---

## 一、系统分层架构

- **STM32F407（立创·天空星 VET6/VGT6 + CubeMX + HAL 库 C 语言）—— 台灯主控核心**
  - `TIM4` 双路 20kHz 无频闪 PWM（`PD12` 暖白 2700K / `PD13` 冷白 6500K，彻底避开天空星 `PA0` 板载按键）+ Gamma 2.2 校正 + 300ms 呼吸平滑过渡。
  - `I2C1`（`PB6`/`PB7`）驱动 BH1750 实时测照度并运行 5Hz 离散增量式 PID 恒照度闭环（±15 Lux 舒适死区），同步刷新 0.96 寸 SSD1306 OLED 状态屏。
  - `TIM3`（`PC6`/`PC7`，避开高配版 `PA4~PA7` W25Q128 Flash）硬件正交解码 EC11 旋钮 + `PB0` 按键、`PB12` 读取 HLK-LD2410C 毫米波人体存在信号、`PC4`/`PC5` 非阻塞声光报警。
  - `USART1`（USB 调试/直连）与 `USART2`（ESP32 网关）采用循环 DMA + IDLE 接收，独立 ACK 队列与 1Hz `TEL:` 双向遥测。
- **ESP32（MicroPython）—— 局域网 Wi-Fi 原样透传网关**
  - 在 `TCP:9000` 上维护长连接，与 STM32F407（`USART2`）双向原样透传 `CMD:<seq>:...` / `ACK:<seq>:...` / `TEL:...` ASCII 行帧，内置 Wi-Fi 断线自动重连。
- **PC 边缘视觉与 Web 控制台（Flask + MediaPipe + 原生 ES6）**
  - 5 大防误触手势状态机：`open_palm`（0.45s）、`victory`（0.45s）、`pinch_dim`（0.30s 激活 + EMA 平滑 + 8Hz 异步合并调光）、`thumb_up`（0.50s 切色温）、`fist_sos`（紧握拳 + 中心 ROI + 1.80s 倒计时环紧急求救）。
  - 链路自动优先级：**ESP32 Wi-Fi TCP 原样透传（带离线熔断） → USB 串口直连（带 `seq` ACK 校验） → `demo_mode` 物理仿真闭环**。
  - 纯本地化、零外网 CDN 依赖的新一代 Web 控制台，支持 SSE 实时流、双色温拟物光晕、PID 三曲线、硬件拓扑监控与 P1 可选安防抓拍/异步推送。

---

## 二、快速启动（Windows）

### 1. 创建标准 `.venv` 并安装依赖

```powershell
py -3.11 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe scripts/check_project.py
```

### 2. 启动 v2.0 Web 控制台

```powershell
.\.venv\Scripts\python.exe app.py
```

打开浏览器访问 `http://127.0.0.1:5000`：
- 若暂未连接摄像头，可设置环境变量 `$env:SMARTLAMP_DISABLE_CAMERA = "1"` 纯仿真启动，直接点击页面手势卡片与环境光扰动按钮体验 PID 闭环与 1.8s SOS 防误触倒计时环。
- 无线网关地址（如 `192.168.1.88:9000`）、串口号、识别置信度阈值与 PushPlus / Server酱 密钥均可在页面「链路配置」Tab 中保存，持久化写入 `config/smartlamp_config.json`（对外自动脱敏）。

### 3. 运行全套单元测试

```powershell
# PC 端 Python 单元测试
$env:SMARTLAMP_DISABLE_CAMERA = "1"
.\.venv\Scripts\python.exe -m pytest -v

# STM32F407 协议与 PID 算法主机侧 C99 单元测试（支持 gcc 或 .venv 内安装的 ziglang）
.\.venv\Scripts\python.exe -m ziglang cc -std=c99 -Wall -Wextra -Werror -I firmware/stm32f407_hal/Core/App tests/test_f407_core.c firmware/stm32f407_hal/Core/App/protocol.c firmware/stm32f407_hal/Core/App/pid_lux.c -lm -o archive/temp/f407_core_test.exe
.\archive\temp\f407_core_test.exe
```

---

## 三、核心资料导航

| 类别 | 路径 | 说明 |
| :--- | :--- | :--- |
| 项目地图 | `WORKSPACE_MAP.md` | 全库目录树、文件职责与状态总览 |
| 通信与算法冻结 | `docs/V2_系统架构与协议冻结.md` | `CMD:`/`ACK:`/`TEL:` 帧协议、手势状态机、PID 公式与 Web API 契约 |
| 硬件与引脚冻结 | `docs/V2_硬件架构与完整BOM清单.md` | 12V 电源树、STM32F407 引脚总表与 BOM |
| 采购与上电 SOP | `docs/V2_终极采购清单与可行性验算.md` | 2020 铝臂方案、电学/防翻倒验算与 4 步零烧板上电流程 |
| 集成底板 PCB | `docs/V2_嘉立创EDA集成转接底板PCB设计规格书.md` | 130×100mm 双层底板孔位、封装与 16 组电气网络表 |
| STM32 固件指南 | `firmware/stm32f407_hal/CUBEMX_SETUP.md` | 立创·天空星 8MHz 时钟树、TIM4/TIM3/USART1/2/I2C1 配置与 `Core/App/` 集成步骤 |
| 3D 交互装机图谱 | `hardware/3d_viewer/index.html` | 离线 Three.js 1:1 物理拆解、51 根接线清单与通电模拟 |
| 3D 打印外壳模型 | `hardware/openscad/README.md` | 参数化分件 OpenSCAD 源码与 3 件闭合 STL |
| 交付与答辩指南 | `docs/交付清单_文件设备连接.md`、`docs/演示脚本.md` | 接线核对清单、实机联调顺序与答辩 Q&A |

---

## 四、硬件安全红线

1. 全系统严格采用 **12V 安全低压供电**，绝不直接改造 220V 市电灯具。
2. 禁止用 STM32F407 GPIO 直接驱动 LED 灯板或无驱动蜂鸣器；必须经 3.3V 逻辑电平高频 N-MOSFET（如 AOD4184）与三极管驱动模块隔离。
3. 上电前务必先用万用表确认 12V→5V 固定降压模块输出为 `5.0V ± 0.1V`，并确保 12V 电源负、MOSFET、F407、ESP32、USB-TTL 全系统共地。
