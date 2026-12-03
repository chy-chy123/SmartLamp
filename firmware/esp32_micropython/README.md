# ESP32 MicroPython v2.5 TCP gateway

Copy config.example.py to config.py, fill Wi-Fi credentials and upload it
with main.py. Wire TX GPIO17 to F407 PA3, RX GPIO16 to PA2, common GND;
UART runs at 115200 8N1. Verify your board's pin availability.

Set the PC's existing esp32_url to tcp://<ESP32-IP>:9000 or <ESP32-IP>.
The ESP32 listens on TCP_PORT (default 9000), replacing the previous
client whenever a new client connects. It forwards ASCII CMD lines
and sends back ACK, ERR and TEL unchanged; sequence validation is
end-to-end on the PC. There is no HTTP listener on the gateway.
Wi-Fi reconnect attempts are spaced five seconds apart. Keep port 9000
on a trusted LAN and do not forward the ESP32 listener to the Internet.

## Cloud mode

Paste the device configuration snippet from device creation or token rotation
into config.py (keep your Wi-Fi/UART settings). Set CLOUD_HOST to the cloud
IP or hostname if the snippet leaves it blank. Upload main.py and config.py
once and reset the ESP32. With CLOUD_HOST set, the ESP32 only dials out and
retries every five seconds. Only CMD lines are sent to the STM32; authentication
frames are consumed by the bridge. Leave CLOUD_HOST empty for LAN mode.
The TCP transport is plaintext: use a trusted network or VPN, restrict port
9000 to known source addresses, and keep config.py and device tokens private.
