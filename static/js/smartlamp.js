(() => {
    "use strict";

    const $ = (selector, root = document) => root.querySelector(selector);
    const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
    const stateUrl = "/api/state?v=2";
    const streamUrl = "/api/stream?v=2";
    const TELEMETRY_STALE_SEC = 5.0;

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
    const sliderLockTokens = {};
    const hiddenLogKeys = new Set();

    let latestState = null;
    let latestPublicConfig = null;
    let eventSource = null;
    let fallbackTimer = null;
    let reconnectTimer = null;
    let streamWatchdogTimer = null;
    let liveSyncRetryTimer = null;
    let pollInFlight = false;
    let streamMode = null;
    let syncEpoch = 0;
    let syncHalted = false;
    let networkOffline = false;
    let syncRevalidating = false;
    let toastTimer = null;
    let logCount = 0;

    // 设备切换与防旧响应覆盖控制（FE02 / Phase 1.1 R1 + B1/B2 操作绑定）
    let currentDeviceId = null;
    let deviceEpoch = 0;
    let activeDeviceSwitch = null; // { epoch, targetDeviceId, needsRevalidateOnFail }
    let deviceConflictLock = false;
    let controlOpSeq = 0;
    let activeSceneOpToken = 0;

    function isDeviceSwitching() {
        return Boolean(activeDeviceSwitch && activeDeviceSwitch.epoch === deviceEpoch);
    }

    // 纯本地前端手势演示（FE04：零网络请求、零硬件写入）
    let simulatedGestureTimer = null;
    let simulatedGestureCard = null;
    let simulatedGestureName = null;
    let localDemoProgress = 0;
    let localDemoActive = false;

    let sceneDebounceTimer = null;
    let sceneRequestInFlight = false;
    let pendingScene = null;
    let demoDark = false;
    let lastCameraReady = null;
    let lastLoadedSnapshotUrl = null;
    let lastControlFeedback = "";

    function toast(message) {
        const node = $("#toast");
        if (!node) return;
        node.textContent = message;
        node.classList.add("show");
        window.clearTimeout(toastTimer);
        toastTimer = window.setTimeout(() => node.classList.remove("show"), 3000);
    }

    function setControlFeedback(message, level = "info") {
        lastControlFeedback = message || "";
        const el = $("#controlFeedbackBanner");
        if (!el) return;
        el.textContent = message || "等待控制指令";
        el.dataset.level = level;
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
            if (response.status === 401) {
                stopAllSync({ notifyServer: false });
                window.dispatchEvent(new CustomEvent("smartlamp:auth-required"));
            }
            const err = new Error(`服务器返回了无法解析的响应（${response.status}）`);
            err.status = response.status;
            throw err;
        }
        if (response.status === 401) {
            stopAllSync({ notifyServer: false });
            window.dispatchEvent(new CustomEvent("smartlamp:auth-required"));
        }
        if (!response.ok || body.ok === false) {
            const err = new Error(body.error || `请求失败（${response.status}）`);
            err.status = response.status;
            err.body = body;
            throw err;
        }
        return body;
    }

    async function post(url, payload) {
        return requestJson(url, { method: "POST", body: JSON.stringify(payload) });
    }

    function isWriteContextValid(ctx) {
        return Boolean(
            ctx &&
            ctx.deviceId &&
            ctx.epoch === deviceEpoch &&
            ctx.deviceId === currentDeviceId &&
            !isDeviceSwitching() &&
            !deviceConflictLock &&
            !networkOffline &&
            !syncRevalidating &&
            !syncHalted
        );
    }

    function captureWriteContext(actionLabel = "控制操作") {
        if (syncHalted) {
            setControlFeedback(`${actionLabel}已拦截：控制台已锁定或暂停同步`, "warn");
            return null;
        }
        if (!networkOffline && navigator.onLine === false) {
            markNetworkOffline();
        }
        if (networkOffline || syncRevalidating) {
            const feedback = networkOffline
                ? `${actionLabel}已拦截：网络已断开，恢复并重新确认目标设备前禁止写入`
                : `${actionLabel}已拦截：正在重新校准目标设备，确认前禁止写入`;
            setControlFeedback(feedback, "warn");
            toast(networkOffline ? "当前网络已离线，恢复并确认目标设备前禁止写入" : "正在重新校准目标设备，请稍候再操作");
            return null;
        }
        if (deviceConflictLock) {
            setControlFeedback(`${actionLabel}已拦截：目标设备冲突恢复中，请稍候`, "warn");
            toast("设备目标正在校准恢复中，请稍候再操作");
            return null;
        }
        if (isDeviceSwitching()) {
            toast("正在切换目标设备，请稍候再操作");
            return null;
        }
        if (!currentDeviceId) {
            setControlFeedback(`${actionLabel}已拦截：尚未确认当前目标设备`, "warn");
            toast("尚未确认目标设备，已禁止设备写入");
            return null;
        }
        return {
            deviceId: currentDeviceId,
            epoch: deviceEpoch,
            opToken: ++controlOpSeq
        };
    }

    function withBoundDeviceQuery(url, deviceId, includeV2 = true) {
        const sep = url.includes("?") ? "&" : "?";
        const parts = [];
        if (includeV2 && !/[?&]v=2(?:&|$)/.test(url)) {
            parts.push("v=2");
        }
        if (deviceId) {
            parts.push(`device_id=${encodeURIComponent(deviceId)}`);
        }
        return parts.length ? `${url}${sep}${parts.join("&")}` : url;
    }

    function lockSlider(id, durationMs, token) {
        sliderLockUntil[id] = Date.now() + durationMs;
        sliderLockTokens[id] = token;
    }

    function releaseSliderLock(id, token, graceMs = 0) {
        if (sliderLockTokens[id] !== token) return;
        sliderLockUntil[id] = graceMs > 0 ? Date.now() + graceMs : 0;
        if (graceMs <= 0) {
            delete sliderLockTokens[id];
        }
    }

    async function recoverAfterConflict409(recoveryEpoch, recoverySyncEpoch, fallbackState = null, recoveredBanner = null) {
        try {
            const fresh = await requestJson(stateUrl);
            if (syncHalted || networkOffline || recoveryEpoch !== deviceEpoch || recoverySyncEpoch !== syncEpoch) return;
            if (fresh && fresh.active_device_id) {
                deviceConflictLock = false;
                syncRevalidating = false;
                const renderedEpoch = render(fresh, { expectedEpoch: recoveryEpoch });
                if (renderedEpoch === null || syncHalted || networkOffline || recoverySyncEpoch !== syncEpoch) return;
                setControlFeedback(recoveredBanner || "设备选择已变化（409），已刷新当前目标状态", "warn");
                connectStream(recoverySyncEpoch);
                return;
            }
            setControlFeedback("设备冲突恢复未获得有效目标，请重新选灯", "err");
        } catch (err) {
            if (syncHalted || recoveryEpoch !== deviceEpoch || recoverySyncEpoch !== syncEpoch) return;
            if (err?.status === 401) return;
            if (fallbackState?.active_device_id) {
                setControlFeedback("设备选择已变化（409），刷新新目标失败，请检查网络后重试", "err");
            } else {
                setControlFeedback("设备选择已变化（409），刷新当前目标失败", "err");
            }
            console.warn("[SmartLamp] 409 conflict recovery failed:", err);
        }
    }

    function handleDeviceMismatch409(body, expectedEpoch = null, customBanner = null) {
        // 丢弃已过期旧代数的迟到 409，绝不中断当前已切好的新设备连接
        if (expectedEpoch !== null && expectedEpoch !== deviceEpoch) {
            return;
        }
        deviceEpoch += 1;
        const recoveryEpoch = deviceEpoch;
        deviceConflictLock = true;
        syncRevalidating = false;
        activeDeviceSwitch = null;
        cancelPendingDeviceWork({ reason: "conflict_409" });
        closeStream();
        currentDeviceId = null;
        const recoverySyncEpoch = syncEpoch;
        const bannerText = customBanner || "设备选择已变化（409），已取消本次操作并正在刷新目标...";
        const recoveredBanner = customBanner
            ? `${customBanner}；已刷新当前目标状态`
            : "设备选择已变化（409），已刷新当前目标状态";
        setControlFeedback(bannerText, "warn");
        toast(customBanner || "设备选择已变化（409），已取消本次操作并刷新当前目标");
        recoverAfterConflict409(recoveryEpoch, recoverySyncEpoch, body?.state || null, recoveredBanner);
    }

    // 统一配置写请求（R1：/api/vision/config 与 /api/config 强制绑定 ?v=2&device_id=...，区分配置保存与部分生效）
    async function postBoundConfig(url, payload, actionName, ctx) {
        if (!isWriteContextValid(ctx)) {
            const err = new Error("当前设备状态已变化，已中止配置写入");
            err._blockedLocally = true;
            throw err;
        }
        const targetUrl = withBoundDeviceQuery(url, ctx.deviceId, true);
        try {
            return await post(targetUrl, payload);
        } catch (error) {
            if (error?.status === 409) {
                handleDeviceMismatch409(error.body, ctx.epoch);
                error._handled409 = true;
                throw error;
            }
            if (ctx.epoch !== deviceEpoch) {
                error._staleEpoch = true;
                throw error;
            }
            if (error?.body?.state) {
                render(error.body.state, { expectedEpoch: ctx.epoch });
            }
            if (error?.body?.result?.status) {
                const devFb = describeCommandFeedback(error.body, actionName);
                const partialText = `配置已保存（部分生效）：${devFb.text}，请核对最新配置与遥测`;
                setControlFeedback(partialText, devFb.level === "err" ? "err" : "warn");
                toast(partialText);
                error._feedbackHandled = true;
            }
            throw error;
        }
    }

    // 统一控制写请求（R1：强制附带当前已确认 device_id，无任何去 ID 降级重试）
    async function postControl(url, payload, actionName, ctx, options = {}) {
        if (!isWriteContextValid(ctx)) {
            const err = new Error("当前设备状态已变化，已中止控制指令");
            err._blockedLocally = true;
            throw err;
        }
        const targetUrl = withBoundDeviceQuery(url, ctx.deviceId, true);
        const body = { ...payload, device_id: ctx.deviceId };
        try {
            return await post(targetUrl, body);
        } catch (error) {
            if (error?.status === 409) {
                handleDeviceMismatch409(error.body, ctx.epoch, options.partial409Banner || null);
                error._handled409 = true;
                throw error;
            }
            if (ctx.epoch !== deviceEpoch) {
                error._staleEpoch = true;
                throw error;
            }
            if (error?.body?.state) {
                render(error.body.state, { expectedEpoch: ctx.epoch });
            }
            if (error?.body?.result?.status) {
                const fb = describeCommandFeedback(error.body, actionName);
                setControlFeedback(fb.text, fb.level);
                toast(fb.text);
                error._feedbackHandled = true;
            }
            throw error;
        }
    }

    function reportError(error) {
        console.error("[SmartLamp]", error);
        if (error?._feedbackHandled || error?._handled409 || error?._blockedLocally || error?._staleEpoch || error?.status === 409) return;
        const msg = error?.message || "操作失败";
        setControlFeedback(`失败：${msg}`, "err");
        toast(msg);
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
            connecting: ["warn", "连接中"],
            stopped: ["warn", "已暂停"]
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

    function clearSliderLocks() {
        activeSliders.clear();
        Object.keys(sliderLockUntil).forEach((k) => {
            sliderLockUntil[k] = 0;
            delete sliderLockTokens[k];
        });
    }

    function hasFiniteNumber(val) {
        return typeof val === "number" && Number.isFinite(val);
    }

    // 评估当前设备链路与遥测有效性（FE07 / C4 + F1：优先读取 state.quality，保留旧后端兜底）
    function assessTelemetryState(state) {
        const links = state?.links || {};
        const lamp = state?.lamp || {};
        const quality = state && typeof state.quality === "object" && state.quality ? state.quality : null;
        const hasTelTime = links.mcu_last_telemetry_at !== null && links.mcu_last_telemetry_at !== undefined;
        const allLampFieldsNull =
            lamp.power === null &&
            lamp.brightness === null &&
            lamp.cct === null &&
            lamp.current_lux === null &&
            lamp.mode === null;

        if (quality) {
            if (quality.source === "demo") {
                return {
                    kind: "demo",
                    label: "离线仿真",
                    dot: "warn",
                    telemetryTrusted: !allLampFieldsNull,
                    sensorValid: quality.lux_valid !== false
                };
            }
            if (quality.source === "offline") {
                return {
                    kind: "offline",
                    label: "设备离线",
                    dot: "err",
                    telemetryTrusted: false,
                    sensorValid: false
                };
            }
            if (quality.fresh === false) {
                if (!hasTelTime) {
                    return {
                        kind: "awaiting_telemetry",
                        label: "网关在线 · 等待首帧",
                        dot: "warn",
                        telemetryTrusted: false,
                        sensorValid: false
                    };
                }
                return {
                    kind: "stale",
                    label: "真机在线 · 遥测过期",
                    dot: "err",
                    telemetryTrusted: false,
                    sensorValid: false
                };
            }
            if (quality.lux_valid === false) {
                return {
                    kind: "sensor_fault",
                    label: "真机在线 · 传感器失效",
                    dot: "err",
                    telemetryTrusted: !allLampFieldsNull,
                    sensorValid: false
                };
            }
            if (allLampFieldsNull) {
                return {
                    kind: "awaiting_telemetry",
                    label: "网关在线 · 等待首帧",
                    dot: "warn",
                    telemetryTrusted: false,
                    sensorValid: false
                };
            }
            return {
                kind: "live",
                label: "真机在线 · 遥测正常",
                dot: "ok",
                telemetryTrusted: true,
                sensorValid: true
            };
        }

        const isDemo = Boolean(links.demo_mode || links.active_transport === "demo");
        if (isDemo) {
            return {
                kind: "demo",
                label: "离线仿真",
                dot: "warn",
                telemetryTrusted: !allLampFieldsNull,
                sensorValid: true
            };
        }
        if (allLampFieldsNull || !hasTelTime || links.telemetry_valid === false || lamp.telemetry_ready === false) {
            return {
                kind: "awaiting_telemetry",
                label: "网关在线 · 等待首帧",
                dot: "warn",
                telemetryTrusted: false,
                sensorValid: false
            };
        }
        const stateTs = hasFiniteNumber(state?.timestamp) ? state.timestamp : null;
        const telTs = hasFiniteNumber(Number(links.mcu_last_telemetry_at)) ? Number(links.mcu_last_telemetry_at) : null;
        const staleByAge = stateTs !== null && telTs !== null && (stateTs - telTs) > TELEMETRY_STALE_SEC;
        if (links.telemetry_stale === true || staleByAge) {
            return {
                kind: "stale",
                label: "真机在线 · 遥测过期",
                dot: "err",
                telemetryTrusted: false,
                sensorValid: false
            };
        }
        if (links.sensor_fault === true || lamp.sensor_valid === false) {
            return {
                kind: "sensor_fault",
                label: "真机在线 · 传感器失效",
                dot: "err",
                telemetryTrusted: true,
                sensorValid: false
            };
        }
        return {
            kind: "live",
            label: "真机在线 · 遥测正常",
            dot: "ok",
            telemetryTrusted: true,
            sensorValid: true
        };
    }

    // 解析后端命令回执（FE07 / C2：优先解析 result.status 五态+未发送，向下兼容旧字段）
    function describeCommandFeedback(result, actionName) {
        const resObj = result?.result || null;
        const delivery = result?.delivery || result?.command_result || null;
        const status = resObj?.status || result?.command_status || delivery?.status || null;
        if (status === "confirmed" || result?.confirmed === true) {
            return { level: "ok", text: `${actionName}已获设备确认` };
        }
        if (status === "simulated") {
            return { level: "info", text: `${actionName}已在仿真模式执行` };
        }
        if (status === "rejected" || result?.rejected === true) {
            return { level: "err", text: `${actionName}被设备拒绝：${result?.error || resObj?.error || delivery?.error || "ERR"}` };
        }
        if (status === "partial" || result?.partial === true) {
            return { level: "warn", text: `${actionName}部分命令确认，请核对最新状态` };
        }
        if (status === "unknown" || status === "timeout" || result?.timeout === true) {
            return { level: "warn", text: `${actionName}应答超时或中断，执行结果未知，请观察最新遥测` };
        }
        if (status === "not_sent") {
            return { level: "err", text: `${actionName}未发送：目标设备不可用` };
        }
        const isDemo = Boolean((result?.state || latestState)?.links?.demo_mode);
        if (isDemo) {
            return { level: "info", text: `${actionName}已在仿真模式更新` };
        }
        return { level: "warn", text: `${actionName}已提交（待设备回执确认）` };
    }

    function applyVisionConfidence(value) {
        const parsed = Number(value);
        if (!Number.isFinite(parsed)) return;
        window.__SMARTLAMP_PENDING_MIN_CONF__ = parsed;
        if (window.SmartLampClientVision?.setMinConfidence) {
            window.SmartLampClientVision.setMinConfidence(parsed);
        }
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
        const safeCct = hasFiniteNumber(cct) ? cct : 4200;
        const safeBright = hasFiniteNumber(brightness) ? brightness : 0;
        const rgb = cctToRgb(safeCct);
        const color = `rgb(${rgb.join(", ")})`;
        document.documentElement.style.setProperty("--lamp-rgb", rgb.join(", "));
        document.documentElement.style.setProperty("--lamp-alpha", String(Math.max(0.1, safeBright / 100)));
        document.documentElement.style.setProperty("--lamp-power", power ? "1" : "0");
        const diffuser = $("#lampDiffuser");
        if (diffuser) diffuser.setAttribute("fill", power ? color : "#272f40");
    }

    function syncActiveScene(lamp, telemetryTrusted) {
        let matched = null;
        if (telemetryTrusted && lamp) {
            if (lamp.mode === "AUTO") matched = "auto_eye";
            else if (lamp.mode === "FOCUS") matched = "focus";
            else if (lamp.mode === "NIGHT") matched = "night";
            else if (lamp.mode === "MANUAL" && Number(lamp.cct) === 3800 && Number(lamp.brightness) === 68) matched = "reading";
        }
        $$(".scene-btn[data-scene]").forEach((button) => {
            button.classList.toggle("active", button.dataset.scene === matched);
        });
    }

    function updateLampVisual(lamp, telState) {
        if (!lamp) return;
        const awaitingFirst = telState.kind === "awaiting_telemetry" || telState.kind === "offline";
        const rawBright = hasFiniteNumber(lamp.brightness) ? lamp.brightness : null;
        const rawCct = hasFiniteNumber(lamp.cct) ? lamp.cct : null;
        const rawLux = hasFiniteNumber(lamp.current_lux) ? lamp.current_lux : null;
        const rawTargetLux = hasFiniteNumber(lamp.target_lux) ? lamp.target_lux : null;
        const powerKnown = !awaitingFirst && typeof lamp.power === "boolean";
        const power = powerKnown ? lamp.power : false;

        const previewBright = isSliderProtected("brightSlider") && $("#brightSlider")
            ? Number($("#brightSlider").value)
            : (awaitingFirst ? null : rawBright);
        const previewCct = isSliderProtected("cctSlider") && $("#cctSlider")
            ? Number($("#cctSlider").value)
            : (awaitingFirst ? null : rawCct);

        applyLampGlow(power, previewBright ?? 0, previewCct ?? 4200);

        const visualizer = $("#lampVisualizer");
        if (visualizer) {
            visualizer.classList.toggle("is-on", power);
            visualizer.classList.toggle("is-off", !power);
            visualizer.classList.toggle("is-alarm", Boolean(lamp.alarm_active));
        }
        if ($("#alarmBadge")) $("#alarmBadge").classList.toggle("hidden", !lamp.alarm_active);

        const button = $("#powerToggleBtn");
        if (button) {
            button.classList.toggle("on", power);
            const label = $("#powerToggleLabel");
            if (label) {
                label.textContent = telState.kind === "offline"
                    ? "设备离线"
                    : (awaitingFirst
                        ? "等待首帧状态"
                        : (!powerKnown
                            ? (telState.kind === "stale" ? "遥测已过期" : "状态未知")
                            : (power ? "光源已开启" : "光源已关闭")));
            }
        }

        if ($("#bigBrightVal")) $("#bigBrightVal").textContent = previewBright === null ? "—" : String(previewBright);
        if ($("#bigCctVal")) $("#bigCctVal").textContent = previewCct === null ? "— K" : `${previewCct}K`;
        if ($("#bigLuxVal")) {
            if (awaitingFirst || !telState.sensorValid || rawLux === null) {
                $("#bigLuxVal").textContent = telState.kind === "sensor_fault" ? "传感器异常" : "— Lux";
            } else {
                $("#bigLuxVal").textContent = `${rawLux} Lux`;
            }
        }
        if ($("#lampModeChip")) {
            $("#lampModeChip").textContent = telState.kind === "offline"
                ? "离线"
                : (awaitingFirst ? "待首帧" : (telState.kind === "stale" ? "已过期" : (lamp.mode || "—")));
        }
        if ($("#metricLux")) {
            if (awaitingFirst || !telState.sensorValid || rawLux === null) {
                $("#metricLux").textContent = telState.kind === "sensor_fault" ? "传感器故障" : "—";
            } else {
                $("#metricLux").textContent = `${rawLux} Lux`;
            }
        }
        if ($("#metricLuxSub")) {
            if (telState.kind === "offline") {
                $("#metricLuxSub").textContent = "设备当前离线，暂无实测读数";
            } else if (awaitingFirst) {
                $("#metricLuxSub").textContent = "等待 MCU 首帧遥测";
            } else if (telState.kind === "stale") {
                $("#metricLuxSub").textContent = `遥测已过期 · 目标 ${rawTargetLux ?? "—"} Lux`;
            } else if (telState.kind === "sensor_fault") {
                $("#metricLuxSub").textContent = "BH1750 读数失效，PID 已暂停";
            } else {
                $("#metricLuxSub").textContent = `目标 ${rawTargetLux ?? "—"} Lux · 死区 ±15`;
            }
        }

        if ($("#metricPwmSplit")) {
            if (awaitingFirst || rawBright === null || rawCct === null) {
                $("#metricPwmSplit").textContent = "— / —";
            } else if (!power) {
                $("#metricPwmSplit").textContent = "0% / 0%";
            } else {
                const total = 100 * Math.pow(Math.max(0, Math.min(100, rawBright)) / 100, 2.2);
                const coolRatio = Math.max(0, Math.min(1, (rawCct - 2700) / 3800));
                const cool = total * coolRatio;
                const warm = total - cool;
                $("#metricPwmSplit").textContent = `${Math.round(warm)}% / ${Math.round(cool)}%`;
            }
        }
        if ($("#metricPowerEst")) {
            if (awaitingFirst || rawBright === null) {
                $("#metricPowerEst").textContent = "估算功耗 —";
            } else {
                const watts = power ? (rawBright * 0.072).toFixed(1) : "0.0";
                $("#metricPowerEst").textContent = `估算功耗 ~${watts} W`;
            }
        }

        const brightSlider = $("#brightSlider");
        const cctSlider = $("#cctSlider");
        const targetSlider = $("#targetLuxSlider");
        if (brightSlider && !isSliderProtected("brightSlider") && !awaitingFirst && rawBright !== null) {
            brightSlider.value = rawBright;
        }
        if (cctSlider && !isSliderProtected("cctSlider") && !awaitingFirst && rawCct !== null) {
            cctSlider.value = rawCct;
        }
        if (targetSlider && !isSliderProtected("targetLuxSlider") && !awaitingFirst && rawTargetLux !== null) {
            targetSlider.value = rawTargetLux;
        }

        const pidActive = !awaitingFirst && (lamp.mode === "AUTO" || lamp.mode === "FOCUS");
        if ($("#autoLuxToggle")) $("#autoLuxToggle").checked = pidActive;
        if ($("#targetLuxGroup")) $("#targetLuxGroup").classList.toggle("is-dimmed", !pidActive);

        const pill = $("#pidErrorPill");
        if (pill) {
            if (awaitingFirst) {
                pill.textContent = "等待首帧遥测";
                pill.style.color = "#f59e0b";
            } else if (telState.kind === "stale") {
                pill.textContent = "遥测已过期";
                pill.style.color = "#f43f5e";
            } else if (telState.kind === "sensor_fault") {
                pill.textContent = "照度传感器失效";
                pill.style.color = "#f43f5e";
            } else if (!power) {
                pill.textContent = "已关灯";
                pill.style.color = "#94a3b8";
            } else if (rawLux === null || rawTargetLux === null) {
                pill.textContent = "读数未知";
                pill.style.color = "#94a3b8";
            } else {
                const difference = rawTargetLux - rawLux;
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

        syncActiveScene(lamp, !awaitingFirst);
        updateControlLabels();
    }

    function formatGestureName(gesture) {
        return GESTURE_LABELS[gesture] || gesture || "无";
    }

    function renderProgressHud(gesture, progress, isLocalDemo = false) {
        const hud = $("#gestureProgressHud");
        const clamped = Math.max(0, Math.min(1, Number(progress || 0)));
        const isSos = gesture === "fist_sos";
        const hudVisible = Boolean(gesture && (clamped > 0 || isLocalDemo));
        if (hud) {
            hud.classList.toggle("visible", hudVisible);
            hud.classList.toggle("sos", isSos);
        }
        const ring = $("#progressRingFill");
        if (ring) ring.style.strokeDashoffset = String(69.115 * (1 - clamped));
        if ($("#progressGestureLabel")) {
            const prefix = isLocalDemo ? "[本地演示] " : "";
            if (isSos) {
                const remain = Math.max(0, 1.8 * (1 - clamped)).toFixed(1);
                $("#progressGestureLabel").textContent = clamped >= 1
                    ? `${prefix}SOS 触发门槛已达`
                    : `${prefix}SOS 求救 · ${remain}s`;
            } else {
                $("#progressGestureLabel").textContent = gesture
                    ? `${prefix}${formatGestureName(gesture)}`
                    : "手势确认中";
            }
        }
        if ($("#progressGesturePct")) $("#progressGesturePct").textContent = `${Math.round(clamped * 100)}%`;
    }

    function updateVision(vision) {
        if (!vision) return;
        $$(".seg-btn[data-interaction]").forEach((button) => {
            button.classList.toggle("active", button.dataset.interaction === vision.interaction_mode);
        });
        if ($("#visionFpsBadge")) {
            $("#visionFpsBadge").textContent = hasFiniteNumber(vision.fps) ? `FPS ${vision.fps.toFixed(1)}` : "FPS —";
        }
        if ($("#gestureStatusText")) {
            if (localDemoActive && simulatedGestureName) {
                $("#gestureStatusText").textContent = `本地演示：${formatGestureName(simulatedGestureName)}`;
            } else {
                $("#gestureStatusText").textContent = vision.detected_gesture
                    ? `识别：${formatGestureName(vision.detected_gesture)}`
                    : "等待明确手势";
            }
        }
        if ($("#confidenceText")) {
            $("#confidenceText").textContent = hasFiniteNumber(vision.confidence) ? vision.confidence.toFixed(2) : "—";
        }
        if ($("#metricGesture")) {
            const name = vision.last_triggered_gesture || vision.detected_gesture;
            $("#metricGesture").textContent = name ? formatGestureName(name) : "无";
        }
        if ($("#metricAction")) $("#metricAction").textContent = vision.last_action || "等待交互触发";
        setDot($("#dotGesture"), (vision.detected_gesture || localDemoActive) ? "ok" : "warn");

        if (localDemoActive && simulatedGestureName) {
            renderProgressHud(simulatedGestureName, localDemoProgress, true);
        } else {
            renderProgressHud(vision.detected_gesture, vision.gesture_progress, false);
        }

        $$(".gesture-card").forEach((card) => {
            const active = card.dataset.simGesture === vision.detected_gesture || card === simulatedGestureCard;
            card.classList.toggle("active", active);
        });

        if (vision.min_confidence !== undefined) {
            applyVisionConfidence(vision.min_confidence);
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

    function syncOfflineSimButtons(isDemoMode) {
        const simBtns = ["#simDarkBtn", "#simBrightBtn", "#simPresenceBtn", "#simPinchBtn", "#demoToggleBadge"];
        simBtns.forEach((sel) => {
            const el = $(sel);
            if (!el) return;
            el.disabled = !isDemoMode;
            el.classList.toggle("is-disabled-real", !isDemoMode);
            if (sel === "#demoToggleBadge") {
                el.title = isDemoMode
                    ? "离线仿真模式：点击模拟环境光扰动测试 PID 收敛"
                    : "真机在线模式下已禁用仿真环境事件，防止干扰真实台灯";
            }
        });
        const simHint = $("#offlineSimGuardHint");
        if (simHint) {
            simHint.textContent = isDemoMode
                ? "当前处于离线仿真模式，可使用下方事件验证 PID 与离座逻辑（0 真机写入）。"
                : "⚠️ 当前已连接真实硬件链路，为防止仿真事件误干扰真机，离线仿真按钮已自动锁定。";
        }
    }

    function updateLinks(links, vision, lamp, telState) {
        if (!links || !vision || !lamp) return;
        const isDemo = telState.kind === "demo";
        const isCloud = links.active_transport === "cloud";
        const f407ViaEsp = Boolean(links.esp32_connected && !isDemo);
        const f407HasTel = telState.kind === "live" || telState.kind === "sensor_fault";
        const f407Online = Boolean((links.serial_connected || f407ViaEsp) && f407HasTel);
        const clientCamReady = Boolean(window.SmartLampClientVision?.isReady?.());
        const camOnline = Boolean(vision.camera_ready || clientCamReady);

        setDot($("#dotMcu"), telState.dot);
        setDot($("#topoF407Dot"), f407Online ? "ok" : (telState.kind === "stale" ? "err" : "warn"));
        setDot($("#topoEspDot"), links.esp32_connected ? "ok" : (links.esp32_url ? "err" : "warn"));
        setDot($("#topoCamDot"), camOnline ? "ok" : "warn");
        setDot($("#dotCam"), camOnline ? "ok" : "warn");

        if ($("#topMcuState")) {
            $("#topMcuState").textContent = telState.label;
        }
        if ($("#topCamState")) {
            $("#topCamState").textContent = clientCamReady
                ? "本机镜头就绪"
                : (window.SmartLampClientVision?.isActive?.() ? "本机镜头异常/停帧" : (vision.camera_ready ? "摄像头已连接" : "视觉待机"));
        }
        if ($("#topoCamTxt")) {
            $("#topoCamTxt").textContent = clientCamReady
                ? "本机就绪"
                : (window.SmartLampClientVision?.isActive?.() ? "停帧/待恢复" : (vision.camera_ready ? "就绪" : "未连接"));
        }
        if ($("#topoEspTxt")) {
            $("#topoEspTxt").textContent = isCloud
                ? "云端已连"
                : (links.esp32_connected ? "已连接" : (links.esp32_url ? "连接失败" : "待拨号"));
        }
        if ($("#topoF407Txt")) {
            if (isDemo) {
                $("#topoF407Txt").textContent = "仿真中";
            } else if (telState.kind === "awaiting_telemetry") {
                $("#topoF407Txt").textContent = "等待首帧";
            } else if (telState.kind === "stale") {
                $("#topoF407Txt").textContent = "遥测过期";
            } else if (telState.kind === "sensor_fault") {
                $("#topoF407Txt").textContent = "传感器异常";
            } else {
                $("#topoF407Txt").textContent = links.serial_connected ? links.serial_port : (isCloud ? "遥测正常" : "经 ESP32 正常");
            }
        }
        if ($("#modeBannerText")) {
            $("#modeBannerText").textContent = isDemo ? "离线仿真 · 扰动测试" : telState.label;
        }
        if ($("#metricAck")) {
            $("#metricAck").textContent = links.mcu_last_ack || "暂无历史回执";
        }
        if ($("#metricTransport")) {
            $("#metricTransport").textContent = `通道: ${isDemo ? "仿真模式" : (isCloud ? "云端 TCP" : (links.active_transport || "未连接"))} · ${telState.label}`;
        }
        const presenceKnown =
            telState.kind !== "awaiting_telemetry" &&
            telState.kind !== "offline" &&
            telState.kind !== "stale" &&
            typeof lamp?.presence === "boolean";
        if ($("#dotPresence")) {
            setDot($("#dotPresence"), !presenceKnown ? "warn" : (lamp.presence ? "ok" : "warn"));
        }
        if ($("#presenceText")) {
            $("#presenceText").textContent = !presenceKnown
                ? "入座检测: —"
                : `入座检测: ${lamp.presence ? "有人" : "离座"}`;
        }
        syncOfflineSimButtons(isDemo);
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

    // 折线图：区分真实 0 与缺失值，绝不把缺失值补假 0 点（FE07）
    function drawChart(history, lamp, telState) {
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
        const rawPoints = Array.isArray(history) ? history.slice(-60) : [];
        const points = telState && telState.kind === "awaiting_telemetry" ? [] : rawPoints;
        const targetLux = hasFiniteNumber(lamp?.target_lux) ? lamp.target_lux : 500;
        const validLuxNums = points.map((p) => p?.lux).filter(hasFiniteNumber);
        const maxLux = Math.max(800, ...validLuxNums, targetLux) * 1.08;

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

        if (hasFiniteNumber(lamp?.target_lux) && (!telState || telState.kind !== "awaiting_telemetry")) {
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
        }

        if (points.length === 0) {
            context.textAlign = "center";
            context.fillStyle = "#64748b";
            const msg = telState?.kind === "awaiting_telemetry"
                ? "网关已连，等待首帧真实遥测..."
                : "等待遥测采样...";
            context.fillText(msg, left + plotWidth / 2, top + plotHeight / 2);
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
            if (hasFiniteNumber(only?.lux)) drawDot(yForLux(only.lux), "#f5a623");
            if (hasFiniteNumber(only?.brightness)) drawDot(yForPwm(only.brightness), "#38bdf8");
            context.textAlign = "center";
            context.fillStyle = "#64748b";
            context.fillText(only.t || "", x, height - 8);
            return;
        }

        const drawSegmentedLine = (values, yMapper, color) => {
            context.strokeStyle = color;
            context.lineWidth = 1.8;
            context.beginPath();
            let drawing = false;
            values.forEach((value, index) => {
                if (!hasFiniteNumber(value)) {
                    drawing = false;
                    return;
                }
                const x = left + plotWidth * index / (values.length - 1);
                const y = yMapper(value);
                if (!drawing) {
                    context.moveTo(x, y);
                    drawing = true;
                } else {
                    context.lineTo(x, y);
                }
            });
            context.stroke();
        };

        drawSegmentedLine(points.map((p) => p?.lux), yForLux, "#f5a623");
        drawSegmentedLine(points.map((p) => p?.brightness), yForPwm, "#38bdf8");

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

    function render(state, options = {}) {
        if (!state) return null;
        const { expectedEpoch = null } = options;
        if (expectedEpoch !== null && expectedEpoch !== deviceEpoch) {
            // 丢弃切灯前在途请求的迟到响应（FE02 / R1）
            return null;
        }
        if (deviceConflictLock && expectedEpoch === null) {
            // 409 恢复期间丢弃旧 SSE/轮询的迟到快照
            return null;
        }
        if (syncRevalidating && expectedEpoch === null) {
            // 网络恢复重新校准期间丢弃旧流的迟到快照
            return null;
        }
        if (isDeviceSwitching() && activeDeviceSwitch.targetDeviceId && state.active_device_id !== activeDeviceSwitch.targetDeviceId) {
            // 切换过渡期忽略旧设备的 SSE/轮询快照（FE02）
            return null;
        }
        const incomingId = state.active_device_id || null;
        const deviceChangedExternally = Boolean(currentDeviceId && incomingId && currentDeviceId !== incomingId && !isDeviceSwitching());
        if (deviceChangedExternally) {
            // 外部切换了全局活动设备时，立即清理本页未提交防抖任务、滑块锁与视觉上报源
            deviceEpoch += 1;
            cancelPendingDeviceWork({ reason: "device_changed" });
        }
        currentDeviceId = incomingId;
        latestState = state;
        const telState = assessTelemetryState(state);
        updateLampVisual(state.lamp, telState);
        updateVision(state.vision);
        updateSecurity(state.security, state.lamp);
        updateLinks(state.links, state.vision, state.lamp, telState);
        renderLogs(state.logs || []);
        drawChart(state.telemetry_history || [], state.lamp, telState);
        syncConfigFieldsFromState(state);
        window.dispatchEvent(new CustomEvent("smartlamp:state", { detail: state }));
        return deviceEpoch;
    }

    function cancelPendingDeviceWork(options = {}) {
        const { reason = "cancel" } = options;
        if (sceneDebounceTimer) {
            window.clearTimeout(sceneDebounceTimer);
            sceneDebounceTimer = null;
        }
        pendingScene = null;
        sceneRequestInFlight = false;
        activeSceneOpToken += 1;
        $$(".scene-btn").forEach((item) => { item.disabled = false; });
        clearSliderLocks();
        stopGestureSimulation();
        if (reason === "conflict_409") {
            window.SmartLampClientVision?.onDeviceConflict409?.();
        } else if (reason === "device_switch" || reason === "device_changed") {
            window.SmartLampClientVision?.onDeviceChanged?.({ sendServerReset: reason === "device_switch" });
        } else {
            window.SmartLampClientVision?.stopManualControls?.(false);
        }
    }

    function markNetworkOffline(customFeedback = null) {
        if (syncHalted) return;
        const hadSwitch = Boolean(activeDeviceSwitch);
        const wasOffline = networkOffline;
        const wasRevalidating = syncRevalidating;
        if (hadSwitch || wasRevalidating) {
            activeDeviceSwitch = null;
            deviceEpoch += 1;
        }
        networkOffline = true;
        syncRevalidating = false;
        clearLiveSyncRetryTimer();
        clearStreamWatchdog();
        stopPollingFallback();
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
        if (!wasOffline || hadSwitch) {
            cancelPendingDeviceWork({ reason: "offline" });
        }
        setStreamStatus("offline");
        if (customFeedback) {
            setControlFeedback(customFeedback, "warn");
        } else if (hadSwitch) {
            setControlFeedback("网络已断开，设备切换已中止，恢复连接并重新确认目标前禁止写入", "warn");
        }
    }

    function beginDeviceSwitch(targetDeviceId) {
        const wasOffline = networkOffline || navigator.onLine === false;
        const needsRevalidateOnFail = Boolean(wasOffline || syncRevalidating || deviceConflictLock || !currentDeviceId);
        deviceEpoch += 1;
        if (wasOffline) {
            networkOffline = true;
        }
        activeDeviceSwitch = {
            epoch: deviceEpoch,
            targetDeviceId,
            needsRevalidateOnFail
        };
        closeStream();
        if (networkOffline) {
            setStreamStatus("offline");
        }
        cancelPendingDeviceWork({ reason: "device_switch" });
        setControlFeedback(`正在切换目标设备至 ${targetDeviceId}...`, "info");
        return deviceEpoch;
    }

    function finishDeviceSwitch(epoch, nextState = null, ok = true, options = {}) {
        if (epoch !== deviceEpoch || !activeDeviceSwitch || activeDeviceSwitch.epoch !== epoch) {
            return {
                status: "stale",
                accepted: false,
                stale: true,
                reason: "stale",
                epoch: deviceEpoch,
                deviceId: currentDeviceId,
                revalidatePromise: null
            };
        }
        const switchCtx = activeDeviceSwitch;
        activeDeviceSwitch = null;
        if (syncHalted) {
            return {
                status: "halted",
                accepted: false,
                stale: false,
                reason: "halted",
                epoch: deviceEpoch,
                deviceId: currentDeviceId,
                revalidatePromise: null
            };
        }
        const currentlyOffline = networkOffline || navigator.onLine === false;
        if (currentlyOffline) {
            networkOffline = true;
            syncRevalidating = false;
            setStreamStatus("offline");
            setControlFeedback(
                ok
                    ? "网络已离线，切换结果将在恢复连接并重新确认目标后生效"
                    : "网络已离线，切换设备失败，恢复连接并重新确认目标前禁止写入",
                "err"
            );
            return {
                status: "offline",
                accepted: false,
                stale: false,
                reason: "offline",
                epoch: deviceEpoch,
                deviceId: currentDeviceId,
                revalidatePromise: null
            };
        }
        if (ok && nextState) {
            const nextTargetId = nextState.active_device_id || null;
            if (!nextTargetId || (switchCtx.targetDeviceId && nextTargetId !== switchCtx.targetDeviceId)) {
                syncRevalidating = true;
                setControlFeedback("切换目标结果不一致，正在重新校准当前目标设备...", "err");
                const revalidatePromise = startLiveSync({ allowResumeFromHalted: false });
                return {
                    status: "revalidating",
                    accepted: false,
                    stale: false,
                    reason: "target_mismatch",
                    epoch: deviceEpoch,
                    deviceId: currentDeviceId,
                    revalidatePromise
                };
            }
            deviceConflictLock = false;
            syncRevalidating = false;
            networkOffline = false;
            const committedEpoch = render(nextState, { expectedEpoch: epoch });
            if (committedEpoch === null) {
                if (syncHalted) {
                    return {
                        status: "halted",
                        accepted: false,
                        stale: false,
                        reason: "halted",
                        epoch: deviceEpoch,
                        deviceId: currentDeviceId,
                        revalidatePromise: null
                    };
                }
                if (networkOffline) {
                    return {
                        status: "offline",
                        accepted: false,
                        stale: false,
                        reason: "offline",
                        epoch: deviceEpoch,
                        deviceId: currentDeviceId,
                        revalidatePromise: null
                    };
                }
                syncRevalidating = true;
                setControlFeedback("目标状态未生效，正在重新校准当前目标设备...", "err");
                const revalidatePromise = startLiveSync({ allowResumeFromHalted: false });
                return {
                    status: "revalidating",
                    accepted: false,
                    stale: false,
                    reason: "render_rejected",
                    epoch: deviceEpoch,
                    deviceId: currentDeviceId,
                    revalidatePromise
                };
            }
            if (
                syncHalted ||
                networkOffline ||
                syncRevalidating ||
                deviceConflictLock ||
                isDeviceSwitching() ||
                committedEpoch !== deviceEpoch ||
                currentDeviceId !== nextTargetId
            ) {
                const status = syncHalted ? "halted" : (networkOffline ? "offline" : "stale");
                return {
                    status,
                    accepted: false,
                    stale: status === "stale",
                    reason: status === "stale" ? "superseded_during_commit" : status,
                    epoch: deviceEpoch,
                    deviceId: currentDeviceId,
                    revalidatePromise: null
                };
            }
            const activeEpoch = committedEpoch;
            setControlFeedback(`已切换目标设备：${nextTargetId}`, "ok");
            if (!("quality" in nextState)) {
                const targetId = nextTargetId || currentDeviceId;
                requestJson(withBoundDeviceQuery(stateUrl, targetId, true)).then((fresh) => {
                    if (activeEpoch === deviceEpoch) render(fresh, { expectedEpoch: activeEpoch });
                }).catch(() => {});
            }
            connectStream(syncEpoch);
            return {
                status: "committed",
                accepted: true,
                stale: false,
                reason: "committed",
                epoch: activeEpoch,
                deviceId: currentDeviceId,
                revalidatePromise: null
            };
        } else if (ok) {
            const revalidatePromise = startLiveSync({ allowResumeFromHalted: false });
            return {
                status: "revalidating",
                accepted: false,
                stale: false,
                reason: "revalidating",
                epoch: deviceEpoch,
                deviceId: currentDeviceId,
                revalidatePromise
            };
        } else {
            const mustRevalidate = Boolean(
                switchCtx.needsRevalidateOnFail ||
                syncRevalidating ||
                deviceConflictLock ||
                options?.revalidate ||
                !currentDeviceId
            );
            if (mustRevalidate) {
                syncRevalidating = true;
                setControlFeedback("切换设备失败，正在重新校准当前目标设备...", "err");
                const revalidatePromise = startLiveSync({ allowResumeFromHalted: false });
                return {
                    status: "failed",
                    accepted: false,
                    stale: false,
                    reason: "failed_revalidating",
                    epoch: deviceEpoch,
                    deviceId: currentDeviceId,
                    revalidatePromise
                };
            } else {
                setControlFeedback("切换设备失败，已保留原状态", "err");
                connectStream(syncEpoch);
                return {
                    status: "failed",
                    accepted: false,
                    stale: false,
                    reason: "failed_retained",
                    epoch: deviceEpoch,
                    deviceId: currentDeviceId,
                    revalidatePromise: null
                };
            }
        }
    }

    function stopPollingFallback() {
        if (fallbackTimer) {
            window.clearInterval(fallbackTimer);
            fallbackTimer = null;
        }
    }

    async function pollOnce(epoch = syncEpoch) {
        if (pollInFlight || syncHalted || networkOffline || syncRevalidating || epoch !== syncEpoch || deviceConflictLock) return;
        const pollDeviceEpoch = deviceEpoch;
        const pollTargetId = currentDeviceId;
        const targetUrl = pollTargetId ? withBoundDeviceQuery(stateUrl, pollTargetId, true) : stateUrl;
        pollInFlight = true;
        try {
            const result = await requestJson(targetUrl);
            if (syncHalted || networkOffline || syncRevalidating || epoch !== syncEpoch || pollDeviceEpoch !== deviceEpoch) return;
            render(result, { expectedEpoch: pollDeviceEpoch });
            if (streamMode !== "sse") setStreamStatus("polling");
        } catch (error) {
            if (syncHalted || networkOffline || epoch !== syncEpoch) return;
            if (error?.status === 409) {
                handleDeviceMismatch409(error.body, pollDeviceEpoch);
                return;
            }
            if (streamMode !== "sse") setStreamStatus("offline");
            console.warn("[SmartLamp] polling fallback failed", error);
        } finally {
            pollInFlight = false;
        }
    }

    function startPollingFallback(epoch = syncEpoch) {
        if (epoch !== syncEpoch || fallbackTimer) return;
        pollOnce(epoch);
        fallbackTimer = window.setInterval(() => pollOnce(epoch), 1200);
    }

    function scheduleStreamReconnect(epoch = syncEpoch) {
        if (epoch !== syncEpoch || reconnectTimer) return;
        reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            if (epoch !== syncEpoch) return;
            connectStream(epoch);
        }, 3000);
    }

    function clearStreamWatchdog() {
        if (streamWatchdogTimer) {
            window.clearTimeout(streamWatchdogTimer);
            streamWatchdogTimer = null;
        }
    }

    function armStreamWatchdog(epoch) {
        clearStreamWatchdog();
        streamWatchdogTimer = window.setTimeout(() => {
            streamWatchdogTimer = null;
            if (epoch !== syncEpoch) return;
            setStreamStatus("offline");
            if (eventSource) {
                eventSource.onopen = null;
                eventSource.onmessage = null;
                eventSource.onerror = null;
                eventSource.close();
                eventSource = null;
            }
            startPollingFallback(epoch);
            scheduleStreamReconnect(epoch);
        }, 3500);
    }

    function clearLiveSyncRetryTimer() {
        if (liveSyncRetryTimer) {
            window.clearTimeout(liveSyncRetryTimer);
            liveSyncRetryTimer = null;
        }
    }

    function scheduleLiveSyncRetry(epoch, devEpoch, delayMs = 1500) {
        if (syncHalted || networkOffline || epoch !== syncEpoch || devEpoch !== deviceEpoch) return;
        clearLiveSyncRetryTimer();
        liveSyncRetryTimer = window.setTimeout(() => {
            liveSyncRetryTimer = null;
            if (syncHalted || networkOffline || epoch !== syncEpoch || devEpoch !== deviceEpoch) return;
            startLiveSync({ allowResumeFromHalted: false });
        }, delayMs);
    }

    // FE05：closeStream 统一关闭 SSE、看门狗、重连与轮询兜底定时器
    function closeStream() {
        syncEpoch += 1;
        clearLiveSyncRetryTimer();
        clearStreamWatchdog();
        stopPollingFallback();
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
        setStreamStatus("stopped");
    }

    function stopAllSync(options = {}) {
        const { notifyServer = false, isUnloading = false } = options;
        syncHalted = true;
        networkOffline = false;
        syncRevalidating = false;
        deviceEpoch += 1;
        deviceConflictLock = false;
        closeStream();
        cancelPendingDeviceWork({ reason: "stop_all" });
        activeDeviceSwitch = null;
        const teardownPromise = window.SmartLampClientVision?.teardownAll?.({
            sendServerReset: notifyServer,
            isUnloading
        });
        currentDeviceId = null;
        window.dispatchEvent(new CustomEvent("smartlamp:sync-halted", {
            detail: { isUnloading: Boolean(isUnloading) }
        }));
        return teardownPromise;
    }

    function connectStream(epoch = syncEpoch) {
        clearLiveSyncRetryTimer();
        clearStreamWatchdog();
        stopPollingFallback();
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
        if (syncHalted || networkOffline || syncRevalidating || epoch !== syncEpoch) return;
        if (!window.EventSource) {
            startPollingFallback(epoch);
            return;
        }
        setStreamStatus("connecting");
        armStreamWatchdog(epoch);
        const sseTargetUrl = currentDeviceId
            ? `${streamUrl}&device_id=${encodeURIComponent(currentDeviceId)}`
            : streamUrl;
        eventSource = new EventSource(sseTargetUrl);
        eventSource.onopen = () => {
            if (epoch !== syncEpoch) return;
            stopPollingFallback();
            setStreamStatus("sse");
            armStreamWatchdog(epoch);
        };
        eventSource.onmessage = (event) => {
            if (epoch !== syncEpoch) return;
            stopPollingFallback();
            setStreamStatus("sse");
            armStreamWatchdog(epoch);
            try {
                render(JSON.parse(event.data));
            } catch (error) {
                reportError(new Error("实时状态数据格式错误"));
            }
        };
        eventSource.onerror = () => {
            if (epoch !== syncEpoch) return;
            clearStreamWatchdog();
            setStreamStatus("offline");
            startPollingFallback(epoch);
            if (eventSource && eventSource.readyState === EventSource.CLOSED) {
                scheduleStreamReconnect(epoch);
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

    async function loadSnapshots(epoch = syncEpoch) {
        try {
            const result = await requestJson("/api/snapshots");
            if (epoch !== syncEpoch) return false;
            const snapshots = result.snapshots || [];
            updateSnapshots(snapshots);
            if (snapshots.length) lastLoadedSnapshotUrl = snapshots[0].url;
            return true;
        } catch (error) {
            console.warn("[SmartLamp] snapshot list failed", error);
            return false;
        }
    }

    function valuesForMapping() {
        return {
            open_palm: $("#mapOpenPalm").value,
            victory: $("#mapVictory").value
        };
    }

    // FE06：修复未定义的 vision 变量，真实应用置信度并返回明确成败状态
    async function loadConfig(epoch = syncEpoch) {
        try {
            const result = await post("/api/config", {});
            if (epoch !== syncEpoch) return false;
            const minConf = result?.vision?.min_confidence;
            syncSecretPlaceholders(result.config);
            syncConfigFieldsFromPublic(result.config, minConf);
            if (minConf !== undefined) {
                applyVisionConfidence(minConf);
            }
            if (!groupProtected("mapping") && result.config?.mapping) {
                syncMappingFields(result.config.mapping);
            }
            return true;
        } catch (error) {
            reportError(error);
            return false;
        }
    }

    async function applySceneSelection(scene, ctx) {
        if (!SCENES[scene] || !isWriteContextValid(ctx)) {
            if (latestState) {
                syncActiveScene(latestState.lamp, assessTelemetryState(latestState).kind !== "awaiting_telemetry");
            }
            return;
        }
        if (sceneRequestInFlight) {
            pendingScene = { scene, ctx };
            return;
        }
        const sceneOpToken = ++activeSceneOpToken;
        sceneRequestInFlight = true;
        $$(".scene-btn").forEach((item) => { item.disabled = true; });
        let configStepSucceeded = false;
        try {
            if (scene === "auto_eye") {
                await postBoundConfig("/api/vision/config", { interaction_mode: "auto" }, "场景模式配置", ctx);
                configStepSucceeded = true;
            } else if (latestState?.vision?.interaction_mode === "auto") {
                await postBoundConfig("/api/vision/config", { interaction_mode: "manual" }, "场景模式配置", ctx);
                configStepSucceeded = true;
            }
            if (!isWriteContextValid(ctx)) {
                if (configStepSucceeded) {
                    const partialMsg = "部分生效：模式配置已保存，但目标设备已变化，已中止后续场景控制（未自动重放）";
                    setControlFeedback(partialMsg, "warn");
                    toast(partialMsg);
                }
                return;
            }
            const result = await postControl("/api/lamp", SCENES[scene], "场景切换", ctx, {
                partial409Banner: configStepSucceeded
                    ? "部分生效：模式配置已保存，但后续场景控制因设备变化（409）被中止，未自动重放"
                    : null
            });
            if (ctx.epoch !== deviceEpoch) return;
            render(result.state, { expectedEpoch: ctx.epoch });
            const fb = describeCommandFeedback(result, "场景切换");
            setControlFeedback(fb.text, fb.level);
            toast(fb.text);
        } catch (error) {
            if (error?._handled409 && configStepSucceeded) {
                const partial409 = "部分生效：模式配置已保存，但后续场景控制因设备变化（409）被中止，未自动重放";
                setControlFeedback(partial409, "warn");
                toast(partial409);
            } else if (ctx.epoch === deviceEpoch) {
                reportError(error);
                if (latestState) syncActiveScene(latestState.lamp, assessTelemetryState(latestState).kind !== "awaiting_telemetry");
            }
        } finally {
            if (sceneOpToken === activeSceneOpToken) {
                sceneRequestInFlight = false;
                $$(".scene-btn").forEach((item) => { item.disabled = false; });
                if (pendingScene && isWriteContextValid(pendingScene.ctx) && pendingScene.scene !== scene) {
                    const next = pendingScene;
                    pendingScene = null;
                    applySceneSelection(next.scene, next.ctx);
                } else {
                    pendingScene = null;
                }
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
            lockSlider(id, 900, ++controlOpSeq);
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

    function restoreAutoLuxCheckbox() {
        const toggle = $("#autoLuxToggle");
        if (!toggle || !latestState) return;
        const tel = assessTelemetryState(latestState);
        const awaitingFirst = tel.kind === "awaiting_telemetry" || tel.kind === "offline";
        toggle.checked = !awaitingFirst && (latestState.lamp?.mode === "AUTO" || latestState.lamp?.mode === "FOCUS");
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
            const ctx = captureWriteContext("亮度调节");
            if (!ctx) return;
            lockSlider("brightSlider", 1400, ctx.opToken);
            let configStepSucceeded = false;
            let succeeded = false;
            try {
                if (latestState?.vision?.interaction_mode === "auto") {
                    await postBoundConfig("/api/vision/config", { interaction_mode: "manual" }, "退出自动模式配置", ctx);
                    configStepSucceeded = true;
                }
                if (!isWriteContextValid(ctx)) {
                    if (configStepSucceeded) {
                        const partialMsg = "部分生效：已保存退出自动模式配置，但目标设备已变化，已中止亮度调节（未自动重放）";
                        setControlFeedback(partialMsg, "warn");
                        toast(partialMsg);
                    }
                    return;
                }
                const result = await postControl("/api/lamp", { brightness: Number($("#brightSlider").value) }, "亮度调节", ctx, {
                    partial409Banner: configStepSucceeded
                        ? "部分生效：已保存退出自动模式配置，但后续亮度调节因设备变化（409）被中止，未自动重放"
                        : null
                });
                if (ctx.epoch !== deviceEpoch) return;
                succeeded = true;
                releaseSliderLock("brightSlider", ctx.opToken, 200);
                render(result.state, { expectedEpoch: ctx.epoch });
                const fb = describeCommandFeedback(result, "亮度调节");
                setControlFeedback(fb.text, fb.level);
            } catch (error) {
                if (error?._handled409 && configStepSucceeded) {
                    const partial409 = "部分生效：已保存退出自动模式配置，但后续亮度调节因设备变化（409）被中止，未自动重放";
                    setControlFeedback(partial409, "warn");
                    toast(partial409);
                } else if (ctx.epoch === deviceEpoch) {
                    reportError(error);
                }
            } finally {
                if (!succeeded) {
                    releaseSliderLock("brightSlider", ctx.opToken, 0);
                }
            }
        });

        $("#cctSlider")?.addEventListener("change", async () => {
            const ctx = captureWriteContext("色温调节");
            if (!ctx) return;
            lockSlider("cctSlider", 1400, ctx.opToken);
            let succeeded = false;
            try {
                const result = await postControl("/api/lamp", { cct: Number($("#cctSlider").value) }, "色温调节", ctx);
                if (ctx.epoch !== deviceEpoch) return;
                succeeded = true;
                releaseSliderLock("cctSlider", ctx.opToken, 200);
                render(result.state, { expectedEpoch: ctx.epoch });
                const fb = describeCommandFeedback(result, "色温调节");
                setControlFeedback(fb.text, fb.level);
            } catch (error) {
                if (ctx.epoch === deviceEpoch) reportError(error);
            } finally {
                if (!succeeded) {
                    releaseSliderLock("cctSlider", ctx.opToken, 0);
                }
            }
        });

        $("#targetLuxSlider")?.addEventListener("change", async () => {
            const ctx = captureWriteContext("目标照度设定");
            if (!ctx) return;
            lockSlider("targetLuxSlider", 1400, ctx.opToken);
            let succeeded = false;
            try {
                const result = await postControl("/api/lamp", { target_lux: Number($("#targetLuxSlider").value) }, "目标照度设定", ctx);
                if (ctx.epoch !== deviceEpoch) return;
                succeeded = true;
                releaseSliderLock("targetLuxSlider", ctx.opToken, 200);
                render(result.state, { expectedEpoch: ctx.epoch });
                const fb = describeCommandFeedback(result, "目标照度设定");
                setControlFeedback(fb.text, fb.level);
            } catch (error) {
                if (ctx.epoch === deviceEpoch) reportError(error);
            } finally {
                if (!succeeded) {
                    releaseSliderLock("targetLuxSlider", ctx.opToken, 0);
                }
            }
        });

        $("#autoLuxToggle")?.addEventListener("change", async () => {
            const ctx = captureWriteContext("恒照度开关");
            if (!ctx) {
                restoreAutoLuxCheckbox();
                return;
            }
            const checked = $("#autoLuxToggle").checked;
            const actionLabel = checked ? "开启恒照度" : "切换手动模式";
            let viaConfig = false;
            try {
                let result = null;
                if (checked) {
                    viaConfig = true;
                    result = await postBoundConfig("/api/vision/config", { interaction_mode: "auto" }, actionLabel, ctx);
                } else if (latestState?.vision?.interaction_mode === "auto") {
                    viaConfig = true;
                    result = await postBoundConfig("/api/vision/config", { interaction_mode: "manual" }, actionLabel, ctx);
                } else {
                    result = await postControl("/api/lamp", { mode: "MANUAL" }, actionLabel, ctx);
                }
                if (!isWriteContextValid(ctx)) return;
                if (viaConfig) {
                    const fresh = await requestJson(withBoundDeviceQuery(stateUrl, ctx.deviceId, true));
                    if (ctx.epoch !== deviceEpoch) return;
                    render(fresh, { expectedEpoch: ctx.epoch });
                    const msg = `${actionLabel}配置已保存并提交（设备状态请以最新遥测为准）`;
                    setControlFeedback(msg, "info");
                } else {
                    if (result?.state) {
                        render(result.state, { expectedEpoch: ctx.epoch });
                    }
                    const fb = describeCommandFeedback(result, actionLabel);
                    setControlFeedback(fb.text, fb.level);
                }
            } catch (error) {
                if (error?.status === 409 && !error?._handled409) {
                    handleDeviceMismatch409(error.body, ctx.epoch);
                    return;
                }
                if (ctx.epoch === deviceEpoch) {
                    restoreAutoLuxCheckbox();
                    reportError(error);
                }
            }
        });

        $("#powerToggleBtn")?.addEventListener("click", async () => {
            if (!latestState) return;
            const ctx = captureWriteContext("电源开关");
            if (!ctx) return;
            const nextPower = !latestState.lamp.power;
            const label = nextPower ? "开灯" : "关灯";
            try {
                const result = await postControl("/api/lamp", { power: nextPower }, label, ctx);
                if (ctx.epoch !== deviceEpoch) return;
                render(result.state, { expectedEpoch: ctx.epoch });
                const fb = describeCommandFeedback(result, label);
                setControlFeedback(fb.text, fb.level);
                toast(fb.text);
            } catch (error) {
                if (ctx.epoch === deviceEpoch) reportError(error);
            }
        });

        $("#shutdownBtn")?.addEventListener("click", async () => {
            const ctx = captureWriteContext("关灯");
            if (!ctx) return;
            try {
                const result = await postControl("/api/lamp", { power: false }, "关灯", ctx);
                if (ctx.epoch !== deviceEpoch) return;
                render(result.state, { expectedEpoch: ctx.epoch });
                const fb = describeCommandFeedback(result, "关灯");
                setControlFeedback(fb.text, fb.level);
                toast(`${fb.text}（控制台服务保持运行）`);
            } catch (error) {
                if (ctx.epoch === deviceEpoch) reportError(error);
            }
        });

        $$(".seg-btn[data-interaction]").forEach((button) => {
            button.addEventListener("click", async () => {
                const ctx = captureWriteContext("切换交互模式");
                if (!ctx) return;
                const mode = button.dataset.interaction;
                try {
                    await postBoundConfig("/api/vision/config", { interaction_mode: mode }, "切换交互模式", ctx);
                    if (!isWriteContextValid(ctx)) return;
                    const fresh = await requestJson(withBoundDeviceQuery(stateUrl, ctx.deviceId, true));
                    if (ctx.epoch !== deviceEpoch) return;
                    render(fresh, { expectedEpoch: ctx.epoch });
                    const msg = `交互模式配置已保存：${mode}（设备执行状态请以最新遥测为准）`;
                    setControlFeedback(msg, "info");
                    toast(msg);
                } catch (error) {
                    if (error?.status === 409 && !error?._handled409) {
                        handleDeviceMismatch409(error.body, ctx.epoch);
                        return;
                    }
                    if (ctx.epoch === deviceEpoch) reportError(error);
                }
            });
        });

        $$(".scene-btn[data-scene]").forEach((button) => {
            button.addEventListener("click", () => {
                const ctx = captureWriteContext("场景切换");
                if (!ctx) return;
                const scene = button.dataset.scene;
                $$(".scene-btn").forEach((item) => item.classList.toggle("active", item === button));
                window.clearTimeout(sceneDebounceTimer);
                sceneDebounceTimer = window.setTimeout(() => {
                    sceneDebounceTimer = null;
                    applySceneSelection(scene, ctx);
                }, 180);
            });
        });

        $("#saveMappingBtn")?.addEventListener("click", async () => {
            const ctx = captureWriteContext("保存手势映射");
            if (!ctx) return;
            const version = dirtyVersions.mapping;
            try {
                await postBoundConfig("/api/vision/config", { mapping: valuesForMapping() }, "保存手势映射", ctx);
                if (!isWriteContextValid(ctx)) return;
                clearDirty("mapping", version);
                setControlFeedback("手势映射配置已保存（全局配置已持久化）", "info");
                toast("手势映射配置已保存");
                const fresh = await requestJson(withBoundDeviceQuery(stateUrl, ctx.deviceId, true));
                if (ctx.epoch !== deviceEpoch) return;
                render(fresh, { expectedEpoch: ctx.epoch });
            } catch (error) {
                if (error?.status === 409 && !error?._handled409) {
                    handleDeviceMismatch409(error.body, ctx.epoch);
                    return;
                }
                if (ctx.epoch === deviceEpoch) reportError(error);
            }
        });

        $("#resetMappingBtn")?.addEventListener("click", () => {
            clearDirty("mapping");
            if (latestState?.vision?.mapping) syncMappingFields(latestState.vision.mapping);
            toast("已还原当前手势映射");
        });

        $("#saveConfigBtn")?.addEventListener("click", async () => {
            const ctx = captureWriteContext("保存系统配置");
            if (!ctx) return;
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
                const result = await postBoundConfig("/api/config", payload, "保存系统配置", ctx);
                if (!isWriteContextValid(ctx)) return;
                if ($("#pushplusTokenInput")) $("#pushplusTokenInput").value = "";
                if ($("#serverchanKeyInput")) $("#serverchanKeyInput").value = "";
                clearDirty("config", version);
                const minConf = result?.vision?.min_confidence;
                syncSecretPlaceholders(result.config);
                syncConfigFieldsFromPublic(result.config, minConf);
                if (minConf !== undefined) {
                    applyVisionConfidence(minConf);
                }
                setControlFeedback("系统配置已持久化（全局配置已保存，不代表设备已确认）", "info");
                toast("配置已安全持久化并应用");
            } catch (error) {
                if (ctx.epoch === deviceEpoch) reportError(error);
            }
        });

        $("#resetConfigBtn")?.addEventListener("click", async () => {
            clearDirty("config");
            if ($("#pushplusTokenInput")) $("#pushplusTokenInput").value = "";
            if ($("#serverchanKeyInput")) $("#serverchanKeyInput").value = "";
            const ok = await loadConfig();
            if (ok) {
                toast("已放弃未保存配置修改并重新加载真实配置");
            }
        });

        $$(".tab-btn[data-tab]").forEach((button) => {
            button.addEventListener("click", () => {
                const paneId = `pane-${button.dataset.tab}`;
                $$(".tab-btn").forEach((item) => item.classList.toggle("active", item === button));
                $$(".tab-pane").forEach((pane) => pane.classList.toggle("active", pane.id === paneId));
                if (button.dataset.tab === "extension") loadSnapshots();
                if (latestState) {
                    drawChart(latestState.telemetry_history || [], latestState.lamp || {}, assessTelemetryState(latestState));
                }
            });
        });

        $("#clearLogBtn")?.addEventListener("click", () => {
            (latestState?.logs || []).forEach((entry) => hiddenLogKeys.add(`${entry.time}|${entry.level}|${entry.message}`));
            renderLogs(latestState?.logs || []);
        });

        $("#snapshotBtn")?.addEventListener("click", async () => {
            const ctx = captureWriteContext("手动抓拍");
            if (!ctx) return;
            try {
                const payload = { device_id: ctx.deviceId };
                if (window.SmartLampClientVision?.isReady?.()) {
                    const b64 = window.SmartLampClientVision.captureSnapshotBase64();
                    if (b64) payload.image_base64 = b64;
                }
                const result = await post("/api/snapshot", payload);
                if (ctx.epoch !== deviceEpoch) return;
                toast(`抓拍已保存：${result.url}`);
                await loadSnapshots();
            } catch (error) {
                if (error?.status === 409) {
                    handleDeviceMismatch409(error.body, ctx.epoch);
                    return;
                }
                if (ctx.epoch === deviceEpoch) reportError(error);
            }
        });

        // 离线仿真环境光/在席按钮：仅在 demo_mode=true 时允许发送（FE04）
        $("#demoToggleBadge")?.addEventListener("click", async () => {
            if (!latestState?.links?.demo_mode) {
                toast("当前已连接真实硬件，已禁用离线仿真扰动，防干扰真机");
                return;
            }
            demoDark = !demoDark;
            await simulateEvent(demoDark ? "dark" : "bright", demoDark ? "离线仿真：环境变暗" : "离线仿真：环境变亮");
        });

        $("#simDarkBtn")?.addEventListener("click", () => {
            demoDark = true;
            simulateEvent("dark", "离线仿真：环境光已调暗");
        });
        $("#simBrightBtn")?.addEventListener("click", () => {
            demoDark = false;
            simulateEvent("bright", "离线仿真：环境光已调亮");
        });
        $("#simPresenceBtn")?.addEventListener("click", () => simulateEvent("toggle_presence", "离线仿真：已切换人体存在状态"));
        $("#simPinchBtn")?.addEventListener("click", () => simulateEvent("pinch_demo", "离线仿真：已演示捏合调光"));
        $("#armBtn")?.addEventListener("click", () => setSecurity(true));
        $("#disarmBtn")?.addEventListener("click", () => setSecurity(false));
        $("#triggerAlarmBtn")?.addEventListener("click", () => setAlarm(true));
        $("#stopAlarmBtn")?.addEventListener("click", () => setAlarm(false));

        $("#testNotifyBtn")?.addEventListener("click", async () => {
            try {
                const result = await post("/api/notification/test", {});
                toast(result.notification?.message || result.notification?.mode || "通知测试已提交");
                render(await requestJson(stateUrl));
            } catch (error) {
                reportError(error);
            }
        });

        // FE04：手势图例卡片改为纯本地前端演示，零网络请求、零硬件写入、零报警推送
        $("#gestureGrid")?.addEventListener("click", (event) => {
            const card = event.target.closest("[data-sim-gesture]");
            if (!card) return;
            if (simulatedGestureCard === card && simulatedGestureTimer) {
                stopGestureSimulation();
                toast("已松手取消本地手势演示，进度归零（零真机写入）");
                return;
            }
            simulateGestureLocal(card);
        });
    }

    async function simulateEvent(event, message) {
        if (!latestState?.links?.demo_mode) {
            toast("真机在线模式下禁止发送离线仿真事件");
            return;
        }
        const epoch = deviceEpoch;
        try {
            const result = await post("/api/sim/event", { event });
            if (epoch !== deviceEpoch) return;
            if (result.state) render(result.state, { expectedEpoch: epoch });
            toast(message);
        } catch (error) {
            if (epoch === deviceEpoch) reportError(error);
        }
    }

    async function setSecurity(armed) {
        const label = armed ? "开启布防" : "撤防";
        const ctx = captureWriteContext(label);
        if (!ctx) return;
        try {
            const result = await postControl("/api/security", { armed }, label, ctx);
            if (ctx.epoch !== deviceEpoch) return;
            if (result.state) render(result.state, { expectedEpoch: ctx.epoch });
            const fb = describeCommandFeedback(result, label);
            setControlFeedback(fb.text, fb.level);
            toast(fb.text);
        } catch (error) {
            if (ctx.epoch === deviceEpoch) reportError(error);
        }
    }

    async function setAlarm(active) {
        const label = active ? "报警触发" : "报警解除";
        const ctx = captureWriteContext(label);
        if (!ctx) return;
        try {
            const result = await postControl("/api/alarm", { active, reason: "Web 控制台手动报警" }, label, ctx);
            if (ctx.epoch !== deviceEpoch) return;
            if (result.state) render(result.state, { expectedEpoch: ctx.epoch });
            if (result.cooldown) {
                setControlFeedback("报警冷却中，未重复推送", "warn");
                toast("报警冷却中，未重复推送");
            } else {
                const fb = describeCommandFeedback(result, label);
                setControlFeedback(fb.text, fb.level);
                toast(fb.text);
            }
        } catch (error) {
            if (ctx.epoch === deviceEpoch) reportError(error);
        }
    }

    function stopGestureSimulation() {
        if (simulatedGestureTimer) window.clearTimeout(simulatedGestureTimer);
        simulatedGestureTimer = null;
        if (simulatedGestureCard) simulatedGestureCard.classList.remove("active");
        simulatedGestureCard = null;
        simulatedGestureName = null;
        localDemoProgress = 0;
        localDemoActive = false;
        if (latestState?.vision) {
            renderProgressHud(latestState.vision.detected_gesture, latestState.vision.gesture_progress, false);
            if ($("#gestureStatusText")) {
                $("#gestureStatusText").textContent = latestState.vision.detected_gesture
                    ? `识别：${formatGestureName(latestState.vision.detected_gesture)}`
                    : "等待明确手势";
            }
        } else {
            renderProgressHud(null, 0, false);
        }
    }

    function simulateGestureLocal(card) {
        stopGestureSimulation();
        const gesture = card.dataset.simGesture;
        const startedAt = performance.now();
        const duration = gesture === "fist_sos" ? 1800 : gesture === "thumb_up" ? 500 : gesture === "pinch_dim" ? 1600 : 450;
        simulatedGestureCard = card;
        simulatedGestureName = gesture;
        localDemoActive = true;
        localDemoProgress = 0;
        card.classList.add("active");
        if ($("#gestureStatusText")) {
            $("#gestureStatusText").textContent = `本地演示：${formatGestureName(gesture)}`;
        }
        renderProgressHud(gesture, 0.05, true);

        const tick = () => {
            if (!localDemoActive || simulatedGestureName !== gesture) return;
            const elapsed = performance.now() - startedAt;
            const progress = Math.min(1, elapsed / duration);
            localDemoProgress = progress;
            renderProgressHud(gesture, progress, true);
            if (elapsed < duration) {
                simulatedGestureTimer = window.setTimeout(tick, 60);
            } else {
                const label = formatGestureName(gesture);
                stopGestureSimulation();
                toast(`纯本地演示完成：${label}（未向真机发送指令，未发真实报警）`);
            }
        };
        tick();
    }

    async function startLiveSync(options = {}) {
        const { allowResumeFromHalted = true } = options;
        if (syncHalted && !allowResumeFromHalted) return false;
        const supersededSwitch = activeDeviceSwitch;
        const needsRecoveryBanner = Boolean(
            supersededSwitch ||
            networkOffline ||
            syncRevalidating ||
            deviceConflictLock ||
            /正在切换|重新校准|网络已断开|网络已离线|已中止/.test(lastControlFeedback)
        );
        syncHalted = false;
        networkOffline = false;
        syncRevalidating = true;
        activeDeviceSwitch = null;
        closeStream();
        setStreamStatus("connecting");
        if (supersededSwitch) {
            setControlFeedback("正在重新校准当前目标设备...", "info");
        }
        const epoch = syncEpoch;
        let activeDevEpoch = ++deviceEpoch;
        try {
            const state = await requestJson(stateUrl);
            if (syncHalted || networkOffline || epoch !== syncEpoch || activeDevEpoch !== deviceEpoch) return false;
            if (!state || !state.active_device_id) {
                setStreamStatus("offline");
                setControlFeedback("目标设备重新校准未返回有效设备，将自动重试", "err");
                scheduleLiveSyncRetry(epoch, activeDevEpoch);
                return false;
            }
            deviceConflictLock = false;
            syncRevalidating = false;
            const renderedEpoch = render(state, { expectedEpoch: activeDevEpoch });
            if (renderedEpoch === null || syncHalted || networkOffline || epoch !== syncEpoch) return false;
            activeDevEpoch = renderedEpoch;
            if (needsRecoveryBanner) {
                const confirmedId = state.active_device_id;
                const banner = supersededSwitch && confirmedId === supersededSwitch.targetDeviceId
                    ? `已恢复连接并确认切换目标设备：${confirmedId}`
                    : `已恢复连接，当前目标设备：${confirmedId}`;
                setControlFeedback(banner, "ok");
            }
        } catch (error) {
            if (syncHalted || epoch !== syncEpoch || activeDevEpoch !== deviceEpoch) return false;
            if (error?.status === 401 || String(error?.message || "").includes("authentication required")) return false;
            setStreamStatus("offline");
            reportError(error);
            scheduleLiveSyncRetry(epoch, activeDevEpoch);
            return false;
        }
        if (syncHalted || networkOffline || epoch !== syncEpoch || activeDevEpoch !== deviceEpoch) return false;
        await Promise.all([loadConfig(epoch), loadSnapshots(epoch)]);
        if (syncHalted || networkOffline || epoch !== syncEpoch || activeDevEpoch !== deviceEpoch) return false;
        connectStream(epoch);
        return true;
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
        window.addEventListener("offline", () => {
            markNetworkOffline();
        });
        window.addEventListener("online", () => {
            if (syncHalted) return;
            startLiveSync({ allowResumeFromHalted: false });
        });
        window.addEventListener("blur", () => stopGestureSimulation());
        document.addEventListener("visibilitychange", () => {
            if (document.hidden) stopGestureSimulation();
        });
        window.addEventListener("pagehide", () => stopAllSync({ notifyServer: true, isUnloading: true }));
        window.SmartLampUI = {
            render,
            requestJson,
            post,
            toast,
            startLiveSync,
            closeStream,
            stopAllSync,
            markNetworkOffline,
            beginDeviceSwitch,
            finishDeviceSwitch,
            assessTelemetryState,
            redrawChart: () => {
                if (latestState) {
                    drawChart(latestState.telemetry_history || [], latestState.lamp, assessTelemetryState(latestState));
                }
            },
            getLatestState: () => latestState,
            getConfirmedDeviceId: () => currentDeviceId,
            getDeviceEpoch: () => deviceEpoch,
            isDeviceSwitching,
            isWriteAllowed: () => Boolean(currentDeviceId && !isDeviceSwitching() && !deviceConflictLock && !networkOffline && !syncRevalidating && !syncHalted),
            isConflictLocked: () => deviceConflictLock,
            isSyncHalted: () => syncHalted,
            isNetworkOffline: () => networkOffline,
            isRevalidating: () => syncRevalidating,
            handleDeviceMismatch409,
            getLastControlFeedback: () => lastControlFeedback,
            loadSnapshots,
            loadConfig
        };
        try {
            const auth = await requestJson("/api/auth/status");
            window.dispatchEvent(new CustomEvent("smartlamp:auth-status", { detail: auth }));
            if (auth.auth_required && !auth.authenticated) {
                syncHalted = true;
                window.dispatchEvent(new CustomEvent("smartlamp:auth-required"));
                return;
            }
        } catch (error) {
            console.warn("[SmartLamp] auth status check failed", error);
        }
        await startLiveSync();
        if (window.ResizeObserver && $("#luxChart")) {
            new ResizeObserver(() => {
                if (latestState) {
                    drawChart(latestState.telemetry_history || [], latestState.lamp, assessTelemetryState(latestState));
                }
            }).observe($("#luxChart"));
        } else {
            window.addEventListener("resize", () => {
                if (latestState) {
                    drawChart(latestState.telemetry_history || [], latestState.lamp, assessTelemetryState(latestState));
                }
            });
        }
    }

    initialize();
})();
