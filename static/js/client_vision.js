(() => {
    "use strict";

    const $ = (sel) => document.querySelector(sel);
    const LOCAL_MP_BASE = (window.__SMARTLAMP_STATIC__ || "/static/") + "vendor/mediapipe";
    const CAM_STORAGE_KEY = "smartlamp_selected_camera_id_v25";
    const VIRTUAL_CAM_RE = /iriun|obs|virtual|droidcam|epoccam|snap camera|manycam|ivcam/i;
    const STALE_FRAME_MS = 350;
    const NORMAL_REPORT_INTERVAL_MS = 110;
    const PINCH_REPORT_INTERVAL_MS = 125; // ~8Hz 限频，与冻结规范一致
    const CONNECTIONS = [
        [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8],
        [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16],
        [13, 17], [17, 18], [18, 19], [19, 20], [0, 17]
    ];

    let active = false;
    let stream = null;
    let hands = null;
    let rafId = null;
    let rvfcHandle = null;
    let busyFrame = false;
    let camSessionId = 0;
    let camFrameSeq = 0;
    let manualSessionSeq = 0;
    let manualFrameSeq = 0;
    let activeInferenceSessionId = 0;
    let inferenceResultReceived = false;

    // 视频新鲜度与真实新观测状态（FE01）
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
    let reportInFlight = false;

    // 真实处理帧率统计（基于新视频帧推进，而非 rAF 空转）
    let processedFramesInWindow = 0;
    let fpsWindowStart = performance.now();
    let currentFps = 0;

    let latestGesture = null;
    let latestBrightness = null;
    let latestHandednessScore = 0;
    let mpReady = false;
    let minConfidence = 0.7;
    let lastAppliedOptions = null;

    // SOS 抓拍状态与失败重试缓存（FE08 / V3：使用 event_id 关联）
    let lastFailedSosSnapshot = null; // { image_base64, event_id }
    let sosUploadState = "idle"; // idle | uploading | uploaded | failed | no_frame

    function api() {
        return window.SmartLampUI;
    }

    function nextCamFrameMeta(sessionId) {
        camFrameSeq += 1;
        return {
            source_id: `cam_${sessionId}`,
            frame_id: camFrameSeq
        };
    }

    function nextManualFrameMeta() {
        manualFrameSeq += 1;
        return {
            source_id: `manual_${manualSessionSeq}`,
            frame_id: manualFrameSeq
        };
    }

    function attachDeviceId(payload) {
        const devId = api()?.getConfirmedDeviceId?.() || api()?.getLatestState?.()?.active_device_id;
        if (devId) payload.device_id = devId;
        return payload;
    }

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

        // 1. 优先识别标准紧握拳 SOS（严格对齐后端与 V2 冻结规范：含拇指扣侧防误报）
        if (inRoi && !thumbExtendedUp && deepCurled && tipsTucked && thumbTucked) {
            return { gesture: "fist_sos", brightness: null, diag };
        }

        // 2. 双指捏合无级调光（严格对齐后端：pinchRatio <= 0.5 且中指伸直 > 145°）
        if (pinchRatio <= 0.5 && midAngle > 145) {
            const norm = Math.max(0, Math.min(1, (pinchRatio - 0.05) / 0.45));
            const bright = Math.max(5, Math.min(100, Math.round(5 + norm * 95)));
            return { gesture: "pinch_dim", brightness: bright, diag };
        }

        // 3. V 字手势（以腕部 lm[0] 为顶点的食指/中指张角 > 18°）
        const vSpread = angleDeg(lm[8], lm[0], lm[12]);
        if (idxUp && midUp && ringAngle < 150 && pinkyAngle < 150 && vSpread > 18) {
            return { gesture: "victory", brightness: null, diag };
        }

        // 4. 五指张开
        if (thumbUp && idxUp && midUp && ringUp && pinkyUp) {
            return { gesture: "open_palm", brightness: null, diag };
        }

        // 5. 竖大拇指
        if (thumbExtendedUp && curled) {
            return { gesture: "thumb_up", brightness: null, diag };
        }

        return { gesture: null, brightness: null, diag };
    }

    function updateDiagHud(diag, gesture, brightness, statusNote = null) {
        const bar = $("#visionDiagBar");
        if (!bar) return;
        bar.classList.toggle("hidden", !active);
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
        latestGesture = null;
        latestBrightness = null;
        latestHandednessScore = 0;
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

        // ROI 检测框示意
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

    async function ensureMediaPipe() {
        if (mpReady && hands) return true;
        try {
            if (!window.Hands) {
                await loadScript(`${LOCAL_MP_BASE}/hands.js`);
            }
            if (!window.Hands) return false;
            const instance = new window.Hands({
                locateFile: (file) => `${LOCAL_MP_BASE}/${file}`
            });
            const initOpts = buildHandsOptions();
            instance.setOptions(initOpts);
            lastAppliedOptions = { ...initOpts };
            instance.onResults((results) => {
                // 丢弃已停止或切换会话后的迟到推理回调（FE01）
                if (!active || activeInferenceSessionId !== camSessionId) return;
                inferenceResultReceived = true;
                const lm = results?.multiHandLandmarks?.[0] || null;
                drawOverlay(lm);
                if (lm) {
                    const score = results?.multiHandedness?.[0]?.score;
                    const res = classifyLandmarks(lm);
                    latestGesture = res.gesture;
                    latestBrightness = res.brightness;
                    latestHandednessScore = Number.isFinite(score) ? Number(score.toFixed(2)) : 0;
                    updateDiagHud(res.diag, res.gesture, res.brightness);
                } else {
                    latestGesture = null;
                    latestBrightness = null;
                    latestHandednessScore = 0;
                    updateDiagHud(null, null, null);
                }
                obsSeq += 1;
                lastFreshInferenceAt = performance.now();
                streamHealthy = true;
                staleResetSent = false;
            });
            hands = instance;
            mpReady = true;
            return true;
        } catch (err) {
            mpReady = false;
            hands = null;
            console.warn("[SmartLamp] MediaPipe JS load failed:", err);
            return false;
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

    function checkVideoFrameFresh(video, now) {
        // 1. 优先使用 requestVideoFrameCallback 真实帧递增计数
        if (videoFrameCounter > lastProcessedRvfc) {
            lastProcessedRvfc = videoFrameCounter;
            lastFrameAdvanceAt = now;
            if (Number.isFinite(video.currentTime)) {
                lastObservedVideoTime = video.currentTime;
            }
            return true;
        }
        // 2. 兼容无 rVFC 环境：以 video.currentTime 推进为准，不以 rAF 次数充当新帧
        if (typeof video.currentTime === "number" && Number.isFinite(video.currentTime)) {
            if (lastObservedVideoTime < 0) {
                // 首帧在视频未处于明确停滞时可尝试一次推理，此后必须看到时间前进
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
        // 3. 若测试替身未提供 currentTime，仅在明确 readyState >= 2 且显式提供帧号递增时认为新鲜
        if (typeof video.__frameSeq === "number" && video.__frameSeq !== lastObservedVideoTime) {
            lastObservedVideoTime = video.__frameSeq;
            lastFrameAdvanceAt = now;
            return true;
        }
        return false;
    }

    async function sendInactiveResetOnce(sessionId, reasonLabel) {
        if (staleResetSent) return;
        staleResetSent = true;
        streamHealthy = false;
        currentFps = 0;
        clearLocalGestureVisuals(reasonLabel || "视频流中断");
        syncCamButtons();
        if (!active || sessionId !== camSessionId) return;
        try {
            const payload = attachDeviceId({
                gesture: null,
                active: false,
                confidence: 0,
                fps: 0,
                camera_ready: false,
                ...nextCamFrameMeta(sessionId)
            });
            const res = await api().post("/api/vision/client_gesture", payload);
            if (sessionId === camSessionId && res?.state) {
                api().render(res.state);
            }
        } catch (err) {
            if (err?.status === 409) {
                api()?.handleDeviceMismatch409?.(err.body);
            }
            console.warn("[SmartLamp] stale camera reset failed:", err);
        }
    }

    async function uploadSosSnapshot(eventId = null, existingBase64 = null) {
        const b64 = existingBase64 || captureSnapshotBase64();
        if (!b64) {
            lastFailedSosSnapshot = null;
            updateSosUploadBanner("no_frame", "SOS 报警已触发，但当前无可用摄像头画面（未上传现场图）", false);
            api().toast("SOS 报警已触发，当前无可用镜头画面可上传现场图");
            return false;
        }
        updateSosUploadBanner("uploading", "SOS 报警已触发，正在上传现场抓拍...", false);
        const payload = attachDeviceId({ image_base64: b64 });
        if (eventId) payload.event_id = eventId;
        try {
            const res = await api().post("/api/snapshot", payload);
            lastFailedSosSnapshot = null;
            updateSosUploadBanner("uploaded", `SOS 现场抓拍已保存：${res.url || "已落盘"}`, false);
            api().toast("SOS 现场抓拍上传成功");
            api().loadSnapshots?.();
            return true;
        } catch (err) {
            if (err?.status === 409) {
                api()?.handleDeviceMismatch409?.(err.body);
            }
            lastFailedSosSnapshot = { image_base64: b64, event_id: eventId };
            const reason = err?.message || "网络或服务器异常";
            updateSosUploadBanner("failed", `SOS 现场抓拍上传失败（${reason}），报警本身已触发，未重复报警`, true);
            api().toast(`SOS 现场图上传失败：${reason}`);
            console.warn("[SmartLamp] SOS snapshot upload failed:", err);
            return false;
        }
    }

    async function reportGestureTick(sessionId) {
        if (!active || sessionId !== camSessionId) return;
        if (!streamHealthy || obsSeq <= lastReportedObsSeq) return;
        if (reportInFlight) return;
        const now = performance.now();
        const minGap = latestGesture === "pinch_dim" ? PINCH_REPORT_INTERVAL_MS : NORMAL_REPORT_INTERVAL_MS;
        if (now - lastReportAt < minGap) return;

        const targetObsSeq = obsSeq;
        const payload = attachDeviceId({
            gesture: latestGesture,
            active: Boolean(latestGesture),
            confidence: latestHandednessScore,
            fps: Number(currentFps.toFixed(1)),
            camera_ready: true,
            ...nextCamFrameMeta(sessionId)
        });
        if (latestGesture === "pinch_dim" && latestBrightness !== null) {
            payload.brightness = latestBrightness;
        }

        lastReportAt = now;
        lastReportedObsSeq = targetObsSeq;
        reportInFlight = true;
        try {
            const res = await api().post("/api/vision/client_gesture", payload);
            if (!active || sessionId !== camSessionId) return;
            if (res?.state) api().render(res.state);
            if (res?.triggered === "fist_sos" && !res?.ignored_by_mode) {
                const eventId = res.event_id || res.alarm_event_id || null;
                uploadSosSnapshot(eventId);
            }
        } catch (err) {
            if (err?.status === 409) {
                api()?.handleDeviceMismatch409?.(err.body);
            }
            console.warn("[SmartLamp] client_gesture report failed:", err);
        } finally {
            reportInFlight = false;
        }
    }

    async function frameLoop(sessionId = camSessionId) {
        if (!active || sessionId !== camSessionId) return;
        const video = $("#clientCamVideo");
        const now = performance.now();

        if (!mpReady || !hands) {
            await sendInactiveResetOnce(sessionId, "识别引擎未就绪");
            if (active && sessionId === camSessionId) {
                rafId = window.requestAnimationFrame(() => frameLoop(sessionId));
            }
            return;
        }

        if (!isVideoStreamLive(video)) {
            await sendInactiveResetOnce(sessionId, "摄像头停流/轨道中断");
            if (active && sessionId === camSessionId) {
                rafId = window.requestAnimationFrame(() => frameLoop(sessionId));
            }
            return;
        }

        const hasNewFrame = checkVideoFrameFresh(video, now);
        if (!hasNewFrame) {
            if (lastFrameAdvanceAt > 0 && now - lastFrameAdvanceAt >= STALE_FRAME_MS) {
                await sendInactiveResetOnce(sessionId, "视频画面停滞");
            }
            if (active && sessionId === camSessionId) {
                rafId = window.requestAnimationFrame(() => frameLoop(sessionId));
            }
            return;
        }

        if (!busyFrame) {
            busyFrame = true;
            activeInferenceSessionId = sessionId;
            inferenceResultReceived = false;
            try {
                await hands.send({ image: video });
                if (!active || sessionId !== camSessionId) {
                    busyFrame = false;
                    return;
                }
                if (inferenceResultReceived) {
                    processedFramesInWindow += 1;
                    const tNow = performance.now();
                    if (tNow - fpsWindowStart >= 1000) {
                        currentFps = (processedFramesInWindow * 1000) / (tNow - fpsWindowStart);
                        processedFramesInWindow = 0;
                        fpsWindowStart = tNow;
                    }
                    await reportGestureTick(sessionId);
                } else {
                    await sendInactiveResetOnce(sessionId, "推理未返回结果");
                }
            } catch (err) {
                console.warn("[SmartLamp] MediaPipe frame inference failed:", err);
                await sendInactiveResetOnce(sessionId, "推理异常，已暂停识别");
            } finally {
                busyFrame = false;
            }
        }

        if (active && sessionId === camSessionId) {
            rafId = window.requestAnimationFrame(() => frameLoop(sessionId));
        }
    }

    function captureSnapshotBase64() {
        const video = $("#clientCamVideo");
        if (!active || !streamHealthy || !video || !video.videoWidth || Number(video.readyState || 0) < 2) return null;
        const canvas = document.createElement("canvas");
        canvas.width = Math.min(960, video.videoWidth);
        canvas.height = Math.round(canvas.width * (video.videoHeight / video.videoWidth));
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL("image/jpeg", 0.85);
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
        $("#visionDiagBar")?.classList.toggle("hidden", !active);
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
    }

    function attachVideoFrameCallback(video, sessionId) {
        detachVideoFrameCallback(video);
        if (!video || typeof video.requestVideoFrameCallback !== "function") return;
        const onVideoFrame = () => {
            if (!active || sessionId !== camSessionId) return;
            videoFrameCounter += 1;
            rvfcHandle = video.requestVideoFrameCallback(onVideoFrame);
        };
        rvfcHandle = video.requestVideoFrameCallback(onVideoFrame);
    }

    function bindTrackLifecycle(targetStream, sessionId) {
        if (!targetStream || typeof targetStream.getVideoTracks !== "function") return;
        targetStream.getVideoTracks().forEach((track) => {
            track.addEventListener("ended", () => {
                if (sessionId === camSessionId && active) {
                    sendInactiveResetOnce(sessionId, "摄像头轨道已结束");
                    api().toast("检测到摄像头视频轨道已断开，已自动清零手势状态");
                }
            });
            track.addEventListener("mute", () => {
                if (sessionId === camSessionId && active) {
                    sendInactiveResetOnce(sessionId, "摄像头视频轨道被静音/挂起");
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

    function resetFreshnessCounters() {
        videoFrameCounter = 0;
        lastProcessedRvfc = 0;
        lastObservedVideoTime = -1;
        lastFrameAdvanceAt = performance.now();
        lastFreshInferenceAt = 0;
        obsSeq = 0;
        lastReportedObsSeq = 0;
        staleResetSent = false;
        streamHealthy = false;
        busyFrame = false;
        processedFramesInWindow = 0;
        fpsWindowStart = performance.now();
        currentFps = 0;
        clearLocalGestureVisuals(null);
    }

    async function startCamera(explicitDeviceId = null) {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            api().toast("当前纯 HTTP 公网地址被浏览器禁用了摄像头：请使用配套 SmartLamp Hub 桌面软件或 HTTPS 域名开启！");
            return false;
        }

        // 开启/切换镜头前立即递增会话代数、重置帧号并清理旧状态，防旧手势延续（FE01 / V2）
        const prevActive = active;
        const sessionId = ++camSessionId;
        camFrameSeq = 0;
        if (rafId) {
            window.cancelAnimationFrame(rafId);
            rafId = null;
        }
        const video = $("#clientCamVideo");
        detachVideoFrameCallback(video);
        releaseTracks(stream);
        stream = null;
        resetFreshnessCounters();

        let targetId = explicitDeviceId !== null ? explicitDeviceId : await pickCameraDeviceId();
        let nextStream = null;
        try {
            nextStream = await openCameraStream(targetId);
        } catch (err) {
            active = false;
            window.__SMARTLAMP_CLIENT_CAM__ = false;
            if (video) {
                video.srcObject = null;
                video.classList.add("hidden");
            }
            $("#clientCamOverlay")?.classList.add("hidden");
            $("#visionFallback")?.classList.remove("hidden");
            syncCamButtons();
            if (prevActive) {
                api().post("/api/vision/client_gesture", attachDeviceId({
                    gesture: null,
                    active: false,
                    camera_ready: false,
                    fps: 0,
                    confidence: 0,
                    ...nextCamFrameMeta(sessionId)
                })).catch(() => {});
            }
            api().toast(`无法打开本机摄像头：${err.message || "请检查权限或切换其他镜头"}`);
            return false;
        }

        if (sessionId !== camSessionId) {
            releaseTracks(nextStream);
            return false;
        }

        // 获得权限后再刷新一次完整摄像头名称；若刚选到的是虚拟镜头且存在物理镜头，自动切换至物理镜头
        const currentTrackId = nextStream.getVideoTracks()[0]?.getSettings?.().deviceId || targetId;
        const allCams = await refreshCameraList(selectedCameraId || currentTrackId);
        if (sessionId !== camSessionId) {
            releaseTracks(nextStream);
            return false;
        }
        if (!selectedCameraId && explicitDeviceId === null) {
            const curCam = allCams.find((d) => d.deviceId === currentTrackId);
            const physical = allCams.find((d) => d.label && !VIRTUAL_CAM_RE.test(d.label));
            if (curCam && VIRTUAL_CAM_RE.test(curCam.label || "") && physical && physical.deviceId !== currentTrackId) {
                try {
                    const physStream = await openCameraStream(physical.deviceId);
                    releaseTracks(nextStream);
                    nextStream = physStream;
                    if ($("#clientCamSelect")) $("#clientCamSelect").value = physical.deviceId;
                } catch (_) {
                    // 保持原流
                }
            }
        }

        if (sessionId !== camSessionId) {
            releaseTracks(nextStream);
            return false;
        }

        stream = nextStream;
        bindTrackLifecycle(stream, sessionId);

        const overlay = $("#clientCamOverlay");
        const fallback = $("#visionFallback");
        const serverFeed = $("#videoFeed");
        if (video) {
            video.srcObject = stream;
            try {
                await video.play();
            } catch (err) {
                releaseTracks(stream);
                stream = null;
                active = false;
                syncCamButtons();
                api().toast(`摄像头画面启动失败：${err.message || "无法播放视频流"}`);
                return false;
            }
        }
        if (sessionId !== camSessionId) {
            releaseTracks(stream);
            stream = null;
            return false;
        }

        active = true;
        serverFeed?.classList.add("hidden");
        fallback?.classList.add("hidden");
        video?.classList.remove("hidden");
        overlay?.classList.remove("hidden");
        syncCamButtons();

        api().toast(prevActive ? "正在切换摄像头并重置手势识别..." : "本机摄像头已启动，正在加载离线 21 点手势识别引擎...");
        const loaded = await ensureMediaPipe();
        if (sessionId !== camSessionId || !active) return false;

        if (!loaded) {
            // 模型加载失败时释放轨道，绝不显示识别就绪（FE01）
            await stopCamera(false, { sendServerReset: true, silentToast: true });
            api().toast("离线手势模型加载失败，已停止摄像头并释放轨道，请检查 /static/vendor/mediapipe/");
            return false;
        }

        attachVideoFrameCallback(video, sessionId);
        streamHealthy = isVideoStreamLive(video);
        syncCamButtons();
        api().toast(prevActive ? "已切换摄像头，手势识别重新计时" : "离线 21 点手势识别已就绪（零外网 CDN · 零云端视频流量）");
        frameLoop(sessionId);
        return true;
    }

    async function stopCamera(isUnloading = false, options = {}) {
        const { sendServerReset = true, silentToast = false } = options;
        const wasActive = active || Boolean(stream);
        const closingSessionId = camSessionId;
        camSessionId += 1;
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
        releaseTracks(stream);
        stream = null;
        resetFreshnessCounters();

        if (video) {
            video.srcObject = null;
            video.classList.add("hidden");
        }
        overlay?.classList.add("hidden");
        $("#visionFallback")?.classList.remove("hidden");
        syncCamButtons();

        if (!wasActive || !sendServerReset) return;

        const resetPayload = attachDeviceId({
            gesture: null,
            active: false,
            camera_ready: false,
            fps: 0,
            confidence: 0,
            ...nextCamFrameMeta(closingSessionId)
        });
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
            if (res?.state) api().render(res.state);
        } catch (err) {
            console.warn("[SmartLamp] stopCamera reset failed:", err);
        }
        if (!silentToast) api().toast("已关闭本机摄像头");
    }

    // ---------------------- 真机/后端手势链路调试台（FE04：默认锁定、显式确认） ----------------------
    let holdTimer = null;
    let holdGesture = null;
    let holdStartedAt = 0;
    let holdBtnEl = null;
    let manualPinchTimer = null;
    let manualPinchActive = false;
    let manualRequestSeq = 0;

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
                ? `⚠️ 当前目标：${devName} · 在线真机（解锁后将向真实台灯下发手势，SOS 将走真实报警流程）`
                : `当前目标：${devName} · 离线仿真链路（仍会触发后端手势状态机，请谨慎测试 SOS）`;
            banner.classList.toggle("is-real-hardware", isReal);
        }
        if (!armed) {
            stopManualControls(false);
        }
    }

    function setManualStatus(text, color = "#94a3b8") {
        const el = $("#manualSimStatus");
        if (el) {
            el.textContent = text;
            el.style.color = color;
        }
    }

    async function sendManualClientGesture(payload, reqSeq) {
        try {
            const body = attachDeviceId({ ...payload, ...nextManualFrameMeta() });
            const res = await api().post("/api/vision/client_gesture", body);
            if (reqSeq !== manualRequestSeq) return null;
            if (res?.state) api().render(res.state);
            if (res?.triggered) {
                setManualStatus(`已触发 → ${res.action || res.triggered}`, res.ignored_by_mode ? "#f59e0b" : "#10b981");
                api().toast(res.ignored_by_mode
                    ? "当前非「视觉手势」模式，动作已被模式门控拦截"
                    : `后端手势链路已触发：${res.action || res.triggered}`);
                if (res.triggered === "fist_sos" && !res.ignored_by_mode) {
                    const eventId = res.event_id || res.alarm_event_id || null;
                    uploadSosSnapshot(eventId);
                }
            } else if (payload.active) {
                const pct = Math.round((res?.gesture_progress || 0) * 100);
                const ms = Math.round(performance.now() - holdStartedAt);
                setManualStatus(`按住 ${ms}ms · 进度 ${pct}%`, "#38bdf8");
            }
            return res;
        } catch (err) {
            if (err?.status === 409) {
                api()?.handleDeviceMismatch409?.(err.body);
            }
            if (reqSeq === manualRequestSeq) {
                setManualStatus(err.message || "上报失败", "#f43f5e");
            }
            return null;
        }
    }

    function stopManualHold(releaseServer = true) {
        if (holdTimer) window.clearInterval(holdTimer);
        holdTimer = null;
        const prev = holdGesture;
        holdGesture = null;
        if (holdBtnEl) holdBtnEl.classList.remove("holding");
        holdBtnEl = null;
        manualRequestSeq += 1;
        if (releaseServer && prev) {
            const seq = manualRequestSeq;
            setManualStatus("已松手归零", "#94a3b8");
            sendManualClientGesture({ gesture: null, active: false, confidence: 0.99 }, seq);
        }
    }

    function stopManualPinch(releaseServer = true) {
        if (manualPinchTimer) {
            window.clearInterval(manualPinchTimer);
            manualPinchTimer = null;
        }
        const wasActive = manualPinchActive;
        manualPinchActive = false;
        manualRequestSeq += 1;
        if (releaseServer && wasActive) {
            const seq = manualRequestSeq;
            sendManualClientGesture({ gesture: null, active: false, confidence: 0.99 }, seq);
            setManualStatus("手动捏合结束", "#94a3b8");
        }
    }

    function stopManualControls(releaseServer = false) {
        stopManualHold(releaseServer);
        stopManualPinch(releaseServer);
    }

    function startManualHold(btn) {
        const gesture = btn.dataset.holdGesture;
        if (!isManualDebugArmed()) {
            api().toast("请先勾选确认解锁「真机手势链路调试台」");
            return;
        }
        if (gesture === "fist_sos" && !isManualSosArmed()) {
            api().toast("SOS 真机测试需额外勾选解锁，以防误发真实报警通知");
            return;
        }
        stopManualControls(false);
        holdGesture = gesture;
        holdBtnEl = btn;
        holdStartedAt = performance.now();
        manualSessionSeq += 1;
        manualFrameSeq = 0;
        const seq = ++manualRequestSeq;
        btn.classList.add("holding");
        const tick = () => {
            if (!holdGesture || seq !== manualRequestSeq) return;
            sendManualClientGesture({
                gesture: holdGesture,
                active: true,
                confidence: 0.99,
                fps: 30
            }, seq);
        };
        tick();
        holdTimer = window.setInterval(tick, 110);
    }

    function teardownAll(options = {}) {
        const { sendServerReset = false, isUnloading = false } = options;
        stopManualControls(false);
        const armBox = $("#manualDebugArmCheckbox");
        const sosBox = $("#manualSosUnlockCheckbox");
        if (armBox) armBox.checked = false;
        if (sosBox) sosBox.checked = false;
        syncManualDebugLocks();
        lastFailedSosSnapshot = null;
        updateSosUploadBanner("idle", "", false);
        return stopCamera(isUnloading, { sendServerReset, silentToast: true });
    }

    // 绑定调试台事件
    $("#manualDebugArmCheckbox")?.addEventListener("change", () => syncManualDebugLocks());
    $("#manualSosUnlockCheckbox")?.addEventListener("change", () => syncManualDebugLocks());
    $("#retrySosSnapshotBtn")?.addEventListener("click", () => {
        if (!lastFailedSosSnapshot) return;
        uploadSosSnapshot(lastFailedSosSnapshot.event_id, lastFailedSosSnapshot.image_base64);
    });

    document.querySelectorAll(".hold-sim-btn").forEach((btn) => {
        btn.addEventListener("pointerdown", (e) => {
            if (btn.disabled) return;
            e.preventDefault();
            startManualHold(btn);
        });
        btn.addEventListener("pointerup", () => stopManualHold(true));
        btn.addEventListener("pointerleave", () => {
            if (holdBtnEl === btn) stopManualHold(true);
        });
        btn.addEventListener("pointercancel", () => stopManualHold(true));
    });

    const pinchSlider = $("#manualPinchSlider");
    if (pinchSlider) {
        let pinchSending = false;
        const sendPinch = (seq) => {
            if (!manualPinchActive || seq !== manualRequestSeq || !isManualDebugArmed()) return;
            const val = Number(pinchSlider.value);
            if ($("#manualPinchVal")) $("#manualPinchVal").textContent = `${val}%`;
            if (pinchSending) return;
            pinchSending = true;
            sendManualClientGesture({
                gesture: "pinch_dim",
                active: true,
                brightness: val,
                confidence: 0.99,
                fps: 30
            }, seq).finally(() => {
                pinchSending = false;
            });
        };
        pinchSlider.addEventListener("pointerdown", () => {
            if (pinchSlider.disabled || !isManualDebugArmed()) return;
            stopManualHold(false);
            manualPinchActive = true;
            holdStartedAt = performance.now();
            manualSessionSeq += 1;
            manualFrameSeq = 0;
            const seq = ++manualRequestSeq;
            sendPinch(seq);
            if (manualPinchTimer) window.clearInterval(manualPinchTimer);
            manualPinchTimer = window.setInterval(() => sendPinch(seq), PINCH_REPORT_INTERVAL_MS);
        });
        pinchSlider.addEventListener("input", () => {
            if ($("#manualPinchVal")) $("#manualPinchVal").textContent = `${pinchSlider.value}%`;
        });
        pinchSlider.addEventListener("pointerup", () => stopManualPinch(true));
        pinchSlider.addEventListener("pointercancel", () => stopManualPinch(true));
        pinchSlider.addEventListener("change", () => stopManualPinch(true));
    }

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

    // 失焦、切后台、离页、状态更新时统一安全收口（FE04 / FE05）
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

    // 若 smartlamp.js 在本脚本加载前已读取配置阈值，立即同步（FE06）
    if (window.__SMARTLAMP_PENDING_MIN_CONF__ !== undefined) {
        setMinConfidence(window.__SMARTLAMP_PENDING_MIN_CONF__);
    }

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
        captureSnapshotBase64,
        setMinConfidence,
        getMinConfidence: () => minConfidence,
        getAppliedOptions: () => (lastAppliedOptions ? { ...lastAppliedOptions } : null),
        getSosUploadState: () => sosUploadState,
        classifyLandmarks
    };
})();
