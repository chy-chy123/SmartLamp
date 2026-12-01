from collections import deque
from datetime import datetime
from pathlib import Path
from urllib import request as urlrequest
from urllib.error import URLError
import json
import threading
import time
import os

import cv2
import mediapipe as mp
import numpy as np
import serial
import serial.tools.list_ports
from flask import Flask, Response, jsonify, render_template, request


app = Flask(__name__)

BASE_DIR = Path(__file__).resolve().parent
SNAPSHOT_DIR = BASE_DIR / "static" / "snapshots"
SNAPSHOT_DIR.mkdir(parents=True, exist_ok=True)

SERIAL_PORT_FALLBACK = "COM10"


def load_local_config(path=None):
    """Load optional local JSON config without failing when it is absent."""
    path = Path(path or (BASE_DIR / "config" / "smartlamp_config.json"))
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        print(f"[WARN] config load failed: {exc}")
        return {}


LOCAL_CONFIG = load_local_config()
DEFAULT_ESP32_URL = os.getenv("SMARTLAMP_ESP32_URL", LOCAL_CONFIG.get("esp32_url", "")).rstrip("/")
DEFAULT_ALERT_COOLDOWN_SECONDS = int(os.getenv("SMARTLAMP_ALERT_COOLDOWN_SECONDS", LOCAL_CONFIG.get("alert_cooldown_seconds", "60")))
DEFAULT_NOTIFICATION_PROVIDER = os.getenv("SMARTLAMP_NOTIFICATION_PROVIDER", LOCAL_CONFIG.get("notification_provider", "pushplus"))
DEFAULT_PUSHPLUS_TOKEN = os.getenv("SMARTLAMP_PUSHPLUS_TOKEN", LOCAL_CONFIG.get("pushplus_token", ""))
DEFAULT_SERVERCHAN_KEY = os.getenv("SMARTLAMP_SERVERCHAN_KEY", LOCAL_CONFIG.get("serverchan_key", ""))


def select_serial_port(ports=None):
    """Choose the serial port used by the STM32 link.

    SMARTLAMP_SERIAL_PORT keeps manual control; otherwise pyserial's
    list_ports.comports() discovers USB serial devices and picks the first
    likely STM32/LCKFB/CH340 adapter. The function is small and testable so the
    app does not have to hard-code one COM number.
    """
    env_port = os.getenv("SMARTLAMP_SERIAL_PORT")
    if env_port:
        return env_port

    ports = list(serial.tools.list_ports.comports() if ports is None else ports)
    if not ports:
        return SERIAL_PORT_FALLBACK

    preferred_tokens = (
        "VID:PID=F055:9800",
        "VID:PID=0483",
        "VID:PID=1A86",
        "VID:PID=10C4",
        "STM32",
        "CH340",
        "USB SERIAL",
        "USB 串行",
    )

    for port in ports:
        port_text = " ".join(
            str(getattr(port, field, "") or "")
            for field in ("device", "description", "hwid", "manufacturer")
        ).upper()
        if any(token.upper() in port_text for token in preferred_tokens):
            return port.device

    return ports[0].device or SERIAL_PORT_FALLBACK


DEFAULT_SERIAL_PORT = select_serial_port()
DEFAULT_CAMERA_INDEX = int(os.getenv("SMARTLAMP_CAMERA_INDEX", "0"))

state_lock = threading.Lock()
frame_lock = threading.Lock()

is_running = True
global_frame = None
serial_device = None
recent_logs = deque(maxlen=120)
last_alert_sent = {}

runtime = {
    "mode": "gesture",
    "sensitivity": 0.85,
    "mapping": {
        "v_sign": "开启灯光",
        "paper": "关闭灯光",
        "fist": "触发报警",
    },
    "current_detected": "🔍 等待识别手势",
    "last_gesture": "无",
    "last_action": "无",
    "last_command": "无",
    "serial_port": DEFAULT_SERIAL_PORT,
    "serial_connected": False,
    "esp32_url": DEFAULT_ESP32_URL,
    "esp32_connected": False,
    "device_transport": "serial",
    "camera_index": DEFAULT_CAMERA_INDEX,
    "camera_ready": False,
    "brightness": 80,
    "security_armed": False,
    "alert_cooldown_seconds": DEFAULT_ALERT_COOLDOWN_SECONDS,
    "notification_provider": DEFAULT_NOTIFICATION_PROVIDER,
    "pushplus_token_configured": bool(DEFAULT_PUSHPLUS_TOKEN),
    "serverchan_key_configured": bool(DEFAULT_SERVERCHAN_KEY),
    "last_notification": {"sent": False, "mode": "none", "message": "未发送"},
    "last_location": None,
    "gps_status": "未接入",
    "openmv_status": "预留接口",
    "f407_last_ack": "无",
    "intrusion_state": "未布防",
    "fps": 0.0,
}

cmd_table = {
    "开启灯光": "L:1\n",
    "关闭灯光": "L:0\n",
    "触发报警": "A:1\n",
    "调节亮度": "B:80\n",
}

action_aliases = {
    "open": "开启灯光",
    "close": "关闭灯光",
    "alarm": "触发报警",
    "brightness": "调节亮度",
}


def add_log(message, level="INFO"):
    entry = {
        "time": time.strftime("%H:%M:%S"),
        "level": level,
        "message": message,
    }
    with state_lock:
        recent_logs.append(entry)
    print(f"[{entry['time']}] {level} {message}")


def set_runtime(**kwargs):
    with state_lock:
        runtime.update(kwargs)


def get_runtime():
    with state_lock:
        payload = dict(runtime)
        payload["status"] = payload["current_detected"]
        payload["running"] = is_running
        payload["logs"] = list(recent_logs)
    return payload


def create_placeholder_frame():
    frame = np.zeros((480, 640, 3), dtype=np.uint8)
    cv2.rectangle(frame, (0, 0), (639, 479), (40, 40, 40), 2)
    cv2.putText(frame, "SmartLamp", (40, 180), cv2.FONT_HERSHEY_SIMPLEX, 1.2, (255, 255, 255), 2)
    cv2.putText(frame, "Waiting for camera...", (40, 240), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (180, 180, 180), 2)
    return frame


def clamp(value, low, high):
    """Clamp a numeric value into an inclusive range."""
    return max(low, min(high, int(value)))


def build_f407_packet(action_name, brightness=None):
    """Build the F407 UART command used by the real lamp prototype.

    The new protocol is line-based so F407, ESP32, and OpenMV can all parse it
    with simple readline logic: L controls lamp on/off, B controls PWM
    brightness, and A triggers the alarm output.
    """
    if action_name == "开启灯光":
        return "L:1\n"
    if action_name == "关闭灯光":
        return "L:0\n"
    if action_name == "触发报警":
        return "A:1\n"
    if action_name == "调节亮度":
        value = 80 if brightness is None else clamp(brightness, 0, 100)
        return f"B:{value}\n"
    raise ValueError(f"unsupported action: {action_name}")


def lamp_payload_for_action(action_name, brightness=None):
    """Translate a Chinese action name into the ESP32 HTTP JSON payload."""
    if action_name == "开启灯光":
        return {"command": "on", "brightness": 80 if brightness is None else clamp(brightness, 0, 100)}
    if action_name == "关闭灯光":
        return {"command": "off"}
    if action_name == "触发报警":
        return {"command": "alarm"}
    if action_name == "调节亮度":
        return {"command": "brightness", "brightness": 80 if brightness is None else clamp(brightness, 0, 100)}
    raise ValueError(f"unsupported action: {action_name}")


def send_esp32_json(path, payload, timeout=3):
    """POST JSON to the ESP32 Wi-Fi terminal and return its JSON response."""
    esp32_url = get_runtime().get("esp32_url", "").rstrip("/")
    if not esp32_url:
        raise RuntimeError("ESP32 URL is not configured")

    body = json.dumps(payload).encode("utf-8")
    req = urlrequest.Request(
        f"{esp32_url}{path}",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urlrequest.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8")
    return json.loads(raw) if raw else {"ok": True}


def should_send_alert(alert_type, now=None, last_sent=None, cooldown_seconds=None):
    """Return True when an alert is outside its cooldown window."""
    now = time.time() if now is None else now
    last_sent = last_alert_sent if last_sent is None else last_sent
    cooldown_seconds = DEFAULT_ALERT_COOLDOWN_SECONDS if cooldown_seconds is None else cooldown_seconds
    previous = last_sent.get(alert_type)
    if previous is not None and now - previous < cooldown_seconds:
        return False
    last_sent[alert_type] = now
    return True


def dispatch_notification(title, content, token=None, provider=None, timeout=5):
    """Send or simulate a family alert notification.

    With no token/key configured this deliberately falls back to simulated mode,
    which keeps demos and tests safe while still recording the exact message.
    """
    provider = (provider or get_runtime().get("notification_provider") or "pushplus").lower()
    token = token if token is not None else (
        DEFAULT_SERVERCHAN_KEY if provider in {"serverchan", "server酱"} else DEFAULT_PUSHPLUS_TOKEN
    )

    if not token:
        result = {"sent": False, "mode": "simulated", "provider": provider, "title": title, "content": content}
        set_runtime(last_notification=result)
        add_log(f"通知模拟发送：{title} - {content}", "WARN")
        return result

    try:
        if provider in {"serverchan", "server酱"}:
            url = f"https://sctapi.ftqq.com/{token}.send"
            payload = {"title": title, "desp": content}
        else:
            url = "https://www.pushplus.plus/send"
            payload = {"token": token, "title": title, "content": content, "template": "txt"}

        body = json.dumps(payload).encode("utf-8")
        req = urlrequest.Request(url, data=body, headers={"Content-Type": "application/json"}, method="POST")
        with urlrequest.urlopen(req, timeout=timeout) as resp:
            response_text = resp.read().decode("utf-8", errors="ignore")
        result = {"sent": True, "mode": "live", "provider": provider, "response": response_text[:300]}
        set_runtime(last_notification=result)
        add_log(f"通知已发送：{title}")
        return result
    except URLError as exc:
        result = {"sent": False, "mode": "failed", "provider": provider, "error": str(exc)}
        set_runtime(last_notification=result)
        add_log(f"通知发送失败：{exc}", "ERROR")
        return result


def trigger_alert(alert_type, detail, snapshot_url=None, force=False):
    """Trigger a cooled-down alert and send a family notification if allowed."""
    cooldown = get_runtime().get("alert_cooldown_seconds", DEFAULT_ALERT_COOLDOWN_SECONDS)
    if not force and not should_send_alert(alert_type, cooldown_seconds=cooldown):
        add_log(f"报警冷却中：{alert_type}", "WARN")
        return {"ok": False, "cooldown": True}

    location = get_runtime().get("last_location")
    location_text = ""
    if location:
        location_text = f"\n位置：{location.get('lat')}, {location.get('lon')}（{location.get('source')}）"
    snapshot_text = f"\n截图：{snapshot_url}" if snapshot_url else ""
    content = f"{detail}\n时间：{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}{location_text}{snapshot_text}"
    result = dispatch_notification(f"SmartLamp {alert_type} 报警", content)
    add_log(f"报警触发：{alert_type} - {detail}", "WARN")
    return {"ok": True, "notification": result}


def nmea_to_decimal(raw_value, hemisphere):
    """Convert NMEA ddmm.mmmm / dddmm.mmmm coordinates to decimal degrees."""
    if not raw_value:
        raise ValueError("empty coordinate")
    number = float(raw_value)
    degrees = int(number // 100)
    minutes = number - degrees * 100
    decimal = degrees + minutes / 60.0
    if hemisphere in {"S", "W"}:
        decimal = -decimal
    return decimal


def parse_gprmc_sentence(sentence):
    """Parse a $GPRMC GPS sentence into decimal latitude and longitude."""
    parts = sentence.strip().split(",")
    if len(parts) < 7 or not parts[0].endswith("RMC"):
        raise ValueError("not a GPRMC sentence")
    valid = parts[2] == "A"
    return {
        "valid": valid,
        "lat": nmea_to_decimal(parts[3], parts[4]) if valid else None,
        "lon": nmea_to_decimal(parts[5], parts[6]) if valid else None,
        "source": "gps",
        "raw": sentence.strip(),
    }


def update_location(lat, lon, source="manual", raw=None):
    """Store the latest GPS/location point for status and alerts."""
    location = {
        "lat": round(float(lat), 6),
        "lon": round(float(lon), 6),
        "source": source,
        "raw": raw,
        "updated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    }
    set_runtime(last_location=location, gps_status="已定位")
    add_log(f"GPS 位置更新：{location['lat']}, {location['lon']} ({source})")
    return location


def open_serial():
    global serial_device
    port = get_runtime()["serial_port"]
    try:
        serial_device = serial.Serial(port, 115200, timeout=1)
        set_runtime(serial_connected=True)
        add_log(f"串口 {port} 已连接")
    except Exception as exc:
        serial_device = None
        set_runtime(serial_connected=False)
        add_log(f"串口 {port} 未连接，当前为演示模式：{exc}", "WARN")


def send_device_command(action_name, source="gesture", brightness=None):
    try:
        packet = build_f407_packet(action_name, brightness=brightness)
    except ValueError:
        add_log(f"未找到动作 {action_name} 的控制协议", "WARN")
        return False

    esp32_url = get_runtime().get("esp32_url")
    if esp32_url:
        try:
            payload = lamp_payload_for_action(action_name, brightness=brightness)
            response = send_esp32_json("/api/lamp", payload)
            set_runtime(esp32_connected=True, device_transport="esp32", f407_last_ack=str(response)[:120])
        except Exception as exc:
            set_runtime(esp32_connected=False)
            add_log(f"ESP32 Wi-Fi 控制失败，尝试串口备用：{exc}", "WARN")
        else:
            command_text = packet.strip()
            set_runtime(
                last_action=action_name,
                last_command=command_text,
                current_detected=f"✅ {source == 'gesture' and '识别成功' or '手动控制'}：{action_name}",
            )
            if action_name == "调节亮度":
                set_runtime(brightness=clamp(brightness if brightness is not None else 80, 0, 100))
            add_log(f"{source} -> {action_name} via ESP32")
            return True

    if serial_device:
        try:
            serial_device.write(packet.encode("utf-8"))
            set_runtime(device_transport="serial", f407_last_ack=f"sent {packet.strip()}")
        except Exception as exc:
            set_runtime(serial_connected=False)
            add_log(f"串口发送失败：{exc}", "ERROR")
            return False
    else:
        add_log(f"演示模式未发送硬件指令：{action_name} ({packet.strip()})", "WARN")

    set_runtime(
        last_action=action_name,
        last_command=packet.strip(),
        current_detected=f"✅ {source == 'gesture' and '识别成功' or '手动控制'}：{action_name}",
    )
    if action_name == "调节亮度":
        set_runtime(brightness=clamp(brightness if brightness is not None else 80, 0, 100))
    add_log(f"{source} -> {action_name}")
    return True


def classify_gesture(landmarks, sensitivity):
    margin = max(0.008, (1.0 - sensitivity) * 0.04)

    index_up = landmarks[8].y < landmarks[6].y - margin
    middle_up = landmarks[12].y < landmarks[10].y - margin
    ring_up = landmarks[16].y < landmarks[14].y - margin
    pinky_up = landmarks[20].y < landmarks[18].y - margin

    ring_down = landmarks[16].y > landmarks[14].y + margin
    pinky_down = landmarks[20].y > landmarks[18].y + margin
    index_down = landmarks[8].y > landmarks[6].y + margin
    middle_down = landmarks[12].y > landmarks[10].y + margin

    if index_up and middle_up and ring_down and pinky_down:
        return "v_sign"
    if index_up and middle_up and ring_up and pinky_up:
        return "paper"
    if index_down and middle_down and ring_down and pinky_down:
        return "fist"
    return None


def motion_score(previous_gray, current_bgr):
    """Estimate scene movement for first-version intrusion detection."""
    gray = cv2.cvtColor(current_bgr, cv2.COLOR_BGR2GRAY)
    gray = cv2.resize(gray, (160, 120))
    gray = cv2.GaussianBlur(gray, (5, 5), 0)
    if previous_gray is None:
        return gray, 0.0
    diff = cv2.absdiff(previous_gray, gray)
    _, thresh = cv2.threshold(diff, 28, 255, cv2.THRESH_BINARY)
    score = float(np.count_nonzero(thresh)) / float(thresh.size)
    return gray, score


def save_snapshot():
    with frame_lock:
        frame = None if global_frame is None else global_frame.copy()

    if frame is None:
        return None

    stamp = time.strftime("%Y%m%d_%H%M%S")
    filename = f"snapshot_{stamp}.jpg"
    file_path = SNAPSHOT_DIR / filename
    cv2.imwrite(str(file_path), frame)
    return f"/static/snapshots/{filename}"


def camera_worker():
    global global_frame
    camera_index = get_runtime()["camera_index"]
    cap = cv2.VideoCapture(camera_index)

    if not cap.isOpened():
        set_runtime(camera_ready=False, current_detected="🔍 未检测到摄像头，正在重试")
        add_log(f"摄像头 {camera_index} 打开失败，1 秒后重试", "WARN")
        with frame_lock:
            global_frame = create_placeholder_frame()
        time.sleep(1)
        return

    set_runtime(camera_ready=True)
    add_log(f"摄像头 {camera_index} 已连接")

    mp_hands = mp.solutions.hands
    mp_drawing = mp.solutions.drawing_utils
    last_trigger_time = 0.0
    frame_counter = 0
    fps_time = time.time()
    previous_gray = None
    intrusion_started_at = None

    with mp_hands.Hands(min_detection_confidence=0.7, max_num_hands=1) as hands:
        while is_running and cap.isOpened():
            with state_lock:
                sensitivity = runtime["sensitivity"]
                mode = runtime["mode"]
                security_armed = runtime["security_armed"]

            hands._min_detection_confidence = sensitivity

            success, image = cap.read()
            if not success:
                set_runtime(camera_ready=False, current_detected="🔍 摄像头画面读取失败，正在重试")
                add_log("摄像头画面读取失败，准备重连", "WARN")
                break

            image = cv2.flip(image, 1)
            previous_gray, movement = motion_score(previous_gray, image)
            now = time.time()
            if security_armed:
                if movement > 0.08:
                    if intrusion_started_at is None:
                        intrusion_started_at = now
                    set_runtime(intrusion_state=f"检测到运动 {movement:.2f}")
                    if now - intrusion_started_at >= 2.0:
                        trigger_alert("入侵检测", "布防模式下检测到持续人员/物体移动")
                        intrusion_started_at = now
                else:
                    intrusion_started_at = None
                    set_runtime(intrusion_state="布防中，未检测到持续入侵")
            else:
                intrusion_started_at = None
                set_runtime(intrusion_state="未布防")

            results = hands.process(cv2.cvtColor(image, cv2.COLOR_BGR2RGB))

            if mode == "gesture" and results.multi_hand_landmarks:
                detected = None
                for hand_landmarks in results.multi_hand_landmarks:
                    mp_drawing.draw_landmarks(image, hand_landmarks, mp_hands.HAND_CONNECTIONS)
                    detected = classify_gesture(hand_landmarks.landmark, sensitivity)
                    if detected:
                        break

                if detected:
                    set_runtime(last_gesture=detected)
                    if now - last_trigger_time > 1.2:
                        action_name = runtime["mapping"].get(detected)
                        if action_name:
                            send_device_command(action_name, "gesture")
                            if action_name == "触发报警":
                                trigger_alert("紧急手势", "摄像头识别到握拳/紧急手势")
                            last_trigger_time = now
                    else:
                        set_runtime(current_detected="⏳ 手势已识别，冷却中")
                else:
                    set_runtime(current_detected="🔍 已检测到手部，等待明确手势")
            elif mode == "touch":
                set_runtime(current_detected="🖐️ 触控模式已开启，等待手动操作")
            else:
                set_runtime(current_detected="🎙️ 语音模式暂未接入")

            frame_counter += 1
            now = time.time()
            if now - fps_time >= 1.0:
                set_runtime(fps=round(frame_counter / (now - fps_time), 1))
                frame_counter = 0
                fps_time = now

            with frame_lock:
                global_frame = image

    cap.release()


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/video_feed")
def video_feed():
    def gen():
        while is_running:
            with frame_lock:
                frame = None if global_frame is None else global_frame.copy()

            if frame is None:
                frame = create_placeholder_frame()

            ok, buffer = cv2.imencode(".jpg", frame)
            if ok:
                yield (
                    b"--frame\r\n"
                    b"Content-Type: image/jpeg\r\n\r\n" + buffer.tobytes() + b"\r\n"
                )
            time.sleep(0.03)

    return Response(gen(), mimetype="multipart/x-mixed-replace; boundary=frame")


@app.route("/set_params")
def set_params():
    sen = request.args.get("sen")
    if sen:
        value = max(1, min(10, int(sen)))
        set_runtime(sensitivity=value / 10.0)
        add_log(f"灵敏度已调整为 {value}/10")

    gesture = request.args.get("gesture")
    cmd = request.args.get("cmd")
    if gesture and cmd:
        with state_lock:
            runtime["mapping"][gesture] = cmd
        add_log(f"映射更新：{gesture} -> {cmd}")

    return jsonify({"ok": True, "runtime": get_runtime()})


@app.route("/set_mode")
def set_mode():
    mode = request.args.get("mode", "gesture")
    if mode not in {"gesture", "touch", "voice"}:
        return jsonify({"ok": False, "error": "invalid mode"}), 400

    set_runtime(mode=mode)
    if mode == "gesture":
        set_runtime(current_detected="🔍 等待识别手势")
    elif mode == "touch":
        set_runtime(current_detected="🖐️ 触控模式已开启，等待手动操作")
    else:
        set_runtime(current_detected="🎙️ 语音模式暂未接入")

    add_log(f"模式切换为 {mode}")
    return jsonify({"ok": True, "mode": mode, "runtime": get_runtime()})


@app.route("/control", methods=["POST"])
def control():
    data = request.get_json(silent=True) or {}
    cmd = data.get("cmd") or request.args.get("cmd")
    brightness = data.get("brightness") or request.args.get("brightness")

    action_name = action_aliases.get(cmd)
    if not action_name:
        return jsonify({"ok": False, "error": "invalid command"}), 400

    ok = send_device_command(action_name, "manual", brightness=brightness)
    if ok and action_name == "触发报警":
        trigger_alert("手动报警", "Web 控制台触发报警", force=True)
    return jsonify({"ok": ok, "action": action_name, "runtime": get_runtime()})


@app.route("/api/lamp", methods=["POST"])
def api_lamp():
    data = request.get_json(silent=True) or {}
    command = data.get("command")
    brightness = data.get("brightness")
    command_map = {
        "on": "开启灯光",
        "off": "关闭灯光",
        "alarm": "触发报警",
        "brightness": "调节亮度",
    }
    action_name = command_map.get(command)
    if not action_name:
        return jsonify({"ok": False, "error": "invalid lamp command"}), 400

    ok = send_device_command(action_name, "api", brightness=brightness)
    if ok and action_name == "触发报警":
        trigger_alert("接口报警", "PC API 触发报警", force=True)
    return jsonify({"ok": ok, "action": action_name, "runtime": get_runtime()})


@app.route("/api/security", methods=["POST"])
def api_security():
    data = request.get_json(silent=True) or {}
    armed = bool(data.get("armed"))
    set_runtime(security_armed=armed, intrusion_state="布防中" if armed else "未布防")
    add_log(f"安防模式：{'布防' if armed else '撤防'}")

    if get_runtime().get("esp32_url"):
        try:
            response = send_esp32_json("/api/security", {"armed": armed})
            set_runtime(esp32_connected=True, f407_last_ack=str(response)[:120])
        except Exception as exc:
            set_runtime(esp32_connected=False)
            add_log(f"ESP32 安防同步失败：{exc}", "WARN")

    return jsonify({"ok": True, "runtime": get_runtime()})


@app.route("/api/location", methods=["GET", "POST"])
def api_location():
    if request.method == "GET":
        return jsonify({"ok": True, "location": get_runtime().get("last_location"), "runtime": get_runtime()})

    data = request.get_json(silent=True) or {}
    if "sentence" in data:
        parsed = parse_gprmc_sentence(data["sentence"])
        if not parsed["valid"]:
            return jsonify({"ok": False, "error": "invalid gps fix", "parsed": parsed}), 422
        location = update_location(parsed["lat"], parsed["lon"], source=data.get("source", "gps"), raw=parsed["raw"])
    elif "lat" in data and "lon" in data:
        location = update_location(data["lat"], data["lon"], source=data.get("source", "manual"))
    else:
        return jsonify({"ok": False, "error": "lat/lon or sentence required"}), 400

    return jsonify({"ok": True, "location": location, "runtime": get_runtime()})


@app.route("/api/notification/test", methods=["POST"])
def api_notification_test():
    data = request.get_json(silent=True) or {}
    result = dispatch_notification(
        data.get("title", "SmartLamp 通知测试"),
        data.get("content", "这是一条 SmartLamp 报警通知测试。"),
        token=data.get("token"),
        provider=data.get("provider"),
    )
    return jsonify({"ok": True, "notification": result, "runtime": get_runtime()})


@app.route("/api/config", methods=["POST"])
def api_config():
    data = request.get_json(silent=True) or {}
    updates = {}
    if "esp32_url" in data:
        updates["esp32_url"] = str(data["esp32_url"]).rstrip("/")
    if "alert_cooldown_seconds" in data:
        updates["alert_cooldown_seconds"] = clamp(data["alert_cooldown_seconds"], 10, 3600)
    if "notification_provider" in data:
        updates["notification_provider"] = str(data["notification_provider"]).lower()
    if updates:
        set_runtime(**updates)
        add_log(f"运行配置更新：{updates}")
    return jsonify({"ok": True, "runtime": get_runtime()})


@app.route("/api/status")
def api_status():
    return jsonify({"ok": True, "runtime": get_runtime()})


@app.route("/snapshot", methods=["POST"])
def snapshot():
    url = save_snapshot()
    if not url:
        return jsonify({"ok": False, "error": "no frame available"}), 409

    add_log(f"截图已保存：{url}")
    return jsonify({"ok": True, "url": url})


@app.route("/logs")
def logs():
    return jsonify({"ok": True, "logs": list(recent_logs)})


@app.route("/get_status")
def get_status():
    return jsonify(get_runtime())


@app.route("/shutdown")
def shutdown():
    global is_running
    is_running = False
    set_runtime(current_detected="🛑 系统即将关闭")
    add_log("收到关机指令，准备释放资源", "WARN")
    return jsonify({"ok": True, "message": "系统已关闭"})


def run_flask():
    app.run(host="0.0.0.0", port=5000, debug=False, use_reloader=False)


def main():
    threading.Thread(target=run_flask, daemon=True).start()
    add_log("Web 服务已启动，打开 http://127.0.0.1:5000")
    open_serial()

    while is_running:
        camera_worker()
        if is_running:
            time.sleep(0.5)

    if serial_device:
        try:
            serial_device.close()
        except Exception:
            pass

    add_log("程序已退出")


if __name__ == "__main__":
    main()
