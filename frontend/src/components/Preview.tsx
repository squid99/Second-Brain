import React, { useEffect, useId, useMemo, useState } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import "highlight.js/styles/github-dark.css";
import "katex/dist/katex.min.css";
import { api, API_BASE, encPath } from "../api";
import { useStore } from "../store";

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function sanitizeSvg(svg: string): string {
  return svg
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/javascript:/gi, "");
}

let mermaidModPromise: Promise<typeof import("mermaid")> | null = null;
async function getMermaid() {
  if (!mermaidModPromise) {
    mermaidModPromise = import("mermaid").then((mod) => {
      mod.default.initialize({
        startOnLoad: false,
        suppressErrorRendering: true,
        theme: "dark",
        securityLevel: "strict",
        fontFamily: "Inter, system-ui, sans-serif",
        themeVariables: {
          darkMode: true,
          background: "#0c0e17",
          primaryColor: "#161a2b",
          primaryTextColor: "#e2e8f0",
          primaryBorderColor: "#a78bfa",
          lineColor: "#22d3ee",
          secondaryColor: "#101320",
          tertiaryColor: "#1e2235",
          edgeLabelBackground: "#0c0e17",
          nodeTextColor: "#f8fafc",
        },
      });
      return mod;
    });
  }
  return (await mermaidModPromise).default;
}

function MermaidBlock({ code }: { code: string }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const [svg, setSvg] = useState<string>("");
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const trimmed = code.trim();
    if (!trimmed) {
      setSvg("");
      setErr(null);
      return;
    }
    const renderId = `mmd_${uid}_${Date.now()}`;
    getMermaid()
      .then((mermaid) => mermaid.render(renderId, trimmed))
      .then((res) => {
        if (!active) return;
        setSvg(res.svg);
        setErr(null);
      })
      .catch((e: any) => {
        if (!active) return;
        setErr(e?.message || "Invalid Mermaid syntax");
      });
    return () => {
      active = false;
    };
  }, [code, uid]);

  if (err && !svg) {
    return (
      <div className="mermaid-box error">
        <div className="mermaid-header">Mermaid Diagram · syntax incomplete</div>
        <pre style={{ margin: 0, fontSize: 12, color: "var(--text-dim)" }}>{code}</pre>
      </div>
    );
  }

  return (
    <div className="mermaid-box">
      <div className="mermaid-header">
        <span>◇ Mermaid Diagram</span>
      </div>
      <div
        className="mermaid-svg"
        dangerouslySetInnerHTML={{ __html: sanitizeSvg(svg) }}
      />
    </div>
  );
}

// Live Dataview / Bases Query Table Block (```query or ```dataview)
function DataviewQueryBlock({ query }: { query: string }) {
  const notes = useStore((s) => s.notes);
  const open = useStore((s) => s.open);

  const { rows, summary } = useMemo(() => {
    const tokens = query
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);
    let tagFilter = "";
    let folderFilter = "";
    let authorFilter = "";
    let textFilter = "";
    let sortBy: "updated" | "title" | "words" = "updated";
    let limit = 25;

    for (const tok of tokens) {
      const low = tok.toLowerCase();
      if (low.startsWith("tag:")) tagFilter = low.slice(4).replace(/^#/, "");
      else if (low.startsWith("#")) tagFilter = low.slice(1);
      else if (low.startsWith("folder:") || low.startsWith("from:"))
        folderFilter = low.slice(low.indexOf(":") + 1).replace(/^["']|["']$/g, "");
      else if (low.startsWith("author:")) authorFilter = low.slice(7);
      else if (low.startsWith("sort:")) {
        const v = low.slice(5);
        if (v === "title" || v === "words" || v === "updated") sortBy = v;
      } else if (low.startsWith("limit:")) {
        const n = parseInt(low.slice(6), 10);
        if (!Number.isNaN(n) && n > 0) limit = Math.min(100, n);
      } else if (!["table", "list", "where", "from", "and"].includes(low)) {
        textFilter = textFilter ? `${textFilter} ${low}` : low;
      }
    }

    let matched = notes.filter((n) => {
      if (tagFilter) {
        const ok = (n.tags ?? []).some(
          (t) => t.toLowerCase() === tagFilter || t.toLowerCase().startsWith(tagFilter + "/")
        );
        if (!ok) return false;
      }
      if (folderFilter && !(n.folder || "").toLowerCase().includes(folderFilter)) return false;
      if (authorFilter && n.author.toLowerCase() !== authorFilter) return false;
      if (textFilter && !n.title.toLowerCase().includes(textFilter)) return false;
      return true;
    });

    matched = [...matched].sort((a, b) => {
      if (sortBy === "title") return a.title.localeCompare(b.title);
      if (sortBy === "words") return (b.word_count || 0) - (a.word_count || 0);
      return new Date(b.updated || 0).getTime() - new Date(a.updated || 0).getTime();
    });

    const filtersUsed = [
      tagFilter && `#${tagFilter}`,
      folderFilter && `folder:${folderFilter}`,
      authorFilter && `author:${authorFilter}`,
      textFilter && `"${textFilter}"`,
    ].filter(Boolean);

    return {
      rows: matched.slice(0, limit),
      summary: filtersUsed.length > 0 ? filtersUsed.join(" · ") : "all notes",
    };
  }, [query, notes]);

  return (
    <div className="dataview-box">
      <div className="dataview-header">
        <span>⊞ Live Query · {summary}</span>
        <span>{rows.length} results</span>
      </div>
      {rows.length === 0 ? (
        <div style={{ padding: "8px 10px", fontSize: 12, color: "var(--text-faint)" }}>
          No notes match this query.
        </div>
      ) : (
        <table className="dataview-table">
          <thead>
            <tr>
              <th>Note</th>
              <th>Folder</th>
              <th>Author</th>
              <th>Tags</th>
              <th style={{ textAlign: "right" }}>Words</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((n) => (
              <tr key={n.id} onClick={() => open(n.id, true)}>
                <td className="dataview-title">{n.title}</td>
                <td style={{ color: "var(--text-dim)" }}>{n.folder || "root"}</td>
                <td>
                  <span className={`badge ${n.author}`} style={{ fontSize: 10 }}>
                    {n.author}
                  </span>
                </td>
                <td>
                  {(n.tags ?? []).slice(0, 3).map((t) => (
                    <span key={t} className="badge tag" style={{ fontSize: 9.5, marginRight: 3 }}>
                      #{t}
                    </span>
                  ))}
                </td>
                <td style={{ textAlign: "right", fontFamily: "var(--font-mono)", fontSize: 11 }}>
                  {n.word_count}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

// Hover [[Wikilink]] Page Preview Popover (bounded LRU max 30 entries)
const HOVER_CACHE_MAX = 30;
const hoverPreviewCache = new Map<string, { title: string; folder: string; author: string; excerpt: string }>();

function setHoverCache(key: string, val: { title: string; folder: string; author: string; excerpt: string }) {
  if (hoverPreviewCache.has(key)) hoverPreviewCache.delete(key);
  hoverPreviewCache.set(key, val);
  if (hoverPreviewCache.size > HOVER_CACHE_MAX) {
    const oldest = hoverPreviewCache.keys().next().value;
    if (oldest !== undefined) hoverPreviewCache.delete(oldest);
  }
}

function WikilinkWithHover({
  href,
  target,
  exists,
  children,
}: {
  href: string;
  target: string;
  exists: boolean;
  children: React.ReactNode;
}) {
  const open = useStore((s) => s.open);
  const [card, setCard] = useState<{ title: string; folder: string; author: string; excerpt: string } | null>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const [timerId, setTimerId] = useState<number | null>(null);

  const handleEnter = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (!exists) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(12, Math.min(rect.left, window.innerWidth - 330));
    const y = rect.bottom + 8 + 150 > window.innerHeight ? Math.max(12, rect.top - 150) : rect.bottom + 8;
    const tid = window.setTimeout(async () => {
      setPos({ x, y });
      const key = target.toLowerCase();
      if (hoverPreviewCache.has(key)) {
        setCard(hoverPreviewCache.get(key)!);
        return;
      }
      try {
        const res = await api.resolve(target);
        if (!res.id) return;
        const n = await api.note(res.id, false);
        const info = {
          title: n.title,
          folder: n.folder || "root",
          author: n.author,
          excerpt: n.body.replace(/\s+/g, " ").trim().slice(0, 260),
        };
        setHoverCache(key, info);
        setCard(info);
      } catch {
        // ignore
      }
    }, 320);
    setTimerId(tid);
  };

  const handleLeave = () => {
    if (timerId) window.clearTimeout(timerId);
    setTimerId(null);
    setCard(null);
    setPos(null);
  };

  return (
    <>
      <a
        href={href}
        className={`wikilink-a ${exists ? "" : "ghost"}`}
        title={exists ? `Open ${target}` : `Create ${target}`}
        onMouseEnter={handleEnter}
        onMouseLeave={handleLeave}
        onClick={async (e) => {
          e.preventDefault();
          handleLeave();
          const res = await api.resolve(target);
          if (res.id) {
            open(res.id, true);
          } else {
            const created = await api.create(target);
            open(created.id, true);
          }
        }}
      >
        {children}
      </a>
      {card && pos && (
        <div className="hover-preview-card" style={{ left: pos.x, top: pos.y }}>
          <div className="hover-preview-head">
            <strong>{card.title}</strong>
            <span className={`badge ${card.author}`} style={{ fontSize: 9.5 }}>
              {card.author}
            </span>
          </div>
          <div style={{ fontSize: 10.5, color: "var(--text-faint)", marginBottom: 4 }}>
            {card.folder}
          </div>
          <div className="hover-preview-body">
            {card.excerpt || "Empty note"}
            {card.excerpt.length >= 260 ? "…" : ""}
          </div>
        </div>
      )}
    </>
  );
}

function stripFrontmatter(raw: string): string {
  if (raw.startsWith("---\n") || raw.startsWith("---\r\n")) {
    const end = raw.indexOf("\n---", 3);
    if (end !== -1) {
      const after = raw.indexOf("\n", end + 4);
      return after !== -1 ? raw.slice(after + 1) : "";
    }
  }
  return raw;
}

function preprocessWikilinks(md: string): string {
  const parts = md.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return parts
    .map((part, i) => {
      if (i % 2 === 1) return part;
      return part.replace(
        /(!?)\[\[([^\[\]|#^]+)(#[^\[\]|]*)?(?:\|([^\[\]]+))?\]\]/g,
        (_m, bang, target, heading, alias) => {
          const t = String(target).trim();
          const h = heading ? String(heading).trim() : "";
          const label = alias ? String(alias).trim() : `${t}${h}`;
          if (bang === "!") {
            return `[${label}](transclude:${encodeURIComponent(t)}${encodeURIComponent(h)})`;
          }
          return `[${label}](wikilink:${encodeURIComponent(t)})`;
        }
      );
    })
    .join("");
}

function urlTransform(url: string): string {
  if (url.startsWith("wikilink:") || url.startsWith("transclude:")) return url;
  return defaultUrlTransform(url);
}

function extractText(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (React.isValidElement(node) && node.props) {
    return extractText((node.props as any).children);
  }
  return "";
}

function CodeBlockWithCopy({ children }: { children: React.ReactNode }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = () => {
    const raw = extractText(children).replace(/\n$/, "");
    navigator.clipboard?.writeText(raw);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="code-block-wrap">
      <button className="code-copy-btn" onClick={handleCopy} title="Copy code block">
        {copied ? "✓ copied" : "copy"}
      </button>
      <pre>{children}</pre>
    </div>
  );
}

function extractSection(body: string, heading: string): string {
  const clean = heading.replace(/^#/, "").trim().toLowerCase();
  if (!clean) return body.slice(0, 700);
  const lines = body.split(/\r?\n/);
  let start = -1;
  let level = 2;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6})\s+(.*?)\s*$/);
    if (m && m[2].trim().toLowerCase() === clean) {
      start = i;
      level = m[1].length;
      break;
    }
  }
  if (start === -1) return body.slice(0, 500);
  let end = lines.length;
  for (let j = start + 1; j < lines.length; j++) {
    const m = lines[j].match(/^(#{1,6})\s+/);
    if (m && m[1].length <= level) {
      end = j;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

function TranscludeEmbed({ targetSpec }: { targetSpec: string }) {
  const open = useStore((s) => s.open);
  const [snippet, setSnippet] = useState<string | null>(null);
  const [resolvedId, setResolvedId] = useState<string | null>(null);

  const [target, heading] = useMemo(() => {
    const idx = targetSpec.indexOf("#");
    return idx === -1
      ? [targetSpec, ""]
      : [targetSpec.slice(0, idx), targetSpec.slice(idx + 1)];
  }, [targetSpec]);

  const lower = target.toLowerCase();
  const isImage = /\.(png|jpe?g|gif|webp|svg)$/i.test(lower);
  const isPdf = /\.pdf$/i.test(lower);
  const isAudio = /\.(mp3|wav)$/i.test(lower);
  const isVideo = /\.mp4$/i.test(lower);
  const isMedia = isImage || isPdf || isAudio || isVideo;

  useEffect(() => {
    if (isMedia) return;
    let active = true;
    api
      .resolve(target)
      .then(async (res) => {
        if (!active || !res.id) return;
        setResolvedId(res.id);
        const note = await api.note(res.id, false);
        if (!active) return;
        setSnippet(heading ? extractSection(note.body, heading) : note.body.slice(0, 650));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [target, heading, isMedia]);

  if (isMedia) {
    const mediaUrl = `${API_BASE}/attachments/${encPath(target.replace(/^attachments\//i, ""))}`;
    if (isImage) {
      return (
        <span className="media-embed-wrap">
          <img src={mediaUrl} alt={target} className="preview-img" loading="lazy" />
          <span className="media-caption">{target}</span>
        </span>
      );
    }
    if (isPdf) {
      return (
        <span className="media-embed-wrap">
          <iframe src={mediaUrl} title={target} className="preview-pdf" sandbox="allow-same-origin" />
          <span className="media-caption">📄 {target}</span>
        </span>
      );
    }
    if (isAudio) {
      return (
        <span className="media-embed-wrap">
          <audio controls src={mediaUrl} style={{ width: "100%" }} />
          <span className="media-caption">🎵 {target}</span>
        </span>
      );
    }
    return (
      <span className="media-embed-wrap">
        <video controls src={mediaUrl} className="preview-img" />
        <span className="media-caption">🎬 {target}</span>
      </span>
    );
  }

  return (
    <span className="transclude-card" style={{ display: "block" }}>
      <span
        className="transclude-header"
        onClick={() => {
          if (resolvedId) open(resolvedId, true);
        }}
      >
        <span>
          ⊞ Embedded: [[{target}
          {heading ? `#${heading}` : ""}]]
        </span>
        <span style={{ fontSize: 10.5, color: "var(--cyan)" }}>Open →</span>
      </span>
      <span style={{ display: "block", fontSize: 12, color: "var(--text-dim)", whiteSpace: "pre-wrap" }}>
        {snippet ?? `Unresolved transclusion [[${target}]]`}
      </span>
    </span>
  );
}

function stripCalloutHeader(node: React.ReactNode): React.ReactNode {
  let stripped = false;
  const walk = (n: React.ReactNode): React.ReactNode => {
    if (stripped) return n;
    if (typeof n === "string") {
      const m = n.match(/^\s*\[!(note|tip|important|warning|caution)\][^\n]*\n?/i);
      if (m) {
        stripped = true;
        return n.slice(m[0].length);
      }
      return n;
    }
    if (Array.isArray(n)) {
      return n.map(walk);
    }
    if (React.isValidElement(n) && n.props && "children" in (n.props as any)) {
      const nextChildren = walk((n.props as any).children);
      return React.cloneElement(n as React.ReactElement<any>, undefined, nextChildren);
    }
    return n;
  };
  return walk(node);
}

const CALLOUT_ICONS: Record<string, string> = {
  note: "ℹ",
  tip: "✦",
  important: "⚡",
  warning: "⚠",
  caution: "⨯",
};

export default function Preview({
  rawContent,
  onToggleTodo,
}: {
  rawContent: string;
  onToggleTodo?: (index: number) => void;
}) {
  const notes = useStore((s) => s.notes);

  const knownSet = useMemo(() => {
    const s = new Set<string>();
    for (const n of notes) {
      s.add(n.id.toLowerCase());
      s.add(n.title.toLowerCase());
      const stem = n.id.split("/").pop()?.toLowerCase();
      if (stem) s.add(stem);
      for (const a of n.aliases ?? []) s.add(a.toLowerCase());
    }
    return s;
  }, [notes]);

  const processed = useMemo(() => {
    return preprocessWikilinks(stripFrontmatter(rawContent));
  }, [rawContent]);

  let checkboxCursor = 0;

  return (
    <div className="markdown-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex, rehypeHighlight]}
        urlTransform={urlTransform}
        components={{
          h1: ({ children }) => <h1 id={extractText(children).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-")}>{children}</h1>,
          h2: ({ children }) => <h2 id={extractText(children).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-")}>{children}</h2>,
          h3: ({ children }) => <h3 id={extractText(children).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-")}>{children}</h3>,
          h4: ({ children }) => <h4 id={extractText(children).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-")}>{children}</h4>,
          pre: ({ children }) => {
            const child = React.isValidElement(children) ? children : null;
            const cls = String((child?.props as any)?.className || "");
            if (cls.includes("language-mermaid")) {
              const code = extractText(child).replace(/\n$/, "");
              return <MermaidBlock code={code} />;
            }
            if (cls.includes("language-query") || cls.includes("language-dataview")) {
              const code = extractText(child).replace(/\n$/, "");
              return <DataviewQueryBlock query={code} />;
            }
            return <CodeBlockWithCopy>{children}</CodeBlockWithCopy>;
          },
          input: (props) => {
            if (props.type === "checkbox") {
              const idx = checkboxCursor++;
              return (
                <input
                  type="checkbox"
                  checked={Boolean(props.checked)}
                  disabled={!onToggleTodo}
                  style={{ cursor: onToggleTodo ? "pointer" : "default", accentColor: "var(--cyan)" }}
                  onChange={() => {
                    if (onToggleTodo) onToggleTodo(idx);
                  }}
                />
              );
            }
            return <input {...props} />;
          },
          blockquote: ({ children }) => {
            const fullText = extractText(children).trim();
            const m = fullText.match(/^\[!(note|tip|important|warning|caution)\]\s*(.*)/i);
            if (m) {
              const kind = m[1].toLowerCase();
              const firstLineTitle = m[2].split("\n")[0].trim() || kind.toUpperCase();
              const cleanedBody = stripCalloutHeader(children);
              return (
                <div className={`callout-box ${kind}`}>
                  <div className="callout-title">
                    <span>{CALLOUT_ICONS[kind] || "ℹ"}</span>
                    <span>{firstLineTitle}</span>
                  </div>
                  <div style={{ color: "var(--text)" }}>{cleanedBody}</div>
                </div>
              );
            }
            return <blockquote>{children}</blockquote>;
          },
          a: ({ href, children }) => {
            if (href && href.startsWith("transclude:")) {
              const spec = safeDecode(href.slice("transclude:".length));
              return <TranscludeEmbed targetSpec={spec} />;
            }
            if (href && href.startsWith("wikilink:")) {
              const target = safeDecode(href.slice("wikilink:".length));
              const exists = knownSet.has(target.toLowerCase());
              return (
                <WikilinkWithHover href={href} target={target} exists={exists}>
                  {children}
                </WikilinkWithHover>
              );
            }
            return (
              <a href={href} target="_blank" rel="noreferrer" style={{ color: "var(--cyan)" }}>
                {children}
              </a>
            );
          },
        }}
      >
        {processed}
      </ReactMarkdown>
    </div>
  );
}
