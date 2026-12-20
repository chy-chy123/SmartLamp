(() => {
    "use strict";

    const $ = (sel) => document.querySelector(sel);
    const LOCAL_MP_BASE = (window.__SMARTLAMP_STATIC__ || "/static/") + "vendor/mediapipe";
    const CAM_STORAGE_KEY = "smartlamp_selected_camera_id_v25";
    const CLAIM_CHANNEL_NAME = "smartlamp_vision_claim_v1";
    const CLAIM_STORAGE_KEY = "smartlamp_vision_claim_event_v1";
    const VIRTUAL_CAM_RE = /iriun|obs|virtual|droidcam|epoccam|snap camera|manycam|ivcam/i;

    const STALE_FRAME_MS = 350;
    const NORMAL_REPORT_INTERVAL_MS = 110;
    const PINCH_REPORT_INTERVAL_MS = 125; // ~8Hz 限频，与冻结规范一致
    const CONTINUITY_GAP_MS = 300;
    const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
    const MAX_FROZEN_FRAMES = 8;
    const RETIRED_HANDS_FORCE_CLOSE_MS = 4000;
    const MAX_PENDING_RETIRED_HANDS = 4;

    const CONNECTIONS = [
        [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8],
        [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16],
        [13, 17], [17, 18], [18, 19], [19, 20], [0, 17]
    ];

    function generateSourceId(prefix = "cam") {
        const cleanPrefix = String(prefix || "src").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 8) || "src";
        if (window.crypto && typeof window.crypto.randomUUID === "function") {
            return `${cleanPrefix}_${window.crypto.randomUUID()}`.slice(0, 64);
        }
        if (window.crypto && typeof window.crypto.getRandomValues === "function") {
            const bytes = new Uint8Array(12);
            window.crypto.getRandomValues(bytes);
            const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
            return `${cleanPrefix}_${hex}`.slice(0, 64);
        }
        const rand = Math.random().toString(36).slice(2, 12);
        return `${cleanPrefix}_${Date.now().toString(36)}_${rand}`.slice(0, 64);
    }

    const TAB_ID = generateSourceId("tab");
    let claimChannel = null;

    // 摄像头来源与生命周期状态（R2）
    let active = false;
    let stream = null;
    let hands = null;
    let handsOwnerSessionToken = 0;
    let rafId = null;
    let rvfcHandle = null;
    let usingRvfc = false;

    let camSessionToken = 0;
    let camSourceId = null;
    let camNextFrameId = 0;
    let camSourceDeviceId = null;
    let camSourceEpoch = 0;
    let camHasReportedToServer = false;

    // 推理对象引用锁与退役 Hands 实例追踪（Phase 1.1 二轮：防旧回调串会话、防旧 finally 清新锁、防挂起实例无限累积）
    let activeInferenceToken = null; // { sessionToken, handsInstance, sourceId, deviceId, deviceEpoch, capturedFrame, received, promise }
    let pendingInference = null;
    const retiredHandsEntries = new Set(); // { instance, retiredAt, closed, timer }
    let retiredHandsCloseAttemptCount = 0;
    let retiredHandsClosingCount = 0;
    let retiredHandsClosedCount = 0;
    let retiredHandsCloseFailedCount = 0;
    let retiredHandsForceCloseAttemptCount = 0;
    let retiredHandsForceClosedCount = 0;
    let retiredHandsNoCloseMethodCount = 0;
    let lastRetiredHandsCloseError = null; // { forced, phase: "sync" | "async", message, at }
    let handsCreatedCount = 0;

    // 视频新鲜度与真实新观测状态（FE01 / R2）
    let videoFrameCounter = 0;
    let lastProcessedRvfc = 0;
    let lastObservedVideoTime = -1;
    let lastFrameAdvanceAt = 0;
    let lastFreshInferenceAt = 0;
    let obsSeq = 0;
    let lastReportedObsSeq = 0;
    let staleResetSent = false;
    let streamHealthy = false;
    let lastReportAt = 0;
    let activeReportToken = null;
    let highDelayResetCount = 0;

    // 真实处理帧率统计（基于新视频帧推进，而非 rAF 空转）
    let processedFramesInWindow = 0;
    let fpsWindowStart = performance.now();
    let currentFps = 0;

    // 最新已完成的推理观测（绑定冻结不可变帧）
    let latestObservation = null; // { obsSeq, gesture, brightness, confidence, capturedFrame, sessionToken, sourceId, deviceId, deviceEpoch }

    // 有界在途请求冻结帧缓存（R3）：key = `${deviceId}|${sourceId}|${frameId}` -> frozenFrame
    const inFlightFrameCache = new Map();

    let mpReady = false;
    let minConfidence = 0.7;
    let lastAppliedOptions = null;

    // SOS 抓拍状态与失败重试缓存（R3：严格绑定 event_id、摄像头会话与原冻结帧）
    let lastFailedSosSnapshot = null; // { imageBase64, eventId, deviceId, sourceId, frameId, deviceEpoch, sessionToken, opId }
    let sosUploadState = "idle"; // idle | uploading | uploaded | failed | no_frame
    let sosUploadOpSeq = 0;
    let activeSosUploadToken = null; // { opId, sessionToken, sourceId, eventId, deviceId, deviceEpoch, frameId }
    let lastClaimNotice = "";

    // 统一互斥手动调试会话状态机（R2 + Phase 1.1 二轮：按住与捏合共用操作身份、指针与单次收尾）
    let manualSourceId = null;
    let manualNextFrameId = 0;
    let manualSourceDeviceId = null;
    let manualSourceEpoch = 0;
    let manualOpSeq = 0;
    let manualRequestSeq = 0;
    let activeManualSession = null; // { opId, kind, state, pointerId, targetEl, gesture, deviceId, deviceEpoch, sourceId, startedAt, timer, hasReported, inFlight }

    function api() {
        return window.SmartLampUI;
    }

    function getConfirmedContext() {
        const ui = api();
        const deviceId = ui?.getConfirmedDeviceId?.() || null;
        const deviceEpoch = typeof ui?.getDeviceEpoch === "function" ? ui.getDeviceEpoch() : 0;
        const writable = typeof ui?.isWriteAllowed === "function" ? ui.isWriteAllowed() : Boolean(deviceId);
        return { deviceId, deviceEpoch, writable };
    }

    function isContextStillValid(deviceId, deviceEpoch) {
        const cur = getConfirmedContext();
        return Boolean(cur.writable && cur.deviceId && cur.deviceId === deviceId && cur.deviceEpoch === deviceEpoch);
    }

    function allocateCamFrameMeta() {
        const frameId = camNextFrameId;
        camNextFrameId += 1;
        return {
            source_id: camSourceId,
            frame_id: frameId
        };
    }

    function allocateManualFrameMeta() {
        const frameId = manualNextFrameId;
        manualNextFrameId += 1;
        return {
            source_id: manualSourceId,
            frame_id: frameId
        };
    }

    function releaseFrozenFrame(frame) {
        if (!frame) return;
        if (frame.canvas) {
            try {
                frame.canvas.width = 0;
                frame.canvas.height = 0;
            } catch (_) {}
            frame.canvas = null;
        }
    }

    function clearFrozenFrameCaches(options = {}) {
        const { clearFailedRetry = true } = options;
        if (latestObservation?.capturedFrame) {
            releaseFrozenFrame(latestObservation.capturedFrame);
        }
        latestObservation = null;
        if (pendingInference?.capturedFrame) {
            releaseFrozenFrame(pendingInference.capturedFrame);
        }
        pendingInference = null;
        inFlightFrameCache.forEach((frame) => releaseFrozenFrame(frame));
        inFlightFrameCache.clear();
        if (clearFailedRetry) {
            sosUploadOpSeq += 1;
            activeSosUploadToken = null;
            lastFailedSosSnapshot = null;
        }
    }

    function retainInFlightFrame(key, frame) {
        if (!frame) return;
        if (inFlightFrameCache.has(key)) {
            const old = inFlightFrameCache.get(key);
            if (old !== frame) releaseFrozenFrame(old);
            inFlightFrameCache.delete(key);
        }
        inFlightFrameCache.set(key, frame);
        while (inFlightFrameCache.size > MAX_FROZEN_FRAMES) {
            const oldestKey = inFlightFrameCache.keys().next().value;
            const oldestFrame = inFlightFrameCache.get(oldestKey);
            inFlightFrameCache.delete(oldestKey);
            if (oldestFrame !== latestObservation?.capturedFrame) {
                releaseFrozenFrame(oldestFrame);
            }
        }
    }

    function freezeVideoFrame(video) {
        if (!video || !video.videoWidth || !video.videoHeight || Number(video.readyState || 0) < 2) {
            return null;
        }
        const canvas = document.createElement("canvas");
        canvas.width = Math.min(960, video.videoWidth);
        canvas.height = Math.max(1, Math.round(canvas.width * (video.videoHeight / video.videoWidth)));
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        return {
            canvas,
            width: canvas.width,
            height: canvas.height,
            capturedAt: performance.now()
        };
    }

    function estimateBase64Bytes(dataUrl) {
        if (typeof dataUrl !== "string") return 0;
        const commaIdx = dataUrl.indexOf(",");
        const raw = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
        const padding = raw.endsWith("==") ? 2 : (raw.endsWith("=") ? 1 : 0);
        return Math.floor((raw.length * 3) / 4) - padding;
    }

    function encodeFrozenFrameJpeg(frame) {
        if (!frame || !frame.canvas || !frame.canvas.width || !frame.canvas.height) return null;
        const qualities = [0.85, 0.72, 0.55, 0.4];
        for (const q of qualities) {
            const b64 = frame.canvas.toDataURL("image/jpeg", q);
            if (b64 && estimateBase64Bytes(b64) <= MAX_SNAPSHOT_BYTES) {
                return b64;
            }
        }
        return null;
    }

    // ---------------------- 跨标签页摄像头/手势控制权协调（R2） ----------------------
    function broadcastSourceClaim(kind, deviceId, sourceId) {
        if (!deviceId || !sourceId) return;
        const msg = {
            type: "source_claimed",
            tabId: TAB_ID,
            kind,
            deviceId,
            sourceId,
            at: Date.now()
        };
        if (claimChannel) {
            try { claimChannel.postMessage(msg); } catch (_) {}
        }
        try {
            localStorage.setItem(CLAIM_STORAGE_KEY, JSON.stringify(msg));
        } catch (_) {}
    }

    function handleIncomingSourceClaim(msg) {
        if (!msg || msg.type !== "source_claimed" || msg.tabId === TAB_ID) return;
        if (!msg.deviceId || !msg.sourceId) return;

        // 同会话另一标签页接管了同设备的控制权：旧页立刻停机让权，绝不在后台自动重抢
        if (active && camSourceDeviceId === msg.deviceId && camSourceId && camSourceId !== msg.sourceId) {
            lastClaimNotice = "摄像头控制权已转移至其他标签页，本页已停止上报";
            stopCamera(false, {
                sendServerReset: false,
                silentToast: true,
                reason: "source_transferred"
            });
            updateDiagHud(null, null, null, "控制权已转移至其他标签页");
            api()?.toast?.(lastClaimNotice);
        }
        if (activeManualSession && activeManualSession.deviceId === msg.deviceId && activeManualSession.sourceId !== msg.sourceId) {
            lastClaimNotice = "手势控制权已转移至其他标签页，本页手动调试已停止";
            stopManualControls(false);
            setManualStatus("控制权已转移至其他标签页", "#f59e0b");
            api()?.toast?.(lastClaimNotice);
        }
    }

    function initCrossTabCoordination() {
        if (typeof window.BroadcastChannel === "function") {
            try {
                claimChannel = new window.BroadcastChannel(CLAIM_CHANNEL_NAME);
                claimChannel.onmessage = (event) => handleIncomingSourceClaim(event.data);
            } catch (_) {
                claimChannel = null;
            }
        }
        window.addEventListener("storage", (event) => {
            if (event.key !== CLAIM_STORAGE_KEY || !event.newValue) return;
            try {
                handleIncomingSourceClaim(JSON.parse(event.newValue));
            } catch (_) {}
        });
    }

    // ---------------------- 手势几何分类（严格保留原判定阈值） ----------------------
    function dist(a, b) {
        return Math.hypot((a.x - b.x), (a.y - b.y), ((a.z || 0) - (b.z || 0)));
    }

    function angleDeg(a, b, c) {
        const v1 = [a.x - b.x, a.y - b.y, (a.z || 0) - (b.z || 0)];
        const v2 = [c.x - b.x, c.y - b.y, (c.z || 0) - (b.z || 0)];
        const dot = v1[0] * v2[0] + v1[1] * v2[1] + v1[2] * v2[2];
        const m1 = Math.hypot(...v1);
        const m2 = Math.hypot(...v2);
        if (m1 < 1e-6 || m2 < 1e-6) return 0;
        return Math.acos(Math.max(-1, Math.min(1, dot / (m1 * m2)))) * (180 / Math.PI);
    }

    const GESTURE_CN = {
        open_palm: "五指张开",
        victory: "V 字手势",
        pinch_dim: "捏合调光",
        thumb_up: "竖大拇指",
        fist_sos: "紧握拳 SOS"
    };

    function classifyLandmarks(lm) {
        if (!lm || lm.length < 21) return { gesture: null, brightness: null, diag: null };
        const palmWidth = dist(lm[5], lm[17]);
        const palm = Math.max(dist(lm[0], lm[9]), palmWidth * 0.5, 1e-6);
        const thumbAngle = angleDeg(lm[1], lm[2], lm[4]);
        const idxAngle = angleDeg(lm[5], lm[6], lm[8]);
        const midAngle = angleDeg(lm[9], lm[10], lm[12]);
        const ringAngle = angleDeg(lm[13], lm[14], lm[16]);
        const pinkyAngle = angleDeg(lm[17], lm[18], lm[20]);

        const idxUp = idxAngle > 155;
        const midUp = midAngle > 155;
        const ringUp = ringAngle > 155;
        const pinkyUp = pinkyAngle > 155;
        const thumbUp = thumbAngle > 150;

        const pinchRatio = dist(lm[4], lm[8]) / palm;
        const cx = (lm[0].x + lm[9].x) * 0.5;
        const cy = (lm[0].y + lm[9].y) * 0.5;
        const inRoi = cx >= 0.15 && cx <= 0.85 && cy >= 0.15 && cy <= 0.85;
        const deepCurled = idxAngle < 115 && midAngle < 115 && ringAngle < 115 && pinkyAngle < 115;
        const curled = idxAngle < 150 && midAngle < 150 && ringAngle < 150 && pinkyAngle < 150;
        const tipsTucked =
            dist(lm[8], lm[0]) <= dist(lm[6], lm[0]) * 1.05 &&
            dist(lm[12], lm[0]) <= dist(lm[10], lm[0]) * 1.05 &&
            dist(lm[16], lm[0]) <= dist(lm[14], lm[0]) * 1.05 &&
            dist(lm[20], lm[0]) <= dist(lm[18], lm[0]) * 1.05;
        const thumbExtendedUp = thumbUp && lm[4].y < lm[2].y - 0.03;
        const thumbTucked =
            dist(lm[4], lm[5]) / palm < 0.60 ||
            dist(lm[4], lm[6]) / palm < 0.55;

        const diag = {
            thumbAngle: Math.round(thumbAngle),
            idxAngle: Math.round(idxAngle),
            midAngle: Math.round(midAngle),
            ringAngle: Math.round(ringAngle),
            pinkyAngle: Math.round(pinkyAngle),
            pinchRatio: Number(pinchRatio.toFixed(2)),
            inRoi,
            deepCurled
        };

        if (inRoi && !thumbExtendedUp && deepCurled && tipsTucked && thumbTucked) {
            return { gesture: "fist_sos", brightness: null, diag };
        }
        if (pinchRatio <= 0.5 && midAngle > 145) {
            const norm = Math.max(0, Math.min(1, (pinchRatio - 0.05) / 0.45));
            const bright = Math.max(5, Math.min(100, Math.round(5 + norm * 95)));
            return { gesture: "pinch_dim", brightness: bright, diag };
        }
        const vSpread = angleDeg(lm[8], lm[0], lm[12]);
        if (idxUp && midUp && ringAngle < 150 && pinkyAngle < 150 && vSpread > 18) {
            return { gesture: "victory", brightness: null, diag };
        }
        if (thumbUp && idxUp && midUp && ringUp && pinkyUp) {
            return { gesture: "open_palm", brightness: null, diag };
        }
        if (thumbExtendedUp && curled) {
            return { gesture: "thumb_up", brightness: null, diag };
        }
        return { gesture: null, brightness: null, diag };
    }

    function updateDiagHud(diag, gesture, brightness, statusNote = null) {
        const bar = $("#visionDiagBar");
        if (!bar) return;
        bar.classList.toggle("hidden", !active && !statusNote);
        const setChip = (id, text, cls = "") => {
            const el = $(id);
            if (!el) return;
            el.textContent = text;
            el.classList.remove("ok", "warn", "sos");
            if (cls) el.classList.add(cls);
        };
        if (!diag) {
            setChip("#diagThumb", "拇 --°");
            setChip("#diagIndex", "食 --°");
            setChip("#diagMiddle", "中 --°");
            setChip("#diagRing", "无 --°");
            setChip("#diagPinky", "小 --°");
            setChip("#diagPinch", "捏合 --");
            setChip("#diagRoi", "ROI --");
            setChip("#diagClass", statusNote ? `状态: ${statusNote}` : "判定: 未检出手部", statusNote ? "warn" : "");
            return;
        }
        setChip("#diagThumb", `拇 ${diag.thumbAngle}°`, diag.thumbAngle > 150 ? "ok" : "");
        setChip("#diagIndex", `食 ${diag.idxAngle}°`, diag.idxAngle > 155 ? "ok" : (diag.idxAngle < 115 ? "warn" : ""));
        setChip("#diagMiddle", `中 ${diag.midAngle}°`, diag.midAngle > 155 ? "ok" : (diag.midAngle < 115 ? "warn" : ""));
        setChip("#diagRing", `无 ${diag.ringAngle}°`, diag.ringAngle > 155 ? "ok" : (diag.ringAngle < 115 ? "warn" : ""));
        setChip("#diagPinky", `小 ${diag.pinkyAngle}°`, diag.pinkyAngle > 155 ? "ok" : (diag.pinkyAngle < 115 ? "warn" : ""));
        setChip("#diagPinch", `d/P ${diag.pinchRatio}`, gesture === "pinch_dim" ? "ok" : "");
        setChip("#diagRoi", diag.inRoi ? "ROI ✓" : "ROI 偏出", diag.inRoi ? "ok" : "sos");
        const label = gesture
            ? `${GESTURE_CN[gesture] || gesture}${brightness !== null ? ` ${brightness}%` : ""}`
            : "无明确手势";
        setChip("#diagClass", `判定: ${label}`, gesture === "fist_sos" ? "sos" : (gesture ? "ok" : ""));
    }

    function updateSosUploadBanner(status, message, showRetry = false) {
        sosUploadState = status;
        const bar = $("#sosSnapshotStatusBar");
        const txt = $("#sosSnapshotStatusText");
        const retryBtn = $("#retrySosSnapshotBtn");
        if (bar) {
            bar.classList.toggle("hidden", status === "idle");
            bar.dataset.status = status;
        }
        if (txt) {
            txt.textContent = message || "";
        }
        if (retryBtn) {
            retryBtn.classList.toggle("hidden", !showRetry);
        }
        window.dispatchEvent(new CustomEvent("smartlamp:sos-snapshot-status", {
            detail: { status, message, canRetry: showRetry }
        }));
    }

    function clearLocalGestureVisuals(note = null) {
        if (latestObservation?.capturedFrame && !Array.from(inFlightFrameCache.values()).includes(latestObservation.capturedFrame)) {
            releaseFrozenFrame(latestObservation.capturedFrame);
        }
        latestObservation = null;
        drawOverlay(null);
        updateDiagHud(null, null, null, note);
        const hud = $("#gestureProgressHud");
        if (hud) {
            hud.classList.remove("visible", "sos");
        }
        const ring = $("#progressRingFill");
        if (ring) ring.style.strokeDashoffset = "69.115";
        if ($("#progressGesturePct")) $("#progressGesturePct").textContent = "0%";
    }

    function drawOverlay(landmarks) {
        const video = $("#clientCamVideo");
        const canvas = $("#clientCamOverlay");
        if (!video || !canvas) return;
        const w = video.videoWidth || 640;
        const h = video.videoHeight || 480;
        if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
        }
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.clearRect(0, 0, w, h);

        ctx.strokeStyle = "rgba(56, 189, 248, 0.25)";
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 6]);
        ctx.strokeRect(w * 0.15, h * 0.15, w * 0.70, h * 0.70);
        ctx.setLineDash([]);

        if (!landmarks) return;
        ctx.strokeStyle = "#f5a623";
        ctx.lineWidth = 2.4;
        CONNECTIONS.forEach(([a, b]) => {
            const p1 = landmarks[a];
            const p2 = landmarks[b];
            ctx.beginPath();
            ctx.moveTo(p1.x * w, p1.y * h);
            ctx.lineTo(p2.x * w, p2.y * h);
            ctx.stroke();
        });
        landmarks.forEach((pt, idx) => {
            ctx.fillStyle = idx === 4 || idx === 8 ? "#38bdf8" : "#fef08a";
            ctx.beginPath();
            ctx.arc(pt.x * w, pt.y * h, idx === 4 || idx === 8 ? 5 : 3.2, 0, Math.PI * 2);
            ctx.fill();
        });
    }

    function loadScript(src) {
        return new Promise((resolve, reject) => {
            const existing = document.querySelector(`script[src="${src}"]`);
            if (existing) {
                if (window.Hands) return resolve();
                existing.addEventListener("load", () => resolve(), { once: true });
                existing.addEventListener("error", () => reject(new Error(`无法加载 ${src}`)), { once: true });
                return;
            }
            const s = document.createElement("script");
            s.src = src;
            s.crossOrigin = "anonymous";
            s.onload = () => resolve();
            s.onerror = () => reject(new Error(`无法加载 ${src}`));
            document.head.appendChild(s);
        });
    }

    function buildHandsOptions() {
        return {
            maxNumHands: 1,
            modelComplexity: 0,
            minDetectionConfidence: minConfidence,
            minTrackingConfidence: Math.max(0.3, Number((minConfidence - 0.1).toFixed(2)))
        };
    }

    function setMinConfidence(value) {
        const parsed = Number(value);
        if (!Number.isFinite(parsed)) return false;
        const clamped = Math.max(0.3, Math.min(0.95, Number(parsed.toFixed(2))));
        minConfidence = clamped;
        window.__SMARTLAMP_PENDING_MIN_CONF__ = clamped;
        if (hands && mpReady) {
            const opts = {
                minDetectionConfidence: minConfidence,
                minTrackingConfidence: Math.max(0.3, Number((minConfidence - 0.1).toFixed(2)))
            };
            try {
                hands.setOptions(opts);
                lastAppliedOptions = { ...buildHandsOptions(), ...opts };
                return true;
            } catch (err) {
                console.warn("[SmartLamp] MediaPipe setOptions failed:", err);
                return false;
            }
        }
        return true;
    }

    function safeCloseHandsEntry(entry, forced = false) {
        if (!entry || entry.closed) return;
        entry.closed = true;
        if (entry.timer) {
            window.clearTimeout(entry.timer);
            entry.timer = null;
        }
        const inst = entry.instance;
        entry.instance = null;
        retiredHandsEntries.delete(entry);
        if (!inst || typeof inst.close !== "function") {
            retiredHandsNoCloseMethodCount += 1;
            return;
        }
        retiredHandsCloseAttemptCount += 1;
        if (forced) {
            retiredHandsForceCloseAttemptCount += 1;
        }
        let res;
        try {
            res = inst.close();
        } catch (err) {
            retiredHandsCloseFailedCount += 1;
            lastRetiredHandsCloseError = {
                forced: Boolean(forced),
                phase: "sync",
                message: err?.message ? String(err.message) : String(err),
                at: Date.now()
            };
            console.warn("[SmartLamp] retired Hands.close() sync error:", err);
            return;
        }
        if (res && typeof res.then === "function") {
            retiredHandsClosingCount += 1;
            res.then(
                () => {
                    retiredHandsClosingCount = Math.max(0, retiredHandsClosingCount - 1);
                    retiredHandsClosedCount += 1;
                    if (forced) {
                        retiredHandsForceClosedCount += 1;
                    }
                },
                (err) => {
                    retiredHandsClosingCount = Math.max(0, retiredHandsClosingCount - 1);
                    retiredHandsCloseFailedCount += 1;
                    lastRetiredHandsCloseError = {
                        forced: Boolean(forced),
                        phase: "async",
                        message: err?.message ? String(err.message) : String(err),
                        at: Date.now()
                    };
                    console.warn("[SmartLamp] retired Hands.close() async rejection:", err);
                }
            );
            return;
        }
        retiredHandsClosedCount += 1;
        if (forced) {
            retiredHandsForceClosedCount += 1;
        }
    }

    function evictExcessRetiredHands() {
        while (retiredHandsEntries.size > MAX_PENDING_RETIRED_HANDS) {
            const oldest = retiredHandsEntries.values().next().value;
            if (!oldest) break;
            safeCloseHandsEntry(oldest, true);
        }
    }

    function retireHandsInstance(instance, inFlightPromise = null) {
        if (!instance) return;
        const entry = {
            instance,
            retiredAt: performance.now(),
            closed: false,
            timer: null
        };
        retiredHandsEntries.add(entry);
        if (inFlightPromise && typeof inFlightPromise.then === "function") {
            entry.timer = window.setTimeout(() => {
                safeCloseHandsEntry(entry, true);
            }, RETIRED_HANDS_FORCE_CLOSE_MS);
            const onSettled = () => safeCloseHandsEntry(entry, false);
            inFlightPromise.then(onSettled, onSettled);
            evictExcessRetiredHands();
        } else {
            safeCloseHandsEntry(entry, false);
        }
    }

    function detachCurrentHands() {
        const oldHands = hands;
        const oldInference = activeInferenceToken && activeInferenceToken.handsInstance === oldHands
            ? activeInferenceToken
            : null;
        hands = null;
        handsOwnerSessionToken = 0;
        mpReady = false;
        if (pendingInference && (!oldHands || pendingInference.handsInstance === oldHands)) {
            if (pendingInference.capturedFrame) {
                releaseFrozenFrame(pendingInference.capturedFrame);
                pendingInference.capturedFrame = null;
            }
            pendingInference = null;
        }
        if (activeInferenceToken && (!oldHands || activeInferenceToken.handsInstance === oldHands)) {
            if (activeInferenceToken.capturedFrame) {
                releaseFrozenFrame(activeInferenceToken.capturedFrame);
                activeInferenceToken.capturedFrame = null;
            }
            activeInferenceToken = null;
        }
        if (oldHands) {
            retireHandsInstance(oldHands, oldInference?.promise || null);
        }
    }

    async function ensureMediaPipeForSession(sessionToken, targetDeviceId, targetEpoch) {
        let createdInstance = null;
        try {
            if (!window.Hands) {
                await loadScript(`${LOCAL_MP_BASE}/hands.js`);
            }
            if (sessionToken !== camSessionToken || !active || !isContextStillValid(targetDeviceId, targetEpoch)) {
                return null;
            }
            if (!window.Hands) return null;
            const instance = new window.Hands({
                locateFile: (file) => `${LOCAL_MP_BASE}/${file}`
            });
            createdInstance = instance;
            handsCreatedCount += 1;
            const initOpts = buildHandsOptions();
            instance.setOptions(initOpts);
            instance.onResults((results) => {
                // 按会话独立实例隔离：闭包永久绑定 (sessionToken, instance)，且每个 inferToken 仅允许消费一次
                if (
                    !active ||
                    sessionToken !== camSessionToken ||
                    instance !== hands ||
                    handsOwnerSessionToken !== sessionToken
                ) {
                    return;
                }
                const token = pendingInference;
                if (
                    !token ||
                    token.received ||
                    token.sessionToken !== sessionToken ||
                    token.handsInstance !== instance ||
                    token.sourceId !== camSourceId ||
                    !isContextStillValid(token.deviceId, token.deviceEpoch)
                ) {
                    return;
                }
                token.received = true;
                const lm = results?.multiHandLandmarks?.[0] || null;
                drawOverlay(lm);
                let gesture = null;
                let brightness = null;
                let confidence = 0;
                if (lm) {
                    const score = results?.multiHandedness?.[0]?.score;
                    const res = classifyLandmarks(lm);
                    gesture = res.gesture;
                    brightness = res.brightness;
                    confidence = Number.isFinite(score) ? Number(score.toFixed(2)) : 0;
                    updateDiagHud(res.diag, res.gesture, res.brightness);
                } else {
                    updateDiagHud(null, null, null);
                }

                // 释放上一条未被在途请求引用的冻结帧，防止内存堆积（R3）
                const prevFrame = latestObservation?.capturedFrame || null;
                if (prevFrame && prevFrame !== token.capturedFrame && !Array.from(inFlightFrameCache.values()).includes(prevFrame)) {
                    releaseFrozenFrame(prevFrame);
                }
                obsSeq += 1;
                latestObservation = {
                    obsSeq,
                    gesture,
                    brightness,
                    confidence,
                    capturedFrame: token.capturedFrame,
                    sessionToken: token.sessionToken,
                    sourceId: token.sourceId,
                    deviceId: token.deviceId,
                    deviceEpoch: token.deviceEpoch
                };
                // 该帧所有权已移交给 latestObservation
                token.capturedFrame = null;
                lastFreshInferenceAt = performance.now();
                streamHealthy = true;
                staleResetSent = false;
            });

            if (sessionToken !== camSessionToken || !active || !isContextStillValid(targetDeviceId, targetEpoch)) {
                retireHandsInstance(instance, null);
                return null;
            }
            hands = instance;
            handsOwnerSessionToken = sessionToken;
            lastAppliedOptions = { ...initOpts };
            mpReady = true;
            return instance;
        } catch (err) {
            if (createdInstance && createdInstance !== hands) {
                retireHandsInstance(createdInstance, null);
            }
            // 旧初始化迟到失败时严禁覆盖新会话已就绪的 Hands 实例
            if (sessionToken === camSessionToken) {
                mpReady = false;
                hands = null;
                handsOwnerSessionToken = 0;
            }
            console.warn("[SmartLamp] MediaPipe JS load failed:", err);
            return null;
        }
    }

    function isVideoStreamLive(video) {
        if (!video) return false;
        if (Number(video.readyState || 0) < 2) return false;
        if (video.ended) return false;
        if (stream && typeof stream.getVideoTracks === "function") {
            const tracks = stream.getVideoTracks();
            if (!tracks || tracks.length === 0) return false;
            if (!tracks.some((t) => t.readyState === "live" && !t.muted)) return false;
        }
        return true;
    }

    // 严格帧新鲜度判定（R2）：支持 rVFC 时只认真实新呈现视频帧，绝不穿透回退看 currentTime
    function checkVideoFrameFresh(video, now) {
        if (usingRvfc) {
            if (videoFrameCounter > lastProcessedRvfc) {
                lastProcessedRvfc = videoFrameCounter;
                lastFrameAdvanceAt = now;
                if (Number.isFinite(video.currentTime)) {
                    lastObservedVideoTime = video.currentTime;
                }
                return true;
            }
            return false;
        }
        // 仅在浏览器不支持 requestVideoFrameCallback 时回退到媒体时间推进
        if (typeof video.currentTime === "number" && Number.isFinite(video.currentTime)) {
            if (lastObservedVideoTime < 0) {
                lastObservedVideoTime = video.currentTime;
                lastFrameAdvanceAt = now;
                return video.currentTime > 0 || !video.paused;
            }
            if (video.currentTime !== lastObservedVideoTime) {
                lastObservedVideoTime = video.currentTime;
                lastFrameAdvanceAt = now;
                return true;
            }
            return false;
        }
        return false;
    }

    async function sendInactiveResetOnce(sessionToken, reasonLabel) {
        if (staleResetSent) return;
        staleResetSent = true;
        streamHealthy = false;
        currentFps = 0;
        clearLocalGestureVisuals(reasonLabel || "视频流中断");
        syncCamButtons();
        if (!active || sessionToken !== camSessionToken || !camSourceId) return;
        if (!isContextStillValid(camSourceDeviceId, camSourceEpoch)) return;
        const targetDeviceId = camSourceDeviceId;
        const targetEpoch = camSourceEpoch;
        const frameMeta = allocateCamFrameMeta();
        try {
            camHasReportedToServer = true;
            const payload = {
                device_id: targetDeviceId,
                gesture: null,
                active: false,
                confidence: 0,
                fps: 0,
                camera_ready: false,
                ...frameMeta
            };
            const res = await api().post("/api/vision/client_gesture", payload);
            if (active && sessionToken === camSessionToken && isContextStillValid(targetDeviceId, targetEpoch) && res?.state) {
                api().render(res.state, { expectedEpoch: targetEpoch });
            }
        } catch (err) {
            if (err?.status === 409) {
                api()?.handleDeviceMismatch409?.(err.body, targetEpoch);
            }
            console.warn("[SmartLamp] stale camera reset failed:", err);
        }
    }

    function isSosSourceStillActive(sessionToken, sourceId, deviceId, deviceEpoch) {
        return Boolean(
            active &&
            sessionToken != null &&
            sessionToken === camSessionToken &&
            sourceId &&
            sourceId === camSourceId &&
            isContextStillValid(deviceId, deviceEpoch)
        );
    }

    function matchesSosSnapshotIdentity(snap, op) {
        if (!snap || !op) return false;
        return (
            snap.sessionToken === op.sessionToken &&
            snap.sourceId === op.sourceId &&
            snap.eventId === op.eventId &&
            snap.deviceId === op.deviceId &&
            snap.deviceEpoch === op.deviceEpoch
        );
    }

    function isSosUploadOwner(op) {
        return Boolean(
            op &&
            activeSosUploadToken === op &&
            isSosSourceStillActive(op.sessionToken, op.sourceId, op.deviceId, op.deviceEpoch)
        );
    }

    function clearFailedSosRetry(options = {}) {
        const { forceResetBanner = false } = options;
        sosUploadOpSeq += 1;
        activeSosUploadToken = null;
        lastFailedSosSnapshot = null;
        if (forceResetBanner || sosUploadState === "failed" || sosUploadState === "uploading") {
            updateSosUploadBanner("idle", "", false);
        }
    }

    // R3：严格绑定有效 event_id、摄像头来源会话与原冻结触发帧的 SOS 上传（绝不退化为无 ID 相册上传，绝不补发报警）
    async function uploadSosSnapshot(params) {
        const {
            eventId = null,
            deviceId = null,
            sourceId = null,
            frameId = null,
            deviceEpoch = null,
            sessionToken = null,
            imageBase64 = null
        } = params || {};

        if (!deviceId || !isSosSourceStillActive(sessionToken, sourceId, deviceId, deviceEpoch)) {
            return false;
        }
        if (typeof eventId !== "string" || !eventId.trim()) {
            updateSosUploadBanner("failed", "SOS 响应缺少有效 event_id，未执行自动抓拍上传", false);
            return false;
        }
        const cleanEventId = eventId.trim();
        const myOp = {
            opId: ++sosUploadOpSeq,
            sessionToken,
            sourceId,
            eventId: cleanEventId,
            deviceId,
            deviceEpoch,
            frameId
        };
        activeSosUploadToken = myOp;

        if (lastFailedSosSnapshot && !matchesSosSnapshotIdentity(lastFailedSosSnapshot, myOp)) {
            lastFailedSosSnapshot = null;
        }

        if (!imageBase64 || estimateBase64Bytes(imageBase64) > MAX_SNAPSHOT_BYTES) {
            if (isSosUploadOwner(myOp)) {
                lastFailedSosSnapshot = null;
                activeSosUploadToken = null;
                updateSosUploadBanner("no_frame", "SOS 报警已触发，但无可用触发帧画面（或图片超 2 MiB，未上传）", false);
                api().toast("SOS 报警已触发，无可用触发帧可上传现场图");
            }
            return false;
        }

        updateSosUploadBanner("uploading", "SOS 报警已触发，正在上传触发时刻原始帧...", false);
        const payload = {
            device_id: deviceId,
            event_id: cleanEventId,
            image_base64: imageBase64
        };
        try {
            const res = await api().post("/api/snapshot", payload);
            if (!isSosUploadOwner(myOp)) {
                if (isContextStillValid(deviceId, deviceEpoch)) {
                    api().loadSnapshots?.();
                }
                return false;
            }
            lastFailedSosSnapshot = null;
            activeSosUploadToken = null;
            updateSosUploadBanner(
                "uploaded",
                `SOS 触发帧已归档：${res.url || "已落盘"}（若超出 2s 窗口仅作存档，通知送达以服务端状态为准）`,
                false
            );
            api().toast("SOS 触发帧抓拍已归档");
            api().loadSnapshots?.();
            return true;
        } catch (err) {
            if (err?.status === 409) {
                if (api()?.getDeviceEpoch?.() === deviceEpoch) {
                    clearFailedSosRetry({ forceResetBanner: true });
                    api()?.handleDeviceMismatch409?.(err.body, deviceEpoch);
                }
                return false;
            }
            if (err?.status === 401) {
                if (api()?.isSyncHalted?.() || isSosUploadOwner(myOp)) {
                    clearFailedSosRetry({ forceResetBanner: true });
                }
                return false;
            }
            // 停流/换源/切灯或已被同源新事件接管后晚到的上传失败：严禁篡改缓存、横幅或弹窗
            if (!isSosUploadOwner(myOp)) {
                return false;
            }
            activeSosUploadToken = null;
            const reason = err?.message || "网络或服务器异常";
            const nonRetryable = err?.status === 400 || err?.status === 404;
            if (nonRetryable) {
                lastFailedSosSnapshot = null;
                updateSosUploadBanner("failed", `SOS 抓拍关联失败（${reason}），未重复报警`, false);
            } else {
                lastFailedSosSnapshot = {
                    imageBase64,
                    eventId: cleanEventId,
                    deviceId,
                    sourceId,
                    frameId,
                    deviceEpoch,
                    sessionToken,
                    opId: myOp.opId
                };
                updateSosUploadBanner("failed", `SOS 触发帧上传失败（${reason}），可重试仅传原图，绝不重复报警`, true);
            }
            api().toast(`SOS 现场图上传失败：${reason}`);
            console.warn("[SmartLamp] SOS snapshot upload failed:", err);
            return false;
        }
    }

    async function reportGestureTick(sessionToken) {
        if (!active || sessionToken !== camSessionToken) return;
        const obs = latestObservation;
        if (!streamHealthy || !obs || obs.obsSeq <= lastReportedObsSeq) return;
        if (obs.sessionToken !== sessionToken || obs.sourceId !== camSourceId) return;
        if (!isContextStillValid(obs.deviceId, obs.deviceEpoch)) return;
        if (activeReportToken && activeReportToken.sessionToken === sessionToken) return;

        const now = performance.now();
        const minGap = obs.gesture === "pinch_dim" ? PINCH_REPORT_INTERVAL_MS : NORMAL_REPORT_INTERVAL_MS;
        if (now - lastReportAt < minGap) return;

        const targetDeviceId = obs.deviceId;
        const targetEpoch = obs.deviceEpoch;
        const frameMeta = allocateCamFrameMeta();
        const frameKey = `${targetDeviceId}|${frameMeta.source_id}|${frameMeta.frame_id}`;
        const boundFrame = obs.capturedFrame || null;
        if (boundFrame) {
            retainInFlightFrame(frameKey, boundFrame);
        }

        const payload = {
            device_id: targetDeviceId,
            gesture: obs.gesture,
            active: Boolean(obs.gesture),
            confidence: obs.confidence,
            fps: Number(currentFps.toFixed(1)),
            camera_ready: true,
            ...frameMeta
        };
        if (obs.gesture === "pinch_dim" && obs.brightness !== null) {
            payload.brightness = obs.brightness;
        }

        const myReportToken = { sessionToken, frameKey };
        lastReportAt = now;
        lastReportedObsSeq = obs.obsSeq;
        activeReportToken = myReportToken;
        camHasReportedToServer = true;
        const sentAt = performance.now();

        try {
            const res = await api().post("/api/vision/client_gesture", payload);
            const rttMs = performance.now() - sentAt;

            // 上下文失效或切灯/停镜头后，直接丢弃迟到响应并释放绑定帧
            if (
                !active ||
                sessionToken !== camSessionToken ||
                frameMeta.source_id !== camSourceId ||
                !isContextStillValid(targetDeviceId, targetEpoch)
            ) {
                const staleFrame = inFlightFrameCache.get(frameKey);
                inFlightFrameCache.delete(frameKey);
                if (staleFrame && staleFrame !== latestObservation?.capturedFrame) {
                    releaseFrozenFrame(staleFrame);
                }
                return;
            }

            if (rttMs > CONTINUITY_GAP_MS && payload.active && Number(res?.gesture_progress || 0) === 0 && !res?.triggered) {
                highDelayResetCount += 1;
                updateDiagHud(null, null, null, `网络延迟 ${Math.round(rttMs)}ms（超 300ms 连续性已重置）`);
            }

            if (res?.state) {
                api().render(res.state, { expectedEpoch: targetEpoch });
            }

            // R3 核心：仅当响应实际带非空 event_id 且未被模式门控拦截时，编码并上传本次推理绑定的不可变原始帧
            const rawEventId = typeof res?.event_id === "string" ? res.event_id.trim() : "";
            const triggerFrame = inFlightFrameCache.get(frameKey) || null;
            inFlightFrameCache.delete(frameKey);

            if (rawEventId && !res?.ignored_by_mode) {
                const encodedJpeg = triggerFrame ? encodeFrozenFrameJpeg(triggerFrame) : null;
                if (triggerFrame && triggerFrame !== latestObservation?.capturedFrame) {
                    releaseFrozenFrame(triggerFrame);
                }
                uploadSosSnapshot({
                    eventId: rawEventId,
                    deviceId: targetDeviceId,
                    sourceId: frameMeta.source_id,
                    frameId: frameMeta.frame_id,
                    deviceEpoch: targetEpoch,
                    sessionToken,
                    imageBase64: encodedJpeg
                });
            } else {
                if (triggerFrame && triggerFrame !== latestObservation?.capturedFrame) {
                    releaseFrozenFrame(triggerFrame);
                }
            }
        } catch (err) {
            const failedFrame = inFlightFrameCache.get(frameKey);
            inFlightFrameCache.delete(frameKey);
            if (failedFrame && failedFrame !== latestObservation?.capturedFrame) {
                releaseFrozenFrame(failedFrame);
            }
            if (err?.status === 409) {
                api()?.handleDeviceMismatch409?.(err.body, targetEpoch);
            }
            console.warn("[SmartLamp] client_gesture report failed:", err);
        } finally {
            if (activeReportToken === myReportToken) {
                activeReportToken = null;
            }
        }
    }

    async function frameLoop(sessionToken = camSessionToken) {
        if (!active || sessionToken !== camSessionToken) return;
        const video = $("#clientCamVideo");
        const now = performance.now();

        if (!isContextStillValid(camSourceDeviceId, camSourceEpoch)) {
            stopCamera(false, { sendServerReset: false, silentToast: true, reason: "context_invalid" });
            return;
        }

        if (!mpReady || !hands || handsOwnerSessionToken !== sessionToken) {
            await sendInactiveResetOnce(sessionToken, "识别引擎未就绪");
            if (active && sessionToken === camSessionToken) {
                rafId = window.requestAnimationFrame(() => frameLoop(sessionToken));
            }
            return;
        }

        if (!isVideoStreamLive(video)) {
            await sendInactiveResetOnce(sessionToken, "摄像头停流/轨道中断");
            if (active && sessionToken === camSessionToken) {
                rafId = window.requestAnimationFrame(() => frameLoop(sessionToken));
            }
            return;
        }

        const hasNewFrame = checkVideoFrameFresh(video, now);
        if (!hasNewFrame) {
            if (lastFrameAdvanceAt > 0 && now - lastFrameAdvanceAt >= STALE_FRAME_MS) {
                await sendInactiveResetOnce(sessionToken, "视频画面停滞");
            }
            if (active && sessionToken === camSessionToken) {
                rafId = window.requestAnimationFrame(() => frameLoop(sessionToken));
            }
            return;
        }

        const isCurrentSessionBusy = Boolean(activeInferenceToken && activeInferenceToken.sessionToken === sessionToken);
        if (!isCurrentSessionBusy) {
            const currentHands = hands;
            // R3：推理输入前同步冻结当前视频帧到独立不可变离屏 Canvas
            const frozenFrame = freezeVideoFrame(video);
            if (!frozenFrame) {
                if (active && sessionToken === camSessionToken) {
                    rafId = window.requestAnimationFrame(() => frameLoop(sessionToken));
                }
                return;
            }
            const inferToken = {
                sessionToken,
                handsInstance: currentHands,
                sourceId: camSourceId,
                deviceId: camSourceDeviceId,
                deviceEpoch: camSourceEpoch,
                capturedFrame: frozenFrame,
                received: false,
                promise: null
            };
            activeInferenceToken = inferToken;
            pendingInference = inferToken;
            try {
                const sendPromise = Promise.resolve(currentHands.send({ image: frozenFrame.canvas }));
                inferToken.promise = sendPromise;
                await sendPromise;
                if (!active || sessionToken !== camSessionToken || hands !== currentHands) {
                    return;
                }
                if (inferToken.received) {
                    processedFramesInWindow += 1;
                    const tNow = performance.now();
                    if (tNow - fpsWindowStart >= 1000) {
                        currentFps = (processedFramesInWindow * 1000) / (tNow - fpsWindowStart);
                        processedFramesInWindow = 0;
                        fpsWindowStart = tNow;
                    }
                    // 非阻塞触发单飞上报（由 activeReportToken 保证不并发、不积压），避免网络延迟拖垮本地 30fps 推理与骨架绘制
                    void reportGestureTick(sessionToken);
                } else {
                    await sendInactiveResetOnce(sessionToken, "推理未返回结果");
                }
            } catch (err) {
                console.warn("[SmartLamp] MediaPipe frame inference failed:", err);
                if (active && sessionToken === camSessionToken && hands === currentHands) {
                    await sendInactiveResetOnce(sessionToken, "推理异常，已暂停识别");
                }
            } finally {
                if (inferToken.capturedFrame) {
                    // 未被 onResults 接管时立即释放，避免泄漏
                    releaseFrozenFrame(inferToken.capturedFrame);
                    inferToken.capturedFrame = null;
                }
                if (pendingInference === inferToken) {
                    pendingInference = null;
                }
                if (activeInferenceToken === inferToken) {
                    activeInferenceToken = null;
                }
            }
        }

        if (active && sessionToken === camSessionToken) {
            rafId = window.requestAnimationFrame(() => frameLoop(sessionToken));
        }
    }

    function captureSnapshotBase64() {
        const video = $("#clientCamVideo");
        if (!active || !streamHealthy || !video || !video.videoWidth || Number(video.readyState || 0) < 2) return null;
        const frame = freezeVideoFrame(video);
        if (!frame) return null;
        const b64 = encodeFrozenFrameJpeg(frame);
        releaseFrozenFrame(frame);
        return b64;
    }

    let selectedCameraId = (() => {
        try { return localStorage.getItem(CAM_STORAGE_KEY) || ""; } catch (_) { return ""; }
    })();

    async function refreshCameraList(preferredId = selectedCameraId) {
        if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
        const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
        const select = $("#clientCamSelect");
        if (select) {
            const frag = document.createDocumentFragment();
            const autoOpt = document.createElement("option");
            autoOpt.value = "";
            autoOpt.textContent = "自动物理镜头";
            frag.appendChild(autoOpt);
            devices.forEach((dev, idx) => {
                const opt = document.createElement("option");
                opt.value = dev.deviceId;
                const name = dev.label || `摄像头 #${idx + 1}`;
                opt.textContent = VIRTUAL_CAM_RE.test(name) ? `[虚拟] ${name}` : name;
                frag.appendChild(opt);
            });
            select.replaceChildren(frag);
            if (preferredId && devices.some((d) => d.deviceId === preferredId)) {
                select.value = preferredId;
            } else {
                select.value = "";
            }
        }
        return devices;
    }

    async function pickCameraDeviceId() {
        const devices = await refreshCameraList(selectedCameraId);
        if (selectedCameraId && devices.some((d) => d.deviceId === selectedCameraId)) {
            return selectedCameraId;
        }
        const physical = devices.find((d) => d.label && !VIRTUAL_CAM_RE.test(d.label));
        if (physical) return physical.deviceId;
        const nonVirtual = devices.find((d) => !VIRTUAL_CAM_RE.test(d.label || ""));
        return nonVirtual ? nonVirtual.deviceId : (devices[0]?.deviceId || "");
    }

    function syncCamButtons() {
        const hdr = $("#headerClientCamBtn");
        if (hdr) {
            hdr.classList.toggle("active", active && mpReady);
            hdr.textContent = active ? (mpReady ? "关闭本机镜头" : "停止镜头(引擎未就绪)") : "开启本机镜头";
        }
        $("#visionDiagBar")?.classList.toggle("hidden", !active && !lastClaimNotice);
        window.__SMARTLAMP_CLIENT_CAM__ = Boolean(active && mpReady && streamHealthy);
    }

    function releaseTracks(targetStream) {
        if (!targetStream) return;
        try {
            targetStream.getTracks().forEach((t) => {
                try { t.stop(); } catch (_) {}
            });
        } catch (_) {}
    }

    function detachVideoFrameCallback(video) {
        if (video && rvfcHandle !== null && typeof video.cancelVideoFrameCallback === "function") {
            try { video.cancelVideoFrameCallback(rvfcHandle); } catch (_) {}
        }
        rvfcHandle = null;
        usingRvfc = false;
    }

    function attachVideoFrameCallback(video, sessionToken) {
        detachVideoFrameCallback(video);
        if (!video || typeof video.requestVideoFrameCallback !== "function") {
            usingRvfc = false;
            return;
        }
        usingRvfc = true;
        const onVideoFrame = () => {
            if (!active || sessionToken !== camSessionToken) return;
            videoFrameCounter += 1;
            rvfcHandle = video.requestVideoFrameCallback(onVideoFrame);
        };
        rvfcHandle = video.requestVideoFrameCallback(onVideoFrame);
    }

    function bindTrackLifecycle(targetStream, sessionToken) {
        if (!targetStream || typeof targetStream.getVideoTracks !== "function") return;
        targetStream.getVideoTracks().forEach((track) => {
            track.addEventListener("ended", () => {
                if (sessionToken === camSessionToken && active) {
                    sendInactiveResetOnce(sessionToken, "摄像头轨道已结束");
                    api().toast("检测到摄像头视频轨道已断开，已自动清零手势状态");
                }
            });
            track.addEventListener("mute", () => {
                if (sessionToken === camSessionToken && active) {
                    sendInactiveResetOnce(sessionToken, "摄像头视频轨道被静音/挂起");
                }
            });
        });
    }

    async function openCameraStream(deviceId) {
        const videoConstraints = { width: { ideal: 640 }, height: { ideal: 480 } };
        if (deviceId) {
            videoConstraints.deviceId = { exact: deviceId };
        }
        try {
            return await navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio: false });
        } catch (err) {
            if (deviceId) {
                throw err;
            }
            return await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
        }
    }

    function resetFreshnessCounters(options = {}) {
        const { clearFailedRetry = false } = options;
        videoFrameCounter = 0;
        lastProcessedRvfc = 0;
        lastObservedVideoTime = -1;
        lastFrameAdvanceAt = performance.now();
        lastFreshInferenceAt = 0;
        obsSeq = 0;
        lastReportedObsSeq = 0;
        staleResetSent = false;
        streamHealthy = false;
        activeInferenceToken = null;
        activeReportToken = null;
        processedFramesInWindow = 0;
        fpsWindowStart = performance.now();
        currentFps = 0;
        clearFrozenFrameCaches({ clearFailedRetry });
        clearLocalGestureVisuals(null);
    }

    function cleanupFailedCameraStart(sessionToken, prevMeta, toastMsg = null) {
        // 严格核实会话归属，旧启动失败绝不得触碰新会话的 stream/active/camSourceId/Hands
        if (sessionToken !== camSessionToken) return;
        const video = $("#clientCamVideo");
        active = false;
        streamHealthy = false;
        camSourceId = null;
        camSourceDeviceId = null;
        camHasReportedToServer = false;
        window.__SMARTLAMP_CLIENT_CAM__ = false;
        detachCurrentHands();
        detachVideoFrameCallback(video);
        if (rafId) {
            window.cancelAnimationFrame(rafId);
            rafId = null;
        }
        releaseTracks(stream);
        stream = null;
        resetFreshnessCounters({ clearFailedRetry: true });
        clearFailedSosRetry();
        if (video) {
            video.srcObject = null;
            video.classList.add("hidden");
        }
        $("#clientCamOverlay")?.classList.add("hidden");
        $("#visionFallback")?.classList.remove("hidden");
        syncCamButtons();
        if (
            prevMeta &&
            prevMeta.prevActive &&
            prevMeta.prevHadReported &&
            prevMeta.prevSourceId &&
            prevMeta.prevDeviceId &&
            isContextStillValid(prevMeta.prevDeviceId, prevMeta.prevEpoch)
        ) {
            api().post("/api/vision/client_gesture", {
                device_id: prevMeta.prevDeviceId,
                gesture: null,
                active: false,
                camera_ready: false,
                fps: 0,
                confidence: 0,
                source_id: prevMeta.prevSourceId,
                frame_id: prevMeta.prevClosingFrameId
            }).catch(() => {});
        }
        if (toastMsg) {
            api().toast(toastMsg);
        }
    }

    async function startCamera(explicitDeviceId = null) {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            api().toast("当前纯 HTTP 公网地址被浏览器禁用了摄像头：请使用配套 SmartLamp Hub 桌面软件或 HTTPS 域名开启！");
            return false;
        }
        const ctx = getConfirmedContext();
        if (!ctx.writable || !ctx.deviceId) {
            api().toast("当前目标设备尚未确认或正在冲突恢复中，暂不能开启本机镜头");
            return false;
        }

        // 硬互斥：开启本机镜头前立即停止手动调试控制
        stopManualControls(false);

        const prevMeta = {
            prevActive: active,
            prevSourceId: camSourceId,
            prevDeviceId: camSourceDeviceId,
            prevEpoch: camSourceEpoch,
            prevHadReported: camHasReportedToServer,
            prevClosingFrameId: camNextFrameId
        };

        // 开启/切换镜头立即分配全新跨页面唯一 source_id 且 frame_id 从 0 起算（R2）
        const sessionToken = ++camSessionToken;
        const sessionDeviceId = ctx.deviceId;
        const sessionEpoch = ctx.deviceEpoch;
        active = false;
        streamHealthy = false;
        camSourceId = generateSourceId("cam");
        camNextFrameId = 0;
        camSourceDeviceId = sessionDeviceId;
        camSourceEpoch = sessionEpoch;
        camHasReportedToServer = false;
        lastClaimNotice = "";

        if (rafId) {
            window.cancelAnimationFrame(rafId);
            rafId = null;
        }
        const video = $("#clientCamVideo");
        detachVideoFrameCallback(video);
        detachCurrentHands();
        releaseTracks(stream);
        stream = null;
        resetFreshnessCounters({ clearFailedRetry: true });
        clearFailedSosRetry();
        syncCamButtons();

        const isStillCurrent = () => sessionToken === camSessionToken && isContextStillValid(sessionDeviceId, sessionEpoch);

        let targetId = explicitDeviceId;
        if (targetId === null) {
            try {
                targetId = await pickCameraDeviceId();
            } catch (err) {
                if (sessionToken !== camSessionToken) return false;
                cleanupFailedCameraStart(sessionToken, prevMeta, `无法枚举本机摄像头：${err.message || "请检查设备权限"}`);
                return false;
            }
            if (!isStillCurrent()) {
                if (sessionToken === camSessionToken) {
                    cleanupFailedCameraStart(sessionToken, prevMeta, null);
                }
                return false;
            }
        }

        let ownedStream = null;
        try {
            ownedStream = await openCameraStream(targetId);
        } catch (err) {
            if (sessionToken !== camSessionToken) {
                // 旧启动请求迟到失败，绝不干扰新会话状态
                return false;
            }
            cleanupFailedCameraStart(sessionToken, prevMeta, `无法打开本机摄像头：${err.message || "请检查权限或切换其他镜头"}`);
            return false;
        }

        if (!isStillCurrent()) {
            releaseTracks(ownedStream);
            ownedStream = null;
            if (sessionToken === camSessionToken) {
                cleanupFailedCameraStart(sessionToken, prevMeta, null);
            }
            return false;
        }

        const currentTrackId = ownedStream.getVideoTracks()[0]?.getSettings?.().deviceId || targetId;
        let allCams = [];
        try {
            allCams = await refreshCameraList(selectedCameraId || currentTrackId);
        } catch (_) {
            allCams = [];
        }
        if (!isStillCurrent()) {
            releaseTracks(ownedStream);
            ownedStream = null;
            if (sessionToken === camSessionToken) {
                cleanupFailedCameraStart(sessionToken, prevMeta, null);
            }
            return false;
        }

        if (!selectedCameraId && explicitDeviceId === null) {
            const curCam = allCams.find((d) => d.deviceId === currentTrackId);
            const physical = allCams.find((d) => d.label && !VIRTUAL_CAM_RE.test(d.label));
            if (curCam && VIRTUAL_CAM_RE.test(curCam.label || "") && physical && physical.deviceId !== currentTrackId) {
                let physStream = null;
                try {
                    physStream = await openCameraStream(physical.deviceId);
                } catch (_) {
                    physStream = null;
                }
                if (!isStillCurrent()) {
                    releaseTracks(physStream);
                    releaseTracks(ownedStream);
                    ownedStream = null;
                    if (sessionToken === camSessionToken) {
                        cleanupFailedCameraStart(sessionToken, prevMeta, null);
                    }
                    return false;
                }
                if (physStream) {
                    releaseTracks(ownedStream);
                    ownedStream = physStream;
                    if ($("#clientCamSelect")) $("#clientCamSelect").value = physical.deviceId;
                }
            }
        }

        if (!isStillCurrent()) {
            releaseTracks(ownedStream);
            ownedStream = null;
            if (sessionToken === camSessionToken) {
                cleanupFailedCameraStart(sessionToken, prevMeta, null);
            }
            return false;
        }

        stream = ownedStream;
        bindTrackLifecycle(ownedStream, sessionToken);

        const overlay = $("#clientCamOverlay");
        const fallback = $("#visionFallback");
        const serverFeed = $("#videoFeed");
        if (video) {
            video.srcObject = ownedStream;
            try {
                await video.play();
            } catch (err) {
                if (sessionToken !== camSessionToken) {
                    if (ownedStream && ownedStream !== stream) {
                        releaseTracks(ownedStream);
                    }
                    return false;
                }
                if (ownedStream && ownedStream !== stream) {
                    releaseTracks(ownedStream);
                }
                cleanupFailedCameraStart(sessionToken, prevMeta, `摄像头画面启动失败：${err.message || "无法播放视频流"}`);
                return false;
            }
        }
        if (!isStillCurrent()) {
            if (sessionToken === camSessionToken) {
                cleanupFailedCameraStart(sessionToken, prevMeta, null);
            } else if (ownedStream && ownedStream !== stream) {
                releaseTracks(ownedStream);
            }
            return false;
        }

        active = true;
        serverFeed?.classList.add("hidden");
        fallback?.classList.add("hidden");
        video?.classList.remove("hidden");
        overlay?.classList.remove("hidden");
        syncCamButtons();

        api().toast(prevMeta.prevActive ? "正在切换摄像头并分配全新手势来源..." : "本机摄像头已启动，正在加载离线 21 点手势识别引擎...");
        const createdHands = await ensureMediaPipeForSession(sessionToken, sessionDeviceId, sessionEpoch);
        if (sessionToken !== camSessionToken || !active || !isContextStillValid(sessionDeviceId, sessionEpoch)) {
            if (createdHands && createdHands !== hands) {
                retireHandsInstance(createdHands, null);
            }
            if (sessionToken === camSessionToken) {
                await stopCamera(false, { sendServerReset: false, silentToast: true, reason: "start_aborted" });
            } else if (ownedStream && ownedStream !== stream) {
                releaseTracks(ownedStream);
            }
            return false;
        }

        if (!createdHands) {
            await stopCamera(false, { sendServerReset: false, silentToast: true, reason: "mediapipe_load_failed" });
            api().toast("离线手势模型加载失败，已停止摄像头并释放轨道，请检查 /static/vendor/mediapipe/");
            return false;
        }

        // 宣告本页获得该设备的新摄像头控制权，通知同会话旧标签页礼让停机（R2）
        broadcastSourceClaim("camera", camSourceDeviceId, camSourceId);

        attachVideoFrameCallback(video, sessionToken);
        streamHealthy = isVideoStreamLive(video);
        syncCamButtons();
        api().toast(prevMeta.prevActive ? "已切换摄像头，手势识别重新计时" : "离线 21 点手势识别已就绪（零外网 CDN · 零云端视频流量）");
        frameLoop(sessionToken);
        return true;
    }

    async function stopCamera(isUnloading = false, options = {}) {
        const { sendServerReset = true, silentToast = false, reason = "manual_stop" } = options;
        const wasActive = active || Boolean(stream);
        const closingSourceId = camSourceId;
        const closingDeviceId = camSourceDeviceId;
        const closingEpoch = camSourceEpoch;
        const closingHadReported = camHasReportedToServer;
        const closingFrameMeta = closingSourceId ? allocateCamFrameMeta() : null;

        camSessionToken += 1;
        camSourceId = null;
        camSourceDeviceId = null;
        camHasReportedToServer = false;
        active = false;
        streamHealthy = false;
        window.__SMARTLAMP_CLIENT_CAM__ = false;

        if (rafId) {
            window.cancelAnimationFrame(rafId);
            rafId = null;
        }
        const video = $("#clientCamVideo");
        const overlay = $("#clientCamOverlay");
        detachVideoFrameCallback(video);
        detachCurrentHands();
        releaseTracks(stream);
        stream = null;
        resetFreshnessCounters({ clearFailedRetry: true });
        clearFailedSosRetry({
            forceResetBanner: reason === "conflict_409" || reason === "device_changed" || reason === "teardown"
        });

        if (video) {
            video.srcObject = null;
            video.classList.add("hidden");
        }
        overlay?.classList.add("hidden");
        $("#visionFallback")?.classList.remove("hidden");
        syncCamButtons();

        if (!wasActive || !sendServerReset || !closingSourceId || !closingDeviceId || !closingFrameMeta) {
            return;
        }
        if (!closingHadReported && !isUnloading) {
            return;
        }

        const resetPayload = {
            device_id: closingDeviceId,
            gesture: null,
            active: false,
            camera_ready: false,
            fps: 0,
            confidence: 0,
            ...closingFrameMeta
        };
        if (isUnloading && navigator.sendBeacon) {
            try {
                navigator.sendBeacon(
                    "/api/vision/client_gesture",
                    new Blob([JSON.stringify(resetPayload)], { type: "application/json" })
                );
            } catch (_) {}
            return;
        }
        try {
            const res = await api().post("/api/vision/client_gesture", resetPayload);
            if (isContextStillValid(closingDeviceId, closingEpoch) && res?.state) {
                api().render(res.state, { expectedEpoch: closingEpoch });
            }
        } catch (err) {
            console.warn("[SmartLamp] stopCamera reset failed:", err);
        }
        if (!silentToast) api().toast("已关闭本机摄像头");
    }

    // ---------------------- 真机/后端手势链路调试台（FE04 + R2 与摄像头硬互斥） ----------------------
    function isManualDebugArmed() {
        return Boolean($("#manualDebugArmCheckbox")?.checked);
    }

    function isManualSosArmed() {
        return isManualDebugArmed() && Boolean($("#manualSosUnlockCheckbox")?.checked);
    }

    function syncManualDebugLocks(state = null) {
        const armed = isManualDebugArmed();
        const sosArmed = isManualSosArmed();
        const sosBox = $("#manualSosUnlockCheckbox");
        if (sosBox) {
            sosBox.disabled = !armed;
            if (!armed) sosBox.checked = false;
        }
        document.querySelectorAll(".hold-sim-btn").forEach((btn) => {
            const isSos = btn.dataset.holdGesture === "fist_sos";
            btn.disabled = isSos ? !sosArmed : !armed;
        });
        const pinchSlider = $("#manualPinchSlider");
        if (pinchSlider) pinchSlider.disabled = !armed;

        const banner = $("#manualDebugTargetBanner");
        const st = state || api()?.getLatestState?.();
        if (banner && st) {
            const dev = (st.devices || []).find((d) => d.id === st.active_device_id);
            const devName = dev ? `${dev.name} (${dev.id})` : (st.active_device_id || "未知设备");
            const isReal = Boolean(st.links && !st.links.demo_mode);
            banner.textContent = isReal
                ? `⚠️ 当前目标：${devName} · 在线真机（解锁后将向真实台灯下发手势，与本机镜头互斥）`
                : `当前目标：${devName} · 离线仿真链路（仍会触发后端手势状态机，与本机镜头互斥）`;
            banner.classList.toggle("is-real-hardware", isReal);
        }
        if (!armed) {
            stopManualControls(true);
        } else if (!sosArmed && activeManualSession?.kind === "hold" && activeManualSession?.gesture === "fist_sos") {
            stopManualHold(true);
        }
    }

    function setManualStatus(text, color = "#94a3b8") {
        const el = $("#manualSimStatus");
        if (el) {
            el.textContent = text;
            el.style.color = color;
        }
    }

    function extractPointerId(event) {
        if (event && typeof event.pointerId === "number" && Number.isFinite(event.pointerId)) {
            return event.pointerId;
        }
        return null;
    }

    function isPointerRejected(event) {
        return Boolean(event && event.pointerType === "mouse" && typeof event.button === "number" && event.button !== 0);
    }

    function doesEventMatchSession(session, event) {
        if (!event) return true;
        const pid = extractPointerId(event);
        if (session.pointerId === null || pid === null) return true;
        return session.pointerId === pid;
    }

    function isManualSessionStillValid(session) {
        if (!session || activeManualSession !== session || session.opId !== manualOpSeq) return false;
        if (document.hidden) return false;
        if (!isManualDebugArmed()) return false;
        if (session.kind === "hold" && session.gesture === "fist_sos" && !isManualSosArmed()) return false;
        if (!session.targetEl || !session.targetEl.isConnected || session.targetEl.disabled) return false;
        if (active || stream || camSourceId) return false;
        if (!isContextStillValid(session.deviceId, session.deviceEpoch)) return false;
        if (session.state === "active" && (!session.sourceId || session.sourceId !== manualSourceId)) return false;
        return true;
    }

    async function sendManualClientGesture(payload, reqSeq, sourceMeta, targetDeviceId, targetEpoch, startedAt = 0) {
        if (!targetDeviceId || !sourceMeta) return null;
        try {
            const body = {
                device_id: targetDeviceId,
                ...payload,
                ...sourceMeta
            };
            const res = await api().post("/api/vision/client_gesture", body);
            if (reqSeq !== manualRequestSeq || !isContextStillValid(targetDeviceId, targetEpoch)) return null;
            if (res?.state) api().render(res.state, { expectedEpoch: targetEpoch });
            if (res?.triggered) {
                setManualStatus(`已触发 → ${res.action || res.triggered}`, res.ignored_by_mode ? "#f59e0b" : "#10b981");
                api().toast(res.ignored_by_mode
                    ? "当前非「视觉手势」模式，动作已被模式门控拦截"
                    : `后端手势链路已触发：${res.action || res.triggered}`);
                if (typeof res.event_id === "string" && res.event_id.trim() && !res.ignored_by_mode) {
                    // 手动调试与摄像头硬互斥，不现抓实时视频冒充触发帧
                    updateSosUploadBanner("no_frame", "手动调试触发 SOS，无摄像头触发帧（未上传现场图）", false);
                }
            } else if (payload.active) {
                const pct = Math.round((res?.gesture_progress || 0) * 100);
                const ms = startedAt > 0 ? Math.round(performance.now() - startedAt) : 0;
                setManualStatus(`按住 ${ms}ms · 进度 ${pct}%`, "#38bdf8");
            }
            return res;
        } catch (err) {
            if (err?.status === 409) {
                api()?.handleDeviceMismatch409?.(err.body, targetEpoch);
            }
            if (reqSeq === manualRequestSeq) {
                setManualStatus(err.message || "上报失败", "#f43f5e");
            }
            return null;
        }
    }

    function finishManualSession(options = {}) {
        const { kind = null, releaseServer = false, event = null, targetEl = null, statusText = null } = options;
        const session = activeManualSession;
        if (!session) return false;
        if (kind && session.kind !== kind) return false;
        if (targetEl && session.targetEl !== targetEl) return false;
        if (event && !doesEventMatchSession(session, event)) return false;

        if (session.timer) {
            window.clearInterval(session.timer);
            session.timer = null;
        }
        if (session.kind === "hold" && session.targetEl) {
            session.targetEl.classList.remove("holding");
        }

        const wasActive = session.state === "active";
        const closingSourceId = wasActive ? session.sourceId : null;
        const closingDeviceId = session.deviceId;
        const closingEpoch = session.deviceEpoch;
        const closingKind = session.kind;
        const closingStartedAt = session.startedAt;
        const closingFrameMeta = (wasActive && closingSourceId && closingSourceId === manualSourceId)
            ? allocateManualFrameMeta()
            : null;

        activeManualSession = null;
        manualOpSeq += 1;
        manualRequestSeq += 1;
        if (closingSourceId && manualSourceId === closingSourceId) {
            manualSourceId = null;
            manualSourceDeviceId = null;
        }

        if (releaseServer && wasActive && closingFrameMeta && closingDeviceId && isContextStillValid(closingDeviceId, closingEpoch)) {
            const seq = manualRequestSeq;
            setManualStatus(statusText || (closingKind === "pinch" ? "手动捏合结束" : "已松手归零"), "#94a3b8");
            sendManualClientGesture(
                { gesture: null, active: false, camera_ready: false, confidence: 0, fps: 0 },
                seq,
                closingFrameMeta,
                closingDeviceId,
                closingEpoch,
                closingStartedAt
            );
        } else if (!wasActive && releaseServer) {
            setManualStatus(closingKind === "pinch" ? "已取消手动捏合" : "已取消按住", "#94a3b8");
        }
        return true;
    }

    function stopManualHold(releaseServer = true, event = null, targetEl = null) {
        return finishManualSession({ kind: "hold", releaseServer, event, targetEl });
    }

    function stopManualPinch(releaseServer = true, event = null, targetEl = null) {
        return finishManualSession({ kind: "pinch", releaseServer, event, targetEl });
    }

    function stopManualControls(releaseServer = false) {
        return finishManualSession({ kind: null, releaseServer });
    }

    async function ensureCameraStoppedForManual() {
        if (active || stream || camSourceId) {
            const wasLive = active || Boolean(stream);
            await stopCamera(false, { sendServerReset: wasLive, silentToast: true, reason: "manual_takeover" });
            if (wasLive) {
                api()?.toast?.("已进入手动手势调试，本机镜头已停止（调试结束后请重新开启镜头）");
            }
        }
    }

    async function startManualHold(btn, event = null) {
        if (!btn || btn.disabled || isPointerRejected(event) || document.hidden) return false;
        const gesture = btn.dataset.holdGesture;
        if (!isManualDebugArmed()) {
            api().toast("请先勾选确认解锁「真机手势链路调试台」");
            return false;
        }
        if (gesture === "fist_sos" && !isManualSosArmed()) {
            api().toast("SOS 真机测试需额外勾选解锁，以防误发真实报警通知");
            return false;
        }
        const ctx = getConfirmedContext();
        if (!ctx.writable || !ctx.deviceId) {
            api().toast("目标设备未确认或正在恢复冲突，已禁止手动调试上报");
            return false;
        }

        // 先终止任何既有手动活动（另一次接管），随后在任何 await 前同步登记操作身份与指针
        if (activeManualSession) {
            finishManualSession({ releaseServer: false });
        }
        const opId = ++manualOpSeq;
        const session = {
            opId,
            kind: "hold",
            state: "preparing",
            pointerId: extractPointerId(event),
            targetEl: btn,
            gesture,
            deviceId: ctx.deviceId,
            deviceEpoch: ctx.deviceEpoch,
            sourceId: null,
            startedAt: performance.now(),
            timer: null,
            hasReported: false,
            inFlight: false
        };
        activeManualSession = session;

        await ensureCameraStoppedForManual();
        // 每个 await 后重新核验按压身份、解锁、页面可见性、设备上下文与输入源状态
        if (!isManualSessionStillValid(session)) {
            return false;
        }

        session.state = "active";
        session.startedAt = performance.now();
        session.sourceId = generateSourceId("man");
        manualSourceId = session.sourceId;
        manualNextFrameId = 0;
        manualSourceDeviceId = session.deviceId;
        manualSourceEpoch = session.deviceEpoch;
        broadcastSourceClaim("manual", manualSourceDeviceId, manualSourceId);

        const seq = ++manualRequestSeq;
        btn.classList.add("holding");
        const tick = () => {
            if (!isManualSessionStillValid(session) || seq !== manualRequestSeq) {
                if (activeManualSession === session) {
                    finishManualSession({ kind: "hold", releaseServer: true });
                }
                return;
            }
            const meta = allocateManualFrameMeta();
            session.hasReported = true;
            sendManualClientGesture(
                {
                    gesture: session.gesture,
                    active: true,
                    camera_ready: true,
                    confidence: 0.99,
                    fps: 30
                },
                seq,
                meta,
                session.deviceId,
                session.deviceEpoch,
                session.startedAt
            );
        };
        tick();
        if (activeManualSession === session && session.opId === manualOpSeq) {
            session.timer = window.setInterval(tick, NORMAL_REPORT_INTERVAL_MS);
        }
        return true;
    }

    async function startManualPinch(pinchSlider, event = null) {
        if (!pinchSlider || pinchSlider.disabled || isPointerRejected(event) || document.hidden) return false;
        if (!isManualDebugArmed()) return false;
        const ctx = getConfirmedContext();
        if (!ctx.writable || !ctx.deviceId) {
            api().toast("目标设备未确认或正在恢复冲突，已禁止手动捏合上报");
            return false;
        }

        // 先终止任何既有手动活动（另一次接管），随后在任何 await 前同步登记操作身份与指针
        if (activeManualSession) {
            finishManualSession({ releaseServer: false });
        }
        const opId = ++manualOpSeq;
        const session = {
            opId,
            kind: "pinch",
            state: "preparing",
            pointerId: extractPointerId(event),
            targetEl: pinchSlider,
            gesture: "pinch_dim",
            deviceId: ctx.deviceId,
            deviceEpoch: ctx.deviceEpoch,
            sourceId: null,
            startedAt: performance.now(),
            timer: null,
            hasReported: false,
            inFlight: false
        };
        activeManualSession = session;

        await ensureCameraStoppedForManual();
        if (!isManualSessionStillValid(session)) {
            return false;
        }

        session.state = "active";
        session.startedAt = performance.now();
        session.sourceId = generateSourceId("man");
        manualSourceId = session.sourceId;
        manualNextFrameId = 0;
        manualSourceDeviceId = session.deviceId;
        manualSourceEpoch = session.deviceEpoch;
        broadcastSourceClaim("manual", manualSourceDeviceId, manualSourceId);

        const seq = ++manualRequestSeq;
        const sendPinch = () => {
            if (!isManualSessionStillValid(session) || seq !== manualRequestSeq) {
                if (activeManualSession === session) {
                    finishManualSession({ kind: "pinch", releaseServer: true });
                }
                return;
            }
            const val = Number(pinchSlider.value);
            if ($("#manualPinchVal")) $("#manualPinchVal").textContent = `${val}%`;
            if (session.inFlight) return;
            session.inFlight = true;
            session.hasReported = true;
            const meta = allocateManualFrameMeta();
            sendManualClientGesture(
                {
                    gesture: "pinch_dim",
                    active: true,
                    camera_ready: true,
                    brightness: val,
                    confidence: 0.99,
                    fps: 30
                },
                seq,
                meta,
                session.deviceId,
                session.deviceEpoch,
                session.startedAt
            ).finally(() => {
                session.inFlight = false;
            });
        };
        sendPinch();
        if (activeManualSession === session && session.opId === manualOpSeq) {
            session.timer = window.setInterval(sendPinch, PINCH_REPORT_INTERVAL_MS);
        }
        return true;
    }

    function onDeviceConflict409() {
        stopManualControls(false);
        clearFrozenFrameCaches({ clearFailedRetry: true });
        clearFailedSosRetry({ forceResetBanner: true });
        if (active || stream || camSourceId) {
            stopCamera(false, { sendServerReset: false, silentToast: true, reason: "conflict_409" });
        }
    }

    function onDeviceChanged(options = {}) {
        const { sendServerReset = false } = options;
        stopManualControls(false);
        clearFrozenFrameCaches({ clearFailedRetry: true });
        clearFailedSosRetry({ forceResetBanner: true });
        if (active || stream || camSourceId) {
            stopCamera(false, { sendServerReset, silentToast: true, reason: "device_changed" });
        }
    }

    function teardownAll(options = {}) {
        const { sendServerReset = false, isUnloading = false } = options;
        stopManualControls(false);
        const armBox = $("#manualDebugArmCheckbox");
        const sosBox = $("#manualSosUnlockCheckbox");
        if (armBox) armBox.checked = false;
        if (sosBox) sosBox.checked = false;
        syncManualDebugLocks();
        clearFrozenFrameCaches({ clearFailedRetry: true });
        clearFailedSosRetry({ forceResetBanner: true });
        return stopCamera(isUnloading, { sendServerReset, silentToast: true, reason: "teardown" });
    }

    // 绑定调试台与重试按钮事件
    $("#manualDebugArmCheckbox")?.addEventListener("change", () => {
        syncManualDebugLocks();
        if (isManualDebugArmed() && (active || stream || camSourceId)) {
            ensureCameraStoppedForManual();
        }
    });
    $("#manualSosUnlockCheckbox")?.addEventListener("change", () => syncManualDebugLocks());
    $("#retrySosSnapshotBtn")?.addEventListener("click", () => {
        if (!lastFailedSosSnapshot || sosUploadState === "uploading") return;
        const snap = { ...lastFailedSosSnapshot };
        if (!isSosSourceStillActive(snap.sessionToken, snap.sourceId, snap.deviceId, snap.deviceEpoch)) {
            if (lastFailedSosSnapshot && matchesSosSnapshotIdentity(lastFailedSosSnapshot, snap)) {
                clearFailedSosRetry();
            }
            return;
        }
        uploadSosSnapshot(snap);
    });

    document.querySelectorAll(".hold-sim-btn").forEach((btn) => {
        btn.addEventListener("pointerdown", (e) => {
            if (btn.disabled || isPointerRejected(e)) return;
            e.preventDefault();
            startManualHold(btn, e);
        });
        btn.addEventListener("pointerup", (e) => stopManualHold(true, e, btn));
        btn.addEventListener("pointerleave", (e) => stopManualHold(true, e, btn));
        btn.addEventListener("pointercancel", (e) => stopManualHold(true, e, btn));
    });

    const pinchSlider = $("#manualPinchSlider");
    if (pinchSlider) {
        pinchSlider.addEventListener("pointerdown", (e) => {
            if (pinchSlider.disabled || isPointerRejected(e) || !isManualDebugArmed()) return;
            startManualPinch(pinchSlider, e);
        });
        pinchSlider.addEventListener("input", () => {
            if ($("#manualPinchVal")) $("#manualPinchVal").textContent = `${pinchSlider.value}%`;
        });
        pinchSlider.addEventListener("pointerup", (e) => stopManualPinch(true, e, pinchSlider));
        pinchSlider.addEventListener("pointercancel", (e) => stopManualPinch(true, e, pinchSlider));
        pinchSlider.addEventListener("change", () => stopManualPinch(true, null, pinchSlider));
    }

    window.addEventListener("pointerup", (e) => {
        if (activeManualSession) {
            finishManualSession({ releaseServer: true, event: e });
        }
    });
    window.addEventListener("pointercancel", (e) => {
        if (activeManualSession) {
            finishManualSession({ releaseServer: true, event: e });
        }
    });

    $("#toggleClientCamBtn")?.addEventListener("click", () => startCamera());
    $("#headerClientCamBtn")?.addEventListener("click", () => {
        if (active) stopCamera(false);
        else startCamera();
    });
    $("#clientCamSelect")?.addEventListener("change", (event) => {
        selectedCameraId = event.target.value || "";
        try { localStorage.setItem(CAM_STORAGE_KEY, selectedCameraId); } catch (_) {}
        if (active) startCamera(selectedCameraId);
    });

    window.addEventListener("blur", () => stopManualControls(true));
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) stopManualControls(true);
    });
    window.addEventListener("pagehide", () => {
        teardownAll({ sendServerReset: true, isUnloading: true });
    });
    window.addEventListener("smartlamp:state", (event) => {
        syncManualDebugLocks(event.detail);
    });

    if (window.__SMARTLAMP_PENDING_MIN_CONF__ !== undefined) {
        setMinConfidence(window.__SMARTLAMP_PENDING_MIN_CONF__);
    }

    initCrossTabCoordination();
    refreshCameraList();
    syncCamButtons();
    syncManualDebugLocks();

    window.SmartLampClientVision = {
        isActive: () => active,
        isReady: () => Boolean(active && mpReady && streamHealthy),
        startCamera,
        stopCamera,
        teardownAll,
        stopManualControls,
        onDeviceConflict409,
        onDeviceChanged,
        captureSnapshotBase64,
        setMinConfidence,
        getMinConfidence: () => minConfidence,
        getAppliedOptions: () => (lastAppliedOptions ? { ...lastAppliedOptions } : null),
        getSosUploadState: () => sosUploadState,
        getDebugStats: () => ({
            tabId: TAB_ID,
            active,
            streamHealthy,
            usingRvfc,
            camSessionToken,
            camSourceId,
            camNextFrameId,
            camSourceDeviceId,
            manualSourceId,
            manualNextFrameId,
            activeManualKind: activeManualSession?.kind || null,
            activeManualState: activeManualSession?.state || null,
            hasActiveInference: Boolean(activeInferenceToken),
            activeVideoTrackCount: stream && typeof stream.getVideoTracks === "function"
                ? stream.getVideoTracks().filter((t) => t.readyState === "live").length
                : 0,
            handsCreatedCount,
            retiredHandsPendingCount: retiredHandsEntries.size,
            retiredHandsClosingCount,
            retiredHandsCloseAttemptCount,
            retiredHandsClosedCount,
            retiredHandsCloseFailedCount,
            retiredHandsForceCloseAttemptCount,
            retiredHandsForceClosedCount,
            retiredHandsNoCloseMethodCount,
            lastRetiredHandsCloseError: lastRetiredHandsCloseError ? { ...lastRetiredHandsCloseError } : null,
            inFlightFrameCacheSize: inFlightFrameCache.size,
            hasLatestObservationFrame: Boolean(latestObservation?.capturedFrame),
            sosUploadOpSeq,
            hasActiveSosUpload: Boolean(activeSosUploadToken),
            hasFailedSosRetry: Boolean(lastFailedSosSnapshot),
            highDelayResetCount,
            lastClaimNotice
        }),
        classifyLandmarks
    };
})();
