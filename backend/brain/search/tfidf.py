"""Offline fallback: hashed TF-IDF (unigrams + bigrams) in pure numpy."""
from __future__ import annotations

import math
import re
import zlib
from collections import Counter

import numpy as np

from .embeddings import EmbeddingProvider, l2norm

TOKEN = re.compile(r"[^\W_]+", re.UNICODE)


def tokens(text: str) -> list[str]:
    # Normalize Turkish dotted/dotless I before lowercasing so 'İstanbul' doesn't split on U+0307
    norm = text.replace("İ", "i").replace("I", "ı").lower().replace("\u0307", "")
    return TOKEN.findall(norm)


class TfidfEmbedder(EmbeddingProvider):
    name = "tfidf"
    dim = 2048

    def __init__(self) -> None:
        self.df: Counter = Counter()
        self.n_docs = 0

    @staticmethod
    def _feats(text: str) -> list[str]:
        t = tokens(text)
        return t + [a + " " + b for a, b in zip(t, t[1:])]

    def fit(self, corpus: list[str]) -> None:
        self.df = Counter()
        for doc in corpus:
            self.df.update(set(self._feats(doc)))
        self.n_docs = len(corpus)

    def _vec(self, text: str) -> np.ndarray:
        v = np.zeros(self.dim, dtype=np.float32)
        for f, c in Counter(self._feats(text)).items():
            idf = math.log((1 + self.n_docs) / (1 + self.df.get(f, 0))) + 1
            h = zlib.crc32(f.encode())
            v[h % self.dim] += (1 if h & 0x80000000 else -1) * (1 + math.log(c)) * idf
        return v

    def embed_documents(self, texts: list[str]) -> np.ndarray:
        if not texts:
            return np.zeros((0, self.dim), dtype=np.float32)
        return l2norm(np.stack([self._vec(t) for t in texts]))

    def embed_query(self, text: str) -> np.ndarray:
        return l2norm(self._vec(text))
