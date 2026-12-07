-- Calibración operativa de rendimiento bolsa-a-cocido para Carne Asada (009W):
-- 51.88% (5 lb 03 oz en prueba limpia) -> 50.5% (5 lb 0.8 oz = 80.8 oz cocidas por bolsa de 10 lb).
-- Absorbe ~2.2 oz de merma real de plancha/tabla sin ocultar fugas reales.
DO $$
DECLARE
  v_old_yield NUMERIC;
  v_asada_id CONSTANT UUID := 'fab9d589-8ae8-4381-87da-85f836068996';
BEGIN
  SELECT yield_percent INTO v_old_yield
  FROM public.inventory_items
  WHERE id = v_asada_id AND sku = '009W';

  IF v_old_yield IS NOT NULL AND v_old_yield <> 50.5 THEN
    UPDATE public.inventory_items
    SET yield_percent = 50.5
    WHERE id = v_asada_id AND sku = '009W';

    -- Re-escalar atómicamente los 90 registros de inventory_usage_log (12/01..12/06)
    -- ya sincronizados con las nuevas recetas de 3.8 oz al yield anterior, sin leer pmix_daily_cache.
    UPDATE public.inventory_usage_log
    SET theoretical_usage = ROUND((theoretical_usage * (v_old_yield / 50.5))::numeric, 4),
        updated_at = NOW()
    WHERE inventory_item_id = v_asada_id
      AND business_date >= '2026-12-01'
      AND business_date <= '2026-12-06';
  END IF;
END $$;
