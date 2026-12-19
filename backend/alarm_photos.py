"""Bounded, one-shot client capture slots. Never join an alarm by 'last photo'."""
from dataclasses import dataclass, field
import secrets
from threading import Event, Lock
from time import monotonic


@dataclass
class Capture:
    owner: tuple
    created: float = field(default_factory=monotonic)
    ready: Event = field(default_factory=Event)
    url: str | None = None
    claimed: bool = False

    def notification_url(self):
        self.ready.wait(max(0, self.created + 2 - monotonic()))
        return self.url


class AlarmPhotos:
    def __init__(self):
        self.slots = {}
        self.lock = Lock()
        self.latest = {}

    def issue(self, owner):
        key, capture = secrets.token_urlsafe(24), Capture(owner)
        with self.lock:
            self.slots = {k:v for k,v in self.slots.items() if capture.created-v.created < 120}
            if len(self.slots) >= 256:
                self.slots.pop(next(iter(self.slots)))
            self.slots[key] = capture
            self.latest[owner[1]] = key
        return key, capture

    def attach(self, key, owner, save, publish):
        with self.lock:
            slot = self.slots.get(key) if isinstance(key, str) else None
            if not slot or slot.owner != owner or slot.claimed or monotonic()-slot.created >= 120:
                raise ValueError('Invalid, expired or already used alarm event')
            slot.claimed = True
        url = None
        try:
            url = save()
        finally:
            if url is None:
                with self.lock:
                    slot.claimed = False
        if monotonic() <= slot.created + 2:
            slot.url = url
            slot.ready.set()
            with self.lock:
                if self.latest.get(owner[1]) == key:
                    publish(url)
        return url
