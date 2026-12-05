#!/usr/bin/env bash
# Crea en Proxmox un LXC Debian 12 con el servidor de grabaciones.
# Ejecutar en el host Proxmox como root:
#
#   bash proxmox-lxc.sh [CTID] [STORAGE] [BRIDGE] [IP/CIDR,gw=GATEWAY]
#
# Sin IP usa DHCP; para publicarlo con dynproxy conviene fija, p. ej. "192.168.1.20/24,gw=192.168.1.1".
#
# Al terminar muestra la IP del contenedor y el token para la app.
set -euo pipefail

CTID="${1:-$(pvesh get /cluster/nextid)}"
STORAGE="${2:-local-lvm}"
BRIDGE="${3:-vmbr0}"
NET="${4:-dhcp}"
HOSTNAME="grabadora"
REPO="https://github.com/alejandrogomezl/grabadora.git"

TEMPLATE=$(pveam list local 2>/dev/null | awk '/debian-12-standard/ {print $1}' | tail -1)
if [ -z "$TEMPLATE" ]; then
  pveam update >/dev/null
  NAME=$(pveam available --section system | awk '/debian-12-standard/ {print $2}' | tail -1)
  pveam download local "$NAME"
  TEMPLATE="local:vztmpl/$NAME"
fi

echo "Creando LXC $CTID ($HOSTNAME) en $STORAGE..."
pct create "$CTID" "$TEMPLATE" \
  --hostname "$HOSTNAME" --cores 1 --memory 512 --swap 512 \
  --rootfs "$STORAGE:8" --net0 "name=eth0,bridge=$BRIDGE,ip=$NET" \
  --unprivileged 1 --features nesting=1 --onboot 1 --start 1

echo "Esperando red..."
for _ in $(seq 1 30); do
  IP=$(pct exec "$CTID" -- hostname -I 2>/dev/null | awk '{print $1}')
  [ -n "$IP" ] && break
  sleep 2
done

TOKEN=$(openssl rand -hex 24)
pct exec "$CTID" -- bash -s <<EOF
set -e
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git python3-venv curl >/dev/null
git clone -q $REPO /opt/grabadora
python3 -m venv /opt/grabadora/venv
/opt/grabadora/venv/bin/pip install -q -r /opt/grabadora/server/requirements.txt
useradd --system --home /var/lib/grabadora --create-home grabadora
cat > /etc/grabadora.env <<ENV
GRABADORA_TOKEN=$TOKEN
ALLOWED_ORIGINS=https://alejandrogl.es
DATA_DIR=/var/lib/grabadora/data
ENV
chmod 640 /etc/grabadora.env
chgrp grabadora /etc/grabadora.env
cat > /etc/systemd/system/grabadora.service <<UNIT
[Unit]
Description=Servidor de grabaciones
After=network-online.target

[Service]
User=grabadora
EnvironmentFile=/etc/grabadora.env
WorkingDirectory=/opt/grabadora/server
ExecStart=/opt/grabadora/venv/bin/uvicorn server:app --host 0.0.0.0 --port 8080 --proxy-headers --forwarded-allow-ips '*'
Restart=always

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now grabadora
EOF

sleep 2
pct exec "$CTID" -- curl -fsS http://127.0.0.1:8080/api/health >/dev/null && echo "Servidor en marcha."
cat <<MSG

LXC $CTID listo.
  Backend para dynproxy:  http://$IP:8080
  Token para la app:      $TOKEN

Para actualizar más adelante:  pct exec $CTID -- bash /opt/grabadora/deploy/update.sh
MSG
