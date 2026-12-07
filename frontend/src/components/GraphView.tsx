import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ForceGraph2D, { ForceGraphMethods } from "react-force-graph-2d";
import { api } from "../api";
import { AgentPresence, ANIM, idOf, linkAnims, linkKey, nodeAnims, useStore } from "../store";
import type { GraphLink, GraphNode } from "../types";

function easeOutBack(t: number): number {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
}

function relTimeShort(iso: string | null | undefined): string {
  if (!iso) return "";
  const diff = Math.max(0, Date.now() - new Date(iso).getTime());
  const s = Math.floor(diff / 1000);
  if (s < 5) return "now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function quadBezier(
  p0x: number,
  p0y: number,
  cx: number,
  cy: number,
  p1x: number,
  p1y: number,
  t: number
): [number, number] {
  const u = 1 - t;
  const x = u * u * p0x + 2 * u * t * cx + t * t * p1x;
  const y = u * u * p0y + 2 * u * t * cy + t * t * p1y;
  return [x, y];
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

const CLUSTER_PALETTE: Record<string, { fill: string; stroke: string; label: string }> = {
  Concepts: {
    fill: "rgba(34, 211, 238, 0.055)",
    stroke: "rgba(34, 211, 238, 0.18)",
    label: "rgba(34, 211, 238, 0.55)",
  },
  Projects: {
    fill: "rgba(167, 139, 250, 0.06)",
    stroke: "rgba(167, 139, 250, 0.2)",
    label: "rgba(167, 139, 250, 0.6)",
  },
  Meta: {
    fill: "rgba(94, 234, 212, 0.055)",
    stroke: "rgba(94, 234, 212, 0.18)",
    label: "rgba(94, 234, 212, 0.55)",
  },
  Inbox: {
    fill: "rgba(251, 191, 36, 0.05)",
    stroke: "rgba(251, 191, 36, 0.18)",
    label: "rgba(251, 191, 36, 0.55)",
  },
};

function clusterStyle(name: string) {
  return (
    CLUSTER_PALETTE[name] ?? {
      fill: "rgba(148, 163, 184, 0.04)",
      stroke: "rgba(148, 163, 184, 0.14)",
      label: "rgba(148, 163, 184, 0.45)",
    }
  );
}

// Compute consistent visual node radius
function nodeRadius(n: GraphNode): number {
  return 5.5 + Math.sqrt(Math.max(0, n.degree || 0)) * 2.1;
}

// Custom pairwise collision + minimum separation force so node labels never stack
function makeCollisionForce(padding = 28) {
  let nodes: GraphNode[] = [];
  const force = (alpha: number) => {
    const n = nodes.length;
    for (let i = 0; i < n; i++) {
      const a = nodes[i];
      if (typeof a.x !== "number" || typeof a.y !== "number") continue;
      const ra = nodeRadius(a) + padding;
      for (let j = i + 1; j < n; j++) {
        const b = nodes[j];
        if (typeof b.x !== "number" || typeof b.y !== "number") continue;
        const rb = nodeRadius(b) + padding;
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = Math.hypot(dx, dy);
        const minDist = ra + rb;
        if (dist < minDist) {
          if (dist < 0.01) {
            dx = (Math.random() - 0.5) * 2;
            dy = (Math.random() - 0.5) * 2;
            dist = Math.hypot(dx, dy);
          }
          const push = ((minDist - dist) / dist) * 0.35 * Math.max(0.25, alpha);
          const px = dx * push;
          const py = dy * push;
          if (b.fx === undefined) {
            b.x += px;
            b.y += py;
          }
          if (a.fx === undefined) {
            a.x -= px;
            a.y -= py;
          }
        }
      }
    }
  };
  (force as any).initialize = (ns: GraphNode[]) => {
    nodes = ns;
  };
  return force;
}

// Physics containment: allows unlinked dots & separate webs to rest on ANY side of the web while keeping them from drifting to infinity
function makeGravityForce(orphanStrength = 0.08) {
  let nodes: GraphNode[] = [];
  const force = (alpha: number) => {
    const freeRadius = Math.max(260, 160 + Math.sqrt(Math.max(1, nodes.length)) * 52);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i] as GraphNode & { vx?: number; vy?: number };
      if (n.fx !== undefined || n.fy !== undefined) continue;
      if (typeof n.x !== "number" || typeof n.y !== "number") continue;

      const isOrphan = (n.degree || 0) === 0;
      const dist = Math.hypot(n.x, n.y);

      if (dist > freeRadius) {
        // Gentle orbital fence outside freeRadius so nothing ever wanders off to infinity, while preserving its angular side!
        const excess = dist - freeRadius;
        const fencePull = (excess / dist) * (isOrphan ? Math.max(0.12, orphanStrength * 1.8) : 0.14) * alpha;
        n.vx = (n.vx ?? 0) - n.x * fencePull;
        n.vy = (n.vy ?? 0) - n.y * fencePull;
      } else {
        // Inside the workspace: whisper-light drift so orphans & separate webs can sit freely on top, bottom, left, or right
        const k = (isOrphan ? orphanStrength * 0.18 : 0.006) * alpha;
        n.vx = (n.vx ?? 0) - n.x * k;
        n.vy = (n.vy ?? 0) - n.y * k;
      }
    }
  };
  (force as any).initialize = (ns: GraphNode[]) => {
    nodes = ns;
  };
  return force;
}

interface ColorGroupRule {
  query: string;
  color: string;
}

function matchColorGroup(n: GraphNode, groups: ColorGroupRule[]): string | null {
  for (const g of groups) {
    const q = g.query.trim().toLowerCase();
    if (!q) continue;
    if (q.startsWith("#")) {
      const t = q.slice(1);
      if ((n.tags ?? []).some((x) => x.toLowerCase() === t || x.toLowerCase().startsWith(t + "/"))) {
        return g.color;
      }
    } else if (q.startsWith("folder:") || q.startsWith("path:")) {
      const f = q.slice(q.indexOf(":") + 1);
      if ((n.folder || "").toLowerCase().includes(f)) return g.color;
    } else if (n.title.toLowerCase().includes(q)) {
      return g.color;
    }
  }
  return null;
}

// Shortest undirected path between startId and goalId
function findShortestPath(
  links: GraphLink[],
  startId: string,
  goalId: string
): string[] | null {
  if (startId === goalId) return [startId];
  const adj = new Map<string, string[]>();
  for (const l of links) {
    const s = idOf(l.source);
    const t = idOf(l.target);
    if (!adj.has(s)) adj.set(s, []);
    if (!adj.has(t)) adj.set(t, []);
    adj.get(s)!.push(t);
    adj.get(t)!.push(s);
  }
  const prev = new Map<string, string | null>([[startId, null]]);
  const q: string[] = [startId];
  while (q.length > 0) {
    const cur = q.shift()!;
    if (cur === goalId) {
      const path: string[] = [];
      let step: string | null = goalId;
      while (step !== null) {
        path.push(step);
        step = prev.get(step) ?? null;
      }
      return path.reverse();
    }
    for (const nxt of adj.get(cur) ?? []) {
      if (!prev.has(nxt)) {
        prev.set(nxt, cur);
        q.push(nxt);
      }
    }
  }
  return null;
}

interface NodeCtxMenu {
  x: number;
  y: number;
  node: GraphNode;
}

interface LinkCtxMenu {
  x: number;
  y: number;
  sourceId: string;
  targetId: string;
  sourceTitle: string;
  targetTitle: string;
}

export default function GraphView() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fgRef = useRef<ForceGraphMethods | undefined>(undefined);
  const [size, setSize] = useState({ width: 800, height: 600 });
  const [hoverId, setHoverId] = useState<string | null>(null);

  // Local Ego-Graph HUD controls: 0 = global, 1..3 = N-hop neighborhood around openId
  const [localDepth, setLocalDepth] = useState<0 | 1 | 2 | 3>(0);
  const [showClusters, setShowClusters] = useState(true);
  const [radarCollapsed, setRadarCollapsed] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [physics, setPhysics] = useState<{
    charge: number;
    linkDistance: number;
    orphanGravity: number;
    collisionPadding: number;
  }>(() => {
    try {
      const raw = localStorage.getItem("sb_graph_physics");
      if (raw) {
        const p = JSON.parse(raw);
        if (p && typeof p.charge === "number") return p;
      }
    } catch {
      // ignore
    }
    return { charge: -245, linkDistance: 95, orphanGravity: 0.08, collisionPadding: 26 };
  });

  useEffect(() => {
    try {
      localStorage.setItem("sb_graph_physics", JSON.stringify(physics));
    } catch {
      // ignore
    }
  }, [physics]);
  const [colorGroups, setColorGroups] = useState<ColorGroupRule[]>(() => {
    try {
      const raw = localStorage.getItem("sb_graph_groups");
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  });
  const [groupQueryDraft, setGroupQueryDraft] = useState("");
  const [groupColorDraft, setGroupColorDraft] = useState("#f472b6");
  const isCompact = size.width < 560;

  // Auto-collapse AI Presence Radar when the graph pane narrows (e.g., Split view) so it never occludes Time-Travel/legend
  useEffect(() => {
    if (isCompact) setRadarCollapsed(true);
  }, [isCompact]);

  // Visual dot-to-dot linking state
  const [linkMode, setLinkMode] = useState(false);
  const [linkSourceId, setLinkSourceId] = useState<string | null>(null);
  const [mouseGraphPos, setMouseGraphPos] = useState<{ x: number; y: number } | null>(null);
  const [nodeMenu, setNodeMenu] = useState<NodeCtxMenu | null>(null);
  const [linkMenu, setLinkMenu] = useState<LinkCtxMenu | null>(null);
  const [hoverLinkKey, setHoverLinkKey] = useState<string | null>(null);

  // Shortest-path highlighter, pinned nodes tracker, and Time-Travel slider (100 = live, 1..99 = historical percentage)
  const [pathNodes, setPathNodes] = useState<string[] | null>(null);
  const [pinnedCount, setPinnedCount] = useState(0);
  const [timePct, setTimePct] = useState(100);
  const layoutTimerRef = useRef<number | undefined>(undefined);

  const conn = useStore((s) => s.conn);
  const graph = useStore((s) => s.graph);
  const graphVersion = useStore((s) => s.graphVersion);
  const notes = useStore((s) => s.notes);
  const filters = useStore((s) => s.filters);
  const agents = useStore((s) => s.agents);
  const activityLen = useStore((s) => s.activity.length);
  const openId = useStore((s) => s.openId);
  const open = useStore((s) => s.open);
  const closeTab = useStore((s) => s.closeTab);
  const focus = useStore((s) => s.focus);
  const focusId = useStore((s) => s.focusId);
  const focusTick = useStore((s) => s.focusTick);
  const notify = useStore((s) => s.notify);
  const refreshMeta = useStore((s) => s.refreshMeta);
  const loadGraph = useStore((s) => s.loadGraph);
  const openDialog = useStore((s) => s.openDialog);
  const [seedingStarter, setSeedingStarter] = useState(false);

  // Smart wake-on-AI & wake-on-interaction redraw: full 60fps during AI activity, hover, linking, or state changes; sleeps only when truly idle or hidden
  const [animWake, setAnimWake] = useState(true);
  const [docHidden, setDocHidden] = useState(
    () => typeof document !== "undefined" && document.hidden
  );
  const wakeTimerRef = useRef<number | undefined>(undefined);

  const wakeCanvas = useCallback((durationMs = 2200) => {
    setAnimWake(true);
    clearTimeout(wakeTimerRef.current);
    wakeTimerRef.current = window.setTimeout(() => {
      setAnimWake(false);
    }, durationMs);
  }, []);

  useEffect(() => {
    const onVis = () => setDocHidden(document.hidden);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      clearTimeout(wakeTimerRef.current);
    };
  }, []);

  // Wake for 14s whenever an AI agent is active or any live vault event arrives so orbital beacons, pulses, and signal dots animate smoothly
  useEffect(() => {
    if (activityLen > 0 || Object.keys(agents).length > 0) {
      wakeCanvas(14000);
    }
  }, [agents, activityLen, wakeCanvas]);

  // Brief wake (1.8s) on UI state changes so hover/selection/cluster/color repaints are always instant
  useEffect(() => {
    wakeCanvas(1800);
  }, [openId, graphVersion, showClusters, colorGroups, pathNodes, filters, localDepth, timePct, wakeCanvas]);

  const isLive =
    !docHidden &&
    (animWake ||
      hoverId !== null ||
      hoverLinkKey !== null ||
      linkMode ||
      linkSourceId !== null);

  // Persist current node positions + pinned states to vault/.brain/layout.json
  const persistLayoutSoon = useCallback(() => {
    clearTimeout(layoutTimerRef.current);
    layoutTimerRef.current = window.setTimeout(() => {
      const positions: Record<string, { x: number; y: number; pinned?: boolean }> = {};
      for (const n of useStore.getState().graph.nodes) {
        if (typeof n.x === "number" && typeof n.y === "number") {
          positions[n.id] = {
            x: n.x,
            y: n.y,
            pinned: n.fx !== undefined ? true : undefined,
          };
        }
      }
      if (Object.keys(positions).length > 0) {
        api.saveLayout(positions).catch(() => {});
      }
    }, 600);
  }, []);

  // Close right-click menu on outside click or Escape
  useEffect(() => {
    const onClick = () => {
      setNodeMenu(null);
      setLinkMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setNodeMenu(null);
        setLinkMenu(null);
        setLinkSourceId(null);
        setLinkMode(false);
        setPathNodes(null);
      }
    };
    window.addEventListener("click", onClick);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", onClick);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  const handleMouseMove = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!linkSourceId || !fgRef.current || !containerRef.current) return;
      const rect = containerRef.current.getBoundingClientRect();
      const coords = fgRef.current.screen2GraphCoords(
        e.clientX - rect.left,
        e.clientY - rect.top
      );
      if (coords && typeof coords.x === "number" && typeof coords.y === "number") {
        setMouseGraphPos({ x: coords.x, y: coords.y });
      }
    },
    [linkSourceId]
  );

  // Map nodeId -> active AI agent(s) currently positioned on that node
  const agentsByNode = useMemo(() => {
    const m = new Map<string, AgentPresence[]>();
    for (const ag of Object.values(agents)) {
      if (!ag.nodeId) continue;
      if (!m.has(ag.nodeId)) m.set(ag.nodeId, []);
      m.get(ag.nodeId)!.push(ag);
    }
    return m;
  }, [agents]);

  const agentList = useMemo(() => {
    return Object.values(agents).sort(
      (a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime()
    );
  }, [agents]);

  // Fast sets for highlighted shortest path
  const { pathNodeSet, pathEdgeSet } = useMemo(() => {
    const ns = new Set<string>(pathNodes ?? []);
    const es = new Set<string>();
    if (pathNodes && pathNodes.length > 1) {
      for (let i = 0; i < pathNodes.length - 1; i++) {
        es.add(`${pathNodes[i]}|${pathNodes[i + 1]}`);
        es.add(`${pathNodes[i + 1]}|${pathNodes[i]}`);
      }
    }
    return { pathNodeSet: ns, pathEdgeSet: es };
  }, [pathNodes]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          setSize({ width: Math.floor(width), height: Math.floor(height) });
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const physicsInitRef = useRef(false);

  // Configure force physics cleanly without shaking or spinning the map on clicks/deletes
  useEffect(() => {
    const fg = fgRef.current;
    if (!fg) return;
    // Disable default d3 center-of-mass shift so deleting or clicking a dot never jerks the rest of the map
    fg.d3Force("center", null as any);
    const charge = fg.d3Force("charge") as any;
    if (charge && typeof charge.strength === "function") {
      charge.strength(physics.charge);
      if (typeof charge.distanceMax === "function") charge.distanceMax(340);
    }
    const link = fg.d3Force("link") as any;
    if (link && typeof link.distance === "function") {
      link.distance((l: any) => {
        const s = l.source as GraphNode;
        const t = l.target as GraphNode;
        return s?.ghost || t?.ghost ? Math.round(physics.linkDistance * 0.75) : physics.linkDistance;
      });
      if (typeof link.strength === "function") {
        link.strength(0.65);
      }
    }
    fg.d3Force("collide", makeCollisionForce(physics.collisionPadding) as any);
    fg.d3Force("gravity", makeGravityForce(physics.orphanGravity) as any);
    if (physicsInitRef.current) {
      fg.d3ReheatSimulation();
    } else {
      physicsInitRef.current = true;
    }
  }, [physics]);

  // Only tie graphData to openId when Local Ego-Graph mode (1-Hop / 2-Hop) is active — clicking a dot in Global mode NEVER restarts physics!
  const localScopeId = localDepth > 0 ? openId : null;

  // Build filtered graphData keeping exact same node objects so force positions stay rock-solid still
  const { graphData, neighbors, hopMap } = useMemo(() => {
    const fullAdj = new Map<string, Set<string>>();
    for (const l of graph.links) {
      const s = idOf(l.source);
      const t = idOf(l.target);
      if (!fullAdj.has(s)) fullAdj.set(s, new Set());
      if (!fullAdj.has(t)) fullAdj.set(t, new Set());
      fullAdj.get(s)!.add(t);
      fullAdj.get(t)!.add(s);
    }

    const hops = new Map<string, number>();
    if (localDepth > 0 && localScopeId) {
      const q: [string, number][] = [[localScopeId, 0]];
      hops.set(localScopeId, 0);
      while (q.length > 0) {
        const [cur, d] = q.shift()!;
        if (d >= localDepth) continue;
        for (const nxt of fullAdj.get(cur) ?? []) {
          if (!hops.has(nxt)) {
            hops.set(nxt, d + 1);
            q.push([nxt, d + 1]);
          }
        }
      }
    }

    const allowed = new Set<string>();
    const createdById = new Map<string, number>();
    for (const ns of notes) {
      const t = new Date(ns.created || ns.updated).getTime();
      if (!Number.isNaN(t)) createdById.set(ns.id, t);
    }
    const sortedTimes = [...createdById.values()].sort((a, b) => a - b);
    const cutoffIdx =
      timePct < 100 && sortedTimes.length > 0
        ? Math.max(0, Math.ceil((timePct / 100) * sortedTimes.length) - 1)
        : sortedTimes.length - 1;
    const cutoffTs =
      timePct < 100 && sortedTimes.length > 0 ? sortedTimes[cutoffIdx] : Infinity;

    for (const n of graph.nodes) {
      if (timePct < 100 && !n.ghost) {
        const nt = createdById.get(n.id);
        if (nt !== undefined && nt > cutoffTs) continue;
      }
      if (localDepth > 0 && localScopeId && !hops.has(n.id)) continue;
      if (!filters.ghosts && n.ghost) continue;
      if (!filters.orphans && n.degree === 0) continue;
      if (filters.author !== "all" && !n.ghost && n.author !== filters.author) continue;
      if (filters.tag) {
        const prefix = filters.tag.toLowerCase();
        const hasTag = (n.tags ?? []).some(
          (t) => t.toLowerCase() === prefix || t.toLowerCase().startsWith(prefix + "/")
        );
        if (!hasTag) continue;
      }
      allowed.add(n.id);
    }

    const nodes = graph.nodes.filter((n) => allowed.has(n.id));
    const links = graph.links.filter(
      (l) => allowed.has(idOf(l.source)) && allowed.has(idOf(l.target))
    );

    const nb = new Map<string, Set<string>>();
    for (const l of links) {
      const s = idOf(l.source);
      const t = idOf(l.target);
      if (!nb.has(s)) nb.set(s, new Set());
      if (!nb.has(t)) nb.set(t, new Set());
      nb.get(s)!.add(t);
      nb.get(t)!.add(s);
    }

    return { graphData: { nodes, links }, neighbors: nb, hopMap: hops };
  }, [graph, graphVersion, notes, filters, localDepth, localScopeId, timePct]);

  // Camera glide when focusTick changes
  useEffect(() => {
    if (!focusId || !fgRef.current) return;
    const target = graph.nodes.find((n) => n.id === focusId);
    if (target && typeof target.x === "number" && typeof target.y === "number") {
      fgRef.current.centerAt(target.x, target.y, 800);
      fgRef.current.zoom(2.2, 800);
    }
  }, [focusTick, focusId, graph.nodes]);

  const handleFitView = useCallback(() => {
    fgRef.current?.zoomToFit(600, isCompact ? 68 : 98);
  }, [isCompact]);

  const handleExportPng = useCallback(() => {
    const srcCanvas = containerRef.current?.querySelector("canvas") as HTMLCanvasElement | null;
    if (!srcCanvas || srcCanvas.width === 0 || srcCanvas.height === 0) {
      notify("Export failed", "Graph canvas is not ready yet", "warn");
      return;
    }
    try {
      const out = document.createElement("canvas");
      out.width = srcCanvas.width;
      out.height = srcCanvas.height;
      const ctx = out.getContext("2d");
      if (!ctx) return;
      ctx.fillStyle =
        document.documentElement.getAttribute("data-theme") === "light" ? "#f8fafc" : "#07080d";
      ctx.fillRect(0, 0, out.width, out.height);
      ctx.drawImage(srcCanvas, 0, 0);
      const url = out.toDataURL("image/png");
      const a = document.createElement("a");
      a.href = url;
      a.download = `second-brain-graph-${new Date().toISOString().slice(0, 10)}.png`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      notify("📷 Exported Graph PNG", "Saved high-resolution snapshot", "success");
    } catch (e: any) {
      notify("Export failed", e?.message || "Could not capture canvas", "warn");
    }
  }, [notify]);

  const handleSeedStarterGraph = useCallback(async () => {
    if (seedingStarter) return;
    setSeedingStarter(true);
    try {
      const welcome = await api.create(
        "Welcome to Second Brain",
        "",
        "Welcome to your local-first **Human + AI Neural Knowledge Graph**.\n\n> [!TIP] Quick Start\n> Press `Ctrl+K` to jump anywhere, `Shift+Click` dots to bind them visually, or type `/` in the editor for slash commands (`/mermaid`, `/math`, `/callout`).\n\n## Core Pillars\n- [[Knowledge Graph Architecture]]\n- [[AI Agents & MCP]]\n\n```mermaid\nflowchart LR\n  H[Human Notes] --> G((Second Brain))\n  A[AI Agents via MCP] --> G\n  G --> I[Living Synthesis]\n```\n\n#welcome #guide\n"
      );
      await api.create(
        "Knowledge Graph Architecture",
        "",
        "Every note is a plain Markdown file with YAML frontmatter and `[[wikilinks]]`.\n\nSemantic similarity connects related ideas automatically via local vector embeddings:\n\n$$\n\\text{sim}(u, v) = \\frac{u \\cdot v}{\\|u\\| \\|v\\|}\n$$\n\nSee also: [[Welcome to Second Brain]] and [[AI Agents & MCP]].\n\n#architecture #graph\n"
      );
      await api.create(
        "AI Agents & MCP",
        "",
        "Connect Claude, Cursor, or any MCP-compatible agent to read, search, and synthesize your vault in real time.\n\n- Use the **🛡 AI Shield** in the top bar to switch between `FULL`, `APPEND ONLY`, and `READ ONLY`.\n- Lock sensitive notes with `🔒` or hide them completely with `👁‍🗨`.\n\nRelated: [[Welcome to Second Brain]] · [[Knowledge Graph Architecture]].\n\n#ai #mcp\n"
      );
      await refreshMeta();
      notify("✦ Starter Graph Loaded", "Created 3 interconnected notes", "success");
      open(welcome.id, true);
    } catch (e: any) {
      notify("Could not load starter notes", e?.message || "Error", "warn");
    } finally {
      setSeedingStarter(false);
    }
  }, [seedingStarter, refreshMeta, notify, open]);

  const syncPinnedCount = useCallback(() => {
    const c = graph.nodes.filter((n) => n.fx !== undefined).length;
    setPinnedCount(c);
  }, [graph.nodes]);

  const handleUnpinAll = useCallback(() => {
    for (const n of graph.nodes) {
      n.fx = undefined;
      n.fy = undefined;
      (n as any)._explicitPin = false;
    }
    setPinnedCount(0);
    persistLayoutSoon();
    notify("Unpinned all dots", "Nodes released", "info");
  }, [graph.nodes, notify, persistLayoutSoon]);

  useEffect(() => {
    syncPinnedCount();
  }, [graphVersion, syncPinnedCount]);

  const bindNotes = useCallback(
    async (sourceId: string, targetNode: GraphNode) => {
      const srcNode = graph.nodes.find((x) => x.id === sourceId);
      const srcTitle = srcNode?.title || sourceId;
      const targetTitle = targetNode.ghost
        ? targetNode.id.replace(/^ghost:/, "")
        : targetNode.title;
      try {
        await api.link(sourceId, targetTitle);
        notify("🔗 Linked dots", `[[${srcTitle}]] → [[${targetTitle}]]`, "success");
      } catch (err: any) {
        notify("Could not link notes", err?.message || "Error", "warn");
      } finally {
        setLinkSourceId(null);
        setMouseGraphPos(null);
      }
    },
    [graph.nodes, notify]
  );

  const handleNodeClick = useCallback(
    async (node: any, event: MouseEvent) => {
      const n = node as GraphNode;

      // 1. If we already have a source dot waiting to be bound, bind it to this clicked target dot
      if (linkSourceId) {
        if (linkSourceId === n.id) {
          setLinkSourceId(null);
          return;
        }
        await bindNotes(linkSourceId, n);
        return;
      }

      // 2. If user Shift+Clicks a non-ghost node OR is in "🔗 Connect Dots" mode, start binding from this dot
      if ((event?.shiftKey || linkMode) && !n.ghost) {
        setLinkSourceId(n.id);
        if (typeof n.x === "number" && typeof n.y === "number") {
          setMouseGraphPos({ x: n.x, y: n.y });
        }
        notify("Select target dot", `Binding from [[${n.title}]] → click any dot`, "info");
        return;
      }

      // 3. Alt+Click toggles Pin/Unpin on the dot
      if (event?.altKey) {
        if (n.fx !== undefined) {
          n.fx = undefined;
          n.fy = undefined;
          (n as any)._explicitPin = false;
          notify("Unpinned dot", n.title, "info");
        } else {
          n.fx = n.x;
          n.fy = n.y;
          (n as any)._explicitPin = true;
          notify("📌 Pinned dot in place", n.title, "info");
        }
        syncPinnedCount();
        persistLayoutSoon();
        return;
      }

      // 4. Normal click: materialize ghost or open note
      if (n.ghost) {
        const title = n.id.replace(/^ghost:/, "");
        try {
          const created = await api.create(title);
          await refreshMeta();
          notify("Created note from ghost", `[[${created.title}]]`, "success");
          open(created.id, true);
        } catch {
          // ignore if conflict
        }
      } else {
        open(n.id, false);
      }
    },
    [linkSourceId, linkMode, bindNotes, notify, open, refreshMeta, syncPinnedCount]
  );

  const handleNodeRightClick = useCallback((node: any, event: MouseEvent) => {
    event.preventDefault();
    const n = node as GraphNode;
    const clampedX = Math.max(8, Math.min(event.clientX, window.innerWidth - 245));
    const clampedY = Math.max(8, Math.min(event.clientY, window.innerHeight - 360));
    setLinkMenu(null);
    setNodeMenu({ x: clampedX, y: clampedY, node: n });
  }, []);

  const handleLinkRightClick = useCallback(
    (link: any, event: MouseEvent) => {
      event.preventDefault();
      const l = link as GraphLink;
      const srcId = idOf(l.source);
      const tgtId = idOf(l.target);
      const srcNode = graph.nodes.find((x) => x.id === srcId);
      const tgtNode = graph.nodes.find((x) => x.id === tgtId);
      const srcTitle = srcNode?.title || srcId.replace(/^ghost:/, "").split("/").pop() || srcId;
      const tgtTitle = tgtNode?.ghost
        ? tgtId.replace(/^ghost:/, "")
        : tgtNode?.title || tgtId.replace(/^ghost:/, "").split("/").pop() || tgtId;
      const clampedX = Math.max(8, Math.min(event.clientX, window.innerWidth - 260));
      const clampedY = Math.max(8, Math.min(event.clientY, window.innerHeight - 130));
      setNodeMenu(null);
      setLinkMenu({
        x: clampedX,
        y: clampedY,
        sourceId: srcId,
        targetId: tgtId,
        sourceTitle: srcTitle,
        targetTitle: tgtTitle,
      });
    },
    [graph.nodes]
  );

  // Exact pointer hitbox: always computed LIVE from current (n.x, n.y) so moving a dot never leaves a stale hitbox behind
  const paintNodePointerArea = useCallback(
    (node: any, color: string, ctx: CanvasRenderingContext2D, globalScale: number) => {
      const n = node as GraphNode & { _pillMeta?: [number, number, number] };
      const x = n.x ?? 0;
      const y = n.y ?? 0;
      const r = nodeRadius(n);
      const hitR = Math.max(r + 4.5, 11 / Math.sqrt(Math.max(0.25, globalScale)));

      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x, y, hitR, 0, Math.PI * 2);
      ctx.fill();

      // Anchor pill hitbox dynamically to live (x, y) using relative dimensions only
      if (n._pillMeta) {
        const [bw, bh, offsetY] = n._pillMeta;
        ctx.fillRect(x - bw / 2 - 1, y + offsetY - 1, bw + 2, bh + 2);
      }
    },
    []
  );

  // Draw soft translucent nebula cluster halos behind folders, plus live elastic link tether when binding dots
  const paintClusters = useCallback(
    (ctx: CanvasRenderingContext2D, globalScale: number) => {
      if (showClusters) {
        const groups = new Map<string, GraphNode[]>();
        for (const n of graphData.nodes) {
          if (n.ghost || typeof n.x !== "number" || typeof n.y !== "number") continue;
          const topFolder = (n.folder || "").split("/")[0];
          if (!topFolder) continue;
          if (!groups.has(topFolder)) groups.set(topFolder, []);
          groups.get(topFolder)!.push(n);
        }

        ctx.save();
        for (const [folder, list] of groups.entries()) {
          if (list.length === 0) continue;
          let cx = 0;
          let cy = 0;
          for (const n of list) {
            cx += n.x!;
            cy += n.y!;
          }
          cx /= list.length;
          cy /= list.length;

          let maxD = 0;
          for (const n of list) {
            const d = Math.hypot(n.x! - cx, n.y! - cy);
            if (d > maxD) maxD = d;
          }
          const radius = Math.max(46, maxD + 40);
          const st = clusterStyle(folder);

          const grad = ctx.createRadialGradient(cx, cy, radius * 0.15, cx, cy, radius);
          grad.addColorStop(0, st.fill);
          grad.addColorStop(0.75, st.fill);
          grad.addColorStop(1, "rgba(0, 0, 0, 0)");

          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(cx, cy, radius, 0, Math.PI * 2);
          ctx.fill();

          ctx.strokeStyle = st.stroke;
          ctx.lineWidth = 0.8 / Math.sqrt(globalScale);
          ctx.setLineDash([4 / Math.sqrt(globalScale), 4 / Math.sqrt(globalScale)]);
          ctx.beginPath();
          ctx.arc(cx, cy, radius * 0.92, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);

          if (globalScale > 0.55) {
            const fontSize = Math.max(4.5, 9.5 / Math.sqrt(globalScale));
            ctx.font = `600 ${fontSize}px "JetBrains Mono", monospace`;
            ctx.textAlign = "center";
            ctx.textBaseline = "bottom";
            ctx.fillStyle = st.label;
            ctx.fillText(folder.toUpperCase(), cx, cy - radius * 0.92 - 3);
          }
        }
        ctx.restore();
      }

      // Draw live glowing elastic link line from linkSourceId to hovered node or cursor
      if (linkSourceId) {
        const srcNode = graphData.nodes.find((n) => n.id === linkSourceId);
        if (srcNode && typeof srcNode.x === "number" && typeof srcNode.y === "number") {
          const hoverNode = hoverId
            ? graphData.nodes.find((n) => n.id === hoverId)
            : undefined;
          const tx =
            hoverNode && typeof hoverNode.x === "number"
              ? hoverNode.x
              : mouseGraphPos?.x ?? srcNode.x;
          const ty =
            hoverNode && typeof hoverNode.y === "number"
              ? hoverNode.y
              : mouseGraphPos?.y ?? srcNode.y;

          ctx.save();
          ctx.strokeStyle = "#22d3ee";
          ctx.lineWidth = 2.2 / Math.sqrt(globalScale);
          ctx.setLineDash([5 / Math.sqrt(globalScale), 4 / Math.sqrt(globalScale)]);
          ctx.beginPath();
          ctx.moveTo(srcNode.x, srcNode.y);
          ctx.lineTo(tx, ty);
          ctx.stroke();
          ctx.setLineDash([]);

          ctx.fillStyle = "#22d3ee";
          ctx.beginPath();
          ctx.arc(tx, ty, 3.2 / Math.sqrt(globalScale), 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      }
    },
    [graphData.nodes, showClusters, linkSourceId, hoverId, mouseGraphPos]
  );

  const paintNode = useCallback(
    (node: any, ctx: CanvasRenderingContext2D, globalScale: number) => {
      const n = node as GraphNode;
      const x = n.x ?? 0;
      const y = n.y ?? 0;
      const now = performance.now();
      const anim = nodeAnims.get(n.id);

      const baseR = nodeRadius(n);
      let scale = 1;
      let isAnimating = false;

      if (anim?.born && now - anim.born < ANIM.born) {
        const t = (now - anim.born) / ANIM.born;
        scale = Math.max(0.05, easeOutBack(t));
        isAnimating = true;
      }
      const r = baseR * scale;

      const isHovered = hoverId === n.id;
      const isLinkSource = linkSourceId === n.id;
      const isOnPath = pathNodeSet.has(n.id);
      const isNeighbor = hoverId ? neighbors.get(hoverId)?.has(n.id) ?? false : false;
      const dimmed =
        (hoverId !== null && !linkSourceId && !isHovered && !isNeighbor) ||
        (pathNodeSet.size > 0 && !isOnPath);
      const nodeAgents = agentsByNode.get(n.id);

      ctx.save();
      if (dimmed) ctx.globalAlpha = 0.14;

      // 1. Thought animation: slow violet breathing aura
      if (anim?.thought && now - anim.thought < ANIM.thought) {
        isAnimating = true;
        const t = (now - anim.thought) / ANIM.thought;
        const pulse = 0.5 + 0.5 * Math.sin(t * Math.PI * 6);
        const auraR = r + 7 + pulse * 9;
        const grad = ctx.createRadialGradient(x, y, r * 0.5, x, y, auraR);
        grad.addColorStop(0, `rgba(167, 139, 250, ${0.46 * (1 - t)})`);
        grad.addColorStop(1, "rgba(167, 139, 250, 0)");
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(x, y, auraR, 0, Math.PI * 2);
        ctx.fill();
      }

      // 2. Write animation: amber radial bloom
      if (anim?.write && now - anim.write < ANIM.write) {
        isAnimating = true;
        const t = (now - anim.write) / ANIM.write;
        const bloomR = r + 20 * Math.sin(t * Math.PI);
        const grad = ctx.createRadialGradient(x, y, r * 0.3, x, y, Math.max(r + 1, bloomR));
        grad.addColorStop(0, `rgba(251, 191, 36, ${0.8 * (1 - t)})`);
        grad.addColorStop(1, "rgba(251, 191, 36, 0)");
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(x, y, Math.max(r + 1, bloomR), 0, Math.PI * 2);
        ctx.fill();
      }

      // 3. Read animation: expanding cyan (AI) or teal (human) ring
      if (anim?.read && now - anim.read < ANIM.read) {
        isAnimating = true;
        const t = (now - anim.read) / ANIM.read;
        const isHuman = anim.readWho === "human";
        const maxExpand = isHuman ? 15 : 26;
        const ringR = r + t * maxExpand;
        ctx.strokeStyle = isHuman
          ? `rgba(94, 234, 212, ${(1 - t) * 0.78})`
          : `rgba(34, 211, 238, ${(1 - t) * 0.92})`;
        ctx.lineWidth = (isHuman ? 1.5 : 2.3) / Math.sqrt(globalScale);
        ctx.beginPath();
        ctx.arc(x, y, ringR, 0, Math.PI * 2);
        ctx.stroke();
      }

      // 4. Search animation: cyan ripple proportional to score
      if (anim?.search && now - anim.search < ANIM.search) {
        isAnimating = true;
        const t = (now - anim.search) / ANIM.search;
        const score = Math.max(0.25, anim.score ?? 0.6);
        const ripR = r + t * (13 + score * 15);
        ctx.strokeStyle = `rgba(34, 211, 238, ${(1 - t) * score * 0.88})`;
        ctx.lineWidth = 1.7 / Math.sqrt(globalScale);
        ctx.beginPath();
        ctx.arc(x, y, ripR, 0, Math.PI * 2);
        ctx.stroke();
      }

      // 5. Node core
      const customColor = !n.ghost ? matchColorGroup(n, colorGroups) : null;
      if (n.ghost) {
        ctx.fillStyle = "rgba(15, 23, 42, 0.55)";
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = "rgba(148, 163, 184, 0.55)";
        ctx.lineWidth = 1.15 / Math.sqrt(globalScale);
        ctx.setLineDash([2.5, 2.5]);
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      } else if (customColor) {
        ctx.fillStyle = customColor;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 0.9 / Math.sqrt(globalScale);
        ctx.beginPath();
        ctx.arc(x, y, r + 1.3, 0, Math.PI * 2);
        ctx.stroke();
      } else if (n.author === "ai") {
        // LOD scaling: skip expensive multi-stop radial gradients when zoomed far out
        if (globalScale >= 0.45) {
          const breathe = 1 + 0.08 * Math.sin(now * 0.0025 + (n.degree || 1));
          const grad = ctx.createRadialGradient(x, y, 0, x, y, r * 2.1 * breathe);
          grad.addColorStop(0, "rgba(167, 139, 250, 0.38)");
          grad.addColorStop(1, "rgba(167, 139, 250, 0)");
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(x, y, r * 2.1 * breathe, 0, Math.PI * 2);
          ctx.fill();

          const coreGrad = ctx.createRadialGradient(x - r * 0.25, y - r * 0.25, 0, x, y, r);
          coreGrad.addColorStop(0, "#ddd6fe");
          coreGrad.addColorStop(0.55, "#a78bfa");
          coreGrad.addColorStop(1, "#7c3aed");
          ctx.fillStyle = coreGrad;
        } else {
          ctx.fillStyle = "#a78bfa";
        }
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = "rgba(221, 214, 254, 0.72)";
        ctx.lineWidth = 0.95 / Math.sqrt(globalScale);
        ctx.beginPath();
        ctx.arc(x, y, r + 1.4, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        if (globalScale >= 0.45) {
          const grad = ctx.createRadialGradient(x, y, 0, x, y, r * 1.85);
          grad.addColorStop(0, "rgba(94, 234, 212, 0.28)");
          grad.addColorStop(1, "rgba(94, 234, 212, 0)");
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(x, y, r * 1.85, 0, Math.PI * 2);
          ctx.fill();

          const coreGrad = ctx.createRadialGradient(x - r * 0.25, y - r * 0.25, 0, x, y, r);
          coreGrad.addColorStop(0, "#ffffff");
          coreGrad.addColorStop(0.6, "#ccfbf1");
          coreGrad.addColorStop(1, "#5eead4");
          ctx.fillStyle = coreGrad;
        } else {
          ctx.fillStyle = "#5eead4";
        }
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = "rgba(94, 234, 212, 0.65)";
        ctx.lineWidth = 0.95 / Math.sqrt(globalScale);
        ctx.beginPath();
        ctx.arc(x, y, r + 1.1, 0, Math.PI * 2);
        ctx.stroke();
      }

      // 6. Open note white ring + hover grab ring + active link-source ring + path ring
      if (isOnPath || isLinkSource || openId === n.id || isHovered) {
        ctx.strokeStyle = isOnPath
          ? "#fbbf24"
          : isLinkSource
          ? "#22d3ee"
          : openId === n.id
          ? "#ffffff"
          : "rgba(34, 211, 238, 0.85)";
        ctx.lineWidth =
          (isOnPath || isLinkSource ? 2.4 : openId === n.id ? 1.9 : 1.5) /
          Math.sqrt(globalScale);
        ctx.beginPath();
        ctx.arc(x, y, r + 3.4, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Pinned indicator dot at top-right of node
      if (n.fx !== undefined) {
        ctx.fillStyle = "#fbbf24";
        ctx.beginPath();
        ctx.arc(x + r * 0.85, y - r * 0.85, 2.2 / Math.sqrt(globalScale), 0, Math.PI * 2);
        ctx.fill();
      }

      // 7. Live AI Agent Presence Beacon directly on the node
      if (nodeAgents && nodeAgents.length > 0) {
        const orbitR = r + 5.2;
        const rot = (now * 0.002) % (Math.PI * 2);
        ctx.strokeStyle = "rgba(34, 211, 238, 0.85)";
        ctx.lineWidth = 1.4 / Math.sqrt(globalScale);
        ctx.setLineDash([4 / Math.sqrt(globalScale), 3 / Math.sqrt(globalScale)]);
        ctx.beginPath();
        ctx.arc(x, y, orbitR, rot, rot + Math.PI * 1.65);
        ctx.stroke();
        ctx.setLineDash([]);

        const primary = nodeAgents[0];
        const badgeText = `⚡ ${primary.agent} · ${primary.action}`;
        const bFont = Math.max(3.6, 9.5 / Math.sqrt(globalScale));
        ctx.font = `600 ${bFont}px "JetBrains Mono", monospace`;
        const bW = ctx.measureText(badgeText).width;
        const bPadX = 4.5 / Math.sqrt(globalScale);
        const bPadY = 2 / Math.sqrt(globalScale);
        const boxW = bW + bPadX * 2;
        const boxH = bFont + bPadY * 2;
        const boxX = x - boxW / 2;
        const boxY = y - orbitR - boxH - 2.5 / Math.sqrt(globalScale);

        roundRectPath(ctx, boxX, boxY, boxW, boxH, 3.5 / Math.sqrt(globalScale));
        ctx.fillStyle = "rgba(18, 16, 36, 0.94)";
        ctx.fill();
        ctx.strokeStyle = "rgba(34, 211, 238, 0.7)";
        ctx.lineWidth = 0.9 / Math.sqrt(globalScale);
        ctx.stroke();

        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillStyle = "#22d3ee";
        ctx.fillText(badgeText, x, boxY + boxH / 2 + 0.2 / Math.sqrt(globalScale));
      }

      // 8. Pill-backed crisp labels
      const isFocus =
        isHovered ||
        isLinkSource ||
        isOnPath ||
        openId === n.id ||
        isAnimating ||
        Boolean(nodeAgents?.length);
      const showLabel =
        isFocus ||
        isNeighbor ||
        (!n.ghost && globalScale > 0.85) ||
        (n.ghost && globalScale > 1.75);

      if (showLabel && !dimmed) {
        const alpha = isFocus
          ? 0.98
          : isNeighbor
          ? 0.92
          : Math.min(0.92, Math.max(0.25, (globalScale - 0.8) * 0.95));

        const fontSize = Math.max(3.8, (isFocus ? 11.5 : 10.5) / Math.sqrt(globalScale));
        ctx.font = `${isFocus ? 600 : 500} ${fontSize}px Inter, sans-serif`;
        const labelText = n.title;
        const textW = ctx.measureText(labelText).width;
        const padX = 4.5 / Math.sqrt(globalScale);
        const padY = 2.2 / Math.sqrt(globalScale);
        const boxW = textW + padX * 2;
        const boxH = fontSize + padY * 2;
        const offsetY = r + 3.5 / Math.sqrt(globalScale);
        const boxX = x - boxW / 2;
        const boxY = y + offsetY;
        (n as any)._pillMeta = [boxW, boxH, offsetY];

        roundRectPath(ctx, boxX, boxY, boxW, boxH, 3.5 / Math.sqrt(globalScale));
        ctx.fillStyle = isFocus
          ? "rgba(12, 14, 23, 0.92)"
          : `rgba(7, 8, 13, ${0.76 * alpha})`;
        ctx.fill();

        if (isFocus) {
          ctx.strokeStyle = isOnPath
            ? "#fbbf24"
            : isLinkSource
            ? "#22d3ee"
            : openId === n.id
            ? "rgba(255, 255, 255, 0.45)"
            : n.author === "ai"
            ? "rgba(167, 139, 250, 0.55)"
            : "rgba(34, 211, 238, 0.55)";
          ctx.lineWidth = 0.8 / Math.sqrt(globalScale);
          ctx.stroke();
        }

        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillStyle = n.ghost
          ? `rgba(148, 163, 184, ${alpha * 0.85})`
          : isFocus
          ? "#ffffff"
          : `rgba(226, 232, 240, ${alpha})`;
        ctx.fillText(labelText, x, boxY + boxH / 2 + 0.3 / Math.sqrt(globalScale));
      } else {
        (n as any)._pillMeta = undefined;
      }

      ctx.restore();
    },
    [hoverId, linkSourceId, pathNodeSet, neighbors, openId, agentsByNode, colorGroups]
  );

  // Curved links with directional arrowheads, slow ambient neural drift on AI links, and burst particle on link.created
  const paintLink = useCallback(
    (link: any, ctx: CanvasRenderingContext2D, globalScale: number) => {
      const l = link as GraphLink;
      const src = l.source as GraphNode;
      const tgt = l.target as GraphNode;
      if (typeof src.x !== "number" || typeof tgt.x !== "number") return;

      const sx = src.x;
      const sy = src.y ?? 0;
      const tx = tgt.x;
      const ty = tgt.y ?? 0;

      const dx = tx - sx;
      const dy = ty - sy;
      const dist = Math.hypot(dx, dy);
      if (dist < 1) return;

      // Single clean straight line between connected dots
      const mx = (sx + tx) / 2;
      const my = (sy + ty) / 2;
      const cx = mx;
      const cy = my;

      const sId = idOf(l.source);
      const tId = idOf(l.target);
      const key = linkKey(l);
      const now = performance.now();
      const animStart = linkAnims.get(key);
      const isAnimating = animStart !== undefined && now - animStart < ANIM.link;
      const isPathEdge = pathEdgeSet.has(key);
      const isHoverLink = hoverLinkKey === key;

      const connectedToHover = hoverId !== null && (sId === hoverId || tId === hoverId);
      const connectedToOpen = openId !== null && (sId === openId || tId === openId);
      const dimmed =
        (hoverId !== null && !connectedToHover && !isAnimating && !isHoverLink) ||
        (pathEdgeSet.size > 0 && !isPathEdge);

      ctx.save();
      if (dimmed) ctx.globalAlpha = 0.08;

      if (isAnimating && animStart !== undefined) {
        const t = (now - animStart) / ANIM.link;
        ctx.strokeStyle = `rgba(167, 139, 250, ${0.9 * (1 - t * 0.45)})`;
        ctx.lineWidth = 2.4 / Math.sqrt(globalScale);
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.quadraticCurveTo(cx, cy, tx, ty);
        ctx.stroke();

        const [px, py] = quadBezier(sx, sy, cx, cy, tx, ty, t);
        const pr = 3.5 / Math.sqrt(globalScale);
        const pGrad = ctx.createRadialGradient(px, py, 0, px, py, pr * 2.4);
        pGrad.addColorStop(0, "#ffffff");
        pGrad.addColorStop(0.4, "#ddd6fe");
        pGrad.addColorStop(1, "rgba(167, 139, 250, 0)");
        ctx.fillStyle = pGrad;
        ctx.beginPath();
        ctx.arc(px, py, pr * 2.4, 0, Math.PI * 2);
        ctx.fill();
      } else {
        const isAI = l.by === "ai";
        ctx.strokeStyle = isHoverLink
          ? "rgba(248, 113, 113, 0.95)"
          : isPathEdge
          ? "rgba(251, 191, 36, 0.92)"
          : isAI
          ? connectedToHover
            ? "rgba(167, 139, 250, 0.85)"
            : connectedToOpen
            ? "rgba(167, 139, 250, 0.55)"
            : "rgba(167, 139, 250, 0.34)"
          : connectedToHover
          ? "rgba(94, 234, 212, 0.8)"
          : connectedToOpen
          ? "rgba(94, 234, 212, 0.45)"
          : "rgba(148, 163, 184, 0.24)";

        ctx.lineWidth =
          (isPathEdge
            ? 2.2
            : connectedToHover
            ? 1.65
            : connectedToOpen
            ? 1.25
            : 0.95) / Math.sqrt(globalScale);
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.quadraticCurveTo(cx, cy, tx, ty);
        ctx.stroke();

        const tgtR = nodeRadius(tgt) + 2.5;
        const tArrow = Math.max(0.55, Math.min(0.92, 1 - tgtR / dist));
        const [ax, ay] = quadBezier(sx, sy, cx, cy, tx, ty, tArrow);
        const txTan = 2 * (1 - tArrow) * (cx - sx) + 2 * tArrow * (tx - cx);
        const tyTan = 2 * (1 - tArrow) * (cy - sy) + 2 * tArrow * (ty - cy);
        const angle = Math.atan2(tyTan, txTan);
        const arrowLen = (connectedToHover || isPathEdge ? 4.8 : 3.6) / Math.sqrt(globalScale);

        ctx.fillStyle = ctx.strokeStyle;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(
          ax - arrowLen * Math.cos(angle - Math.PI / 6),
          ay - arrowLen * Math.sin(angle - Math.PI / 6)
        );
        ctx.lineTo(
          ax - arrowLen * Math.cos(angle + Math.PI / 6),
          ay - arrowLen * Math.sin(angle + Math.PI / 6)
        );
        ctx.closePath();
        ctx.fill();

        // Only show moving signal dots when an AI agent is actively using this connection (within the last 12s)
        const nowEpoch = Date.now();
        const agentUsingEdge =
          (agentsByNode.get(sId)?.some((ag) => nowEpoch - new Date(ag.ts).getTime() < 12000) ?? false) ||
          (agentsByNode.get(tId)?.some((ag) => nowEpoch - new Date(ag.ts).getTime() < 12000) ?? false);

        if (!dimmed && agentUsingEdge) {
          let hash = 0;
          for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) | 0;
          const phase = ((now * 0.00055 + Math.abs(hash) * 0.13) % 1 + 1) % 1;
          const [px, py] = quadBezier(sx, sy, cx, cy, tx, ty, phase);
          const dotR = 2.1 / Math.sqrt(globalScale);
          ctx.fillStyle = "rgba(34, 211, 238, 0.9)";
          ctx.beginPath();
          ctx.arc(px, py, dotR, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      ctx.restore();
    },
    [hoverId, hoverLinkKey, openId, pathEdgeSet, agentsByNode]
  );

  // Exact straight-line pointer hitbox for connections so right-clicking any link line hits cleanly
  const paintLinkPointerArea = useCallback(
    (link: any, color: string, ctx: CanvasRenderingContext2D, globalScale: number) => {
      const l = link as GraphLink;
      const src = l.source as GraphNode;
      const tgt = l.target as GraphNode;
      if (typeof src.x !== "number" || typeof tgt.x !== "number") return;
      const sx = src.x;
      const sy = src.y ?? 0;
      const tx = tgt.x;
      const ty = tgt.y ?? 0;
      if (Math.hypot(tx - sx, ty - sy) < 1) return;
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(6, 11 / Math.sqrt(Math.max(0.25, globalScale)));
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(tx, ty);
      ctx.stroke();
    },
    []
  );

  const linkSourceTitle = useMemo(() => {
    if (!linkSourceId) return "";
    return graph.nodes.find((n) => n.id === linkSourceId)?.title ?? linkSourceId;
  }, [linkSourceId, graph.nodes]);

  const hoveredInspector = useMemo(() => {
    if (!hoverId) return null;
    const gn = graph.nodes.find((x) => x.id === hoverId);
    if (!gn) return null;
    const summary = notes.find((x) => x.id === hoverId);
    const ags = agentsByNode.get(hoverId) ?? [];
    return { gn, summary, ags };
  }, [hoverId, graph.nodes, notes, agentsByNode]);

  // Check if there is a direct edge between openId and nodeMenu.node.id so we can offer 1-click Unlink
  const existingOpenEdge = useMemo(() => {
    if (!openId || !nodeMenu) return null;
    const targetId = nodeMenu.node.id;
    for (const l of graph.links) {
      const s = idOf(l.source);
      const t = idOf(l.target);
      if (s === openId && t === targetId) return { dir: "out" as const, sourceId: openId, targetNode: nodeMenu.node };
      if (s === targetId && t === openId) return { dir: "in" as const, sourceId: targetId, targetNode: graph.nodes.find((x) => x.id === openId)! };
    }
    return null;
  }, [openId, nodeMenu, graph.links, graph.nodes]);

  return (
    <div
      ref={containerRef}
      onMouseMove={handleMouseMove}
      style={{
        width: "100%",
        height: "100%",
        position: "relative",
        cursor: linkSourceId || linkMode ? "crosshair" : hoverId ? "grab" : "default",
      }}
    >
      <div className="graph-hud-top">
        <div className="graph-hud-group">
          {!isCompact && (
            <span style={{ fontSize: 11, color: "var(--text-dim)", padding: "0 4px" }}>
              Scope:
            </span>
          )}
          <div className="seg-group">
            <button
              className={`seg-btn ${localDepth === 0 ? "active" : ""}`}
              onClick={() => setLocalDepth(0)}
              title="Show entire knowledge graph"
            >
              {isCompact ? "All" : "Global"}
            </button>
            {([1, 2] as const).map((d) => (
              <button
                key={d}
                className={`seg-btn ${localDepth === d ? "active" : ""}`}
                onClick={() => {
                  if (openId) setLocalDepth(d);
                }}
                disabled={!openId}
                style={{ opacity: openId ? 1 : 0.45 }}
                title={
                  openId
                    ? `Filter to ${d}-hop neighborhood around open note`
                    : "Open a note first to use Local Graph mode"
                }
              >
                {d}-Hop
              </button>
            ))}
          </div>
          {localDepth > 0 && openId && (
            <span
              style={{
                fontSize: 11,
                color: "var(--cyan)",
                fontFamily: "var(--font-mono)",
                padding: "0 4px",
              }}
            >
              {hopMap.size}n
            </span>
          )}
          {pathNodes && (
            <button
              className="btn active"
              style={{ borderColor: "var(--amber)", color: "var(--amber)" }}
              onClick={() => setPathNodes(null)}
              title="Clear shortest-path highlight"
            >
              ⟿ {pathNodes.length - 1}h ✕
            </button>
          )}
        </div>

        <div className="graph-hud-group">
          <button
            className={`btn cyan ${linkMode || linkSourceId ? "active" : ""}`}
            onClick={() => {
              if (linkMode || linkSourceId) {
                setLinkMode(false);
                setLinkSourceId(null);
              } else {
                setLinkMode(true);
                notify(
                  "Connect Dots mode active",
                  "Click a source dot, then click a target dot (or Shift+Click any dot)",
                  "info"
                );
              }
            }}
            title="Bind one dot to another visually (or hold Shift + Click any dot)"
          >
            {isCompact ? "🔗" : "🔗 Connect Dots"}
          </button>
          {pinnedCount > 0 && (
            <button
              className="btn"
              onClick={handleUnpinAll}
              title="Release all pinned dots"
            >
              {isCompact ? `📌${pinnedCount}` : `📌 Unpin (${pinnedCount})`}
            </button>
          )}
          <button
            className={`btn ${showClusters ? "active" : ""}`}
            onClick={() => setShowClusters((v) => !v)}
            title="Toggle folder cluster nebula halos"
          >
            {isCompact ? "◌" : "◌ Clusters"}
          </button>
          <button
            className="btn"
            onClick={handleFitView}
            title="Fit graph in viewport"
          >
            {isCompact ? "⛶" : "⛶ Fit"}
          </button>
          <button
            className="btn"
            onClick={handleExportPng}
            title="Export high-resolution graph snapshot (.png)"
          >
            📷
          </button>
          <button
            className={`btn ${settingsOpen ? "cyan active" : ""}`}
            onClick={() => setSettingsOpen((v) => !v)}
            title="Graph Physics & Color Groups"
          >
            ⚙
          </button>
        </div>
      </div>

      {/* Graph Physics Sliders & Custom Color Groups Popover */}
      {settingsOpen && (
        <div className="graph-settings-popover" onClick={(e) => e.stopPropagation()}>
          <div className="graph-settings-head">
            <span>⚙ Graph Settings</span>
            <button
              className="btn"
              style={{ padding: "1px 6px", fontSize: 10.5 }}
              onClick={() =>
                setPhysics({ charge: -245, linkDistance: 95, orphanGravity: 0.08, collisionPadding: 26 })
              }
            >
              Reset
            </button>
          </div>
          <div className="graph-slider-row">
            <span>Repel ({Math.abs(physics.charge)})</span>
            <input
              type="range"
              min={80}
              max={450}
              value={Math.abs(physics.charge)}
              onChange={(e) => setPhysics((p) => ({ ...p, charge: -Number(e.target.value) }))}
            />
          </div>
          <div className="graph-slider-row">
            <span>Link Dist ({physics.linkDistance})</span>
            <input
              type="range"
              min={45}
              max={180}
              value={physics.linkDistance}
              onChange={(e) => setPhysics((p) => ({ ...p, linkDistance: Number(e.target.value) }))}
            />
          </div>
          <div className="graph-slider-row">
            <span>Orphan Pull ({Math.round(physics.orphanGravity * 100)}%)</span>
            <input
              type="range"
              min={2}
              max={18}
              value={Math.round(physics.orphanGravity * 100)}
              onChange={(e) =>
                setPhysics((p) => ({ ...p, orphanGravity: Number(e.target.value) / 100 }))
              }
            />
          </div>
          <div className="graph-slider-row">
            <span>Spacing ({physics.collisionPadding})</span>
            <input
              type="range"
              min={12}
              max={48}
              value={physics.collisionPadding}
              onChange={(e) =>
                setPhysics((p) => ({ ...p, collisionPadding: Number(e.target.value) }))
              }
            />
          </div>

          <div className="graph-settings-head" style={{ marginTop: 10 }}>
            <span>🎨 Color Groups</span>
          </div>
          {colorGroups.map((g, idx) => (
            <div key={idx} className="color-group-row">
              <span className="color-swatch" style={{ background: g.color }} />
              <span style={{ flex: 1, fontFamily: "var(--font-mono)", fontSize: 11 }}>{g.query}</span>
              <button
                className="btn"
                style={{ padding: "0 5px", fontSize: 10.5 }}
                onClick={() => {
                  const next = colorGroups.filter((_, i) => i !== idx);
                  setColorGroups(next);
                  localStorage.setItem("sb_graph_groups", JSON.stringify(next));
                }}
              >
                ×
              </button>
            </div>
          ))}
          <div style={{ display: "flex", gap: 4, marginTop: 6 }}>
            <input
              className="prop-inline-input"
              style={{ flex: 1, minWidth: 0 }}
              placeholder="#tag or folder:Projects"
              value={groupQueryDraft}
              onChange={(e) => setGroupQueryDraft(e.target.value)}
            />
            <input
              type="color"
              value={groupColorDraft}
              onChange={(e) => setGroupColorDraft(e.target.value)}
              style={{ width: 26, height: 24, border: "none", background: "transparent", cursor: "pointer" }}
            />
            <button
              className="btn cyan"
              style={{ padding: "2px 7px", fontSize: 11 }}
              onClick={() => {
                const q = groupQueryDraft.trim();
                if (!q) return;
                const next = [...colorGroups, { query: q, color: groupColorDraft }];
                setColorGroups(next);
                localStorage.setItem("sb_graph_groups", JSON.stringify(next));
                setGroupQueryDraft("");
              }}
            >
              +
            </button>
          </div>
        </div>
      )}

      {/* Empty-Vault Welcome State */}
      {conn === "live" && graph.nodes.length === 0 && (
        <div className="empty-vault-card">
          <div style={{ fontSize: 28, marginBottom: 8 }}>✦</div>
          <div className="empty-vault-title">Your Second Brain is Ready</div>
          <div className="empty-vault-sub">
            Start with a blank note or load a 3-note interactive starter graph with Mermaid diagrams &amp; KaTeX math.
          </div>
          <div className="empty-vault-actions">
            <button
              className="btn cyan active"
              onClick={() =>
                openDialog({
                  mode: "prompt",
                  title: "Create First Note",
                  placeholder: "e.g. Project Roadmap",
                  confirmLabel: "Create Note",
                  onConfirm: async (title) => {
                    if (!title || !title.trim()) return;
                    const created = await api.create(title.trim());
                    await refreshMeta();
                    open(created.id, true);
                  },
                })
              }
            >
              + Create First Note
            </button>
            <button
              className="btn active"
              disabled={seedingStarter}
              onClick={handleSeedStarterGraph}
            >
              {seedingStarter ? "Loading…" : "✦ Load Starter Graph"}
            </button>
          </div>
        </div>
      )}

      {/* Floating Node Hover Inspector Card (top-left below HUD) */}
      {hoveredInspector && (
        <div className="node-hover-card">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
              marginBottom: 4,
            }}
          >
            <strong style={{ color: "#fff", fontSize: 12.5 }}>
              {hoveredInspector.gn.title}
            </strong>
            <span
              className={`badge ${
                hoveredInspector.gn.ghost ? "" : hoveredInspector.gn.author
              }`}
              style={{ fontSize: 10 }}
            >
              {hoveredInspector.gn.ghost ? "ghost" : hoveredInspector.gn.author}
            </span>
          </div>
          <div style={{ color: "var(--text-dim)", fontSize: 11, marginBottom: 4 }}>
            {hoveredInspector.gn.folder || "root"} · {hoveredInspector.gn.degree} connections
            {hoveredInspector.summary
              ? ` · ${hoveredInspector.summary.word_count} words`
              : ""}
          </div>
          {hoveredInspector.gn.tags?.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginBottom: 4 }}>
              {hoveredInspector.gn.tags.slice(0, 4).map((t) => (
                <span key={t} className="badge tag" style={{ fontSize: 9.5 }}>
                  #{t}
                </span>
              ))}
            </div>
          )}
          {hoveredInspector.ags.length > 0 && (
            <div style={{ color: "var(--cyan)", fontSize: 11, fontFamily: "var(--font-mono)" }}>
              ⚡ {hoveredInspector.ags[0].agent} is {hoveredInspector.ags[0].action} here
            </div>
          )}
          <div style={{ color: "var(--text-faint)", fontSize: 10, marginTop: 3 }}>
            Click: open · Shift+Click: bind · Alt+Click: pin · Right-Click: menu
          </div>
        </div>
      )}

      {(linkMode || linkSourceId) && (
        <div className="link-mode-banner">
          {linkSourceId ? (
            <>
              <span>
                🔗 Binding from <strong>[[{linkSourceTitle}]]</strong> → Click any target dot
              </span>
              <button
                className="btn"
                style={{ padding: "1px 7px", fontSize: 11 }}
                onClick={() => setLinkSourceId(null)}
              >
                Cancel (Esc)
              </button>
            </>
          ) : (
            <>
              <span>
                🔗 Connect Dots: Click a source dot to start binding (Tip: Shift+Click works anytime)
              </span>
              <button
                className="btn"
                style={{ padding: "1px 7px", fontSize: 11 }}
                onClick={() => setLinkMode(false)}
              >
                Done
              </button>
            </>
          )}
        </div>
      )}

      {/* Time-Travel Scrubber Bar (hidden in ultra-narrow Split panes to keep bottom clean) */}
      {!isCompact && (
        <div className="time-travel-bar" title="Scrub back in time to replay how your vault grew">
          <span>⏱ Time-Travel</span>
          <input
            type="range"
            min={15}
            max={100}
            value={timePct}
            onChange={(e) => setTimePct(Number(e.target.value))}
            className="time-slider"
          />
          <span
            style={{
              fontFamily: "var(--font-mono)",
              color: timePct < 100 ? "var(--cyan)" : "var(--text-dim)",
            }}
          >
            {timePct === 100 ? "LIVE" : `${timePct}% (${graphData.nodes.length}n)`}
          </span>
        </div>
      )}

      {/* Persistent AI Presence Radar Dock (bottom-right of graph canvas) */}
      <div
        className="ai-radar-dock"
        style={
          radarCollapsed
            ? { width: "auto", minWidth: 165 }
            : isCompact
            ? { width: Math.min(255, size.width - 24), bottom: 48 }
            : undefined
        }
      >
        <div
          className="ai-radar-header"
          onClick={() => setRadarCollapsed((v) => !v)}
          title="Click to expand/collapse AI Presence Radar"
        >
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span className="ai-radar-pulse" />
            <span>AI Presence Radar ({agentList.length})</span>
          </div>
          <span>{radarCollapsed ? "▴" : "▾"}</span>
        </div>
        {!radarCollapsed && (
          <div className="ai-radar-list">
            {agentList.length === 0 ? (
              <div
                style={{
                  padding: "6px 8px",
                  fontSize: 11,
                  color: "var(--text-faint)",
                }}
              >
                No AI agents active yet. Run ✦ Gardener or connect an MCP client.
              </div>
            ) : (
              agentList.map((ag) => (
                <div
                  key={ag.agent}
                  className="ai-radar-card"
                  onClick={() => {
                    if (ag.nodeId && !ag.nodeId.startsWith("ghost:")) {
                      open(ag.nodeId, true);
                    } else if (ag.nodeId) {
                      focus(ag.nodeId);
                    }
                  }}
                  title={
                    ag.nodeTitle
                      ? `Click to jump camera to ${ag.agent} at [[${ag.nodeTitle}]]`
                      : ag.agent
                  }
                >
                  <div className="ai-radar-row1">
                    <span className="ai-radar-name">
                      <span>⚡</span>
                      <span>{ag.agent}</span>
                    </span>
                    <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                      <span className="ai-radar-action">{ag.action}</span>
                      <span
                        style={{
                          fontSize: 10,
                          color: "var(--text-faint)",
                          fontFamily: "var(--font-mono)",
                        }}
                      >
                        {relTimeShort(ag.ts)}
                      </span>
                    </div>
                  </div>
                  <div className="ai-radar-pos">
                    <span style={{ color: "var(--text-faint)", fontSize: 10.5 }}>
                      at:
                    </span>
                    <span style={{ color: "var(--cyan)", fontWeight: 500 }}>
                      {ag.nodeTitle ? `[[${ag.nodeTitle}]]` : "vault"}
                    </span>
                  </div>
                  {ag.detail && (
                    <div className="ai-radar-detail" title={ag.detail}>
                      {ag.detail}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </div>

      {/* Right-click context menu directly on any graph node */}
      {nodeMenu && (
        <div
          className="ctx-menu"
          style={{ left: nodeMenu.x, top: nodeMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <div
            className="ctx-item"
            onClick={async () => {
              const n = nodeMenu.node;
              setNodeMenu(null);
              if (n.ghost) {
                const title = n.id.replace(/^ghost:/, "");
                const created = await api.create(title);
                await refreshMeta();
                notify("Created note from ghost", `[[${created.title}]]`, "success");
                open(created.id, true);
              } else {
                open(n.id, true);
              }
            }}
          >
            <span>{nodeMenu.node.ghost ? "Create Note from Ghost" : "Open Note"}</span>
          </div>

          {!nodeMenu.node.ghost && (
            <div
              className="ctx-item"
              onClick={() => {
                const n = nodeMenu.node;
                setNodeMenu(null);
                setLinkSourceId(n.id);
                if (typeof n.x === "number" && typeof n.y === "number") {
                  setMouseGraphPos({ x: n.x, y: n.y });
                }
                notify("Select target dot", `Binding from [[${n.title}]] → click any dot`, "info");
              }}
            >
              <span>🔗 Start Link from Here</span>
            </div>
          )}

          {openId && openId !== nodeMenu.node.id && !existingOpenEdge && (
            <div
              className="ctx-item"
              onClick={async () => {
                const n = nodeMenu.node;
                setNodeMenu(null);
                await bindNotes(openId, n);
              }}
            >
              <span>🔗 Bind Open Note → This Dot</span>
            </div>
          )}

          {!nodeMenu.node.ghost && openId && openId !== nodeMenu.node.id && !existingOpenEdge && (
            <div
              className="ctx-item"
              onClick={async () => {
                const n = nodeMenu.node;
                const openNode = graph.nodes.find((x) => x.id === openId);
                setNodeMenu(null);
                if (openNode) {
                  await bindNotes(n.id, openNode);
                }
              }}
            >
              <span>🔗 Bind This Dot → Open Note</span>
            </div>
          )}

          {existingOpenEdge && (
            <div
              className="ctx-item danger"
              onClick={async () => {
                const { sourceId, targetNode } = existingOpenEdge;
                const targetTitle = targetNode.ghost
                  ? targetNode.id.replace(/^ghost:/, "")
                  : targetNode.title;
                setNodeMenu(null);
                try {
                  await api.unlink(sourceId, targetTitle);
                  notify(
                    "Unlinked dots",
                    `[[${sourceId.split("/").pop()}]] ✕ [[${targetTitle}]]`,
                    "info"
                  );
                } catch (e: any) {
                  notify("Unlink failed", e?.message || "Error", "warn");
                }
              }}
            >
              <span>✕ Unlink from Open Note</span>
            </div>
          )}

          {openId && openId !== nodeMenu.node.id && (
            <div
              className="ctx-item"
              onClick={() => {
                const targetId = nodeMenu.node.id;
                setNodeMenu(null);
                const found = findShortestPath(graph.links, openId, targetId);
                if (found) {
                  setPathNodes(found);
                  notify(
                    `⟿ Path (${found.length - 1} hops)`,
                    found.map((id) => id.split("/").pop()?.replace(/^ghost:/, "")).join(" → "),
                    "info"
                  );
                } else {
                  notify("No path found", "These dots are in disconnected clusters", "warn");
                }
              }}
            >
              <span>⟿ Highlight Shortest Path from Open Note</span>
            </div>
          )}

          <div
            className="ctx-item"
            onClick={() => {
              const n = nodeMenu.node;
              setNodeMenu(null);
              if (n.fx !== undefined) {
                n.fx = undefined;
                n.fy = undefined;
                (n as any)._explicitPin = false;
                fgRef.current?.d3ReheatSimulation();
                notify("Unpinned dot", n.title, "info");
              } else {
                n.fx = n.x;
                n.fy = n.y;
                (n as any)._explicitPin = true;
                notify("📌 Pinned dot in place", n.title, "info");
              }
              syncPinnedCount();
              persistLayoutSoon();
            }}
          >
            <span>{nodeMenu.node.fx !== undefined ? "📌 Unpin Dot" : "📌 Pin Dot Here"}</span>
          </div>

          <div
            className="ctx-item"
            onClick={() => {
              const title = nodeMenu.node.ghost
                ? nodeMenu.node.id.replace(/^ghost:/, "")
                : nodeMenu.node.title;
              navigator.clipboard?.writeText(`[[${title}]]`);
              notify("Copied wikilink", `[[${title}]]`, "info");
              setNodeMenu(null);
            }}
          >
            <span>Copy [[Wikilink]]</span>
          </div>

          {nodeMenu.node.ghost ? (
            <div
              className="ctx-item danger"
              onClick={async () => {
                const ghostTitle = nodeMenu.node.id.replace(/^ghost:/, "");
                setNodeMenu(null);
                try {
                  const res = await api.deleteGhost(ghostTitle);
                  await Promise.all([refreshMeta(), loadGraph()]);
                  notify(
                    "🗑 Deleted Ghost Dot",
                    `Removed [[${ghostTitle}]] from ${res.count} note(s)`,
                    "info"
                  );
                } catch (e: any) {
                  notify("Could not delete ghost", e?.message || "Error", "warn");
                }
              }}
            >
              <span>🗑 Delete Ghost Dot</span>
            </div>
          ) : (
            <>
              {(nodeMenu.node.degree || 0) > 0 && (
                <div
                  className="ctx-item danger"
                  onClick={async () => {
                    const n = nodeMenu.node;
                    setNodeMenu(null);
                    try {
                      const touched = graph.links.filter(
                        (l) => idOf(l.source) === n.id || idOf(l.target) === n.id
                      );
                      for (const l of touched) {
                        const sId = idOf(l.source);
                        const tId = idOf(l.target);
                        if (sId.startsWith("ghost:")) continue;
                        const tNode = graph.nodes.find((x) => x.id === tId);
                        const tTitle = tNode?.ghost
                          ? tId.replace(/^ghost:/, "")
                          : tNode?.title || tId.split("/").pop() || tId;
                        await api.unlink(sId, tTitle).catch(() => {});
                      }
                      await Promise.all([refreshMeta(), loadGraph()]);
                      notify(
                        "✕ Disconnected Dot",
                        `Removed ${touched.length} connection(s) from [[${n.title}]]`,
                        "info"
                      );
                    } catch (e: any) {
                      notify("Disconnect failed", e?.message || "Error", "warn");
                    }
                  }}
                >
                  <span>✕ Disconnect All ({nodeMenu.node.degree})</span>
                </div>
              )}
              <div
                className="ctx-item danger"
                onClick={() => {
                  const n = nodeMenu.node;
                  setNodeMenu(null);
                  openDialog({
                    mode: "confirm",
                    title: "Move Note to Trash",
                    message: `Move "${n.title}" to vault/.trash/? You can restore it anytime from the Trash drawer.`,
                    confirmLabel: "Move to Trash",
                    danger: true,
                    onConfirm: async () => {
                      try {
                        await api.remove(n.id);
                        closeTab(n.id);
                        await Promise.all([refreshMeta(), loadGraph()]);
                        notify("Moved to Trash", `[[${n.title}]]`, "info");
                      } catch (e: any) {
                        notify("Delete failed", e?.message || "Error", "warn");
                      }
                    },
                  });
                }}
              >
                <span>🗑 Move Note to Trash</span>
              </div>
            </>
          )}
        </div>
      )}

      {/* Right-click context menu directly on any graph connection (edge) */}
      {linkMenu && (
        <div
          className="ctx-menu"
          style={{ left: linkMenu.x, top: linkMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <div
            style={{
              padding: "4px 10px 6px",
              fontSize: 10.5,
              color: "var(--text-faint)",
              borderBottom: "1px solid var(--border)",
              marginBottom: 4,
            }}
          >
            [[{linkMenu.sourceTitle}]] → [[{linkMenu.targetTitle}]]
          </div>
          <div
            className="ctx-item danger"
            onClick={async () => {
              const lm = linkMenu;
              setLinkMenu(null);
              try {
                await api.unlink(lm.sourceId, lm.targetTitle);
                // If a reverse connection also exists on this single line, unlink it too so the line disappears cleanly
                const hasReverse = graph.links.some(
                  (l) => idOf(l.source) === lm.targetId && idOf(l.target) === lm.sourceId
                );
                if (hasReverse && !lm.targetId.startsWith("ghost:")) {
                  await api.unlink(lm.targetId, lm.sourceTitle).catch(() => {});
                }
                await Promise.all([refreshMeta(), loadGraph()]);
                notify(
                  "✕ Deleted Connection",
                  `[[${lm.sourceTitle}]] ✕ [[${lm.targetTitle}]]`,
                  "info"
                );
              } catch (e: any) {
                notify("Could not delete connection", e?.message || "Error", "warn");
              }
            }}
          >
            <span>✕ Delete Connection</span>
          </div>
        </div>
      )}

      <ForceGraph2D
        ref={fgRef}
        width={size.width}
        height={size.height}
        graphData={graphData}
        backgroundColor="rgba(0,0,0,0)"
        autoPauseRedraw={!isLive}
        onRenderFramePre={paintClusters}
        nodeCanvasObject={paintNode}
        nodePointerAreaPaint={paintNodePointerArea}
        linkCanvasObject={paintLink}
        linkPointerAreaPaint={paintLinkPointerArea}
        onNodeHover={(node: any) => setHoverId(node ? (node as GraphNode).id : null)}
        onLinkHover={(link: any) => setHoverLinkKey(link ? linkKey(link as GraphLink) : null)}
        onNodeClick={handleNodeClick}
        onNodeRightClick={handleNodeRightClick}
        onLinkRightClick={handleLinkRightClick}
        onNodeDragEnd={(node: any) => {
          const n = node as GraphNode & { _explicitPin?: boolean };
          // Release node on drop so linked dots pull each other elastically without shaking the whole map
          if (n._explicitPin) {
            n.fx = n.x;
            n.fy = n.y;
          } else {
            n.fx = undefined;
            n.fy = undefined;
          }
          syncPinnedCount();
          persistLayoutSoon();
        }}
        onEngineStop={persistLayoutSoon}
        d3AlphaDecay={0.045}
        d3VelocityDecay={0.38}
        cooldownTicks={80}
      />
    </div>
  );
}
