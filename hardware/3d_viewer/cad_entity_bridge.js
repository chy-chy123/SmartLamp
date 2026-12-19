/* ============================================================================
 * SmartLamp v2.5 · 真实 1:1 OpenSCAD 实体 STL 外壳装配 + 云端实时双向同步桥接器
 *   - 自动加载 /3d/stl/smartlamp_v2_pcb_compact_{base_bottom,top_lid,arm_collar}.stl
 *   - 自动探测 /3d/models/main_pcb.stl（为队友嘉立创 EDA 3D PCB 预留热替换槽位）
 *   - 与阿里云后端 /api/state、/api/lamp 双向联动，支持点击返回 G HUB 设备中心
 * ========================================================================== */
(function () {
  "use strict";

  const bridge = window.SmartLamp3D;
  if (!bridge || typeof THREE === "undefined" || !THREE.STLLoader) return;

  const { scene, state, partsRegistry, updateLightingVisuals } = bridge;
  const loader = new THREE.STLLoader();
  const params = new URLSearchParams(window.location.search);
  const preset = params.get("preset") || "pcb_compact";
  const requestedDeviceId = (params.get("device_id") || "").trim();

  const cadGroup = new THREE.Group();
  cadGroup.name = "SmartLampRealCAD";
  scene.add(cadGroup);

  const cadMeshes = [];
  let cadModeEnabled = preset !== "loose_case" && window.location.protocol !== "file:";
  let cadLoaded = false;
  let cloudSyncEnabled = window.location.protocol !== "file:";
  let syncTimer = null;
  let sendingControl = false;

  const STL_SPECS = [
    {
      id: "cad_base_bottom",
      name: "1:1 实体打印底座下壳 (STL)",
      url: "/3d/stl/smartlamp_v2_pcb_compact_base_bottom.stl",
      color: 0x263143,
      roughness: 0.42,
      metalness: 0.35,
      explodeVec: new THREE.Vector3(0, -3.6, 0),
    },
    {
      id: "cad_top_lid",
      name: "1:1 实体免支撑顶盖 (STL)",
      url: "/3d/stl/smartlamp_v2_pcb_compact_top_lid.stl",
      color: 0x334155,
      roughness: 0.38,
      metalness: 0.32,
      explodeVec: new THREE.Vector3(0, 8.8, 0),
    },
    {
      id: "cad_arm_collar",
      name: "1:1 实体 2020 铝臂加强法兰 (STL)",
      url: "/3d/stl/smartlamp_v2_pcb_compact_arm_collar.stl",
      color: 0x475569,
      roughness: 0.28,
      metalness: 0.65,
      explodeVec: new THREE.Vector3(0, 12.6, -2.5),
    },
    {
      id: "cad_custom_pcb",
      name: "嘉立创 3D 集成底板槽位 (可选)",
      url: "/3d/models/main_pcb.stl",
      color: 0x0f766e,
      roughness: 0.32,
      metalness: 0.25,
      explodeVec: new THREE.Vector3(0, 3.2, 0),
      optional: true,
    },
  ];

  function createCadMaterial(spec) {
    return new THREE.MeshStandardMaterial({
      color: spec.color,
      roughness: spec.roughness,
      metalness: spec.metalness,
      transparent: state.xray,
      opacity: state.xray ? 0.42 : 0.96,
      side: THREE.DoubleSide,
    });
  }

  function refreshCadOpacity() {
    cadMeshes.forEach((item) => {
      item.mesh.material.transparent = state.xray;
      item.mesh.material.opacity = state.xray ? 0.42 : 0.96;
      item.mesh.material.depthWrite = !state.xray;
      item.mesh.material.needsUpdate = true;
    });
  }

  function applyCadVisibility() {
    cadGroup.visible = cadModeEnabled && cadLoaded;
    partsRegistry.forEach((part) => {
      if (part.group === "shell") {
        part.obj.visible = !cadGroup.visible;
      }
    });
    const btn = document.getElementById("btnCadRealShell");
    if (btn) {
      btn.classList.toggle("active", cadGroup.visible);
      btn.textContent = cadGroup.visible ? "实体 CAD 外壳" : "虚拟透视外壳";
    }
  }

  function loadAllRealStl() {
    if (window.location.protocol === "file:") {
      const btn = document.getElementById("btnCadRealShell");
      if (btn) btn.title = "通过 Web 控制台访问 /3d/ 时自动加载 1:1 真实 OpenSCAD 实体 STL";
      return;
    }
    let loadedCount = 0;
    const loadedBounds = [];

    STL_SPECS.forEach((spec) => {
      loader.load(
        spec.url,
        (geometry) => {
          // OpenSCAD 默认 mm 且 Z 轴向上 -> Three.js 场景为 1 unit = 10mm 且 Y 轴向上
          geometry.rotateX(-Math.PI / 2);
          geometry.scale(0.1, 0.1, 0.1);
          geometry.computeBoundingBox();

          const mesh = new THREE.Mesh(geometry, createCadMaterial(spec));
          mesh.castShadow = true;
          mesh.receiveShadow = true;

          // 精巧对齐：以底座整体包围盒居中于 X=0, Z=0 且底面贴紧 y=0
          const box = geometry.boundingBox;
          loadedBounds.push({ spec, mesh, box });
          cadGroup.add(mesh);
          cadMeshes.push({
            spec,
            mesh,
            basePos: new THREE.Vector3(),
            explodeVec: spec.explodeVec.clone(),
          });
          loadedCount += 1;

          // 用底座下壳作为全局装配基准原点
          const baseEntry = loadedBounds.find((b) => b.spec.id === "cad_base_bottom");
          if (baseEntry) {
            const center = new THREE.Vector3();
            baseEntry.box.getCenter(center);
            const offsetX = -center.x;
            const offsetY = -baseEntry.box.min.y;
            const offsetZ = -center.z;
            cadMeshes.forEach((item) => {
              item.basePos.set(offsetX, offsetY, offsetZ);
              item.mesh.position.copy(item.basePos);
            });
          }
          if (loadedCount >= 1) {
            cadLoaded = true;
            applyCadVisibility();
          }
        },
        () => {
          if (!spec.optional) {
            console.warn("[SmartLamp3D] STL load failed:", spec.url);
          }
        }
      );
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
      cadMeshes.forEach((item) => {
        item.mesh.position.copy(item.basePos).addScaledVector(item.explodeVec, state.explodeCurrent);
      });
    }
    requestAnimationFrame(cadTick);
  }

  // ---------------------- 云端真机状态双向同步 ----------------------
  async function syncFromCloud() {
    if (!cloudSyncEnabled || sendingControl) return;
    try {
      const res = await fetch("/api/state");
      if (res.status === 401) {
        const btnSync = document.getElementById("btnCloudSync");
        if (btnSync) btnSync.textContent = "🔒 请先回首页解锁";
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !data.lamp) return;
      const lamp = data.lamp;
      state.powerOn = Boolean(lamp.power);
      state.brightness = Number(lamp.brightness);
      state.cct = Number(lamp.cct);
      state.currentLux = Number(lamp.current_lux);
      state.targetLux = Number(lamp.target_lux);
      state.pidEnabled = lamp.mode === "AUTO" || lamp.mode === "FOCUS";

      const btnPower = document.getElementById("btnPower");
      if (btnPower) {
        btnPower.classList.toggle("active", state.powerOn);
        btnPower.textContent = state.powerOn ? "● 已通电点亮" : "○ 已断电";
      }
      const sBright = document.getElementById("sliderBright");
      const vBright = document.getElementById("valBright");
      if (sBright && document.activeElement !== sBright) sBright.value = Math.round(state.brightness);
      if (vBright) vBright.textContent = `${Math.round(state.brightness)}%`;
      const sCct = document.getElementById("sliderCct");
      const vCct = document.getElementById("valCct");
      if (sCct && document.activeElement !== sCct) sCct.value = Math.round(state.cct);
      if (vCct) vCct.textContent = `${Math.round(state.cct)} K`;
      updateLightingVisuals();

      const btnSync = document.getElementById("btnCloudSync");
      if (btnSync) {
        const online = data.links && !data.links.demo_mode;
        btnSync.textContent = online ? `☁ 已联动 · ${data.active_device_id}` : "☁ 联动云端状态";
      }
    } catch (err) {
      console.warn("[SmartLamp3D] syncFromCloud failed:", err);
    }
  }

  async function pushToCloud(payload) {
    if (!cloudSyncEnabled) return;
    sendingControl = true;
    try {
      const res = await fetch("/api/lamp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.status === 401) {
        const btnSync = document.getElementById("btnCloudSync");
        if (btnSync) btnSync.textContent = "🔒 请先回首页解锁";
      }
    } catch (err) {
      console.warn("[SmartLamp3D] pushToCloud failed:", err);
    } finally {
      window.setTimeout(() => {
        sendingControl = false;
      }, 260);
    }
  }

  function bindUi() {
    document.getElementById("btnCadRealShell")?.addEventListener("click", () => {
      if (!cadLoaded) return;
      cadModeEnabled = !cadModeEnabled;
      applyCadVisibility();
    });

    const syncBtn = document.getElementById("btnCloudSync");
    if (syncBtn) {
      syncBtn.classList.toggle("active", cloudSyncEnabled);
      syncBtn.addEventListener("click", () => {
        cloudSyncEnabled = !cloudSyncEnabled;
        syncBtn.classList.toggle("active", cloudSyncEnabled);
        syncBtn.textContent = cloudSyncEnabled ? "☁ 联动云端状态" : "☁ 本地独立模拟";
        if (cloudSyncEnabled) syncFromCloud();
      });
    }

    document.getElementById("btnPower")?.addEventListener("click", () => {
      window.setTimeout(() => pushToCloud({ power: Boolean(state.powerOn) }), 20);
    });
    document.getElementById("sliderBright")?.addEventListener("change", (e) => {
      pushToCloud({ brightness: Number(e.target.value) });
    });
    document.getElementById("sliderCct")?.addEventListener("change", (e) => {
      pushToCloud({ cct: Number(e.target.value) });
    });
  }

  bindUi();
  loadAllRealStl();
  if (cloudSyncEnabled) {
    (async () => {
      if (requestedDeviceId) {
        try {
          await fetch(`/api/devices/${encodeURIComponent(requestedDeviceId)}/select`, { method: "POST" });
        } catch (err) {
          console.warn("[SmartLamp3D] select requested device failed:", err);
        }
      }
      await syncFromCloud();
      syncTimer = window.setInterval(syncFromCloud, 1200);
    })();
  }
  window.addEventListener("pagehide", () => {
    if (syncTimer) window.clearInterval(syncTimer);
  });
  requestAnimationFrame(cadTick);
})();
