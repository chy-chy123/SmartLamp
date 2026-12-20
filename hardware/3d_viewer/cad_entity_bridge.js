/* ============================================================================
 * SmartLamp v2.5 · 真实 1:1 OpenSCAD 实体 STL 外壳装配 + 云端实时双向同步桥接器
 *   - FE02：严格目标设备确认状态机（选择失败/401/404/设备切走/退出联动一律禁止真机写入）
 *   - FE03：云端真实遥测与本地 PID 独立模拟彻底隔离
 *   - FE07：区分等待首帧/遥测正常/遥测过期/断线/仿真，诚实反馈控制命令提交与错误
 *   - FE09：三件必需 STL 逐件还原姿态与安装基准、包围盒尺寸校验，缺件或尺寸不符保留示意外壳
 * ========================================================================== */
(function () {
  "use strict";

  const bridge = window.SmartLamp3D;
  if (!bridge || typeof THREE === "undefined" || !THREE.STLLoader) return;

  const {
    scene,
    state,
    cloudState,
    partsRegistry,
    updateLightingVisuals,
    syncControlPanelFromDisplay,
    setControlMode,
    setCloudWriteAllowed,
    setCloudControlHandler,
  } = bridge;

  const loader = new THREE.STLLoader();
  const params = new URLSearchParams(window.location.search);
  const preset = params.get("preset") || "pcb_compact";
  const requestedDeviceId = (params.get("device_id") || "").trim();
  const TELEMETRY_STALE_SEC = 5.0;

  // 当前 OpenSCAD (smartlamp_v2_enclosure.scad VARIANT_ID=0 pcb_compact) 冻结设计基准 (mm)
  const SCAD_DESIGN = {
    outerW: 174.0,
    outerD: 136.0,
    baseH: 58.8,
    lidT: 3.2,
    armEdgeOffset: 22.0, // arm_cy = outer_d / 2 - 22.0
    tolMm: 1.5,
  };

  const STL_SPECS = [
    {
      id: "cad_base_bottom",
      label: "底座下壳",
      url: "/3d/stl/smartlamp_v2_pcb_compact_base_bottom.stl",
      expectedMm: [174.0, 136.0, 58.8],
      printFlippedLid: false,
      color: 0x263143,
      roughness: 0.42,
      metalness: 0.35,
      explodeVec: new THREE.Vector3(0, -3.6, 0),
      optional: false,
    },
    {
      id: "cad_top_lid",
      label: "可掀顶盖",
      url: "/3d/stl/smartlamp_v2_pcb_compact_top_lid.stl",
      expectedMm: [174.0, 136.0, 7.2],
      // smartlamp_v2_enclosure.scad:335 导出顶盖时执行 translate([0,0,lid_t]) rotate([180,0,0])
      printFlippedLid: true,
      color: 0x334155,
      roughness: 0.38,
      metalness: 0.32,
      explodeVec: new THREE.Vector3(0, 8.8, 0),
      optional: false,
    },
    {
      id: "cad_arm_collar",
      label: "2020 铝臂法兰",
      url: "/3d/stl/smartlamp_v2_pcb_compact_arm_collar.stl",
      expectedMm: [46.0, 36.0, 30.5],
      printFlippedLid: false,
      color: 0x475569,
      roughness: 0.28,
      metalness: 0.65,
      explodeVec: new THREE.Vector3(0, 12.6, -2.5),
      optional: false,
    },
    {
      id: "cad_custom_pcb",
      label: "嘉立创 3D PCB (可选)",
      url: "/3d/models/main_pcb.stl",
      expectedMm: null,
      printFlippedLid: false,
      color: 0x0f766e,
      roughness: 0.32,
      metalness: 0.25,
      explodeVec: new THREE.Vector3(0, 3.2, 0),
      optional: true,
    },
  ];

  const cadGroup = new THREE.Group();
  cadGroup.name = "SmartLampRealCAD";
  cadGroup.visible = false;
  scene.add(cadGroup);

  const cadEntries = new Map(); // id -> { spec, mesh, rawMm, sizeOk, basePos, explodeVec }
  const cadErrors = new Map();  // id -> reason string
  let cadModeEnabled = preset !== "loose_case" && window.location.protocol !== "file:";
  let cadAssemblyValid = false;
  let cadDiagnosticMessage = "实体 CAD 检测中...";

  // ---------------------- FE09：STL 逐件姿态还原、尺寸校验与降级 ----------------------
  function createCadMaterial(spec) {
    return new THREE.MeshStandardMaterial({
      color: spec.color,
      roughness: spec.roughness,
      metalness: spec.metalness,
      transparent: state.xray,
      opacity: state.xray ? 0.42 : 0.96,
      depthWrite: !state.xray,
      side: THREE.DoubleSide,
    });
  }

  function refreshCadOpacity() {
    cadEntries.forEach((item) => {
      item.mesh.material.transparent = state.xray;
      item.mesh.material.opacity = state.xray ? 0.42 : 0.96;
      item.mesh.material.depthWrite = !state.xray;
      item.mesh.material.needsUpdate = true;
    });
  }

  function checkDimensionsMm(actualMm, expectedMm) {
    if (!expectedMm) return true;
    return (
      Math.abs(actualMm[0] - expectedMm[0]) <= SCAD_DESIGN.tolMm &&
      Math.abs(actualMm[1] - expectedMm[1]) <= SCAD_DESIGN.tolMm &&
      Math.abs(actualMm[2] - expectedMm[2]) <= SCAD_DESIGN.tolMm
    );
  }

  function formatMm(arr) {
    return arr.map((v) => Number(v.toFixed(1))).join("×") + "mm";
  }

  function updateCadStatusUi() {
    const statusEl = document.getElementById("cadAssemblyStatusText");
    if (statusEl) statusEl.textContent = cadDiagnosticMessage;
    const btn = document.getElementById("btnCadRealShell");
    if (btn) {
      btn.disabled = !cadAssemblyValid;
      btn.classList.toggle("active", cadAssemblyValid && cadGroup.visible);
      btn.textContent = cadAssemblyValid
        ? (cadGroup.visible ? "实体 CAD 外壳" : "虚拟透视外壳")
        : "虚拟透视外壳(降级)";
      btn.title = cadDiagnosticMessage;
    }
  }

  function applyCadVisibility() {
    cadGroup.visible = Boolean(cadAssemblyValid && cadModeEnabled);
    partsRegistry.forEach((part) => {
      if (part.group === "shell") {
        part.obj.visible = !cadGroup.visible;
      }
    });
    updateCadStatusUi();
  }

  function assembleAndValidateCad() {
    const requiredSpecs = STL_SPECS.filter((s) => !s.optional);
    const missing = [];
    const mismatch = [];

    requiredSpecs.forEach((spec) => {
      const entry = cadEntries.get(spec.id);
      if (!entry) {
        missing.push(cadErrors.get(spec.id) || `${spec.label}未加载`);
        return;
      }
      if (!entry.sizeOk) {
        mismatch.push(`${spec.label} 实测 ${formatMm(entry.rawMm)} ≠ 期望 ${formatMm(spec.expectedMm)}`);
      }
    });

    if (missing.length > 0 || mismatch.length > 0) {
      cadAssemblyValid = false;
      const reasons = [...missing, ...mismatch];
      cadDiagnosticMessage = `⚠️ 实体 STL 校验未通过（已保留示意外壳，严禁缩放伪装）：${reasons.join("；")}`;
      applyCadVisibility();
      return;
    }

    // 三件必需 STL 全部齐全且尺寸匹配：按零件独立恢复真实装配基准坐标（Three.js: 1 unit = 10mm）
    const baseEntry = cadEntries.get("cad_base_bottom");
    const lidEntry = cadEntries.get("cad_top_lid");
    const collarEntry = cadEntries.get("cad_arm_collar");
    const pcbEntry = cadEntries.get("cad_custom_pcb");

    const baseCenter = new THREE.Vector3();
    baseEntry.box.getCenter(baseCenter);
    const baseOffsetX = -baseCenter.x;
    const baseOffsetY = -baseEntry.box.min.y;
    const baseOffsetZ = -baseCenter.z;
    const baseTopY = baseEntry.box.max.y + baseOffsetY; // ≈ 5.88
    const baseDepthUnits = baseEntry.box.max.z - baseEntry.box.min.z; // ≈ 13.6

    // 1. 下壳：居中 X=0, Z=0，底面贴 Y=0
    baseEntry.basePos.set(baseOffsetX, baseOffsetY, baseOffsetZ);
    baseEntry.mesh.position.copy(baseEntry.basePos);

    // 2. 顶盖：已撤销打印翻转，局部 Y=0 即面板底面（贴合下壳顶口 baseTopY），顶面位于 baseTopY + lidT
    const lidCenter = new THREE.Vector3();
    lidEntry.box.getCenter(lidCenter);
    lidEntry.basePos.set(-lidCenter.x, baseTopY, -lidCenter.z);
    lidEntry.mesh.position.copy(lidEntry.basePos);

    // 3. 2020 铝臂加强法兰：独立位于顶盖上方后部中央 (arm_cx=0, arm_cy=outer_d/2-22mm => Three.js Z = -(baseDepth/2 - 2.2))
    const collarCenter = new THREE.Vector3();
    collarEntry.box.getCenter(collarCenter);
    const collarY = baseTopY + SCAD_DESIGN.lidT * 0.1 - collarEntry.box.min.y;
    const collarZ = -(baseDepthUnits * 0.5 - SCAD_DESIGN.armEdgeOffset * 0.1) - collarCenter.z;
    collarEntry.basePos.set(-collarCenter.x, collarY, collarZ);
    collarEntry.mesh.position.copy(collarEntry.basePos);

    // 4. 可选嘉立创 3D PCB：安装于盒内 13mm 铜柱上方 (floor_t 3.2 + standoff 13.0 = 16.2mm = 1.62u)，缺失不阻塞
    if (pcbEntry) {
      const pcbCenter = new THREE.Vector3();
      pcbEntry.box.getCenter(pcbCenter);
      pcbEntry.basePos.set(-pcbCenter.x, 1.62 - pcbEntry.box.min.y, -0.2 - pcbCenter.z);
      pcbEntry.mesh.position.copy(pcbEntry.basePos);
    }

    cadAssemblyValid = true;
    const optNote = pcbEntry ? "（含可选 3D PCB）" : "（可选 PCB 槽位待导入，不阻塞）";
    cadDiagnosticMessage = `✓ 1:1 实体 CAD 三件装配校验通过 ${optNote}`;
    applyCadVisibility();
  }

  function loadAllRealStl() {
    if (window.location.protocol === "file:") {
      cadAssemblyValid = false;
      cadDiagnosticMessage = "离线 file:// 模式：保留示意外壳（经 Web 控制台访问 /3d/ 时校验实体 STL）";
      applyCadVisibility();
      return;
    }

    let settled = 0;
    const total = STL_SPECS.length;
    const onSettled = () => {
      settled += 1;
      if (settled >= total) {
        assembleAndValidateCad();
      }
    };

    STL_SPECS.forEach((spec) => {
      let partSettled = false;
      const onLoaded = (geometry) => {
        if (partSettled) return;
        partSettled = true;
        geometry.computeBoundingBox();
        const rawBox = geometry.boundingBox;
        const rawMm = [
          Number((rawBox.max.x - rawBox.min.x).toFixed(2)),
          Number((rawBox.max.y - rawBox.min.y).toFixed(2)),
          Number((rawBox.max.z - rawBox.min.z).toFixed(2)),
        ];
        const sizeOk = checkDimensionsMm(rawMm, spec.expectedMm);

        // 逐件按 OpenSCAD 实际导出姿态还原到装配坐标系，再转换至 Three.js (Y 向上, 1u=10mm)
        if (spec.printFlippedLid) {
          geometry.translate(0, 0, -SCAD_DESIGN.lidT);
          geometry.rotateX(Math.PI);
        }
        geometry.rotateX(-Math.PI / 2);
        geometry.scale(0.1, 0.1, 0.1);
        geometry.computeBoundingBox();

        const mesh = new THREE.Mesh(geometry, createCadMaterial(spec));
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        cadGroup.add(mesh);

        cadEntries.set(spec.id, {
          spec,
          mesh,
          box: geometry.boundingBox.clone(),
          rawMm,
          sizeOk,
          basePos: new THREE.Vector3(),
          explodeVec: spec.explodeVec.clone(),
        });
        onSettled();
      };
      const onFailed = () => {
        if (partSettled) return;
        partSettled = true;
        if (!spec.optional) {
          cadErrors.set(spec.id, `${spec.label}加载失败`);
          console.warn("[SmartLamp3D] Required STL load failed:", spec.url);
        }
        onSettled();
      };
      if (loader.load.length <= 3) {
        loader.load(spec.url, onLoaded, onFailed);
      } else {
        loader.load(spec.url, onLoaded, undefined, onFailed);
      }
    });
  }

  // 每帧跟随 app.js 的爆炸拆解与 X-Ray 状态
  let lastXray = state.xray;
  function cadTick() {
    if (cadGroup.visible) {
      if (lastXray !== state.xray) {
        lastXray = state.xray;
        refreshCadOpacity();
      }
      cadEntries.forEach((item) => {
        item.mesh.position.copy(item.basePos).addScaledVector(item.explodeVec, state.explodeCurrent);
      });
    }
    requestAnimationFrame(cadTick);
  }

  // ---------------------- FE02 / FE03 / FE07：云端目标绑定与状态同步 ----------------------
  let cloudSyncEnabled = window.location.protocol !== "file:";
  let targetState = cloudSyncEnabled ? "unconfirmed" : "local_sim";
  let confirmedDeviceId = null;
  let observedGlobalDeviceId = null;
  let observedGlobalDeviceName = null;
  let bridgeEpoch = 0;
  let syncTimer = null;
  let sendingControl = false;
  let pendingWriteReleaseTimer = null;
  let lastWriteFeedback = "";
  let writeOpSeq = 0;
  let activeWriteOpSeq = 0;

  function clearTimers() {
    if (syncTimer) {
      window.clearInterval(syncTimer);
      syncTimer = null;
    }
    if (pendingWriteReleaseTimer) {
      window.clearTimeout(pendingWriteReleaseTimer);
      pendingWriteReleaseTimer = null;
    }
    sendingControl = false;
  }

  function updateBridgeUi() {
    const syncBtn = document.getElementById("btnCloudSync");
    const statusBox = document.getElementById("cloudBridgeStatusBox");
    const statusText = document.getElementById("cloudBridgeStatusText");
    const actionsBox = document.getElementById("cloudBridgeActions");
    const btnConfirm = document.getElementById("btnConfirmTarget");
    const btnRetry = document.getElementById("btnRetrySelect");
    const btnLocal = document.getElementById("btnSwitchLocalSim");

    const canWrite = Boolean(cloudSyncEnabled && targetState === "confirmed" && confirmedDeviceId);
    setCloudWriteAllowed(canWrite);

    if (statusBox) statusBox.dataset.state = targetState;
    if (syncBtn) {
      syncBtn.classList.toggle("active", cloudSyncEnabled);
      if (!cloudSyncEnabled) {
        syncBtn.textContent = "☁ 本地独立模拟";
      } else if (targetState === "confirmed") {
        syncBtn.textContent = `☁ 已联动 · ${confirmedDeviceId}`;
      } else if (targetState === "auth_required") {
        syncBtn.textContent = "🔒 请先回首页解锁";
      } else if (targetState === "mismatch" || targetState === "error") {
        syncBtn.textContent = "⚠ 目标异常 · 已禁写";
      } else {
        syncBtn.textContent = "☁ 云端待确认";
      }
    }

    let desc = "";
    if (!cloudSyncEnabled) {
      desc = "模式：本地独立模拟（本地 PID 与滑块仅更新 3D 视图，硬件写入为 0）";
    } else if (targetState === "selecting") {
      desc = `正在选择并确认目标设备 ${requestedDeviceId || observedGlobalDeviceId || ""}...（确认前禁止写入）`;
    } else if (targetState === "unconfirmed") {
      const targetHint = observedGlobalDeviceName
        ? `${observedGlobalDeviceName} (${observedGlobalDeviceId})`
        : "未指定 URL 设备";
      desc = `只读预览：当前全局设备为 ${targetHint}。确认联动前已禁止真机写入。`;
    } else if (targetState === "confirmed") {
      const telNote = cloudState.statusText || "同步中";
      const fb = lastWriteFeedback ? ` · ${lastWriteFeedback}` : "";
      desc = `已确认联动：${cloudState.deviceName || confirmedDeviceId} (${confirmedDeviceId}) · ${telNote}${fb}`;
    } else if (targetState === "auth_required") {
      desc = "🔒 鉴权失效（401）：已停止同步并禁止真机写入，请先回首页解锁登录。";
    } else if (targetState === "mismatch") {
      desc = `⚠️ 目标设备不一致（期望 ${confirmedDeviceId || requestedDeviceId}，当前全局为 ${observedGlobalDeviceId || "未知"}）：已禁止真机写入，不会后台自动抢选。`;
    } else {
      desc = `⚠️ 目标设备不可用或网络异常（${cloudState.statusText || "选择失败"}）：已禁止真机写入。`;
    }

    if (statusText) statusText.textContent = desc;
    const showActions = cloudSyncEnabled && targetState !== "confirmed" && targetState !== "selecting";
    if (actionsBox) actionsBox.classList.toggle("hidden", !showActions);
    if (btnConfirm) {
      btnConfirm.classList.toggle("hidden", !(targetState === "unconfirmed" && observedGlobalDeviceId));
    }
    if (btnRetry) {
      btnRetry.classList.toggle("hidden", !(targetState === "error" || targetState === "mismatch"));
    }
    if (btnLocal) {
      btnLocal.classList.toggle("hidden", !cloudSyncEnabled);
    }
  }

  function applyCloudSnapshot(data) {
    const links = data?.links || {};
    const lamp = data?.lamp || {};
    const devices = Array.isArray(data?.devices) ? data.devices : [];
    const activeId = data?.active_device_id || null;
    const activeDev = devices.find((d) => d.id === activeId) || null;
    observedGlobalDeviceId = activeId;
    observedGlobalDeviceName = activeDev ? activeDev.name : activeId;

    // 校验目标设备是否仍匹配且未被删除（FE02）
    if (targetState === "confirmed" && confirmedDeviceId) {
      const targetExists = devices.length === 0 || devices.some((d) => d.id === confirmedDeviceId);
      if (activeId !== confirmedDeviceId || !targetExists) {
        targetState = "mismatch";
        cloudState.connected = false;
        cloudState.status = "mismatch";
        cloudState.statusText = !targetExists ? "目标设备已被删除" : `已切换至 ${activeId || "其他设备"}`;
        updateBridgeUi();
        syncControlPanelFromDisplay();
        updateLightingVisuals();
        return false;
      }
    }

    // C4 + F1 契约：优先读取 state.quality，保留旧后端 mcu_last_telemetry_at 兜底
    const quality = data && typeof data.quality === "object" && data.quality ? data.quality : null;
    const hasTelTime = links.mcu_last_telemetry_at !== null && links.mcu_last_telemetry_at !== undefined;
    const allLampFieldsNull =
      lamp.power === null &&
      lamp.brightness === null &&
      lamp.cct === null &&
      lamp.current_lux === null &&
      lamp.mode === null;

    let isDemo = false;
    let telemetryReady = false;
    let telemetryStale = false;
    let sensorValid = true;
    let statusText = "同步中";

    if (quality) {
      isDemo = quality.source === "demo";
      if (isDemo) {
        telemetryReady = !allLampFieldsNull;
        telemetryStale = false;
        sensorValid = quality.lux_valid !== false;
        statusText = "云端仿真模式";
      } else if (quality.source === "offline") {
        telemetryReady = false;
        telemetryStale = false;
        sensorValid = false;
        statusText = "设备离线";
      } else if (quality.fresh === false) {
        telemetryReady = false;
        telemetryStale = hasTelTime;
        sensorValid = false;
        statusText = hasTelTime ? "遥测已过期" : "网关在线 · 等待首帧";
      } else if (quality.lux_valid === false) {
        telemetryReady = !allLampFieldsNull;
        telemetryStale = false;
        sensorValid = false;
        statusText = "传感器故障(BH1750)";
      } else {
        telemetryReady = !allLampFieldsNull;
        telemetryStale = false;
        sensorValid = true;
        statusText = telemetryReady ? "真机实测同步" : "网关在线 · 等待首帧";
      }
    } else {
      isDemo = Boolean(links.demo_mode || links.active_transport === "demo");
      const hasTelTime = links.mcu_last_telemetry_at !== null && links.mcu_last_telemetry_at !== undefined;
      telemetryReady = !allLampFieldsNull && (isDemo || (hasTelTime && links.telemetry_valid !== false && lamp.telemetry_ready !== false));
      const staleByAge =
        !isDemo &&
        telemetryReady &&
        typeof data?.timestamp === "number" &&
        Number.isFinite(Number(links.mcu_last_telemetry_at)) &&
        data.timestamp - Number(links.mcu_last_telemetry_at) > TELEMETRY_STALE_SEC;
      telemetryStale = !isDemo && (links.telemetry_stale === true || staleByAge);
      sensorValid = !(links.sensor_fault === true || lamp.sensor_valid === false);
      statusText = isDemo
        ? "云端仿真模式"
        : (!telemetryReady
            ? "网关在线 · 等待首帧"
            : (telemetryStale ? "遥测已过期" : (!sensorValid ? "传感器异常" : "真机实测同步")));
    }

    cloudState.connected = quality ? quality.source !== "offline" : true;
    cloudState.deviceId = activeId;
    cloudState.deviceName = observedGlobalDeviceName;
    cloudState.demoMode = isDemo;
    cloudState.telemetryReady = telemetryReady;
    cloudState.telemetryStale = telemetryStale;
    cloudState.sensorValid = sensorValid;
    cloudState.status = targetState;
    cloudState.statusText = statusText;

    if (telemetryReady) {
      cloudState.powerOn = typeof lamp.power === "boolean" ? lamp.power : null;
      cloudState.brightness = typeof lamp.brightness === "number" && Number.isFinite(lamp.brightness) ? lamp.brightness : null;
      cloudState.cct = typeof lamp.cct === "number" && Number.isFinite(lamp.cct) ? lamp.cct : null;
      cloudState.targetLux = typeof lamp.target_lux === "number" && Number.isFinite(lamp.target_lux) ? lamp.target_lux : null;
      cloudState.currentLux = typeof lamp.current_lux === "number" && Number.isFinite(lamp.current_lux) ? lamp.current_lux : null;
      cloudState.mode = lamp.mode || null;
      cloudState.pidEnabled = lamp.mode === "AUTO" || lamp.mode === "FOCUS";
      cloudState.presence = typeof lamp.presence === "boolean" ? lamp.presence : null;
    } else {
      cloudState.powerOn = null;
      cloudState.brightness = null;
      cloudState.cct = null;
      cloudState.targetLux = null;
      cloudState.currentLux = null;
      cloudState.mode = null;
      cloudState.pidEnabled = null;
      cloudState.presence = null;
    }

    updateBridgeUi();
    syncControlPanelFromDisplay();
    updateLightingVisuals();
    return true;
  }

  async function syncFromCloud(epoch = bridgeEpoch) {
    if (!cloudSyncEnabled || sendingControl || epoch !== bridgeEpoch) return;
    if (targetState === "auth_required" || targetState === "error" || targetState === "mismatch") return;
    try {
      const url =
        targetState === "confirmed" && confirmedDeviceId
          ? `/api/state?v=2&device_id=${encodeURIComponent(confirmedDeviceId)}`
          : "/api/state?v=2";
      const res = await fetch(url);
      if (epoch !== bridgeEpoch || !cloudSyncEnabled) return;
      if (res.status === 401) {
        targetState = "auth_required";
        cloudState.connected = false;
        cloudState.status = "auth_required";
        cloudState.statusText = "未登录(401)";
        clearTimers();
        updateBridgeUi();
        syncControlPanelFromDisplay();
        updateLightingVisuals();
        return;
      }
      if (res.status === 409) {
        let body = null;
        try { body = await res.json(); } catch (_) {}
        targetState = "mismatch";
        observedGlobalDeviceId = body?.state?.active_device_id || observedGlobalDeviceId;
        cloudState.connected = false;
        cloudState.status = "mismatch";
        cloudState.statusText = "目标设备已被其他页切换(409)";
        clearTimers();
        updateBridgeUi();
        syncControlPanelFromDisplay();
        updateLightingVisuals();
        return;
      }
      if (!res.ok) {
        cloudState.connected = false;
        cloudState.telemetryStale = true;
        cloudState.statusText = `状态拉取失败(HTTP ${res.status})`;
        updateBridgeUi();
        updateLightingVisuals();
        return;
      }
      const data = await res.json();
      if (epoch !== bridgeEpoch || !cloudSyncEnabled) return;
      if (!data || !data.lamp) return;
      applyCloudSnapshot(data);
    } catch (err) {
      if (epoch !== bridgeEpoch || !cloudSyncEnabled) return;
      cloudState.connected = false;
      cloudState.telemetryStale = true;
      cloudState.status = "offline";
      cloudState.statusText = "连接断开/数据过期";
      updateBridgeUi();
      updateLightingVisuals();
      console.warn("[SmartLamp3D] syncFromCloud failed:", err);
    }
  }

  async function selectAndConfirmTarget(deviceId, epoch = bridgeEpoch) {
    if (!deviceId || epoch !== bridgeEpoch || !cloudSyncEnabled) return false;
    targetState = "selecting";
    confirmedDeviceId = null;
    lastWriteFeedback = "";
    cloudState.status = "selecting";
    cloudState.statusText = `正在选择 ${deviceId}...`;
    updateBridgeUi();

    try {
      const res = await fetch(`/api/devices/${encodeURIComponent(deviceId)}/select`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (epoch !== bridgeEpoch || !cloudSyncEnabled) return false;
      if (res.status === 401) {
        targetState = "auth_required";
        cloudState.connected = false;
        cloudState.status = "auth_required";
        cloudState.statusText = "请先登录(401)";
        clearTimers();
        updateBridgeUi();
        return false;
      }
      let body = null;
      try { body = await res.json(); } catch (_) {}
      if (!res.ok || !body || body.ok === false) {
        targetState = "error";
        cloudState.connected = false;
        cloudState.status = "error";
        cloudState.statusText = body?.error || `设备选择失败(HTTP ${res.status})`;
        clearTimers();
        updateBridgeUi();
        syncControlPanelFromDisplay();
        updateLightingVisuals();
        return false;
      }
      if (body.active_device_id && body.active_device_id !== deviceId) {
        targetState = "mismatch";
        observedGlobalDeviceId = body.active_device_id;
        cloudState.connected = false;
        cloudState.status = "mismatch";
        cloudState.statusText = `服务端返回设备 ${body.active_device_id} ≠ ${deviceId}`;
        clearTimers();
        updateBridgeUi();
        return false;
      }
      confirmedDeviceId = deviceId;
      targetState = "confirmed";
      if (body.state) {
        applyCloudSnapshot(body.state);
      }
      // 选定后立即拉取一次 /api/state?v=2，确保第一时间拿到 Codex 后端的 state.quality（同时完成新旧后端能力探测）
      await syncFromCloud(epoch);
      if (epoch === bridgeEpoch && cloudSyncEnabled && targetState === "confirmed" && !syncTimer) {
        syncTimer = window.setInterval(() => syncFromCloud(epoch), 1200);
      }
      return targetState === "confirmed";
    } catch (err) {
      if (epoch !== bridgeEpoch) return false;
      targetState = "error";
      cloudState.connected = false;
      cloudState.status = "error";
      cloudState.statusText = err?.message || "选择设备网络异常";
      clearTimers();
      updateBridgeUi();
      return false;
    }
  }

  function formatControlResultFeedback(body, actionLabel, httpStatus = 200) {
    const status = body?.result?.status || body?.command_status || body?.delivery?.status || null;
    if (status === "confirmed" || body?.confirmed === true) {
      return `${actionLabel}已获设备确认`;
    }
    if (status === "simulated") {
      return `${actionLabel}已在仿真模式执行`;
    }
    if (status === "rejected" || body?.rejected === true) {
      return `${actionLabel}被设备拒绝${body?.error ? `（${body.error}）` : ""}`;
    }
    if (status === "partial" || body?.partial === true) {
      return `${actionLabel}部分命令确认，请核对最新状态`;
    }
    if (status === "unknown" || status === "timeout" || body?.timeout === true) {
      return `${actionLabel}应答超时或中断，执行结果未知`;
    }
    if (status === "not_sent") {
      return `${actionLabel}未发送：目标设备不可用`;
    }
    if (httpStatus >= 400 || body?.ok === false) {
      return `${actionLabel}失败：${body?.error || `HTTP ${httpStatus}`}`;
    }
    if (cloudState.demoMode) {
      return `${actionLabel}已更新(云端仿真)`;
    }
    return `${actionLabel}已提交(待设备确认)`;
  }

  async function pushToCloud(payload, actionLabel = "控制指令") {
    // FE02 / R1 严苛门控：仅已确认目标且处于云端模式才允许写 /api/lamp，无去 ID 降级重试
    if (!cloudSyncEnabled || targetState !== "confirmed" || !confirmedDeviceId) {
      updateBridgeUi();
      return false;
    }
    const targetId = confirmedDeviceId;
    const epoch = bridgeEpoch;
    const opToken = ++writeOpSeq;
    activeWriteOpSeq = opToken;
    if (pendingWriteReleaseTimer) {
      window.clearTimeout(pendingWriteReleaseTimer);
      pendingWriteReleaseTimer = null;
    }
    sendingControl = true;
    lastWriteFeedback = `${actionLabel}提交中...`;
    updateBridgeUi();
    try {
      const bodyObj = { ...payload, device_id: targetId };
      const res = await fetch(`/api/lamp?v=2&device_id=${encodeURIComponent(targetId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyObj),
      });
      let body = null;
      try { body = await res.json(); } catch (_) {}

      if (epoch !== bridgeEpoch || !cloudSyncEnabled) return false;
      if (res.status === 401) {
        targetState = "auth_required";
        cloudState.connected = false;
        clearTimers();
        updateBridgeUi();
        return false;
      }
      if (res.status === 409) {
        targetState = "mismatch";
        observedGlobalDeviceId = body?.state?.active_device_id || observedGlobalDeviceId;
        cloudState.connected = false;
        cloudState.status = "mismatch";
        cloudState.statusText = "设备选择冲突(409)";
        lastWriteFeedback = "设备选择已变化(409)，保留原目标绑定并已禁止写入";
        clearTimers();
        updateBridgeUi();
        syncControlPanelFromDisplay();
        updateLightingVisuals();
        return false;
      }

      if (body?.state) {
        applyCloudSnapshot(body.state);
      }

      lastWriteFeedback = formatControlResultFeedback(body, actionLabel, res.status);
      updateBridgeUi();
      if (!res.ok || !body || body.ok === false) {
        return false;
      }
      return true;
    } catch (err) {
      if (epoch === bridgeEpoch) {
        lastWriteFeedback = `${actionLabel}网络失败`;
        updateBridgeUi();
      }
      console.warn("[SmartLamp3D] pushToCloud failed:", err);
      return false;
    } finally {
      if (epoch === bridgeEpoch && opToken === activeWriteOpSeq) {
        pendingWriteReleaseTimer = window.setTimeout(() => {
          pendingWriteReleaseTimer = null;
          if (epoch === bridgeEpoch && opToken === activeWriteOpSeq) {
            sendingControl = false;
          }
        }, 260);
      }
    }
  }

  function enterLocalSimMode() {
    bridgeEpoch += 1;
    clearTimers();
    cloudSyncEnabled = false;
    targetState = "local_sim";
    confirmedDeviceId = null;
    lastWriteFeedback = "";
    setControlMode("local_sim");
    updateBridgeUi();
  }

  async function enterCloudMode(explicitDeviceId = requestedDeviceId) {
    if (window.location.protocol === "file:") {
      enterLocalSimMode();
      return;
    }
    const epoch = ++bridgeEpoch;
    clearTimers();
    cloudSyncEnabled = true;
    confirmedDeviceId = null;
    lastWriteFeedback = "";
    cloudState.telemetryReady = false;
    cloudState.connected = false;
    setControlMode("cloud");

    if (explicitDeviceId) {
      await selectAndConfirmTarget(explicitDeviceId, epoch);
    } else {
      targetState = "unconfirmed";
      cloudState.status = "unconfirmed";
      cloudState.statusText = "待确认目标设备";
      updateBridgeUi();
      await syncFromCloud(epoch);
    }
  }

  function bindUi() {
    setCloudControlHandler((payload, label) => pushToCloud(payload, label));

    document.getElementById("btnCadRealShell")?.addEventListener("click", () => {
      if (!cadAssemblyValid) {
        updateCadStatusUi();
        return;
      }
      cadModeEnabled = !cadModeEnabled;
      applyCadVisibility();
    });

    document.getElementById("btnCloudSync")?.addEventListener("click", () => {
      if (cloudSyncEnabled) {
        enterLocalSimMode();
      } else {
        enterCloudMode(requestedDeviceId);
      }
    });

    document.getElementById("btnConfirmTarget")?.addEventListener("click", () => {
      if (!observedGlobalDeviceId) return;
      selectAndConfirmTarget(observedGlobalDeviceId, bridgeEpoch);
    });

    document.getElementById("btnRetrySelect")?.addEventListener("click", () => {
      const target = requestedDeviceId || confirmedDeviceId || observedGlobalDeviceId;
      if (target) {
        enterCloudMode(target);
      } else {
        enterCloudMode("");
      }
    });

    document.getElementById("btnSwitchLocalSim")?.addEventListener("click", () => {
      enterLocalSimMode();
    });
  }

  bindUi();
  loadAllRealStl();
  if (cloudSyncEnabled) {
    enterCloudMode(requestedDeviceId);
  } else {
    enterLocalSimMode();
  }

  window.addEventListener("pagehide", () => {
    bridgeEpoch += 1;
    clearTimers();
  });

  window.SmartLamp3DBridge = {
    getTargetState: () => targetState,
    getConfirmedDeviceId: () => confirmedDeviceId,
    isCadAssemblyValid: () => cadAssemblyValid,
    getCadDiagnosticMessage: () => cadDiagnosticMessage,
    enterLocalSimMode,
    enterCloudMode,
    pushToCloud,
  };

  requestAnimationFrame(cadTick);
})();
