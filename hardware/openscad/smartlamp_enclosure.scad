// SmartLamp parametric enclosure for OpenSCAD.
// Units are millimeters. Edit the parameters below after measuring real boards.

$fn = 48;

base_w = 170;
base_d = 115;
base_h = 34;
wall = 3;
lid_gap = 0.35;

f407_w = 92;
f407_d = 62;
esp32_w = 55;
esp32_d = 30;
power_w = 48;
power_d = 26;
mosfet_w = 36;
mosfet_d = 22;

arm_h = 185;
arm_w = 26;
arm_d = 20;
head_w = 142;
head_d = 58;
head_h = 24;
camera_w = 28;
camera_h = 28;
gps_w = 28;
gps_d = 28;

module rounded_box(size, r = 3) {
    // hull() joins corner cylinders into a printable rounded rectangle.
    hull() {
        for (x = [r, size[0] - r])
            for (y = [r, size[1] - r])
                translate([x, y, 0]) cylinder(h = size[2], r = r);
    }
}

module screw_post(x, y, h = base_h - 6) {
    // Post with a center hole for M3 screws or heat-set inserts.
    translate([x, y, 0])
    difference() {
        cylinder(h = h, r = 4.2);
        translate([0, 0, -0.5]) cylinder(h = h + 1, r = 1.6);
    }
}

module vent_row(x0, y0, count, length = 18) {
    // Thin slots improve heat release for the MOSFET and buck converter.
    for (i = [0 : count - 1])
        translate([x0 + i * 12, y0, -0.5])
            rounded_box([length, 3, base_h + 1], 1.3);
}

module board_mount(x, y, w, d, label = "board") {
    translate([x, y, 0]) {
        screw_post(0, 0);
        screw_post(w, 0);
        screw_post(0, d);
        screw_post(w, d);
        translate([w / 2 - 9, d / 2 - 3, base_h - 5])
            linear_extrude(1) text(label, size = 6, halign = "center");
    }
}

module base_shell() {
    difference() {
        rounded_box([base_w, base_d, base_h], 6);
        translate([wall, wall, wall])
            rounded_box([base_w - 2 * wall, base_d - 2 * wall, base_h], 4);

        // USB-C/DC jack/window side openings.
        translate([base_w - 1, 20, 12]) cube([4, 26, 12]);
        translate([-3, 22, 11]) cube([5, 36, 13]);

        // Cable exit to lamp arm.
        translate([base_w / 2 - 8, base_d - 2, 12]) cube([16, 5, 14]);

        vent_row(18, 6, 5);
        vent_row(92, 6, 4);
    }

    board_mount(18, 18, f407_w, f407_d, "F407");
    board_mount(116, 20, esp32_w, esp32_d, "ESP32");
    board_mount(112, 64, power_w, power_d, "5V");
    board_mount(32, 82, mosfet_w, mosfet_d, "MOS");
}

module base_lid() {
    translate([0, 0, base_h + 4])
    difference() {
        rounded_box([base_w, base_d, 4], 6);
        translate([base_w / 2 - 8, base_d - 2, -0.5]) cube([16, 5, 5]);
    }
}

module lamp_arm() {
    translate([base_w / 2 - arm_w / 2, base_d - arm_d / 2, base_h])
    difference() {
        rounded_box([arm_w, arm_d, arm_h], 4);
        translate([arm_w / 2 - 4, arm_d / 2 - 4, -1]) cube([8, 8, arm_h + 2]);
    }
}

module lamp_head() {
    translate([base_w / 2 - head_w / 2, base_d - head_d / 2, base_h + arm_h - 8])
    difference() {
        rounded_box([head_w, head_d, head_h], 5);
        translate([8, 8, 4]) rounded_box([head_w - 16, head_d - 16, head_h], 3);
        translate([12, head_d - 4, 5]) cube([head_w - 24, 5, 4]); // diffuser slot
        translate([head_w / 2 - 7, -1, 8]) cube([14, 5, 10]); // wire route
    }
}

module camera_gps_bracket() {
    translate([base_w / 2 + head_w / 2 - 38, base_d - head_d / 2 - 34, base_h + arm_h + 2])
    difference() {
        rounded_box([38, 26, 28], 3);
        translate([5, -1, 5]) cube([camera_w, 4, camera_h]);
        translate([7, 8, 18]) cube([gps_w, gps_d, 4]);
    }
}

module assembly() {
    base_shell();
    base_lid();
    lamp_arm();
    lamp_head();
    camera_gps_bracket();
}

assembly();
