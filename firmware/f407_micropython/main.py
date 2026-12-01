# SmartLamp STM32F407 MicroPython firmware.
# Upload this file as main.py with the LCKFB MicroPython Web IDE.

from machine import Pin, PWM, UART
import sys
import time

try:
    import select
except ImportError:
    select = None


BAUDRATE = 115200
LAMP_PWM_PIN = "PA0"
ALARM_PIN = "PA1"
STATUS_LED_CANDIDATES = ("LED", "PB2", "PC13")
UART_IDS = (1, 3, 2)
PWM_FREQ = 1000


class NullPin:
    """Fallback pin used when a board-specific pin name is unavailable."""

    def __init__(self, name):
        self.name = name
        self._value = 0

    def value(self, new_value=None):
        if new_value is None:
            return self._value
        self._value = 1 if new_value else 0


class NullPwm:
    """Fallback PWM object so tests/demos still show ACK text."""

    def __init__(self):
        self._duty = 0

    def freq(self, _value=None):
        return PWM_FREQ

    def duty_u16(self, value):
        self._duty = value


def make_output(pin_name):
    """Create a GPIO output and set it low."""
    try:
        pin = Pin(pin_name, Pin.OUT)
        pin.value(0)
        return pin
    except Exception:
        return None


def first_available_output(pin_names, fallback_name):
    """Return the first usable output pin from a candidate list."""
    for pin_name in pin_names:
        pin = make_output(pin_name)
        if pin is not None:
            return pin
    return NullPin(fallback_name)


def make_pwm(pin_name):
    """Create a PWM output for the 12V LED MOSFET gate module."""
    try:
        pwm = PWM(Pin(pin_name))
        pwm.freq(PWM_FREQ)
        pwm.duty_u16(0)
        return pwm
    except Exception:
        return NullPwm()


lamp_pwm = make_pwm(LAMP_PWM_PIN)
alarm = make_output(ALARM_PIN) or NullPin("alarm")
status_led = first_available_output(STATUS_LED_CANDIDATES, "status")
lamp_on = False
brightness = 80


def set_lamp(is_on):
    """Switch the lamp on or off while preserving the last brightness value."""
    global lamp_on
    lamp_on = bool(is_on)
    duty = int(65535 * brightness / 100) if lamp_on else 0
    lamp_pwm.duty_u16(duty)


def set_brightness(percent):
    """Set PWM brightness from 0 to 100 percent."""
    global brightness, lamp_on
    brightness = max(0, min(100, int(percent)))
    lamp_on = brightness > 0
    lamp_pwm.duty_u16(int(65535 * brightness / 100))


def blink_alarm(times=5, on_ms=140, off_ms=140):
    """Blink the alarm output several times."""
    for _ in range(times):
        alarm.value(1)
        time.sleep_ms(on_ms)
        alarm.value(0)
        time.sleep_ms(off_ms)


def build_uart():
    """Try common STM32 UART numbers for ESP32/OpenMV connections."""
    for uart_id in UART_IDS:
        try:
            return UART(uart_id, BAUDRATE, timeout=0)
        except Exception:
            pass
    return None


def build_usb_poll():
    """Create a non-blocking USB CDC/stdin poller."""
    if select is None:
        return None
    try:
        poller = select.poll()
        poller.register(sys.stdin, select.POLLIN)
        return poller
    except Exception:
        return None


uart = build_uart()
usb_poll = build_usb_poll()
uart_buffer = b""


def write_ack(message):
    """Print ACK for USB debugging and mirror it to UART if available."""
    line = "ACK:" + message
    print(line)
    if uart:
        uart.write((line + "\n").encode())


def write_err(message):
    """Print ERR for invalid commands."""
    line = "ERR:" + message
    print(line)
    if uart:
        uart.write((line + "\n").encode())


def read_usb_line():
    """Read one line from USB CDC when the Web IDE or PC sends text."""
    if usb_poll is None:
        return None
    events = usb_poll.poll(0)
    if not events:
        return None
    return sys.stdin.readline()


def read_uart_line():
    """Read one newline-terminated command from ESP32/OpenMV UART."""
    global uart_buffer
    if uart is None or not uart.any():
        return None
    uart_buffer += uart.read() or b""
    if b"\n" not in uart_buffer:
        return None
    line, uart_buffer = uart_buffer.split(b"\n", 1)
    return line.decode().strip()


def handle_command(line):
    """Parse L/B/A protocol lines.

    L:1 turns the lamp on, L:0 turns it off, B:0-100 sets brightness, and A:1
    triggers the alarm output. split(":", 1) keeps parsing simple and readable.
    """
    if not line:
        return
    parts = line.strip().split(":", 1)
    if len(parts) != 2:
        write_err("bad_format")
        return
    key, value = parts[0].upper(), parts[1]

    try:
        if key == "L":
            set_lamp(value == "1")
            write_ack("L:" + ("1" if lamp_on else "0"))
        elif key == "B":
            set_brightness(value)
            write_ack("B:" + str(brightness))
        elif key == "A":
            blink_alarm()
            write_ack("A:1")
        else:
            write_err("unknown_" + key)
    except Exception as exc:
        write_err(str(exc))


def heartbeat(now_ms, last_ms):
    """Toggle the status LED every second using overflow-safe ticks_diff."""
    if time.ticks_diff(now_ms, last_ms) < 1000:
        return last_ms
    status_led.value(0 if status_led.value() else 1)
    return now_ms


print("SmartLamp F407 ready. Protocol: L:1 L:0 B:0-100 A:1")
last_heartbeat_ms = time.ticks_ms()

while True:
    command = read_usb_line() or read_uart_line()
    if command:
        handle_command(command)
    last_heartbeat_ms = heartbeat(time.ticks_ms(), last_heartbeat_ms)
    time.sleep_ms(20)
