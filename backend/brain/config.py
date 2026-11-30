"""Runtime configuration. Everything is derived from this file's location unless overridden by env."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

VERSION = "1.1.0"
_BACKEND_DIR = Path(__file__).resolve().parent.parent


def _root() -> Path:
    return Path(os.environ.get("BRAIN_ROOT", _BACKEND_DIR.parent)).resolve()


@dataclass
class Settings:
    root: Path = field(default_factory=_root)
    vault: Path | None = None
    host: str = "127.0.0.1"
    port: int = int(os.environ.get("BRAIN_PORT", "8765"))
    embedder: str = os.environ.get("BRAIN_EMBEDDER", "fastembed:BAAI/bge-small-en-v1.5")
    model_cache: Path | None = None
    llm: str = os.environ.get("BRAIN_LLM", "null")
    frontend_dist: Path | None = None
    watch: bool = True
    index_in_background: bool = True

    def __post_init__(self) -> None:
        self.root = Path(self.root).resolve()
        self.vault = Path(self.vault or os.environ.get("BRAIN_VAULT") or self.root / "vault").resolve()
        self.model_cache = Path(self.model_cache or os.environ.get("BRAIN_MODEL_CACHE") or self.root / ".models")
        self.frontend_dist = Path(self.frontend_dist or os.environ.get("BRAIN_FRONTEND") or self.root / "frontend" / "dist")
        self.vault.mkdir(parents=True, exist_ok=True)
        (self.vault / ".brain").mkdir(exist_ok=True)

    @property
    def data_dir(self) -> Path:
        return self.vault / ".brain"
