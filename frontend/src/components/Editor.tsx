import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { autocompletion, CompletionContext } from "@codemirror/autocomplete";
import {
  Decoration,
  DecorationSet,
  EditorView,
  MatchDecorator,
  ViewPlugin,
  ViewUpdate,
} from "@codemirror/view";
import { api, ApiError } from "../api";
import { useStore } from "../store";
import { onNoteEvent } from "../ws";
import type { Note, NoteVersion } from "../types";
import Preview from "./Preview";

type EditorMode = "edit" | "split" | "preview";

function relTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const diff = Math.max(0, Date.now() - new Date(iso).getTime());
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function splitFrontmatter(raw: string): { head: string; body: string } {
  const m = raw.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n?)/);
  if (!m) return { head: "", body: raw };
  return { head: m[1], body: raw.slice(m[1].length) };
}

// Compute compact line diff between oldText and newText
function computeLineDiff(
  oldText: string,
  newText: string
): { kind: "add" | "del" | "ctx"; text: string }[] {
  const a = splitFrontmatter(oldText).body.split(/\r?\n/);
  const b = splitFrontmatter(newText).body.split(/\r?\n/);
  const out: { kind: "add" | "del" | "ctx"; text: string }[] = [];
  const aSet = new Set(a);
  const bSet = new Set(b);
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      if (a[i].trim()) out.push({ kind: "ctx", text: `  ${a[i]}` });
      i++;
      j++;
    } else if (i < a.length && !bSet.has(a[i])) {
      out.push({ kind: "del", text: `- ${a[i]}` });
      i++;
    } else if (j < b.length && !aSet.has(b[j])) {
      out.push({ kind: "add", text: `+ ${b[j]}` });
      j++;
    } else {
      if (i < a.length) {
        out.push({ kind: "del", text: `- ${a[i]}` });
        i++;
      }
      if (j < b.length) {
        out.push({ kind: "add", text: `+ ${b[j]}` });
        j++;
      }
    }
  }
  return out.slice(0, 120);
}

const wikilinkMatcher = new MatchDecorator({
  regexp: /\[\[([^\[\]]+)\]\]/g,
  decoration: (match) =>
    Decoration.mark({
      class: "cm-wikilink",
      attributes: { "data-wikilink": match[1].split("|")[0].split("#")[0].trim() },
    }),
});

const wikilinkPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = wikilinkMatcher.createDeco(view);
    }
    update(update: ViewUpdate) {
      this.decorations = wikilinkMatcher.updateDeco(update, this.decorations);
    }
  },
  {
    decorations: (v) => v.decorations,
  }
);

export default function Editor({
  noteId,
  isSecondary = false,
  onCloseSecondary,
}: {
  noteId: string;
  isSecondary?: boolean;
  onCloseSecondary?: () => void;
}) {
  const workspaceView = useStore((s) => s.view);
  const open = useStore((s) => s.open);
  const closeTab = useStore((s) => s.closeTab);
  const renameTabId = useStore((s) => s.renameTabId);
  const bookmarks = useStore((s) => s.bookmarks);
  const toggleBookmark = useStore((s) => s.toggleBookmark);
  const setFilters = useStore((s) => s.setFilters);
  const refreshMeta = useStore((s) => s.refreshMeta);
  const notify = useStore((s) => s.notify);
  const openDialog = useStore((s) => s.openDialog);

  const [note, setNote] = useState<Note | null>(null);
  const [content, setContent] = useState("");
  const [baseHash, setBaseHash] = useState<string>("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflictNote, setConflictNote] = useState<Note | null>(null);
  const [showConflictDiff, setShowConflictDiff] = useState(false);

  const [mode, setMode] = useState<EditorMode>(() =>
    workspaceView === "split" ? "edit" : "split"
  );
  const [rawYaml, setRawYaml] = useState(false);
  const [propsOpen, setPropsOpen] = useState(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [isLightTheme, setIsLightTheme] = useState(
    () => document.documentElement.getAttribute("data-theme") === "light"
  );
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [replaceQuery, setReplaceQuery] = useState("");
  const [matchCursor, setMatchCursor] = useState(0);
  const [propKeyDraft, setPropKeyDraft] = useState("");
  const [propTypeDraft, setPropTypeDraft] = useState<"text" | "number" | "checkbox" | "list">("text");
  const [propValDraft, setPropValDraft] = useState("");
  const cmViewRef = useRef<EditorView | null>(null);

  // Version History drawer & diff inspection
  const [historyOpen, setHistoryOpen] = useState(false);
  const [versions, setVersions] = useState<NoteVersion[]>([]);
  const [diffVersion, setDiffVersion] = useState<NoteVersion | null>(null);

  // Inline rename state
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");

  const inFlightRef = useRef(false);
  const dirtyRef = useRef(false);
  const baseHashRef = useRef("");
  const latestContentRef = useRef("");
  const saveTimerRef = useRef<number | undefined>(undefined);

  dirtyRef.current = dirty;
  baseHashRef.current = baseHash;
  latestContentRef.current = content;

  useEffect(() => {
    if (workspaceView === "split" && mode === "split") {
      setMode("edit");
    } else if (workspaceView === "note" && mode === "edit") {
      setMode("split");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceView]);

  useEffect(() => {
    const handler = () => {
      setMode((m) =>
        workspaceView === "split"
          ? m === "edit"
            ? "preview"
            : "edit"
          : m === "edit"
          ? "preview"
          : m === "preview"
          ? "split"
          : "edit"
      );
    };
    window.addEventListener("toggle-editor-mode", handler);
    return () => window.removeEventListener("toggle-editor-mode", handler);
  }, [workspaceView]);

  // Keep CodeMirror theme synced with Daylight Light / Dark themes + close More menu on outside click
  useEffect(() => {
    const onTheme = (ev: Event) => {
      const detail = (ev as CustomEvent<string>).detail;
      setIsLightTheme(detail === "light");
    };
    const onOutside = () => setMoreMenuOpen(false);
    window.addEventListener("sb-theme-change", onTheme);
    window.addEventListener("click", onOutside);
    return () => {
      window.removeEventListener("sb-theme-change", onTheme);
      window.removeEventListener("click", onOutside);
    };
  }, []);

  // Direct template/text insertion into active CodeMirror buffer (avoids 409 conflicts when note has unsaved edits)
  useEffect(() => {
    if (isSecondary) return;
    const onInsert = (ev: Event) => {
      const detail = (ev as CustomEvent<{ noteId: string; text: string }>).detail;
      if (!detail || detail.noteId !== noteId) return;
      const view = cmViewRef.current;
      if (view) {
        const pos = view.state.selection.main.head;
        view.dispatch({ changes: { from: pos, to: pos, insert: `\n${detail.text}` } });
        view.focus();
      } else {
        setContent((cur) => {
          const next = cur + `\n${detail.text}`;
          void api.saveContent(noteId, next, baseHashRef.current).then((saved) => {
            setNote(saved);
            setBaseHash(saved.hash);
            setDirty(false);
          }).catch(() => {});
          return next;
        });
      }
    };
    window.addEventListener("editor-insert-text", onInsert);
    return () => window.removeEventListener("editor-insert-text", onInsert);
  }, [isSecondary, noteId]);

  const fetchHistory = useCallback(() => {
    api
      .history(noteId)
      .then((v) => setVersions(v))
      .catch(() => {});
  }, [noteId]);

  useEffect(() => {
    let active = true;
    setConflictNote(null);
    setDirty(false);
    setRenaming(false);
    setDiffVersion(null);
    api
      .note(noteId, true)
      .then((n) => {
        if (!active) return;
        setNote(n);
        setContent(n.content);
        setBaseHash(n.hash);
        setTitleDraft(n.title);
      })
      .catch(() => {});
    return () => {
      active = false;
      clearTimeout(saveTimerRef.current);
      // Flush any unsaved edits immediately before switching away from this note
      if (dirtyRef.current && latestContentRef.current) {
        void api.saveContent(noteId, latestContentRef.current, baseHashRef.current).catch(() => {});
      }
    };
  }, [noteId]);

  useEffect(() => {
    if (historyOpen) fetchHistory();
  }, [historyOpen, noteId, fetchHistory]);

  useEffect(() => {
    const onUnload = () => {
      if (dirtyRef.current && latestContentRef.current) {
        clearTimeout(saveTimerRef.current);
        void api.saveContent(noteId, latestContentRef.current, baseHashRef.current).catch(() => {});
      }
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [noteId]);

  const performSave = useCallback(
    async (fullRaw: string, hashToUse?: string) => {
      inFlightRef.current = true;
      setSaving(true);
      try {
        const saved = await api.saveContent(noteId, fullRaw, hashToUse);
        setNote(saved);
        setBaseHash(saved.hash);
        // Only clear dirty if user hasn't typed newer changes while save was in flight
        if (latestContentRef.current === fullRaw) {
          setDirty(false);
        }
        setConflictNote(null);
        if (historyOpen) fetchHistory();
      } catch (err: any) {
        if (err instanceof ApiError && err.status === 409 && err.data?.current) {
          setConflictNote(err.data.current as Note);
        } else {
          notify("Save failed", err?.message || "Could not reach backend", "warn");
        }
      } finally {
        inFlightRef.current = false;
        setSaving(false);
      }
    },
    [noteId, historyOpen, fetchHistory, notify]
  );

  const { head: yamlHead, body: mdBody } = useMemo(
    () => splitFrontmatter(content),
    [content]
  );

  const editorValue = rawYaml ? content : mdBody;

  const onChange = useCallback(
    (val: string) => {
      const nextFull = rawYaml ? val : yamlHead + val;
      setContent(nextFull);
      setDirty(true);
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        performSave(nextFull, baseHashRef.current);
      }, 800);
    },
    [performSave, rawYaml, yamlHead]
  );

  // Interactive checkbox toggle from Preview
  const handleToggleTodo = useCallback(
    (checkboxIndex: number) => {
      let seen = 0;
      const updatedBody = mdBody.replace(/^(\s*[-*]\s+\[)([ xX])(\])/gm, (full, pre, mark, post) => {
        if (seen++ === checkboxIndex) {
          const nextMark = mark === " " ? "x" : " ";
          return `${pre}${nextMark}${post}`;
        }
        return full;
      });
      const nextFull = yamlHead + updatedBody;
      setContent(nextFull);
      performSave(nextFull, baseHashRef.current);
    },
    [mdBody, yamlHead, performSave]
  );

  useEffect(() => {
    const unsub = onNoteEvent((e) => {
      if (e.type !== "note.updated" || e.payload?.id !== noteId) return;
      if (inFlightRef.current) return;
      const remoteHash = e.payload?.note?.hash;
      if (!remoteHash || remoteHash === baseHashRef.current) return;

      api
        .note(noteId, false)
        .then((fresh) => {
          if (!dirtyRef.current) {
            setNote(fresh);
            setContent(fresh.content);
            setBaseHash(fresh.hash);
            if (historyOpen) fetchHistory();
          } else {
            setConflictNote(fresh);
          }
        })
        .catch(() => {});
    });
    return () => {
      unsub();
    };
  }, [noteId, historyOpen, fetchHistory]);

  const handleRevert = async (v: NoteVersion) => {
    if (!note) return;
    try {
      const restored = await api.revert(note.id, v.version_id);
      setNote(restored);
      setContent(restored.content);
      setBaseHash(restored.hash);
      setDirty(false);
      setDiffVersion(null);
      fetchHistory();
      notify("Reverted note", `Restored snapshot ${v.hash.slice(0, 8)}`, "success");
    } catch (e: any) {
      notify("Revert failed", e?.message || "Error", "warn");
    }
  };

  const commitRename = async () => {
    if (!note) return;
    setRenaming(false);
    const cleanTitle = titleDraft.trim();
    if (!cleanTitle || cleanTitle === note.title) return;
    const newId = note.folder ? `${note.folder}/${cleanTitle}` : cleanTitle;
    try {
      const renamed = await api.rename(note.id, newId);
      renameTabId(note.id, renamed.id);
      await refreshMeta();
      notify("Renamed note", `[[${note.title}]] → [[${renamed.title}]]`, "success");
    } catch (e: any) {
      notify("Rename failed", e?.message || "Error", "warn");
    }
  };

  const handleExportNote = () => {
    if (!note) return;
    const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeName = (note.title || "note").replace(/[\\/:*?"<>|]+/g, "_");
    a.href = url;
    a.download = `${safeName}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    notify("⬇ Exported Markdown", `${safeName}.md`, "success");
  };

  const handleExportPdf = () => {
    if (mode === "edit") {
      setMode("preview");
      window.setTimeout(() => window.print(), 250);
    } else {
      window.print();
    }
  };

  const handleUploadFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files).filter((f) =>
        /\.(png|jpe?g|gif|webp|svg|pdf|mp3|wav|mp4)$/i.test(f.name) ||
        f.type.startsWith("image/") ||
        f.type === "application/pdf"
      );
      if (list.length === 0) return;
      for (const file of list) {
        try {
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ""));
            reader.onerror = () => reject(new Error("Could not read file"));
            reader.readAsDataURL(file);
          });
          const ext = file.name.includes(".") ? "" : `.${(file.type.split("/")[1] || "png").replace("jpeg", "jpg")}`;
          const fname = file.name || `paste${ext}`;
          const uploaded = await api.uploadAttachment(fname, dataUrl);
          const snippet = `![[${uploaded.filename}]]\n`;
          const view = cmViewRef.current;
          if (view) {
            const pos = view.state.selection.main.head;
            view.dispatch({ changes: { from: pos, to: pos, insert: snippet } });
          } else {
            const nextFull = content + (content.endsWith("\n") ? "" : "\n") + snippet;
            setContent(nextFull);
            performSave(nextFull, baseHashRef.current);
          }
          notify("📎 Attached file", `![[${uploaded.filename}]]`, "success");
        } catch (e: any) {
          notify("Attachment upload failed", e?.data?.detail || e?.message || "Error", "warn");
        }
      }
    },
    [content, performSave, notify]
  );

  const headings = useMemo(() => {
    const out: { level: number; text: string; lineIndex: number; slug: string }[] = [];
    const lines = mdBody.split(/\r?\n/);
    let inFence = false;
    lines.forEach((ln, idx) => {
      if (ln.trim().startsWith("```")) {
        inFence = !inFence;
        return;
      }
      if (inFence) return;
      const m = ln.match(/^(#{1,4})\s+(.+?)\s*$/);
      if (m) {
        const text = m[2].replace(/#+\s*$/, "").trim();
        out.push({
          level: m[1].length,
          text,
          lineIndex: idx + 1,
          slug: text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-"),
        });
      }
    });
    return out;
  }, [mdBody]);

  const jumpToHeading = (h: { lineIndex: number; slug: string }) => {
    const view = cmViewRef.current;
    if (view) {
      const offsetLines = rawYaml ? yamlHead.split(/\r?\n/).length - 1 : 0;
      const targetLineNo = Math.min(view.state.doc.lines, Math.max(1, h.lineIndex + offsetLines));
      const line = view.state.doc.line(targetLineNo);
      view.dispatch({
        selection: { anchor: line.from },
        effects: EditorView.scrollIntoView(line.from, { y: "start" }),
      });
      view.focus();
    }
    const el = document.getElementById(h.slug);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const handleSetProperty = async (key: string, val: unknown) => {
    if (!note || !key.trim()) return;
    try {
      const updated = await api.patchFrontmatter(note.id, { [key.trim()]: val });
      setNote(updated);
      setContent(updated.content);
      setBaseHash(updated.hash);
      await refreshMeta();
      notify("⚙ Updated Property", `${key.trim()} saved`, "success");
    } catch (e: any) {
      notify("Property update failed", e?.message || "Error", "warn");
    }
  };

  const handleAddProperty = async () => {
    const k = propKeyDraft.trim();
    if (!k) return;
    let parsed: unknown = propValDraft;
    if (propTypeDraft === "number") parsed = Number(propValDraft) || 0;
    else if (propTypeDraft === "checkbox") parsed = propValDraft.toLowerCase() !== "false";
    else if (propTypeDraft === "list")
      parsed = propValDraft
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    await handleSetProperty(k, parsed);
    setPropKeyDraft("");
    setPropValDraft("");
  };

  const handleDelete = () => {
    if (!note) return;
    openDialog({
      mode: "confirm",
      title: "Move Note to Trash",
      message: `Move "${note.title}" to vault/.trash/? You can restore it anytime from the Trash drawer.`,
      confirmLabel: "Move to Trash",
      danger: true,
      onConfirm: async () => {
        try {
          await api.remove(note.id);
          await refreshMeta();
          notify("Moved to Trash", `[[${note.title}]] (restorable from sidebar)`, "info");
          closeTab(note.id);
        } catch (e: any) {
          notify("Delete failed", e?.message || "Error", "warn");
        }
      },
    });
  };

  const handleAddTag = () => {
    if (!note) return;
    openDialog({
      mode: "prompt",
      title: `Add Tag to "${note.title}"`,
      placeholder: "e.g. architecture/graph",
      confirmLabel: "Add Tag",
      onConfirm: async (t) => {
        if (!t || !t.trim()) return;
        try {
          const updated = await api.addTags(note.id, [t.trim().replace(/^#/, "")]);
          setNote(updated);
          setContent(updated.content);
          setBaseHash(updated.hash);
          await refreshMeta();
        } catch {
          // ignore
        }
      },
    });
  };

  const handleRemoveTag = async (tag: string) => {
    if (!note) return;
    try {
      const updated = await api.removeTags(note.id, [tag]);
      setNote(updated);
      setContent(updated.content);
      setBaseHash(updated.hash);
      await refreshMeta();
    } catch {
      // ignore
    }
  };

  const handleToggleFlag = async (flag: "protected" | "private") => {
    if (!note) return;
    const curVal = Boolean(note.frontmatter?.[flag] === true || note[flag]);
    const nextVal = !curVal;
    try {
      const updated = await api.patchFrontmatter(note.id, { [flag]: nextVal });
      setNote(updated);
      setContent(updated.content);
      setBaseHash(updated.hash);
      await refreshMeta();
      if (flag === "protected") {
        notify(
          nextVal ? "🔒 Note Locked" : "🔓 Note Unlocked",
          nextVal
            ? "AI agents cannot overwrite, rename, or delete this note"
            : "AI agents can edit this note normally",
          "info"
        );
      } else {
        notify(
          nextVal ? "👁‍🗨 Marked Private" : "👁 Marked Public to AI",
          nextVal
            ? "Hidden from all AI reads, MCP tools, and AI search results"
            : "Visible to AI agents again",
          "info"
        );
      }
    } catch (e: any) {
      notify("Could not update note protection", e?.message || "Error", "warn");
    }
  };

  const wikilinkAutocomplete = useCallback(async (ctx: CompletionContext) => {
    // Support heading-link autocomplete: [[Note#Heading]] or [[#Heading]]
    const headingMatch = ctx.matchBefore(/\[\[([^\[\]|#]*)#([^\[\]|]*)$/);
    if (headingMatch) {
      const noteRef = headingMatch.text.slice(2, headingMatch.text.indexOf("#")).trim();
      const hQuery = headingMatch.text.slice(headingMatch.text.indexOf("#") + 1).toLowerCase();
      let sourceBody = mdBody;
      if (noteRef) {
        try {
          const res = await api.resolve(noteRef);
          if (res.id) {
            const targetNote = await api.note(res.id, false);
            sourceBody = targetNote.body;
          } else {
            return null;
          }
        } catch {
          return null;
        }
      }
      const opts: { label: string; detail?: string; apply: string }[] = [];
      for (const ln of sourceBody.split(/\r?\n/)) {
        const m = ln.match(/^(#{1,4})\s+(.+?)\s*$/);
        if (m) {
          const hText = m[2].trim();
          if (!hQuery || hText.toLowerCase().includes(hQuery)) {
            opts.push({
              label: `#${hText}`,
              detail: `H${m[1].length}`,
              apply: `${hText}]]`,
            });
          }
        }
      }
      if (opts.length === 0) return null;
      return {
        from: headingMatch.from + headingMatch.text.indexOf("#") + 1,
        options: opts.slice(0, 25),
        filter: false,
      };
    }

    const before = ctx.matchBefore(/\[\[[^\[\]|#]*$/);
    if (!before) return null;
    const query = before.text.slice(2).toLowerCase();
    const notes = useStore.getState().notes;
    const options: { label: string; detail?: string; apply: string }[] = [];
    for (const n of notes) {
      if (!query || n.title.toLowerCase().includes(query)) {
        options.push({
          label: n.title,
          detail: n.folder || "root",
          apply: `${n.title}]]`,
        });
      }
      for (const al of n.aliases ?? []) {
        if (!query || al.toLowerCase().includes(query)) {
          options.push({
            label: al,
            detail: `→ ${n.title}`,
            apply: `${n.title}|${al}]]`,
          });
        }
      }
    }
    return {
      from: before.from + 2,
      options: options.slice(0, 25),
      filter: false,
    };
  }, [mdBody]);

  const tagAndSlashAutocomplete = useCallback((ctx: CompletionContext) => {
    const tagMatch = ctx.matchBefore(/(?:^|\s)#([A-Za-z0-9_\-/]*)$/);
    if (tagMatch) {
      const hashIdx = tagMatch.text.lastIndexOf("#");
      const query = tagMatch.text.slice(hashIdx + 1).toLowerCase();
      const tags = useStore.getState().tags;
      const options = tags
        .filter((t) => !query || t.tag.toLowerCase().includes(query))
        .map((t) => ({
          label: `#${t.tag}`,
          detail: `${t.count} notes`,
          apply: `#${t.tag} `,
        }));
      if (options.length === 0) return null;
      return {
        from: tagMatch.from + hashIdx,
        options: options.slice(0, 20),
        filter: false,
      };
    }

    const slashMatch = ctx.matchBefore(/^(?:\/([a-z]*))$/);
    if (slashMatch) {
      const q = (slashMatch.text.slice(1) || "").toLowerCase();
      const today = new Date().toISOString().slice(0, 10);
      const commands = [
        { label: "/h2", detail: "Section heading", apply: "## " },
        { label: "/todo", detail: "Task checkbox item", apply: "- [ ] " },
        { label: "/callout", detail: "Note callout block", apply: "> [!NOTE]\n> " },
        { label: "/embed", detail: "Transclude another note", apply: "![[" },
        { label: "/code", detail: "Fenced code block", apply: "```ts\n\n```" },
        {
          label: "/mermaid",
          detail: "Mermaid flowchart diagram",
          apply: "```mermaid\nflowchart LR\n  A[Idea] --> B[Knowledge Graph]\n  B --> C[AI Insight]\n```",
        },
        {
          label: "/math",
          detail: "LaTeX / KaTeX math block",
          apply: "$$\nE = mc^2\n$$",
        },
        {
          label: "/query",
          detail: "Dataview live vault query table",
          apply: "```query\nsort:updated limit:15\n```",
        },
        {
          label: "/table",
          detail: "2-column markdown table",
          apply: "| Concept | Notes |\n|---|---|\n|  |  |",
        },
        { label: "/date", detail: `Insert ${today}`, apply: `${today} ` },
        { label: "/related", detail: "Related links section", apply: "## Related\n- [[" },
      ].filter((c) => !q || c.label.slice(1).includes(q));
      if (commands.length === 0) return null;
      return {
        from: slashMatch.from,
        options: commands,
        filter: false,
      };
    }
    return null;
  }, []);

  const clickHandler = useMemo(
    () =>
      EditorView.domEventHandlers({
        mousedown: (event) => {
          if (!(event.ctrlKey || event.metaKey)) return false;
          const target = event.target as HTMLElement | null;
          const el = target?.closest("[data-wikilink]") as HTMLElement | null;
          const linkTarget = el?.getAttribute("data-wikilink");
          if (linkTarget) {
            event.preventDefault();
            api
              .resolve(linkTarget)
              .then((res) => {
                if (res.id) {
                  open(res.id, true);
                } else {
                  api.create(linkTarget).then((created) => open(created.id, true));
                }
              })
              .catch(() => {});
            return true;
          }
          return false;
        },
      }),
    [open]
  );

  const extensions = useMemo(
    () => [
      markdown({ base: markdownLanguage, codeLanguages: languages }),
      EditorView.lineWrapping,
      wikilinkPlugin,
      clickHandler,
      autocompletion({ override: [wikilinkAutocomplete, tagAndSlashAutocomplete] }),
    ],
    [clickHandler, wikilinkAutocomplete, tagAndSlashAutocomplete]
  );

  const findMatches = useMemo(() => {
    const q = findQuery;
    if (!q) return [] as { from: number; to: number }[];
    const lowerText = editorValue.toLowerCase();
    const lowerQ = q.toLowerCase();
    const out: { from: number; to: number }[] = [];
    let idx = 0;
    while (idx < lowerText.length) {
      const hit = lowerText.indexOf(lowerQ, idx);
      if (hit === -1) break;
      out.push({ from: hit, to: hit + q.length });
      idx = hit + Math.max(1, q.length);
    }
    return out;
  }, [editorValue, findQuery]);

  const jumpToMatch = useCallback(
    (index: number) => {
      if (findMatches.length === 0) return;
      const wrapped = ((index % findMatches.length) + findMatches.length) % findMatches.length;
      setMatchCursor(wrapped);
      const m = findMatches[wrapped];
      const view = cmViewRef.current;
      if (view) {
        view.dispatch({
          selection: { anchor: m.from, head: m.to },
          effects: EditorView.scrollIntoView(m.from, { y: "center" }),
        });
      }
    },
    [findMatches]
  );

  const handleReplaceOne = () => {
    if (findMatches.length === 0) return;
    const m = findMatches[Math.min(matchCursor, findMatches.length - 1)];
    const nextEditor = editorValue.slice(0, m.from) + replaceQuery + editorValue.slice(m.to);
    onChange(nextEditor);
  };

  const handleReplaceAll = () => {
    if (!findQuery || findMatches.length === 0) return;
    const escaped = findQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const nextEditor = editorValue.replace(new RegExp(escaped, "gi"), () => replaceQuery);
    onChange(nextEditor);
    notify("Replaced matches", `Replaced ${findMatches.length} occurrences`, "success");
  };

  if (!note) {
    return (
      <div style={{ padding: 20, color: "var(--text-dim)" }}>
        Loading note…
      </div>
    );
  }

  const aiLinks = Array.isArray(note.frontmatter?.ai_links)
    ? (note.frontmatter.ai_links as string[])
    : [];

  const availableModes: EditorMode[] =
    workspaceView === "split" || isSecondary ? ["edit", "preview"] : ["edit", "split", "preview"];
  const isBookmarked = bookmarks.includes(note.id);

  return (
    <div
      className={findOpen ? "find-active" : undefined}
      style={{ display: "flex", flexDirection: "column", height: "100%" }}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === "f" || e.key.toLowerCase() === "h")) {
          e.preventDefault();
          setFindOpen(true);
        } else if (e.key === "Escape" && findOpen) {
          setFindOpen(false);
        }
      }}
    >
      <div className="editor-header">
        {/* Row 1: Title + Compact Action Toolbar (never clips even in narrow Split view) */}
        <div className="editor-header-row">
          <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
            {renaming ? (
              <input
                className="editor-title-input"
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={commitRename}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitRename();
                  if (e.key === "Escape") {
                    setTitleDraft(note.title);
                    setRenaming(false);
                  }
                }}
                autoFocus
              />
            ) : (
              <span
                className="editor-title"
                style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                onClick={() => {
                  setTitleDraft(note.title);
                  setRenaming(true);
                }}
                title="Click to rename note (rewrites [[wikilinks]] across vault)"
              >
                {note.title}
              </span>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
            <button
              className={`btn ${isBookmarked ? "active" : ""}`}
              style={{
                padding: "2px 6px",
                fontSize: 11,
                color: isBookmarked ? "var(--amber)" : undefined,
              }}
              onClick={() => {
                toggleBookmark(note.id);
                notify(
                  isBookmarked ? "Removed Bookmark" : "★ Bookmarked Note",
                  `[[${note.title}]]`,
                  "info"
                );
              }}
              title={isBookmarked ? "Remove from Bookmarks" : "Star / Bookmark this note"}
            >
              {isBookmarked ? "★" : "☆"}
            </button>
            <button
              className={`btn ${findOpen ? "active" : ""}`}
              style={{ padding: "2px 7px", fontSize: 11 }}
              onClick={() => setFindOpen((v) => !v)}
              title="Find & Replace in Note (Ctrl+F / Ctrl+H)"
            >
              ⌕
            </button>
            <button
              className={`btn ${outlineOpen ? "active" : ""}`}
              style={{ padding: "2px 7px", fontSize: 11 }}
              onClick={() => setOutlineOpen((v) => !v)}
              title="Document Outline (Table of Contents)"
            >
              ≡
            </button>
            <div className="seg-group">
              {availableModes.map((m) => (
                <button
                  key={m}
                  className={`seg-btn ${mode === m ? "active" : ""}`}
                  style={{ padding: "2px 7px", fontSize: 11 }}
                  onClick={() => setMode(m)}
                >
                  {m}
                </button>
              ))}
            </div>
            <div style={{ position: "relative" }}>
              <button
                className={`btn ${moreMenuOpen || historyOpen || propsOpen || note.protected || note.private ? "active" : ""}`}
                style={{ padding: "2px 7px", fontSize: 11 }}
                onClick={(e) => {
                  e.stopPropagation();
                  setMoreMenuOpen((v) => !v);
                }}
                title="More Note Actions (Lock, Private, History, Properties, Export)"
              >
                ⋯
              </button>
              {moreMenuOpen && (
                <div
                  className="ctx-menu"
                  style={{ position: "absolute", right: 0, top: "calc(100% + 4px)", minWidth: 195 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div
                    className="ctx-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void handleToggleFlag("protected");
                    }}
                  >
                    <span>{note.protected ? "🔓 Unlock Note (AI)" : "🔒 Lock Against AI"}</span>
                  </div>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void handleToggleFlag("private");
                    }}
                  >
                    <span>{note.private ? "👁 Make Visible to AI" : "👁‍🗨 Mark Private"}</span>
                  </div>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      const next = !historyOpen;
                      setHistoryOpen(next);
                      if (next) fetchHistory();
                    }}
                  >
                    <span>↺ {historyOpen ? "Hide" : "Show"} Version History</span>
                  </div>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      setPropsOpen((v) => !v);
                    }}
                  >
                    <span>⚙ {propsOpen ? "Hide" : "Edit"} Properties</span>
                  </div>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      handleExportNote();
                    }}
                  >
                    <span>⬇ Export Markdown (.md)</span>
                  </div>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      handleExportPdf();
                    }}
                  >
                    <span>🖨 Export / Print PDF</span>
                  </div>
                </div>
              )}
            </div>
            {isSecondary && onCloseSecondary ? (
              <button
                className="btn"
                style={{ padding: "2px 6px", fontSize: 11 }}
                onClick={onCloseSecondary}
                title="Close split comparison pane"
              >
                ✕
              </button>
            ) : (
              <button
                className="btn"
                style={{ padding: "2px 6px", fontSize: 11, color: "var(--danger)" }}
                onClick={handleDelete}
                title="Move note to trash"
              >
                🗑
              </button>
            )}
          </div>
        </div>

        {/* Row 2: Author/AI Badges, Tags & Save Status */}
        <div className="editor-title-group">
          <span className={`badge ${note.author}`} title="Original Author">
            {note.author}
          </span>
          {note.last_editor === "ai" && (
            <span className="badge ai" title="Last AI Editor">
              ai:{note.agent || "agent"}
            </span>
          )}
          {note.protected && (
            <span className="badge" style={{ color: "var(--cyan)", borderColor: "var(--cyan)" }} title="Locked against AI overwrites">
              🔒 locked
            </span>
          )}
          {note.private && (
            <span className="badge" style={{ color: "var(--amber)", borderColor: "var(--amber)" }} title="Private — hidden from AI agents">
              👁‍🗨 private
            </span>
          )}
          {note.tags.map((t) => (
            <span
              key={t}
              className="badge tag"
              onClick={() => setFilters({ tag: t })}
              title="Click to filter graph · Right-click to remove tag"
              onContextMenu={(e) => {
                e.preventDefault();
                handleRemoveTag(t);
              }}
            >
              #{t}
            </span>
          ))}
          <button
            className="btn"
            style={{ padding: "1px 6px", fontSize: 10.5 }}
            onClick={handleAddTag}
            title="Add tag"
          >
            + #
          </button>
          <span style={{ fontSize: 11, color: "var(--text-faint)", marginLeft: "auto" }}>
            {saving ? "saving…" : dirty ? "unsaved" : `${relTime(note.updated)}`}
          </span>
        </div>
      </div>

      {/* Per-Note Version History & Diff Undo Drawer */}
      {historyOpen && (
        <div className="history-drawer">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: 6,
              color: "var(--text-dim)",
            }}
          >
            <strong>Version Snapshots ({versions.length})</strong>
            <span style={{ fontSize: 11, color: "var(--text-faint)" }}>
              Recorded automatically before every AI or human edit
            </span>
          </div>
          {versions.length === 0 ? (
            <div style={{ color: "var(--text-faint)", fontSize: 11.5 }}>
              No previous edits recorded for this note yet.
            </div>
          ) : (
            versions.slice(0, 10).map((v) => (
              <div key={v.version_id} className="history-row">
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ fontFamily: "var(--font-mono)", color: "var(--cyan)" }}>
                    {v.hash.slice(0, 8)}
                  </span>
                  <span className={`badge ${v.actor?.kind || "human"}`}>
                    {v.actor ? `${v.actor.kind}:${v.actor.name}` : "snapshot"}
                  </span>
                  <span style={{ color: "var(--text-dim)" }}>{v.word_count}w</span>
                  <span style={{ color: "var(--text-faint)", fontSize: 11 }}>
                    {relTime(v.ts)}
                  </span>
                </div>
                <div style={{ display: "flex", gap: 5 }}>
                  <button
                    className={`btn ${diffVersion?.version_id === v.version_id ? "active" : ""}`}
                    style={{ padding: "1px 7px", fontSize: 11 }}
                    onClick={() =>
                      setDiffVersion((cur) =>
                        cur?.version_id === v.version_id ? null : v
                      )
                    }
                  >
                    diff
                  </button>
                  <button
                    className="btn"
                    style={{ padding: "1px 7px", fontSize: 11 }}
                    onClick={() => handleRevert(v)}
                  >
                    revert
                  </button>
                </div>
              </div>
            ))
          )}
          {diffVersion && (
            <div className="diff-box">
              <div
                style={{
                  color: "var(--text-dim)",
                  marginBottom: 4,
                  borderBottom: "1px solid var(--border)",
                  paddingBottom: 3,
                }}
              >
                Diff: snapshot <code>{diffVersion.hash.slice(0, 8)}</code> → current
              </div>
              {computeLineDiff(diffVersion.content, content).map((ln, idx) => (
                <span
                  key={idx}
                  className={
                    ln.kind === "add"
                      ? "diff-line-add"
                      : ln.kind === "del"
                      ? "diff-line-del"
                      : "diff-line-ctx"
                  }
                >
                  {ln.text}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {findOpen && (
        <div className="find-bar">
          <input
            className="prop-inline-input"
            style={{ width: 145 }}
            autoFocus
            placeholder="Find in note…"
            value={findQuery}
            onChange={(e) => {
              setFindQuery(e.target.value);
              setMatchCursor(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                jumpToMatch(e.shiftKey ? matchCursor - 1 : matchCursor + 1);
              }
            }}
          />
          <span style={{ fontSize: 11, fontFamily: "var(--font-mono)", color: "var(--text-faint)", minWidth: 38 }}>
            {findMatches.length > 0 ? `${Math.min(matchCursor + 1, findMatches.length)}/${findMatches.length}` : "0/0"}
          </span>
          <button className="btn" style={{ padding: "1px 6px", fontSize: 11 }} onClick={() => jumpToMatch(matchCursor - 1)} title="Previous match">↑</button>
          <button className="btn" style={{ padding: "1px 6px", fontSize: 11 }} onClick={() => jumpToMatch(matchCursor + 1)} title="Next match">↓</button>
          <input
            className="prop-inline-input"
            style={{ width: 125 }}
            placeholder="Replace with…"
            value={replaceQuery}
            onChange={(e) => setReplaceQuery(e.target.value)}
          />
          <button className="btn" style={{ padding: "1px 7px", fontSize: 11 }} onClick={handleReplaceOne}>Replace</button>
          <button className="btn cyan" style={{ padding: "1px 7px", fontSize: 11 }} onClick={handleReplaceAll}>All</button>
          <button className="btn" style={{ padding: "1px 6px", fontSize: 11, marginLeft: "auto" }} onClick={() => setFindOpen(false)}>✕</button>
        </div>
      )}

      {outlineOpen && (
        <div className="outline-drawer">
          <div className="outline-title">Document Outline ({headings.length})</div>
          {headings.length === 0 ? (
            <div style={{ fontSize: 11.5, color: "var(--text-faint)" }}>
              No headings yet — add <code>## Section</code> to build an outline.
            </div>
          ) : (
            <div className="outline-list">
              {headings.map((h, idx) => (
                <div
                  key={`${h.slug}-${idx}`}
                  className="outline-item"
                  style={{ paddingLeft: 6 + (h.level - 1) * 14 }}
                  onClick={() => jumpToHeading(h)}
                >
                  <span className="outline-lvl">H{h.level}</span>
                  <span>{h.text}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {propsOpen && (
        <div className="props-drawer">
          <div className="props-grid">
            <span className="props-key">id / path</span>
            <span className="props-val" style={{ fontFamily: "var(--font-mono)" }}>
              {note.id}.md ({note.word_count} words · hash {note.hash.slice(0, 8)})
            </span>

            <span className="props-key">aliases</span>
            <span className="props-val">
              {note.aliases.length > 0 ? (
                note.aliases.map((a) => (
                  <span key={a} className="badge">
                    {a}
                  </span>
                ))
              ) : (
                <span style={{ color: "var(--text-faint)" }}>none</span>
              )}
            </span>

            <span className="props-key">ai_links</span>
            <span className="props-val">
              {aiLinks.length > 0 ? (
                aiLinks.map((l) => (
                  <span key={l} className="badge ai">
                    [[{l}]]
                  </span>
                ))
              ) : (
                <span style={{ color: "var(--text-faint)" }}>none</span>
              )}
            </span>

            {Object.entries(note.frontmatter ?? {})
              .filter(
                ([k]) =>
                  ![
                    "title",
                    "tags",
                    "aliases",
                    "ai_links",
                    "author",
                    "agent",
                    "last_editor",
                    "created",
                    "updated",
                    "protected",
                    "private",
                  ].includes(k)
              )
              .map(([k, v]) => (
                <div key={k} style={{ display: "contents" }}>
                  <span className="props-key">{k}</span>
                  <span className="props-val" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    {typeof v === "boolean" ? (
                      <input
                        type="checkbox"
                        checked={v}
                        style={{ accentColor: "var(--cyan)" }}
                        onChange={(e) => handleSetProperty(k, e.target.checked)}
                      />
                    ) : (
                      <input
                        className="prop-inline-input"
                        defaultValue={Array.isArray(v) ? v.join(", ") : String(v ?? "")}
                        onBlur={(e) => {
                          const raw = e.target.value;
                          const nextVal = Array.isArray(v)
                            ? raw.split(",").map((s) => s.trim()).filter(Boolean)
                            : typeof v === "number"
                            ? Number(raw) || 0
                            : raw;
                          if (JSON.stringify(nextVal) !== JSON.stringify(v)) {
                            handleSetProperty(k, nextVal);
                          }
                        }}
                      />
                    )}
                    <button
                      className="btn"
                      style={{ padding: "0 5px", fontSize: 10.5 }}
                      onClick={() => handleSetProperty(k, null)}
                      title={`Remove property '${k}'`}
                    >
                      ×
                    </button>
                  </span>
                </div>
              ))}

            <span className="props-key">+ property</span>
            <span className="props-val" style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
              <input
                className="prop-inline-input"
                style={{ width: 95 }}
                placeholder="key (e.g. status)"
                value={propKeyDraft}
                onChange={(e) => setPropKeyDraft(e.target.value)}
              />
              <select
                className="prop-inline-input"
                style={{ width: 78 }}
                value={propTypeDraft}
                onChange={(e) => setPropTypeDraft(e.target.value as any)}
              >
                <option value="text">text</option>
                <option value="number">number</option>
                <option value="checkbox">check</option>
                <option value="list">list</option>
              </select>
              <input
                className="prop-inline-input"
                style={{ flex: 1, minWidth: 90 }}
                placeholder={propTypeDraft === "list" ? "a, b, c" : "value"}
                value={propValDraft}
                onChange={(e) => setPropValDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleAddProperty();
                }}
              />
              <button
                className="btn cyan"
                style={{ padding: "2px 8px", fontSize: 11 }}
                onClick={() => void handleAddProperty()}
              >
                Add
              </button>
            </span>

            <span className="props-key">editor mode</span>
            <span className="props-val">
              <button
                className={`btn ${rawYaml ? "active" : ""}`}
                style={{ padding: "2px 8px", fontSize: 11 }}
                onClick={() => setRawYaml((v) => !v)}
              >
                {rawYaml ? "Showing Raw YAML + Body" : "Hiding Raw YAML in Editor"}
              </button>
            </span>
          </div>
        </div>
      )}

      {conflictNote && (
        <div style={{ display: "flex", flexDirection: "column" }}>
          <div className="conflict-banner">
            <span>
              Remote change detected (modified by{" "}
              {conflictNote.last_editor === "ai"
                ? conflictNote.agent || "AI"
                : "external editor"}
              ).
            </span>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                className="btn"
                onClick={() => setShowConflictDiff((v) => !v)}
              >
                {showConflictDiff ? "Hide Diff" : "View Diff"}
              </button>
              <button
                className="btn"
                onClick={() => {
                  setNote(conflictNote);
                  setContent(conflictNote.content);
                  setBaseHash(conflictNote.hash);
                  setDirty(false);
                  setConflictNote(null);
                  setShowConflictDiff(false);
                }}
              >
                Load theirs
              </button>
              <button
                className="btn active"
                onClick={() => {
                  setShowConflictDiff(false);
                  performSave(content, undefined);
                }}
              >
                Keep mine
              </button>
            </div>
          </div>
          {showConflictDiff && (
            <div className="diff-box" style={{ margin: "0 14px 8px" }}>
              <div style={{ color: "var(--text-dim)", marginBottom: 4 }}>
                Diff: Your unsaved text (−) vs Remote version (+)
              </div>
              {computeLineDiff(content, conflictNote.content).map((ln, idx) => (
                <span
                  key={idx}
                  className={
                    ln.kind === "add"
                      ? "diff-line-add"
                      : ln.kind === "del"
                      ? "diff-line-del"
                      : "diff-line-ctx"
                  }
                >
                  {ln.text}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="editor-body">
        {(mode === "edit" || mode === "split") && (
          <div
            className="cm-pane"
            onPaste={(e) => {
              if (e.clipboardData?.files && e.clipboardData.files.length > 0) {
                e.preventDefault();
                void handleUploadFiles(e.clipboardData.files);
              }
            }}
            onDragOver={(e) => {
              if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
            }}
            onDrop={(e) => {
              if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
                e.preventDefault();
                void handleUploadFiles(e.dataTransfer.files);
              }
            }}
          >
            <CodeMirror
              key={noteId}
              value={editorValue}
              height="100%"
              theme={isLightTheme ? "light" : "dark"}
              extensions={extensions}
              onCreateEditor={(view) => {
                cmViewRef.current = view;
              }}
              onChange={onChange}
              basicSetup={{
                lineNumbers: true,
                foldGutter: false,
                highlightActiveLine: true,
              }}
            />
          </div>
        )}
        {(mode === "split" || mode === "preview") && (
          <div className="preview-pane">
            <Preview rawContent={content} onToggleTodo={handleToggleTodo} />
          </div>
        )}
      </div>
    </div>
  );
}
