import React, { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { useStore } from "../store";

interface CanvasNode {
  id: string;
  type: "text" | "file";
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
  text?: string;
  file?: string;
}

interface CanvasEdge {
  id: string;
  fromNode: string;
  toNode: string;
}

const ACCENTS: Record<string, string> = {
  cyan: "#22d3ee",
  violet: "#a78bfa",
  teal: "#5eead4",
  amber: "#fbbf24",
  rose: "#fb7185",
};

// Compute exact border intersection point on a card rectangle pointing toward (tx, ty)
function rectBorderPoint(n: CanvasNode, tx: number, ty: number): { x: number; y: number } {
  const cx = n.x + n.width / 2;
  const cy = n.y + n.height / 2;
  const dx = tx - cx;
  const dy = ty - cy;
  if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return { x: cx, y: cy };
  const hw = n.width / 2 + 2;
  const hh = n.height / 2 + 2;
  const scale = Math.min(
    Math.abs(dx) > 0.01 ? hw / Math.abs(dx) : Infinity,
    Math.abs(dy) > 0.01 ? hh / Math.abs(dy) : Infinity
  );
  return { x: cx + dx * scale, y: cy + dy * scale };
}

export default function CanvasView() {
  const notes = useStore((s) => s.notes);
  const open = useStore((s) => s.open);
  const notify = useStore((s) => s.notify);

  const [nodes, setNodes] = useState<CanvasNode[]>([]);
  const [edges, setEdges] = useState<CanvasEdge[]>([]);
  const [loaded, setLoaded] = useState(false);

  // Viewport pan & zoom
  const [pan, setPan] = useState({ x: 80, y: 60 });
  const [zoom, setZoom] = useState(1);

  // Interaction states
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [panning, setPanning] = useState(false);
  const dragOriginRef = useRef<{ mx: number; my: number; ox: number; oy: number }>({
    mx: 0,
    my: 0,
    ox: 0,
    oy: 0,
  });
  const [linkFromId, setLinkFromId] = useState<string | null>(null);
  const [notePicker, setNotePicker] = useState("");
  const saveTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLinkFromId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    api
      .getCanvas()
      .then((res) => {
        setNodes(Array.isArray(res.nodes) ? res.nodes : []);
        setEdges(Array.isArray(res.edges) ? res.edges : []);
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, []);

  const persistSoon = useCallback((nextNodes: CanvasNode[], nextEdges: CanvasEdge[]) => {
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      api.saveCanvas({ nodes: nextNodes, edges: nextEdges }).catch(() => {});
    }, 450);
  }, []);

  const updateNodes = (updater: (prev: CanvasNode[]) => CanvasNode[]) => {
    setNodes((prev) => {
      const next = updater(prev);
      persistSoon(next, edges);
      return next;
    });
  };

  const updateEdges = (updater: (prev: CanvasEdge[]) => CanvasEdge[]) => {
    setEdges((prev) => {
      const next = updater(prev);
      persistSoon(nodes, next);
      return next;
    });
  };

  const addTextCardAt = (wx?: number, wy?: number) => {
    const id = `card_${Date.now()}`;
    const card: CanvasNode = {
      id,
      type: "text",
      x: wx !== undefined ? Math.round(wx) : Math.round((-pan.x + 220 + Math.random() * 120) / zoom),
      y: wy !== undefined ? Math.round(wy) : Math.round((-pan.y + 140 + Math.random() * 90) / zoom),
      width: 240,
      height: 150,
      color: "violet",
      text: "New idea…",
    };
    updateNodes((prev) => [...prev, card]);
  };
  const addTextCard = () => addTextCardAt();

  const addNoteCard = (noteId: string) => {
    if (!noteId) return;
    const id = `note_${Date.now()}`;
    const card: CanvasNode = {
      id,
      type: "file",
      file: noteId,
      x: Math.round((-pan.x + 260 + Math.random() * 120) / zoom),
      y: Math.round((-pan.y + 160 + Math.random() * 90) / zoom),
      width: 240,
      height: 120,
      color: "cyan",
    };
    updateNodes((prev) => [...prev, card]);
    setNotePicker("");
  };

  const removeCard = (id: string) => {
    const nextNodes = nodes.filter((n) => n.id !== id);
    const nextEdges = edges.filter((e) => e.fromNode !== id && e.toNode !== id);
    setNodes(nextNodes);
    setEdges(nextEdges);
    persistSoon(nextNodes, nextEdges);
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (draggingId) {
      const dx = (e.clientX - dragOriginRef.current.mx) / zoom;
      const dy = (e.clientY - dragOriginRef.current.my) / zoom;
      const nx = Math.round(dragOriginRef.current.ox + dx);
      const ny = Math.round(dragOriginRef.current.oy + dy);
      setNodes((prev) => prev.map((n) => (n.id === draggingId ? { ...n, x: nx, y: ny } : n)));
    } else if (panning) {
      setPan({
        x: dragOriginRef.current.ox + (e.clientX - dragOriginRef.current.mx),
        y: dragOriginRef.current.oy + (e.clientY - dragOriginRef.current.my),
      });
    }
  };

  const handleMouseUp = () => {
    if (draggingId) {
      persistSoon(nodes, edges);
    }
    setDraggingId(null);
    setPanning(false);
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey || e.target === e.currentTarget) {
      e.preventDefault();
      const delta = e.deltaY > 0 ? -0.08 : 0.08;
      setZoom((z) => Math.max(0.4, Math.min(2.0, Number((z + delta).toFixed(2)))));
    }
  };

  const connectOrStart = (id: string) => {
    if (!linkFromId) {
      setLinkFromId(id);
      notify("Connect Canvas Cards", "Click another card to draw an arrow", "info");
      return;
    }
    if (linkFromId === id) {
      setLinkFromId(null);
      return;
    }
    const exists = edges.some((e) => e.fromNode === linkFromId && e.toNode === id);
    if (!exists) {
      updateEdges((prev) => [
        ...prev,
        { id: `edge_${Date.now()}`, fromNode: linkFromId, toNode: id },
      ]);
    }
    setLinkFromId(null);
  };

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));

  return (
    <div
      className="canvas-stage"
      onDoubleClick={(e) => {
        if (e.target === e.currentTarget) {
          const rect = e.currentTarget.getBoundingClientRect();
          const wx = (e.clientX - rect.left - pan.x) / zoom - 120;
          const wy = (e.clientY - rect.top - pan.y) / zoom - 60;
          addTextCardAt(wx, wy);
        }
      }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          setPanning(true);
          dragOriginRef.current = { mx: e.clientX, my: e.clientY, ox: pan.x, oy: pan.y };
        }
      }}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
      onMouseLeave={handleMouseUp}
      onWheel={handleWheel}
    >
      {/* Top Canvas Toolbar */}
      <div className="canvas-hud">
        <button className="btn cyan active" onClick={addTextCard}>
          + Card
        </button>
        <select
          className="prop-inline-input"
          style={{ width: 175, height: 26 }}
          value={notePicker}
          onChange={(e) => addNoteCard(e.target.value)}
        >
          <option value="">+ Add Note Card…</option>
          {notes.map((n) => (
            <option key={n.id} value={n.id}>
              {n.title}
            </option>
          ))}
        </select>
        {linkFromId && (
          <button className="btn active" onClick={() => setLinkFromId(null)}>
            🔗 Connecting… (Cancel)
          </button>
        )}
        <div style={{ marginLeft: "auto", display: "flex", gap: 4, alignItems: "center" }}>
          <button
            className="btn"
            style={{ padding: "2px 7px" }}
            onClick={() => setZoom((z) => Math.max(0.4, Number((z - 0.15).toFixed(2))))}
          >
            −
          </button>
          <span style={{ fontSize: 11, fontFamily: "var(--font-mono)", color: "var(--text-dim)" }}>
            {Math.round(zoom * 100)}%
          </span>
          <button
            className="btn"
            style={{ padding: "2px 7px" }}
            onClick={() => setZoom((z) => Math.min(2.0, Number((z + 0.15).toFixed(2))))}
          >
            +
          </button>
          <button
            className="btn"
            style={{ padding: "2px 7px" }}
            onClick={() => {
              setPan({ x: 80, y: 60 });
              setZoom(1);
            }}
          >
            Reset
          </button>
        </div>
      </div>

      {loaded && nodes.length === 0 && (
        <div className="empty-vault-card" style={{ pointerEvents: "auto" }}>
          <div style={{ fontSize: 24, marginBottom: 6 }}>▦</div>
          <div className="empty-vault-title">Spatial Infinite Canvas</div>
          <div className="empty-vault-sub">
            Drop sticky cards and vault notes onto an infinite board, drag to arrange, and connect ideas with arrows. Saved as Obsidian JSON Canvas.
          </div>
          <div className="empty-vault-actions">
            <button className="btn cyan active" onClick={addTextCard}>
              + Create First Card
            </button>
          </div>
        </div>
      )}

      {/* Transformed World Layer */}
      <div
        className="canvas-world"
        style={{
          transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
        }}
      >
        <svg className="canvas-edges-svg" width={4000} height={4000}>
          <defs>
            <marker id="canvas-arrow" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto">
              <path d="M0,0 L0,6 L9,3 z" fill="#22d3ee" />
            </marker>
          </defs>
          {edges.map((ed) => {
            const a = nodeMap.get(ed.fromNode);
            const b = nodeMap.get(ed.toNode);
            if (!a || !b) return null;
            const acx = a.x + a.width / 2;
            const acy = a.y + a.height / 2;
            const bcx = b.x + b.width / 2;
            const bcy = b.y + b.height / 2;
            const p1 = rectBorderPoint(a, bcx, bcy);
            const p2 = rectBorderPoint(b, acx, acy);
            const cx = (p1.x + p2.x) / 2;
            const cy = p1.y;
            // True quadratic Bezier midpoint at t = 0.5
            const midX = 0.25 * p1.x + 0.5 * cx + 0.25 * p2.x;
            const midY = 0.25 * p1.y + 0.5 * cy + 0.25 * p2.y;
            return (
              <g key={ed.id}>
                <path
                  d={`M ${p1.x} ${p1.y} Q ${cx} ${cy}, ${p2.x} ${p2.y}`}
                  fill="none"
                  stroke="#22d3ee"
                  strokeWidth={2}
                  strokeOpacity={0.82}
                  markerEnd="url(#canvas-arrow)"
                />
                <g
                  style={{ cursor: "pointer", pointerEvents: "auto" }}
                  onClick={() => updateEdges((prev) => prev.filter((x) => x.id !== ed.id))}
                >
                  <title>Click to remove connection</title>
                  <circle
                    cx={midX}
                    cy={midY}
                    r={8}
                    fill="#0c0e17"
                    stroke="#f87171"
                    strokeWidth={1.2}
                  />
                  <text
                    x={midX}
                    y={midY + 3.5}
                    textAnchor="middle"
                    fill="#f87171"
                    fontSize={10}
                    fontFamily="sans-serif"
                  >
                    ×
                  </text>
                </g>
              </g>
            );
          })}
        </svg>

        {nodes.map((n) => {
          const accent = ACCENTS[n.color || "violet"] || "#a78bfa";
          const linkedNote = n.type === "file" ? notes.find((x) => x.id === n.file) : null;
          return (
            <div
              key={n.id}
              className={`canvas-card ${linkFromId === n.id ? "linking" : ""}`}
              style={{
                left: n.x,
                top: n.y,
                width: n.width,
                minHeight: n.height,
                borderColor: accent,
              }}
              onClick={() => {
                if (linkFromId && linkFromId !== n.id) {
                  connectOrStart(n.id);
                }
              }}
            >
              <div
                className="canvas-card-head"
                style={{ borderBottomColor: `${accent}44` }}
                onMouseDown={(e) => {
                  e.stopPropagation();
                  setDraggingId(n.id);
                  dragOriginRef.current = { mx: e.clientX, my: e.clientY, ox: n.x, oy: n.y };
                }}
              >
                <span style={{ color: accent, fontSize: 11, fontWeight: 600 }}>
                  {n.type === "file" ? `📄 ${linkedNote?.title || n.file}` : "✦ Card"}
                </span>
                <div style={{ display: "flex", gap: 4 }}>
                  <button
                    className="canvas-mini-btn"
                    title="Cycle card color"
                    onClick={(e) => {
                      e.stopPropagation();
                      const keys = Object.keys(ACCENTS);
                      const next = keys[(keys.indexOf(n.color || "violet") + 1) % keys.length];
                      updateNodes((prev) =>
                        prev.map((x) => (x.id === n.id ? { ...x, color: next } : x))
                      );
                    }}
                  >
                    ●
                  </button>
                  <button
                    className="canvas-mini-btn"
                    title="Connect arrow to another card"
                    onClick={(e) => {
                      e.stopPropagation();
                      connectOrStart(n.id);
                    }}
                  >
                    🔗
                  </button>
                  <button
                    className="canvas-mini-btn"
                    title="Remove card"
                    onClick={(e) => {
                      e.stopPropagation();
                      removeCard(n.id);
                    }}
                  >
                    ×
                  </button>
                </div>
              </div>

              {n.type === "text" ? (
                <textarea
                  className="canvas-card-textarea"
                  value={n.text || ""}
                  onMouseUp={(e) => {
                    const cardEl = e.currentTarget.closest(".canvas-card") as HTMLElement | null;
                    if (!cardEl) return;
                    const w = Math.round(cardEl.offsetWidth);
                    const h = Math.round(cardEl.offsetHeight);
                    if (Math.abs(w - n.width) > 4 || Math.abs(h - n.height) > 4) {
                      updateNodes((prev) =>
                        prev.map((x) => (x.id === n.id ? { ...x, width: w, height: h } : x))
                      );
                    }
                  }}
                  onChange={(e) => {
                    const val = e.target.value;
                    updateNodes((prev) =>
                      prev.map((x) => (x.id === n.id ? { ...x, text: val } : x))
                    );
                  }}
                />
              ) : (
                <div className="canvas-note-body">
                  <div style={{ fontSize: 11, color: "var(--text-dim)", marginBottom: 8 }}>
                    {linkedNote
                      ? `${linkedNote.folder || "root"} · ${linkedNote.word_count} words`
                      : "Vault note"}
                  </div>
                  <button
                    className="btn cyan"
                    style={{ padding: "2px 8px", fontSize: 11 }}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (n.file) open(n.file, true);
                    }}
                  >
                    Open Note →
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
