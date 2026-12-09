@echo off
title Gavilan POS - Store Edge Hub (LAN Offline :8765)
cd /d "%~dp0..\.."
set EDGE_HUB_PORT=8765
set EDGE_HUB_STORE_NUMBER=14
echo ====================================================================
echo   TACOS GAVILAN - STORE EDGE HUB (CAJA <-> KDS <-> CFD OFFLINE LAN)
echo   Puerto: 8765 | SQLite WAL | WebSocket <3ms | ESC/POS Failover
echo ====================================================================
node services\gavilan-edge-hub\server.mjs
pause
