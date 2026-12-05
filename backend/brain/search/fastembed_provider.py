"""fastembed (ONNX) provider with lazy-load, low-thread arena cap, and automatic idle-unload."""
from __future__ import annotations

import gc
import os
import threading
import time
from pathlib import Path

import numpy as np

from .embeddings import EmbeddingProvider, l2norm

_IDLE_UNLOAD_S = float(os.environ.get("BRAIN_EMBEDDER_IDLE_S", "300"))
_ONNX_THREADS = max(1, int(os.environ.get("BRAIN_ONNX_THREADS", "1")))
_BATCH_SIZE = max(1, int(os.environ.get("BRAIN_EMBED_BATCH", "8")))

_KNOWN_DIMS = {
    "BAAI/bge-small-en-v1.5": 384,
    "intfloat/multilingual-e5-small": 384,
    "BAAI/bge-base-en-v1.5": 768,
    "sentence-transformers/all-MiniLM-L6-v2": 384,
}


class FastEmbedProvider(EmbeddingProvider):
    def __init__(self, model: str, cache_dir: Path) -> None:
        # Verify fastembed is importable without allocating ONNX arenas yet
        import fastembed  # noqa: F401, PLC0415
        self._model_name = model
        self._cache_dir = str(cache_dir)
        self._model = None
        self._lock = threading.RLock()
        self._last_used = 0.0
        self.name = f"fastembed:{model}"
        self.dim = _KNOWN_DIMS.get(model, 384)

        if _IDLE_UNLOAD_S > 0:
            t = threading.Thread(target=self._idle_reaper, daemon=True, name="fastembed-reaper")
            t.start()

    def _get_model(self):
        with self._lock:
            self._last_used = time.monotonic()
            if self._model is not None:
                return self._model
            from fastembed import TextEmbedding  # noqa: PLC0415
            try:
                self._model = TextEmbedding(
                    self._model_name,
                    cache_dir=self._cache_dir,
                    threads=_ONNX_THREADS,
                    local_files_only=True,
                )
            except Exception:  # noqa: BLE001
                self._model = TextEmbedding(
                    self._model_name,
                    cache_dir=self._cache_dir,
                    threads=_ONNX_THREADS,
                )
            # Confirm actual dimension if not in known map
            if self._model_name not in _KNOWN_DIMS:
                self.dim = int(len(next(iter(self._model.embed(["probe"])))))
            return self._model

    def unload(self) -> None:
        with self._lock:
            if self._model is not None:
                self._model = None
                gc.collect()

    def _idle_reaper(self) -> None:
        while True:
            time.sleep(30.0)
            with self._lock:
                if self._model is not None and (time.monotonic() - self._last_used) >= _IDLE_UNLOAD_S:
                    self._model = None
                    gc.collect()

    def embed_documents(self, texts: list[str]) -> np.ndarray:
        if not texts:
            return np.zeros((0, self.dim), dtype=np.float32)
        with self._lock:
            m = self._get_model()
            return l2norm(np.stack(list(m.passage_embed(texts, batch_size=_BATCH_SIZE))))

    def embed_query(self, text: str) -> np.ndarray:
        with self._lock:
            m = self._get_model()
            return l2norm(next(iter(m.query_embed(text))))
