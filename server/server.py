"""Archivo de grabaciones para la app Grabadora.

La app del móvil sube aquí el audio (Ogg Opus) y los resultados (transcripción,
resumen, título) de cada grabación, y puede recuperarlos desde otro dispositivo.

Almacenamiento:  $DATA_DIR/users.json, $DATA_DIR/sessions.json y
                 $DATA_DIR/u/<usuario>/<grabación>/{meta.json,audio.ogg}
App web:         la PWA de app/ se sirve en / (misma dirección que la API)
IA:              /api/ai/* reenvía a una API compatible con OpenAI (Groq por defecto) con la
                 clave del servidor (AI_API_KEY), para que los móviles no necesiten claves.
Autenticación:   POST /api/login con correo y contraseña -> token de sesión;
                 después  Authorization: Bearer <token>

Gestión de usuarios (dentro del servidor):
    python server.py add-user correo@ejemplo.com      # pide la contraseña
    python server.py passwd correo@ejemplo.com
"""

import getpass
import hashlib
import json
import os
import re
import secrets
import shutil
import sys
import threading
import time
from collections import defaultdict, deque
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
import httpx
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

DATA = Path(os.environ.get("DATA_DIR", "data"))
APP_DIR = Path(os.environ.get("APP_DIR", Path(__file__).resolve().parent.parent / "app"))
ORIGINS = [o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "https://alejandrogl.es").split(",") if o.strip()]
AI_BASE_URL = os.environ.get("AI_BASE_URL", "https://api.groq.com/openai/v1").rstrip("/")
AI_API_KEY = os.environ.get("AI_API_KEY", "")
AI_PATHS = {"audio/transcriptions", "chat/completions", "models"}
MAX_AI_BYTES = 25 * 1024 * 1024
SESSION_DAYS = 180
MAX_AUDIO_BYTES = 200 * 1024 * 1024
LOGIN_ATTEMPTS_PER_MIN = 5
META_FIELDS = {"id", "title", "titleEdited", "epoch", "duration", "status", "error", "transcript", "summary",
               "updatedAt", "source"}

DATA.mkdir(parents=True, exist_ok=True)
app = FastAPI(title="Grabadora")
app.add_middleware(CORSMiddleware, allow_origins=ORIGINS, allow_methods=["*"], allow_headers=["*"], max_age=3600)


@app.middleware("http")
async def no_cache_app(request: Request, call_next):
    # La app se actualiza con cada despliegue: que el navegador revalide siempre
    response = await call_next(request)
    if not request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-cache"
    return response
lock = threading.Lock()


# --------------------------------------------------------------------- usuarios y sesiones

def load(name: str) -> dict:
    p = DATA / name
    return json.loads(p.read_text()) if p.exists() else {}


def save(name: str, data: dict):
    tmp = DATA / f"{name}.tmp"
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1))
    os.chmod(tmp, 0o600)
    tmp.replace(DATA / name)


def hash_password(password: str, salt: bytes | None = None) -> str:
    salt = salt or secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1, dklen=32)
    return f"scrypt${salt.hex()}${digest.hex()}"


def check_password(password: str, stored: str) -> bool:
    _, salt, _ = stored.split("$")
    return secrets.compare_digest(hash_password(password, bytes.fromhex(salt)), stored)


def set_user(email: str, password: str):
    email = email.strip().lower()
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise ValueError("correo no válido")
    if len(password) < 8:
        raise ValueError("la contraseña debe tener al menos 8 caracteres")
    with lock:
        users = load("users.json")
        user = users.get(email, {"id": secrets.token_hex(6), "created": int(time.time())})
        user["password"] = hash_password(password)
        users[email] = user
        save("users.json", users)
        # Cambiar la contraseña cierra las sesiones abiertas
        sessions = {k: v for k, v in load("sessions.json").items() if v["email"] != email}
        save("sessions.json", sessions)


def token_key(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def current_user(request: Request) -> dict:
    header = request.headers.get("authorization", "")
    token = header[7:] if header.startswith("Bearer ") else ""
    session = load("sessions.json").get(token_key(token)) if token else None
    if not session or session["expires"] < time.time():
        raise HTTPException(401, "Sesión no válida o caducada")
    user = load("users.json").get(session["email"])
    if not user:
        raise HTTPException(401, "Usuario no encontrado")
    return {"email": session["email"], **user}


failed_logins: dict[str, deque] = defaultdict(deque)


def throttle(ip: str):
    q = failed_logins[ip]
    while q and q[0] < time.time() - 60:
        q.popleft()
    if len(q) >= LOGIN_ATTEMPTS_PER_MIN:
        raise HTTPException(429, "Demasiados intentos; espera un minuto")


class Login(BaseModel):
    email: str
    password: str


@app.post("/api/login")
def login(body: Login, request: Request):
    ip = request.headers.get("x-forwarded-for", request.client.host if request.client else "").split(",")[0].strip()
    throttle(ip)
    email = body.email.strip().lower()
    user = load("users.json").get(email)
    if not user or not check_password(body.password, user["password"]):
        failed_logins[ip].append(time.time())
        raise HTTPException(401, "Correo o contraseña incorrectos")
    token = secrets.token_urlsafe(32)
    with lock:
        sessions = {k: v for k, v in load("sessions.json").items() if v["expires"] > time.time()}
        sessions[token_key(token)] = {"email": email, "expires": time.time() + SESSION_DAYS * 86400,
                                      "created": int(time.time())}
        save("sessions.json", sessions)
    return {"token": token, "email": email}


@app.post("/api/logout")
def logout(request: Request, user: dict = Depends(current_user)):
    token = request.headers["authorization"][7:]
    with lock:
        sessions = load("sessions.json")
        sessions.pop(token_key(token), None)
        save("sessions.json", sessions)
    return {"ok": True}


@app.get("/api/me")
def me(user: dict = Depends(current_user)):
    return {"email": user["email"]}


# --------------------------------------------------------------------- grabaciones

def rec_dir(user: dict, rec_id: str) -> Path:
    if not rec_id or len(rec_id) > 200:
        raise HTTPException(400, "id no válido")
    # Los ids de la app llevan ':' y el id del dispositivo: nombre de carpeta legible y único
    safe = re.sub(r"[^A-Za-z0-9_-]", "_", rec_id)[-60:]
    return DATA / "u" / user["id"] / f"{safe}-{hashlib.sha1(rec_id.encode()).hexdigest()[:8]}"


def read_meta(d: Path) -> dict | None:
    p = d / "meta.json"
    return json.loads(p.read_text()) if p.exists() else None


def write_meta(d: Path, meta: dict):
    d.mkdir(parents=True, exist_ok=True)
    tmp = d / "meta.json.tmp"
    tmp.write_text(json.dumps(meta, ensure_ascii=False))
    tmp.replace(d / "meta.json")


def summary_row(meta: dict, d: Path) -> dict:
    row = {k: meta.get(k) for k in ("id", "title", "epoch", "duration", "status", "updatedAt")}
    row["hasAudio"] = (d / "audio.ogg").exists()
    row["hasSummary"] = bool(meta.get("summary"))
    return row


@app.get("/api/health")
def health():
    return {"ok": True}


@app.get("/api/recordings")
def list_recordings(user: dict = Depends(current_user)):
    base = DATA / "u" / user["id"]
    rows = []
    if base.exists():
        for d in base.iterdir():
            meta = read_meta(d) if d.is_dir() else None
            if meta:
                rows.append(summary_row(meta, d))
    rows.sort(key=lambda r: r.get("epoch") or 0, reverse=True)
    return rows


@app.get("/api/recordings/{rec_id}")
def get_recording(rec_id: str, user: dict = Depends(current_user)):
    meta = read_meta(rec_dir(user, rec_id))
    if not meta:
        raise HTTPException(404)
    return meta


@app.put("/api/recordings/{rec_id}")
async def put_recording(rec_id: str, request: Request, user: dict = Depends(current_user)):
    body = await request.json()
    d = rec_dir(user, rec_id)
    meta = read_meta(d) or {}
    meta.update({k: v for k, v in body.items() if k in META_FIELDS})
    meta["id"] = rec_id
    meta.setdefault("updatedAt", int(time.time() * 1000))
    write_meta(d, meta)
    return summary_row(meta, d)


@app.put("/api/recordings/{rec_id}/audio")
async def put_audio(rec_id: str, request: Request, user: dict = Depends(current_user)):
    d = rec_dir(user, rec_id)
    if not read_meta(d):
        raise HTTPException(409, "Sube primero los metadatos")
    tmp = d / "audio.ogg.tmp"
    size = 0
    with open(tmp, "wb") as f:
        async for chunk in request.stream():
            size += len(chunk)
            if size > MAX_AUDIO_BYTES:
                f.close()
                tmp.unlink()
                raise HTTPException(413, "Audio demasiado grande")
            f.write(chunk)
    tmp.replace(d / "audio.ogg")
    return {"ok": True, "size": size}


@app.get("/api/recordings/{rec_id}/audio")
def get_audio(rec_id: str, user: dict = Depends(current_user)):
    p = rec_dir(user, rec_id) / "audio.ogg"
    if not p.exists():
        raise HTTPException(404)
    return FileResponse(p, media_type="audio/ogg")


@app.delete("/api/recordings/{rec_id}")
def delete_recording(rec_id: str, user: dict = Depends(current_user)):
    d = rec_dir(user, rec_id)
    if d.exists():
        shutil.rmtree(d)
    return {"ok": True}


# --------------------------------------------------------------------- IA (proxy)

@app.get("/api/config")
def config():
    return {"ai": bool(AI_API_KEY)}


@app.api_route("/api/ai/{path:path}", methods=["GET", "POST"])
async def ai_proxy(path: str, request: Request, user: dict = Depends(current_user)):
    if path not in AI_PATHS:
        raise HTTPException(404)
    if not AI_API_KEY:
        raise HTTPException(503, "La IA del servidor no está configurada (AI_API_KEY)")
    if int(request.headers.get("content-length") or 0) > MAX_AI_BYTES:
        raise HTTPException(413, "Audio demasiado grande para transcribir de una vez")
    body = await request.body()
    headers = {"Authorization": f"Bearer {AI_API_KEY}"}
    if request.headers.get("content-type"):
        headers["Content-Type"] = request.headers["content-type"]
    async with httpx.AsyncClient(timeout=300) as client:
        r = await client.request(request.method, f"{AI_BASE_URL}/{path}", content=body, headers=headers)
    return Response(r.content, status_code=r.status_code, media_type=r.headers.get("content-type"))


# --------------------------------------------------------------------- app web (al final: no tapa /api)

class AppFiles(StaticFiles):
    async def get_response(self, path: str, scope):
        if path.split("/")[0] == "tests":
            raise HTTPException(404)
        return await super().get_response(path, scope)


if APP_DIR.is_dir():
    app.mount("/", AppFiles(directory=APP_DIR, html=True), name="app")


# --------------------------------------------------------------------- línea de órdenes

if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in ("add-user", "passwd"):
        sys.exit(__doc__)
    password = os.environ.get("GRABADORA_PASSWORD") or getpass.getpass("Contraseña: ")
    try:
        set_user(sys.argv[2], password)
    except ValueError as e:
        sys.exit(f"Error: {e}")
    print(f"Usuario {sys.argv[2].lower()} guardado")
