# Second Brain — Architecture Blueprint & Integration Contract (v1.1, LOCKED)

Project root: `C:\Users\Goktu\obsidian` (referred to as `ROOT`). Every module — backend, MCP server, frontend, seed vault — MUST follow this document. If something is ambiguous, use the most literal reading and flag it. Do not invent a different shape.

## 0. What changed since v1 (review results)

| # | Gap in v1 | Fix in v1.1 |
|---|---|---|
| 1 | Lost updates when you are typing and the AI writes the same note at the same moment | Each note now carries a content `hash`. `PUT` takes an optional `base_hash` and returns **409** with the current note if the file changed underneath. The editor shows a merge banner. |
| 2 | Deleting a note destroyed memory permanently | Deletes move the file to `vault/.trash/` (timestamped). Can be restored via `POST /trash/restore`. |
| 3 | No path safety: an id like `../../x` could write outside the vault | Ids are validated (no `..`, no absolute paths, no dot-folders, no reserved characters). Titles are sanitised into filenames. |
| 4 | bge-small uses different embeddings for queries and documents | `EmbeddingProvider` now has separate `embed_query` / `embed_documents`. The index is stamped with the embedder name and dimension, and rebuilds automatically when they change. |
| 5 | The activity feed disappeared on restart, so the AI couldn't recall "what did I do yesterday" | Events are appended to `vault/.brain/activity.jsonl`. The last 1000 are reloaded at startup. |
| 6 | After a WebSocket reconnect the UI silently missed events | `ws://…/ws?since=<seq>` replays from the ring buffer. `hello` includes `boot_id` so a backend restart can be detected, and the client then refetches `/graph`. |
| 7 | The feed couldn't group "read X → linked Y" into a single thought | Every event carries `cid` (correlation id). The MCP server sends `X-Correlation-Id` per tool call, and `session` per MCP process. |
| 8 | Parsing edge cases were undefined | Rules added: links/tags inside code are ignored, embeds `![[x]]` count as links, self-links and duplicate edges are collapsed, unlinked mentions are defined. Ignored paths: `.brain`, `.trash`, `.obsidian`, dotfiles. |
| 9 | The AI couldn't restructure its memory | New MCP tools: `rename_note`, `delete_note` (to trash), `get_tree`. New `brain://recent` resource. |
| 10 | Multiple AI clients all appeared as "claude" | Agent name comes from env `BRAIN_AGENT_NAME` per client config: `claude-desktop`, `claude-code`, `antigravity`. The UI shows the name. |
| 11 | Security and ports were unspecified | Binds to `127.0.0.1` only. CORS allows only `http://localhost:5173` (Vite dev). Port is set via `BRAIN_PORT`. |
| 12 | Editor save semantics were unspecified | Autosave 800 ms after typing stops, using `base_hash`. Actor is `human:you`. |
| 13 | Model and venv locations were unspecified | Python venv at `ROOT/.venv`. Model cache at `ROOT/.models`. fastembed model: `BAAI/bge-small-en-v1.5`, **approved by the user**. |
| 14 | No way to create empty folders, and no trash listing | Added `POST /folders` and `GET /trash`. |

## 1. Tech stack

| Layer | Choice |
|---|---|
| Backend | Python 3.14, FastAPI + uvicorn[standard], `watchdog`, PyYAML, numpy, httpx |
| Embeddings | `fastembed` (ONNX runtime) with `BAAI/bge-small-en-v1.5` (384-dim). **Automatic fallback** to the built-in pure-numpy `tfidf` provider if fastembed or onnxruntime can't be imported on Python 3.14, or the model can't be loaded. `/health` reports which one is active. |
| Vector store | SQLite `vault/.brain/index.db` (chunks + float32 blobs + meta). Brute-force cosine search over an in-memory numpy matrix. |
| LLM | `LLMProvider` adapter: `null` (default), `anthropic`, `ollama`. The last two stay dormant until configured. |
| MCP | Official `mcp` Python SDK (FastMCP), stdio transport. A thin HTTP proxy to the backend. |
| Frontend | Vite + React 18 + TS, `react-force-graph-2d`, CodeMirror 6 (`@uiw/react-codemirror`, `@codemirror/lang-markdown`, `@codemirror/autocomplete`), `react-markdown` + `remark-gfm` + `rehype-highlight`, `zustand`. Fonts: Inter + JetBrains Mono (bundled via `@fontsource`, no CDN). |
| Launch | `ROOT/start.ps1` → builds the frontend if `dist` is missing → `.venv\Scripts\python -m brain` serves API, WS and the SPA on **http://localhost:8765** |

## 2. Directory structure

```
ROOT/
├─ vault/                      # plain .md notes — source of truth, Obsidian-compatible
│  ├─ .brain/                  # derived: index.db, activity.jsonl  (ignored)
│  └─ .trash/                  # soft-deleted notes                 (ignored)
├─ backend/
│  ├─ requirements.txt
│  ├─ tests/                   # pytest: vault parsing, link index, API smoke
│  └─ brain/
│     ├─ __main__.py  config.py  models.py  vault.py  linkindex.py
│     ├─ events.py  watcher.py  service.py   # service.py = VaultService: the ONLY mutation path (API, agents)
│     ├─ search/ embeddings.py tfidf.py fastembed_provider.py store.py
│     ├─ llm/ base.py null.py anthropic.py ollama.py registry.py
│     ├─ agents/base.py
│     └─ api.py
├─ mcp_server/ server.py requirements.txt README.md
├─ frontend/                   # vite; build → frontend/dist
├─ mcp-configs/ antigravity.json claude-desktop.json claude-code.md
├─ docs/CONTRACT.md            # this file
├─ .venv/  .models/
├─ start.ps1  README.md
```

## 3. Notes: identity, parsing, safety

**Id.** The note id is the vault-relative POSIX path **without** `.md`, e.g. `Projects/Second Brain`. In REST paths it is URL-encoded and matched with the `{id:path}` converter.

**Title.** Uses frontmatter `title` if present, otherwise the filename stem.

**Filenames.** On create, a title becomes a filename by removing `\ / : * ? " < > | # ^ [ ]`, collapsing whitespace and trimming dots and spaces. Ids are rejected with 400 if they:
- contain `..`
- start with `/` or a drive letter
- have any segment beginning with `.`
- are empty

**Wikilinks.** Regex: `!?\[\[([^\[\]|#^]+)(#[^\[\]|]*)?(\|[^\[\]]*)?\]\]`.
- Resolution is case-insensitive and tried in this order: exact id → filename stem → `title` → `aliases`. If several notes match, the shortest path wins.
- Unresolved links become **ghost** nodes with id `ghost:<target as written, trimmed>`.
- Links inside fenced code blocks or inline code are ignored.
- Self-links are ignored.
- Multiple links A→B collapse into one edge.

**Tags.** A note's tags are the frontmatter `tags` plus inline `#tags` matching `(?<![\w/#&])#([A-Za-z][\w\-/]*)`, outside code and outside headings' leading `#`s. Tags are stored without `#` and lowercased. Hierarchy uses `/`. Tag filters match descendants, so `search` matches `search/semantic`.

**Unlinked mentions** of note N are case-insensitive, whole-word occurrences of N's title or aliases (length ≥ 3) in other notes' bodies, outside code and outside existing wikilinks, in notes that do not already link to N.

**Ignored paths.** Anything under a dot-folder (`.brain`, `.trash`, `.obsidian`, `.git`, …) and any non-`.md` file.

**Frontmatter.** The backend writes keys in this order and preserves unknown keys:
```yaml
---
title: Vector Search
created: 2026-11-25T21:49:10+03:00     # ISO-8601, local offset, seconds precision
updated: 2026-11-25T22:03:41+03:00
author: ai                             # ai | human — original creator
agent: claude-code                     # last AI agent that touched it (omit if never)
last_editor: human                     # ai | human
tags: [architecture, search/semantic]
aliases: [Semantic Search]
ai_links: [Architecture, Embeddings]   # link targets (as written) inserted by an AI
---
```
- **Missing frontmatter** gives these defaults: `author: human`, `last_editor: human`, and timestamps from file ctime and mtime. Reading never rewrites a file.
- **Every API write** sets `updated` and `last_editor`, and sets `agent` when the actor is an AI. Create also sets `created` and `author`.
- **Link attribution.** An edge is `by: "ai"` if the target text (case-insensitive) appears in the source note's `ai_links`, otherwise `"human"`.
  - AI writes add any newly introduced targets to `ai_links`.
  - Human writes never add to `ai_links`.
  - Targets no longer present in the body are pruned from `ai_links` on every write.

**Hash.** `hash` = sha1 of the raw file bytes (hex, first 16 characters).

## 4. Actor & correlation

- Header `X-Actor: <kind>:<name>`, where kind is `ai` or `human`. The default is `human:you`.
- The MCP server sends `ai:<BRAIN_AGENT_NAME>`, defaulting to `ai:claude`.
- `X-Correlation-Id` is optional and echoed into `cid` on every event the request causes. If absent, the backend generates one per request.
- `X-Session-Id` is optional and goes into `session`.
- The event `source` is:
  - `"mcp"` when the actor kind is ai
  - `"ui"` when it is human
  - `"fs"` for watcher-detected external changes, with the actor taken from the new frontmatter `last_editor`/`agent` (fallback `human:external`)
  - `"agent"` for in-process background agents
  - `"system"` for the indexer and startup

## 5. Data models

```ts
type ActorKind = "ai" | "human" | "system";
interface Actor { kind: ActorKind; name: string }
interface NoteSummary { id: string; title: string; path: string; folder: string;
  tags: string[]; aliases: string[]; author: "ai"|"human"; last_editor: "ai"|"human";
  agent: string|null; created: string; updated: string; word_count: number; hash: string }
interface OutLink { target: string; target_id: string; by: "ai"|"human" }  // target_id may be "ghost:X"
interface LinkRef { id: string; title: string; context: string }            // context ≈160-char snippet
interface Note extends NoteSummary { content: string; body: string;
  frontmatter: Record<string, any>; links: OutLink[]; backlinks: LinkRef[] }
interface GraphNode { id: string; title: string; tags: string[]; folder: string;
  author: "ai"|"human"; last_editor: "ai"|"human"; agent: string|null;
  ghost: boolean; degree: number; updated: string|null }
interface GraphLink { source: string; target: string; by: "ai"|"human" }
interface Graph { nodes: GraphNode[]; links: GraphLink[] }
interface SearchHit { id: string; title: string; score: number; snippet: string;
  mode: "semantic"|"keyword"|"hybrid" }      // score normalised 0..1
interface TagCount { tag: string; count: number }   // includes implied parents
interface TreeNode { name: string; path: string; type: "folder"|"note"; id?: string; children?: TreeNode[] }
interface TrashItem { trash_id: string; original_id: string; deleted: string }
```

## 6. REST API — base `http://127.0.0.1:8765/api`

Errors use the shape `{ "detail": string }`. For 409 conflicts the shape is `{ "detail": "conflict", "current": Note }`.

| Method & path | Body / query | Returns | Emits |
|---|---|---|---|
| GET `/health` | | `{ok, version, vault, notes, embedder, embedder_fallback: bool, llm, boot_id}` | |
| GET `/notes` | `?folder=&tag=` | `NoteSummary[]` | |
| GET `/notes/{id}` | `?track=true` | `Note` | `note.read` (unless `track=false`) |
| POST `/notes` | `{title, folder?="", body?="", tags?=[], aliases?=[], frontmatter?={}}` | `Note` 201 · 409 if exists | `note.created`, `link.created`×n, `graph.delta` |
| PUT `/notes/{id}` | `{body?, content?, mode?="replace"\|"append"\|"prepend", frontmatter?, base_hash?}` — `content` replaces the whole raw file; `body` is applied according to `mode`; `frontmatter` is shallow-merged | `Note` · 409 conflict | `note.updated`, `link.created/removed`, `graph.delta` |
| DELETE `/notes/{id}` | | `{ok, trash_id}` | `note.deleted`, `graph.delta` |
| POST `/notes/{id}/rename` | `{new_id}` — also rewrites `[[links]]` in other notes, preserving `#heading` and `\|alias` | `Note` | `note.renamed`, `note.updated`×n, `graph.delta` |
| POST `/notes/{id}/links` | `{target, context?}` — `context` appended as its own paragraph and must contain `[[target]]`; otherwise `- [[target]]` is added under `## Related` (created if missing). No-op if already linked | `Note` | `link.created`, `note.updated`, `graph.delta` |
| POST `/notes/{id}/tags` | `{tags}` | `Note` | `tag.added`, `note.updated` |
| DELETE `/notes/{id}/tags` | `{tags}` | `Note` | `note.updated` |
| GET `/notes/{id}/backlinks` | | `{backlinks: LinkRef[], unlinked: LinkRef[]}` | |
| GET `/notes/{id}/similar` | `?limit=8` | `SearchHit[]` (excludes self) | |
| GET `/notes/{id}/neighborhood` | `?depth=1` (max 3) | `Graph` | |
| GET `/resolve` | `?title=` | `{id: string\|null}` | |
| GET `/graph` | | `Graph` | |
| GET `/tags` · GET `/tree` | | `TagCount[]` · `TreeNode` | |
| POST `/folders` | `{path}` | `{ok}` | |
| GET `/trash` · POST `/trash/restore` | · `{trash_id}` | `TrashItem[]` · `Note` | · `note.created` |
| GET `/search` | `?q=&mode=hybrid&limit=10` | `SearchHit[]` | `search.performed` |
| GET `/activity` | `?limit=100&since=` | `BrainEvent[]` (oldest first) | |
| POST `/telemetry` | `{type: "agent.thought"\|"agent.session", payload}` | `{ok}` | that event |
| GET `/index/status` · POST `/index/rebuild` | | `{state, done, total, embedder, dim}` · `{ok}` | `index.status` |
| GET `/llm/providers` | | `{active, available: [{name, configured}]}` | |

**Static files.** Every path not under `/api` or `/ws` serves `frontend/dist`, with SPA fallback to `index.html`.

**Single mutation path.** All mutations go through `VaultService`. It:
1. writes the file atomically (temp file + `os.replace`),
2. records `(path, hash)` so the watcher can suppress its own write,
3. updates the link index and search index,
4. emits events.

## 7. WebSocket — `ws://127.0.0.1:8765/ws?since=<seq>`

**Messages from server to client.** On connect the server sends:
- `hello`, then
- replay of buffered events with `seq > since` (if `since` was given), then
- live events.

**Messages from client to server.** The client may send `{"type":"ping"}` and the server replies `{"type":"pong"}`.

```ts
interface BrainEvent { v: 1; seq: number; ts: string; type: EventType; actor: Actor;
  source: "mcp"|"ui"|"fs"|"agent"|"system"; cid: string; session: string|null; payload: any }
```

| `type` | `payload` |
|---|---|
| `hello` | `{ server_version, boot_id, seq, index: {state, embedder}, recent: BrainEvent[] /*last 50*/ }` |
| `note.read` | `{ id, title }` |
| `note.created` | `{ id, title, note: NoteSummary }` |
| `note.updated` | `{ id, title, note: NoteSummary, added_links: string[], removed_links: string[], added_tags: string[], removed_tags: string[] }` — link entries are target ids, including `ghost:` ids |
| `note.deleted` | `{ id, title, trash_id }` |
| `note.renamed` | `{ old_id, new_id, title }` |
| `link.created` | `{ source, target, source_title, target_title, by }` |
| `link.removed` | `{ source, target, source_title, target_title }` |
| `tag.added` | `{ id, title, tags }` |
| `search.performed` | `{ query, mode, results: {id, title, score}[] /*top 10*/ }` |
| `agent.thought` | `{ text, related: string[] }` |
| `agent.session` | `{ state: "start"\|"end", agent }` |
| `graph.delta` | `{ nodes_upsert: GraphNode[], nodes_remove: string[], links_add: GraphLink[], links_remove: {source,target}[] }` |
| `index.status` | `{ state: "indexing"\|"ready"\|"error", done, total, embedder, message? }` |

**Ordering.** For each mutation the semantic events come before `graph.delta`. Ghost nodes appear and disappear through `graph.delta`. When a note is created, a ghost with the same title is replaced: the ghost goes in `nodes_remove` and its links are re-pointed through `links_remove` + `links_add`.

**Persistence and replay.** All events except `hello` and `index.status` progress updates (only the final state is kept) are appended to `vault/.brain/activity.jsonl`. The in-memory ring buffer holds 1000 events.

## 8. Frontend visual language

| Signal | Visual |
|---|---|
| `note.read` | Cyan `#22d3ee` pulse ring (1.2 s) |
| `note.created` / `note.updated` | Amber `#fbbf24` bloom (1.6 s); new nodes scale in from 0 |
| `link.created` | Violet `#a78bfa` edge glow with a particle travelling source→target (2 s) |
| `search.performed` | Faint cyan ripple on result nodes, intensity ∝ score |
| `agent.thought` | Related nodes breathe softly; the thought appears in the feed |
| AI-authored node | Violet core + thin ring |
| Human-authored node | Soft teal/white core |
| Ghost node | Hollow, dashed, dimmed |
| Edge colour | Violet-tinted if `by:"ai"`, grey-teal if human |

**Layout.** Left: file tree, tags and search. Centre: tabs for Graph / Editor (split or preview). Right: Backlinks & Unlinked, and the Live Activity stream, grouped by `cid` and agent. Clicking an item focuses the node and opens the note.

**Controls.**
- Ctrl/Cmd+K opens the quick switcher, which also does semantic search.
- Graph filters: orphans, tags, author, ghosts.
- A "Follow AI" toggle makes the camera glide to the node the AI is touching.

**Editor.** `[[` autocomplete uses titles and aliases. Autosave fires 800 ms after typing stops with `base_hash`. On 409 a banner offers "Load theirs / Keep mine (overwrite)". When the open note is changed by someone else and there are no unsaved edits, it live-reloads.

## 9. MCP server (`second-brain`)

**Env.**
- `BRAIN_API` (default `http://127.0.0.1:8765`)
- `BRAIN_AGENT_NAME` (default `claude`)
- `BRAIN_ROOT` (for auto-spawn)

**Headers.** One `X-Session-Id` per process; one `X-Correlation-Id` per tool call. The server emits `agent.session` start on init. A note argument may be an id or a title; titles are resolved through `/resolve`.

| Tool | Args | Backend |
|---|---|---|
| `search_notes` | `query, mode="hybrid", limit=8` | GET /search |
| `read_note` | `note` | GET /notes/{id} |
| `create_note` | `title, body="", folder="", tags=[], aliases=[]` | POST /notes |
| `update_note` | `note, body, mode="append"` | PUT /notes/{id} |
| `link_notes` | `source, target, context=None` | POST /notes/{id}/links |
| `add_tags` | `note, tags` | POST /notes/{id}/tags |
| `rename_note` | `note, new_title` (keeps folder) | POST /notes/{id}/rename |
| `delete_note` | `note` (to trash) | DELETE /notes/{id} |
| `get_backlinks` | `note` | GET /notes/{id}/backlinks |
| `find_similar` | `note, limit=8` | GET /notes/{id}/similar |
| `get_neighborhood` | `note, depth=1` | GET /notes/{id}/neighborhood |
| `list_notes` | `folder=None, tag=None` | GET /notes |
| `get_tree` / `list_tags` | | GET /tree · /tags |
| `recent_activity` | `limit=30` | GET /activity |
| `log_thought` | `text, related=[]` | POST /telemetry |

**Resources.**
- `brain://self` returns the `System Self-Awareness` note.
- `brain://recent` returns the last 30 activity events as text.

**Startup.** If the backend is unreachable, the server spawns `ROOT/.venv/Scripts/python -m brain` (cwd `ROOT/backend`) once, detached, and polls `/health` for up to 20 s.

**Output.** Tool results are compact markdown (not raw JSON dumps). `read_note` returns frontmatter summary + body + outgoing links + backlinks.

## 10. Adapters

```python
class EmbeddingProvider(ABC):
    name: str            # e.g. "fastembed:BAAI/bge-small-en-v1.5" | "tfidf"
    dim: int
    def fit(self, corpus: list[str]) -> None: ...                 # tfidf builds vocab; neural no-op
    def embed_documents(self, texts: list[str]) -> np.ndarray: ...# (n, dim) float32, L2-normalised
    def embed_query(self, text: str) -> np.ndarray: ...           # (dim,)  — bge uses query instruction

class LLMProvider(ABC):
    name: str
    def is_configured(self) -> bool: ...
    async def complete(self, messages: list[Message], *, system: str|None = None,
                       max_tokens: int = 1024, temperature: float = 0.3) -> Completion: ...
    async def stream(self, messages, **kw) -> AsyncIterator[str]: ...
```

**Selection.**
- `BRAIN_EMBEDDER`: `fastembed:BAAI/bge-small-en-v1.5` (default) or `tfidf`.
- `BRAIN_LLM`: `null`, `anthropic` (`ANTHROPIC_API_KEY`) or `ollama` (`OLLAMA_URL`, `OLLAMA_MODEL`).
- `BackgroundAgent` (`agents/base.py`) receives an `LLMProvider` and a `VaultService` and acts as `ai:<agent name>` with `source:"agent"`. It is a skeleton only.

**Indexing.**
- Body split by headings, then ~800-character windows with 100-character overlap. Each chunk is prefixed with `"{title}\n"`.
- Re-embedding happens only for notes whose `hash` changed.
- The `meta` table stores `embedder` and `dim`; a mismatch triggers a full rebuild.
- Indexing runs in a background thread at startup and emits `index.status` progress. Search works on the partial index during this time.
- Note score = max chunk score.
- **Hybrid** = 0.6·semantic + 0.4·keyword, where keyword is BM25 over chunks normalised to 0..1.
- **Semantic-only** results below 0.25 cosine are dropped.

## 11. Testing & acceptance

- `pytest backend/tests` passes, covering: parsing, resolution, ghosts, ai_links attribution, conflict 409, trash, rename link rewrite, and path traversal rejection.
- **Live test**: with the UI connected, an MCP `create_note` + `link_notes` produces `note.created` → `link.created` → `graph.delta` on the WS in order, and the node glows. An external file edit produces a `source:"fs"` event within 1 s.
