"""fastembed (ONNX) provider — e.g. BAAI/bge-small-en-v1.5. Model cached under ROOT/.models."""
from __future__ import annotations

from pathlib import Path

import numpy as np

from .embeddings import EmbeddingProvider, l2norm


class FastEmbedProvider(EmbeddingProvider):
    def __init__(self, model: str, cache_dir: Path) -> None:
        from fastembed import TextEmbedding  # noqa: PLC0415 (optional dependency)
        try:  # prefer fully-offline load once the model is cached
            self.model = TextEmbedding(model, cache_dir=str(cache_dir), local_files_only=True)
        except Exception:  # noqa: BLE001 — not cached yet (or old fastembed): allow the one-time download
            self.model = TextEmbedding(model, cache_dir=str(cache_dir))
        self.name = f"fastembed:{model}"
        self.dim = int(len(next(iter(self.model.embed(["probe"])))))

    def embed_documents(self, texts: list[str]) -> np.ndarray:
        if not texts:
            return np.zeros((0, self.dim), dtype=np.float32)
        return l2norm(np.stack(list(self.model.passage_embed(texts, batch_size=32))))

    def embed_query(self, text: str) -> np.ndarray:
        return l2norm(next(iter(self.model.query_embed(text))))
