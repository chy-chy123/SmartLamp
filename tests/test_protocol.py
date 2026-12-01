import threading
import unittest

import _smartlamp_test_path
from backend.protocol import CommandBuilder, parse_ack_line, parse_telemetry_line


class ProtocolTests(unittest.TestCase):
    def test_all_v2_command_frames(self):
        builder = CommandBuilder()
        self.assertEqual(builder.build_power(True), "CMD:1:POWER:1\n")
        self.assertEqual(builder.build_brightness(75), "CMD:2:BRIGHT:75\n")
        self.assertEqual(builder.build_cct(4200), "CMD:3:CCT:4200\n")
        self.assertEqual(builder.build_mode("AUTO"), "CMD:4:MODE:AUTO\n")
        self.assertEqual(builder.build_target_lux(500), "CMD:5:TARGET_LUX:500\n")
        self.assertEqual(builder.build_alarm(False), "CMD:6:ALARM:0\n")
        self.assertEqual(builder.build_arm(True), "CMD:7:ARM:1\n")
        self.assertEqual(builder.build_ping(), "CMD:8:PING\n")

    def test_invalid_ranges_and_modes_raise_without_clamping(self):
        builder = CommandBuilder()
        invalid_calls = (
            lambda: builder.build_brightness(-1),
            lambda: builder.build_brightness(101),
            lambda: builder.build_cct(2699),
            lambda: builder.build_cct(6501),
            lambda: builder.build_mode("SLEEP"),
            lambda: builder.build_target_lux(99),
            lambda: builder.build_target_lux(801),
            lambda: builder.build_power(2),
        )
        for call in invalid_calls:
            with self.subTest(call=call), self.assertRaises(ValueError):
                call()

    def test_sequence_is_thread_safe(self):
        builder = CommandBuilder()
        frames = []
        lock = threading.Lock()

        def build_frames():
            local = [builder.build_ping() for _ in range(100)]
            with lock:
                frames.extend(local)

        threads = [threading.Thread(target=build_frames) for _ in range(4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        sequences = sorted(int(frame.split(":")[1]) for frame in frames)
        self.assertEqual(sequences, list(range(1, 401)))

    def test_ack_and_err_frames(self):
        self.assertEqual(parse_ack_line("ACK:12:OK\n"), {"type": "ACK", "seq": 12, "status": "OK"})
        self.assertEqual(parse_ack_line("ERR:13:OUT_OF_RANGE"), {"type": "ERR", "seq": 13, "code": "OUT_OF_RANGE"})
        with self.assertRaises(ValueError):
            parse_ack_line("ACK:x:OK")

    def test_telemetry_returns_typed_values(self):
        telemetry = parse_telemetry_line(
            "TEL:power=1,bright=75,cct=4200,lux=498,target_lux=500,mode=AUTO,presence=1,alarm=0,armed=0\n"
        )
        self.assertEqual(
            telemetry,
            {
                "power": True,
                "brightness": 75,
                "cct": 4200,
                "lux": 498,
                "target_lux": 500,
                "mode": "AUTO",
                "presence": True,
                "alarm": False,
                "armed": False,
            },
        )

    def test_telemetry_rejects_malformed_or_out_of_range_fields(self):
        invalid = (
            "TEL:power=1,bright=75,cct=4200,lux=498,target_lux=500,mode=AUTO,presence=1,alarm=0",
            "TEL:power=1,bright=101,cct=4200,lux=498,target_lux=500,mode=AUTO,presence=1,alarm=0,armed=0",
            "TEL:power=1,bright=75,cct=4200,lux=498,target_lux=500,mode=AUTO,presence=1,alarm=0,armed=0,extra=1",
        )
        for frame in invalid:
            with self.subTest(frame=frame), self.assertRaises(ValueError):
                parse_telemetry_line(frame)


if __name__ == "__main__":
    unittest.main()
