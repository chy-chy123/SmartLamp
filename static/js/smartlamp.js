(() => {
    "use strict";

    const $ = (selector, root = document) => root.querySelector(selector);
    const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
    const stateUrl = "/api/state";
    const dirty = new Set();
    const dirtyVersions = { mapping: 0, config: 0 };
    const hiddenLogKeys = new Set();
    let latestState = null;
    let eventSource = null;
    let fallbackTimer = null;
    let toastTimer = null;
    let logCount = 0;
    let simulatedGestureTimer = null;
    let simulatedGestureCard = null;
    let sceneDebounceTimer = null;
    let sceneRequestInFlight = false;
    let demoDark = false;
    let lastCameraReady = false;
    let lastLoadedSnapshotUrl = null;

    function toast(message) {
        const node = $("#toast");
        if (!node) return;
        node.textContent = message;
        node.classList.add("show");
        window.clearTimeout(toastTimer);
        toastTimer = window.setTimeout(() => node.classList.remove("show"), 2600);
    }

    async function requestJson(url, options = {}) {
        const response = await fetch(url, {
            headers: { "Content-Type": "application/json", ...(options.headers || {}) },
            ...options
        });
        let body;
        try {
            body = await response.json();
        } catch (error) {
            throw new Error(`服务器返回了无法解析的响应（${response.status}）`);
        }
        if (!response.ok || body.ok === false) {
            throw new Error(body.error || `请求失败（${response.status}）`);
        }
        return body;
    }

    async function post(url, payload) {
        return requestJson(url, { method: "POST", body: JSON.stringify(payload) });
    }

    function reportError(error) {
        console.error("[SmartLamp]", error);
        toast(error.message || "操作失败");
    }

    function setDot(node, status) {
        if (!node) return;
        node.classList.remove("ok", "warn", "err");
        node.classList.add(status);
    }

    function groupFocused(group) {
        const active = document.activeElement;
        return Boolean(active && active.dataset && active.dataset.dirtyGroup === group);
    }

    function groupProtected(group) {
        return dirty.has(group) || groupFocused(group);
    }

    function markDirty(group) {
        dirty.add(group);
        dirtyVersions[group] += 1;
        const hint = $(`#${group === "mapping" ? "mappingDirtyHint" : "configDirtyHint"}`);
        if (hint) hint.classList.add("visible");
    }

    function clearDirty(group, version) {
        if (dirtyVersions[group] !== version) return;
        dirty.delete(group);
        const hint = $(`#${group === "mapping" ? "mappingDirtyHint" : "configDirtyHint"}`);
        if (hint) hint.classList.remove("visible");
    }

    $$("[data-dirty-group]").forEach((field) => {
        const group = field.dataset.dirtyGroup;
        field.addEventListener("input", () => markDirty(group));
        field.addEventListener("change", () => markDirty(group));
    });

    function updateControlLabels() {
        const bright = $("#brightSlider");
        const cct = $("#cctSlider");
        const target = $("#targetLuxSlider");
        if (bright && $("#brightSliderVal")) $("#brightSliderVal").textContent = `${bright.value}%`;
        if (cct && $("#cctSliderVal")) $("#cctSliderVal").textContent = `${cct.value} K`;
        if (target && $("#targetLuxVal")) $("#targetLuxVal").textContent = `${target.value} Lux`;
        const confidence = $("#minConfSlider");
        if (confidence && $("#minConfVal")) $("#minConfVal").textContent = Number(confidence.value).toFixed(2);
    }

    function setRgbFromCct(cct) {
        const amount = Math.max(0, Math.min(1, (cct - 2700) / 3800));
        const warm = [255, 171, 82];
        const cool = [203, 226, 255];
        const rgb = warm.map((value, index) => Math.round(value + (cool[index] - value) * amount));
        document.documentElement.style.setProperty("--lamp-rgb", rgb.join(", "));
        return `rgb(${rgb.join(", ")})`;
    }

    function updateLampVisual(lamp) {
        const color = setRgbFromCct(lamp.cct);
        document.documentElement.style.setProperty("--lamp-alpha", String(Math.max(0.08, lamp.brightness / 100)));
        document.documentElement.style.setProperty("--lamp-power", lamp.power ? "1" : "0");
        const diffuser = $("#lampDiffuser");
        if (diffuser) diffuser.setAttribute("fill", color);
        const button = $("#powerToggleBtn");
        if (button) {
            button.classList.toggle("on", lamp.power);
            const label = $("#powerToggleLabel");
            if (label) label.textContent = lamp.power ? "光源已开启" : "光源已关闭";
        }
        if ($("#bigBrightVal")) $("#bigBrightVal").textContent = lamp.brightness;
        if ($("#bigCctVal")) $("#bigCctVal").textContent = `${lamp.cct}K`;
        if ($("#bigLuxVal")) $("#bigLuxVal").textContent = `${lamp.current_lux} Lux`;
        if ($("#lampModeChip")) $("#lampModeChip").textContent = lamp.mode;
        if ($("#metricLux")) $("#metricLux").textContent = `${lamp.current_lux} Lux`;
        if ($("#metricLuxSub")) $("#metricLuxSub").textContent = `目标 ${lamp.target_lux} Lux · 死区 ±15`;
        if ($("#metricPwmSplit")) {
            const cool = lamp.brightness * (lamp.cct - 2700) / 3800;
            const warm = lamp.brightness - cool;
            $("#metricPwmSplit").textContent = `${Math.round(warm)}% / ${Math.round(cool)}%`;
        }
        if ($("#metricPowerEst")) $("#metricPowerEst").textContent = `估算功耗 ~${(lamp.brightness * 0.072).toFixed(1)} W`;
        const brightSlider = $("#brightSlider");
        const cctSlider = $("#cctSlider");
        const targetSlider = $("#targetLuxSlider");
        if (brightSlider && document.activeElement !== brightSlider) brightSlider.value = lamp.brightness;
        if (cctSlider && document.activeElement !== cctSlider) cctSlider.value = lamp.cct;
        if (targetSlider && document.activeElement !== targetSlider) targetSlider.value = lamp.target_lux;
        if ($("#autoLuxToggle")) $("#autoLuxToggle").checked = lamp.mode === "AUTO";
        if ($("#pidErrorPill")) {
            const difference = lamp.target_lux - lamp.current_lux;
            $("#pidErrorPill").textContent = `误差 ${difference > 0 ? "+" : ""}${difference} Lux`;
        }
        updateControlLabels();
    }

    function updateVision(vision) {
        $$(".seg-btn[data-interaction]").forEach((button) => {
            button.classList.toggle("active", button.dataset.interaction === vision.interaction_mode);
        });
        if ($("#visionFpsBadge")) $("#visionFpsBadge").textContent = `FPS ${Number(vision.fps || 0).toFixed(1)}`;
        if ($("#gestureStatusText")) {
            $("#gestureStatusText").textContent = vision.detected_gesture ? `识别：${vision.detected_gesture}` : "等待明确手势";
        }
        if ($("#confidenceText")) $("#confidenceText").textContent = Number(vision.confidence || 0).toFixed(2);
        if ($("#metricGesture")) $("#metricGesture").textContent = vision.last_triggered_gesture || vision.detected_gesture || "无";
        if ($("#metricAction")) $("#metricAction").textContent = vision.last_action || "等待交互触发";
        setDot($("#dotGesture"), vision.detected_gesture ? "ok" : "warn");
        const hud = $("#gestureProgressHud");
        const progress = Math.max(0, Math.min(1, Number(vision.gesture_progress || 0)));
        if (hud) {
            hud.classList.toggle("visible", Boolean(vision.detected_gesture && progress > 0));
            hud.classList.toggle("sos", vision.detected_gesture === "fist_sos");
        }
        const ring = $("#progressRingFill");
        if (ring) ring.style.strokeDashoffset = String(69.115 * (1 - progress));
        if ($("#progressGestureLabel")) $("#progressGestureLabel").textContent = vision.detected_gesture || "手势确认中";
        if ($("#progressGesturePct")) $("#progressGesturePct").textContent = `${Math.round(progress * 100)}%`;
        $$(".gesture-card").forEach((card) => card.classList.toggle("active", card.dataset.simGesture === vision.detected_gesture));

        if (!groupProtected("mapping")) {
            const mapping = vision.mapping || {};
            if ($("#mapOpenPalm") && mapping.open_palm) $("#mapOpenPalm").value = mapping.open_palm;
            if ($("#mapVictory") && mapping.victory) $("#mapVictory").value = mapping.victory;
        }

        const feed = $("#videoFeed");
        const fallback = $("#visionFallback");
        if (feed && fallback && vision.camera_ready !== lastCameraReady) {
            lastCameraReady = vision.camera_ready;
            if (vision.camera_ready) {
                feed.src = `/video_feed?t=${Date.now()}`;
                feed.classList.remove("hidden");
                fallback.classList.add("hidden");
            } else {
                feed.removeAttribute("src");
                feed.classList.add("hidden");
                fallback.classList.remove("hidden");
            }
        }
    }

    function updateSecurity(security) {
        const armed = Boolean(security.armed);
        const badge = $("#extArmedBadge");
        if (badge) {
            badge.textContent = armed ? "已布防" : "未布防";
            badge.style.color = armed ? "#fda4af" : "#cbd5e1";
        }
        if ($("#notifyStatusText")) {
            const notification = security.last_notification || {};
            $("#notifyStatusText").textContent = notification.message || (notification.sent ? "已发送" : "未发送");
        }
        if ($("#armBtn")) $("#armBtn").disabled = armed;
        if ($("#disarmBtn")) $("#disarmBtn").disabled = !armed;
        if (security.last_snapshot_url && security.last_snapshot_url !== lastLoadedSnapshotUrl) {
            lastLoadedSnapshotUrl = security.last_snapshot_url;
            loadSnapshots();
        }
    }

    function updateLinks(links, vision) {
        const connected = links.active_transport !== "demo" && !links.demo_mode;
        setDot($("#dotMcu"), connected ? "ok" : "warn");
        setDot($("#topoF407Dot"), links.serial_connected ? "ok" : "warn");
        setDot($("#topoEspDot"), links.esp32_connected ? "ok" : (links.esp32_url ? "err" : "warn"));
        setDot($("#topoCamDot"), vision.camera_ready ? "ok" : "warn");
        setDot($("#dotCam"), vision.camera_ready ? "ok" : "warn");
        if ($("#topMcuState")) $("#topMcuState").textContent = connected ? `已连接 · ${links.active_transport}` : "仿真模式";
        if ($("#topCamState")) $("#topCamState").textContent = vision.camera_ready ? "摄像头已连接" : "视觉待机";
        if ($("#topoCamTxt")) $("#topoCamTxt").textContent = vision.camera_ready ? "就绪" : "未连接";
        if ($("#topoEspTxt")) $("#topoEspTxt").textContent = links.esp32_connected ? "已连接" : (links.esp32_url ? "连接失败" : "未配置");
        if ($("#topoF407Txt")) $("#topoF407Txt").textContent = links.serial_connected ? links.serial_port : (links.demo_mode ? "仿真中" : "未连接");
        if ($("#modeBannerText")) $("#modeBannerText").textContent = links.demo_mode ? "仿真演示" : `真实链路 · ${links.active_transport}`;
        if ($("#metricAck")) $("#metricAck").textContent = links.mcu_last_ack || "暂无回执";
        if ($("#metricTransport")) $("#metricTransport").textContent = `通道: ${links.demo_mode ? "仿真模式" : links.active_transport}`;
        if ($("#dotPresence")) setDot($("#dotPresence"), latestState.lamp.presence ? "ok" : "warn");
        if ($("#presenceText")) $("#presenceText").textContent = `入座检测: ${latestState.lamp.presence ? "有人" : "离座"}`;
    }

    function renderLogs(logs) {
        const list = $("#logList");
        if (!list) return;
        const visible = logs.filter((entry) => !hiddenLogKeys.has(`${entry.time}|${entry.level}|${entry.message}`));
        if (visible.length < logCount) list.replaceChildren();
        logCount = visible.length;
        const fragment = document.createDocumentFragment();
        visible.forEach((entry) => {
            const row = document.createElement("div");
            row.className = "log-row";
            const time = document.createElement("span");
            time.className = "log-time";
            time.textContent = entry.time;
            const level = document.createElement("span");
            level.className = `log-lvl-${entry.level}`;
            level.textContent = entry.level;
            const message = document.createElement("span");
            message.className = "log-msg";
            message.textContent = entry.message;
            row.append(time, level, message);
            fragment.append(row);
        });
        list.replaceChildren(fragment);
        list.scrollTop = list.scrollHeight;
    }

    function drawChart(history, lamp) {
        const canvas = $("#luxChart");
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) return;
        const ratio = Math.max(1, window.devicePixelRatio || 1);
        canvas.width = Math.round(rect.width * ratio);
        canvas.height = Math.round(rect.height * ratio);
        const context = canvas.getContext("2d");
        context.setTransform(ratio, 0, 0, ratio, 0, 0);
        const width = rect.width;
        const height = rect.height;
        context.clearRect(0, 0, width, height);
        const left = 34, right = 8, top = 8, bottom = 18;
        const plotWidth = width - left - right;
        const plotHeight = height - top - bottom;
        const maxLux = Math.max(800, ...history.map((point) => point.lux), lamp.target_lux) * 1.08;
        context.font = "9px Consolas, monospace";
        context.textAlign = "right";
        context.textBaseline = "middle";
        for (let index = 0; index <= 4; index += 1) {
            const y = top + plotHeight * index / 4;
            context.strokeStyle = "rgba(148,163,184,0.12)";
            context.beginPath();
            context.moveTo(left, y);
            context.lineTo(width - right, y);
            context.stroke();
            context.fillStyle = "#64748b";
            context.fillText(`${Math.round(maxLux * (4 - index) / 4)}`, left - 5, y);
        }
        const points = history.slice(-60);
        if (points.length < 2) return;
        const drawLine = (values, color) => {
            context.strokeStyle = color;
            context.lineWidth = 1.8;
            context.beginPath();
            values.forEach((value, index) => {
                const x = left + plotWidth * index / Math.max(1, values.length - 1);
                const y = top + plotHeight * (1 - Math.max(0, Math.min(maxLux, value)) / maxLux);
                if (index === 0) context.moveTo(x, y);
                else context.lineTo(x, y);
            });
            context.stroke();
        };
        drawLine(points.map((point) => point.lux), "#f5a623");
        drawLine(points.map(() => lamp.target_lux), "#10b981");
        drawLine(points.map((point) => point.brightness * maxLux / 100), "#38bdf8");
    }

    function render(state) {
        latestState = state;
        updateLampVisual(state.lamp);
        updateVision(state.vision);
        updateSecurity(state.security);
        updateLinks(state.links, state.vision);
        renderLogs(state.logs || []);
        drawChart(state.telemetry_history || [], state.lamp);
        if (!groupProtected("config")) {
            const config = state.config || {};
            if (config.esp32_url !== undefined && $("#esp32UrlInput")) $("#esp32UrlInput").value = config.esp32_url;
        }
        const autoToggle = $("#autoLuxToggle");
        if (autoToggle) autoToggle.checked = state.lamp.mode === "AUTO";
    }

    function startPollingFallback() {
        if (fallbackTimer) return;
        fallbackTimer = window.setInterval(async () => {
            try {
                const result = await requestJson(stateUrl);
                render(result);
            } catch (error) {
                console.warn("[SmartLamp] polling fallback failed", error);
            }
        }, 1200);
    }

    function connectStream() {
        if (!window.EventSource) {
            startPollingFallback();
            return;
        }
        eventSource = new EventSource("/api/stream");
        eventSource.onopen = () => {
            if (fallbackTimer) window.clearInterval(fallbackTimer);
            fallbackTimer = null;
        };
        eventSource.onmessage = (event) => {
            try {
                render(JSON.parse(event.data));
            } catch (error) {
                reportError(new Error("实时状态数据格式错误"));
            }
        };
        eventSource.onerror = () => startPollingFallback();
    }

    function updateSnapshots(snapshotList) {
        let gallery = $("#snapshotGallery");
        if (!gallery) {
            const pane = $("#pane-extension");
            if (!pane) return;
            gallery = document.createElement("section");
            gallery.id = "snapshotGallery";
            gallery.className = "control-card";
            const title = document.createElement("div");
            title.className = "slider-label";
            title.textContent = "历史抓拍";
            gallery.append(title);
            pane.append(gallery);
        }
        const heading = gallery.firstElementChild;
        gallery.replaceChildren(heading);
        snapshotList.forEach((snapshot) => {
            const link = document.createElement("a");
            link.href = snapshot.url;
            link.target = "_blank";
            link.rel = "noopener";
            link.style.cssText = "display:flex;align-items:center;gap:8px;color:#cbd5e1;text-decoration:none";
            const image = document.createElement("img");
            image.src = snapshot.url;
            image.alt = `抓拍 ${snapshot.timestamp}`;
            image.loading = "lazy";
            image.style.cssText = "width:96px;height:60px;object-fit:cover;border-radius:6px";
            const label = document.createElement("span");
            label.className = "hud-mono";
            label.textContent = snapshot.timestamp;
            link.append(image, label);
            gallery.append(link);
        });
    }

    async function loadSnapshots() {
        try {
            const result = await requestJson("/api/snapshots");
            updateSnapshots(result.snapshots || []);
            if (result.snapshots?.length) lastLoadedSnapshotUrl = result.snapshots[0].url;
        } catch (error) {
            console.warn("[SmartLamp] snapshot list failed", error);
        }
    }

    function valuesForMapping() {
        return {
            open_palm: $("#mapOpenPalm").value,
            victory: $("#mapVictory").value
        };
    }

    async function loadConfig() {
        try {
            const result = await post("/api/config", {});
            const config = result.config;
            if (!groupProtected("config")) {
                $("#esp32UrlInput").value = config.esp32_url;
                $("#serialPortInput").value = config.serial_port;
                $("#cooldownInput").value = config.alert_cooldown_seconds;
                $("#minConfSlider").value = result.vision.min_confidence;
                $("#minConfVal").textContent = Number(result.vision.min_confidence).toFixed(2);
            }
            if (!groupProtected("mapping")) {
                if (config.mapping.open_palm) $("#mapOpenPalm").value = config.mapping.open_palm;
                if (config.mapping.victory) $("#mapVictory").value = config.mapping.victory;
            }
        } catch (error) {
            reportError(error);
        }
    }

    function bindControls() {
        ["brightSlider", "cctSlider", "targetLuxSlider", "minConfSlider"].forEach((id) => {
            const control = $(`#${id}`);
            if (!control) return;
            control.addEventListener("input", updateControlLabels);
        });
        $("#brightSlider")?.addEventListener("change", () => {
            post("/api/lamp", { brightness: Number($("#brightSlider").value) }).then((result) => render(result.state)).catch(reportError);
        });
        $("#cctSlider")?.addEventListener("change", () => {
            post("/api/lamp", { cct: Number($("#cctSlider").value) }).then((result) => render(result.state)).catch(reportError);
        });
        $("#targetLuxSlider")?.addEventListener("change", () => {
            post("/api/lamp", { target_lux: Number($("#targetLuxSlider").value) }).then((result) => render(result.state)).catch(reportError);
        });
        $("#autoLuxToggle")?.addEventListener("change", () => {
            post("/api/vision/config", { interaction_mode: $("#autoLuxToggle").checked ? "auto" : "manual" })
                .then(() => requestJson(stateUrl)).then(render).catch(reportError);
        });
        $("#powerToggleBtn")?.addEventListener("click", () => {
            if (!latestState) return;
            post("/api/lamp", { power: !latestState.lamp.power }).then((result) => render(result.state)).catch(reportError);
        });
        $("#shutdownBtn")?.addEventListener("click", () => {
            post("/api/lamp", { power: false }).then((result) => {
                render(result.state);
                toast("台灯已关灯，控制台服务保持运行");
            }).catch(reportError);
        });
        $$(".seg-btn[data-interaction]").forEach((button) => {
            button.addEventListener("click", async () => {
                const mode = button.dataset.interaction;
                try {
                    await post("/api/vision/config", { interaction_mode: mode });
                    $$(".seg-btn[data-interaction]").forEach((item) => item.classList.toggle("active", item === button));
                    const state = await requestJson(stateUrl);
                    render(state);
                    toast(`交互模式：${mode}`);
                } catch (error) {
                    reportError(error);
                }
            });
        });
        const scenes = {
            focus: { mode: "FOCUS", cct: 5200, brightness: 85 },
            auto_eye: { mode: "AUTO", target_lux: 500 },
            reading: { mode: "MANUAL", cct: 3800, brightness: 68 },
            night: { mode: "NIGHT", cct: 2700, brightness: 18 }
        };
        $$(".scene-btn[data-scene]").forEach((button) => {
            button.addEventListener("click", () => {
                if (sceneRequestInFlight) return;
                window.clearTimeout(sceneDebounceTimer);
                sceneDebounceTimer = window.setTimeout(async () => {
                    sceneRequestInFlight = true;
                    $$(".scene-btn").forEach((item) => { item.disabled = true; });
                    try {
                        const scene = button.dataset.scene;
                        if (scene === "auto_eye") await post("/api/vision/config", { interaction_mode: "auto" });
                        const result = await post("/api/lamp", scenes[scene]);
                        $$(".scene-btn").forEach((item) => item.classList.toggle("active", item === button));
                        render(result.state);
                        toast("灯光场景已切换");
                    } catch (error) {
                        reportError(error);
                    } finally {
                        sceneRequestInFlight = false;
                        $$(".scene-btn").forEach((item) => { item.disabled = false; });
                    }
                }, 180);
            });
        });
        $("#saveMappingBtn")?.addEventListener("click", async () => {
            const version = dirtyVersions.mapping;
            try {
                await post("/api/vision/config", { mapping: valuesForMapping() });
                clearDirty("mapping", version);
                toast("手势映射已保存");
                requestJson(stateUrl).then(render).catch(reportError);
            } catch (error) {
                reportError(error);
            }
        });
        $("#saveConfigBtn")?.addEventListener("click", async () => {
            const version = dirtyVersions.config;
            const payload = {
                esp32_url: $("#esp32UrlInput").value.trim(),
                serial_port: $("#serialPortInput").value.trim() || "AUTO",
                alert_cooldown_seconds: Number($("#cooldownInput").value),
                min_confidence: Number($("#minConfSlider").value)
            };
            try {
                const result = await post("/api/config", payload);
                clearDirty("config", version);
                if (!groupProtected("config")) {
                    $("#esp32UrlInput").value = result.config.esp32_url;
                    $("#serialPortInput").value = result.config.serial_port;
                    $("#cooldownInput").value = result.config.alert_cooldown_seconds;
                    $("#minConfSlider").value = result.vision.min_confidence;
                    updateControlLabels();
                }
                toast("配置已安全持久化");
            } catch (error) {
                reportError(error);
            }
        });
        $$(".tab-btn[data-tab]").forEach((button) => {
            button.addEventListener("click", () => {
                const paneId = `pane-${button.dataset.tab}`;
                $$(".tab-btn").forEach((item) => item.classList.toggle("active", item === button));
                $$(".tab-pane").forEach((pane) => pane.classList.toggle("active", pane.id === paneId));
                drawChart(latestState?.telemetry_history || [], latestState?.lamp || {});
            });
        });
        $("#clearLogBtn")?.addEventListener("click", () => {
            (latestState?.logs || []).forEach((entry) => hiddenLogKeys.add(`${entry.time}|${entry.level}|${entry.message}`));
            $("#logList")?.replaceChildren();
            logCount = 0;
        });
        $("#snapshotBtn")?.addEventListener("click", async () => {
            try {
                const result = await post("/api/snapshot", {});
                toast(`抓拍已保存：${result.url}`);
                await loadSnapshots();
            } catch (error) {
                reportError(error);
            }
        });
        $("#demoToggleBadge")?.addEventListener("click", async () => {
            demoDark = !demoDark;
            try {
                await post("/api/sim/event", { event: demoDark ? "dark" : "bright" });
                toast(demoDark ? "已模拟环境变暗" : "已模拟环境变亮");
            } catch (error) {
                reportError(error);
            }
        });
        $("#simDarkBtn")?.addEventListener("click", () => simulateEvent("dark", "环境光已调暗"));
        $("#simBrightBtn")?.addEventListener("click", () => simulateEvent("bright", "环境光已调亮"));
        $("#simPresenceBtn")?.addEventListener("click", () => simulateEvent("toggle_presence", "已切换人体存在状态"));
        $("#simPinchBtn")?.addEventListener("click", () => simulateEvent("pinch_demo", "已演示捏合调光"));
        $("#armBtn")?.addEventListener("click", () => setSecurity(true));
        $("#disarmBtn")?.addEventListener("click", () => setSecurity(false));
        $("#triggerAlarmBtn")?.addEventListener("click", () => setAlarm(true));
        $("#stopAlarmBtn")?.addEventListener("click", () => setAlarm(false));
        $("#testNotifyBtn")?.addEventListener("click", async () => {
            try {
                const result = await post("/api/notification/test", {});
                toast(result.notification.message || result.notification.mode);
            } catch (error) {
                reportError(error);
            }
        });
        $("#gestureGrid")?.addEventListener("click", (event) => {
            const card = event.target.closest("[data-sim-gesture]");
            if (card) simulateGesture(card);
        });
    }

    async function simulateEvent(event, message) {
        try {
            await post("/api/sim/event", { event });
            toast(message);
        } catch (error) {
            reportError(error);
        }
    }

    async function setSecurity(armed) {
        try {
            await post("/api/security", { armed });
            toast(armed ? "安防已布防" : "安防已撤防");
        } catch (error) {
            reportError(error);
        }
    }

    async function setAlarm(active) {
        try {
            const result = await post("/api/alarm", { active, reason: "Web 控制台手动测试报警" });
            toast(result.cooldown ? "报警冷却中，未重复推送" : (active ? "报警已触发" : "报警已解除"));
        } catch (error) {
            reportError(error);
        }
    }

    function stopGestureSimulation() {
        if (simulatedGestureTimer) window.clearTimeout(simulatedGestureTimer);
        simulatedGestureTimer = null;
        if (simulatedGestureCard) simulatedGestureCard.classList.remove("active");
        simulatedGestureCard = null;
    }

    function simulateGesture(card) {
        stopGestureSimulation();
        const gesture = card.dataset.simGesture;
        const startedAt = performance.now();
        const duration = gesture === "fist_sos" ? 1900 : gesture === "thumb_up" ? 650 : gesture === "pinch_dim" ? 2200 : 600;
        simulatedGestureCard = card;
        card.classList.add("active");
        const tick = async () => {
            const elapsed = performance.now() - startedAt;
            const active = elapsed < duration;
            const brightness = gesture === "pinch_dim" ? 5 + Math.round(95 * (0.5 + 0.5 * Math.sin(elapsed / 360))) : undefined;
            try {
                const payload = { event: "gesture", gesture, active };
                if (brightness !== undefined) payload.brightness = brightness;
                const result = await post("/api/sim/event", payload);
                if (result.state) render(result.state);
                if (active) {
                    simulatedGestureTimer = window.setTimeout(tick, 100);
                } else {
                    stopGestureSimulation();
                    toast(result.triggered ? "防误触手势已确认" : "手势演示结束");
                }
            } catch (error) {
                stopGestureSimulation();
                reportError(error);
            }
        };
        tick();
    }

    async function initialize() {
        bindControls();
        updateControlLabels();
        try {
            render(await requestJson(stateUrl));
        } catch (error) {
            reportError(error);
        }
        await Promise.all([loadConfig(), loadSnapshots()]);
        connectStream();
        if (window.ResizeObserver) {
            new ResizeObserver(() => {
                if (latestState) drawChart(latestState.telemetry_history || [], latestState.lamp);
            }).observe($("#luxChart"));
        } else {
            window.addEventListener("resize", () => {
                if (latestState) drawChart(latestState.telemetry_history || [], latestState.lamp);
            });
        }
    }

    initialize();
})();
