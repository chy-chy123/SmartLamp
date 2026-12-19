"""SmartLamp LAN/cloud gateway: bounded, byte-preserving TCP/UART transport."""
import errno
import socket
import time

import config
import network
from machine import UART

TCP_PORT = getattr(config, "TCP_PORT", 9000)
CLOUD_HOST = getattr(config, "CLOUD_HOST", "")
CLOUD_PORT = getattr(config, "CLOUD_PORT", 9000)
DEVICE_ID = getattr(config, "DEVICE_ID", "lamp-main")
DEVICE_TOKEN = getattr(config, "DEVICE_TOKEN", "")
MAX_LINE = 180
RECONNECT_MS = 5000
RETRY_IO = (errno.EAGAIN, getattr(errno, "EWOULDBLOCK", errno.EAGAIN))


class Lines:
    def __init__(self):
        self.data = bytearray()
        self.discard = False

    def feed(self, data, prefixes):
        for byte in data:
            if byte == 10:
                if not self.discard:
                    line = bytes(self.data)
                    if any(line.startswith(prefix) for prefix in prefixes):
                        yield line + b"\n"
                self.data = bytearray()
                self.discard = False
            elif byte == 13:
                continue
            elif not self.discard:
                if len(self.data) >= MAX_LINE or byte < 32 or byte > 126:
                    self.discard = True
                    print("Discarded invalid bridge line")
                else:
                    self.data.append(byte)


def close_socket(sock):
    if sock is not None:
        try:
            sock.close()
        except OSError as exc:
            print("Socket close error:", exc)


def dial_cloud():
    family, kind, proto, _, address = socket.getaddrinfo(CLOUD_HOST, CLOUD_PORT, 0, socket.SOCK_STREAM)[0]
    sock = socket.socket(family, kind, proto)
    try:
        sock.settimeout(3)
        sock.connect(address)
        sock.sendall(("AUTH:%s:%s\n" % (DEVICE_ID, DEVICE_TOKEN)).encode())
        expected = ("AUTH_OK:%s\n" % DEVICE_ID).encode()
        deadline = time.ticks_add(time.ticks_ms(), 3000)
        line = bytearray()
        while len(line) < MAX_LINE:
            remaining = time.ticks_diff(deadline, time.ticks_ms())
            if remaining <= 0:
                raise OSError("Cloud authentication timed out")
            sock.settimeout(remaining / 1000)
            data = sock.recv(1)
            if not data:
                break
            line.extend(data)
            if data == b"\n":
                break
        if line != expected:
            raise OSError("Cloud authentication rejected")
        sock.setblocking(False)
        print("Cloud gateway authenticated:", DEVICE_ID)
        return sock
    except OSError:
        close_socket(sock)
        raise


def serve():
    uart = UART(config.F407_UART_ID, baudrate=getattr(config, "F407_BAUDRATE", 115200),
                tx=config.F407_UART_TX, rx=config.F407_UART_RX, timeout=0)
    wlan = network.WLAN(network.STA_IF)
    wlan.active(True)
    server = client = None
    to_uart, to_pc = Lines(), Lines()
    last_connect = time.ticks_add(time.ticks_ms(), -RECONNECT_MS)
    last_dial = last_connect
    while True:
        try:
            now = time.ticks_ms()
            if not wlan.isconnected():
                close_socket(client)
                close_socket(server)
                client = server = None
                if time.ticks_diff(now, last_connect) >= RECONNECT_MS:
                    last_connect = now
                    wlan.connect(config.WIFI_SSID, config.WIFI_PASSWORD)
            elif CLOUD_HOST:
                if client is None and time.ticks_diff(now, last_dial) >= RECONNECT_MS:
                    last_dial = now
                    client = dial_cloud()
                    to_uart = Lines()
                    to_pc = Lines()
            else:
                if server is None:
                    candidate = socket.socket()
                    try:
                        candidate.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                        candidate.bind(("0.0.0.0", TCP_PORT))
                        candidate.listen(1)
                        candidate.setblocking(False)
                    except OSError:
                        close_socket(candidate)
                        raise
                    server = candidate
                    print("TCP gateway:", wlan.ifconfig()[0], TCP_PORT)
                try:
                    replacement, _ = server.accept()
                except OSError as exc:
                    if exc.args[0] not in RETRY_IO:
                        close_socket(server)
                        server = None
                        raise
                else:
                    close_socket(client)
                    client = replacement
                    client.setblocking(False)
                    to_uart = Lines()
                    to_pc = Lines()
            if client is not None:
                try:
                    data = client.recv(512)
                except OSError as exc:
                    if exc.args[0] not in RETRY_IO:
                        raise
                else:
                    if data is None:
                        pass  # Nonblocking idle; still drain UART below.
                    elif data == b"":
                        close_socket(client)
                        client = None
                    else:
                        for line in to_uart.feed(data, (b"CMD:",)):
                            if uart.write(line) != len(line):
                                raise OSError("Short UART write")
            if uart.any():
                for line in to_pc.feed(uart.read(512) or b"", (b"ACK:", b"ERR:", b"TEL:", b"TEL2:")):
                    if client is not None:
                        # MicroPython sendall is only defined for blocking sockets.
                        # Bound the timeout; drop a slow client rather than buffering stale ACKs.
                        client.settimeout(0.50 if CLOUD_HOST else 0.02)
                        client.sendall(line)
                        client.setblocking(False)
        except OSError as exc:
            close_socket(client)
            client = None
            print("Gateway I/O:", exc)
        time.sleep_ms(2)


if __name__ == "__main__":
    serve()
