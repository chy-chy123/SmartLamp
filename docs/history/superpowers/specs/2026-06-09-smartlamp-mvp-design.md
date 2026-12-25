# SmartLamp MVP Design

## 目标

在现有 SmartLamp 项目中形成一个最低可演示闭环：PC 端识别或手动选择动作，串口发送 `1/2/3`，STM32F407 接收后控制灯光/报警输出，并配套说明申报书、器材、接线和文件用途。

## 架构

PC 端继续使用 Flask、OpenCV、MediaPipe 和 pyserial。STM32F407 端使用 MicroPython，优先通过 USB CDC/stdin 接收电脑端字节，后续可切换 UART1/3/2。文档侧保留原 PDF，不直接修改原始文件，而是生成优化稿和交付清单。

## 约束

- 不直接烧录或覆盖板子内容，先提供可复制到 Web IDE 的 `main.py`。
- 最低硬件只要求 F407、USB 摄像头、LED/电阻、杜邦线。
- 真实灯具必须通过 MOSFET 或继电器隔离驱动。
- 当前电脑检测到候选串口 `COM9`，但程序应支持自动探测和环境变量覆盖。

## 成功标准

- `app.py` 能通过语法检查。
- 串口选择逻辑有标准库单元测试。
- F407 MicroPython 固件能通过 CPython 语法编译检查。
- 文档能清楚说明文件、器材、接线、演示顺序和后续 PCB 方向。
