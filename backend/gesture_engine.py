from __future__ import annotations

from dataclasses import dataclass
import logging
import math
import os
from pathlib import Path
import threading
import time
from typing import Callable, Sequence


GESTURES = {"open_palm", "victory", "pinch_dim", "thumb_up", "fist_sos"}
_HOLD_SECONDS = {
    "open_palm": 0.45,
    "victory": 0.45,
    "thumb_up": 0.50,
    "fist_sos": 1.80,
    "pinch_dim": 0.30,
}


def _xyz(point) -> tuple[float, float, float]:
    if hasattr(point, "x"):
        return float(point.x), float(point.y), float(point.z)
    if len(point) != 3:
        raise ValueError("A landmark must have three coordinates")
    return float(point[0]), float(point[1]), float(point[2])


def _distance(first: tuple[float, ...], second: tuple[float, ...]) -> float:
    return math.sqrt(sum((left - right) ** 2 for left, right in zip(first, second)))


def _angle(first, vertex, last) -> float:
    first_vector = tuple(a - b for a, b in zip(first, vertex))
    last_vector = tuple(a - b for a, b in zip(last, vertex))
    first_length = math.sqrt(sum(value * value for value in first_vector))
    last_length = math.sqrt(sum(value * value for value in last_vector))
    if first_length == 0 or last_length == 0:
        return 0.0
    cosine = sum(a * b for a, b in zip(first_vector, last_vector)) / (first_length * last_length)
    return math.degrees(math.acos(max(-1.0, min(1.0, cosine))))


def _vector_angle(first, last, origin) -> float:
    first_vector = tuple(a - b for a, b in zip(first, origin))
    last_vector = tuple(a - b for a, b in zip(last, origin))
    first_length = math.sqrt(sum(value * value for value in first_vector))
    last_length = math.sqrt(sum(value * value for value in last_vector))
    if first_length == 0 or last_length == 0:
        return 0.0
    cosine = sum(a * b for a, b in zip(first_vector, last_vector)) / (first_length * last_length)
    return math.degrees(math.acos(max(-1.0, min(1.0, cosine))))


@dataclass(frozen=True)
class GestureDetection:
    gesture: str | None
    brightness: int | None = None


@dataclass(frozen=True)
class GestureUpdate:
    gesture: str | None
    progress: float
    triggered: str | None
    brightness: int | None


def classify_landmarks(landmarks_21: Sequence) -> GestureDetection:
    if len(landmarks_21) != 21:
        raise ValueError("Exactly 21 hand landmarks are required")
    points = [_xyz(point) for point in landmarks_21]
    palm_width = _distance(points[5], points[17])
    palm_size = max(_distance(points[0], points[9]), palm_width * 0.5, 1e-6)
    finger_angles = {
        "index": _angle(points[5], points[6], points[8]),
        "middle": _angle(points[9], points[10], points[12]),
        "ring": _angle(points[13], points[14], points[16]),
        "pinky": _angle(points[17], points[18], points[20]),
    }
    thumb_angle = _angle(points[1], points[2], points[4])
    pinch_ratio = _distance(points[4], points[8]) / palm_size

    curled = all(angle < 150 for angle in finger_angles.values())
    thumb_extended_up = thumb_angle > 150 and points[4][1] < points[2][1] - 0.03
    cx = (points[0][0] + points[9][0]) * 0.5
    cy = (points[0][1] + points[9][1]) * 0.5
    in_roi = 0.15 <= cx <= 0.85 and 0.15 <= cy <= 0.85
    tucked = all(_distance(points[tip], points[0]) <= 1.05 * _distance(points[pip], points[0])
                 for tip, pip in ((8, 6), (12, 10), (16, 14), (20, 18)))
    thumb_tucked = (_distance(points[4], points[5]) / palm_size < 0.60
                    or _distance(points[4], points[6]) / palm_size < 0.55)
    if in_roi and not thumb_extended_up and all(a < 115 for a in finger_angles.values()) and tucked and thumb_tucked:
        return GestureDetection("fist_sos")
    if pinch_ratio <= 0.5 and finger_angles["middle"] > 145:
        brightness = round(5 + 95 * max(0.0, min(1.0, (pinch_ratio - 0.05) / 0.45)))
        return GestureDetection("pinch_dim", max(5, min(100, brightness)))

    index_middle_angle = _vector_angle(points[8], points[12], points[0])
    if (
        finger_angles["index"] > 155
        and finger_angles["middle"] > 155
        and finger_angles["ring"] < 150
        and finger_angles["pinky"] < 150
        and index_middle_angle > 18
    ):
        return GestureDetection("victory")

    if all(angle > 155 for angle in finger_angles.values()) and thumb_angle > 150:
        return GestureDetection("open_palm")

    if thumb_extended_up and curled:
        return GestureDetection("thumb_up")
    return GestureDetection(None)


class GestureStateMachine:
    def __init__(
        self,
        now: Callable[[], float] = time.monotonic,
        cooldown_seconds: float = 1.2,
        pinch_alpha: float = 0.35,
        pinch_interval_seconds: float = 0.125,
        dropout_tolerance_seconds: float = 0.15,
        max_frame_gap: float | None = 0.30,
    ):
        self.max_frame_gap = max_frame_gap
        self._last_frame = None
        self.now = now
        self.cooldown_seconds = cooldown_seconds
        self.pinch_alpha = pinch_alpha
        self.pinch_interval_seconds = pinch_interval_seconds
        self.dropout_tolerance_seconds = dropout_tolerance_seconds
        self._missing_since: float | None = None
        self._candidate: str | None = None
        self._started_at: float | None = None
        self._last_trigger_at = float("-inf")
        self._triggered_for: str | None = None
        self._last_pinch_at = float("-inf")
        self._pinch_ema: float | None = None
        self.last_triggered_gesture: str | None = None
        self.progress = 0.0

    def reset(self):
        self._last_frame = self._missing_since = self._candidate = self._started_at = None
        self._triggered_for = self._pinch_ema = None
        self.progress = 0.0

    def update(
        self,
        gesture: str | None,
        brightness: int | None = None,
        now: float | None = None,
    ) -> GestureUpdate:
        current_time = self.now() if now is None else now
        if (self._candidate == 'fist_sos' and self._last_frame is not None
                and self.max_frame_gap is not None
                and not 0 <= current_time - self._last_frame <= self.max_frame_gap + 1e-9):
            self.reset()
        self._last_frame = current_time
        if gesture is not None and gesture not in GESTURES:
            raise ValueError(f"Unknown gesture: {gesture}")
        if self._candidate is not None and gesture is None and self.dropout_tolerance_seconds > 0:
            if self._missing_since is None:
                self._missing_since = current_time
            if current_time - self._missing_since <= self.dropout_tolerance_seconds:
                return GestureUpdate(self._candidate, self.progress, None, None)
        if self._missing_since is not None and current_time - self._missing_since > self.dropout_tolerance_seconds:
            self._candidate = None
        self._missing_since = None
        if gesture != self._candidate or gesture is None:
            self._candidate = gesture
            self._started_at = current_time if gesture is not None else None
            self._triggered_for = None
            self._pinch_ema = None
            self.progress = 0.0
            if gesture is None:
                return GestureUpdate(None, 0.0, None, None)

        if gesture is None:
            self._started_at = None
            self.progress = 0.0
            self._triggered_for = None
            self._pinch_ema = None
            return GestureUpdate(None, 0.0, None, None)

        started_at = current_time if self._started_at is None else self._started_at
        hold_seconds = _HOLD_SECONDS[gesture]
        elapsed = max(0.0, current_time - started_at)
        self.progress = min(1.0, elapsed / hold_seconds)
        if gesture == "pinch_dim":
            if self.progress < 1.0 or brightness is None:
                return GestureUpdate(gesture, self.progress, None, None)
            self._pinch_ema = (
                float(brightness)
                if self._pinch_ema is None
                else self.pinch_alpha * brightness + (1.0 - self.pinch_alpha) * self._pinch_ema
            )
            if current_time - self._last_pinch_at + 1e-9 < self.pinch_interval_seconds:
                return GestureUpdate(gesture, 1.0, None, None)
            self._last_pinch_at = current_time
            return GestureUpdate(gesture, 1.0, None, round(self._pinch_ema))

        if elapsed + 1e-9 < hold_seconds or self._triggered_for == gesture:
            return GestureUpdate(gesture, self.progress, None, None)
        if current_time - self._last_trigger_at < self.cooldown_seconds:
            return GestureUpdate(gesture, 1.0, None, None)
        self._last_trigger_at = current_time
        self._triggered_for = gesture
        self.last_triggered_gesture = gesture
        return GestureUpdate(gesture, 1.0, gesture, None)


_model_lock = threading.Lock()


def create_hands(confidence, *, root=None):
    """Use stock Hands when possible. On Windows read the graph via Python's
    Unicode-aware I/O, then initialize the same CPU graph and model assets.
    No chdir, site-packages edits, or global Python path monkeypatches.
    """
    import mediapipe as mp
    from mediapipe.python import solution_base
    from mediapipe.framework import calculator_pb2

    hands = mp.solutions.hands
    root = Path(root) if root else Path(mp.__file__).resolve().parents[1]
    graph = root / hands._BINARYPB_FILE_PATH
    for resource in (graph, root/'mediapipe/modules/hand_landmark/hand_landmark_full.tflite',
                     root/'mediapipe/modules/palm_detection/palm_detection_full.tflite'):
        if not resource.is_file():
            raise FileNotFoundError(f'Missing MediaPipe resource: {resource}')
    with _model_lock:
        if os.name != 'nt' or str(root).isascii():
            return hands.Hands(max_num_hands=1, min_detection_confidence=confidence,
                               min_tracking_confidence=confidence)
        relative = os.path.relpath(root)
        if not relative.isascii():
            raise OSError(f'MediaPipe needs an ASCII relative resource directory: {relative}; start in project root')

        class UnicodeHands(hands.Hands):
            # SolutionBase resets the native resource directory before graph
            # validation. Set it after validation, before CalculatorGraph starts.
            def _initialize_graph_interface(self, *args, **kwargs):
                solution_base.resource_util.set_resource_dir(relative)
                return super()._initialize_graph_interface(*args, **kwargs)

            def __init__(self):
                solution_base.SolutionBase.__init__(
                    self, graph_config=calculator_pb2.CalculatorGraphConfig.FromString(graph.read_bytes()),
                    side_inputs={'model_complexity':1, 'num_hands':1, 'use_prev_landmarks':True},
                    calculator_params={
                        'palmdetectioncpu__TensorsToDetectionsCalculator.min_score_thresh': confidence,
                        'handlandmarkcpu__ThresholdingCalculator.threshold': confidence,
                    }, outputs=['multi_hand_landmarks','multi_hand_world_landmarks','multi_handedness'])
        return UnicodeHands()


class CameraVisionWorker:
    def __init__(
        self,
        on_update: Callable[..., None],
        on_trigger: Callable[[str], None] | None = None,
        on_frame: Callable[..., None] | None = None,
        min_confidence: float = 0.75,
        camera_index: int | None = None,
        logger: Callable[[str, str], None] | None = None,
        state_machine: GestureStateMachine | None = None,
    ):
        self.on_update = on_update
        self.on_trigger = on_trigger
        self.on_frame = on_frame
        self.min_confidence = min_confidence
        self.camera_index = camera_index if camera_index is not None else int(os.getenv("SMARTLAMP_CAMERA_INDEX", "0"))
        self.logger = logger
        self.state_machine = state_machine or GestureStateMachine()
        self._lock = threading.RLock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._frame_jpeg: bytes | None = None
        self._camera_ready = False

    @property
    def disabled(self) -> bool:
        return os.getenv("SMARTLAMP_DISABLE_CAMERA") == "1"

    @property
    def camera_ready(self) -> bool:
        with self._lock:
            return self._camera_ready

    def set_min_confidence(self, value: float) -> None:
        if not 0.50 <= value <= 0.95:
            raise ValueError("min_confidence must be from 0.50 to 0.95")
        with self._lock:
            self.min_confidence = value

    def start(self) -> None:
        if self.disabled:
            self._publish(camera_ready=False, fps=0.0, detected_gesture=None, gesture_progress=0.0)
            self._log("Camera disabled by SMARTLAMP_DISABLE_CAMERA=1.", "WARN")
            return
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="smartlamp-camera", daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._stop.set()
        thread = self._thread
        if thread and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=2.0)
        with self._lock:
            self._camera_ready = False

    def frame_jpeg(self) -> bytes | None:
        with self._lock:
            return self._frame_jpeg

    def _run(self) -> None:
        camera = None
        hands = None
        applied_confidence = None
        fps_started = time.monotonic()
        frame_count = 0
        try:
            import cv2
            import mediapipe as mp
            if not hasattr(mp, "solutions") or not hasattr(mp.solutions, "hands"):
                raise ImportError("MediaPipe Solutions Hands API is unavailable; install mediapipe<1.0")
        except (ImportError, OSError) as exc:
            self._set_ready(False)
            self._log(f"Camera vision dependencies are unavailable: {exc}", "ERROR")
            return
        try:
            while not self._stop.is_set():
                with self._lock:
                    requested_confidence = self.min_confidence
                if hands is None or requested_confidence != applied_confidence:
                    if hands is not None:
                        hands.close()
                    self._set_ready(False)
                    hands = None
                    hands = create_hands(requested_confidence)
                    applied_confidence = requested_confidence
                if camera is None:
                    camera = cv2.VideoCapture(self.camera_index)
                    if not camera.isOpened():
                        self._set_ready(False)
                        self._log(f"Camera {self.camera_index} could not be opened; retrying.", "WARN")
                        camera.release()
                        camera = None
                        self._stop.wait(1.0)
                        continue
                    self._log(f"Camera {self.camera_index} connected.", "INFO")

                success, image = camera.read()
                if not success:
                    self._set_ready(False)
                    self._log("Camera frame read failed; reconnecting.", "WARN")
                    camera.release()
                    camera = None
                    self._stop.wait(0.5)
                    continue
                image = cv2.flip(image, 1)
                results = hands.process(cv2.cvtColor(image, cv2.COLOR_BGR2RGB))
                detection = GestureDetection(None)
                confidence = 0.0
                if results.multi_hand_landmarks:
                    hand = results.multi_hand_landmarks[0]
                    mp.solutions.drawing_utils.draw_landmarks(
                        image, hand, mp.solutions.hands.HAND_CONNECTIONS
                    )
                    detection = classify_landmarks(hand.landmark)
                    if results.multi_handedness:
                        confidence = results.multi_handedness[0].classification[0].score
                encoded, buffer = cv2.imencode('.jpg', image)
                if not encoded:
                    self._set_ready(False)
                    self._log('OpenCV failed to encode camera frame as JPEG.', 'ERROR')
                    continue
                with self._lock:
                    self._frame_jpeg = buffer.tobytes()
                    self._camera_ready = True
                if self.on_frame:
                    self.on_frame(image, bool(results.multi_hand_landmarks))
                update = self.state_machine.update(detection.gesture, detection.brightness)
                if update.triggered and self.on_trigger:
                    self.on_trigger(update.triggered)
                frame_count += 1
                now = time.monotonic()
                if now - fps_started >= 1.0:
                    fps = frame_count / (now - fps_started)
                    frame_count = 0
                    fps_started = now
                else:
                    fps = None
                updates = {
                    "camera_ready": True,
                    "detected_gesture": update.gesture,
                    "gesture_progress": update.progress,
                    "last_triggered_gesture": self.state_machine.last_triggered_gesture,
                    "confidence": round(float(confidence), 3),
                }
                if fps is not None:
                    updates["fps"] = round(fps, 1)
                if update.brightness is not None:
                    updates["pinch_brightness"] = update.brightness
                self._publish(**updates)
        except (OSError, RuntimeError, ValueError, TypeError, cv2.error) as exc:
            self._set_ready(False)
            self._log(f"Camera vision worker stopped after error: {exc}", "ERROR")
        finally:
            if camera is not None:
                camera.release()
            if hands is not None:
                hands.close()
            self._set_ready(False)

    def _set_ready(self, ready: bool) -> None:
        with self._lock:
            self._camera_ready = ready
            if not ready:
                self._frame_jpeg = None
                self.state_machine.reset()
        if ready:
            self._publish(camera_ready=True)
        else:
            self._publish(camera_ready=False, detected_gesture=None, gesture_progress=0.0, fps=0.0)

    def _publish(self, **updates) -> None:
        self.on_update(**updates)

    def _log(self, message: str, level: str) -> None:
        if self.logger:
            self.logger(message, level)
        else:
            logging.getLogger("smartlamp.vision").log(getattr(logging, level, logging.INFO), message)
