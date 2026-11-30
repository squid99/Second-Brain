# Second Brain — User Manual

Welcome to **Second Brain**, your local-first, Obsidian-compatible neural knowledge graph for real-time human and AI co-editing.

You can open the interactive version of this manual inside the app at any time by clicking **`? Manual`** in the top-right bar or pressing **`?`** on your keyboard.

---

## 1. How to Bind One Dot (Note) to Another

Second Brain gives you **5 effortless ways** to connect notes together. Every link writes a standard Obsidian `[[Wikilink]]` into the markdown file on disk and animates a glowing edge + travelling particle across the graph.

### Method 1: `Shift + Click` Any Two Dots on the Graph (Fastest)
1. Hold **`Shift`** and click the **source dot** on the 2D graph canvas.
2. A glowing cyan dashed tether line will attach from that dot to your mouse cursor, and a floating banner at the top of the graph will say:
   `🔗 Binding from [[Source Note]] → Click any target dot`.
3. Click any **target dot** (including a dashed ghost node!) to bind them. A toast notification (`🔗 Linked dots`) confirms the connection.
4. Press `Esc` or click `Cancel` to abort at any time.

### Method 2: `🔗 Connect Dots` Button (Mouse-Only Mode)
1. Click **`🔗 Connect Dots`** in the top-right HUD of the graph canvas.
2. Click your **source dot**, then click your **target dot**.

### Method 3: Right-Click Any Dot on the Graph
Right-click any node on the graph canvas to open the **Graph Context Menu**:
- **`🔗 Start Link from Here`**: Starts the visual cyan tether line from that node.
- **`🔗 Bind Open Note → This Dot`**: Immediately links your currently open note in the editor to the right-clicked dot in one click.
- **`🔗 Bind This Dot → Open Note`**: Immediately links the right-clicked dot to your currently open note.
- **`Create Note from Ghost`**: Materializes a dashed ghost node into a real markdown file.

### Method 4: One-Click `+ link` in the Right Panel (`Links` & `Similar` Tabs)
When a note is open, inspect the top-right **Connections** section:
- **`Links` tab → Unlinked Mentions**: Lists other notes that mention the current note's title or alias in plain text without linking yet. Click **`+ link`** to convert the mention into a link.
- **`Similar` tab → Semantically Similar Notes**: Uses local `BAAI/bge-small-en-v1.5` vector embeddings to rank the top 6 conceptual neighbors (`85%`, `78%`, etc.). Click **`+ link`** next to any unlinked neighbor to weave it into your note.

### Method 5: `[[` Autocomplete Inside the Editor
While typing in the CodeMirror editor, type **`[[`** to trigger a live popup of all note titles and aliases. Select an entry and press `Enter` — the graph edge appears automatically when autosave fires 800 ms later.

---

## 2. Tracking AI Position & Live Operations

Second Brain is built so you never have to guess where an AI agent (`antigravity`, `claude-code`, `claude-desktop`, or the built-in `gardener`) is working or what it is changing.

1. **On-Canvas AI Beacons (`⚡ agent · action`)**:
   - Whenever an AI agent touches a note, that dot displays a **rotating cyan orbital ring** and a floating pill directly above it showing the agent's name and current operation (e.g., `⚡ gardener · thinking`, `⚡ claude · editing`, `⚡ antigravity · reading`).
2. **Persistent `AI PRESENCE RADAR` Dock (Bottom-Right of Graph)**:
   - Always visible in the bottom-right corner of the graph canvas.
   - Lists every active AI agent, its current action badge (`reading`, `editing`, `created`, `linked`, `searching`, `thinking`, `idle`), relative timestamp, exact node location (`at: [[Note Title]]`), and a live preview of its thought or link operation.
   - **Click any agent card** in the radar to glide the graph camera directly to that AI's node and open the note.
3. **`◎ Follow AI` Camera Toggle**:
   - Click **`◎ Follow AI`** in the top bar to put the camera in autopilot — whenever an AI agent reads, edits, or creates a note, the graph camera smoothly pans and zooms to follow the AI in real time.
4. **`✦ Gardener` Autonomous Agent**:
   - Click **`✦ Gardener`** in the top bar to trigger an autonomous pass over your vault. The Gardener scans for high-similarity unlinked note pairs using vector embeddings, weaves missing `[[wikilinks]]`, animates violet link particles across the graph, and posts a full reasoning summary to the Live Activity feed and Toast notifications.

---

## 3. Graph Navigation & Visual Language

| Visual Element | Meaning |
|---|---|
| **Violet Node Core** | Originally authored by an AI agent (`author: ai`). |
| **Teal/White Node Core** | Originally authored by you (`author: human`). |
| **Dashed Hollow Node** | **Ghost Node** — a `[[Wikilink]]` target that doesn't exist as a `.md` file yet. Click it to create the note! |
| **White Outer Ring** | The currently open note in the editor. |
| **Cyan Ring Pulse** | Note is being read (`note.read` — large cyan ring for AI, compact teal ring for human). |
| **Amber Radial Bloom** | Note was just created or updated (`note.created` / `note.updated`). |
| **Violet Edge + Particle** | Link created (`link.created`) with a glowing particle travelling `source → target`. |
| **Colored Nebula Halos** | Folder clusters (`CONCEPTS` cyan, `PROJECTS` violet, `META` teal, `INBOX` amber). Toggle via **`◌ Clusters`**. |

### Local Ego-Graph (`Global` / `1-Hop` / `2-Hop`)
In the top-left HUD of the graph canvas, switch **Scope** from `Global` to **`1-Hop`** or **`2-Hop`** to isolate only the immediate neighborhood around your currently open note. Click **`⛶ Fit`** anytime to recenter the graph in your viewport.

---

## 4. Smart Editor, Autocomplete & Safety

- **Body-First View & `⚙ Props` Drawer**:
  - Raw YAML frontmatter is hidden by default so line 1 starts cleanly at your Markdown title.
  - Click **`⚙ Props`** in the editor header to inspect file path, word count, content hash, `aliases`, AI-attributed `ai_links`, or toggle **Raw YAML** editing on/off.
- **3 Autocomplete Triggers in CodeMirror**:
  - **`[[`** — Autocomplete note titles and aliases.
  - **`#`** — Autocomplete existing hierarchical vault tags with note counts.
  - **`/`** *(at the start of a line)* — Slash commands: `/h2`, `/todo`, `/callout`, `/code`, `/table`, `/date`, `/related`.
- **Inline Rename (with Vault-Wide Link Rewriting)**:
  - Click the note title at the top of the editor (or right-click a note in the left sidebar → `Rename…`) to rename it. Every `[[wikilink]]` pointing to that note across your entire vault is automatically updated, preserving `#headings` and `|aliases`.
- **Soft Trash & 1-Click Restore**:
  - Clicking **`🗑`** moves a note to `vault/.trash/`. Expand **`🗑 Trash (N)`** at the bottom of the left sidebar to restore any deleted note in one click.
- **800 ms Autosave & 409 Conflict Protection**:
  - Changes save automatically 800 ms after you stop typing. If an AI agent or external editor modifies the open note while you have unsaved edits, an amber conflict banner lets you choose **Load theirs** or **Keep mine**.

---

## 5. Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl + K` | Open **Quick Switcher** (instant fuzzy title/alias match + hybrid semantic search + create note). |
| `Ctrl + Shift + N` | Open **Quick Capture** modal (appends timestamped thought directly to `Inbox/Ideas Inbox`). |
| `Ctrl + E` | Toggle Editor mode (`edit` ↔ `preview` in Split view; `edit` ↔ `preview` ↔ `split` in Note view). |
| `Ctrl + G` | Switch workspace to full-screen **Graph** view. |
| `?` | Open / close the interactive **User Manual** modal. |
| `Shift + Click Dot` | Start interactive dot-to-dot binding on the graph canvas. |
| `Ctrl + Click [[Link]]` | Navigate to (or create) a `[[Wikilink]]` target inside the CodeMirror editor. |
| `Esc` | Cancel active dot-binding tether or close open modals. |
