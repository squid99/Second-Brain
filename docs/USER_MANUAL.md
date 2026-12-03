# Second Brain — User Manual

Welcome to **Second Brain**, your local-first, Obsidian-compatible neural knowledge graph for real-time human and AI co-editing.

Open the interactive version of this manual inside the app at any time by clicking **`?`** in the top-right bar or pressing **`?`** on your keyboard.

---

## 1. Workspace Views, Tabs & Navigation

- **4 Workspace Views** (top bar): **`Graph`** (full-screen neural graph), **`Split`** (Graph + Editor side-by-side), **`Note`** (focused Editor or two notes side-by-side), and **`Canvas`** (spatial infinite whiteboard).
- **Multi-Tab Bar**: Open multiple notes as tabs at the top of the editor. **Double-click** any tab to pin/unpin (`📌`), middle-click or click `×` (or press **`Alt+W`**) to close an unpinned tab.
- **Side-by-Side Split Note Comparison**: Click **`◫`** in the tab bar (or right-click any note in the sidebar → **`◫ Open in Split Pane`**) to edit and compare two notes side-by-side.
- **Navigation History**: Click **`←` / `→`** in the tab bar or press **`Alt+←` / `Alt+→`** to move back and forward through visited notes.
- **★ Bookmarks**: Star any note with **`☆`/`★`** in the editor header or right-click menu; starred notes stay pinned in the **`★ Bookmarks`** section at the top of the sidebar.
- **Daily Notes (`Alt+D`)**: Click **`📅`** (sidebar toolbar or tab bar) or press **`Alt+D`** to open or auto-create `Daily/YYYY-MM-DD.md`.
- **Command Palette (`Ctrl+P`) & Templates**: Press **`Ctrl+P`** (or click **`⌘P`**) to run any workspace command or insert built-in templates (*Meeting Note*, *Project Brief*, *Research / Literature Note*, *Weekly Review*) and custom `.md` templates from `vault/Templates/` with automatic `{{date}}`, `{{time}}`, and `{{title}}` expansion.

---

## 2. How to Bind One Dot (Note) to Another

Second Brain gives you **5 effortless ways** to connect notes together. Every link writes a standard Obsidian `[[Wikilink]]` into the markdown file on disk and animates a glowing edge + travelling particle across the graph.

1. **`Shift + Click` Any Two Dots on the Graph (Fastest)**: Hold **`Shift`**, click the source dot (a glowing cyan dashed tether follows your cursor), then click any target dot (including dashed ghost nodes). Press `Esc` to cancel.
2. **`🔗 Connect Dots` Button (Mouse-Only Mode)**: Click **`🔗 Connect Dots`** in the top-right Graph HUD, click a source dot, then click a target dot.
3. **Right-Click Any Dot**: Choose **`🔗 Start Link from Here`**, **`🔗 Bind Open Note → This Dot`**, **`🔗 Bind This Dot → Open Note`**, **`⟿ Highlight Shortest Path`**, **`📌 Pin / Unpin Dot`**, or **`Create Note from Ghost`**.
4. **One-Click `+ link` in the Right Panel**: Inspect **`Links` (Unlinked Mentions)** or **`Similar` (Local Vector Embedding Neighbors)** and click **`+ link`** to weave connections.
5. **Inside the Editor (`[[`)**: Type **`[[`** for live title/alias autocomplete, or **`[[Note#`** / **`[[#`** for live heading-link autocomplete.

---

## 3. Graph Physics, Color Groups & Export

- **Elastic Spring Physics**: Connected dots pull each other elastically like rubber bands when dragged; unlinked dots and separate webs can be dragged freely to any side (top, bottom, left, or right) without wandering to infinity. Use **`Alt+Click`** (or right-click → `📌 Pin Dot Here`) to lock a dot in place.
- **⚙ Graph Settings & 🎨 Color Groups**: Click **`⚙`** in the top-right Graph HUD to tune **Repel Force**, **Link Distance**, **Orphan Pull**, and **Node Spacing** live (persisted across sessions), and add custom color rules (`#tag`, `folder:Projects`, or title keyword).
- **Local Ego-Graph (`Global` / `1-Hop` / `2-Hop`)**: Isolate the neighborhood around your open note in the top-left Graph HUD.
- **⏱ Time-Travel Scrubber**: Scrub backward in time at the bottom-left of full Graph view to replay how your knowledge graph grew.
- **📷 High-Res PNG Export**: Click **`📷`** in the top-right Graph HUD to export a theme-matched `.png` snapshot of your graph.

---

## 4. Spatial Infinite Canvas (`Canvas` View)

Switch to **`Canvas`** in the top bar to organize ideas on an infinite pan-and-zoom dot-grid whiteboard (saved in Obsidian-compatible JSON Canvas format at `vault/.brain/canvas.json`):
- **Pan & Zoom**: Drag empty canvas to pan; scroll wheel or click **`+` / `−` / `Reset`** to zoom.
- **Create Cards**: Click **`+ Card`** or **double-click** anywhere on the empty canvas to drop an editable sticky card; use **`+ Add Note Card…`** to embed live vault notes.
- **Resize, Color & Connect**: Drag a card's bottom-right corner to resize (auto-saved), click **`●`** to cycle accent colors, and click **`🔗`** on two cards to draw border-anchored SVG arrows (click the red `×` midpoint button to remove an arrow, or press `Esc` to cancel linking).

---

## 5. Smart Editor, Rich Media, Dataview & Bulk Operations

- **Body-First Editing & `⋯` More Actions**: Raw YAML frontmatter is hidden by default. Use the clean Editor header for **`☆` Bookmark**, **`⌕` Find & Replace (`Ctrl+F`/`Ctrl+H`)**, **`≡` Document Outline**, **`edit | split | preview`**, **`⋯` More Actions** (*Lock*, *Private*, *Version History `↺`*, *Interactive Properties `⚙`*, *Export `.md`*, *Print/Export PDF*), and **`🗑` Trash**.
- **Interactive Visual Properties (`⋯` → `⚙ Edit Properties`)**: Add, edit, and remove typed frontmatter fields (`text`, `number`, `checkbox`, `list`) or toggle Raw YAML.
- **Paste & Drag-and-Drop Attachments**: Paste (`Ctrl+V`) screenshots or drag-and-drop PNG/JPG/GIF/WEBP/SVG/PDF/audio/video directly into the editor — saved to `vault/attachments/` and embedded inline via `![[filename]]`.
- **Mermaid Diagrams & KaTeX Math**: Fenced ```` ```mermaid ```` blocks render live dark/light SVGs; `$...$` and `$$...$$` render LaTeX formulas via KaTeX.
- **Dataview Live Query Blocks**: Fenced ```` ```query ```` or ```` ```dataview ```` blocks (or `/query`) render live clickable tables from your vault (supports `#tag`, `folder:`, `author:ai|human`, `sort:updated|title|words`, `limit:N`).
- **Hover `[[Wikilink]]` Preview**: Hover over any existing `[[wikilink]]` in Preview to peek at its excerpt without leaving your current note.
- **Autocomplete (`[[`, `#`, `/`)**: Type **`[[`** for notes/aliases/`#headings`, **`#`** for vault tags, or **`/`** at line start for `/h2`, `/todo`, `/callout`, `/embed`, `/code`, `/mermaid`, `/math`, `/query`, `/table`, `/date`, and `/related`.
- **Bulk Note Operations (`☑`)**: Click **`☑`** in the sidebar Files toolbar to multi-select notes and bulk-apply **`+ #Tag`** or bulk-move to **`🗑 Trash`**.
- **↺ Version History, Diffs & 409 Safety**: Every human or AI edit records a snapshot with line-by-line diffs and 1-click revert.

---

## 6. Tracking AI Agents, Security & Local Git Sync

- **⚡ On-Canvas AI Beacons & 📡 AI Presence Radar**: Active MCP agents (`antigravity`, `claude`, `gardener`) display rotating cyan orbital rings on nodes and appear in the bottom-right radar dock. Click any agent card to jump to its node, or toggle **`◎ Follow AI`**.
- **✦ Ask AI Co-Pilot & ✦ Gardener**: Ask questions across your vault with clickable citations in the right panel's **`✦ Ask AI`** tab, or run **`✦ Gardener`** to weave high-similarity semantic links and synthesize ghost notes.
- **🛡 AI Shield, 🔒 Lock & 👁‍🗨 Private**: Cycle **`🛡 AI: Full` → `🛡 Append` → `🔒 Read-Only`** in the top bar to sandbox all AI agents globally. Lock individual notes (`🔒`) to block AI overwrites/deletes, or mark them Private (`👁‍🗨`) to hide them completely from AI reads and search.
- **Local-Machine Vault Git Sync (`⬇ Pull` / `⬆ Push`)**: When `vault/` is initialized as a local git repository on your computer with a remote, the bottom of the left sidebar shows your branch, pending changes, **`⬇ Pull` (`Ctrl+Shift+L`)**, and **`⬆ Push` (`Ctrl+Shift+U`)**. Uses strictly your computer's local git and credentials — zero hardcoded URLs or keys in code.

---

## 7. Settings, Themes & Custom CSS (`Ctrl+,`)

Click **`⚙`** in the top bar or press **`Ctrl+,`** to customize:
- **4 Built-in Themes**: **Neural Dark**, **Midnight Obsidian**, **Cyber Emerald**, and **Daylight Light**.
- **Editor Font Size**: Live `12px`–`19px` slider.
- **Custom CSS Snippets**: Edit and live-apply `vault/.brain/snippets.css`.

---

## 8. Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl + K` | **Quick Switcher** (fuzzy title/alias + hybrid semantic search + create note) |
| `Ctrl + P` | **Command Palette & Templates** |
| `Ctrl + ,` | **Workspace Settings**, Themes & CSS Snippets |
| `Alt + D` | Open / create today's **Daily Note** (`Daily/YYYY-MM-DD`) |
| `Alt + W` | Close active unpinned **Tab** |
| `Alt + ←` / `Alt + →` | Navigate **Back / Forward** in history |
| `Ctrl + F` / `Ctrl + H` | **Find & Replace** in current note |
| `Ctrl + Shift + N` | **Quick Capture** to Ideas Inbox |
| `Ctrl + Shift + L` | **Git Pull Vault** (local computer git) |
| `Ctrl + Shift + U` | **Git Push Vault** (local computer git) |
| `Ctrl + E` | Cycle Editor mode (`edit` / `split` / `preview`) |
| `Ctrl + G` | Switch to full-screen **Graph** view |
| `?` | Open / close interactive **User Manual** |
| `Shift + Click Dot` | Start visual dot-to-dot linking on Graph |
| `Alt + Click Dot` | Pin / Unpin dot on Graph |
| `Ctrl + Click [[Link]]` | Navigate to (or create) a `[[Wikilink]]` inside the editor |
| `Esc` | Cancel dot/card linking or close open modals |
