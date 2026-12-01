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
}

export type View = "graph" | "split" | "note";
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
  openId: string | null;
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
  open: (id: string | null, focus?: boolean) => void;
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
  openId: null,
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
  open: (id, focus = true) => {
    const s = get();
    set({ openId: id, view: id && s.view === "graph" ? "split" : s.view });
    if (id && focus) get().focus(id);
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
        }
      }
      return merged;
    });
    set({ graph: g, graphVersion: get().graphVersion + 1 });
  },
  refreshMeta: async () => {
    const [notes, tree, tags] = await Promise.all([api.notes(), api.tree(), api.tags()]);
    set({ notes, tree, tags });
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
