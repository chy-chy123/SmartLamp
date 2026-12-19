# 给朱鸢兄｜SmartLamp 第一阶段跨端联调工单（2026-12-19）

**状态：后端已实测；朱鸢兄反馈前端首轮及 Edge 测试已完成（`01b4a9e`），待对齐补丁及双线联验。** 接续 [Gemini FE01–FE09 原工单](WORKORDER_GEMINI_FRONTEND_20261219.md)，不覆盖原工单。仅在负责人批准的独立前端工作树实施。后端基线 `05cb96e`，接口增量 A–F 已确认。演练仅用回环虚拟设备、合成图、拦截的推送。勿对生产环境发报警。

## FE02、FE05、FE07：目标与结果

- 继续 `POST /api/devices/<id>/select {}`，选灯按 Cookie 会话。等待返回且 `active_device_id` 匹配后启用控制。共享 Cookie 的标签页不等于独立会话。`/api/lamp`、`/api/alarm`、`/api/security`、`/api/vision/client_gesture` 和 `/api/snapshot` 在 JSON 带 `device_id`。与会话不一致返回 409，停止旧定时器、恢复只读，不自动重放。桌面代理须核实会话 Cookie 往返。
- `GET /api/state?v=2&device_id=<id>` 和 `GET /api/stream?v=2&device_id=<id>` 结构相同。SSE 绑定建立时目标；切灯时关闭旧流，清除待发手势、滑块防抖、轮询和迟到回调，确认选择后新开。旧客户端不带 v=2 不新增 quality。切换期间检查状态与响应 ID，不能仅靠页面标题判断。
- `quality.source` 为 `cloud/esp32/serial/demo/offline`，`fresh` 仅新鲜实机采样为真，`lux_valid` 为 true/false/null，`mcu_ack` 表示本连接收到过匹配回复，不代表本请求成功。首帧前、3 s 未收遥测或重连时未知值显示“—”，空历史不补点；`current_lux=0` 且有效是实测黑暗。有效的 TEL2 故障帧仍可 `fresh=true`，但 `lux_valid=false,current_lux=null`；屏蔽 Lux 曲线采样，明确提示传感器故障。旧 TEL 只能按协议解释，非物理校验。离线 `active_transport` 可为空，勿当成 Demo。
- 控制结果读取 `result.device_id`、`result.status`、`result.commands[]`（`seq,status`）。200 `confirmed` 代表匹配回执，不是灯光已稳定；200 `simulated` 只标演示。502 `rejected/partial`、503 `not_sent`、504 `unknown` 统一 `ok=false`，带 `error` 与 `state`。解析非 2xx JSON，在 `finally` 释放滑块锁，按目标校验后刷新。超时未知、部分执行不可自动重发。失败也可能已发出求助，区分蜂鸣器和通知。
- 验收：两个独立 Cookie 会话；A 待 ACK 时 B 选灯，B 零误写；同会话另一标签切灯，旧页请求 409；断连、仅心跳、首帧、真零、传感器故障、过期、重连轨迹，轮询与 SSE 一致。演示区走 `/api/sim/event`，不用真实手势接口代替。FE03/04 的 3D 联动只消费当前实测，不混入本地仿真。

## FE01、FE06、FE08：摄像头与 SOS

- `/api/vision/client_gesture` 保留旧结构，新端同时附 `source_id`（每次开镜头生成新的非空字符串，≤64 字符）和 `frame_id`（从 0 开始严格递增整数）。仅成功推理的新画面递增，禁止用动画 tick 或重复缓存结果充数。相机断流发 `camera_ready:false,gesture:null,active:false`，切换或停止丢弃迟到回调；短丢检容忍 0.15 s，新帧间隔超过 0.30 s 重新计时。继续修复 loadConfig 与真实识别阈值回读。
- 仅当本次响应实际有 `event_id` 时，将同一来源的触发帧立即 `POST /api/snapshot`，JSON 为 `{device_id,event_id,image_base64}`，同一 Cookie 会话、同一目标、图片≤2 MiB。不得轮询“最后一张”代替绑定。无 ID 的兼容上传是普通相册操作。触发只表示求助已提交，不能承诺硬件成功或外部通知送达。
- 后台从事件创建起最多等图 2 秒，超时发送无图消息；2 秒后至 120 秒内迟图只存档，不二次通知。事件只允许成功绑定一次，过期、重复、错会话或设备须提示失败。进程内上限 256 个事件；重启后需显示关联失效。冷却仍生效。不要依赖客户端时钟判断服务端是否采用了图片。
- 验收：摄像头最后一帧握拳后停 2.16 秒，新增有效握拳上报 0，报警 0；切换、推理错误、重连清零；连续 1.8 秒只触发一次。并发事件反序上传、断网、错误 ID、超时和冷却均不串图。FE09 与实物另验，不把 UI 通过当成结构放行。

交付浏览器请求时序、模拟设备接收计数、截图与失败场景；不记录令牌、口令或真人图片。后端证据及回滚见 [本轮交接](HANDOFF_PHASE1_20261219.md)。

## 冻结接口实采（回环设备，响应节选）

`GET /api/state` 的 JSON 和 SSE 的 `data:` **本身就是状态对象**，直接取 `quality`；控制响应才取 `state.quality`（带 `?v=2`）。首帧前顶层 `lamp` 是对象，8 个值均为 null，不是 `lamp:null`。完整 15 份样例在后端本机 `archive/temp/phase1_reliability_05cb96e_01/contract_samples.json`。序号、事件 ID、路径均为本次夹具数据，不能硬编码。临时图库随测试结束已清理。

**GET /api/state 和 /api/stream（SSE data），?v=2&device_id=lamp-main，HTTP 200，首帧前**

```json
{"active_device_id":"lamp-main","quality":{"source":"cloud","fresh":false,"lux_valid":null,"mcu_ack":false},"lamp":{"alarm_active":null,"brightness":null,"cct":null,"current_lux":null,"mode":null,"power":null,"presence":null,"target_lux":null}}
```

故障 TEL2 和正常零照度两组的 active_device_id、lamp、quality 均已逐项比对轮询及 SSE：两组都是 fresh=true、mcu_ack=true，前者 lux_valid=false、current_lux=null；后者 lux_valid=true、current_lux=0。

**控制响应**（下列按 HTTP 状态列出，state 仅展示设备归属，其余字段见完整样例）

| 接口 | HTTP | result.status | 对应 commands 的 seq:status |
|---|---:|---|---|
| /api/security | 200 | confirmed | 1:confirmed |
| /api/alarm | 502 | rejected | 2:rejected |
| /api/lamp | 502 | partial | 3:confirmed，4:rejected |
| /api/lamp | 504 | unknown | 5:unknown |
| /api/lamp | 503 | not_sent | 7:not_sent |
| /api/lamp（独立 Demo） | 200 | simulated | 1:simulated |

```json
{"ok":false,"error":"部分命令确认，详见逐帧结果","result":{"device_id":"lamp-main","status":"partial","commands":[{"seq":3,"status":"confirmed"},{"seq":4,"status":"rejected"}]},"state":{"active_device_id":"lamp-main"}}
```

**设备不符，POST /api/lamp，HTTP 409**（会话选中 lamp-main，请求指定 lamp-b）

```json
{"ok":false,"error":"device selection mismatch","state":{"active_device_id":"lamp-main"}}
```

**POST /api/vision/client_gesture，HTTP 200**。本次连续触发帧 `source_id="cam0"`、`frame_id=18`、`device_id="lamp-main"`。触发时 `triggered` 是手势字符串，不是布尔值。

```json
{"ok":true,"triggered":"fist_sos","gesture_progress":1.0,"action":"已提交求助，声光报警待确认","event_id":"ZwTSpGDfH2U423glrMLkSpZBMrDrWWQD"}
```

**POST /api/snapshot，HTTP 200**。同一会话提交上述 event_id、device_id 和触发帧 JPEG 的 image_base64。返回 url，不要求回显 event_id。已断言拦截的通知使用该 URL。

```json
{"ok":true,"url":"/static/snapshots/snap_20261219_204203_324064_28856281296668981.jpg"}
```
