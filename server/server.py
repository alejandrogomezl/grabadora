"""Archivo de grabaciones para la app Grabadora.

La app del móvil sube aquí el audio (Ogg Opus) y los resultados (transcripción,
resumen, título) de cada grabación, y puede recuperarlos desde otro dispositivo.

Almacenamiento:  $DATA_DIR/<id>/meta.json  y  $DATA_DIR/<id>/audio.ogg
Autenticación:   Authorization: Bearer $GRABADORA_TOKEN
"""

import hashlib
import json
import os
import re
import secrets
import shutil
import time
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse

DATA = Path(os.environ.get("DATA_DIR", "data"))
TOKEN = os.environ.get("GRABADORA_TOKEN", "")
ORIGINS = [o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "https://alejandrogl.es").split(",") if o.strip()]
MAX_AUDIO_BYTES = 200 * 1024 * 1024
META_FIELDS = {"id", "title", "titleEdited", "epoch", "duration", "status", "error", "transcript", "summary",
               "updatedAt", "source"}

if not TOKEN:
    raise SystemExit("Falta GRABADORA_TOKEN")

DATA.mkdir(parents=True, exist_ok=True)
app = FastAPI(title="Grabadora")
app.add_middleware(CORSMiddleware, allow_origins=ORIGINS, allow_methods=["*"], allow_headers=["*"], max_age=3600)


def auth(request: Request):
    header = request.headers.get("authorization", "")
    if not secrets.compare_digest(header, f"Bearer {TOKEN}"):
        raise HTTPException(401, "Token no válido")


def rec_dir(rec_id: str) -> Path:
    if not rec_id or len(rec_id) > 200:
        raise HTTPException(400, "id no válido")
    # Los ids de la app llevan ':' y el id del dispositivo: nombre de carpeta legible y único
    safe = re.sub(r"[^A-Za-z0-9_-]", "_", rec_id)[-60:]
    return DATA / f"{safe}-{hashlib.sha1(rec_id.encode()).hexdigest()[:8]}"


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


@app.get("/api/recordings", dependencies=[Depends(auth)])
def list_recordings():
    rows = []
    for d in DATA.iterdir():
        meta = read_meta(d) if d.is_dir() else None
        if meta:
            rows.append(summary_row(meta, d))
    rows.sort(key=lambda r: r.get("epoch") or 0, reverse=True)
    return rows


@app.get("/api/recordings/{rec_id}", dependencies=[Depends(auth)])
def get_recording(rec_id: str):
    meta = read_meta(rec_dir(rec_id))
    if not meta:
        raise HTTPException(404)
    return meta


@app.put("/api/recordings/{rec_id}", dependencies=[Depends(auth)])
async def put_recording(rec_id: str, request: Request):
    body = await request.json()
    d = rec_dir(rec_id)
    meta = read_meta(d) or {}
    meta.update({k: v for k, v in body.items() if k in META_FIELDS})
    meta["id"] = rec_id
    meta.setdefault("updatedAt", int(time.time() * 1000))
    write_meta(d, meta)
    return summary_row(meta, d)


@app.put("/api/recordings/{rec_id}/audio", dependencies=[Depends(auth)])
async def put_audio(rec_id: str, request: Request):
    d = rec_dir(rec_id)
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


@app.get("/api/recordings/{rec_id}/audio", dependencies=[Depends(auth)])
def get_audio(rec_id: str):
    p = rec_dir(rec_id) / "audio.ogg"
    if not p.exists():
        raise HTTPException(404)
    return FileResponse(p, media_type="audio/ogg")


@app.delete("/api/recordings/{rec_id}", dependencies=[Depends(auth)])
def delete_recording(rec_id: str):
    d = rec_dir(rec_id)
    if d.exists():
        shutil.rmtree(d)
    return {"ok": True}
