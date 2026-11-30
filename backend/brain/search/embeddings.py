"""Embedding provider adapter (CONTRACT §10)."""
from __future__ import annotations

import logging
from abc import ABC, abstractmethod
from pathlib import Path

import numpy as np

log = logging.getLogger("brain.embed")


def l2norm(m: np.ndarray) -> np.ndarray:
    m = np.asarray(m, dtype=np.float32)
    if m.ndim == 1:
        n = np.linalg.norm(m)
        return m / n if n > 0 else m
    n = np.linalg.norm(m, axis=1, keepdims=True)
    n[n == 0] = 1
    return m / n


class EmbeddingProvider(ABC):
    name: str = "base"
    dim: int = 0

    def fit(self, corpus: list[str]) -> None:  # neural models: no-op
        return None

    @abstractmethod
    def embed_documents(self, texts: list[str]) -> np.ndarray: ...

    @abstractmethod
    def embed_query(self, text: str) -> np.ndarray: ...


def get_embedder(spec: str, cache_dir: Path) -> tuple[EmbeddingProvider, bool]:
    """Return (provider, is_fallback)."""
    from .tfidf import TfidfEmbedder
    if spec.startswith("fastembed:"):
        try:
            from .fastembed_provider import FastEmbedProvider
            return FastEmbedProvider(spec.split(":", 1)[1], cache_dir), False
        except Exception as e:  # noqa: BLE001
            log.warning("fastembed unavailable (%s); falling back to tfidf", e)
            return TfidfEmbedder(), True
    return TfidfEmbedder(), False
