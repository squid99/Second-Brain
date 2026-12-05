"""FastAPI app: REST (CONTRACT §6), WebSocket (§7) and static SPA."""
from __future__ import annotations

import asyncio
import base64
import contextlib
import datetime
import hmac
import logging
import mimetypes
import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

from fastapi import Body, Depends, FastAPI, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from pydantic import BaseModel, Field

from .config import VERSION, Settings
from .events import Actor, Ctx, EventBus
from .llm.base import Message
from .llm.registry import get_provider, providers_info
from .agents.gardener import GardenerAgent
from .search.store import SearchStore
from .service import Conflict, Exists, Forbidden, NotFound, VaultService
from .watcher import VaultWatcher

log = logging.getLogger("brain.api")


class CreateNote(BaseModel):
    title: str
    folder: str = ""
    body: str = ""
    tags: list[str] = Field(default_factory=list)
    aliases: list[str] = Field(default_factory=list)
    frontmatter: dict[str, Any] = Field(default_factory=dict)


class UpdateNote(BaseModel):
    body: str | None = None
    content: str | None = None
    mode: str = "replace"
    frontmatter: dict[str, Any] | None = None
    base_hash: str | None = None
    heading: str | None = None


class Rename(BaseModel):
    new_id: str


class AddLink(BaseModel):
    target: str
    context: str | None = None


class Tags(BaseModel):
    tags: list[str]


class Folder(BaseModel):
    path: str


class Restore(BaseModel):
    trash_id: str


class Telemetry(BaseModel):
    type: str
    payload: dict[str, Any] = Field(default_factory=dict)


class GardenerRequest(BaseModel):
    create_ghosts: bool = False
    min_similarity: float = 0.62
    max_links: int = 3


class ChatRequest(BaseModel):
    question: str
    limit: int = 5
    save_note: bool = False


class RevertRequest(BaseModel):
    version_id: str


class LayoutPayload(BaseModel):
    positions: dict[str, dict[str, Any] | None] = Field(default_factory=dict)


class AttachmentUpload(BaseModel):
    filename: str
    data_base64: str


class CanvasPayload(BaseModel):
    nodes: list[dict[str, Any]] = Field(default_factory=list)
    edges: list[dict[str, Any]] = Field(default_factory=list)


class SnippetsPayload(BaseModel):
    css: str = ""


class SecurityPolicyPayload(BaseModel):
    ai_policy: str


def create_app(settings: Settings | None = None) -> FastAPI:
    s = settings or Settings()
    bus = EventBus(s.data_dir / "activity.jsonl")
    holder: dict[str, VaultService] = {}
    store = SearchStore(s.data_dir / "index.db", s.embedder, s.model_cache,
                        on_status=lambda st, final: holder["svc"].index_status(st, final) if "svc" in holder else None)
    svc = VaultService(s.vault, bus, store)
    holder["svc"] = svc
    watcher = VaultWatcher(s.vault, svc.external_change) if s.watch else None

    @contextlib.asynccontextmanager
    async def lifespan(app: FastAPI):
        bus.loop = asyncio.get_running_loop()
        svc.load_all()
        store.start(svc.snapshot_for_index, background=s.index_in_background)
        if watcher:
            watcher.start()
        log.info("Second Brain ready: %s (%d notes)", s.vault, len(svc.index.notes))
        yield
        if watcher:
            watcher.stop()

    app = FastAPI(title="Second Brain", version=VERSION, lifespan=lifespan)
    app.state.svc, app.state.bus, app.state.store, app.state.settings = svc, bus, store, s
    allowed_origins = {
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        f"http://localhost:{s.port}",
        f"http://127.0.0.1:{s.port}",
        "http://tauri.localhost",
        "https://tauri.localhost",
        "tauri://localhost",
        "http://testserver",
    }
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(allowed_origins),
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.middleware("http")
    async def _origin_and_csrf_guard(request: Request, call_next):
        # Block cross-site browser requests from foreign origins (e.g. malicious web tab probing 127.0.0.1:8765)
        origin = request.headers.get("origin")
        if origin and origin.rstrip("/") not in allowed_origins:
            return JSONResponse({"detail": f"Origin '{origin}' is not authorized to access Second Brain."}, status_code=403)
        # If BRAIN_REQUIRE_TOKEN=1 is set, require Authorization: Bearer <token> or X-Brain-Token on /api/* (except /api/health)
        if os.environ.get("BRAIN_REQUIRE_TOKEN") == "1" and request.url.path.startswith("/api/") and request.url.path != "/api/health":
            auth = request.headers.get("authorization", "").removeprefix("Bearer ").strip()
            tok = auth or request.headers.get("x-brain-token", "").strip()
            if not hmac.compare_digest(tok, svc.secret_token):
                return JSONResponse({"detail": "Invalid or missing BRAIN_TOKEN."}, status_code=401)
        return await call_next(request)

    @app.exception_handler(NotFound)
    async def _nf(_, e):
        return JSONResponse({"detail": f"note not found: {e}"}, 404)

    @app.exception_handler(Exists)
    async def _ex(_, e):
        return JSONResponse({"detail": f"note already exists: {e}"}, 409)

    @app.exception_handler(Conflict)
    async def _cf(_, e: Conflict):
        return JSONResponse({"detail": "conflict", "current": e.current}, 409)

    @app.exception_handler(Forbidden)
    async def _fb(_, e: Forbidden):
        return JSONResponse({"detail": str(e)}, 403)

    @app.exception_handler(ValueError)
    async def _ve(_, e):
        return JSONResponse({"detail": str(e)}, 400)

    def ctx(request: Request) -> Ctx:
        h = request.headers
        return Ctx.make(Actor.parse(h.get("x-actor")), h.get("x-correlation-id"), h.get("x-session-id"))

    # ---------- meta ----------
    @app.get("/api/health")
    def health():
        st = store.info()
        return {"ok": True, "version": VERSION, "vault": str(s.vault), "notes": len(svc.index.notes),
                "embedder": st.get("embedder"), "embedder_fallback": store.fallback, "llm": s.llm,
                "boot_id": bus.boot_id}

    @app.get("/api/index/status")
    def index_status():
        return store.info()

    @app.post("/api/index/rebuild")
    def index_rebuild():
        for nid, title, body, h in svc.snapshot_for_index():
            store.enqueue_upsert(nid, title, body, h)
        return {"ok": True}

    @app.get("/api/llm/providers")
    def llm_providers():
        return providers_info(s.llm)

    @app.get("/api/desktop/status")
    def desktop_status():
        exe = s.root / "src-tauri" / "target" / "release" / "second-brain-desktop.exe"
        exists = exe.is_file()
        return {
            "available": exists,
            "filename": "Second-Brain-Desktop.exe",
            "size_bytes": exe.stat().st_size if exists else 0,
        }

    @app.get("/api/desktop/download")
    def desktop_download():
        exe = s.root / "src-tauri" / "target" / "release" / "second-brain-desktop.exe"
        if not exe.is_file():
            return JSONResponse({"detail": "Desktop executable not built yet. Run cargo build --release in src-tauri/."}, 404)
        return FileResponse(
            exe,
            media_type="application/octet-stream",
            filename="Second-Brain-Desktop.exe",
        )

    @app.get("/api/security")
    def get_security():
        with svc.lock:
            notes = list(svc.index.notes.values())
            protected = [n.id for n in notes if svc.is_protected(n)]
            private = [n.id for n in notes if svc.is_private(n)]
        return {
            "ai_policy": svc.ai_policy,
            "protected_notes": protected,
            "private_notes": private,
            "token_path": str(svc.token_file),
        }

    @app.put("/api/security")
    def put_security(body: SecurityPolicyPayload, c: Ctx = Depends(ctx)):
        if c.actor.kind == "ai":
            raise Forbidden("AI agents cannot alter vault security policy.")
        pol = svc.set_ai_policy(body.ai_policy)
        return {"ok": True, "ai_policy": pol}

    @app.post("/api/agents/gardener/run")
    async def run_gardener(body: GardenerRequest = Body(default_factory=GardenerRequest)):
        agent = GardenerAgent(get_provider(s.llm), svc)
        return await agent.run_pass_async(
            create_ghosts=body.create_ghosts,
            min_similarity=body.min_similarity,
            max_links=body.max_links,
        )

    @app.post("/api/chat")
    async def chat_vault(body: ChatRequest):
        q = (body.question or "").strip()
        if not q:
            raise ValueError("question required")
        c = Ctx.make(Actor("ai", "oracle"), source="agent")
        hits = store.search(q, "hybrid", max(1, min(12, body.limit)))
        bus.publish(
            "search.performed",
            c,
            {
                "query": q,
                "mode": "hybrid",
                "results": [{"id": h["id"], "title": h["title"], "score": h["score"]} for h in hits[:8]],
            },
        )
        sources: list[dict[str, Any]] = []
        context_blocks: list[str] = []
        for h in hits:
            try:
                full = svc.read(h["id"], c, track=True)
                sources.append({"id": h["id"], "title": h["title"], "score": round(float(h["score"]), 3), "snippet": h["snippet"]})
                context_blocks.append(f"### [[{full['title']}]] (id: `{full['id']}`, score: {h['score']:.2f})\n{full['body'][:1400]}")
            except Exception:
                pass

        provider = get_provider(s.llm)
        used_llm = False
        answer = ""
        if provider.name != "null" and provider.is_configured() and context_blocks:
            try:
                prompt = (
                    f"Question: {q}\n\n"
                    f"Vault Notes Context:\n\n" + "\n\n---\n\n".join(context_blocks) + "\n\n"
                    "Answer the question concisely in Markdown using ONLY the vault notes above, and cite notes inline with `[[Note Title]]` wikilinks."
                )
                comp = await provider.complete(
                    [Message("user", prompt)],
                    system="You are Oracle, the RAG synthesis engine of a Second Brain markdown vault. Always cite notes using [[Note Title]] wikilinks.",
                    max_tokens=700,
                    temperature=0.25,
                )
                if comp.text and comp.text.strip():
                    answer = comp.text.strip()
                    used_llm = True
            except Exception:
                pass

        if not answer:
            # Local Neural RAG Synthesis when no external LLM API key is configured
            if not sources:
                answer = f"No matching notes found in the vault for **\"{q}\"**."
            else:
                lines = [
                    f"**Vault Synthesis** across {len(sources)} note(s) (`{store.info().get('embedder', 'hybrid')}`):",
                    "",
                ]
                for src in sources[:4]:
                    lines.append(f"- **[[{src['title']}]]** (`{int(src['score']*100)}%` match): {src['snippet']}")
                with svc.lock:
                    top_id = sources[0]["id"]
                    nb = svc.index.neighborhood(top_id, 1)
                connected = [n["title"] for n in nb.get("nodes", []) if n["id"] != top_id][:5]
                if connected:
                    lines.append("")
                    lines.append("**Connected Graph Neighborhood:** " + " · ".join(f"[[{t}]]" for t in connected))
                answer = "\n".join(lines)

        related_ids = [src["id"] for src in sources[:5]]
        bus.publish("agent.thought", c, {"text": f"Answered: \"{q}\" citing {len(sources)} note(s).", "related": related_ids})
        return {"ok": True, "question": q, "answer": answer, "sources": sources, "llm": provider.name if used_llm else "local-rag"}

    # ---------- notes ----------
    @app.get("/api/notes")
    def list_notes(folder: str | None = None, tag: str | None = None, c: Ctx = Depends(ctx)):
        return svc.list(folder, tag, for_ai=(c.actor.kind == "ai"))

    @app.post("/api/notes", status_code=201)
    def create_note(body: CreateNote, c: Ctx = Depends(ctx)):
        return svc.create(c, body.title, body.folder, body.body, body.tags, body.aliases, body.frontmatter)

    @app.get("/api/notes/{nid:path}/backlinks")
    def backlinks(nid: str):
        n = svc.require(nid)
        with svc.lock:
            return {"backlinks": svc.index.backlinks(n.id), "unlinked": svc.index.unlinked(n.id)}

    @app.get("/api/notes/{nid:path}/similar")
    def similar(nid: str, limit: int = Query(8, ge=1, le=50)):
        return store.similar(svc.require(nid).id, limit)

    @app.get("/api/notes/{nid:path}/neighborhood")
    def neighborhood(nid: str, depth: int = Query(1, ge=1, le=3)):
        n = svc.require(nid)
        with svc.lock:
            return svc.index.neighborhood(n.id, depth)

    @app.get("/api/notes/{nid:path}/history")
    def note_history(nid: str):
        return svc.list_history(nid)

    @app.post("/api/notes/{nid:path}/revert")
    def note_revert(nid: str, body: RevertRequest, c: Ctx = Depends(ctx)):
        return svc.revert_history(c, nid, body.version_id)

    @app.post("/api/notes/{nid:path}/rename")
    def rename(nid: str, body: Rename, c: Ctx = Depends(ctx)):
        return svc.rename(c, nid, body.new_id)

    @app.post("/api/notes/{nid:path}/links")
    def add_link(nid: str, body: AddLink, c: Ctx = Depends(ctx)):
        return svc.add_link(c, nid, body.target, body.context)

    @app.delete("/api/notes/{nid:path}/links")
    def remove_link(nid: str, body: AddLink = Body(...), c: Ctx = Depends(ctx)):
        return svc.remove_link(c, nid, body.target)

    @app.post("/api/notes/{nid:path}/tags")
    def add_tags(nid: str, body: Tags, c: Ctx = Depends(ctx)):
        return svc.set_tags(c, nid, body.tags, add=True)

    @app.delete("/api/notes/{nid:path}/tags")
    def remove_tags(nid: str, body: Tags = Body(...), c: Ctx = Depends(ctx)):
        return svc.set_tags(c, nid, body.tags, add=False)

    @app.get("/api/notes/{nid:path}")
    def read_note(nid: str, track: bool = True, c: Ctx = Depends(ctx)):
        return svc.read(nid, c, track)

    @app.put("/api/notes/{nid:path}")
    def update_note(nid: str, body: UpdateNote, c: Ctx = Depends(ctx)):
        if body.mode not in ("replace", "append", "prepend", "replace_section", "append_section", "prepend_section"):
            raise ValueError("mode must be replace|append|prepend|replace_section|append_section|prepend_section")
        return svc.update(c, nid, body.body, body.content, body.mode, body.frontmatter, body.base_hash, body.heading)

    @app.delete("/api/notes/{nid:path}")
    def delete_note(nid: str, c: Ctx = Depends(ctx)):
        return {"ok": True, "trash_id": svc.delete(c, nid)}

    # ---------- structure ----------
    @app.get("/api/resolve")
    def resolve(title: str):
        with svc.lock:
            return {"id": svc.index.resolve(title)}

    @app.delete("/api/ghosts/{ghost_title:path}")
    def delete_ghost(ghost_title: str, c: Ctx = Depends(ctx)):
        return svc.delete_ghost(c, ghost_title)

    @app.get("/api/graph")
    def graph():
        with svc.lock:
            return svc.index.graph()

    @app.get("/api/graph/insights")
    def graph_insights():
        with svc.lock:
            return svc.index.insights()

    @app.get("/api/graph/layout")
    def get_graph_layout():
        return svc.get_layout()

    @app.put("/api/graph/layout")
    def put_graph_layout(body: LayoutPayload):
        return {"ok": True, "positions": svc.save_layout(body.positions)}

    @app.get("/api/tags")
    def tags():
        with svc.lock:
            return svc.index.tags()

    @app.get("/api/tree")
    def tree():
        folders = svc.folders()
        with svc.lock:
            return svc.index.tree(folders)

    @app.post("/api/folders")
    def folders(body: Folder):
        svc.create_folder(body.path)
        return {"ok": True}

    @app.get("/api/trash")
    def trash():
        return svc.list_trash()

    @app.post("/api/trash/restore")
    def restore(body: Restore, c: Ctx = Depends(ctx)):
        return svc.restore(c, body.trash_id)

    # ---------- search & activity ----------
    @app.get("/api/search")
    def search(q: str = "", mode: str = "hybrid", limit: int = Query(10, ge=1, le=50), track: bool = True,
               c: Ctx = Depends(ctx)):
        if mode not in ("hybrid", "semantic", "keyword"):
            raise ValueError("mode must be hybrid|semantic|keyword")

        # Parse optional operators: tag:#foo / tag:foo, folder:Bar, author:ai|human
        raw_q = q.strip()
        tag_filters: list[str] = []
        folder_filter: str | None = None
        author_filter: str | None = None

        def _extract_op(m: re.Match) -> str:
            nonlocal folder_filter, author_filter
            key = m.group(1).lower()
            val = m.group(2).strip().strip('"')
            if key == "tag":
                tag_filters.append(val.lstrip("#").lower())
            elif key == "folder":
                folder_filter = val.strip("/").lower()
            elif key == "author" and val.lower() in ("ai", "human"):
                author_filter = val.lower()
            return ""

        import re as _re
        clean_q = _re.sub(r'\b(tag|folder|author):("[^"]+"|\S+)', _extract_op, raw_q, flags=_re.I).strip()

        allowed_ids: set[str] | None = None
        if tag_filters or folder_filter is not None or author_filter is not None:
            with svc.lock:
                all_notes = list(svc.index.notes.values())
            allowed_ids = set()
            for n in all_notes:
                if author_filter and n.author != author_filter:
                    continue
                if folder_filter is not None:
                    nf = (n.folder or "").lower()
                    if nf != folder_filter and not nf.startswith(folder_filter + "/"):
                        continue
                if tag_filters:
                    ntags = [t.lower() for t in n.tags]
                    if not all(any(nt == tf or nt.startswith(tf + "/") for nt in ntags) for tf in tag_filters):
                        continue
                allowed_ids.add(n.id)

        if clean_q:
            hits = store.search(clean_q, mode, limit * 3 if allowed_ids is not None else limit)
            if allowed_ids is not None:
                hits = [h for h in hits if h["id"] in allowed_ids][:limit]
        elif allowed_ids is not None:
            with svc.lock:
                hits = [
                    {
                        "id": nid,
                        "title": svc.index.notes[nid].title,
                        "score": 1.0,
                        "snippet": svc.index.notes[nid].body[:180].replace("\n", " "),
                        "mode": "filter",
                    }
                    for nid in sorted(allowed_ids)
                    if nid in svc.index.notes
                ][:limit]
        else:
            hits = []

        if c.actor.kind == "ai":
            with svc.lock:
                hits = [h for h in hits if not (h["id"] in svc.index.notes and svc.is_private(svc.index.notes[h["id"]]))]

        if track and raw_q:
            bus.publish("search.performed", c, {"query": raw_q, "mode": mode,
                                                "results": [{"id": h["id"], "title": h["title"], "score": h["score"]} for h in hits[:10]]})
        return hits

    @app.get("/api/activity")
    def activity(limit: int = Query(100, ge=1, le=1000), since: int | None = None):
        return bus.recent(limit, since)

    # ---------- local-machine vault git sync (no hardcoded remotes or credentials) ----------
    def _find_git_exe() -> str | None:
        found = shutil.which("git")
        if found:
            return found
        if os.name == "nt":
            candidates = [
                Path(r"C:\Program Files\Git\cmd\git.exe"),
                Path(r"C:\Program Files (x86)\Git\cmd\git.exe"),
                Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "Git" / "cmd" / "git.exe",
            ]
            for cand in candidates:
                if cand.is_file():
                    return str(cand)
        return None

    def _run_vault_git(args: list[str], timeout: int = 35) -> subprocess.CompletedProcess[str]:
        git_exe = _find_git_exe()
        if not git_exe:
            raise ValueError("Git is not installed on this computer.")
        if not (s.vault / ".git").exists():
            raise ValueError("vault/ is not a git repository on this computer. Run 'git init' inside vault/ to enable sync.")
        env = dict(os.environ)
        env["GIT_TERMINAL_PROMPT"] = "0"
        kwargs: dict[str, Any] = {
            "cwd": str(s.vault),
            "env": env,
            "capture_output": True,
            "text": True,
            "timeout": timeout,
        }
        if os.name == "nt" and hasattr(subprocess, "CREATE_NO_WINDOW"):
            kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
        return subprocess.run([git_exe, *args], **kwargs)

    @app.get("/api/vault/git/status")
    def vault_git_status():
        git_exe = _find_git_exe()
        if not git_exe:
            return {"available": False, "is_repo": False, "has_remote": False, "branch": "", "dirty": 0, "reason": "Git not installed"}
        if not (s.vault / ".git").exists():
            return {"available": False, "is_repo": False, "has_remote": False, "branch": "", "dirty": 0, "reason": "No local vault/.git repo"}
        try:
            br = _run_vault_git(["rev-parse", "--abbrev-ref", "HEAD"], timeout=10)
            branch = br.stdout.strip() if br.returncode == 0 else ""
            rem = _run_vault_git(["remote"], timeout=10)
            remotes = [r.strip() for r in rem.stdout.splitlines() if r.strip()] if rem.returncode == 0 else []
            st = _run_vault_git(["status", "--porcelain"], timeout=10)
            dirty_lines = [ln for ln in st.stdout.splitlines() if ln.strip()] if st.returncode == 0 else []
            return {
                "available": len(remotes) > 0,
                "is_repo": True,
                "has_remote": len(remotes) > 0,
                "remote": remotes[0] if remotes else "",
                "branch": branch,
                "dirty": len(dirty_lines),
            }
        except Exception as e:
            return {"available": False, "is_repo": True, "has_remote": False, "branch": "", "dirty": 0, "reason": str(e)}

    @app.post("/api/vault/git/pull")
    def vault_git_pull(c: Ctx = Depends(ctx)):
        if c.actor.kind == "ai":
            raise Forbidden("AI agents cannot trigger vault git pull.")
        st = vault_git_status()
        if not st.get("available"):
            raise ValueError(st.get("reason") or "Local vault git remote is not configured on this computer.")
        res = _run_vault_git(["pull", "--rebase", "--autostash"])
        if res.returncode != 0:
            err_msg = (res.stderr or res.stdout or "git pull failed").strip()
            raise ValueError(err_msg.splitlines()[-1] if err_msg else "git pull failed")
        # Reload any newly pulled or deleted markdown notes into the live index & search store
        with svc.lock:
            existing_ids = set(svc.index.notes.keys())
            disk_ids: set[str] = set()
            for p in s.vault.rglob("*.md"):
                rel = svc._rel(p)
                if not rel.startswith(".") and "/." not in rel:
                    disk_ids.add(rel[:-3])
            for removed in existing_ids - disk_ids:
                svc.index.remove(removed)
                store.enqueue_remove(removed)
            svc.load_all()
            for nid, title, body, h in svc.snapshot_for_index():
                store.enqueue_upsert(nid, title, body, h)
        out_lines = [ln for ln in (res.stdout or "").strip().splitlines() if ln.strip()]
        summary = out_lines[-1] if out_lines else "Already up to date."
        return {"ok": True, "summary": summary, "branch": st.get("branch", "")}

    @app.post("/api/vault/git/push")
    def vault_git_push(c: Ctx = Depends(ctx)):
        if c.actor.kind == "ai":
            raise Forbidden("AI agents cannot trigger vault git push.")
        st = vault_git_status()
        if not st.get("available"):
            raise ValueError(st.get("reason") or "Local vault git remote is not configured on this computer.")
        # Never accidentally push secret.token or sqlite index if vault/.gitignore is missing
        gi = s.vault / ".gitignore"
        if not gi.exists():
            gi.write_text(".brain/secret.token\n.brain/index.db*\n.brain/tauri-backend.log\n.trash/\n", encoding="utf-8")
        add_res = _run_vault_git(["add", "-A"])
        if add_res.returncode != 0:
            raise ValueError((add_res.stderr or "git add failed").strip())
        porcelain = _run_vault_git(["status", "--porcelain"])
        committed = False
        if porcelain.stdout.strip():
            stamp = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
            cm = _run_vault_git(["commit", "-m", f"vault sync: {stamp}"])
            if cm.returncode != 0:
                raise ValueError((cm.stderr or cm.stdout or "git commit failed").strip().splitlines()[-1])
            committed = True
        push_res = _run_vault_git(["push"])
        if push_res.returncode != 0:
            err_msg = (push_res.stderr or push_res.stdout or "git push failed").strip()
            raise ValueError(err_msg.splitlines()[-1] if err_msg else "git push failed")
        summary = "Committed & pushed vault changes" if committed else "Vault pushed (everything up to date)"
        return {"ok": True, "committed": committed, "summary": summary, "branch": st.get("branch", "")}

    # ---------- attachments (images / PDFs stored in vault/attachments/) ----------
    _ALLOWED_ATTACH_EXT = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".pdf", ".mp3", ".wav", ".mp4"}

    @app.post("/api/attachments")
    def upload_attachment(body: AttachmentUpload, c: Ctx = Depends(ctx)):
        if c.actor.kind == "ai":
            raise Forbidden("AI agents cannot upload binary attachments.")
        raw_name = Path(body.filename or "paste.png").name
        stem = re.sub(r"[^A-Za-z0-9._-]+", "-", Path(raw_name).stem).strip("-.") or "attachment"
        ext = Path(raw_name).suffix.lower() or ".png"
        if ext not in _ALLOWED_ATTACH_EXT:
            raise ValueError(f"Unsupported attachment type: {ext}")
        b64 = body.data_base64
        if "," in b64:
            b64 = b64.split(",", 1)[1]
        data = base64.b64decode(b64)
        if len(data) > 25 * 1024 * 1024:
            raise ValueError("Attachment exceeds 25 MB limit.")
        attach_dir = s.vault / "attachments"
        attach_dir.mkdir(parents=True, exist_ok=True)
        stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
        fname = f"{stem}-{stamp}{ext}" if (attach_dir / f"{stem}{ext}").exists() else f"{stem}{ext}"
        target = (attach_dir / fname).resolve()
        if attach_dir.resolve() not in target.parents:
            raise ValueError("Invalid attachment path.")
        target.write_bytes(data)
        return {
            "ok": True,
            "filename": fname,
            "path": f"attachments/{fname}",
            "url": f"/api/attachments/{fname}",
            "size": len(data),
        }

    @app.get("/api/attachments/{filename:path}")
    def get_attachment(filename: str):
        attach_dir = (s.vault / "attachments").resolve()
        clean = filename.removeprefix("attachments/").lstrip("/")
        target = (attach_dir / clean).resolve()
        if attach_dir not in target.parents or not target.is_file():
            return JSONResponse({"detail": "attachment not found"}, 404)
        if target.suffix.lower() not in _ALLOWED_ATTACH_EXT:
            return JSONResponse({"detail": "forbidden attachment type"}, 403)
        media_type, _ = mimetypes.guess_type(str(target))
        headers = {"X-Content-Type-Options": "nosniff"}
        if target.suffix.lower() in (".svg", ".pdf"):
            headers["Content-Security-Policy"] = "sandbox"
        return FileResponse(target, media_type=media_type or "application/octet-stream", headers=headers)

    # ---------- spatial JSON Canvas whiteboard (vault/.brain/canvas.json) ----------
    @app.get("/api/canvas")
    def get_canvas():
        import json as _json
        p = s.vault / ".brain" / "canvas.json"
        if p.exists():
            try:
                data = _json.loads(p.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    return {"nodes": data.get("nodes", []), "edges": data.get("edges", [])}
            except (OSError, ValueError):
                pass
        return {"nodes": [], "edges": []}

    @app.put("/api/canvas")
    def save_canvas(body: CanvasPayload, c: Ctx = Depends(ctx)):
        if c.actor.kind == "ai":
            svc._check_ai_write(c, None, is_append=False, action="save_canvas")
        import json as _json
        p = s.vault / ".brain" / "canvas.json"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(_json.dumps({"nodes": body.nodes, "edges": body.edges}, indent=2), encoding="utf-8")
        return {"ok": True, "nodes": len(body.nodes), "edges": len(body.edges)}

    # ---------- custom CSS snippets (vault/.brain/snippets.css) ----------
    @app.get("/api/snippets")
    def get_snippets():
        p = s.vault / ".brain" / "snippets.css"
        if p.exists():
            try:
                return {"css": p.read_text(encoding="utf-8")}
            except OSError:
                pass
        return {"css": ""}

    @app.put("/api/snippets")
    def save_snippets(body: SnippetsPayload, c: Ctx = Depends(ctx)):
        if c.actor.kind == "ai":
            raise Forbidden("AI agents cannot edit custom CSS snippets.")
        p = s.vault / ".brain" / "snippets.css"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(body.css[:100_000], encoding="utf-8")
        return {"ok": True, "bytes": len(body.css)}

    # ---------- built-in Streamable HTTP MCP endpoint (/mcp) — zero extra Python processes ----------
    _MCP_TOOLS = [
        {"name": "search_notes", "description": "Hybrid semantic + keyword search across the Second Brain vault", "inputSchema": {"type": "object", "properties": {"query": {"type": "string"}, "limit": {"type": "integer", "default": 8}}, "required": ["query"]}},
        {"name": "read_note", "description": "Read a note by ID or title", "inputSchema": {"type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"]}},
        {"name": "list_notes", "description": "List all non-private notes in the vault", "inputSchema": {"type": "object", "properties": {}}},
        {"name": "create_note", "description": "Create a new note in the vault", "inputSchema": {"type": "object", "properties": {"title": {"type": "string"}, "folder": {"type": "string", "default": ""}, "body": {"type": "string", "default": ""}, "tags": {"type": "array", "items": {"type": "string"}}}, "required": ["title"]}},
        {"name": "update_note", "description": "Update or append to an existing note", "inputSchema": {"type": "object", "properties": {"id": {"type": "string"}, "body": {"type": "string"}, "mode": {"type": "string", "default": "append"}, "heading": {"type": "string"}}, "required": ["id", "body"]}},
        {"name": "link_notes", "description": "Link one note to another with a [[wikilink]]", "inputSchema": {"type": "object", "properties": {"source_id": {"type": "string"}, "target": {"type": "string"}}, "required": ["source_id", "target"]}},
        {"name": "log_thought", "description": "Publish an AI thought pulse to the live graph", "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}, "related": {"type": "array", "items": {"type": "string"}}}, "required": ["text"]}},
    ]

    @app.post("/mcp")
    async def mcp_streamable_http(request: Request):
        payload = await request.json()
        req_id = payload.get("id")
        method = payload.get("method", "")
        params = payload.get("params") or {}
        agent_name = request.headers.get("x-agent-name", "mcp-http").strip() or "mcp-http"
        c = Ctx.make(Actor("ai", agent_name), source="mcp")

        if method == "initialize":
            return {"jsonrpc": "2.0", "id": req_id, "result": {"protocolVersion": "2025-03-26", "capabilities": {"tools": {}}, "serverInfo": {"name": "second-brain-http", "version": VERSION}}}
        if method == "notifications/initialized":
            return JSONResponse({}, status_code=202)
        if method == "tools/list":
            return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": _MCP_TOOLS}}
        if method == "tools/call":
            tname = params.get("name", "")
            args = params.get("arguments") or {}
            try:
                if tname == "search_notes":
                    res = store.search(str(args.get("query", "")), "hybrid", int(args.get("limit", 8)))
                    with svc.lock:
                        res = [h for h in res if not (h["id"] in svc.index.notes and svc.is_private(svc.index.notes[h["id"]]))]
                elif tname == "read_note":
                    n = svc.require(str(args.get("id", "")))
                    if svc.is_private(n):
                        raise Forbidden("Note is marked private.")
                    res = svc.full(n, for_ai=True)
                elif tname == "list_notes":
                    with svc.lock:
                        res = [n.summary() for n in svc.index.notes.values() if not svc.is_private(n)]
                elif tname == "create_note":
                    res = svc.create(c, str(args.get("title", "")), str(args.get("folder", "")), str(args.get("body", "")), list(args.get("tags") or []))
                elif tname == "update_note":
                    res = svc.update(c, str(args.get("id", "")), body=str(args.get("body", "")), mode=str(args.get("mode", "append")), heading=args.get("heading"))
                elif tname == "link_notes":
                    res = svc.add_link(c, str(args.get("source_id", "")), str(args.get("target", "")))
                elif tname == "log_thought":
                    bus.publish("agent.thought", c, {"text": str(args.get("text", ""))[:4000], "related": list(args.get("related") or [])[:20]})
                    res = {"ok": True}
                else:
                    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Unknown tool: {tname}"}}
                import json as _json
                return {"jsonrpc": "2.0", "id": req_id, "result": {"content": [{"type": "text", "text": _json.dumps(res, ensure_ascii=False)}]}}
            except Exception as e:
                return {"jsonrpc": "2.0", "id": req_id, "result": {"isError": True, "content": [{"type": "text", "text": str(e)}]}}
        return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Unsupported method: {method}"}}

    @app.post("/api/telemetry")
    def telemetry(body: Telemetry, c: Ctx = Depends(ctx)):
        if body.type not in ("agent.thought", "agent.session"):
            raise ValueError("only agent.thought / agent.session accepted")
        p = dict(body.payload)
        if body.type == "agent.thought":
            p = {"text": str(p.get("text", ""))[:4000], "related": [str(x) for x in p.get("related", [])][:20]}
        else:
            p = {"state": p.get("state", "start"), "agent": p.get("agent", c.actor.name)}
        bus.publish(body.type, c, p)
        return {"ok": True}

    # ---------- websocket ----------
    @app.websocket("/ws")
    async def ws(sock: WebSocket, since: int | None = None):
        origin = sock.headers.get("origin")
        if origin and origin.rstrip("/") not in allowed_origins:
            await sock.close(code=4403)
            return
        if os.environ.get("BRAIN_REQUIRE_TOKEN") == "1":
            tok = (
                sock.query_params.get("token", "").strip()
                or sock.headers.get("authorization", "").removeprefix("Bearer ").strip()
                or sock.headers.get("x-brain-token", "").strip()
            )
            if not hmac.compare_digest(tok, svc.secret_token):
                await sock.close(code=4401)
                return
        await sock.accept()
        q = bus.subscribe()
        try:
            st = store.info()
            await sock.send_json({"v": 1, "seq": bus.seq, "ts": "", "type": "hello",
                                  "actor": {"kind": "system", "name": "brain"}, "source": "system", "cid": "",
                                  "session": None,
                                  "payload": {"server_version": VERSION, "boot_id": bus.boot_id, "seq": bus.seq,
                                              "index": {"state": st.get("state"), "embedder": st.get("embedder")},
                                              "recent": bus.recent(50)}})
            last = since if since is not None else bus.seq
            if since is not None:
                for ev in bus.recent(0, since):
                    await sock.send_json(ev)
                    last = ev["seq"]

            async def pump():
                while True:
                    ev = await q.get()
                    if ev["seq"] > last or ev["type"] == "index.status":
                        await sock.send_json(ev)

            async def recv():
                while True:
                    msg = await sock.receive_json()
                    if isinstance(msg, dict) and msg.get("type") == "ping":
                        await sock.send_json({"type": "pong"})

            tasks = [asyncio.create_task(pump()), asyncio.create_task(recv())]
            done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for t in pending:
                t.cancel()
            for t in done:
                t.exception()  # retrieve so asyncio doesn't log "never retrieved"
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            bus.unsubscribe(q)

    # ---------- static SPA ----------
    dist: Path = s.frontend_dist

    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str):
        if path.startswith("api/"):
            return JSONResponse({"detail": "not found"}, 404)
        if dist.exists():
            f = (dist / path).resolve()
            if path and f.is_file() and dist.resolve() in f.parents:
                return FileResponse(f)
            return FileResponse(dist / "index.html")
        return HTMLResponse("<body style='background:#07080d;color:#9ad;font-family:sans-serif;padding:3em'>"
                            "<h2>Second Brain backend is running</h2><p>Frontend not built yet: run "
                            "<code>npm install &amp;&amp; npm run build</code> in <code>frontend/</code>.</p>"
                            "<p>API: <a style='color:#a78bfa' href='/docs'>/docs</a></p></body>")

    return app
