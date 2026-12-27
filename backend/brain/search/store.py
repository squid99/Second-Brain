"""Memory-efficient Chunk store: SQLite WAL + FTS5 BM25 + deduplicated float16 numpy cosine matrix."""
from __future__ import annotations

import logging
import queue
import re
import sqlite3
import threading
from pathlib import Path
from typing import Callable, Iterable

import numpy as np

from .embeddings import EmbeddingProvider, get_embedder
from .tfidf import tokens

log = logging.getLogger("brain.search")
HEADING = re.compile(r"(?m)^(?=#{1,6}\s)")
SEMANTIC_MIN = 0.25


def chunk_note(title: str, body: str, size: int = 800, overlap: int = 100) -> list[str]:
    out = []
    for sec in HEADING.split(body):
        sec = sec.strip()
        if not sec:
            continue
        i = 0
        while i < len(sec):
            out.append(f"{title}\n{sec[i:i + size]}")
            if i + size >= len(sec):
                break
            i += size - overlap
    return out or [title]


class SearchStore:
    def __init__(self, db_path: Path, spec: str, cache_dir: Path,
                 on_status: Callable[[dict, bool], None] | None = None) -> None:
        self.db_path, self.spec, self.cache_dir = db_path, spec, cache_dir
        self.on_status = on_status or (lambda s, final: None)
        self.embedder: EmbeddingProvider | None = None
        self.fallback = False
        self.titles: dict[str, str] = {}
        # Deduplicated vector storage: only float16 arrays per note until stacked into self._mat (float16)
        self._vecs: dict[str, np.ndarray] = {}
        self._lock = threading.RLock()
        # Coalescing debounced work queue: note_id -> (op, args, monotonic_ts)
        self._pending: dict[str, tuple[str, tuple, float]] = {}
        self._cv = threading.Condition()
        self._busy = False
        self._debounce_s = 0.2
        self._dirty = True
        self._mat = np.zeros((0, 1), dtype=np.float16)
        self._owners: list[tuple[str, int]] = []
        self._note_rows: dict[str, list[int]] = {}
        self.status = {"state": "indexing", "done": 0, "total": 0, "embedder": "loading", "dim": 0}
        self._thread: threading.Thread | None = None

    # ---------- lifecycle ----------
    def start(self, snapshot: Callable[[], list[tuple[str, str, str, str]]], background: bool = True) -> None:
        if background:
            self._thread = threading.Thread(target=self._run, args=(snapshot,), daemon=True, name="brain-indexer")
            self._thread.start()
        else:
            self._init(snapshot)

    def enqueue_upsert(self, note_id: str, title: str, body: str, hash_: str) -> None:
        if self._thread is None:
            self._upsert(note_id, title, body, hash_)
        else:
            import time
            with self._cv:
                self._pending[note_id] = ("upsert", (note_id, title, body, hash_), time.monotonic())
                self._cv.notify()

    def enqueue_remove(self, note_id: str) -> None:
        if self._thread is None:
            self._remove(note_id)
        else:
            import time
            with self._cv:
                self._pending[note_id] = ("remove", (note_id,), time.monotonic())
                self._cv.notify()

    def wait_idle(self, timeout: float = 30) -> None:
        """Test helper: block until queue drained and initial sync finished."""
        import time
        end = time.time() + timeout
        while time.time() < end:
            with self._cv:
                idle = (self.status["state"] != "indexing") and (not self._pending) and (not self._busy)
            if idle:
                break
            time.sleep(0.02)
        time.sleep(0.05)

    def _run(self, snapshot) -> None:
        import time
        try:
            self._init(snapshot)
        except Exception as e:  # noqa: BLE001
            log.exception("indexer init failed")
            self._set_status(state="error", message=str(e), final=True)
        while True:
            batch: list[tuple[str, tuple]] = []
            with self._cv:
                while not self._pending:
                    self._cv.wait()
                while True:
                    now = time.monotonic()
                    ready_keys = [k for k, (_, _, ts) in self._pending.items() if now - ts >= self._debounce_s]
                    if ready_keys:
                        for k in ready_keys:
                            op, args, _ = self._pending.pop(k)
                            batch.append((op, args))
                        self._busy = True
                        break
                    soonest = min(ts for _, _, ts in self._pending.values())
                    wait_s = max(0.01, self._debounce_s - (now - soonest))
                    self._cv.wait(timeout=wait_s)
            try:
                for op, args in batch:
                    try:
                        if op == "upsert":
                            self._upsert(*args)
                        else:
                            self._remove(args[0])
                    except Exception:  # noqa: BLE001
                        log.exception("index op failed: %s %s", op, args[0])
            finally:
                with self._cv:
                    self._busy = False

    def _set_status(self, final: bool = False, **kw) -> None:
        self.status.update(kw)
        self.on_status(dict(self.status), final)

    def _db(self) -> sqlite3.Connection:
        if not hasattr(self, "_conn"):
            if self.spec == "tfidf":
                # Non-persistent TF-IDF mode: use in-memory SQLite so multiple zero-port MCP
                # processes never lock or wipe the desktop app's persisted vector index.sqlite
                self._conn = sqlite3.connect(":memory:", check_same_thread=False)
            else:
                self.db_path.parent.mkdir(parents=True, exist_ok=True)
                self._conn = sqlite3.connect(self.db_path, timeout=15.0, check_same_thread=False)
                self._conn.execute("PRAGMA journal_mode=WAL;")
                self._conn.execute("PRAGMA synchronous=NORMAL;")
                self._conn.execute("PRAGMA busy_timeout=5000;")
            self._conn.executescript(
                "CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);"
                "CREATE TABLE IF NOT EXISTS notes(id TEXT PRIMARY KEY, hash TEXT, title TEXT);"
                "CREATE TABLE IF NOT EXISTS chunks(id TEXT, idx INTEGER, text TEXT, vec BLOB);"
                "CREATE INDEX IF NOT EXISTS chunks_id ON chunks(id);"
                "CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(id UNINDEXED, idx UNINDEXED, text);"
            )
        return self._conn

    def _init(self, snapshot) -> None:
        self.embedder, self.fallback = get_embedder(self.spec, self.cache_dir)
        emb = self.embedder
        notes = snapshot()
        self._set_status(state="indexing", done=0, total=len(notes), embedder=emb.name, dim=emb.dim)
        with self._lock:
            db = self._db()
            meta = dict(db.execute("SELECT k, v FROM meta").fetchall())
            persist = emb.name != "tfidf"
            stored: dict[str, str] = {}
            if persist and meta.get("embedder") == emb.name and meta.get("dim") == str(emb.dim) and meta.get("schema") == "fts5_f16":
                stored = dict(db.execute("SELECT id, hash FROM notes").fetchall())
                by_id: dict[str, list[np.ndarray]] = {}
                for nid, vec in db.execute("SELECT id, vec FROM chunks ORDER BY id, idx"):
                    if vec:
                        by_id.setdefault(nid, []).append(np.frombuffer(vec, dtype=np.float16).copy())
                for nid, vs in by_id.items():
                    self._vecs[nid] = np.stack(vs).astype(np.float16)
                for nid, title in db.execute("SELECT id, title FROM notes"):
                    self.titles[nid] = title
                self._dirty = True
            else:
                db.executescript("DELETE FROM chunks; DELETE FROM chunks_fts; DELETE FROM notes; DELETE FROM meta;")
                db.executemany(
                    "INSERT INTO meta VALUES(?, ?)",
                    [("embedder", emb.name), ("dim", str(emb.dim)), ("schema", "fts5_f16")],
                )
                db.commit()
        if not persist:
            emb.fit([c for _, t, b, _ in notes for c in chunk_note(t, b)])
        current = {n[0] for n in notes}
        for nid in list(stored):
            if nid not in current:
                self._remove(nid)
        for i, (nid, title, body, h) in enumerate(notes, 1):
            if stored.get(nid) != h or nid not in self._vecs:
                self._upsert(nid, title, body, h)
            if i % 10 == 0 or i == len(notes):
                self._set_status(done=i)
        self._set_status(state="ready", done=len(notes), final=True)

    # ---------- ops ----------
    def _upsert(self, nid: str, title: str, body: str, h: str) -> None:
        texts = chunk_note(title, body)
        vecs = self.embedder.embed_documents(texts) if self.embedder else None
        vecs_f16 = np.asarray(vecs, dtype=np.float16) if vecs is not None and len(vecs) > 0 else np.zeros((0, 1), dtype=np.float16)
        with self._lock:
            self._vecs[nid] = vecs_f16
            self.titles[nid] = title
            self._dirty = True
            db = self._db()
            db.execute("DELETE FROM chunks WHERE id=?", (nid,))
            db.execute("DELETE FROM chunks_fts WHERE id=?", (nid,))
            persist_vec = bool(self.embedder and self.embedder.name != "tfidf")
            db.executemany(
                "INSERT INTO chunks VALUES(?,?,?,?)",
                [
                    (nid, i, t, vecs_f16[i].tobytes() if persist_vec and i < len(vecs_f16) else b"")
                    for i, t in enumerate(texts)
                ],
            )
            db.executemany(
                "INSERT INTO chunks_fts(id, idx, text) VALUES(?,?,?)",
                [(nid, i, " ".join(tokens(t))) for i, t in enumerate(texts)],
            )
            db.execute("INSERT OR REPLACE INTO notes VALUES(?,?,?)", (nid, h, title))
            db.commit()

    def _remove(self, nid: str) -> None:
        with self._lock:
            self._vecs.pop(nid, None)
            self.titles.pop(nid, None)
            self._dirty = True
            db = self._db()
            db.execute("DELETE FROM chunks WHERE id=?", (nid,))
            db.execute("DELETE FROM chunks_fts WHERE id=?", (nid,))
            db.execute("DELETE FROM notes WHERE id=?", (nid,))
            db.commit()

    # ---------- query ----------
    def _refresh(self) -> None:
        if not self._dirty:
            return
        owners: list[tuple[str, int]] = []
        note_rows: dict[str, list[int]] = {}
        blocks: list[np.ndarray] = []
        row_cursor = 0
        for nid, mat in self._vecs.items():
            if mat.ndim == 2 and mat.shape[0] > 0:
                rows: list[int] = []
                for i in range(mat.shape[0]):
                    owners.append((nid, i))
                    rows.append(row_cursor)
                    row_cursor += 1
                note_rows[nid] = rows
                blocks.append(mat)
        self._owners = owners
        self._note_rows = note_rows
        self._mat = np.vstack(blocks).astype(np.float16) if blocks else np.zeros((0, 1), dtype=np.float16)
        self._dirty = False

    def _semantic(self, qvec: np.ndarray) -> dict[str, tuple[float, int]]:
        if self._mat.shape[0] == 0 or self._mat.shape[1] != qvec.shape[0]:
            return {}
        sims = self._mat.astype(np.float32) @ np.asarray(qvec, dtype=np.float32)
        best: dict[str, tuple[float, int]] = {}
        for (nid, i), s in zip(self._owners, sims.tolist()):
            if nid not in best or s > best[nid][0]:
                best[nid] = (s, i)
        return best

    def _keyword(self, q: str) -> dict[str, tuple[float, int]]:
        terms = list(dict.fromkeys(tokens(q)))
        if not terms:
            return {}
        fts_query = " OR ".join(f'"{t}"' for t in terms[:12])
        db = self._db()
        best: dict[str, tuple[float, int]] = {}
        try:
            rows = db.execute(
                "SELECT id, idx, -bm25(chunks_fts) AS score FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY score DESC LIMIT 120",
                (fts_query,),
            ).fetchall()
        except sqlite3.OperationalError:
            return {}
        for nid, idx, score in rows:
            sc = max(0.001, float(score))
            if nid not in best or sc > best[nid][0]:
                best[nid] = (sc, int(idx))
        top = max((v[0] for v in best.values()), default=1.0) or 1.0
        return {k: (v[0] / top, v[1]) for k, v in best.items()}

    def _snip(self, nid: str, i: int, q: str) -> str:
        db = self._db()
        row = db.execute("SELECT text FROM chunks WHERE id=? AND idx=?", (nid, i)).fetchone()
        if not row:
            return ""
        text = str(row[0]).split("\n", 1)[-1]
        low, pos = text.lower(), -1
        for t in tokens(q):
            pos = low.find(t)
            if pos >= 0:
                break
        a = max(0, pos - 60) if pos >= 0 else 0
        s = re.sub(r"\s+", " ", text[a:a + 200]).strip()
        return ("…" if a else "") + s + ("…" if a + 200 < len(text) else "")

    def search(self, q: str, mode: str = "hybrid", limit: int = 10) -> list[dict]:
        q = q.strip()
        if not q:
            return []
        if self.status.get("state") == "indexing" and self._thread is not None:
            import time
            deadline = time.monotonic() + 3.0
            while self.status.get("state") == "indexing" and time.monotonic() < deadline:
                time.sleep(0.02)
        qvec = self.embedder.embed_query(q) if (self.embedder and mode != "keyword") else None
        with self._lock:
            self._refresh()
            sem = self._semantic(qvec) if qvec is not None else {}
            kw = self._keyword(q) if mode != "semantic" else {}
            scores: dict[str, tuple[float, int]] = {}
            if mode == "semantic":
                scores = {k: v for k, v in sem.items() if v[0] >= SEMANTIC_MIN}
            elif mode == "keyword":
                scores = kw
            else:
                for nid in set(sem) | set(kw):
                    s, si = sem.get(nid, (0.0, -1))
                    k, ki = kw.get(nid, (0.0, -1))
                    total = 0.6 * max(0.0, s) + 0.4 * k
                    if k == 0 and s < SEMANTIC_MIN:
                        continue
                    scores[nid] = (total, ki if ki >= 0 else si)
            ranked = sorted(scores.items(), key=lambda kv: kv[1][0], reverse=True)[:limit]
            return [
                {
                    "id": nid,
                    "title": self.titles.get(nid, nid),
                    "score": round(max(0.0, min(1.0, s)), 4),
                    "snippet": self._snip(nid, i, q),
                    "mode": mode,
                }
                for nid, (s, i) in ranked
            ]

    def similar(self, nid: str, limit: int = 8) -> list[dict]:
        with self._lock:
            self._refresh()
            rows = self._note_rows.get(nid)
            if not rows or self._mat.shape[0] == 0:
                return []
            qv = np.mean(self._mat[rows].astype(np.float32), axis=0)
            qv = qv / (np.linalg.norm(qv) or 1.0)
            sem = self._semantic(qv)
            sem.pop(nid, None)
            ranked = sorted(sem.items(), key=lambda kv: kv[1][0], reverse=True)[:limit]
            return [
                {
                    "id": k,
                    "title": self.titles.get(k, k),
                    "score": round(max(0.0, min(1.0, s)), 4),
                    "snippet": self._snip(k, i, ""),
                    "mode": "semantic",
                }
                for k, (s, i) in ranked
            ]

    def info(self) -> dict:
        return dict(self.status)


def iter_unique(xs: Iterable[str]) -> list[str]:
    return list(dict.fromkeys(xs))
