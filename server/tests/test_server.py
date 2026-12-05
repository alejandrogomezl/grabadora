import importlib
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ORIGIN = "https://alejandrogl.es"


@pytest.fixture
def server(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.setenv("ALLOWED_ORIGINS", ORIGIN)
    sys.path.insert(0, str(Path(__file__).parent.parent))
    import server as mod
    mod = importlib.reload(mod)
    mod.set_user("Ana@Ejemplo.com", "secreto123")
    mod.set_user("otro@ejemplo.com", "secreto456")
    return mod, TestClient(mod.app)


def login(client, email="ana@ejemplo.com", password="secreto123"):
    r = client.post("/api/login", json={"email": email, "password": password})
    assert r.status_code == 200, r.text
    return {"Authorization": f"Bearer {r.json()['token']}"}


def test_login_y_sesion(server):
    _, client = server
    assert client.get("/api/recordings").status_code == 401
    assert client.post("/api/login", json={"email": "ana@ejemplo.com", "password": "mal"}).status_code == 401
    h = login(client, email="  ANA@ejemplo.com ")
    assert client.get("/api/me", headers=h).json() == {"email": "ana@ejemplo.com"}
    assert client.post("/api/logout", headers=h).status_code == 200
    assert client.get("/api/me", headers=h).status_code == 401


def test_limite_de_intentos(server):
    _, client = server
    for _ in range(5):
        client.post("/api/login", json={"email": "ana@ejemplo.com", "password": "mal"})
    r = client.post("/api/login", json={"email": "ana@ejemplo.com", "password": "secreto123"})
    assert r.status_code == 429


def test_cambiar_contrasena_cierra_sesiones(server):
    mod, client = server
    h = login(client)
    mod.set_user("ana@ejemplo.com", "nueva-clave-1")
    assert client.get("/api/me", headers=h).status_code == 401
    login(client, password="nueva-clave-1")


def test_grabaciones_por_usuario(server):
    _, client = server
    h = login(client)
    rid = "dev+1:R000001"
    meta = {"title": "Reunión", "epoch": 1765000000, "duration": 12.5, "summary": {"summary": "x"}, "ignorado": 1}
    assert client.put(f"/api/recordings/{rid}/audio", headers=h, content=b"x").status_code == 409
    assert client.put(f"/api/recordings/{rid}", headers=h, json=meta).status_code == 200
    audio = b"OggS" + bytes(range(256)) * 10
    assert client.put(f"/api/recordings/{rid}/audio", headers=h, content=audio).json()["size"] == len(audio)

    rows = client.get("/api/recordings", headers=h).json()
    assert rows[0]["id"] == rid and rows[0]["hasAudio"] and rows[0]["hasSummary"]
    full = client.get(f"/api/recordings/{rid}", headers=h).json()
    assert full["title"] == "Reunión" and "ignorado" not in full
    assert client.get(f"/api/recordings/{rid}/audio", headers=h).content == audio

    # Otro usuario no ve nada
    h2 = login(client, "otro@ejemplo.com", "secreto456")
    assert client.get("/api/recordings", headers=h2).json() == []
    assert client.get(f"/api/recordings/{rid}", headers=h2).status_code == 404

    assert client.delete(f"/api/recordings/{rid}", headers=h).status_code == 200
    assert client.get("/api/recordings", headers=h).json() == []


def test_cors(server):
    _, client = server
    r = client.options("/api/login", headers={"Origin": ORIGIN, "Access-Control-Request-Method": "POST",
                                               "Access-Control-Request-Headers": "content-type"})
    assert r.headers["access-control-allow-origin"] == ORIGIN
    r = client.options("/api/login", headers={"Origin": "https://malo.com", "Access-Control-Request-Method": "POST"})
    assert "access-control-allow-origin" not in r.headers


def test_usuario_no_valido(server):
    mod, _ = server
    with pytest.raises(ValueError):
        mod.set_user("sin-arroba", "secreto123")
    with pytest.raises(ValueError):
        mod.set_user("a@b.com", "corta")


def test_sirve_la_app(server):
    _, client = server
    r = client.get("/")
    assert r.status_code == 200 and "<title>Grabadora</title>" in r.text
    assert r.headers["cache-control"] == "no-cache"
    assert client.get("/app.js").status_code == 200
    assert client.get("/tests/codecs.test.mjs").status_code == 404
    assert client.get("/api/health").json() == {"ok": True}
    assert client.get("/api/recordings").status_code == 401


def test_proxy_ia(server, monkeypatch):
    mod, client = server
    h = login(client)
    assert client.post("/api/ai/chat/completions", json={}).status_code == 401
    assert client.post("/api/ai/chat/completions", headers=h, json={}).status_code == 503
    assert client.get("/api/config").json() == {"ai": False}

    monkeypatch.setattr(mod, "AI_API_KEY", "clave-secreta")
    seen = {}

    async def fake_request(self, method, url, content=None, headers=None):
        seen.update(method=method, url=url, headers=headers, content=content)
        return mod.httpx.Response(200, json={"ok": "groq"})

    monkeypatch.setattr(mod.httpx.AsyncClient, "request", fake_request)
    r = client.post("/api/ai/chat/completions", headers=h, json={"model": "m"})
    assert r.json() == {"ok": "groq"}
    assert seen["url"].endswith("/chat/completions")
    assert seen["headers"]["Authorization"] == "Bearer clave-secreta"   # nunca la del usuario
    assert b'"model"' in seen["content"]
    assert client.post("/api/ai/otra/cosa", headers=h).status_code == 404
    assert client.get("/api/config").json() == {"ai": True}
