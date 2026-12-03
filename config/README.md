# SmartLamp 本地与云端配置说明

1. 将 `smartlamp_config.example.json` 复制为 `smartlamp_config.json`，或直接通过 Web 控制台「链路配置」页保存自动生成。
2. `smartlamp_config.json` 已加入 `.gitignore`，仅存本机调试参数与推送密钥（PushPlus Token / Server酱 SendKey），严禁提交真实密钥到 Git 仓库。
3. `/api/config` 对外返回会自动脱敏，只暴露 `pushplus_token_configured` / `serverchan_key_configured` 布尔标志；留空提交密钥字段时会保留原已保存密钥不清空。

## 运行期环境变量

- `SMARTLAMP_DISABLE_CAMERA=1`：禁用本地摄像头采集，设备链路仍可使用（适合服务端运行、无摄像头调试与自动化测试）。
- `SMARTLAMP_CAMERA_INDEX=0`：指定 OpenCV 打开的摄像头索引号（默认 `0`）。

## v2.5 云端配置

- `SMARTLAMP_DEVICES_PATH`：设备注册表，默认 `config/smartlamp_devices.json`。注册表含明文设备令牌，勿提交或分发。
- `SMARTLAMP_DEVICE_TOKEN`：仅用于新建默认设备，须为 8–128 字符的 ASCII 字母、数字、点、下划线或连字符。已落盘的令牌通过 API 轮换，不受此变量覆盖。
- `SMARTLAMP_CLOUD_TCP_PORT`：正整数启用反向 TCP 网关，生产示例为 `9000`。默认关闭。
- `SMARTLAMP_ACK_TIMEOUT`：正数秒，局域网与串口默认 `0.30`，云端默认 `1.5`。
- `SMARTLAMP_ACCESS_PASSWORD`、`SMARTLAMP_SECRET_KEY`：访问密码与独立的 Cookie 签名密钥。访问密码留空时免登；部署时应设置强随机值。
- `SMARTLAMP_PUBLIC_HOST`：写入 ESP32 配置片段的云端 IP 或主机名。
- `SMARTLAMP_HOST`、`SMARTLAMP_PORT`：本地 Flask 入口绑定地址和端口，默认 `127.0.0.1:5000`。
