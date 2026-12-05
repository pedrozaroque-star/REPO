-- =====================================================================================
-- Migration: 20261205031500_recalibrate_5_meats_new_cuts_dec2026.sql
-- Project: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq, us-west-1)
-- Date: 2026-12-04 (America/Los_Angeles) / 2026-12-05T03:15:00Z
-- Description:
--   Recalibración oficial en báscula digital (2026-12-04 — nuevos cortes de carne;
--   columnas naranjas del Excel de Carlos) de los pesos cocidos por cuchara en
--   `public.recipes` para las 5 proteínas con nuevo corte:
--     1. 009W Carne Asada (`fab9d589-8ae8-4381-87da-85f836068996`):
--          - 1.5 fl oz (5 filas)       : 1.0 oz (SIN CAMBIO; Taco Plate 3x = 3.0 oz)
--          - Desayunos 2x1.5 (4 filas) : 2.0 oz (SIN CAMBIO)
--          - 6 fl oz (8 filas*)        : 4.4 -> 3.8 oz  (*incl. Side Order Carne type='cooked')
--          - Meat Only 2x6 (2 filas)   : 8.8 -> 7.6 oz
--     2. 015W Pollo (`4ea7ef9c-986e-4fc1-a363-7200ca558aab`):
--          - 1.5 fl oz (5 filas)       : 1.1 -> 1.0 oz  (Taco Plate 3x: 3.3 -> 3.0 oz)
--          - 6 fl oz (7 filas)         : 4.4 -> 4.0 oz
--          - Meat Only 2x6 (2 filas)   : 8.8 -> 8.0 oz
--     3. 010W Pastor (`ad7e3703-2701-4a05-aa97-77866c8c717e`):
--          - 1.5 fl oz (5 filas)       : 1.1 oz (SIN CAMBIO; Taco Plate 3x = 3.3 oz)
--          - 6 fl oz (7 filas)         : 5.1 -> 4.5 oz
--          - Meat Only 2x6 (2 filas)   : 10.2 -> 9.0 oz
--     4. 011W Cabeza (`511e341b-ca42-44ed-89df-a4a84b51a619`):
--          - 1.5 fl oz (5 filas)       : 1.4 -> 1.3 oz  (Taco Plate 3x: 4.2 -> 3.9 oz)
--          - 6 fl oz (7 filas)         : 4.8 -> 4.7 oz
--          - Meat Only 2x6 (2 filas)   : 9.6 -> 9.4 oz
--     5. 012W Lengua (`0fb87578-1185-41a9-a318-97428db20a5d`):
--          - 1.5 fl oz (5 filas)       : 1.4 -> 1.2 oz  (Taco Plate 3x: 4.2 -> 3.6 oz)
--          - 6 fl oz (7 filas)         : 4.9 -> 4.4 oz
--          - Meat Only 2x6 (2 filas)   : 9.8 -> 8.8 oz
--
--   RESUMEN DE IMPACTO EN `public.recipes` (83 filas auditadas en vivo para las 5 carnes):
--     - 61 filas ACTUALIZADAS (15 cuchara chica + 36 cuchara grande + 10 doble cuchara grande).
--     - 22 filas INTACTAS dentro de las 5 carnes:
--         * 8 filas peso fijo/catering: 5x `[Mod] Fiesta Meat Choice` (1 lb),
--           `2 lb Meat` (32 oz), `6 lb Meat` (96 oz), `12 lb Meat` (12 lb).
--         * 4 filas Desayunos Asada (2.0 oz = 2 x 1.0 oz).
--         * 10 filas cuchara chica sin cambio: Asada (5 x 1.0 oz) y Pastor (5 x 1.1 oz).
--     - 100% INTACTOS (NO TOCAR):
--         * TODOS los `yield_percent` en `public.inventory_items`.
--         * Carnitas (`320W`), Buche (`319W`), Chorizo (`321W`/`018W`, incl. 4 oz raw),
--           Arroz (`020W`) y Frijol Molido (`022W`).
--         * Modificadores dinámicos (`Half Meat`, `Double Meat`, `Extra Carne`, `Carne Dorada`):
--           0 filas estáticas en `public.recipes`; calculados en código vía `scoop-weights.ts`.
--
--   HIGIENE OPERATIVA (100% idempotente, cero escaneos pesados):
--     - Cierra (`status = 'resolved'`, `is_overdue = false`, preservando historial) las
--       alertas abiertas de `portion_control_alerts` para las 5 carnes recalibradas
--       creadas antes de esta migración (`< 2026-12-05T03:15:00Z`).
--     - Limpia `food_cost_daily_cache` desde el inicio de la semana operativa actual
--       (`business_date >= DATE '2026-11-30'`, preservando meses históricos cerrados;
--       nota: el trigger `trg_invalidate_fc_cache_on_recipe_change` también invalida
--       la ventana móvil de 7 días al actualizar `public.recipes`).
-- =====================================================================================

-- -------------------------------------------------------------------------------------
-- 1A. RECETAS 3 CARNES CON CAMBIO EN CUCHARA CHICA (1.5 fl oz: Taco, [Mod] Taco Plate,
--     Mulita, Super Mulita, Sope) — 15 filas exactas (Pollo, Cabeza, Lengua)
--     (Asada 1.0 oz x 5, Desayunos Asada 2.0 oz x 4, y Pastor 1.1 oz x 5 permanecen intactas)
-- -------------------------------------------------------------------------------------
WITH meat_small_scoop (inventory_item_id, toast_menu_item_guid, target_oz) AS (
  VALUES
    -- 015W Pollo: 1.1000 -> 1.0000 oz (5 filas)
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, '87bbf158-caf5-4d15-b747-d8af3185c802', 1.0000::numeric), -- Taco Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, 'cf155144-c32d-4e59-a8de-2df89174e5af', 1.0000::numeric), -- Taco Pollo [Mod Taco Plate]
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, '48e902d6-e9e8-4f0b-8195-b1989724f17a', 1.0000::numeric), -- Mulita Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, 'fafa527b-0dd7-4bb9-ab58-20da4877fca6', 1.0000::numeric), -- Super Mulita Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, 'eca5a477-d8e4-4156-b692-c353f72b7ab4', 1.0000::numeric), -- Sope Pollo
    -- 011W Cabeza: 1.4000 -> 1.3000 oz (5 filas)
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '2073726e-5ec6-417d-a6d2-ae367e663c04', 1.3000::numeric), -- Taco Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '7a6f5b1f-0ae1-4f32-b12b-db59a4f7ae2b', 1.3000::numeric), -- Taco Cabeza [Mod Taco Plate]
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '9d027bf9-c29c-4f72-b553-f08094fdd6e6', 1.3000::numeric), -- Mulita Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '18c1dae7-d970-46a0-9980-b2003ca0064f', 1.3000::numeric), -- Super Mulita Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '94210959-8338-410e-9598-9c5ba95d206c', 1.3000::numeric), -- Sope Cabeza
    -- 012W Lengua: 1.4000 -> 1.2000 oz (5 filas)
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '24d8b7d3-a261-42a3-bdbb-d44345d51548', 1.2000::numeric), -- Taco Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, 'd2cc407f-0e92-4fd3-8dcd-2b9f80e95ef9', 1.2000::numeric), -- Taco Lengua [Mod Taco Plate]
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, 'b4785e63-0b34-42c7-b616-faa097576ae9', 1.2000::numeric), -- Mulita Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '6fcc4b5f-1f8e-4ec2-b4fa-a4390a91e0b9', 1.2000::numeric), -- Super Mulita Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, 'd5744409-97a9-4404-ad04-039b53c7590b', 1.2000::numeric)  -- Sope Lengua
)
UPDATE public.recipes AS r
SET quantity = m.target_oz,
    unit = 'oz'
FROM meat_small_scoop AS m
WHERE r.inventory_item_id = m.inventory_item_id
  AND r.toast_menu_item_guid = m.toast_menu_item_guid
  AND COALESCE(r.type, 'food') <> 'raw'
  AND (r.quantity IS DISTINCT FROM m.target_oz OR r.unit IS DISTINCT FROM 'oz');

-- -------------------------------------------------------------------------------------
-- 1B. RECETAS 5 CARNES — CUCHARA GRANDE (6 fl oz: Burrito, Super Burrito, Torta,
--     Quesadilla, Super Quesadilla, Plato, Super Nachos + Side Order Carne Asada)
--     36 filas exactas (preserva `type = 'cooked'` en `Side Order Carne`)
-- -------------------------------------------------------------------------------------
WITH meat_large_scoop (inventory_item_id, toast_menu_item_guid, target_oz) AS (
  VALUES
    -- 009W Carne Asada: 4.4000 -> 3.8000 oz (8 filas incl. Side Order Carne)
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '73072ff7-119f-48d6-bc7c-98f512543af8', 3.8000::numeric), -- Burrito Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '4d6a6144-b287-42c2-9bc1-46b3e463129c', 3.8000::numeric), -- Super Burrito Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '51ee8f16-2912-427d-8d79-834424ef841e', 3.8000::numeric), -- Torta Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '45e462bf-d415-446a-a71f-75416eafb577', 3.8000::numeric), -- Quesadilla Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '9dbf18f5-7e8a-4db5-957f-ddeca2c7c4e1', 3.8000::numeric), -- Super Quesadilla Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '11e7872a-4989-458c-8ede-793535139908', 3.8000::numeric), -- Plato Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, 'c2c29494-ef57-4e99-88e1-0923366f94b9', 3.8000::numeric), -- Super Nachos Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, 'ada1f576-a22b-469f-9042-ed1d5ddea10f', 3.8000::numeric), -- Side Order Carne (type='cooked')
    -- 015W Pollo: 4.4000 -> 4.0000 oz (7 filas)
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, '26f02c1b-e7ad-4a9e-9650-9219ca8a928b', 4.0000::numeric), -- Burrito Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, '63afa0a7-6e96-45b4-988d-cf8286677846', 4.0000::numeric), -- Super Burrito Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, 'f5e74167-8f0f-4171-824e-5fa198bb5f95', 4.0000::numeric), -- Torta Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, 'bbdde21c-f0dc-46dc-8644-882c42d9d1fe', 4.0000::numeric), -- Quesadilla Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, 'ae49e08e-bd11-452e-893a-93897e27a7e7', 4.0000::numeric), -- Super Quesadilla Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, 'a9af332a-47bf-4525-be0a-a0b4319a087f', 4.0000::numeric), -- Plato Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, '1d9b2a65-9f93-450a-a3f0-a99ec110c6c7', 4.0000::numeric), -- Super Nachos Pollo
    -- 010W Pastor: 5.1000 -> 4.5000 oz (7 filas)
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, '18e3299c-b6b5-47ec-8d96-0fc0eef11152', 4.5000::numeric), -- Burrito Pastor
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, '4d8edca4-1b4d-4199-b0b8-ece152c962fe', 4.5000::numeric), -- Super Burrito Pastor
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, '8d687908-3279-4da8-aca0-c4919e62a3eb', 4.5000::numeric), -- Torta Pastor
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, 'fb23d9e2-e687-4673-b8ea-837b03ece36b', 4.5000::numeric), -- Quesadilla Pastor
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, '80b78ed7-f97b-41ab-908c-93b767ce405d', 4.5000::numeric), -- Super Quesadilla Pastor
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, 'a77c05f7-e934-4f64-b1b8-fac2deb4d725', 4.5000::numeric), -- Plato Pastor
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, '0454767e-78f2-4c94-be9d-8dd2ee08edd9', 4.5000::numeric), -- Super Nachos Pastor
    -- 011W Cabeza: 4.8000 -> 4.7000 oz (7 filas)
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, 'c4122feb-cec7-4e81-b8e2-bf5d4fc1a82d', 4.7000::numeric), -- Burrito Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '7863f8e5-1001-4874-83fa-1bb9df40056e', 4.7000::numeric), -- Super Burrito Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '206a615f-422f-4783-a571-9ef35db0f54e', 4.7000::numeric), -- Torta Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '5c415bd7-51ec-466a-9e13-24cab6f75c1d', 4.7000::numeric), -- Quesadilla Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '448d294f-f3e3-472b-9be8-01b48e30cd29', 4.7000::numeric), -- Super Quesadilla Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '7981b16d-8213-497d-83aa-ecf6e0a18625', 4.7000::numeric), -- Plato Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '86e28af9-6d6c-4f40-982c-4682c76a7995', 4.7000::numeric), -- Super Nachos Cabeza
    -- 012W Lengua: 4.9000 -> 4.4000 oz (7 filas)
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '242d962e-efea-426b-a15a-7d33e59b84d0', 4.4000::numeric), -- Burrito Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '6b677dba-e30b-422e-992e-d9912ab44237', 4.4000::numeric), -- Super Burrito Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '7c947000-df49-4bd5-be81-94dc6a93a1b4', 4.4000::numeric), -- Torta Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '439aba82-4a33-4958-8143-dc5317367d1b', 4.4000::numeric), -- Quesadilla Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, 'd484d6f3-296f-48f0-87ff-0314c6767e0c', 4.4000::numeric), -- Super Quesadilla Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '1c143253-1389-4b7d-9122-eef1f5ffcca8', 4.4000::numeric), -- Plato Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '7598ecc9-3ba9-42da-993a-a12557846d9f', 4.4000::numeric)  -- Super Nachos Lengua
)
UPDATE public.recipes AS r
SET quantity = m.target_oz,
    unit = 'oz'
FROM meat_large_scoop AS m
WHERE r.inventory_item_id = m.inventory_item_id
  AND r.toast_menu_item_guid = m.toast_menu_item_guid
  AND COALESCE(r.type, 'food') <> 'raw'
  AND (r.quantity IS DISTINCT FROM m.target_oz OR r.unit IS DISTINCT FROM 'oz');

-- -------------------------------------------------------------------------------------
-- 1C. RECETAS 5 CARNES — DOBLE CUCHARA GRANDE (2 x 6 fl oz: Meat Only Burrito / S.Burrito)
--     10 filas exactas (2 por proteína)
-- -------------------------------------------------------------------------------------
WITH meat_double_large_scoop (inventory_item_id, toast_menu_item_guid, target_oz) AS (
  VALUES
    -- 009W Carne Asada: 8.8000 -> 7.6000 oz (2 filas)
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '0044c4e2-9736-4fc3-a7e1-f315ee76def4', 7.6000::numeric), -- Meat Only Burrito Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '2fa0875b-b503-42ef-b54a-f0031d4cdd1d', 7.6000::numeric), -- Meat Only Super Burrito Asada
    -- 015W Pollo: 8.8000 -> 8.0000 oz (2 filas)
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, '26b9f09e-975c-45ca-a1ec-37b6f21bcef4', 8.0000::numeric), -- Meat Only Burrito Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, 'c6146b6d-e7e4-412b-a18a-d0c716daa06d', 8.0000::numeric), -- Meat Only Super Burrito Pollo
    -- 010W Pastor: 10.2000 -> 9.0000 oz (2 filas)
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, '656b4a82-c240-42b7-916a-5ed277302d8b', 9.0000::numeric), -- Meat Only Burrito Pastor
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, '783606cf-1d1e-4db8-a650-335f172e7c22', 9.0000::numeric), -- Meat Only Super Burrito Pastor
    -- 011W Cabeza: 9.6000 -> 9.4000 oz (2 filas)
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, 'fbcf7e6a-7a28-4096-b3b6-0fb891a32f59', 9.4000::numeric), -- Meat Only Burrito Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, 'ad954902-1b5b-4410-a753-8189943d1a6b', 9.4000::numeric), -- Meat Only Super Burrito Cabeza
    -- 012W Lengua: 9.8000 -> 8.8000 oz (2 filas)
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, 'c07ff218-a168-4018-b320-7fc0a95ded0d', 8.8000::numeric), -- Meat Only Burrito Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '97ce7494-f2af-4f3e-b409-a82e75af7a9c', 8.8000::numeric)  -- Meat Only Super Burrito Lengua
)
UPDATE public.recipes AS r
SET quantity = m.target_oz,
    unit = 'oz'
FROM meat_double_large_scoop AS m
WHERE r.inventory_item_id = m.inventory_item_id
  AND r.toast_menu_item_guid = m.toast_menu_item_guid
  AND COALESCE(r.type, 'food') <> 'raw'
  AND (r.quantity IS DISTINCT FROM m.target_oz OR r.unit IS DISTINCT FROM 'oz');

-- -------------------------------------------------------------------------------------
-- 2. HIGIENE DE ALERTAS PRE-RECALIBRACIÓN Y CACHÉ DE FOOD COST DE LA SEMANA ACTUAL
-- -------------------------------------------------------------------------------------

-- 2A. Cerrar (sin borrar historial) alertas abiertas en `portion_control_alerts` para
--     las 5 carnes recalibradas calculadas bajo los pesos anteriores (`< 2026-12-05T03:15:00Z`)
UPDATE public.portion_control_alerts
SET status = 'resolved',
    is_overdue = false,
    resolved_at = COALESCE(resolved_at, NOW()),
    corrective_action_notes = CASE
      WHEN COALESCE(BTRIM(corrective_action_notes), '') = ''
        THEN '[Auto-closed 2026-12-04] Superseded by 5-meat new-cut scoop recalibration (migration 20261205031500).'
      ELSE corrective_action_notes || E'\n[Auto-closed 2026-12-04] Superseded by 5-meat new-cut scoop recalibration (migration 20261205031500).'
    END
WHERE status <> 'resolved'
  AND meat_key IN ('asada', 'pollo', 'pastor', 'cabeza', 'lengua')
  AND created_at < '2026-12-05T03:15:00Z'::timestamptz
  AND COALESCE(corrective_action_notes, '') NOT LIKE '%20261205031500%';

-- 2B. Limpiar caché de Food Cost desde inicio de la semana operativa (`>= 2026-11-30`,
--     75 filas = 5 días x 15 sucursales) para recalcular con los nuevos cortes sin borrar
--     meses históricos cerrados.
DELETE FROM public.food_cost_daily_cache
WHERE business_date >= DATE '2026-11-30';
