import { ANIM, animate, linkAnims, useStore } from "./store";
import type { BrainEvent } from "./types";

// Listeners the editor uses to react to remote changes of the open note.
type NoteListener = (e: BrainEvent) => void;
const noteListeners = new Set<NoteListener>();
export const onNoteEvent = (fn: NoteListener) => { noteListeners.add(fn); return () => noteListeners.delete(fn); };

let lastSeq: number | null = null;
let bootId: string | null = null;
let metaTimer: number | undefined;

function refreshMetaSoon() {
  clearTimeout(metaTimer);
  metaTimer = window.setTimeout(() => useStore.getState().refreshMeta().catch(() => {}), 250);
}

function recordAgentPresence(e: BrainEvent) {
  if (e.actor?.kind !== "ai") return;
  const agent = e.actor.name || "ai";
  const p = e.payload ?? {};
  const s = useStore.getState();
  const prev = s.agents[agent];

  const titleFor = (id: string | null | undefined, fallback?: string): string | null => {
    if (fallback) return fallback;
    if (!id) return null;
    const clean = id.replace(/^ghost:/, "");
    const found = s.notes.find((n) => n.id === clean) || s.graph.nodes.find((n) => n.id === id);
    return found?.title ?? clean.split("/").pop() ?? clean;
  };

  let nodeId: string | null = prev?.nodeId ?? null;
  let nodeTitle: string | null = prev?.nodeTitle ?? null;
  let action = prev?.action ?? "active";
  let detail: string | undefined;

  switch (e.type) {
    case "note.read":
      nodeId = p.id;
      nodeTitle = titleFor(p.id, p.title);
      action = "reading";
      break;
    case "note.created":
      nodeId = p.id;
      nodeTitle = titleFor(p.id, p.title);
      action = "created";
      break;
    case "note.updated":
      nodeId = p.id;
      nodeTitle = titleFor(p.id, p.title);
      action = "editing";
      break;
    case "note.renamed":
      nodeId = p.new_id;
      nodeTitle = titleFor(p.new_id, p.title);
      action = "renamed";
      break;
    case "note.deleted":
      nodeId = null;
      nodeTitle = p.title || p.id;
      action = "deleted";
      break;
    case "link.created":
      nodeId = p.target;
      nodeTitle = titleFor(p.target, p.target_title);
      action = "linked";
      detail = `${p.source_title || p.source} → ${p.target_title || p.target}`;
      break;
    case "tag.added":
      nodeId = p.id;
      nodeTitle = titleFor(p.id, p.title);
      action = "tagging";
      detail = (p.tags ?? []).map((t: string) => `#${t}`).join(" ");
      break;
    case "search.performed":
      if (p.results?.[0]) {
        nodeId = p.results[0].id;
        nodeTitle = p.results[0].title;
      }
      action = "searching";
      detail = `"${p.query}" (${p.results?.length ?? 0} hits)`;
      break;
    case "agent.thought":
      if (p.related?.[0]) {
        nodeId = p.related[0];
        nodeTitle = titleFor(p.related[0]);
      }
      action = "thinking";
      detail = p.text;
      break;
    case "agent.session":
      action = p.state === "end" ? "idle" : "connected";
      break;
    default:
      return;
  }

  s.updateAgent({
    agent,
    nodeId,
    nodeTitle,
    action,
    detail,
    ts: e.ts || new Date().toISOString(),
  });
}

function handle(e: BrainEvent, live: boolean) {
  const s = useStore.getState();
  if (e.seq) lastSeq = Math.max(lastSeq ?? 0, e.seq);
  const now = performance.now();
  const p = e.payload ?? {};
  const isAI = e.actor?.kind === "ai";
  let touched: string | null = null;
  switch (e.type) {
    case "note.read":
      animate(p.id, { read: now, readWho: isAI ? "ai" : "human" }); touched = p.id; break;
    case "note.created":
      animate(p.id, { born: now, write: now }); touched = p.id; refreshMetaSoon(); break;
    case "note.updated":
      animate(p.id, { write: now }); touched = p.id; refreshMetaSoon(); break;
    case "note.deleted":
      refreshMetaSoon();
      if (s.openId === p.id) s.open(null, false);
      break;
    case "note.renamed":
      refreshMetaSoon();
      if (s.openId === p.old_id) s.open(p.new_id, false);
      break;
    case "link.created":
      linkAnims.set(`${p.source}|${p.target}`, now);
      animate(p.target, { write: now }); touched = p.target; break;
    case "tag.added":
      animate(p.id, { write: now }); refreshMetaSoon(); break;
    case "search.performed":
      for (const r of p.results ?? []) animate(r.id, { search: now, score: r.score });
      if (isAI && p.results?.[0]) touched = p.results[0].id;
      break;
    case "agent.thought":
      for (const id of p.related ?? []) animate(id, { thought: now });
      if (p.related?.[0]) touched = p.related[0];
      break;
    case "graph.delta":
      s.applyDelta(p); break;
    case "index.status":
      s.set({ index: p }); break;
  }
  recordAgentPresence(e);
  if (e.type.startsWith("note.") && noteListeners.size) noteListeners.forEach((fn) => fn(e));
  if (live) {
    s.pushActivity(e);
    if (isAI) {
      const who = e.actor?.name || "AI";
      if (e.type === "note.created") {
        s.notify(`⚡ ${who} created note`, `[[${p.title || p.id}]]`, "ai");
      } else if (e.type === "link.created") {
        s.notify(
          `⚡ ${who} linked notes`,
          `[[${p.source_title || p.source}]] → [[${p.target_title || p.target}]]`,
          "ai"
        );
      } else if (e.type === "agent.thought" && p.text) {
        s.notify(`⚡ ${who} thought`, String(p.text).slice(0, 110), "ai");
      }
    } else if (e.source === "fs" && e.type === "note.updated") {
      s.notify("External file sync", `Reloaded [[${p.title || p.id}]] from disk`, "info");
    }
    if (isAI && touched && s.followAI && !touched.startsWith("ghost:")) {
      // let graph.delta for new nodes land first
      setTimeout(() => useStore.getState().focus(touched!), e.type === "note.created" ? 350 : 0);
    }
  }
}

export function connect() {
  let retry = 0;
  let ping: number | undefined;
  const open = () => {
    const isTauri = location.hostname === "tauri.localhost" || location.protocol === "tauri:";
    const proto = !isTauri && location.protocol === "https:" ? "wss" : "ws";
    const host = isTauri ? "127.0.0.1:8765" : location.host;
    const ws = new WebSocket(`${proto}://${host}/ws${lastSeq !== null ? `?since=${lastSeq}` : ""}`);
    useStore.getState().set({ conn: "connecting" });
    ws.onopen = () => {
      retry = 0;
      useStore.getState().set({ conn: "live" });
      ping = window.setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ type: "ping" })), 25000);
    };
    ws.onmessage = (m) => {
      const e = JSON.parse(m.data) as BrainEvent & { type: string };
      if (e.type === "pong") return;
      if (e.type === "hello") {
        const st = useStore.getState();
        const restarted = bootId !== null && bootId !== e.payload.boot_id;
        bootId = e.payload.boot_id;
        if (e.payload.index) st.set({ index: e.payload.index });
        const recent: BrainEvent[] = e.payload.recent ?? [];
        st.pushActivity(recent);
        for (const rev of recent) recordAgentPresence(rev);
        if (lastSeq === null || restarted) {
          lastSeq = e.payload.seq;
          st.loadGraph().catch(() => {});
          st.refreshMeta().catch(() => {});
        }
        return;
      }
      handle(e, true);
    };
    ws.onclose = () => {
      clearInterval(ping);
      useStore.getState().set({ conn: "offline" });
      setTimeout(open, Math.min(8000, 500 * 2 ** retry++));
    };
  };
  open();
}

export { ANIM };
