import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { useStore } from "../store";
import type { SearchHit } from "../types";

function fuzzyScore(query: string, target: string): number {
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  if (!q) return 1;
  const idx = t.indexOf(q);
  if (idx !== -1) return 100 - idx;
  let qi = 0;
  let score = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      score += 5;
      qi++;
    }
  }
  return qi === q.length ? score : 0;
}

interface SwitcherOption {
  kind: "note" | "create";
  id: string;
  title: string;
  subtitle?: string;
  badge?: string;
}

export default function QuickSwitcher() {
  const notes = useStore((s) => s.notes);
  const open = useStore((s) => s.open);
  const set = useStore((s) => s.set);
  const refreshMeta = useStore((s) => s.refreshMeta);

  const [q, setQ] = useState("");
  const [semanticHits, setSemanticHits] = useState<SearchHit[]>([]);
  const [selected, setSelected] = useState(0);

  useEffect(() => {
    const trimmed = q.trim();
    if (!trimmed) {
      setSemanticHits([]);
      return;
    }
    const timer = window.setTimeout(() => {
      api
        .search(trimmed, "hybrid", 6, false)
        .then((res) => setSemanticHits(res))
        .catch(() => {});
    }, 200);
    return () => clearTimeout(timer);
  }, [q]);

  const options = useMemo<SwitcherOption[]>(() => {
    const trimmed = q.trim();
    const scored = notes
      .map((n) => {
        const titleScore = fuzzyScore(trimmed, n.title);
        const aliasScore = Math.max(0, ...(n.aliases ?? []).map((a) => fuzzyScore(trimmed, a)));
        return { note: n, score: Math.max(titleScore, aliasScore) };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8);

    const list: SwitcherOption[] = scored.map(({ note }) => ({
      kind: "note",
      id: note.id,
      title: note.title,
      subtitle: note.folder || "root",
      badge: note.author,
    }));

    const seen = new Set(list.map((x) => x.id));
    for (const h of semanticHits) {
      if (!seen.has(h.id)) {
        seen.add(h.id);
        list.push({
          kind: "note",
          id: h.id,
          title: h.title,
          subtitle: h.snippet,
          badge: `${Math.round(h.score * 100)}%`,
        });
      }
    }

    if (trimmed) {
      list.push({
        kind: "create",
        id: "__create__",
        title: `Create note '${trimmed}'`,
        subtitle: "Press Enter to create in vault",
      });
    }
    return list;
  }, [q, notes, semanticHits]);

  useEffect(() => {
    setSelected(0);
  }, [q]);

  const execute = async (opt: SwitcherOption | undefined) => {
    if (!opt) return;
    set({ switcher: false });
    if (opt.kind === "note") {
      open(opt.id, true);
    } else {
      const trimmed = q.trim();
      if (!trimmed) return;
      try {
        const created = await api.create(trimmed);
        await refreshMeta();
        open(created.id, true);
      } catch {
        // ignore
      }
    }
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) set({ switcher: false });
      }}
    >
      <div className="switcher-card">
        <input
          className="switcher-input"
          placeholder="Jump to note or semantic query…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSelected((s) => (options.length ? (s + 1) % options.length : 0));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSelected((s) =>
                options.length ? (s - 1 + options.length) % options.length : 0
              );
            } else if (e.key === "Enter") {
              e.preventDefault();
              execute(options[selected]);
            }
          }}
          autoFocus
        />
        <div className="switcher-list">
          {options.map((opt, idx) => (
            <div
              key={`${opt.kind}-${opt.id}`}
              className={`switcher-item ${idx === selected ? "selected" : ""}`}
              onMouseEnter={() => setSelected(idx)}
              onClick={() => execute(opt)}
            >
              <div className="switcher-item-main">
                <div className="switcher-item-title">{opt.title}</div>
                {opt.subtitle && (
                  <div className="switcher-item-sub">{opt.subtitle}</div>
                )}
              </div>
              {opt.badge && <span className="badge">{opt.badge}</span>}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
