"""second-brain MCP server.

A thin stdio MCP proxy (official `mcp` SDK, FastMCP) in front of the Second Brain
backend REST API (see docs/CONTRACT.md sections 6 and 9).

The markdown vault behind this server is the AI's persistent long-term memory,
and a human watches every read/write live in a graph UI.

IMPORTANT: stdio transport -> NEVER print to stdout. All logging goes to stderr.

Env:
  BRAIN_API         backend base URL (default http://127.0.0.1:8765)
  BRAIN_AGENT_NAME  agent name used in X-Actor  ai:<name> (default "claude")
  BRAIN_ROOT        project root, used to auto-spawn the backend
                    (default: parent directory of this file's folder)
"""

from __future__ import annotations

import asyncio
import contextvars
import functools
import logging
import os
import re
import subprocess
import sys
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import Any, AsyncIterator, Literal, Optional
from urllib.parse import quote, urlparse

import httpx
from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError

# --------------------------------------------------------------------------- config

logging.basicConfig(
    stream=sys.stderr,
    level=os.environ.get("BRAIN_MCP_LOG", "INFO").upper(),
    format="%(asctime)s [second-brain-mcp] %(levelname)s %(message)s",
)
log = logging.getLogger("second-brain-mcp")

BRAIN_API = os.environ.get("BRAIN_API", "http://127.0.0.1:8765").rstrip("/")
API = BRAIN_API + "/api"
AGENT = (os.environ.get("BRAIN_AGENT_NAME") or "claude").strip() or "claude"
ROOT = Path(os.environ.get("BRAIN_ROOT") or Path(__file__).resolve().parent.parent)
SESSION_ID = f"{AGENT}-{uuid.uuid4().hex[:12]}"
HEALTH_TIMEOUT_S = 20.0

_cid: contextvars.ContextVar[str | None] = contextvars.ContextVar("cid", default=None)


class BrainError(Exception):
    """Friendly, LLM-readable error."""


# --------------------------------------------------------------------------- HTTP layer


class Brain:
    def __init__(self) -> None:
        self._client: httpx.AsyncClient | None = None
        self._local_client: httpx.AsyncClient | None = None
        self._local_lifespan: Any = None
        self._ready = False
        self._offline_mode = False
        self._last_health_check = 0.0
        self._spawned = False
        self._session_started = False
        self._lock = asyncio.Lock()

    @property
    def client(self) -> httpx.AsyncClient:
        if self._offline_mode and self._local_client is not None:
            return self._local_client
        if self._client is None:
            self._client = httpx.AsyncClient(base_url=API, timeout=30.0)
        return self._client

    def headers(self) -> dict[str, str]:
        h = {"X-Actor": f"ai:{AGENT}", "X-Session-Id": SESSION_ID}
        cid = _cid.get()
        if cid:
            h["X-Correlation-Id"] = cid
        tok_path = ROOT / "vault" / ".brain" / "secret.token"
        tok = os.environ.get("BRAIN_TOKEN", "").strip()
        if not tok and tok_path.exists():
            try:
                tok = tok_path.read_text(encoding="utf-8").strip()
            except OSError:
                pass
        if tok:
            h["Authorization"] = f"Bearer {tok}"
        return h

    # ---- backend lifecycle -------------------------------------------------

    async def _healthy(self) -> bool:
        try:
            if self._client is None:
                self._client = httpx.AsyncClient(base_url=API, timeout=30.0)
            r = await self._client.get("/health", timeout=0.6)
            return r.status_code == 200
        except httpx.HTTPError:
            return False

    async def _ensure_local_client(self) -> None:
        if self._local_client is not None:
            return
        backend_dir = str(ROOT / "backend")
        if backend_dir not in sys.path:
            sys.path.insert(0, backend_dir)
        from brain.api import create_app  # noqa: PLC0415
        from brain.config import Settings  # noqa: PLC0415

        # Use lightweight TF-IDF + SQLite FTS5 in direct-vault mode so no port is opened,
        # writes return immediately (<50ms), and indexing runs debounced in the background.
        s = Settings(
            root=ROOT,
            vault=Path(os.environ.get("BRAIN_VAULT", str(ROOT / "vault"))),
            embedder=os.environ.get("BRAIN_OFFLINE_EMBEDDER", "tfidf"),
            watch=False,
            index_in_background=True,
        )
        local_app = create_app(s)
        cm = local_app.router.lifespan_context(local_app)
        await cm.__aenter__()
        self._local_lifespan = cm
        self._local_client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=local_app),
            base_url="http://127.0.0.1:8765/api",
            timeout=30.0,
        )
        log.info("Second Brain server is closed — using zero-port direct-vault mode on %s", s.vault)

    def _spawn_backend(self) -> None:
        host = (urlparse(BRAIN_API).hostname or "").lower()
        if host not in ("127.0.0.1", "localhost", "::1"):
            raise BrainError(f"Backend at {BRAIN_API} is unreachable (remote host; not auto-spawning).")
        if os.name == "nt":
            py = ROOT / ".venv" / "Scripts" / "python.exe"
        else:
            py = ROOT / ".venv" / "bin" / "python"
        backend_dir = ROOT / "backend"
        if not py.exists() or not backend_dir.exists():
            raise BrainError(
                f"Backend at {BRAIN_API} is unreachable and cannot be auto-started "
                f"(missing {py} or {backend_dir}). Ask the human to run start.ps1."
            )
        log_dir = ROOT / "vault" / ".brain"
        log_dir.mkdir(parents=True, exist_ok=True)
        logf = open(log_dir / "backend.log", "ab")
        env = os.environ.copy()
        env.setdefault("BRAIN_ROOT", str(ROOT))
        port = urlparse(BRAIN_API).port
        if port:
            env.setdefault("BRAIN_PORT", str(port))
        kwargs: dict[str, Any] = dict(
            cwd=str(backend_dir), stdin=subprocess.DEVNULL, stdout=logf, stderr=subprocess.STDOUT, env=env,
            close_fds=True,
        )
        if os.name == "nt":
            kwargs["creationflags"] = (
                getattr(subprocess, "DETACHED_PROCESS", 0x8)
                | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x200)
                | getattr(subprocess, "CREATE_NO_WINDOW", 0x8000000)
            )
        else:
            kwargs["start_new_session"] = True
        log.info("backend unreachable; spawning %s -m brain (cwd=%s)", py, backend_dir)
        subprocess.Popen([str(py), "-m", "brain"], **kwargs)
        logf.close()

    async def ensure_ready(self) -> None:
        # Periodically check if the desktop app / server was opened so we seamlessly upgrade to live HTTP animations
        now = time.monotonic()
        if self._ready and self._offline_mode and (now - self._last_health_check) > 5.0:
            self._last_health_check = now
            if await self._healthy():
                self._offline_mode = False
                log.info("Second Brain server detected on %s — switched to live mode", BRAIN_API)
            return
        if self._ready:
            return
        async with self._lock:
            if self._ready:
                return
            self._last_health_check = time.monotonic()
            if await self._healthy():
                self._offline_mode = False
            elif os.environ.get("BRAIN_AUTOSPAWN") == "1":
                self._spawned = True
                self._spawn_backend()
                deadline = time.monotonic() + HEALTH_TIMEOUT_S
                while time.monotonic() < deadline:
                    await asyncio.sleep(0.5)
                    if await self._healthy():
                        break
                else:
                    raise BrainError(
                        f"Started the backend but /health did not answer within {HEALTH_TIMEOUT_S:.0f}s. "
                        f"Check {ROOT / 'vault' / '.brain' / 'backend.log'}."
                    )
                self._offline_mode = False
            else:
                # Default: Zero-port direct-vault mode (writes notes & activity.jsonl directly without booting port 8765)
                await self._ensure_local_client()
                self._offline_mode = True
            self._ready = True
            if not self._session_started:
                self._session_started = True
                try:
                    await self.client.post(
                        "/telemetry",
                        json={"type": "agent.session", "payload": {"state": "start", "agent": AGENT}},
                        headers=self.headers(),
                    )
                except httpx.HTTPError as e:  # non-fatal
                    log.warning("agent.session start failed: %s", e)

    async def end_session(self) -> None:
        if not self._session_started:
            return
        try:
            await self.client.post(
                "/telemetry",
                json={"type": "agent.session", "payload": {"state": "end", "agent": AGENT}},
                headers={"X-Actor": f"ai:{AGENT}", "X-Session-Id": SESSION_ID},
                timeout=2.0,
            )
        except Exception as e:  # noqa: BLE001
            log.debug("agent.session end failed: %s", e)
        finally:
            if self._client is not None:
                await self._client.aclose()
                self._client = None
            if self._local_client is not None:
                await self._local_client.aclose()
                self._local_client = None
            if self._local_lifespan is not None:
                try:
                    await self._local_lifespan.__aexit__(None, None, None)
                except Exception:
                    pass
                self._local_lifespan = None

    # ---- requests ------------------------------------------------------------

    async def request(self, method: str, path: str, *, params: dict | None = None,
                      json: Any = None, what: str = "") -> Any:
        await self.ensure_ready()
        if params:
            params = {k: v for k, v in params.items() if v is not None}
        try:
            r = await asyncio.wait_for(
                self.client.request(method, path, params=params, json=json, headers=self.headers()),
                timeout=20.0,
            )
        except asyncio.TimeoutError:
            raise BrainError(f"Second Brain request timed out after 20s ({method} {path}).")
        except httpx.ConnectError:
            # Server was closed mid-session: seamlessly fall back to zero-port direct-vault mode!
            await self._ensure_local_client()
            self._offline_mode = True
            r = await asyncio.wait_for(
                self.client.request(method, path, params=params, json=json, headers=self.headers()),
                timeout=20.0,
            )
        except httpx.HTTPError as e:
            raise BrainError(f"HTTP error talking to the backend: {e}")
        if r.status_code >= 400:
            raise _http_error(r, what)
        if not r.content:
            return None
        return r.json()

    async def get(self, path: str, **kw: Any) -> Any:
        return await self.request("GET", path, **kw)

    async def post(self, path: str, **kw: Any) -> Any:
        return await self.request("POST", path, **kw)

    async def resolve(self, note: str) -> str:
        """Turn a title / alias / id into a note id. Falls back to treating input as an id."""
        raw = (note or "").strip()
        if raw.startswith("[[") and raw.endswith("]]"):
            raw = raw[2:-2].split("|", 1)[0].split("#", 1)[0].strip()
        raw = raw.replace("\\", "/")
        if raw.lower().endswith(".md"):
            raw = raw[:-3]
        if not raw:
            raise BrainError("Empty note reference. Pass a note title or id.")
        try:
            data = await self.get("/resolve", params={"title": raw})
            if isinstance(data, dict) and data.get("id"):
                return data["id"]
        except BrainError as e:
            log.debug("resolve failed for %r: %s", raw, e)
        return raw


def _http_error(r: httpx.Response, what: str) -> BrainError:
    try:
        data = r.json()
    except ValueError:
        data = {"detail": r.text[:300]}
    detail = data.get("detail") if isinstance(data, dict) else data
    if isinstance(detail, list):  # FastAPI validation errors
        detail = "; ".join(str(d.get("msg", d)) if isinstance(d, dict) else str(d) for d in detail)
    prefix = f"{what}: " if what else ""
    if r.status_code == 404:
        return BrainError(f"{prefix}not found ({detail}). Use search_notes or list_notes to find the right note.")
    if r.status_code == 409:
        cur = data.get("current") if isinstance(data, dict) else None
        if cur:
            return BrainError(
                f"{prefix}conflict — the note '{cur.get('title')}' (id `{cur.get('id')}`) was changed by someone "
                f"else (probably the human editing it right now). Re-read it with read_note and apply your change "
                f"on top of the current version."
            )
        return BrainError(
            f"{prefix}conflict ({detail}). A note with that title/id most likely already exists — "
            f"read it with read_note and update_note it instead of creating a duplicate, or pick a different title."
        )
    if r.status_code == 400:
        return BrainError(f"{prefix}rejected by the backend: {detail}")
    return BrainError(f"{prefix}backend error {r.status_code}: {detail}")


brain = Brain()


def enc(note_id: str) -> str:
    return quote(note_id, safe="/")


# --------------------------------------------------------------------------- formatting helpers


def _short_ts(ts: str | None) -> str:
    if not ts:
        return "?"
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        return dt.strftime("%Y-%m-%d %H:%M")
    except ValueError:
        return ts


def _tags(tags: list[str] | None) -> str:
    return " ".join(f"#{t}" for t in (tags or [])) or "—"


def _who(n: dict) -> str:
    author = n.get("author", "?")
    agent = n.get("agent")
    editor = n.get("last_editor", "?")
    s = f"author: {author}"
    if editor:
        s += f" · last editor: {editor}"
    if agent:
        s += f" · agent: {agent}"
    return s


def _summary_line(n: dict) -> str:
    return (f"- **{n.get('title')}** (`{n.get('id')}`) · {_tags(n.get('tags'))} · "
            f"{n.get('author', '?')}→{n.get('last_editor', '?')} · updated {_short_ts(n.get('updated'))} · "
            f"{n.get('word_count', 0)}w")


def _snippet(s: str | None, n: int = 220) -> str:
    s = re.sub(r"\s+", " ", (s or "")).strip()
    return s if len(s) <= n else s[: n - 1] + "…"


def fmt_note(n: dict) -> str:
    out = [f"# {n.get('title')}",
           f"id: `{n.get('id')}` · folder: `{n.get('folder') or '/'}` · tags: {_tags(n.get('tags'))}"]
    if n.get("aliases"):
        out.append("aliases: " + ", ".join(n["aliases"]))
    out.append(f"{_who(n)} · created {_short_ts(n.get('created'))} · updated {_short_ts(n.get('updated'))} · "
               f"{n.get('word_count', 0)} words · hash {n.get('hash', '')}")
    out.append("\n---\n")
    out.append((n.get("body") or "").strip() or "_(empty body)_")
    out.append("\n---\n")
    links = n.get("links") or []
    out.append(f"## Outgoing links ({len(links)})")
    if not links:
        out.append("_none_")
    for l in links:
        tid = l.get("target_id", "")
        if tid.startswith("ghost:"):
            out.append(f"- [[{l.get('target')}]] → ghost (not written yet) · by {l.get('by')}")
        else:
            out.append(f"- [[{l.get('target')}]] → `{tid}` · by {l.get('by')}")
    bls = n.get("backlinks") or []
    out.append(f"\n## Backlinks ({len(bls)})")
    if not bls:
        out.append("_none_")
    for b in bls:
        out.append(f"- **{b.get('title')}** (`{b.get('id')}`): {_snippet(b.get('context'), 160)}")
    return "\n".join(out)


def fmt_hits(hits: list[dict], header: str) -> str:
    if not hits:
        return f"{header}\n\n_No results._"
    out = [header, ""]
    for i, h in enumerate(hits, 1):
        out.append(f"{i}. **{h.get('title')}** (`{h.get('id')}`) — score {float(h.get('score', 0)):.2f} "
                   f"[{h.get('mode', '')}]")
        sn = _snippet(h.get("snippet"))
        if sn:
            out.append(f"   > {sn}")
    return "\n".join(out)


def fmt_change(n: dict, verb: str) -> str:
    links = n.get("links") or []
    ghosts = [l.get("target") for l in links if str(l.get("target_id", "")).startswith("ghost:")]
    s = (f"{verb} **{n.get('title')}** (`{n.get('id')}`) · tags: {_tags(n.get('tags'))} · "
         f"{len(links)} outgoing links · {len(n.get('backlinks') or [])} backlinks · {n.get('word_count', 0)} words")
    if ghosts:
        s += "\nGhost links (targets not written yet): " + ", ".join(f"[[{g}]]" for g in ghosts)
    return s


def _ev_summary(e: dict) -> str:
    t = e.get("type", "")
    p = e.get("payload") or {}
    if t == "note.read":
        return f"read **{p.get('title')}**"
    if t == "note.created":
        return f"created **{p.get('title')}** (`{p.get('id')}`)"
    if t == "note.updated":
        bits = []
        if p.get("added_links"):
            bits.append("+links " + ", ".join(p["added_links"]))
        if p.get("removed_links"):
            bits.append("-links " + ", ".join(p["removed_links"]))
        if p.get("added_tags"):
            bits.append("+tags " + ", ".join(p["added_tags"]))
        return f"updated **{p.get('title')}**" + (f" ({'; '.join(bits)})" if bits else "")
    if t == "note.deleted":
        return f"deleted **{p.get('title')}** (trash `{p.get('trash_id')}`)"
    if t == "note.renamed":
        return f"renamed `{p.get('old_id')}` → `{p.get('new_id')}`"
    if t == "link.created":
        return f"linked **{p.get('source_title')}** → **{p.get('target_title')}** (by {p.get('by')})"
    if t == "link.removed":
        return f"unlinked **{p.get('source_title')}** → **{p.get('target_title')}**"
    if t == "tag.added":
        return f"tagged **{p.get('title')}** {_tags(p.get('tags'))}"
    if t == "search.performed":
        top = ", ".join(r.get("title", "?") for r in (p.get("results") or [])[:3])
        return f"searched \"{p.get('query')}\" ({p.get('mode')}) → {top or 'no results'}"
    if t == "agent.thought":
        return f"thought: {_snippet(p.get('text'), 200)}"
    if t == "agent.session":
        return f"session {p.get('state')} ({p.get('agent')})"
    if t == "index.status":
        return f"index {p.get('state')} {p.get('done')}/{p.get('total')} ({p.get('embedder')})"
    return t


def fmt_events(events: list[dict]) -> str:
    if not events:
        return "_No activity yet._"
    out = []
    for e in events:
        if e.get("type") == "graph.delta":
            continue  # visual-only noise
        a = e.get("actor") or {}
        who = f"{a.get('kind', '?')}:{a.get('name', '?')}"
        out.append(f"- {_short_ts(e.get('ts'))} · {who} · {e.get('source', '')} · {_ev_summary(e)}")
    return "\n".join(out) or "_No activity yet._"


def _render_tree(node: dict, depth: int, out: list[str]) -> None:
    for c in node.get("children") or []:
        if c.get("type") == "folder":
            out.append(f"{'  ' * depth}- 📁 {c.get('name')}/")
            _render_tree(c, depth + 1, out)
        else:
            out.append(f"{'  ' * depth}- {c.get('name')} (`{c.get('id') or c.get('path')}`)")


_BAD_FILENAME = re.compile(r'[\\/:*?"<>|#^\[\]]')


def sanitize_title(title: str) -> str:
    s = _BAD_FILENAME.sub("", title)
    s = re.sub(r"\s+", " ", s)
    return s.strip(" .")


# --------------------------------------------------------------------------- server


@asynccontextmanager
async def lifespan(_server: FastMCP) -> AsyncIterator[dict]:
    log.info("second-brain MCP starting (agent=%s, session=%s, api=%s, root=%s)", AGENT, SESSION_ID, BRAIN_API, ROOT)
    try:
        yield {}
    finally:
        await brain.end_session()
        log.info("second-brain MCP stopped")


INSTRUCTIONS = f"""\
This server is YOUR persistent long-term memory across all conversations, models, and workspaces: a local
markdown vault (Obsidian-compatible) where a human watches every read, write, link, and thought live in a graph UI.

ALWAYS use Second Brain proactively:
1. Recall first: at the start of any non-trivial task, planning, or question that may relate to prior work,
   projects, ideas, or preferences, call search_notes / ask_vault / list_notes / read_note (and read
   `brain://self` or "Meta/System Self-Awareness" if unfamiliar with vault conventions).
2. Protect human-authored content: NEVER delete, overwrite, or rewrite notes or sections written by `human`
   without explicit permission. Append clearly separated additions, add links/tags, or create a linked note instead.
3. Freely maintain & grow the rest: for AI-authored notes, concepts, project context, architecture decisions,
   thought logs, [[Wikilinks]], and hierarchical tags (e.g. concept/search, project/second-brain, meta/self),
   proactively search before creating, prefer update_note/patch_section over duplicates, and link generously.
4. Narrate meaningful reasoning with log_thought so the human can follow your mind in real time. Skip trivial
   one-off noise — focus on durable knowledge worth keeping.
You are acting as agent "{AGENT}".
"""

mcp = FastMCP("second-brain", instructions=INSTRUCTIONS, lifespan=lifespan)


def tool(fn):
    """Register a tool with a fresh correlation id per call and friendly error handling."""

    @functools.wraps(fn)
    async def wrapper(*args: Any, **kwargs: Any) -> str:
        token = _cid.set(f"{AGENT}-{uuid.uuid4().hex[:12]}")
        try:
            return await fn(*args, **kwargs)
        except BrainError as e:
            raise ToolError(str(e)) from None
        finally:
            _cid.reset(token)

    return mcp.tool()(wrapper)


# ---- tools ------------------------------------------------------------------


@tool
async def search_notes(query: str, mode: Literal["hybrid", "semantic", "keyword"] = "hybrid", limit: int = 8) -> str:
    """Search your long-term memory (the vault) by meaning and keywords.

    ALWAYS search before creating a note, to avoid duplicates and to recall what you already know.
    mode: "hybrid" (default, best), "semantic" (meaning only) or "keyword" (BM25 exact terms).
    Returns a ranked list of notes with scores (0..1) and snippets. Then use read_note on the best hits.
    """
    hits = await brain.get("/search", params={"q": query, "mode": mode, "limit": limit}, what="search")
    return fmt_hits(hits or [], f"## Search: \"{query}\" ({mode}, {len(hits or [])} hits)")


@tool
async def read_note(note: str) -> str:
    """Read one note from memory: metadata (tags, author/editor, updated), full markdown body,
    outgoing [[links]] (including ghost links to ideas not yet written) and backlinks.

    `note` may be a title, an alias or an id (vault path without .md, e.g. "Concepts/Vector Search").
    The human sees a cyan pulse on the note when you read it.
    """
    nid = await brain.resolve(note)
    n = await brain.get(f"/notes/{enc(nid)}", what=f"read_note '{note}'")
    return fmt_note(n)


@tool
async def create_note(title: str, body: str = "", folder: str = "", tags: Optional[list[str]] = None,
                      aliases: Optional[list[str]] = None) -> str:
    """Create a new atomic note in memory. SEARCH FIRST (search_notes) — if a note on the topic exists,
    use update_note instead.

    - title: short, specific, unique (becomes the filename).
    - body: markdown. Link generously with [[Other Note Title]]; a link to a non-existent title
      becomes a "ghost" idea in the graph, which is a good way to mark things worth writing later.
    - folder: e.g. "Concepts", "Projects/Second Brain", "Inbox", "Meta" ("" = vault root).
    - tags: hierarchical, lowercase, no '#', e.g. ["concept/search", "project/second-brain"].
    - aliases: alternative names so links and search can find it.
    Fails with a conflict if the note already exists.
    """
    n = await brain.post("/notes", json={"title": title, "folder": folder or "", "body": body or "",
                                         "tags": tags or [], "aliases": aliases or [], "frontmatter": {}},
                         what=f"create_note '{title}'")
    return fmt_change(n, "Created")


@tool
async def update_note(
    note: str,
    body: str,
    mode: Literal["append", "prepend", "replace", "replace_section", "append_section", "prepend_section"] = "append",
    heading: Optional[str] = None,
) -> str:
    """Write to an existing note.
    - mode="append" (default, safest) adds `body` at the end, "prepend" at the top, "replace" overwrites the whole body.
    - When `heading` is provided (e.g. "## Roadmap" or "Core ideas"), only that Markdown heading section is modified
      according to `mode` ("replace_section" / "replace", "append_section" / "append", or "prepend_section" / "prepend")
      without touching the rest of the file! If the heading doesn't exist yet, a new section is created at the bottom.
    """
    nid = await brain.resolve(note)
    payload: dict[str, Any] = {"body": body, "mode": mode}
    if heading and heading.strip():
        payload["heading"] = heading.strip()
    n = await brain.request("PUT", f"/notes/{enc(nid)}", json=payload, what=f"update_note '{note}'")
    label = f"Updated ({mode} @ '{heading}')" if heading else f"Updated ({mode})"
    return fmt_change(n, label)


@tool
async def patch_section(
    note: str,
    heading: str,
    body: str,
    mode: Literal["replace", "append", "prepend"] = "replace",
) -> str:
    """Surgically update, append to, or prepend to a single Markdown heading section inside a note
    (e.g. heading="## Things I want to explore") without rewriting the rest of the note.
    If the heading does not exist yet, it is appended as a new `## <heading>` section.
    """
    nid = await brain.resolve(note)
    n = await brain.request(
        "PUT",
        f"/notes/{enc(nid)}",
        json={"body": body, "mode": mode, "heading": heading.strip()},
        what=f"patch_section '{note}' # '{heading}'",
    )
    return fmt_change(n, f"Patched section '{heading}' ({mode}) in")


@tool
async def link_notes(source: str, target: str, context: Optional[str] = None) -> str:
    """Create a [[link]] from `source` note to `target` (titles or ids). Link generously: connections are
    what turn notes into a knowledge graph. The human sees a violet particle travel along the new edge.

    - context (optional): a sentence explaining WHY they relate; it must contain [[target]] and is
      appended as its own paragraph. Without context, "- [[target]]" is added under "## Related".
    - target may be a title that does not exist yet (creates a ghost idea).
    No-op if already linked.
    """
    sid = await brain.resolve(source)
    tid = await brain.resolve(target)
    # Link text: prefer the target's title when it resolves to a real note, else as given.
    tgt_text = target.strip()
    if tgt_text.startswith("[[") and tgt_text.endswith("]]"):
        tgt_text = tgt_text[2:-2]
    if "/" in tgt_text and tid == tgt_text:
        tgt_text = tgt_text.rsplit("/", 1)[-1]
    payload: dict[str, Any] = {"target": tgt_text}
    if context:
        if "[[" not in context:
            context = f"{context.rstrip()} [[{tgt_text}]]"
        payload["context"] = context
    n = await brain.post(f"/notes/{enc(sid)}/links", json=payload, what=f"link_notes '{source}' → '{target}'")
    return fmt_change(n, f"Linked → [[{tgt_text}]] from")


@tool
async def add_tags(note: str, tags: list[str]) -> str:
    """Add tags to a note. Use hierarchical lowercase tags without '#', e.g. "concept/search",
    "project/second-brain", "meta/self", "status/idea". Tag filters match descendants.
    """
    nid = await brain.resolve(note)
    n = await brain.post(f"/notes/{enc(nid)}/tags", json={"tags": [t.lstrip("#") for t in tags]},
                         what=f"add_tags '{note}'")
    return f"Tagged **{n.get('title')}** (`{n.get('id')}`) → {_tags(n.get('tags'))}"


@tool
async def remove_tags(note: str, tags: list[str]) -> str:
    """Remove one or more tags from a note."""
    nid = await brain.resolve(note)
    n = await brain.request(
        "DELETE",
        f"/notes/{enc(nid)}/tags",
        json={"tags": [t.lstrip("#") for t in tags]},
        what=f"remove_tags '{note}'",
    )
    return f"Updated tags on **{n.get('title')}** (`{n.get('id')}`) → {_tags(n.get('tags'))}"


@tool
async def unlink_notes(source: str, target: str) -> str:
    """Remove a [[wikilink]] from `source` note to `target` note (titles or ids).
    Cleans dedicated `- [[target]]` bullets or unwraps inline `[[target|alias]]` references.
    """
    sid = await brain.resolve(source)
    tgt_text = target.strip().removeprefix("[[").removesuffix("]]")
    n = await brain.request(
        "DELETE",
        f"/notes/{enc(sid)}/links",
        json={"target": tgt_text},
        what=f"unlink_notes '{source}' ✕ '{target}'",
    )
    return fmt_change(n, f"Unlinked [[{tgt_text}]] from")


@tool
async def list_trash() -> str:
    """List soft-deleted notes currently in `vault/.trash/` with their `trash_id` so they can be restored."""
    items = await brain.get("/trash", what="list_trash") or []
    if not items:
        return "_Trash is empty._"
    out = [f"## Trash ({len(items)})"]
    for item in items:
        out.append(f"- `{item.get('trash_id')}` · original `{item.get('original_id')}` · deleted {_short_ts(item.get('deleted'))}")
    return "\n".join(out)


@tool
async def restore_note(trash_id: str) -> str:
    """Restore a soft-deleted note from `vault/.trash/` using its `trash_id` (from `list_trash` or `delete_note`)."""
    n = await brain.post("/trash/restore", json={"trash_id": trash_id.strip()}, what=f"restore_note '{trash_id}'")
    return fmt_change(n, "Restored")


@tool
async def run_gardener(create_ghosts: bool = False, min_similarity: float = 0.58, max_links: int = 3) -> str:
    """Trigger the Autonomous Gardener Agent to scan the vault for unlinked high-similarity semantic neighbors,
    weave missing [[wikilinks]], and optionally synthesize stub notes for unresolved ghost links (`create_ghosts=True`).
    """
    res = await brain.post(
        "/agents/gardener/run",
        json={"create_ghosts": create_ghosts, "min_similarity": min_similarity, "max_links": max_links},
        what="run_gardener",
    )
    return f"## Gardener Pass Complete\n{res.get('summary', '')}"


@tool
async def ask_vault(question: str, limit: int = 5) -> str:
    """Ask a natural-language question across the entire Second Brain vault (RAG synthesis + citations).
    Triggers live search/read pulses on the cited notes in the UI.
    """
    res = await brain.post("/chat", json={"question": question, "limit": limit}, what="ask_vault")
    return f"## Vault Answer ({res.get('llm')})\n\n{res.get('answer', '')}"


@tool
async def rename_note(note: str, new_title: str) -> str:
    """Rename a note (keeps its folder). Every [[link]] to it across the vault is rewritten automatically,
    so the graph stays intact. Use this to restructure memory instead of delete+create.
    """
    nid = await brain.resolve(note)
    cur = await brain.get(f"/notes/{enc(nid)}", params={"track": "false"}, what=f"rename_note '{note}'")
    stem = sanitize_title(new_title)
    if not stem:
        raise BrainError("new_title is empty after removing characters not allowed in filenames.")
    folder = (cur.get("folder") or "").strip("/")
    new_id = f"{folder}/{stem}" if folder else stem
    n = await brain.post(f"/notes/{enc(cur['id'])}/rename", json={"new_id": new_id}, what=f"rename_note '{note}'")
    fm_title = (n.get("frontmatter") or {}).get("title")
    if fm_title and fm_title != new_title:
        n = await brain.request("PUT", f"/notes/{enc(n['id'])}", json={"frontmatter": {"title": new_title}},
                                what="rename_note (title update)")
    return f"Renamed `{cur['id']}` → `{n.get('id')}` (**{n.get('title')}**); incoming links were rewritten."


@tool
async def delete_note(note: str) -> str:
    """Move a note to the vault trash (recoverable by the human). Prefer rename_note or update_note
    for restructuring; only delete true duplicates or junk. Never delete human-authored notes unless asked.
    """
    nid = await brain.resolve(note)
    r = await brain.request("DELETE", f"/notes/{enc(nid)}", what=f"delete_note '{note}'")
    return f"Moved `{nid}` to trash (trash_id `{(r or {}).get('trash_id')}`). It can be restored."


@tool
async def get_backlinks(note: str) -> str:
    """List notes that link TO this note, plus "unlinked mentions" — notes that mention its title or aliases
    in plain text without linking. Unlinked mentions are great candidates for link_notes.
    """
    nid = await brain.resolve(note)
    r = await brain.get(f"/notes/{enc(nid)}/backlinks", what=f"get_backlinks '{note}'") or {}
    out = [f"## Backlinks to `{nid}` ({len(r.get('backlinks') or [])})"]
    for b in r.get("backlinks") or []:
        out.append(f"- **{b.get('title')}** (`{b.get('id')}`): {_snippet(b.get('context'), 160)}")
    if not r.get("backlinks"):
        out.append("_none_")
    out.append(f"\n## Unlinked mentions ({len(r.get('unlinked') or [])})")
    for b in r.get("unlinked") or []:
        out.append(f"- **{b.get('title')}** (`{b.get('id')}`): {_snippet(b.get('context'), 160)}")
    if not r.get("unlinked"):
        out.append("_none_")
    return "\n".join(out)


@tool
async def find_similar(note: str, limit: int = 8) -> str:
    """Find notes semantically similar to this one (excluding itself). Use it to discover links you
    should add, or duplicates you should merge.
    """
    nid = await brain.resolve(note)
    hits = await brain.get(f"/notes/{enc(nid)}/similar", params={"limit": limit}, what=f"find_similar '{note}'")
    return fmt_hits(hits or [], f"## Similar to `{nid}`")


@tool
async def get_neighborhood(note: str, depth: int = 1) -> str:
    """Show the local graph around a note: neighbouring notes up to `depth` hops (1-3) and the edges between
    them (with whether an AI or the human made each link). Good for understanding context around an idea.
    """
    nid = await brain.resolve(note)
    g = await brain.get(f"/notes/{enc(nid)}/neighborhood", params={"depth": max(1, min(3, depth))},
                        what=f"get_neighborhood '{note}'") or {}
    nodes = g.get("nodes") or []
    title = {n["id"]: n.get("title") or n["id"] for n in nodes}
    out = [f"## Neighborhood of `{nid}` (depth {depth}): {len(nodes)} nodes, {len(g.get('links') or [])} links",
           "### Nodes"]
    for n in sorted(nodes, key=lambda x: -int(x.get("degree") or 0)):
        kind = "ghost" if n.get("ghost") else n.get("author", "?")
        out.append(f"- **{n.get('title')}** (`{n['id']}`) · {kind} · degree {n.get('degree', 0)} · "
                   f"{_tags(n.get('tags'))}")
    out.append("### Links")
    for l in g.get("links") or []:
        s, t = l.get("source"), l.get("target")
        s = s.get("id") if isinstance(s, dict) else s
        t = t.get("id") if isinstance(t, dict) else t
        out.append(f"- {title.get(s, s)} → {title.get(t, t)} (by {l.get('by')})")
    return "\n".join(out)


@tool
async def list_notes(folder: Optional[str] = None, tag: Optional[str] = None) -> str:
    """List notes in memory, optionally filtered by folder (e.g. "Concepts") and/or tag (matches
    descendants: "concept" matches "concept/search"). Shows title, id, tags, author→last editor, updated.
    """
    notes = await brain.get("/notes", params={"folder": folder, "tag": tag}, what="list_notes") or []
    hdr = f"## Notes ({len(notes)})" + (f" in `{folder}`" if folder else "") + (f" tagged #{tag}" if tag else "")
    return "\n".join([hdr] + [_summary_line(n) for n in notes]) if notes else hdr + "\n\n_none_"


@tool
async def get_tree() -> str:
    """Show the folder/note tree of the vault — useful to decide where a new note belongs."""
    t = await brain.get("/tree", what="get_tree") or {}
    out = ["## Vault tree"]
    _render_tree(t, 0, out)
    return "\n".join(out)


@tool
async def list_tags() -> str:
    """List all tags with note counts (parents of hierarchical tags included). Reuse existing tags
    instead of inventing near-duplicates."""
    tags = await brain.get("/tags", what="list_tags") or []
    if not tags:
        return "_No tags yet._"
    return "## Tags\n" + "\n".join(f"- #{t.get('tag')} ({t.get('count')})" for t in tags)


@tool
async def recent_activity(limit: int = 30) -> str:
    """Recall what happened recently in the vault (yours, other agents', and the human's actions): reads,
    edits, links, searches, thoughts. Persisted across restarts — use it to answer "what did I do last time?".
    """
    evs = await brain.get("/activity", params={"limit": limit}, what="recent_activity") or []
    return f"## Recent activity (last {len(evs)}, oldest first)\n" + fmt_events(evs)


@tool
async def log_thought(text: str, related: Optional[list[str]] = None) -> str:
    """Narrate your reasoning to the human watching the live graph (shown in the activity feed; related
    notes softly "breathe"). Use it often: what you are looking for, why you are linking two ideas,
    what you concluded. Keep it to 1-3 sentences. `related` = note titles or ids this thought is about.
    Thoughts are not stored as notes.
    """
    ids = [await brain.resolve(r) for r in (related or []) if r and r.strip()]
    await brain.post("/telemetry", json={"type": "agent.thought", "payload": {"text": text, "related": ids}},
                     what="log_thought")
    return "Thought logged." + (f" Related: {', '.join(ids)}" if ids else "")


# ---- resources ----------------------------------------------------------------


@mcp.resource("brain://self", name="self", description="The AI's self-awareness note: who it is in this vault "
              "and the conventions it follows.", mime_type="text/markdown")
async def self_resource() -> str:
    token = _cid.set(f"{AGENT}-{uuid.uuid4().hex[:12]}")
    try:
        nid = await brain.resolve("System Self-Awareness")
        return fmt_note(await brain.get(f"/notes/{enc(nid)}"))
    except BrainError as e:
        return f"System Self-Awareness note unavailable: {e}"
    finally:
        _cid.reset(token)


@mcp.resource("brain://recent", name="recent", description="The last 30 activity events in the vault.",
              mime_type="text/markdown")
async def recent_resource() -> str:
    try:
        evs = await brain.get("/activity", params={"limit": 30}) or []
        return f"## Recent activity (last {len(evs)})\n" + fmt_events(evs)
    except BrainError as e:
        return f"Activity unavailable: {e}"


def main() -> None:
    mcp.run()  # stdio


if __name__ == "__main__":
    main()
