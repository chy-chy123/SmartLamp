# SmartLamp v2.5 后端与 ESP32 云端化改造工单（派发给 Codex）

> **项目阶段**：**未发布原型迭代阶段**（基于已验收封板的 SmartLamp v2.0 主线增量升级至 v2.5 云端多设备架构）。
> **唯一接口真相源**：请先完整阅读：
> - `AGENTS.md`
> - `docs/V2_系统架构与协议冻结.md`
> - `docs/V2.5_云端多设备与G_HUB架构冻结.md`
> **文件领地红线**：
> - ✅ 允许新建或修改：`app.py`、`wsgi.py`、`backend/`、`firmware/esp32_micropython/`、`requirements-server.txt`、`deploy/ubuntu24/`、`tests/`、`scripts/check_project.py`、`config/smartlamp_config.example.json`、`config/README.md`
> - ⛔ **严禁修改**：`templates/`、`static/`、`hardware/`、`firmware/stm32f407_hal/`、`docs/V2_*.md`（除非发现契约阻塞，否则立即停手汇报）
> - ⛔ 严禁静默吞异常（如 `except Exception: pass`）、严禁写假实现、严禁破坏现有 50 项 Python 单测。

---

## 具体开发任务（逐项落地）

### 任务 1：多设备注册表（`backend/device_registry.py`）
1. 新建 `backend/device_registry.py`，实现 `DeviceRegistry(path=None, default_token=None)`：
   - 默认路径：`config/smartlamp_devices.json`（可通过环境变量 `SMARTLAMP_DEVICES_PATH` 或 `path` 参数覆盖）。
   - 采用与 `ConfigStore` 相同的线程锁 + `NamedTemporaryFile` + `os.fsync` + `os.replace` 原子写盘机制。
   - 初始化时确保存在默认设备 `lamp-main`（`name="SmartLamp v2.0 护眼台灯"`、`type="smartlamp"`、`model_preset="pcb_compact"`；`token` 优先读取传入值或环境变量 `SMARTLAMP_DEVICE_TOKEN`，否则 `secrets.token_urlsafe(24)` 自动生成并落盘）。
   - 严格校验 `id`（`^[A-Za-z0-9_-]{1,32}$`）、`name`（去除首尾空白后 1~48 字符）、`type`（`"smartlamp" | "gps_tag"`）、`model_preset`（`"pcb_compact" | "loose_case" | "custom_glb"`）。
   - 提供方法：
     - `list_public(active_device_id, runtime_states)`：返回脱敏列表（含 `has_token: True`，严禁包含 `token` 明文）。
     - `create_device(name, device_type="smartlamp", device_id=None, model_preset="pcb_compact")`：创建并返回 `(public_view, raw_token)`；若未指定 `device_id` 则按类型安全生成唯一 ID（如 `lamp-xxxxxx` / `gps-xxxxxx`）。
     - `update_device(device_id, name=None, model_preset=None)`：更新元数据。
     - `rotate_token(device_id)`：刷新随机令牌并返回 `(public_view, new_token)`。
     - `delete_device(device_id)`：至少保留 1 台设备（仅剩 1 台时抛出 `ValueError`）。
     - `verify_token(device_id, token)`：使用 `hmac.compare_digest` 常量时间校验。
     - `build_esp32_config_snippet(device_id, token, cloud_host="", cloud_port=9000)`：返回可直接复制到 `firmware/esp32_micropython/config.py` 的配置文本片段。

### 任务 2：云端反向 TCP 接入网关（`backend/cloud_gateway.py`）与 `DeviceLink` 集成
1. 新建 `backend/cloud_gateway.py`，实现 `CloudDeviceGateway`：
   - 构造参数：`registry`, `host="0.0.0.0"`, `port=9000`, `ack_timeout=1.5`, `on_telemetry=None`, `on_ack=None`, `on_status_change=None`, `logger=None`, `clock=time.time`。
   - `start()` 绑定 TCP 监听端口（支持 `port=0` 供单元测试获取 `bound_port`），后台线程 accept 新连接。
   - 新连接进入握手（3.0s socket 超时）：读取第一行（限长 180 字节，过滤非法控制字符），解析 `AUTH:<device_id>:<token>\n`：
     - 格式不合法回复 `AUTH_ERR:BAD_FORMAT\n` 并关闭；
     - `registry.verify_token` 不通过回复 `AUTH_ERR:UNAUTHORIZED\n` 并关闭；
     - 认证通过回复 `AUTH_OK:<device_id>\n`，开启 TCP keepalive（若平台支持），若该 `device_id` 已有旧连接则安全顶掉并唤醒旧连接上阻塞的 `PendingAck`。
   - 每个在线设备维护独立会话状态：最新遥测 `telemetry`、`last_seen_at`、`last_ack`、写锁、异步/同步按 `seq` 校验 `ACK:<seq>:OK` / `PONG` / `ERR` 的 `_exchange` 逻辑、以及后台心跳探测线程（周期发 `CMD:<seq>:PING\n` 保持连接活性并在失联时快速清理离线状态）。
   - 提供接口：`is_online(device_id)`、`connected_device_ids()`、`send_command(device_id, frame)`、`disconnect_device(device_id)`、`device_runtime(device_id)`、`close()`。
2. 升级 `backend/device_link.py`：
   - `ACK_TIMEOUT` 支持通过构造函数参数 `ack_timeout` 或环境变量 `SMARTLAMP_ACK_TIMEOUT` 配置（默认仍为 `0.30`，不影响原测试）。
   - 支持挂载可选的 `cloud_gateway` 与 `active_device_id` 回调/属性：
     - 发送命令优先级：**当前活动设备已在线的 `cloud` 通道** → `esp32`（局域网主动 TCP）→ `serial`（USB 串口）→ `demo`。
     - `snapshot()` 在 `cloud` 在线时返回 `active_transport="cloud"`、`esp32_connected=True`、`demo_mode=False`；并始终附带 `cloud_gateway_enabled`、`cloud_tcp_port`、`cloud_connected_devices`。
   - 原有局域网 TCP 主动连接、熔断窗口、USB 串口与异步 `coalesce_key` 队列行为 **100% 保持兼容**。

### 任务 3：ESP32 双模透传网关固件（`firmware/esp32_micropython/`）
1. 修改 `firmware/esp32_micropython/config.example.py` 与 `firmware/esp32_micropython/README.md`，新增：
   - `CLOUD_HOST = ""`
   - `CLOUD_PORT = 9000`
   - `DEVICE_ID = "lamp-main"`
   - `DEVICE_TOKEN = ""`
2. 修改 `firmware/esp32_micropython/main.py`：
   - 保持现有局域网被动监听逻辑（当 `CLOUD_HOST` 为空时行为与原版完全一致）。
   - 当 `CLOUD_HOST` 非空时，启用**云端主动拨号模式**：
     - Wi-Fi 连上后每 `RECONNECT_MS`（5000ms）尝试 `socket.getaddrinfo(CLOUD_HOST, CLOUD_PORT)` 并建立 TCP 连接；
     - 连上后以短超时发送 `AUTH:<DEVICE_ID>:<DEVICE_TOKEN>\n`，读取响应行确认以 `AUTH_OK:` 开头；失败则打印错误日志、关闭 socket 等待下次重连；
     - 认证成功后切非阻塞进入原有 `Lines` 双向透传循环（公网模式下 `client.sendall` 超时放宽至 `0.5` 秒）；
     - 严禁把 `AUTH:` / `AUTH_OK:` / `AUTH_ERR:` 透传给 STM32 UART！

### 任务 4：后端状态中枢、鉴权、客户端手势/抓拍与 3D 静态托管（`app.py`、`backend/state.py`、`backend/api.py`）
1. 在 `app.py` 中：
   - 组装 `DeviceRegistry`；仅当环境变量 `SMARTLAMP_CLOUD_TCP_PORT`（正整数）或 `create_app(..., cloud_tcp_port=...)` 指定时启用 `CloudDeviceGateway`（默认不启监听，不干扰现有单测）。
   - 按 `SMARTLAMP_ACCESS_PASSWORD` 环境变量支持可选认证（未设时免登）。
   - `main()` 支持通过 `SMARTLAMP_HOST`（默认 `127.0.0.1`）与 `SMARTLAMP_PORT`（默认 `5000`）配置绑定地址；确保 `app.py` 仍精简整洁（≤ 320 行，复杂逻辑下沉到 `backend/`）。
2. 在 `backend/state.py` 中：
   - 维护 `active_device_id`（默认 `"lamp-main"`）与多设备运行时视图；切换活动设备时更新快照并同步对应在线设备的遥测（离线设备自动回退仿真或保留最后已知遥测）。
   - `get_snapshot()` 增量补充 `active_device_id`、`devices`、`server_mode`、`auth_required` 字段，保持全部原有字段结构不变。
3. 在 `backend/api.py` 中实现 `docs/V2.5_云端多设备与G_HUB架构冻结.md` 第三、四、五、六节的全部路由：
   - 鉴权：`GET /api/auth/status`、`POST /api/auth/login`、`POST /api/auth/logout` 及 `before_request` 拦截（支持 Cookie session 与 `X-SmartLamp-Password` 请求头）。
   - 多设备：`GET /api/devices`、`POST /api/devices`、`PATCH /api/devices/<device_id>`、`DELETE /api/devices/<device_id>`、`POST /api/devices/<device_id>/select`、`POST /api/devices/<device_id>/token/rotate`。
   - 视觉与抓拍：`POST /api/vision/client_gesture`；增强 `POST /api/snapshot` 支持可选 `image_base64`（严格限制 ≤ 2MB 且 `cv2.imdecode` 校验为有效图像）。
   - 3D 静态托管：`GET /3d`、`/3d/`、`/3d/<path:filename>`、`/3d/stl/<filename>`（仅 `.stl`）、`/3d/models/<filename>`（仅 `.glb/.gltf/.obj/.stl`），使用 `send_from_directory` 杜绝路径穿越。

### 任务 5：阿里云 Ubuntu 24.04 生产部署套件
1. 新建 `wsgi.py`：创建 `app = create_app(enable_camera=False)` 并调用 `app.extensions["smartlamp"]["hub"].start()`（加模块级幂等保护，确保 `gunicorn -w 1 --threads 16 wsgi:app` 启动时后台心跳、云端 TCP 网关与仿真线程正常拉起）。
2. 新建 `requirements-server.txt`：`flask`、`gunicorn`、`opencv-python-headless`、`numpy`、`pyserial`。
3. 新建 `deploy/ubuntu24/` 目录与文件：
   - `smartlamp.service`：systemd 服务文件（单进程多线程 `gunicorn -w 1 --threads 16 -b 127.0.0.1:5000 wsgi:app`，通过 `EnvironmentFile=/etc/smartlamp/smartlamp.env` 注入 `SMARTLAMP_CLOUD_TCP_PORT=9000`、`SMARTLAMP_ACK_TIMEOUT=1.5`、`SMARTLAMP_DISABLE_CAMERA=1`、`SMARTLAMP_ACCESS_PASSWORD`、`SMARTLAMP_SECRET_KEY`、`SMARTLAMP_PUBLIC_HOST`）。
   - `nginx-smartlamp.conf`：适配公网 IP 访问，`client_max_body_size 5m`，对 `/api/stream` 单独设置 `proxy_buffering off; proxy_cache off; proxy_read_timeout 3600s; chunked_transfer_encoding off;`。
   - `install.sh`：Ubuntu 24.04 一键部署脚本（安装 python3-venv/nginx、创建虚拟环境安装 `requirements-server.txt`、自动生成强随机 `SMARTLAMP_SECRET_KEY` 与初始访问密码（若未存在 `/etc/smartlamp/smartlamp.env`）、配置 systemd 与 nginx 并自检 `/api/auth/status`）。
   - `DEPLOY_ALIYUN.md`：给零 Linux 基础用户的 5 步傻瓜式部署文档（明确写清阿里云 ECS 安全组需放行入方向 TCP `80` 和 `9000`，以及部署完如何把生成的 `config.py` 一次性烧进 ESP32）。

### 任务 6：严格单元测试与自检
1. 新增 `tests/test_cloud_hub.py`，覆盖：
   - `DeviceRegistry` 默认设备创建、增删改查、删除保护、脱敏检查、Token 轮换与 ESP32 `config.py` 片段生成；
   - `CloudDeviceGateway` 真实本地 loopback socket 测试：`AUTH` 成功/失败/超时踢出、顶掉旧连接、云端 `CMD:` 下发与 `ACK:<seq>:OK` 校验、上行 `TEL:` 实时更新到 `/api/state`、断线离线检测；
   - 鉴权流程：开启 `SMARTLAMP_ACCESS_PASSWORD` 后未登返回 401、错误密码 401、正确登录 Cookie 与 `X-SmartLamp-Password` 访问放行、登出失效；
   - `POST /api/vision/client_gesture` 防误触与动作触发；
   - `POST /api/snapshot` 上传合法 JPEG base64 落盘与非法/超大拒绝 400；
   - `/3d` 与 `/3d/stl/smartlamp_v2_pcb_compact_base_bottom.stl` 正常返回 200，路径穿越返回 400/404。
2. 更新 `scripts/check_project.py` 检查新增核心文件与语法编译。
3. 实跑验收命令并汇报真实结果：
   - `.venv\Scripts\python.exe -m pytest -v`（原有 50 项 + 全部新增单测 100% 全绿）
   - `.venv\Scripts\python.exe scripts/check_project.py`（退出码 0）
   - `git status --short`（确认未修改 `templates/`、`static/`、`hardware/`、`firmware/stm32f407_hal/`）
