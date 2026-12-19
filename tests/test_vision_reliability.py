"""Actual MediaPipe inference; no USB camera or notification provider."""
import numpy as np
import pytest

from backend.gesture_engine import CameraVisionWorker


def test_v1_hands_real_inference(monkeypatch):
    import cv2
    import mediapipe as mp
    from unittest.mock import Mock
    camera = Mock()
    camera.read.return_value = (True, np.zeros((480, 640, 3), dtype=np.uint8))
    monkeypatch.setattr(cv2, 'VideoCapture', lambda _: camera)
    frames, logs = [], []
    def done(frame, detected):
        frames.append((frame.shape, bool(detected)))
        worker._stop.set()
    worker = CameraVisionWorker(lambda **k:None, on_frame=done, logger=lambda msg, level:logs.append(msg))
    worker._run()
    print('MediaPipe', mp.__version__, frames, logs)
    assert frames == [((480, 640, 3),False)], logs
    camera.release.assert_called_once()


def test_v1_missing_graph(tmp_path):
    from backend.gesture_engine import create_hands
    with pytest.raises(FileNotFoundError, match='binarypb'):
        create_hands(.75, root=tmp_path)


def test_v2_gap_and_camera_reset():
    from backend.gesture_engine import GestureStateMachine
    machine = GestureStateMachine()
    updates = []
    worker = CameraVisionWorker(lambda **k:updates.append(k), state_machine=machine)
    machine.update('fist_sos', now=10)
    assert machine.update('fist_sos', now=12).triggered is None
    for i in range(1, 18):
        assert machine.update('fist_sos', now=12+i/10).triggered is None
    worker._set_ready(False)
    assert updates[-1]['gesture_progress'] == 0
    worker._set_ready(True)
    assert machine.update('fist_sos', now=13.81).progress == 0
    events = [machine.update('fist_sos', now=13.81+i/10).triggered for i in range(1,31)]
    assert events[:17] == [None]*17 and events[17] == 'fist_sos' and events.count('fist_sos') == 1
