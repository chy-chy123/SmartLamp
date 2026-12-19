"""Bounded, process-local gesture streams. Source labels never grant access."""
from collections import OrderedDict, deque
from dataclasses import dataclass, field
from threading import Lock

from .gesture_engine import GestureStateMachine, GestureUpdate


@dataclass
class _Stream:
    source: str | None
    mode: str
    last: float
    seen: int = -1
    machine: GestureStateMachine = field(default_factory=GestureStateMachine)
    retired: deque[str] = field(default_factory=lambda: deque(maxlen=32))


class GestureSources:
    """One current source per authenticated browser session and selected lamp."""

    def __init__(self, hub):
        self._hub = hub
        self._streams: OrderedDict[tuple[str, str], _Stream] = OrderedDict()
        self._lock = Lock()

    def forget(self, client):
        with self._lock:
            for key in list(self._streams):
                if key[0] == client:
                    del self._streams[key]

    def remove_device(self, device):
        with self._lock:
            for key in list(self._streams):
                if key[1] == device:
                    del self._streams[key]

    def reset(self, client=None):
        with self._lock:
            for (owner, _), stream in self._streams.items():
                if client is None or owner == client:
                    stream.machine.reset()  # keep the sequence watermark

    def accept(self, client, payload, metadata, gesture, brightness, now) -> GestureUpdate | None:
        """Return None for stale input: no dispatch and no UI metadata update."""
        source, frame = payload.get("source_id"), payload.get("frame_id")
        if "source_id" in payload or "frame_id" in payload:
            if (not isinstance(source, str) or not source.strip() or len(source) > 64
                    or type(frame) is not int or frame < 0):
                raise ValueError("source_id and nonnegative integer frame_id required together")
        stopped = payload.get("camera_ready") is False
        with self._lock:
            device, mode = self._hub.gesture_context()
            key = client, device
            stream = self._streams.get(key)
            if stream is None:
                stream = _Stream(source, mode, now)
                self._streams[key] = stream
                if len(self._streams) > 256:
                    self._streams.popitem(last=False)
            elif source != stream.source:
                # An old stop/beacon, a retired producer or unsequenced legacy
                # traffic cannot take ownership from a running framed camera.
                if stopped or source is None or source in stream.retired:
                    return None
                if stream.source is not None:
                    stream.retired.append(stream.source)
                stream.source, stream.seen = source, -1
                stream.machine = GestureStateMachine()

            if frame is not None:
                if frame <= stream.seen:
                    return None
                stream.seen = frame
            self._streams.move_to_end(key)
            if stopped or mode != stream.mode or not 0 <= now - stream.last <= .30 + 1e-9:
                stream.machine.reset()
            stream.mode, stream.last = mode, now
            update = stream.machine.update(None if stopped else gesture, brightness=brightness, now=now)
            # Publish in acceptance order, before unlocking for command I/O.
            self._hub.update_vision(**metadata, detected_gesture=update.gesture,
                                    gesture_progress=update.progress)
            return update
