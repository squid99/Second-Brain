import React, { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { useStore } from "../store";
import { onNoteEvent } from "../ws";
import { openOrCreateDailyNote } from "./CommandPalette";
import type { GraphInsights, SearchHit, SearchMode, TrashItem, TreeNode } from "../types";

interface CtxMenuState {
  x: number;
  y: number;
  id: string;
  name: string;
}

export default function Sidebar() {
  const [tab, setTab] = useState<"files" | "tags" | "search" | "insights">("files");
  const tree = useStore((s) => s.tree);
  const notes = useStore((s) => s.notes);
  const tags = useStore((s) => s.tags);
  const openId = useStore((s) => s.openId);
  const bookmarks = useStore((s) => s.bookmarks);
  const toggleBookmark = useStore((s) => s.toggleBookmark);
  const closeTab = useStore((s) => s.closeTab);
  const renameTabId = useStore((s) => s.renameTabId);
  const openSecondary = useStore((s) => s.openSecondary);
  const setView = useStore((s) => s.setView);
  const open = useStore((s) => s.open);
  const focus = useStore((s) => s.focus);
  const filters = useStore((s) => s.filters);
  const setFilters = useStore((s) => s.setFilters);
  const refreshMeta = useStore((s) => s.refreshMeta);
  const loadGraph = useStore((s) => s.loadGraph);
  const notify = useStore((s) => s.notify);
  const openDialog = useStore((s) => s.openDialog);

  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<SearchMode>("hybrid");
  const [results, setResults] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  // Drag-and-drop note state & Bulk multi-select state
  const [dragNoteId, setDragNoteId] = useState<string | null>(null);
  const [dropFolder, setDropFolder] = useState<string | null>(null);
  const [bulkMode, setBulkMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const toggleBulkSelect = (id: string) => {
    setSelectedIds((cur) =>
      cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]
    );
  };

  const handleBulkTag = () => {
    if (selectedIds.length === 0) return;
    openDialog({
      mode: "prompt",
      title: `Add Tag to ${selectedIds.length} Selected Notes`,
      placeholder: "e.g. sprint-1",
      confirmLabel: "Apply Tag",
      onConfirm: async (t) => {
        const clean = t.trim().replace(/^#/, "");
        if (!clean) return;
        for (const id of selectedIds) {
          await api.addTags(id, [clean]).catch(() => {});
        }
        await refreshMeta();
        notify("Bulk Tagged", `Added #${clean} to ${selectedIds.length} notes`, "success");
        setSelectedIds([]);
        setBulkMode(false);
      },
    });
  };

  const handleBulkTrash = () => {
    if (selectedIds.length === 0) return;
    openDialog({
      mode: "confirm",
      title: `Move ${selectedIds.length} Notes to Trash`,
      message: `Move ${selectedIds.length} selected notes to vault/.trash/? You can restore them anytime.`,
      confirmLabel: "Move to Trash",
      danger: true,
      onConfirm: async () => {
        for (const id of selectedIds) {
          await api.remove(id).catch(() => {});
          closeTab(id);
        }
        await Promise.all([refreshMeta(), loadGraph()]);
        notify("Bulk Moved to Trash", `${selectedIds.length} notes moved to Trash`, "info");
        setSelectedIds([]);
        setBulkMode(false);
      },
    });
  };

  // Structural insights state
  const [insights, setInsights] = useState<GraphInsights | null>(null);

  // Context menu & Trash drawer
  const [ctxMenu, setCtxMenu] = useState<CtxMenuState | null>(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashItems, setTrashItems] = useState<TrashItem[]>([]);

  // Local-machine Vault Git Sync state (uses computer's local git + vault/.git only)
  const [gitStatus, setGitStatus] = useState<{
    available: boolean;
    branch: string;
    dirty: number;
  } | null>(null);
  const [gitBusy, setGitBusy] = useState<"pull" | "push" | null>(null);

  const refreshGitStatus = useCallback(() => {
    api
      .vaultGitStatus()
      .then((s) => setGitStatus({ available: s.available, branch: s.branch, dirty: s.dirty }))
      .catch(() => setGitStatus(null));
  }, []);

  useEffect(() => {
    refreshGitStatus();
    const unsub = onNoteEvent((ev) => {
      if (
        ev.type === "note.created" ||
        ev.type === "note.updated" ||
        ev.type === "note.deleted" ||
        ev.type === "note.renamed"
      ) {
        refreshGitStatus();
      }
    });
    return () => {
      unsub();
    };
  }, [refreshGitStatus]);

  const handleVaultPull = useCallback(async () => {
    if (gitBusy) return;
    setGitBusy("pull");
    try {
      const res = await api.vaultGitPull();
      await Promise.all([refreshMeta(), loadGraph()]);
      refreshGitStatus();
      notify("⬇ Vault Pulled", res.summary || `Synced ${res.branch}`, "success");
    } catch (e: any) {
      notify("Vault Pull failed", e?.data?.detail || e?.message || "Git error", "warn");
    } finally {
      setGitBusy(null);
    }
  }, [gitBusy, refreshMeta, loadGraph, refreshGitStatus, notify]);

  const handleVaultPush = useCallback(async () => {
    if (gitBusy) return;
    setGitBusy("push");
    try {
      const res = await api.vaultGitPush();
      refreshGitStatus();
      notify("⬆ Vault Pushed", res.summary || `Pushed ${res.branch}`, "success");
    } catch (e: any) {
      notify("Vault Push failed", e?.data?.detail || e?.message || "Git error", "warn");
    } finally {
      setGitBusy(null);
    }
  }, [gitBusy, refreshGitStatus, notify]);

  useEffect(() => {
    const onPull = () => handleVaultPull();
    const onPush = () => handleVaultPush();
    window.addEventListener("vault-git-pull", onPull);
    window.addEventListener("vault-git-push", onPush);
    return () => {
      window.removeEventListener("vault-git-pull", onPull);
      window.removeEventListener("vault-git-push", onPush);
    };
  }, [handleVaultPull, handleVaultPush]);

  const authorById = useMemo(() => {
    const m = new Map<string, { author: "ai" | "human"; protected?: boolean; private?: boolean }>();
    for (const n of notes) m.set(n.id, { author: n.author, protected: n.protected, private: n.private });
    return m;
  }, [notes]);

  const fetchTrash = useCallback(() => {
    api
      .trash()
      .then((items) => setTrashItems(items))
      .catch(() => {});
  }, []);

  const fetchInsights = useCallback(() => {
    api
      .insights()
      .then((res) => setInsights(res))
      .catch(() => {});
  }, []);

  useEffect(() => {
    fetchTrash();
    const unsub = onNoteEvent((e) => {
      if (e.type === "note.deleted" || e.type === "note.created") {
        fetchTrash();
      }
      if (tab === "insights") fetchInsights();
    });
    return () => {
      unsub();
    };
  }, [fetchTrash, fetchInsights, tab]);

  useEffect(() => {
    if (tab === "insights") fetchInsights();
  }, [tab, fetchInsights]);

  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [ctxMenu]);

  useEffect(() => {
    if (tab !== "search") return;
    const q = query.trim();
    if (!q) {
      setResults([]);
      return;
    }
    const timer = window.setTimeout(() => {
      setSearching(true);
      api
        .search(q, mode, 12, true)
        .then((r) => setResults(r))
        .catch(() => {})
        .finally(() => setSearching(false));
    }, 240);
    return () => clearTimeout(timer);
  }, [query, mode, tab]);

  const handleNewNote = () => {
    openDialog({
      mode: "prompt",
      title: "Create New Note",
      placeholder: "Note title (or Folder/Note Title)",
      confirmLabel: "Create Note",
      onConfirm: async (raw) => {
        if (!raw || !raw.trim()) return;
        const clean = raw.trim().replace(/\\/g, "/");
        const parts = clean.split("/");
        const title = parts.pop()!;
        const folder = parts.join("/");
        try {
          const created = await api.create(title, folder);
          await refreshMeta();
          notify("Created note", `[[${created.title}]]`, "success");
          open(created.id, true);
        } catch (e: any) {
          notify("Could not create note", e?.message || "Error", "warn");
        }
      },
    });
  };

  const handleNewFolder = () => {
    openDialog({
      mode: "prompt",
      title: "Create New Folder",
      placeholder: "e.g. Projects/Research",
      confirmLabel: "Create Folder",
      onConfirm: async (path) => {
        if (!path || !path.trim()) return;
        try {
          await api.folder(path.trim());
          await refreshMeta();
          notify("Created folder", path.trim(), "success");
        } catch (e: any) {
          notify("Could not create folder", e?.message || "Error", "warn");
        }
      },
    });
  };

  const handleRenameNote = (id: string, currentName: string) => {
    const folder = id.includes("/") ? id.slice(0, id.lastIndexOf("/")) : "";
    openDialog({
      mode: "prompt",
      title: "Rename Note",
      message: "All incoming [[wikilinks]] across the vault will be updated automatically.",
      defaultValue: currentName,
      confirmLabel: "Rename",
      onConfirm: async (nextTitle) => {
        if (!nextTitle || !nextTitle.trim() || nextTitle.trim() === currentName) return;
        const newId = folder ? `${folder}/${nextTitle.trim()}` : nextTitle.trim();
        try {
          const renamed = await api.rename(id, newId);
          renameTabId(id, renamed.id);
          await refreshMeta();
          notify("Renamed note", `[[${currentName}]] → [[${renamed.title}]]`, "success");
        } catch (e: any) {
          notify("Could not rename note", e?.message || "Error", "warn");
        }
      },
    });
  };

  const handleMoveNoteToFolder = async (noteId: string, targetFolder: string) => {
    const stem = noteId.split("/").pop()!;
    const cleanFolder = targetFolder.trim().replace(/^\/+|\/+$/g, "");
    const newId = cleanFolder ? `${cleanFolder}/${stem}` : stem;
    if (newId === noteId) return;
    try {
      const moved = await api.rename(noteId, newId);
      await Promise.all([refreshMeta(), loadGraph()]);
      notify("Moved note", `[[${moved.title}]] → ${cleanFolder || "root"}/`, "success");
      if (openId === noteId) open(moved.id, false);
    } catch (e: any) {
      notify("Move failed", e?.message || "Error", "warn");
    }
  };

  const handleDeleteNote = (id: string, name: string) => {
    openDialog({
      mode: "confirm",
      title: "Move Note to Trash",
      message: `Move "${name}" to vault/.trash/? You can restore it anytime.`,
      confirmLabel: "Move to Trash",
      danger: true,
      onConfirm: async () => {
        try {
          await api.remove(id);
          await refreshMeta();
          fetchTrash();
          notify("Moved to Trash", `[[${name}]]`, "info");
          if (openId === id) open(null, false);
        } catch (e: any) {
          notify("Could not delete note", e?.message || "Error", "warn");
        }
      },
    });
  };

  const handleRestore = async (trash_id: string) => {
    try {
      const restored = await api.restore(trash_id);
      await Promise.all([refreshMeta(), loadGraph()]);
      fetchTrash();
      notify("Restored note", `[[${restored.title}]]`, "success");
      open(restored.id, true);
    } catch (e: any) {
      notify("Restore failed", e?.message || "Could not restore note", "warn");
    }
  };

  const renderTree = (node: TreeNode, depth = 0): React.ReactNode => {
    if (node.type === "folder") {
      const isRoot = !node.path;
      const isClosed = !isRoot && collapsed[node.path];
      const isDropTarget = dropFolder === node.path && !isRoot;
      return (
        <div key={node.path || "__root__"}>
          {!isRoot && (
            <div
              className={`tree-row ${isDropTarget ? "drop-target" : ""}`}
              style={{ paddingLeft: 10 + depth * 14 }}
              onClick={() =>
                setCollapsed((c) => ({ ...c, [node.path]: !c[node.path] }))
              }
              onDragOver={(e) => {
                if (dragNoteId) {
                  e.preventDefault();
                  setDropFolder(node.path);
                }
              }}
              onDragLeave={() => {
                if (dropFolder === node.path) setDropFolder(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                setDropFolder(null);
                if (dragNoteId) {
                  handleMoveNoteToFolder(dragNoteId, node.path);
                  setDragNoteId(null);
                }
              }}
            >
              <span className="tree-icon">{isClosed ? "▸" : "▾"}</span>
              <span style={{ color: "var(--text)" }}>{node.name}</span>
            </div>
          )}
          {!isClosed &&
            (node.children ?? []).map((child) =>
              renderTree(child, isRoot ? depth : depth + 1)
            )}
        </div>
      );
    }

    const id = node.id || node.path;
    const info = authorById.get(id);
    const who = info?.author ?? "human";
    return (
      <div
        key={id}
        draggable
        onDragStart={(e) => {
          setDragNoteId(id);
          e.dataTransfer.setData("text/plain", id);
        }}
        onDragEnd={() => {
          setDragNoteId(null);
          setDropFolder(null);
        }}
        className={`tree-row ${openId === id ? "active" : ""}`}
        style={{ paddingLeft: 14 + depth * 14 }}
        onClick={() => (bulkMode ? toggleBulkSelect(id) : open(id, true))}
        onContextMenu={(e) => {
          e.preventDefault();
          setCtxMenu({
            x: Math.max(8, Math.min(e.clientX, window.innerWidth - 200)),
            y: Math.max(8, Math.min(e.clientY, window.innerHeight - 210)),
            id,
            name: node.name,
          });
        }}
        title="Click to open · Drag onto a folder to move · Right-click for actions"
      >
        {bulkMode ? (
          <input
            type="checkbox"
            checked={selectedIds.includes(id)}
            onChange={() => toggleBulkSelect(id)}
            onClick={(e) => e.stopPropagation()}
            style={{ accentColor: "var(--cyan)", margin: 0 }}
          />
        ) : (
          <span className={`note-dot ${who}`} />
        )}
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", flex: 1 }}>
          {node.name}
        </span>
        {info?.private && (
          <span style={{ fontSize: 10 }} title="Private (hidden from AI)">
            👁‍🗨
          </span>
        )}
        {info?.protected && (
          <span style={{ fontSize: 10 }} title="Locked (protected against AI overwrites)">
            🔒
          </span>
        )}
      </div>
    );
  };

  return (
    <>
      <div className="sidebar-tabs">
        {(["files", "tags", "search", "insights"] as const).map((t) => (
          <button
            key={t}
            className={`sidebar-tab ${tab === t ? "active" : ""}`}
            onClick={() => setTab(t)}
          >
            {t === "files"
              ? "Files"
              : t === "tags"
              ? "Tags"
              : t === "search"
              ? "Search"
              : "Hubs"}
          </button>
        ))}
      </div>

      {tab === "files" && (
        <>
          <div className="sidebar-toolbar">
            <span style={{ fontSize: 11, color: "var(--text-faint)" }}>
              {notes.length} notes
            </span>
            <div style={{ display: "flex", gap: 4 }}>
              <button
                className={`btn ${bulkMode ? "cyan active" : ""}`}
                style={{ padding: "2px 6px" }}
                onClick={() => {
                  setBulkMode((v) => !v);
                  setSelectedIds([]);
                }}
                title="Bulk select notes (tag or trash multiple notes)"
              >
                ☑
              </button>
              <button
                className="btn"
                style={{ padding: "2px 6px" }}
                onClick={() => void openOrCreateDailyNote()}
                title="Open Today's Daily Note (Alt+D)"
              >
                📅
              </button>
              <button className="btn" onClick={handleNewNote}>
                + note
              </button>
              <button className="btn" onClick={handleNewFolder}>
                + folder
              </button>
            </div>
          </div>
          {bulkMode && (
            <div className="bulk-bar">
              <span style={{ fontSize: 11, color: "var(--cyan)" }}>
                {selectedIds.length} selected
              </span>
              <div style={{ display: "flex", gap: 4 }}>
                <button
                  className="btn"
                  style={{ padding: "1px 6px", fontSize: 10.5 }}
                  disabled={selectedIds.length === 0}
                  onClick={handleBulkTag}
                >
                  + #Tag
                </button>
                <button
                  className="btn"
                  style={{ padding: "1px 6px", fontSize: 10.5, color: "var(--danger)" }}
                  disabled={selectedIds.length === 0}
                  onClick={handleBulkTrash}
                >
                  🗑
                </button>
              </div>
            </div>
          )}
          <div className="sidebar-body">
            {bookmarks.length > 0 && (
              <div className="bookmarks-section">
                <div className="bookmarks-header">★ Bookmarks ({bookmarks.length})</div>
                {bookmarks.map((bid) => {
                  const bNote = notes.find((n) => n.id === bid);
                  if (!bNote) return null;
                  return (
                    <div
                      key={bid}
                      className={`tree-row ${openId === bid ? "active" : ""}`}
                      style={{ paddingLeft: 10 }}
                      onClick={() => open(bid, true)}
                      title={`Open bookmarked note: ${bNote.title}`}
                    >
                      <span style={{ color: "var(--amber)", fontSize: 11 }}>★</span>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", flex: 1 }}>
                        {bNote.title}
                      </span>
                      <span
                        className="bookmark-remove"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleBookmark(bid);
                        }}
                        title="Remove bookmark"
                      >
                        ×
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
            {tree ? renderTree(tree) : null}
          </div>

          <div className="trash-drawer">
            <div
              className="trash-header"
              onClick={() => {
                setTrashOpen((v) => !v);
                fetchTrash();
              }}
            >
              <span>🗑 Trash ({trashItems.length})</span>
              <span>{trashOpen ? "▾" : "▸"}</span>
            </div>
            {trashOpen && (
              <div className="trash-list">
                {trashItems.length === 0 ? (
                  <div style={{ fontSize: 11, color: "var(--text-faint)", padding: "2px 4px" }}>
                    Trash is empty
                  </div>
                ) : (
                  trashItems.map((item) => (
                    <div key={item.trash_id} className="trash-item">
                      <span
                        style={{
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          color: "var(--text-dim)",
                        }}
                        title={item.original_id}
                      >
                        {item.original_id.split("/").pop()}
                      </span>
                      <button
                        className="btn"
                        style={{ padding: "1px 6px", fontSize: 11 }}
                        onClick={() => handleRestore(item.trash_id)}
                      >
                        restore
                      </button>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </>
      )}

      {tab === "tags" && (
        <div className="sidebar-body">
          {tags.map((tc) => {
            const depth = tc.tag.split("/").length - 1;
            const active = filters.tag === tc.tag;
            return (
              <div
                key={tc.tag}
                className={`tag-row ${active ? "active" : ""}`}
                style={{ paddingLeft: 12 + depth * 14 }}
                onClick={() =>
                  setFilters({ tag: active ? null : tc.tag })
                }
              >
                <span>#{tc.tag}</span>
                <span className="tag-count">{tc.count}</span>
              </div>
            );
          })}
        </div>
      )}

      {tab === "search" && (
        <>
          <div className="search-box">
            <input
              className="input"
              placeholder="Search or tag:#x folder:Y author:ai…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoFocus
            />
            <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
              {(["author:ai ", "author:human ", "folder:Concepts ", "tag:#project "] as const).map(
                (chip) => (
                  <button
                    key={chip}
                    className="btn"
                    style={{ padding: "1px 5px", fontSize: 10 }}
                    onClick={() =>
                      setQuery((q) => (q.includes(chip.trim()) ? q : `${chip}${q}`))
                    }
                  >
                    +{chip.trim()}
                  </button>
                )
              )}
            </div>
            <div className="seg-group" style={{ width: "100%" }}>
              {(["hybrid", "semantic", "keyword"] as const).map((m) => (
                <button
                  key={m}
                  className={`seg-btn ${mode === m ? "active" : ""}`}
                  style={{ flex: 1 }}
                  onClick={() => setMode(m)}
                >
                  {m}
                </button>
              ))}
            </div>
          </div>
          <div className="sidebar-body">
            {searching && (
              <div style={{ padding: "8px 12px", color: "var(--text-faint)" }}>
                Searching…
              </div>
            )}
            {!searching &&
              results.map((hit) => (
                <div
                  key={hit.id}
                  className="search-hit"
                  onClick={() => open(hit.id, true)}
                >
                  <div className="search-hit-head">
                    <span className="search-hit-title">{hit.title}</span>
                    <div
                      className="score-bar-wrap"
                      title={`Score: ${hit.score.toFixed(2)}`}
                    >
                      <div
                        className="score-bar"
                        style={{ width: `${Math.round(hit.score * 100)}%` }}
                      />
                    </div>
                  </div>
                  <div className="search-hit-snippet">{hit.snippet}</div>
                </div>
              ))}
          </div>
        </>
      )}

      {tab === "insights" && (
        <div className="sidebar-body" style={{ padding: "8px 10px" }}>
          <div
            style={{
              fontSize: 10.5,
              color: "var(--text-faint)",
              textTransform: "uppercase",
              letterSpacing: "0.05em",
              marginBottom: 6,
            }}
          >
            Top PageRank Hubs
          </div>
          {(insights?.pagerank ?? []).map((pr) => (
            <div
              key={pr.id}
              className="ref-card"
              style={{ cursor: "pointer" }}
              onClick={() => open(pr.id, true)}
            >
              <div className="ref-card-head">
                <span className="ref-title">{pr.title}</span>
                <span className="badge ai" style={{ fontSize: 10 }}>
                  PR {Math.round(pr.score * 100)}%
                </span>
              </div>
              <div className="ref-ctx">{pr.degree} direct connections</div>
            </div>
          ))}

          <div
            style={{
              fontSize: 10.5,
              color: "var(--text-faint)",
              textTransform: "uppercase",
              letterSpacing: "0.05em",
              margin: "12px 0 6px",
            }}
          >
            Cross-Cluster Bridge Notes
          </div>
          {(insights?.bridges ?? []).map((b) => (
            <div
              key={b.id}
              className="ref-card"
              style={{ cursor: "pointer" }}
              onClick={() => open(b.id, true)}
            >
              <div className="ref-card-head">
                <span className="ref-title">{b.title}</span>
                <span className="badge tag" style={{ fontSize: 10 }}>
                  {b.folders.length} folders
                </span>
              </div>
              <div className="ref-ctx">Bridges: {b.folders.join(" ↔ ")}</div>
            </div>
          ))}
        </div>
      )}

      {gitStatus?.available && (
        <div className="vault-git-bar">
          <div className="vault-git-meta" title={`Local vault git branch: ${gitStatus.branch || "main"}`}>
            <span style={{ color: "var(--cyan)" }}>⎇</span>
            <span>{gitStatus.branch || "vault"}</span>
            {gitStatus.dirty > 0 && (
              <span className="vault-git-dirty" title={`${gitStatus.dirty} local vault changes pending push`}>
                ● {gitStatus.dirty}
              </span>
            )}
          </div>
          <div style={{ display: "flex", gap: 4 }}>
            <button
              className="btn"
              style={{ padding: "2px 7px", fontSize: 11 }}
              disabled={gitBusy !== null}
              onClick={handleVaultPull}
              title="Git Pull vault using this computer's local git (Ctrl+Shift+L)"
            >
              {gitBusy === "pull" ? "…" : "⬇ Pull"}
            </button>
            <button
              className="btn cyan"
              style={{ padding: "2px 7px", fontSize: 11 }}
              disabled={gitBusy !== null}
              onClick={handleVaultPush}
              title="Commit & Git Push vault using this computer's local git (Ctrl+Shift+U)"
            >
              {gitBusy === "push" ? "…" : "⬆ Push"}
            </button>
          </div>
        </div>
      )}

      {ctxMenu && (
        <div
          className="ctx-menu"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <div
            className="ctx-item"
            onClick={() => {
              open(ctxMenu.id, true);
              setCtxMenu(null);
            }}
          >
            <span>Open Note</span>
          </div>
          <div
            className="ctx-item"
            onClick={() => {
              openSecondary(ctxMenu.id);
              setView("note");
              setCtxMenu(null);
            }}
          >
            <span>◫ Open in Split Pane</span>
          </div>
          <div
            className="ctx-item"
            onClick={() => {
              toggleBookmark(ctxMenu.id);
              setCtxMenu(null);
            }}
          >
            <span>
              {bookmarks.includes(ctxMenu.id) ? "☆ Remove Bookmark" : "★ Bookmark Note"}
            </span>
          </div>
          <div
            className="ctx-item"
            onClick={() => {
              focus(ctxMenu.id);
              setCtxMenu(null);
            }}
          >
            <span>Focus in Graph</span>
          </div>
          <div
            className="ctx-item"
            onClick={() => {
              const target = ctxMenu;
              setCtxMenu(null);
              handleRenameNote(target.id, target.name);
            }}
          >
            <span>Rename…</span>
          </div>
          <div
            className="ctx-item"
            onClick={() => {
              navigator.clipboard?.writeText(`[[${ctxMenu.name}]]`);
              setCtxMenu(null);
            }}
          >
            <span>Copy [[Wikilink]]</span>
          </div>
          <div
            className="ctx-item danger"
            onClick={() => {
              const target = ctxMenu;
              setCtxMenu(null);
              handleDeleteNote(target.id, target.name);
            }}
          >
            <span>Move to Trash</span>
          </div>
        </div>
      )}
    </>
  );
}
