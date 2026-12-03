# SmartLamp Hub Windows 桌面客户端（Logitech G HUB 双形态）

## 为什么需要桌面端？
- 你的阿里云服务器使用公网 IP（无域名 / 未配 HTTPS）时，手机与任意电脑浏览器均可直接打开网页远程控灯、看照度曲线和 3D 实体拆解；
- 但现代浏览器会禁止纯 `http://公网IP` 网页调起电脑摄像头；
- **SmartLamp Hub 桌面端**内置了极轻量的 `127.0.0.1` 本地安全上下文代理桥（含 SSE 流式转发与密码透传），**无需买域名、无需 ICP 备案**，双击即可以独立无地址栏的 **Logitech G HUB 风格窗口** 连接你的阿里云后端，同时畅通无阻地调用本机电脑摄像头进行 MediaPipe 21 点手势识别！

## 直接运行（无需打包）
```powershell
.venv\Scripts\python.exe desktop/smartlamp_hub.py --server http://<你的阿里云公网IP>
```
首次保存后会自动记住服务器地址，以后直接双击或运行 `.venv\Scripts\python.exe desktop/smartlamp_hub.py` 即可秒进；需要更换服务器地址时加 `--setup` 参数即可。

## 一键打包为独立绿色 `.exe` 软件
```powershell
powershell -ExecutionPolicy Bypass -File desktop/build_exe.ps1
```
打包产物位于 `dist/SmartLampHub.exe`，可直接拷给老师、评委或装在任意 Windows 电脑上双击运行。
（若希望彻底内嵌原生 WebView2 窗口而不依赖系统 Edge App 窗口，可先执行 `.venv\Scripts\python.exe -m pip install pywebview` 后再打包。）
