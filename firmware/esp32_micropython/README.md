# ESP32 Wi-Fi 终端说明

ESP32 是真实台灯第一版的联网网关：PC 控制台通过 Wi-Fi 访问 ESP32，ESP32 再通过 UART 把 `L/B/A` 协议发给 STM32F407。

## 上传步骤

1. 将 `config.example.py` 复制为 `config.py`。
2. 修改 `WIFI_SSID` 和 `WIFI_PASSWORD`。
3. 用 Thonny、VS Code MicroPico、mpremote 或其他 MicroPython 工具上传 `config.py` 和 `main.py`。
4. 复位 ESP32，在串口看到 `SmartLamp ESP32 ready at http://...`。
5. 在 PC 控制台 ESP32 地址中填入 `http://ESP32_IP`。

## UART 接线

| ESP32 | STM32F407 | 说明 |
| --- | --- | --- |
| `GPIO17 TX` | F407 UART RX | ESP32 向 F407 发控制命令 |
| `GPIO16 RX` | F407 UART TX | F407 返回 ACK/ERR |
| `GND` | `GND` | 必须共地 |

## GPS 接线

| ESP32 | GPS 模块 | 说明 |
| --- | --- | --- |
| `GPIO26 RX` | GPS TX | 接收 NMEA 数据 |
| `GPIO25 TX` | GPS RX | 可选，大多数定位模块不需要 |
| `3V3` 或 `5V` | VCC | 按模块规格供电 |
| `GND` | GND | 共地 |

推荐模块：ATGM336H、NEO-6M、Air530。室内可能搜星慢，第一次定位建议放到窗边测试。
