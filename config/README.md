# SmartLamp v2.0 本地配置说明

1. 将 `smartlamp_config.example.json` 复制为 `smartlamp_config.json`，或直接通过 Web 控制台「链路配置」页保存自动生成。
2. `smartlamp_config.json` 已加入 `.gitignore`，仅存本机调试参数与推送密钥（PushPlus Token / Server酱 SendKey），严禁提交真实密钥到 Git 仓库。
3. `/api/config` 对外返回会自动脱敏，只暴露 `pushplus_token_configured` / `serverchan_key_configured` 布尔标志；留空提交密钥字段时会保留原已保存密钥不清空。

## 运行期环境变量

- `SMARTLAMP_DISABLE_CAMERA=1`：禁用本地摄像头采集，以纯离线仿真模式运行（适合无摄像头调试与自动化测试）。
- `SMARTLAMP_CAMERA_INDEX=0`：指定 OpenCV 打开的摄像头索引号（默认 `0`）。
