import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import _smartlamp_test_path
import app as app_module
from backend.config_store import ConfigStore, parse_esp32_endpoint
from backend.device_link import DeviceLink
from backend.security import SecurityManager


class ApiAndConfigTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        root = Path(self.temp_dir.name)
        self.config_path = root / "config" / "smartlamp_config.json"
        self.snapshot_dir = root / "snapshots"
        self.store = ConfigStore(self.config_path)
        self.config_patcher = patch("app.ConfigStore", return_value=self.store)
        self.security_patcher = patch(
            "app.SecurityManager",
            side_effect=lambda config_store, logger=None: SecurityManager(
                config_store,
                snapshot_dir=self.snapshot_dir,
                logger=logger,
            ),
        )
        self.device_patcher = patch.object(DeviceLink, "send_command", return_value=False)
        self.config_patcher.start()
        self.security_patcher.start()
        self.device_patcher.start()
        self.flask_app = app_module.create_app(enable_camera=False, devices_path=root / 'devices.json')
        self.flask_app.config.update(TESTING=True)
        self.client = self.flask_app.test_client()

    def tearDown(self):
        self.flask_app.extensions["smartlamp"]["hub"].close()
        self.device_patcher.stop()
        self.security_patcher.stop()
        self.config_patcher.stop()
        self.temp_dir.cleanup()

    def test_online_arm_guard_and_demo_clock_resync(self):
        services = self.flask_app.extensions["smartlamp"]
        hub, device, sim = services["hub"], services["device"], services["simulator"]
        links = device.snapshot()
        links.update(active_transport="serial", demo_mode=False)
        now = [10.0]
        # This case exercises the post-ACK guard. Rejection now has its own regression.
        with patch.object(device, "send_bound", return_value="ack"), patch.object(device, "snapshot", return_value=links), patch.object(
                hub, "_monotonic", side_effect=lambda: now[0]):
            response = self.client.post("/api/security", json={"armed": True})
            self.assertTrue(response.json["state"]["security"]["armed"])
            stale = dict(sim.telemetry(), armed=False)
            # Feed the serial sample store (the hub no longer caches stale local TEL).
            from backend.device_link import record_sample
            record_sample(device._samples['serial'], stale, time.time(), time.monotonic())
            now[0] += 1.49
            self.assertTrue(hub.get_snapshot()["security"]["armed"])
            now[0] += 0.02
            self.assertFalse(hub.get_snapshot()["security"]["armed"])
            now[0] += 86400
            links.update(active_transport="demo", demo_mode=True)
            with patch.object(sim, "_step", wraps=sim._step) as step:
                hub.get_snapshot()
                step.assert_not_called()
                now[0] += 0.2
                hub.get_snapshot()
                step.assert_called_once()

    def test_alarm_does_not_wait_for_provider_and_reserves_cooldown(self):
        self.store.save({"pushplus_token": "test-token"})
        entered, release = threading.Event(), threading.Event()
        security = self.flask_app.extensions["smartlamp"]["security"]

        def send(*args):
            entered.set()
            release.wait(2)
            return {"sent": True, "mode": "live", "provider": "pushplus", "message": "ok"}

        with patch.object(security, "dispatch_notification", side_effect=send) as notify:
            try:
                start = time.monotonic()
                first = self.client.post("/api/alarm", json={"active": True})
                self.assertLess(time.monotonic() - start, 1)
                self.assertTrue(entered.wait(1))
                self.assertFalse(first.json["cooldown"])
                self.assertFalse(first.json["notification"]["sent"])
                self.assertEqual(first.json["state"]["security"]["last_notification"], first.json["notification"])
                self.assertTrue(self.client.post("/api/alarm", json={"active": True}).json["cooldown"])
                notify.assert_called_once()
            finally:
                release.set()

    def test_notification_keys_are_strict_and_rejected_before_save(self):
        for key in ("serverchan_key", "pushplus_token"):
            for bad in ("abc", "../secret", "bad?query", "test\n", "a" * 129, 1234):
                response = self.client.post("/api/config", json={key: bad})
                self.assertEqual(response.status_code, 400)
                self.assertEqual(self.store.load()[key], "")
            for good in ("x_9-", "A" * 128):
                self.assertEqual(self.client.post("/api/config", json={key: good}).status_code, 200)

    def test_config_routes_share_mode_and_client_frames_use_memory(self):
        for route in ("/api/config", "/api/vision/config"):
            for mode, expected in (("auto", "AUTO"), ("gesture", "MANUAL"), ("auto", "AUTO"), ("manual", "MANUAL")):
                self.assertEqual(self.client.post(route, json={"interaction_mode": mode}).status_code, 200)
                self.assertEqual(self.client.get("/api/state").json["lamp"]["mode"], expected)
        with patch.object(self.store, "load", side_effect=AssertionError("unexpected disk access")):
            response = self.client.post("/api/vision/client_gesture", json={"gesture": None, "active": False})
            self.assertEqual(response.status_code, 200)

    def test_state_snapshot_matches_frozen_top_level_and_nested_fields(self):
        response = self.client.get("/api/state")
        self.assertEqual(response.status_code, 200)
        state = response.json
        self.assertEqual(
            set(state),
            {"ok", "timestamp", "lamp", "vision", "security", "links", "telemetry_history", "optional_gps", "logs", "active_device_id", "devices", "server_mode", "auth_required"},
        )
        self.assertEqual(
            set(state["lamp"]),
            {"power", "brightness", "cct", "mode", "target_lux", "current_lux", "presence", "alarm_active"},
        )
        self.assertEqual(
            set(state["vision"]),
            {"camera_ready", "fps", "interaction_mode", "detected_gesture", "gesture_progress", "last_triggered_gesture", "last_action", "confidence", "mapping"},
        )
        self.assertEqual(
            set(state["security"]),
            {"armed", "intrusion_state", "alert_cooldown_seconds", "last_snapshot_url", "last_notification"},
        )
        self.assertEqual(
            set(state["links"]),
            {"active_transport", "serial_port", "serial_connected", "esp32_url", "esp32_connected", "mcu_last_ack", "mcu_last_telemetry_at", "demo_mode", "cloud_gateway_enabled", "cloud_tcp_port", "cloud_connected_devices"},
        )
        self.assertEqual(set(state["optional_gps"]), {"enabled", "status", "last_location"})

    def test_lamp_api_supports_partial_updates_and_rejects_out_of_range(self):
        response = self.client.post("/api/lamp", json={"brightness": 82})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json["state"]["lamp"]["brightness"], 82)
        self.assertEqual(response.json["state"]["lamp"]["mode"], "MANUAL")
        invalid = self.client.post("/api/lamp", json={"cct": 7000})
        self.assertEqual(invalid.status_code, 400)
        self.assertFalse(invalid.json["ok"])

    def test_interaction_mode_preserves_focus_and_night(self):
        for mode in ("FOCUS", "NIGHT", "AUTO"):
            self.client.post("/api/lamp", json={"mode": mode})
            response = self.client.post("/api/vision/config", json={"interaction_mode": "manual"})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(self.client.get("/api/state").json["lamp"]["mode"], "MANUAL" if mode == "AUTO" else mode)

    def test_security_cooldown_boundary_and_snapshot_state(self):
        now = [100.0]
        manager = SecurityManager(self.store, self.snapshot_dir, clock=lambda: now[0])
        with patch.object(manager, "dispatch_notification", return_value={"sent": True}) as send:
            self.assertFalse(manager.trigger_alert("test", "/first")["cooldown"])
            now[0] = 159.99
            self.assertTrue(manager.trigger_alert("repeat", "/second")["cooldown"])
            self.assertEqual(manager.last_snapshot_url, "/second")
            self.assertEqual(manager.intrusion_state, "alarm")
            now[0] = 160
            self.assertFalse(manager.trigger_alert("boundary")["cooldown"])
            self.assertEqual(send.call_count, 2)

    def test_notification_rejects_provider_error_and_redacts(self):
        self.store.save({"pushplus_token": "secret-123"})
        manager = SecurityManager(self.store, self.snapshot_dir)
        from unittest.mock import Mock
        response = Mock()
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock(return_value=False)
        response.read.return_value = b'{"code":500,"msg":"secret-123"}'
        with patch("backend.security.urlrequest.urlopen", return_value=response):
            result = manager.dispatch_notification("test", "test")
        self.assertFalse(result["sent"])
        self.assertNotIn("secret-123", json.dumps(result))

    def test_esp32_tcp_endpoint_validation(self):
        for value in ("192.168.1.88", "192.168.1.88:9000", "tcp://192.168.1.88:9000",
                      "http://192.168.1.88", "http://192.168.1.88:80"):
            self.assertEqual(parse_esp32_endpoint(value), ("192.168.1.88", 9000))
        self.assertEqual(parse_esp32_endpoint("127.0.0.1:19000"), ("127.0.0.1", 19000))
        for invalid in ("http://u:p@host", "tcp://host:0", "host:65536", "host:abc", "host/path"):
            self.assertEqual(self.client.post("/api/config", json={"esp32_url": invalid}).status_code, 400)

    def test_camera_callbacks_do_not_wait_for_transport_or_notification(self):
        entered = threading.Event()
        notified = threading.Event()
        release = threading.Event()

        def slow_send(*args):
            entered.set()
            release.wait(2)
            return False

        def slow_notify(*args):
            notified.set()
            release.wait(2)
            return {"sent": True}

        with patch.dict("os.environ", {"SMARTLAMP_DISABLE_CAMERA": "0"}):
            services = app_module.create_app(enable_camera=True).extensions["smartlamp"]
        camera = services["camera"]
        device = services["device"]
        self.addCleanup(device.close)
        try:
            with patch.object(device, "send_command", side_effect=slow_send), patch.object(
                services["security"], "dispatch_notification", side_effect=slow_notify
            ):
                device.start()
                began = time.monotonic()
                camera.on_update(pinch_brightness=42)
                self.assertLess(time.monotonic() - began, 0.05)
                self.assertTrue(entered.wait(1))
                began = time.monotonic()
                camera.on_trigger("fist_sos")
                self.assertLess(time.monotonic() - began, 0.05)
                self.assertTrue(notified.wait(1))
                self.assertTrue(services["hub"].get_snapshot()["lamp"]["alarm_active"])
        finally:
            release.set()

    def test_config_persists_partial_merge_and_redacts_secrets(self):
        self.store.save({"pushplus_token": "push-secret", "serverchan_key": "server-secret"})
        response = self.client.post("/api/config", json={"esp32_url": "http://192.168.1.88"})
        self.assertEqual(response.status_code, 200)
        body = response.get_data(as_text=True)
        self.assertNotIn("push-secret", body)
        self.assertNotIn("server-secret", body)
        self.assertTrue(response.json["config"]["pushplus_token_configured"])
        self.assertTrue(response.json["config"]["serverchan_key_configured"])
        self.assertEqual(response.json["config"]["esp32_url"], "http://192.168.1.88")
        self.assertEqual(self.store.load()["pushplus_token"], "push-secret")
        self.assertEqual(self.store.load()["serverchan_key"], "server-secret")
        self.client.post("/api/config", json={"pushplus_token": ""})
        self.assertEqual(self.store.load()["pushplus_token"], "push-secret")
        config_read = self.client.post("/api/config", json={})
        self.assertEqual(config_read.json["vision"]["min_confidence"], 0.75)
        self.assertNotIn("push-secret", json.dumps(config_read.json))

    def test_alarm_cooldown_and_security_arm_state(self):
        first = self.client.post("/api/alarm", json={"active": True, "reason": "test"})
        second = self.client.post("/api/alarm", json={"active": True, "reason": "repeat"})
        self.assertEqual(first.status_code, 200)
        self.assertFalse(first.json["cooldown"])
        self.assertTrue(second.json["cooldown"])
        self.assertEqual(first.json["notification"]["mode"], "simulated")
        armed = self.client.post("/api/security", json={"armed": True})
        self.assertTrue(armed.json["state"]["security"]["armed"])

    def test_simulated_snapshot_and_snapshot_history(self):
        captured = self.client.post("/api/snapshot", json={})
        self.assertEqual(captured.status_code, 200)
        self.assertTrue(captured.json["url"].endswith(".jpg"))
        self.assertTrue((self.snapshot_dir / captured.json["url"].split("/")[-1]).exists())
        history = self.client.get("/api/snapshots")
        self.assertEqual(len(history.json["snapshots"]), 1)

    def test_snapshot_and_alarm_write_jpeg_to_unicode_path(self):
        snapshot_dir = self.snapshot_dir / "抓拍测试"
        self.flask_app.extensions["smartlamp"]["security"].snapshot_dir = snapshot_dir

        captured = self.client.post("/api/snapshot", json={})
        self.assertEqual(captured.status_code, 200)
        alarm = self.client.post("/api/alarm", json={"active": True})
        self.assertEqual(alarm.status_code, 200)

        urls = (captured.json["url"], alarm.json["state"]["security"]["last_snapshot_url"])
        self.assertNotEqual(*urls)
        for url in urls:
            self.assertRegex(url, r"^/static/snapshots/snap_[0-9_]+\.jpg$")
            jpeg = (snapshot_dir / url.rsplit("/", 1)[1]).read_bytes()
            self.assertTrue(jpeg.startswith(b"\xff\xd8"))
            self.assertTrue(jpeg.endswith(b"\xff\xd9"))

    def test_simulation_events_and_offline_gesture_progress(self):
        dark = self.client.post("/api/sim/event", json={"event": "dark"})
        self.assertEqual(dark.status_code, 200)
        self.assertEqual(dark.json["state"]["lamp"]["current_lux"], round(35 + 800 * 0.75 ** 2.2))
        pinch = self.client.post("/api/sim/event", json={"event": "pinch_demo", "brightness": 45})
        self.assertEqual(pinch.json["state"]["lamp"]["brightness"], 45)
        progress = self.client.post(
            "/api/sim/event",
            json={"event": "gesture", "gesture": "fist_sos", "active": True},
        )
        self.assertEqual(progress.json["gesture_progress"], 0.0)
        released = self.client.post(
            "/api/sim/event",
            json={"event": "gesture", "gesture": "fist_sos", "active": False},
        )
        self.assertEqual(released.json["gesture_progress"], 0.0)
        invalid = self.client.post("/api/sim/event", json={"event": "unknown"})
        self.assertEqual(invalid.status_code, 400)
        malformed = self.client.post("/api/sim/event", json={"event": ["dark"]})
        self.assertEqual(malformed.status_code, 400)

    def test_home_and_camera_unavailable_responses(self):
        self.assertEqual(self.client.get("/").status_code, 200)
        response = self.client.get("/video_feed")
        self.assertEqual(response.status_code, 503)
        self.assertFalse(response.json["ok"])

    def test_sse_stream_emits_json_data_event(self):
        response = self.client.get("/api/stream", buffered=False)
        first_event = next(response.response).decode("utf-8")
        self.assertTrue(first_event.startswith("data: "))
        self.assertIn('"telemetry_history"', first_event)
        response.close()

    def test_fist_sos_gesture_updates_last_action_and_triggers_alarm(self):
        clock = iter([10.0, 12.0])
        real_gsm = app_module.GestureStateMachine
        with patch("app.GestureStateMachine", side_effect=lambda **kw: real_gsm(now=lambda: next(clock), **kw)):
            test_app = app_module.create_app(enable_camera=False)
            test_app.config.update(TESTING=True)
            client = test_app.test_client()
            first = client.post("/api/sim/event", json={"event": "gesture", "gesture": "fist_sos", "active": True})
            second = client.post("/api/sim/event", json={"event": "gesture", "gesture": "fist_sos", "active": True})
        self.assertEqual(first.status_code, 200)
        self.assertEqual(second.status_code, 200)
        self.assertEqual(second.json["triggered"], "fist_sos")
        state = test_app.extensions["smartlamp"]["hub"].get_snapshot()
        self.assertTrue(state["lamp"]["alarm_active"])
        self.assertEqual(state["vision"]["last_action"], "触发紧急报警")
        self.assertTrue(any("触发紧急报警" in entry["message"] for entry in state["logs"]))

    def test_pinch_dim_respects_interaction_mode_gate(self):
        clock = iter([10.0, 10.4, 10.8, 11.0, 11.4])
        real_gsm = app_module.GestureStateMachine
        with patch("app.GestureStateMachine", side_effect=lambda **kw: real_gsm(now=lambda: next(clock), **kw)):
            test_app = app_module.create_app(enable_camera=False)
            test_app.config.update(TESTING=True)
            client = test_app.test_client()
            client.post("/api/vision/config", json={"interaction_mode": "auto"})
            before = client.get("/api/state").json["lamp"]["brightness"]
            client.post("/api/sim/event", json={"event": "gesture", "gesture": "pinch_dim", "active": True, "brightness": 33})
            ignored = client.post("/api/sim/event", json={"event": "gesture", "gesture": "pinch_dim", "active": True, "brightness": 33})
            self.assertEqual(ignored.status_code, 200)
            self.assertTrue(ignored.json["ignored_by_mode"])
            self.assertEqual(ignored.json["state"]["lamp"]["brightness"], before)
            self.assertEqual(ignored.json["state"]["lamp"]["mode"], "AUTO")

            client.post("/api/vision/config", json={"interaction_mode": "gesture"})
            client.post("/api/sim/event", json={"event": "gesture", "gesture": "pinch_dim", "active": False})
            client.post("/api/sim/event", json={"event": "gesture", "gesture": "pinch_dim", "active": True, "brightness": 33})
            applied = client.post("/api/sim/event", json={"event": "gesture", "gesture": "pinch_dim", "active": True, "brightness": 33})
            self.assertFalse(applied.json["ignored_by_mode"])
            self.assertEqual(applied.json["state"]["lamp"]["brightness"], 33)
            self.assertEqual(applied.json["state"]["lamp"]["mode"], "MANUAL")

    def test_config_update_syncs_provider_and_preserves_live_confidence(self):
        initial = self.client.get("/api/state").json
        self.assertEqual(initial["vision"]["confidence"], 0.0)
        self.assertEqual(initial["security"]["last_notification"]["provider"], "pushplus")

        updated = self.client.post(
            "/api/config",
            json={"notification_provider": "serverchan", "min_confidence": 0.85},
        )
        self.assertEqual(updated.status_code, 200)
        self.assertEqual(updated.json["vision"]["min_confidence"], 0.85)
        state = self.client.get("/api/state").json
        self.assertEqual(state["vision"]["confidence"], 0.0)
        self.assertEqual(state["security"]["last_notification"]["provider"], "serverchan")


if __name__ == "__main__":
    unittest.main()
