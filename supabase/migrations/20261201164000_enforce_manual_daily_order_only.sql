-- =====================================================================================
-- Migration: 20261201164000_enforce_manual_daily_order_only.sql
-- Description:
--   Bloquea Orden Diaria en las 15 sucursales de Tacos Gavilan exclusivamente al modo
--   de captura física manual normal (`inventory_automation_mode = 'off'`).
--   Desactiva permanentemente los modos automáticos / asistidos (`auto_order_visible`,
--   `assisted_2tier`, `shadow_blind`) para garantizar conteos físicos 100% reales sin
--   sugerencias ni pre-llenado automático (`AUTO_CYCLE_V2`), permitiendo detectar
--   anomalías reales en Teórico vs. Físico y alertas de porcionado.
-- =====================================================================================

ALTER TABLE public.stores
  ALTER COLUMN inventory_automation_mode SET DEFAULT 'off';

UPDATE public.stores
SET inventory_automation_mode = 'off'
WHERE inventory_automation_mode IS DISTINCT FROM 'off';
