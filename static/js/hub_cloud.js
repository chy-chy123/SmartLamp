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

    function api() {
        return window.SmartLampUI;
    }

    function cctToRgb(cct) {
        const t = Math.max(0, Math.min(1, (Number(cct || 4200) - 2700) / 3800));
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

    async function selectDevice(deviceId) {
        const result = await api().post(`/api/devices/${encodeURIComponent(deviceId)}/select`, {});
        if (result.state) api().render(result.state);
        return result;
    }

    function openActionModal(device) {
        selectedActionDevice = device;
        $("#deviceActionTitle").textContent = device.name;
        $("#actionDeviceMeta").textContent = `${device.type === "gps_tag" ? "GPS TAG" : "SMARTLAMP"} · ${device.id} · ${device.online ? "在线" : "离线/仿真"}`;
        $("#actionEnter3dBtn").classList.toggle("hidden", device.type === "gps_tag");
        $("#deviceActionModal")?.classList.remove("hidden");
    }

    function closeActionModal() {
        $("#deviceActionModal")?.classList.add("hidden");
    }

    function showTokenResult(snippet) {
        $("#addDeviceForm")?.classList.add("hidden");
        $("#tokenResultBox")?.classList.remove("hidden");
        $("#esp32SnippetPre").textContent = snippet;
        $("#addDeviceModal")?.classList.remove("hidden");
    }

    function openAddDeviceModal() {
        $("#addDeviceForm")?.reset();
        $("#addDeviceForm")?.classList.remove("hidden");
        $("#tokenResultBox")?.classList.add("hidden");
        $("#addDeviceModal")?.classList.remove("hidden");
        $("#newDeviceName")?.focus();
    }

    function closeAddDeviceModal() {
        $("#addDeviceModal")?.classList.add("hidden");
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
            gwDot.classList.add(onlineCount > 0 ? "ok" : (enabled ? "warn" : "warn"));
            gwText.textContent = enabled
                ? `云端 TCP:${links.cloud_tcp_port || 9000} 已监听 · ${onlineCount}/${devices.length} 台在线`
                : `本地中控模式 · ${onlineCount}/${devices.length} 台硬件在线`;
        }
        if ($("#hubSummaryText")) {
            $("#hubSummaryText").textContent = onlineCount > 0
                ? `已有 ${onlineCount} 台实体设备实时在线。点击任意设备即可进入控制终端或 1:1 真实 STL 实体 3D 拆解页。`
                : "台灯烧录一次固件即可永久自动连接云端；离线时也可点击台灯卡片进入仿真控制或 1:1 真实 STL 3D 实体拆解。";
        }

        const grid = $("#deviceCardGrid");
        if (!grid) return;
        const fragment = document.createDocumentFragment();

        devices.forEach((dev) => {
            const lamp = dev.lamp || (dev.is_active ? state.lamp : null) || {};
            const power = Boolean(lamp.power);
            const cct = Number(lamp.cct || 4200);
            const bright = Number(lamp.brightness ?? 0);
            const lux = Number(lamp.current_lux ?? 0);
            const rgb = cctToRgb(cct);
            const rgbCss = `rgb(${rgb.join(",")})`;
            const isGps = dev.type === "gps_tag";

            const card = document.createElement("article");
            card.className = `hub-device-card${dev.is_active ? " is-active" : ""}`;
            card.style.setProperty("--card-rgb", rgb.join(","));
            card.style.setProperty("--card-glow", power ? String(Math.max(0.14, bright / 240)) : "0.04");
            const transportLabel = dev.online
                ? (dev.transport === "cloud" ? "云端在线" : `在线 · ${dev.transport}`)
                : "离线 · 可仿真";

            card.innerHTML = `
                <div class="hub-card-top">
                    <span class="hub-online-chip${dev.online ? " online" : ""}">
                        <span class="dot ${dev.online ? "ok" : "warn"}"></span>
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
                    <div class="hub-stat-cell"><div class="hub-stat-k">桌面照度</div><div class="hub-stat-v">${isGps ? "--" : `${lux} Lx`}</div></div>
                    <div class="hub-stat-cell"><div class="hub-stat-k">亮度 / 色温</div><div class="hub-stat-v">${isGps ? "--" : `${power ? bright : 0}% · ${cct}K`}</div></div>
                    <div class="hub-stat-cell"><div class="hub-stat-k">模式</div><div class="hub-stat-v">${isGps ? "定位" : (lamp.mode || "AUTO")}</div></div>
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
                    try {
                        await selectDevice(dev.id);
                        if (actBtn.dataset.cardAct === "3d") {
                            open3dForDevice(dev);
                        } else {
                            switchView("control");
                        }
                    } catch (err) {
                        api().toast(err.message || "切换设备失败");
                    }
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
        $("#navHubBtn")?.addEventListener("click", () => switchView("hub"));
        $("#navControlBtn")?.addEventListener("click", () => switchView("control"));
        $("#hubAddDeviceBtn")?.addEventListener("click", openAddDeviceModal);
        $("#closeAddDeviceBtn")?.addEventListener("click", closeAddDeviceModal);
        $("#doneTokenBtn")?.addEventListener("click", closeAddDeviceModal);
        $("#closeActionModalBtn")?.addEventListener("click", closeActionModal);

        $("#copySnippetBtn")?.addEventListener("click", async () => {
            const text = $("#esp32SnippetPre")?.textContent || "";
            try {
                await navigator.clipboard.writeText(text);
                api().toast("已复制 ESP32 config.py 配置片段，可直接粘贴烧录");
            } catch (_) {
                api().toast("请手动选中框内代码复制");
            }
        });

        $("#addDeviceForm")?.addEventListener("submit", async (event) => {
            event.preventDefault();
            const payload = {
                name: $("#newDeviceName").value.trim(),
                type: $("#newDeviceType").value,
                model_preset: $("#newDevicePreset").value
            };
            const customId = $("#newDeviceId").value.trim();
            if (customId) payload.id = customId;
            try {
                const res = await api().post("/api/devices", payload);
                api().toast(`已添加设备：${res.device.name}`);
                showTokenResult(res.esp32_config_snippet);
                api().render(await api().requestJson("/api/state"));
            } catch (err) {
                api().toast(err.message || "创建设备失败");
            }
        });

        $("#actionEnterControlBtn")?.addEventListener("click", async () => {
            if (!selectedActionDevice) return;
            try {
                await selectDevice(selectedActionDevice.id);
                closeActionModal();
                switchView("control");
            } catch (err) {
                api().toast(err.message || "切换设备失败");
            }
        });

        $("#actionEnter3dBtn")?.addEventListener("click", async () => {
            if (!selectedActionDevice) return;
            try {
                await selectDevice(selectedActionDevice.id);
                open3dForDevice(selectedActionDevice);
            } catch (err) {
                api().toast(err.message || "打开 3D 拆解失败");
            }
        });

        $("#actionRenameBtn")?.addEventListener("click", async () => {
            if (!selectedActionDevice) return;
            const nextName = window.prompt("输入新的设备名称：", selectedActionDevice.name);
            if (!nextName || !nextName.trim()) return;
            try {
                await api().requestJson(`/api/devices/${encodeURIComponent(selectedActionDevice.id)}`, {
                    method: "PATCH",
                    body: JSON.stringify({ name: nextName.trim() })
                });
                closeActionModal();
                api().render(await api().requestJson("/api/state"));
                api().toast("设备名称已更新");
            } catch (err) {
                api().toast(err.message || "重命名失败");
            }
        });

        $("#actionRotateTokenBtn")?.addEventListener("click", async () => {
            if (!selectedActionDevice) return;
            if (!window.confirm(`确定重置「${selectedActionDevice.name}」的连接令牌？旧 ESP32 连接将被立即踢下线，需要重新写入 config.py。`)) return;
            try {
                const res = await api().post(`/api/devices/${encodeURIComponent(selectedActionDevice.id)}/token/rotate`, {});
                closeActionModal();
                showTokenResult(res.esp32_config_snippet);
                api().toast("令牌已刷新，请复制新配置烧录到 ESP32");
            } catch (err) {
                api().toast(err.message || "刷新令牌失败");
            }
        });

        $("#actionDeleteBtn")?.addEventListener("click", async () => {
            if (!selectedActionDevice) return;
            if (!window.confirm(`确定删除设备「${selectedActionDevice.name}」？`)) return;
            try {
                await api().requestJson(`/api/devices/${encodeURIComponent(selectedActionDevice.id)}`, { method: "DELETE" });
                closeActionModal();
                api().render(await api().requestJson("/api/state"));
                api().toast("设备已删除");
            } catch (err) {
                api().toast(err.message || "无法删除设备");
            }
        });

        // 云端密码解锁与登出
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
                api().toast("登录成功，已解锁 SmartLamp Hub");
                await api().startLiveSync();
            } catch (err) {
                if (errBox) {
                    errBox.textContent = err.message || "密码不正确";
                    errBox.classList.remove("hidden");
                }
            }
        });

        $("#logoutBtn")?.addEventListener("click", async () => {
            try {
                api().closeStream();
                await api().post("/api/auth/logout", {});
                $("#authModal")?.classList.remove("hidden");
                api().toast("控制台已锁定");
            } catch (err) {
                api().toast(err.message || "锁定失败");
            }
        });

        window.addEventListener("smartlamp:auth-status", (event) => {
            const auth = event.detail || {};
            $("#logoutBtn")?.classList.toggle("hidden", !auth.auth_required);
        });

        window.addEventListener("smartlamp:auth-required", () => {
            api()?.closeStream();
            $("#authModal")?.classList.remove("hidden");
            $("#authPasswordInput")?.focus();
        });

        window.addEventListener("smartlamp:state", (event) => {
            renderHub(event.detail);
        });
    }

    const params = new URLSearchParams(window.location.search);
    const savedView = (() => {
        try { return sessionStorage.getItem(VIEW_KEY); } catch (_) { return null; }
    })();
    bindEvents();
    switchView(params.get("view") || savedView || "hub");
})();
