import errno
from pathlib import Path
import runpy
import sys
from types import SimpleNamespace
from unittest.mock import Mock

import pytest


@pytest.mark.parametrize("cloud", [False, True])
@pytest.mark.parametrize("with_fault", [False, True])
def test_nonblocking_idle_preserves_uart_bridge_until_eof(monkeypatch, cloud, with_fault):
    config = SimpleNamespace(F407_UART_ID=2, F407_UART_TX=17, F407_UART_RX=16,
                             CLOUD_HOST="lamp.example" if cloud else "")
    if cloud:
        config.F407_BAUDRATE = 57600
    uart, client, listener = Mock(), Mock(), Mock()
    fault = (b'TEL2:power=1,bright=75,cct=4200,lux=0,target_lux=500,mode=AUTO,'
             b'presence=1,alarm=0,armed=0,lux_valid=0\n')
    uart.any.side_effect = [with_fault, with_fault, False]
    uart.read.side_effect = [fault[:9], fault[9:]]
    frame = b"CMD:1:PING\n"
    uart.write.return_value = len(frame)
    client.recv.side_effect = [None, frame, b""]
    listener.accept.side_effect = [(client, None), OSError(errno.EAGAIN), OSError(errno.EAGAIN)]
    machine = SimpleNamespace(UART=Mock(return_value=uart))
    network = Mock()
    network.WLAN.return_value.ifconfig.return_value = ("127.0.0.1",)
    for name, module in (("config", config), ("machine", machine), ("network", network)):
        monkeypatch.setitem(sys.modules, name, module)
    path = Path(__file__).resolve().parents[1] / "firmware/esp32_micropython/main.py"
    serve = runpy.run_path(str(path))["serve"]
    clock = SimpleNamespace(ticks_ms=lambda: 0, ticks_add=int.__add__, ticks_diff=int.__sub__,
                            sleep_ms=Mock(side_effect=[None, None, StopIteration]))
    sockets = Mock()
    sockets.socket.return_value = listener
    serve.__globals__.update(time=clock, socket=sockets, dial_cloud=lambda: client)
    with pytest.raises(StopIteration):
        serve()
    assert machine.UART.call_args.kwargs["baudrate"] == (57600 if cloud else 115200)
    uart.write.assert_called_once_with(frame)
    client.close.assert_called_once()
    if with_fault:
        client.sendall.assert_called_once_with(fault)
    else:
        client.sendall.assert_not_called()
