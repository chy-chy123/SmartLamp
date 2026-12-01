/* ============================================================================
 * SmartLamp v2.0 · 1:1 真实毫米级硬件结构与接线 3D 交互拆解引擎
 * 比例尺：1 Three.js unit = 10 mm（1 cm）
 * 底座外部尺寸：21.0 x 15.0 x 5.8 (210 x 150 x 58 mm)
 * 离线零依赖运行（基于本地 vendor/three.min.js + OrbitControls.js）
 * ========================================================================== */
(function () {
  "use strict";

  // ---------------------- 1. 全局状态 ----------------------
  const state = {
    theme: "dark",
    xray: true,
    showLabels: false,
    showCameraObj: true,
    powerOn: true,
    brightness: 78,
    cct: 4200,
    pidEnabled: true,
    ambientLux: 120,
    targetLux: 500,
    currentLux: 498,
    radarWave: true,
    currentFlow: true,
    wireFilter: "all",
    explodeTarget: 0,
    explodeCurrent: 0,
    selectedPartId: null,
    activeFilterGroup: "all",
    guideStep: -1, // -1 表示自由浏览
    time: 0,
  };

  // ---------------------- 2. 场景、相机、渲染器 ----------------------
  const container = document.getElementById("canvas-container");
  const labelsLayer = document.getElementById("labels-layer");

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x080b12);
  scene.fog = new THREE.FogExp2(0x080b12, 0.0085);

  const camera = new THREE.PerspectiveCamera(
    42,
    window.innerWidth / window.innerHeight,
    0.1,
    300
  );
  camera.position.set(38, 30, 50);

  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputEncoding = THREE.sRGBEncoding;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;
  container.appendChild(renderer.domElement);

  const controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.065;
  controls.minDistance = 8;
  controls.maxDistance = 110;
  controls.maxPolarAngle = Math.PI * 0.495;
  controls.target.set(1.5, 16.5, 0);

  // 相机平滑过渡目标
  let camAnim = null;
  function flyTo(pos, target) {
    camAnim = {
      startPos: camera.position.clone(),
      endPos: new THREE.Vector3(pos[0], pos[1], pos[2]),
      startTarget: controls.target.clone(),
      endTarget: new THREE.Vector3(target[0], target[1], target[2]),
      t: 0,
    };
  }

  // ---------------------- 3. 环境光照与参考桌面 ----------------------
  const hemiLight = new THREE.HemisphereLight(0xcbd5e1, 0x1e293b, 0.72);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(0xffffff, 1.05);
  keyLight.position.set(24, 42, 26);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(2048, 2048);
  keyLight.shadow.camera.near = 5;
  keyLight.shadow.camera.far = 110;
  keyLight.shadow.camera.left = -35;
  keyLight.shadow.camera.right = 35;
  keyLight.shadow.camera.top = 45;
  keyLight.shadow.camera.bottom = -20;
  keyLight.shadow.bias = -0.0005;
  scene.add(keyLight);

  const fillLight = new THREE.DirectionalLight(0x38bdf8, 0.35);
  fillLight.position.set(-28, 18, -22);
  scene.add(fillLight);

  // 桌面与 1cm 参考比例网格
  const deskMat = new THREE.MeshStandardMaterial({
    color: 0x0e1420,
    roughness: 0.78,
    metalness: 0.12,
  });
  const deskMesh = new THREE.Mesh(new THREE.CylinderGeometry(58, 58, 0.4, 64), deskMat);
  deskMesh.position.y = -0.2;
  deskMesh.receiveShadow = true;
  scene.add(deskMesh);

  let gridHelper = new THREE.GridHelper(64, 64, 0x334155, 0x1e293b);
  gridHelper.position.y = 0.01;
  scene.add(gridHelper);

  // 台灯真实投射光源（跟随色温与亮度实时变化！）
  const lampSpot = new THREE.SpotLight(0xffd296, 2.8, 65, Math.PI * 0.36, 0.55, 1.1);
  lampSpot.position.set(0, 31.8, 4.0);
  lampSpot.target.position.set(0, 0, 5.5);
  lampSpot.castShadow = true;
  lampSpot.shadow.mapSize.set(1024, 1024);
  scene.add(lampSpot);
  scene.add(lampSpot.target);

  // ---------------------- 4. 工具函数与精细材质 ----------------------
  const partsRegistry = []; // { id, name, shortLabel, pinHint, group, groupName, model, dims, pins, voltage, price, tip, obj, basePos, explodeVec, labelOffset, meshes, labelEl }
  const clickableMeshes = [];
  const wireGroups = { power: [], pwm: [], i2c: [], uart: [] };
  const flowParticles = [];
  const acrylicMeshes = [];
  const warmLedMeshes = [];
  const coolLedMeshes = [];
  const mosLedMeshes = [];
  let ec11KnobGroup = null;
  let diffuserMat = null;
  let beamMat = null;
  let armTubeMat = null;
  let cameraRigGroup = null;
  let radarRings = [];
  let oledCtx = null;
  let oledTexture = null;
  let statusLedMat = null;
  let mcuRunLedMat = null;
  let espLedMat = null;

  function makeCanvasTexture(w, h, drawFn) {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    drawFn(ctx, w, h);
    const tex = new THREE.CanvasTexture(c);
    tex.anisotropy = 4;
    return { tex, ctx, canvas: c };
  }

  // 螺丝精细组件（带十字/内六角凹槽）
  const screwMetalMat = new THREE.MeshStandardMaterial({ color: 0xd4dce6, metalness: 0.85, roughness: 0.25 });
  const brassMat = new THREE.MeshStandardMaterial({ color: 0xd4a24c, metalness: 0.82, roughness: 0.28 });
  const nylonMat = new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.65, metalness: 0.05 });
  const darkMetalMat = new THREE.MeshStandardMaterial({ color: 0x2a3140, metalness: 0.72, roughness: 0.34 });
  const aluMat = new THREE.MeshStandardMaterial({ color: 0x9aa6b8, metalness: 0.78, roughness: 0.3 });
  const blackPlasticMat = new THREE.MeshStandardMaterial({ color: 0x1b2029, roughness: 0.55, metalness: 0.1 });
  const copperGoldMat = new THREE.MeshStandardMaterial({ color: 0xe6b84c, metalness: 0.88, roughness: 0.22 });
  const greenTermMat = new THREE.MeshStandardMaterial({ color: 0x16a34a, roughness: 0.45, metalness: 0.08 });

  function createScrew(radius = 0.22, height = 0.16, mat = screwMetalMat) {
    const g = new THREE.Group();
    const head = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, height, 12), mat);
    g.add(head);
    const socket = new THREE.Mesh(
      new THREE.CylinderGeometry(radius * 0.52, radius * 0.52, height * 0.4, 6),
      blackPlasticMat
    );
    socket.position.y = height * 0.38;
    g.add(socket);
    return g;
  }

  function createStandoff(h = 0.65, mat = nylonMat) {
    const g = new THREE.Group();
    const pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.22, h, 6), mat);
    pillar.position.y = h / 2;
    g.add(pillar);
    const screw = createScrew(0.21, 0.12, screwMetalMat);
    screw.position.y = h + 0.18;
    g.add(screw);
    return g;
  }

  function addBoardStandoffs(parent, w, d, h = 0.65, mat = nylonMat) {
    const ox = w / 2 - 0.35;
    const oz = d / 2 - 0.35;
    [[-ox, -oz], [ox, -oz], [-ox, oz], [ox, oz]].forEach(([x, z]) => {
      const s = createStandoff(h, mat);
      s.position.set(x, -h, z);
      parent.add(s);
    });
  }

  function createPinHeader(count, rows = 1, spacing = 0.254) {
    const g = new THREE.Group();
    const base = new THREE.Mesh(
      new THREE.BoxGeometry(count * spacing, 0.24, rows * spacing),
      blackPlasticMat
    );
    base.position.y = 0.12;
    g.add(base);
    for (let i = 0; i < count; i++) {
      for (let r = 0; r < rows; r++) {
        const pin = new THREE.Mesh(
          new THREE.BoxGeometry(0.06, 0.65, 0.06),
          copperGoldMat
        );
        pin.position.set(
          (i - (count - 1) / 2) * spacing,
          0.35,
          (r - (rows - 1) / 2) * spacing
        );
        g.add(pin);
      }
    }
    return g;
  }

  function createScrewTerminal(poles = 2) {
    const g = new THREE.Group();
    const w = poles * 0.5;
    const body = new THREE.Mesh(new THREE.BoxGeometry(w, 0.85, 0.72), greenTermMat);
    body.position.y = 0.425;
    g.add(body);
    for (let i = 0; i < poles; i++) {
      const x = (i - (poles - 1) / 2) * 0.5;
      const scr = createScrew(0.15, 0.08, screwMetalMat);
      scr.position.set(x, 0.86, 0);
      g.add(scr);
      const hole = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.26, 0.18), blackPlasticMat);
      hole.position.set(x, 0.36, 0.32);
      g.add(hole);
    }
    return g;
  }

  function forEachMaterial(mesh, fn) {
    if (!mesh.material) return;
    if (Array.isArray(mesh.material)) {
      mesh.material.forEach((mat, i) => fn(mat, i));
    } else {
      fn(mesh.material, -1);
    }
  }

  function registerPart(meta, obj, explodeVec, labelOffset = [0, 1.5, 0]) {
    obj.userData.partId = meta.id;
    const meshes = [];
    obj.traverse((child) => {
      if (child.isMesh) {
        child.castShadow = true;
        child.receiveShadow = true;
        child.userData.partId = meta.id;
        // 克隆材质避免高亮串色（兼容单材质与多面材质数组）
        if (Array.isArray(child.material)) {
          child.material = child.material.map((mat) =>
            mat && !mat.userData?.sharedDynamic ? mat.clone() : mat
          );
        } else if (child.material && !child.material.userData?.sharedDynamic) {
          child.material = child.material.clone();
        }
        forEachMaterial(child, (mat) => {
          if (!mat) return;
          mat.userData = mat.userData || {};
          mat.userData.origEmissive = mat.emissive ? mat.emissive.clone() : new THREE.Color(0x000000);
          mat.userData.origEmissiveIntensity = mat.emissiveIntensity || 0;
          mat.userData.origOpacity = mat.opacity !== undefined ? mat.opacity : 1;
          mat.userData.origTransparent = Boolean(mat.transparent);
        });
        meshes.push(child);
        clickableMeshes.push(child);
      }
    });

    // 创建 3D 悬浮标注标签
    const labelEl = document.createElement("div");
    labelEl.className = "pin-label";
    labelEl.innerHTML = `${meta.shortLabel || meta.name}${meta.pinHint ? `<span class="pin-sub">${meta.pinHint}</span>` : ""}`;
    labelEl.addEventListener("click", (e) => {
      e.stopPropagation();
      selectPart(meta.id, true);
    });
    labelsLayer.appendChild(labelEl);

    const entry = {
      ...meta,
      obj,
      basePos: obj.position.clone(),
      explodeVec: new THREE.Vector3(explodeVec[0], explodeVec[1], explodeVec[2]),
      labelOffset: new THREE.Vector3(labelOffset[0], labelOffset[1], labelOffset[2]),
      meshes,
      labelEl,
    };
    partsRegistry.push(entry);
    scene.add(obj);
    return entry;
  }

  // ---------------------- 5. 构建 1:1 真实物理模型 ----------------------
  const BASE_W = 21.0; // 210mm
  const BASE_D = 15.0; // 150mm
  const BASE_H = 5.8;  // 58mm
  const WALL = 0.3;    // 3mm
  const FLOOR_Y = 0.6; // 脚垫 3mm + 底板 3mm = 6mm

  // === 5.1 底座下壳体（透明亚克力展示盒 + 4 颗脚垫 + 4 根黄铜角柱） ===
  (function buildBaseBox() {
    const g = new THREE.Group();
    const acrylicMat = new THREE.MeshPhysicalMaterial({
      color: 0xdbeafe,
      transparent: true,
      opacity: 0.24,
      roughness: 0.12,
      metalness: 0.05,
      depthWrite: false,
    });

    // 底板（深色磨砂亚克力承重更清晰）
    const floorMat = new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      roughness: 0.65,
      metalness: 0.15,
    });
    const floor = new THREE.Mesh(new THREE.BoxGeometry(BASE_W, WALL, BASE_D), floorMat);
    floor.position.set(0, 0.45, 0);
    g.add(floor);

    // 4 颗橡胶防滑脚垫
    [[-9.2, -6.2], [9.2, -6.2], [-9.2, 6.2], [9.2, 6.2]].forEach(([x, z]) => {
      const foot = new THREE.Mesh(new THREE.CylinderGeometry(0.65, 0.72, 0.3, 20), blackPlasticMat);
      foot.position.set(x, 0.15, z);
      g.add(foot);
    });

    // 四面透明侧壁
    const wallH = BASE_H - WALL;
    const wallY = FLOOR_Y + wallH / 2;
    const frontWall = new THREE.Mesh(new THREE.BoxGeometry(BASE_W, wallH, WALL), acrylicMat);
    frontWall.position.set(0, wallY, BASE_D / 2 - WALL / 2);
    const backWall = new THREE.Mesh(new THREE.BoxGeometry(BASE_W, wallH, WALL), acrylicMat);
    backWall.position.set(0, wallY, -BASE_D / 2 + WALL / 2);
    const leftWall = new THREE.Mesh(new THREE.BoxGeometry(WALL, wallH, BASE_D - WALL * 2), acrylicMat);
    leftWall.position.set(-BASE_W / 2 + WALL / 2, wallY, 0);
    const rightWall = new THREE.Mesh(new THREE.BoxGeometry(WALL, wallH, BASE_D - WALL * 2), acrylicMat);
    rightWall.position.set(BASE_W / 2 - WALL / 2, wallY, 0);

    [frontWall, backWall, leftWall, rightWall].forEach((m) => {
      g.add(m);
      acrylicMeshes.push(m);
    });

    // 侧壁真实线框描边（清晰呈现亚克力倒角棱线）
    const edgeGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(BASE_W, wallH, BASE_D));
    const edgeLine = new THREE.LineSegments(
      edgeGeo,
      new THREE.LineBasicMaterial({ color: 0x60a5fa, transparent: true, opacity: 0.48 })
    );
    edgeLine.position.set(0, wallY, 0);
    g.add(edgeLine);

    // 四角 M3 黄铜支撑立柱（撑起顶盖）
    [[-9.7, -6.7], [9.7, -6.7], [-9.7, 6.7], [9.7, 6.7]].forEach(([x, z]) => {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, wallH - 0.1, 6), brassMat);
      post.position.set(x, wallY, z);
      g.add(post);
    });

    registerPart(
      {
        id: "base_box",
        name: "透明亚克力主控底座箱",
        shortLabel: "透明底座盒",
        pinHint: "210×150×58mm",
        group: "shell",
        groupName: "外壳与机械",
        model: "现成 3mm 亚克力展示控电盒 + 4×防滑脚垫 + M3 黄铜角柱",
        dims: "外径 210 × 150 × 58 mm（内部净空 204 × 144 × 52 mm）",
        pins: "左侧开 USB-C 调试窗 / 右侧开 Ø12mm DC 电源孔",
        voltage: "绝缘外壳（含 4 颗硅胶脚垫防滑）",
        price: "¥18~25（现成盒，首版零翻车）",
        tip: "选透明亚克力壳既省去 3D 打印试错成本，答辩时评委还能一眼看清内部整齐的 STM32/ESP32 与走线！盒内面积比所有板卡总面积还宽裕 40%+。",
      },
      g,
      [0, -2.6, 0],
      [-10.8, 3.0, 7.6]
    );
  })();

  // === 5.2 底座内部铁质配重块（防折叠灯臂前伸翻倒） ===
  (function buildCounterweight() {
    const g = new THREE.Group();
    const steelMat = new THREE.MeshStandardMaterial({ color: 0x3f4756, metalness: 0.86, roughness: 0.45 });
    const block = new THREE.Mesh(new THREE.BoxGeometry(11.5, 0.55, 3.4), steelMat);
    block.position.set(-2.2, FLOOR_Y + 0.275, -4.6);
    g.add(block);
    // 两颗固定沉头螺丝
    [-6.6, 2.2].forEach((x) => {
      const s = createScrew(0.25, 0.12, screwMetalMat);
      s.position.set(x, FLOOR_Y + 0.58, -4.6);
      g.add(s);
    });
    registerPart(
      {
        id: "counterweight",
        name: "底座防翻倒配重钢块",
        shortLabel: "配重钢块",
        pinHint: "450g 防前倾",
        group: "shell",
        groupName: "外壳与机械",
        model: "400~500g 扁铁/配重块（本次装配推演新增补漏物料）",
        dims: "115 × 34 × 5.5 mm（压置底座后半部）",
        pins: "机械固定，距周边 PCB 焊点留 ≥15mm 安全绝缘间隙",
        voltage: "纯机械件（加贴绝缘青稞纸防碰触焊点）",
        price: "¥12（含 4 颗防滑脚垫）",
        tip: "金属折叠灯臂前伸 22cm 时重心会前移！没有这 450g 配重压住底座后半部，台灯一伸长就会往前栽倒。",
      },
      g,
      [0, -4.4, -3.0],
      [-2.2, 1.3, -4.6]
    );
  })();

  // === 5.3 透明亚克力可掀顶盖（带 4 颗 M3 顶盖螺丝 + 蜂鸣器声孔） ===
  (function buildTopLid() {
    const g = new THREE.Group();
    const lidMat = new THREE.MeshPhysicalMaterial({
      color: 0xe0f2fe,
      transparent: true,
      opacity: 0.26,
      roughness: 0.1,
      metalness: 0.05,
      depthWrite: false,
    });
    const lid = new THREE.Mesh(new THREE.BoxGeometry(BASE_W, WALL, BASE_D), lidMat);
    lid.position.set(0, BASE_H + WALL / 2, 0);
    g.add(lid);
    acrylicMeshes.push(lid);

    const lidEdge = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(BASE_W, WALL, BASE_D)),
      new THREE.LineBasicMaterial({ color: 0x93c5fd, transparent: true, opacity: 0.55 })
    );
    lidEdge.position.set(0, BASE_H + WALL / 2, 0);
    g.add(lidEdge);

    // 四角 M3 不锈钢顶盖内六角螺丝
    [[-9.7, -6.7], [9.7, -6.7], [-9.7, 6.7], [9.7, 6.7]].forEach(([x, z]) => {
      const s = createScrew(0.28, 0.16, screwMetalMat);
      s.position.set(x, BASE_H + WALL + 0.08, z);
      g.add(s);
    });

    // 蜂鸣器 5 孔出音阵列
    [[1.6, 5.4], [1.2, 5.4], [2.0, 5.4], [1.6, 5.0], [1.6, 5.8]].forEach(([x, z]) => {
      const hole = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 0.34, 12), blackPlasticMat);
      hole.position.set(x, BASE_H + WALL / 2, z);
      g.add(hole);
    });

    registerPart(
      {
        id: "top_lid",
        name: "亚克力顶盖与面板开孔",
        shortLabel: "顶盖面板",
        pinHint: "4×M3螺丝可掀盖",
        group: "shell",
        groupName: "外壳与机械",
        model: "3mm 透明亚克力盖板 + 4 颗 M3 内六角锁紧螺丝",
        dims: "210 × 150 × 3 mm",
        pins: "开孔：灯臂Ø10穿线孔 / EC11 Ø7旋钮孔 / OLED视窗 / BH1750采光窗",
        voltage: "绝缘面板",
        price: "含在底座展示盒内",
        tip: "顶盖用四角 M3 螺丝锁在黄铜立柱上，调试或答辩演示只需拧下 4 颗螺丝就能整片揭开检修！",
      },
      g,
      [0, 5.8, 0],
      [10.2, 6.6, 6.8]
    );
  })();

  // === 5.4 STM32F407VET6 核心开发板（左中区，90 x 62 mm） ===
  (function buildSTM32() {
    const g = new THREE.Group();
    const boardY = FLOOR_Y + 0.65;
    g.position.set(-4.7, boardY, 1.0);

    const pcbMat = new THREE.MeshStandardMaterial({ color: 0x0b3b75, roughness: 0.42, metalness: 0.18 });
    const pcb = new THREE.Mesh(new THREE.BoxGeometry(9.0, 0.16, 6.2), pcbMat);
    g.add(pcb);
    addBoardStandoffs(g, 9.0, 6.2, 0.65, nylonMat);

    // 主芯片 STM32F407VET6 (LQFP-100 14x14mm) + 丝印
    const chipTex = makeCanvasTexture(256, 256, (ctx, w, h) => {
      ctx.fillStyle = "#161920";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#cbd5e1";
      ctx.font = "bold 24px Consolas";
      ctx.fillText("STM32", 34, 92);
      ctx.font = "bold 22px Consolas";
      ctx.fillText("F407VET6", 34, 128);
      ctx.fillStyle = "#94a3b8";
      ctx.font = "16px Consolas";
      ctx.fillText("ARM Cortex-M4", 34, 165);
      ctx.fillText("168MHz HAL", 34, 192);
      ctx.beginPath();
      ctx.arc(38, 38, 10, 0, Math.PI * 2);
      ctx.fillStyle = "#475569";
      ctx.fill();
    }).tex;

    const chip = new THREE.Mesh(
      new THREE.BoxGeometry(1.6, 0.22, 1.6),
      [
        blackPlasticMat, blackPlasticMat,
        new THREE.MeshStandardMaterial({ map: chipTex, roughness: 0.4 }),
        blackPlasticMat, blackPlasticMat, blackPlasticMat,
      ]
    );
    chip.position.set(0.1, 0.18, 0);
    g.add(chip);

    // 芯片四周银色引脚排
    const leadMat = screwMetalMat;
    [
      [0, 0.1, 0.88, 1.4, 0.06, 0.16],
      [0, 0.1, -0.88, 1.4, 0.06, 0.16],
      [0.88, 0.1, 0, 0.16, 0.06, 1.4],
      [-0.88, 0.1, 0, 0.16, 0.06, 1.4],
    ].forEach(([x, y, z, w, h, d]) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), leadMat);
      m.position.set(x + 0.1, y, z);
      g.add(m);
    });

    // 8MHz 金属晶振
    const xtal = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.26, 0.42), screwMetalMat);
    xtal.position.set(-1.7, 0.2, -1.2);
    g.add(xtal);

    // USB-C 接口（朝向左壁 -X）
    const usbC = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.34, 0.92), screwMetalMat);
    usbC.position.set(-4.3, 0.25, 0);
    g.add(usbC);

    // SWD 4pin 调试口（接 ST-Link / DAPLink）
    const swd = createPinHeader(4, 1);
    swd.position.set(-3.1, 0.08, -2.3);
    g.add(swd);

    // 上下双排 2.54mm 镀金排针
    const topHdr = createPinHeader(20, 2);
    topHdr.position.set(0.3, 0.08, -2.55);
    g.add(topHdr);
    const botHdr = createPinHeader(20, 2);
    botHdr.position.set(0.3, 0.08, 2.55);
    g.add(botHdr);

    // 复位按键 + BOOT 按键
    [-2.8, -2.0].forEach((x) => {
      const sw = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.22, 0.42), screwMetalMat);
      sw.position.set(x, 0.18, 1.5);
      const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 0.14, 12), blackPlasticMat);
      cap.position.set(x, 0.32, 1.5);
      g.add(sw, cap);
    });

    // 电源红灯 + 运行绿灯
    const pwrLed = new THREE.Mesh(
      new THREE.BoxGeometry(0.2, 0.1, 0.14),
      new THREE.MeshStandardMaterial({ color: 0xef4444, emissive: 0xef4444, emissiveIntensity: 1.4 })
    );
    pwrLed.position.set(-3.2, 0.13, 0.8);
    g.add(pwrLed);

    mcuRunLedMat = new THREE.MeshStandardMaterial({
      color: 0x10b981,
      emissive: 0x10b981,
      emissiveIntensity: 1.8,
    });
    mcuRunLedMat.userData.sharedDynamic = true;
    const runLed = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.1, 0.14), mcuRunLedMat);
    runLed.position.set(-3.2, 0.13, 0.3);
    g.add(runLed);

    registerPart(
      {
        id: "stm32",
        name: "STM32F407VET6 核心开发板",
        shortLabel: "STM32F407 主控",
        pinHint: "大脑 · 168MHz HAL",
        group: "core",
        groupName: "核心板卡",
        model: "STM32F407VET6 / 立创梁山派 F407",
        dims: "90 × 62 × 14 mm（4×M3 尼龙柱架空 6.5mm）",
        pins: "PA0/PA1(PWM) · PB6/PB7(I2C1) · PA2/PA3(ESP32) · PA6/PA7/PB0(EC11) · PB12(雷达)",
        voltage: "5V 输入（板载 LDO 稳压 3.3V 给逻辑与传感器）",
        price: "¥45~65",
        tip: "全灯的离线大脑！烧录一次程序即永久存储在 Flash 里，断网断电脑也是完整的恒照度护眼台灯。切记用尼龙隔离柱垫高，防止底板螺丝短路焊点。",
      },
      g,
      [-4.2, 0.2, 1.8],
      [0, 1.8, 0]
    );
  })();

  // === 5.5 ESP32-WROOM-32 Wi-Fi 透传网关（右前区，54 x 28 mm，天线朝外防屏蔽） ===
  (function buildESP32() {
    const g = new THREE.Group();
    g.position.set(4.6, FLOOR_Y + 0.65, 4.1);

    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(5.4, 0.16, 2.8),
      new THREE.MeshStandardMaterial({ color: 0x181c24, roughness: 0.45, metalness: 0.15 })
    );
    g.add(pcb);
    addBoardStandoffs(g, 5.4, 2.8, 0.65, nylonMat);

    // 银色 RF 屏蔽壳 + 丝印
    const shieldTex = makeCanvasTexture(256, 256, (ctx, w, h) => {
      ctx.fillStyle = "#b8c4d4";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#1e293b";
      ctx.font = "bold 26px Consolas";
      ctx.fillText("ESP32", 42, 102);
      ctx.font = "bold 20px Consolas";
      ctx.fillText("WROOM-32", 42, 138);
      ctx.font = "16px Consolas";
      ctx.fillText("Wi-Fi 2.4GHz", 42, 178);
    }).tex;

    const shield = new THREE.Mesh(
      new THREE.BoxGeometry(1.8, 0.34, 1.8),
      new THREE.MeshStandardMaterial({ map: shieldTex, metalness: 0.72, roughness: 0.28 })
    );
    shield.position.set(0.85, 0.25, 0);
    g.add(shield);

    // 板载金色蛇形 PCB 天线（朝 +X 透明亚克力外缘！）
    const antBase = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.17, 1.8), blackPlasticMat);
    antBase.position.set(2.25, 0.01, 0);
    g.add(antBase);
    for (let i = 0; i < 4; i++) {
      const trace = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.04, 0.12), copperGoldMat);
      trace.position.set(2.25, 0.11, -0.58 + i * 0.38);
      g.add(trace);
    }

    // Type-C 口（朝向 -X）
    const usb = new THREE.Mesh(new THREE.BoxGeometry(0.65, 0.28, 0.85), screwMetalMat);
    usb.position.set(-2.45, 0.22, 0);
    g.add(usb);

    // 双排排针
    const h1 = createPinHeader(15, 1);
    h1.position.set(-0.3, 0.08, -1.15);
    const h2 = createPinHeader(15, 1);
    h2.position.set(-0.3, 0.08, 1.15);
    g.add(h1, h2);

    // 蓝色 Wi-Fi 状态灯
    espLedMat = new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x38bdf8, emissiveIntensity: 1.5 });
    espLedMat.userData.sharedDynamic = true;
    const led = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.1, 0.14), espLedMat);
    led.position.set(-1.3, 0.13, 0.5);
    g.add(led);

    registerPart(
      {
        id: "esp32",
        name: "ESP32-WROOM-32 Wi-Fi 网关",
        shortLabel: "ESP32 Wi-Fi",
        pinHint: "USART2 · PA2/PA3",
        group: "core",
        groupName: "核心板卡",
        model: "ESP32-WROOM-32 DevKitC (Type-C)",
        dims: "54 × 28 × 12 mm",
        pins: "GPIO16(RX2)↔PA2(TX2) · GPIO17(TX2)↔PA3(RX2) · 115200bps",
        voltage: "5V VIN 供电（内部稳压 3.3V，UART 电平与 STM32 直接兼容）",
        price: "¥21",
        tip: "关键装机细节：带金色蛇形 Wi-Fi 天线的一端务必朝向透明亚克力盒外侧边缘，远离金属配重块与大电流 MOS 线，避免 Wi-Fi 信号衰减！",
      },
      g,
      [4.5, 0.6, 3.6],
      [0, 1.6, 0]
    );
  })();

  // === 5.6 双路 AOD4184 高频 MOSFET 驱动板（暖光 #1 & 冷光 #2，右后区紧邻电源与出线口） ===
  function buildMosfet(id, name, shortLabel, pinHint, zPos, explodeZ, ledColor) {
    const g = new THREE.Group();
    g.position.set(4.1, FLOOR_Y + 0.55, zPos);

    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(3.4, 0.16, 1.7),
      new THREE.MeshStandardMaterial({ color: 0x0f5699, roughness: 0.45, metalness: 0.15 })
    );
    g.add(pcb);
    addBoardStandoffs(g, 3.4, 1.7, 0.55, nylonMat);

    // 大黑片 TO-252 MOSFET 功率管 + 散热金属耳
    const mosTab = new THREE.Mesh(new THREE.BoxGeometry(0.66, 0.12, 0.72), screwMetalMat);
    mosTab.position.set(0.25, 0.14, 0);
    const mosPkg = new THREE.Mesh(new THREE.BoxGeometry(0.64, 0.26, 0.64), blackPlasticMat);
    mosPkg.position.set(-0.05, 0.21, 0);
    g.add(mosTab, mosPkg);

    // 绿色 2P 螺丝接线端子（输入 VIN+/VIN- 与 输出 OUT+/OUT-）
    const termIn = createScrewTerminal(2);
    termIn.rotation.y = Math.PI / 2;
    termIn.position.set(1.25, 0.08, 0);
    const termOut = createScrewTerminal(2);
    termOut.rotation.y = -Math.PI / 2;
    termOut.position.set(-1.15, 0.08, 0.2);
    g.add(termIn, termOut);

    // 3pin 逻辑触发口（PWM/TRIG + GND）
    const trig = createPinHeader(2, 1);
    trig.position.set(-1.25, 0.08, -0.55);
    g.add(trig);

    // PWM 触发指示灯（随通道占空比动态亮暗）
    const ledMat = new THREE.MeshStandardMaterial({
      color: ledColor,
      emissive: ledColor,
      emissiveIntensity: 1.5,
    });
    ledMat.userData.sharedDynamic = true;
    mosLedMeshes.push({ id, mat: ledMat });
    const led = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.1, 0.16), ledMat);
    led.position.set(-0.55, 0.13, -0.5);
    g.add(led);

    registerPart(
      {
        id,
        name,
        shortLabel,
        pinHint,
        group: "power",
        groupName: "电源与驱动",
        model: "AOD4184 / D4184 逻辑电平高频 N-MOS PWM 模块",
        dims: "34 × 17 × 11 mm（自带绿色螺丝接线端子）",
        pins: pinHint + " 控制脚接 STM32，OUT- 拧接 LED 灯板对应色温负极",
        voltage: "功率侧 12V（最高 15A）/ 逻辑控制侧 3.3V 20kHz PWM",
        price: "¥6 / 片",
        tip: "四两拨千斤的“电子水龙头”！12V 大电流只在电源↔灯板↔MOS 之间跑，绝不进 STM32。买现成带绿色螺丝端子款，十字螺丝刀拧紧就行。",
      },
      g,
      [3.5, 1.4, explodeZ],
      [0, 1.4, 0]
    );
  }

  buildMosfet("mos_warm", "暖光 20kHz MOSFET 驱动板 #1", "暖光 MOS#1", "PA0 · 2700K", -3.9, -4.4, 0xffaa33);
  buildMosfet("mos_cool", "冷光 20kHz MOSFET 驱动板 #2", "冷光 MOS#2", "PA1 · 6500K", -1.6, -2.0, 0x38bdf8);

  // === 5.7 MP1584EN 固定 5V 降压模块 ===
  (function buildBuck() {
    const g = new THREE.Group();
    g.position.set(7.7, FLOOR_Y + 0.55, -4.1);

    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(2.2, 0.16, 1.7),
      new THREE.MeshStandardMaterial({ color: 0x15803d, roughness: 0.45 })
    );
    g.add(pcb);
    addBoardStandoffs(g, 2.2, 1.7, 0.55, nylonMat);

    // 一体成型功率电感（4R7 / 150）
    const ind = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.45, 0.75), darkMetalMat);
    ind.position.set(0.15, 0.3, 0);
    g.add(ind);

    // 固态贴片滤波电容
    [-0.65, 0.75].forEach((x) => {
      const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.24, 0.42, 16), screwMetalMat);
      cap.position.set(x, 0.29, 0.35);
      g.add(cap);
    });

    registerPart(
      {
        id: "buck_5v",
        name: "MP1584EN 固定 5V 降压模块",
        shortLabel: "12V→5V 降压",
        pinHint: "固定 5.0V",
        group: "power",
        groupName: "电源与驱动",
        model: "MP1584EN 固定 5V 输出 DC-DC 降压板（3A）",
        dims: "22 × 17 × 7 mm",
        pins: "IN+/IN- 接 12V 总线 · OUT+/OUT- 输出 5V 给 F407 / ESP32 / 雷达",
        voltage: "输入 12V → 稳压输出 5.0V ± 0.1V",
        price: "¥6",
        tip: "务必买“固定 5V 版”别买可调电位器版！上电前一定拿万用表量好输出确实是 5.0V 再往 STM32 上插，彻底杜绝 12V 烧板事故。",
      },
      g,
      [6.2, 1.5, -4.2],
      [0, 1.3, 0]
    );
  })();

  // === 5.8 INA219 I2C 电压/电流/功率监测模块 ===
  (function buildINA219() {
    const g = new THREE.Group();
    g.position.set(7.7, FLOOR_Y + 0.55, -1.5);

    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(2.5, 0.16, 2.2),
      new THREE.MeshStandardMaterial({ color: 0x4c1d95, roughness: 0.45 })
    );
    g.add(pcb);
    addBoardStandoffs(g, 2.5, 2.2, 0.55, nylonMat);

    // 标志性 R100 大号精密分流电阻
    const shunt = new THREE.Mesh(new THREE.BoxGeometry(0.65, 0.16, 0.35), blackPlasticMat);
    shunt.position.set(-0.2, 0.16, 0.3);
    g.add(shunt);

    const term = createScrewTerminal(2);
    term.position.set(0, 0.08, -0.65);
    g.add(term);

    const hdr = createPinHeader(6, 1);
    hdr.position.set(0, 0.08, 0.85);
    g.add(hdr);

    registerPart(
      {
        id: "ina219",
        name: "INA219 I2C 功率监测模块",
        shortLabel: "INA219 功率计",
        pinHint: "I2C1 · 0x40",
        group: "power",
        groupName: "电源与驱动",
        model: "INA219 双向电流/电压/功率传感器（R100 采样）",
        dims: "25 × 22 × 11 mm",
        pins: "VIN+/VIN- 串联 12V 总正线 · SCL/SDA 共享 PB6/PB7",
        voltage: "逻辑 3.3V / 检测母线 0~26V",
        price: "¥10",
        tip: "挂在同一条 I2C1 总线上，实时读取整灯真实功耗（W）并传给前端画能耗曲线，答辩论文超强加分项！",
      },
      g,
      [6.4, 1.8, -1.2],
      [0, 1.4, 0]
    );
  })();

  // === 5.9 WAGO 5孔电源/星型共地汇流端子 + 侧壁 12V DC 电源母座 ===
  (function buildPowerHub() {
    const g = new THREE.Group();

    const wagoBodyMat = new THREE.MeshPhysicalMaterial({
      color: 0x94a3b8,
      transparent: true,
      opacity: 0.62,
      roughness: 0.3,
    });
    const wagoOrangeMat = new THREE.MeshStandardMaterial({ color: 0xf97316, roughness: 0.4 });

    // 两排 WAGO 5孔快速端子（上排 12V+ 分线，下排星型共地 GND）
    [0.8, 2.2].forEach((zOff) => {
      const block = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.9, 1.05), wagoBodyMat);
      block.position.set(8.2, FLOOR_Y + 0.45, zOff);
      g.add(block);
      for (let i = 0; i < 5; i++) {
        const lever = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.22, 0.58), wagoOrangeMat);
        lever.position.set(8.2 - 0.96 + i * 0.48, FLOOR_Y + 0.96, zOff - 0.12);
        g.add(lever);
      }
    });

    // 右侧壁 12V DC 5.5x2.1 面板母座（穿过右壁 x = +10.5）
    const dcBody = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.55, 1.6, 20), blackPlasticMat);
    dcBody.rotation.z = Math.PI / 2;
    dcBody.position.set(10.2, FLOOR_Y + 1.4, -3.2);
    const dcNut = new THREE.Mesh(new THREE.CylinderGeometry(0.75, 0.75, 0.28, 6), screwMetalMat);
    dcNut.rotation.z = Math.PI / 2;
    dcNut.position.set(10.68, FLOOR_Y + 1.4, -3.2);
    const dcPin = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.14, 0.9, 12), brassMat);
    dcPin.rotation.z = Math.PI / 2;
    dcPin.position.set(10.6, FLOOR_Y + 1.4, -3.2);
    g.add(dcBody, dcNut, dcPin);

    registerPart(
      {
        id: "power_hub",
        name: "12V DC 电源口 + WAGO 星型汇流排",
        shortLabel: "12V 电源/WAGO",
        pinHint: "12V 3A + 共地排",
        group: "power",
        groupName: "电源与驱动",
        model: "DC 5.5×2.1 面板母座 + WAGO 221-415 5孔快速端子 ×2",
        dims: "端子 26 × 10.5 × 9 mm ×2 + DC 母座 Ø12mm 开孔",
        pins: "一排集中分 12V+（灯板/降压板），一排集中星型汇流全系统 GND",
        voltage: "12V 3A 安全低压直流输入",
        price: "¥20（含电源适配器与端子）",
        tip: "WAGO 橙色扳手一掰就能插拔电线，免焊免绕电工胶带！用它做全系统“星型共地总汇流点”，所有板子 GND 统统插进同一排，绝不掉地。",
      },
      g,
      [7.2, 0.8, 0.8],
      [9.4, 2.2, 1.5]
    );
  })();

  // === 5.10 HLK-LD2410C 24GHz 毫米波人体存在雷达（立贴正前内壁，免开孔穿透！） ===
  (function buildRadar() {
    const g = new THREE.Group();
    g.position.set(-1.0, FLOOR_Y + 2.4, BASE_D / 2 - WALL - 0.35);

    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(2.2, 1.6, 0.16),
      new THREE.MeshStandardMaterial({ color: 0x065f46, roughness: 0.42 })
    );
    g.add(pcb);

    // 正面标志性 4x2 金色 24GHz 微带贴片天线阵列（朝向 +Z 用户方向）
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 2; r++) {
        const patch = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.44, 0.05), copperGoldMat);
        patch.position.set(-0.66 + c * 0.44, -0.3 + r * 0.6, 0.1);
        g.add(patch);
      }
    }

    // 背面 5pin 排针
    const hdr = createPinHeader(5, 1);
    hdr.rotation.x = -Math.PI / 2;
    hdr.position.set(0, -0.45, -0.08);
    g.add(hdr);

    // 3 层 24GHz 穿透雷达动态波纹环
    for (let i = 0; i < 3; i++) {
      const ringGeo = new THREE.RingGeometry(0.9, 1.08, 32, 1, -Math.PI * 0.35, Math.PI * 0.7);
      const ringMat = new THREE.MeshBasicMaterial({
        color: 0x38bdf8,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.55,
      });
      ringMat.userData.sharedDynamic = true;
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.rotation.z = Math.PI / 2;
      ring.position.set(0, 0, 0.5);
      ring.userData.phase = i / 3;
      g.add(ring);
      radarRings.push(ring);
    }

    registerPart(
      {
        id: "radar",
        name: "HLK-LD2410C 24GHz 毫米波雷达",
        shortLabel: "LD2410C 雷达",
        pinHint: "PB12 · 穿亚克力",
        group: "sensor",
        groupName: "面板与传感",
        model: "海凌科 HLK-LD2410C 24GHz 人体存在感知模块",
        dims: "22 × 16 × 3 mm（热熔胶立贴盒内正前壁）",
        pins: "OUT → STM32 PB12（高电平=有人静坐），预留 USART3(PB10/11)",
        voltage: "5V 供电（OUT 逻辑 3.3V）",
        price: "¥19",
        tip: "毫米波能无损穿透 3mm 亚克力/塑料，连外壳都不用开洞！直接立贴在盒子正前方内壁对准你的胸口，就算一动不动看书也能感知微呼吸不误关灯。",
      },
      g,
      [-1.5, 0.8, 5.2],
      [0, 1.6, 0.6]
    );
  })();

  // === 5.11 有源蜂鸣器报警模块 ===
  (function buildBuzzer() {
    const g = new THREE.Group();
    g.position.set(1.6, FLOOR_Y + 0.55, 5.4);

    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(2.0, 0.16, 1.5),
      new THREE.MeshStandardMaterial({ color: 0x1e3a8a, roughness: 0.45 })
    );
    g.add(pcb);
    addBoardStandoffs(g, 2.0, 1.5, 0.55, nylonMat);

    const cyl = new THREE.Mesh(new THREE.CylinderGeometry(0.6, 0.6, 0.95, 24), blackPlasticMat);
    cyl.position.set(0.2, 0.55, 0);
    const hole = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.14, 0.08, 12), screwMetalMat);
    hole.position.set(0.2, 1.03, 0);
    g.add(cyl, hole);

    const hdr = createPinHeader(3, 1);
    hdr.position.set(-0.65, 0.08, 0);
    g.add(hdr);

    registerPart(
      {
        id: "buzzer",
        name: "有源蜂鸣器报警模块",
        shortLabel: "有源蜂鸣器",
        pinHint: "PC4 · 非阻塞",
        group: "sensor",
        groupName: "面板与传感",
        model: "3.3V/5V 内置三极管驱动有源蜂鸣器模块",
        dims: "20 × 15 × 12 mm（正对顶盖 5 孔出音阵）",
        pins: "I/O → STM32 PC4（GPIO Push-Pull，由 HAL_GetTick 非阻塞节拍驱动）",
        voltage: "3.3V 供电",
        price: "¥3",
        tip: "内置三极管保护 STM32 引脚；长持握拳 1.8s 求救或布防触发报警时发声，严禁在代码里用 HAL_Delay 死等！",
      },
      g,
      [1.2, 1.2, 4.4],
      [0, 1.5, 0]
    );
  })();

  // === 5.12 0.96寸 SSD1306 OLED 显示屏（顶盖前左，带实时动态刷新屏幕！） ===
  (function buildOLED() {
    const g = new THREE.Group();
    g.position.set(-5.6, BASE_H + WALL + 0.06, 4.3);

    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(2.73, 0.16, 2.78),
      new THREE.MeshStandardMaterial({ color: 0x1d4ed8, roughness: 0.42 })
    );
    pcb.position.y = -0.18;
    g.add(pcb);

    // 4 颗 M2 面板固定螺丝
    [[-1.12, -1.14], [1.12, -1.14], [-1.12, 1.14], [1.12, 1.14]].forEach(([x, z]) => {
      const s = createScrew(0.14, 0.1, brassMat);
      s.position.set(x, 0.02, z);
      g.add(s);
    });

    // 动态 OLED Canvas 纹理
    const oledObj = makeCanvasTexture(256, 128, () => {});
    oledCtx = oledObj.ctx;
    oledTexture = oledObj.tex;

    const glass = new THREE.Mesh(
      new THREE.BoxGeometry(2.45, 0.12, 1.45),
      [
        blackPlasticMat, blackPlasticMat,
        new THREE.MeshBasicMaterial({ map: oledTexture }),
        blackPlasticMat, blackPlasticMat, blackPlasticMat,
      ]
    );
    glass.position.set(0, -0.04, 0.15);
    g.add(glass);

    // 底部 4pin I2C 排针
    const hdr = createPinHeader(4, 1);
    hdr.rotation.x = Math.PI;
    hdr.position.set(0, -0.26, -1.1);
    g.add(hdr);

    registerPart(
      {
        id: "oled",
        name: "0.96 寸 SSD1306 OLED 屏",
        shortLabel: "0.96寸 OLED",
        pinHint: "I2C1 · 0x3C",
        group: "sensor",
        groupName: "面板与传感",
        model: "0.96 寸 SSD1306 128×64 I2C 4 针 OLED（黄蓝双色）",
        dims: "27.3 × 27.8 × 4 mm（4 颗 M2 铜柱贴合顶盖视窗）",
        pins: "SCL → PB6 · SDA → PB7 · VCC → 3.3V · GND → GND",
        voltage: "3.3V 供电",
        price: "¥11",
        tip: "实时显示当前亮度、色温、实测 Lux、恒照度模式与入座状态！你可以拖动右侧亮度/色温滑块，直接看 3D 里的 OLED 屏同步跳数！",
      },
      g,
      [-3.8, 7.6, 2.8],
      [0, 1.1, 0]
    );
  })();

  // === 5.13 BH1750 (GY-302) 数字光照传感器（顶盖前中） ===
  (function buildBH1750() {
    const g = new THREE.Group();
    g.position.set(-1.5, BASE_H + WALL + 0.04, 4.4);

    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(1.85, 0.16, 1.39),
      new THREE.MeshStandardMaterial({ color: 0x0369a1, roughness: 0.42 })
    );
    pcb.position.y = -0.14;
    g.add(pcb);

    // 半透明白色采光穹顶（GY-302 标志特征）
    const dome = new THREE.Mesh(
      new THREE.SphereGeometry(0.42, 20, 14, 0, Math.PI * 2, 0, Math.PI / 2),
      new THREE.MeshPhysicalMaterial({ color: 0xf8fafc, transparent: true, opacity: 0.82, roughness: 0.2 })
    );
    dome.position.set(0, -0.05, 0);
    g.add(dome);

    const hdr = createPinHeader(5, 1);
    hdr.rotation.x = Math.PI;
    hdr.position.set(0, -0.22, -0.52);
    g.add(hdr);

    registerPart(
      {
        id: "bh1750",
        name: "BH1750FVI 数字光照传感器",
        shortLabel: "BH1750 照度计",
        pinHint: "I2C1 · 0x23",
        group: "sensor",
        groupName: "面板与传感",
        model: "GY-302 BH1750FVI 16-bit 数字照度模块（1~65535 Lux）",
        dims: "18.5 × 13.9 × 5 mm（顶盖独立采光窗口）",
        pins: "SCL → PB6 · SDA → PB7 · ADDR 接地(0x23) · VCC → 3.3V",
        voltage: "3.3V 供电",
        price: "¥8",
        tip: "恒照度 PID 闭环的“眼睛”！直接输出标准 Lux 照度数字量，不用自己拟合非线性光敏电阻。装在面板顶部朝上，实测可用优利德照度计标定！",
      },
      g,
      [-0.8, 7.8, 3.0],
      [0, 1.1, 0]
    );
  })();

  // === 5.14 EC11 旋转编码器 + 铝合金滚花旋钮（顶盖前右，调光时同步旋转！） ===
  (function buildEC11() {
    const g = new THREE.Group();
    g.position.set(2.5, BASE_H + WALL, 4.3);

    // 底层模块小板与金属外壳
    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(2.6, 0.16, 1.9),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.45 })
    );
    pcb.position.y = -0.78;
    g.add(pcb);

    const box = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.65, 1.2), screwMetalMat);
    box.position.y = -0.38;
    g.add(box);

    // 穿盖六角锁紧螺母
    const nut = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.55, 0.18, 6), screwMetalMat);
    nut.position.y = 0.09;
    g.add(nut);

    // 铝合金滚花旋钮帽（可随亮度旋转）
    ec11KnobGroup = new THREE.Group();
    ec11KnobGroup.position.y = 0.2;
    const knob = new THREE.Mesh(
      new THREE.CylinderGeometry(0.78, 0.82, 1.45, 32),
      new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.82, roughness: 0.26 })
    );
    knob.position.y = 0.725;
    ec11KnobGroup.add(knob);

    // 旋钮顶部高亮刻度白线
    const tick = new THREE.Mesh(
      new THREE.BoxGeometry(0.08, 0.05, 0.55),
      new THREE.MeshStandardMaterial({ color: 0xf5a623, emissive: 0xf5a623, emissiveIntensity: 0.9 })
    );
    tick.position.set(0, 1.46, -0.35);
    ec11KnobGroup.add(tick);
    g.add(ec11KnobGroup);

    const hdr = createPinHeader(5, 1);
    hdr.rotation.x = Math.PI;
    hdr.position.set(0, -0.88, -0.75);
    g.add(hdr);

    registerPart(
      {
        id: "ec11",
        name: "EC11 旋转编码器 + 铝合金旋钮",
        shortLabel: "EC11 旋钮",
        pinHint: "TIM3 · PA6/PA7/PB0",
        group: "sensor",
        groupName: "面板与传感",
        model: "EC11 360° 正交编码器（带按压开关）+ Ø15mm 铝合金旋钮帽",
        dims: "模块 26 × 19 mm + 旋钮 Ø15 × H15 mm（顶盖开 Ø7mm 孔）",
        pins: "A相→PA6 · B相→PA7（TIM3硬件解码）· SW→PB0（EXTI0中断）",
        voltage: "3.3V 上拉输入",
        price: "¥6",
        tip: "拧它就能无级调光，短按开关灯、长按切换恒照度护眼模式——脱离电脑手势也能顺手盲操！",
      },
      g,
      [2.0, 8.2, 3.0],
      [0, 2.2, 0]
    );
  })();

  // === 5.15 状态 LED 指示灯（布防/报警） ===
  (function buildStatusLed() {
    const g = new THREE.Group();
    g.position.set(5.6, BASE_H + WALL, 4.4);

    const bezel = new THREE.Mesh(new THREE.CylinderGeometry(0.38, 0.42, 0.25, 20), screwMetalMat);
    bezel.position.y = 0.12;
    g.add(bezel);

    statusLedMat = new THREE.MeshStandardMaterial({
      color: 0x10b981,
      emissive: 0x10b981,
      emissiveIntensity: 1.6,
      roughness: 0.2,
    });
    statusLedMat.userData.sharedDynamic = true;
    const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.26, 16, 12), statusLedMat);
    bulb.position.y = 0.28;
    g.add(bulb);

    registerPart(
      {
        id: "status_led",
        name: "系统 / 布防状态指示灯",
        shortLabel: "状态 LED",
        pinHint: "PC5",
        group: "sensor",
        groupName: "面板与传感",
        model: "Ø5mm 面板金属导光座 LED 指示灯",
        dims: "Ø8mm 安装座（顶盖开 Ø6mm 孔）",
        pins: "I/O → STM32 PC5（正常常亮绿/布防慢闪/报警快闪）",
        voltage: "3.3V（串 220Ω 限流电阻）",
        price: "¥2",
        tip: "直观反馈台灯当前处于护眼自动、布防待机还是紧急报警状态。",
      },
      g,
      [4.2, 7.6, 3.0],
      [0, 1.1, 0]
    );
  })();

  // === 5.16 改装金属折叠台灯双节灯臂（底座法兰盘 + 4颗M4螺丝 + 双节铝臂 + 阻尼转轴） ===
  (function buildLampArm() {
    const g = new THREE.Group();
    const baseZ = -3.8;
    const baseY = BASE_H + WALL;

    // 底座金属法兰盘 + 4 颗 M4 螺丝
    const flange = new THREE.Mesh(new THREE.CylinderGeometry(2.6, 2.8, 0.45, 32), darkMetalMat);
    flange.position.set(0, baseY + 0.225, baseZ);
    g.add(flange);
    [[1.75, 1.75], [-1.75, 1.75], [1.75, -1.75], [-1.75, -1.75]].forEach(([dx, dz]) => {
      const s = createScrew(0.28, 0.16, screwMetalMat);
      s.position.set(dx, baseY + 0.48, baseZ + dz);
      g.add(s);
    });

    // 中空铝合金外壳（透视模式可变半透明，看清里面穿行的 3 根灯线！）
    armTubeMat = new THREE.MeshStandardMaterial({
      color: 0x333c4e,
      metalness: 0.78,
      roughness: 0.3,
      transparent: true,
      opacity: 0.58,
    });
    armTubeMat.userData.sharedDynamic = true;

    // 下节灯臂：从 (0, 6.55, -3.8) 略向后斜升到关节 (0, 25.5, -8.5)
    const p0 = new THREE.Vector3(0, baseY + 0.4, baseZ);
    const p1 = new THREE.Vector3(0, 25.5, -8.5);
    const p2 = new THREE.Vector3(0, 33.4, 2.8);

    function addArmSegment(a, b, r = 0.82) {
      const dir = new THREE.Vector3().subVectors(b, a);
      const len = dir.length();
      const seg = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 20), armTubeMat);
      seg.position.copy(a).add(b).multiplyScalar(0.5);
      seg.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
      g.add(seg);
    }

    addArmSegment(p0, p1, 0.88);
    addArmSegment(p1, p2, 0.76);

    // 精密阻尼转轴关节（下端底座轴 + 中间折叠轴 + 顶部灯头轴）
    [p0, p1, p2].forEach((pt, idx) => {
      const r = idx === 1 ? 1.35 : 1.05;
      const joint = new THREE.Mesh(new THREE.CylinderGeometry(r, r, 2.3, 24), aluMat);
      joint.rotation.z = Math.PI / 2;
      joint.position.copy(pt);
      g.add(joint);
      // 两侧内六角锁紧轴螺丝
      [-1.2, 1.2].forEach((sx) => {
        const s = createScrew(0.42, 0.2, screwMetalMat);
        s.rotation.z = sx > 0 ? -Math.PI / 2 : Math.PI / 2;
        s.position.set(sx, pt.y, pt.z);
        g.add(s);
      });
    });

    registerPart(
      {
        id: "lamp_arm",
        name: "改装金属折叠中空灯臂",
        shortLabel: "金属折叠灯臂",
        pinHint: "内穿 3 根灯线",
        group: "arm",
        groupName: "折叠灯臂",
        model: "成品铝合金双节折叠台灯支架（拆改灯头，底座 4×M4 螺丝锁紧）",
        dims: "下臂 195mm + 上臂 138mm（管内径 Ø12mm 中空走线）",
        pins: "内部仅穿 3 根 22AWG 硅胶线：红(12V+) / 黄(暖光W-) / 白(冷光C-)",
        voltage: "12V 灯线穿管（金属外壳建议接安全地/保持绝缘护套）",
        price: "¥45（成品改装，比纯塑料 3D 打印稳十倍）",
        tip: "开启顶部“X-Ray 透视”就能直接看清：灯臂里只有 3 根细电线从底座穿到灯头，一点都不复杂！",
      },
      g,
      [0, 7.0, -3.5],
      [2.6, 20.0, -6.0]
    );
  })();

  // === 5.17 灯头 4 层真实叠层（散热铝罩 / 导热胶 / 24灯珠双色温铝基板 / 乳白柔光扩散板） ===
  const HEAD_CENTER = new THREE.Vector3(0, 33.4, 5.2);
  const HEAD_W = 14.8; // 148mm
  const HEAD_D = 5.4;  // 54mm

  // 层 1：阳极氧化铝散热灯罩（带 7 条散热鳍片 + 4 颗端盖螺丝）
  (function buildLampHeadShell() {
    const g = new THREE.Group();
    g.position.copy(HEAD_CENTER);

    const shellMat = new THREE.MeshStandardMaterial({ color: 0x29303f, metalness: 0.78, roughness: 0.32 });
    const topBody = new THREE.Mesh(new THREE.BoxGeometry(HEAD_W, 0.9, HEAD_D), shellMat);
    topBody.position.y = 0.75;
    g.add(topBody);

    // 顶部 7 条散热鳍片
    for (let i = -3; i <= 3; i++) {
      const fin = new THREE.Mesh(new THREE.BoxGeometry(HEAD_W - 0.8, 0.24, 0.22), aluMat);
      fin.position.set(0, 1.32, i * 0.65);
      g.add(fin);
    }

    // 侧围边框（留出底部安装槽）
    const sideF = new THREE.Mesh(new THREE.BoxGeometry(HEAD_W, 1.35, 0.3), shellMat);
    sideF.position.set(0, 0.15, HEAD_D / 2 - 0.15);
    const sideB = new THREE.Mesh(new THREE.BoxGeometry(HEAD_W, 1.35, 0.3), shellMat);
    sideB.position.set(0, 0.15, -HEAD_D / 2 + 0.15);
    const sideL = new THREE.Mesh(new THREE.BoxGeometry(0.3, 1.35, HEAD_D), shellMat);
    sideL.position.set(-HEAD_W / 2 + 0.15, 0.15, 0);
    const sideR = new THREE.Mesh(new THREE.BoxGeometry(0.3, 1.35, HEAD_D), shellMat);
    sideR.position.set(HEAD_W / 2 - 0.15, 0.15, 0);
    g.add(sideF, sideB, sideL, sideR);

    // 顶部 4 颗固定螺丝
    [[-6.4, -2.0], [6.4, -2.0], [-6.4, 2.0], [6.4, 2.0]].forEach(([x, z]) => {
      const s = createScrew(0.24, 0.14, screwMetalMat);
      s.position.set(x, 1.24, z);
      g.add(s);
    });

    registerPart(
      {
        id: "head_shell",
        name: "阳极氧化铝散热灯罩外壳",
        shortLabel: "铝制散热灯罩",
        pinHint: "7 鳍片被动散热",
        group: "head",
        groupName: "灯头与光源",
        model: "成品铝制灯头外壳（带散热鳍片 + 4×M3 螺丝）",
        dims: "148 × 54 × 22 mm",
        pins: "紧贴 LED 铝基板背面导热，无风扇静音散热",
        voltage: "纯铝结构件",
        price: "含在改装金属台灯内",
        tip: "10W LED 持续工作会有温升，必须贴紧铝外壳散热，千万别用普通 PLA 塑料直接闷死灯珠！",
      },
      g,
      [0, 14.0, 2.5],
      [0, 2.4, 0]
    );
  })();

  // 层 2：12V 2835 双色温 LED 铝基板（24 颗交错暖白/冷白贴片灯珠 + 焊盘）
  (function buildLedBoard() {
    const g = new THREE.Group();
    g.position.set(HEAD_CENTER.x, HEAD_CENTER.y + 0.15, HEAD_CENTER.z);

    // 导热双面胶垫层（薄薄的浅蓝导热硅胶片）
    const thermalPad = new THREE.Mesh(
      new THREE.BoxGeometry(HEAD_W - 1.2, 0.08, HEAD_D - 1.2),
      new THREE.MeshStandardMaterial({ color: 0x60a5fa, roughness: 0.6 })
    );
    thermalPad.position.y = 0.14;
    g.add(thermalPad);

    // 银白铝基板
    const board = new THREE.Mesh(
      new THREE.BoxGeometry(HEAD_W - 0.9, 0.16, HEAD_D - 0.9),
      new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.45, roughness: 0.35 })
    );
    g.add(board);

    // 24 颗交错排列的 2835 双色温贴片灯珠（暖白 2700K 与 冷白 6500K 独立亮暗！）
    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < 12; col++) {
        const isWarm = (row + col) % 2 === 0;
        const baseColor = isWarm ? 0xffb347 : 0xe0f2fe;
        const ledMat = new THREE.MeshStandardMaterial({
          color: baseColor,
          emissive: baseColor,
          emissiveIntensity: 1.5,
          roughness: 0.2,
        });
        ledMat.userData.sharedDynamic = true;
        if (isWarm) warmLedMeshes.push(ledMat);
        else coolLedMeshes.push(ledMat);

        const smd = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.1, 0.34), ledMat);
        smd.position.set(-5.7 + col * 1.04, -0.12, row === 0 ? -0.95 : 0.95);
        g.add(smd);
      }
    }

    // 铝基板背面 V+ / W- / C- 三个镀锡焊盘
    [[-1.0, 0xef4444], [0, 0xfacc15], [1.0, 0xf8fafc]].forEach(([x, col]) => {
      const pad = new THREE.Mesh(
        new THREE.BoxGeometry(0.45, 0.1, 0.45),
        new THREE.MeshStandardMaterial({ color: col, metalness: 0.5, roughness: 0.3 })
      );
      pad.position.set(x, 0.1, -1.8);
      g.add(pad);
    });

    registerPart(
      {
        id: "led_board",
        name: "12V 双色温 2835 LED 铝基板",
        shortLabel: "双色温 LED 铝基板",
        pinHint: "3线共阳 V+/W-/C-",
        group: "head",
        groupName: "灯头与光源",
        model: "12V 2835 双色温（2700K暖白+6500K正白）8W 铝基板",
        dims: "139 × 45 × 1.6 mm（配导热双面胶贴紧铝壳）",
        pins: "V+ → 12V 总正 · W- → MOS#1 OUT- · C- → MOS#2 OUT-",
        voltage: "12V 恒压双路低侧 20kHz PWM 调光",
        price: "¥16",
        tip: "注意看爆炸拆解后的灯珠阵列：12 颗暖珠 + 12 颗冷珠交替排布！拖动右侧色温滑块，你可以肉眼看到暖珠和冷珠分别变亮变暗！",
      },
      g,
      [0, 10.6, 2.5],
      [7.6, 0.4, 0]
    );
  })();

  // 层 3：乳白亚克力柔光扩散板 + 真实桌面光锥
  (function buildDiffuser() {
    const g = new THREE.Group();
    g.position.set(HEAD_CENTER.x, HEAD_CENTER.y - 0.55, HEAD_CENTER.z);

    diffuserMat = new THREE.MeshStandardMaterial({
      color: 0xfff3dc,
      emissive: 0xffd296,
      emissiveIntensity: 1.25,
      roughness: 0.25,
      transparent: true,
      opacity: 0.92,
    });
    diffuserMat.userData.sharedDynamic = true;

    const plate = new THREE.Mesh(new THREE.BoxGeometry(HEAD_W - 0.65, 0.22, HEAD_D - 0.65), diffuserMat);
    g.add(plate);

    // 柔和体积光锥（模拟桌面照度光斑）
    beamMat = new THREE.MeshBasicMaterial({
      color: 0xffd296,
      transparent: true,
      opacity: 0.09,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    beamMat.userData.sharedDynamic = true;
    const beam = new THREE.Mesh(new THREE.ConeGeometry(16, 32.5, 32, 1, true), beamMat);
    beam.position.set(0, -16.4, 0.5);
    g.add(beam);

    registerPart(
      {
        id: "diffuser",
        name: "2.5mm 乳白亚克力柔光扩散板",
        shortLabel: "柔光扩散板",
        pinHint: "无眩光 AA 级护眼",
        group: "head",
        groupName: "灯头与光源",
        model: "2.5mm 雾面乳白 PMAA 匀光扩散板（透光率 ~78%）",
        dims: "141 × 47 × 2.5 mm（卡入灯头下沿槽）",
        pins: "纯光学组件（把点状灯珠均匀混光成柔和面光源）",
        voltage: "无电连接",
        price: "¥9",
        tip: "没有扩散板直视 2835 灯珠会非常刺眼且冷暖混色不均；加上乳白扩散板后瞬间变成专业护眼台灯的均匀柔光！",
      },
      g,
      [0, 7.0, 2.5],
      [-7.6, -0.4, 0]
    );
  })();

  // === 5.18 外设生态：桌面 1080P USB 手势摄像头（可开关显隐） ===
  (function buildUsbCamera() {
    const g = new THREE.Group();
    g.position.set(16.5, 0, -4.5);
    g.rotation.y = -0.58;
    cameraRigGroup = g;

    // 底座 + 支架杆
    const stand = new THREE.Mesh(new THREE.CylinderGeometry(2.2, 2.5, 0.4, 24), darkMetalMat);
    stand.position.y = 0.2;
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.32, 12.5, 16), aluMat);
    pole.position.y = 6.4;
    g.add(stand, pole);

    // 摄像头机身
    const camBody = new THREE.Mesh(new THREE.BoxGeometry(4.6, 2.2, 2.1), blackPlasticMat);
    camBody.position.set(0, 13.0, 0);
    g.add(camBody);

    // 镜头圆环 + 镀膜玻璃
    const lensRing = new THREE.Mesh(new THREE.CylinderGeometry(0.85, 0.9, 0.5, 24), aluMat);
    lensRing.rotation.x = Math.PI / 2;
    lensRing.position.set(0, 13.0, 1.15);
    const lensGlass = new THREE.Mesh(
      new THREE.CylinderGeometry(0.62, 0.62, 0.12, 24),
      new THREE.MeshPhysicalMaterial({ color: 0x1e3a8a, metalness: 0.6, roughness: 0.08 })
    );
    lensGlass.rotation.x = Math.PI / 2;
    lensGlass.position.set(0, 13.0, 1.38);
    // 绿色工作指示灯
    const camLed = new THREE.Mesh(
      new THREE.SphereGeometry(0.14, 12, 12),
      new THREE.MeshStandardMaterial({ color: 0x10b981, emissive: 0x10b981, emissiveIntensity: 1.6 })
    );
    camLed.position.set(1.4, 13.4, 1.08);
    g.add(lensRing, lensGlass, camLed);

    registerPart(
      {
        id: "usb_camera",
        name: "1080P 免驱 USB 手势摄像头",
        shortLabel: "1080P 视觉摄像头",
        pinHint: "PC MediaPipe",
        group: "core",
        groupName: "PC 视觉生态",
        model: "1080P 广角免驱 USB 摄像头（配桌面小支架）",
        dims: "机身 46 × 22 × 21 mm（直插 PC USB 口）",
        pins: "PC 运行 MediaPipe 识别 5 大手势 → Wi-Fi/USB 发 CMD 指令给台灯",
        voltage: "PC USB 5V 供电",
        price: "¥69（京东自营）",
        tip: "手势识别跑在电脑上，电脑就像智能遥控器；通过 ESP32 Wi-Fi 或 USB 串口把指令发给台灯，完全不给 STM32 塞重算力负担！",
      },
      g,
      [5.5, 0, -2.5],
      [0, 15.2, 0]
    );
  })();

  // ---------------------- 6. 构建全系统真实 3D 彩色物理接线束 ----------------------
  function addWire(category, pointsArr, colorHex, radius = 0.11, withFlow = false, flowColor = null) {
    const pts = pointsArr.map((p) => new THREE.Vector3(p[0], p[1], p[2]));
    const curve = new THREE.CatmullRomCurve3(pts, false, "catmullrom", 0.25);
    const geo = new THREE.TubeGeometry(curve, 36, radius, 8, false);
    const mat = new THREE.MeshStandardMaterial({
      color: colorHex,
      emissive: colorHex,
      emissiveIntensity: 0.15,
      roughness: 0.45,
      metalness: 0.15,
      transparent: true,
      opacity: 0.95,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.castShadow = false;
    mesh.userData.wireCat = category;
    scene.add(mesh);
    wireGroups[category].push(mesh);

    if (withFlow) {
      const pCount = 5;
      for (let i = 0; i < pCount; i++) {
        const dot = new THREE.Mesh(
          new THREE.SphereGeometry(radius * 1.75, 10, 10),
          new THREE.MeshBasicMaterial({ color: flowColor || colorHex })
        );
        scene.add(dot);
        flowParticles.push({
          mesh: dot,
          curve,
          category,
          t: i / pCount,
          speed: category === "pwm" ? 0.38 : 0.24,
        });
      }
    }
    return mesh;
  }

  // (1) 电源网络（红 12V+ / 橙 5V / 黑 星型共地 GND）
  // 12V DC母座 -> INA219 -> WAGO 12V+ 汇流排
  addWire("power", [[9.6, 2.0, -3.2], [8.8, 1.5, -2.5], [7.9, 1.5, -2.1]], 0xef4444, 0.14, true, 0xfca5a5);
  addWire("power", [[7.5, 1.5, -2.1], [7.5, 1.3, 0.1], [8.0, 1.3, 0.8]], 0xef4444, 0.14, true, 0xfca5a5);
  // WAGO 12V+ -> MP1584EN 降压输入
  addWire("power", [[8.5, 1.3, 0.8], [9.2, 1.2, -1.8], [8.6, 1.3, -4.1]], 0xef4444, 0.12);
  // WAGO 12V+ -> 灯臂管内直上灯头 V+（红线！）
  addWire(
    "power",
    [[7.4, 1.3, 0.8], [5.8, 1.6, -2.8], [0.22, 6.2, -3.8], [0.22, 25.5, -8.5], [0.22, 33.4, 2.8], [-1.0, 33.6, 3.4]],
    0xef4444,
    0.13,
    true,
    0xf87171
  );
  // MP1584EN 5V 输出 -> STM32 5V & ESP32 5V & 雷达 5V（橙色）
  addWire("power", [[6.7, 1.3, -4.1], [5.5, 1.2, -5.2], [-2.5, 1.2, -2.5], [-4.0, 1.5, -1.5]], 0xf97316, 0.11, true, 0xfdba74);
  addWire("power", [[6.7, 1.3, -4.1], [6.2, 1.2, 1.8], [4.6, 1.5, 3.0]], 0xf97316, 0.1);
  // 星型共地 GND（黑色）：DC负 -> WAGO GND排 -> MOS#1/MOS#2/STM32/ESP32
  addWire("power", [[9.6, 1.6, -3.2], [9.4, 1.1, 0.2], [8.5, 1.2, 2.2]], 0x334155, 0.14);
  addWire("power", [[7.6, 1.2, 2.2], [5.8, 1.1, -1.6], [5.2, 1.3, -1.6]], 0x334155, 0.12);
  addWire("power", [[7.6, 1.2, 2.2], [6.1, 1.1, -3.9], [5.2, 1.3, -3.9]], 0x334155, 0.12);
  addWire("power", [[7.4, 1.2, 2.2], [1.2, 1.0, 2.4], [-2.5, 1.4, 2.8]], 0x334155, 0.12);

  // (2) 20kHz PWM 控制与大电流回流线（黄=暖光 PA0/W-，白=冷光 PA1/C-）
  // STM32 PA0 -> MOS#1 TRIG
  addWire("pwm", [[-2.0, 1.5, -1.5], [0.8, 1.5, -3.6], [2.9, 1.4, -4.4]], 0xfacc15, 0.1, true, 0xfef08a);
  // STM32 PA1 -> MOS#2 TRIG
  addWire("pwm", [[-1.6, 1.5, -1.5], [1.2, 1.5, -2.1], [2.9, 1.4, -2.1]], 0xe0f2fe, 0.1, true, 0x7dd3fc);
  // MOS#1 OUT- -> 灯臂穿管直上灯头暖光 W-（黄线！）
  addWire(
    "pwm",
    [[3.0, 1.5, -3.7], [1.6, 2.2, -3.9], [-0.18, 6.2, -3.8], [-0.18, 25.5, -8.5], [-0.18, 33.4, 2.8], [0.0, 33.6, 3.4]],
    0xfacc15,
    0.13,
    true,
    0xfde047
  );
  // MOS#2 OUT- -> 灯臂穿管直上灯头冷光 C-（白蓝线！）
  addWire(
    "pwm",
    [[3.0, 1.5, -1.4], [1.2, 2.0, -2.8], [0.0, 6.2, -3.55], [0.0, 25.5, -8.25], [0.0, 33.4, 3.05], [1.0, 33.6, 3.4]],
    0xe0f2fe,
    0.13,
    true,
    0x38bdf8
  );

  // (3) I2C1 共享总线 PB6/PB7（紫色）：STM32 -> OLED -> BH1750 -> INA219
  addWire("i2c", [[-4.5, 1.6, 3.4], [-5.6, 3.4, 3.4], [-5.6, 5.5, 3.3]], 0xa855f7, 0.095, true, 0xd8b4fe);
  addWire("i2c", [[-5.2, 5.2, 3.3], [-3.2, 5.0, 3.6], [-1.5, 5.5, 3.8]], 0xa855f7, 0.095);
  addWire("i2c", [[-1.5, 5.2, 3.8], [2.4, 3.2, 0.5], [7.7, 1.5, -0.7]], 0xa855f7, 0.09);

  // (4) UART2 (ESP32) + 雷达 (PB12) + EC11 (PA6/PA7/PB0) + 蜂鸣器 (PC4)（青色）
  addWire("uart", [[-0.4, 1.5, 2.5], [1.8, 1.4, 3.2], [3.5, 1.5, 3.4]], 0x38bdf8, 0.1, true, 0x7dd3fc);
  addWire("uart", [[-2.4, 1.5, 3.5], [-1.6, 2.2, 5.5], [-1.0, 2.6, 6.6]], 0x22d3ee, 0.09);
  addWire("uart", [[-1.2, 1.5, 3.4], [1.0, 3.4, 3.6], [2.5, 4.9, 3.6]], 0x34d399, 0.09);
  addWire("uart", [[-0.5, 1.5, 3.4], [0.6, 1.4, 4.8], [1.1, 1.3, 5.4]], 0xf43f5e, 0.085);

  // ---------------------- 7. 动态刷新 OLED / 双色温灯珠 / 桌面光斑 ----------------------
  function cctToRgb(kelvin) {
    const t = Math.max(0, Math.min(1, (kelvin - 2700) / (6500 - 2700)));
    const r = Math.round(255 - t * 35);
    const g = Math.round(182 + t * 56);
    const b = Math.round(98 + t * 157);
    return { r, g, b, alphaCool: t, alphaWarm: 1 - t };
  }

  function updateOledCanvas() {
    if (!oledCtx) return;
    const ctx = oledCtx;
    ctx.fillStyle = "#040812";
    ctx.fillRect(0, 0, 256, 128);

    // 顶部黄字区（模拟经典黄蓝双色 0.96 OLED）
    ctx.fillStyle = "#facc15";
    ctx.font = "bold 20px Consolas";
    const modeTxt = state.pidEnabled ? "AUTO-PID" : "MANUAL";
    ctx.fillText(`SL-v2  ${modeTxt}`, 10, 24);
    ctx.fillRect(8, 30, 240, 2);

    // 下部青蓝字区
    ctx.fillStyle = "#38bdf8";
    ctx.font = "bold 26px Consolas";
    ctx.fillText(state.powerOn ? `${Math.round(state.currentLux)} Lux` : "STANDBY", 10, 64);

    ctx.font = "18px Consolas";
    ctx.fillStyle = "#93c5fd";
    ctx.fillText(`BRT:${state.powerOn ? Math.round(state.brightness) : 0}%  ${state.cct}K`, 10, 94);
    ctx.fillText(`RADAR:IN   WIFI:OK`, 10, 120);

    oledTexture.needsUpdate = true;
  }

  function updateLightingVisuals() {
    const { r, g, b, alphaCool, alphaWarm } = cctToRgb(state.cct);
    const brtRatio = state.powerOn ? state.brightness / 100 : 0;
    // Gamma 2.2 感知亮度映射
    const gammaRatio = Math.pow(brtRatio, 1.35);
    const col = new THREE.Color(r / 255, g / 255, b / 255);

    // 更新扩散板与光锥
    if (diffuserMat) {
      diffuserMat.emissive.copy(col);
      diffuserMat.emissiveIntensity = state.powerOn ? 0.25 + gammaRatio * 2.1 : 0.02;
    }
    if (beamMat) {
      beamMat.color.copy(col);
      beamMat.opacity = state.powerOn ? (state.theme === "dark" ? 0.015 + gammaRatio * 0.065 : 0.008 + gammaRatio * 0.03) : 0;
    }

    lampSpot.color.copy(col);
    lampSpot.intensity = state.powerOn ? 0.3 + gammaRatio * 3.6 : 0;

    // 独立控制暖珠(2700K)与冷珠(6500K)的真实明暗！
    const wDuty = brtRatio * alphaWarm;
    const cDuty = brtRatio * alphaCool;
    warmLedMeshes.forEach((m) => (m.emissiveIntensity = state.powerOn ? 0.15 + wDuty * 3.0 : 0.02));
    coolLedMeshes.forEach((m) => (m.emissiveIntensity = state.powerOn ? 0.15 + cDuty * 3.0 : 0.02));

    // MOSFET 指示灯随对应通道 PWM 亮度变化
    mosLedMeshes.forEach((item) => {
      const d = item.id === "mos_warm" ? wDuty : cDuty;
      item.mat.emissiveIntensity = state.powerOn ? 0.1 + d * 2.4 : 0.05;
    });

    // EC11 旋钮随亮度同步旋转
    if (ec11KnobGroup) {
      ec11KnobGroup.rotation.y = -(state.brightness / 100) * Math.PI * 1.65;
    }

    // 更新底部遥测栏
    const wPct = Math.round(wDuty * 100);
    const cPct = Math.round(cDuty * 100);
    const watts = (state.powerOn ? 1.1 + brtRatio * 7.2 : 0.8).toFixed(1);
    document.getElementById("telemetryStrip").textContent =
      `LUX: ${Math.round(state.currentLux)} | W-PWM: ${wPct}% | C-PWM: ${cPct}% | ${watts}W`;

    updateOledCanvas();
  }

  // ---------------------- 8. 部件清单、选中高亮、详情卡渲染 ----------------------
  const partsListEl = document.getElementById("partsList");
  document.getElementById("partsCount").textContent = `${partsRegistry.length} 件`;

  function renderPartsList() {
    partsListEl.innerHTML = "";
    const filtered = partsRegistry.filter(
      (p) => state.activeFilterGroup === "all" || p.group === state.activeFilterGroup
    );
    filtered.forEach((p) => {
      const div = document.createElement("div");
      div.className = "part-item" + (state.selectedPartId === p.id ? " active" : "");
      div.innerHTML = `
        <div class="part-row-top">
          <span class="part-name">${p.name}</span>
          <span class="part-dim">${p.price.split("（")[0]}</span>
        </div>
        <div class="part-row-sub">
          <span>${p.pinHint || p.groupName}</span>
          <span>${p.groupName}</span>
        </div>
      `;
      div.addEventListener("click", () => selectPart(p.id, true));
      partsListEl.appendChild(div);
    });
  }

  function applyHighlight(selectedId, stepHighlightIds = null) {
    partsRegistry.forEach((p) => {
      const isSelected = p.id === selectedId;
      const inStep = stepHighlightIds ? stepHighlightIds.includes(p.id) : true;

      p.labelEl.classList.toggle("active", isSelected);

      p.meshes.forEach((m) => {
        forEachMaterial(m, (mat) => {
          if (!mat || mat.userData?.sharedDynamic) return;
          if (isSelected) {
            if (mat.emissive) {
              mat.emissive.setHex(0xf5a623);
              mat.emissiveIntensity = 0.42;
            }
            mat.transparent = mat.userData.origTransparent;
            mat.opacity = mat.userData.origOpacity;
          } else if (stepHighlightIds && !inStep) {
            if (mat.emissive) {
              mat.emissive.copy(mat.userData.origEmissive);
              mat.emissiveIntensity = mat.userData.origEmissiveIntensity;
            }
            mat.transparent = true;
            mat.opacity = Math.min(mat.userData.origOpacity, 0.14);
          } else {
            if (mat.emissive) {
              mat.emissive.copy(mat.userData.origEmissive);
              mat.emissiveIntensity = mat.userData.origEmissiveIntensity;
            }
            if (acrylicMeshes.includes(m)) {
              mat.transparent = true;
              mat.opacity = state.xray ? 0.24 : 0.72;
            } else {
              mat.transparent = mat.userData.origTransparent;
              mat.opacity = mat.userData.origOpacity;
            }
          }
        });
      });
    });
  }

  function selectPart(id, focusCamera = false) {
    state.selectedPartId = id;
    state.guideStep = -1;
    document.getElementById("stepCounter").textContent = "自由浏览";
    applyHighlight(id, null);
    renderPartsList();

    const p = partsRegistry.find((item) => item.id === id);
    if (!p) return;

    document.getElementById("detailTitle").textContent = p.name;
    document.getElementById("detailGroup").textContent = p.groupName;
    document.getElementById("detailKv").innerHTML = `
      <span class="kv-k">采购型号</span><span class="kv-v">${p.model}</span>
      <span class="kv-k">实物尺寸</span><span class="kv-v mono">${p.dims}</span>
      <span class="kv-k">冻结引脚</span><span class="kv-v mono">${p.pins}</span>
      <span class="kv-k">供电要求</span><span class="kv-v">${p.voltage}</span>
      <span class="kv-k">参考单价</span><span class="kv-v">${p.price}</span>
    `;
    document.getElementById("detailTip").innerHTML = `💡 <b>装机与防坑指南</b>：${p.tip}`;

    if (focusCamera) {
      const box = new THREE.Box3().setFromObject(p.obj);
      const center = box.getCenter(new THREE.Vector3());
      const size = box.getSize(new THREE.Vector3()).length();
      const dist = Math.max(11, Math.min(28, size * 1.8));
      flyTo([center.x + dist * 0.65, center.y + dist * 0.55, center.z + dist * 0.75], [center.x, center.y, center.z]);
    }
  }

  // ---------------------- 9. 乐高式 6 步现实装机引导 ----------------------
  const assemblySteps = [
    {
      title: "第 1 步 / 6：底座配重与固定电源总汇流",
      desc: "先在 210×150mm 亚克力底板后部固定 450g 配重钢块（贴青稞纸防短路），右侧壁装 12V DC 母座，内放 2 排 WAGO 5孔端子与 MP1584EN 固定 5V 降压板。通 12V 后先拿万用表确认降压输出为 5.0V±0.1V！",
      parts: ["base_box", "counterweight", "power_hub", "buck_5v", "ina219"],
      wire: "power",
      explode: 0.22,
      cam: [[22, 19, 18], [5, 2, -1]],
    },
    {
      title: "第 2 步 / 6：装入 STM32F407 与双路 MOSFET 驱动",
      desc: "用 M3 尼龙隔离柱把 STM32F407 架空锁在左中区、两片 AOD4184 MOSFET 锁在右后区；按冻结引脚连 PA0→暖光 MOS#1、PA1→冷光 MOS#2，所有板子 GND 统一接入 WAGO 共地排！",
      parts: ["base_box", "stm32", "mos_warm", "mos_cool", "power_hub"],
      wire: "pwm",
      explode: 0.18,
      cam: [[15, 22, 16], [0, 2, -1]],
    },
    {
      title: "第 3 步 / 6：改装灯头、穿入 3 根灯线点亮双色温",
      desc: "把 12V 双色温 LED 铝基板用导热胶贴进铝灯罩，焊好红(V+)/黄(W-)/白(C-)三根硅胶线穿过金属折叠灯臂连回底座（红接12V+，黄/白分别拧进 MOS#1/#2 的 OUT-），盖上柔光扩散板即可测试 20kHz 调光！",
      parts: ["lamp_arm", "head_shell", "led_board", "diffuser", "mos_warm", "mos_cool"],
      wire: "pwm",
      explode: 0.45,
      cam: [[22, 34, 24], [0, 26, 2]],
    },
    {
      title: "第 4 步 / 6：接上共享 I2C1 总线（BH1750 + OLED + INA219）",
      desc: "将 STM32 的 PB6(SCL) / PB7(SDA) 与 3.3V/GND 并联到 OLED(0x3C)、BH1750(0x23) 和 INA219(0x40)，四根杜邦线一插，立刻跑通 BH1750 恒照度 PID 闭环与屏幕实时显示！",
      parts: ["stm32", "oled", "bh1750", "ina219"],
      wire: "i2c",
      explode: 0.28,
      cam: [[-14, 18, 20], [-2, 4, 2]],
    },
    {
      title: "第 5 步 / 6：装入 ESP32 无线网关、雷达与旋钮",
      desc: "右前区装 ESP32（金色天线端朝外防屏蔽，接 PA2/PA3）、正前内壁热熔胶立贴 LD2410C 毫米波雷达（接 PB12，穿透亚克力免开孔）、顶盖锁紧 EC11 旋钮（PA6/PA7/PB0）与蜂鸣器（PC4）。",
      parts: ["stm32", "esp32", "radar", "ec11", "buzzer", "status_led"],
      wire: "uart",
      explode: 0.25,
      cam: [[16, 17, 23], [2, 4, 4]],
    },
    {
      title: "第 6 步 / 6：拧紧顶盖 4 颗 M3 螺丝，接入 PC 摄像头联调！",
      desc: "合上透明亚克力顶盖、拧紧四角 M3 螺丝与金属灯臂法兰盘，旁边放好 1080P USB 摄像头运行 Flask 视觉引擎——整套“手势无级调光 + 恒照度护眼 + 毫米波入座唤醒”满血落地！",
      parts: partsRegistry.map((p) => p.id),
      wire: "all",
      explode: 0,
      cam: [[38, 30, 50], [1.5, 16.5, 0]],
    },
  ];

  function applyGuideStep(idx) {
    if (idx < 0 || idx >= assemblySteps.length) {
      state.guideStep = -1;
      document.getElementById("stepCounter").textContent = "自由浏览";
      document.getElementById("stepTitle").textContent = "点击“下一步”按真实顺序逐层装机";
      document.getElementById("stepDesc").textContent =
        "按 6 个物理装配阶段逐步高亮对应器件与接线，直接给线下队友当“防烧板装机说明书”使用。";
      applyHighlight(state.selectedPartId, null);
      setWireFilter("all");
      return;
    }
    state.guideStep = idx;
    state.selectedPartId = null;
    const s = assemblySteps[idx];
    document.getElementById("stepCounter").textContent = `Step ${idx + 1}/6`;
    document.getElementById("stepTitle").textContent = s.title;
    document.getElementById("stepDesc").textContent = s.desc;
    setExplodeTarget(s.explode);
    setWireFilter(s.wire);
    applyHighlight(null, s.parts);
    flyTo(s.cam[0], s.cam[1]);
    renderPartsList();
  }

  // ---------------------- 10. 接线过滤、X-Ray、双主题切换 ----------------------
  function setWireFilter(cat) {
    state.wireFilter = cat;
    document.querySelectorAll(".wire-pill").forEach((el) => {
      el.classList.toggle("active", el.dataset.wire === cat);
    });
    Object.entries(wireGroups).forEach(([k, meshes]) => {
      const show = cat === "all" || cat === k;
      meshes.forEach((m) => {
        m.visible = true;
        m.material.opacity = show ? 0.96 : 0.08;
        m.material.emissiveIntensity = show && cat !== "all" ? 0.65 : 0.15;
      });
    });
  }

  function setExplodeTarget(val01) {
    state.explodeTarget = Math.max(0, Math.min(1, val01));
    const pct = Math.round(state.explodeTarget * 100);
    document.getElementById("sliderExplode").value = pct;
    document.getElementById("valExplode").textContent = `${pct}%`;
    document.getElementById("btnExplodeToggle").textContent = state.explodeTarget > 0.5 ? "一键组装" : "一键拆解";
  }

  function applyTheme(mode) {
    state.theme = mode;
    const isLight = mode === "light";
    document.body.classList.toggle("theme-light", isLight);
    document.getElementById("btnTheme").textContent = isLight ? "深色科技" : "浅色白模";

    const bgHex = isLight ? 0xe9edf3 : 0x080b12;
    scene.background.setHex(bgHex);
    scene.fog.color.setHex(bgHex);
    scene.fog.density = isLight ? 0.004 : 0.0085;

    deskMat.color.setHex(isLight ? 0xf1f5f9 : 0x0e1420);
    hemiLight.intensity = isLight ? 1.15 : 0.72;
    keyLight.intensity = isLight ? 1.2 : 1.05;

    scene.remove(gridHelper);
    gridHelper = new THREE.GridHelper(64, 64, isLight ? 0x94a3b8 : 0x334155, isLight ? 0xcbd5e1 : 0x1e293b);
    gridHelper.position.y = 0.01;
    scene.add(gridHelper);
    updateLightingVisuals();
  }

  function applyXray(enabled) {
    state.xray = enabled;
    document.getElementById("btnXray").classList.toggle("active", enabled);
    acrylicMeshes.forEach((m) => (m.material.opacity = enabled ? 0.24 : 0.72));
    if (armTubeMat) armTubeMat.opacity = enabled ? 0.48 : 1.0;
  }

  // ---------------------- 11. 绑定全部 UI 事件与射线拾取 ----------------------
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let downPos = { x: 0, y: 0 };

  renderer.domElement.addEventListener("pointerdown", (e) => {
    downPos = { x: e.clientX, y: e.clientY };
  });

  renderer.domElement.addEventListener("pointerup", (e) => {
    const dx = e.clientX - downPos.x;
    const dy = e.clientY - downPos.y;
    if (Math.hypot(dx, dy) > 6) return; // 拖拽旋转不触发点击

    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);

    const hits = raycaster.intersectObjects(clickableMeshes, false);
    if (hits.length > 0) {
      // 透视模式下优先命中盒内实体板卡而非外层透明亚克力
      let chosen = hits[0];
      if (state.xray) {
        const innerHit = hits.find((h) => !acrylicMeshes.includes(h.object));
        if (innerHit) chosen = innerHit;
      }
      const partId = chosen.object.userData.partId;
      if (partId) selectPart(partId, false);
    }
  });

  // 顶部快捷视角
  document.getElementById("btnViewOverview").onclick = () => flyTo([38, 30, 50], [1.5, 16.5, 0]);
  document.getElementById("btnViewBase").onclick = () => flyTo([16, 20, 18], [0, 3, 0]);
  document.getElementById("btnViewHead").onclick = () => flyTo([16, 37, 17], [0, 33, 5]);
  document.getElementById("btnViewWiring").onclick = () => flyTo([0.5, 32, 6], [0, 2, 0]);

  document.getElementById("btnXray").onclick = () => applyXray(!state.xray);
  document.getElementById("btnLabels").onclick = (e) => {
    state.showLabels = !state.showLabels;
    e.currentTarget.classList.toggle("active", state.showLabels);
  };
  document.getElementById("btnCameraObj").onclick = (e) => {
    state.showCameraObj = !state.showCameraObj;
    e.currentTarget.classList.toggle("active", state.showCameraObj);
    if (cameraRigGroup) cameraRigGroup.visible = state.showCameraObj;
    const camEntry = partsRegistry.find((p) => p.id === "usb_camera");
    if (camEntry) camEntry.labelEl.style.visibility = state.showCameraObj ? "visible" : "hidden";
  };
  document.getElementById("btnTheme").onclick = () => applyTheme(state.theme === "dark" ? "light" : "dark");

  let panelsCollapsed = false;
  document.getElementById("btnTogglePanels").onclick = (e) => {
    panelsCollapsed = !panelsCollapsed;
    document.getElementById("sidebarLeft").classList.toggle("collapsed", panelsCollapsed);
    document.getElementById("sidebarRight").classList.toggle("collapsed", panelsCollapsed);
    e.currentTarget.classList.toggle("active", panelsCollapsed);
    e.currentTarget.textContent = panelsCollapsed ? "展开面板" : "纯净视角";
  };

  // 分组筛选
  document.querySelectorAll("#filterTabs .filter-chip").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll("#filterTabs .filter-chip").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.activeFilterGroup = btn.dataset.group;
      renderPartsList();
    };
  });

  // 电源、亮度、色温、PID 与雷达模拟
  document.getElementById("btnPower").onclick = (e) => {
    state.powerOn = !state.powerOn;
    e.currentTarget.classList.toggle("active", state.powerOn);
    e.currentTarget.textContent = state.powerOn ? "● 已通电点亮" : "○ 已关灯待机";
    updateLightingVisuals();
  };

  document.getElementById("sliderBright").oninput = (e) => {
    state.pidEnabled = false;
    document.getElementById("btnPidSim").classList.remove("active");
    state.brightness = Number(e.target.value);
    document.getElementById("valBright").textContent = `${state.brightness}%`;
    updateLightingVisuals();
  };

  document.getElementById("sliderCct").oninput = (e) => {
    state.cct = Number(e.target.value);
    document.getElementById("valCct").textContent = `${state.cct} K`;
    updateLightingVisuals();
  };

  document.getElementById("btnPidSim").onclick = (e) => {
    state.pidEnabled = !state.pidEnabled;
    e.currentTarget.classList.toggle("active", state.pidEnabled);
    updateOledCanvas();
  };

  let darkPhase = false;
  document.getElementById("btnEnvDisturb").onclick = (e) => {
    darkPhase = !darkPhase;
    state.ambientLux = darkPhase ? 35 : 240;
    state.pidEnabled = true;
    document.getElementById("btnPidSim").classList.add("active");
    e.currentTarget.textContent = darkPhase ? "☀️ 模拟拉窗帘变亮" : "🌙 模拟环境骤暗";
  };

  document.getElementById("btnRadarWave").onclick = (e) => {
    state.radarWave = !state.radarWave;
    e.currentTarget.classList.toggle("active", state.radarWave);
    radarRings.forEach((r) => (r.visible = state.radarWave));
  };

  document.getElementById("btnCurrentFlow").onclick = (e) => {
    state.currentFlow = !state.currentFlow;
    e.currentTarget.classList.toggle("active", state.currentFlow);
    flowParticles.forEach((p) => (p.mesh.visible = state.currentFlow));
  };

  document.querySelectorAll(".wire-pill").forEach((pill) => {
    pill.onclick = () => setWireFilter(pill.dataset.wire);
  });

  // 装机引导按钮
  document.getElementById("btnStepNext").onclick = () => {
    const next = state.guideStep < assemblySteps.length - 1 ? state.guideStep + 1 : 0;
    applyGuideStep(next);
  };
  document.getElementById("btnStepPrev").onclick = () => {
    const prev = state.guideStep > 0 ? state.guideStep - 1 : assemblySteps.length - 1;
    applyGuideStep(prev);
  };
  document.getElementById("btnStepReset").onclick = () => applyGuideStep(-1);

  // 底部爆炸控制
  document.getElementById("sliderExplode").oninput = (e) => {
    setExplodeTarget(Number(e.target.value) / 100);
  };
  document.getElementById("btnExplodeToggle").onclick = () => {
    setExplodeTarget(state.explodeTarget > 0.5 ? 0 : 1);
  };
  document.getElementById("btnResetAll").onclick = () => {
    state.selectedPartId = null;
    applyGuideStep(-1);
    setExplodeTarget(0);
    setWireFilter("all");
    flyTo([38, 30, 50], [1.5, 16.5, 0]);
    renderPartsList();
  };

  window.addEventListener("keydown", (e) => {
    if (e.code === "Space" && e.target.tagName !== "INPUT") {
      e.preventDefault();
      setExplodeTarget(state.explodeTarget > 0.5 ? 0 : 1);
    } else if (e.key === "r" || e.key === "R") {
      document.getElementById("btnResetAll").click();
    }
  });

  window.addEventListener("resize", () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  // ---------------------- 12. 实时物理闭环与 60fps 主渲染循环 ----------------------
  const tempVec = new THREE.Vector3();
  let lastPidTick = 0;

  function animate(now) {
    requestAnimationFrame(animate);
    const dt = 0.016;
    state.time += dt;

    // 1. 相机平滑 flyTo
    if (camAnim) {
      camAnim.t = Math.min(1, camAnim.t + 0.045);
      const ease = 1 - Math.pow(1 - camAnim.t, 3);
      camera.position.lerpVectors(camAnim.startPos, camAnim.endPos, ease);
      controls.target.lerpVectors(camAnim.startTarget, camAnim.endTarget, ease);
      if (camAnim.t >= 1) camAnim = null;
    }
    controls.update();

    // 2. 平滑插值爆炸拆解位置
    state.explodeCurrent += (state.explodeTarget - state.explodeCurrent) * 0.1;
    partsRegistry.forEach((p) => {
      p.obj.position.copy(p.basePos).addScaledVector(p.explodeVec, state.explodeCurrent);
    });

    // 3. PID 恒照度闭环步进（每 120ms 收敛一次）
    if (now - lastPidTick > 120) {
      lastPidTick = now;
      const lampContrib = state.powerOn ? state.brightness * 4.85 : 0;
      state.currentLux += (state.ambientLux + lampContrib - state.currentLux) * 0.35;
      if (state.powerOn && state.pidEnabled) {
        const err = state.targetLux - state.currentLux;
        if (Math.abs(err) >= 15) {
          state.brightness = Math.max(5, Math.min(100, state.brightness + err * 0.045));
          document.getElementById("sliderBright").value = Math.round(state.brightness);
          document.getElementById("valBright").textContent = `${Math.round(state.brightness)}%`;
        }
      }
      updateLightingVisuals();
    }

    // 4. 毫米波雷达穿透波纹动画
    if (state.radarWave) {
      radarRings.forEach((r) => {
        const p = (state.time * 0.65 + r.userData.phase) % 1;
        const sc = 0.6 + p * 5.2;
        r.scale.set(sc, sc, 1);
        r.position.z = 0.4 + p * 5.5;
        r.material.opacity = (1 - p) * 0.55;
      });
    }

    // 5. PWM 与电源流动粒子动画
    const showFlowNow = state.currentFlow && state.powerOn && state.explodeCurrent < 0.15;
    flowParticles.forEach((fp) => {
      const catOk = state.wireFilter === "all" || state.wireFilter === fp.category;
      fp.mesh.visible = showFlowNow && catOk;
      if (fp.mesh.visible) {
        const speedMul = fp.category === "pwm" ? 0.4 + (state.brightness / 100) * 1.3 : 0.8;
        fp.t = (fp.t + dt * fp.speed * speedMul) % 1;
        fp.curve.getPointAt(fp.t, fp.mesh.position);
      }
    });

    // 6. MCU 心跳灯与 Wi-Fi 灯微呼吸
    if (mcuRunLedMat) mcuRunLedMat.emissiveIntensity = 0.6 + Math.sin(state.time * 5.0) * 0.9;
    if (espLedMat) espLedMat.emissiveIntensity = 0.7 + Math.sin(state.time * 3.1 + 1.2) * 0.8;
    if (statusLedMat) statusLedMat.emissiveIntensity = 0.9 + Math.sin(state.time * 2.2) * 0.6;

    // 7. 投影更新 3D 悬浮标签位置（默认仅显示当前选中/装机步骤部件，避免重叠；开启“3D 标注”可全显）
    const w = window.innerWidth;
    const h = window.innerHeight;
    partsRegistry.forEach((p) => {
      const wantThisLabel =
        p.obj.visible &&
        (state.showLabels ||
          state.selectedPartId === p.id ||
          (state.guideStep >= 0 && assemblySteps[state.guideStep].parts.includes(p.id)));
      if (!wantThisLabel) {
        p.labelEl.style.opacity = "0";
        p.labelEl.style.pointerEvents = "none";
        return;
      }
      tempVec.copy(p.obj.position).add(p.labelOffset);
      tempVec.project(camera);
      if (tempVec.z > 1) {
        p.labelEl.style.opacity = "0";
        p.labelEl.style.pointerEvents = "none";
      } else {
        const sx = (tempVec.x * 0.5 + 0.5) * w;
        const sy = (-tempVec.y * 0.5 + 0.5) * h;
        p.labelEl.style.left = `${sx}px`;
        p.labelEl.style.top = `${sy}px`;
        p.labelEl.style.opacity = "0.95";
        p.labelEl.style.pointerEvents = "auto";
      }
    });

    renderer.render(scene, camera);
  }

  // 初始化
  renderPartsList();
  applyXray(true);
  updateLightingVisuals();
  requestAnimationFrame(animate);
})();
