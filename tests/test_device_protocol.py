import json
import unittest
from urllib.error import URLError
from unittest.mock import Mock, patch

import _smartlamp_test_path
from backend.device_link import DeviceLink
from backend.protocol import CommandBuilder


class DeviceLinkTests(unittest.TestCase):
    def test_esp32_http_is_preferred_and_uses_frozen_lamp_fields(self):
        response = Mock()
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock(return_value=False)
        response.read.return_value = b'{"ok":true,"ack":"ACK:1:OK","telemetry":null}'
        link = DeviceLink(esp32_url="http://lamp.local", logger=Mock())
        with patch("backend.device_link.urlrequest.urlopen", return_value=response) as open_url:
            sent = link.send_command(CommandBuilder().build_power(True))

        request = open_url.call_args.args[0]
        self.assertTrue(sent)
        self.assertEqual(request.full_url, "http://lamp.local/api/lamp")
        self.assertEqual(json.loads(request.data), {"power": True})
        self.assertEqual(link.snapshot()["active_transport"], "esp32")
        self.assertFalse(link.snapshot()["demo_mode"])

    def test_http_failure_falls_back_to_serial_frame(self):
        serial_device = Mock()
        serial_device.is_open = True
        link = DeviceLink(esp32_url="http://lamp.local", logger=Mock())
        with (
            patch("backend.device_link.urlrequest.urlopen", side_effect=URLError("offline")),
            patch("backend.device_link.select_serial_port", return_value="COM9"),
            patch("backend.device_link.serial.Serial", return_value=serial_device),
        ):
            sent = link.send_command(CommandBuilder().build_brightness(45))

        self.assertTrue(sent)
        serial_device.write.assert_called_once_with(b"CMD:1:BRIGHT:45\n")
        self.assertEqual(link.snapshot()["active_transport"], "serial")

    def test_missing_hardware_stays_explicitly_in_demo_mode(self):
        entries = []
        link = DeviceLink(logger=lambda message, level: entries.append((message, level)))
        with patch("backend.device_link.select_serial_port", return_value=None):
            sent = link.send_command(CommandBuilder().build_ping())
        snapshot = link.snapshot()
        self.assertFalse(sent)
        self.assertTrue(snapshot["demo_mode"])
        self.assertFalse(snapshot["serial_connected"])
        self.assertEqual(snapshot["active_transport"], "demo")
        self.assertTrue(any(level == "WARN" for _, level in entries))

    def test_http_ping_and_telemetry(self):
        tel = "TEL:power=1,bright=75,cct=4200,lux=498,target_lux=500,mode=AUTO,presence=1,alarm=0,armed=0"
        callback = Mock()
        link = DeviceLink(esp32_url="http://lamp.local", on_telemetry=callback)
        response = Mock()
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock(return_value=False)
        response.read.return_value = json.dumps({"ok": True, "ack": "ACK:1:PONG", "telemetry": tel}).encode()
        with patch("backend.device_link.urlrequest.urlopen", return_value=response) as request:
            self.assertTrue(link.send_command(CommandBuilder().build_ping()))
        self.assertEqual(request.call_args.args[0].full_url, "http://lamp.local/api/state")
        self.assertEqual(callback.call_args.args[0]["lux"], 498)

    def test_serial_frame_callbacks_and_rejection(self):
        telemetry, ack, logger = Mock(), Mock(), Mock()
        link = DeviceLink(on_telemetry=telemetry, on_ack=ack, logger=logger)
        link._receive_frame("TEL:power=1,bright=50,cct=4200,lux=401,target_lux=500,mode=AUTO,presence=0,alarm=0,armed=1", "serial")
        self.assertEqual(telemetry.call_args.args[0]["brightness"], 50)
        link._receive_frame("ERR:2:OUT_OF_RANGE", "serial")
        ack.assert_called_with("ERR:2:OUT_OF_RANGE")
        self.assertEqual(link.snapshot()["mcu_last_ack"], "ERR:2:OUT_OF_RANGE")
        with self.assertRaises(ValueError):
            link._receive_frame("ACK:3:INVALID", "serial")

    def test_gateway_false_success_falls_back(self):
        response = Mock()
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock(return_value=False)
        response.read.return_value = b'{"ok":true}'
        link = DeviceLink(esp32_url="http://lamp.local", logger=Mock())
        with patch("backend.device_link.urlrequest.urlopen", return_value=response), patch("backend.device_link.select_serial_port", return_value=None):
            self.assertFalse(link.send_command(CommandBuilder().build_power(True)))
        self.assertTrue(link.snapshot()["demo_mode"])

    def test_heartbeat_failure_warns_once_without_spamming_logs(self):
        entries = []
        link = DeviceLink(esp32_url="http://offline.local", logger=lambda message, level: entries.append((message, level)))
        builder = CommandBuilder()
        with patch("backend.device_link.urlrequest.urlopen", side_effect=URLError("offline")):
            self.assertFalse(link.send_command(builder.build_ping(), heartbeat=True))
            self.assertFalse(link.send_command(builder.build_ping(), heartbeat=True))
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0][1], "WARN")


if __name__ == "__main__":
    unittest.main()
