import math
import unittest

import _smartlamp_test_path
from backend.gesture_engine import GestureStateMachine, classify_landmarks


class FakeClock:
    def __init__(self):
        self.value = 0.0

    def __call__(self):
        return self.value


def _landmarks():
    points = [(0.5, 0.8, 0.0) for _ in range(21)]
    points[0] = (0.5, 0.8, 0.0)
    fingers = ((5, 6, 8, 0.38), (9, 10, 12, 0.50), (13, 14, 16, 0.62), (17, 18, 20, 0.74))
    for mcp_index, pip_index, tip_index, x in fingers:
        points[mcp_index] = (x, 0.62, 0.0)
        points[pip_index] = (x, 0.43, 0.0)
        points[tip_index] = (x, 0.20, 0.0)
    points[1] = (0.32, 0.58, 0.0)
    points[2] = (0.24, 0.48, 0.0)
    points[4] = (0.16, 0.38, 0.0)
    return points


def _curl(points, mcp_index, pip_index, tip_index):
    mcp = points[mcp_index]
    points[pip_index] = (mcp[0], mcp[1] - 0.10, 0.0)
    points[tip_index] = (mcp[0] + 0.10, mcp[1] - 0.05, 0.0)


class LandmarkClassificationTests(unittest.TestCase):
    def test_classifies_open_palm(self):
        self.assertEqual(classify_landmarks(_landmarks()).gesture, "open_palm")

    def test_classifies_victory(self):
        points = _landmarks()
        points[6] = (0.33, 0.43, 0.0)
        points[8] = (0.28, 0.20, 0.0)
        points[10] = (0.61, 0.43, 0.0)
        points[12] = (0.72, 0.20, 0.0)
        _curl(points, 13, 14, 16)
        _curl(points, 17, 18, 20)
        self.assertEqual(classify_landmarks(points).gesture, "victory")

    def test_classifies_pinch_and_maps_distance_to_brightness(self):
        points = _landmarks()
        points[4] = (0.40, 0.22, 0.0)
        detection = classify_landmarks(points)
        self.assertEqual(detection.gesture, "pinch_dim")
        self.assertGreaterEqual(detection.brightness, 5)
        self.assertLessEqual(detection.brightness, 100)

    def test_classifies_thumb_up(self):
        points = _landmarks()
        for mcp, pip, tip, _ in ((5, 6, 8, 0), (9, 10, 12, 0), (13, 14, 16, 0), (17, 18, 20, 0)):
            _curl(points, mcp, pip, tip)
        points[1] = (0.31, 0.58, 0.0)
        points[2] = (0.31, 0.45, 0.0)
        points[4] = (0.31, 0.25, 0.0)
        self.assertEqual(classify_landmarks(points).gesture, "thumb_up")

    def test_relaxed_fingers_do_not_trigger_sos(self):
        points = _landmarks()
        for mcp, pip, tip in ((5, 6, 8), (9, 10, 12), (13, 14, 16), (17, 18, 20)):
            x, y, _ = points[pip]
            points[tip] = (x + 0.10 * math.sin(math.radians(130)),
                           y + 0.10 * math.cos(math.radians(130)), 0)
        points[4] = points[5]
        self.assertNotEqual(classify_landmarks(points).gesture, "fist_sos")

    def test_classifies_fist_sos(self):
        points = _landmarks()
        for mcp, pip, tip, _ in ((5, 6, 8, 0), (9, 10, 12, 0), (13, 14, 16, 0), (17, 18, 20, 0)):
            _curl(points, mcp, pip, tip)
            points[tip] = (points[mcp][0] * 0.5 + 0.25, 0.60, 0)
        points[4] = points[5]
        self.assertEqual(classify_landmarks(points).gesture, "fist_sos")
        edge = [(x - 0.4, y, z) for x, y, z in points]
        self.assertNotEqual(classify_landmarks(edge).gesture, "fist_sos")
        x, y, _ = points[5]
        points[1] = (x, y + 0.08, 0)
        points[2] = (x, y + 0.05, 0)
        self.assertEqual(classify_landmarks(points).gesture, "thumb_up")


class GestureStateMachineTests(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.machine = GestureStateMachine(now=self.clock)

    def test_open_palm_and_thumb_up_use_frozen_hold_times(self):
        self.assertIsNone(self.machine.update("open_palm", now=0.0).triggered)
        self.assertEqual(self.machine.update("open_palm", now=0.45).triggered, "open_palm")
        self.machine.update(None, now=1.2)
        self.assertIsNone(self.machine.update("thumb_up", now=1.3).triggered)
        self.assertEqual(self.machine.update("thumb_up", now=1.8).triggered, "thumb_up")

    def test_one_second_fist_never_triggers_sos_and_release_resets_progress(self):
        self.machine.update("fist_sos", now=0.0)
        for tick in range(1, 10):
            self.assertIsNone(self.machine.update("fist_sos", now=tick / 10).triggered)
        held = self.machine.update("fist_sos", now=1.0)
        self.assertIsNone(held.triggered)
        self.assertAlmostEqual(held.progress, 1.0 / 1.8)
        missed = self.machine.update(None, now=1.01)
        self.assertEqual(missed.progress, held.progress)
        self.assertIsNone(missed.triggered)
        released = self.machine.update(None, now=1.21)
        self.assertEqual(released.progress, 0.0)
        self.assertIsNone(released.gesture)

    def test_short_dropout_preserves_hold_without_triggering_on_missing_frame(self):
        self.machine.update("fist_sos", now=0)
        for tick in range(1, 18):
            self.assertIsNone(self.machine.update("fist_sos", now=tick / 10).triggered)
        held = self.machine.update("fist_sos", now=1.75)
        self.assertEqual(self.machine.update(None, now=1.76).progress, held.progress)
        self.assertIsNone(self.machine.update(None, now=1.81).triggered)
        self.assertEqual(self.machine.update("fist_sos", now=1.84).triggered, "fist_sos")

    def test_fist_sos_triggers_at_1_8_seconds(self):
        self.machine.update("fist_sos", now=0.0)
        for tick in range(1, 18):
            self.assertIsNone(self.machine.update("fist_sos", now=tick / 10).triggered)
        before = self.machine.update("fist_sos", now=1.79)
        self.assertIsNone(before.triggered)
        self.assertAlmostEqual(before.progress, 1.79 / 1.8)
        triggered = self.machine.update("fist_sos", now=1.85)
        self.assertEqual(triggered.triggered, "fist_sos")
        self.assertEqual(triggered.progress, 1.0)

    def test_pinch_activates_at_300ms_and_is_limited_to_8hz_with_ema(self):
        self.machine.update("pinch_dim", brightness=40, now=0.0)
        self.assertEqual(self.machine.update("pinch_dim", 40, now=0.30).brightness, 40)
        self.assertIsNone(self.machine.update("pinch_dim", 100, now=0.40).brightness)
        self.assertEqual(self.machine.update("pinch_dim", 100, now=0.425).brightness, 75)


if __name__ == "__main__":
    unittest.main()
