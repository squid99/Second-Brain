"""Chunk store: SQLite persistence + in-memory numpy cosine + BM25. All DB access happens on one worker thread."""
from __future__ import annotations

import logging
import math
import queue
import re
import sqlite3
import threading
from collections import Counter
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


class Chunk:
    __slots__ = ("text", "vec", "tf", "length")

    def __init__(self, text: str, vec: np.ndarray | None) -> None:
        self.text, self.vec = text, vec
        toks = tokens(text)
        self.tf, self.length = Counter(toks), max(1, len(toks))


class SearchStore:
    def __init__(self, db_path: Path, spec: str, cache_dir: Path,
                 on_status: Callable[[dict, bool], None] | None = None) -> None:
        self.db_path, self.spec, self.cache_dir = db_path, spec, cache_dir
        self.on_status = on_status or (lambda s, final: None)
        self.embedder: EmbeddingProvider | None = None
        self.fallback = False
        self.chunks: dict[str, list[Chunk]] = {}
        self.titles: dict[str, str] = {}
        self._lock = threading.RLock()
        self._q: queue.Queue = queue.Queue()
        self._dirty = True
        self._mat = np.zeros((0, 1), dtype=np.float32)
        self._owners: list[tuple[str, int]] = []
        self._df: Counter = Counter()
        self._avglen = 1.0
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
            self._q.put(("upsert", note_id, title, body, hash_))

    def enqueue_remove(self, note_id: str) -> None:
        if self._thread is None:
            self._remove(note_id)
        else:
            self._q.put(("remove", note_id))

    def wait_idle(self, timeout: float = 30) -> None:
        """Test helper: block until queue drained and initial sync finished."""
        import time
        end = time.time() + timeout
        while time.time() < end and (self.status["state"] == "indexing" or not self._q.empty()):
            time.sleep(0.02)
        time.sleep(0.05)

    def _run(self, snapshot) -> None:
        try:
            self._init(snapshot)
        except Exception as e:  # noqa: BLE001
            log.exception("indexer init failed")
            self._set_status(state="error", message=str(e), final=True)
        while True:
            item = self._q.get()
            try:
                if item[0] == "upsert":
                    self._upsert(*item[1:])
                else:
                    self._remove(item[1])
            except Exception:  # noqa: BLE001
                log.exception("index op failed: %s", item[:2])

    def _set_status(self, final: bool = False, **kw) -> None:
        self.status.update(kw)
        self.on_status(dict(self.status), final)

    def _db(self) -> sqlite3.Connection:
        if not hasattr(self, "_conn"):
            self._conn = sqlite3.connect(self.db_path)
            self._conn.executescript(
                "CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);"
                "CREATE TABLE IF NOT EXISTS notes(id TEXT PRIMARY KEY, hash TEXT, title TEXT);"
                "CREATE TABLE IF NOT EXISTS chunks(id TEXT, idx INTEGER, text TEXT, vec BLOB);"
                "CREATE INDEX IF NOT EXISTS chunks_id ON chunks(id);")
        return self._conn

    def _init(self, snapshot) -> None:
        self.embedder, self.fallback = get_embedder(self.spec, self.cache_dir)
        emb = self.embedder
        notes = snapshot()
        self._set_status(state="indexing", done=0, total=len(notes), embedder=emb.name, dim=emb.dim)
        db = self._db()
        meta = dict(db.execute("SELECT k, v FROM meta").fetchall())
        persist = emb.name != "tfidf"
        stored: dict[str, str] = {}
        if persist and meta.get("embedder") == emb.name and meta.get("dim") == str(emb.dim):
            stored = dict(db.execute("SELECT id, hash FROM notes").fetchall())
            rows = db.execute("SELECT id, idx, text, vec FROM chunks ORDER BY id, idx").fetchall()
            with self._lock:
                for nid, _, text, vec in rows:
                    self.chunks.setdefault(nid, []).append(Chunk(text, np.frombuffer(vec, dtype=np.float32)))
                for nid, title in db.execute("SELECT id, title FROM notes"):
                    self.titles[nid] = title
        else:
            db.executescript("DELETE FROM chunks; DELETE FROM notes; DELETE FROM meta;")
            db.executemany("INSERT INTO meta VALUES(?, ?)", [("embedder", emb.name), ("dim", str(emb.dim))])
            db.commit()
        if not persist:
            emb.fit([c for _, t, b, _ in notes for c in chunk_note(t, b)])
        current = {n[0] for n in notes}
        for nid in list(stored):
            if nid not in current:
                self._remove(nid)
        for i, (nid, title, body, h) in enumerate(notes, 1):
            if stored.get(nid) != h or nid not in self.chunks:
                self._upsert(nid, title, body, h)
            if i % 10 == 0 or i == len(notes):
                self._set_status(done=i)
        self._set_status(state="ready", done=len(notes), final=True)

    # ---------- ops ----------
    def _upsert(self, nid: str, title: str, body: str, h: str) -> None:
        texts = chunk_note(title, body)
        vecs = self.embedder.embed_documents(texts) if self.embedder else [None] * len(texts)
        with self._lock:
            self.chunks[nid] = [Chunk(t, v) for t, v in zip(texts, vecs)]
            self.titles[nid] = title
            self._dirty = True
        if self.embedder and self.embedder.name != "tfidf":
            db = self._db()
            db.execute("DELETE FROM chunks WHERE id=?", (nid,))
            db.executemany("INSERT INTO chunks VALUES(?,?,?,?)",
                           [(nid, i, t, np.asarray(v, dtype=np.float32).tobytes()) for i, (t, v) in enumerate(zip(texts, vecs))])
            db.execute("INSERT OR REPLACE INTO notes VALUES(?,?,?)", (nid, h, title))
            db.commit()

    def _remove(self, nid: str) -> None:
        with self._lock:
            self.chunks.pop(nid, None)
            self.titles.pop(nid, None)
            self._dirty = True
        if self.embedder and self.embedder.name != "tfidf":
            db = self._db()
            db.execute("DELETE FROM chunks WHERE id=?", (nid,))
            db.execute("DELETE FROM notes WHERE id=?", (nid,))
            db.commit()

    # ---------- query ----------
    def _refresh(self) -> None:
        if not self._dirty:
            return
        owners, vecs, df, total = [], [], Counter(), 0
        for nid, cs in self.chunks.items():
            for i, c in enumerate(cs):
                owners.append((nid, i))
                if c.vec is not None:
                    vecs.append(c.vec)
                df.update(c.tf.keys())
                total += c.length
        self._owners = owners
        self._mat = np.stack(vecs).astype(np.float32) if vecs and len(vecs) == len(owners) else np.zeros((0, 1), np.float32)
        self._df, self._avglen = df, total / max(1, len(owners))
        self._dirty = False

    def _semantic(self, qvec: np.ndarray) -> dict[str, tuple[float, int]]:
        if self._mat.shape[0] == 0 or self._mat.shape[1] != qvec.shape[0]:
            return {}
        sims = self._mat @ qvec
        best: dict[str, tuple[float, int]] = {}
        for (nid, i), s in zip(self._owners, sims.tolist()):
            if nid not in best or s > best[nid][0]:
                best[nid] = (s, i)
        return best

    def _keyword(self, q: str) -> dict[str, tuple[float, int]]:
        terms = set(tokens(q))
        if not terms:
            return {}
        n, k1, b = max(1, len(self._owners)), 1.4, 0.75
        best: dict[str, tuple[float, int]] = {}
        for nid, i in self._owners:
            c = self.chunks[nid][i]
            s = 0.0
            for t in terms:
                f = c.tf.get(t)
                if f:
                    idf = math.log(1 + (n - self._df[t] + 0.5) / (self._df[t] + 0.5))
                    s += idf * f * (k1 + 1) / (f + k1 * (1 - b + b * c.length / self._avglen))
            if s > 0 and (nid not in best or s > best[nid][0]):
                best[nid] = (s, i)
        top = max((v[0] for v in best.values()), default=1) or 1
        return {k: (v[0] / top, v[1]) for k, v in best.items()}

    def _snip(self, nid: str, i: int, q: str) -> str:
        text = self.chunks[nid][i].text.split("\n", 1)[-1]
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
            return [{"id": nid, "title": self.titles.get(nid, nid), "score": round(max(0.0, min(1.0, s)), 4),
                     "snippet": self._snip(nid, i, q), "mode": mode} for nid, (s, i) in ranked]

    def similar(self, nid: str, limit: int = 8) -> list[dict]:
        with self._lock:
            self._refresh()
            cs = self.chunks.get(nid)
            if not cs or cs[0].vec is None or self._mat.shape[0] == 0:
                return []
            qv = np.mean(np.stack([c.vec for c in cs]), axis=0)
            qv = qv / (np.linalg.norm(qv) or 1)
            sem = self._semantic(qv)
            sem.pop(nid, None)
            ranked = sorted(sem.items(), key=lambda kv: kv[1][0], reverse=True)[:limit]
            return [{"id": k, "title": self.titles.get(k, k), "score": round(max(0.0, min(1.0, s)), 4),
                     "snippet": self._snip(k, i, ""), "mode": "semantic"} for k, (s, i) in ranked]

    def info(self) -> dict:
        return dict(self.status)


def iter_unique(xs: Iterable[str]) -> list[str]:
    return list(dict.fromkeys(xs))
