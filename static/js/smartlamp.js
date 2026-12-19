(() => {
    "use strict";

    const $ = (selector, root = document) => root.querySelector(selector);
    const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
    const stateUrl = "/api/state";

    const GESTURE_LABELS = {
        open_palm: "五指张开",
        victory: "V 字手势",
        pinch_dim: "捏合调光",
        thumb_up: "竖大拇指",
        fist_sos: "长持握拳 SOS"
    };

    const SCENES = {
        focus: { mode: "FOCUS" },
        auto_eye: { mode: "AUTO", target_lux: 500 },
        reading: { mode: "MANUAL", cct: 3800, brightness: 68 },
        night: { mode: "NIGHT", cct: 2700, brightness: 18 }
    };

    const dirty = new Set();
    const dirtyVersions = { mapping: 0, config: 0 };
    const activeSliders = new Set();
    const sliderLockUntil = {};
    const hiddenLogKeys = new Set();

    let latestState = null;
    let latestPublicConfig = null;
    let eventSource = null;
    let fallbackTimer = null;
    let reconnectTimer = null;
    let pollInFlight = false;
    let streamMode = null;
    let toastTimer = null;
    let logCount = 0;
    let simulatedGestureTimer = null;
    let simulatedGestureCard = null;
    let simulatedGestureName = null;
    let sceneDebounceTimer = null;
    let sceneRequestInFlight = false;
    let pendingScene = null;
    let demoDark = false;
    let lastCameraReady = null;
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
        if (response.status === 401) {
            window.dispatchEvent(new CustomEvent("smartlamp:auth-required"));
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

    function setStreamStatus(mode) {
        if (streamMode === mode) return;
        streamMode = mode;
        const dot = $("#dotStream");
        const label = $("#topStreamState");
        const mapping = {
            sse: ["ok", "SSE 实时"],
            polling: ["warn", "轮询降级"],
            offline: ["err", "连接断开"],
            connecting: ["warn", "连接中"]
        };
        const [dotState, text] = mapping[mode] || ["warn", "连接中"];
        setDot(dot, dotState);
        if (label) label.textContent = text;
    }

    function groupFocused(group) {
        const active = document.activeElement;
        return Boolean(active && active.dataset && active.dataset.dirtyGroup === group);
    }

    function groupProtected(group) {
        return dirty.has(group) || groupFocused(group);
    }

    function setDirtyHint(group, visible) {
        const hint = $(`#${group === "mapping" ? "mappingDirtyHint" : "configDirtyHint"}`);
        if (hint) hint.classList.toggle("visible", visible);
    }

    function markDirty(group) {
        dirty.add(group);
        dirtyVersions[group] += 1;
        setDirtyHint(group, true);
    }

    function clearDirty(group, version) {
        if (version !== undefined && dirtyVersions[group] !== version) return;
        dirty.delete(group);
        setDirtyHint(group, false);
    }

    function isSliderProtected(id) {
        const active = document.activeElement;
        return activeSliders.has(id) || Boolean(active && active.id === id) || Date.now() < (sliderLockUntil[id] || 0);
    }

    function updateControlLabels() {
        const bright = $("#brightSlider");
        const cct = $("#cctSlider");
        const target = $("#targetLuxSlider");
        const confidence = $("#minConfSlider");
        if (bright && $("#brightSliderVal")) $("#brightSliderVal").textContent = `${bright.value}%`;
        if (cct && $("#cctSliderVal")) $("#cctSliderVal").textContent = `${cct.value} K`;
        if (target && $("#targetLuxVal")) $("#targetLuxVal").textContent = `${target.value} Lux`;
        if (confidence && $("#minConfVal")) $("#minConfVal").textContent = Number(confidence.value).toFixed(2);
    }

    function cctToRgb(cct) {
        const amount = Math.max(0, Math.min(1, (Number(cct) - 2700) / 3800));
        const warm = [255, 171, 82];
        const cool = [203, 226, 255];
        return warm.map((value, index) => Math.round(value + (cool[index] - value) * amount));
    }

    function applyLampGlow(power, brightness, cct) {
        const rgb = cctToRgb(cct);
        const color = `rgb(${rgb.join(", ")})`;
        document.documentElement.style.setProperty("--lamp-rgb", rgb.join(", "));
        document.documentElement.style.setProperty("--lamp-alpha", String(Math.max(0.1, Number(brightness) / 100)));
        document.documentElement.style.setProperty("--lamp-power", power ? "1" : "0");
        const diffuser = $("#lampDiffuser");
        if (diffuser) diffuser.setAttribute("fill", power ? color : "#272f40");
    }

    function syncActiveScene(lamp) {
        let matched = null;
        if (lamp.mode === "AUTO") matched = "auto_eye";
        else if (lamp.mode === "FOCUS") matched = "focus";
        else if (lamp.mode === "NIGHT") matched = "night";
        else if (lamp.mode === "MANUAL" && Number(lamp.cct) === 3800 && Number(lamp.brightness) === 68) matched = "reading";
        $$(".scene-btn[data-scene]").forEach((button) => {
            button.classList.toggle("active", button.dataset.scene === matched);
        });
    }

    function updateLampVisual(lamp) {
        if (!lamp) return;
        const previewBright = isSliderProtected("brightSlider") && $("#brightSlider")
            ? Number($("#brightSlider").value)
            : Number(lamp.brightness);
        const previewCct = isSliderProtected("cctSlider") && $("#cctSlider")
            ? Number($("#cctSlider").value)
            : Number(lamp.cct);
        applyLampGlow(Boolean(lamp.power), previewBright, previewCct);

        const visualizer = $("#lampVisualizer");
        if (visualizer) {
            visualizer.classList.toggle("is-on", Boolean(lamp.power));
            visualizer.classList.toggle("is-off", !lamp.power);
            visualizer.classList.toggle("is-alarm", Boolean(lamp.alarm_active));
        }
        if ($("#alarmBadge")) $("#alarmBadge").classList.toggle("hidden", !lamp.alarm_active);

        const button = $("#powerToggleBtn");
        if (button) {
            button.classList.toggle("on", Boolean(lamp.power));
            const label = $("#powerToggleLabel");
            if (label) label.textContent = lamp.power ? "光源已开启" : "光源已关闭";
        }

        if ($("#bigBrightVal")) $("#bigBrightVal").textContent = previewBright;
        if ($("#bigCctVal")) $("#bigCctVal").textContent = `${previewCct}K`;
        if ($("#bigLuxVal")) $("#bigLuxVal").textContent = `${lamp.current_lux} Lux`;
        if ($("#lampModeChip")) $("#lampModeChip").textContent = lamp.mode;
        if ($("#metricLux")) $("#metricLux").textContent = `${lamp.current_lux} Lux`;
        if ($("#metricLuxSub")) $("#metricLuxSub").textContent = `目标 ${lamp.target_lux} Lux · 死区 ±15`;

        if ($("#metricPwmSplit")) {
            if (!lamp.power) {
                $("#metricPwmSplit").textContent = "0% / 0%";
            } else {
                const total = 100 * Math.pow(Math.max(0, Math.min(100, Number(lamp.brightness))) / 100, 2.2);
                const coolRatio = Math.max(0, Math.min(1, (Number(lamp.cct) - 2700) / 3800));
                const cool = total * coolRatio;
                const warm = total - cool;
                $("#metricPwmSplit").textContent = `${Math.round(warm)}% / ${Math.round(cool)}%`;
            }
        }
        if ($("#metricPowerEst")) {
            const watts = lamp.power ? (lamp.brightness * 0.072).toFixed(1) : "0.0";
            $("#metricPowerEst").textContent = `估算功耗 ~${watts} W`;
        }

        const brightSlider = $("#brightSlider");
        const cctSlider = $("#cctSlider");
        const targetSlider = $("#targetLuxSlider");
        if (brightSlider && !isSliderProtected("brightSlider")) brightSlider.value = lamp.brightness;
        if (cctSlider && !isSliderProtected("cctSlider")) cctSlider.value = lamp.cct;
        if (targetSlider && !isSliderProtected("targetLuxSlider")) targetSlider.value = lamp.target_lux;

        const pidActive = lamp.mode === "AUTO" || lamp.mode === "FOCUS";
        if ($("#autoLuxToggle")) $("#autoLuxToggle").checked = pidActive;
        if ($("#targetLuxGroup")) $("#targetLuxGroup").classList.toggle("is-dimmed", !pidActive);

        const pill = $("#pidErrorPill");
        if (pill) {
            if (!lamp.power) {
                pill.textContent = "已关灯";
                pill.style.color = "#94a3b8";
            } else {
                const difference = lamp.target_lux - lamp.current_lux;
                const signed = `${difference > 0 ? "+" : ""}${difference}`;
                if (Math.abs(difference) < 15) {
                    pill.textContent = `死区稳定 · 误差 ${signed} Lux`;
                    pill.style.color = "#10b981";
                } else {
                    pill.textContent = `调节中 · 误差 ${signed} Lux`;
                    pill.style.color = "#f5a623";
                }
            }
        }

        syncActiveScene(lamp);
        updateControlLabels();
    }

    function formatGestureName(gesture) {
        return GESTURE_LABELS[gesture] || gesture || "无";
    }

    function updateVision(vision) {
        if (!vision) return;
        $$(".seg-btn[data-interaction]").forEach((button) => {
            button.classList.toggle("active", button.dataset.interaction === vision.interaction_mode);
        });
        if ($("#visionFpsBadge")) $("#visionFpsBadge").textContent = `FPS ${Number(vision.fps || 0).toFixed(1)}`;
        if ($("#gestureStatusText")) {
            $("#gestureStatusText").textContent = vision.detected_gesture
                ? `识别：${formatGestureName(vision.detected_gesture)}`
                : "等待明确手势";
        }
        if ($("#confidenceText")) $("#confidenceText").textContent = Number(vision.confidence || 0).toFixed(2);
        if ($("#metricGesture")) {
            const name = vision.last_triggered_gesture || vision.detected_gesture;
            $("#metricGesture").textContent = name ? formatGestureName(name) : "无";
        }
        if ($("#metricAction")) $("#metricAction").textContent = vision.last_action || "等待交互触发";
        setDot($("#dotGesture"), vision.detected_gesture ? "ok" : "warn");

        const hud = $("#gestureProgressHud");
        const progress = Math.max(0, Math.min(1, Number(vision.gesture_progress || 0)));
        const isSos = vision.detected_gesture === "fist_sos";
        const hudVisible = Boolean(vision.detected_gesture && (progress > 0 || simulatedGestureName));
        if (hud) {
            hud.classList.toggle("visible", hudVisible);
            hud.classList.toggle("sos", isSos);
        }
        const ring = $("#progressRingFill");
        if (ring) ring.style.strokeDashoffset = String(69.115 * (1 - progress));
        if ($("#progressGestureLabel")) {
            if (isSos) {
                const remain = Math.max(0, 1.8 * (1 - progress)).toFixed(1);
                $("#progressGestureLabel").textContent = progress >= 1 ? "SOS 报警已触发！" : `SOS 求救 · ${remain}s`;
            } else {
                $("#progressGestureLabel").textContent = vision.detected_gesture
                    ? formatGestureName(vision.detected_gesture)
                    : "手势确认中";
            }
        }
        if ($("#progressGesturePct")) $("#progressGesturePct").textContent = `${Math.round(progress * 100)}%`;

        $$(".gesture-card").forEach((card) => {
            const active = card.dataset.simGesture === vision.detected_gesture || card === simulatedGestureCard;
            card.classList.toggle("active", active);
        });

        if (vision.min_confidence !== undefined && window.SmartLampClientVision?.setMinConfidence) {
            window.SmartLampClientVision.setMinConfidence(vision.min_confidence);
        }

        if (!groupProtected("mapping")) {
            syncMappingFields(vision.mapping);
        }

        const feed = $("#videoFeed");
        const fallback = $("#visionFallback");
        const isCloudServer = Boolean(latestState && latestState.server_mode === "cloud");
        if (feed && fallback && !window.__SMARTLAMP_CLIENT_CAM__) {
            if (isCloudServer) {
                if (lastCameraReady !== false) {
                    lastCameraReady = false;
                    feed.removeAttribute("src");
                    feed.classList.add("hidden");
                    fallback.classList.remove("hidden");
                }
            } else if (vision.camera_ready !== lastCameraReady) {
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
    }

    function updateSecurity(security, lamp) {
        if (!security) return;
        const armed = Boolean(security.armed);
        const alarmActive = Boolean(lamp && lamp.alarm_active);
        const badge = $("#extArmedBadge");
        if (badge) {
            badge.textContent = armed ? "已布防" : "未布防";
            badge.style.color = armed ? "#fda4af" : "#cbd5e1";
            badge.style.borderColor = armed ? "rgba(244,63,94,0.45)" : "rgba(148,163,184,0.3)";
        }
        const alarmBadge = $("#extAlarmBadge");
        if (alarmBadge) {
            alarmBadge.textContent = alarmActive ? "报警中" : "正常待机";
            alarmBadge.style.color = alarmActive ? "#fecdd3" : "#6ee7b7";
            alarmBadge.style.background = alarmActive ? "rgba(244,63,94,0.22)" : "rgba(16,185,129,0.12)";
            alarmBadge.style.borderColor = alarmActive ? "rgba(244,63,94,0.6)" : "rgba(16,185,129,0.3)";
        }
        if ($("#notifyStatusText")) {
            const notification = security.last_notification || {};
            $("#notifyStatusText").textContent = notification.message || (notification.sent ? "已发送" : "未发送");
        }
        if ($("#armBtn")) $("#armBtn").disabled = armed;
        if ($("#disarmBtn")) $("#disarmBtn").disabled = !armed;
        if ($("#stopAlarmBtn")) $("#stopAlarmBtn").disabled = !alarmActive;
        if (security.last_snapshot_url && security.last_snapshot_url !== lastLoadedSnapshotUrl) {
            lastLoadedSnapshotUrl = security.last_snapshot_url;
            loadSnapshots();
        }
    }

    function updateLinks(links, vision, lamp) {
        if (!links || !vision || !lamp) return;
        const connected = links.active_transport !== "demo" && !links.demo_mode;
        const isCloud = links.active_transport === "cloud";
        const f407ViaEsp = Boolean(links.esp32_connected && !links.demo_mode);
        const f407Online = Boolean(links.serial_connected || f407ViaEsp);
        const camOnline = Boolean(vision.camera_ready || window.__SMARTLAMP_CLIENT_CAM__);
        setDot($("#dotMcu"), connected ? "ok" : "warn");
        setDot($("#topoF407Dot"), f407Online ? "ok" : "warn");
        setDot($("#topoEspDot"), links.esp32_connected ? "ok" : (links.esp32_url ? "err" : "warn"));
        setDot($("#topoCamDot"), camOnline ? "ok" : "warn");
        setDot($("#dotCam"), camOnline ? "ok" : "warn");
        if ($("#topMcuState")) {
            $("#topMcuState").textContent = isCloud
                ? "云端在线 · ESP32"
                : (connected ? `已连接 · ${links.active_transport}` : "仿真模式");
        }
        if ($("#topCamState")) {
            $("#topCamState").textContent = window.__SMARTLAMP_CLIENT_CAM__
                ? "本机镜头手势"
                : (vision.camera_ready ? "摄像头已连接" : "视觉待机");
        }
        if ($("#topoCamTxt")) {
            $("#topoCamTxt").textContent = window.__SMARTLAMP_CLIENT_CAM__
                ? "本机就绪"
                : (vision.camera_ready ? "就绪" : "未连接");
        }
        if ($("#topoEspTxt")) {
            $("#topoEspTxt").textContent = isCloud
                ? "云端直连"
                : (links.esp32_connected ? "已连接" : (links.esp32_url ? "连接失败" : "待拨号"));
        }
        if ($("#topoF407Txt")) {
            $("#topoF407Txt").textContent = links.serial_connected
                ? links.serial_port
                : (f407ViaEsp ? (isCloud ? "云端透传在线" : "经 ESP32 在线") : (links.demo_mode ? "仿真中" : "未连接"));
        }
        if ($("#modeBannerText")) {
            $("#modeBannerText").textContent = links.demo_mode
                ? "仿真演示"
                : (isCloud ? "云端无线实控" : `真实链路 · ${links.active_transport}`);
        }
        if ($("#metricAck")) $("#metricAck").textContent = links.mcu_last_ack || "暂无回执";
        if ($("#metricTransport")) {
            $("#metricTransport").textContent = `通道: ${links.demo_mode ? "仿真模式" : (isCloud ? "云端 TCP 透传" : links.active_transport)}`;
        }
        if ($("#dotPresence")) setDot($("#dotPresence"), lamp.presence ? "ok" : "warn");
        if ($("#presenceText")) $("#presenceText").textContent = `入座检测: ${lamp.presence ? "有人" : "离座"}`;
    }

    function renderLogs(logs) {
        const list = $("#logList");
        if (!list) return;
        const visible = logs.filter((entry) => !hiddenLogKeys.has(`${entry.time}|${entry.level}|${entry.message}`));
        if (visible.length === 0) {
            logCount = 0;
            const empty = document.createElement("div");
            empty.className = "log-empty";
            empty.textContent = "日志视图已清空，等待新事件...";
            list.replaceChildren(empty);
            return;
        }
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
        const targetW = Math.round(rect.width * ratio);
        const targetH = Math.round(rect.height * ratio);
        if (canvas.width !== targetW || canvas.height !== targetH) {
            canvas.width = targetW;
            canvas.height = targetH;
        }
        const context = canvas.getContext("2d");
        context.setTransform(ratio, 0, 0, ratio, 0, 0);

        const width = rect.width;
        const height = rect.height;
        context.clearRect(0, 0, width, height);

        const left = 34;
        const right = 30;
        const top = 10;
        const bottom = 20;
        const plotWidth = Math.max(10, width - left - right);
        const plotHeight = Math.max(10, height - top - bottom);
        const points = Array.isArray(history) ? history.slice(-60) : [];
        const targetLux = Number((lamp && lamp.target_lux) || 500);
        const maxLux = Math.max(800, ...points.map((point) => Number(point.lux || 0)), targetLux) * 1.08;

        context.font = "9px Consolas, monospace";
        context.textBaseline = "middle";
        for (let index = 0; index <= 4; index += 1) {
            const y = top + plotHeight * index / 4;
            context.strokeStyle = "rgba(148,163,184,0.12)";
            context.lineWidth = 1;
            context.beginPath();
            context.moveTo(left, y);
            context.lineTo(width - right, y);
            context.stroke();

            context.textAlign = "right";
            context.fillStyle = "#64748b";
            context.fillText(`${Math.round(maxLux * (4 - index) / 4)}`, left - 5, y);

            if (index % 2 === 0) {
                context.textAlign = "left";
                context.fillStyle = "rgba(56,189,248,0.72)";
                context.fillText(`${100 - index * 25}%`, width - right + 4, y);
            }
        }

        const yForLux = (value) => top + plotHeight * (1 - Math.max(0, Math.min(maxLux, value)) / maxLux);
        const yForPwm = (pct) => top + plotHeight * (1 - Math.max(0, Math.min(100, pct)) / 100);

        // 目标 Lux 参考线（空数据或单点数据时也保持清晰）
        const targetY = yForLux(targetLux);
        context.save();
        context.strokeStyle = "#10b981";
        context.lineWidth = 1.5;
        context.setLineDash([4, 3]);
        context.beginPath();
        context.moveTo(left, targetY);
        context.lineTo(width - right, targetY);
        context.stroke();
        context.restore();

        if (points.length === 0) {
            context.textAlign = "center";
            context.fillStyle = "#64748b";
            context.fillText("等待遥测采样...", left + plotWidth / 2, top + plotHeight / 2);
            return;
        }

        if (points.length === 1) {
            const only = points[0];
            const x = left + plotWidth / 2;
            const drawDot = (y, color) => {
                context.fillStyle = color;
                context.beginPath();
                context.arc(x, y, 3.5, 0, Math.PI * 2);
                context.fill();
            };
            drawDot(yForLux(Number(only.lux || 0)), "#f5a623");
            drawDot(yForPwm(Number(only.brightness || 0)), "#38bdf8");
            context.textAlign = "center";
            context.fillStyle = "#64748b";
            context.fillText(only.t || "", x, height - 8);
            return;
        }

        const drawLine = (values, yMapper, color) => {
            context.strokeStyle = color;
            context.lineWidth = 1.8;
            context.beginPath();
            values.forEach((value, index) => {
                const x = left + plotWidth * index / (values.length - 1);
                const y = yMapper(value);
                if (index === 0) context.moveTo(x, y);
                else context.lineTo(x, y);
            });
            context.stroke();
        };

        drawLine(points.map((point) => Number(point.lux || 0)), yForLux, "#f5a623");
        drawLine(points.map((point) => Number(point.brightness || 0)), yForPwm, "#38bdf8");

        context.fillStyle = "#64748b";
        context.textAlign = "left";
        context.fillText(points[0].t || "", left, height - 8);
        context.textAlign = "right";
        context.fillText(points[points.length - 1].t || "", width - right, height - 8);
    }

    function syncMappingFields(mapping) {
        if (!mapping) return;
        if ($("#mapOpenPalm") && mapping.open_palm) $("#mapOpenPalm").value = mapping.open_palm;
        if ($("#mapVictory") && mapping.victory) $("#mapVictory").value = mapping.victory;
    }

    function syncSecretPlaceholders(publicConfig) {
        if (!publicConfig) return;
        latestPublicConfig = publicConfig;
        const pushInput = $("#pushplusTokenInput");
        if (pushInput) {
            pushInput.placeholder = publicConfig.pushplus_token_configured
                ? "已配置密钥（留空保持不变）"
                : "未配置（留空仅本地模拟）";
        }
        const scInput = $("#serverchanKeyInput");
        if (scInput) {
            scInput.placeholder = publicConfig.serverchan_key_configured
                ? "已配置密钥（留空保持不变）"
                : "未配置（留空仅本地模拟）";
        }
    }

    function syncConfigFieldsFromState(state) {
        if (!state || groupProtected("config")) return;
        const links = state.links || {};
        const security = state.security || {};
        const vision = state.vision || {};
        if ($("#esp32UrlInput") && links.esp32_url !== undefined) $("#esp32UrlInput").value = links.esp32_url;
        if ($("#serialPortInput") && links.serial_port) $("#serialPortInput").value = links.serial_port;
        if ($("#cooldownInput") && security.alert_cooldown_seconds !== undefined) {
            $("#cooldownInput").value = security.alert_cooldown_seconds;
        }
        if ($("#notifyProviderSelect") && security.last_notification?.provider) {
            $("#notifyProviderSelect").value = security.last_notification.provider;
        }
        updateControlLabels();
    }

    function syncConfigFieldsFromPublic(publicConfig, confidence) {
        if (!publicConfig || groupProtected("config")) return;
        if ($("#esp32UrlInput") && publicConfig.esp32_url !== undefined) $("#esp32UrlInput").value = publicConfig.esp32_url;
        if ($("#serialPortInput") && publicConfig.serial_port) $("#serialPortInput").value = publicConfig.serial_port;
        if ($("#cooldownInput") && publicConfig.alert_cooldown_seconds !== undefined) {
            $("#cooldownInput").value = publicConfig.alert_cooldown_seconds;
        }
        if ($("#notifyProviderSelect") && publicConfig.notification_provider) {
            $("#notifyProviderSelect").value = publicConfig.notification_provider;
        }
        if ($("#minConfSlider") && confidence !== undefined) {
            $("#minConfSlider").value = confidence;
        }
        syncSecretPlaceholders(publicConfig);
        updateControlLabels();
    }

    function render(state) {
        if (!state) return;
        latestState = state;
        updateLampVisual(state.lamp);
        updateVision(state.vision);
        updateSecurity(state.security, state.lamp);
        updateLinks(state.links, state.vision, state.lamp);
        renderLogs(state.logs || []);
        drawChart(state.telemetry_history || [], state.lamp);
        syncConfigFieldsFromState(state);
        window.dispatchEvent(new CustomEvent("smartlamp:state", { detail: state }));
    }

    function stopPollingFallback() {
        if (fallbackTimer) {
            window.clearInterval(fallbackTimer);
            fallbackTimer = null;
        }
    }

    async function pollOnce() {
        if (pollInFlight) return;
        pollInFlight = true;
        try {
            const result = await requestJson(stateUrl);
            render(result);
            if (streamMode !== "sse") setStreamStatus("polling");
        } catch (error) {
            if (streamMode !== "sse") setStreamStatus("offline");
            console.warn("[SmartLamp] polling fallback failed", error);
        } finally {
            pollInFlight = false;
        }
    }

    function startPollingFallback() {
        if (fallbackTimer) return;
        pollOnce();
        fallbackTimer = window.setInterval(pollOnce, 1200);
    }

    function scheduleStreamReconnect() {
        if (reconnectTimer) return;
        reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            connectStream();
        }, 3000);
    }

    function closeStream() {
        if (reconnectTimer) {
            window.clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        if (eventSource) {
            eventSource.onopen = null;
            eventSource.onmessage = null;
            eventSource.onerror = null;
            eventSource.close();
            eventSource = null;
        }
    }

    function connectStream() {
        closeStream();
        if (!window.EventSource) {
            startPollingFallback();
            return;
        }
        setStreamStatus("connecting");
        eventSource = new EventSource("/api/stream");
        eventSource.onopen = () => {
            stopPollingFallback();
            setStreamStatus("sse");
        };
        eventSource.onmessage = (event) => {
            stopPollingFallback();
            setStreamStatus("sse");
            try {
                render(JSON.parse(event.data));
            } catch (error) {
                reportError(new Error("实时状态数据格式错误"));
            }
        };
        eventSource.onerror = () => {
            startPollingFallback();
            if (eventSource && eventSource.readyState === EventSource.CLOSED) {
                scheduleStreamReconnect();
            }
        };
    }

    function updateSnapshots(snapshotList) {
        const list = $("#snapshotList");
        const emptyHint = $("#snapshotEmptyHint");
        const countBadge = $("#snapshotCountBadge");
        if (!list) return;
        const items = Array.isArray(snapshotList) ? snapshotList : [];
        if (countBadge) countBadge.textContent = `${items.length} 张`;
        if (emptyHint) emptyHint.classList.toggle("hidden", items.length > 0);
        const fragment = document.createDocumentFragment();
        items.forEach((snapshot) => {
            const link = document.createElement("a");
            link.className = "snapshot-card";
            link.href = snapshot.url;
            link.target = "_blank";
            link.rel = "noopener";
            const image = document.createElement("img");
            image.className = "snapshot-thumb";
            image.src = `${snapshot.url}?t=${encodeURIComponent(snapshot.timestamp || "")}`;
            image.alt = `抓拍 ${snapshot.timestamp}`;
            image.loading = "lazy";
            const label = document.createElement("span");
            label.className = "snapshot-meta";
            label.textContent = snapshot.timestamp || snapshot.filename || "";
            link.append(image, label);
            fragment.append(link);
        });
        list.replaceChildren(fragment);
    }

    async function loadSnapshots() {
        try {
            const result = await requestJson("/api/snapshots");
            const snapshots = result.snapshots || [];
            updateSnapshots(snapshots);
            if (snapshots.length) lastLoadedSnapshotUrl = snapshots[0].url;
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
            syncSecretPlaceholders(result.config);
            syncConfigFieldsFromPublic(result.config, result.vision?.min_confidence);
            if (vision.min_confidence !== undefined && window.SmartLampClientVision?.setMinConfidence) {
            window.SmartLampClientVision.setMinConfidence(vision.min_confidence);
        }

        if (!groupProtected("mapping")) {
                syncMappingFields(result.config.mapping);
            }
        } catch (error) {
            reportError(error);
        }
    }

    async function applySceneSelection(scene) {
        if (!SCENES[scene]) return;
        if (sceneRequestInFlight) {
            pendingScene = scene;
            return;
        }
        sceneRequestInFlight = true;
        $$(".scene-btn").forEach((item) => { item.disabled = true; });
        try {
            if (scene === "auto_eye") {
                await post("/api/vision/config", { interaction_mode: "auto" });
            } else if (latestState?.vision?.interaction_mode === "auto") {
                await post("/api/vision/config", { interaction_mode: "manual" });
            }
            const result = await post("/api/lamp", SCENES[scene]);
            render(result.state);
            toast("灯光场景已切换");
        } catch (error) {
            reportError(error);
            if (latestState) syncActiveScene(latestState.lamp);
        } finally {
            sceneRequestInFlight = false;
            $$(".scene-btn").forEach((item) => { item.disabled = false; });
            if (pendingScene && pendingScene !== scene) {
                const nextScene = pendingScene;
                pendingScene = null;
                applySceneSelection(nextScene);
            } else {
                pendingScene = null;
            }
        }
    }

    function bindSliderProtection(slider) {
        const id = slider.id;
        const engage = () => activeSliders.add(id);
        const release = () => activeSliders.delete(id);
        ["pointerdown", "mousedown", "touchstart", "focus"].forEach((evt) => slider.addEventListener(evt, engage));
        ["pointerup", "mouseup", "touchend", "touchcancel", "blur"].forEach((evt) => slider.addEventListener(evt, release));
        slider.addEventListener("input", () => {
            sliderLockUntil[id] = Date.now() + 900;
            updateControlLabels();
            if (id === "brightSlider" || id === "cctSlider") {
                const power = latestState ? Boolean(latestState.lamp.power) : true;
                const bright = $("#brightSlider") ? Number($("#brightSlider").value) : 75;
                const cct = $("#cctSlider") ? Number($("#cctSlider").value) : 4200;
                applyLampGlow(power, bright, cct);
                if ($("#bigBrightVal")) $("#bigBrightVal").textContent = bright;
                if ($("#bigCctVal")) $("#bigCctVal").textContent = `${cct}K`;
            }
        });
    }

    function bindControls() {
        $$("[data-dirty-group]").forEach((field) => {
            const group = field.dataset.dirtyGroup;
            field.addEventListener("input", () => markDirty(group));
            field.addEventListener("change", () => markDirty(group));
        });

        ["brightSlider", "cctSlider", "targetLuxSlider"].forEach((id) => {
            const slider = $(`#${id}`);
            if (slider) bindSliderProtection(slider);
        });
        $("#minConfSlider")?.addEventListener("input", updateControlLabels);

        $("#brightSlider")?.addEventListener("change", async () => {
            sliderLockUntil.brightSlider = Date.now() + 1400;
            try {
                if (latestState?.vision?.interaction_mode === "auto") {
                    await post("/api/vision/config", { interaction_mode: "manual" });
                }
                const result = await post("/api/lamp", { brightness: Number($("#brightSlider").value) });
                sliderLockUntil.brightSlider = Date.now() + 200;
                render(result.state);
            } catch (error) {
                sliderLockUntil.brightSlider = 0;
                reportError(error);
            }
        });

        $("#cctSlider")?.addEventListener("change", async () => {
            sliderLockUntil.cctSlider = Date.now() + 1400;
            try {
                const result = await post("/api/lamp", { cct: Number($("#cctSlider").value) });
                sliderLockUntil.cctSlider = Date.now() + 200;
                render(result.state);
            } catch (error) {
                sliderLockUntil.cctSlider = 0;
                reportError(error);
            }
        });

        $("#targetLuxSlider")?.addEventListener("change", async () => {
            sliderLockUntil.targetLuxSlider = Date.now() + 1400;
            try {
                const result = await post("/api/lamp", { target_lux: Number($("#targetLuxSlider").value) });
                sliderLockUntil.targetLuxSlider = Date.now() + 200;
                render(result.state);
            } catch (error) {
                sliderLockUntil.targetLuxSlider = 0;
                reportError(error);
            }
        });

        $("#autoLuxToggle")?.addEventListener("change", async () => {
            const checked = $("#autoLuxToggle").checked;
            try {
                if (checked) {
                    await post("/api/vision/config", { interaction_mode: "auto" });
                } else if (latestState?.vision?.interaction_mode === "auto") {
                    await post("/api/vision/config", { interaction_mode: "manual" });
                } else {
                    await post("/api/lamp", { mode: "MANUAL" });
                }
                render(await requestJson(stateUrl));
            } catch (error) {
                reportError(error);
            }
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
                    render(await requestJson(stateUrl));
                    toast(`交互模式：${mode}`);
                } catch (error) {
                    reportError(error);
                }
            });
        });

        $$(".scene-btn[data-scene]").forEach((button) => {
            button.addEventListener("click", () => {
                const scene = button.dataset.scene;
                $$(".scene-btn").forEach((item) => item.classList.toggle("active", item === button));
                window.clearTimeout(sceneDebounceTimer);
                sceneDebounceTimer = window.setTimeout(() => applySceneSelection(scene), 180);
            });
        });

        $("#saveMappingBtn")?.addEventListener("click", async () => {
            const version = dirtyVersions.mapping;
            try {
                await post("/api/vision/config", { mapping: valuesForMapping() });
                clearDirty("mapping", version);
                toast("手势映射已保存");
                render(await requestJson(stateUrl));
            } catch (error) {
                reportError(error);
            }
        });

        $("#resetMappingBtn")?.addEventListener("click", () => {
            clearDirty("mapping");
            if (latestState?.vision?.mapping) syncMappingFields(latestState.vision.mapping);
            toast("已还原当前手势映射");
        });

        $("#saveConfigBtn")?.addEventListener("click", async () => {
            const version = dirtyVersions.config;
            const cooldown = Number($("#cooldownInput").value);
            if (!Number.isInteger(cooldown) || cooldown < 10 || cooldown > 3600) {
                toast("报警冷却时间须为 10 ~ 3600 的整数秒");
                return;
            }
            const payload = {
                esp32_url: $("#esp32UrlInput").value.trim(),
                serial_port: $("#serialPortInput").value.trim() || "AUTO",
                alert_cooldown_seconds: cooldown,
                min_confidence: Number($("#minConfSlider").value),
                notification_provider: $("#notifyProviderSelect").value
            };
            const pushToken = $("#pushplusTokenInput")?.value.trim();
            const serverKey = $("#serverchanKeyInput")?.value.trim();
            if (pushToken) payload.pushplus_token = pushToken;
            if (serverKey) payload.serverchan_key = serverKey;
            try {
                const result = await post("/api/config", payload);
                if ($("#pushplusTokenInput")) $("#pushplusTokenInput").value = "";
                if ($("#serverchanKeyInput")) $("#serverchanKeyInput").value = "";
                clearDirty("config", version);
                syncSecretPlaceholders(result.config);
                syncConfigFieldsFromPublic(result.config, result.vision?.min_confidence);
                toast("配置已安全持久化");
            } catch (error) {
                reportError(error);
            }
        });

        $("#resetConfigBtn")?.addEventListener("click", async () => {
            clearDirty("config");
            if ($("#pushplusTokenInput")) $("#pushplusTokenInput").value = "";
            if ($("#serverchanKeyInput")) $("#serverchanKeyInput").value = "";
            await loadConfig();
            toast("已放弃未保存配置修改");
        });

        $$(".tab-btn[data-tab]").forEach((button) => {
            button.addEventListener("click", () => {
                const paneId = `pane-${button.dataset.tab}`;
                $$(".tab-btn").forEach((item) => item.classList.toggle("active", item === button));
                $$(".tab-pane").forEach((pane) => pane.classList.toggle("active", pane.id === paneId));
                if (button.dataset.tab === "extension") loadSnapshots();
                drawChart(latestState?.telemetry_history || [], latestState?.lamp || {});
            });
        });

        $("#clearLogBtn")?.addEventListener("click", () => {
            (latestState?.logs || []).forEach((entry) => hiddenLogKeys.add(`${entry.time}|${entry.level}|${entry.message}`));
            renderLogs(latestState?.logs || []);
        });

        $("#snapshotBtn")?.addEventListener("click", async () => {
            try {
                const payload = {};
                if (window.SmartLampClientVision && window.SmartLampClientVision.isActive()) {
                    const b64 = window.SmartLampClientVision.captureSnapshotBase64();
                    if (b64) payload.image_base64 = b64;
                }
                const result = await post("/api/snapshot", payload);
                toast(`抓拍已保存：${result.url}`);
                await loadSnapshots();
            } catch (error) {
                reportError(error);
            }
        });

        $("#demoToggleBadge")?.addEventListener("click", async () => {
            demoDark = !demoDark;
            await simulateEvent(demoDark ? "dark" : "bright", demoDark ? "已模拟环境变暗" : "已模拟环境变亮");
        });

        $("#simDarkBtn")?.addEventListener("click", () => {
            demoDark = true;
            simulateEvent("dark", "环境光已调暗");
        });
        $("#simBrightBtn")?.addEventListener("click", () => {
            demoDark = false;
            simulateEvent("bright", "环境光已调亮");
        });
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
                render(await requestJson(stateUrl));
            } catch (error) {
                reportError(error);
            }
        });

        $("#gestureGrid")?.addEventListener("click", (event) => {
            const card = event.target.closest("[data-sim-gesture]");
            if (!card) return;
            if (simulatedGestureCard === card && simulatedGestureTimer) {
                stopGestureSimulation(true);
                toast("已松手取消手势，进度归零");
                return;
            }
            simulateGesture(card);
        });
    }

    async function simulateEvent(event, message) {
        try {
            const result = await post("/api/sim/event", { event });
            if (result.state) render(result.state);
            toast(message);
        } catch (error) {
            reportError(error);
        }
    }

    async function setSecurity(armed) {
        try {
            const result = await post("/api/security", { armed });
            if (result.state) render(result.state);
            toast(armed ? "安防已布防" : "安防已撤防");
        } catch (error) {
            reportError(error);
        }
    }

    async function setAlarm(active) {
        try {
            const result = await post("/api/alarm", { active, reason: "Web 控制台手动测试报警" });
            if (result.state) render(result.state);
            toast(result.cooldown ? "报警冷却中，未重复推送" : (active ? "报警已触发" : "报警已解除"));
        } catch (error) {
            reportError(error);
        }
    }

    function stopGestureSimulation(sendRelease = false) {
        if (simulatedGestureTimer) window.clearTimeout(simulatedGestureTimer);
        simulatedGestureTimer = null;
        const previousGesture = simulatedGestureName;
        if (simulatedGestureCard) simulatedGestureCard.classList.remove("active");
        simulatedGestureCard = null;
        simulatedGestureName = null;
        if (sendRelease && previousGesture) {
            post("/api/sim/event", { event: "gesture", gesture: previousGesture, active: false })
                .then((result) => {
                    if (result.state) render(result.state);
                })
                .catch(reportError);
        }
    }

    function simulateGesture(card) {
        stopGestureSimulation(Boolean(simulatedGestureName));
        const gesture = card.dataset.simGesture;
        const startedAt = performance.now();
        const duration = gesture === "fist_sos" ? 1900 : gesture === "thumb_up" ? 650 : gesture === "pinch_dim" ? 2200 : 600;
        let confirmedGesture = null;
        let ignoredByMode = false;
        simulatedGestureCard = card;
        simulatedGestureName = gesture;
        card.classList.add("active");
        const tick = async () => {
            if (simulatedGestureName !== gesture) return;
            const elapsed = performance.now() - startedAt;
            const reachedEnd = elapsed >= duration;
            const needsFinalHold = reachedEnd && gesture !== "pinch_dim" && !confirmedGesture;
            const active = !reachedEnd || needsFinalHold;
            const brightness = gesture === "pinch_dim"
                ? 5 + Math.round(95 * (0.5 + 0.5 * Math.sin(elapsed / 360)))
                : undefined;
            try {
                const payload = { event: "gesture", gesture, active };
                if (brightness !== undefined) payload.brightness = brightness;
                const result = await post("/api/sim/event", payload);
                if (simulatedGestureName !== gesture) return;
                if (result.triggered) confirmedGesture = result.triggered;
                if (result.ignored_by_mode) ignoredByMode = true;
                if (result.state) render(result.state);
                if (!reachedEnd) {
                    simulatedGestureTimer = window.setTimeout(tick, 100);
                } else {
                    if (needsFinalHold) {
                        const released = await post("/api/sim/event", { event: "gesture", gesture, active: false });
                        if (simulatedGestureName !== gesture) return;
                        if (released.state) render(released.state);
                    }
                    stopGestureSimulation(false);
                    if (ignoredByMode) {
                        toast("当前非视觉手势模式，请切回「视觉手势」后再执行");
                    } else {
                        toast(confirmedGesture ? `防误触手势已确认：${formatGestureName(confirmedGesture)}` : "手势演示结束");
                    }
                }
            } catch (error) {
                stopGestureSimulation(false);
                reportError(error);
            }
        };
        tick();
    }

    async function startLiveSync() {
        try {
            render(await requestJson(stateUrl));
        } catch (error) {
            if (String(error.message || "").includes("authentication required")) return;
            reportError(error);
        }
        await Promise.all([loadConfig(), loadSnapshots()]);
        connectStream();
    }

    async function initialize() {
        bindControls();
        updateControlLabels();
        const feedEl = $("#videoFeed");
        if (feedEl) {
            feedEl.addEventListener("error", () => {
                feedEl.removeAttribute("src");
                feedEl.classList.add("hidden");
                if (!window.__SMARTLAMP_CLIENT_CAM__) {
                    $("#visionFallback")?.classList.remove("hidden");
                }
                lastCameraReady = false;
            });
        }
        window.addEventListener("pagehide", closeStream);
        window.SmartLampUI = {
            render,
            requestJson,
            post,
            toast,
            startLiveSync,
            closeStream,
            redrawChart: () => {
                if (latestState) drawChart(latestState.telemetry_history || [], latestState.lamp);
            },
            getLatestState: () => latestState,
            loadSnapshots
        };
        try {
            const auth = await requestJson("/api/auth/status");
            window.dispatchEvent(new CustomEvent("smartlamp:auth-status", { detail: auth }));
            if (auth.auth_required && !auth.authenticated) {
                window.dispatchEvent(new CustomEvent("smartlamp:auth-required"));
                return;
            }
        } catch (error) {
            console.warn("[SmartLamp] auth status check failed", error);
        }
        await startLiveSync();
        if (window.ResizeObserver && $("#luxChart")) {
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
