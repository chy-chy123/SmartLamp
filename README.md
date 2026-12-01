# SmartLamp 手势识别智能台灯系统

本项目当前升级为“PC 高算力视觉主控 + ESP32 Wi-Fi 网关 + STM32F407 边缘执行 + GPS 防丢定位”的真实智能台灯原型路线。PC 端 Flask 程序运行 MediaPipe 手势识别与 Web 控制台，ESP32 提供局域网 HTTP 控制接口，F407 使用 `L/B/A` 串口协议控制 12V LED 光源、PWM 亮度和报警输出。

## 当前最低运行链路

1. 使用 MicroPython Web IDE 将 `firmware/f407_micropython/main.py` 上传到 STM32F407 开发板。
2. 将 `firmware/esp32_micropython/config.example.py` 复制为 `config.py`，填 Wi-Fi 后上传到 ESP32。
3. 先用 USB 串口或 ESP32 Wi-Fi 验证 `L:1`、`L:0`、`B:0-100`、`A:1`。
4. 在电脑端安装依赖并运行 `app.py`。
5. 打开 `http://127.0.0.1:5000`，用 Web 控制台或手势控制真实 12V LED 台灯原型。

## 电脑端运行

```powershell
python -m pip install -r requirements.txt
$env:SMARTLAMP_SERIAL_PORT = "COM9"
python app.py
```

`SMARTLAMP_SERIAL_PORT` 可以不设置；`app.py` 会自动扫描 USB 串口。当前这台电脑检测到的可用候选串口是 `COM9`。
ESP32 地址和通知 token 可以复制 `config/smartlamp_config.example.json` 为 `config/smartlamp_config.json` 后填写，也可以继续使用环境变量。

## 项目资料入口

- `docs/项目申报书优化稿.md`：基于原申报书和中期检查表整理出的优化版项目方案。
- `docs/交付清单_文件设备连接.md`：每个文件的作用、最低器材清单、设备连接方式。
- `docs/代码学习注释.md`：电脑端和 F407 端主要函数、语法和作用说明。
- `docs/BOM_采购清单.md`：12V 台灯、ESP32、GPS、OpenMV 等采购清单。
- `docs/接线图_接口冻结.md`：模块连接、UART、电源和 PCB 前接口冻结。
- `docs/GPS防丢定位方案.md`：重要物品防丢定位路线。
- `docs/演示脚本.md`：答辩展示顺序和问题回答。
- `firmware/f407_micropython/README.md`：F407 MicroPython 上传和调试步骤。
- `firmware/esp32_micropython/README.md`：ESP32 Wi-Fi 网关和 GPS 接入步骤。
- `hardware/openscad/README.md`：OpenSCAD 外壳模型说明。

## 注意

第一版真实台灯只使用 12V 低压 LED，不改 220V 市电台灯。若控制灯板、灯带或报警灯，必须使用 MOSFET/继电器隔离驱动，并让 F407、ESP32、外部电源 GND 共地。不要让 STM32 引脚直接驱动大功率负载。
