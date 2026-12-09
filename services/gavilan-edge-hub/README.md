# Tacos Gavilan — Store Edge Hub (Offline LAN Server `:8765`)

Servidor local ligero (**cero dependencias npm externas**, Node.js 24+ nativo con `node:sqlite` en modo **WAL**) para garantizar operación continua (`< 3 ms`) en tienda incluso con caída total de internet.

## Qué resuelve
1. **Caja POS ↔ KDS Cocina / Drive-Thru 2-KDS sin internet**: las órdenes se persisten localmente en SQLite WAL y se transmiten por WebSocket LAN (`ws://<IP_HUB>:8765`) a todas las pantallas KDS al instante.
2. **Pantalla Cliente (CFD) en red local**: transmite el ticket y recibe respuestas del cliente sin depender de la nube.
3. **Impresión ESC/POS `:9100` con sonda real `DLE EOT` y Failover Automático**: verifica si la impresora térmica primaria (`TP200` / `TM-L90`) está en línea, con tapa cerrada y con papel; si falla o se queda sin papel, redirige automáticamente a la impresora de respaldo (`backupHost`).
4. **Replicación Idempotente a Supabase**: cuando regresa el internet, sincroniza la cola `cloud_outbox` por `client_order_id` contra `POST /api/gavilan-pos/overview` (`SYNC_OFFLINE_OUTBOX`) con **0 duplicados** y *backoff* automático de 90s si la nube reporta `522/524`.

## Arranque rápido en La Bodega (Windows)
Ejecutar doble clic en [`iniciar-edge-hub-bodega.bat`](./iniciar-edge-hub-bodega.bat) o en terminal:
```powershell
node services/gavilan-edge-hub/server.mjs
```

## Instalación 24/7 en Mini-PC Linux de Sucursal (ej. `#14 Lynwood`)
```bash
sudo bash services/gavilan-edge-hub/install-linux-mini-pc.sh 14 https://tacosgavilan.com "<TOKEN>"
```
