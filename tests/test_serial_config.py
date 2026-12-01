import unittest
from types import SimpleNamespace

import _smartlamp_test_path
from backend.device_link import select_serial_port


class SerialPortSelectionTests(unittest.TestCase):
    def test_selects_supported_mcu_or_usb_serial_adapter(self):
        ports = [
            SimpleNamespace(device="COM3", description="Bluetooth link", hwid="BTHENUM"),
            SimpleNamespace(device="COM9", description="USB Serial", hwid="USB VID:PID=1A86:7523"),
        ]
        self.assertEqual(select_serial_port(ports=ports), "COM9")

    def test_returns_none_when_no_supported_port_is_present(self):
        ports = [SimpleNamespace(device="COM3", description="Bluetooth link", hwid="BTHENUM")]
        self.assertIsNone(select_serial_port(ports=ports))
        self.assertIsNone(select_serial_port(ports=[]))

    def test_explicit_serial_selection_takes_precedence(self):
        self.assertEqual(select_serial_port(ports=[], requested="COM77"), "COM77")


if __name__ == "__main__":
    unittest.main()
