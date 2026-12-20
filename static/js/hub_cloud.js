(() => {
    "use strict";

    const $ = (sel, root = document) => root.querySelector(sel);
    const VIEW_KEY = "smartlamp_hub_active_view_v25";
    const PRESET_LABELS = {
        pcb_compact: "集成 PCB 紧凑外壳 STL",
        loose_case: "散装模块接线透视版",
        custom_glb: "自定义 3D 模型槽位"
    };

    let currentView = "hub";
    let latestState = null;
    let selectedActionDevice = null;
    let navActionSeq = 0;
    let actionModalSeq = 0;

    // 方案 A+：新增设备弹窗与共用令牌展示区的独立序号、提交锁与互斥状态机
    const DEFAULT_TOKEN_OP_TIMEOUT_MS = 15000;
    const DEFAULT_ADD_BTN_TEXT = "创建设备并生成 ESP32 令牌";
    const DEFAULT_ROTATE_BTN_TEXT = "重置 ESP32 连接令牌";
    const DEFAULT_ADD_MODAL_TITLE = "添加新的 SmartLamp 生态设备";
    const ROTATE_MODAL_TITLE = "重置 ESP32 设备连接令牌";
    const DEFAULT_TOKEN_TITLE_TEXT = "✅ 设备令牌已签发（仅本次显示明文，请立即复制烧录进 ESP32）";
    const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
    const DEVICE_TYPE_PREFIX = { smartlamp: "lamp", gps_tag: "gps" };

    let addModalSeq = 0;
    let addSubmitSeq = 0;
    let rotateTokenSeq = 0;
    // addModalState: "closed" | "form" | "submitting" | "verifying" | "token"
    let addModalState = "closed";
    let activeAddSubmit = null;
    let activeTokenDisplay = null;
    let activeRotateOp = null;
    let activeRotateVerify = null;
    let verifiedExistingBlock = false;
    let pendingAutoCreate = null;
    let lastTimeoutAttemptById = null;
    let lastFocusBeforeModal = null;

    function randomHex(byteCount) {
        const bytes = new Uint8Array(byteCount);
        const cryptoApi = (typeof window.crypto !== "undefined" && window.crypto)
            || (typeof crypto !== "undefined" && crypto)
            || null;
        if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
            cryptoApi.getRandomValues(bytes);
        } else {
            for (let i = 0; i < byteCount; i += 1) {
                bytes[i] = Math.floor(Math.random() * 256);
            }
        }
        let out = "";
        for (let i = 0; i < bytes.length; i += 1) {
            out += bytes[i].toString(16).padStart(2, "0");
        }
        return out;
    }

    function generateClientDeviceId(deviceType, knownIds) {
        const prefix = DEVICE_TYPE_PREFIX[deviceType] || "dev";
        const existing = knownIds instanceof Set ? knownIds : new Set();
        for (let attempt = 0; attempt < 32; attempt += 1) {
            const candidate = `${prefix}-${randomHex(6)}`;
            if (DEVICE_ID_RE.test(candidate) && !existing.has(candidate)) {
                return candidate;
            }
        }
        return `${prefix}-${Date.now().toString(36).slice(-6)}${randomHex(3)}`;
    }

    function warnLog(msg, err) {
        if (typeof console !== "undefined" && typeof console.warn === "function") {
            console.warn(msg, err || "");
        }
    }

    function scheduleTimer(fn, ms) {
        if (typeof window.setTimeout === "function") {
            return window.setTimeout(fn, ms);
        }
        return null;
    }

    function cancelTimer(timerId) {
        if (timerId !== null && timerId !== undefined && typeof window.clearTimeout === "function") {
            window.clearTimeout(timerId);
        }
    }

    function getTokenOpTimeoutMs() {
        const override = window.__SMARTLAMP_TOKEN_OP_TIMEOUT_MS__;
        if (typeof override === "number" && Number.isFinite(override) && override >= 50) {
            return override;
        }
        return DEFAULT_TOKEN_OP_TIMEOUT_MS;
    }

    function runPromiseWithTimeout(promise, timeoutMs, onTimerId) {
        return new Promise((resolve, reject) => {
            let done = false;
            const timerId = scheduleTimer(() => {
                if (done) return;
                done = true;
                const timeoutErr = new Error("请求响应超时");
                timeoutErr.code = "REQUEST_TIMEOUT";
                timeoutErr.isTimeout = true;
                reject(timeoutErr);
            }, timeoutMs);
            if (typeof onTimerId === "function") {
                onTimerId(timerId);
            }
            Promise.resolve(promise).then(
                (val) => {
                    if (done) return;
                    done = true;
                    cancelTimer(timerId);
                    resolve(val);
                },
                (err) => {
                    if (done) return;
                    done = true;
                    cancelTimer(timerId);
                    reject(err);
                }
            );
        });
    }

    function setModalStatus(selector, text, tone = "info") {
        const el = $(selector);
        if (!el) return;
        el.classList.remove("is-info", "is-warn", "is-error", "is-ok");
        if (!text) {
            el.textContent = "";
            el.classList.add("hidden");
            return;
        }
        el.textContent = text;
        el.classList.add(`is-${tone}`);
        el.classList.remove("hidden");
    }

    function isAddSubmitting() {
        return Boolean(activeAddSubmit && !activeAddSubmit.settled && addModalState === "submitting");
    }

    function isAddVerifying() {
        return Boolean(activeAddSubmit && !activeAddSubmit.settled && addModalState === "verifying");
    }

    function isAddOpBusy() {
        return isAddSubmitting() || isAddVerifying();
    }

    function isRotateBusy() {
        return Boolean(activeRotateOp && !activeRotateOp.settled);
    }

    function isTokenDisplayUnconfirmed() {
        return Boolean(addModalState === "token" && activeTokenDisplay && !activeTokenDisplay.confirmedSaved);
    }

    function isTokenFlowBlockingOtherModals() {
        return isAddOpBusy() || isRotateBusy() || isTokenDisplayUnconfirmed();
    }

    function isTokenFlowBlockingNavigation() {
        return isTokenFlowBlockingOtherModals();
    }

    function syncNavigationBlockUi() {
        const blocked = isTokenFlowBlockingNavigation();
        ["#nav3dLink", "#navHubBtn", "#navControlBtn"].forEach((sel) => {
            const el = $(sel);
            if (!el) return;
            el.classList?.toggle("is-nav-blocked", blocked);
            if (blocked) {
                el.setAttribute?.("aria-disabled", "true");
            } else {
                el.removeAttribute?.("aria-disabled");
            }
        });
    }

    function getTopOpenModal() {
        const order = ["#authModal", "#addDeviceModal", "#deviceActionModal"];
        for (let i = 0; i < order.length; i += 1) {
            const modal = $(order[i]);
            if (modal && !modal.classList?.contains("hidden")) {
                return modal;
            }
        }
        return null;
    }

    function isElementFocusableInModal(el, modal) {
        if (!el || el.disabled) return false;
        if (el.classList?.contains("hidden")) return false;
        if (typeof el.closest === "function") {
            const hiddenAncestor = el.closest(".hidden");
            if (hiddenAncestor && hiddenAncestor !== modal) return false;
        }
        if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) {
            return false;
        }
        return true;
    }

    function getFocusableElementsInModal(modal) {
        if (!modal || typeof modal.querySelectorAll !== "function") return [];
        const selector = 'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
        const candidates = Array.from(modal.querySelectorAll(selector));
        return candidates.filter((el) => isElementFocusableInModal(el, modal));
    }

    function focusModalSafely(modal, preferredSelector = null) {
        if (!modal) return;
        if (preferredSelector) {
            const preferred = $(preferredSelector);
            if (preferred && isElementFocusableInModal(preferred, modal) && typeof preferred.focus === "function") {
                preferred.focus();
                return;
            }
        }
        const focusables = getFocusableElementsInModal(modal);
        if (focusables.length > 0 && typeof focusables[0].focus === "function") {
            focusables[0].focus();
            return;
        }
        const card = typeof modal.querySelector === "function" ? modal.querySelector(".modal-card") : null;
        if (card && typeof card.focus === "function") {
            card.focus();
        }
    }

    function captureFocusBeforeModal() {
        if (getTopOpenModal()) return;
        const active = typeof document !== "undefined" ? document.activeElement : null;
        if (active && active !== document.body && active !== document.documentElement) {
            lastFocusBeforeModal = active;
        }
    }

    function restoreFocusAfterModalClosed() {
        if (getTopOpenModal()) return;
        const prev = lastFocusBeforeModal;
        lastFocusBeforeModal = null;
        if (prev && typeof prev.focus === "function" && !prev.disabled) {
            if (typeof document !== "undefined" && document.contains && !document.contains(prev)) return;
            try { prev.focus(); } catch (_) {}
        }
    }

    function blockNavigationWithFeedback(event, actionLabel = "离开当前页面") {
        if (!isTokenFlowBlockingNavigation()) return false;
        event?.preventDefault?.();
        event?.stopPropagation?.();
        event?.stopImmediatePropagation?.();
        const ui = api();
        if (isAddSubmitting()) {
            setModalStatus("#addDeviceStatusText", `正在创建设备并签发一次性令牌，完成前暂不可${actionLabel}，以免丢失明文配置`, "warn");
            if (!ui?.isSyncHalted?.()) ui?.toast?.(`正在创建设备，完成前暂不可${actionLabel}`);
            focusModalSafely($("#addDeviceModal"));
        } else if (isAddVerifying()) {
            setModalStatus("#addDeviceStatusText", `正在核实服务端设备状态，请稍候或先关闭当前弹窗后再${actionLabel}`, "warn");
            if (!ui?.isSyncHalted?.()) ui?.toast?.(`正在核实服务端设备状态，暂不可${actionLabel}`);
            focusModalSafely($("#addDeviceModal"), "#closeAddDeviceBtn");
        } else if (isRotateBusy()) {
            setModalStatus("#actionModalStatusText", `正在重置连接令牌，完成前暂不可${actionLabel}，以免丢失新签发的明文配置`, "warn");
            if (!ui?.isSyncHalted?.()) ui?.toast?.(`正在重置连接令牌，完成前暂不可${actionLabel}`);
            focusModalSafely($("#deviceActionModal"));
        } else if (isTokenDisplayUnconfirmed()) {
            setModalStatus("#tokenResultHint", `请先点击「一键复制」或勾选「我已保存」确认一次性配置后再${actionLabel}，离开后将无法再次查看明文令牌`, "warn");
            if (!ui?.isSyncHalted?.()) ui?.toast?.(`请先确认保存一次性配置后再${actionLabel}`);
            focusModalSafely($("#addDeviceModal"), "#confirmTokenSavedCheckbox");
        }
        return true;
    }

    function setAddFormLocked(locked, buttonText = DEFAULT_ADD_BTN_TEXT, disableClose = locked) {
        const nameInput = $("#newDeviceName");
        const typeSelect = $("#newDeviceType");
        const presetSelect = $("#newDevicePreset");
        const idInput = $("#newDeviceId");
        const submitBtn = $("#submitAddDeviceBtn");
        const closeBtn = $("#closeAddDeviceBtn");
        if (nameInput) nameInput.disabled = Boolean(locked);
        if (typeSelect) typeSelect.disabled = Boolean(locked);
        if (presetSelect) presetSelect.disabled = Boolean(locked);
        if (idInput) idInput.disabled = Boolean(locked);
        if (submitBtn) {
            submitBtn.disabled = Boolean(locked);
            submitBtn.textContent = buttonText;
        }
        if (closeBtn) closeBtn.disabled = Boolean(disableClose);
    }

    function setActionModalLocked(locked, rotateBtnText = DEFAULT_ROTATE_BTN_TEXT) {
        const rotateBtn = $("#actionRotateTokenBtn");
        const closeBtn = $("#closeActionModalBtn");
        const ctrlBtn = $("#actionEnterControlBtn");
        const view3dBtn = $("#actionEnter3dBtn");
        const renameBtn = $("#actionRenameBtn");
        const delBtn = $("#actionDeleteBtn");
        if (rotateBtn) {
            rotateBtn.disabled = Boolean(locked);
            rotateBtn.textContent = rotateBtnText;
        }
        if (closeBtn) closeBtn.disabled = Boolean(locked);
        if (ctrlBtn) ctrlBtn.disabled = Boolean(locked);
        if (view3dBtn) view3dBtn.disabled = Boolean(locked);
        if (renameBtn) renameBtn.disabled = Boolean(locked);
        if (delBtn) delBtn.disabled = Boolean(locked);
    }

    function cancelActiveAddSubmit() {
        if (activeAddSubmit) {
            cancelTimer(activeAddSubmit.timerId);
            cancelTimer(activeAddSubmit.verifyTimerId);
            activeAddSubmit.timerId = null;
            activeAddSubmit.verifyTimerId = null;
            activeAddSubmit.settled = true;
            activeAddSubmit = null;
        }
    }

    function cancelActiveRotateOp() {
        if (activeRotateOp) {
            cancelTimer(activeRotateOp.timerId);
            activeRotateOp.timerId = null;
            activeRotateOp.settled = true;
            activeRotateOp = null;
        }
    }

    function cancelActiveRotateVerify() {
        if (activeRotateVerify) {
            cancelTimer(activeRotateVerify.timerId);
            activeRotateVerify.timerId = null;
            activeRotateVerify.settled = true;
            activeRotateVerify = null;
        }
    }

    function cancelPendingNavigation() {
        navActionSeq += 1;
    }

    function snapshotDevice(device) {
        if (!device || !device.id) return null;
        return {
            id: device.id,
            name: device.name || device.id,
            model_preset: device.model_preset || "pcb_compact",
            type: device.type || "lamp"
        };
    }

    function api() {
        return window.SmartLampUI;
    }

    function hasFiniteNumber(val) {
        return typeof val === "number" && Number.isFinite(val);
    }

    function cctToRgb(cct) {
        const safeCct = hasFiniteNumber(cct) ? cct : 4200;
        const t = Math.max(0, Math.min(1, (safeCct - 2700) / 3800));
        const warm = [255, 171, 82];
        const cool = [203, 226, 255];
        return warm.map((w, i) => Math.round(w + (cool[i] - w) * t));
    }

    function switchView(view) {
        currentView = view === "control" ? "control" : "hub";
        try {
            sessionStorage.setItem(VIEW_KEY, currentView);
        } catch (_) {}
        const hubEl = $("#deviceHubView");
        const ctrlEl = $("#controlWorkspace");
        const segEl = $("#interactionSegmented");
        if (hubEl) hubEl.classList.toggle("hidden", currentView !== "hub");
        if (ctrlEl) ctrlEl.classList.toggle("hidden", currentView !== "control");
        if (segEl) segEl.classList.toggle("hidden", currentView !== "control");
        $("#navHubBtn")?.classList.toggle("active", currentView === "hub");
        $("#navControlBtn")?.classList.toggle("active", currentView === "control");
        if (currentView === "control") {
            window.setTimeout(() => api()?.redrawChart(), 60);
        }
    }

    function lampSvg(power, rgbCss, isGps) {
        if (isGps) {
            return `
                <svg viewBox="0 0 120 120" fill="none">
                    <rect x="30" y="24" width="60" height="72" rx="18" fill="#1b2232" stroke="rgba(56,189,248,0.45)" stroke-width="2"/>
                    <circle cx="60" cy="54" r="14" stroke="#38bdf8" stroke-width="2.4"/>
                    <circle cx="60" cy="54" r="5" fill="#38bdf8"/>
                    <rect x="48" y="78" width="24" height="5" rx="2.5" fill="rgba(148,163,184,0.4)"/>
                </svg>`;
        }
        return `
            <svg viewBox="0 0 160 160" fill="none">
                <rect x="32" y="132" width="88" height="12" rx="6" fill="#232a3a" stroke="rgba(255,255,255,0.18)" stroke-width="1.5"/>
                <rect x="66" y="135" width="20" height="5" rx="1.5" fill="#38bdf8" opacity="0.85"/>
                <path d="M90 126 L112 78 L68 34" stroke="#3b465c" stroke-width="6.5" stroke-linecap="round" stroke-linejoin="round"/>
                <circle cx="112" cy="78" r="5" fill="#64748b" stroke="#0f131c" stroke-width="2"/>
                <path d="M26 34 L86 34 C90 34 92 37 90 41 L84 46 L28 46 L22 41 C20 37 22 34 26 34 Z" fill="#2b3345" stroke="rgba(255,255,255,0.22)" stroke-width="1.4"/>
                <rect x="28" y="45" width="54" height="5" rx="2.5" fill="${power ? rgbCss : "#273044"}"/>
            </svg>`;
    }

    function open3dForDevice(device) {
        const preset = encodeURIComponent(device?.model_preset || "pcb_compact");
        const id = encodeURIComponent(device?.id || "lamp-main");
        window.location.href = `/3d/?device_id=${id}&preset=${preset}`;
    }

    // FE02 / B1 / B2：离线与停机直拦，并返回语义明确的结构化采纳结果；过期响应静默忽略不覆盖新反馈
    async function selectDevice(deviceId) {
        const ui = api();
        if (ui?.isSyncHalted?.()) {
            return {
                status: "halted",
                accepted: false,
                stale: false,
                reason: "halted",
                epoch: ui.getDeviceEpoch?.() ?? null,
                deviceId: ui.getConfirmedDeviceId?.() ?? null,
                result: null,
                errorMessage: "控制台已锁定或暂停同步，无法切换设备"
            };
        }
        if (ui?.isNetworkOffline?.() || navigator.onLine === false) {
            ui?.markNetworkOffline?.("网络已离线，恢复连接并重新确认目标前暂不能切换设备");
            return {
                status: "offline",
                accepted: false,
                stale: false,
                reason: "offline",
                epoch: ui.getDeviceEpoch?.() ?? null,
                deviceId: ui.getConfirmedDeviceId?.() ?? null,
                result: null,
                errorMessage: "当前网络已离线，恢复连接并重新确认目标前暂不能切换设备"
            };
        }
        const epoch = ui.beginDeviceSwitch(deviceId);
        let settled = false;
        try {
            const result = await ui.post(`/api/devices/${encodeURIComponent(deviceId)}/select`, {});
            const returnedId = result?.active_device_id || result?.state?.active_device_id || null;
            if (returnedId && returnedId !== deviceId) {
                settled = true;
                const finishRes = ui.finishDeviceSwitch(epoch, null, false, { revalidate: true });
                if (finishRes?.stale) {
                    return {
                        status: "stale",
                        accepted: false,
                        stale: true,
                        reason: finishRes.reason || "stale",
                        epoch: finishRes.epoch,
                        deviceId: finishRes.deviceId,
                        result: null,
                        errorMessage: null
                    };
                }
                const status = finishRes?.status === "halted" || finishRes?.status === "offline"
                    ? finishRes.status
                    : "failed";
                return {
                    status,
                    accepted: false,
                    stale: false,
                    reason: status === "failed" ? "target_mismatch" : finishRes.reason,
                    epoch: finishRes?.epoch ?? ui.getDeviceEpoch(),
                    deviceId: finishRes?.deviceId ?? ui.getConfirmedDeviceId(),
                    result: null,
                    errorMessage: status === "halted"
                        ? null
                        : `设备切换结果不一致（期望 ${deviceId}，实际 ${returnedId}）`
                };
            }
            settled = true;
            const finishRes = ui.finishDeviceSwitch(epoch, result.state || null, true);
            if (finishRes?.status === "committed" && finishRes.accepted) {
                return {
                    status: "committed",
                    accepted: true,
                    stale: false,
                    reason: "committed",
                    epoch: finishRes.epoch,
                    deviceId: finishRes.deviceId,
                    result,
                    errorMessage: null
                };
            }
            if (finishRes?.status === "revalidating" && finishRes.revalidatePromise) {
                const synced = await finishRes.revalidatePromise;
                const confirmedId = ui.getConfirmedDeviceId();
                const confirmedEpoch = ui.getDeviceEpoch();
                const confirmedOk = Boolean(
                    synced &&
                    confirmedId === deviceId &&
                    ui.isWriteAllowed() &&
                    !ui.isSyncHalted() &&
                    !ui.isNetworkOffline()
                );
                if (confirmedOk) {
                    return {
                        status: "committed",
                        accepted: true,
                        stale: false,
                        reason: "revalidated_committed",
                        epoch: confirmedEpoch,
                        deviceId: confirmedId,
                        result,
                        errorMessage: null
                    };
                }
                const status = ui.isSyncHalted()
                    ? "halted"
                    : (ui.isNetworkOffline() ? "offline" : "stale");
                return {
                    status,
                    accepted: false,
                    stale: status === "stale",
                    reason: status === "stale" ? "revalidation_not_adopted" : status,
                    epoch: confirmedEpoch,
                    deviceId: confirmedId,
                    result: null,
                    errorMessage: null
                };
            }
            const finalStatus = finishRes?.status || "failed";
            return {
                status: finalStatus === "committed" ? "failed" : finalStatus,
                accepted: false,
                stale: finalStatus === "stale",
                reason: finishRes?.reason || finalStatus,
                epoch: finishRes?.epoch ?? ui.getDeviceEpoch(),
                deviceId: finishRes?.deviceId ?? ui.getConfirmedDeviceId(),
                result: null,
                errorMessage: finalStatus === "offline"
                    ? "当前网络已离线，恢复连接并重新确认目标前暂不能切换设备"
                    : (finalStatus === "failed" ? "切换设备未生效" : null)
            };
        } catch (err) {
            const finishRes = settled
                ? null
                : ui.finishDeviceSwitch(epoch, null, false, {
                    revalidate: !err?.status || err.status >= 500 || err.status === 409
                });
            if (finishRes?.stale) {
                return {
                    status: "stale",
                    accepted: false,
                    stale: true,
                    reason: finishRes.reason || "stale",
                    epoch: finishRes.epoch,
                    deviceId: finishRes.deviceId,
                    result: null,
                    errorMessage: null
                };
            }
            const status = finishRes?.status === "halted" || finishRes?.status === "offline"
                ? finishRes.status
                : "failed";
            return {
                status,
                accepted: false,
                stale: false,
                reason: finishRes?.reason || "request_error",
                epoch: finishRes?.epoch ?? ui.getDeviceEpoch(),
                deviceId: finishRes?.deviceId ?? ui.getConfirmedDeviceId(),
                result: null,
                errorMessage: status === "halted" ? null : (err?.message || "切换设备失败")
            };
        }
    }

    async function runDeviceNavigation(device, action, options = {}) {
        const targetDevice = snapshotDevice(device);
        if (!targetDevice) return false;
        if (isTokenFlowBlockingOtherModals()) {
            const ui = api();
            if (!ui?.isSyncHalted?.()) {
                ui?.toast?.("当前正在签发或展示一次性设备令牌，请先完成并确认保存后再切换设备");
            }
            return false;
        }
        const { fromModal = false, modalSeq = null } = options;
        const ui = api();
        const opToken = ++navActionSeq;

        const outcome = await selectDevice(targetDevice.id);
        if (opToken !== navActionSeq) return false;
        if (isTokenFlowBlockingOtherModals()) return false;
        if (fromModal && modalSeq !== actionModalSeq) return false;
        if (outcome.stale || outcome.status === "halted") return false;
        if (!outcome.accepted || outcome.status !== "committed") {
            if (outcome.errorMessage && !ui?.isSyncHalted?.()) {
                ui.toast(outcome.errorMessage || (action === "3d" ? "打开 3D 拆解失败" : "切换设备失败"));
            }
            return false;
        }
        const stillAuthoritative = Boolean(
            outcome.deviceId === targetDevice.id &&
            ui.getConfirmedDeviceId() === targetDevice.id &&
            ui.getDeviceEpoch() === outcome.epoch &&
            ui.isWriteAllowed() &&
            !ui.isSyncHalted() &&
            !ui.isNetworkOffline()
        );
        if (!stillAuthoritative) return false;

        if (action === "3d") {
            if (targetDevice.type === "gps_tag") return false;
            if (fromModal) closeActionModal(modalSeq, { force: true });
            open3dForDevice(targetDevice);
            return true;
        }
        if (fromModal) closeActionModal(modalSeq, { force: true });
        switchView("control");
        return true;
    }

    function clearSensitiveUi() {
        // 登出 / 401 / 停机清理优先级最高，无条件中止在途计时器并清空全部敏感明文与锁
        cancelPendingNavigation();
        cancelActiveAddSubmit();
        cancelActiveRotateOp();
        cancelActiveRotateVerify();
        actionModalSeq += 1;
        addModalSeq += 1;
        addSubmitSeq += 1;
        rotateTokenSeq += 1;
        addModalState = "closed";
        activeTokenDisplay = null;
        verifiedExistingBlock = false;
        pendingAutoCreate = null;
        lastTimeoutAttemptById = null;
        selectedActionDevice = null;
        lastFocusBeforeModal = null;

        const snippetPre = $("#esp32SnippetPre");
        if (snippetPre) snippetPre.textContent = "";
        const modalTitle = $("#addDeviceTitle");
        if (modalTitle) modalTitle.textContent = DEFAULT_ADD_MODAL_TITLE;
        const tokenTitle = $("#tokenResultTitle");
        if (tokenTitle) tokenTitle.textContent = DEFAULT_TOKEN_TITLE_TEXT;
        const tokenMeta = $("#tokenResultMeta");
        if (tokenMeta) {
            tokenMeta.textContent = "";
            tokenMeta.classList.add("hidden");
        }
        const confirmBox = $("#confirmTokenSavedCheckbox");
        if (confirmBox) confirmBox.checked = false;
        setModalStatus("#tokenResultHint", "");
        setModalStatus("#addDeviceStatusText", "");
        setModalStatus("#actionModalStatusText", "");
        setAddFormLocked(false, DEFAULT_ADD_BTN_TEXT, false);
        setActionModalLocked(false, DEFAULT_ROTATE_BTN_TEXT);
        $("#tokenResultBox")?.classList.add("hidden");
        $("#addDeviceForm")?.classList.remove("hidden");
        $("#addDeviceModal")?.classList.add("hidden");
        $("#deviceActionModal")?.classList.add("hidden");
        syncNavigationBlockUi();
    }

    function openActionModal(device) {
        const snap = snapshotDevice(device);
        if (!snap) return false;
        cancelPendingNavigation();
        const ui = api();
        if (ui?.isSyncHalted?.()) return false;
        if (isAddOpBusy()) {
            setModalStatus("#addDeviceStatusText", "正在创建设备，完成前请勿切换到其他设备操作弹窗", "warn");
            ui?.toast?.("正在创建设备，请等待当前请求完成后再操作");
            return false;
        }
        if (isTokenDisplayUnconfirmed()) {
            setModalStatus("#tokenResultHint", "请先复制或勾选确认已保存当前一次性 ESP32 配置，再切换到其他设备操作", "warn");
            ui?.toast?.("请先确认保存当前一次性设备配置后再操作其他设备");
            return false;
        }
        if (isRotateBusy()) {
            setModalStatus("#actionModalStatusText", "正在重置当前设备连接令牌，请等待结果返回后再切换设备", "warn");
            ui?.toast?.("正在重置设备连接令牌，请等待当前请求完成");
            return false;
        }
        captureFocusBeforeModal();
        if (addModalState !== "closed") {
            closeAddDeviceModal(null, { force: true, skipNavCancel: true });
        }
        cancelActiveRotateVerify();
        actionModalSeq += 1;
        selectedActionDevice = snap;
        setActionModalLocked(false, DEFAULT_ROTATE_BTN_TEXT);
        setModalStatus("#actionModalStatusText", "");
        $("#deviceActionTitle").textContent = snap.name;
        $("#actionDeviceMeta").textContent = `${snap.type === "gps_tag" ? "GPS TAG" : "SMARTLAMP"} · ${snap.id} · ${device.online ? "在线" : "离线/仿真"}`;
        $("#actionEnter3dBtn").classList.toggle("hidden", snap.type === "gps_tag");
        $("#deviceActionModal")?.classList.remove("hidden");
        syncNavigationBlockUi();
        focusModalSafely($("#deviceActionModal"), "#actionEnterControlBtn");
        return true;
    }

    function closeActionModal(expectedModalSeq = null, options = {}) {
        const { force = false, skipNavCancel = false } = options;
        if (expectedModalSeq !== null && expectedModalSeq !== actionModalSeq) {
            return false;
        }
        if (!force && isRotateBusy()) {
            setModalStatus("#actionModalStatusText", "正在重置连接令牌，完成前暂不可关闭，以免丢失新签发的明文配置", "warn");
            api()?.toast?.("正在重置连接令牌，完成前暂不可关闭");
            return false;
        }
        cancelActiveRotateOp();
        cancelActiveRotateVerify();
        rotateTokenSeq += 1;
        if (!skipNavCancel) {
            cancelPendingNavigation();
        }
        actionModalSeq += 1;
        selectedActionDevice = null;
        setActionModalLocked(false, DEFAULT_ROTATE_BTN_TEXT);
        setModalStatus("#actionModalStatusText", "");
        $("#deviceActionModal")?.classList.add("hidden");
        syncNavigationBlockUi();
        restoreFocusAfterModalClosed();
        return true;
    }

    function showTokenResult(snippet, meta = {}) {
        const device = meta.device || null;
        const kind = meta.kind === "rotate" ? "rotate" : "create";
        const deviceName = device?.name || meta.deviceName || "未知设备";
        const deviceId = device?.id || meta.deviceId || "—";
        const modalSeq = typeof meta.modalSeq === "number" ? meta.modalSeq : addModalSeq;

        addModalState = "token";
        verifiedExistingBlock = false;
        pendingAutoCreate = null;
        lastTimeoutAttemptById = null;
        activeTokenDisplay = {
            modalSeq,
            kind,
            deviceId,
            deviceName,
            confirmedSaved: false
        };

        const modalTitle = $("#addDeviceTitle");
        if (modalTitle) {
            modalTitle.textContent = kind === "rotate" ? ROTATE_MODAL_TITLE : DEFAULT_ADD_MODAL_TITLE;
        }
        const titleEl = $("#tokenResultTitle");
        if (titleEl) {
            titleEl.textContent = kind === "rotate"
                ? "✅ 连接令牌已重置（仅本次显示明文，请立即复制烧录进 ESP32）"
                : DEFAULT_TOKEN_TITLE_TEXT;
        }
        const metaEl = $("#tokenResultMeta");
        if (metaEl) {
            metaEl.textContent = `归属设备：${deviceName}（ID: ${deviceId}） · ${kind === "rotate" ? "重置连接令牌" : "新增设备签发"}`;
            metaEl.classList.remove("hidden");
        }
        const confirmBox = $("#confirmTokenSavedCheckbox");
        if (confirmBox) confirmBox.checked = false;
        setModalStatus("#tokenResultHint", "关闭前请点击「一键复制」或勾选上方确认框，避免丢失唯一一次明文配置。", "info");

        const closeBtn = $("#closeAddDeviceBtn");
        if (closeBtn) closeBtn.disabled = false;
        $("#addDeviceForm")?.classList.add("hidden");
        $("#tokenResultBox")?.classList.remove("hidden");
        $("#esp32SnippetPre").textContent = snippet;
        $("#addDeviceModal")?.classList.remove("hidden");
        syncNavigationBlockUi();
        focusModalSafely($("#addDeviceModal"), "#confirmTokenSavedCheckbox");
    }

    function openAddDeviceModal() {
        // 顶栏与卡片双入口打开均立即取消任何在途旧导航
        cancelPendingNavigation();
        const ui = api();
        if (ui?.isSyncHalted?.()) return false;
        if (isAddSubmitting()) {
            setModalStatus("#addDeviceStatusText", "正在创建设备，请等待当前请求完成后再重新操作", "warn");
            ui?.toast?.("正在创建设备，请等待当前请求完成");
            return false;
        }
        if (isAddVerifying()) {
            setModalStatus("#addDeviceStatusText", "正在核实服务端设备状态，请稍候或先关闭当前窗口", "warn");
            ui?.toast?.("正在核实服务端设备状态，请稍候");
            return false;
        }
        if (isTokenDisplayUnconfirmed()) {
            setModalStatus("#tokenResultHint", "当前有尚未确认保存的一次性设备配置，请先复制或勾选确认已保存后再新建设备", "warn");
            ui?.toast?.("请先确认保存当前一次性设备配置后再添加新设备");
            return false;
        }
        if (isRotateBusy()) {
            setModalStatus("#actionModalStatusText", "正在重置设备连接令牌，完成前请勿打开新增设备弹窗", "warn");
            ui?.toast?.("正在重置设备连接令牌，请等待当前请求完成");
            return false;
        }
        captureFocusBeforeModal();
        if (!$("#deviceActionModal")?.classList.contains("hidden")) {
            closeActionModal(null, { force: true, skipNavCancel: true });
        }

        cancelActiveAddSubmit();
        addModalSeq += 1;
        addModalState = "form";
        activeTokenDisplay = null;
        verifiedExistingBlock = false;
        pendingAutoCreate = null;
        lastTimeoutAttemptById = null;

        $("#addDeviceForm")?.reset();
        setAddFormLocked(false, DEFAULT_ADD_BTN_TEXT, false);
        setModalStatus("#addDeviceStatusText", "");
        setModalStatus("#tokenResultHint", "");
        const modalTitle = $("#addDeviceTitle");
        if (modalTitle) modalTitle.textContent = DEFAULT_ADD_MODAL_TITLE;
        const tokenTitle = $("#tokenResultTitle");
        if (tokenTitle) tokenTitle.textContent = DEFAULT_TOKEN_TITLE_TEXT;
        const tokenMeta = $("#tokenResultMeta");
        if (tokenMeta) {
            tokenMeta.textContent = "";
            tokenMeta.classList.add("hidden");
        }
        const confirmBox = $("#confirmTokenSavedCheckbox");
        if (confirmBox) confirmBox.checked = false;
        $("#addDeviceForm")?.classList.remove("hidden");
        $("#tokenResultBox")?.classList.add("hidden");
        if ($("#esp32SnippetPre")) $("#esp32SnippetPre").textContent = "";
        $("#addDeviceModal")?.classList.remove("hidden");
        syncNavigationBlockUi();
        focusModalSafely($("#addDeviceModal"), "#newDeviceName");
        return true;
    }

    function closeAddDeviceModal(expectedModalSeq = null, options = {}) {
        const { force = false, skipNavCancel = false } = options;
        if (expectedModalSeq !== null && expectedModalSeq !== addModalSeq) {
            return false;
        }
        if (!force) {
            if (isAddSubmitting()) {
                setModalStatus("#addDeviceStatusText", "正在创建设备并签发一次性令牌，完成前暂不可关闭，以免丢失明文配置", "warn");
                api()?.toast?.("正在创建设备，完成前暂不可关闭");
                return false;
            }
            if (isTokenDisplayUnconfirmed()) {
                setModalStatus("#tokenResultHint", "请先点击「一键复制」或勾选「我已保存」确认后再关闭，关闭后将无法再次查看明文令牌", "warn");
                api()?.toast?.("请先复制或勾选确认已保存一次性配置后再关闭");
                focusModalSafely($("#addDeviceModal"), "#confirmTokenSavedCheckbox");
                return false;
            }
        }

        cancelActiveAddSubmit();
        addModalSeq += 1;
        addSubmitSeq += 1;
        addModalState = "closed";
        activeTokenDisplay = null;
        verifiedExistingBlock = false;
        pendingAutoCreate = null;
        lastTimeoutAttemptById = null;
        if (!skipNavCancel) {
            cancelPendingNavigation();
        }
        if ($("#esp32SnippetPre")) $("#esp32SnippetPre").textContent = "";
        const modalTitle = $("#addDeviceTitle");
        if (modalTitle) modalTitle.textContent = DEFAULT_ADD_MODAL_TITLE;
        const tokenTitle = $("#tokenResultTitle");
        if (tokenTitle) tokenTitle.textContent = DEFAULT_TOKEN_TITLE_TEXT;
        const tokenMeta = $("#tokenResultMeta");
        if (tokenMeta) {
            tokenMeta.textContent = "";
            tokenMeta.classList.add("hidden");
        }
        const confirmBox = $("#confirmTokenSavedCheckbox");
        if (confirmBox) confirmBox.checked = false;
        setModalStatus("#tokenResultHint", "");
        setModalStatus("#addDeviceStatusText", "");
        setAddFormLocked(false, DEFAULT_ADD_BTN_TEXT, false);
        $("#tokenResultBox")?.classList.add("hidden");
        $("#addDeviceForm")?.classList.remove("hidden");
        $("#addDeviceModal")?.classList.add("hidden");
        syncNavigationBlockUi();
        restoreFocusAfterModalClosed();
        return true;
    }

    async function refreshStateIfSafe(ui, preEpoch, fresh = null, timeoutMs = null) {
        const fetchPromise = fresh ? Promise.resolve(fresh) : ui.requestJson("/api/state?v=2");
        const snapshot = (!fresh && typeof timeoutMs === "number" && timeoutMs > 0)
            ? await runPromiseWithTimeout(fetchPromise, timeoutMs)
            : await fetchPromise;
        if (
            snapshot &&
            !ui.isSyncHalted() &&
            !ui.isNetworkOffline() &&
            !ui.isDeviceSwitching() &&
            !ui.isRevalidating() &&
            !ui.isConflictLocked() &&
            ui.getDeviceEpoch() === preEpoch
        ) {
            ui.render(snapshot, { expectedEpoch: preEpoch });
        }
        return snapshot;
    }

    function classifyVerifiedDevice(devices, op, payload) {
        const targetId = payload?.id || op?.effectiveId || null;
        if (targetId) {
            // 有显式或防重固定 ID 时，只按精确 ID 匹配，绝不回退到同名设备猜测
            const matched = devices.find((d) => d && d.id === targetId) || null;
            if (!matched) {
                return { kind: "not_found_yet", device: null };
            }
            if (op.beforeDeviceIds.has(targetId)) {
                return { kind: "existing_conflict", device: matched };
            }
            const metadataMatches = Boolean(
                matched.name === payload.name &&
                (!matched.type || matched.type === payload.type) &&
                (!matched.model_preset || matched.model_preset === payload.model_preset)
            );
            if (!metadataMatches) {
                return { kind: "ambiguous_conflict", device: matched };
            }
            return {
                kind: op.isAutoId ? "created_this_request" : "created_matching_explicit",
                device: matched
            };
        }
        // 兜底：若无 targetId（正常路径已由前端生成防重 ID），绝不草率将同名设备当作本次成功并引导重置
        const candidate = devices.find((d) => d && !op.beforeDeviceIds.has(d.id) && d.name === payload.name) || null;
        if (candidate) {
            return { kind: "ambiguous_unverified", device: candidate };
        }
        return { kind: "not_found_yet", device: null };
    }

    async function verifyDeviceStateAfterTimeout(ui, op, payload, preEpoch) {
        try {
            const verifyTimeoutMs = Math.min(getTokenOpTimeoutMs(), 8000);
            const fresh = await runPromiseWithTimeout(
                ui.requestJson("/api/state?v=2"),
                verifyTimeoutMs,
                (timerId) => { op.verifyTimerId = timerId; }
            );
            if (ui.isSyncHalted() || op.settled || op.modalSeq !== addModalSeq || op.submitSeq !== addSubmitSeq) {
                return null;
            }
            try {
                await refreshStateIfSafe(ui, preEpoch, fresh);
            } catch (renderErr) {
                warnLog("[SmartLampHub] 超时核实后刷新视图异常：", renderErr);
            }
            const devices = Array.isArray(fresh?.devices) ? fresh.devices : [];
            const classified = classifyVerifiedDevice(devices, op, payload);
            return {
                ok: true,
                kind: classified.kind,
                foundDevice: classified.device,
                state: fresh
            };
        } catch (verifyErr) {
            return { ok: false, error: verifyErr?.message || "无法连接服务器" };
        }
    }

    function renderHub(state) {
        latestState = state;
        const devices = Array.isArray(state?.devices) ? state.devices : [];
        const activeId = state?.active_device_id || "lamp-main";
        const activeDev = devices.find((d) => d.id === activeId) || devices[0];

        if ($("#activeDevicePill") && activeDev) {
            $("#activeDevicePill").textContent = activeDev.name;
        }
        if ($("#nav3dLink") && activeDev) {
            $("#nav3dLink").href = `/3d/?device_id=${encodeURIComponent(activeDev.id)}&preset=${encodeURIComponent(activeDev.model_preset || "pcb_compact")}`;
        }

        const links = state?.links || {};
        const onlineCount = devices.filter((d) => d.online).length;
        const gwDot = $("#dotHubGateway");
        const gwText = $("#hubGatewayText");
        if (gwDot && gwText) {
            const enabled = Boolean(links.cloud_gateway_enabled);
            gwDot.classList.remove("ok", "warn", "err");
            gwDot.classList.add(onlineCount > 0 ? "ok" : "warn");
            gwText.textContent = enabled
                ? `云端 TCP:${links.cloud_tcp_port || 9000} 已监听 · ${onlineCount}/${devices.length} 台在线`
                : `本地中控模式 · ${onlineCount}/${devices.length} 台硬件在线`;
        }
        if ($("#hubSummaryText")) {
            $("#hubSummaryText").textContent = onlineCount > 0
                ? `已有 ${onlineCount} 台实体设备实时在线。点击任意设备即可进入控制终端或 1:1 真实 STL 实体 3D 拆解页。`
                : "台灯烧录一次固件即可永久自动连接云端；离线时也可点击台灯卡片进入仿真控制或 1:1 真实 STL 实体 3D 拆解。";
        }

        const grid = $("#deviceCardGrid");
        if (!grid) return;
        const fragment = document.createDocumentFragment();
        const activeTelState = api()?.assessTelemetryState?.(state) || null;

        devices.forEach((dev) => {
            const lamp = dev.lamp || (dev.is_active ? state.lamp : null) || null;
            const awaitingFirst = Boolean(
                dev.online && (
                    (dev.is_active && activeTelState?.kind === "awaiting_telemetry") ||
                    dev.telemetry_valid === false ||
                    (lamp && lamp.telemetry_ready === false)
                )
            );
            const hasLamp = Boolean(lamp && !awaitingFirst);
            const power = hasLamp && typeof lamp.power === "boolean" ? lamp.power : false;
            const cct = hasLamp && hasFiniteNumber(lamp.cct) ? lamp.cct : null;
            const bright = hasLamp && hasFiniteNumber(lamp.brightness) ? lamp.brightness : null;
            const lux = hasLamp && hasFiniteNumber(lamp.current_lux) ? lamp.current_lux : null;
            const modeText = hasLamp && lamp.mode ? lamp.mode : "—";
            const rgb = cctToRgb(cct);
            const rgbCss = `rgb(${rgb.join(",")})`;
            const isGps = dev.type === "gps_tag";

            const card = document.createElement("article");
            card.className = `hub-device-card${dev.is_active ? " is-active" : ""}`;
            card.style.setProperty("--card-rgb", rgb.join(","));
            card.style.setProperty("--card-glow", power && bright !== null ? String(Math.max(0.14, bright / 240)) : "0.04");
            const transportLabel = dev.online
                ? (awaitingFirst ? "在线 · 待首帧" : (dev.transport === "cloud" ? "云端在线" : `在线 · ${dev.transport}`))
                : "离线 · 可仿真";

            const luxDisplay = isGps ? "—" : (lux === null ? "—" : `${lux} Lx`);
            const brightCctDisplay = isGps
                ? "—"
                : (bright === null && cct === null
                    ? "—"
                    : `${power ? (bright ?? "—") : (hasLamp ? 0 : "—")}% · ${cct === null ? "—" : `${cct}K`}`);

            card.innerHTML = `
                <div class="hub-card-top">
                    <span class="hub-online-chip${dev.online ? " online" : ""}">
                        <span class="dot ${dev.online ? (awaitingFirst ? "warn" : "ok") : "warn"}"></span>
                        ${transportLabel}
                    </span>
                    <span class="hud-mono" style="font-size:10.5px;color:#94a3b8">${dev.is_active ? "当前选中" : (PRESET_LABELS[dev.model_preset] || "SmartLamp")}</span>
                </div>
                <div class="hub-card-stage">${lampSvg(power, rgbCss, isGps)}</div>
                <div>
                    <div class="hub-card-name"></div>
                    <div class="hub-card-id"></div>
                </div>
                <div class="hub-card-stats">
                    <div class="hub-stat-cell"><div class="hub-stat-k">桌面照度</div><div class="hub-stat-v">${luxDisplay}</div></div>
                    <div class="hub-stat-cell"><div class="hub-stat-k">亮度 / 色温</div><div class="hub-stat-v">${brightCctDisplay}</div></div>
                    <div class="hub-stat-cell"><div class="hub-stat-k">模式</div><div class="hub-stat-v">${isGps ? "定位" : modeText}</div></div>
                </div>
                <div class="hub-card-actions">
                    <button class="primary-btn" data-card-act="control" type="button">控制终端</button>
                    <button class="secondary-btn" data-card-act="3d" type="button"${isGps ? " disabled" : ""}>3D 实体拆解</button>
                </div>
            `;
            card.querySelector(".hub-card-name").textContent = dev.name;
            card.querySelector(".hub-card-id").textContent = `ID: ${dev.id} · ${dev.has_token ? "已签发令牌" : "无令牌"}`;

            card.addEventListener("click", async (event) => {
                const actBtn = event.target.closest("[data-card-act]");
                if (actBtn) {
                    event.stopPropagation();
                    const action = actBtn.dataset.cardAct === "3d" ? "3d" : "control";
                    await runDeviceNavigation(dev, action, { fromModal: false });
                    return;
                }
                openActionModal(dev);
            });
            fragment.appendChild(card);
        });

        const addCard = document.createElement("button");
        addCard.type = "button";
        addCard.className = "hub-add-card";
        addCard.innerHTML = `
            <div class="hub-add-plus">+</div>
            <div style="font-size:15px;font-weight:700;color:#f1f5f9">添加新设备</div>
            <div style="font-size:12px;color:#94a3b8;max-width:220px">新增护眼台灯或便携 GPS 挂件，自动生成一次性 ESP32 烧录配置片段</div>
        `;
        addCard.addEventListener("click", openAddDeviceModal);
        fragment.appendChild(addCard);

        grid.replaceChildren(fragment);
    }

    function bindEvents() {
        $("#navHubBtn")?.addEventListener("click", (event) => {
            if (blockNavigationWithFeedback(event, "切换视图")) return;
            if (addModalState === "token" && activeTokenDisplay?.confirmedSaved) {
                closeAddDeviceModal(null, { force: true, skipNavCancel: true });
            }
            cancelPendingNavigation();
            switchView("hub");
        });
        $("#navControlBtn")?.addEventListener("click", (event) => {
            if (blockNavigationWithFeedback(event, "切换视图")) return;
            if (addModalState === "token" && activeTokenDisplay?.confirmedSaved) {
                closeAddDeviceModal(null, { force: true, skipNavCancel: true });
            }
            cancelPendingNavigation();
            switchView("control");
        });
        $("#nav3dLink")?.addEventListener("click", (event) => {
            if (blockNavigationWithFeedback(event, "进入 3D 拆解页")) return;
            if (addModalState === "token" && activeTokenDisplay?.confirmedSaved) {
                clearSensitiveUi();
                return;
            }
            cancelPendingNavigation();
        });
        if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
            document.addEventListener("click", (event) => {
                const target = event?.target;
                const link = typeof target?.closest === "function" ? target.closest("a[href]") : null;
                if (!link || link.id === "nav3dLink") return;
                if (link.target === "_blank") return;
                blockNavigationWithFeedback(event, "离开当前页面");
            }, true);

            document.addEventListener("focusin", (event) => {
                const modal = getTopOpenModal();
                if (!modal) return;
                const target = event?.target;
                if (!target) return;
                if (typeof modal.contains === "function" && modal.contains(target)) return;
                if (modal.id !== "authModal" && target.id === "logoutBtn") return;
                focusModalSafely(modal);
            }, true);
        }
        $("#hubAddDeviceBtn")?.addEventListener("click", () => openAddDeviceModal());
        $("#closeAddDeviceBtn")?.addEventListener("click", () => closeAddDeviceModal());
        $("#doneTokenBtn")?.addEventListener("click", () => closeAddDeviceModal());
        $("#closeActionModalBtn")?.addEventListener("click", () => closeActionModal());

        $("#confirmTokenSavedCheckbox")?.addEventListener("change", (event) => {
            if (!activeTokenDisplay || addModalState !== "token") return;
            const checked = Boolean(event?.target?.checked ?? $("#confirmTokenSavedCheckbox")?.checked);
            activeTokenDisplay.confirmedSaved = checked;
            syncNavigationBlockUi();
            if (checked) {
                setModalStatus("#tokenResultHint", "已确认保存一次性 ESP32 配置，现在可安全关闭窗口或进入 3D 拆解页。", "ok");
            } else {
                setModalStatus("#tokenResultHint", "关闭或离开页面前请点击「一键复制」或勾选上方确认框，避免丢失唯一一次明文配置。", "info");
            }
        });

        const clearExistingBlockOnEdit = () => {
            if (!verifiedExistingBlock || addModalState !== "form" || isAddOpBusy()) return;
            verifiedExistingBlock = false;
            pendingAutoCreate = null;
            lastTimeoutAttemptById = null;
            setAddFormLocked(false, DEFAULT_ADD_BTN_TEXT, false);
            setModalStatus("#addDeviceStatusText", "已修改表单内容，可重新提交创建新设备。", "info");
            syncNavigationBlockUi();
        };
        $("#newDeviceName")?.addEventListener("input", clearExistingBlockOnEdit);
        $("#newDeviceId")?.addEventListener("input", clearExistingBlockOnEdit);
        $("#newDeviceType")?.addEventListener("change", () => {
            if (addModalState !== "form" || isAddOpBusy()) return;
            if (pendingAutoCreate && pendingAutoCreate.deviceType !== ($("#newDeviceType")?.value || "smartlamp")) {
                pendingAutoCreate = null;
            }
            clearExistingBlockOnEdit();
        });

        // 模态框焦点环（Tab / Shift+Tab 严格锁在顶层弹窗内）与 Esc 关窗保护
        window.addEventListener("keydown", (event) => {
            if (event.key === "Tab") {
                const modal = getTopOpenModal();
                if (!modal) return;
                const focusables = getFocusableElementsInModal(modal);
                event.preventDefault?.();
                if (focusables.length === 0) {
                    focusModalSafely(modal);
                    return;
                }
                const active = typeof document !== "undefined" ? document.activeElement : null;
                const idx = focusables.indexOf(active);
                let nextIdx = 0;
                if (event.shiftKey) {
                    nextIdx = idx <= 0 ? focusables.length - 1 : idx - 1;
                } else {
                    nextIdx = idx === -1 || idx >= focusables.length - 1 ? 0 : idx + 1;
                }
                focusables[nextIdx]?.focus?.();
                return;
            }
            if (event.key !== "Escape") return;
            if (!$("#addDeviceModal")?.classList.contains("hidden")) closeAddDeviceModal();
            if (!$("#deviceActionModal")?.classList.contains("hidden")) closeActionModal();
        }, true);

        $("#copySnippetBtn")?.addEventListener("click", async () => {
            const text = $("#esp32SnippetPre")?.textContent || "";
            const modalSeq = addModalSeq;
            try {
                await navigator.clipboard.writeText(text);
                if (api()?.isSyncHalted?.() || modalSeq !== addModalSeq || addModalState !== "token" || !activeTokenDisplay) {
                    return;
                }
                activeTokenDisplay.confirmedSaved = true;
                const confirmBox = $("#confirmTokenSavedCheckbox");
                if (confirmBox) confirmBox.checked = true;
                syncNavigationBlockUi();
                setModalStatus("#tokenResultHint", "已复制 config.py 片段并自动确认保存，现在可安全关闭窗口。", "ok");
                api().toast("已复制 ESP32 config.py 配置片段，可直接粘贴烧录");
            } catch (_) {
                if (api()?.isSyncHalted?.() || modalSeq !== addModalSeq || addModalState !== "token") return;
                setModalStatus("#tokenResultHint", "自动复制受限，请手动选中上方代码复制后，再勾选「我已保存」关闭。", "warn");
                api().toast("请手动选中框内代码复制");
            }
        });

        $("#addDeviceForm")?.addEventListener("submit", async (event) => {
            event.preventDefault();
            const ui = api();
            if (!ui || ui.isSyncHalted?.()) return;

            if (isAddSubmitting()) {
                setModalStatus("#addDeviceStatusText", "正在创建设备，请等待当前请求完成，请勿重复提交", "warn");
                ui.toast("正在创建设备，请勿重复提交");
                return;
            }
            if (isAddVerifying()) {
                setModalStatus("#addDeviceStatusText", "正在核实服务端设备状态，请稍候，请勿重复提交", "warn");
                ui.toast("正在核实服务端设备状态，请勿重复提交");
                return;
            }
            if (isRotateBusy()) {
                setModalStatus("#addDeviceStatusText", "当前正在重置另一台设备令牌，请等待完成后再提交", "warn");
                ui.toast("正在重置设备连接令牌，请稍候");
                return;
            }
            if (verifiedExistingBlock) {
                setModalStatus("#addDeviceStatusText", "已核实该设备在服务端存在，请勿重复创建；请关闭窗口后在设备菜单重置令牌，或修改名称/ID 新建其他设备。", "warn");
                ui.toast("设备已存在，请勿重复创建");
                return;
            }
            if (addModalState !== "form" || $("#addDeviceModal")?.classList.contains("hidden")) {
                return;
            }
            if (ui.isNetworkOffline?.() || navigator.onLine === false) {
                setModalStatus("#addDeviceStatusText", "当前网络已离线，请待连接恢复后再创建设备。", "error");
                ui.toast("当前网络已离线，无法创建设备");
                return;
            }

            const payload = {
                name: ($("#newDeviceName")?.value || "").trim(),
                type: $("#newDeviceType")?.value || "smartlamp",
                model_preset: $("#newDevicePreset")?.value || "pcb_compact"
            };
            if (!payload.name) {
                setModalStatus("#addDeviceStatusText", "请输入设备显示名称后再提交。", "warn");
                $("#newDeviceName")?.focus();
                return;
            }

            const knownDevices = Array.isArray(latestState?.devices) ? latestState.devices : [];
            const currentKnownIds = new Set(knownDevices.map((d) => d?.id).filter(Boolean));
            const customId = ($("#newDeviceId")?.value || "").trim();
            let effectiveId = null;
            let isAutoId = false;
            let isRetryAfterTimeout = false;
            let beforeDeviceIds = currentKnownIds;

            if (customId) {
                if (!DEVICE_ID_RE.test(customId)) {
                    setModalStatus("#addDeviceStatusText", "自定义设备 ID 仅支持 1–32 位字母、数字、连字符（-）或下划线（_）。", "warn");
                    ui.toast("自定义设备 ID 格式不正确");
                    $("#newDeviceId")?.focus();
                    return;
                }
                const isSameTimeoutRetry = Boolean(
                    lastTimeoutAttemptById &&
                    lastTimeoutAttemptById.modalSeq === addModalSeq &&
                    lastTimeoutAttemptById.deviceId === customId
                );
                const existingDev = knownDevices.find((d) => d && d.id === customId) || null;
                if (existingDev) {
                    if (
                        isSameTimeoutRetry &&
                        !lastTimeoutAttemptById.originBeforeDeviceIds.has(customId) &&
                        existingDev.name === payload.name &&
                        (!existingDev.type || existingDev.type === payload.type) &&
                        (!existingDev.model_preset || existingDev.model_preset === payload.model_preset)
                    ) {
                        verifiedExistingBlock = true;
                        setAddFormLocked(false, "设备已创建，请关闭后重置令牌", false);
                        const submitBtn = $("#submitAddDeviceBtn");
                        if (submitBtn) submitBtn.disabled = true;
                        setModalStatus(
                            "#addDeviceStatusText",
                            `核实结果：目标设备「${existingDev.name}」（ID: ${existingDev.id}）现已存在于服务端且配置信息一致，已拦停重复创建。请关闭此窗口确认归属后再在该设备菜单点击「重置 ESP32 连接令牌」。`,
                            "warn"
                        );
                        ui.toast(`目标设备「${existingDev.name}」已存在于服务端，已拦停重复创建`);
                        syncNavigationBlockUi();
                        return;
                    }
                    setModalStatus(
                        "#addDeviceStatusText",
                        `设备 ID「${customId}」已被现有设备「${existingDev.name || customId}」占用，未发起重复创建。请更换其他设备 ID（请勿误重置已有设备令牌）。`,
                        "error"
                    );
                    ui.toast(`设备 ID「${customId}」已被占用，请更换 ID`);
                    $("#newDeviceId")?.focus();
                    return;
                }
                effectiveId = customId;
                isAutoId = false;
                isRetryAfterTimeout = isSameTimeoutRetry;
                if (isSameTimeoutRetry) {
                    beforeDeviceIds = new Set(lastTimeoutAttemptById.originBeforeDeviceIds);
                }
            } else {
                const reusePending = Boolean(
                    pendingAutoCreate &&
                    pendingAutoCreate.modalSeq === addModalSeq &&
                    pendingAutoCreate.deviceType === payload.type
                );
                if (reusePending && currentKnownIds.has(pendingAutoCreate.deviceId)) {
                    if (pendingAutoCreate.priorTimeoutUnknown && !pendingAutoCreate.originBeforeDeviceIds.has(pendingAutoCreate.deviceId)) {
                        const arrivedDev = knownDevices.find((d) => d && d.id === pendingAutoCreate.deviceId);
                        verifiedExistingBlock = true;
                        setAddFormLocked(false, "设备已创建，请关闭后重置令牌", false);
                        const submitBtn = $("#submitAddDeviceBtn");
                        if (submitBtn) submitBtn.disabled = true;
                        setModalStatus(
                            "#addDeviceStatusText",
                            `核实结果：设备「${arrivedDev?.name || payload.name}」（ID: ${pendingAutoCreate.deviceId}）已由先前在途请求在服务端创建成功，本次已自动拦停防重。请关闭此窗口并在该设备菜单中点击「重置 ESP32 连接令牌」获取配置。`,
                            "warn"
                        );
                        ui.toast("先前在途创建已生效，已阻止重复创建");
                        syncNavigationBlockUi();
                        return;
                    }
                    pendingAutoCreate = null;
                }
                if (!pendingAutoCreate || pendingAutoCreate.modalSeq !== addModalSeq || pendingAutoCreate.deviceType !== payload.type) {
                    pendingAutoCreate = {
                        modalSeq: addModalSeq,
                        deviceId: generateClientDeviceId(payload.type, currentKnownIds),
                        deviceType: payload.type,
                        usedInAttempt: false,
                        priorTimeoutUnknown: false,
                        originBeforeDeviceIds: new Set(currentKnownIds)
                    };
                }
                effectiveId = pendingAutoCreate.deviceId;
                isAutoId = true;
                isRetryAfterTimeout = Boolean(pendingAutoCreate.priorTimeoutUnknown);
                beforeDeviceIds = new Set(pendingAutoCreate.originBeforeDeviceIds);
                pendingAutoCreate.usedInAttempt = true;
            }

            payload.id = effectiveId;

            cancelPendingNavigation();
            const myModalSeq = addModalSeq;
            const mySubmitSeq = ++addSubmitSeq;
            const preEpoch = ui.getDeviceEpoch();
            const op = {
                modalSeq: myModalSeq,
                submitSeq: mySubmitSeq,
                draftName: payload.name,
                customId: customId || null,
                effectiveId,
                isAutoId,
                isRetryAfterTimeout,
                beforeDeviceIds,
                timerId: null,
                verifyTimerId: null,
                settled: false
            };
            activeAddSubmit = op;
            addModalState = "submitting";
            setAddFormLocked(true, "正在创建设备并签发令牌...", true);
            syncNavigationBlockUi();
            focusModalSafely($("#addDeviceModal"));
            setModalStatus(
                "#addDeviceStatusText",
                `正在创建设备「${payload.name}」（ID: ${effectiveId}）并生成一次性 ESP32 令牌，请稍候（创建期间暂不可关闭或离开）...`,
                "info"
            );

            const applyVerifyOutcome = (verify, triggerReason = "timeout") => {
                if (verify.ok && verify.kind === "created_this_request" && verify.foundDevice) {
                    verifiedExistingBlock = true;
                    setAddFormLocked(false, "设备已创建，请关闭后重置令牌", false);
                    const submitBtn = $("#submitAddDeviceBtn");
                    if (submitBtn) submitBtn.disabled = true;
                    setModalStatus(
                        "#addDeviceStatusText",
                        triggerReason === "retry_400"
                            ? `核实结果：设备「${verify.foundDevice.name}」（ID: ${verify.foundDevice.id}）已由先前在途请求在服务端创建成功，本次重试已自动拦停防止重复建灯。请关闭此窗口并在该设备菜单中点击「重置 ESP32 连接令牌」重新签发。`
                            : `核实结果：设备「${verify.foundDevice.name}」（ID: ${verify.foundDevice.id}）已在服务端创建成功，但本次一次性明文令牌未收到。请关闭此窗口并在该设备菜单中点击「重置 ESP32 连接令牌」重新签发，切勿重复创建。`,
                        "warn"
                    );
                    ui.toast(`核实到设备「${verify.foundDevice.name}」已创建，请重置令牌获取配置`);
                } else if (verify.ok && verify.kind === "created_matching_explicit" && verify.foundDevice) {
                    verifiedExistingBlock = true;
                    setAddFormLocked(false, "设备已存在，请关闭后核对", false);
                    const submitBtn = $("#submitAddDeviceBtn");
                    if (submitBtn) submitBtn.disabled = true;
                    setModalStatus(
                        "#addDeviceStatusText",
                        `核实结果：目标设备「${verify.foundDevice.name}」（ID: ${verify.foundDevice.id}）现已存在于服务端且配置信息一致，但本次未收到一次性明文令牌。请关闭此窗口先核对设备列表确认归属，确认系本次创建后再在该设备菜单点击「重置 ESP32 连接令牌」，切勿重复创建。`,
                        "warn"
                    );
                    ui.toast(`核实到目标设备「${verify.foundDevice.name}」已在服务端出现，请核对后再重置令牌`);
                } else if (verify.ok && verify.kind === "existing_conflict" && verify.foundDevice) {
                    verifiedExistingBlock = false;
                    setAddFormLocked(false, DEFAULT_ADD_BTN_TEXT, false);
                    setModalStatus(
                        "#addDeviceStatusText",
                        `核实结果：设备 ID「${verify.foundDevice.id}」在本次提交前已被现有设备「${verify.foundDevice.name}」占用，未创建新设备。请更换其他设备 ID 后重试，切勿误重置已有设备令牌。`,
                        "error"
                    );
                    ui.toast(`设备 ID「${verify.foundDevice.id}」已被既有设备占用，请更换 ID`);
                } else if (verify.ok && verify.kind === "ambiguous_conflict" && verify.foundDevice) {
                    verifiedExistingBlock = false;
                    setAddFormLocked(false, DEFAULT_ADD_BTN_TEXT, false);
                    setModalStatus(
                        "#addDeviceStatusText",
                        `核实结果：设备 ID「${verify.foundDevice.id}」现已被设备「${verify.foundDevice.name}」占用（与本次填写的名称或硬件配置不一致），本次请求可能因 ID 冲突失败，来源不明确。请勿重置已有设备令牌，请更换其他设备 ID 后重试。`,
                        "error"
                    );
                    ui.toast(`设备 ID「${verify.foundDevice.id}」存在冲突且来源不明确，请更换 ID`);
                } else if (verify.ok && verify.kind === "ambiguous_unverified") {
                    verifiedExistingBlock = false;
                    setAddFormLocked(false, DEFAULT_ADD_BTN_TEXT, false);
                    setModalStatus(
                        "#addDeviceStatusText",
                        `创建请求已超时，设备列表存在同名设备但无法确认是否由本次提交创建。请关闭窗口先在设备中心人工核对，来源明确前请勿重置已有设备令牌。`,
                        "warn"
                    );
                    ui.toast("来源不明确，请先核实设备中心列表");
                } else if (verify.ok) {
                    verifiedExistingBlock = false;
                    if (op.isAutoId && pendingAutoCreate && pendingAutoCreate.modalSeq === myModalSeq && pendingAutoCreate.deviceId === effectiveId) {
                        pendingAutoCreate.priorTimeoutUnknown = true;
                    } else if (!op.isAutoId) {
                        lastTimeoutAttemptById = {
                            modalSeq: myModalSeq,
                            deviceId: effectiveId,
                            originBeforeDeviceIds: new Set(op.beforeDeviceIds)
                        };
                    }
                    setAddFormLocked(false, DEFAULT_ADD_BTN_TEXT, false);
                    setModalStatus(
                        "#addDeviceStatusText",
                        `创建请求已超时，此刻核实设备列表尚未查到「${payload.name}」（ID: ${effectiveId}），但原请求可能仍在网络途中，不能确定未创建。您可先关闭窗口稍后刷新确认；若点击重试将沿用同一设备 ID 以防重复建灯。`,
                        "error"
                    );
                    ui.toast("创建请求超时，此刻未查到该设备（原请求可能仍在途），可重试或关闭");
                } else {
                    verifiedExistingBlock = false;
                    if (op.isAutoId && pendingAutoCreate && pendingAutoCreate.modalSeq === myModalSeq && pendingAutoCreate.deviceId === effectiveId) {
                        pendingAutoCreate.priorTimeoutUnknown = true;
                    } else if (!op.isAutoId) {
                        lastTimeoutAttemptById = {
                            modalSeq: myModalSeq,
                            deviceId: effectiveId,
                            originBeforeDeviceIds: new Set(op.beforeDeviceIds)
                        };
                    }
                    setAddFormLocked(false, DEFAULT_ADD_BTN_TEXT, false);
                    setModalStatus(
                        "#addDeviceStatusText",
                        `创建请求超时且核实设备状态失败（${verify.error}），结果仍未知。已解除窗口锁定，请先核实设备中心列表后再决定是否重试（重试将沿用同一设备 ID ${effectiveId} 防重）。`,
                        "error"
                    );
                    ui.toast("创建超时且无法核实状态，请先核实设备列表再重试");
                }
                syncNavigationBlockUi();
            };

            try {
                const res = await runPromiseWithTimeout(
                    ui.post("/api/devices", payload),
                    getTokenOpTimeoutMs(),
                    (timerId) => { op.timerId = timerId; }
                );
                if (ui.isSyncHalted?.() || op.settled || myModalSeq !== addModalSeq || mySubmitSeq !== addSubmitSeq) {
                    return;
                }
                op.settled = true;
                cancelTimer(op.timerId);
                op.timerId = null;
                if (activeAddSubmit === op) activeAddSubmit = null;

                const createdDevice = res?.device || { id: effectiveId || "—", name: payload.name };
                const snippet = typeof res?.esp32_config_snippet === "string" ? res.esp32_config_snippet : "";
                if (!snippet) {
                    addModalState = "form";
                    setAddFormLocked(false, DEFAULT_ADD_BTN_TEXT, false);
                    syncNavigationBlockUi();
                    setModalStatus(
                        "#addDeviceStatusText",
                        `设备「${createdDevice.name}」响应缺少一次性配置片段，请先关闭窗口核实设备中心列表并按需重置令牌。`,
                        "error"
                    );
                    ui.toast("创建响应异常：未返回 ESP32 配置片段");
                    return;
                }

                ui.toast(`已添加设备：${createdDevice.name}`);
                showTokenResult(snippet, {
                    device: createdDevice,
                    kind: "create",
                    modalSeq: myModalSeq
                });
                try {
                    await refreshStateIfSafe(ui, preEpoch);
                } catch (refreshErr) {
                    warnLog("[SmartLampHub] 新增设备后刷新状态失败：", refreshErr);
                }
            } catch (err) {
                if (ui.isSyncHalted?.() || op.settled || myModalSeq !== addModalSeq || mySubmitSeq !== addSubmitSeq) {
                    return;
                }
                cancelTimer(op.timerId);
                op.timerId = null;

                if (err?.isTimeout) {
                    // 超时绝不永久锁死：立即开放关闭能力，同时先核实服务端是否已建出设备
                    addModalState = "verifying";
                    setAddFormLocked(true, "正在核实服务端设备状态...", false);
                    syncNavigationBlockUi();
                    setModalStatus(
                        "#addDeviceStatusText",
                        `创建设备「${payload.name}」（ID: ${effectiveId}）响应超时，结果未知。已解除关闭锁定，正在核实服务端设备状态...`,
                        "warn"
                    );
                    const verify = await verifyDeviceStateAfterTimeout(ui, op, payload, preEpoch);
                    if (!verify || ui.isSyncHalted?.() || op.settled || myModalSeq !== addModalSeq || mySubmitSeq !== addSubmitSeq) {
                        return;
                    }
                    op.settled = true;
                    cancelTimer(op.verifyTimerId);
                    op.verifyTimerId = null;
                    if (activeAddSubmit === op) activeAddSubmit = null;
                    addModalState = "form";
                    applyVerifyOutcome(verify, "timeout");
                    return;
                }

                // 双向竞态闭环：若是超时后沿用同一防重 ID 重试且后端返 400，先核实是否原在途请求刚刚建出
                if (err?.status === 400 && op.isRetryAfterTimeout) {
                    addModalState = "verifying";
                    setAddFormLocked(true, "正在核实先前在途创建结果...", false);
                    syncNavigationBlockUi();
                    const verify = await verifyDeviceStateAfterTimeout(ui, op, payload, preEpoch);
                    if (!verify || ui.isSyncHalted?.() || op.settled || myModalSeq !== addModalSeq || mySubmitSeq !== addSubmitSeq) {
                        return;
                    }
                    op.settled = true;
                    cancelTimer(op.verifyTimerId);
                    op.verifyTimerId = null;
                    if (activeAddSubmit === op) activeAddSubmit = null;
                    addModalState = "form";
                    if (
                        verify.ok &&
                        (verify.kind === "created_this_request" ||
                            verify.kind === "created_matching_explicit" ||
                            verify.kind === "existing_conflict" ||
                            verify.kind === "ambiguous_conflict")
                    ) {
                        applyVerifyOutcome(verify, "retry_400");
                        return;
                    }
                    setAddFormLocked(false, DEFAULT_ADD_BTN_TEXT, false);
                    syncNavigationBlockUi();
                    const msg400 = err?.message || "创建设备失败";
                    setModalStatus("#addDeviceStatusText", `创建失败：${msg400}。可修正后重新提交或关闭窗口。`, "error");
                    ui.toast(msg400);
                    return;
                }

                op.settled = true;
                if (activeAddSubmit === op) activeAddSubmit = null;
                addModalState = "form";
                verifiedExistingBlock = false;
                setAddFormLocked(false, DEFAULT_ADD_BTN_TEXT, false);
                syncNavigationBlockUi();
                const msg = err?.message || "创建设备失败";
                setModalStatus("#addDeviceStatusText", `创建失败：${msg}。可修正后重新提交或关闭窗口。`, "error");
                ui.toast(msg);
            }
        });

        $("#actionEnterControlBtn")?.addEventListener("click", async () => {
            if (isRotateBusy()) return;
            cancelActiveRotateVerify();
            const targetDevice = snapshotDevice(selectedActionDevice);
            if (!targetDevice) return;
            const modalSeq = actionModalSeq;
            await runDeviceNavigation(targetDevice, "control", { fromModal: true, modalSeq });
        });

        $("#actionEnter3dBtn")?.addEventListener("click", async () => {
            if (isRotateBusy()) return;
            cancelActiveRotateVerify();
            const targetDevice = snapshotDevice(selectedActionDevice);
            if (!targetDevice) return;
            const modalSeq = actionModalSeq;
            await runDeviceNavigation(targetDevice, "3d", { fromModal: true, modalSeq });
        });

        $("#actionRenameBtn")?.addEventListener("click", async () => {
            if (isRotateBusy()) return;
            cancelActiveRotateVerify();
            const targetDevice = snapshotDevice(selectedActionDevice);
            if (!targetDevice) return;
            const modalSeq = actionModalSeq;
            const nextName = window.prompt("输入新的设备名称：", targetDevice.name);
            if (!nextName || !nextName.trim()) return;
            if (modalSeq !== actionModalSeq || isRotateBusy()) return;
            const ui = api();
            try {
                await ui.requestJson(`/api/devices/${encodeURIComponent(targetDevice.id)}`, {
                    method: "PATCH",
                    body: JSON.stringify({ name: nextName.trim() })
                });
                if (ui.isSyncHalted()) return;
                const isSameModal = modalSeq === actionModalSeq;
                if (isSameModal) {
                    closeActionModal(modalSeq);
                }
                const preEpoch = ui.getDeviceEpoch();
                await refreshStateIfSafe(ui, preEpoch);
                if (isSameModal && !ui.isSyncHalted()) {
                    ui.toast("设备名称已更新");
                }
            } catch (err) {
                if (modalSeq === actionModalSeq && !ui.isSyncHalted()) {
                    ui.toast(err.message || "重命名失败");
                }
            }
        });

        $("#actionRotateTokenBtn")?.addEventListener("click", async () => {
            const ui = api();
            if (!ui || ui.isSyncHalted?.()) return;
            if (isRotateBusy()) {
                setModalStatus("#actionModalStatusText", "正在重置连接令牌，请等待当前请求完成，勿重复点击", "warn");
                ui.toast("正在重置连接令牌，请勿重复操作");
                return;
            }
            if (isAddOpBusy() || isTokenDisplayUnconfirmed()) {
                setModalStatus("#actionModalStatusText", "新增设备或一次性令牌展示正在进行，请先完成并确认保存后再重置令牌", "warn");
                ui.toast("当前有未完成的一次性令牌流程，暂不能重置令牌");
                return;
            }
            const targetDevice = snapshotDevice(selectedActionDevice);
            if (!targetDevice) return;
            const modalSeq = actionModalSeq;
            if (!window.confirm(`确定重置「${targetDevice.name}」的连接令牌？旧 ESP32 连接将被立即踢下线，需要重新写入 config.py。`)) return;
            if (modalSeq !== actionModalSeq || ui.isSyncHalted?.() || isRotateBusy() || isAddOpBusy() || isTokenDisplayUnconfirmed()) return;
            if (ui.isNetworkOffline?.() || navigator.onLine === false) {
                setModalStatus("#actionModalStatusText", "当前网络已离线，请恢复连接后再重置令牌。", "error");
                ui.toast("当前网络已离线，无法重置令牌");
                return;
            }

            cancelPendingNavigation();
            cancelActiveRotateVerify();
            const myRotateSeq = ++rotateTokenSeq;
            const preEpoch = ui.getDeviceEpoch();
            const rotateOp = {
                modalSeq,
                rotateSeq: myRotateSeq,
                deviceId: targetDevice.id,
                deviceName: targetDevice.name,
                timerId: null,
                settled: false
            };
            activeRotateOp = rotateOp;
            setActionModalLocked(true, "正在重置连接令牌...");
            syncNavigationBlockUi();
            focusModalSafely($("#deviceActionModal"));
            setModalStatus(
                "#actionModalStatusText",
                `正在重置「${targetDevice.name}」（ID: ${targetDevice.id}）的连接令牌，请稍候（完成前暂不可关闭或离开）...`,
                "info"
            );

            try {
                const res = await runPromiseWithTimeout(
                    ui.post(`/api/devices/${encodeURIComponent(targetDevice.id)}/token/rotate`, {}),
                    getTokenOpTimeoutMs(),
                    (timerId) => { rotateOp.timerId = timerId; }
                );
                if (ui.isSyncHalted?.() || rotateOp.settled || modalSeq !== actionModalSeq || myRotateSeq !== rotateTokenSeq) {
                    return;
                }
                rotateOp.settled = true;
                cancelTimer(rotateOp.timerId);
                rotateOp.timerId = null;
                if (activeRotateOp === rotateOp) activeRotateOp = null;

                const rotatedDevice = res?.device || targetDevice;
                const snippet = typeof res?.esp32_config_snippet === "string" ? res.esp32_config_snippet : "";
                if (!snippet) {
                    setActionModalLocked(false, DEFAULT_ROTATE_BTN_TEXT);
                    syncNavigationBlockUi();
                    setModalStatus("#actionModalStatusText", "重置响应缺少 ESP32 配置片段，请刷新设备状态后重试。", "error");
                    ui.toast("刷新令牌失败：响应缺少配置片段");
                    return;
                }

                closeActionModal(modalSeq, { force: true, skipNavCancel: true });
                addModalSeq += 1;
                showTokenResult(snippet, {
                    device: rotatedDevice,
                    kind: "rotate",
                    modalSeq: addModalSeq
                });
                ui.toast(`令牌已刷新（${rotatedDevice.name}），请复制并确认保存后再关闭`);
                try {
                    await refreshStateIfSafe(ui, preEpoch);
                } catch (refreshErr) {
                    warnLog("[SmartLampHub] 重置令牌后刷新状态失败：", refreshErr);
                }
            } catch (err) {
                if (ui.isSyncHalted?.() || rotateOp.settled || modalSeq !== actionModalSeq || myRotateSeq !== rotateTokenSeq) {
                    return;
                }
                rotateOp.settled = true;
                cancelTimer(rotateOp.timerId);
                rotateOp.timerId = null;
                if (activeRotateOp === rotateOp) activeRotateOp = null;
                setActionModalLocked(false, DEFAULT_ROTATE_BTN_TEXT);
                syncNavigationBlockUi();

                if (err?.isTimeout) {
                    setModalStatus(
                        "#actionModalStatusText",
                        `重置「${targetDevice.name}」令牌超时，结果未知：旧 ESP32 连接可能已失效。已解除窗口锁定，正在核实设备状态，请核实后再决定是否重新重置。`,
                        "warn"
                    );
                    ui.toast("重置令牌超时，结果未知，已解除锁定，请先核实设备状态");
                    cancelActiveRotateVerify();
                    const verifyOp = {
                        modalSeq,
                        rotateSeq: myRotateSeq,
                        timerId: null,
                        settled: false
                    };
                    activeRotateVerify = verifyOp;
                    try {
                        const fresh = await runPromiseWithTimeout(
                            ui.requestJson("/api/state?v=2"),
                            Math.min(getTokenOpTimeoutMs(), 8000),
                            (timerId) => { verifyOp.timerId = timerId; }
                        );
                        if (
                            ui.isSyncHalted?.() ||
                            verifyOp.settled ||
                            activeRotateVerify !== verifyOp ||
                            modalSeq !== actionModalSeq ||
                            myRotateSeq !== rotateTokenSeq ||
                            isRotateBusy()
                        ) {
                            return;
                        }
                        verifyOp.settled = true;
                        cancelTimer(verifyOp.timerId);
                        verifyOp.timerId = null;
                        if (activeRotateVerify === verifyOp) activeRotateVerify = null;
                        try {
                            await refreshStateIfSafe(ui, preEpoch, fresh);
                        } catch (renderErr) {
                            warnLog("[SmartLampHub] 重置令牌超时核实后刷新视图异常：", renderErr);
                        }
                        if (
                            ui.isSyncHalted?.() ||
                            modalSeq !== actionModalSeq ||
                            myRotateSeq !== rotateTokenSeq ||
                            isRotateBusy()
                        ) {
                            return;
                        }
                        const devNow = (Array.isArray(fresh?.devices) ? fresh.devices : []).find((d) => d.id === targetDevice.id);
                        if (devNow) {
                            setModalStatus(
                                "#actionModalStatusText",
                                `重置「${targetDevice.name}」令牌超时，已核实当前状态：${devNow.online ? "在线" : "离线/待重连"}（${devNow.has_token ? "已签发令牌" : "无令牌"}）。旧明文未收到，如需重新烧录请再次重置令牌或关闭窗口。`,
                                "warn"
                            );
                        }
                    } catch (refreshErr) {
                        if (activeRotateVerify === verifyOp) {
                            cancelTimer(verifyOp.timerId);
                            verifyOp.timerId = null;
                            verifyOp.settled = true;
                            activeRotateVerify = null;
                        }
                        warnLog("[SmartLampHub] 重置令牌超时后核实状态失败：", refreshErr);
                    }
                    return;
                }

                const msg = err?.message || "刷新令牌失败";
                setModalStatus("#actionModalStatusText", `重置令牌失败：${msg}`, "error");
                ui.toast(msg);
            }
        });

        $("#actionDeleteBtn")?.addEventListener("click", async () => {
            if (isRotateBusy()) return;
            cancelActiveRotateVerify();
            const targetDevice = snapshotDevice(selectedActionDevice);
            if (!targetDevice) return;
            const modalSeq = actionModalSeq;
            if (!window.confirm(`确定删除设备「${targetDevice.name}」？`)) return;
            if (modalSeq !== actionModalSeq || isRotateBusy()) return;
            const ui = api();
            try {
                await ui.requestJson(`/api/devices/${encodeURIComponent(targetDevice.id)}`, { method: "DELETE" });
                if (ui.isSyncHalted()) return;
                const isSameModal = modalSeq === actionModalSeq;
                if (isSameModal) {
                    closeActionModal(modalSeq);
                }
                if (!ui.isNetworkOffline() && !ui.isDeviceSwitching()) {
                    await ui.startLiveSync({ allowResumeFromHalted: false });
                }
                if (isSameModal && !ui.isSyncHalted()) {
                    ui.toast("设备已删除，已重新校准当前目标");
                }
            } catch (err) {
                if (modalSeq === actionModalSeq && !ui.isSyncHalted()) {
                    ui.toast(err.message || "无法删除设备");
                }
            }
        });

        // 云端密码解锁与登出（FE05：全量清理 SSE/轮询/摄像头/调试任务/敏感令牌片段）
        $("#authForm")?.addEventListener("submit", async (event) => {
            event.preventDefault();
            const password = $("#authPasswordInput").value;
            const errBox = $("#authErrorText");
            errBox?.classList.add("hidden");
            try {
                await api().post("/api/auth/login", { password });
                $("#authPasswordInput").value = "";
                $("#authModal")?.classList.add("hidden");
                $("#logoutBtn")?.classList.remove("hidden");
                api().toast("登录成功，已解锁 SmartLamp Hub（摄像头不会自动重启）");
                await api().startLiveSync();
            } catch (err) {
                if (errBox) {
                    errBox.textContent = err.message || "密码不正确";
                    errBox.classList.remove("hidden");
                }
            }
        });

        $("#logoutBtn")?.addEventListener("click", async () => {
            // 最高优先级：立即同步清空全部明文、锁与定时器，不留异步空窗
            clearSensitiveUi();
            try {
                // 先在会话尚有效时发送一次客户端视觉失活（若有活跃镜头），再清理同步并登出
                await api().stopAllSync({ notifyServer: true });
                clearSensitiveUi();
                await api().post("/api/auth/logout", {});
                $("#authModal")?.classList.remove("hidden");
                focusModalSafely($("#authModal"), "#authPasswordInput");
                api().toast("控制台已锁定，所有后台同步与镜头已停止");
            } catch (err) {
                api().stopAllSync({ notifyServer: false });
                clearSensitiveUi();
                api().toast(err.message || "锁定失败");
            }
        });

        window.addEventListener("smartlamp:auth-status", (event) => {
            const auth = event.detail || {};
            $("#logoutBtn")?.classList.toggle("hidden", !auth.auth_required);
        });

        // 401 弹锁：严格 notifyServer:false，严禁触发二次请求死循环（FE05）
        window.addEventListener("smartlamp:auth-required", () => {
            api()?.stopAllSync({ notifyServer: false });
            clearSensitiveUi();
            $("#authModal")?.classList.remove("hidden");
            focusModalSafely($("#authModal"), "#authPasswordInput");
        });

        window.addEventListener("smartlamp:sync-halted", () => {
            clearSensitiveUi();
        });

        window.addEventListener("pagehide", () => {
            clearSensitiveUi();
        });

        window.addEventListener("smartlamp:state", (event) => {
            renderHub(event.detail);
        });
    }

    window.SmartLampHub = {
        getAddModalState: () => ({
            state: addModalState,
            addModalSeq,
            addSubmitSeq,
            actionModalSeq,
            rotateTokenSeq,
            submitting: isAddSubmitting(),
            verifying: isAddVerifying(),
            rotating: isRotateBusy(),
            rotateVerifying: Boolean(activeRotateVerify && !activeRotateVerify.settled),
            verifiedExistingBlock,
            pendingAutoDeviceId: pendingAutoCreate?.deviceId || null,
            navBlocked: isTokenFlowBlockingNavigation(),
            tokenDisplay: activeTokenDisplay ? { ...activeTokenDisplay } : null
        })
    };

    const params = new URLSearchParams(window.location.search);
    const savedView = (() => {
        try { return sessionStorage.getItem(VIEW_KEY); } catch (_) { return null; }
    })();
    bindEvents();
    switchView(params.get("view") || savedView || "hub");
})();
