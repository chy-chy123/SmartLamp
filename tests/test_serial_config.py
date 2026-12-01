import os
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import app


class SerialPortSelectionTest(unittest.TestCase):
    def test_environment_port_has_priority(self):
        ports = [SimpleNamespace(device="COM9", description="USB serial", hwid="USB VID:PID=F055:9800")]

        with patch.dict(os.environ, {"SMARTLAMP_SERIAL_PORT": "COM77"}):
            selected = app.select_serial_port(ports=ports)

        self.assertEqual(selected, "COM77")

    def test_available_usb_port_is_selected_without_environment_override(self):
        ports = [
            SimpleNamespace(device="COM3", description="Bluetooth link", hwid="BTHENUM"),
            SimpleNamespace(device="COM9", description="USB 串行设备", hwid="USB VID:PID=F055:9800"),
        ]

        with patch.dict(os.environ, {}, clear=True):
            selected = app.select_serial_port(ports=ports)

        self.assertEqual(selected, "COM9")


if __name__ == "__main__":
    unittest.main()
