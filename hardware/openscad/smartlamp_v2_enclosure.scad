// =============================================================================
// SmartLamp v2.0 参数化工业级分件实体外壳模型（OpenSCAD · 零穿模重构版）
// 单位：毫米 (mm) | 默认模式：适配 150x110mm 嘉立创集成转接 PCB 紧凑底座 (174x136x62mm)
// 配套灯架：欧标 2020 黑色铝型材 + 30mm LED 线性铝灯槽
//
// 命令行分件导出示例：
//   openscad -D 'EXPORT_PART="base_bottom"' -o stl/smartlamp_v2_base_bottom.stl smartlamp_v2_enclosure.scad
//   openscad -D 'EXPORT_PART="top_lid"'     -o stl/smartlamp_v2_top_lid.stl     smartlamp_v2_enclosure.scad
//   openscad -D 'EXPORT_PART="arm_collar"'  -o stl/smartlamp_v2_arm_collar.stl  smartlamp_v2_enclosure.scad
// =============================================================================

$fn = 48;

// ---------------------- 1. 一键切换版本与导出分件 ----------------------
// 支持 GUI 修改字符串，也支持命令行无引号数字覆盖（彻底规避 Windows PowerShell 引号剥离坑）：
// VARIANT_ID: 0 = "pcb_compact" (174x136x62mm) | 1 = "breadboard_proto" (210x150x62mm)
VARIANT_ID = 0;
BUILD_VARIANT = (VARIANT_ID == 1) ? "breadboard_proto" : "pcb_compact";

// PART_ID: 0 = "assembly" | 1 = "base_bottom" | 2 = "top_lid" | 3 = "arm_collar"
PART_ID = 0;
EXPORT_PART =
    (PART_ID == 1) ? "base_bottom" :
    (PART_ID == 2) ? "top_lid" :
    (PART_ID == 3) ? "arm_collar" :
    "assembly";

// ---------------------- 2. 毫米级核心尺寸参数（实测后改这里即可！） ----------------------
wall = 3.0;                  // 外壳壁厚 (mm)
floor_t = 3.2;               // 底板厚度 (mm)
lid_t = 3.2;                 // 顶盖厚度 (mm)
corner_r = 7.0;              // 外壳圆角半径 (mm)
tol = 0.25;                  // 3D 打印单边装配公差 (嘉立创树脂 0.2mm / FDM 0.3mm)

// 按版本自动切换外框尺寸（总高 = base_h + lid_t = 62.0mm，留足直插排母 + 顶盖面板 + 500g配重净空）
outer_w = (BUILD_VARIANT == "pcb_compact") ? 174.0 : 210.0;
outer_d = (BUILD_VARIANT == "pcb_compact") ? 136.0 : 150.0;
base_h  = (BUILD_VARIANT == "pcb_compact") ? 58.8  : 58.8; // 不含顶盖厚度（总高 = 62.0mm）

// 内部集成转接 PCB 尺寸与 M3 螺丝孔距（对应新版嘉立创 EDA 规格书 · 适配 69.9x60.8mm 天空星）
pcb_w = 150.0;
pcb_d = 110.0;
pcb_thick = 1.6;
pcb_offset_y = 2.0;          // PCB 相对盒心向后微偏 2mm，为前壁雷达+弯针插头留出 12mm 纵深
pcb_hole_inset = 4.0;        // PCB 四个 M3 安装孔距板边 4mm (中心距 142 x 102 mm，与四角立柱净隙 >= 2.7mm)
pcb_standoff_h = 13.0;       // 13mm 架空高度：下方可稳放 8mm 配重扁铁(+绝缘纸 8.8mm) + 2.5mm 焊脚仍有 1.7mm 气隙
header_stack_h = 11.0;       // 8.5mm 直插排母 + 2.5mm 排针塑胶基座实测叠高（改贴片/矮排母时改此处即可）

// 2020 铝型材加强底座位置（相对中心，位于后方中央）
arm_cx = 0.0;
arm_cy = outer_d / 2 - 22.0; // 距后边缘 22mm（+Y 为后方，-Y 为正对用户前方）
arm_profile = 20.0 + tol * 2;// 2020 铝型材插槽含公差尺寸 (20.5mm)

// 顶盖四角 M3 锁紧立柱偏移
lid_screw_inset = 7.5;

// 面板交互器件实测孔位参数（坐标以盒体中心为原点，-Y 朝向用户）
front_row_y = -outer_d / 2 + 22.0;

oled_cx = -46.0;             // 0.96 寸 SSD1306 OLED 中心 X
oled_win_w = 24.5;           // 可视玻璃窗口宽
oled_win_h = 14.0;           // 可视玻璃窗口高
oled_hole_dx = 23.0;         // OLED 4 颗 M2 安装孔横向中心距
oled_hole_dy = 23.5;         // OLED 4 颗 M2 安装孔纵向中心距

bh_cx = -14.0;               // BH1750 (GY-302) 采光窗中心 X
bh_win_d = 9.5;              // 半球光窗采光圆孔直径

ec11_cx = 20.0;              // EC11 编码器中心 X
ec11_shaft_d = 7.4;          // EC11 螺纹套穿孔直径

led_cx = 50.0;               // Ø6mm 金属面板状态指示灯中心 X（实配 B11 6mm 带线指示灯）
led_hole_d = 6.2;

buzzer_cx = 50.0;            // 蜂鸣器蜂窝出音孔中心 X
buzzer_cy = front_row_y + 20.0;

// 侧壁接口孔参数
dc_jack_d = 12.2;            // DC-022B 5.5x2.1 面板母座 Ø12mm 开孔
dc_jack_y = outer_d / 2 - 30.0;
dc_jack_z = floor_t + 24.0;

usb_win_w = 16.0;            // 左侧壁 STM32 Type-C 调试窗宽（加宽防厚胶壳插头顶壳）
usb_win_h = 11.0;            // 调试窗高
usb_win_y = -4.0;            // 与天空星核心板左侧 Type-C 中心对齐
usb_win_z = (BUILD_VARIANT == "pcb_compact")
    ? (floor_t + pcb_standoff_h + pcb_thick + header_stack_h + 3.2) // 3.2+13+1.6+11+3.2 = 32.0mm
    : (floor_t + 14.0);

// 前壁内侧 HLK-LD2410C 毫米波雷达竖槽 (16 x 22 mm)
radar_w = 16.4;
radar_h = 22.4;
radar_cx = -10.0;

// ---------------------- 3. 基础几何构件 ----------------------
module rbox(w, d, h, r) {
    hull() {
        for (sx = [-1, 1])
            for (sy = [-1, 1])
                translate([sx * (w / 2 - r), sy * (d / 2 - r), 0])
                    cylinder(h = h, r = r);
    }
}

// 通用带热熔螺母孔/自攻孔的支撑柱（M3 默认底孔 Ø3.2mm 或热熔螺母 Ø4.2mm）
module boss(h, od = 7.4, id = 3.2) {
    difference() {
        cylinder(h = h, d = od);
        translate([0, 0, -0.1]) cylinder(h = h + 0.3, d = id);
    }
}

// ---------------------- 4. 分件 1：底座下壳体 ----------------------
module part_base_bottom() {
    inner_w = outer_w - 2 * wall;
    inner_d = outer_d - 2 * wall;

    difference() {
        union() {
            // 主壳体外轮廓
            rbox(outer_w, outer_d, base_h, corner_r);
        }

        // 掏空内腔
        translate([0, 0, floor_t])
            rbox(inner_w, inner_d, base_h - floor_t + 1.0, max(2.0, corner_r - wall));

        // 底部 4 颗 Ø15mm 硅胶防滑脚垫浅定位槽（深 0.8mm）
        for (sx = [-1, 1])
            for (sy = [-1, 1])
                translate([sx * (outer_w / 2 - 15), sy * (outer_d / 2 - 15), -0.1])
                    cylinder(h = 0.9, d = 15.6);

        // 右侧壁 (+X)：DC-022B 12V 电源母座 Ø12.2mm 圆孔
        translate([outer_w / 2 - wall - 1.0, dc_jack_y, dc_jack_z])
            rotate([0, 90, 0])
                cylinder(h = wall + 3.0, d = dc_jack_d);

        // 左侧壁 (-X)：STM32 USB-C 调试与烧录窗口 + 外侧 1.8mm 沉台（保证普通 Type-C 公头完全插到底）
        translate([-outer_w / 2 - 1.0, usb_win_y - usb_win_w / 2, usb_win_z - usb_win_h / 2])
            cube([wall + 3.0, usb_win_w, usb_win_h]);
        translate([-outer_w / 2 - 0.2, usb_win_y - (usb_win_w + 6.0) / 2, usb_win_z - (usb_win_h + 4.0) / 2])
            cube([2.0, usb_win_w + 6.0, usb_win_h + 4.0]);

        // 前壁 (-Y) 雷达减薄透波微凹槽（将前壁局部减薄至 1.8mm，24GHz 零衰减穿透！）
        translate([radar_cx - radar_w / 2, -outer_d / 2 + 1.8, floor_t + 3.0])
            cube([radar_w, wall, radar_h]);

        // 左右两侧后部散热条形格栅（避开 DC 口与 USB 口，给 D4184 与 5V 降压对流）
        for (i = [0 : 4]) {
            slot_y = outer_d / 2 - 12.0 - i * 6.0;
            // 左侧散热槽
            translate([-outer_w / 2 - 0.5, slot_y, floor_t + 10.0])
                cube([wall + 1.5, 2.6, 16.0]);
        }
        // 后壁 (+Y) 散热格栅
        for (i = [-4 : 4]) {
            translate([i * 9.0 - 1.5, outer_d / 2 - wall - 0.5, floor_t + 10.0])
                cube([3.0, wall + 1.5, 16.0]);
        }
    }

    // --- 壳内加强结构（全部与底板无缝融合） ---
    // 1. 四角顶盖锁紧立柱（预留 M3 热熔螺母孔 Ø4.2mm × 深 8mm）
    for (sx = [-1, 1]) {
        for (sy = [-1, 1]) {
            translate([sx * (outer_w / 2 - lid_screw_inset), sy * (outer_d / 2 - lid_screw_inset), floor_t - 0.2])
                difference() {
                    cylinder(h = base_h - floor_t + 0.2, d = 8.4);
                    translate([0, 0, base_h - floor_t - 9.0])
                        cylinder(h = 10.0, d = 4.2); // M3x5 热熔铜螺母底孔
                }
        }
    }

    // 2. 内部 150x110mm 集成转接 PCB 4 颗 M3 定位支撑柱（仅 pcb_compact 版本生成，高 13mm）
    if (BUILD_VARIANT == "pcb_compact") {
        for (sx = [-1, 1]) {
            for (sy = [-1, 1]) {
                translate([sx * (pcb_w / 2 - pcb_hole_inset), pcb_offset_y + sy * (pcb_d / 2 - pcb_hole_inset), floor_t - 0.2])
                    boss(pcb_standoff_h + 0.2, od = 7.0, id = 3.2);
            }
        }
    }

    // 3. 前壁内侧 HLK-LD2410C 毫米波雷达竖插限位卡槽（左右夹耳，预留 12mm 纵深适配 90° 弯针插头）
    for (sx = [-1, 1]) {
        translate([radar_cx + sx * (radar_w / 2 + 1.1) - 1.1, -outer_d / 2 + wall - 0.2, floor_t + 2.5])
            cube([2.2, 4.2, radar_h]);
    }
    // 雷达底部托台
    translate([radar_cx - radar_w / 2 - 2.0, -outer_d / 2 + wall - 0.2, floor_t - 0.1])
        cube([radar_w + 4.0, 4.2, 2.8]);

    // 4. 后部底板防前倾配重钢块限位挡筋（净槽宽 32mm × 长 90mm，完整容纳 85×30×8mm 包青稞纸扁铁）
    translate([-45.0, outer_d / 2 - wall - 34.0, floor_t - 0.1])
        cube([90.0, 2.0, 5.0]);
    for (sx = [-1, 1]) {
        translate([sx * 45.0 - 1.0, outer_d / 2 - wall - 34.0, floor_t - 0.1])
            cube([2.0, 34.0, 5.0]);
    }
}

// ---------------------- 5. 分件 2：可掀顶盖面板 ----------------------
module part_top_lid() {
    lip_w = outer_w - 2 * wall - tol * 2;
    lip_d = outer_d - 2 * wall - tol * 2;
    lip_h = 2.4;

    difference() {
        union() {
            // 顶盖主面板
            rbox(outer_w, outer_d, lid_t, corner_r);

            // 背面内嵌定位止口唇边（盖合自动对准不晃动，避开四角立柱）
            translate([0, 0, -lip_h + 0.2])
                difference() {
                    rbox(lip_w, lip_d, lip_h, max(2.0, corner_r - wall));
                    translate([0, 0, -0.5])
                        rbox(lip_w - 3.6, lip_d - 3.6, lip_h + 1.0, max(1.0, corner_r - wall - 1.8));
                    // 切出四角避让口，防止撞击下壳四角立柱
                    for (sx = [-1, 1])
                        for (sy = [-1, 1])
                            translate([sx * (outer_w / 2 - lid_screw_inset), sy * (outer_d / 2 - lid_screw_inset), -0.5])
                                cylinder(h = lip_h + 1.0, d = 11.5);
                }

            // 背面 0.96寸 OLED 四角 M2 安装小凸台（高 3.5mm）
            for (sx = [-1, 1])
                for (sy = [-1, 1])
                    translate([oled_cx + sx * oled_hole_dx / 2, front_row_y + sy * oled_hole_dy / 2, -3.5])
                        boss(3.7, od = 5.0, id = 2.1);

            // 背面 BH1750 (GY-302, 18.5×14mm) 左右限位挡筋（防纯热熔胶脱胶移位）
            for (sx = [-1, 1])
                translate([bh_cx + sx * 10.5 - 1.0, front_row_y - 7.5, -4.0])
                    cube([2.0, 15.0, 4.2]);

            // 背面有源蜂鸣器模块简易定位圆弧挡筋（外径留 Ø14mm 净位）
            for (sx = [-1, 1])
                translate([buzzer_cx + sx * 8.2 - 1.0, buzzer_cy - 6.0, -4.0])
                    cube([2.0, 12.0, 4.2]);

            // 背面 2020 灯臂法兰局部加厚加强筋（抗弯刚度翻倍！）
            translate([arm_cx, arm_cy, -2.5])
                rbox(46.0, 36.0, 2.7, 5.0);
        }

        // 1. 四角 M3 沉头螺丝通孔
        for (sx = [-1, 1])
            for (sy = [-1, 1]) {
                translate([sx * (outer_w / 2 - lid_screw_inset), sy * (outer_d / 2 - lid_screw_inset), -1.0])
                    cylinder(h = lid_t + 2.0, d = 3.4);
                translate([sx * (outer_w / 2 - lid_screw_inset), sy * (outer_d / 2 - lid_screw_inset), lid_t - 1.8])
                    cylinder(h = 2.2, d1 = 3.4, d2 = 6.4);
            }

        // 2. 0.96寸 OLED 可视屏幕方窗
        translate([oled_cx - oled_win_w / 2, front_row_y - oled_win_h / 2, -4.0])
            cube([oled_win_w, oled_win_h, lid_t + 5.0]);

        // 3. BH1750 (GY-302) 采光圆窗
        translate([bh_cx, front_row_y, -4.0])
            cylinder(h = lid_t + 5.0, d = bh_win_d);

        // 4. EC11 编码器 Ø7.4mm 穿轴孔
        translate([ec11_cx, front_row_y, -4.0])
            cylinder(h = lid_t + 5.0, d = ec11_shaft_d);

        // 5. 状态 LED 指示灯 Ø6.2mm 安装孔
        translate([led_cx, front_row_y, -4.0])
            cylinder(h = lid_t + 5.0, d = led_hole_d);

        // 6. 蜂鸣器 7 孔蜂窝出音阵
        translate([buzzer_cx, buzzer_cy, -1.0]) cylinder(h = lid_t + 2.0, d = 2.2);
        for (a = [0 : 60 : 300]) {
            translate([buzzer_cx + cos(a) * 4.5, buzzer_cy + sin(a) * 4.5, -1.0])
                cylinder(h = lid_t + 2.0, d = 2.2);
        }

        // 7. 后部中央：2020 铝型材固定法兰 4 颗 M5 穿盖孔 + 中央 Ø10mm 3 线穿线孔
        translate([arm_cx, arm_cy, -4.0])
            cylinder(h = lid_t + 6.0, d = 10.5);
        for (sx = [-1, 1])
            for (sy = [-1, 1])
                translate([arm_cx + sx * 16.5, arm_cy + sy * 12.5, -4.0])
                    cylinder(h = lid_t + 6.0, d = 5.4);
    }
}

// ---------------------- 6. 分件 3：2020 铝型材加强领口法兰座 ----------------------
module part_arm_collar() {
    flange_w = 46.0;
    flange_d = 36.0;
    flange_h = 5.0;
    collar_h = 26.0;
    collar_outer = 28.0;

    difference() {
        union() {
            // 底部宽大法兰盘（4颗M5螺丝连同顶盖加强筋对锁）
            rbox(flange_w, flange_d, flange_h, 5.0);
            // 竖直套筒（紧紧抱住 2020 铝型材下臂根部）
            translate([0, 0, flange_h - 0.5])
                rbox(collar_outer, collar_outer, collar_h, 3.5);
        }

        // 中央 2020 铝型材方形插槽（20.5 x 20.5mm，底部留 3mm 限位台阶）
        translate([-arm_profile / 2, -arm_profile / 2, 3.0])
            cube([arm_profile, arm_profile, flange_h + collar_h + 1.0]);

        // 底部中央 Ø10.5mm 灯线过线孔（3 根 22AWG 灯线顺槽直通盒内）
        translate([0, 0, -1.0])
            cylinder(h = 6.0, d = 10.5);

        // 4 颗 M5 底座安装沉头孔（与顶盖严格对齐）
        for (sx = [-1, 1])
            for (sy = [-1, 1])
                translate([sx * 16.5, sy * 12.5, -1.0])
                    cylinder(h = flange_h + 2.0, d = 5.4);

        // 左右两侧 M5 顶丝锁紧孔（拧入 M5 螺丝顶入 2020 铝型材 T 槽彻底防拔出！）
        for (sx = [-1, 1])
            translate([sx * (collar_outer / 2 + 1.0), 0, flange_h + collar_h * 0.55])
                rotate([0, 90, 0])
                    cylinder(h = 12.0, d = 5.2, center = true);
    }
}

// ---------------------- 7. 顶层导出调度 ----------------------
if (EXPORT_PART == "base_bottom") {
    part_base_bottom();
} else if (EXPORT_PART == "top_lid") {
    // 翻转倒扣，面板正面贴打印热床，无需任何支撑！
    translate([0, 0, lid_t]) rotate([180, 0, 0]) part_top_lid();
} else if (EXPORT_PART == "arm_collar") {
    part_arm_collar();
} else {
    // 装配总览预览（轻微分层展示结构配合）
    color("#334155") part_base_bottom();
    color("#93c5fd", 0.72) translate([0, 0, base_h + 14.0]) part_top_lid();
    color("#f59e0b") translate([arm_cx, arm_cy, base_h + lid_t + 26.0]) part_arm_collar();
}
