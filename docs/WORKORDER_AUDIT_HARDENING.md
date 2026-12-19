# 工单：SmartLamp v2.5 发审前后端 / 桌面代理 / 云端网关 / 部署 / 固件全链路加固（派发给 Codex）

> **工作区根目录绝对路径**：`D:\项目\SmartLamp`
> **项目阶段声明**：**未发布原型开发阶段（发审前终极加固封板）**。所有数据结构、接口路由与协议字段严格遵循冻结文档，**严禁私自改接口 Schema、严禁私写向后兼容层遮丑、严禁静默吞异常（`except Exception: pass`）**。
> **只读真源基准**：
> - `D:\项目\SmartLamp\AGENTS.md`
> - `D:\项目\SmartLamp\docs\V2_系统架构与协议冻结.md`
> - `D:\项目\SmartLamp\docs\V2.5_云端多设备与G_HUB架构冻结.md`
> - `D:\项目\SmartLamp\docs\V2_硬件架构与完整BOM清单.md`
>
> **可写领地（仅允许修改以下后端/部署/桌面/固件/测试文件）**：
> `app.py`、`wsgi.py`、`backend/*.py`、`desktop/smartlamp_hub.py`、`deploy/ubuntu24/*`、`firmware/esp32_micropython/main.py`、`firmware/stm32f407_hal/Core/App/app_main.c`、`firmware/stm32f407_hal/CUBEMX_SETUP.md`、`tests/*.py`
>
> **禁区（严禁触碰！）**：`templates/`、`static/`、`hardware/`、`docs/V2_*.md`、`README.md`、`WORKSPACE_MAP.md`（均已由朱鸢兄完成修复与对齐）。

---

## 一、P0 级强制修复项（全部必须清零并附单元测试）

### 1. `backend/pid_sim.py` + `backend/state.py`：消除 `PidSimulator.tick()` 在线转离线无上限追步死锁
- **缺陷**：`backend/pid_sim.py:30-38` 的 `while now + 1e-9 >= self._next_tick:` 无最大步数保护；设备在线运行数小时/数天后瞬断切回 `demo_mode`，持 `hub._lock` 调用 `tick(now)` 会同步执行数十万次迭代卡死全站。
- **修改规格**：
  1. `PidSimulator.tick(self, now: float | None = None, *, max_steps: int = 50) -> int`：最多连续追步 `max_steps` 次；若循环结束后仍满足 `now + 1e-9 >= self._next_tick`，直接将 `self._next_tick = now + PERIOD_SECONDS` 追平，不无限追赶。
  2. 新增 `PidSimulator.sync_clock(self, now: float | None = None) -> None`（将 `self._next_tick = current + PERIOD_SECONDS`），在 `backend/state.py` 检测到从在线态切回 `demo_mode` 时调用同步时钟基线。
- **回归测试**：新增单元测试模拟时钟跳跃 `86400.0` 秒后调用 `tick()`，断言返回步数 `<= 50` 且耗时 `< 0.1s`、后续正常 200ms 节拍仍精确收敛。

### 2. `backend/api.py` + `deploy/ubuntu24/nginx-smartlamp.conf`：限制 `/api/stream` SSE 并发配额与响应停机退出
- **缺陷**：Gunicorn 生产配置为 `-w 1 --threads 16`，`api_stream()` 内部 `while True: time.sleep(0.25)` 既无并发连接上限（16 个标签页即可打死全站），也不检测 `hub._stop.is_set()`（重启服务卡到强杀超时）。
- **修改规格**：
  1. 在 `backend/api.py` 为 `/api/stream` 增加线程安全的活跃 SSE 计数器，上限默认 `max_sse_clients = 8`（允许通过 `SMARTLAMP_MAX_SSE_CLIENTS` 覆盖）；超限时立即返回 `429` JSON `{"ok": false, "error": "SSE 连接数已达上限，请降级轮询"}`（前端会自动切轮询降级）；在 `try ... finally` 中确保断连必减计数。
  2. `events()` 循环改为基于 `hub._stop.wait(0.25)`，当 `hub._stop.is_set()` 时立刻退出生成器，保证 Gunicorn 优雅重启。
  3. 在 `deploy/ubuntu24/nginx-smartlamp.conf`：
     - `location = /api/stream` 移除无必要的 `chunked_transfer_encoding off;`（保留 `proxy_buffering off; proxy_cache off; proxy_http_version 1.1; proxy_read_timeout 3600s;`），并在配置顶部注释/示例补充 `limit_conn_zone` 限制单 IP 并发连接；
     - `location /` 补全 `proxy_set_header X-Real-IP $remote_addr;`、`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`、`proxy_set_header X-Forwarded-Proto $scheme;`。
- **回归测试**：测试当活跃 SSE 达到上限时新请求返回 `429`，原有流关闭后配额正确释放可再次连接。

### 3. `desktop/smartlamp_hub.py`：彻底修补本地端口 CSRF 窃密、HTTP/1.1 响应挂起、XSS 与输入校验
- **缺陷**：
  1. `POST /_desktop/save` 监听固定端口 `18520` 且无 `Origin` / CSRF 校验，恶意网页可跨域篡改 `server_url` 并经自动附加的 `X-SmartLamp-Password` 窃取密码；
  2. 声明 `HTTP/1.1` 但剔除上游 `Transfer-Encoding` 后未补 `Content-Length` 或 `Connection: close`，导致分块响应挂起；
  3. 502 页面直接拼入未转义的 `target_base` / `exc`，设置页仅替换双引号未用 `html.escape`；非法 JSON 引发 500；未拦截指向自身回环端口的自环请求；L41-42、L139-140 静默吞异常。
- **修改规格**：
  1. 启动时生成内存随机一次性 `csrf_token = secrets.token_urlsafe(24)`，渲染 `/_desktop/setup` 页面时注入隐藏字段/JS 变量；`POST /_desktop/save` 必须同时满足：① `Host` 严格为 `127.0.0.1:<port>` 或 `localhost:<port>`；② 若携带 `Origin`，必须精确等于 `http://127.0.0.1:<port>` 或 `http://localhost:<port>`；③ 提交的 `csrf_token` 通过 `hmac.compare_digest` 校验；不满足返回 `403`。
  2. 当 `server_url` 的 `(scheme, hostname, port)` 发生变化且本次未显式提交新 `access_password` 时，强制清空旧 `access_password`（彻底杜绝换域窃密！）。
  3. 校验 `server_url` 合法性：`parsed.scheme in {"http", "https"}`、`parsed.hostname` 非空、严禁指向本地当前监听端口（防止自环递归）；`json.loads` 失败返回 `400` JSON。
  4. `_proxy()` 对非 SSE 响应若上游未提供 `Content-Length`，则显式补发 `Connection: close`（或读取完整 body 后补发精确 `Content-Length`）；对 `text/event-stream` 流使用 `resp.read1(512)` 避免缓冲延迟。
  5. 所有动态文本写入 HTML 一律使用 `html.escape(..., quote=True)`；配置读取/解析异常显式向 `sys.stderr` 打印警告日志，禁止空 `pass`。
- **回归测试**：新增测试覆盖 `/_desktop/save` 拒绝跨站 `Origin` / 错误 `csrf_token`（403）、拒绝非法 URL/自环 URL（400）、更换 host 清空旧密码、502 页面 HTML 转义无 XSS。

### 4. `backend/cloud_gateway.py`：加固公网 TCP:9000 连接上限、锁外网络写、兼容 `\r\n` 与严格 ACK/ERR 校验
- **缺陷**：`_accept()` 无最大并发连接数上限；`_serve()` 持 `self._lock` 执行 `sock.sendall`；`_authenticate()` 将 `\r` 判为非法拒收 `AUTH:id:token\r\n`；`_line()` 对 `ACK`/`ERR` 缺少状态白名单和 `ERR` 告警日志。
- **修改规格**：
  1. 构造函数增加 `max_connections: int = 64`，在 `_accept()` 中统计当前活跃连接数，超限时立刻记录告警日志并关闭新 socket，禁止无限开线程。
  2. 将 `_serve()` 中的 `sock.sendall(b"AUTH_OK\n")` / `AUTH_ERR` 等全部网络 I/O 移出 `with self._lock:`，仅在锁内更新/替换字典并取出旧连接，旧连接关闭同样移到锁外执行。
  3. `_authenticate()` 允许行尾 `\r`（在正则校验前执行 `.rstrip(b"\r")`），确保 `AUTH:id:token\r\n` 正常通过。
  4. `_line()` 对齐 `DeviceLink` 校验规则：`ACK` 状态仅接受 `{"OK", "PONG"}`，`ERR` 仅接受 `{"BAD_FORMAT", "OUT_OF_RANGE"}` 并记录 `WARN` 日志。
- **回归测试**：测试 `AUTH:<id>:<token>\r\n` 成功认证；测试超过 `max_connections` 的新连接被拒绝。

### 5. `firmware/esp32_micropython/main.py`：修复非阻塞 `socket.recv()` 返回 `None` 误判断线 & 读取 `F407_BAUDRATE`
- **缺陷**：L134-142 `if not data:` 会将 MicroPython 非阻塞 `recv()` 返回的“暂无数据 `None`”误判为“对端已断开 `b""`”，导致握手后立即断连死循环；L84 硬编码 `baudrate=115200` 忽略 `config.F407_BAUDRATE`。
- **修改规格**：
  1. 严格区分 `if data is None: pass` 与 `elif data == b"": close_socket(client); client = None`（服务端局域网 accept 客户端分支若有相同逻辑一并修复）。
  2. UART 初始化改为 `baudrate=getattr(config, "F407_BAUDRATE", 115200)`。

---

## 二、P1 / P2 级同步修复项

1. **消除 `app.py` / `wsgi.py` 双次 `create_app()` 实例化**（`app.py:279`、`wsgi.py:2-5`）：
   - 移除 `app.py` 模块顶层无条件执行的 `app = create_app()`，仅在 `main()` 中创建运行（确保 `from app import create_app` 零副作用、不创建多余线程池、不在测试 import 时写盘 `smartlamp_devices.json`）。
2. **Server酱 Token 校验防 URL 路径注入 + `/api/alarm` 异步推送**（`backend/config_store.py:154-155`、`backend/security.py:130-131`、`backend/api.py:103`）：
   - 对非空 `pushplus_token` / `serverchan_key` 校验字符集 `^[A-Za-z0-9_-]{4,128}$`，非法返回 `400`；
   - `POST /api/alarm` 对齐 V2 冻结契约改为异步投递外部通知（保持冷却判断同步与既有单测字段兼容）。
3. **高频 `POST /api/vision/client_gesture` 改读内存态免同步读盘**（`app.py:262`）：
   - 改为从 `hub` 内存快照读取 `interaction_mode`，不再每次请求读盘解析 `smartlamp_config.json`。
4. **启用密码保护后把 `/video_feed` 纳入鉴权拦截**（`backend/cloud_api.py:47-51`）：
   - `protect_api()` 同时拦截 `request.path == "/video_feed"`，未登录返回 `401`。
5. **其他 P2 顺手清理**：
   - `backend/api.py:152-179`：`/api/config` 修改 `interaction_mode` 时与 `/api/vision/config` 保持一致，同步联动灯光 `AUTO` / `MANUAL` 模式；
   - `backend/cloud_api.py:74-75`：`device_view()` 使用 `next(..., None)`，并发删除瞬间返回 `404` 而非 `500`；
   - `backend/gesture_engine.py:378`：替换弃用的 `logger.warn` 为标准 `logging.log(...)`；
   - `backend/state.py:223`：在线态 `POST /api/security` 更新 `armed` 后设置短保护窗口（如 1.5s）防止旧 `TEL:` 瞬态回弹覆盖前端按钮；
   - `firmware/stm32f407_hal/Core/App/app_main.c:84`：`tx()` 回复 `ACK:<seq>:PONG` 时不调用 `mark_dirty()` 触发冗余 `TEL:`；
   - `firmware/stm32f407_hal/CUBEMX_SETUP.md`：顺手将 `PB0` 说明对齐为 `GPIO_Input (Pull-Up)`（固件轮询读取）并标注 I2C1 先测并联阻值再决定是否外挂上拉、`<10ms` ACK 为 I2C 正常工况指标。

---

## 三、验收命令（交付时必须贴出真实输出）

```powershell
.\.venv\Scripts\python.exe scripts/check_project.py
$env:SMARTLAMP_DISABLE_CAMERA = "1"
.\.venv\Scripts\python.exe -m pytest -v
```
要求：全部原有 + 新增回归测试 **100% 全绿**，`git diff --stat` 严禁包含任何前端或文档禁区文件。
