"""LLM provider adapter (CONTRACT §10). Dormant until configured; used by future background agents."""
from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import AsyncIterator


@dataclass
class Message:
    role: str  # "user" | "assistant"
    content: str


@dataclass
class Completion:
    text: str
    model: str = ""
    usage: dict = field(default_factory=dict)


class LLMProvider(ABC):
    name: str = "base"

    @abstractmethod
    def is_configured(self) -> bool: ...

    @abstractmethod
    async def complete(self, messages: list[Message], *, system: str | None = None,
                       max_tokens: int = 1024, temperature: float = 0.3) -> Completion: ...

    async def stream(self, messages: list[Message], **kw) -> AsyncIterator[str]:
        """Default: non-streaming fallback. Providers may override with true streaming."""
        yield (await self.complete(messages, **kw)).text


class LLMNotConfigured(RuntimeError):
    pass
