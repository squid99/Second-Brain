import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { useStore } from "./store";
import type { AIPolicy } from "./types";
import GraphView from "./components/GraphView";
import Editor from "./components/Editor";
import Sidebar from "./components/Sidebar";
import RightPanel from "./components/RightPanel";
import QuickSwitcher from "./components/QuickSwitcher";
import { openOrCreateDailyNote } from "./components/CommandPalette";
import { applyThemeAndFont, injectCustomCss, type ThemeId } from "./components/SettingsModal";
import PromptModal from "./components/PromptModal";

const CanvasView = lazy(() => import("./components/CanvasView"));
const CommandPalette = lazy(() => import("./components/CommandPalette"));
const SettingsModal = lazy(() => import("./components/SettingsModal"));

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
                  notify("⬇ Downloading Desktop App", "Second-Brain-Desktop.exe (GitHub Release)", "success");
                  window.open(
                    "https://github.com/squid99/Second-Brain/releases/latest/download/Second-Brain-Desktop.exe",
                    "_blank",
                    "noopener"
                  );
                }
              }}
              title="Download the native Windows Tauri desktop app (.exe)"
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
          {view === "canvas" && (
            <Suspense fallback={<div style={{ padding: 20, color: "var(--text-dim)" }}>Loading Canvas…</div>}>
              <CanvasView />
            </Suspense>
          )}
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
        <Suspense fallback={null}>
          <CommandPalette
            onCycleAiPolicy={cycleAiPolicy}
            onRunGardener={handleRunGardener}
            onOpenCapture={() => setCaptureOpen(true)}
            onOpenSettings={() => setSettingsOpen(true)}
          />
        </Suspense>
      )}
      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsModal onClose={() => setSettingsOpen(false)} />
        </Suspense>
      )}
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
                  <h3 style={{ marginTop: 0, color: "var(--text)" }}>
                    Graph Linking, Physics &amp; Spatial Canvas
                  </h3>
                  <div className="manual-grid">
                    <div className="manual-box">
                      <h4>1. Shift + Click or 🔗 Connect Dots</h4>
                      <p>
                        Hold <span className="kbd">Shift</span> and click a source dot (or toggle{" "}
                        <strong>🔗 Connect Dots</strong>) to attach a glowing cyan tether — click
                        any target dot to bind them. Use <span className="kbd">Alt+Click</span> to
                        pin/unpin a dot.
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>2. ⚙ Graph Physics &amp; 🎨 Color Groups</h4>
                      <p>
                        Click <strong>⚙</strong> in the top-right Graph HUD to tune Repel, Link
                        Distance, Orphan Pull, and Spacing live, or color-code dots by{" "}
                        <code>#tag</code> or <code>folder:</code>. Click <strong>📷</strong> for a
                        high-res PNG snapshot.
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>3. Spatial Infinite Canvas</h4>
                      <p>
                        Switch to <strong>Canvas</strong> in the top bar for a pan-and-zoom
                        whiteboard. Double-click to drop sticky cards, embed live vault notes,
                        resize cards, and connect them with arrows (saved as JSON Canvas).
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>4. Links, Similar &amp; [[Heading]] Autocomplete</h4>
                      <p>
                        Click <strong>+ link</strong> in the Right Panel's <strong>Links</strong>{" "}
                        or <strong>Similar</strong> tabs, or type <code>[[</code> /{" "}
                        <code>[[Note#</code> in the editor for live title, alias, and heading
                        autocomplete.
                      </p>
                    </div>
                  </div>
                </>
              )}

              {manualTab === "ai" && (
                <>
                  <h3 style={{ marginTop: 0, color: "var(--text)" }}>
                    AI Presence, Security Shield &amp; Local Git Sync
                  </h3>
                  <div className="manual-grid">
                    <div className="manual-box">
                      <h4>⚡ On-Canvas Beacons &amp; 📡 Radar</h4>
                      <p>
                        Active AI agents (<code>antigravity</code>, <code>claude</code>,{" "}
                        <code>gardener</code>) show rotating cyan orbital rings on nodes and live
                        cards in the bottom-right <strong>AI Presence Radar</strong>. Click any
                        card to jump the camera to that agent.
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>🛡 AI Shield, 🔒 Lock &amp; 👁‍🗨 Private</h4>
                      <p>
                        Cycle <strong>🛡 AI: Full / Append / Read-Only</strong> in the top bar to
                        sandbox all MCP agents globally. Use the editor <strong>⋯</strong> menu to
                        lock notes (<strong>🔒</strong>) or hide them from AI (
                        <strong>👁‍🗨 Private</strong>).
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>✦ Ask AI Co-Pilot &amp; Gardener</h4>
                      <p>
                        Use <strong>✦ Ask AI</strong> in the right panel to query your vault with
                        live citations, or click <strong>✦ Gardener</strong> to weave semantic
                        links and synthesize ghost notes.
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>⎇ Local-Git Vault Pull &amp; Push</h4>
                      <p>
                        When your <code>vault/</code> has a local git remote on this computer, use{" "}
                        <strong>⬇ Pull</strong> (<span className="kbd">Ctrl+Shift+L</span>) and{" "}
                        <strong>⬆ Push</strong> (<span className="kbd">Ctrl+Shift+U</span>) at the
                        bottom of the left sidebar. Zero hardcoded URLs or keys.
                      </p>
                    </div>
                  </div>
                </>
              )}

              {manualTab === "editor" && (
                <>
                  <h3 style={{ marginTop: 0, color: "var(--text)" }}>
                    Tabs, Rich Media, Dataview &amp; Workspace Settings
                  </h3>
                  <div className="manual-grid">
                    <div className="manual-box">
                      <h4>Tabs, Split Compare, Bookmarks &amp; Daily</h4>
                      <p>
                        Double-click tabs to pin (📌), click <strong>◫</strong> in the tab bar to
                        compare two notes side-by-side, star notes (<strong>★</strong>), or press{" "}
                        <span className="kbd">Alt+D</span> for today's Daily Note.
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>Attachments, Mermaid, KaTeX &amp; Dataview</h4>
                      <p>
                        Paste (<span className="kbd">Ctrl+V</span>) or drop images/PDFs into notes.
                        Use <code>/mermaid</code>, <code>/math</code>, and <code>/query</code>{" "}
                        (live Dataview tables), or hover any <code>[[wikilink]]</code> in Preview
                        to peek at its content.
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>Outline (≡), Find (⌕), Properties &amp; Export</h4>
                      <p>
                        Toggle <strong>≡</strong> for a clickable Table of Contents,{" "}
                        <span className="kbd">Ctrl+F</span> for Find &amp; Replace,{" "}
                        <strong>⋯</strong> for Interactive Properties, Version History diffs,{" "}
                        <code>.md</code> &amp; PDF export, and <strong>☑</strong> in the sidebar
                        for bulk tag/trash.
                      </p>
                    </div>
                    <div className="manual-box">
                      <h4>⚙ Settings, Themes &amp; CSS Snippets</h4>
                      <p>
                        Press <span className="kbd">Ctrl+,</span> (or click <strong>⚙</strong> in
                        the top bar) to switch between 4 themes (including{" "}
                        <strong>Daylight Light</strong>), scale editor font size, and live-edit{" "}
                        <code>vault/.brain/snippets.css</code>.
                      </p>
                    </div>
                  </div>
                </>
              )}

              {manualTab === "shortcuts" && (
                <>
                  <h3 style={{ marginTop: 0, color: "var(--text)" }}>
                    Keyboard Shortcuts &amp; Visual Legend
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
