# SmartLamp v2.0 参数化实体外壳模型（OpenSCAD 分件可打印版）

本目录已彻底重构并淘汰 v1.0 穿模合体旧草稿，现为**面向真实制造的分件参数化模型**，专为 **欧标 2020 黑色铝型材灯架 + 嘉立创集成转接底板 PCB** 设计。

## 一、支持一键切换两种外壳规格

在 [smartlamp_v2_enclosure.scad](smartlamp_v2_enclosure.scad) 顶部修改 `BUILD_VARIANT`：
- `BUILD_VARIANT = "pcb_compact"`（**默认，零穿模紧凑版**）：外径 **`174 × 136 × 62 mm`**，完整容纳 `150 × 110 mm` 嘉立创底层集成转接 PCB（含 `69.9×60.8mm` 天空星双排母叠高、13mm 架空配重槽与 12mm 前壁雷达纵深）！
- `BUILD_VARIANT = "breadboard_proto"`（首版散装过渡版）：外径 **`210 × 150 × 62 mm`**，适配杜邦线 + 170 孔迷你分线面包板（已自动隐藏 PCB 定位支撑柱）。

## 二、三个独立可打印分件（零支撑 / 零穿模）

| 分件名 (`EXPORT_PART`) | 导出的 STL 文件 | 核心机械特征 |
| :--- | :--- | :--- |
| `base_bottom` | `stl/smartlamp_v2_pcb_compact_base_bottom.stl` | 圆角下壳体 + 底部 4 个硅胶脚垫定位槽 + 4 颗 M3 热熔螺母角柱 + 4 颗 150×110mm PCB 13mm 架空支撑柱 + 前壁局部减薄 1.8mm 的 LD2410C 雷达竖插卡槽 + 左 USB-C 参数化高窗及外沉台 + 右 Ø12.2mm DC 口 + 后部 32mm 宽 500g 配重槽 + 散热格栅 |
| `top_lid` | `stl/smartlamp_v2_pcb_compact_top_lid.stl` | 已自动翻转正面贴床免支撑打印！含内嵌止口唇边 + 四角 M3 沉头孔 + OLED 视窗与背面 4×M2 螺柱 + BH1750 采光圆窗及限位挡筋 + EC11 Ø7.4mm 穿孔 + Ø6.2mm 金属状态指示灯孔 + 7 孔蜂窝蜂鸣声孔及挡筋 + 后部 2020 法兰加强筋与过线孔 |
| `arm_collar` | `stl/smartlamp_v2_pcb_compact_arm_collar.stl` | 2020 铝型材高强度领口法兰座：4 颗 **M5×20** 螺丝与顶盖对锁 + 左右两侧 M5 顶丝死锁 2020 下臂防晃防拔出 |

## 三、一键导出 STL（直接发嘉立创 3D 打印）

```powershell
powershell -ExecutionPolicy Bypass -File hardware\openscad\export_stl.ps1
```

## 四、嘉立创 3D 打印与后处理建议
- **推荐材料**：**黑色/深灰光敏树脂（LEDO 6060 / 9000R）** 或 **黑色尼龙 PA12**（耐温耐弯刚度极佳，一套 3 件总计约 ¥28~38，可直接开电子普票！）。
- **螺母嵌件**：下壳四角立柱预留 `Ø4.2mm` 底孔，用电烙铁轻压埋入 4 颗 **`M3 × 5 × 4.5mm` 滚花热熔铜螺母**，即可实现百次拧拆不滑丝。
- **打印前必做**：等嘉立创 PCB 与实物模块到手后，用游标卡尺复核 PCB 外框与 OLED 孔距，微调 `.scad` 顶部参数后再重新运行 `export_stl.ps1` 下单打印！
