import { create } from "zustand";
import { api } from "./api";
import type { BrainEvent, Graph, GraphLink, GraphNode, IndexStatus, NoteSummary, TagCount, TreeNode, Who } from "./types";

// ---------- animation state (mutable, read by the canvas every frame; not React state) ----------
export interface NodeAnim { read?: number; readWho?: Who; write?: number; born?: number; search?: number; score?: number; thought?: number }
export const nodeAnims = new Map<string, NodeAnim>();
export const linkAnims = new Map<string, number>(); // "src|tgt" -> start ms
export const ANIM = { read: 1300, write: 1700, born: 900, search: 1600, thought: 4200, link: 2200 };

export const linkKey = (l: GraphLink) => `${idOf(l.source)}|${idOf(l.target)}`;
export const idOf = (x: string | GraphNode) => (typeof x === "string" ? x : x.id);

export function animate(id: string, patch: Partial<NodeAnim>) {
  nodeAnims.set(id, { ...(nodeAnims.get(id) ?? {}), ...patch });
  // Prune expired entries periodically so animation maps never grow unboundedly
  if (nodeAnims.size > 40) {
    const now = performance.now();
    for (const [k, a] of nodeAnims) {
      const alive =
        (a.read && now - a.read < ANIM.read) ||
        (a.write && now - a.write < ANIM.write) ||
        (a.born && now - a.born < ANIM.born) ||
        (a.search && now - a.search < ANIM.search) ||
        (a.thought && now - a.thought < ANIM.thought);
      if (!alive) nodeAnims.delete(k);
    }
  }
  if (linkAnims.size > 40) {
    const now = performance.now();
    for (const [k, ts] of linkAnims) {
      if (now - ts >= ANIM.link) linkAnims.delete(k);
    }
  }
}

export type View = "graph" | "split" | "note" | "canvas";
export interface Filters { orphans: boolean; ghosts: boolean; author: "all" | Who; tag: string | null }

export interface AgentPresence {
  agent: string;
  nodeId: string | null;
  nodeTitle: string | null;
  action: string;       // e.g. "reading", "updated", "created", "linked", "thinking", "searching"
  detail?: string;
  ts: string;           // ISO timestamp
}

export interface ToastItem {
  id: number;
  kind: "info" | "success" | "ai" | "warn";
  title: string;
  detail?: string;
}

export interface DialogConfig {
  mode: "prompt" | "confirm";
  title: string;
  message?: string;
  placeholder?: string;
  defaultValue?: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: (value: string) => void;
}

interface State {
  graph: Graph;
  graphVersion: number;
  notes: NoteSummary[];
  tree: TreeNode | null;
  tags: TagCount[];
  activity: BrainEvent[];
  agents: Record<string, AgentPresence>;
  toasts: ToastItem[];
  dialog: DialogConfig | null;
  helpOpen: boolean;
  paletteOpen: boolean;
  openId: string | null;
  secondaryNoteId: string | null;
  openTabs: string[];
  pinnedTabs: string[];
  bookmarks: string[];
  navHistory: string[];
  navIndex: number;
  view: View;
  filters: Filters;
  followAI: boolean;
  focusId: string | null;    // camera target request
  focusTick: number;
  conn: "connecting" | "live" | "offline";
  index: IndexStatus | null;
  switcher: boolean;
  noteTick: number;           // bump when open note changed remotely
  setFilters: (f: Partial<Filters>) => void;
  setView: (v: View) => void;
  open: (id: string | null, focus?: boolean, opts?: { skipHistory?: boolean }) => void;
  closeTab: (id: string) => void;
  renameTabId: (oldId: string, newId: string) => void;
  togglePinTab: (id: string) => void;
  openSecondary: (id: string | null) => void;
  goBack: () => void;
  goForward: () => void;
  toggleBookmark: (id: string) => void;
  focus: (id: string) => void;
  loadGraph: () => Promise<void>;
  refreshMeta: () => Promise<void>;
  applyDelta: (d: any) => void;
  pushActivity: (e: BrainEvent | BrainEvent[]) => void;
  updateAgent: (p: AgentPresence) => void;
  notify: (title: string, detail?: string, kind?: ToastItem["kind"]) => void;
  dismissToast: (id: number) => void;
  openDialog: (cfg: DialogConfig) => void;
  closeDialog: () => void;
  set: (p: Partial<State>) => void;
}

let toastSeq = 1;

function loadList(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function saveList(key: string, list: string[]) {
  try {
    localStorage.setItem(key, JSON.stringify(list));
  } catch {
    // ignore storage quota errors
  }
}

export const useStore = create<State>((set, get) => ({
  graph: { nodes: [], links: [] },
  graphVersion: 0,
  notes: [],
  tree: null,
  tags: [],
  activity: [],
  agents: {},
  toasts: [],
  dialog: null,
  helpOpen: false,
  paletteOpen: false,
  openId: null,
  secondaryNoteId: null,
  openTabs: loadList("sb_tabs"),
  pinnedTabs: loadList("sb_pinned_tabs"),
  bookmarks: loadList("sb_bookmarks"),
  navHistory: [],
  navIndex: -1,
  view: "graph",
  filters: { orphans: true, ghosts: true, author: "all", tag: null },
  followAI: false,
  focusId: null,
  focusTick: 0,
  conn: "connecting",
  index: null,
  switcher: false,
  noteTick: 0,
  set: (p) => set(p),
  setFilters: (f) => set({ filters: { ...get().filters, ...f } }),
  setView: (view) => set({ view }),
  open: (id, focus = true, opts) => {
    const s = get();
    let nextTabs = s.openTabs;
    let nextHistory = s.navHistory;
    let nextIndex = s.navIndex;

    if (id) {
      if (!nextTabs.includes(id)) {
        nextTabs = [...nextTabs, id];
        saveList("sb_tabs", nextTabs);
      }
      if (!opts?.skipHistory) {
        const cur = nextIndex >= 0 ? nextHistory[nextIndex] : null;
        if (cur !== id) {
          nextHistory = [...nextHistory.slice(0, nextIndex + 1), id].slice(-60);
          nextIndex = nextHistory.length - 1;
        }
      }
    }

    set({
      openId: id,
      openTabs: nextTabs,
      navHistory: nextHistory,
      navIndex: nextIndex,
      view: id && s.view === "graph" ? "split" : s.view,
    });
    if (id && focus) get().focus(id);
  },
  closeTab: (id) => {
    const s = get();
    const idx = s.openTabs.indexOf(id);
    const nextTabs = s.openTabs.filter((t) => t !== id);
    const nextPinned = s.pinnedTabs.filter((t) => t !== id);
    saveList("sb_tabs", nextTabs);
    saveList("sb_pinned_tabs", nextPinned);

    let nextOpen = s.openId;
    if (s.openId === id) {
      if (nextTabs.length === 0) {
        nextOpen = null;
      } else {
        nextOpen = nextTabs[Math.min(Math.max(0, idx), nextTabs.length - 1)];
      }
    }
    const nextSecondary = s.secondaryNoteId === id ? null : s.secondaryNoteId;
    set({ openTabs: nextTabs, pinnedTabs: nextPinned, openId: nextOpen, secondaryNoteId: nextSecondary });
  },
  renameTabId: (oldId, newId) => {
    const s = get();
    const mapId = (x: string) => (x === oldId ? newId : x);
    const dedup = (arr: string[]) => [...new Set(arr.map(mapId))];
    const nextTabs = dedup(s.openTabs);
    const nextPinned = dedup(s.pinnedTabs);
    const nextBookmarks = dedup(s.bookmarks);
    const nextHistory = s.navHistory.map(mapId);
    saveList("sb_tabs", nextTabs);
    saveList("sb_pinned_tabs", nextPinned);
    saveList("sb_bookmarks", nextBookmarks);
    set({
      openTabs: nextTabs,
      pinnedTabs: nextPinned,
      bookmarks: nextBookmarks,
      navHistory: nextHistory,
      openId: s.openId === oldId ? newId : s.openId,
      secondaryNoteId: s.secondaryNoteId === oldId ? newId : s.secondaryNoteId,
    });
  },
  togglePinTab: (id) => {
    const s = get();
    const isPinned = s.pinnedTabs.includes(id);
    const nextPinned = isPinned
      ? s.pinnedTabs.filter((t) => t !== id)
      : [...s.pinnedTabs, id];
    const nextTabs = [
      ...s.openTabs.filter((t) => nextPinned.includes(t)),
      ...s.openTabs.filter((t) => !nextPinned.includes(t)),
    ];
    saveList("sb_pinned_tabs", nextPinned);
    saveList("sb_tabs", nextTabs);
    set({ pinnedTabs: nextPinned, openTabs: nextTabs });
  },
  openSecondary: (id) => {
    const s = get();
    set({
      secondaryNoteId: id,
      view: id && s.view === "graph" ? "note" : s.view,
    });
  },
  goBack: () => {
    const s = get();
    if (s.navIndex <= 0) return;
    const prevIdx = s.navIndex - 1;
    const target = s.navHistory[prevIdx];
    if (!target) return;
    set({ navIndex: prevIdx });
    get().open(target, true, { skipHistory: true });
  },
  goForward: () => {
    const s = get();
    if (s.navIndex >= s.navHistory.length - 1) return;
    const nextIdx = s.navIndex + 1;
    const target = s.navHistory[nextIdx];
    if (!target) return;
    set({ navIndex: nextIdx });
    get().open(target, true, { skipHistory: true });
  },
  toggleBookmark: (id) => {
    const s = get();
    const exists = s.bookmarks.includes(id);
    const next = exists ? s.bookmarks.filter((b) => b !== id) : [id, ...s.bookmarks];
    saveList("sb_bookmarks", next);
    set({ bookmarks: next });
  },
  focus: (id) => set({ focusId: id, focusTick: get().focusTick + 1 }),
  loadGraph: async () => {
    const [g, layout] = await Promise.all([api.graph(), api.getLayout().catch(() => ({} as Record<string, { x: number; y: number; pinned?: boolean }>))]);
    const old = new Map(get().graph.nodes.map((n) => [n.id, n]));
    g.nodes = g.nodes.map((n) => {
      const existing = old.get(n.id);
      const merged: GraphNode = existing ? Object.assign(existing, n) : n;
      const saved = layout[n.id];
      if (saved && typeof saved.x === "number" && typeof saved.y === "number" && existing?.x === undefined) {
        merged.x = saved.x;
        merged.y = saved.y;
        if (saved.pinned) {
          merged.fx = saved.x;
          merged.fy = saved.y;
          (merged as any)._explicitPin = true;
        }
      }
      return merged;
    });
    set({ graph: g, graphVersion: get().graphVersion + 1 });
  },
  refreshMeta: async () => {
    const [notes, tree, tags] = await Promise.all([api.notes(), api.tree(), api.tags()]);
    const valid = new Set(notes.map((n) => n.id));
    const s = get();
    const cleanTabs = s.openTabs.filter((id) => valid.has(id));
    const cleanPinned = s.pinnedTabs.filter((id) => valid.has(id));
    const cleanBookmarks = s.bookmarks.filter((id) => valid.has(id));
    if (cleanTabs.length !== s.openTabs.length) saveList("sb_tabs", cleanTabs);
    if (cleanPinned.length !== s.pinnedTabs.length) saveList("sb_pinned_tabs", cleanPinned);
    if (cleanBookmarks.length !== s.bookmarks.length) saveList("sb_bookmarks", cleanBookmarks);
    set({
      notes,
      tree,
      tags,
      openTabs: cleanTabs,
      pinnedTabs: cleanPinned,
      bookmarks: cleanBookmarks,
      openId: s.openId && valid.has(s.openId) ? s.openId : cleanTabs[0] ?? null,
      secondaryNoteId: s.secondaryNoteId && valid.has(s.secondaryNoteId) ? s.secondaryNoteId : null,
    });
  },
  applyDelta: (d) => {
    const { graph } = get();
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    const remove = new Set<string>(d.nodes_remove ?? []);
    for (const n of (d.nodes_upsert ?? []) as GraphNode[]) {
      const cur = byId.get(n.id);
      if (cur) Object.assign(cur, n);
      else {
        // spawn next to a neighbour so the new node grows out of the cluster it belongs to
        const l = (d.links_add ?? []).find((x: any) => x.source === n.id || x.target === n.id);
        const nb = l ? byId.get(l.source === n.id ? l.target : l.source) : undefined;
        const fresh: GraphNode = { ...n };
        if (nb?.x !== undefined) { fresh.x = nb.x + (Math.random() - 0.5) * 30; fresh.y = (nb.y ?? 0) + (Math.random() - 0.5) * 30; }
        byId.set(n.id, fresh);
      }
    }
    for (const id of remove) byId.delete(id);
    const rmLinks = new Set<string>((d.links_remove ?? []).map((l: any) => `${l.source}|${l.target}`));
    const links = new Map<string, GraphLink>();
    for (const l of graph.links) {
      const k = linkKey(l);
      if (!rmLinks.has(k) && byId.has(idOf(l.source)) && byId.has(idOf(l.target))) links.set(k, l);
    }
    for (const l of (d.links_add ?? []) as GraphLink[]) {
      const k = `${l.source}|${l.target}`;
      const cur = links.get(k);
      if (cur) cur.by = l.by;
      else links.set(k, { source: l.source, target: l.target, by: l.by });
    }
    set({ graph: { nodes: [...byId.values()], links: [...links.values()] }, graphVersion: get().graphVersion + 1 });
  },
  pushActivity: (e) => {
    const list = Array.isArray(e) ? e : [e];
    const seen = new Set(get().activity.map((x) => x.seq));
    const add = list.filter((x) => !seen.has(x.seq) && x.type !== "graph.delta" && x.type !== "index.status" && x.type !== "hello");
    if (add.length) set({ activity: [...get().activity, ...add].slice(-400) });
  },
  updateAgent: (p) => {
    set({ agents: { ...get().agents, [p.agent]: p } });
  },
  notify: (title, detail, kind = "info") => {
    const id = toastSeq++;
    set({ toasts: [...get().toasts.slice(-4), { id, kind, title, detail }] });
    window.setTimeout(() => {
      set({ toasts: get().toasts.filter((t) => t.id !== id) });
    }, 3600);
  },
  dismissToast: (id) => {
    set({ toasts: get().toasts.filter((t) => t.id !== id) });
  },
  openDialog: (cfg) => set({ dialog: cfg }),
  closeDialog: () => set({ dialog: null }),
}));
