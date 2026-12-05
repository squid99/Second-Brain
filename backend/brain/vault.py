"""Pure note parsing / serialisation helpers (no I/O state). See CONTRACT §3."""
from __future__ import annotations

import datetime as dt
import hashlib
import re
from dataclasses import dataclass, field
from typing import Any

import yaml

FM_RE = re.compile(r"\A---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|\Z)", re.S)
LINK_RE = re.compile(r"!?\[\[([^\[\]|#^]+)(#[^\[\]|]*)?(\|[^\[\]]*)?\]\]")
TAG_RE = re.compile(r"(?<![\w/#&])#([A-Za-z][\w\-/]*)")
CODE_RE = re.compile(r"```.*?(?:```|\Z)|~~~.*?(?:~~~|\Z)|`[^`\n]*`", re.S)
FM_ORDER = ["title", "created", "updated", "author", "agent", "last_editor", "tags", "aliases", "ai_links"]
BAD_FILENAME = re.compile(r'[\\/:*?"<>|#^\[\]]')
BAD_SEGMENT = re.compile(r'[:*?"<>|\[\]#^]')


def now_iso() -> str:
    return dt.datetime.now().astimezone().replace(microsecond=0).isoformat()


def ts_iso(ts: float) -> str:
    return dt.datetime.fromtimestamp(ts).astimezone().replace(microsecond=0).isoformat()


def content_hash(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:16]


def _plain(v: Any) -> Any:
    if isinstance(v, (dt.datetime, dt.date)):
        if isinstance(v, dt.datetime) and v.tzinfo is None:
            v = v.astimezone()
        return v.isoformat()
    if isinstance(v, dict):
        return {str(k): _plain(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_plain(x) for x in v]
    return v


def split_frontmatter(text: str) -> tuple[dict, str]:
    m = FM_RE.match(text)
    if not m:
        return {}, text
    try:
        fm = yaml.safe_load(m.group(1)) or {}
    except yaml.YAMLError:
        return {}, text
    if not isinstance(fm, dict):
        return {}, text
    return _plain(fm), text[m.end():]


def dump_frontmatter(fm: dict) -> str:
    keys = [k for k in FM_ORDER if k in fm] + [k for k in fm if k not in FM_ORDER]
    lines = []
    for k in keys:
        v = fm[k]
        if v is None:
            continue
        if k in ("created", "updated") and isinstance(v, str):
            lines.append(f"{k}: {v}")
        elif isinstance(v, list) and all(not isinstance(x, (dict, list)) for x in v):
            lines.append(f"{k}: " + yaml.safe_dump(v, default_flow_style=True, allow_unicode=True, width=10_000).strip())
        else:
            lines.append(yaml.safe_dump({k: v}, sort_keys=False, allow_unicode=True,
                                        default_flow_style=False, width=10_000).rstrip())
    return "---\n" + "\n".join(lines) + "\n---\n"


def compose(fm: dict, body: str) -> str:
    return dump_frontmatter(fm) + body


def mask_code(body: str) -> str:
    """Replace code spans/blocks with spaces (offsets preserved)."""
    return CODE_RE.sub(lambda m: re.sub(r"[^\n]", " ", m.group(0)), body)


_MEDIA_EXTS = (".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".pdf", ".mp3", ".wav", ".mp4")


def extract_links(body: str) -> list[str]:
    seen, out = set(), []
    for m in LINK_RE.finditer(mask_code(body)):
        t = m.group(1).strip()
        if not t:
            continue
        # Skip embedded media files (![[image.png]], ![[doc.pdf]]) so they don't spawn ghost nodes
        if m.group(0).startswith("!") and t.lower().endswith(_MEDIA_EXTS):
            continue
        if t.lower() not in seen:
            seen.add(t.lower())
            out.append(t)
    return out


def extract_inline_tags(body: str) -> list[str]:
    masked = LINK_RE.sub(lambda m: " " * len(m.group(0)), mask_code(body))
    return [t.lower().rstrip("/") for t in TAG_RE.findall(masked)]


def as_list(v: Any) -> list[str]:
    if v is None:
        return []
    if isinstance(v, str):
        return [s.strip() for s in v.split(",") if s.strip()]
    if isinstance(v, (list, tuple)):
        return [str(x).strip() for x in v if x is not None and str(x).strip()]
    return [str(v)]


def norm_tag(t: str) -> str:
    return t.strip().lstrip("#").lower().rstrip("/")


def sanitize_filename(title: str) -> str:
    s = re.sub(r"\s+", " ", BAD_FILENAME.sub("", title)).strip(" .")
    return s or "Untitled"


def validate_id(note_id: str) -> str:
    nid = (note_id or "").replace("\\", "/").strip()
    if nid.lower().endswith(".md"):
        nid = nid[:-3]
    if not nid or nid.startswith("/") or re.match(r"^[A-Za-z]:", nid):
        raise ValueError(f"invalid note id: {note_id!r}")
    for seg in nid.split("/"):
        if not seg.strip() or seg in ("..", ".") or seg.startswith(".") or BAD_SEGMENT.search(seg) or seg != seg.strip():
            raise ValueError(f"invalid note id: {note_id!r}")
    return nid


def validate_folder(folder: str) -> str:
    f = (folder or "").replace("\\", "/").strip().strip("/")
    return validate_id(f) if f else ""


def ignored_rel(rel: str) -> bool:
    parts = rel.replace("\\", "/").split("/")
    return any(p.startswith(".") for p in parts) or not rel.lower().endswith(".md")


@dataclass
class ParsedNote:
    id: str
    content: str
    fm: dict
    body: str
    hash: str
    title: str
    tags: list[str]
    aliases: list[str]
    links: list[str]          # targets as written (deduped, case-insensitive)
    ai_links: set[str]        # lower-cased
    author: str
    last_editor: str
    agent: str | None
    created: str
    updated: str
    word_count: int
    extra: dict = field(default_factory=dict)

    @property
    def path(self) -> str:
        return self.id + ".md"

    @property
    def folder(self) -> str:
        return self.id.rsplit("/", 1)[0] if "/" in self.id else ""

    @property
    def stem(self) -> str:
        return self.id.rsplit("/", 1)[-1]

    def link_by(self, target: str) -> str:
        return "ai" if target.lower() in self.ai_links else "human"

    def summary(self) -> dict:
        return {"id": self.id, "title": self.title, "path": self.path, "folder": self.folder,
                "tags": self.tags, "aliases": self.aliases, "author": self.author,
                "last_editor": self.last_editor, "agent": self.agent, "created": self.created,
                "updated": self.updated, "word_count": self.word_count, "hash": self.hash}


def parse_note(note_id: str, content: str, ctime: float | None = None, mtime: float | None = None) -> ParsedNote:
    fm, body = split_frontmatter(content)
    stem = note_id.rsplit("/", 1)[-1]
    tags: list[str] = []
    for t in [norm_tag(x) for x in as_list(fm.get("tags"))] + extract_inline_tags(body):
        if t and t not in tags:
            tags.append(t)
    who = lambda v: "ai" if str(v).lower() == "ai" else "human"  # noqa: E731
    now = now_iso()
    return ParsedNote(
        id=note_id, content=content, fm=fm, body=body, hash=content_hash(content),
        title=str(fm.get("title") or stem), tags=tags, aliases=as_list(fm.get("aliases")),
        links=extract_links(body), ai_links={a.lower() for a in as_list(fm.get("ai_links"))},
        author=who(fm.get("author", "human")), last_editor=who(fm.get("last_editor", fm.get("author", "human"))),
        agent=(str(fm["agent"]) if fm.get("agent") else None),
        created=str(fm.get("created") or (ts_iso(ctime) if ctime else now)),
        updated=str(fm.get("updated") or (ts_iso(mtime) if mtime else now)),
        word_count=len(body.split()),
    )


def snippet_around(text: str, start: int, end: int, width: int = 160) -> str:
    pad = max(0, (width - (end - start)) // 2)
    a, b = max(0, start - pad), min(len(text), end + pad)
    s = re.sub(r"\s+", " ", text[a:b]).strip()
    return ("…" if a > 0 else "") + s + ("…" if b < len(text) else "")
