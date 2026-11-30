"""watchdog bridge: debounced external file changes → VaultService.external_change (source:"fs")."""
from __future__ import annotations

import logging
import threading
import time
from pathlib import Path

from watchdog.events import FileSystemEvent, FileSystemEventHandler
from watchdog.observers import Observer

from .vault import ignored_rel

log = logging.getLogger("brain.watch")
DEBOUNCE = 0.15


class VaultWatcher(FileSystemEventHandler):
    def __init__(self, vault: Path, on_change) -> None:
        self.vault, self.on_change = vault, on_change
        self.pending: dict[str, float] = {}
        self.cv = threading.Condition()
        self.observer = Observer()
        self._stop = False

    def _rel(self, path: str) -> str | None:
        try:
            rel = Path(path).resolve().relative_to(self.vault).as_posix()
        except (ValueError, OSError):
            return None
        return None if ignored_rel(rel) else rel

    def _push(self, path: str | bytes | None) -> None:
        if not path:
            return
        rel = self._rel(path.decode() if isinstance(path, bytes) else path)
        if rel:
            with self.cv:
                self.pending[rel] = time.monotonic()
                self.cv.notify()

    def on_any_event(self, event: FileSystemEvent) -> None:
        if event.is_directory and event.event_type != "moved":
            return
        self._push(event.src_path)
        if getattr(event, "dest_path", None):
            self._push(event.dest_path)

    def _loop(self) -> None:
        while not self._stop:
            with self.cv:
                while not self.pending and not self._stop:
                    self.cv.wait()
                now = time.monotonic()
                ready = [p for p, t in self.pending.items() if now - t >= DEBOUNCE]
                for p in ready:
                    del self.pending[p]
                wait = None if ready else DEBOUNCE / 3
            for rel in ready:
                try:
                    self.on_change(rel)
                except Exception:  # noqa: BLE001
                    log.exception("watch handler failed for %s", rel)
            if wait:
                time.sleep(wait)

    def start(self) -> None:
        self.observer.schedule(self, str(self.vault), recursive=True)
        self.observer.daemon = True
        self.observer.start()
        threading.Thread(target=self._loop, daemon=True, name="brain-watch").start()

    def stop(self) -> None:
        self._stop = True
        with self.cv:
            self.cv.notify_all()
        self.observer.stop()
