import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { useStore } from "../store";

interface PaletteCommand {
  id: string;
  title: string;
  category: string;
  shortcut?: string;
  run: () => void | Promise<void>;
}

const BUILTIN_TEMPLATES: { name: string; body: string }[] = [
  {
    name: "Meeting Note",
    body: "## Meeting — {{date}} {{time}}\n- **Attendees**: \n- **Topic**: {{title}}\n\n### Agenda\n- \n\n### Action Items\n- [ ] \n",
  },
  {
    name: "Project Brief",
    body: "## Overview\nCreated on {{date}}.\n\n### Goals\n- \n\n### Architecture & Links\n- [[\n\n### Milestones\n- [ ] Phase 1\n",
  },
  {
    name: "Research / Literature Note",
    body: "## Source\n- **Date**: {{date}}\n- **Reference**: \n\n### Key Takeaways\n- \n\n### Connections\n- [[\n",
  },
  {
    name: "Weekly Review",
    body: "## Weekly Review ({{date}})\n\n### Wins\n- \n\n### Open Loops\n- [ ] \n\n### Next Week Focus\n- \n",
  },
];

function localDateStr(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function expandTemplate(raw: string, title: string): string {
  const now = new Date();
  const date = localDateStr(now);
  const time = now.toTimeString().slice(0, 5);
  return raw
    .replace(/\{\{\s*date\s*\}\}/gi, date)
    .replace(/\{\{\s*time\s*\}\}/gi, time)
    .replace(/\{\{\s*title\s*\}\}/gi, title);
}

export async function openOrCreateDailyNote() {
  const { open, refreshMeta, notify } = useStore.getState();
  const today = localDateStr();
  const targetId = `Daily/${today}`;
  try {
    const resolved = await api.resolve(targetId);
    if (resolved.id) {
      open(resolved.id, true);
      notify("📅 Opened Daily Note", today, "info");
      return;
    }
  } catch {
    // proceed to create
  }
  const body = `## Focus for ${today}\n- \n\n## Notes & Captures\n- \n\n## Tasks\n- [ ] \n\n#daily\n`;
  try {
    await api.folder("Daily").catch(() => {});
    const created = await api.create(today, "Daily", body);
    await refreshMeta();
    open(created.id, true);
    notify("📅 Created Daily Note", `Daily/${today}`, "success");
  } catch (e: any) {
    notify("Could not open Daily Note", e?.message || "Error", "warn");
  }
}

export default function CommandPalette({
  onCycleAiPolicy,
  onRunGardener,
  onOpenCapture,
  onOpenSettings,
}: {
  onCycleAiPolicy: () => void;
  onRunGardener: () => void;
  onOpenCapture: () => void;
  onOpenSettings: () => void;
}) {
  const notes = useStore((s) => s.notes);
  const openId = useStore((s) => s.openId);
  const secondaryNoteId = useStore((s) => s.secondaryNoteId);
  const open = useStore((s) => s.open);
  const closeTab = useStore((s) => s.closeTab);
  const togglePinTab = useStore((s) => s.togglePinTab);
  const openSecondary = useStore((s) => s.openSecondary);
  const goBack = useStore((s) => s.goBack);
  const goForward = useStore((s) => s.goForward);
  const toggleBookmark = useStore((s) => s.toggleBookmark);
  const bookmarks = useStore((s) => s.bookmarks);
  const setView = useStore((s) => s.setView);
  const set = useStore((s) => s.set);
  const notify = useStore((s) => s.notify);
  const refreshMeta = useStore((s) => s.refreshMeta);

  const [q, setQ] = useState("");
  const [selected, setSelected] = useState(0);

  const vaultTemplates = useMemo(
    () => notes.filter((n) => (n.folder || "").toLowerCase() === "templates"),
    [notes]
  );

  const applyTemplate = async (name: string, rawBody: string) => {
    const activeNote = notes.find((n) => n.id === openId);
    const expanded = expandTemplate(rawBody, activeNote?.title || name);
    if (openId) {
      window.dispatchEvent(
        new CustomEvent("editor-insert-text", { detail: { noteId: openId, text: expanded } })
      );
      notify("📄 Inserted Template", `${name} → [[${activeNote?.title || openId}]]`, "success");
    } else {
      const today = new Date().toISOString().slice(0, 10);
      const created = await api.create(`${name} ${today}`, "", expanded);
      await refreshMeta();
      open(created.id, true);
      notify("📄 Created from Template", `[[${created.title}]]`, "success");
    }
  };

  const commands = useMemo<PaletteCommand[]>(() => {
    const list: PaletteCommand[] = [
      {
        id: "daily-note",
        title: "Open Today's Daily Note",
        category: "Daily",
        shortcut: "Alt+D",
        run: () => openOrCreateDailyNote(),
      },
      {
        id: "quick-switcher",
        title: "Open Quick Switcher & Search",
        category: "Navigation",
        shortcut: "Ctrl+K",
        run: () => set({ switcher: true }),
      },
      {
        id: "quick-capture",
        title: "Quick Capture to Ideas Inbox",
        category: "Capture",
        shortcut: "Ctrl+Shift+N",
        run: () => onOpenCapture(),
      },
      {
        id: "nav-back",
        title: "Navigate Back in History",
        category: "Navigation",
        shortcut: "Alt+←",
        run: () => goBack(),
      },
      {
        id: "nav-forward",
        title: "Navigate Forward in History",
        category: "Navigation",
        shortcut: "Alt+→",
        run: () => goForward(),
      },
      {
        id: "view-graph",
        title: "Switch View: Graph Only",
        category: "Workspace",
        shortcut: "Ctrl+G",
        run: () => setView("graph"),
      },
      {
        id: "view-split",
        title: "Switch View: Graph + Editor Split",
        category: "Workspace",
        run: () => setView("split"),
      },
      {
        id: "view-note",
        title: "Switch View: Focused Note Editor",
        category: "Workspace",
        run: () => setView("note"),
      },
      {
        id: "view-canvas",
        title: "Switch View: Spatial Infinite Canvas",
        category: "Workspace",
        run: () => setView("canvas"),
      },
      {
        id: "open-settings",
        title: "Open Workspace Settings, Themes & CSS Snippets",
        category: "Settings",
        shortcut: "Ctrl+,",
        run: () => onOpenSettings(),
      },
      {
        id: "vault-pull",
        title: "Git Pull Vault (local computer git)",
        category: "Git Sync",
        shortcut: "Ctrl+Shift+L",
        run: () => window.dispatchEvent(new CustomEvent("vault-git-pull")),
      },
      {
        id: "vault-push",
        title: "Git Push Vault (local computer git)",
        category: "Git Sync",
        shortcut: "Ctrl+Shift+U",
        run: () => window.dispatchEvent(new CustomEvent("vault-git-push")),
      },
      {
        id: "run-gardener",
        title: "Run ✦ Autonomous Gardener Agent",
        category: "AI",
        run: () => onRunGardener(),
      },
      {
        id: "cycle-shield",
        title: "Cycle 🛡 AI Shield Policy (Full / Append / Read-Only)",
        category: "Security",
        run: () => onCycleAiPolicy(),
      },
      {
        id: "open-help",
        title: "Open User Manual & Shortcuts",
        category: "Help",
        shortcut: "?",
        run: () => set({ helpOpen: true }),
      },
    ];

    if (openId) {
      const starred = bookmarks.includes(openId);
      list.unshift(
        {
          id: "toggle-bookmark",
          title: starred ? "Remove Current Note from Bookmarks" : "★ Bookmark / Star Current Note",
          category: "Note",
          run: () => {
            toggleBookmark(openId);
            notify(starred ? "Removed Bookmark" : "★ Bookmarked Note", openId, "info");
          },
        },
        {
          id: "pin-tab",
          title: "Pin / Unpin Active Tab",
          category: "Tabs",
          run: () => togglePinTab(openId),
        },
        {
          id: "close-tab",
          title: "Close Active Tab",
          category: "Tabs",
          shortcut: "Alt+W",
          run: () => closeTab(openId),
        },
        {
          id: "split-compare",
          title: secondaryNoteId
            ? "Close Side-by-Side Comparison Pane"
            : "Compare Current Note Side-by-Side (Split Pane)",
          category: "Workspace",
          run: () => {
            if (secondaryNoteId) {
              openSecondary(null);
            } else {
              const other = notes.find((n) => n.id !== openId)?.id ?? openId;
              openSecondary(other);
              setView("note");
            }
          },
        }
      );
    }

    for (const tpl of BUILTIN_TEMPLATES) {
      list.push({
        id: `tpl-builtin-${tpl.name}`,
        title: `Insert Template: ${tpl.name}`,
        category: "Template",
        run: () => applyTemplate(tpl.name, tpl.body),
      });
    }

    for (const vt of vaultTemplates) {
      list.push({
        id: `tpl-vault-${vt.id}`,
        title: `Insert Vault Template: ${vt.title}`,
        category: "Template",
        run: async () => {
          const full = await api.note(vt.id, false);
          await applyTemplate(vt.title, full.body);
        },
      });
    }

    const term = q.trim().toLowerCase();
    if (!term) return list;
    return list.filter(
      (c) =>
        c.title.toLowerCase().includes(term) ||
        c.category.toLowerCase().includes(term)
    );
  }, [
    q,
    openId,
    secondaryNoteId,
    bookmarks,
    notes,
    vaultTemplates,
    set,
    setView,
    goBack,
    goForward,
    closeTab,
    togglePinTab,
    openSecondary,
    toggleBookmark,
    notify,
    onCycleAiPolicy,
    onRunGardener,
    onOpenCapture,
  ]);

  useEffect(() => {
    setSelected(0);
  }, [q]);

  const execute = (cmd: PaletteCommand | undefined) => {
    if (!cmd) return;
    set({ paletteOpen: false });
    void cmd.run();
  };

  return (
    <div className="modal-backdrop" onClick={() => set({ paletteOpen: false })}>
      <div className="switcher-card" onClick={(e) => e.stopPropagation()}>
        <input
          className="switcher-input"
          autoFocus
          placeholder="Type a command, template, or action… (Ctrl+P)"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSelected((s) => Math.min(commands.length - 1, s + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSelected((s) => Math.max(0, s - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              execute(commands[selected]);
            } else if (e.key === "Escape") {
              set({ paletteOpen: false });
            }
          }}
        />
        <div className="switcher-list">
          {commands.length === 0 ? (
            <div style={{ padding: 14, color: "var(--text-faint)", textAlign: "center" }}>
              No matching commands
            </div>
          ) : (
            commands.map((cmd, idx) => (
              <div
                key={cmd.id}
                className={`switcher-item ${idx === selected ? "selected" : ""}`}
                onMouseEnter={() => setSelected(idx)}
                onClick={() => execute(cmd)}
              >
                <div className="switcher-item-main">
                  <div className="switcher-item-title">{cmd.title}</div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                  <span className="badge" style={{ fontSize: 10 }}>
                    {cmd.category}
                  </span>
                  {cmd.shortcut && <span className="kbd">{cmd.shortcut}</span>}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
