import React, { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { idOf, useStore } from "../store";
import { onNoteEvent } from "../ws";
import type { BrainEvent, LinkRef, SearchHit } from "../types";
import Preview from "./Preview";

function relTime(iso: string): string {
  const diff = Math.max(0, Date.now() - new Date(iso).getTime());
  const s = Math.floor(diff / 1000);
  if (s < 5) return "now";
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

interface ActivityGroup {
  key: string;
  cid: string;
  actor: BrainEvent["actor"];
  source: BrainEvent["source"];
  ts: string;
  events: BrainEvent[];
}

interface OutEdgeItem {
  targetId: string;
  targetTitle: string;
  by: "ai" | "human";
  ghost: boolean;
}

interface ChatTurn {
  id: number;
  question: string;
  answer: string;
  sources: { id: string; title: string; score: number; snippet: string }[];
  llm: string;
}

let chatSeq = 1;

export default function RightPanel() {
  const openId = useStore((s) => s.openId);
  const notes = useStore((s) => s.notes);
  const graph = useStore((s) => s.graph);
  const activity = useStore((s) => s.activity);
  const open = useStore((s) => s.open);
  const notify = useStore((s) => s.notify);
  const refreshMeta = useStore((s) => s.refreshMeta);

  const [connTab, setConnTab] = useState<"links" | "similar" | "ask">("links");
  const [backlinks, setBacklinks] = useState<LinkRef[]>([]);
  const [unlinked, setUnlinked] = useState<LinkRef[]>([]);
  const [similarHits, setSimilarHits] = useState<SearchHit[]>([]);

  // Ask Vault RAG Co-Pilot state
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [chatHistory, setChatHistory] = useState<ChatTurn[]>([]);
  const [synthBusy, setSynthBusy] = useState(false);

  // Vault health metrics
  const vaultStats = useMemo(() => {
    const realNodes = graph.nodes.filter((n) => !n.ghost);
    const ghosts = graph.nodes.filter((n) => n.ghost).length;
    const aiNotes = realNodes.filter((n) => n.author === "ai").length;
    const aiPct = realNodes.length > 0 ? Math.round((aiNotes / realNodes.length) * 100) : 0;
    return {
      notes: realNodes.length,
      links: graph.links.length,
      ghosts,
      aiPct,
    };
  }, [graph.nodes, graph.links]);

  const openNoteTitle = useMemo(() => {
    if (!openId) return "";
    return notes.find((n) => n.id === openId)?.title ?? openId.split("/").pop() ?? "";
  }, [openId, notes]);

  // Outgoing links from openId so user can inspect or 1-click unlink ("✕") any edge
  const outgoingEdges = useMemo<OutEdgeItem[]>(() => {
    if (!openId) return [];
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const list: OutEdgeItem[] = [];
    for (const l of graph.links) {
      const src = idOf(l.source);
      const tgt = idOf(l.target);
      if (src === openId) {
        const tn = nodeById.get(tgt);
        list.push({
          targetId: tgt,
          targetTitle: tn?.title ?? tgt.replace(/^ghost:/, ""),
          by: l.by,
          ghost: Boolean(tn?.ghost || tgt.startsWith("ghost:")),
        });
      }
    }
    return list;
  }, [openId, graph.nodes, graph.links]);

  // Set of note IDs already directly linked to/from openId
  const directlyLinkedIds = useMemo(() => {
    const s = new Set<string>();
    if (!openId) return s;
    for (const l of graph.links) {
      const src = idOf(l.source);
      const tgt = idOf(l.target);
      if (src === openId) s.add(tgt);
      if (tgt === openId) s.add(src);
    }
    return s;
  }, [openId, graph.links]);

  const fetchConnections = useCallback(() => {
    if (!openId) {
      setBacklinks([]);
      setUnlinked([]);
      setSimilarHits([]);
      return;
    }
    api
      .backlinks(openId)
      .then((res) => {
        setBacklinks(res.backlinks);
        setUnlinked(res.unlinked);
      })
      .catch(() => {});
    api
      .similar(openId)
      .then((res) => setSimilarHits(res))
      .catch(() => {});
  }, [openId]);

  useEffect(() => {
    fetchConnections();
  }, [fetchConnections]);

  useEffect(() => {
    const unsub = onNoteEvent((ev) => {
      if (ev.type === "note.deleted" && ev.payload?.id === openId) {
        setBacklinks([]);
        setUnlinked([]);
        setSimilarHits([]);
        return;
      }
      fetchConnections();
    });
    return () => {
      unsub();
    };
  }, [fetchConnections, openId]);

  const handleLinkMention = async (sourceNoteId: string) => {
    if (!openNoteTitle) return;
    try {
      await api.link(sourceNoteId, openNoteTitle);
      notify(
        "🔗 Linked mention",
        `[[${sourceNoteId.split("/").pop()}]] → [[${openNoteTitle}]]`,
        "success"
      );
      fetchConnections();
    } catch {
      // ignore
    }
  };

  const handleLinkSimilar = async (targetTitle: string) => {
    if (!openId) return;
    try {
      await api.link(openId, targetTitle);
      notify("🔗 Linked similar note", `[[${openNoteTitle}]] → [[${targetTitle}]]`, "success");
      fetchConnections();
    } catch {
      // ignore
    }
  };

  const handleUnlink = async (sourceId: string, targetTitle: string) => {
    try {
      await api.unlink(sourceId, targetTitle);
      notify(
        "Unlinked notes",
        `[[${sourceId.split("/").pop()}]] ✕ [[${targetTitle}]]`,
        "info"
      );
      fetchConnections();
    } catch (e: any) {
      notify("Unlink failed", e?.message || "Error", "warn");
    }
  };

  const handleAskVault = async (customQ?: string) => {
    const q = (customQ ?? question).trim();
    if (!q || asking) return;
    setAsking(true);
    if (!customQ) setQuestion("");
    try {
      const res = await api.chatVault(q, 5);
      setChatHistory((prev) => [
        {
          id: chatSeq++,
          question: res.question,
          answer: res.answer,
          sources: res.sources,
          llm: res.llm,
        },
        ...prev.slice(0, 12),
      ]);
    } catch (e: any) {
      notify("Ask Vault failed", e?.message || "Error", "warn");
    } finally {
      setAsking(false);
    }
  };

  const handleSaveSynthesis = async (turn: ChatTurn) => {
    const cleanQ = turn.question.replace(/[\\/:*?"<>|#^\[\]]/g, "").trim();
    const title = `Synthesis - ${cleanQ.slice(0, 38)}`;
    const body = `# ${title}\n\n> **Query:** ${turn.question}\n\n${turn.answer}\n`;
    try {
      const created = await api.create(title, "Inbox", body);
      await refreshMeta();
      notify("Saved synthesis note", `[[${created.title}]]`, "success");
      open(created.id, true);
    } catch (e: any) {
      notify("Could not save note", e?.message || "Error", "warn");
    }
  };

  const handleSynthesizeGhosts = async () => {
    if (synthBusy) return;
    setSynthBusy(true);
    try {
      const res = await api.runGardener(true, 0.58, 3);
      const count = res?.created_stubs?.length ?? 0;
      await refreshMeta();
      notify(
        "✦ Ghost Synthesis Complete",
        count > 0
          ? `Materialized ${count} ghost concept note(s)`
          : "No unresolved ghost notes remaining",
        "ai"
      );
    } catch (e: any) {
      notify("Ghost synthesis failed", e?.message || "Error", "warn");
    } finally {
      setSynthBusy(false);
    }
  };

  // Group consecutive events by cid, newest first
  const groups = useMemo<ActivityGroup[]>(() => {
    const out: ActivityGroup[] = [];
    for (const ev of activity) {
      const prev = out[out.length - 1];
      if (prev && prev.cid && prev.cid === ev.cid) {
        prev.events.push(ev);
        prev.ts = ev.ts;
      } else {
        out.push({
          key: `${ev.seq}-${ev.cid}`,
          cid: ev.cid,
          actor: ev.actor,
          source: ev.source,
          ts: ev.ts,
          events: [ev],
        });
      }
    }
    return out.reverse().slice(0, 80);
  }, [activity]);

  const renderNoteLink = (id: string, title?: string) => {
    const label = title || id.replace(/^ghost:/, "");
    return (
      <span
        className="activity-note-link"
        onClick={() => {
          if (!id.startsWith("ghost:")) open(id, true);
        }}
      >
        [[{label}]]
      </span>
    );
  };

  const renderEventFragment = (e: BrainEvent, idx: number): React.ReactNode => {
    const p = e.payload ?? {};
    switch (e.type) {
      case "note.read":
        return <span key={idx}>read {renderNoteLink(p.id, p.title)}</span>;
      case "note.created":
        return <span key={idx}>created {renderNoteLink(p.id, p.title)}</span>;
      case "note.updated":
        return <span key={idx}>updated {renderNoteLink(p.id, p.title)}</span>;
      case "note.deleted":
        return <span key={idx}>deleted [[{p.title || p.id}]]</span>;
      case "note.renamed":
        return (
          <span key={idx}>
            renamed [[{p.old_id}]] → {renderNoteLink(p.new_id, p.title)}
          </span>
        );
      case "link.created":
        return (
          <span key={idx}>
            linked {renderNoteLink(p.source, p.source_title)} →{" "}
            {renderNoteLink(p.target, p.target_title)}
          </span>
        );
      case "link.removed":
        return (
          <span key={idx}>
            unlinked {renderNoteLink(p.source, p.source_title)} ✕{" "}
            {renderNoteLink(p.target, p.target_title)}
          </span>
        );
      case "tag.added":
        return (
          <span key={idx}>
            tagged {renderNoteLink(p.id, p.title)} (
            {(p.tags ?? []).map((t: string) => `#${t}`).join(" ")})
          </span>
        );
      case "search.performed":
        return (
          <span key={idx}>
            searched "{p.query}" ({p.results?.length ?? 0} hits)
          </span>
        );
      case "agent.thought":
        return (
          <span key={idx}>
            thought
            {p.related?.length ? (
              <>
                {" "}
                on{" "}
                {p.related.map((id: string, i: number) => (
                  <React.Fragment key={id}>
                    {i > 0 && ", "}
                    {renderNoteLink(id)}
                  </React.Fragment>
                ))}
              </>
            ) : null}
          </span>
        );
      case "agent.session":
        return <span key={idx}>session {p.state}</span>;
      default:
        return <span key={idx}>{e.type}</span>;
    }
  };

  return (
    <aside className="right-panel">
      {/* Live Vault Pulse Summary Bar */}
      <div className="vault-pulse-bar">
        <div className="pulse-stat">
          <span className="pulse-stat-val">{vaultStats.notes}</span>
          <span className="pulse-stat-lbl">Notes</span>
        </div>
        <div className="pulse-stat">
          <span className="pulse-stat-val" style={{ color: "var(--cyan)" }}>
            {vaultStats.links}
          </span>
          <span className="pulse-stat-lbl">Links</span>
        </div>
        <div
          className="pulse-stat"
          style={{ cursor: vaultStats.ghosts > 0 ? "pointer" : "default" }}
          onClick={() => {
            if (vaultStats.ghosts > 0) setConnTab("ask");
          }}
          title={
            vaultStats.ghosts > 0
              ? "Click to synthesize ghost notes in Ask AI tab"
              : "Unresolved ghost nodes"
          }
        >
          <span className="pulse-stat-val" style={{ color: "var(--amber)" }}>
            {vaultStats.ghosts}
          </span>
          <span className="pulse-stat-lbl">Ghosts</span>
        </div>
        <div className="pulse-stat">
          <span className="pulse-stat-val" style={{ color: "var(--violet)" }}>
            {vaultStats.aiPct}%
          </span>
          <span className="pulse-stat-lbl">AI Authored</span>
        </div>
      </div>

      <div className="panel-section top" style={{ flex: connTab === "ask" ? "0 1 56%" : "0 1 44%" }}>
        <div className="panel-header" style={{ padding: "6px 10px" }}>
          <div className="seg-group">
            <button
              className={`seg-btn ${connTab === "links" ? "active" : ""}`}
              style={{ padding: "2px 8px", fontSize: 11 }}
              onClick={() => setConnTab("links")}
            >
              Links ({backlinks.length + outgoingEdges.length})
            </button>
            <button
              className={`seg-btn ${connTab === "similar" ? "active" : ""}`}
              style={{ padding: "2px 8px", fontSize: 11 }}
              onClick={() => setConnTab("similar")}
            >
              Similar ({similarHits.length})
            </button>
            <button
              className={`seg-btn ${connTab === "ask" ? "active" : ""}`}
              style={{ padding: "2px 8px", fontSize: 11 }}
              onClick={() => setConnTab("ask")}
              title="Ask a question across your vault or synthesize ghost notes"
            >
              ✦ Ask AI
            </button>
          </div>
          {openId && connTab === "links" && (
            <span style={{ fontFamily: "var(--font-mono)", fontSize: 10.5 }}>
              {backlinks.length} in · {outgoingEdges.length} out
            </span>
          )}
        </div>

        <div className="panel-scroll">
          {connTab === "ask" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ display: "flex", gap: 5 }}>
                <input
                  className="input"
                  placeholder="Ask your Second Brain anything…"
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleAskVault();
                    }
                  }}
                />
                <button
                  className="btn active"
                  onClick={() => handleAskVault()}
                  disabled={asking}
                >
                  {asking ? "…" : "Ask"}
                </button>
              </div>

              <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                {openNoteTitle && (
                  <button
                    className="btn"
                    style={{ fontSize: 10.5, padding: "2px 7px" }}
                    onClick={() =>
                      handleAskVault(`How does ${openNoteTitle} connect to the rest of the vault?`)
                    }
                  >
                    ⚡ Summarize [[{openNoteTitle}]] connections
                  </button>
                )}
                {vaultStats.ghosts > 0 && (
                  <button
                    className="btn cyan active"
                    style={{ fontSize: 10.5, padding: "2px 7px" }}
                    onClick={handleSynthesizeGhosts}
                    disabled={synthBusy}
                    title="Have Gardener Agent draft real concept notes for unresolved ghost links from their backlink contexts"
                  >
                    {synthBusy
                      ? "✦ Synthesizing…"
                      : `✦ Synthesize ${vaultStats.ghosts} Ghost Note(s)`}
                  </button>
                )}
              </div>

              {chatHistory.length === 0 ? (
                <div style={{ color: "var(--text-faint)", fontSize: 11.5, marginTop: 4 }}>
                  Ask a question above to run RAG retrieval + synthesis across your vault. Cited
                  notes will pulse live on the graph!
                </div>
              ) : (
                chatHistory.map((turn) => (
                  <div key={turn.id} className="ref-card" style={{ padding: "8px 10px" }}>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                        marginBottom: 6,
                      }}
                    >
                      <strong style={{ color: "var(--violet)", fontSize: 12 }}>
                        Q: {turn.question}
                      </strong>
                      <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                        <span className="badge ai" style={{ fontSize: 9.5 }}>
                          {turn.llm}
                        </span>
                        <button
                          className="btn"
                          style={{ padding: "1px 6px", fontSize: 10 }}
                          onClick={() => handleSaveSynthesis(turn)}
                          title="Save this synthesis as a new note in Inbox/"
                        >
                          + note
                        </button>
                      </div>
                    </div>
                    <div style={{ fontSize: 12 }}>
                      <Preview rawContent={turn.answer} />
                    </div>
                  </div>
                ))
              )}
            </div>
          ) : !openId ? (
            <div style={{ color: "var(--text-faint)", fontSize: 12 }}>
              Open a note to inspect incoming backlinks, outgoing links & semantic neighbors.
            </div>
          ) : connTab === "links" ? (
            <>
              {backlinks.length > 0 && (
                <div
                  style={{
                    fontSize: 10.5,
                    color: "var(--text-faint)",
                    margin: "2px 0 5px",
                    textTransform: "uppercase",
                    letterSpacing: "0.05em",
                  }}
                >
                  Incoming Backlinks ({backlinks.length})
                </div>
              )}
              {backlinks.map((b) => (
                <div key={`bl-${b.id}`} className="ref-card">
                  <div className="ref-card-head">
                    <span
                      className="ref-title"
                      onClick={() => open(b.id, true)}
                    >
                      ← {b.title}
                    </span>
                    <button
                      className="btn"
                      style={{ padding: "0px 5px", fontSize: 10.5 }}
                      onClick={() => handleUnlink(b.id, openNoteTitle)}
                      title={`Remove link from [[${b.title}]]`}
                    >
                      ✕
                    </button>
                  </div>
                  <div className="ref-ctx">{b.context}</div>
                </div>
              ))}

              {outgoingEdges.length > 0 && (
                <div
                  style={{
                    fontSize: 10.5,
                    color: "var(--text-faint)",
                    margin: "10px 0 5px",
                    textTransform: "uppercase",
                    letterSpacing: "0.05em",
                  }}
                >
                  Outgoing Links ({outgoingEdges.length})
                </div>
              )}
              {outgoingEdges.map((o) => (
                <div
                  key={`out-${o.targetId}`}
                  className="ref-card"
                  style={{ padding: "5px 9px" }}
                >
                  <div className="ref-card-head" style={{ marginBottom: 0 }}>
                    <span
                      className="ref-title"
                      style={{
                        color: o.ghost ? "var(--text-dim)" : "var(--cyan)",
                      }}
                      onClick={async () => {
                        if (o.ghost) {
                          const created = await api.create(o.targetTitle);
                          open(created.id, true);
                        } else {
                          open(o.targetId, true);
                        }
                      }}
                    >
                      → {o.targetTitle} {o.ghost ? "(ghost)" : ""}
                    </span>
                    <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                      <span className={`badge ${o.by}`} style={{ fontSize: 9.5 }}>
                        {o.by}
                      </span>
                      <button
                        className="btn"
                        style={{ padding: "0px 5px", fontSize: 10.5 }}
                        onClick={() => handleUnlink(openId, o.targetTitle)}
                        title={`Unlink [[${o.targetTitle}]] from current note`}
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                </div>
              ))}

              {unlinked.length > 0 && (
                <div
                  style={{
                    fontSize: 10.5,
                    color: "var(--text-faint)",
                    margin: "10px 0 5px",
                    textTransform: "uppercase",
                    letterSpacing: "0.05em",
                  }}
                >
                  Unlinked Mentions ({unlinked.length})
                </div>
              )}

              {unlinked.map((u) => (
                <div key={`ul-${u.id}`} className="ref-card">
                  <div className="ref-card-head">
                    <span
                      className="ref-title"
                      onClick={() => open(u.id, true)}
                    >
                      {u.title}
                    </span>
                    <button
                      className="btn"
                      style={{ padding: "1px 6px", fontSize: 11 }}
                      onClick={() => handleLinkMention(u.id)}
                    >
                      + link
                    </button>
                  </div>
                  <div className="ref-ctx">{u.context}</div>
                </div>
              ))}

              {backlinks.length === 0 &&
                outgoingEdges.length === 0 &&
                unlinked.length === 0 && (
                  <div style={{ color: "var(--text-faint)", fontSize: 12 }}>
                    No links or mentions yet.
                  </div>
                )}
            </>
          ) : (
            <>
              {similarHits.map((hit) => {
                const isLinked = directlyLinkedIds.has(hit.id);
                return (
                  <div key={`sim-${hit.id}`} className="ref-card">
                    <div className="ref-card-head">
                      <span
                        className="ref-title"
                        onClick={() => open(hit.id, true)}
                      >
                        {hit.title}
                      </span>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <span
                          style={{
                            fontFamily: "var(--font-mono)",
                            fontSize: 10.5,
                            color: "var(--violet)",
                          }}
                        >
                          {Math.round(hit.score * 100)}%
                        </span>
                        {isLinked ? (
                          <span
                            style={{
                              fontSize: 10,
                              color: "var(--text-faint)",
                              fontFamily: "var(--font-mono)",
                            }}
                          >
                            linked
                          </span>
                        ) : (
                          <button
                            className="btn"
                            style={{ padding: "1px 6px", fontSize: 11 }}
                            onClick={() => handleLinkSimilar(hit.title)}
                            title={`Append [[${hit.title}]] link to current note`}
                          >
                            + link
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="ref-ctx">{hit.snippet}</div>
                  </div>
                );
              })}
              {similarHits.length === 0 && (
                <div style={{ color: "var(--text-faint)", fontSize: 12 }}>
                  No similar notes found.
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <div className="panel-section bottom">
        <div className="panel-header">
          <span>Live Activity</span>
          <span style={{ fontFamily: "var(--font-mono)" }}>{groups.length}</span>
        </div>
        <div className="panel-scroll">
          {groups.map((g) => {
            const thoughts = g.events.filter((e) => e.type === "agent.thought");
            return (
              <div key={g.key} className="activity-item">
                <div className="activity-meta">
                  <span className={`actor-tag ${g.actor?.kind || "system"}`}>
                    {g.actor?.name || "system"}
                  </span>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span className="source-badge">{g.source}</span>
                    <span>{relTime(g.ts)}</span>
                  </div>
                </div>
                <div className="activity-sentence">
                  <span className={`actor-tag ${g.actor?.kind || "system"}`}>
                    {g.actor?.name}
                  </span>{" "}
                  {g.events.map((ev, i) => (
                    <React.Fragment key={ev.seq}>
                      {i > 0 && (
                        <span style={{ color: "var(--text-faint)" }}> → </span>
                      )}
                      {renderEventFragment(ev, i)}
                    </React.Fragment>
                  ))}
                </div>
                {thoughts.map((th) => (
                  <div key={th.seq} className="activity-thought">
                    "{th.payload?.text}"
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      </div>
    </aside>
  );
}
