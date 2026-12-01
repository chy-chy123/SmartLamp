# SmartLamp 本地配置

1. 将 `smartlamp_config.example.json` 复制为 `smartlamp_config.json`。
2. 填入 ESP32 地址和 PushPlus/Server 酱 token。
3. `smartlamp_config.json` 用于本机调试，不建议提交真实 token。

环境变量优先级高于 JSON 配置：

- `SMARTLAMP_ESP32_URL`
- `SMARTLAMP_ALERT_COOLDOWN_SECONDS`
- `SMARTLAMP_NOTIFICATION_PROVIDER`
- `SMARTLAMP_PUSHPLUS_TOKEN`
- `SMARTLAMP_SERVERCHAN_KEY`
