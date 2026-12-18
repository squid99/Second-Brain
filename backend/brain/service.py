"""VaultService — the single mutation path (CONTRACT §6). Writes files atomically, keeps the link index and
search store in sync, and emits semantic events followed by graph.delta."""
from __future__ import annotations

import json
import os
import re
import shutil
import threading
import time
from pathlib import Path
from urllib.parse import quote, unquote

from .events import SYSTEM, Ctx, EventBus
from .linkindex import LinkIndex
from .search.store import SearchStore
from .vault import (LINK_RE, ParsedNote, as_list, compose, extract_links, ignored_rel, norm_tag, now_iso,
                    parse_note, sanitize_filename, split_frontmatter, validate_folder, validate_id)


class NotFound(Exception):
    pass


class Exists(Exception):
    pass


class Conflict(Exception):
    def __init__(self, current: dict) -> None:
        super().__init__("conflict")
        self.current = current


class Forbidden(Exception):
    pass


_PRIVATE_BLOCK_RE = re.compile(r"<!--\s*private\s*-->[\s\S]*?<!--\s*/private\s*-->", re.IGNORECASE)
MAX_BODY_CHARS = 2_000_000


class VaultService:
    def __init__(self, vault: Path, bus: EventBus, store: SearchStore) -> None:
        self.vault, self.bus, self.store = vault, bus, store
        self.trash = vault / ".trash"
        self.history_dir = vault / ".brain" / "history"
        self.layout_file = vault / ".brain" / "layout.json"
        self.security_file = vault / ".brain" / "security.json"
        self.token_file = vault / ".brain" / "secret.token"
        self.index = LinkIndex()
        self.lock = threading.RLock()
        self._self_writes: dict[str, tuple[int, int]] = {}
        self.ai_policy: str = self._load_policy()
        self.secret_token: str = self._ensure_token()

    def _load_policy(self) -> str:
        if self.security_file.exists():
            try:
                d = json.loads(self.security_file.read_text(encoding="utf-8"))
                p = d.get("ai_policy", "full")
                if p in ("full", "append_only", "read_only"):
                    return p
            except (OSError, json.JSONDecodeError):
                pass
        return "full"

    def set_ai_policy(self, policy: str) -> str:
        if policy not in ("full", "append_only", "read_only"):
            raise ValueError("policy must be full|append_only|read_only")
        self.ai_policy = policy
        try:
            self.security_file.parent.mkdir(parents=True, exist_ok=True)
            self.security_file.write_text(json.dumps({"ai_policy": policy}), encoding="utf-8")
        except OSError:
            pass
        return self.ai_policy

    def _ensure_token(self) -> str:
        import secrets
        env_tok = os.environ.get("BRAIN_TOKEN", "").strip()
        if env_tok:
            return env_tok
        try:
            if self.token_file.exists():
                t = self.token_file.read_text(encoding="utf-8").strip()
                if len(t) >= 16:
                    return t
            t = secrets.token_hex(24)
            self.token_file.parent.mkdir(parents=True, exist_ok=True)
            self.token_file.write_text(t, encoding="utf-8")
            return t
        except OSError:
            return secrets.token_hex(24)

    @staticmethod
    def is_private(n: ParsedNote) -> bool:
        return bool(n.fm.get("private") is True or str(n.fm.get("private", "")).lower() == "true")

    @staticmethod
    def is_protected(n: ParsedNote) -> bool:
        return bool(n.fm.get("protected") is True or str(n.fm.get("protected", "")).lower() == "true")

    def _check_ai_write(self, ctx: Ctx, target_note: ParsedNote | None = None, *, is_append: bool = False, action: str = "modify") -> None:
        if ctx.actor.kind != "ai":
            return
        if self.ai_policy == "read_only":
            raise Forbidden(f"Vault AI Sandbox is set to 'read_only'; AI agent '{ctx.actor.name}' cannot {action} notes.")
        if self.ai_policy == "append_only" and not is_append:
            raise Forbidden(f"Vault AI Sandbox is set to 'append_only'; AI agent '{ctx.actor.name}' can only append or link notes (blocked: {action}).")
        if target_note is not None:
            if self.is_private(target_note):
                raise Forbidden(f"Note '{target_note.title}' is marked private and hidden from AI agents.")
            if self.is_protected(target_note) and not is_append:
                raise Forbidden(f"Note '{target_note.title}' is locked (protected: true); AI agent '{ctx.actor.name}' cannot overwrite, rename, or delete it.")

    # ---------- loading ----------
    def _rel(self, p: Path) -> str:
        return p.relative_to(self.vault).as_posix()

    def _file(self, note_id: str) -> Path:
        return self.vault / (note_id + ".md")

    def _read_file(self, note_id: str) -> ParsedNote | None:
        p = self._file(note_id)
        try:
            raw = p.read_bytes().decode("utf-8", errors="replace").replace("\r\n", "\n")
            st = p.stat()
        except OSError:
            return None
        return parse_note(note_id, raw, st.st_ctime, st.st_mtime)

    def load_all(self) -> None:
        with self.lock:
            for p in self.vault.rglob("*.md"):
                rel = self._rel(p)
                if ignored_rel(rel):
                    continue
                n = self._read_file(rel[:-3])
                if n:
                    self.index.upsert(n)

    def snapshot_for_index(self) -> list[tuple[str, str, str, str]]:
        with self.lock:
            return [
                (n.id, n.title, "" if self.is_private(n) else _PRIVATE_BLOCK_RE.sub("", n.body), n.hash)
                for n in self.index.notes.values()
            ]

    def folders(self) -> list[str]:
        out = []
        for root, dirs, _ in os.walk(self.vault):
            dirs[:] = [d for d in dirs if not d.startswith(".")]
            for d in dirs:
                out.append(self._rel(Path(root) / d))
        return out

    # ---------- views ----------
    def require(self, note_id: str) -> ParsedNote:
        try:
            nid = validate_id(note_id)
        except ValueError:
            raise NotFound(note_id)
        with self.lock:
            n = self.index.get(nid) or self.index.get(self.index.resolve(nid) or "")
            if not n:
                raise NotFound(note_id)
            return n

    def full(self, n: ParsedNote, for_ai: bool = False) -> dict:
        d = n.summary()
        d["protected"] = self.is_protected(n)
        d["private"] = self.is_private(n)
        body = _PRIVATE_BLOCK_RE.sub("_[redacted private section]_", n.body) if for_ai else n.body
        d.update(content=n.content if not for_ai else compose(n.fm, body), body=body, frontmatter=n.fm,
                 links=self.index.out_links(n), backlinks=self.index.backlinks(n.id))
        return d

    def read(self, note_id: str, ctx: Ctx, track: bool = True) -> dict:
        with self.lock:
            n = self.require(note_id)
            if ctx.actor.kind == "ai" and self.is_private(n):
                raise Forbidden(f"Note '{n.title}' is private and cannot be read by AI agents.")
            out = self.full(n, for_ai=(ctx.actor.kind == "ai"))
        if track:
            self.bus.publish("note.read", ctx, {"id": n.id, "title": n.title})
        return out

    def list(self, folder: str | None = None, tag: str | None = None, for_ai: bool = False) -> list[dict]:
        with self.lock:
            notes = list(self.index.notes.values())
        if for_ai:
            notes = [n for n in notes if not self.is_private(n)]
        if folder:
            f = folder.strip("/")
            notes = [n for n in notes if n.folder == f or n.folder.startswith(f + "/")]
        if tag:
            t = norm_tag(tag)
            notes = [n for n in notes if any(x == t or x.startswith(t + "/") for x in n.tags)]
        out = []
        for n in notes:
            s = n.summary()
            s["protected"] = self.is_protected(n)
            s["private"] = self.is_private(n)
            out.append(s)
        return sorted(out, key=lambda s: s["id"].lower())

    # ---------- write core ----------
    def _write(self, note_id: str, content: str) -> ParsedNote:
        p = self._file(note_id)
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_name(f".{p.name}.{os.getpid()}.tmp")
        tmp.write_text(content, encoding="utf-8", newline="\n")
        for i in range(5):
            try:
                os.replace(tmp, p)
                break
            except PermissionError:  # Windows: file briefly locked by a reader/AV
                time.sleep(0.05 * (i + 1))
        else:
            os.replace(tmp, p)
        st = p.stat()
        self._self_writes[note_id] = (st.st_mtime_ns, st.st_size)
        return parse_note(note_id, content, st.st_ctime, st.st_mtime)

    @staticmethod
    def _stamp(fm: dict, body: str, ctx: Ctx, old: ParsedNote | None, create: bool) -> dict:
        fm = dict(fm)
        now = now_iso()
        kind = "ai" if ctx.actor.kind == "ai" else "human"
        if create:
            fm.setdefault("created", now)
            fm["author"] = kind
        elif old is not None:
            fm.setdefault("created", old.created)
            fm.setdefault("author", old.author)
        fm["updated"] = now
        fm["last_editor"] = kind
        if kind == "ai":
            fm["agent"] = ctx.actor.name
        # ai_links attribution
        new_targets = extract_links(body)
        new_lower = {t.lower() for t in new_targets}
        old_lower = {t.lower() for t in old.links} if old else set()
        ai = [a for a in as_list(fm.get("ai_links")) if a.lower() in new_lower]
        if kind == "ai":
            have = {a.lower() for a in ai}
            ai += [t for t in new_targets if t.lower() not in old_lower and t.lower() not in have]
        if ai:
            fm["ai_links"] = ai
        else:
            fm.pop("ai_links", None)
        if "tags" in fm:
            fm["tags"] = list(dict.fromkeys(norm_tag(t) for t in as_list(fm["tags"]) if norm_tag(t)))
        return fm

    def _commit(self, ctx: Ctx, changes: list[tuple[ParsedNote | None, ParsedNote | None]],
                extra_events: list[tuple[str, dict]] | None = None, primary_event: str | None = None) -> None:
        """Apply index changes for already-written files, then emit events + graph.delta.
        changes: list of (old, new). new None = deleted."""
        before = self.index.graph_state()
        old_out = {o.id: {l["target_id"]: l for l in self.index.out_links(o)} for o, _ in changes if o}
        for old, new in changes:
            if old and new and old.hash != new.hash:
                self._record_history(old, ctx)
            if old and (new is None or new.id != old.id):
                self.index.remove(old.id)
                self.store.enqueue_remove(old.id)
            if new:
                self.index.upsert(new)
                idx_body = "" if self.is_private(new) else _PRIVATE_BLOCK_RE.sub("", new.body)
                self.store.enqueue_upsert(new.id, new.title, idx_body, new.hash)
        after = self.index.graph_state()
        titles = {i: n["title"] for i, n in {**before[0], **after[0]}.items()}
        events: list[tuple[str, dict]] = list(extra_events or [])
        link_events: list[tuple[str, dict]] = []
        for old, new in changes:
            if new is None:
                if primary_event != "skip":
                    events.append(("note.deleted", {"id": old.id, "title": old.title, "trash_id": getattr(old, "_trash_id", None)}))
                continue
            prev = old_out.get(old.id, {}) if old else {}
            cur = {l["target_id"]: l for l in self.index.out_links(new)}
            added = [t for t in cur if t not in prev]
            removed = [t for t in prev if t not in cur]
            if old is None:
                events.append(("note.created", {"id": new.id, "title": new.title, "note": new.summary()}))
            else:
                old_tags, new_tags = set(old.tags), set(new.tags)
                events.append(("note.updated", {"id": new.id, "title": new.title, "note": new.summary(),
                                                "added_links": added, "removed_links": removed,
                                                "added_tags": sorted(new_tags - old_tags),
                                                "removed_tags": sorted(old_tags - new_tags)}))
            for t in added:
                link_events.append(("link.created", {"source": new.id, "target": t, "source_title": new.title,
                                                     "target_title": titles.get(t, t.removeprefix("ghost:")),
                                                     "by": cur[t]["by"]}))
            for t in removed:
                link_events.append(("link.removed", {"source": new.id, "target": t, "source_title": new.title,
                                                     "target_title": titles.get(t, t.removeprefix("ghost:"))}))
        for typ, payload in events + link_events:
            self.bus.publish(typ, ctx, payload)
        delta = LinkIndex.delta(before, after)
        if any(delta.values()):
            self.bus.publish("graph.delta", ctx, delta)

    # ---------- public mutations ----------
    def create(self, ctx: Ctx, title: str, folder: str = "", body: str = "", tags=None, aliases=None,
               frontmatter: dict | None = None) -> dict:
        self._check_ai_write(ctx, None, is_append=True, action="create")
        if len(body or "") > MAX_BODY_CHARS:
            raise ValueError("note body exceeds maximum allowed size (2 MB)")
        title = (title or "").strip()
        if not title:
            raise ValueError("title required")
        folder = validate_folder(folder)
        nid = validate_id((folder + "/" if folder else "") + sanitize_filename(title))
        with self.lock:
            if nid in self.index.notes or self._file(nid).exists():
                raise Exists(nid)
            fm = dict(frontmatter or {})
            if title != nid.rsplit("/", 1)[-1]:
                fm["title"] = title
            if tags:
                fm["tags"] = as_list(fm.get("tags")) + list(tags)
            if aliases:
                fm["aliases"] = list(dict.fromkeys(as_list(fm.get("aliases")) + list(aliases)))
            fm = self._stamp(fm, body, ctx, None, create=True)
            new = self._write(nid, compose(fm, body))
            self._commit(ctx, [(None, new)])
            return self.full(new)

    def update(self, ctx: Ctx, note_id: str, body: str | None = None, content: str | None = None,
               mode: str = "replace", frontmatter: dict | None = None, base_hash: str | None = None,
               heading: str | None = None) -> dict:
        if len(body or "") > MAX_BODY_CHARS or len(content or "") > MAX_BODY_CHARS:
            raise ValueError("note content exceeds maximum allowed size (2 MB)")
        with self.lock:
            old = self.require(note_id)
            is_append = content is None and mode in ("append", "prepend", "append_section", "prepend_section")
            self._check_ai_write(ctx, old, is_append=is_append, action=f"update ({mode})")
            if base_hash and base_hash != old.hash:
                raise Conflict(self.full(old))
            if content is not None:
                fm, new_body = split_frontmatter(content.replace("\r\n", "\n"))
            else:
                fm, new_body = dict(old.fm), old.body
                if body is not None:
                    if heading and heading.strip():
                        new_body = self._patch_section(new_body, heading.strip(), body, mode)
                    elif mode == "append":
                        new_body = new_body.rstrip("\n") + ("\n\n" if new_body.strip() else "") + body.strip("\n") + "\n"
                    elif mode == "prepend":
                        new_body = body.strip("\n") + "\n\n" + new_body.lstrip("\n")
                    else:
                        new_body = body
            if frontmatter:
                if ctx.actor.kind == "ai":
                    for sec_key in ("protected", "private"):
                        if sec_key in frontmatter:
                            raise Forbidden(f"AI agent '{ctx.actor.name}' cannot modify '{sec_key}' protection flag.")
                fm.update(frontmatter)
            fm = self._stamp(fm, new_body, ctx, old, create=False)
            new = self._write(old.id, compose(fm, new_body))
            self._commit(ctx, [(old, new)])
            return self.full(new)

    @staticmethod
    def _patch_section(doc_body: str, heading: str, patch_body: str, mode: str) -> str:
        """Surgical heading-aware section edit. Matches heading with or without leading '#'s (case-insensitive).
        If the heading is not found, appends a new `## <heading>` section at the end of the note."""
        clean_target = heading.lstrip("#").strip()
        explicit_hashes = len(heading) - len(heading.lstrip("#"))
        lines = doc_body.splitlines()
        start_idx: int | None = None
        level = explicit_hashes if explicit_hashes > 0 else 2
        in_fence = False
        for i, line in enumerate(lines):
            if line.strip().startswith("```"):
                in_fence = not in_fence
                continue
            if in_fence:
                continue
            m = re.match(r"^(#{1,6})\s+(.*?)\s*$", line)
            if m and m.group(2).strip().lower() == clean_target.lower():
                if explicit_hashes == 0 or len(m.group(1)) == explicit_hashes:
                    start_idx = i
                    level = len(m.group(1))
                    break

        patch_clean = patch_body.strip("\n")
        if start_idx is None:
            hdr_prefix = "#" * max(1, min(6, level))
            base = doc_body.rstrip("\n")
            return (base + "\n\n" if base.strip() else "") + f"{hdr_prefix} {clean_target}\n{patch_clean}\n"

        end_idx = len(lines)
        in_fence = False
        for j in range(start_idx + 1, len(lines)):
            if lines[j].strip().startswith("```"):
                in_fence = not in_fence
                continue
            if in_fence:
                continue
            m = re.match(r"^(#{1,6})\s+", lines[j])
            if m and len(m.group(1)) <= level:
                end_idx = j
                break

        before = lines[: start_idx + 1]
        section_lines = lines[start_idx + 1 : end_idx]
        after = lines[end_idx:]
        existing_sec = "\n".join(section_lines).strip("\n")

        if mode in ("append", "append_section"):
            merged = (existing_sec + "\n" + patch_clean).strip("\n") if existing_sec.strip() else patch_clean
        elif mode in ("prepend", "prepend_section"):
            merged = (patch_clean + "\n" + existing_sec).strip("\n") if existing_sec.strip() else patch_clean
        else:
            merged = patch_clean

        out_parts = ["\n".join(before), merged]
        if after:
            out_parts.append("\n".join(after).lstrip("\n"))
        return "\n\n".join(p for p in out_parts if p).rstrip("\n") + "\n"

    def delete(self, ctx: Ctx, note_id: str) -> str:
        with self.lock:
            old = self.require(note_id)
            self._check_ai_write(ctx, old, is_append=False, action="delete")
            self.trash.mkdir(exist_ok=True)
            trash_id = f"{time.strftime('%Y%m%d-%H%M%S')}__{quote(old.id, safe='')}"
            shutil.move(str(self._file(old.id)), str(self.trash / (trash_id + ".md")))
            old._trash_id = trash_id  # type: ignore[attr-defined]
            self._commit(ctx, [(old, None)])
            return trash_id

    def list_trash(self) -> list[dict]:
        out = []
        for p in sorted(self.trash.glob("*.md"), reverse=True) if self.trash.exists() else []:
            ts, _, orig = p.stem.partition("__")
            out.append({"trash_id": p.stem, "original_id": unquote(orig),
                        "deleted": time.strftime("%Y-%m-%dT%H:%M:%S", time.strptime(ts, "%Y%m%d-%H%M%S")) if ts else ""})
        return out

    def restore(self, ctx: Ctx, trash_id: str) -> dict:
        with self.lock:
            self._check_ai_write(ctx, None, is_append=False, action="restore")
            src = self.trash / (Path(trash_id).name + ".md")
            if not src.exists():
                raise NotFound(trash_id)
            nid = validate_id(unquote(src.stem.partition("__")[2]))
            if self._file(nid).exists():
                raise Exists(nid)
            self._file(nid).parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(src), str(self._file(nid)))
            new = self._read_file(nid)
            self._commit(ctx, [(None, new)])
            return self.full(new)

    def rename(self, ctx: Ctx, note_id: str, new_id: str) -> dict:
        with self.lock:
            old = self.require(note_id)
            self._check_ai_write(ctx, old, is_append=False, action="rename")
            nid = validate_id(new_id)
            if nid == old.id:
                return self.full(old)
            if nid in self.index.notes or self._file(nid).exists():
                raise Exists(nid)
            new_stem = nid.rsplit("/", 1)[-1]
            referrers = [n for n in self.index.notes.values()
                         if n.id != old.id and any(self.index.resolve(t) == old.id for t in n.links)]
            self._file(nid).parent.mkdir(parents=True, exist_ok=True)
            os.replace(self._file(old.id), self._file(nid))
            fm = dict(old.fm)
            if "title" in fm:
                fm["title"] = new_stem
            fm = self._stamp(fm, old.body, ctx, old, create=False)
            renamed = self._write(nid, compose(fm, old.body))
            changes: list[tuple[ParsedNote | None, ParsedNote | None]] = [(old, renamed)]
            resolve = self.index.resolve

            def fix(m: re.Match) -> str:
                if resolve(m.group(1)) != old.id:
                    return m.group(0)
                bang = "!" if m.group(0).startswith("!") else ""
                return f"{bang}[[{new_stem}{m.group(2) or ''}{m.group(3) or ''}]]"

            for r in referrers:
                body = LINK_RE.sub(fix, r.body)
                rfm = dict(r.fm)
                old_targets = {t.lower() for t in r.links if resolve(t) == old.id}
                ai = as_list(rfm.get("ai_links"))
                if any(a.lower() in old_targets for a in ai):
                    rfm["ai_links"] = [new_stem if a.lower() in old_targets else a for a in ai]
                rfm = self._stamp(rfm, body, ctx, r, create=False)
                changes.append((r, self._write(r.id, compose(rfm, body))))
            self._commit(ctx, changes, extra_events=[("note.renamed", {"old_id": old.id, "new_id": nid, "title": renamed.title})])
            return self.full(renamed)

    def add_link(self, ctx: Ctx, note_id: str, target: str, context: str | None = None) -> dict:
        target = target.strip()
        if not target:
            raise ValueError("target required")
        with self.lock:
            n = self.require(note_id)
            self._check_ai_write(ctx, n, is_append=True, action="add_link")
            tid = self.index.target_id(target)
            if any(l["target_id"] == tid for l in self.index.out_links(n)) or tid == n.id:
                return self.full(n)
            body = n.body.rstrip("\n")
            if context and context.strip():
                ctxt = context.strip()
                if f"[[{target}" not in ctxt:
                    ctxt += f" [[{target}]]"
                body += "\n\n" + ctxt + "\n"
            else:
                m = re.search(r"(?m)^## Related\s*$", body)
                if m:
                    nxt = re.search(r"(?m)^#{1,2} ", body[m.end():])
                    end = m.end() + nxt.start() if nxt else len(body)
                    section = body[m.end():end].rstrip("\n")
                    body = body[:m.end()] + section + f"\n- [[{target}]]\n" + body[end:].lstrip("\n")
                    body = body.rstrip("\n") + "\n"
                else:
                    body += f"\n\n## Related\n- [[{target}]]\n"
            fm = self._stamp(dict(n.fm), body, ctx, n, create=False)
            new = self._write(n.id, compose(fm, body))
            self._commit(ctx, [(n, new)])
            return self.full(new)

    def remove_link(self, ctx: Ctx, note_id: str, target: str) -> dict:
        target = target.strip()
        if target.lower().startswith("ghost:"):
            target = target[6:].strip()
        if not target:
            raise ValueError("target required")
        with self.lock:
            n = self.require(note_id)
            self._check_ai_write(ctx, n, is_append=False, action="remove_link")
            tid = self.index.target_id(target)

            def matches(raw_target: str) -> bool:
                rt = raw_target.strip()
                return rt.lower() == target.lower() or self.index.target_id(rt) == tid

            # First strip dedicated "- [[target]]" bullet lines so we don't leave empty bullets
            lines = n.body.splitlines()
            cleaned_lines: list[str] = []
            for line in lines:
                m_bullet = re.match(r"^\s*[-*]\s*!?\[\[([^\[\]|#^]+)(?:#[^\[\]|]*)?(?:\|[^\[\]]*)?\]\]\s*$", line)
                if m_bullet and matches(m_bullet.group(1)):
                    continue
                cleaned_lines.append(line)
            body = "\n".join(cleaned_lines)

            # Replace any remaining inline [[target|alias]] occurrences with their plain text label
            def strip_inline(m: re.Match) -> str:
                raw_t = m.group(1).strip()
                if not matches(raw_t):
                    return m.group(0)
                alias = (m.group(3) or "").lstrip("|").strip()
                return alias or raw_t

            body = LINK_RE.sub(strip_inline, body)
            if not body.endswith("\n"):
                body += "\n"
            fm_raw = dict(n.fm)
            ai_links = as_list(fm_raw.get("ai_links"))
            if ai_links:
                cleaned_ai = [a for a in ai_links if not matches(a)]
                if cleaned_ai:
                    fm_raw["ai_links"] = cleaned_ai
                else:
                    fm_raw.pop("ai_links", None)
            fm = self._stamp(fm_raw, body, ctx, n, create=False)
            new = self._write(n.id, compose(fm, body))
            self._commit(ctx, [(n, new)])
            return self.full(new)

    def delete_ghost(self, ctx: Ctx, ghost_title: str) -> dict:
        target = ghost_title.strip()
        if target.lower().startswith("ghost:"):
            target = target[6:].strip()
        if not target:
            raise ValueError("ghost title required")
        with self.lock:
            tid = self.index.target_id(target)
            referrers = [
                n for n in list(self.index.notes.values())
                if any(
                    t.strip().lower() == target.lower() or self.index.target_id(t) == tid
                    for t in n.links
                )
            ]
            updated_ids: list[str] = []
            for ref in referrers:
                self.remove_link(ctx, ref.id, target)
                updated_ids.append(ref.id)
            return {"ok": True, "ghost": target, "updated_notes": updated_ids, "count": len(updated_ids)}

    def set_tags(self, ctx: Ctx, note_id: str, tags: list[str], add: bool) -> dict:
        with self.lock:
            n = self.require(note_id)
            self._check_ai_write(ctx, n, is_append=add, action="set_tags")
            cur = [norm_tag(t) for t in as_list(n.fm.get("tags"))]
            req = [norm_tag(t) for t in tags if norm_tag(t)]
            new_tags = list(dict.fromkeys(cur + req)) if add else [t for t in cur if t not in req]
            fm = dict(n.fm)
            fm["tags"] = new_tags
            fm = self._stamp(fm, n.body, ctx, n, create=False)
            new = self._write(n.id, compose(fm, n.body))
            added = [t for t in req if t not in cur] if add else []
            self._commit(ctx, [(n, new)], extra_events=[("tag.added", {"id": n.id, "title": n.title, "tags": added})] if added else None)
            return self.full(new)

    def create_folder(self, path: str) -> None:
        (self.vault / validate_folder(path)).mkdir(parents=True, exist_ok=True)

    # ---------- version history & saved layout ----------
    def _hist_folder(self, note_id: str) -> Path:
        return self.history_dir / quote(note_id, safe="")

    def _record_history(self, old: ParsedNote, ctx: Ctx) -> None:
        try:
            folder = self._hist_folder(old.id)
            folder.mkdir(parents=True, exist_ok=True)
            vid = f"{int(time.time() * 1000)}__{old.hash[:8]}"
            snap = {
                "version_id": vid,
                "note_id": old.id,
                "title": old.title,
                "hash": old.hash,
                "ts": now_iso(),
                "actor": ctx.actor.as_dict(),
                "word_count": old.word_count,
                "content": old.content,
            }
            (folder / f"{vid}.json").write_text(json.dumps(snap, ensure_ascii=False), encoding="utf-8")
            files = sorted(folder.glob("*.json"))
            for stale in files[:-25]:
                stale.unlink(missing_ok=True)
        except OSError:
            pass

    def list_history(self, note_id: str) -> list[dict]:
        n = self.require(note_id)
        folder = self._hist_folder(n.id)
        if not folder.exists():
            return []
        out = []
        for p in sorted(folder.glob("*.json"), reverse=True):
            try:
                d = json.loads(p.read_text(encoding="utf-8"))
                out.append(
                    {
                        "version_id": d["version_id"],
                        "hash": d["hash"],
                        "ts": d["ts"],
                        "actor": d.get("actor"),
                        "word_count": d.get("word_count", 0),
                        "content": d.get("content", ""),
                    }
                )
            except (OSError, json.JSONDecodeError, KeyError):
                continue
        return out

    def revert_history(self, ctx: Ctx, note_id: str, version_id: str) -> dict:
        with self.lock:
            n = self.require(note_id)
            p = self._hist_folder(n.id) / f"{Path(version_id).name}.json"
            if not p.exists():
                raise NotFound(version_id)
            d = json.loads(p.read_text(encoding="utf-8"))
            return self.update(ctx, n.id, content=d["content"])

    def get_layout(self) -> dict[str, dict]:
        if not self.layout_file.exists():
            return {}
        try:
            data = json.loads(self.layout_file.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, json.JSONDecodeError):
            return {}

    def save_layout(self, positions: dict[str, dict]) -> dict:
        cur = self.get_layout()
        for k, v in (positions or {}).items():
            if v is None:
                cur.pop(k, None)
            elif isinstance(v, dict) and "x" in v and "y" in v:
                entry: dict = {"x": round(float(v["x"]), 2), "y": round(float(v["y"]), 2)}
                if v.get("pinned"):
                    entry["pinned"] = True
                cur[k] = entry
        try:
            self.layout_file.parent.mkdir(parents=True, exist_ok=True)
            self.layout_file.write_text(json.dumps(cur, ensure_ascii=False), encoding="utf-8")
        except OSError:
            pass
        return cur

    # ---------- external (watcher) ----------
    def external_change(self, rel: str) -> None:
        if ignored_rel(rel):
            return
        nid = rel[:-3]
        try:
            validate_id(nid)
        except ValueError:
            return
        # Fast-path skip for our own recent writes before taking self.lock or reading the file
        sig = self._self_writes.get(nid)
        if sig is not None:
            try:
                st = self._file(nid).stat()
                if (st.st_mtime_ns, st.st_size) == sig:
                    return
            except OSError:
                pass
        with self.lock:
            old = self.index.get(nid)
            exists = self._file(nid).exists()
            if not exists:
                if old:
                    self._commit(Ctx.make(self._fs_actor(old), source="fs"), [(old, None)])
                return
            new = self._read_file(nid)
            if new is None or (old and old.hash == new.hash):
                return  # our own write, or no real change
            self._commit(Ctx.make(self._fs_actor(new), source="fs"), [(old, new)])

    @staticmethod
    def _fs_actor(n: ParsedNote):
        from .events import Actor
        if n.last_editor == "ai":
            return Actor("ai", n.agent or "ai")
        return Actor("human", "external")

    def index_status(self, status: dict, final: bool) -> None:
        if final or status.get("done", 0) % 50 == 0:
            self.bus.publish("index.status", Ctx.make(SYSTEM, source="system"),
                             {k: status.get(k) for k in ("state", "done", "total", "embedder", "message") if k in status},
                             persist=final)
