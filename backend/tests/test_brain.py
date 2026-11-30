import time

import pytest
from fastapi.testclient import TestClient

from brain.api import create_app
from brain.config import Settings
from brain.vault import parse_note, validate_id

AI = {"X-Actor": "ai:claude", "X-Correlation-Id": "c1"}


@pytest.fixture()
def client(tmp_path):
    s = Settings(root=tmp_path, vault=tmp_path / "vault", embedder="tfidf", watch=False, index_in_background=False)
    with TestClient(create_app(s)) as c:
        yield c


def test_parse_rules():
    n = parse_note("A", "---\ntags: [X/y]\n---\nSee [[B]] and ![[C|alias]] and [[B#h]].\n```\n[[Fake]] #nottag\n```\n`[[F2]]` #real")
    assert n.links == ["B", "C"]
    assert n.tags == ["x/y", "real"]


def test_path_traversal_rejected(client):
    for bad in ["../x", "/abs", "C:/x", ".brain/x", "a/../b"]:
        with pytest.raises(ValueError):
            validate_id(bad)
    assert client.post("/api/notes", json={"title": "ok", "folder": "../up"}).status_code == 400


def test_create_link_ghost_and_attribution(client):
    r = client.post("/api/notes", json={"title": "Alpha", "body": "Hello [[Beta]]"}, headers=AI)
    assert r.status_code == 201
    a = r.json()
    assert a["author"] == "ai" and a["frontmatter"]["ai_links"] == ["Beta"]
    assert a["links"] == [{"target": "Beta", "target_id": "ghost:Beta", "by": "ai"}]
    g = client.get("/api/graph").json()
    assert any(n["id"] == "ghost:Beta" and n["ghost"] for n in g["nodes"])
    client.post("/api/notes", json={"title": "Beta", "body": "Human note mentions Alpha."})
    g = client.get("/api/graph").json()
    assert not any(n["id"] == "ghost:Beta" for n in g["nodes"])
    assert {"source": "Alpha", "target": "Beta", "by": "ai"} in g["links"]
    # human adds link → human edge
    client.put("/api/notes/Beta", json={"body": "back to [[Alpha]]"})
    assert {"source": "Beta", "target": "Alpha", "by": "human"} in client.get("/api/graph").json()["links"]
    bl = client.get("/api/notes/Alpha/backlinks").json()
    assert [b["id"] for b in bl["backlinks"]] == ["Beta"]


def test_unlinked_mentions(client):
    client.post("/api/notes", json={"title": "Vector Search", "body": "x"})
    client.post("/api/notes", json={"title": "Other", "body": "we use vector search here"})
    assert [u["id"] for u in client.get("/api/notes/Vector Search/backlinks").json()["unlinked"]] == ["Other"]


def test_conflict(client):
    n = client.post("/api/notes", json={"title": "C", "body": "v1"}).json()
    client.put("/api/notes/C", json={"body": "v2"}, headers=AI)
    r = client.put("/api/notes/C", json={"body": "v3", "base_hash": n["hash"]})
    assert r.status_code == 409 and r.json()["current"]["body"] == "v2"


def test_trash_and_restore(client):
    client.post("/api/notes", json={"title": "Gone", "folder": "F"})
    tid = client.delete("/api/notes/F/Gone").json()["trash_id"]
    assert client.get("/api/notes/F/Gone").status_code == 404
    assert client.get("/api/trash").json()[0]["original_id"] == "F/Gone"
    assert client.post("/api/trash/restore", json={"trash_id": tid}).json()["id"] == "F/Gone"


def test_rename_rewrites_links(client):
    client.post("/api/notes", json={"title": "Old"})
    client.post("/api/notes", json={"title": "Ref", "body": "see [[Old#h|label]]"}, headers=AI)
    client.post("/api/notes/Old/rename", json={"new_id": "Dir/New"})
    ref = client.get("/api/notes/Ref").json()
    assert "[[New#h|label]]" in ref["body"] and ref["links"][0]["target_id"] == "Dir/New"
    assert ref["frontmatter"]["ai_links"] == ["New"] and ref["links"][0]["by"] == "ai"


def test_link_and_tags_endpoints(client):
    client.post("/api/notes", json={"title": "S"})
    n = client.post("/api/notes/S/links", json={"target": "T"}, headers=AI).json()
    assert "## Related\n- [[T]]" in n["body"] and n["links"][0]["by"] == "ai"
    n = client.post("/api/notes/S/links", json={"target": "U"}, headers=AI).json()
    assert "- [[T]]\n- [[U]]" in n["body"]
    n = client.post("/api/notes/S/tags", json={"tags": ["#Concept/Search"]}).json()
    assert "concept/search" in n["tags"]
    assert {"tag": "concept", "count": 1} in client.get("/api/tags").json()


def test_search(client):
    client.post("/api/notes", json={"title": "Embeddings", "body": "dense vectors for semantic similarity"})
    client.post("/api/notes", json={"title": "Cooking", "body": "pasta recipe with tomato"})
    hits = client.get("/api/search", params={"q": "semantic vectors"}).json()
    assert hits and hits[0]["id"] == "Embeddings"


def test_ws_events_order_and_replay(client):
    with client.websocket_connect("/ws") as ws:
        hello = ws.receive_json()
        assert hello["type"] == "hello" and hello["payload"]["boot_id"]
        client.post("/api/notes", json={"title": "N1", "body": "to [[N2]]"}, headers=AI)
        types = [ws.receive_json()["type"] for _ in range(3)]
        assert types == ["note.created", "link.created", "graph.delta"]
        seq = hello["seq"]
    with client.websocket_connect(f"/ws?since={seq}") as ws:
        ws.receive_json()
        ev = ws.receive_json()
        assert ev["type"] == "note.created" and ev["cid"] == "c1" and ev["source"] == "mcp"


def test_external_change_detected(tmp_path):
    s = Settings(root=tmp_path, vault=tmp_path / "vault", embedder="tfidf", index_in_background=False)
    with TestClient(create_app(s)) as c:
        with c.websocket_connect("/ws") as ws:
            ws.receive_json()
            (tmp_path / "vault" / "Ext.md").write_text("hi [[Alpha]]", encoding="utf-8")
            t0 = time.time()
            ev = ws.receive_json()
            assert ev["type"] == "note.created" and ev["source"] == "fs" and time.time() - t0 < 1.5


def test_patch_section_unlink_gardener_and_chat(client):
    client.post(
        "/api/notes",
        json={
            "title": "Arch",
            "body": "# Arch\n\nIntro paragraph.\n\n## Roadmap\n- Step 1\n\n## Notes\nKeep me.",
        },
    )
    # 1. Surgical section append
    r = client.put(
        "/api/notes/Arch",
        json={"heading": "## Roadmap", "body": "- Step 2 with [[Future Idea]]", "mode": "append"},
        headers=AI,
    )
    assert r.status_code == 200
    body = r.json()["body"]
    assert "- Step 1\n- Step 2 with [[Future Idea]]" in body
    assert "## Notes\nKeep me." in body

    # 2. Surgical section replace
    r2 = client.put(
        "/api/notes/Arch",
        json={"heading": "Roadmap", "body": "- Replaced step with [[Future Idea]]", "mode": "replace"},
        headers=AI,
    )
    assert "- Step 1" not in r2.json()["body"]
    assert "- Replaced step with [[Future Idea]]" in r2.json()["body"]

    # 3. Gardener ghost synthesis
    g_res = client.post("/api/agents/gardener/run", json={"create_ghosts": True}).json()
    assert g_res["ok"] and "Concepts/Future Idea" in g_res["created_stubs"]
    synth = client.get("/api/notes/Concepts/Future Idea").json()
    assert "Context Across the Vault" in synth["body"] and "[[Arch]]" in synth["body"]

    # 4. Ask Vault RAG chat
    chat_res = client.post("/api/chat", json={"question": "What is in the Arch roadmap?"}).json()
    assert chat_res["ok"] and "[[Arch]]" in chat_res["answer"]

    # 5. Unlink endpoint
    u_res = client.request("DELETE", "/api/notes/Arch/links", json={"target": "Future Idea"}).json()
    assert not any(l["target"] == "Future Idea" for l in u_res["links"])

    # 6. Version History & Revert
    hist = client.get("/api/notes/Arch/history").json()
    assert len(hist) >= 2
    reverted = client.post("/api/notes/Arch/revert", json={"version_id": hist[-1]["version_id"]}).json()
    assert "- Step 1" in reverted["body"]

    # 7. Saved Graph Layout persistence
    client.put("/api/graph/layout", json={"positions": {"Arch": {"x": 42.5, "y": -18.0, "pinned": True}}})
    layout = client.get("/api/graph/layout").json()
    assert layout["Arch"]["x"] == 42.5 and layout["Arch"]["pinned"] is True

    # 8. Graph Centrality / Structural Insights (PageRank & Bridges)
    ins = client.get("/api/graph/insights").json()
    assert ins["pagerank"] and ins["clusters"] >= 1

    # 9. Search query operators (author:ai, folder:Concepts)
    op_hits = client.get("/api/search", params={"q": "author:ai folder:Concepts"}).json()
    assert any(h["id"] == "Concepts/Future Idea" for h in op_hits)

    # 10. Security Hardening: Protected notes, Private notes, Inline redaction, AI Sandbox Policy, & Origin guard
    # 10a. Foreign browser Origin blocked with 403
    bad_orig = client.get("/api/notes", headers={"Origin": "https://evil.example.com"})
    assert bad_orig.status_code == 403

    # 10b. Protected note blocks AI overwrite & delete, but allows AI append
    client.put("/api/notes/Arch", json={"frontmatter": {"protected": True}})
    assert client.put("/api/notes/Arch", json={"body": "wipe", "mode": "replace"}, headers=AI).status_code == 403
    assert client.delete("/api/notes/Arch", headers=AI).status_code == 403
    assert client.put("/api/notes/Arch", json={"body": "safe append", "mode": "append"}, headers=AI).status_code == 200

    # 10c. Private note & inline <!-- private --> block redaction for AI reads
    client.post("/api/notes", json={"title": "Secret", "body": "Public line\n<!-- private -->My API Key 123<!-- /private -->"})
    ai_read = client.get("/api/notes/Secret", headers=AI).json()
    assert "My API Key 123" not in ai_read["body"] and "[redacted private section]" in ai_read["body"]
    client.put("/api/notes/Secret", json={"frontmatter": {"private": True}})
    assert client.get("/api/notes/Secret", headers=AI).status_code == 403
    assert not any(n["id"] == "Secret" for n in client.get("/api/notes", headers=AI).json())

    # 10d. Global AI Sandbox Policy (read_only blocks all AI writes)
    client.put("/api/security", json={"ai_policy": "read_only"})
    assert client.post("/api/notes", json={"title": "Blocked"}, headers=AI).status_code == 403
    client.put("/api/security", json={"ai_policy": "full"})
