(() => {
    "use strict";

    const $ = (sel) => document.querySelector(sel);
    const LOCAL_MP_BASE = (window.__SMARTLAMP_STATIC__ || "/static/") + "vendor/mediapipe";
    const CAM_STORAGE_KEY = "smartlamp_selected_camera_id_v25";
    const VIRTUAL_CAM_RE = /iriun|obs|virtual|droidcam|epoccam|snap camera|manycam|ivcam/i;
    const CONNECTIONS = [
        [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8],
        [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16],
        [13, 17], [17, 18], [18, 19], [19, 20], [0, 17]
    ];

    let active = false;
    let stream = null;
    let hands = null;
    let rafId = null;
    let busyFrame = false;
    let lastReportAt = 0;
    let frameCount = 0;
    let fpsWindowStart = performance.now();
    let currentFps = 0;
    let latestGesture = null;
    let latestBrightness = null;
    let latestConfidence = 0;
    let mpReady = false;
    let minConfidence = 0.7;

    function api() {
        return window.SmartLampUI;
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

    function updateDiagHud(diag, gesture, brightness) {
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
            setChip("#diagClass", "判定: 未检出手部");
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
            if (existing) return resolve();
            const s = document.createElement("script");
            s.src = src;
            s.crossOrigin = "anonymous";
            s.onload = () => resolve();
            s.onerror = () => reject(new Error(`无法加载 ${src}`));
            document.head.appendChild(s);
        });
    }

    function setMinConfidence(value) {
        const parsed = Number(value);
        if (!Number.isFinite(parsed)) return;
        const clamped = Math.max(0.3, Math.min(0.95, Number(parsed.toFixed(2))));
        if (clamped === minConfidence) return;
        minConfidence = clamped;
        if (hands && mpReady) {
            try {
                hands.setOptions({
                    minDetectionConfidence: minConfidence,
                    minTrackingConfidence: Math.max(0.3, Number((minConfidence - 0.1).toFixed(2)))
                });
            } catch (err) {
                console.warn("[SmartLamp] MediaPipe setOptions failed:", err);
            }
        }
    }

    async function ensureMediaPipe() {
        if (mpReady && hands) return true;
        try {
            if (!window.Hands) {
                await loadScript(`${LOCAL_MP_BASE}/hands.js`);
            }
            if (!window.Hands) return false;
            hands = new window.Hands({
                locateFile: (file) => `${LOCAL_MP_BASE}/${file}`
            });
            hands.setOptions({
                maxNumHands: 1,
                modelComplexity: 0,
                minDetectionConfidence: minConfidence,
                minTrackingConfidence: Math.max(0.3, Number((minConfidence - 0.1).toFixed(2)))
            });
            hands.onResults((results) => {
                const lm = results?.multiHandLandmarks?.[0] || null;
                drawOverlay(lm);
                if (lm) {
                    const score = results?.multiHandedness?.[0]?.score ?? 0.9;
                    const res = classifyLandmarks(lm);
                    latestGesture = res.gesture;
                    latestBrightness = res.brightness;
                    latestConfidence = Number(score.toFixed(2));
                    updateDiagHud(res.diag, res.gesture, res.brightness);
                } else {
                    latestGesture = null;
                    latestBrightness = null;
                    latestConfidence = 0;
                    updateDiagHud(null, null, null);
                }
            });
            mpReady = true;
            return true;
        } catch (err) {
            console.warn("[SmartLamp] MediaPipe JS load failed:", err);
            return false;
        }
    }

    async function reportGestureTick() {
        if (!active) return;
        const now = performance.now();
        if (now - lastReportAt < 110) return;
        lastReportAt = now;
        try {
            const payload = {
                gesture: latestGesture,
                active: Boolean(latestGesture),
                confidence: latestConfidence,
                fps: Number(currentFps.toFixed(1)),
                camera_ready: true
            };
            if (latestGesture === "pinch_dim" && latestBrightness !== null) {
                payload.brightness = latestBrightness;
            }
            const res = await api().post("/api/vision/client_gesture", payload);
            if (res.triggered === "fist_sos") {
                const b64 = captureSnapshotBase64();
                if (b64) {
                    api().post("/api/snapshot", { image_base64: b64 }).catch(() => {});
                }
            }
            if (res.state) api().render(res.state);
        } catch (err) {
            console.warn("[SmartLamp] client_gesture report failed:", err);
        }
    }

    async function frameLoop() {
        if (!active) return;
        const video = $("#clientCamVideo");
        frameCount += 1;
        const now = performance.now();
        if (now - fpsWindowStart >= 1000) {
            currentFps = (frameCount * 1000) / (now - fpsWindowStart);
            frameCount = 0;
            fpsWindowStart = now;
        }
        if (mpReady && hands && video && video.readyState >= 2 && !busyFrame) {
            busyFrame = true;
            try {
                await hands.send({ image: video });
            } catch (err) {
                console.warn("[SmartLamp] MediaPipe frame inference failed:", err);
            }
            busyFrame = false;
        }
        reportGestureTick();
        rafId = window.requestAnimationFrame(frameLoop);
    }

    function captureSnapshotBase64() {
        const video = $("#clientCamVideo");
        if (!active || !video || !video.videoWidth) return null;
        const canvas = document.createElement("canvas");
        canvas.width = Math.min(960, video.videoWidth);
        canvas.height = Math.round(canvas.width * (video.videoHeight / video.videoWidth));
        const ctx = canvas.getContext("2d");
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
            hdr.classList.toggle("active", active);
            hdr.textContent = active ? "关闭本机镜头" : "开启本机镜头";
        }
        $("#visionDiagBar")?.classList.toggle("hidden", !active);
    }

    async function openCameraStream(deviceId) {
        const videoConstraints = { width: { ideal: 640 }, height: { ideal: 480 } };
        if (deviceId) {
            videoConstraints.deviceId = { exact: deviceId };
        }
        try {
            return await navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio: false });
        } catch (_) {
            return await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
        }
    }

    async function startCamera(explicitDeviceId = null) {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            api().toast("当前纯 HTTP 公网地址被浏览器禁用了摄像头：请使用配套 SmartLamp Hub 桌面软件或 HTTPS 域名开启！");
            return;
        }
        if (active) {
            if (stream) {
                stream.getTracks().forEach((t) => t.stop());
                stream = null;
            }
        }
        let targetId = explicitDeviceId !== null ? explicitDeviceId : await pickCameraDeviceId();
        try {
            stream = await openCameraStream(targetId);
        } catch (err) {
            api().toast(`无法打开本机摄像头：${err.message || "请检查权限或切换其他镜头"}`);
            return;
        }

        // 获得权限后再刷新一次完整摄像头名称；若刚选到的是虚拟镜头且存在物理镜头，自动切换至物理镜头
        const currentTrackId = stream.getVideoTracks()[0]?.getSettings?.().deviceId || targetId;
        const allCams = await refreshCameraList(selectedCameraId || currentTrackId);
        if (!selectedCameraId && explicitDeviceId === null) {
            const curCam = allCams.find((d) => d.deviceId === currentTrackId);
            const physical = allCams.find((d) => d.label && !VIRTUAL_CAM_RE.test(d.label));
            if (curCam && VIRTUAL_CAM_RE.test(curCam.label || "") && physical && physical.deviceId !== currentTrackId) {
                stream.getTracks().forEach((t) => t.stop());
                stream = await openCameraStream(physical.deviceId);
                if ($("#clientCamSelect")) $("#clientCamSelect").value = physical.deviceId;
            }
        }

        const video = $("#clientCamVideo");
        const overlay = $("#clientCamOverlay");
        const fallback = $("#visionFallback");
        const serverFeed = $("#videoFeed");
        video.srcObject = stream;
        await video.play();

        const wasActive = active;
        active = true;
        window.__SMARTLAMP_CLIENT_CAM__ = true;
        serverFeed?.classList.add("hidden");
        fallback?.classList.add("hidden");
        video.classList.remove("hidden");
        overlay?.classList.remove("hidden");
        syncCamButtons();

        if (!wasActive) {
            api().toast("本机摄像头已启动，正在加载离线 21 点手势识别引擎...");
            const loaded = await ensureMediaPipe();
            if (loaded) {
                api().toast("离线 21 点手势识别已就绪（零外网 CDN · 零云端视频流量）");
            } else {
                api().toast("离线手势模型加载失败，请检查 /static/vendor/mediapipe/ 是否完整");
            }
            fpsWindowStart = performance.now();
            frameCount = 0;
            frameLoop();
        } else {
            api().toast("已切换摄像头画面");
        }
    }

    async function stopCamera(isUnloading = false) {
        if (!active) return;
        active = false;
        window.__SMARTLAMP_CLIENT_CAM__ = false;
        if (rafId) window.cancelAnimationFrame(rafId);
        rafId = null;
        if (stream) {
            stream.getTracks().forEach((t) => t.stop());
            stream = null;
        }
        const video = $("#clientCamVideo");
        const overlay = $("#clientCamOverlay");
        if (video) {
            video.srcObject = null;
            video.classList.add("hidden");
        }
        overlay?.classList.add("hidden");
        $("#visionFallback")?.classList.remove("hidden");
        syncCamButtons();

        const resetPayload = {
            gesture: null,
            active: false,
            camera_ready: false,
            fps: 0,
            confidence: 0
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
            if (res.state) api().render(res.state);
        } catch (err) {
            console.warn("[SmartLamp] stopCamera reset failed:", err);
        }
        api().toast("已关闭本机摄像头");
    }

    // ---------------------- 手动模拟与前端手势链路调试台 ----------------------
    let holdTimer = null;
    let holdGesture = null;
    let holdStartedAt = 0;
    let holdBtnEl = null;
    let manualPinchTimer = null;

    function setManualStatus(text, color = "#94a3b8") {
        const el = $("#manualSimStatus");
        if (el) {
            el.textContent = text;
            el.style.color = color;
        }
    }

    async function sendManualClientGesture(payload) {
        try {
            const res = await api().post("/api/vision/client_gesture", payload);
            if (res.state) api().render(res.state);
            if (res.triggered) {
                setManualStatus(`已触发 → ${res.action || res.triggered}`, res.ignored_by_mode ? "#f59e0b" : "#10b981");
                api().toast(res.ignored_by_mode
                    ? "当前非「视觉手势」模式，动作已被模式门控拦截"
                    : `手势链路验收通过：${res.action || res.triggered}`);
            } else if (payload.active) {
                const pct = Math.round((res.gesture_progress || 0) * 100);
                const ms = Math.round(performance.now() - holdStartedAt);
                setManualStatus(`按住 ${ms}ms · 进度 ${pct}%`, "#38bdf8");
            }
            return res;
        } catch (err) {
            setManualStatus(err.message || "上报失败", "#f43f5e");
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
        if (releaseServer && prev) {
            setManualStatus("已松手归零", "#94a3b8");
            sendManualClientGesture({ gesture: null, active: false, confidence: 0.99 });
        }
    }

    function startManualHold(btn) {
        stopManualHold(false);
        holdGesture = btn.dataset.holdGesture;
        holdBtnEl = btn;
        holdStartedAt = performance.now();
        btn.classList.add("holding");
        const tick = () => {
            if (!holdGesture) return;
            sendManualClientGesture({
                gesture: holdGesture,
                active: true,
                confidence: 0.99,
                fps: 30
            });
        };
        tick();
        holdTimer = window.setInterval(tick, 100);
    }

    document.querySelectorAll(".hold-sim-btn").forEach((btn) => {
        btn.addEventListener("pointerdown", (e) => {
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
        const sendPinch = () => {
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
            }).finally(() => {
                pinchSending = false;
            });
        };
        pinchSlider.addEventListener("pointerdown", () => {
            holdStartedAt = performance.now();
            sendPinch();
            if (manualPinchTimer) window.clearInterval(manualPinchTimer);
            manualPinchTimer = window.setInterval(sendPinch, 110);
        });
        pinchSlider.addEventListener("input", () => {
            if ($("#manualPinchVal")) $("#manualPinchVal").textContent = `${pinchSlider.value}%`;
        });
        const endPinch = () => {
            if (manualPinchTimer) {
                window.clearInterval(manualPinchTimer);
                manualPinchTimer = null;
                sendManualClientGesture({ gesture: null, active: false, confidence: 0.99 });
                setManualStatus("手动捏合结束", "#94a3b8");
            }
        };
        pinchSlider.addEventListener("pointerup", endPinch);
        pinchSlider.addEventListener("pointercancel", endPinch);
        pinchSlider.addEventListener("change", endPinch);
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
    window.addEventListener("pagehide", () => {
        stopManualHold(false);
        stopCamera(true);
    });
    refreshCameraList();
    syncCamButtons();

    window.SmartLampClientVision = {
        isActive: () => active,
        startCamera,
        stopCamera,
        captureSnapshotBase64,
        setMinConfidence
    };
})();
