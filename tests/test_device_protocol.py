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
        response.read.return_value = b'{"ok":true}'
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

    def test_http_ping_does_not_invent_an_esp32_endpoint(self):
        link = DeviceLink(esp32_url="http://lamp.local", logger=Mock())
        with patch("backend.device_link.select_serial_port", return_value=None) as scan:
            self.assertFalse(link.send_command(CommandBuilder().build_ping()))
        scan.assert_called_once()


if __name__ == "__main__":
    unittest.main()
