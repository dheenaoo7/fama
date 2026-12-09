def test_crud_roundtrip(client):
    r = client.post("/api/transcripts", json={"text": "Kal meeting hai, मैं ten baje aaunga"})
    assert r.status_code == 201
    t = r.json()
    assert t["language"] == "mixed"
    assert t["title"].startswith("Kal meeting hai")
    assert t["source"] == "manual"

    r = client.get(f"/api/transcripts/{t['id']}")
    assert r.status_code == 200 and r.json()["text"] == t["text"]

    r = client.patch(f"/api/transcripts/{t['id']}", json={"title": "Renamed", "text": "Only English now"})
    assert r.status_code == 200
    assert r.json()["title"] == "Renamed" and r.json()["language"] == "en"

    r = client.get(f"/api/transcripts/{t['id']}/export.txt")
    assert r.status_code == 200 and "Only English now" in r.text
    assert "attachment" in r.headers["content-disposition"]

    assert client.delete(f"/api/transcripts/{t['id']}").status_code == 204
    assert client.get(f"/api/transcripts/{t['id']}").status_code == 404
    assert client.delete(f"/api/transcripts/{t['id']}").status_code == 404


def test_list_search_filter_and_paging(client):
    for text in ["hello world", "नमस्ते दुनिया", "hello again", "third english note"]:
        client.post("/api/transcripts", json={"text": text})

    page = client.get("/api/transcripts", params={"limit": 2}).json()
    assert page["total"] == 4 and len(page["items"]) == 2
    assert page["items"][0]["text"] == "third english note"  # newest first

    assert client.get("/api/transcripts", params={"q": "hello"}).json()["total"] == 2
    hi = client.get("/api/transcripts", params={"language": "hi"}).json()
    assert [i["text"] for i in hi["items"]] == ["नमस्ते दुनिया"]


def test_validation(client):
    assert client.post("/api/transcripts", json={"text": ""}).status_code == 422
    assert client.patch("/api/transcripts/999", json={"title": "x"}).status_code == 404
    assert client.get("/api/transcripts", params={"limit": 1000}).status_code == 422
