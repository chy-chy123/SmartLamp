# OpenSCAD 外壳模型

`smartlamp_enclosure.scad` 是第一版真实智能台灯外壳的参数化模型，包含：

- 底座电控仓：F407、ESP32、降压模块、MOSFET 模块安装柱。
- 灯臂：中空走线。
- 灯头：12V LED 光源和扩散片槽。
- 摄像头/GPS 支架：预留 OpenMV/摄像头和 GPS 模块安装空间。
- 侧面接口与散热孔。

## 使用

1. 安装 OpenSCAD。
2. 打开 `smartlamp_enclosure.scad`。
3. 根据实际模块尺寸修改顶部参数。
4. 导出 STL 后切片打印。

## 打印建议

- 材料：PLA 可做演示，PETG 更耐热。
- 层高：0.2 mm。
- 壁厚：至少 3 层。
- 底座建议 20% 填充，灯头建议 15% 填充。
- 12V LED 和 MOSFET 连续运行前必须测试温升。
