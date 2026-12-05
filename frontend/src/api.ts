import type { Graph, Note, NoteSummary, SearchHit, SearchMode, TagCount, TreeNode, LinkRef, TrashItem, NoteVersion, GraphInsights, AIPolicy } from "./types";

export class ApiError extends Error {
  constructor(public status: number, public data: any) {
    super(typeof data?.detail === "string" ? data.detail : `HTTP ${status}`);
  }
}

export const encPath = (id: string) => id.split("/").map(encodeURIComponent).join("/");
const enc = encPath;
export const API_BASE =
  typeof location !== "undefined" &&
  (location.hostname === "tauri.localhost" || location.protocol === "tauri:")
    ? "http://127.0.0.1:8765/api"
    : "/api";

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`${API_BASE}${path}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json", "X-Actor": "human:you" } : { "X-Actor": "human:you" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = r.headers.get("content-type")?.includes("json") ? await r.json() : null;
  if (!r.ok) throw new ApiError(r.status, data);
  return data as T;
}

export const api = {
  health: () => req<any>("GET", "/health"),
  graph: () => req<Graph>("GET", "/graph"),
  notes: () => req<NoteSummary[]>("GET", "/notes"),
  tree: () => req<TreeNode>("GET", "/tree"),
  tags: () => req<TagCount[]>("GET", "/tags"),
  note: (id: string, track = true) => req<Note>("GET", `/notes/${enc(id)}${track ? "" : "?track=false"}`),
  create: (title: string, folder = "", body = "") => req<Note>("POST", "/notes", { title, folder, body }),
  saveContent: (id: string, content: string, base_hash?: string) =>
    req<Note>("PUT", `/notes/${enc(id)}`, { content, base_hash }),
  patchFrontmatter: (id: string, frontmatter: Record<string, unknown>) =>
    req<Note>("PUT", `/notes/${enc(id)}`, { frontmatter }),
  saveBody: (id: string, body: string, base_hash?: string) =>
    req<Note>("PUT", `/notes/${enc(id)}`, { body, mode: "replace", base_hash }),
  appendNote: (id: string, body: string) =>
    req<Note>("PUT", `/notes/${enc(id)}`, { body, mode: "append" }),
  remove: (id: string) => req<{ ok: boolean; trash_id: string }>("DELETE", `/notes/${enc(id)}`),
  rename: (id: string, new_id: string) => req<Note>("POST", `/notes/${enc(id)}/rename`, { new_id }),
  addTags: (id: string, tags: string[]) => req<Note>("POST", `/notes/${enc(id)}/tags`, { tags }),
  removeTags: (id: string, tags: string[]) => req<Note>("DELETE", `/notes/${enc(id)}/tags`, { tags }),
  link: (id: string, target: string, context?: string) => req<Note>("POST", `/notes/${enc(id)}/links`, { target, context }),
  unlink: (id: string, target: string) => req<Note>("DELETE", `/notes/${enc(id)}/links`, { target }),
  deleteGhost: (title: string) =>
    req<{ ok: boolean; ghost: string; updated_notes: string[]; count: number }>("DELETE", `/ghosts/${enc(title)}`),
  backlinks: (id: string) => req<{ backlinks: LinkRef[]; unlinked: LinkRef[] }>("GET", `/notes/${enc(id)}/backlinks`),
  similar: (id: string) => req<SearchHit[]>("GET", `/notes/${enc(id)}/similar?limit=6`),
  resolve: (title: string) => req<{ id: string | null }>("GET", `/resolve?title=${encodeURIComponent(title)}`),
  search: (q: string, mode: SearchMode = "hybrid", limit = 10, track = true) =>
    req<SearchHit[]>("GET", `/search?q=${encodeURIComponent(q)}&mode=${mode}&limit=${limit}${track ? "" : "&track=false"}`),
  folder: (path: string) => req<{ ok: boolean }>("POST", "/folders", { path }),
  trash: () => req<TrashItem[]>("GET", "/trash"),
  restore: (trash_id: string) => req<Note>("POST", "/trash/restore", { trash_id }),
  runGardener: (create_ghosts = false, min_similarity = 0.58, max_links = 3) =>
    req<any>("POST", "/agents/gardener/run", { create_ghosts, min_similarity, max_links }),
  chatVault: (question: string, limit = 5) =>
    req<{
      ok: boolean;
      question: string;
      answer: string;
      sources: { id: string; title: string; score: number; snippet: string }[];
      llm: string;
    }>("POST", "/chat", { question, limit }),
  history: (id: string) => req<NoteVersion[]>("GET", `/notes/${enc(id)}/history`),
  revert: (id: string, version_id: string) => req<Note>("POST", `/notes/${enc(id)}/revert`, { version_id }),
  insights: () => req<GraphInsights>("GET", "/graph/insights"),
  getLayout: () => req<Record<string, { x: number; y: number; pinned?: boolean }>>("GET", "/graph/layout"),
  saveLayout: (positions: Record<string, { x: number; y: number; pinned?: boolean } | null>) =>
    req<{ ok: boolean }>("PUT", "/graph/layout", { positions }),
  getSecurity: () =>
    req<{ ai_policy: AIPolicy; protected_notes: string[]; private_notes: string[]; token_path: string }>("GET", "/security"),
  setSecurity: (ai_policy: AIPolicy) =>
    req<{ ok: boolean; ai_policy: AIPolicy }>("PUT", "/security", { ai_policy }),
  vaultGitStatus: () =>
    req<{ available: boolean; is_repo: boolean; has_remote: boolean; remote?: string; branch: string; dirty: number; reason?: string }>("GET", "/vault/git/status"),
  vaultGitPull: () =>
    req<{ ok: boolean; summary: string; branch: string }>("POST", "/vault/git/pull"),
  vaultGitPush: () =>
    req<{ ok: boolean; committed: boolean; summary: string; branch: string }>("POST", "/vault/git/push"),
  uploadAttachment: (filename: string, data_base64: string) =>
    req<{ ok: boolean; filename: string; path: string; url: string; size: number }>("POST", "/attachments", { filename, data_base64 }),
  getCanvas: () => req<{ nodes: any[]; edges: any[] }>("GET", "/canvas"),
  saveCanvas: (payload: { nodes: any[]; edges: any[] }) =>
    req<{ ok: boolean; nodes: number; edges: number }>("PUT", "/canvas", payload),
  getSnippets: () => req<{ css: string }>("GET", "/snippets"),
  saveSnippets: (css: string) => req<{ ok: boolean; bytes: number }>("PUT", "/snippets", { css }),
};
