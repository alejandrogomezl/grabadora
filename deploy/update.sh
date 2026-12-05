#!/usr/bin/env bash
# Actualiza el servidor dentro del LXC (git pull + dependencias + reinicio)
set -euo pipefail
cd /opt/grabadora
git pull -q
/opt/grabadora/venv/bin/pip install -q -r server/requirements.txt
systemctl restart grabadora
echo "Actualizado a $(git log -1 --format='%h %s')"
