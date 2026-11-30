"""Autonomous Gardener Agent: scans the vault for orphan notes, high-confidence semantic neighbors that aren't linked yet,
and ghost links that can be synthesized into context-rich concept notes (using the configured LLM or backlink context synthesis).
Emits live events as actor `ai:gardener`, source `agent`."""
from __future__ import annotations

import re
from typing import Any

from ..llm.base import Message
from .base import BackgroundAgent


class GardenerAgent(BackgroundAgent):
    name = "gardener"
    interval_s = 600.0

    def _gather_ghost_mentions(self, ghost_title: str) -> list[dict[str, str]]:
        """Find every note in the vault that links to `[[ghost_title]]` and extract the surrounding paragraph/sentence."""
        mentions: list[dict[str, str]] = []
        pattern = re.compile(rf"\[\[\s*{re.escape(ghost_title)}(?:[|#][^\[\]]*)?\]\]", re.IGNORECASE)
        with self.vault.lock:
            all_notes = list(self.vault.index.notes.values())
        for n in all_notes:
            for line in n.body.splitlines():
                if pattern.search(line):
                    clean = line.strip()
                    mentions.append({"id": n.id, "title": n.title, "context": clean[:240]})
                    break
        return mentions

    async def _synthesize_ghost_body(self, ghost_title: str, mentions: list[dict[str, str]]) -> str:
        """Synthesize a rich Markdown body for a ghost note from its referring notes (via LLM if configured, else structured synthesis)."""
        if self.llm and self.llm.name != "null" and self.llm.is_configured():
            try:
                ctx_lines = "\n".join(f"- From [[{m['title']}]]: {m['context']}" for m in mentions)
                prompt = (
                    f"Write a concise, atomic Obsidian markdown note titled '{ghost_title}'.\n"
                    f"It is currently referenced by these notes in the vault:\n{ctx_lines}\n\n"
                    f"Include:\n1. A clear `# {ghost_title}` heading and 1-paragraph core definition.\n"
                    f"2. Key principles or mechanisms as bullet points.\n"
                    f"3. A `## Related` section linking back to the referring notes with `[[Wikilinks]]`."
                )
                comp = await self.llm.complete(
                    [Message("user", prompt)],
                    system="You are the Autonomous Gardener Agent for a local Second Brain knowledge graph. Write crisp, insightful markdown with [[Wikilinks]].",
                    max_tokens=600,
                    temperature=0.3,
                )
                if comp.text and comp.text.strip():
                    return comp.text.strip() + "\n"
            except Exception:
                pass

        # Deterministic context-aware synthesis from referring notes + semantic neighbors
        hits = self.vault.store.search(ghost_title, "hybrid", limit=3)
        lines = [
            f"# {ghost_title}",
            "",
            f"Concept node synthesized by **Gardener Agent** from {len(mentions)} incoming ghost reference(s) in the vault.",
            "",
        ]
        if mentions:
            lines.append("## Context Across the Vault")
            for m in mentions:
                lines.append(f"- Referenced in [[{m['title']}]]:")
                lines.append(f"  > {m['context']}")
            lines.append("")

        related_titles: list[str] = [m["title"] for m in mentions]
        for h in hits:
            if h["title"] not in related_titles and h["title"].lower() != ghost_title.lower():
                related_titles.append(h["title"])

        if related_titles:
            lines.append("## Related")
            for rt in related_titles[:5]:
                lines.append(f"- [[{rt}]]")
            lines.append("")
        return "\n".join(lines)

    async def run_pass_async(
        self, *, create_ghosts: bool = False, min_similarity: float = 0.62, max_links: int = 4
    ) -> dict[str, Any]:
        c = self.ctx()
        notes = self.vault.list()
        with self.vault.lock:
            graph = self.vault.index.graph()

        orphans = [n["id"] for n in graph["nodes"] if not n.get("ghost") and n.get("degree", 0) == 0]
        ghosts = [n["id"].removeprefix("ghost:") for n in graph["nodes"] if n.get("ghost")]

        existing_edges: set[tuple[str, str]] = set()
        for l in graph["links"]:
            s, t = str(l["source"]), str(l["target"])
            existing_edges.add((s, t))
            existing_edges.add((t, s))

        candidates: list[tuple[float, str, str, str, str]] = []
        for n in notes:
            nid = n["id"]
            ntitle = n["title"]
            hits = self.vault.store.similar(nid, limit=5)
            for h in hits:
                tid = h["id"]
                ttitle = h["title"]
                score = float(h["score"])
                if score >= min_similarity and (nid, tid) not in existing_edges:
                    pair = tuple(sorted((nid, tid)))
                    candidates.append(
                        (
                            score,
                            pair[0],
                            pair[1],
                            ntitle if pair[0] == nid else ttitle,
                            ttitle if pair[0] == nid else ntitle,
                        )
                    )

        best_by_pair: dict[tuple[str, str], tuple[float, str, str, str, str]] = {}
        for item in candidates:
            key = (item[1], item[2])
            if key not in best_by_pair or item[0] > best_by_pair[key][0]:
                best_by_pair[key] = item

        ranked = sorted(best_by_pair.values(), key=lambda x: x[0], reverse=True)[:max_links]

        linked: list[dict[str, Any]] = []
        touched_ids: list[str] = []

        for score, src_id, tgt_id, src_title, tgt_title in ranked:
            ctx_line = f"Connected by Gardener Agent (semantic similarity {score:.2f} with [[{tgt_title}]])."
            self.vault.add_link(c, src_id, tgt_title, ctx_line)
            linked.append(
                {
                    "source": src_id,
                    "target": tgt_id,
                    "source_title": src_title,
                    "target_title": tgt_title,
                    "score": round(score, 3),
                }
            )
            if src_id not in touched_ids:
                touched_ids.append(src_id)
            if tgt_id not in touched_ids:
                touched_ids.append(tgt_id)

        created_stubs: list[str] = []
        if create_ghosts and ghosts:
            for gtitle in ghosts[:2]:
                try:
                    mentions = self._gather_ghost_mentions(gtitle)
                    body = await self._synthesize_ghost_body(gtitle, mentions)
                    stub = self.vault.create(
                        c,
                        title=gtitle,
                        folder="Concepts",
                        body=body,
                        tags=["concept/synthesized", "gardener"],
                    )
                    created_stubs.append(stub["id"])
                    touched_ids.append(stub["id"])
                except Exception:
                    pass

        summary_parts = [f"Scanned {len(notes)} notes ({len(orphans)} orphans, {len(ghosts)} ghosts)."]
        if linked:
            pairs_str = ", ".join(
                f"[[{x['source_title']}]] → [[{x['target_title']}]] ({int(x['score']*100)}%)" for x in linked
            )
            summary_parts.append(f"Wove {len(linked)} semantic link(s): {pairs_str}.")
        else:
            summary_parts.append("All high-similarity semantic neighbors are already linked.")
        if created_stubs:
            summary_parts.append(
                f"Synthesized {len(created_stubs)} ghost concept note(s): {', '.join(f'[[{s}]]' for s in created_stubs)}."
            )

        thought_text = " ".join(summary_parts)
        self.vault.bus.publish(
            "agent.thought",
            c,
            {"text": thought_text, "related": touched_ids[:8] or [n["id"] for n in notes[:2]]},
        )

        return {
            "ok": True,
            "scanned": len(notes),
            "orphans": orphans,
            "ghosts": ghosts,
            "linked": linked,
            "created_stubs": created_stubs,
            "summary": thought_text,
        }
