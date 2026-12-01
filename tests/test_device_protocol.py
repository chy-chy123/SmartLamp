import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

import app


class DeviceProtocolTest(unittest.TestCase):
    def test_f407_packets_use_real_lamp_protocol(self):
        self.assertEqual(app.build_f407_packet("开启灯光"), "L:1\n")
        self.assertEqual(app.build_f407_packet("关闭灯光"), "L:0\n")
        self.assertEqual(app.build_f407_packet("触发报警"), "A:1\n")
        self.assertEqual(app.build_f407_packet("调节亮度", brightness=128), "B:100\n")
        self.assertEqual(app.build_f407_packet("调节亮度", brightness=-8), "B:0\n")

    def test_esp32_transport_is_preferred_when_url_is_configured(self):
        serial_mock = Mock()

        with patch.object(app, "serial_device", serial_mock), patch.object(app, "send_esp32_json", return_value={"ok": True, "status": {"lamp": True}}) as esp32:
            app.set_runtime(esp32_url="http://lamp.local")

            ok = app.send_device_command("开启灯光", "manual", brightness=72)

        self.assertTrue(ok)
        esp32.assert_called_once_with("/api/lamp", {"command": "on", "brightness": 72})
        serial_mock.write.assert_not_called()

    def test_serial_fallback_sends_newline_protocol_packet(self):
        serial_mock = Mock()

        with patch.object(app, "serial_device", serial_mock):
            app.set_runtime(esp32_url="")

            ok = app.send_device_command("调节亮度", "manual", brightness=45)

        self.assertTrue(ok)
        serial_mock.write.assert_called_once_with(b"B:45\n")


class AlertNotificationTest(unittest.TestCase):
    def test_alert_cooldown_blocks_repeated_messages(self):
        last_sent = {}

        first = app.should_send_alert("emergency", now=100.0, last_sent=last_sent, cooldown_seconds=60)
        second = app.should_send_alert("emergency", now=130.0, last_sent=last_sent, cooldown_seconds=60)
        third = app.should_send_alert("emergency", now=161.0, last_sent=last_sent, cooldown_seconds=60)

        self.assertTrue(first)
        self.assertFalse(second)
        self.assertTrue(third)

    def test_notification_without_token_is_simulated(self):
        result = app.dispatch_notification(
            title="SmartLamp 测试",
            content="未配置 token 时只记录日志",
            token="",
            provider="pushplus",
        )

        self.assertEqual(result["mode"], "simulated")
        self.assertFalse(result["sent"])


class ControlApiTest(unittest.TestCase):
    def setUp(self):
        app.set_runtime(esp32_url="", security_armed=False, alert_cooldown_seconds=60)

    def test_security_api_toggles_armed_state(self):
        client = app.app.test_client()

        response = client.post("/api/security", json={"armed": True})

        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json["runtime"]["security_armed"])

    def test_location_api_accepts_gps_payload(self):
        client = app.app.test_client()

        response = client.post("/api/location", json={"lat": 35.4901, "lon": 112.8513, "source": "gps"})

        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json["ok"])
        self.assertEqual(response.json["runtime"]["last_location"]["source"], "gps")

    def test_config_api_updates_runtime_connection_settings(self):
        client = app.app.test_client()

        response = client.post("/api/config", json={"esp32_url": "http://192.168.4.20", "alert_cooldown_seconds": 90})

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json["runtime"]["esp32_url"], "http://192.168.4.20")
        self.assertEqual(response.json["runtime"]["alert_cooldown_seconds"], 90)


class GpsParsingTest(unittest.TestCase):
    def test_gprmc_sentence_converts_to_decimal_degrees(self):
        sentence = "$GPRMC,092204.999,A,3956.1234,N,11623.4567,E,0.00,0.00,200520,,,A*68"

        parsed = app.parse_gprmc_sentence(sentence)

        self.assertAlmostEqual(parsed["lat"], 39.93539, places=5)
        self.assertAlmostEqual(parsed["lon"], 116.390945, places=5)
        self.assertTrue(parsed["valid"])


class LocalConfigTest(unittest.TestCase):
    def test_local_json_config_is_loaded(self):
        with TemporaryDirectory() as tmp:
            config_path = Path(tmp) / "smartlamp_config.json"
            config_path.write_text('{"esp32_url": "http://192.168.1.88", "pushplus_token": "abc"}', encoding="utf-8")

            config = app.load_local_config(config_path)

        self.assertEqual(config["esp32_url"], "http://192.168.1.88")
        self.assertEqual(config["pushplus_token"], "abc")


if __name__ == "__main__":
    unittest.main()
