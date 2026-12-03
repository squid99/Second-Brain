import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { useStore } from "./store";
import type { AIPolicy } from "./types";
import GraphView from "./components/GraphView";
import CanvasView from "./components/CanvasView";
import Editor from "./components/Editor";
import Sidebar from "./components/Sidebar";
import RightPanel from "./components/RightPanel";
import QuickSwitcher from "./components/QuickSwitcher";
import CommandPalette, { openOrCreateDailyNote } from "./components/CommandPalette";
import SettingsModal, { applyThemeAndFont, injectCustomCss, type ThemeId } from "./components/SettingsModal";
import PromptModal from "./components/PromptModal";

type DragTarget = "left" | "right" | "split" | null;
type ManualTab = "linking" | "ai" | "editor" | "shortcuts";

export default function App() {
  const conn = useStore((s) => s.conn);
  const index = useStore((s) => s.index);
  const filters = useStore((s) => s.filters);
  const setFilters = useStore((s) => s.setFilters);
  const followAI = useStore((s) => s.followAI);
  const view = useStore((s) => s.view);
  const setView = useStore((s) => s.setView);
  const openId = useStore((s) => s.openId);
  const secondaryNoteId = useStore((s) => s.secondaryNoteId);
  const openTabs = useStore((s) => s.openTabs);
  const pinnedTabs = useStore((s) => s.pinnedTabs);
  const navHistory = useStore((s) => s.navHistory);
  const navIndex = useStore((s) => s.navIndex);
  const notes = useStore((s) => s.notes);
  const open = useStore((s) => s.open);
  const closeTab = useStore((s) => s.closeTab);
  const togglePinTab = useStore((s) => s.togglePinTab);
  const openSecondary = useStore((s) => s.openSecondary);
  const goBack = useStore((s) => s.goBack);
  const goForward = useStore((s) => s.goForward);
  const switcher = useStore((s) => s.switcher);
  const paletteOpen = useStore((s) => s.paletteOpen);
  const helpOpen = useStore((s) => s.helpOpen);
  const toasts = useStore((s) => s.toasts);
  const notify = useStore((s) => s.notify);
  const dismissToast = useStore((s) => s.dismissToast);
  const set = useStore((s) => s.set);
  const refreshMeta = useStore((s) => s.refreshMeta);

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(240);
  const [rightWidth, setRightWidth] = useState(310);
  const [splitRatio, setSplitRatio] = useState(0.46);
  const [dragTarget, setDragTarget] = useState<DragTarget>(null);
  const centerRef = useRef<HTMLElement | null>(null);

  // Quick Capture modal, Settings modal, Gardener runner, User Manual tab, AI Sandbox Policy & Web-only Desktop Download
  const [captureOpen, setCaptureOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [captureText, setCaptureText] = useState("");
  const [gardenerBusy, setGardenerBusy] = useState(false);
  const [manualTab, setManualTab] = useState<ManualTab>("linking");
  const [aiPolicy, setAiPolicy] = useState<AIPolicy>("full");
  const isTauri =
    typeof location !== "undefined" &&
    (location.hostname === "tauri.localhost" || location.protocol === "tauri:");
  const [desktopExeReady, setDesktopExeReady] = useState(false);

  useEffect(() => {
    // Restore saved theme, editor font size, and vault CSS snippets on startup
    const savedTheme = (localStorage.getItem("sb_theme") as ThemeId) || "neural";
    const savedFont = Number(localStorage.getItem("sb_font_size")) || 14;
    applyThemeAndFont(savedTheme, savedFont);
    api
      .getSnippets()
      .then((res) => {
        if (res?.css) injectCustomCss(res.css);
      })
      .catch(() => {});

    api
      .getSecurity()
      .then((res) => {
        if (res?.ai_policy) setAiPolicy(res.ai_policy);
      })
      .catch(() => {});
    if (!isTauri) {
      fetch("/api/desktop/status")
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d?.available) setDesktopExeReady(true);
        })
        .catch(() => {});
    }
  }, [isTauri]);

  const cycleAiPolicy = async () => {
    const order: AIPolicy[] = ["full", "append_only", "read_only"];
    const next = order[(order.indexOf(aiPolicy) + 1) % order.length];
    try {
      const res = await api.setSecurity(next);
      setAiPolicy(res.ai_policy);
      const desc =
        res.ai_policy === "full"
          ? "AI agents have full read/write access (except locked/private notes)"
          : res.ai_policy === "append_only"
          ? "AI agents can only append or link — overwrites & deletes blocked"
          : "AI agents are strictly Read-Only across the entire vault";
      notify(`🛡 AI Shield: ${res.ai_policy.toUpperCase()}`, desc, "info");
    } catch (e: any) {
      notify("Could not update AI policy", e?.message || "Error", "warn");
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      const inInput =
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        (e.target as HTMLElement | null)?.isContentEditable;

      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        setCaptureOpen((v) => !v);
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("vault-git-pull"));
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "u") {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("vault-git-push"));
      } else if ((e.ctrlKey || e.metaKey) && e.key === ",") {
        e.preventDefault();
        setSettingsOpen((v) => !v);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "p") {
        e.preventDefault();
        set({ paletteOpen: !useStore.getState().paletteOpen, switcher: false });
      } else if (e.altKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        void openOrCreateDailyNote();
      } else if (e.altKey && e.key.toLowerCase() === "w") {
        e.preventDefault();
        const st = useStore.getState();
        if (st.openId && !st.pinnedTabs.includes(st.openId)) {
          st.closeTab(st.openId);
        }
      } else if (e.altKey && e.key === "ArrowLeft") {
        e.preventDefault();
        useStore.getState().goBack();
      } else if (e.altKey && e.key === "ArrowRight") {
        e.preventDefault();
        useStore.getState().goForward();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        set({ switcher: !useStore.getState().switcher, paletteOpen: false });
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "g") {
        e.preventDefault();
        setView("graph");
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "e") {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("toggle-editor-mode"));
      } else if (!inInput && e.key === "?") {
        e.preventDefault();
        set({ helpOpen: !useStore.getState().helpOpen });
      } else if (e.key === "Escape") {
        if (useStore.getState().switcher) set({ switcher: false });
        if (useStore.getState().paletteOpen) set({ paletteOpen: false });
        if (useStore.getState().helpOpen) set({ helpOpen: false });
        setSettingsOpen(false);
        setCaptureOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [set, setView]);

  useEffect(() => {
    if (!dragTarget) return;
    const onMove = (e: MouseEvent) => {
      if (dragTarget === "left") {
        setSidebarWidth(Math.max(180, Math.min(440, e.clientX)));
      } else if (dragTarget === "right") {
        setRightWidth(Math.max(230, Math.min(500, window.innerWidth - e.clientX)));
      } else if (dragTarget === "split" && centerRef.current) {
        const rect = centerRef.current.getBoundingClientRect();
        if (rect.width > 100) {
          const r = (e.clientX - rect.left) / rect.width;
          setSplitRatio(Math.max(0.24, Math.min(0.76, r)));
        }
      }
    };
    const onUp = () => setDragTarget(null);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [dragTarget]);

  const handleQuickCapture = async () => {
    const text = captureText.trim();
    if (!text) return;
    const stamp = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const entry = `\n- **[${stamp}]** ${text}`;
    try {
      await api.appendNote("Inbox/Ideas Inbox", entry);
    } catch {
      await api.create("Ideas Inbox", "Inbox", `# Ideas Inbox\n${entry}`);
    }
    setCaptureText("");
    setCaptureOpen(false);
    notify("Captured to Ideas Inbox", text.slice(0, 80), "success");
    await refreshMeta();
  };

  const handleRunGardener = async () => {
    if (gardenerBusy) return;
    setGardenerBusy(true);
    try {
      const res = await api.runGardener(false, 0.58, 3);
      const count = res?.linked?.length ?? 0;
      notify(
        "✦ Gardener pass complete",
        count > 0
          ? `Wove ${count} new semantic link(s)`
          : "All high-similarity notes are already linked",
        "ai"
      );
      await refreshMeta();
    } catch {
      notify("Gardener error", "Could not run Gardener pass", "warn");
    } finally {
      setGardenerBusy(false);
    }
  };

  const rawEmbedName = index?.embedder ? index.embedder.replace("fastembed:", "") : "embedder";
  const shortEmbed = rawEmbedName.includes("bge-small")
    ? "bge-small"
    : rawEmbedName.split("/").pop() || rawEmbedName;
  const indexLabel = !index
    ? "indexing…"
    : index.state === "indexing"
    ? `${shortEmbed} (${index.done ?? 0}/${index.total ?? 0})`
    : `${shortEmbed} · ready`;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <button
            className={`btn ${sidebarOpen ? "active" : ""}`}
            onClick={() => setSidebarOpen((v) => !v)}
            title="Toggle Left Sidebar"
          >
            ☰
          </button>
          <div className="brand">
            <span className="brand-orb" />
            <span>SECOND BRAIN</span>
          </div>
          <div className="conn-pill" title={`WebSocket: ${conn}`}>
            <span className={`conn-dot ${conn}`} />
            <span>{conn}</span>
          </div>
          <div className="index-badge" title={`Semantic Index: ${rawEmbedName}`}>
            {indexLabel}
          </div>
        </div>

        <div className="topbar-center">
          <button
            className={`btn ${filters.orphans ? "active" : ""}`}
            onClick={() => setFilters({ orphans: !filters.orphans })}
            title="Show/Hide Orphan Notes"
          >
            Orphans
          </button>
          <button
            className={`btn ${filters.ghosts ? "active" : ""}`}
            onClick={() => setFilters({ ghosts: !filters.ghosts })}
            title="Show/Hide Ghost Links"
          >
            Ghosts
          </button>
          <div className="seg-group" title="Filter by Author">
            {(["all", "ai", "human"] as const).map((a) => (
              <button
                key={a}
                className={`seg-btn ${filters.author === a ? "active" : ""}`}
                onClick={() => setFilters({ author: a })}
              >
                {a === "all" ? "All" : a === "ai" ? "AI" : "Human"}
              </button>
            ))}
          </div>
          {filters.tag && (
            <button
              className="btn cyan active"
              onClick={() => setFilters({ tag: null })}
              title="Clear tag filter"
            >
              #{filters.tag} ✕
            </button>
          )}
          <button
            className={`btn cyan ${followAI ? "active" : ""}`}
            onClick={() => set({ followAI: !followAI })}
            title="Camera follows live AI operations"
          >
            ◎ Follow AI
          </button>
          <button
            className={`btn ${gardenerBusy ? "active" : ""}`}
            onClick={handleRunGardener}
            title="Run Autonomous Gardener Agent to weave high-similarity semantic links"
          >
            {gardenerBusy ? "✦ Gardening…" : "✦ Gardener"}
          </button>
          <button
            className={`btn ${aiPolicy !== "full" ? "cyan active" : ""}`}
            onClick={cycleAiPolicy}
            title="Click to cycle AI Sandbox Policy: Full Access → Append-Only → Read-Only"
          >
            {aiPolicy === "full"
              ? "🛡 AI: Full"
              : aiPolicy === "append_only"
              ? "🛡 Append"
              : "🔒 Read-Only"}
          </button>
        </div>

        <div className="topbar-right">
          <button
            className="btn"
            onClick={() => setCaptureOpen(true)}
            title="Quick Capture to Ideas Inbox (Ctrl+Shift+N)"
          >
            <span>+ Capture</span>
          </button>
          <div className="seg-group">
            {(["graph", "split", "note", "canvas"] as const).map((v) => (
              <button
                key={v}
                className={`seg-btn ${view === v ? "active" : ""}`}
                onClick={() => setView(v)}
              >
                {v === "graph" ? "Graph" : v === "split" ? "Split" : v === "note" ? "Note" : "Canvas"}
              </button>
            ))}
          </div>
          <button className="btn" onClick={() => set({ switcher: true })} title="Quick Switcher & Semantic Search (Ctrl+K)">
            <span className="kbd">Ctrl+K</span>
          </button>
          {!isTauri && (
            <button
              className="btn teal active"
              onClick={() => {
                if (desktopExeReady) {
                  notify("⬇ Downloading Desktop App", "Second-Brain-Desktop.exe (Tauri v2)", "success");
                  window.location.href = "/api/desktop/download";
                } else {
                  window.open("https://github.com/squid99/Second-Brain", "_blank", "noopener");
                }
              }}
              title={
                desktopExeReady
                  ? "Download the native Windows Tauri desktop app (.exe)"
                  : "Get the Second Brain desktop app on GitHub"
              }
            >
              ⬇ App
            </button>
          )}
          <button
            className={`btn ${settingsOpen ? "active" : ""}`}
            onClick={() => setSettingsOpen((v) => !v)}
            title="Workspace Settings, Themes & CSS Snippets (Ctrl+,)"
          >
            ⚙
          </button>
          <button
            className={`btn ${helpOpen ? "active" : ""}`}
            onClick={() => set({ helpOpen: !helpOpen })}
            title="Open User Manual & Shortcuts (?)"
          >
            ?
          </button>
          <button
            className={`btn ${rightOpen ? "active" : ""}`}
            onClick={() => setRightOpen((v) => !v)}
            title="Toggle Connections & Activity Panel"
          >
            ◫
          </button>
        </div>
      </header>

      <div className="workspace">
        {sidebarOpen && (
          <>
            <div className="sidebar" style={{ width: sidebarWidth }}>
              <Sidebar />
            </div>
            <div
              className={`resizer ${dragTarget === "left" ? "dragging" : ""}`}
              onMouseDown={() => setDragTarget("left")}
            />
          </>
        )}

        <main className="center-stage" ref={centerRef}>
          {view === "canvas" && <CanvasView />}
          {(view === "graph" || view === "split") && (
            <div
              className="pane-graph"
              style={
                view === "split"
                  ? { flex: `0 0 ${Math.round(splitRatio * 100)}%` }
                  : undefined
              }
            >
              <GraphView />
              {view === "graph" && (
                <div className="graph-legend">
                  <span className="legend-item">
                    <span className="note-dot ai" /> AI
                  </span>
                  <span className="legend-item">
                    <span className="note-dot human" /> Human
                  </span>
                  <span className="legend-item" style={{ color: "#22d3ee" }}>
                    ○ Read
                  </span>
                  <span className="legend-item" style={{ color: "#fbbf24" }}>
                    ● Write
                  </span>
                  <span className="legend-item" style={{ color: "#a78bfa" }}>
                    ⎯ Link
                  </span>
                </div>
              )}
            </div>
          )}

          {view === "split" && (
            <div
              className={`resizer ${dragTarget === "split" ? "dragging" : ""}`}
              onMouseDown={() => setDragTarget("split")}
              title="Drag to resize Graph / Editor split"
            />
          )}

          {(view === "split" || view === "note") && (
            <div className="pane-editor">
              {/* Multi-Tab Bar + Navigation History + Daily/Split/Palette actions */}
              <div className="editor-tabbar">
                <div className="tabbar-nav">
                  <button
                    className="tabbar-icon-btn"
                    disabled={navIndex <= 0}
                    onClick={goBack}
                    title="Navigate Back (Alt+←)"
                  >
                    ←
                  </button>
                  <button
                    className="tabbar-icon-btn"
                    disabled={navIndex >= navHistory.length - 1}
                    onClick={goForward}
                    title="Navigate Forward (Alt+→)"
                  >
                    →
                  </button>
                </div>
                <div className="tabbar-tabs">
                  {openTabs.map((tid) => {
                    const tNote = notes.find((n) => n.id === tid);
                    const label = tNote?.title || tid.split("/").pop() || tid;
                    const isActive = openId === tid;
                    const isPinned = pinnedTabs.includes(tid);
                    return (
                      <div
                        key={tid}
                        className={`editor-tab ${isActive ? "active" : ""} ${isPinned ? "pinned" : ""}`}
                        onClick={() => open(tid, true)}
                        onDoubleClick={() => togglePinTab(tid)}
                        onMouseDown={(e) => {
                          if (e.button === 1 && !isPinned) {
                            e.preventDefault();
                            closeTab(tid);
                          }
                        }}
                        title={`${label}${isPinned ? " (Pinned · double-click to unpin)" : " · double-click to pin"}`}
                      >
                        {isPinned && <span style={{ fontSize: 10 }}>📌</span>}
                        <span className="editor-tab-label">{label}</span>
                        {!isPinned && (
                          <button
                            className="editor-tab-close"
                            onClick={(e) => {
                              e.stopPropagation();
                              closeTab(tid);
                            }}
                            title="Close tab"
                          >
                            ×
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
                <div className="tabbar-actions">
                  <button
                    className="tabbar-icon-btn"
                    onClick={() => void openOrCreateDailyNote()}
                    title="Open Today's Daily Note (Alt+D)"
                  >
                    📅
                  </button>
                  {openId && (
                    <button
                      className={`tabbar-icon-btn ${secondaryNoteId ? "active" : ""}`}
                      onClick={() => {
                        if (secondaryNoteId) {
                          openSecondary(null);
                        } else {
                          const other =
                            openTabs.find((t) => t !== openId) ||
                            notes.find((n) => n.id !== openId)?.id ||
                            openId;
                          openSecondary(other);
                          setView("note");
                        }
                      }}
                      title={
                        secondaryNoteId
                          ? "Close Side-by-Side Comparison Pane"
                          : "Compare Two Notes Side-by-Side"
                      }
                    >
                      ◫
                    </button>
                  )}
                  <button
                    className="tabbar-icon-btn"
                    onClick={() => set({ paletteOpen: true })}
                    title="Command Palette & Templates (Ctrl+P)"
                  >
                    ⌘P
                  </button>
                </div>
              </div>

              {openId ? (
                secondaryNoteId && view === "note" ? (
                  <div className="split-editors">
                    <div className="split-editor-pane">
                      <Editor noteId={openId} />
                    </div>
                    <div className="split-editor-pane secondary">
                      <Editor
                        noteId={secondaryNoteId}
                        isSecondary
                        onCloseSecondary={() => openSecondary(null)}
                      />
                    </div>
                  </div>
                ) : (
                  <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
                    <Editor noteId={openId} />
                  </div>
                )
              ) : (
                <div
                  style={{
                    flex: 1,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    color: "var(--text-faint)",
                  }}
                >
                  Select a node, press Ctrl+K to open a note, or Ctrl+P for Command Palette
                </div>
              )}
            </div>
          )}
        </main>

        {rightOpen && (
          <>
            <div
              className={`resizer ${dragTarget === "right" ? "dragging" : ""}`}
              onMouseDown={() => setDragTarget("right")}
            />
            <div style={{ width: rightWidth, height: "100%", display: "flex" }}>
              <RightPanel />
            </div>
          </>
        )}
      </div>

      {switcher && <QuickSwitcher />}
      {paletteOpen && (
        <CommandPalette
          onCycleAiPolicy={cycleAiPolicy}
          onRunGardener={handleRunGardener}
          onOpenCapture={() => setCaptureOpen(true)}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      )}
      {settingsOpen && <SettingsModal onClose={() => setSettingsOpen(false)} />}
      <PromptModal />

      {/* Quick Capture Modal */}
      {captureOpen && (
        <div
          className="modal-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setCaptureOpen(false);
          }}
        >
          <div className="switcher-card">
            <div
              style={{
                padding: "10px 16px",
                borderBottom: "1px solid var(--border)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                fontSize: 12,
                color: "var(--text-dim)",
              }}
            >
              <span>Quick Capture → [[Inbox/Ideas Inbox]]</span>
              <span className="kbd">Enter to save · Esc to close</span>
            </div>
            <input
              className="switcher-input"
              placeholder="Jot down a thought, task, or [[wikilink]]…"
              value={captureText}
              onChange={(e) => setCaptureText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleQuickCapture();
                } else if (e.key === "Escape") {
                  setCaptureOpen(false);
                }
              }}
              autoFocus
            />
            <div
              style={{
                padding: "8px 14px",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <button
                className="btn"
                onClick={() => {
                  setCaptureOpen(false);
                  open("Inbox/Ideas Inbox", true);
                }}
              >
                Open Ideas Inbox
              </button>
              <button className="btn active" onClick={handleQuickCapture}>
                Append to Inbox
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Interactive User Manual Modal (? Manual) */}
      {helpOpen && (
        <div
          className="modal-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) set({ helpOpen: false });
          }}
        >
          <div className="manual-card">
            <div className="manual-header">
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span className="brand-orb" />
                <strong style={{ fontSize: 15, color: "#fff" }}>
                  Second Brain — Interactive User Manual
                </strong>
              </div>
              <button className="btn" onClick={() => set({ helpOpen: false })}>
                Close (Esc)
              </button>
            </div>

            <div className="manual-tabs">
              {(
                [
                  ["linking", "🔗 Binding Dots & Graph"],
                  ["ai", "⚡ AI Radar & Gardener"],
                  ["editor", "✎ Editor & Autocomplete"],
                  ["shortcuts", "⌨ Shortcuts & Reference"],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  className={`btn ${manualTab === k ? "cyan active" : ""}`}
                  onClick={() => setManualTab(k)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="manual-body">
              {manualTab === "linking" && (
                <>
                  <h3 style={{ marginTop: 0, color: "#fff" }}>
                    5 Easy Ways to Bind One Dot to Another
                  </h3>
                  <div className="manual-grid">
                    <div className="manual-box">
                      <h4>1. Shift + Click Any Two Dots</h4>
                      <p>
                        Hold <span className="kbd">Shift</span> and click any source dot on the
                        graph. A glowing cyan tether line follows your cursor — click any target
                        dot to bind them immediately!
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>2. 🔗 Connect Dots Mode (Graph HUD)</h4>
                      <p>
                        Click <strong>🔗 Connect Dots</strong> in the top-right of the graph canvas.
                        Click a source dot, then click a target dot — no keyboard needed.
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>3. Right-Click Any Dot on the Graph</h4>
                      <p>
                        Right-click any node to open the Graph Context Menu: choose{" "}
                        <strong>🔗 Start Link from Here</strong> or{" "}
                        <strong>🔗 Bind Open Note → This Dot</strong> in one click.
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>4. One-Click "+ link" in Right Panel</h4>
                      <p>
                        In the top-right <strong>Links</strong> (Unlinked Mentions) or{" "}
                        <strong>Similar</strong> (Semantic Neighbors) tabs, click{" "}
                        <strong>+ link</strong> next to any note.
                      </p>
                    </div>
                  </div>
                  <p style={{ color: "var(--text-dim)", fontSize: 12 }}>
                    <strong>5. Inside the Editor:</strong> Type <code>[[</code> anywhere in the
                    note body to open live title/alias autocomplete. Selecting a note inserts{" "}
                    <code>[[Note Title]]</code> and spawns the graph edge on autosave.
                  </p>
                </>
              )}

              {manualTab === "ai" && (
                <>
                  <h3 style={{ marginTop: 0, color: "#fff" }}>
                    Tracking AI Agents & Autonomous Gardening
                  </h3>
                  <div className="manual-grid">
                    <div className="manual-box">
                      <h4>⚡ On-Canvas AI Beacons</h4>
                      <p>
                        Whenever an AI agent (<code>claude</code>, <code>antigravity</code>,{" "}
                        <code>gardener</code>) reads, edits, links, or thinks about a note, a
                        rotating cyan orbital ring and <code>⚡ agent · action</code> badge appear
                        directly above that node.
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>📡 AI Presence Radar Dock</h4>
                      <p>
                        Located at the bottom-right of the graph canvas. Shows every active AI
                        agent, what it is doing right now, and which note it is on.{" "}
                        <strong>Click any agent card</strong> to jump the camera to its position.
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>🛡 AI Shield, 🔒 Lock & 👁‍🗨 Private</h4>
                      <p>
                        Toggle <strong>🛡 AI: Full / Append / Read-Only</strong> in the top bar to
                        sandbox all MCP agents globally. Lock individual notes with{" "}
                        <strong>🔒</strong> (blocks AI overwrites/deletes) or mark them{" "}
                        <strong>👁‍🗨 Private</strong> (hidden completely from AI).
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>✦ Ask AI Co-Pilot & Gardener</h4>
                      <p>
                        Use the <strong>✦ Ask AI</strong> tab in the right panel to query your vault
                        with live graph citations, or click <strong>✦ Gardener</strong> to weave
                        semantic links and synthesize unresolved ghost notes.
                      </p>
                    </div>
                  </div>
                </>
              )}

              {manualTab === "editor" && (
                <>
                  <h3 style={{ marginTop: 0, color: "#fff" }}>
                    Smart Editor, Properties & Conflict Safety
                  </h3>
                  <div className="manual-grid">
                    <div className="manual-box">
                      <h4>⚙ Clean Body-First Editing</h4>
                      <p>
                        Raw YAML frontmatter is hidden by default so line 1 starts at your Markdown
                        heading. Click <strong>⚙ Props</strong> in the editor header to inspect{" "}
                        <code>aliases</code> and <code>ai_links</code> or toggle Raw YAML.
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>Autocomplete: [[Links]], #Tags & /Slash</h4>
                      <p>
                        Type <code>[[</code> for note titles/aliases, <code>#</code> for
                        hierarchical vault tags, or <code>/</code> at the start of a line for{" "}
                        <code>/h2</code>, <code>/todo</code>, <code>/callout</code>,{" "}
                        <code>/code</code>, <code>/table</code>, <code>/date</code>, and{" "}
                        <code>/related</code>.
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>Inline Rename & Soft Trash</h4>
                      <p>
                        Click a note's title in the editor header to rename it (automatically
                        rewriting all <code>[[wikilinks]]</code> across the vault). Deleted notes go
                        to the <strong>🗑 Trash</strong> drawer in the left sidebar for 1-click
                        restore.
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>↺ Version History, Diffs & Merge Safety</h4>
                      <p>
                        Every AI or human edit automatically records a snapshot. Click{" "}
                        <strong>↺</strong> in the editor header to inspect line-by-line diffs and
                        revert in one click. Simultaneous edits trigger a 409 diff banner.
                      </p>
                    </div>
                  </div>
                </>
              )}

              {manualTab === "shortcuts" && (
                <>
                  <h3 style={{ marginTop: 0, color: "#fff" }}>
                    Keyboard Shortcuts & Visual Legend
                  </h3>
                  <div className="manual-grid">
                    <div className="manual-box">
                      <h4>Global Shortcuts</h4>
                      <p>
                        <span className="kbd">Ctrl+K</span> Quick Switcher + Semantic Search
                        <br />
                        <span className="kbd">Ctrl+P</span> Command Palette &amp; Templates
                        <br />
                        <span className="kbd">Ctrl+,</span> Workspace Settings, Themes &amp; CSS
                        <br />
                        <span className="kbd">Alt+D</span> Open Today's Daily Note
                        <br />
                        <span className="kbd">Alt+W</span> Close Active Unpinned Tab
                        <br />
                        <span className="kbd">Alt+← / →</span> Navigate Back / Forward
                        <br />
                        <span className="kbd">Ctrl+F / H</span> Find &amp; Replace in Note
                        <br />
                        <span className="kbd">Ctrl+Shift+N</span> Quick Capture to Ideas Inbox
                        <br />
                        <span className="kbd">Ctrl+Shift+L</span> Git Pull Vault (local git)
                        <br />
                        <span className="kbd">Ctrl+Shift+U</span> Git Push Vault (local git)
                        <br />
                        <span className="kbd">Ctrl+E</span> Cycle Editor / Preview Mode
                        <br />
                        <span className="kbd">Ctrl+G</span> Switch to Full Graph View
                        <br />
                        <span className="kbd">?</span> Open / Close This User Manual
                        <br />
                        <span className="kbd">Esc</span> Close Modals or Cancel Link Mode
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>Graph & Editor Interactions</h4>
                      <p>
                        <span className="kbd">Shift + Click Dot</span> Start Visual Dot Binding
                        <br />
                        <span className="kbd">Right-Click Dot</span> Graph Node Context Menu
                        <br />
                        <span className="kbd">Ctrl + Click [[Link]]</span> Follow / Create Link in
                        Editor
                        <br />
                        <span className="kbd">Right-Click #Tag</span> Remove Tag Pill from Note
                      </p>
                    </div>
                  </div>
                  <p style={{ color: "var(--text-dim)", fontSize: 12 }}>
                    Full documentation is also saved in your workspace at{" "}
                    <code>docs/USER_MANUAL.md</code>.
                  </p>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Toast Notification Stack */}
      {toasts.length > 0 && (
        <div className="toast-stack">
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`toast-card ${t.kind}`}
              onClick={() => dismissToast(t.id)}
              title="Click to dismiss"
            >
              <div>
                <div className="toast-title">{t.title}</div>
                {t.detail && <div className="toast-detail">{t.detail}</div>}
              </div>
              <span style={{ color: "var(--text-faint)", fontSize: 11 }}>✕</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
