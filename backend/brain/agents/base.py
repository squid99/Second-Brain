"""Skeleton for autonomous background agents. An agent gets an LLMProvider and the VaultService and acts with
actor ai:<name>, source "agent" — so its work shows up live in the UI exactly like MCP activity.

Example (future):
    class Gardener(BackgroundAgent):
        name = "gardener"
        async def step(self):
            orphans = [n for n in self.vault.list() if not self.vault.index.backlinks(n["id"])]
            ...ask self.llm for links, then self.vault.add_link(self.ctx(), ...)
"""
from __future__ import annotations

import asyncio
import logging

from ..events import Actor, Ctx
from ..llm.base import LLMProvider
from ..service import VaultService

log = logging.getLogger("brain.agents")


class BackgroundAgent:
    name = "agent"
    interval_s = 300.0

    def __init__(self, llm: LLMProvider, vault: VaultService) -> None:
        self.llm, self.vault = llm, vault
        self._task: asyncio.Task | None = None

    def ctx(self) -> Ctx:
        return Ctx.make(Actor("ai", self.name), source="agent")

    def think(self, text: str, related: list[str] | None = None) -> None:
        self.vault.bus.publish("agent.thought", self.ctx(), {"text": text, "related": related or []})

    async def step(self) -> None:  # override
        raise NotImplementedError

    async def _loop(self) -> None:
        while True:
            try:
                await self.step()
            except Exception:  # noqa: BLE001
                log.exception("agent %s step failed", self.name)
            await asyncio.sleep(self.interval_s)

    def start(self) -> None:
        if self.llm.is_configured() and self.llm.name != "null":
            self._task = asyncio.get_running_loop().create_task(self._loop())

    def stop(self) -> None:
        if self._task:
            self._task.cancel()
