// Mirrors docs/CONTRACT.md §5 and §7.
export type Who = "ai" | "human";
export interface Actor { kind: "ai" | "human" | "system"; name: string }
export interface NoteSummary {
  id: string; title: string; path: string; folder: string; tags: string[]; aliases: string[];
  author: Who; last_editor: Who; agent: string | null; created: string; updated: string;
  word_count: number; hash: string; protected?: boolean; private?: boolean;
}
export interface OutLink { target: string; target_id: string; by: Who }
export interface LinkRef { id: string; title: string; context: string }
export interface Note extends NoteSummary {
  content: string; body: string; frontmatter: Record<string, unknown>; links: OutLink[]; backlinks: LinkRef[];
}
export interface GraphNode {
  id: string; title: string; tags: string[]; folder: string; author: Who; last_editor: Who;
  agent: string | null; ghost: boolean; degree: number; updated: string | null;
  x?: number; y?: number; vx?: number; vy?: number; fx?: number; fy?: number;
}
export interface GraphLink { source: string | GraphNode; target: string | GraphNode; by: Who }
export interface Graph { nodes: GraphNode[]; links: GraphLink[] }
export interface SearchHit { id: string; title: string; score: number; snippet: string; mode: string }
export interface TagCount { tag: string; count: number }
export interface TreeNode { name: string; path: string; type: "folder" | "note"; id?: string; children?: TreeNode[] }
export interface BrainEvent {
  v: 1; seq: number; ts: string; type: string; actor: Actor;
  source: "mcp" | "ui" | "fs" | "agent" | "system"; cid: string; session: string | null; payload: any;
}
export interface IndexStatus { state: string; done?: number; total?: number; embedder?: string }
export type SearchMode = "hybrid" | "semantic" | "keyword";
export type AIPolicy = "full" | "append_only" | "read_only";
export interface TrashItem { trash_id: string; original_id: string; deleted: string }
export interface NoteVersion {
  version_id: string;
  hash: string;
  ts: string;
  actor: Actor | null;
  word_count: number;
  content: string;
}
export interface GraphInsights {
  pagerank: { id: string; title: string; score: number; degree: number }[];
  bridges: { id: string; title: string; folders: string[]; degree: number }[];
  clusters: number;
  orphans: { id: string; title: string }[];
}
