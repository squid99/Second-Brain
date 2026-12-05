"""Event bus: monotonically increasing seq, ring buffer, persistent activity log, thread-safe WS fan-out."""
from __future__ import annotations

import asyncio
import json
import threading
import uuid
from collections import deque
from dataclasses import dataclass
from pathlib import Path

from .vault import now_iso

RING = 200
SUB_QUEUE_MAX = 100


@dataclass(frozen=True)
class Actor:
    kind: str
    name: str

    @classmethod
    def parse(cls, header: str | None) -> "Actor":
        if header and ":" in header:
            kind, name = header.split(":", 1)
            kind = kind.strip().lower()
            if kind in ("ai", "human") and name.strip():
                return cls(kind, name.strip())
        return cls("human", "you")

    def as_dict(self) -> dict:
        return {"kind": self.kind, "name": self.name}


SYSTEM = Actor("system", "brain")


@dataclass
class Ctx:
    """Who/why a mutation happens; flows from request headers into every emitted event."""
    actor: Actor
    source: str
    cid: str
    session: str | None = None

    @classmethod
    def make(cls, actor: Actor, cid: str | None = None, session: str | None = None, source: str | None = None) -> "Ctx":
        src = source or ("mcp" if actor.kind == "ai" else "system" if actor.kind == "system" else "ui")
        return cls(actor, src, cid or uuid.uuid4().hex[:12], session)


class EventBus:
    def __init__(self, log_path: Path | None) -> None:
        self.log_path = log_path
        self.boot_id = uuid.uuid4().hex[:12]
        self.ring: deque[dict] = deque(maxlen=RING)
        self.seq = 0
        self._writes_since_compact = 0
        self._lock = threading.Lock()
        self._subs: set[asyncio.Queue] = set()
        self.loop: asyncio.AbstractEventLoop | None = None
        self._load()

    def _load(self) -> None:
        if not self.log_path or not self.log_path.exists():
            return
        try:
            lines = self.log_path.read_text(encoding="utf-8").splitlines()[-RING:]
        except OSError:
            return
        for line in lines:
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            self.ring.append(ev)
            self.seq = max(self.seq, int(ev.get("seq", 0)))
        # compact the log occasionally
        if len(lines) >= RING:
            try:
                self.log_path.write_text("\n".join(json.dumps(e) for e in self.ring) + "\n", encoding="utf-8")
            except OSError:
                pass

    def publish(self, type_: str, ctx: Ctx, payload: dict, persist: bool = True) -> dict:
        with self._lock:
            self.seq += 1
            ev = {"v": 1, "seq": self.seq, "ts": now_iso(), "type": type_, "actor": ctx.actor.as_dict(),
                  "source": ctx.source, "cid": ctx.cid, "session": ctx.session, "payload": payload}
            if persist:
                self.ring.append(ev)
                if self.log_path:
                    try:
                        with self.log_path.open("a", encoding="utf-8") as f:
                            f.write(json.dumps(ev, ensure_ascii=False) + "\n")
                        self._writes_since_compact += 1
                        if self._writes_since_compact >= 500:
                            self._writes_since_compact = 0
                            self.log_path.write_text(
                                "\n".join(json.dumps(e, ensure_ascii=False) for e in self.ring) + "\n",
                                encoding="utf-8",
                            )
                    except OSError:
                        pass
            subs = list(self._subs)
        loop = self.loop
        if loop and not loop.is_closed():
            def _push(q: asyncio.Queue, item: dict) -> None:
                if q.full():
                    try:
                        q.get_nowait()
                    except asyncio.QueueEmpty:
                        pass
                try:
                    q.put_nowait(item)
                except asyncio.QueueFull:
                    pass

            for q in subs:
                loop.call_soon_threadsafe(_push, q, ev)
        return ev

    def recent(self, limit: int = 100, since: int | None = None) -> list[dict]:
        with self._lock:
            evs = [e for e in self.ring if since is None or e["seq"] > since]
        return evs[-limit:] if limit else evs

    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=SUB_QUEUE_MAX)
        with self._lock:
            self._subs.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        with self._lock:
            self._subs.discard(q)
