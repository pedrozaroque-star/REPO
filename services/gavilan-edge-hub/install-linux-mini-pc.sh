#!/usr/bin/env bash
# Instalador 1-comando para Mini-PC Linux (Ubuntu/Debian) en tienda Tacos Gavilan
# Uso: sudo ./install-linux-mini-pc.sh 14 https://tacosgavilan.com <TOKEN_STAFF>
set -euo pipefail

STORE_NUM="${1:-14}"
CLOUD_URL="${2:-https://tacosgavilan.com}"
CLOUD_TOKEN="${3:-}"
INSTALL_DIR="/opt/gavilan-edge-hub"

echo "=== Instalando Tacos Gavilan Store Edge Hub (Sucursal #${STORE_NUM}) ==="
mkdir -p "${INSTALL_DIR}/data"
cp "$(dirname "$0")/server.mjs" "${INSTALL_DIR}/server.mjs"

cat > "${INSTALL_DIR}/edge-hub.env" <<EOF
EDGE_HUB_PORT=8765
EDGE_HUB_HOST=0.0.0.0
EDGE_HUB_STORE_NUMBER=${STORE_NUM}
EDGE_HUB_DATA_DIR=${INSTALL_DIR}/data
CLOUD_BASE_URL=${CLOUD_URL}
CLOUD_AUTH_TOKEN=${CLOUD_TOKEN}
CLOUD_SYNC_INTERVAL_MS=15000
EOF
chmod 600 "${INSTALL_DIR}/edge-hub.env"

cat > /etc/systemd/system/gavilan-edge-hub.service <<EOF
[Unit]
Description=Tacos Gavilan Store Edge Hub (Offline LAN POS/KDS/CFD/Printer Relay)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${INSTALL_DIR}
EnvironmentFile=${INSTALL_DIR}/edge-hub.env
ExecStart=/usr/bin/node ${INSTALL_DIR}/server.mjs
Restart=always
RestartSec=2
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now gavilan-edge-hub.service
sleep 1
curl -s http://127.0.0.1:8765/health && echo ""
echo "✅ Store Edge Hub activo 24/7 en puerto 8765."
