# OpenMV 边缘视觉节点说明

OpenMV 是后续“台灯近场独立视觉”的扩展节点。第一版脚本先做简单运动/入侵事件输出，后续可替换为 Edge Impulse 手势模型。

## 接线

| OpenMV | ESP32 或 F407 | 说明 |
| --- | --- | --- |
| `P4 TX` | 对方 UART RX | 输出 `SEC:intrusion` 等事件 |
| `P5 RX` | 对方 UART TX | 预留回传 |
| `GND` | `GND` | 必须共地 |
| `VIN/5V` | 5V 电源 | 按 OpenMV 模块规格供电 |

## 事件协议

| 事件 | 含义 |
| --- | --- |
| `G:open` | 近场开灯手势，后续模型输出 |
| `G:close` | 近场关灯手势，后续模型输出 |
| `SEC:intrusion` | 布防时检测到画面运动 |

当前 `main.py` 已能输出 `SEC:intrusion`，手势模型建议在真实灯具结构稳定后再训练。
