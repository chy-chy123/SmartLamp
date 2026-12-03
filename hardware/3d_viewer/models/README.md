# SmartLamp 3D 实体板卡模型热替换槽位

本目录用于放置后续硬件迭代导出的高精度 3D 实体模型（白名单格式：`.stl` / `.glb` / `.gltf` / `.obj`）。

- 将嘉立创 EDA 导出的集成转接底板 3D 模型命名为 `main_pcb.stl` 放入本目录后，刷新 `/3d/` 页面，[cad_entity_bridge.js](../cad_entity_bridge.js) 会自动将其装配进底座内并联动爆炸拆解动画，无需修改前端代码。
