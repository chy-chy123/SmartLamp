# SmartLamp 工作区结构与功能地图（WORKSPACE_MAP.md）

> **正式毕设题目**：《基于 STM32 的视觉手势交互与恒照度自适应护眼台灯系统设计》
> **用途**：用直白的中文帮赤鸢兄及所有协同 Agent 在 10 秒内看懂每个目录与文件的作用、状态和负责人。
> **维护规则**：每次新增、删除、归档或重构重要模块时，必须同步更新本文件。

---

## 当前项目状态速览（2026-12-25）

- **软件主线状态**：`SmartLamp v2.5` 全栈开发、第一阶段联调与 Phase 1.1 跨端六轮独立终审已全部通过并合入 `main`（详见 [Phase 1.1 前端终审报告](docs/history/REPORT_PHASE11_FRONTEND_20261219.md) 与 [Phase 1 联调报告](docs/history/REPORT_PHASE1_INTEGRATION_20261219.md)）。
- **目录整理状态（2026-12-25）**：
  - 根目录私有教务材料已统一收纳至 `local_docs/`（`.gitignore` 自动忽略，防误传）；
  - `docs/` 已分层为顶层 9 份现行核心文档 + [中文导航](docs/README.md) + `assets/`（概念图）+ `history/`（历史工单/报告）+ `legacy/`（v1.0 旧档）；
  - `archive/temp/` 已清理 48,973 个可再生缓存文件（释放 ~2.54 GB），完整保留全部复核单、日志、脚本与实测截图；
  - 所有核心业务代码目录（`app.py`、`backend/`、`templates/`、`static/`、`firmware/`、`hardware/`、`deploy/`、`desktop/`、`tests/`）保持原位不动，全量回归验证通过。
- **待实物硬件到货后推进**：STM32F407 交叉编译烧录、实板 BH1750 PID 现场整定、真实光学/手势实测与 PCB/外壳装机。

---

## 一、顶层目录总览（一眼看懂每个文件夹装什么）

```text
SmartLamp/
├── README.md                        # 项目总览、快速启动命令与常用文档入口
├── WORKSPACE_MAP.md                 # 本文件：全库目录结构与逐文件中文说明
├── AGENTS.md                        # 多 Agent 协同军规、分支分工与文件领地红线
├── app.py                           # 【程序主入口】Flask 工厂入口，本地直接运行 python app.py
├── wsgi.py                          # 【云端入口】Gunicorn 生产启动入口（阿里云服务器用）
├── requirements.txt                 # PC 本地运行与测试依赖清单
├── requirements-server.txt          # 阿里云无摄像头精简依赖清单
├── pytest.ini                       # 自动化测试配置
├── .gitignore / .gitattributes      # Git 忽略规则与换行符规范
│
├── backend/                         # 【后端核心】协议解析、PID 仿真、云端网关、设备链路、视觉与 API（14 个模块）
├── templates/                       # 【前端页面】G HUB 设备中心与三栏控制台主页面（index.html）
├── static/                          # 【前端资源】样式表、原生 ES6 脚本、离线 MediaPipe JS 引擎与抓拍目录
├── firmware/                        # 【下位机固件】STM32F407 HAL 库 C 语言主控固件 + ESP32 透传网关
├── hardware/                        # 【硬件结构】离线 3D 交互装机拆解页 + OpenSCAD 3D 打印外壳模型
├── desktop/                         # 【Windows 桌面端】127.0.0.1 本地安全代理桥源码与一键打包 .exe 脚本
├── dist/                            # 【桌面成品】已打包好的 Windows 独立客户端 SmartLampHub.exe
├── deploy/                          # 【云端部署】阿里云 Ubuntu 24.04 一键安装脚本、systemd 与 Nginx 配置
├── config/                          # 【配置模板】本地配置文件模板与环境变量说明（含本地运行期 json）
├── scripts/                         # 【工程工具】环境自检脚本 check_project.py 与虚拟台灯调试客户端
├── tests/                           # 【自动化测试】Python 全套单元测试 + STM32 主机侧 C99 单元测试
│
├── docs/                            # 【项目文档中心】先看 docs/README.md 中文总目录
│   ├── README.md                    # 文档中文索引（找文档先点这里）
│   ├── V2_*.md / V2.5_*.md / ...    # 顶层仅留 9 份现行核心文档
│   ├── assets/concept_images/       # 早期 7 张视觉概念图（可用于 PPT 参考）
│   ├── history/                     # 已完工的历史工单、交接单、终审报告与早期计划
│   └── legacy/                      # v1.0 早期旧文档与外围参考（仅供对比）
│
├── local_docs/                      # 【本地私有材料】开题报告/大创申报书/中期检查表（Git 自动忽略，绝不上传）
├── backups/                         # 【最近 2 次备份】结构性修改前的完整压缩包（严格限留 2 份）
└── archive/                         # 【长期归档区】更早的历史备份（backups/）+ 验收实证与旧产物（temp/）
```

> 本地开发运行目录（`.git/`、`.venv/`、`.pytest_cache/`、`__pycache__/`）均为工具自动维护，日常无需手动改动。

---

## 二、逐模块详细清单

### 1. 根目录核心文件

| 路径 | 中文说明 | 当前状态 | 负责角色 |
| :--- | :--- | :--- | :--- |
| `app.py` | Flask `create_app()` 应用工厂与服务总装入口 | **v2.5 已验收** | Codex (`backend`) |
| `wsgi.py` | Gunicorn 单进程多线程生产入口（启动后台心跳与云端 TCP 网关） | **v2.5 已验收** | Codex (`backend`) |
| `README.md` | 项目总览、Windows 快速启动、测试命令与常用文档导航 | **现行有效** | 朱鸢兄 |
| `WORKSPACE_MAP.md` | 本文件：全库中文目录地图与逐文件清单 | **现行有效** | 朱鸢兄主导 / 全员同步 |
| `AGENTS.md` | 多 Agent 协同工程军规与前后端领地划分 | **现行规范** | 朱鸢兄 |
| `requirements.txt` / `requirements-server.txt` | 本地开发/测试依赖清单与阿里云无摄像头精简依赖清单 | **现行有效** | Codex / DSH |
| `pytest.ini` | pytest 根路径与 `tests/` 发现配置 | **现行有效** | DSH / Codex |
| `.gitignore` / `.gitattributes` | 忽略规则（含 `local_docs/`、密钥、日志、备份与缓存）与换行符规范 | **现行规范** | 朱鸢兄 |

### 2. `docs/` 项目文档中心（日常只看顶层 9 份 + `docs/README.md`）

| 路径 | 中文说明 | 当前状态 |
| :--- | :--- | :--- |
| `docs/README.md` | **文档中文总索引**（按用途快速查找每份文档） | **推荐入口** |
| `docs/V2_系统架构与协议冻结.md` | 上下位机帧协议（`CMD:`/`ACK:`/`TEL:`）、手势状态机、PID/Gamma 公式与 Web API 冻结契约 | **唯一软件与协议基准** |
| `docs/V2.5_云端多设备与G_HUB架构冻结.md` | 阿里云反向 TCP 认证握手（`AUTH:`）、多设备注册表、密码鉴权与 G HUB 架构契约 | **唯一云端架构基准** |
| `docs/V2_硬件架构与完整BOM清单.md` | 12V 安全供电架构、立创·天空星 STM32F407 引脚冻结总表与完整 BOM | **唯一硬件与引脚基准** |
| `docs/V2_终极采购清单与可行性验算.md` | 2020 铝臂灯架方案、电学/发热/防翻倒验算、下单关键词与 4 步零烧板上电 SOP | **采购与上电实操手册** |
| `docs/V2_嘉立创EDA集成转接底板PCB设计规格书.md` | 150×110mm 双层直插转接底板设计全流程、封装跨距表与 18 组电气网络表 | **PCB 设计实操手册** |
| `docs/V2_项目总作战计划书与团队分工.md` | 项目落地总体计划、线下团队分工与核心学习路线 | **现行作战总纲** |
| `docs/TASK_BOARD.md` | 团队任务看板与历史标准工单记录 | **现行看板** |
| `docs/交付清单_文件设备连接.md` | 交付核对清单、STM32 引脚速查表与实机联调顺序 | **联调与交付指南** |
| `docs/演示脚本.md` | 8 分钟答辩演示顺序与评委高频问答准备 | **答辩演示指南** |
| `docs/assets/concept_images/` | 早期 7 张项目视觉与界面概念图（PNG，可用于答辩 PPT 选图） | 参考素材 |
| `docs/history/` | 已验收完工的历史工单（6 份 `WORKORDER_*`）、交接单（3 份 `HANDOFF_*`）、联调与终审报告（2 份 `REPORT_*`）及早期规划（`superpowers/`） | 过程审计归档 |
| `docs/legacy/` | v1.0 旧版 BOM、旧版接线图、v1.0 代码学习注释、早期 GPS 方案与申报优化稿 | 历史参考（已由 V2 替代） |

### 3. `local_docs/` 本地私有与教务材料区（Git 自动忽略）

| 路径 | 中文说明 | 当前状态 |
| :--- | :--- | :--- |
| `local_docs/README.md` | 目录说明（唯一纳入 Git 跟踪的文件） | 现行说明 |
| `local_docs/10 附件10-毕业设计(论文)开题报告.doc` | 毕业设计开题报告文档（本地私有） | Git 已自动忽略 |
| `local_docs/附件2：...申报书 (1).pdf` / `附件4...中期检查表.pdf` | 原始大创项目申报书与中期检查表（本地私有） | Git 已自动忽略 |

### 4. `templates/` 与 `static/` 前端页面与视觉资产（朱鸢兄领地）

| 路径 | 中文说明 | 当前状态 |
| :--- | :--- | :--- |
| `templates/index.html` | SmartLamp Hub v2.5 主页面（G HUB 多设备大厅 + 三栏控制台 + 增删改设备弹窗 + 密码解锁层） | **v2.5 Phase 1.1 已验收** |
| `static/css/smartlamp.css` | 零外部 CDN 依赖的深炭暖光样式表与 G HUB 交互样式 | **v2.5 Phase 1.1 已验收** |
| `static/js/smartlamp.js` | 控制台主逻辑：SSE 断线重连、滑块保护、目标设备绑定与网络恢复锁、DPR 曲线与 SOS 倒计时 | **v2.5 Phase 1.1 已验收** |
| `static/js/hub_cloud.js` | G HUB 设备中心逻辑：设备画廊、选灯导航、新增/重置令牌互斥闭环（方案 A+）与鉴权清理 | **v2.5 Phase 1.1 已验收** |
| `static/js/client_vision.js` | 本机摄像头多镜头选择 + 离线 MediaPipe Hands JS 21 点防误触手势引擎、独立会话隔离与触发帧抓拍 | **v2.5 Phase 1.1 已验收** |
| `static/vendor/mediapipe/` | 纯本地离线 `@mediapipe/hands` JS / WASM / TFLite 资产（11 个文件，零外网 CDN） | **v2.5 已验收** |
| `static/snapshots/` | 报警与手动抓拍截图输出目录（仅保留 `.gitkeep`，运行期写入） | 运行期目录 |

### 5. `backend/` 后端核心模块（Codex 领地）

| 路径 | 中文说明 | 当前状态 |
| :--- | :--- | :--- |
| `backend/__init__.py` | 包初始化文件 | 有效 |
| `backend/api.py` | 冻结 REST/SSE 路由、设备控制、参数校验与目标绑定检查 | **v2.5 Phase 1.1 已验收** |
| `backend/cloud_api.py` | 云端密码鉴权、多设备 CRUD、客户端手势上报、2MB 抓拍解码与 `/3d` 静态托管 | **v2.5 Phase 1.1 已验收** |
| `backend/cloud_gateway.py` | 阿里云反向 TCP 网关（`AUTH:` 3s 超时握手、防僵尸连接、多设备会话与心跳） | **v2.5 Phase 1.1 已验收** |
| `backend/device_registry.py` | 多设备注册表持久化（原子写盘、令牌脱敏与轮换、ESP32 `config.py` 片段生成） | **v2.5 Phase 1.1 已验收** |
| `backend/device_link.py` | 云端反向 TCP → ESP32 局域网 TCP → USB 串口 → Demo 四级链路与异步发令队列 | **v2.5 Phase 1.1 已验收** |
| `backend/protocol.py` | v2 `CMD:` 帧编码、序号管理与 `ACK:`/`ERR:`/`TEL:` 严格解析 | **v2.5 Phase 1.1 已验收** |
| `backend/pid_sim.py` | 可注入时钟的 200ms PID 闭环、物理照度仿真与双色温 Gamma PWM 计算 | **v2.5 Phase 1.1 已验收** |
| `backend/gesture_engine.py` | 服务端 21 点手势分类、防抖状态机与后台摄像头采集工作线程 | **v2.5 Phase 1.1 已验收** |
| `backend/gesture_sources.py` | 按会话与设备隔离前端/本地手势来源生命周期、序号校验与退役来源管理 | **Phase 1.1 新增已验收** |
| `backend/alarm_photos.py` | 客户端 SOS 事件与报警抓拍的原子化绑定及并发互斥保护 | **Phase 1 新增已验收** |
| `backend/security.py` | P1 安防布防、运动检测、Unicode 路径安全抓拍存储与通知冷却控制 | **v2.5 Phase 1.1 已验收** |
| `backend/state.py` | 线程安全全量状态快照、多设备会话切换、遥测/日志环形历史与 SSE 推送源 | **v2.5 Phase 1.1 已验收** |
| `backend/config_store.py` | 本地配置原子写盘、字段校验、密钥脱敏与 `SMARTLAMP_CONFIG_PATH` 环境变量支持 | **v2.5 Phase 1.1 已验收** |

### 6. `firmware/` 下位机嵌入式固件（Codex 领地）

| 路径 | 中文说明 | 当前状态 |
| :--- | :--- | :--- |
| `firmware/stm32f407_hal/CUBEMX_SETUP.md` | 立创·天空星 8MHz 时钟树与 CubeMX 外设配置分步指南 | 待实体板编译联调 |
| `firmware/stm32f407_hal/Core/App/` | **核心目标固件（C99 HAL 应用层）**：`app_main`、`lamp_pwm`、`bh1750`、`pid_lux`、`protocol`、`alarm_mgr`、`oled_ui`（共 14 个 `.c/.h`） | 主机 C99 实测全绿，待实板烧录 |
| `firmware/esp32_micropython/` | **Wi-Fi 透传网关**：`main.py`（双模云端反向 + 局域网 TCP:9000 原样透传）、`config.example.py`、`README.md` | 已验收，待实板联调 |
| `firmware/f407_micropython/` | v1.0 早期 STM32 MicroPython 原型（已由 `stm32f407_hal` 替代） | 历史原型保留 |
| `firmware/openmv/` | OpenMV 帧差入侵扩展节点示例脚本 | 预留扩展（暂不接入 P0） |

### 7. `hardware/`、`desktop/`、`deploy/`、`config/`、`scripts/` 硬件与运维工具

| 路径 | 中文说明 | 当前状态 |
| :--- | :--- | :--- |
| `hardware/3d_viewer/` | **离线 3D 交互装机与云端联动页**：`index.html`、`style.css`、`app.js`、`cad_entity_bridge.js`、`vendor/`（Three.js + OrbitControls + STLLoader）、`models/` | **v2.5 Phase 1.1 已验收** |
| `hardware/openscad/` | **3D 打印外壳模型**：参数化源码 `smartlamp_v2_enclosure.scad`、导出脚本 `export_stl.ps1`、说明文档与 3 件闭合 STL（`stl/*.stl`） | **v2.5 重构版** |
| `desktop/` | Windows 桌面客户端源码 `smartlamp_hub.py`（`127.0.0.1` 安全代理桥）、`build_exe.ps1`、`README.md` | **v2.5 已验收** |
| `dist/SmartLampHub.exe` | 已打包的 Windows 独立桌面端成品（Git 自动忽略，可随时用 `desktop/build_exe.ps1` 重打） | 本地可用成品 |
| `deploy/ubuntu24/` | 阿里云 Ubuntu 24.04 一键部署套件：`install.sh`、`smartlamp.service`、`nginx-smartlamp.conf`、`DEPLOY_ALIYUN.md` | **v2.5 已验收** |
| `config/` | 本地配置示例 `smartlamp_config.example.json`、`README.md` 及运行期本地配置（Git 忽略） | 有效 |
| `scripts/check_project.py` | 工程一键自检：校验必选文档/代码存在性、Python 语法编译与串口枚举 | **v2.5 已更新** |
| `scripts/virtual_lamp_client.py` | 虚拟实体台灯 TCP 客户端：无硬件时主动连接云端 TCP:9000 模拟全链路 `AUTH/CMD/ACK/TEL` | **v2.5 已验收** |

### 8. `tests/` 自动化测试套件

| 路径 | 中文说明 | 当前状态 |
| :--- | :--- | :--- |
| `tests/test_protocol.py`、`tests/test_device_protocol.py`、`tests/test_serial_config.py` | v2 协议编解码、TCP:9000 长连接/熔断、串口 `seq` 应答与异步发令队列测试 | 全绿 |
| `tests/test_pid_sim.py`、`tests/test_control_parity.py` | PID 死区收敛、双色温 Gamma 分配与上下位机控制一致性测试 | 全绿 |
| `tests/test_gesture_engine.py`、`tests/test_vision_reliability.py` | 21 点手势分类、防误触保持阈值、捏合限频与视觉可靠性测试 | 全绿 |
| `tests/test_api_and_config.py`、`tests/test_cloud_hub.py`、`tests/test_desktop_bridge.py`、`tests/test_esp32_bridge.py` | REST/SSE 契约、多设备鉴权、桌面代理安全边界与 ESP32 透传边界测试 | 全绿 |
| `tests/test_reliability.py`、`tests/test_phase11.py` | Phase 1 可靠性加固（会话隔离、SOS 抓拍原子绑定）与 Phase 1.1 目标绑定/手势来源隔离测试 | 全绿 |
| `tests/test_f407_core.c`、`tests/hal/`（`stm32f4xx_hal.h`、`test_app.c`、`trajectory.c`） | STM32F407 主机侧 C99 单元测试、故障注入与数字轨迹对照（仅用于 PC 测试，禁止上板） | C99 编译实测全绿 |
| `tests/__init__.py`、`tests/_smartlamp_test_path.py` | 测试包标识与本地 Python 路径引导 | 有效 |

### 9. `backups/` 与 `archive/` 备份与长期归档区（双留存机制）

| 路径 | 中文说明 | 当前状态 |
| :--- | :--- | :--- |
| `backups/SmartLamp_before_structure_cleanup_c898692_20261225.zip` | 2026-12-25 目录结构整理前基线 `main@c898692` 完整跟踪文件备份（SHA256 `E8299B74...`，最新第 1 份） | **保留（限额 2 份内）** |
| `backups/SmartLamp_before_phase11_merge_50c17e0_20261220.zip` | 2026-12-20 Phase 1.1 合入 `main` 前基线 `main@50c17e0` 完整备份（SHA256 `4F8100F6...`，最新第 2 份） | **保留（限额 2 份内）** |
| `archive/backups/` | 超出 2 份上限的 20 份历史里程碑压缩备份（含已轮转的 `SmartLamp_before_phase11_rework5_22daf1d0_20261220.zip`）与说明文档 | 长期归档（Git 忽略 zip） |
| `archive/temp/` | 各阶段验收复核单、日志、门禁脚本、实测截图及旧日志/旧测试抓拍（已清除可再生缓存，现约 60 MB，完整保留核心证据） | 长期实证（Git 忽略） |
