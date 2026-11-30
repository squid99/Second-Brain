"""In-memory link graph: resolution, ghosts, backlinks, unlinked mentions, tags, tree. Not thread-safe by
itself; VaultService guards it with its lock."""
from __future__ import annotations

import re

from .vault import LINK_RE, ParsedNote, mask_code, snippet_around


class LinkIndex:
    def __init__(self) -> None:
        self.notes: dict[str, ParsedNote] = {}
        self._maps: tuple[dict, dict, dict, dict] | None = None

    # ---------- mutation ----------
    def upsert(self, note: ParsedNote) -> None:
        self.notes[note.id] = note
        self._maps = None

    def remove(self, note_id: str) -> ParsedNote | None:
        self._maps = None
        return self.notes.pop(note_id, None)

    def get(self, note_id: str) -> ParsedNote | None:
        return self.notes.get(note_id)

    # ---------- resolution ----------
    def _build(self):
        if self._maps is None:
            by_id, by_stem, by_title, by_alias = {}, {}, {}, {}
            for n in self.notes.values():
                by_id.setdefault(n.id.lower(), []).append(n.id)
                by_stem.setdefault(n.stem.lower(), []).append(n.id)
                by_title.setdefault(n.title.lower(), []).append(n.id)
                for a in n.aliases:
                    by_alias.setdefault(a.lower(), []).append(n.id)
            self._maps = (by_id, by_stem, by_title, by_alias)
        return self._maps

    def resolve(self, target: str) -> str | None:
        t = target.strip().replace("\\", "/")
        if t.lower().endswith(".md"):
            t = t[:-3]
        t = t.lower()
        for m in self._build():
            ids = m.get(t)
            if ids:
                return min(ids, key=lambda i: (len(i), i))
        return None

    def target_id(self, target: str) -> str:
        return self.resolve(target) or f"ghost:{target.strip()}"

    def out_links(self, note: ParsedNote) -> list[dict]:
        seen: dict[str, dict] = {}
        for t in note.links:
            tid = self.target_id(t)
            if tid == note.id:
                continue
            by = note.link_by(t)
            if tid in seen:
                if by == "ai":
                    seen[tid]["by"] = "ai"
            else:
                seen[tid] = {"target": t, "target_id": tid, "by": by}
        return list(seen.values())

    # ---------- graph ----------
    def edges(self) -> dict[tuple[str, str], str]:
        out: dict[tuple[str, str], str] = {}
        for n in self.notes.values():
            for l in self.out_links(n):
                out[(n.id, l["target_id"])] = l["by"]
        return out

    def graph_state(self) -> tuple[dict[str, dict], dict[tuple[str, str], str]]:
        edges = self.edges()
        deg: dict[str, int] = {}
        for s, t in edges:
            deg[s] = deg.get(s, 0) + 1
            deg[t] = deg.get(t, 0) + 1
        nodes: dict[str, dict] = {}
        for n in self.notes.values():
            nodes[n.id] = {"id": n.id, "title": n.title, "tags": n.tags, "folder": n.folder, "author": n.author,
                           "last_editor": n.last_editor, "agent": n.agent, "ghost": False,
                           "degree": deg.get(n.id, 0), "updated": n.updated}
        for (_, t) in edges:
            if t.startswith("ghost:") and t not in nodes:
                nodes[t] = {"id": t, "title": t[6:], "tags": [], "folder": "", "author": "human",
                            "last_editor": "human", "agent": None, "ghost": True,
                            "degree": deg.get(t, 0), "updated": None}
        return nodes, edges

    @staticmethod
    def to_graph(nodes: dict, edges: dict) -> dict:
        return {"nodes": list(nodes.values()),
                "links": [{"source": s, "target": t, "by": b} for (s, t), b in edges.items()]}

    def graph(self) -> dict:
        return self.to_graph(*self.graph_state())

    @staticmethod
    def delta(before, after) -> dict:
        (bn, be), (an, ae) = before, after
        return {
            "nodes_upsert": [n for i, n in an.items() if bn.get(i) != n],
            "nodes_remove": [i for i in bn if i not in an],
            "links_add": [{"source": s, "target": t, "by": b} for (s, t), b in ae.items() if be.get((s, t)) != b],
            "links_remove": [{"source": s, "target": t} for (s, t) in be if (s, t) not in ae],
        }

    def neighborhood(self, note_id: str, depth: int = 1) -> dict:
        nodes, edges = self.graph_state()
        keep, frontier = {note_id}, {note_id}
        for _ in range(max(1, min(depth, 3))):
            nxt = set()
            for s, t in edges:
                if s in frontier and t not in keep:
                    nxt.add(t)
                if t in frontier and s not in keep:
                    nxt.add(s)
            keep |= nxt
            frontier = nxt
        return self.to_graph({i: n for i, n in nodes.items() if i in keep},
                             {e: b for e, b in edges.items() if e[0] in keep and e[1] in keep})

    # ---------- backlinks ----------
    def backlinks(self, note_id: str) -> list[dict]:
        out = []
        for n in self.notes.values():
            if n.id == note_id:
                continue
            masked = mask_code(n.body)
            for m in LINK_RE.finditer(masked):
                if self.resolve(m.group(1)) == note_id:
                    out.append({"id": n.id, "title": n.title, "context": snippet_around(n.body, m.start(), m.end())})
                    break
        return sorted(out, key=lambda r: r["title"].lower())

    def unlinked(self, note_id: str) -> list[dict]:
        target = self.notes.get(note_id)
        if not target:
            return []
        terms = sorted({t for t in [target.title, target.stem, *target.aliases] if len(t) >= 3}, key=len, reverse=True)
        if not terms:
            return []
        rx = re.compile(r"(?<![\w])(" + "|".join(re.escape(t) for t in terms) + r")(?![\w])", re.I)
        linked = {r["id"] for r in self.backlinks(note_id)}
        out = []
        for n in self.notes.values():
            if n.id == note_id or n.id in linked:
                continue
            masked = LINK_RE.sub(lambda m: " " * len(m.group(0)), mask_code(n.body))
            m = rx.search(masked)
            if m:
                out.append({"id": n.id, "title": n.title, "context": snippet_around(n.body, m.start(), m.end())})
        return sorted(out, key=lambda r: r["title"].lower())

    # ---------- tags & tree ----------
    def tags(self) -> list[dict]:
        counts: dict[str, int] = {}
        for n in self.notes.values():
            implied = set()
            for t in n.tags:
                parts = t.split("/")
                implied |= {"/".join(parts[:i]) for i in range(1, len(parts) + 1)}
            for t in implied:
                counts[t] = counts.get(t, 0) + 1
        return [{"tag": t, "count": c} for t, c in sorted(counts.items())]

    def tree(self, folders: list[str]) -> dict:
        root = {"name": "", "path": "", "type": "folder", "children": []}
        index = {"": root}

        def folder(path: str) -> dict:
            if path in index:
                return index[path]
            parent, _, name = path.rpartition("/")
            node = {"name": name, "path": path, "type": "folder", "children": []}
            folder(parent)["children"].append(node)
            index[path] = node
            return node

        for f in folders:
            folder(f)
        for n in self.notes.values():
            folder(n.folder)["children"].append({"name": n.title, "path": n.path, "type": "note", "id": n.id})

        def sort(node):
            node["children"].sort(key=lambda c: (c["type"] != "folder", c["name"].lower()))
            for c in node["children"]:
                if c["type"] == "folder":
                    sort(c)
        sort(root)
        return root

    # ---------- graph insights (PageRank, Bridges, Clusters, Orphans) ----------
    def insights(self) -> dict:
        nodes, edges = self.graph_state()
        real_ids = [nid for nid, nd in nodes.items() if not nd.get("ghost")]
        n_count = len(real_ids)
        if n_count == 0:
            return {"pagerank": [], "bridges": [], "clusters": 0, "orphans": []}

        out_adj: dict[str, list[str]] = {nid: [] for nid in real_ids}
        undir_adj: dict[str, set[str]] = {nid: set() for nid in real_ids}
        for s, t in edges:
            if s in out_adj and t in out_adj:
                out_adj[s].append(t)
                undir_adj[s].add(t)
                undir_adj[t].add(s)

        # 1. Iterative PageRank (18 iterations, damping=0.85)
        pr: dict[str, float] = {nid: 1.0 / n_count for nid in real_ids}
        damping = 0.85
        for _ in range(18):
            nxt: dict[str, float] = {nid: (1.0 - damping) / n_count for nid in real_ids}
            sink_mass = sum(pr[nid] for nid in real_ids if not out_adj[nid])
            for nid in real_ids:
                nxt[nid] += damping * (sink_mass / n_count)
            for s in real_ids:
                targets = out_adj[s]
                if targets:
                    share = damping * pr[s] / len(targets)
                    for t in targets:
                        nxt[t] += share
            pr = nxt

        max_pr = max(pr.values(), default=1.0) or 1.0
        top_pr = sorted(
            (
                {
                    "id": nid,
                    "title": nodes[nid]["title"],
                    "score": round(pr[nid] / max_pr, 3),
                    "degree": nodes[nid]["degree"],
                }
                for nid in real_ids
            ),
            key=lambda x: (-x["score"], -x["degree"]),
        )[:6]

        # 2. Connected components (clusters)
        visited: set[str] = set()
        clusters = 0
        for nid in real_ids:
            if nid not in visited:
                clusters += 1
                stack = [nid]
                visited.add(nid)
                while stack:
                    cur = stack.pop()
                    for nb in undir_adj[cur]:
                        if nb not in visited:
                            visited.add(nb)
                            stack.append(nb)

        # 3. Cross-folder / cross-cluster Bridge Notes (notes linking across 2+ distinct top folders or high betweenness)
        bridges = []
        for nid in real_ids:
            my_top = (nodes[nid]["folder"] or "root").split("/")[0]
            touched_folders = {my_top}
            for nb in undir_adj[nid]:
                nb_top = (nodes[nb]["folder"] or "root").split("/")[0]
                touched_folders.add(nb_top)
            if len(touched_folders) >= 2 and len(undir_adj[nid]) >= 2:
                bridges.append(
                    {
                        "id": nid,
                        "title": nodes[nid]["title"],
                        "folders": sorted(touched_folders),
                        "degree": len(undir_adj[nid]),
                    }
                )
        bridges.sort(key=lambda x: (-len(x["folders"]), -x["degree"]))

        orphans = [{"id": nid, "title": nodes[nid]["title"]} for nid in real_ids if nodes[nid]["degree"] == 0]
        return {
            "pagerank": top_pr,
            "bridges": bridges[:6],
            "clusters": clusters,
            "orphans": orphans,
        }
