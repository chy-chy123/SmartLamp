# 阿里云 ECS Ubuntu 24.04：五步部署

1. **准备服务器**：安装 Ubuntu 24.04，登录 SSH。安全组入方向允许 TCP 80（浏览器）和 TCP 9000（ESP32），原型阶段将来源限制为浏览器和设备的已知公网出口地址，SSH 仅放行你的管理地址。
2. **上传项目并安装**：上传合流后的 SmartLamp 工作树，不上传本地密钥、虚拟环境或抓拍。进入项目目录执行 `sudo bash deploy/ubuntu24/install.sh 你的ECS公网IP`。脚本安装依赖、配置服务并检查鉴权状态。使用独占的服务器，避免与已有 Nginx 默认站点冲突。
3. **确认服务并登录**：运行 `sudo systemctl status smartlamp nginx`；排错运行 `sudo journalctl -u smartlamp -n 50`。通过 `sudo grep '^SMARTLAMP_ACCESS_PASSWORD=' /etc/smartlamp/smartlamp.env` 查看密码。浏览器访问服务器地址；使用桌面端或 API 时使用 `X-SmartLamp-Password`。HTTP 和设备 TCP 均为明文；对外使用前，网页配置 HTTPS，设备链路使用 VPN 或可信专网，不把密码或令牌发到公共网络。
4. **生成 ESP32 配置**：在合流后的设备中心创建一个设备（或轮换默认 `lamp-main` 的令牌）。也可调用对应 `/api/devices` API 获取一次性 `esp32_config_snippet`。复制固件目录的 `config.example.py` 为 `config.py`，填写 Wi-Fi 凭据，粘贴片段并确认 CLOUD_HOST 和 CLOUD_PORT。
5. **上传一次并联调**：向已安装 MicroPython 的 ESP32 上传 `main.py` 和 `config.py`，例如在固件目录执行 `mpremote connect COM3 fs cp main.py config.py :`（替换串口），重启 ESP32。检查设备中心显示 cloud 在线，再验证遥测和控制；STM32 固件保持原样。若离线，检查 Wi-Fi、设备令牌、安全组和 TCP 9000。

重复安装保留现有环境文件；修改公网地址或密码后，编辑环境文件并重启服务。
