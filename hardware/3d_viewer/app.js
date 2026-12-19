/* ============================================================================
 * SmartLamp v2.0 · 实物级 1:1 硬件 3D 拆解与逐针接线导航仪（Datasheet 核准版）
 * 比例尺：1 Three.js unit = 10 mm（1 cm）
 * 底座外部尺寸：21.0 x 15.0 x 5.8 (210 x 150 x 58 mm)
 * 特性：
 *   - 22 个按真实 Datasheet 与实物照片重构的独立模块（带高清 PCB 引脚丝印）
 *   - PIN_ANCHORS 真实排针/螺丝口精确 3D 世界坐标锚点系统
 *   - 51 根一根不少的点对点真实物理导线（支持逐根点击聚焦 + 端点发光 + 勾选记录）
 * ========================================================================== */
(function () {
  "use strict";

  const STORAGE_KEY = "smartlamp_v2_wiring_checked_v2";

  // ---------------------- 1. 全局状态（FE03：本地模拟与云端实测彻底分离） ----------------------
  const simState = {
    powerOn: true,
    brightness: 78,
    cct: 4200,
    pidEnabled: true,
    ambientLux: 120,
    targetLux: 500,
    currentLux: 498,
    mode: "AUTO",
  };

  const cloudState = {
    connected: false,
    status: "unconfirmed", // unconfirmed | selecting | confirmed | mismatch | auth_required | error | offline
    statusText: "待确认目标",
    deviceId: null,
    deviceName: null,
    demoMode: false,
    telemetryReady: false,
    telemetryStale: false,
    sensorValid: true,
    powerOn: null,
    brightness: null,
    cct: null,
    pidEnabled: null,
    targetLux: null,
    currentLux: null,
    mode: null,
    presence: null,
  };

  let cloudWriteAllowed = false;
  let cloudControlHandler = null;

  const state = {
    controlMode: "local_sim", // "local_sim" | "cloud"
    theme: "dark",
    xray: true,
    showWires: true,
    showLabels: false,
    showCameraObj: true,
    radarWave: true,
    currentFlow: true,
    wireFilter: "all",
    wireChecklistFilter: "all",
    explodeTarget: 0,
    explodeCurrent: 0,
    selectedPartId: null,
    selectedWireId: null,
    activeFilterGroup: "all",
    guideStep: -1,
    checkedWires: loadCheckedWires(),
    time: 0,
  };

  function hasFiniteNumber(val) {
    return typeof val === "number" && Number.isFinite(val);
  }

  function getDisplayState() {
    if (state.controlMode === "cloud") {
      const hasData = cloudState.telemetryReady;
      return {
        isCloud: true,
        hasData,
        connected: cloudState.connected,
        status: cloudState.status,
        statusText: cloudState.statusText,
        deviceId: cloudState.deviceId,
        deviceName: cloudState.deviceName,
        demoMode: cloudState.demoMode,
        telemetryStale: cloudState.telemetryStale,
        sensorValid: cloudState.sensorValid,
        powerOn: hasData && typeof cloudState.powerOn === "boolean" ? cloudState.powerOn : null,
        brightness: hasData && hasFiniteNumber(cloudState.brightness) ? cloudState.brightness : null,
        cct: hasData && hasFiniteNumber(cloudState.cct) ? cloudState.cct : null,
        pidEnabled: hasData && typeof cloudState.pidEnabled === "boolean" ? cloudState.pidEnabled : null,
        targetLux: hasData && hasFiniteNumber(cloudState.targetLux) ? cloudState.targetLux : null,
        currentLux: hasData && cloudState.sensorValid && hasFiniteNumber(cloudState.currentLux) ? cloudState.currentLux : null,
        mode: hasData ? cloudState.mode : null,
        presence: hasData ? cloudState.presence : null,
      };
    }
    return {
      isCloud: false,
      hasData: true,
      connected: false,
      status: "local_sim",
      statusText: "本地独立模拟",
      deviceId: null,
      deviceName: null,
      demoMode: true,
      telemetryStale: false,
      sensorValid: true,
      powerOn: Boolean(simState.powerOn),
      brightness: simState.brightness,
      cct: simState.cct,
      pidEnabled: Boolean(simState.pidEnabled),
      targetLux: simState.targetLux,
      currentLux: simState.currentLux,
      mode: simState.pidEnabled ? "AUTO" : "MANUAL",
      presence: true,
    };
  }

  function loadCheckedWires() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (_) {
      return {};
    }
  }

  function saveCheckedWires() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.checkedWires));
    } catch (_) {}
  }

  // ---------------------- 2. 场景、相机、渲染器 ----------------------
  const container = document.getElementById("canvas-container");
  const labelsLayer = document.getElementById("labels-layer");

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x080b12);
  scene.fog = new THREE.FogExp2(0x080b12, 0.0075);

  const camera = new THREE.PerspectiveCamera(42, window.innerWidth / window.innerHeight, 0.1, 300);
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
  controls.minDistance = 6;
  controls.maxDistance = 115;
  controls.maxPolarAngle = Math.PI * 0.495;
  controls.target.set(1.5, 16.5, 0);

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
  const hemiLight = new THREE.HemisphereLight(0xcbd5e1, 0x1e293b, 0.78);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(0xffffff, 1.08);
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

  const deskMat = new THREE.MeshStandardMaterial({ color: 0x0e1420, roughness: 0.78, metalness: 0.12 });
  const deskMesh = new THREE.Mesh(new THREE.CylinderGeometry(58, 58, 0.4, 64), deskMat);
  deskMesh.position.y = -0.2;
  deskMesh.receiveShadow = true;
  scene.add(deskMesh);

  let gridHelper = new THREE.GridHelper(64, 64, 0x334155, 0x1e293b);
  gridHelper.position.y = 0.01;
  scene.add(gridHelper);

  const lampSpot = new THREE.SpotLight(0xffd296, 2.8, 65, Math.PI * 0.36, 0.55, 1.1);
  lampSpot.position.set(0, 31.8, 4.0);
  lampSpot.target.position.set(0, 0, 5.5);
  lampSpot.castShadow = true;
  lampSpot.shadow.mapSize.set(1024, 1024);
  scene.add(lampSpot);
  scene.add(lampSpot.target);

  // ---------------------- 4. 注册表、共享材质与针脚锚点系统 ----------------------
  const partsRegistry = [];
  const clickableMeshes = [];
  const wiresRegistry = []; // 每条真实导线完整元数据
  const clickableWires = [];
  const flowParticles = [];
  const acrylicMeshes = [];
  const warmLedMeshes = [];
  const coolLedMeshes = [];
  const mosLedMeshes = [];
  const PIN_ANCHORS = {}; // key: "partId.pinName" -> THREE.Vector3 (世界坐标)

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

  // 单线聚焦时两端的发光针脚标记球
  const pinMarkerMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8 });
  const pinMarkerA = new THREE.Mesh(new THREE.SphereGeometry(0.28, 16, 16), pinMarkerMat);
  const pinMarkerB = new THREE.Mesh(new THREE.SphereGeometry(0.28, 16, 16), pinMarkerMat);
  pinMarkerA.visible = false;
  pinMarkerB.visible = false;
  scene.add(pinMarkerA, pinMarkerB);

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

  const screwMetalMat = new THREE.MeshStandardMaterial({ color: 0xd4dce6, metalness: 0.85, roughness: 0.25 });
  const brassMat = new THREE.MeshStandardMaterial({ color: 0xd4a24c, metalness: 0.82, roughness: 0.28 });
  const nylonMat = new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.65, metalness: 0.05 });
  const darkMetalMat = new THREE.MeshStandardMaterial({ color: 0x2a3140, metalness: 0.72, roughness: 0.34 });
  const aluMat = new THREE.MeshStandardMaterial({ color: 0x9aa6b8, metalness: 0.78, roughness: 0.3 });
  const blackPlasticMat = new THREE.MeshStandardMaterial({ color: 0x1b2029, roughness: 0.55, metalness: 0.1 });
  const copperGoldMat = new THREE.MeshStandardMaterial({ color: 0xe6b84c, metalness: 0.88, roughness: 0.22 });
  const greenTermMat = new THREE.MeshStandardMaterial({ color: 0x16a34a, roughness: 0.45, metalness: 0.08 });
  const yellowJumperMat = new THREE.MeshStandardMaterial({ color: 0xeab308, roughness: 0.4 });

  function createScrew(radius = 0.22, height = 0.16, mat = screwMetalMat) {
    const g = new THREE.Group();
    g.add(new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, height, 12), mat));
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
    const ox = w / 2 - 0.32;
    const oz = d / 2 - 0.32;
    [[-ox, -oz], [ox, -oz], [-ox, oz], [ox, oz]].forEach(([x, z]) => {
      const s = createStandoff(h, mat);
      s.position.set(x, -h, z);
      parent.add(s);
    });
  }

  function createPinHeader(count, rows = 1, spacing = 0.254) {
    const g = new THREE.Group();
    const base = new THREE.Mesh(new THREE.BoxGeometry(count * spacing, 0.24, rows * spacing), blackPlasticMat);
    base.position.y = 0.12;
    g.add(base);
    for (let i = 0; i < count; i++) {
      for (let r = 0; r < rows; r++) {
        const pin = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.65, 0.06), copperGoldMat);
        pin.position.set((i - (count - 1) / 2) * spacing, 0.35, (r - (rows - 1) / 2) * spacing);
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

  function regPin(parentObj, key, lx, ly, lz) {
    parentObj.updateMatrixWorld(true);
    const v = new THREE.Vector3(lx, ly, lz);
    parentObj.localToWorld(v);
    PIN_ANCHORS[key] = v;
  }

  function forEachMaterial(mesh, fn) {
    if (!mesh.material) return;
    if (Array.isArray(mesh.material)) mesh.material.forEach((mat, i) => fn(mat, i));
    else fn(mesh.material, -1);
  }

  function registerPart(meta, obj, explodeVec, labelOffset = [0, 1.5, 0]) {
    obj.userData.partId = meta.id;
    const meshes = [];
    obj.traverse((child) => {
      if (child.isMesh) {
        child.castShadow = true;
        child.receiveShadow = true;
        child.userData.partId = meta.id;
        if (Array.isArray(child.material)) {
          child.material = child.material.map((mat) => (mat && !mat.userData?.sharedDynamic ? mat.clone() : mat));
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
    obj.updateMatrixWorld(true);
    return entry;
  }

  // ---------------------- 5. 构建 22 个真实实物级硬件模块 ----------------------
  const BASE_W = 21.0; // 210mm
  const BASE_D = 15.0; // 150mm
  const BASE_H = 5.8;  // 58mm
  const WALL = 0.3;    // 3mm
  const FLOOR_Y = 0.6; // 脚垫3mm + 底板3mm

  // === 5.1 透明亚克力底座下壳体 ===
  (function buildBaseBox() {
    const g = new THREE.Group();
    const acrylicMat = new THREE.MeshPhysicalMaterial({
      color: 0xdbeafe, transparent: true, opacity: 0.22, roughness: 0.12, metalness: 0.05, depthWrite: false,
    });
    const floor = new THREE.Mesh(
      new THREE.BoxGeometry(BASE_W, WALL, BASE_D),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.65, metalness: 0.15 })
    );
    floor.position.set(0, 0.45, 0);
    g.add(floor);

    [[-9.2, -6.2], [9.2, -6.2], [-9.2, 6.2], [9.2, 6.2]].forEach(([x, z]) => {
      const foot = new THREE.Mesh(new THREE.CylinderGeometry(0.65, 0.72, 0.3, 20), blackPlasticMat);
      foot.position.set(x, 0.15, z);
      g.add(foot);
    });

    const wallH = BASE_H - WALL;
    const wallY = FLOOR_Y + wallH / 2;
    const walls = [
      [BASE_W, wallH, WALL, 0, wallY, BASE_D / 2 - WALL / 2],
      [BASE_W, wallH, WALL, 0, wallY, -BASE_D / 2 + WALL / 2],
      [WALL, wallH, BASE_D - WALL * 2, -BASE_W / 2 + WALL / 2, wallY, 0],
      [WALL, wallH, BASE_D - WALL * 2, BASE_W / 2 - WALL / 2, wallY, 0],
    ];
    walls.forEach(([w, h, d, x, y, z]) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), acrylicMat);
      m.position.set(x, y, z);
      g.add(m);
      acrylicMeshes.push(m);
    });

    const edgeLine = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(BASE_W, wallH, BASE_D)),
      new THREE.LineBasicMaterial({ color: 0x60a5fa, transparent: true, opacity: 0.45 })
    );
    edgeLine.position.set(0, wallY, 0);
    g.add(edgeLine);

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
        groupName: "外壳机械",
        model: "3mm 透明亚克力展示盒 + 4×防滑脚垫 + 4×M3黄铜立柱",
        dims: "外径 210 × 150 × 58 mm（净空 204 × 144 × 52 mm）",
        pins: "左壁 USB-C 调试窗 / 右壁 Ø12mm DC 电源口",
        voltage: "绝缘外壳",
        price: "¥22",
        tip: "盒内实算全部 12 块板卡 + 170 孔分线面包板互不重叠且四周留 ≥7mm 走线通道。",
      },
      g,
      [0, -2.6, 0],
      [-10.8, 3.0, 7.6]
    );
  })();

  // === 5.2 底座防翻倒配重钢块（85×28mm，压后左） ===
  (function buildCounterweight() {
    const g = new THREE.Group();
    const block = new THREE.Mesh(
      new THREE.BoxGeometry(8.5, 0.55, 2.8),
      new THREE.MeshStandardMaterial({ color: 0x3f4756, metalness: 0.86, roughness: 0.45 })
    );
    block.position.set(-4.8, FLOOR_Y + 0.275, -5.3);
    g.add(block);
    [-8.2, -1.4].forEach((x) => {
      const s = createScrew(0.24, 0.12, screwMetalMat);
      s.position.set(x, FLOOR_Y + 0.58, -5.3);
      g.add(s);
    });
    registerPart(
      {
        id: "counterweight",
        name: "底座防翻倒配重钢块",
        shortLabel: "配重钢块",
        pinHint: "450g 防前倾",
        group: "shell",
        groupName: "外壳机械",
        model: "450g 扁铁配重块（加贴绝缘青稞纸）+ 硅胶脚垫",
        dims: "85 × 28 × 5.5 mm（距 STM32 净距 6mm）",
        pins: "纯机械配重，无电连接",
        voltage: "须贴绝缘纸防碰触焊点",
        price: "¥12",
        tip: "抵消金属折叠灯臂前伸力矩，确保台灯稳如泰山。",
      },
      g,
      [0, -4.4, -3.2],
      [-4.8, 1.3, -5.3]
    );
  })();

  // === 5.3 透明亚克力可掀顶盖 ===
  (function buildTopLid() {
    const g = new THREE.Group();
    const lidMat = new THREE.MeshPhysicalMaterial({
      color: 0xe0f2fe, transparent: true, opacity: 0.24, roughness: 0.1, metalness: 0.05, depthWrite: false,
    });
    const lid = new THREE.Mesh(new THREE.BoxGeometry(BASE_W, WALL, BASE_D), lidMat);
    lid.position.set(0, BASE_H + WALL / 2, 0);
    g.add(lid);
    acrylicMeshes.push(lid);

    const lidEdge = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(BASE_W, WALL, BASE_D)),
      new THREE.LineBasicMaterial({ color: 0x93c5fd, transparent: true, opacity: 0.52 })
    );
    lidEdge.position.set(0, BASE_H + WALL / 2, 0);
    g.add(lidEdge);

    [[-9.7, -6.7], [9.7, -6.7], [-9.7, 6.7], [9.7, 6.7]].forEach(([x, z]) => {
      const s = createScrew(0.28, 0.16, screwMetalMat);
      s.position.set(x, BASE_H + WALL + 0.08, z);
      g.add(s);
    });

    [[0.2, 5.3], [-0.2, 5.3], [0.6, 5.3], [0.2, 4.9], [0.2, 5.7]].forEach(([x, z]) => {
      const hole = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 0.34, 12), blackPlasticMat);
      hole.position.set(x, BASE_H + WALL / 2, z);
      g.add(hole);
    });

    registerPart(
      {
        id: "top_lid",
        name: "亚克力顶盖与面板开孔",
        shortLabel: "顶盖面板",
        pinHint: "4×M3可掀盖",
        group: "shell",
        groupName: "外壳机械",
        model: "3mm 透明亚克力盖板 + 4 颗 M3 内六角螺丝",
        dims: "210 × 150 × 3 mm",
        pins: "开孔：灯臂Ø10穿线 / EC11 Ø7旋钮 / OLED视窗 / BH1750采光窗",
        voltage: "绝缘面板",
        price: "含在展示盒内",
        tip: "拧下四角 4 颗螺丝即可整盖掀起，随时插拔杜邦线检修。",
      },
      g,
      [0, 6.2, 0],
      [10.2, 6.6, 6.8]
    );
  })();

  // === 5.4 立创·天空星 STM32F407 核心板（青春版 VET6 / 高配版 VGT6 通吃，零板载冲突引脚丝印） ===
  (function buildSTM32() {
    const g = new THREE.Group();
    g.position.set(-5.0, FLOOR_Y + 0.65, -0.2);

    // 高清真实丝印 PCB 贴图（直接标出核心使用引脚位！）
    const pcbTex = makeCanvasTexture(1024, 704, (ctx, w, h) => {
      ctx.fillStyle = "#12161e"; // 立创·天空星深色沉金板
      ctx.fillRect(0, 0, w, h);
      // 细铜走线纹理
      ctx.strokeStyle = "rgba(56, 189, 248, 0.12)";
      ctx.lineWidth = 2;
      for (let i = 0; i < 24; i++) {
        ctx.beginPath();
        ctx.moveTo(160 + i * 28, 70);
        ctx.lineTo(160 + i * 28, h - 70);
        ctx.stroke();
      }
      // 丝印框与标题
      ctx.strokeStyle = "rgba(255,255,255,0.45)";
      ctx.lineWidth = 3;
      ctx.strokeRect(18, 18, w - 36, h - 36);
      ctx.fillStyle = "#f8fafc";
      ctx.font = "bold 24px Consolas";
      ctx.fillText("LCSC SKYSTAR F407", 290, 210);
      ctx.fillStyle = "#facc15";
      ctx.font = "bold 20px Consolas";
      // 上排引脚丝印 (z = -2.55 对应贴图上方)
      const topLabels = [
        ["5V", 215], ["GND", 268], ["3V3", 322], ["PD12", 408], ["PD13", 468],
        ["PA2", 530], ["PA3", 584], ["PC6", 660], ["PC7", 714], ["PB0", 772],
      ];
      topLabels.forEach(([txt, px]) => {
        ctx.fillText(txt, px, 118);
      });
      // 下排引脚丝印 (z = +2.55 对应贴图下方)
      const botLabels = [
        ["GND", 240], ["3V3", 300], ["PB6", 420], ["PB7", 480],
        ["PB12", 585], ["PC4", 685], ["PC5", 755],
      ];
      botLabels.forEach(([txt, px]) => {
        ctx.fillText(txt, px, h - 98);
      });
    }).tex;

    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(9.0, 0.16, 6.2),
      [
        blackPlasticMat, blackPlasticMat,
        new THREE.MeshStandardMaterial({ map: pcbTex, roughness: 0.45, metalness: 0.15 }),
        blackPlasticMat, blackPlasticMat, blackPlasticMat,
      ]
    );
    g.add(pcb);
    addBoardStandoffs(g, 9.0, 6.2, 0.65, nylonMat);

    // 45°旋转或正向 LQFP-100 主芯片
    const chipTex = makeCanvasTexture(256, 256, (ctx, w, h) => {
      ctx.fillStyle = "#181b22";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#e2e8f0";
      ctx.font = "bold 26px Consolas";
      ctx.fillText("STM32", 34, 96);
      ctx.font = "bold 22px Consolas";
      ctx.fillText("F407VET6", 34, 134);
      ctx.fillStyle = "#94a3b8";
      ctx.font = "16px Consolas";
      ctx.fillText("ARM Cortex-M4", 34, 174);
      ctx.beginPath();
      ctx.arc(36, 36, 9, 0, Math.PI * 2);
      ctx.fillStyle = "#64748b";
      ctx.fill();
    }).tex;

    const chip = new THREE.Mesh(
      new THREE.BoxGeometry(1.55, 0.22, 1.55),
      [
        blackPlasticMat, blackPlasticMat,
        new THREE.MeshStandardMaterial({ map: chipTex, roughness: 0.38 }),
        blackPlasticMat, blackPlasticMat, blackPlasticMat,
      ]
    );
    chip.position.set(0.15, 0.18, 0.05);
    g.add(chip);

    // 芯片四周银色密脚
    [
      [0.15, 0.1, 0.86, 1.38, 0.06, 0.16], [0.15, 0.1, -0.76, 1.38, 0.06, 0.16],
      [0.96, 0.1, 0.05, 0.16, 0.06, 1.38], [-0.66, 0.1, 0.05, 0.16, 0.06, 1.38],
    ].forEach(([x, y, z, w, h, d]) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), screwMetalMat);
      m.position.set(x, y, z);
      g.add(m);
    });

    // 标志性 CR1220 银色圆纽扣电池座（RTC 电池）
    const batHolder = new THREE.Mesh(new THREE.CylinderGeometry(0.68, 0.68, 0.26, 24), blackPlasticMat);
    batHolder.position.set(-2.35, 0.2, -1.15);
    const batCoin = new THREE.Mesh(new THREE.CylinderGeometry(0.56, 0.56, 0.28, 24), screwMetalMat);
    batCoin.position.set(-2.35, 0.22, -1.15);
    g.add(batHolder, batCoin);

    // 标志性金属 MicroSD 卡槽
    const sdSlot = new THREE.Mesh(new THREE.BoxGeometry(1.45, 0.22, 1.55), screwMetalMat);
    sdSlot.position.set(2.95, 0.19, 0.05);
    g.add(sdSlot);

    // 8MHz 椭圆金属晶振 + 32.768kHz 圆柱晶振
    const xtal8 = new THREE.Mesh(new THREE.BoxGeometry(0.85, 0.24, 0.36), screwMetalMat);
    xtal8.position.set(-1.1, 0.2, 1.25);
    const xtal32 = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 0.6, 12), screwMetalMat);
    xtal32.rotation.z = Math.PI / 2;
    xtal32.position.set(-1.1, 0.18, -0.8);
    g.add(xtal8, xtal32);

    // 黄色 BOOT0 / BOOT1 跳线帽
    const bootCap = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.45, 0.26), yellowJumperMat);
    bootCap.position.set(-3.3, 0.3, -1.7);
    g.add(bootCap);

    // USB-C 接口（左边缘 -X）
    const usbC = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.34, 0.92), screwMetalMat);
    usbC.position.set(-4.32, 0.25, 0.2);
    g.add(usbC);

    // 4pin SWD 烧录弯针（接 ST-Link / DAPLink）
    const swd = createPinHeader(4, 1);
    swd.position.set(3.85, 0.08, -1.55);
    g.add(swd);

    // RST + K0 + K1 三个微动按钮
    [-3.1, -2.3, -1.5].forEach((x) => {
      const sw = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.2, 0.38), screwMetalMat);
      sw.position.set(x, 0.18, 1.55);
      const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.11, 0.14, 12), blackPlasticMat);
      cap.position.set(x, 0.3, 1.55);
      g.add(sw, cap);
    });

    // 上下双排 2x20 镀金排针
    const topHdr = createPinHeader(24, 2);
    topHdr.position.set(0.35, 0.08, -2.55);
    const botHdr = createPinHeader(24, 2);
    botHdr.position.set(0.35, 0.08, 2.55);
    g.add(topHdr, botHdr);

    // 电源红灯 + 运行绿灯
    const pwrLed = new THREE.Mesh(
      new THREE.BoxGeometry(0.2, 0.1, 0.14),
      new THREE.MeshStandardMaterial({ color: 0xef4444, emissive: 0xef4444, emissiveIntensity: 1.5 })
    );
    pwrLed.position.set(-3.4, 0.13, 0.85);
    mcuRunLedMat = new THREE.MeshStandardMaterial({ color: 0x10b981, emissive: 0x10b981, emissiveIntensity: 1.8 });
    mcuRunLedMat.userData.sharedDynamic = true;
    const runLed = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.1, 0.14), mcuRunLedMat);
    runLed.position.set(-3.4, 0.13, 0.35);
    g.add(pwrLed, runLed);

    registerPart(
      {
        id: "stm32",
        name: "立创·天空星 STM32F407 核心板",
        shortLabel: "天空星 F407 主控",
        pinHint: "大脑 · 168MHz HAL",
        group: "core",
        groupName: "核心板卡",
        model: "立创·天空星 STM32F407（青春版 VET6 / 高配版 VGT6 通吃，8MHz HSE）",
        dims: "90 × 62 × 14 mm（4×M3 尼龙隔离柱架空 6.5mm）",
        pins: "上排:5V/GND/3V3/PD12/PD13/PA2/PA3/PC6/PC7/PB0 · 下排:PB6/PB7/PB12/PC4/PC5",
        voltage: "5V 输入 → 板载 3.3V 稳压输出（最大供给小传感 ≤300mA）",
        price: "¥55~75",
        tip: "所有冻结引脚已彻底避开天空星 PA0 按键、PB2 LED 及高配版 PA4~PA7 W25Q128 Flash！青春版与高配版可无感互换。",
      },
      g,
      [-4.2, 0.2, 0.5],
      [0, 1.9, 0]
    );

    // 注册 STM32 精确针脚世界坐标（与板面丝印一一对齐！）
    const py = 0.72;
    regPin(g, "stm32.5V", -2.55, py, -2.55);
    regPin(g, "stm32.GND_T", -2.05, py, -2.55);
    regPin(g, "stm32.3V3_T", -1.55, py, -2.55);
    regPin(g, "stm32.PD12", -0.65, py, -2.55);
    regPin(g, "stm32.PD13", -0.15, py, -2.55);
    regPin(g, "stm32.PA2", 0.35, py, -2.55);
    regPin(g, "stm32.PA3", 0.85, py, -2.55);
    regPin(g, "stm32.PC6", 1.65, py, -2.55);
    regPin(g, "stm32.PC7", 2.15, py, -2.55);
    regPin(g, "stm32.PB0", 2.65, py, -2.55);

    regPin(g, "stm32.GND_B", -2.35, py, 2.55);
    regPin(g, "stm32.3V3_B", -1.75, py, 2.55);
    regPin(g, "stm32.PB6", -0.55, py, 2.55);
    regPin(g, "stm32.PB7", 0.05, py, 2.55);
    regPin(g, "stm32.PB12", 1.05, py, 2.55);
    regPin(g, "stm32.PC4", 1.95, py, 2.55);
    regPin(g, "stm32.PC5", 2.55, py, 2.55);
  })();

  // === 5.5 新增刚需实物：170孔迷你分线面包板（解决 3.3V / 5V / GND / SCL / SDA 一分多！） ===
  (function buildMiniBreadboard() {
    const g = new THREE.Group();
    g.position.set(-4.2, FLOOR_Y + 0.45, 5.1);

    const bbTex = makeCanvasTexture(512, 340, (ctx, w, h) => {
      ctx.fillStyle = "#f1f5f9";
      ctx.fillRect(0, 0, w, h);
      // 5 组彩色功能分线区色带（5V橙 / 3.3V蓝 / GND黑 / SCL紫 / SDA粉）
      const bands = [
        { x: 18, w: 84, col: "rgba(249,115,22,0.22)", label: "5V 汇流" },
        { x: 112, w: 96, col: "rgba(59,130,246,0.22)", label: "3.3V 汇流" },
        { x: 218, w: 108, col: "rgba(51,65,85,0.24)", label: "GND 汇流" },
        { x: 336, w: 74, col: "rgba(168,85,247,0.24)", label: "SCL" },
        { x: 420, w: 74, col: "rgba(236,72,153,0.24)", label: "SDA" },
      ];
      bands.forEach((b) => {
        ctx.fillStyle = b.col;
        ctx.fillRect(b.x, 14, b.w, h - 28);
        ctx.fillStyle = "#0f172a";
        ctx.font = "bold 20px Consolas";
        ctx.fillText(b.label, b.x + 6, 40);
      });
      // 中央隔离凹槽
      ctx.fillStyle = "#cbd5e1";
      ctx.fillRect(10, h / 2 - 8, w - 20, 16);
      // 170 孔方孔阵列
      ctx.fillStyle = "#1e293b";
      for (let col = 0; col < 17; col++) {
        const px = 26 + col * 28.5;
        for (let r = 0; r < 5; r++) {
          ctx.fillRect(px, 56 + r * 20, 10, 10);
          ctx.fillRect(px, h / 2 + 16 + r * 20, 10, 10);
        }
      }
    }).tex;

    const body = new THREE.Mesh(
      new THREE.BoxGeometry(4.5, 0.85, 3.0),
      [
        nylonMat, nylonMat,
        new THREE.MeshStandardMaterial({ map: bbTex, roughness: 0.55 }),
        nylonMat, nylonMat, nylonMat,
      ]
    );
    g.add(body);

    registerPart(
      {
        id: "mini_bb",
        name: "170 孔迷你分线面包板（集线排）",
        shortLabel: "170孔分线排",
        pinHint: "5V/3V3/GND/I2C一分多",
        group: "power",
        groupName: "电源与驱动",
        model: "SYB-170 迷你 170 孔自粘面包板（背面自带双面胶）",
        dims: "45 × 30 × 8.5 mm（贴于前左中区）",
        pins: "把 5V / 3.3V / GND / PB6(SCL) / PB7(SDA) 各一分五，彻底解决针脚不够插！",
        voltage: "低压 3.3V / 5V 信号与传感供电分线（12V 大电流不走此板）",
        price: "¥2（新增补漏刚需！）",
        tip: "现实装机必备神器！STM32 只有一个 PB6/PB7 针脚，没有这块 ¥2 的小分线板，OLED、BH1750、INA219 三根线根本没法同时插进一根针里！",
      },
      g,
      [-3.5, 0.5, 4.0],
      [0, 1.3, 0]
    );

    const by = 0.45;
    // 5V 排
    regPin(g, "bb.5V_IN", -1.85, by, -0.8);
    regPin(g, "bb.5V_STM", -1.85, by, -0.35);
    regPin(g, "bb.5V_ESP", -1.85, by, 0.4);
    regPin(g, "bb.5V_RAD", -1.85, by, 0.85);
    // 3.3V 排
    regPin(g, "bb.3V3_IN", -0.95, by, -0.95);
    regPin(g, "bb.3V3_OLED", -0.95, by, -0.5);
    regPin(g, "bb.3V3_BH", -0.95, by, -0.1);
    regPin(g, "bb.3V3_INA", -0.95, by, 0.35);
    regPin(g, "bb.3V3_EC11", -0.95, by, 0.75);
    regPin(g, "bb.3V3_BUZ", -0.65, by, 0.75);
    // GND 排
    regPin(g, "bb.GND_IN", 0.05, by, -0.95);
    regPin(g, "bb.GND_OLED", 0.05, by, -0.55);
    regPin(g, "bb.GND_BH", 0.05, by, -0.15);
    regPin(g, "bb.GND_INA", 0.05, by, 0.25);
    regPin(g, "bb.GND_EC11", 0.05, by, 0.65);
    regPin(g, "bb.GND_BUZ", 0.35, by, 0.65);
    regPin(g, "bb.GND_LED", 0.35, by, 0.95);
    // I2C SCL 排
    regPin(g, "bb.SCL_IN", 1.1, by, -0.85);
    regPin(g, "bb.SCL_OLED", 1.1, by, -0.35);
    regPin(g, "bb.SCL_BH", 1.1, by, 0.35);
    regPin(g, "bb.SCL_INA", 1.1, by, 0.85);
    // I2C SDA 排
    regPin(g, "bb.SDA_IN", 1.85, by, -0.85);
    regPin(g, "bb.SDA_OLED", 1.85, by, -0.35);
    regPin(g, "bb.SDA_BH", 1.85, by, 0.35);
    regPin(g, "bb.SDA_INA", 1.85, by, 0.85);
  })();

  // === 5.6 ESP32-WROOM-32 DevKitC（真实丝印 5V/GND/IO16/IO17 + CP2102 + EN/BOOT键 + 外向天线） ===
  (function buildESP32() {
    const g = new THREE.Group();
    g.position.set(5.6, FLOOR_Y + 0.65, 4.6);

    const espPcbTex = makeCanvasTexture(540, 280, (ctx, w, h) => {
      ctx.fillStyle = "#171b22";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#facc15";
      ctx.font = "bold 18px Consolas";
      ctx.fillText("5V", 62, 52);
      ctx.fillText("GND", 112, 52);
      ctx.fillText("IO16", 205, 52);
      ctx.fillText("IO17", 265, 52);
      ctx.fillStyle = "#94a3b8";
      ctx.font = "14px Consolas";
      ctx.fillText("DEVKIT V1", 105, 152);
    }).tex;

    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(5.4, 0.16, 2.8),
      [
        blackPlasticMat, blackPlasticMat,
        new THREE.MeshStandardMaterial({ map: espPcbTex, roughness: 0.45 }),
        blackPlasticMat, blackPlasticMat, blackPlasticMat,
      ]
    );
    g.add(pcb);
    addBoardStandoffs(g, 5.4, 2.8, 0.65, nylonMat);

    // 银色 RF 屏蔽罩
    const shieldTex = makeCanvasTexture(256, 256, (ctx, w, h) => {
      ctx.fillStyle = "#c0cbd8";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#1e293b";
      ctx.font = "bold 28px Consolas";
      ctx.fillText("ESP32", 42, 102);
      ctx.font = "bold 20px Consolas";
      ctx.fillText("WROOM-32", 42, 140);
      ctx.font = "16px Consolas";
      ctx.fillText("2.4GHz WiFi", 42, 178);
    }).tex;
    const shield = new THREE.Mesh(
      new THREE.BoxGeometry(1.8, 0.34, 1.8),
      new THREE.MeshStandardMaterial({ map: shieldTex, metalness: 0.72, roughness: 0.28 })
    );
    shield.position.set(0.85, 0.25, 0);
    g.add(shield);

    // 外向金色 PCB 蛇形天线（朝 +X 透明右壁！）
    const antBase = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.17, 1.8), blackPlasticMat);
    antBase.position.set(2.25, 0.01, 0);
    g.add(antBase);
    for (let i = 0; i < 4; i++) {
      const trace = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.04, 0.12), copperGoldMat);
      trace.position.set(2.25, 0.11, -0.58 + i * 0.38);
      g.add(trace);
    }

    // CP2102 黑色方片 + Type-C 口 + EN/BOOT 两侧小银键
    const cp2102 = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.14, 0.55), blackPlasticMat);
    cp2102.position.set(-1.3, 0.15, 0);
    const usb = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.28, 0.85), screwMetalMat);
    usb.position.set(-2.45, 0.22, 0);
    [-0.65, 0.65].forEach((z) => {
      const btn = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.18, 0.24), screwMetalMat);
      btn.position.set(-1.95, 0.16, z);
      g.add(btn);
    });
    g.add(cp2102, usb);

    const h1 = createPinHeader(15, 1);
    h1.position.set(-0.25, 0.08, -1.15);
    const h2 = createPinHeader(15, 1);
    h2.position.set(-0.25, 0.08, 1.15);
    g.add(h1, h2);

    espLedMat = new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x38bdf8, emissiveIntensity: 1.5 });
    espLedMat.userData.sharedDynamic = true;
    const led = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.1, 0.14), espLedMat);
    led.position.set(-0.85, 0.13, 0.55);
    g.add(led);

    registerPart(
      {
        id: "esp32",
        name: "ESP32-WROOM-32 Wi-Fi 网关",
        shortLabel: "ESP32 Wi-Fi",
        pinHint: "IO16/17 ↔ PA2/3",
        group: "core",
        groupName: "核心板卡",
        model: "ESP32-WROOM-32 DevKitC (CP2102 Type-C 版)",
        dims: "54 × 28 × 12 mm（天线朝右壁防金属屏蔽）",
        pins: "5V←分线排 · GND←WAGO · IO16(RX2)←STM32.PA2 · IO17(TX2)→STM32.PA3",
        voltage: "5V VIN 供电（IO 逻辑 3.3V 与 STM32 直接匹配）",
        price: "¥21",
        tip: "串口通信记住口诀“TX 接 RX、RX 接 TX”：STM32 的 PA2(TX2) 接 ESP32 的 IO16(RX2)，PA3(RX2) 接 IO17(TX2)！",
      },
      g,
      [4.5, 0.6, 3.6],
      [0, 1.6, 0]
    );

    const py = 0.72;
    regPin(g, "esp32.5V", -1.95, py, -1.15);
    regPin(g, "esp32.GND", -1.45, py, -1.15);
    regPin(g, "esp32.IO16", -0.45, py, -1.15);
    regPin(g, "esp32.IO17", 0.15, py, -1.15);
  })();

  // === 5.7 双路 D4184 高频 MOSFET 驱动板 ×2（按淘宝真实实物：双并联 TO-252 大管 + 4孔绿端子 + 丝印） ===
  function buildMosfet(id, name, shortLabel, pinHint, zPos, explodeZ, ledColor) {
    const g = new THREE.Group();
    g.position.set(3.6, FLOOR_Y + 0.55, zPos);

    const mosTex = makeCanvasTexture(340, 170, (ctx, w, h) => {
      ctx.fillStyle = "#0e4d8c";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#f8fafc";
      ctx.font = "bold 18px Consolas";
      ctx.fillText("PWM", 10, 44);
      ctx.fillText("GND", 10, 146);
      ctx.fillText("D4184×2", 122, 26);
      ctx.fillStyle = "#facc15";
      ctx.font = "bold 16px Consolas";
      ctx.fillText("DC-", 268, 52);
      ctx.fillText("OUT-", 262, 134);
    }).tex;

    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(3.4, 0.16, 1.7),
      [
        blackPlasticMat, blackPlasticMat,
        new THREE.MeshStandardMaterial({ map: mosTex, roughness: 0.45 }),
        blackPlasticMat, blackPlasticMat, blackPlasticMat,
      ]
    );
    g.add(pcb);
    addBoardStandoffs(g, 3.4, 1.7, 0.55, nylonMat);

    // 真实双并联 TO-252 D4184 功率管（淘宝经典款最大外观特征！）
    [-0.38, 0.38].forEach((zOff) => {
      const tab = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.1, 0.62), screwMetalMat);
      tab.position.set(0.2, 0.13, zOff);
      const pkg = new THREE.Mesh(new THREE.BoxGeometry(0.58, 0.24, 0.56), blackPlasticMat);
      pkg.position.set(-0.08, 0.2, zOff);
      g.add(tab, pkg);
    });

    // 右侧绿色 2P 螺丝接线端子（DC- 电源负输入 / OUT- 接灯板负极）
    const termPow = createScrewTerminal(2);
    termPow.rotation.y = Math.PI / 2;
    termPow.position.set(1.22, 0.08, 0);
    g.add(termPow);

    // 左侧 2pin 逻辑控制端（PWM + GND）
    const trig = createPinHeader(1, 2, 0.5);
    trig.position.set(-1.35, 0.08, 0);
    g.add(trig);

    const ledMat = new THREE.MeshStandardMaterial({ color: ledColor, emissive: ledColor, emissiveIntensity: 1.5 });
    ledMat.userData.sharedDynamic = true;
    mosLedMeshes.push({ id, mat: ledMat });
    const led = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.1, 0.16), ledMat);
    led.position.set(-0.85, 0.13, 0);
    g.add(led);

    registerPart(
      {
        id,
        name,
        shortLabel,
        pinHint,
        group: "power",
        groupName: "电源与驱动",
        model: "双并联 D4184 (AOD4184) 15A 20kHz PWM 触发开关模块",
        dims: "34 × 17 × 12 mm（双 TO-252 MOS 管 + 绿色螺丝端子）",
        pins: `左端 PWM←${pinHint.split(" ")[0]} / GND←STM32.GND · 右端 DC-←WAGO-GND / OUT-→灯头负极`,
        voltage: "控制侧 3.3V~20V（支持 20kHz）/ 负载侧 5~36V 15A",
        price: "¥6 / 片",
        tip: "低侧电子水龙头！0.8A LED 负载下功耗不足 0.02W 冰凉运行；12V 正极直接走红线去灯头，这里只拧接 DC- 和灯头负极即可！",
      },
      g,
      [3.2, 1.4, explodeZ],
      [0, 1.5, 0]
    );

    regPin(g, `${id}.PWM`, -1.35, 0.68, -0.25);
    regPin(g, `${id}.GND`, -1.35, 0.68, 0.25);
    regPin(g, `${id}.DC_NEG`, 1.22, 0.86, -0.25);
    regPin(g, `${id}.OUT_NEG`, 1.22, 0.86, 0.25);
  }

  buildMosfet("mos_warm", "暖光 20kHz D4184 MOSFET #1", "暖光 MOS#1", "PD12 · 2700K", -4.6, -4.6, 0xffaa33);
  buildMosfet("mos_cool", "冷光 20kHz D4184 MOSFET #2", "冷光 MOS#2", "PD13 · 6500K", -2.1, -2.0, 0x38bdf8);

  // === 5.8 MP1584EN 固定 5V 降压模块（真实 22×17mm，丝印 IN+/IN-/OUT+/OUT-） ===
  (function buildBuck() {
    const g = new THREE.Group();
    g.position.set(7.7, FLOOR_Y + 0.55, -4.6);

    const buckTex = makeCanvasTexture(220, 170, (ctx, w, h) => {
      ctx.fillStyle = "#15803d";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 18px Consolas";
      ctx.fillText("IN+", 170, 36);
      ctx.fillText("IN-", 170, 152);
      ctx.fillText("OUT+", 8, 36);
      ctx.fillText("OUT-", 8, 152);
      ctx.fillStyle = "#fde047";
      ctx.font = "bold 16px Consolas";
      ctx.fillText("5V FIX", 78, 156);
    }).tex;

    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(2.2, 0.16, 1.7),
      [
        blackPlasticMat, blackPlasticMat,
        new THREE.MeshStandardMaterial({ map: buckTex, roughness: 0.45 }),
        blackPlasticMat, blackPlasticMat, blackPlasticMat,
      ]
    );
    g.add(pcb);
    addBoardStandoffs(g, 2.2, 1.7, 0.55, nylonMat);

    const ind = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.44, 0.75), darkMetalMat);
    ind.position.set(0.1, 0.3, 0);
    g.add(ind);

    // 4 个四角镀金焊盘
    [[-0.85, -0.6], [-0.85, 0.6], [0.85, -0.6], [0.85, 0.6]].forEach(([x, z]) => {
      const pad = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 0.18, 12), copperGoldMat);
      pad.position.set(x, 0.06, z);
      g.add(pad);
    });

    registerPart(
      {
        id: "buck_5v",
        name: "MP1584EN 固定 5V 降压模块",
        shortLabel: "12V→5V 降压",
        pinHint: "固定 5.0V 3A",
        group: "power",
        groupName: "电源与驱动",
        model: "MP1584EN 固定 5V 输出降压板（防误调烧板）",
        dims: "22 × 17 × 7 mm",
        pins: "右端 IN+←12V+ / IN-←WAGO-GND · 左端 OUT+→分线排5V / OUT-→WAGO-GND",
        voltage: "12V → 稳压 5.0V ± 0.1V",
        price: "¥6",
        tip: "通 12V 后先拿万用表量左端 OUT+ 与 OUT- 确认为 5.0V，再接 STM32/ESP32/雷达！",
      },
      g,
      [6.2, 1.5, -4.4],
      [0, 1.3, 0]
    );

    regPin(g, "buck.IN_POS", 0.85, 0.25, -0.6);
    regPin(g, "buck.IN_NEG", 0.85, 0.25, 0.6);
    regPin(g, "buck.OUT_POS", -0.85, 0.25, -0.6);
    regPin(g, "buck.OUT_NEG", -0.85, 0.25, 0.6);
  })();

  // === 5.9 INA219 I2C 功率监测模块（真实 25×22mm，R100 采样电阻 + 2P 绿端子 + 6 针丝印） ===
  (function buildINA219() {
    const g = new THREE.Group();
    g.position.set(7.7, FLOOR_Y + 0.55, -1.9);

    const inaTex = makeCanvasTexture(250, 220, (ctx, w, h) => {
      ctx.fillStyle = "#3b1764";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#f8fafc";
      ctx.font = "bold 16px Consolas";
      ctx.fillText("VIN+  VIN-", 66, 36);
      ctx.fillText("INA219 0x40", 62, 140);
      ctx.fillStyle = "#fde047";
      ctx.font = "bold 14px Consolas";
      ctx.fillText("VCC GND SCL SDA", 24, 200);
    }).tex;

    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(2.5, 0.16, 2.2),
      [
        blackPlasticMat, blackPlasticMat,
        new THREE.MeshStandardMaterial({ map: inaTex, roughness: 0.45 }),
        blackPlasticMat, blackPlasticMat, blackPlasticMat,
      ]
    );
    g.add(pcb);
    addBoardStandoffs(g, 2.5, 2.2, 0.55, nylonMat);

    // 标志性 R100 大号黑电阻
    const shunt = new THREE.Mesh(new THREE.BoxGeometry(0.65, 0.18, 0.36), blackPlasticMat);
    shunt.position.set(0, 0.17, 0.05);
    g.add(shunt);

    const term = createScrewTerminal(2);
    term.position.set(0, 0.08, -0.68);
    g.add(term);

    const hdr = createPinHeader(6, 1);
    hdr.position.set(0, 0.08, 0.85);
    g.add(hdr);

    registerPart(
      {
        id: "ina219",
        name: "INA219 I2C 电压/电流/功率计",
        shortLabel: "INA219 功率计",
        pinHint: "I2C1 · 0x40",
        group: "power",
        groupName: "电源与驱动",
        model: "INA219 高侧双向功率传感器（R100 0.1Ω 分流）",
        dims: "25 × 22 × 11 mm",
        pins: "绿端子 VIN+←DC12V+ / VIN-→WAGO-12V+ · 排针 VCC(3.3V)/GND/SCL/SDA→分线排",
        voltage: "逻辑 3.3V / 串联检测 12V 主电源正线",
        price: "¥10",
        tip: "注意：INA219 的 VIN+ 和 VIN- 都是串联在 12V 正极路径里的（不是接电源正负！接反电源正负会瞬间烧毁 R100 电阻！）。",
      },
      g,
      [6.4, 1.8, -1.4],
      [0, 1.4, 0]
    );

    regPin(g, "ina.VIN_POS", -0.25, 0.86, -0.68);
    regPin(g, "ina.VIN_NEG", 0.25, 0.86, -0.68);
    regPin(g, "ina.VCC", -0.635, 0.68, 0.85);
    regPin(g, "ina.GND", -0.381, 0.68, 0.85);
    regPin(g, "ina.SCL", -0.127, 0.68, 0.85);
    regPin(g, "ina.SDA", 0.127, 0.68, 0.85);
  })();

  // === 5.10 12V DC 母座 + WAGO 221-415 5孔快速汇流排 ×2 ===
  (function buildPowerHub() {
    const g = new THREE.Group();
    const wagoBodyMat = new THREE.MeshPhysicalMaterial({ color: 0x94a3b8, transparent: true, opacity: 0.62, roughness: 0.3 });
    const wagoOrangeMat = new THREE.MeshStandardMaterial({ color: 0xf97316, roughness: 0.4 });

    // z=0.7 为 12V+ 分线排，z=2.0 为全系统星型共地 GND 总排
    [0.7, 2.0].forEach((zOff) => {
      const block = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.9, 1.05), wagoBodyMat);
      block.position.set(7.6, FLOOR_Y + 0.45, zOff);
      g.add(block);
      for (let i = 0; i < 5; i++) {
        const lever = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.22, 0.58), wagoOrangeMat);
        lever.position.set(7.6 - 0.96 + i * 0.48, FLOOR_Y + 0.96, zOff - 0.12);
        g.add(lever);
      }
    });

    // 右侧壁 DC 5.5×2.1 母座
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
        name: "12V DC 面板母座 + WAGO 汇流排 ×2",
        shortLabel: "12V 口 / WAGO",
        pinHint: "12V+排 & 星型GND排",
        group: "power",
        groupName: "电源与驱动",
        model: "DC 5.5×2.1 面板母座 + WAGO 221-415 五孔快速端子 ×2",
        dims: "WAGO 26 × 10.5 × 9 mm ×2 + DC 母座 Ø12mm",
        pins: "上排 WAGO 集中分 12V+ · 下排 WAGO 为全系统星型共地总汇流排",
        voltage: "12V 3A 安全低压直流输入",
        price: "¥20（含适配器和端子）",
        tip: "扳起橙色小拉杆插入剥好皮的线头一压即锁紧，免焊防松！所有电源和板卡的 GND 都汇入下排 WAGO 共地。",
      },
      g,
      [7.2, 0.8, 0.8],
      [9.4, 2.2, 1.4]
    );

    regPin(g, "dc.POS", 9.45, FLOOR_Y + 1.6, -3.2);
    regPin(g, "dc.NEG", 9.45, FLOOR_Y + 1.15, -3.2);
    // WAGO 12V+ 5个口
    regPin(g, "wago12.P1", 6.64, FLOOR_Y + 0.55, 0.7);
    regPin(g, "wago12.P2", 7.12, FLOOR_Y + 0.55, 0.7);
    regPin(g, "wago12.P3", 7.60, FLOOR_Y + 0.55, 0.7);
    regPin(g, "wago12.P4", 8.08, FLOOR_Y + 0.55, 0.7);
    regPin(g, "wago12.P5", 8.56, FLOOR_Y + 0.55, 0.7);
    // WAGO GND 5个口
    regPin(g, "wagognd.P1", 6.64, FLOOR_Y + 0.55, 2.0);
    regPin(g, "wagognd.P2", 7.12, FLOOR_Y + 0.55, 2.0);
    regPin(g, "wagognd.P3", 7.60, FLOOR_Y + 0.55, 2.0);
    regPin(g, "wagognd.P4", 8.08, FLOOR_Y + 0.55, 2.0);
    regPin(g, "wagognd.P5", 8.56, FLOOR_Y + 0.55, 2.0);
  })();

  // === 5.10b 外置 12V 3A 桌面电源适配器 + DC 5.5×2.1 公插头线（一目了然供电来源！） ===
  (function buildExternalAdapter() {
    const g = new THREE.Group();

    // 12V 3A 黑色桌面电源砖（位于底座右后方桌面）
    const brickTex = makeCanvasTexture(256, 160, (ctx, w, h) => {
      ctx.fillStyle = "#181c23";
      ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = "#475569";
      ctx.lineWidth = 3;
      ctx.strokeRect(10, 10, w - 20, h - 20);
      ctx.fillStyle = "#f8fafc";
      ctx.font = "bold 24px Consolas";
      ctx.fillText("DC 12V 3A", 42, 62);
      ctx.fillStyle = "#94a3b8";
      ctx.font = "16px Consolas";
      ctx.fillText("36W 安全低压适配器", 36, 98);
      ctx.fillText("INPUT: 220V~ 50Hz", 36, 128);
    }).tex;

    const brick = new THREE.Mesh(
      new THREE.BoxGeometry(5.6, 2.6, 3.6),
      [
        blackPlasticMat, blackPlasticMat,
        new THREE.MeshStandardMaterial({ map: brickTex, roughness: 0.45 }),
        blackPlasticMat, blackPlasticMat, blackPlasticMat,
      ]
    );
    brick.position.set(17.8, 1.3, 3.2);
    g.add(brick);

    // 适配器绿色通电指示灯
    const pwrDot = new THREE.Mesh(
      new THREE.SphereGeometry(0.14, 12, 12),
      new THREE.MeshStandardMaterial({ color: 0x22c55e, emissive: 0x22c55e, emissiveIntensity: 1.8 })
    );
    pwrDot.position.set(15.6, 2.64, 2.2);
    g.add(pwrDot);

    // 220V 侧尾部梅花/品字电源线示意（向右后延伸）
    const acCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(20.6, 1.2, 3.2),
      new THREE.Vector3(23.5, 0.8, 4.0),
      new THREE.Vector3(26.5, 0.25, 5.5),
    ]);
    g.add(new THREE.Mesh(new THREE.TubeGeometry(acCurve, 18, 0.22, 8, false), blackPlasticMat));

    // DC 12V 低压输出黑线 -> 弯折插入底座右侧壁 DC 母座 (x=10.68, y=2.0, z=-3.2)
    const dcCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(15.0, 1.2, 3.2),
      new THREE.Vector3(13.6, 0.6, 1.8),
      new THREE.Vector3(13.2, 1.4, -2.0),
      new THREE.Vector3(11.9, 2.0, -3.2),
    ]);
    g.add(new THREE.Mesh(new THREE.TubeGeometry(dcCurve, 28, 0.16, 8, false), blackPlasticMat));

    // DC 5.5×2.1 圆形公插头（黄色绝缘环 + 黑色握柄）
    const plugGrip = new THREE.Mesh(new THREE.CylinderGeometry(0.38, 0.42, 1.5, 16), blackPlasticMat);
    plugGrip.rotation.z = Math.PI / 2;
    plugGrip.position.set(11.5, 2.0, -3.2);
    const plugTip = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.24, 0.45, 16), yellowJumperMat);
    plugTip.rotation.z = Math.PI / 2;
    plugTip.position.set(10.85, 2.0, -3.2);
    g.add(plugGrip, plugTip);

    registerPart(
      {
        id: "power_adapter",
        name: "外置 12V 3A 桌面电源适配器",
        shortLabel: "12V 3A 电源",
        pinHint: "外置插排 · 安全低压",
        group: "power",
        groupName: "电源与驱动",
        model: "品牌 12V 3A (36W) DC 5.5×2.1 电源适配器（带 3C 认证）",
        dims: "外置电源砖 88 × 46 × 30 mm（插宿舍插排，圆头直插底座右侧）",
        pins: "DC 5.5×2.1 公头（内正外负）直接插入底座右侧壁 DC 母座",
        voltage: "输入 220V 市电 → 安全隔离输出 12V 3A 直流",
        price: "¥20（京东自营）",
        tip: "绝对不把 220V 高压电源放进台灯盒子里！外置适配器插墙上，进台灯的只有 12V 安全低压，手摸都不触电。",
      },
      g,
      [5.5, 0, 2.5],
      [17.8, 3.6, 3.2]
    );
  })();

  // === 5.11 HLK-LD2410C 24GHz 毫米波雷达（真实 16×22mm 竖板！5针：5V/GND/OUT/TX/RX） ===
  (function buildRadar() {
    const g = new THREE.Group();
    g.position.set(-1.2, FLOOR_Y + 2.4, BASE_D / 2 - WALL - 0.3);

    // 真实 16mm宽 × 22mm高 竖板！
    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(1.6, 2.2, 0.16),
      new THREE.MeshStandardMaterial({ color: 0x065f46, roughness: 0.42 })
    );
    g.add(pcb);

    // 正面 2×4 金色 24GHz 微带贴片天线阵（朝向 +Z 用户）
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 2; r++) {
        const patch = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.42, 0.05), copperGoldMat);
        patch.position.set(-0.48 + c * 0.32, 0.12 + r * 0.56, 0.1);
        g.add(patch);
      }
    }

    // 背面下部 5pin 弯针（真实顺序：5V / GND / OUT / TX / RX）
    const hdr = createPinHeader(5, 1);
    hdr.rotation.x = -Math.PI / 2;
    hdr.position.set(0, -0.78, -0.08);
    g.add(hdr);

    for (let i = 0; i < 3; i++) {
      const ringGeo = new THREE.RingGeometry(0.9, 1.08, 32, 1, -Math.PI * 0.35, Math.PI * 0.7);
      const ringMat = new THREE.MeshBasicMaterial({
        color: 0x38bdf8, side: THREE.DoubleSide, transparent: true, opacity: 0.55,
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
        pinHint: "5V/GND/OUT→PB12",
        group: "sensor",
        groupName: "面板传感",
        model: "海凌科 HLK-LD2410C 竖板（16×22mm，已核准 3.3V 逻辑输出）",
        dims: "16 × 22 × 3 mm（热熔胶立贴盒内正前壁）",
        pins: "5针顺序: VCC(5V) / GND / OUT(3.3V→PB12) / TX / RX",
        voltage: "5V 供电（>200mA），OUT 输出标准 3.3V 安全直连 STM32",
        price: "¥19",
        tip: "下单建议选“已焊 2.54mm 排针版”省得自己焊小孔！热熔胶立贴在前壁内侧即可穿透亚克力检测静坐微呼吸。",
      },
      g,
      [-1.5, 0.8, 5.2],
      [0, 1.9, 0.6]
    );

    regPin(g, "radar.5V", -0.508, -0.78, -0.55);
    regPin(g, "radar.GND", -0.254, -0.78, -0.55);
    regPin(g, "radar.OUT", 0.0, -0.78, -0.55);
  })();

  // === 5.12 有源蜂鸣器模块（3针：VCC / I/O / GND） ===
  (function buildBuzzer() {
    const g = new THREE.Group();
    g.position.set(0.2, FLOOR_Y + 0.55, 5.3);

    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(2.0, 0.16, 1.5),
      new THREE.MeshStandardMaterial({ color: 0x1e3a8a, roughness: 0.45 })
    );
    g.add(pcb);
    addBoardStandoffs(g, 2.0, 1.5, 0.55, nylonMat);

    const cyl = new THREE.Mesh(new THREE.CylinderGeometry(0.58, 0.58, 0.95, 24), blackPlasticMat);
    cyl.position.set(0.25, 0.55, 0);
    const hole = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.14, 0.08, 12), screwMetalMat);
    hole.position.set(0.25, 1.03, 0);
    g.add(cyl, hole);

    const hdr = createPinHeader(1, 3);
    hdr.position.set(-0.7, 0.08, 0);
    g.add(hdr);

    registerPart(
      {
        id: "buzzer",
        name: "有源蜂鸣器报警模块",
        shortLabel: "有源蜂鸣器",
        pinHint: "VCC/IO(PC4)/GND",
        group: "sensor",
        groupName: "面板传感",
        model: "3.3V 三极管驱动有源蜂鸣器模块（3针）",
        dims: "20 × 15 × 12 mm（正对顶盖 5 孔出音阵）",
        pins: "VCC→3.3V分线排 · I/O→STM32.PC4 · GND→分线排GND",
        voltage: "3.3V 供电",
        price: "¥3",
        tip: "内置三极管驱动，绝不拉坏 STM32 引脚；软件用非阻塞定时器节拍发声。",
      },
      g,
      [0.6, 1.2, 4.4],
      [0, 1.5, 0]
    );

    regPin(g, "buzzer.VCC", -0.7, 0.68, -0.254);
    regPin(g, "buzzer.IO", -0.7, 0.68, 0);
    regPin(g, "buzzer.GND", -0.7, 0.68, 0.254);
  })();

  // === 5.13 0.96 寸 SSD1306 OLED（顶部 4 针丝印：GND / VCC / SCL / SDA） ===
  (function buildOLED() {
    const g = new THREE.Group();
    g.position.set(-5.6, BASE_H + WALL + 0.06, 4.3);

    const oledPcbTex = makeCanvasTexture(280, 280, (ctx, w, h) => {
      ctx.fillStyle = "#1d4ed8";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#fde047";
      ctx.font = "bold 18px Consolas";
      ctx.fillText("GND VCC SCL SDA", 34, 48);
    }).tex;

    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(2.73, 0.16, 2.78),
      [
        blackPlasticMat, blackPlasticMat,
        new THREE.MeshStandardMaterial({ map: oledPcbTex, roughness: 0.42 }),
        blackPlasticMat, blackPlasticMat, blackPlasticMat,
      ]
    );
    pcb.position.y = -0.18;
    g.add(pcb);

    [[-1.12, -1.14], [1.12, -1.14], [-1.12, 1.14], [1.12, 1.14]].forEach(([x, z]) => {
      const s = createScrew(0.14, 0.1, brassMat);
      s.position.set(x, 0.02, z);
      g.add(s);
    });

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
    glass.position.set(0, -0.04, 0.2);
    g.add(glass);

    const hdr = createPinHeader(4, 1);
    hdr.rotation.x = Math.PI;
    hdr.position.set(0, -0.26, -1.08);
    g.add(hdr);

    registerPart(
      {
        id: "oled",
        name: "0.96 寸 SSD1306 OLED 显示屏",
        shortLabel: "0.96寸 OLED",
        pinHint: "I2C1 · 0x3C",
        group: "sensor",
        groupName: "面板传感",
        model: "0.96寸 SSD1306 128×64 I2C 4针（黄蓝双色）",
        dims: "27.3 × 27.8 × 4 mm（4×M2 铜柱贴合顶盖）",
        pins: "GND / VCC(3.3V) / SCL(PB6) / SDA(PB7) 全接 170 孔分线排",
        voltage: "3.3V 供电",
        price: "¥11",
        tip: "⚠️ 高频踩坑提醒：不同厂家 OLED 的 GND 与 VCC 顺序可能互换！插杜邦线前必须看一眼你手里实物背面的丝印！",
      },
      g,
      [-3.8, 7.8, 2.8],
      [0, 1.1, 0]
    );

    regPin(g, "oled.GND", -0.381, -0.82, -1.08);
    regPin(g, "oled.VCC", -0.127, -0.82, -1.08);
    regPin(g, "oled.SCL", 0.127, -0.82, -1.08);
    regPin(g, "oled.SDA", 0.381, -0.82, -1.08);
  })();

  // === 5.14 BH1750 (GY-302) 数字光照传感器（5针：VCC/GND/SCL/SDA/ADDR） ===
  (function buildBH1750() {
    const g = new THREE.Group();
    g.position.set(-1.5, BASE_H + WALL + 0.04, 4.4);

    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(1.85, 0.16, 1.39),
      new THREE.MeshStandardMaterial({ color: 0x0369a1, roughness: 0.42 })
    );
    pcb.position.y = -0.14;
    g.add(pcb);

    const dome = new THREE.Mesh(
      new THREE.SphereGeometry(0.42, 20, 14, 0, Math.PI * 2, 0, Math.PI / 2),
      new THREE.MeshPhysicalMaterial({ color: 0xf8fafc, transparent: true, opacity: 0.85, roughness: 0.2 })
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
        name: "BH1750FVI (GY-302) 数字光照计",
        shortLabel: "BH1750 照度",
        pinHint: "I2C1 · 0x23",
        group: "sensor",
        groupName: "面板传感",
        model: "GY-302 BH1750FVI 16位数字照度传感器",
        dims: "18.5 × 13.9 × 5 mm（顶盖朝上采光窗）",
        pins: "5针: VCC(3.3V) / GND / SCL(PB6) / SDA(PB7) / ADDR(悬空=0x23)",
        voltage: "3.3V 供电",
        price: "¥8",
        tip: "ADDR 脚悬空或接地即为标准地址 0x23，与 OLED(0x3C) 和 INA219(0x40) 完美共存于同一条 I2C1 总线。",
      },
      g,
      [-0.8, 8.0, 3.0],
      [0, 1.1, 0]
    );

    regPin(g, "bh.VCC", -0.508, -0.78, -0.52);
    regPin(g, "bh.GND", -0.254, -0.78, -0.52);
    regPin(g, "bh.SCL", 0.0, -0.78, -0.52);
    regPin(g, "bh.SDA", 0.254, -0.78, -0.52);
  })();

  // === 5.15 EC11 旋转编码器 5 针模块（真实顺序：CLK / DT / SW / + / GND） ===
  (function buildEC11() {
    const g = new THREE.Group();
    g.position.set(2.5, BASE_H + WALL, 4.3);

    const pcb = new THREE.Mesh(
      new THREE.BoxGeometry(2.6, 0.16, 1.9),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.45 })
    );
    pcb.position.y = -0.78;
    g.add(pcb);

    const box = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.65, 1.2), screwMetalMat);
    box.position.y = -0.38;
    g.add(box);

    const nut = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.55, 0.18, 6), screwMetalMat);
    nut.position.y = 0.09;
    g.add(nut);

    ec11KnobGroup = new THREE.Group();
    ec11KnobGroup.position.y = 0.2;
    const knob = new THREE.Mesh(
      new THREE.CylinderGeometry(0.78, 0.82, 1.45, 32),
      new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.82, roughness: 0.26 })
    );
    knob.position.y = 0.725;
    ec11KnobGroup.add(knob);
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
        name: "EC11 旋转编码器 5 针模块",
        shortLabel: "EC11 旋钮",
        pinHint: "CLK/DT/SW/+/GND",
        group: "sensor",
        groupName: "面板传感",
        model: "EC11 带开关 5 针编码器模块（内置上拉电阻）+ 铝旋钮帽",
        dims: "26 × 19 mm + 旋钮 Ø15×H15mm（顶盖开 Ø7mm 孔）",
        pins: "CLK→PC6 · DT→PC7 · SW→PB0 · +→3.3V分线排 · GND→分线排GND",
        voltage: "必须接 3.3V（切勿接 5V，防止给 STM32 上拉过高电压）",
        price: "¥6",
        tip: "拧动调节亮度、短按开关灯、长按切自动恒照度。5 根线全部已在接线表 #41~#45 逐根列出！",
      },
      g,
      [2.0, 8.4, 3.0],
      [0, 2.2, 0]
    );

    regPin(g, "ec11.CLK", -0.508, -1.42, -0.75);
    regPin(g, "ec11.DT", -0.254, -1.42, -0.75);
    regPin(g, "ec11.SW", 0.0, -1.42, -0.75);
    regPin(g, "ec11.VCC", 0.254, -1.42, -0.75);
    regPin(g, "ec11.GND", 0.508, -1.42, -0.75);
  })();

  // === 5.16 状态 LED 指示灯（PC5 + GND） ===
  (function buildStatusLed() {
    const g = new THREE.Group();
    g.position.set(5.6, BASE_H + WALL, 4.4);

    const bezel = new THREE.Mesh(new THREE.CylinderGeometry(0.38, 0.42, 0.25, 20), screwMetalMat);
    bezel.position.y = 0.12;
    g.add(bezel);

    statusLedMat = new THREE.MeshStandardMaterial({
      color: 0x10b981, emissive: 0x10b981, emissiveIntensity: 1.6, roughness: 0.2,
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
        pinHint: "PC5 + GND",
        group: "sensor",
        groupName: "面板传感",
        model: "Ø5mm 带限流电阻面板 LED 指示灯",
        dims: "Ø8mm 安装座（顶盖开 Ø6mm 孔）",
        pins: "正极(+)→STM32.PC5 · 负极(-)→分线排 GND",
        voltage: "3.3V（自带 220Ω 限流电阻）",
        price: "¥2",
        tip: "常亮=正常护眼、慢闪=布防待机、快闪=紧急报警。",
      },
      g,
      [4.2, 7.6, 3.0],
      [0, 1.1, 0]
    );

    regPin(g, "led.POS", -0.12, -0.45, 0);
    regPin(g, "led.GND", 0.12, -0.45, 0);
  })();

  // === 5.17 改装金属折叠双节灯臂 ===
  (function buildLampArm() {
    const g = new THREE.Group();
    const baseZ = -3.8;
    const baseY = BASE_H + WALL;

    const flange = new THREE.Mesh(new THREE.CylinderGeometry(2.6, 2.8, 0.45, 32), darkMetalMat);
    flange.position.set(0, baseY + 0.225, baseZ);
    g.add(flange);
    [[1.75, 1.75], [-1.75, 1.75], [1.75, -1.75], [-1.75, -1.75]].forEach(([dx, dz]) => {
      const s = createScrew(0.28, 0.16, screwMetalMat);
      s.position.set(dx, baseY + 0.48, baseZ + dz);
      g.add(s);
    });

    armTubeMat = new THREE.MeshStandardMaterial({
      color: 0x333c4e, metalness: 0.78, roughness: 0.3, transparent: true, opacity: 0.48,
    });
    armTubeMat.userData.sharedDynamic = true;

    const p0 = new THREE.Vector3(0, baseY + 0.4, baseZ);
    const p1 = new THREE.Vector3(0, 25.5, -8.5);
    const p2 = new THREE.Vector3(0, 33.4, 2.8);

    function addArmSegment(a, b, r) {
      const dir = new THREE.Vector3().subVectors(b, a);
      const seg = new THREE.Mesh(new THREE.CylinderGeometry(r, r, dir.length(), 20), armTubeMat);
      seg.position.copy(a).add(b).multiplyScalar(0.5);
      seg.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
      g.add(seg);
    }
    addArmSegment(p0, p1, 0.88);
    addArmSegment(p1, p2, 0.76);

    [p0, p1, p2].forEach((pt, idx) => {
      const r = idx === 1 ? 1.35 : 1.05;
      const joint = new THREE.Mesh(new THREE.CylinderGeometry(r, r, 2.3, 24), aluMat);
      joint.rotation.z = Math.PI / 2;
      joint.position.copy(pt);
      g.add(joint);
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
        pinHint: "内穿 3 根 22AWG 灯线",
        group: "arm",
        groupName: "灯臂",
        model: "成品铝合金双节折叠支架（底座 4×M4 螺丝固定）",
        dims: "下臂 195mm + 上臂 138mm（中空管穿线）",
        pins: "管内仅穿 3 根线：红(12V+) / 黄(暖光W-) / 白(冷光C-)",
        voltage: "12V 直流穿管",
        price: "¥45",
        tip: "金属中空管既稳固又藏线；穿线处套橡胶护圈防止铝管边缘磨破线皮。",
      },
      g,
      [0, 7.0, -3.5],
      [2.6, 20.0, -6.0]
    );
  })();

  // === 5.18 灯头 3 层：铝散热灯罩 / 24 珠双色温 LED 铝基板 / 柔光扩散板 ===
  const HEAD_CENTER = new THREE.Vector3(0, 33.4, 5.2);
  const HEAD_W = 14.8;
  const HEAD_D = 5.4;

  (function buildLampHeadShell() {
    const g = new THREE.Group();
    g.position.copy(HEAD_CENTER);

    const shellMat = new THREE.MeshStandardMaterial({ color: 0x29303f, metalness: 0.78, roughness: 0.32 });
    const topBody = new THREE.Mesh(new THREE.BoxGeometry(HEAD_W, 0.9, HEAD_D), shellMat);
    topBody.position.y = 0.75;
    g.add(topBody);

    for (let i = -3; i <= 3; i++) {
      const fin = new THREE.Mesh(new THREE.BoxGeometry(HEAD_W - 0.8, 0.24, 0.22), aluMat);
      fin.position.set(0, 1.32, i * 0.65);
      g.add(fin);
    }

    [
      [HEAD_W, 1.35, 0.3, 0, 0.15, HEAD_D / 2 - 0.15],
      [HEAD_W, 1.35, 0.3, 0, 0.15, -HEAD_D / 2 + 0.15],
      [0.3, 1.35, HEAD_D, -HEAD_W / 2 + 0.15, 0.15, 0],
      [0.3, 1.35, HEAD_D, HEAD_W / 2 - 0.15, 0.15, 0],
    ].forEach(([w, h, d, x, y, z]) => {
      const side = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), shellMat);
      side.position.set(x, y, z);
      g.add(side);
    });

    [[-6.4, -2.0], [6.4, -2.0], [-6.4, 2.0], [6.4, 2.0]].forEach(([x, z]) => {
      const s = createScrew(0.24, 0.14, screwMetalMat);
      s.position.set(x, 1.24, z);
      g.add(s);
    });

    registerPart(
      {
        id: "head_shell",
        name: "阳极氧化铝散热灯罩外壳",
        shortLabel: "铝散热灯罩",
        pinHint: "7 鳍片散热",
        group: "head",
        groupName: "灯头光源",
        model: "铝制灯头外壳（带散热鳍片 + 4×M3 螺丝）",
        dims: "148 × 54 × 22 mm",
        pins: "贴合 LED 铝基板被动导热",
        voltage: "纯铝结构",
        price: "含在改装台灯内",
        tip: "10W LED 须贴紧铝外壳散热，严禁用 PLA 闷烤灯板。",
      },
      g,
      [0, 14.0, 2.5],
      [0, 2.4, 0]
    );
  })();

  (function buildLedBoard() {
    const g = new THREE.Group();
    g.position.set(HEAD_CENTER.x, HEAD_CENTER.y + 0.15, HEAD_CENTER.z);

    const thermalPad = new THREE.Mesh(
      new THREE.BoxGeometry(HEAD_W - 1.2, 0.08, HEAD_D - 1.2),
      new THREE.MeshStandardMaterial({ color: 0x60a5fa, roughness: 0.6 })
    );
    thermalPad.position.y = 0.14;
    g.add(thermalPad);

    const board = new THREE.Mesh(
      new THREE.BoxGeometry(HEAD_W - 0.9, 0.16, HEAD_D - 0.9),
      new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.45, roughness: 0.35 })
    );
    g.add(board);

    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < 12; col++) {
        const isWarm = (row + col) % 2 === 0;
        const baseColor = isWarm ? 0xffb347 : 0xe0f2fe;
        const ledMat = new THREE.MeshStandardMaterial({
          color: baseColor, emissive: baseColor, emissiveIntensity: 1.5, roughness: 0.2,
        });
        ledMat.userData.sharedDynamic = true;
        if (isWarm) warmLedMeshes.push(ledMat);
        else coolLedMeshes.push(ledMat);

        const smd = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.1, 0.34), ledMat);
        smd.position.set(-5.7 + col * 1.04, -0.12, row === 0 ? -0.95 : 0.95);
        g.add(smd);
      }
    }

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
        shortLabel: "双色温 LED 板",
        pinHint: "V+ / W- / C-",
        group: "head",
        groupName: "灯头光源",
        model: "12V 2835 3线共阳双色温（2700K+6500K）8W 铝基板",
        dims: "139 × 45 × 1.6 mm（带限流电阻，直通 12V 恒压）",
        pins: "V+(红)←WAGO-12V+ · W-(黄)←MOS#1.OUT- · C-(白)←MOS#2.OUT-",
        voltage: "12V 恒压双路 20kHz PWM",
        price: "¥16",
        tip: "焊点务必套热缩管绝缘，防止碰到铝散热壳造成 12V 短路！",
      },
      g,
      [0, 10.6, 2.5],
      [7.6, 0.4, 0]
    );

    regPin(g, "led_head.V_POS", -1.0, 0.12, -1.8);
    regPin(g, "led_head.W_NEG", 0.0, 0.12, -1.8);
    regPin(g, "led_head.C_NEG", 1.0, 0.12, -1.8);
  })();

  (function buildDiffuser() {
    const g = new THREE.Group();
    g.position.set(HEAD_CENTER.x, HEAD_CENTER.y - 0.55, HEAD_CENTER.z);

    diffuserMat = new THREE.MeshStandardMaterial({
      color: 0xfff3dc, emissive: 0xffd296, emissiveIntensity: 1.25, roughness: 0.25, transparent: true, opacity: 0.92,
    });
    diffuserMat.userData.sharedDynamic = true;
    g.add(new THREE.Mesh(new THREE.BoxGeometry(HEAD_W - 0.65, 0.22, HEAD_D - 0.65), diffuserMat));

    beamMat = new THREE.MeshBasicMaterial({
      color: 0xffd296, transparent: true, opacity: 0.055, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending,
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
        pinHint: "无眩光匀光",
        group: "head",
        groupName: "灯头光源",
        model: "2.5mm 雾面乳白 PMMA 扩散板",
        dims: "141 × 47 × 2.5 mm",
        pins: "纯光学件，消除灯珠眩光并均匀混色",
        voltage: "无电连接",
        price: "¥9",
        tip: "让冷暖灯珠融合成一体均匀护眼面光源。",
      },
      g,
      [0, 7.0, 2.5],
      [-7.6, -0.4, 0]
    );
  })();

  // === 5.19 桌面 1080P USB 手势摄像头 ===
  (function buildUsbCamera() {
    const g = new THREE.Group();
    g.position.set(17.5, 0, -4.5);
    g.rotation.y = -0.58;
    cameraRigGroup = g;

    const stand = new THREE.Mesh(new THREE.CylinderGeometry(2.2, 2.5, 0.4, 24), darkMetalMat);
    stand.position.y = 0.2;
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.32, 12.5, 16), aluMat);
    pole.position.y = 6.4;
    const camBody = new THREE.Mesh(new THREE.BoxGeometry(4.6, 2.2, 2.1), blackPlasticMat);
    camBody.position.set(0, 13.0, 0);
    const lensRing = new THREE.Mesh(new THREE.CylinderGeometry(0.85, 0.9, 0.5, 24), aluMat);
    lensRing.rotation.x = Math.PI / 2;
    lensRing.position.set(0, 13.0, 1.15);
    const lensGlass = new THREE.Mesh(
      new THREE.CylinderGeometry(0.62, 0.62, 0.12, 24),
      new THREE.MeshPhysicalMaterial({ color: 0x1e3a8a, metalness: 0.6, roughness: 0.08 })
    );
    lensGlass.rotation.x = Math.PI / 2;
    lensGlass.position.set(0, 13.0, 1.38);
    const camLed = new THREE.Mesh(
      new THREE.SphereGeometry(0.14, 12, 12),
      new THREE.MeshStandardMaterial({ color: 0x10b981, emissive: 0x10b981, emissiveIntensity: 1.6 })
    );
    camLed.position.set(1.4, 13.4, 1.08);
    g.add(stand, pole, camBody, lensRing, lensGlass, camLed);

    registerPart(
      {
        id: "usb_camera",
        name: "1080P 免驱 USB 手势摄像头",
        shortLabel: "1080P 摄像头",
        pinHint: "PC 视觉端",
        group: "core",
        groupName: "PC 生态",
        model: "1080P 免驱广角 USB 摄像头（直插电脑）",
        dims: "机身 46 × 22 × 21 mm",
        pins: "USB 直插笔记本，识别手势后经 Wi-Fi/USB 发 CMD 帧给台灯",
        voltage: "PC USB 5V",
        price: "¥69",
        tip: "脱离台灯底座独立接电脑，完全不占单片机算力。",
      },
      g,
      [5.5, 0, -2.5],
      [0, 15.2, 0]
    );
  })();

  // ---------------------- 6. 51 根一根不少的真实点对点物理导线表 ----------------------
  // 每一根线都严格从 PIN_ANCHORS[fromPin] 精确连到 PIN_ANCHORS[toPin]，一根不漏！
  const WIRING_SPECS = [
    // === 组 1: 12V 功率主干与大电流共地（22AWG 粗线，8 根） ===
    { id: "w01", cat: "pwr12", from: "dc.POS", to: "ina.VIN_POS", fromLabel: "DC母座[+12V]", toLabel: "INA219[VIN+]", fromPart: "power_hub", toPart: "ina219", color: 0xef4444, gauge: "22AWG 红", note: "12V 总正极先串进功率计 VIN+" },
    { id: "w02", cat: "pwr12", from: "ina.VIN_NEG", to: "wago12.P1", fromLabel: "INA219[VIN-]", toLabel: "WAGO-12V+[孔1]", fromPart: "ina219", toPart: "power_hub", color: 0xef4444, gauge: "22AWG 红", note: "经采样电阻输出 12V+ 到总汇流排", flow: true },
    { id: "w03", cat: "pwr12", from: "wago12.P2", to: "buck.IN_POS", fromLabel: "WAGO-12V+[孔2]", toLabel: "MP1584[IN+]", fromPart: "power_hub", toPart: "buck_5v", color: 0xef4444, gauge: "22AWG 红", note: "给 5V 降压模块供 12V 直流输入" },
    { id: "w04", cat: "pwr12", from: "dc.NEG", to: "wagognd.P5", fromLabel: "DC母座[-GND]", toLabel: "WAGO-GND[孔5]", fromPart: "power_hub", toPart: "power_hub", color: 0x1e293b, gauge: "22AWG 黑", note: "12V 电源负极进入全系统星型共地总排" },
    { id: "w05", cat: "pwr12", from: "wagognd.P4", to: "buck.IN_NEG", fromLabel: "WAGO-GND[孔4]", toLabel: "MP1584[IN-]", fromPart: "power_hub", toPart: "buck_5v", color: 0x1e293b, gauge: "22AWG 黑", note: "降压板输入负极回流总地" },
    { id: "w06", cat: "pwr12", from: "wagognd.P3", to: "mos_warm.DC_NEG", fromLabel: "WAGO-GND[孔3]", toLabel: "暖光MOS#1[DC-]", fromPart: "power_hub", toPart: "mos_warm", color: 0x1e293b, gauge: "22AWG 黑", note: "暖光 MOS 功率级低侧回流总地" },
    { id: "w07", cat: "pwr12", from: "wagognd.P2", to: "mos_cool.DC_NEG", fromLabel: "WAGO-GND[孔2]", toLabel: "冷光MOS#2[DC-]", fromPart: "power_hub", toPart: "mos_cool", color: 0x1e293b, gauge: "22AWG 黑", note: "冷光 MOS 功率级低侧回流总地" },
    { id: "w08", cat: "pwr12", from: "wagognd.P1", to: "bb.GND_IN", fromLabel: "WAGO-GND[孔1]", toLabel: "170孔分线排[GND]", fromPart: "power_hub", toPart: "mini_bb", color: 0x1e293b, gauge: "杜邦 黑", note: "把星型总地引入 170 孔分线排供全部模块共地" },

    // === 组 2: 5V 稳压供电与主控/无线/雷达共地（8 根） ===
    { id: "w09", cat: "pwr53", from: "buck.OUT_POS", to: "bb.5V_IN", fromLabel: "MP1584[OUT+ 5V]", toLabel: "170孔分线排[5V]", fromPart: "buck_5v", toPart: "mini_bb", color: 0xf97316, gauge: "杜邦 橙", note: "先用万用表确认 5.0V 再插！进入 5V 汇流排", flow: true },
    { id: "w10", cat: "pwr53", from: "buck.OUT_NEG", to: "wagognd.P4", fromLabel: "MP1584[OUT-]", toLabel: "WAGO-GND[孔4]", fromPart: "buck_5v", toPart: "power_hub", color: 0x334155, gauge: "杜邦 黑", note: "降压输出地连回总地排" },
    { id: "w11", cat: "pwr53", from: "bb.5V_STM", to: "stm32.5V", fromLabel: "分线排[5V]", toLabel: "STM32[5V]", fromPart: "mini_bb", toPart: "stm32", color: 0xf97316, gauge: "杜邦 橙", note: "给 STM32 核心板 5V 供电（板载 LDO 稳出 3.3V）" },
    { id: "w12", cat: "pwr53", from: "bb.5V_ESP", to: "esp32.5V", fromLabel: "分线排[5V]", toLabel: "ESP32[5V/VIN]", fromPart: "mini_bb", toPart: "esp32", color: 0xf97316, gauge: "杜邦 橙", note: "给 ESP32 供 5V 电源" },
    { id: "w13", cat: "pwr53", from: "bb.5V_RAD", to: "radar.5V", fromLabel: "分线排[5V]", toLabel: "LD2410C[VCC 5V]", fromPart: "mini_bb", toPart: "radar", color: 0xf97316, gauge: "杜邦 橙", note: "给 24GHz 毫米波雷达供 5V 电源（>200mA）" },
    { id: "w14", cat: "pwr53", from: "stm32.GND_B", to: "bb.GND_IN", fromLabel: "STM32[GND]", toLabel: "分线排[GND]", fromPart: "stm32", toPart: "mini_bb", color: 0x334155, gauge: "杜邦 黑", note: "STM32 主控板共地" },
    { id: "w15", cat: "pwr53", from: "esp32.GND", to: "wagognd.P1", fromLabel: "ESP32[GND]", toLabel: "WAGO-GND[孔1]", fromPart: "esp32", toPart: "power_hub", color: 0x334155, gauge: "杜邦 黑", note: "ESP32 与主控共地（串口通信必备）" },
    { id: "w16", cat: "pwr53", from: "radar.GND", to: "bb.GND_IN", fromLabel: "LD2410C[GND]", toLabel: "分线排[GND]", fromPart: "radar", toPart: "mini_bb", color: 0x334155, gauge: "杜邦 黑", note: "毫米波雷达共地" },

    // === 组 3: 3.3V 传感器供电与各外设独立地线（12 根） ===
    { id: "w17", cat: "pwr53", from: "stm32.3V3_B", to: "bb.3V3_IN", fromLabel: "STM32[3.3V]", toLabel: "分线排[3.3V]", fromPart: "stm32", toPart: "mini_bb", color: 0x3b82f6, gauge: "杜邦 蓝", note: "由 STM32 板载 3.3V 引出至 3.3V 汇流排", flow: true },
    { id: "w18", cat: "pwr53", from: "bb.3V3_OLED", to: "oled.VCC", fromLabel: "分线排[3.3V]", toLabel: "OLED[VCC]", fromPart: "mini_bb", toPart: "oled", color: 0x3b82f6, gauge: "杜邦 蓝", note: "⚠️ 插前必核对实物 OLED 背面 VCC/GND 顺序！" },
    { id: "w19", cat: "pwr53", from: "bb.GND_OLED", to: "oled.GND", fromLabel: "分线排[GND]", toLabel: "OLED[GND]", fromPart: "mini_bb", toPart: "oled", color: 0x475569, gauge: "杜邦 黑", note: "OLED 屏幕地线" },
    { id: "w20", cat: "pwr53", from: "bb.3V3_BH", to: "bh.VCC", fromLabel: "分线排[3.3V]", toLabel: "BH1750[VCC]", fromPart: "mini_bb", toPart: "bh1750", color: 0x3b82f6, gauge: "杜邦 蓝", note: "数字光照传感器 3.3V 供电" },
    { id: "w21", cat: "pwr53", from: "bb.GND_BH", to: "bh.GND", fromLabel: "分线排[GND]", toLabel: "BH1750[GND]", fromPart: "mini_bb", toPart: "bh1750", color: 0x475569, gauge: "杜邦 黑", note: "BH1750 地线（ADDR 悬空默认 0x23）" },
    { id: "w22", cat: "pwr53", from: "bb.3V3_INA", to: "ina.VCC", fromLabel: "分线排[3.3V]", toLabel: "INA219[VCC]", fromPart: "mini_bb", toPart: "ina219", color: 0x3b82f6, gauge: "杜邦 蓝", note: "功率计芯片逻辑 3.3V 供电" },
    { id: "w23", cat: "pwr53", from: "bb.GND_INA", to: "ina.GND", fromLabel: "分线排[GND]", toLabel: "INA219[GND]", fromPart: "mini_bb", toPart: "ina219", color: 0x475569, gauge: "杜邦 黑", note: "INA219 逻辑参考地（必须与 12V 共地）" },
    { id: "w24", cat: "pwr53", from: "bb.3V3_EC11", to: "ec11.VCC", fromLabel: "分线排[3.3V]", toLabel: "EC11[+]", fromPart: "mini_bb", toPart: "ec11", color: 0x3b82f6, gauge: "杜邦 蓝", note: "EC11 内置上拉电阻必须接 3.3V（勿接 5V）" },
    { id: "w25", cat: "pwr53", from: "bb.GND_EC11", to: "ec11.GND", fromLabel: "分线排[GND]", toLabel: "EC11[GND]", fromPart: "mini_bb", toPart: "ec11", color: 0x475569, gauge: "杜邦 黑", note: "EC11 编码器公共地" },
    { id: "w26", cat: "pwr53", from: "bb.3V3_BUZ", to: "buzzer.VCC", fromLabel: "分线排[3.3V]", toLabel: "蜂鸣器[VCC]", fromPart: "mini_bb", toPart: "buzzer", color: 0x3b82f6, gauge: "杜邦 蓝", note: "有源蜂鸣器模块 3.3V 电源" },
    { id: "w27", cat: "pwr53", from: "bb.GND_BUZ", to: "buzzer.GND", fromLabel: "分线排[GND]", toLabel: "蜂鸣器[GND]", fromPart: "mini_bb", toPart: "buzzer", color: 0x475569, gauge: "杜邦 黑", note: "有源蜂鸣器地线" },
    { id: "w28", cat: "pwr53", from: "bb.GND_LED", to: "led.GND", fromLabel: "分线排[GND]", toLabel: "状态LED[-]", fromPart: "mini_bb", toPart: "status_led", color: 0x475569, gauge: "杜邦 黑", note: "状态指示灯负极回地" },

    // === 组 4: 20kHz PWM 控制与穿灯臂 3 根灯线（7 根） ===
    { id: "w29", cat: "pwm", from: "stm32.PD12", to: "mos_warm.PWM", fromLabel: "STM32[PD12 TIM4_CH1]", toLabel: "暖光MOS#1[PWM]", fromPart: "stm32", toPart: "mos_warm", color: 0xfacc15, gauge: "杜邦 黄", note: "暖白 2700K 通道 20kHz PWM 触发信号（避开天空星 PA0 按键）", flow: true },
    { id: "w30", cat: "pwm", from: "stm32.GND_T", to: "mos_warm.GND", fromLabel: "STM32[GND]", toLabel: "暖光MOS#1[GND]", fromPart: "stm32", toPart: "mos_warm", color: 0x334155, gauge: "杜邦 黑", note: "暖光 MOS 逻辑参考地" },
    { id: "w31", cat: "pwm", from: "stm32.PD13", to: "mos_cool.PWM", fromLabel: "STM32[PD13 TIM4_CH2]", toLabel: "冷光MOS#2[PWM]", fromPart: "stm32", toPart: "mos_cool", color: 0x7dd3fc, gauge: "杜邦 白蓝", note: "冷白 6500K 通道 20kHz PWM 触发信号", flow: true },
    { id: "w32", cat: "pwm", from: "stm32.GND_T", to: "mos_cool.GND", fromLabel: "STM32[GND]", toLabel: "冷光MOS#2[GND]", fromPart: "stm32", toPart: "mos_cool", color: 0x334155, gauge: "杜邦 黑", note: "冷光 MOS 逻辑参考地" },
    {
      id: "w33", cat: "pwm", from: "wago12.P3", to: "led_head.V_POS",
      fromLabel: "WAGO-12V+[孔3]", toLabel: "灯头LED[V+ 红]", fromPart: "power_hub", toPart: "led_board",
      color: 0xef4444, gauge: "22AWG 红(穿臂)", note: "穿金属灯臂第1根线：12V 公共正极直供灯板", flow: true,
      via: [[5.2, 1.5, -2.6], [0.22, 6.2, -3.8], [0.22, 25.5, -8.5], [0.22, 33.4, 2.8]],
    },
    {
      id: "w34", cat: "pwm", from: "mos_warm.OUT_NEG", to: "led_head.W_NEG",
      fromLabel: "暖光MOS#1[OUT-]", toLabel: "灯头LED[W- 暖]", fromPart: "mos_warm", toPart: "led_board",
      color: 0xfacc15, gauge: "22AWG 黄(穿臂)", note: "穿金属灯臂第2根线：暖白灯珠 20kHz PWM 负极回路", flow: true,
      via: [[2.1, 2.2, -4.1], [-0.18, 6.2, -3.8], [-0.18, 25.5, -8.5], [-0.18, 33.4, 2.8]],
    },
    {
      id: "w35", cat: "pwm", from: "mos_cool.OUT_NEG", to: "led_head.C_NEG",
      fromLabel: "冷光MOS#2[OUT-]", toLabel: "灯头LED[C- 冷]", fromPart: "mos_cool", toPart: "led_board",
      color: 0xe0f2fe, gauge: "22AWG 白(穿臂)", note: "穿金属灯臂第3根线：冷白灯珠 20kHz PWM 负极回路", flow: true,
      via: [[1.8, 2.1, -2.9], [0.0, 6.2, -3.55], [0.0, 25.5, -8.25], [0.0, 33.4, 3.05]],
    },

    // === 组 5: I2C1 完整双线（SCL 紫 + SDA 粉分开逐根接！8 根） ===
    { id: "w36", cat: "i2c", from: "stm32.PB6", to: "bb.SCL_IN", fromLabel: "STM32[PB6 SCL]", toLabel: "分线排[SCL]", fromPart: "stm32", toPart: "mini_bb", color: 0xa855f7, gauge: "杜邦 紫", note: "I2C1 主时钟线引入分线排（400kHz）", flow: true },
    { id: "w37", cat: "i2c", from: "bb.SCL_OLED", to: "oled.SCL", fromLabel: "分线排[SCL]", toLabel: "OLED[SCL]", fromPart: "mini_bb", toPart: "oled", color: 0xa855f7, gauge: "杜邦 紫", note: "OLED 时钟线 (0x3C)" },
    { id: "w38", cat: "i2c", from: "bb.SCL_BH", to: "bh.SCL", fromLabel: "分线排[SCL]", toLabel: "BH1750[SCL]", fromPart: "mini_bb", toPart: "bh1750", color: 0xa855f7, gauge: "杜邦 紫", note: "光照传感器时钟线 (0x23)" },
    { id: "w39", cat: "i2c", from: "bb.SCL_INA", to: "ina.SCL", fromLabel: "分线排[SCL]", toLabel: "INA219[SCL]", fromPart: "mini_bb", toPart: "ina219", color: 0xa855f7, gauge: "杜邦 紫", note: "功率监测时钟线 (0x40)" },
    { id: "w40", cat: "i2c", from: "stm32.PB7", to: "bb.SDA_IN", fromLabel: "STM32[PB7 SDA]", toLabel: "分线排[SDA]", fromPart: "stm32", toPart: "mini_bb", color: 0xec4899, gauge: "杜邦 粉", note: "I2C1 主数据线引入分线排（与 SCL 明确分色）", flow: true },
    { id: "w41", cat: "i2c", from: "bb.SDA_OLED", to: "oled.SDA", fromLabel: "分线排[SDA]", toLabel: "OLED[SDA]", fromPart: "mini_bb", toPart: "oled", color: 0xec4899, gauge: "杜邦 粉", note: "OLED 数据线 (0x3C)" },
    { id: "w42", cat: "i2c", from: "bb.SDA_BH", to: "bh.SDA", fromLabel: "分线排[SDA]", toLabel: "BH1750[SDA]", fromPart: "mini_bb", toPart: "bh1750", color: 0xec4899, gauge: "杜邦 粉", note: "光照传感器数据线 (0x23)" },
    { id: "w43", cat: "i2c", from: "bb.SDA_INA", to: "ina.SDA", fromLabel: "分线排[SDA]", toLabel: "INA219[SDA]", fromPart: "mini_bb", toPart: "ina219", color: 0xec4899, gauge: "杜邦 粉", note: "功率监测数据线 (0x40)" },

    // === 组 6: UART2 交叉双线 + 雷达 + EC11 + 蜂鸣/状态灯（8 根，总计 51 根 -> 精简编号 w01~w51！） ===
    { id: "w44", cat: "ctrl", from: "stm32.PA2", to: "esp32.IO16", fromLabel: "STM32[PA2 TX2]", toLabel: "ESP32[IO16 RX2]", fromPart: "stm32", toPart: "esp32", color: 0x38bdf8, gauge: "杜邦 青", note: "UART2 发送→接收交叉线（115200bps 上报 TEL 遥测）", flow: true },
    { id: "w45", cat: "ctrl", from: "esp32.IO17", to: "stm32.PA3", fromLabel: "ESP32[IO17 TX2]", toLabel: "STM32[PA3 RX2]", fromPart: "esp32", toPart: "stm32", color: 0x06b6d4, gauge: "杜邦 深青", note: "UART2 发送→接收交叉线（下发 CMD 控制帧）", flow: true },
    { id: "w46", cat: "ctrl", from: "radar.OUT", to: "stm32.PB12", fromLabel: "LD2410C[OUT 3.3V]", toLabel: "STM32[PB12]", fromPart: "radar", toPart: "stm32", color: 0x22d3ee, gauge: "杜邦 浅青", note: "有人静坐输出高电平 3.3V，无人输出 0V" },
    { id: "w47", cat: "ctrl", from: "ec11.CLK", to: "stm32.PC6", fromLabel: "EC11[CLK A相]", toLabel: "STM32[PC6 TIM3_CH1]", fromPart: "ec11", toPart: "stm32", color: 0x34d399, gauge: "杜邦 绿", note: "编码器正交解码 A 相（AF2，避开高配版 PA4~PA7 Flash）" },
    { id: "w48", cat: "ctrl", from: "ec11.DT", to: "stm32.PC7", fromLabel: "EC11[DT B相]", toLabel: "STM32[PC7 TIM3_CH2]", fromPart: "ec11", toPart: "stm32", color: 0x10b981, gauge: "杜邦 深绿", note: "编码器正交解码 B 相（判定正反转）" },
    { id: "w49", cat: "ctrl", from: "ec11.SW", to: "stm32.PB0", fromLabel: "EC11[SW 按键]", toLabel: "STM32[PB0 EXTI0]", fromPart: "ec11", toPart: "stm32", color: 0x84cc16, gauge: "杜邦 黄绿", note: "旋钮按压开关（短按开关/长按切自动）" },
    { id: "w50", cat: "ctrl", from: "stm32.PC4", to: "buzzer.IO", fromLabel: "STM32[PC4]", toLabel: "蜂鸣器[I/O]", fromPart: "stm32", toPart: "buzzer", color: 0xf43f5e, gauge: "杜邦 玫红", note: "报警蜂鸣控制信号（非阻塞节拍）" },
    { id: "w51", cat: "ctrl", from: "stm32.PC5", to: "led.POS", fromLabel: "STM32[PC5]", toLabel: "状态LED[+]", fromPart: "stm32", toPart: "status_led", color: 0xfb7185, gauge: "杜邦 浅红", note: "布防/报警指示灯驱动信号" },
  ];

  // 自动构建全部 51 根真实 3D 导线
  WIRING_SPECS.forEach((spec, idx) => {
    const pStart = PIN_ANCHORS[spec.from];
    const pEnd = PIN_ANCHORS[spec.to];
    if (!pStart || !pEnd) {
      console.warn("Missing pin anchor:", spec.id, spec.from, spec.to);
      return;
    }

    let pts;
    if (spec.via) {
      pts = [pStart.clone(), ...spec.via.map((v) => new THREE.Vector3(v[0], v[1], v[2])), pEnd.clone()];
    } else {
      // 自动生成干净立体的拱形理线路径，避免穿模板卡
      const lift = 0.55 + (idx % 5) * 0.14;
      const midY = Math.max(pStart.y, pEnd.y) + lift;
      const p1 = new THREE.Vector3(pStart.x, Math.min(5.2, pStart.y + 0.45), pStart.z);
      const mid = new THREE.Vector3((pStart.x + pEnd.x) / 2, Math.min(5.45, midY), (pStart.z + pEnd.z) / 2);
      const p2 = new THREE.Vector3(pEnd.x, Math.min(5.2, pEnd.y + 0.45), pEnd.z);
      pts = [pStart.clone(), p1, mid, p2, pEnd.clone()];
    }

    const radius = spec.gauge.includes("22AWG") ? 0.115 : 0.068;
    const curve = new THREE.CatmullRomCurve3(pts, false, "catmullrom", 0.35);
    const geo = new THREE.TubeGeometry(curve, spec.via ? 44 : 24, radius, 7, false);
    const mat = new THREE.MeshStandardMaterial({
      color: spec.color,
      emissive: spec.color,
      emissiveIntensity: 0.14,
      roughness: 0.45,
      metalness: 0.12,
      transparent: true,
      opacity: 0.94,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.userData.wireId = spec.id;
    scene.add(mesh);
    clickableWires.push(mesh);

    if (spec.flow) {
      const pCount = spec.via ? 5 : 3;
      for (let i = 0; i < pCount; i++) {
        const dot = new THREE.Mesh(
          new THREE.SphereGeometry(radius * 1.85, 8, 8),
          new THREE.MeshBasicMaterial({ color: spec.color })
        );
        scene.add(dot);
        flowParticles.push({
          mesh: dot,
          curve,
          wireId: spec.id,
          cat: spec.cat,
          t: i / pCount,
          speed: spec.cat === "pwm" ? 0.36 : 0.25,
        });
      }
    }

    wiresRegistry.push({
      ...spec,
      num: String(idx + 1).padStart(2, "0"),
      mesh,
      pStart: pStart.clone(),
      pEnd: pEnd.clone(),
    });
  });

  // 更新界面导线总数文案（51 根全量！）
  const TOTAL_WIRES = wiresRegistry.length;
  document.querySelector('[data-wire="all"]').innerHTML = `<span class="dot" style="background:#f5a623"></span>全部(${TOTAL_WIRES})`;
  document.querySelector(".brand-title .badge-tag").textContent = `Datasheet 核准 · ${TOTAL_WIRES} 根全量接线`;

  // ---------------------- 7. 动态刷新 OLED / 双色温灯珠 / 桌面光斑 ----------------------
  function cctToRgb(kelvin) {
    const t = Math.max(0, Math.min(1, (kelvin - 2700) / (6500 - 2700)));
    return {
      r: Math.round(255 - t * 35),
      g: Math.round(182 + t * 56),
      b: Math.round(98 + t * 157),
      alphaCool: t,
      alphaWarm: 1 - t,
    };
  }

  function updateOledCanvas() {
    if (!oledCtx) return;
    const disp = getDisplayState();
    const ctx = oledCtx;
    ctx.fillStyle = "#040812";
    ctx.fillRect(0, 0, 256, 128);
    ctx.fillStyle = "#facc15";
    ctx.font = "bold 18px Consolas";
    const modeTag = disp.isCloud
      ? (disp.hasData ? (disp.mode || (disp.pidEnabled ? "AUTO" : "MANUAL")) : "WAIT")
      : (disp.pidEnabled ? "SIM-PID" : "SIM-MAN");
    ctx.fillText(`${disp.isCloud ? "CLOUD" : "LOCAL"}  ${modeTag}`, 10, 24);
    ctx.fillRect(8, 30, 240, 2);
    ctx.fillStyle = "#38bdf8";
    ctx.font = "bold 24px Consolas";
    if (!disp.hasData) {
      ctx.fillText(disp.status === "offline" ? "OFFLINE" : "NO TELEM", 10, 64);
    } else if (!disp.powerOn) {
      ctx.fillText("STANDBY", 10, 64);
    } else if (!disp.sensorValid || disp.currentLux === null) {
      ctx.fillText("LUX: --", 10, 64);
    } else {
      ctx.fillText(`${Math.round(disp.currentLux)} Lux`, 10, 64);
    }
    ctx.font = "17px Consolas";
    ctx.fillStyle = "#93c5fd";
    const brtStr = !disp.hasData || disp.brightness === null ? "--" : `${disp.powerOn ? Math.round(disp.brightness) : 0}%`;
    const cctStr = !disp.hasData || disp.cct === null ? "--" : `${Math.round(disp.cct)}K`;
    ctx.fillText(`BRT:${brtStr}  ${cctStr}`, 10, 94);
    const linkStr = disp.isCloud
      ? (disp.telemetryStale ? "STALE" : (disp.connected ? "SYNC" : "DISC"))
      : "SIM";
    const radarStr = disp.presence === null ? "--" : (disp.presence ? "IN" : "OUT");
    ctx.fillText(`RADAR:${radarStr}  ${linkStr}`, 10, 120);
    oledTexture.needsUpdate = true;
  }

  function syncControlPanelFromDisplay() {
    const disp = getDisplayState();
    const canWrite = !disp.isCloud || cloudWriteAllowed;
    const btnPower = document.getElementById("btnPower");
    const sBright = document.getElementById("sliderBright");
    const vBright = document.getElementById("valBright");
    const sCct = document.getElementById("sliderCct");
    const vCct = document.getElementById("valCct");
    const btnPid = document.getElementById("btnPidSim");
    const btnDisturb = document.getElementById("btnEnvDisturb");
    const titleEl = document.getElementById("simPanelTitle");

    if (titleEl) {
      titleEl.textContent = disp.isCloud
        ? `云端设备联动${disp.deviceId ? ` · ${disp.deviceId}` : ""}`
        : "本地独立通电与 PID 模拟";
    }
    if (btnPower) {
      btnPower.disabled = !canWrite;
      btnPower.classList.toggle("active", Boolean(disp.powerOn));
      btnPower.textContent = disp.powerOn === null
        ? "○ 状态未知"
        : (disp.powerOn ? "● 已通电点亮" : "○ 已关灯待机");
    }
    if (sBright) {
      sBright.disabled = !canWrite;
      if (document.activeElement !== sBright && disp.brightness !== null) {
        sBright.value = Math.round(disp.brightness);
      }
    }
    if (vBright) {
      vBright.textContent = disp.brightness === null ? "—" : `${Math.round(disp.brightness)}%`;
    }
    if (sCct) {
      sCct.disabled = !canWrite;
      if (document.activeElement !== sCct && disp.cct !== null) {
        sCct.value = Math.round(disp.cct);
      }
    }
    if (vCct) {
      vCct.textContent = disp.cct === null ? "—" : `${Math.round(disp.cct)} K`;
    }
    if (btnPid) {
      btnPid.disabled = !canWrite;
      btnPid.classList.toggle("active", Boolean(disp.pidEnabled));
    }
    if (btnDisturb) {
      // FE03：云端模式禁止本地模拟环境光改写实测值
      btnDisturb.disabled = disp.isCloud;
      btnDisturb.title = disp.isCloud
        ? "云端联动模式下已禁用本地环境光模拟，请切至「本地独立模拟」演练"
        : "在本地独立模拟状态下测试环境光骤变与 PID 收敛";
    }
  }

  function updateLightingVisuals() {
    const disp = getDisplayState();
    const isOn = Boolean(disp.hasData && disp.powerOn);
    const safeCct = disp.cct !== null ? disp.cct : 4200;
    const safeBright = disp.brightness !== null ? disp.brightness : 0;
    const { r, g, b, alphaCool, alphaWarm } = cctToRgb(safeCct);
    const brtRatio = isOn ? Math.max(0, Math.min(1, safeBright / 100)) : 0;
    const gammaRatio = Math.pow(brtRatio, 2.2);
    const col = new THREE.Color(r / 255, g / 255, b / 255);

    if (diffuserMat) {
      diffuserMat.emissive.copy(col);
      diffuserMat.emissiveIntensity = isOn ? 0.25 + Math.pow(brtRatio, 1.35) * 2.1 : 0.02;
    }
    if (beamMat) {
      beamMat.color.copy(col);
      beamMat.opacity = isOn ? (state.theme === "dark" ? 0.015 + Math.pow(brtRatio, 1.35) * 0.065 : 0.008 + Math.pow(brtRatio, 1.35) * 0.03) : 0;
    }

    lampSpot.color.copy(col);
    lampSpot.intensity = isOn ? 0.3 + Math.pow(brtRatio, 1.35) * 3.6 : 0;

    // 严格遵守冻结规范：先 Gamma 2.2 再按色温线性分配
    const wDuty = gammaRatio * alphaWarm;
    const cDuty = gammaRatio * alphaCool;
    warmLedMeshes.forEach((m) => (m.emissiveIntensity = isOn ? 0.15 + wDuty * 3.0 : 0.02));
    coolLedMeshes.forEach((m) => (m.emissiveIntensity = isOn ? 0.15 + cDuty * 3.0 : 0.02));
    mosLedMeshes.forEach((item) => {
      const d = item.id === "mos_warm" ? wDuty : cDuty;
      item.mat.emissiveIntensity = isOn ? 0.1 + d * 2.4 : 0.05;
    });
    if (ec11KnobGroup) ec11KnobGroup.rotation.y = -(safeBright / 100) * Math.PI * 1.65;

    const strip = document.getElementById("telemetryStrip");
    if (strip) {
      const prefix = disp.isCloud
        ? `[云端·${disp.deviceId || "未定"}·${disp.statusText}]`
        : "[本地独立模拟]";
      if (!disp.hasData) {
        strip.textContent = `${prefix} LUX: — | W-PWM: — | C-PWM: — | —`;
      } else {
        const luxTxt = disp.currentLux === null ? "—" : `${Math.round(disp.currentLux)}`;
        const wPct = Math.round(wDuty * 100);
        const cPct = Math.round(cDuty * 100);
        const watts = (isOn ? 1.1 + brtRatio * 7.2 : 0.8).toFixed(1);
        strip.textContent = `${prefix} LUX: ${luxTxt} | W-PWM: ${wPct}% | C-PWM: ${cPct}% | ${watts}W`;
      }
    }
    updateOledCanvas();
  }

  // ---------------------- 8. 部件清单 + 逐根照接清单 + 3D 高亮联动 ----------------------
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

  function updateWireDoneBadge() {
    const doneCount = wiresRegistry.filter((w) => state.checkedWires[w.id]).length;
    document.getElementById("wireDoneBadge").textContent = `${doneCount}/${TOTAL_WIRES}`;
    document.getElementById("wireProgressFill").style.width = `${Math.round((doneCount / TOTAL_WIRES) * 100)}%`;
  }

  function renderWiringChecklist() {
    const listEl = document.getElementById("wiringChecklist");
    listEl.innerHTML = "";
    const filtered = wiresRegistry.filter(
      (w) => state.wireChecklistFilter === "all" || w.cat === state.wireChecklistFilter
    );
    filtered.forEach((w) => {
      const isDone = Boolean(state.checkedWires[w.id]);
      const row = document.createElement("div");
      row.className = `wire-row${state.selectedWireId === w.id ? " active" : ""}${isDone ? " done" : ""}`;
      const hexStr = "#" + w.color.toString(16).padStart(6, "0");

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = isDone;
      cb.addEventListener("click", (e) => {
        e.stopPropagation();
        state.checkedWires[w.id] = cb.checked;
        saveCheckedWires();
        row.classList.toggle("done", cb.checked);
        updateWireDoneBadge();
      });

      const main = document.createElement("div");
      main.className = "wire-row-main";
      main.innerHTML = `
        <div class="wire-row-top">
          <span><span class="dot" style="background:${hexStr};margin-right:4px"></span><span class="wire-num">#${w.num}</span></span>
          <span class="wire-gauge">${w.gauge}</span>
        </div>
        <div class="wire-route">${w.fromLabel} ──► ${w.toLabel}</div>
        <div class="wire-note">${w.note}</div>
      `;

      row.appendChild(cb);
      row.appendChild(main);
      row.addEventListener("click", () => selectWire(w.id, true));
      listEl.appendChild(row);
    });
    updateWireDoneBadge();
  }

  function refreshWireVisuals() {
    const explodedHide = state.explodeCurrent > 0.14;
    const globalShow = state.showWires && !explodedHide;

    wiresRegistry.forEach((w) => {
      w.mesh.visible = globalShow;
      if (!globalShow) return;

      if (state.selectedWireId) {
        const isSel = w.id === state.selectedWireId;
        w.mesh.material.opacity = isSel ? 1.0 : 0.07;
        w.mesh.material.emissiveIntensity = isSel ? 1.35 : 0.05;
      } else {
        const catMatch = state.wireFilter === "all" || state.wireFilter === w.cat;
        w.mesh.material.opacity = catMatch ? 0.94 : 0.07;
        w.mesh.material.emissiveIntensity = catMatch && state.wireFilter !== "all" ? 0.65 : 0.14;
      }
    });

    if (state.selectedWireId && globalShow) {
      const selW = wiresRegistry.find((w) => w.id === state.selectedWireId);
      if (selW) {
        pinMarkerA.position.copy(selW.pStart);
        pinMarkerB.position.copy(selW.pEnd);
        pinMarkerA.visible = true;
        pinMarkerB.visible = true;
      }
    } else {
      pinMarkerA.visible = false;
      pinMarkerB.visible = false;
    }
  }

  function applyHighlight(selectedIds = null, dimOthers = false) {
    partsRegistry.forEach((p) => {
      const isSelected = selectedIds ? selectedIds.includes(p.id) : false;
      p.labelEl.classList.toggle("active", isSelected);

      p.meshes.forEach((m) => {
        forEachMaterial(m, (mat) => {
          if (!mat || mat.userData?.sharedDynamic) return;
          if (isSelected) {
            if (mat.emissive) {
              mat.emissive.setHex(0xf5a623);
              mat.emissiveIntensity = 0.36;
            }
            mat.transparent = mat.userData.origTransparent;
            mat.opacity = mat.userData.origOpacity;
          } else if (dimOthers) {
            if (mat.emissive) {
              mat.emissive.copy(mat.userData.origEmissive);
              mat.emissiveIntensity = mat.userData.origEmissiveIntensity;
            }
            mat.transparent = true;
            mat.opacity = Math.min(mat.userData.origOpacity, 0.15);
          } else {
            if (mat.emissive) {
              mat.emissive.copy(mat.userData.origEmissive);
              mat.emissiveIntensity = mat.userData.origEmissiveIntensity;
            }
            if (acrylicMeshes.includes(m)) {
              mat.transparent = true;
              mat.opacity = state.xray ? 0.22 : 0.72;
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
    state.selectedWireId = null;
    state.guideStep = -1;
    document.getElementById("stepCounter").textContent = "自由浏览";
    applyHighlight([id], false);
    refreshWireVisuals();
    renderPartsList();
    renderWiringChecklist();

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
      const dist = Math.max(9.5, Math.min(26, size * 1.75));
      flyTo([center.x + dist * 0.62, center.y + dist * 0.65, center.z + dist * 0.72], [center.x, center.y, center.z]);
    }
  }

  function selectWire(wireId, focusCamera = false) {
    state.selectedWireId = wireId;
    state.selectedPartId = null;
    state.guideStep = -1;
    setExplodeTarget(0); // 查看单根导线时自动复原组装态，保证两头严丝合缝！
    state.showWires = true;
    document.getElementById("btnWiresToggle").classList.add("active");

    const w = wiresRegistry.find((item) => item.id === wireId);
    if (!w) return;

    applyHighlight([w.fromPart, w.toPart], true);
    refreshWireVisuals();
    renderWiringChecklist();
    renderPartsList();

    // 同步更新 Tab1 详情卡方便切换查看
    document.getElementById("detailTitle").textContent = `导线 #${w.num} · ${w.gauge}`;
    document.getElementById("detailGroup").textContent = "逐针接线聚焦";
    document.getElementById("detailKv").innerHTML = `
      <span class="kv-k">起点针脚</span><span class="kv-v mono">${w.fromLabel}</span>
      <span class="kv-k">终点针脚</span><span class="kv-v mono">${w.toLabel}</span>
      <span class="kv-k">推荐线材</span><span class="kv-v">${w.gauge}</span>
      <span class="kv-k">电气说明</span><span class="kv-v">${w.note}</span>
    `;
    document.getElementById("detailTip").innerHTML = `🔵 3D 视图中两颗<b>闪烁青色圆球</b>即为本根导线两端的精确插针/螺丝口位置！`;

    if (focusCamera) {
      const mid = new THREE.Vector3().addVectors(w.pStart, w.pEnd).multiplyScalar(0.5);
      const span = w.pStart.distanceTo(w.pEnd);
      const dist = Math.max(10, Math.min(34, span * 1.55));
      flyTo([mid.x + dist * 0.45, mid.y + dist * 0.85, mid.z + dist * 0.65], [mid.x, mid.y, mid.z]);
    }
  }

  // ---------------------- 9. 乐高式 6 步装机引导 ----------------------
  const assemblySteps = [
    {
      title: "第 1 步 / 6：底座配重、12V 电源口与 5V 降压测压",
      desc: "先锁紧 450g 配重钢块与 12V DC 母座，接通 INA219 → WAGO-12V+ → MP1584EN（导线 #01~#08）。通 12V 后先拿万用表测 MP1584 输出确认为 5.0V±0.1V！",
      parts: ["base_box", "counterweight", "power_adapter", "power_hub", "buck_5v", "ina219", "mini_bb"],
      wire: "pwr12",
      explode: 0,
      cam: [[19, 20, 15], [4, 2, -1]],
    },
    {
      title: "第 2 步 / 6：装 STM32 黑板、双路 D4184 与 5V/3.3V 供电",
      desc: "用 M3 尼龙柱架空锁紧 STM32 和两片 D4184，把 5V 与 3.3V 引入 170 孔分线排并完成共地（导线 #09~#17、#29~#32）。",
      parts: ["base_box", "stm32", "mini_bb", "mos_warm", "mos_cool", "power_hub"],
      wire: "pwr53",
      explode: 0,
      cam: [[12, 22, 16], [-1, 2, 0]],
    },
    {
      title: "第 3 步 / 6：改装灯头、穿入 3 根 22AWG 灯线点亮双色温",
      desc: "把红(12V+)、黄(暖W-)、白(冷C-)三根硅胶线穿过金属灯臂，分别接 WAGO-12V+ 与两片 D4184 的 OUT-（导线 #33~#35），上电测试 20kHz 无频闪调光！",
      parts: ["lamp_arm", "head_shell", "led_board", "diffuser", "mos_warm", "mos_cool"],
      wire: "pwm",
      explode: 0,
      cam: [[22, 34, 24], [0, 26, 2]],
    },
    {
      title: "第 4 步 / 6：经 170 孔分线排接通共享 I2C1 双线（SCL 紫 + SDA 粉）",
      desc: "把 STM32 的 PB6(SCL) 和 PB7(SDA) 引入 170 孔分线排，再一分三接 OLED(0x3C)、BH1750(0x23) 和 INA219(0x40)（导线 #18~#23、#36~#43）。",
      parts: ["stm32", "mini_bb", "oled", "bh1750", "ina219"],
      wire: "i2c",
      explode: 0,
      cam: [[-13, 19, 19], [-2, 4, 2]],
    },
    {
      title: "第 5 步 / 6：接 ESP32 交叉串口、LD2410C 雷达、EC11 与蜂鸣器",
      desc: "按 TX↔RX 交叉接 PA2→IO16 与 PA3←IO17，热熔胶立贴雷达接 PB12，接好 EC11 五线（+接3.3V！）与蜂鸣器/LED（导线 #44~#51）。",
      parts: ["stm32", "mini_bb", "esp32", "radar", "ec11", "buzzer", "status_led"],
      wire: "ctrl",
      explode: 0,
      cam: [[15, 18, 22], [1, 4, 4]],
    },
    {
      title: "第 6 步 / 6：拧紧顶盖 4 颗 M3 螺丝，接入 1080P 摄像头联调！",
      desc: "合上透明顶盖并锁紧四角螺丝，电脑插上 1080P USB 摄像头启动 Flask 视觉引擎——SmartLamp v2.0 满血落地！",
      parts: partsRegistry.map((p) => p.id),
      wire: "all",
      explode: 0,
      cam: [[38, 30, 50], [1.5, 16.5, 0]],
    },
  ];

  function applyGuideStep(idx) {
    state.selectedWireId = null;
    if (idx < 0 || idx >= assemblySteps.length) {
      state.guideStep = -1;
      document.getElementById("stepCounter").textContent = "自由浏览";
      document.getElementById("stepTitle").textContent = "按真实防烧板顺序逐层装机";
      document.getElementById("stepDesc").textContent =
        "依次完成配重测压 → 装主控与MOS → 点亮灯头 → 接I2C分线排 → 装ESP32/雷达/旋钮 → 合盖联调。";
      applyHighlight(state.selectedPartId ? [state.selectedPartId] : null, false);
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
    applyHighlight(s.parts, true);
    flyTo(s.cam[0], s.cam[1]);
    renderPartsList();
  }

  // ---------------------- 10. 接线过滤、X-Ray、双主题切换 ----------------------
  function setWireFilter(cat) {
    state.wireFilter = cat;
    state.selectedWireId = null;
    document.querySelectorAll(".wire-pill").forEach((el) => {
      el.classList.toggle("active", el.dataset.wire === cat);
    });
    refreshWireVisuals();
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
    scene.fog.density = isLight ? 0.004 : 0.0075;
    deskMat.color.setHex(isLight ? 0xf1f5f9 : 0x0e1420);
    hemiLight.intensity = isLight ? 1.15 : 0.78;
    keyLight.intensity = isLight ? 1.2 : 1.08;

    scene.remove(gridHelper);
    gridHelper = new THREE.GridHelper(64, 64, isLight ? 0x94a3b8 : 0x334155, isLight ? 0xcbd5e1 : 0x1e293b);
    gridHelper.position.y = 0.01;
    scene.add(gridHelper);
    updateLightingVisuals();
  }

  function applyXray(enabled) {
    state.xray = enabled;
    document.getElementById("btnXray").classList.toggle("active", enabled);
    acrylicMeshes.forEach((m) => (m.material.opacity = enabled ? 0.22 : 0.72));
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
    if (Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y) > 6) return;

    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);

    // 优先检测是否精准点中某根导线
    if (state.showWires && state.explodeCurrent < 0.14) {
      const wireHits = raycaster.intersectObjects(clickableWires, false);
      if (wireHits.length > 0 && wireHits[0].distance < 26) {
        selectWire(wireHits[0].object.userData.wireId, false);
        return;
      }
    }

    const hits = raycaster.intersectObjects(clickableMeshes, false);
    if (hits.length > 0) {
      let chosen = hits[0];
      if (state.xray) {
        const innerHit = hits.find((h) => !acrylicMeshes.includes(h.object));
        if (innerHit) chosen = innerHit;
      }
      if (chosen.object.userData.partId) selectPart(chosen.object.userData.partId, false);
    }
  });

  // 右侧双 Tab 切换
  document.querySelectorAll(".right-tab-btn").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll(".right-tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const tab = btn.dataset.rtab;
      document.getElementById("paneInspect").classList.toggle("active", tab === "inspect");
      document.getElementById("paneWiring").classList.toggle("active", tab === "wiring");
    };
  });

  // 逐根清单筛选与清空
  document.querySelectorAll("#wireChecklistFilters .filter-chip").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll("#wireChecklistFilters .filter-chip").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.wireChecklistFilter = btn.dataset.wcat;
      setWireFilter(state.wireChecklistFilter);
      renderWiringChecklist();
    };
  });

  document.getElementById("btnClearChecks").onclick = () => {
    state.checkedWires = {};
    saveCheckedWires();
    renderWiringChecklist();
  };

  // 顶部快捷视角与功能键
  document.getElementById("btnViewOverview").onclick = () => flyTo([38, 30, 50], [1.5, 16.5, 0]);
  document.getElementById("btnViewBase").onclick = () => flyTo([15, 21, 18], [0, 3, 0.5]);
  document.getElementById("btnViewWiring").onclick = () => flyTo([0.2, 27, 5.5], [0, 2, 0.5]);
  document.getElementById("btnViewHead").onclick = () => flyTo([16, 37, 17], [0, 33, 5]);

  document.getElementById("btnXray").onclick = () => applyXray(!state.xray);
  document.getElementById("btnWiresToggle").onclick = (e) => {
    state.showWires = !state.showWires;
    e.currentTarget.classList.toggle("active", state.showWires);
    refreshWireVisuals();
  };
  document.getElementById("btnLabels").onclick = (e) => {
    state.showLabels = !state.showLabels;
    e.currentTarget.classList.toggle("active", state.showLabels);
  };
  document.getElementById("btnCameraObj").onclick = (e) => {
    state.showCameraObj = !state.showCameraObj;
    e.currentTarget.classList.toggle("active", state.showCameraObj);
    if (cameraRigGroup) cameraRigGroup.visible = state.showCameraObj;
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

  document.querySelectorAll("#filterTabs .filter-chip").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll("#filterTabs .filter-chip").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.activeFilterGroup = btn.dataset.group;
      renderPartsList();
    };
  });

  document.getElementById("btnPower").onclick = () => {
    if (state.controlMode === "cloud") {
      if (cloudControlHandler) {
        const nextPower = !Boolean(cloudState.powerOn);
        cloudControlHandler({ power: nextPower }, nextPower ? "开灯" : "关灯");
      }
      return;
    }
    simState.powerOn = !simState.powerOn;
    syncControlPanelFromDisplay();
    updateLightingVisuals();
  };

  document.getElementById("sliderBright").oninput = (e) => {
    const val = Number(e.target.value);
    if (state.controlMode === "cloud") {
      document.getElementById("valBright").textContent = `${val}%`;
      return;
    }
    simState.pidEnabled = false;
    simState.brightness = val;
    syncControlPanelFromDisplay();
    updateLightingVisuals();
  };

  document.getElementById("sliderBright").onchange = (e) => {
    if (state.controlMode === "cloud" && cloudControlHandler) {
      cloudControlHandler({ brightness: Number(e.target.value) }, "亮度调节");
    }
  };

  document.getElementById("sliderCct").oninput = (e) => {
    const val = Number(e.target.value);
    if (state.controlMode === "cloud") {
      document.getElementById("valCct").textContent = `${val} K`;
      return;
    }
    simState.cct = val;
    syncControlPanelFromDisplay();
    updateLightingVisuals();
  };

  document.getElementById("sliderCct").onchange = (e) => {
    if (state.controlMode === "cloud" && cloudControlHandler) {
      cloudControlHandler({ cct: Number(e.target.value) }, "色温调节");
    }
  };

  document.getElementById("btnPidSim").onclick = () => {
    if (state.controlMode === "cloud") {
      if (cloudControlHandler) {
        const nextAuto = !Boolean(cloudState.pidEnabled);
        cloudControlHandler({ mode: nextAuto ? "AUTO" : "MANUAL" }, nextAuto ? "开启恒照度" : "切回手动模式");
      }
      return;
    }
    simState.pidEnabled = !simState.pidEnabled;
    syncControlPanelFromDisplay();
    updateLightingVisuals();
  };

  let darkPhase = false;
  document.getElementById("btnEnvDisturb").onclick = (e) => {
    if (state.controlMode === "cloud") return;
    darkPhase = !darkPhase;
    simState.ambientLux = darkPhase ? 35 : 240;
    simState.pidEnabled = true;
    e.currentTarget.textContent = darkPhase ? "☀️ 模拟拉窗帘变亮" : "🌙 模拟环境骤暗";
    syncControlPanelFromDisplay();
  };

  document.getElementById("btnRadarWave").onclick = (e) => {
    state.radarWave = !state.radarWave;
    e.currentTarget.classList.toggle("active", state.radarWave);
    radarRings.forEach((r) => (r.visible = state.radarWave));
  };

  document.getElementById("btnCurrentFlow").onclick = (e) => {
    state.currentFlow = !state.currentFlow;
    e.currentTarget.classList.toggle("active", state.currentFlow);
  };

  document.querySelectorAll(".wire-pill").forEach((pill) => {
    pill.onclick = () => setWireFilter(pill.dataset.wire);
  });

  document.getElementById("btnStepNext").onclick = () => {
    applyGuideStep(state.guideStep < assemblySteps.length - 1 ? state.guideStep + 1 : 0);
  };
  document.getElementById("btnStepPrev").onclick = () => {
    applyGuideStep(state.guideStep > 0 ? state.guideStep - 1 : assemblySteps.length - 1);
  };
  document.getElementById("btnStepReset").onclick = () => applyGuideStep(-1);

  document.getElementById("sliderExplode").oninput = (e) => setExplodeTarget(Number(e.target.value) / 100);
  document.getElementById("btnExplodeToggle").onclick = () => setExplodeTarget(state.explodeTarget > 0.5 ? 0 : 1);
  document.getElementById("btnResetAll").onclick = () => {
    state.selectedPartId = null;
    state.selectedWireId = null;
    applyGuideStep(-1);
    setExplodeTarget(0);
    setWireFilter("all");
    flyTo([38, 30, 50], [1.5, 16.5, 0]);
    renderPartsList();
    renderWiringChecklist();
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

  // ---------------------- 12. 60fps 主渲染与闭环仿真 ----------------------
  const tempVec = new THREE.Vector3();
  let lastPidTick = 0;
  let lastExplodeHidden = false;

  function runLocalPidStep() {
    // FE03：仅在本地独立模拟模式下允许运行本地 PID，严禁修改云端实测数据
    if (state.controlMode !== "local_sim") return false;
    const lampContrib = simState.powerOn ? simState.brightness * 4.85 : 0;
    simState.currentLux += (simState.ambientLux + lampContrib - simState.currentLux) * 0.35;
    if (simState.powerOn && simState.pidEnabled) {
      const err = simState.targetLux - simState.currentLux;
      if (Math.abs(err) >= 15) {
        simState.brightness = Math.max(5, Math.min(100, simState.brightness + err * 0.045));
        const sBright = document.getElementById("sliderBright");
        const vBright = document.getElementById("valBright");
        if (sBright && document.activeElement !== sBright) sBright.value = Math.round(simState.brightness);
        if (vBright) vBright.textContent = `${Math.round(simState.brightness)}%`;
      }
    }
    updateLightingVisuals();
    return true;
  }

  function animate(now) {
    requestAnimationFrame(animate);
    const dt = 0.016;
    state.time += dt;

    if (camAnim) {
      camAnim.t = Math.min(1, camAnim.t + 0.048);
      const ease = 1 - Math.pow(1 - camAnim.t, 3);
      camera.position.lerpVectors(camAnim.startPos, camAnim.endPos, ease);
      controls.target.lerpVectors(camAnim.startTarget, camAnim.endTarget, ease);
      if (camAnim.t >= 1) camAnim = null;
    }
    controls.update();

    state.explodeCurrent += (state.explodeTarget - state.explodeCurrent) * 0.1;
    partsRegistry.forEach((p) => {
      p.obj.position.copy(p.basePos).addScaledVector(p.explodeVec, state.explodeCurrent);
    });

    const isExplodeHidden = state.explodeCurrent > 0.14;
    if (isExplodeHidden !== lastExplodeHidden) {
      lastExplodeHidden = isExplodeHidden;
      refreshWireVisuals();
    }

    // 单线针脚端点呼吸脉冲
    if (pinMarkerA.visible) {
      const s = 0.85 + Math.sin(state.time * 8.0) * 0.35;
      pinMarkerA.scale.setScalar(s);
      pinMarkerB.scale.setScalar(s);
    }

    if (now - lastPidTick > 120) {
      lastPidTick = now;
      runLocalPidStep();
    }

    if (state.radarWave) {
      radarRings.forEach((r) => {
        const p = (state.time * 0.65 + r.userData.phase) % 1;
        const sc = 0.6 + p * 5.2;
        r.scale.set(sc, sc, 1);
        r.position.z = 0.4 + p * 5.5;
        r.material.opacity = (1 - p) * 0.55;
      });
    }

    const dispNow = getDisplayState();
    const showFlowNow = state.currentFlow && Boolean(dispNow.hasData && dispNow.powerOn) && state.showWires && !isExplodeHidden;
    flowParticles.forEach((fp) => {
      const match = state.selectedWireId
        ? fp.wireId === state.selectedWireId
        : state.wireFilter === "all" || state.wireFilter === fp.cat;
      fp.mesh.visible = showFlowNow && match;
      if (fp.mesh.visible) {
        const mul = fp.cat === "pwm" ? 0.4 + ((dispNow.brightness || 0) / 100) * 1.3 : 0.85;
        fp.t = (fp.t + dt * fp.speed * mul) % 1;
        fp.curve.getPointAt(fp.t, fp.mesh.position);
      }
    });

    if (mcuRunLedMat) mcuRunLedMat.emissiveIntensity = 0.6 + Math.sin(state.time * 5.0) * 0.9;
    if (espLedMat) espLedMat.emissiveIntensity = 0.7 + Math.sin(state.time * 3.1 + 1.2) * 0.8;
    if (statusLedMat) statusLedMat.emissiveIntensity = 0.9 + Math.sin(state.time * 2.2) * 0.6;

    // 3D 悬浮标签投影
    const w = window.innerWidth;
    const h = window.innerHeight;
    const selWireObj = state.selectedWireId ? wiresRegistry.find((x) => x.id === state.selectedWireId) : null;
    partsRegistry.forEach((p) => {
      const want =
        p.obj.visible &&
        (state.showLabels ||
          state.selectedPartId === p.id ||
          (selWireObj && (selWireObj.fromPart === p.id || selWireObj.toPart === p.id)) ||
          (state.guideStep >= 0 && assemblySteps[state.guideStep].parts.includes(p.id)));
      if (!want) {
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
        p.labelEl.style.left = `${(tempVec.x * 0.5 + 0.5) * w}px`;
        p.labelEl.style.top = `${(-tempVec.y * 0.5 + 0.5) * h}px`;
        p.labelEl.style.opacity = "0.95";
        p.labelEl.style.pointerEvents = "auto";
      }
    });

    renderer.render(scene, camera);
  }

  // 暴露实体 CAD 与云端联动桥接钩子
  window.SmartLamp3D = {
    scene,
    camera,
    controls,
    state,
    simState,
    cloudState,
    partsRegistry,
    applyXray,
    getDisplayState,
    syncControlPanelFromDisplay,
    updateLightingVisuals,
    runLocalPidStep,
    setControlMode(mode) {
      state.controlMode = mode === "cloud" ? "cloud" : "local_sim";
      syncControlPanelFromDisplay();
      updateLightingVisuals();
    },
    setCloudWriteAllowed(allowed) {
      cloudWriteAllowed = Boolean(allowed);
      syncControlPanelFromDisplay();
    },
    setCloudControlHandler(fn) {
      cloudControlHandler = typeof fn === "function" ? fn : null;
    },
    setExplodeTarget,
    flyTo,
  };

  // 初始化
  renderPartsList();
  renderWiringChecklist();
  applyXray(true);
  refreshWireVisuals();
  syncControlPanelFromDisplay();
  updateLightingVisuals();
  requestAnimationFrame(animate);
})();
