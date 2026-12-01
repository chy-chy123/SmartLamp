import queue
import socket
import threading
import time
import unittest
from unittest.mock import Mock, patch

import _smartlamp_test_path
from backend.device_link import DeviceLink
from backend.protocol import CommandBuilder

TEL = b"TEL:power=1,bright=50,cct=4200,lux=401,target_lux=500,mode=AUTO,presence=0,alarm=0,armed=1\n"


class Gateway:
    def __init__(self, reply):
        self.reply = reply
        self.received = []
        self.closed = threading.Event()
        self.listener = socket.socket()
        self.listener.bind(("127.0.0.1", 0))
        self.listener.listen()
        self.listener.settimeout(0.1)
        self.address = "127.0.0.1:%d" % self.listener.getsockname()[1]
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def run(self):
        while not self.closed.is_set():
            try:
                client, _ = self.listener.accept()
            except TimeoutError:
                continue
            except OSError:
                if self.closed.is_set():
                    return
                raise
            with client, client.makefile("rb") as stream:
                for frame in stream:
                    self.received.append(frame)
                    response = self.reply(frame, len(self.received))
                    if response is None:
                        break
                    if response:
                        client.sendall(response)

    def close(self):
        self.closed.set()
        self.listener.close()
        self.thread.join(1)


def ack(frame, _=None):
    _, seq, command, *_ = frame.strip().split(b":")
    return b"ACK:" + seq + (b":PONG\n" if command == b"PING" else b":OK\n")


class DeviceLinkTests(unittest.TestCase):
    def setUp(self):
        self.scan = patch("backend.device_link.select_serial_port", return_value=None).start()
        self.addCleanup(patch.stopall)
        self.builder = CommandBuilder()

    def gateway(self, reply=ack, **kwargs):
        gateway = Gateway(reply)
        self.addCleanup(gateway.close)
        link = DeviceLink(gateway.address, logger=Mock(), **kwargs)
        self.addCleanup(link.close)
        return gateway, link

    def test_tcp_reuses_connection_and_streams_telemetry(self):
        telemetry = queue.Queue()
        gateway, link = self.gateway(lambda frame, _: ack(frame) + TEL, on_telemetry=telemetry.put)
        self.assertTrue(link.send_command(self.builder.build_power(True)))
        connection = link._tcp
        self.assertTrue(link.send_command(self.builder.build_ping()))
        self.assertIs(link._tcp, connection)
        self.assertEqual(gateway.received, [b"CMD:1:POWER:1\n", b"CMD:2:PING\n"])
        self.assertEqual(telemetry.get(timeout=1)["lux"], 401)
        self.assertEqual(link.snapshot()["active_transport"], "esp32")

    def test_wrong_seq_times_out_and_retries_once(self):
        gateway, link = self.gateway(lambda frame, count: b"ACK:999:OK\n" if count == 1 else ack(frame))
        self.assertTrue(link.send_command(self.builder.build_cct(4200)))
        self.assertEqual(gateway.received, [b"CMD:1:CCT:4200\n"] * 2)

    def test_wrong_seq_never_reports_success(self):
        gateway, link = self.gateway(lambda *_: b"ACK:999:OK\n")
        self.assertFalse(link.send_command(self.builder.build_power(True)))
        self.assertEqual(len(gateway.received), 2)
        self.assertFalse(link.pending_acks)
        self.assertTrue(link.snapshot()["demo_mode"])

    def test_matching_err_is_not_retried_or_sent_over_serial(self):
        gateway, link = self.gateway(lambda *_: b"ERR:1:OUT_OF_RANGE\n")
        self.assertFalse(link.send_command(self.builder.build_target_lux(500)))
        self.assertEqual(len(gateway.received), 1)
        self.scan.assert_not_called()
        self.assertEqual(link.snapshot()["mcu_last_ack"], "ERR:1:OUT_OF_RANGE")

    def test_disconnect_opens_breaker_fast_then_heartbeat_recovers(self):
        gateway, link = self.gateway(lambda frame, count: None if count == 2 else ack(frame))
        link.breaker_cooldown = 0.4
        self.assertTrue(link.send_command(self.builder.build_power(True)))
        self.assertFalse(link.send_command(self.builder.build_brightness(22)))
        self.assertFalse(link.snapshot()["esp32_connected"])
        start = time.monotonic()
        self.assertFalse(link.send_command(self.builder.build_power(False)))
        self.assertLess(time.monotonic() - start, 0.05)
        self.assertEqual(len(gateway.received), 2)
        link.start()
        deadline = time.monotonic() + 2
        while not link.snapshot()["esp32_connected"] and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertTrue(link.snapshot()["esp32_connected"])
        self.assertIn(b":PING\n", gateway.received[-1])

    def serial_device(self, respond):
        replies = queue.Queue()
        device = Mock()
        def write(frame):
            reply = respond(frame)
            if reply:
                replies.put(reply)
            return len(frame)
        def read():
            try:
                return replies.get(timeout=0.01)
            except queue.Empty:
                return b""
        device.write.side_effect = write
        device.readline.side_effect = read
        self.scan.return_value = "COM9"
        return device

    def test_tcp_connect_failure_falls_back_to_serial_matching_ack(self):
        device = self.serial_device(ack)
        link = DeviceLink("127.0.0.1:19000", logger=Mock())
        self.addCleanup(link.close)
        with patch("backend.device_link.socket.create_connection", side_effect=ConnectionRefusedError), patch(
            "backend.device_link.serial.Serial", return_value=device
        ):
            self.assertTrue(link.send_command(self.builder.build_brightness(45)))
        device.write.assert_called_once_with(b"CMD:1:BRIGHT:45\n")
        self.assertEqual(link.snapshot()["active_transport"], "serial")

    def test_serial_ack_must_match_seq_too(self):
        device = self.serial_device(lambda _: b"ACK:99:OK\n")
        link = DeviceLink(logger=Mock())
        self.addCleanup(link.close)
        with patch("backend.device_link.serial.Serial", return_value=device):
            self.assertFalse(link.send_command(self.builder.build_power(True)))
        self.assertEqual(device.write.call_count, 2)
        self.assertTrue(link.snapshot()["demo_mode"])

    def test_brightness_queue_coalesces_and_preserves_normal_fifo(self):
        frames = queue.Queue()
        link = DeviceLink(logger=Mock())
        self.addCleanup(link.close)
        power, mode = self.builder.build_power(True), self.builder.build_mode("FOCUS")
        link.enqueue_command(power)
        for value in range(20):
            latest = self.builder.build_brightness(value)
            link.enqueue_command(latest, coalesce_key="BRIGHT")
        link.enqueue_command(mode)
        with patch.object(link, "send_command", side_effect=frames.put):
            link.start()
            self.assertEqual([frames.get(timeout=1) for _ in range(3)], [power, latest, mode])
            with self.assertRaises(queue.Empty):
                frames.get(timeout=0.05)


if __name__ == "__main__":
    unittest.main()
