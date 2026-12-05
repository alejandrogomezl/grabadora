#!/usr/bin/env bash
# Despliegue continuo del servidor (lo lanza grabadora-deploy.timer cada 2 min).
# Si main tiene un commit nuevo cuyos jobs "Servidor" y "App" de GitHub Actions han pasado,
# actualiza (la app web se sirve directamente desde app/), reinicia el servidor si ha
# cambiado y comprueba la salud; si falla, vuelve al commit anterior.
set -euo pipefail
REPO_API="https://api.github.com/repos/alejandrogomezl/grabadora"
cd /opt/grabadora

git fetch -q origin main
LOCAL=$(git rev-parse HEAD)
REMOTE=$(git rev-parse origin/main)
[ "$LOCAL" = "$REMOTE" ] && exit 0

for JOB in Servidor App; do
  CI=$(curl -fsS -H "Accept: application/vnd.github+json" "$REPO_API/commits/$REMOTE/check-runs?check_name=$JOB" \
    | python3 -c 'import json,sys; r=json.load(sys.stdin)["check_runs"]; print(r[0]["conclusion"] or r[0]["status"] if r else "pendiente")')
  if [ "$CI" != "success" ]; then
    echo "Commit ${REMOTE:0:7}: CI $JOB = $CI; no se despliega todavía"
    exit 0
  fi
done

CHANGED=$(git diff --name-only "$LOCAL" "$REMOTE")
git reset -q --hard "$REMOTE"
if ! grep -qE '^(server/|deploy/)' <<<"$CHANGED"; then
  echo "Commit ${REMOTE:0:7}: desplegado (sin reiniciar el servidor)"
  exit 0
fi

echo "Desplegando ${REMOTE:0:7}: $(git log -1 --format=%s)"
/opt/grabadora/venv/bin/pip install -q -r server/requirements.txt
install -m 644 deploy/grabadora-deploy.service deploy/grabadora-deploy.timer /etc/systemd/system/
systemctl daemon-reload
systemctl restart grabadora
for _ in $(seq 1 15); do
  curl -fsS -m 2 http://127.0.0.1:8080/api/health >/dev/null 2>&1 && { echo "Desplegado ${REMOTE:0:7}"; exit 0; }
  sleep 1
done

echo "El servidor no responde con ${REMOTE:0:7}: vuelvo a ${LOCAL:0:7}" >&2
git reset -q --hard "$LOCAL"
/opt/grabadora/venv/bin/pip install -q -r server/requirements.txt
systemctl restart grabadora
exit 1
