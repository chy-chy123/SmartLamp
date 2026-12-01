# SmartLamp OpenMV edge-vision starter script.
# It outputs simple UART events for ESP32/F407: G:open, G:close, SEC:intrusion.

import sensor
import time
from machine import UART


uart = UART(3, 115200)

sensor.reset()
sensor.set_pixformat(sensor.RGB565)
sensor.set_framesize(sensor.QVGA)
sensor.skip_frames(time=1200)
sensor.set_auto_gain(False)
sensor.set_auto_whitebal(False)

clock = time.clock()
previous = None
last_event_ms = 0


def send_event(event):
    """Send one event line to ESP32/F407 and rate-limit repeated events."""
    global last_event_ms
    now = time.ticks_ms()
    if time.ticks_diff(now, last_event_ms) < 1800:
        return
    uart.write(event + "\n")
    print(event)
    last_event_ms = now


def detect_motion(img):
    """Detect broad scene movement for first-version intrusion alerts."""
    global previous
    gray = img.to_grayscale()
    if previous is None:
        previous = gray.copy()
        return False
    diff = gray.difference(previous)
    stats = diff.get_statistics()
    previous = gray.copy()
    return stats.mean() > 12


while True:
    clock.tick()
    frame = sensor.snapshot()

    # This first version prioritizes a reliable edge event. Hand-specific
    # OpenMV gesture training can be added later with Edge Impulse/TensorFlow.
    if detect_motion(frame):
        send_event("SEC:intrusion")

    time.sleep_ms(30)
