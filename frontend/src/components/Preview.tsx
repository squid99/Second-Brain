import React, { useEffect, useId, useMemo, useState } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import mermaid from "mermaid";
import "highlight.js/styles/github-dark.css";
import "katex/dist/katex.min.css";
import { api } from "../api";
import { useStore } from "../store";

let mermaidInitialized = false;
function ensureMermaid() {
  if (mermaidInitialized) return;
  mermaidInitialized = true;
  mermaid.initialize({
    startOnLoad: false,
    suppressErrorRendering: true,
    theme: "dark",
    securityLevel: "loose",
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
    ensureMermaid();
    const renderId = `mmd_${uid}_${Date.now()}`;
    mermaid
      .render(renderId, trimmed)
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
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    </div>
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

  useEffect(() => {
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
  }, [target, heading]);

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
  const open = useStore((s) => s.open);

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
          pre: ({ children }) => {
            const child = React.isValidElement(children) ? children : null;
            const cls = String((child?.props as any)?.className || "");
            if (cls.includes("language-mermaid")) {
              const code = extractText(child).replace(/\n$/, "");
              return <MermaidBlock code={code} />;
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
              const spec = decodeURIComponent(href.slice("transclude:".length));
              return <TranscludeEmbed targetSpec={spec} />;
            }
            if (href && href.startsWith("wikilink:")) {
              const target = decodeURIComponent(href.slice("wikilink:".length));
              const exists = knownSet.has(target.toLowerCase());
              return (
                <a
                  href={href}
                  className={`wikilink-a ${exists ? "" : "ghost"}`}
                  title={exists ? `Open ${target}` : `Create ${target}`}
                  onClick={async (e) => {
                    e.preventDefault();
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
