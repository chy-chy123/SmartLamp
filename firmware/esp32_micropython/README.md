# ESP32 MicroPython v2.0 gateway

Copy config.example.py to config.py locally, set Wi-Fi credentials, and upload
both config.py and main.py to the ESP32. Connect TX GPIO17 to F407 PA3,
RX GPIO16 to PA2, and common GND; 115200 8N1. Confirm board pin availability
before wiring. No GPS is used by the lamp gateway.

The LAN HTTP service uses POST /api/lamp (power, brightness, cct, mode,
target_lux), POST /api/alarm (active), POST /api/security (armed), GET
/api/state (PING). It validates fields before sending CMD frames, correlates
each MCU ACK/ERR with its own sequence, and returns the matching ACK and
latest fresh TEL line in a JSON gateway envelope. Timeout/rejection is an
explicit HTTP failure; no cached ACK is accepted as success. The PC Web
API continues to expose its existing frozen state schema.
Keep the prototype on a trusted isolated LAN; do not expose port 80 to the internet.
Hardware and MicroPython runtime testing are required before deployment.
