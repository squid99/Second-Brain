# Second Brain — One-Shot Master Build Prompt

Copy and paste the prompt below into any capable coding agent (Antigravity, Claude Code, Cursor, etc.) inside an empty project folder to recreate the exact **Second Brain** system — including the FastAPI + WebSocket backend, 23-tool FastMCP server, React + Vite + CodeMirror + ForceGraph2D + JSON Canvas frontend, Security Shield, Local-Git Vault Sync, and Tauri v2 native desktop app.

---

```markdown
Build **Second Brain** — a local-first, Obsidian-compatible **Human + AI Neural Knowledge Graph** desktop & web application with real-time multi-agent AI presence, a FastMCP server for external AI agents, an interactive 2D force-directed graph, an infinite spatial JSON Canvas, a rich Markdown editor, and a native Tauri v2 desktop wrapper.

---

## 1. Aesthetic & Design Language
- **Default Theme ("Neural Dark")**: Deep void `#07080d`, panels `#0c0e17` / `#101320`, hairline borders, crisp typography (`Inter` UI + `JetBrains Mono` code/telemetry).
- **Semantic Color Coding**:
  - AI-authored notes & links: **Violet** (`#a78bfa`)
  - Human-authored notes: **Teal/White** (`#5eead4`)
  - AI live activity / read rings / binding tether: **Cyan** (`#22d3ee`)
  - Write blooms / highlights / bookmarks: **Amber** (`#fbbf24`)
- **4 Built-in Themes** (`Neural Dark`, `Midnight Obsidian`, `Cyber Emerald`, `Daylight Light`) selectable via Settings (`Ctrl+,`), with complete light-mode contrast across CodeMirror, modals, Canvas, Dataview, Mermaid, and KaTeX.
- **Zero browser native dialogs**: Use a custom dark/themed `PromptModal.tsx` for all prompts and confirmations — never `window.prompt()` or `window.confirm()`.

---

## 2. Architecture & Directory Structure
- `backend/brain/` — Python 3.11+ FastAPI + WebSocket + FastMCP + Watchdog + local embeddings (`BAAI/bge-small-en-v1.5` via FastEmbed / NumPy cosine search + FTS5/BM25 hybrid search).
- `frontend/` — React + TypeScript + Vite + Zustand + `@uiw/react-codemirror` + `react-force-graph-2d` + `react-markdown` (`remark-gfm`, `remark-math`, `rehype-katex`, `rehype-highlight`, `mermaid`).
- `src-tauri/` — Tauri v2 Rust desktop app that embeds `../frontend/dist` (`default = ["custom-protocol"]`), automatically spawns `.venv/Scripts/python.exe -u -m brain`, polls `GET http://127.0.0.1:8765/api/health` until `200 OK` (up to 20s) before showing the window, streams stdout/stderr to `vault/.brain/tauri-backend.log`, and terminates the **full Windows process tree** (`taskkill /F /T /PID`) on `CloseRequested`, `Destroyed`, `ExitRequested`, and `Exit` so port `8765` is always freed.
- `vault/` — Plain Obsidian-compatible Markdown files with YAML frontmatter (`title`, `tags`, `aliases`, `author`, `agent`, `last_editor`, `created`, `updated`, `ai_links`, `protected`, `private`). Gitignore `vault/` in the public code repo so personal notes never leak.
- `docs/USER_MANUAL.md` — Complete user manual matching the in-app `?` modal.

---

## 3. Backend (`backend/brain/`)
### Core Engine & Persistence
- **Single Mutation Path (`VaultService`)**: Atomic writes, YAML frontmatter parsing/composing, `[[wikilink]]` & `#tag` extraction, vault-wide link rewriting on rename/move (preserving `#headings` and `|aliases`), soft trash (`vault/.trash/` with 1-click restore), automatic per-note version snapshots (`vault/.brain/history/`) with 1-click revert and optimistic concurrency (`base_hash` → HTTP `409` conflict with remote body for diffing).
- **Live Event Bus & WebSocket (`/ws`)**: Publishes `note.created`, `note.updated`, `note.deleted`, `note.renamed`, `note.read`, `link.created`, `link.removed`, `search.performed`, `agent.thought`, `agent.session`, `graph.delta`, and `index.status`.
- **File Watcher (`VaultWatcher`)**: Watches `vault/` on disk via `watchdog` so external edits (Obsidian, VS Code, Git Pull) sync live to the graph and search index.
- **Hybrid Search & Local Embeddings**: Combines keyword + local `BAAI/bge-small-en-v1.5` vector similarity, supporting search operators (`tag:`, `folder:`, `author:`, `is:orphan`).
- **AI Agents & RAG**:
  - `POST /api/chat` — Retrieval-augmented Q&A across the vault returning clickable source citations.
  - `POST /api/agents/gardener/run` — Autonomous Gardener agent that weaves high-similarity unlinked note pairs and optionally synthesizes ghost notes, emitting live `agent.thought` and `link.created` animations.
- **Graph Analytics**: `GET /api/graph/insights` computing PageRank hubs and cross-cluster bridge notes; `GET`/`PUT /api/graph/layout` saving node coordinates & explicit pins to `vault/.brain/layout.json`.

### Security & Privacy Hardening
- **Global AI Shield** (`GET`/`PUT /api/security`): `full` | `append_only` | `read_only` (persisted in `vault/.brain/security.json`).
- **Per-Note Protection**:
  - `protected: true` (`🔒 Locked`): Blocks AI overwrites, renames, and deletes (human edits allowed).
  - `private: true` (`👁‍🗨 Private`): Hidden from all AI reads, MCP tools, and AI search; also redact `<!-- private -->...<!-- /private -->` inline blocks for AI actors.
- **Origin CSRF Guard & Local Token**: Auto-generate `vault/.brain/secret.token` and enforce localhost origin checks on mutations.

### Additional REST Endpoints
- **Attachments**: `POST /api/attachments` (JSON base64 upload into `vault/attachments/`, human-only, 25 MB limit) and `GET /api/attachments/{filename:path}`.
- **Spatial Canvas**: `GET`/`PUT /api/canvas` persisting Obsidian-compatible JSON Canvas (`{ nodes, edges }`) to `vault/.brain/canvas.json`.
- **Custom CSS Snippets**: `GET`/`PUT /api/snippets` persisting `vault/.brain/snippets.css` (human-only).
- **Local-Machine Vault Git Sync** (zero hardcoded URLs or credentials):
  - `GET /api/vault/git/status` — Detects local `git` binary (including Windows standard install paths) and `vault/.git` + remote; returns `available: false` on machines without a local vault repo.
  - `POST /api/vault/git/pull` — Human-only `git pull --rebase --autostash` inside `vault/`, reloading added/removed notes into the live index.
  - `POST /api/vault/git/push` — Human-only `git add -A`, timestamped commit if dirty, and `git push`.
- **Web-Only Desktop Download**: `GET /api/desktop/status` & `GET /api/desktop/download` serving `src-tauri/target/release/second-brain-desktop.exe` when viewed in a regular browser (hidden inside Tauri).

### FastMCP Server (`backend/brain/mcp_server.py`)
Expose 23 MCP tools so external AI agents (Antigravity, Claude, Cursor) can use Second Brain as persistent memory:
`list_notes`, `read_note`, `create_note`, `update_note`, `patch_section`, `delete_note`, `rename_note`, `link_notes`, `unlink_notes`, `add_tags`, `remove_tags`, `search_notes`, `similar_notes`, `get_backlinks`, `get_graph`, `get_insights`, `ask_vault`, `run_gardener`, `list_folders`, `create_folder`, `recent_activity`, `log_thought`, `vault_stats`.

---

## 4. Frontend (`frontend/src/`)
### Workspace Shell (`App.tsx` & `store.ts`)
- **4 Views**: `Graph`, `Split` (Graph + Editor), `Note` (Focused Editor or Side-by-Side 2-Note Comparison), and `Canvas` (Infinite Whiteboard).
- **Topbar**: Left sidebar toggle, live status pill, filter chips (`Orphans`, `Ghosts`, `AI`/`Human`, active `#tag`), `◎ Follow AI`, `✦ Gardener`, `🛡 AI Shield`, `+ Capture` (`Ctrl+Shift+N`), View switcher, `Ctrl+K` Quick Switcher, web-only `⬇ App`, `⚙` Settings (`Ctrl+,`), `?` User Manual, Right Panel toggle. Responsive at `≤1460px` and `≤900px`.
- **Multi-Tab Bar & Navigation History**: Persistent open tabs (`localStorage`), double-click to pin (`📌`), middle-click/`×`/`Alt+W` to close, `←`/`→` (`Alt+←`/`Alt+→`) history, `📅` Daily Note (`Alt+D`), `◫` Side-by-Side Split Note toggle, and `⌘P` Command Palette (`Ctrl+P`). Automatically prune deleted tabs/bookmarks on `refreshMeta()` and rewrite IDs on rename/move (`renameTabId`).
- **Command Palette (`CommandPalette.tsx`)**: Fuzzy search over all workspace actions + built-in templates (*Meeting Note*, *Project Brief*, *Research Note*, *Weekly Review*) + custom `vault/Templates/*.md` with `{{date}}`, `{{time}}`, `{{title}}` expansion inserted directly into the active CodeMirror buffer (zero 409 conflicts).

### Left Sidebar (`Sidebar.tsx`)
- 4 tabs: `Files`, `Tags`, `Search` (hybrid/semantic/keyword with operators), `Hubs` (PageRank + Bridges).
- Collapsible **`★ Bookmarks`** section above the folder tree, drag-and-drop notes into folders, **`☑` Bulk Select** mode (`+ #Tag` / `🗑 Trash`), collapsible **`🗑 Trash`** drawer with 1-click restore, and a bottom **Local-Git Vault Sync bar** (`⎇ branch`, dirty count, `⬇ Pull` `Ctrl+Shift+L`, `⬆ Push` `Ctrl+Shift+U`) shown only when `vault/.git` has a remote on that PC.

### Interactive 2D Force Graph (`GraphView.tsx`)
- **Elastic Spring Physics + Free-Side Orbit**:
  - `link.strength(0.65)`, `charge.strength(-245)` (`distanceMax: 340`), pairwise collision force, and custom `makeGravityForce`: inside `freeRadius`, whisper-light drift lets unlinked dots & separate webs sit freely on **any side** (top, bottom, left, right) of the main web; outside `freeRadius`, a soft orbital fence prevents anything from wandering to infinity.
  - **No auto-pin on drag**: Dropping a node releases `fx/fy` so linked webs pull each other elastically; pinning happens only via explicit `Alt+Click` or right-click `📌 Pin Dot Here`.
- **Exact Live Hitboxes**: Never cache world `(boxX, boxY)` for label pills — store relative `_pillMeta = [boxW, boxH, offsetY]` and anchor `nodePointerAreaPaint` live to `(n.x, n.y)` with a zoom-compensated orb radius (`Math.max(r + 4.5, 11 / sqrt(globalScale))`) so moved dots are always effortless to grab or click.
- **Visual Features**: Folder nebula halos (`◌ Clusters`), `Shift+Click` & `🔗 Connect Dots` elastic tether linking, N-hop Local Ego-Graph (`Global` / `1-Hop` / `2-Hop`), Shortest-Path highlighter, on-canvas AI orbital beacons (`⚡ agent · action`), collapsible `AI Presence Radar` dock (auto-collapses in compact Split view; `.graph-legend` hidden in Split view), `⏱ Time-Travel` scrubber, theme-aware `📷` PNG export, Empty-Vault Welcome Card (`+ Create First Note` & `✦ Load Starter Graph`), and `⚙ Graph Settings` popover with persistent physics sliders + custom `#tag`/`folder:` Color Groups.

### Smart Editor & Preview (`Editor.tsx`, `Preview.tsx`)
- **Clean 2-Row Header**: Row 1 has inline-click rename + concise controls (`☆` Bookmark, `⌕` Find & Replace `Ctrl+F`/`H`, `≡` Document Outline, `edit|split|preview`, `⋯` More Actions menu containing `Lock`, `Private`, `Version History ↺`, `Interactive Properties ⚙`, `Export .md`, `Print/Export PDF`, and `🗑` Trash). Row 2 shows Author/AI badges, active `🔒 locked` / `👁‍🗨 private` pills, clickable `#tags`, and save status.
- **CodeMirror Features**: Hides raw YAML frontmatter by default, `[[` title/alias/`#heading` autocomplete, `#` tag autocomplete, `/` slash commands (`/h2`, `/todo`, `/callout`, `/embed`, `/code`, `/mermaid`, `/math`, `/query`, `/table`, `/date`, `/related`), `Ctrl+Click` wikilinks, paste/drag-and-drop image & PDF attachments (`![[file.png]]`), bright cyan Find highlight even while typing in the Find bar, and live Light/Dark theme sync.
- **Rich Preview**: Interactive checkboxes, GitHub-style Callouts (stripping duplicate `[!type]` marker), `![[Note#Heading]]` transclusion, inline image/PDF/audio/video embeds, dark/light **Mermaid** SVG diagrams (lazy-chunked), **KaTeX** math, **Dataview** live ```` ```query ```` / ```` ```dataview ```` tables, cached **Hover `[[Wikilink]]` Preview** popovers, and `@media print` PDF export stylesheet.

### Spatial Infinite Canvas (`CanvasView.tsx`)
- Pan-and-zoom dot-grid whiteboard, double-click background or `+ Card` for sticky text cards, `+ Add Note Card…` for live vault notes, resizable cards persisted to `vault/.brain/canvas.json`, color cycling, and border-anchored SVG Bezier arrows (`rectBorderPoint`) with true Bezier-midpoint `×` delete buttons (`Esc` cancels linking).

### Right Panel (`RightPanel.tsx`) & Settings (`SettingsModal.tsx`)
- **Right Panel**: Vault stats, `Links` (Outgoing + Backlinks + Unlinked Mentions with `+ link`), `Similar` (vector neighbors), `✦ Ask AI` RAG chat with clickable citations, and Live Activity Stream.
- **Settings (`Ctrl+,`)**: 4 themes, `12px–19px` editor font size slider, and live `vault/.brain/snippets.css` editor.

---

## 5. Verification Checklist
1. `pytest` passes all backend unit/API tests (CRUD, wikilink rename rewrite, 409 conflicts, security shield/locked/private, attachments, canvas, snippets, local-git status).
2. `tsc --noEmit && vite build` compiles cleanly with code-split chunks (`vendor-react`, `vendor-graph`, `vendor-codemirror`, `vendor-markdown`, `vendor-mermaid`).
3. `cargo build --release` in `src-tauri/` produces a standalone `second-brain-desktop.exe` that boots Python, waits for `/api/health`, opens cleanly, and frees port `8765` on close.
```
