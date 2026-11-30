"""Concrete LLM providers + registry. Select with BRAIN_LLM=null|anthropic|ollama."""
from __future__ import annotations

import os

import httpx

from .base import Completion, LLMNotConfigured, LLMProvider, Message


class NullProvider(LLMProvider):
    name = "null"

    def is_configured(self) -> bool:
        return True

    async def complete(self, messages, *, system=None, max_tokens=1024, temperature=0.3) -> Completion:
        raise LLMNotConfigured("No LLM configured. Set BRAIN_LLM=anthropic (ANTHROPIC_API_KEY) or BRAIN_LLM=ollama.")


class AnthropicProvider(LLMProvider):
    name = "anthropic"

    def __init__(self) -> None:
        self.key = os.environ.get("ANTHROPIC_API_KEY", "")
        self.model = os.environ.get("ANTHROPIC_MODEL", "claude-sonnet-4-5")

    def is_configured(self) -> bool:
        return bool(self.key)

    async def complete(self, messages: list[Message], *, system=None, max_tokens=1024, temperature=0.3) -> Completion:
        if not self.key:
            raise LLMNotConfigured("ANTHROPIC_API_KEY not set")
        body = {"model": self.model, "max_tokens": max_tokens, "temperature": temperature,
                "messages": [{"role": m.role, "content": m.content} for m in messages]}
        if system:
            body["system"] = system
        async with httpx.AsyncClient(timeout=120) as c:
            r = await c.post("https://api.anthropic.com/v1/messages", json=body,
                             headers={"x-api-key": self.key, "anthropic-version": "2023-06-01"})
            r.raise_for_status()
            d = r.json()
        text = "".join(b.get("text", "") for b in d.get("content", []) if b.get("type") == "text")
        return Completion(text, d.get("model", self.model), d.get("usage", {}))


class OllamaProvider(LLMProvider):
    name = "ollama"

    def __init__(self) -> None:
        self.url = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434").rstrip("/")
        self.model = os.environ.get("OLLAMA_MODEL", "llama3.1")

    def is_configured(self) -> bool:
        return bool(self.model)

    async def complete(self, messages: list[Message], *, system=None, max_tokens=1024, temperature=0.3) -> Completion:
        msgs = ([{"role": "system", "content": system}] if system else []) + \
               [{"role": m.role, "content": m.content} for m in messages]
        async with httpx.AsyncClient(timeout=300) as c:
            r = await c.post(f"{self.url}/api/chat", json={"model": self.model, "messages": msgs, "stream": False,
                                                           "options": {"temperature": temperature, "num_predict": max_tokens}})
            r.raise_for_status()
            d = r.json()
        return Completion(d.get("message", {}).get("content", ""), self.model, {})


PROVIDERS: dict[str, type[LLMProvider]] = {"null": NullProvider, "anthropic": AnthropicProvider, "ollama": OllamaProvider}


def get_provider(name: str) -> LLMProvider:
    return PROVIDERS.get(name, NullProvider)()


def providers_info(active: str) -> dict:
    return {"active": active if active in PROVIDERS else "null",
            "available": [{"name": n, "configured": cls().is_configured()} for n, cls in PROVIDERS.items()]}
