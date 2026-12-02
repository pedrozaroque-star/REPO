-- =====================================================================================
-- Migration: 20261202034000_calibrate_real_scoop_weights_and_yields.sql
-- Project: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq)
-- Description:
--   Calibración oficial en báscula digital (confirmada por Carlos + Prep Sheet oficial
--   de Tacos Gavilan) de rendimientos bolsa-a-cocido (`inventory_items.yield_percent`)
--   y pesos reales cocidos por cuchara (`public.recipes`) para las 8 proteínas activas,
--   Arroz (`020W`), Frijol Molido (`022W`) y `Burrito Beans/Cheese` (`026W`), más
--   higiene segura de alertas pre-calibración y caché reciente de Food Cost.
--
--   1. `public.inventory_items.yield_percent` (9 SKUs actualizados; Arroz y Frijol = 100%):
--        - 009W Carne Asada  (10 lb -> 5 lb 03 oz): 61.50% -> 51.88%
--        - 015W Pollo        (5 lb  -> 3 lb 05 oz): 57.50% -> 66.25%
--        - 010W Pastor       (5 lb  -> 3 lb 00 oz): 53.00% -> 60.00%
--        - 011W Cabeza       (2.5lb -> 2 lb 08 oz): 78.50% -> 100.00%
--        - 012W Lengua       (2.5lb -> 2 lb 04 oz): 92.50% -> 90.00%
--        - 320W Carnitas 6oz (6 oz  -> 4.2 oz hot): 100.00% -> 70.00%
--        - 319W Buche 6oz    (6 oz  -> 4.3 oz hot): 100.00% -> 71.67%
--        - 321W Chorizo 8oz  (8 oz  -> 4.4 oz ckd): 67.00% -> 55.00%
--        - 018W Chorizo Bod. (sync 75% stale)     : 75.00% -> 55.00%
--
--   2. `public.recipes` — 8 Carnes (117 filas calibradas; 14 filas fijas intactas):
--        - Cuchara chica (1.5 fl oz, 40 filas = 8x5: Taco, Mulita, S.Mulita, Sope,
--          [Mod] Taco Plate Choices):
--          Asada 1.0, Pollo 1.1, Pastor 1.1, Cabeza 1.4, Lengua 1.4,
--          Carnitas 1.0, Buche 1.1, Chorizo 1.1
--        - Cuchara grande (6 fl oz, 57 filas = 8x7 Burrito/S.Burrito/Torta/Quesadilla/
--          S.Quesadilla/Plato/S.Nachos + Side Order Carne Asada type='cooked'):
--          Asada 4.4, Pollo 4.4, Pastor 5.1, Cabeza 4.8, Lengua 4.9,
--          Carnitas 4.2, Buche 4.3, Chorizo 4.4
--        - Doble cuchara grande (2 x 6 fl oz, 16 filas = 8x2 Meat Only Burrito / S.Burrito):
--          Asada 8.8, Pollo 8.8, Pastor 10.2, Cabeza 9.6, Lengua 9.8,
--          Carnitas 8.4, Buche 8.6, Chorizo 8.8
--        - Desayunos Asada (2 x 1.5 fl oz, 4 filas): 3.0 -> 2.0 oz
--        - INTACTAS (14 filas): 1 lb Fiesta Meat Choice (8), 32 oz / 2 lb Meat (1),
--          96 oz / 6 lb Meat (1), 12 lb Meat (1), y 4 oz type='raw' Desayunos Chorizo (3).
--
--   3. `public.recipes` — 020W Arroz (cuchara 6 fl oz = 4.6 oz real, 100% yield):
--        - 45 platillos estándar (Burritos, S.Burritos, Platos, Desayunos, Taco Plate,
--          Side Order Beans/Rice) + Rice Side Order + Solo Arroz [Mod] delta (+4.6): 4.6000 oz
--        - Poco Arroz (2 mods): -2.3000 oz | Extra Arroz 3 oz [Mod] (era 6 oz): 2.3000 oz
--        - 1.5 fl oz scoop (4 filas: Extra Arroz 1.5 oz, Taco Veg x2, Torta Veg): 1.1500 oz
--        - Solo Frijol [Mod] contraparte idempotente: -4.6000 oz Arroz (cancela base del Plato)
--        - INTACTAS (7 filas): Catering 3/4/6/10 lb.
--
--   4. `public.recipes` — 022W Frijol Molido (cuchara 4 fl oz = 5.0 oz real, 100% yield)
--      + 026W Queso Rayado en Burrito Beans/Cheese:
--        - 44 platillos estándar (Burritos excl. Beans/Cheese y Rice/Beans, S.Burritos,
--          Platos, Desayunos, Taco Plate, Side Order Beans/Rice) + Solo Frijol [Mod] delta (+5.0): 5.0000 oz
--        - Doble cuchara (2 x 5.0 oz = 10.0000 oz, 3 platillos):
--          Burrito Beans/Cheese (+ 026W Queso Rayado 5.0 -> 6.0000 oz),
--          Burrito Rice/Beans (Prep Sheet oficial: 2 scoops Beans + 1 scoop Rice),
--          Beans Side Order (vaso 8 fl oz = 2 x 4 fl oz)
--        - Media cuchara 4 fl oz = 2.5000 oz (36 filas: 10 Sopes, 20 Tortas + Pan Tostado,
--          Taco Veg x2, Extra Frijol 1.5 oz x2, Extra Frijol 3 oz [Mod])
--        - Poco Frijol (2 mods): -2.5000 oz
--        - Solo Arroz [Mod] contraparte idempotente: -5.0000 oz Frijol (cancela base del Plato)
--        - INTACTAS (7 filas): Catering 3/4/6/10 lb (y 021W Frijol Entero 3 filas de 4 oz).
--
--   5. Higiene de alertas y caché (100% idempotente, cero escaneos pesados):
--        - Cierra (`status = 'resolved'`) alertas abiertas de `portion_control_alerts`
--          creadas antes de esta calibración sin borrar historial.
--        - Limpia `food_cost_daily_cache` desde `2026-11-23` para recalcular con recetas calibradas.
-- =====================================================================================

-- -------------------------------------------------------------------------------------
-- 1. CALIBRAR `public.inventory_items.yield_percent` (9 SKUs; 020W & 022W permanecen 100.00)
-- -------------------------------------------------------------------------------------
WITH yield_updates (item_id, new_yield_percent) AS (
  VALUES
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid,  51.88::numeric), -- 009W Carne Asada (5 lb 03 oz / 10 lb)
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid,  66.25::numeric), -- 015W Pollo (3 lb 05 oz / 5 lb)
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid,  60.00::numeric), -- 010W Pastor (3 lb / 5 lb)
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, 100.00::numeric), -- 011W Cabeza (2 lb 08 oz / 2 lb 08 oz)
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid,  90.00::numeric), -- 012W Lengua (2 lb 04 oz / 2 lb 08 oz)
    ('14990e85-0d90-467c-ad9d-362e6ed4f1cd'::uuid,  70.00::numeric), -- 320W Carnitas 6 oz (4.2 oz / 6.0 oz)
    ('baac1d41-3b80-4f80-acfc-7a19f46e03c2'::uuid,  71.67::numeric), -- 319W Buche 6 oz (4.3 oz / 6.0 oz)
    ('1e4c43b6-4e1b-4e51-8617-e127b89467f1'::uuid,  55.00::numeric), -- 321W Chorizo 8 oz (4.4 oz / 8.0 oz)
    ('ff6c179f-1eb1-4f2a-b927-8c72e8e60a31'::uuid,  55.00::numeric)  -- 018W Chorizo Bodega (sync 75% -> 55%)
)
UPDATE public.inventory_items AS ii
SET yield_percent = u.new_yield_percent
FROM yield_updates AS u
WHERE ii.id = u.item_id
  AND ii.yield_percent IS DISTINCT FROM u.new_yield_percent;

-- -------------------------------------------------------------------------------------
-- 2A. RECETAS 8 CARNES — CUCHARA CHICA (1.5 fl oz: Taco, Mulita, S.Mulita, Sope, Sub-taco)
--     40 filas exactas (5 por proteína)
-- -------------------------------------------------------------------------------------
WITH meat_small_scoop (inventory_item_id, toast_menu_item_guid, target_oz) AS (
  VALUES
    -- 009W Carne Asada -> 1.0000 oz
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '6141b8b8-8707-4632-a837-81cfccffc0e6', 1.0000::numeric), -- Taco Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '805f478f-ccde-4f29-9382-cf2fbd52fb81', 1.0000::numeric), -- Taco Asada [Mod Taco Plate]
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '8572e0a7-89d0-4bde-b3c0-7148069ea8a6', 1.0000::numeric), -- Mulita Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '2069b6e8-b024-4d11-9416-74a118c05c9e', 1.0000::numeric), -- Super Mulita Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, 'a252d46d-e383-40a0-870a-3e9c39238786', 1.0000::numeric), -- Sope Asada
    -- 015W Pollo -> 1.1000 oz
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, '87bbf158-caf5-4d15-b747-d8af3185c802', 1.1000::numeric), -- Taco Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, 'cf155144-c32d-4e59-a8de-2df89174e5af', 1.1000::numeric), -- Taco Pollo [Mod Taco Plate]
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, '48e902d6-e9e8-4f0b-8195-b1989724f17a', 1.1000::numeric), -- Mulita Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, 'fafa527b-0dd7-4bb9-ab58-20da4877fca6', 1.1000::numeric), -- Super Mulita Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, 'eca5a477-d8e4-4156-b692-c353f72b7ab4', 1.1000::numeric), -- Sope Pollo
    -- 010W Pastor -> 1.1000 oz
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, 'a29735c2-48a6-4f65-86c1-e2f27614f718', 1.1000::numeric), -- Taco Pastor
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, 'b269208e-224e-4d32-b6b6-b5348a4e60e6', 1.1000::numeric), -- Taco Pastor [Mod Taco Plate]
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, 'b988ec4d-6e4b-4702-96d9-dc6fc391458d', 1.1000::numeric), -- Mulita Pastor
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, '0e3f7872-2924-46de-a98e-07b2f29cc11b', 1.1000::numeric), -- Super Mulita Pastor
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, '30f17c92-756e-4933-9009-0beb5254bb14', 1.1000::numeric), -- Sope Pastor
    -- 011W Cabeza -> 1.4000 oz
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '2073726e-5ec6-417d-a6d2-ae367e663c04', 1.4000::numeric), -- Taco Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '7a6f5b1f-0ae1-4f32-b12b-db59a4f7ae2b', 1.4000::numeric), -- Taco Cabeza [Mod Taco Plate]
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '9d027bf9-c29c-4f72-b553-f08094fdd6e6', 1.4000::numeric), -- Mulita Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '18c1dae7-d970-46a0-9980-b2003ca0064f', 1.4000::numeric), -- Super Mulita Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '94210959-8338-410e-9598-9c5ba95d206c', 1.4000::numeric), -- Sope Cabeza
    -- 012W Lengua -> 1.4000 oz
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '24d8b7d3-a261-42a3-bdbb-d44345d51548', 1.4000::numeric), -- Taco Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, 'd2cc407f-0e92-4fd3-8dcd-2b9f80e95ef9', 1.4000::numeric), -- Taco Lengua [Mod Taco Plate]
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, 'b4785e63-0b34-42c7-b616-faa097576ae9', 1.4000::numeric), -- Mulita Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '6fcc4b5f-1f8e-4ec2-b4fa-a4390a91e0b9', 1.4000::numeric), -- Super Mulita Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, 'd5744409-97a9-4404-ad04-039b53c7590b', 1.4000::numeric), -- Sope Lengua
    -- 320W Carnitas 6 oz -> 1.0000 oz
    ('14990e85-0d90-467c-ad9d-362e6ed4f1cd'::uuid, '51886888-6e37-477b-8147-9741c7145d0b', 1.0000::numeric), -- Taco Carnitas
    ('14990e85-0d90-467c-ad9d-362e6ed4f1cd'::uuid, '1bf17785-6d16-453f-b456-4ba6db53ad32', 1.0000::numeric), -- Taco Carnitas [Mod Taco Plate]
    ('14990e85-0d90-467c-ad9d-362e6ed4f1cd'::uuid, 'b792dca2-0726-4d2f-a76e-4e7841445d62', 1.0000::numeric), -- Mulita Carnitas
    ('14990e85-0d90-467c-ad9d-362e6ed4f1cd'::uuid, 'ed7a74f6-7c81-4fcb-ada9-bd60054101d8', 1.0000::numeric), -- Super Mulita Carnitas
    ('14990e85-0d90-467c-ad9d-362e6ed4f1cd'::uuid, '09839366-98a7-4104-a241-3bb5b2904d93', 1.0000::numeric), -- Sope Carnitas
    -- 319W Buche 6 oz -> 1.1000 oz
    ('baac1d41-3b80-4f80-acfc-7a19f46e03c2'::uuid, 'f97a828f-18d0-48aa-ad0d-2b26d0ff59a1', 1.1000::numeric), -- Taco Buche
    ('baac1d41-3b80-4f80-acfc-7a19f46e03c2'::uuid, '51e161dc-41cb-4c5c-a3a4-4b16f936bbad', 1.1000::numeric), -- Taco Buche [Mod Taco Plate]
    ('baac1d41-3b80-4f80-acfc-7a19f46e03c2'::uuid, '33189e78-c734-4948-959b-52f316d4c2d4', 1.1000::numeric), -- Mulita Buche
    ('baac1d41-3b80-4f80-acfc-7a19f46e03c2'::uuid, '355d9d23-fd2e-4662-a1c7-fc20a81dd0dc', 1.1000::numeric), -- Super Mulita Buche
    ('baac1d41-3b80-4f80-acfc-7a19f46e03c2'::uuid, '72477cb1-abff-445b-93d7-90f9d09a57b6', 1.1000::numeric), -- Sope Buche
    -- 321W Chorizo 8 oz -> 1.1000 oz
    ('1e4c43b6-4e1b-4e51-8617-e127b89467f1'::uuid, 'f6c84203-de05-485b-b1db-c80ff297d211', 1.1000::numeric), -- Taco Chorizo
    ('1e4c43b6-4e1b-4e51-8617-e127b89467f1'::uuid, '8d294851-8467-4f2f-8516-3a257a8dc303', 1.1000::numeric), -- Taco Chorizo [Mod Taco Plate]
    ('1e4c43b6-4e1b-4e51-8617-e127b89467f1'::uuid, '725e6d4b-f6cc-4614-875b-292cfc2b96a4', 1.1000::numeric), -- Mulita Chorizo
    ('1e4c43b6-4e1b-4e51-8617-e127b89467f1'::uuid, '91622fd3-30db-4197-ba40-d8e2fa21de1c', 1.1000::numeric), -- Super Mulita Chorizo
    ('1e4c43b6-4e1b-4e51-8617-e127b89467f1'::uuid, '43060b97-bb7c-4648-96f8-285dae886c98', 1.1000::numeric)  -- Sope Chorizo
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
-- 2B. RECETAS 8 CARNES — CUCHARA GRANDE (6 fl oz: Burrito, S.Burrito, Torta,
--     Quesadilla, S.Quesadilla, Plato, Super Nachos + Side Order Carne Asada)
--     57 filas exactas (preserva type='cooked' en Side Order Carne)
-- -------------------------------------------------------------------------------------
WITH meat_large_scoop (inventory_item_id, toast_menu_item_guid, target_oz) AS (
  VALUES
    -- 009W Carne Asada -> 4.4000 oz (8 filas incl. Side Order Carne)
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '73072ff7-119f-48d6-bc7c-98f512543af8', 4.4000::numeric), -- Burrito Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '4d6a6144-b287-42c2-9bc1-46b3e463129c', 4.4000::numeric), -- Super Burrito Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '51ee8f16-2912-427d-8d79-834424ef841e', 4.4000::numeric), -- Torta Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '45e462bf-d415-446a-a71f-75416eafb577', 4.4000::numeric), -- Quesadilla Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '9dbf18f5-7e8a-4db5-957f-ddeca2c7c4e1', 4.4000::numeric), -- Super Quesadilla Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '11e7872a-4989-458c-8ede-793535139908', 4.4000::numeric), -- Plato Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, 'c2c29494-ef57-4e99-88e1-0923366f94b9', 4.4000::numeric), -- Super Nachos Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, 'ada1f576-a22b-469f-9042-ed1d5ddea10f', 4.4000::numeric), -- Side Order Carne (type='cooked')
    -- 015W Pollo -> 4.4000 oz (7 filas)
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, '26f02c1b-e7ad-4a9e-9650-9219ca8a928b', 4.4000::numeric), -- Burrito Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, '63afa0a7-6e96-45b4-988d-cf8286677846', 4.4000::numeric), -- Super Burrito Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, 'f5e74167-8f0f-4171-824e-5fa198bb5f95', 4.4000::numeric), -- Torta Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, 'bbdde21c-f0dc-46dc-8644-882c42d9d1fe', 4.4000::numeric), -- Quesadilla Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, 'ae49e08e-bd11-452e-893a-93897e27a7e7', 4.4000::numeric), -- Super Quesadilla Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, 'a9af332a-47bf-4525-be0a-a0b4319a087f', 4.4000::numeric), -- Plato Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, '1d9b2a65-9f93-450a-a3f0-a99ec110c6c7', 4.4000::numeric), -- Super Nachos Pollo
    -- 010W Pastor -> 5.1000 oz (7 filas)
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, '18e3299c-b6b5-47ec-8d96-0fc0eef11152', 5.1000::numeric), -- Burrito Pastor
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, '4d8edca4-1b4d-4199-b0b8-ece152c962fe', 5.1000::numeric), -- Super Burrito Pastor
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, '8d687908-3279-4da8-aca0-c4919e62a3eb', 5.1000::numeric), -- Torta Pastor
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, 'fb23d9e2-e687-4673-b8ea-837b03ece36b', 5.1000::numeric), -- Quesadilla Pastor
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, '80b78ed7-f97b-41ab-908c-93b767ce405d', 5.1000::numeric), -- Super Quesadilla Pastor
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, 'a77c05f7-e934-4f64-b1b8-fac2deb4d725', 5.1000::numeric), -- Plato Pastor
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, '0454767e-78f2-4c94-be9d-8dd2ee08edd9', 5.1000::numeric), -- Super Nachos Pastor
    -- 011W Cabeza -> 4.8000 oz (7 filas)
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, 'c4122feb-cec7-4e81-b8e2-bf5d4fc1a82d', 4.8000::numeric), -- Burrito Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '7863f8e5-1001-4874-83fa-1bb9df40056e', 4.8000::numeric), -- Super Burrito Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '206a615f-422f-4783-a571-9ef35db0f54e', 4.8000::numeric), -- Torta Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '5c415bd7-51ec-466a-9e13-24cab6f75c1d', 4.8000::numeric), -- Quesadilla Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '448d294f-f3e3-472b-9be8-01b48e30cd29', 4.8000::numeric), -- Super Quesadilla Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '7981b16d-8213-497d-83aa-ecf6e0a18625', 4.8000::numeric), -- Plato Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, '86e28af9-6d6c-4f40-982c-4682c76a7995', 4.8000::numeric), -- Super Nachos Cabeza
    -- 012W Lengua -> 4.9000 oz (7 filas)
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '242d962e-efea-426b-a15a-7d33e59b84d0', 4.9000::numeric), -- Burrito Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '6b677dba-e30b-422e-992e-d9912ab44237', 4.9000::numeric), -- Super Burrito Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '7c947000-df49-4bd5-be81-94dc6a93a1b4', 4.9000::numeric), -- Torta Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '439aba82-4a33-4958-8143-dc5317367d1b', 4.9000::numeric), -- Quesadilla Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, 'd484d6f3-296f-48f0-87ff-0314c6767e0c', 4.9000::numeric), -- Super Quesadilla Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '1c143253-1389-4b7d-9122-eef1f5ffcca8', 4.9000::numeric), -- Plato Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '7598ecc9-3ba9-42da-993a-a12557846d9f', 4.9000::numeric), -- Super Nachos Lengua
    -- 320W Carnitas 6 oz -> 4.2000 oz (7 filas)
    ('14990e85-0d90-467c-ad9d-362e6ed4f1cd'::uuid, '95dbfc24-0f18-4f81-9ba4-dc18516f2d42', 4.2000::numeric), -- Burrito Carnitas
    ('14990e85-0d90-467c-ad9d-362e6ed4f1cd'::uuid, '12fe9d32-b04b-48fe-8fb3-01c83c8b64e4', 4.2000::numeric), -- Super Burrito Carnitas
    ('14990e85-0d90-467c-ad9d-362e6ed4f1cd'::uuid, '3dd7d3b5-97fa-41e1-ae16-e4e9608194c8', 4.2000::numeric), -- Torta Carnitas
    ('14990e85-0d90-467c-ad9d-362e6ed4f1cd'::uuid, '1a27a5ff-2471-4a4a-bf44-a7b61cadfeba', 4.2000::numeric), -- Quesadilla Carnitas
    ('14990e85-0d90-467c-ad9d-362e6ed4f1cd'::uuid, '35f00299-7175-44f1-9f07-cd33beb063ff', 4.2000::numeric), -- Super Quesadilla Carnitas
    ('14990e85-0d90-467c-ad9d-362e6ed4f1cd'::uuid, '047a1e01-f69c-428f-ad8b-1d052b3067f5', 4.2000::numeric), -- Plato Carnitas
    ('14990e85-0d90-467c-ad9d-362e6ed4f1cd'::uuid, 'a7cad89d-2deb-427f-a296-16e5db79f569', 4.2000::numeric), -- Super Nachos Carnitas
    -- 319W Buche 6 oz -> 4.3000 oz (7 filas)
    ('baac1d41-3b80-4f80-acfc-7a19f46e03c2'::uuid, 'b9446753-0370-450e-8a00-f71c08f32de0', 4.3000::numeric), -- Burrito Buche
    ('baac1d41-3b80-4f80-acfc-7a19f46e03c2'::uuid, 'ee9611d7-484e-4d82-abe3-533c3541de64', 4.3000::numeric), -- Super Burrito Buche
    ('baac1d41-3b80-4f80-acfc-7a19f46e03c2'::uuid, '7bea2551-2c99-45a8-8a0a-10c9ec18a331', 4.3000::numeric), -- Torta Buche
    ('baac1d41-3b80-4f80-acfc-7a19f46e03c2'::uuid, 'd192e2ed-9104-44f6-be8d-958cd46a6aee', 4.3000::numeric), -- Quesadilla Buche
    ('baac1d41-3b80-4f80-acfc-7a19f46e03c2'::uuid, 'f17dad67-db2b-4ac5-a93f-988a90fe888c', 4.3000::numeric), -- Super Quesadilla Buche
    ('baac1d41-3b80-4f80-acfc-7a19f46e03c2'::uuid, 'b4ece60e-e4ca-44ca-888f-39bd69a189f5', 4.3000::numeric), -- Plato Buche
    ('baac1d41-3b80-4f80-acfc-7a19f46e03c2'::uuid, '5df60269-099b-4353-b16e-764ea848327f', 4.3000::numeric), -- Super Nachos Buche
    -- 321W Chorizo 8 oz -> 4.4000 oz (7 filas)
    ('1e4c43b6-4e1b-4e51-8617-e127b89467f1'::uuid, 'fc53f549-bb27-48b0-ad79-361aef3445e8', 4.4000::numeric), -- Burrito Chorizo
    ('1e4c43b6-4e1b-4e51-8617-e127b89467f1'::uuid, '90aee6ad-1b68-47d7-af52-128a8a6245b6', 4.4000::numeric), -- Super Burrito Chorizo
    ('1e4c43b6-4e1b-4e51-8617-e127b89467f1'::uuid, 'edbfab34-21ea-4f22-8b23-d4bdc0c3ebf9', 4.4000::numeric), -- Torta Chorizo
    ('1e4c43b6-4e1b-4e51-8617-e127b89467f1'::uuid, '0e9e6a44-98f7-40ad-8dfa-e6f682b3c14f', 4.4000::numeric), -- Quesadilla Chorizo
    ('1e4c43b6-4e1b-4e51-8617-e127b89467f1'::uuid, 'b15262cd-a199-469c-a74c-c032b81b4d45', 4.4000::numeric), -- Super Quesadilla Chorizo
    ('1e4c43b6-4e1b-4e51-8617-e127b89467f1'::uuid, 'ad4872b5-6bcf-4a59-8449-99296a715a5e', 4.4000::numeric), -- Plato Chorizo
    ('1e4c43b6-4e1b-4e51-8617-e127b89467f1'::uuid, 'fc4e3ab4-edba-4cec-bd38-892a3c8806ae', 4.4000::numeric)  -- Super Nachos Chorizo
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
-- 2C. RECETAS 8 CARNES — DOBLE CUCHARA GRANDE (2 x 6 fl oz: Meat Only Burrito / S.Burrito)
--     16 filas exactas (2 por proteína)
-- -------------------------------------------------------------------------------------
WITH meat_double_large_scoop (inventory_item_id, toast_menu_item_guid, target_oz) AS (
  VALUES
    -- 009W Carne Asada -> 8.8000 oz
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '0044c4e2-9736-4fc3-a7e1-f315ee76def4',  8.8000::numeric), -- Meat Only Burrito Asada
    ('fab9d589-8ae8-4381-87da-85f836068996'::uuid, '2fa0875b-b503-42ef-b54a-f0031d4cdd1d',  8.8000::numeric), -- Meat Only Super Burrito Asada
    -- 015W Pollo -> 8.8000 oz
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, '26b9f09e-975c-45ca-a1ec-37b6f21bcef4',  8.8000::numeric), -- Meat Only Burrito Pollo
    ('4ea7ef9c-986e-4fc1-a363-7200ca558aab'::uuid, 'c6146b6d-e7e4-412b-a18a-d0c716daa06d',  8.8000::numeric), -- Meat Only Super Burrito Pollo
    -- 010W Pastor -> 10.2000 oz
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, '656b4a82-c240-42b7-916a-5ed277302d8b', 10.2000::numeric), -- Meat Only Burrito Pastor
    ('ad7e3703-2701-4a05-aa97-77866c8c717e'::uuid, '783606cf-1d1e-4db8-a650-335f172e7c22', 10.2000::numeric), -- Meat Only Super Burrito Pastor
    -- 011W Cabeza -> 9.6000 oz
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, 'fbcf7e6a-7a28-4096-b3b6-0fb891a32f59',  9.6000::numeric), -- Meat Only Burrito Cabeza
    ('511e341b-ca42-44ed-89df-a4a84b51a619'::uuid, 'ad954902-1b5b-4410-a753-8189943d1a6b',  9.6000::numeric), -- Meat Only Super Burrito Cabeza
    -- 012W Lengua -> 9.8000 oz
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, 'c07ff218-a168-4018-b320-7fc0a95ded0d',  9.8000::numeric), -- Meat Only Burrito Lengua
    ('0fb87578-1185-41a9-a318-97428db20a5d'::uuid, '97ce7494-f2af-4f3e-b409-a82e75af7a9c',  9.8000::numeric), -- Meat Only Super Burrito Lengua
    -- 320W Carnitas 6 oz -> 8.4000 oz
    ('14990e85-0d90-467c-ad9d-362e6ed4f1cd'::uuid, '3acb651b-5c6b-401c-8184-6926a3c5e8ba',  8.4000::numeric), -- Meat Only Burrito Carnitas
    ('14990e85-0d90-467c-ad9d-362e6ed4f1cd'::uuid, 'e9fc7e2d-3a03-4893-9c1c-26d427197948',  8.4000::numeric), -- Meat Only Super Burrito Carnitas
    -- 319W Buche 6 oz -> 8.6000 oz
    ('baac1d41-3b80-4f80-acfc-7a19f46e03c2'::uuid, '9b5d5816-d4cf-46c3-9f10-fe90917451ac',  8.6000::numeric), -- Meat Only Burrito Buche
    ('baac1d41-3b80-4f80-acfc-7a19f46e03c2'::uuid, 'b39efc41-079f-4b10-9433-517651602790',  8.6000::numeric), -- Meat Only Super Burrito Buche
    -- 321W Chorizo 8 oz -> 8.8000 oz
    ('1e4c43b6-4e1b-4e51-8617-e127b89467f1'::uuid, '3724a519-a978-4e94-b15f-efc613e69810',  8.8000::numeric), -- Meat Only Burrito Chorizo
    ('1e4c43b6-4e1b-4e51-8617-e127b89467f1'::uuid, 'c38f2ecb-26f5-4525-9bbf-9f5467ef7630',  8.8000::numeric)  -- Meat Only Super Burrito Chorizo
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
-- 2D. RECETAS DESAYUNOS CARNE ASADA (2 x 1.5 fl oz = 2.0000 oz) — 4 filas exactas
--     (3 filas de 4 oz type='raw' Chorizo Desayuno y 11 filas lb/oz catering/fiesta INTACTAS)
-- -------------------------------------------------------------------------------------
UPDATE public.recipes
SET quantity = 2.0000,
    unit = 'oz'
WHERE inventory_item_id = 'fab9d589-8ae8-4381-87da-85f836068996'::uuid -- 009W Carne Asada
  AND toast_menu_item_guid IN (
    'f7d9df3e-ec18-4b64-98e0-27bbf4df96db', -- Burrito Huevos con Asada
    'ceeddb23-32d7-40b6-8e31-d89ebc388ef1', -- Huevos con Asada
    'fada64bc-7bf0-43a1-b245-3c57ff50a240', -- Torta de Huevo/Asada
    '4e3f7e0c-ac55-44ea-a3be-4d8849ab1ff9'  -- Torta Huevos con Asada
  )
  AND (quantity IS DISTINCT FROM 2.0000 OR unit IS DISTINCT FROM 'oz');

-- -------------------------------------------------------------------------------------
-- 3. RECETAS 020W ARROZ (cuchara 6 fl oz = 4.6000 oz; media = 2.3000; 1.5 fl oz = 1.1500)
--    54 filas actualizadas + 1 contraparte idempotente en Solo Frijol; 7 filas lb INTACTAS
-- -------------------------------------------------------------------------------------

-- 3A. Cuchara completa 6 fl oz = 4.6000 oz (45 estándar + Rice Side + Solo Arroz [Mod] delta = 47 filas)
UPDATE public.recipes
SET quantity = 4.6000,
    unit = 'oz'
WHERE inventory_item_id = 'a1bbc13a-a481-4b7f-a5c6-8a44a96ad562'::uuid -- 020W Arroz
  AND toast_menu_item_guid IN (
    -- Burritos (11: 8 carnes + Rice/Beans + Beans/Cheese/Rice + Vegetariano)
    '73072ff7-119f-48d6-bc7c-98f512543af8', -- Burrito Asada
    'b9446753-0370-450e-8a00-f71c08f32de0', -- Burrito Buche
    'c4122feb-cec7-4e81-b8e2-bf5d4fc1a82d', -- Burrito Cabeza
    '95dbfc24-0f18-4f81-9ba4-dc18516f2d42', -- Burrito Carnitas
    'fc53f549-bb27-48b0-ad79-361aef3445e8', -- Burrito Chorizo
    '242d962e-efea-426b-a15a-7d33e59b84d0', -- Burrito Lengua
    '18e3299c-b6b5-47ec-8d96-0fc0eef11152', -- Burrito Pastor
    '26f02c1b-e7ad-4a9e-9650-9219ca8a928b', -- Burrito Pollo
    'fc3fdaa6-3e69-4064-8403-138be109f553', -- Burrito Rice/Beans (1 scoop Arroz + 2 scoops Frijol)
    '22dd2000-0e44-4639-bcc0-5ac10d03c290', -- Burrito Beans/Cheese/Rice
    '9dabcfaf-5cb7-413c-95c0-4a20d88155c7', -- Burrito Vegetariano
    -- Burritos Desayuno (6)
    'f7d9df3e-ec18-4b64-98e0-27bbf4df96db', -- Burrito Huevos con Asada
    'a3a43c21-cffe-4cbe-81d4-7afda41b724d', -- Burrito Huevos con Chorizo
    '4023f4c1-479b-4a48-86ee-9ef92e738155', -- Burrito Huevos con Jamon
    '31fdbdcc-29d2-4b07-96df-b0bfba3f0ca9', -- Burrito Huevos con Queso
    '4e3af17b-2b47-43f1-9e7e-83a1de64a0f4', -- Burrito Huevos con Salchicha
    'e5656aba-78fb-4265-be6c-8c8ec3956148', -- Burrito Huevos Mexicana
    -- Super Burritos (10: 8 carnes + Beans/Rice/Cheese + Vegetariano)
    '4d6a6144-b287-42c2-9bc1-46b3e463129c', -- Super Burrito Asada
    'ee9611d7-484e-4d82-abe3-533c3541de64', -- Super Burrito Buche
    '7863f8e5-1001-4874-83fa-1bb9df40056e', -- Super Burrito Cabeza
    '12fe9d32-b04b-48fe-8fb3-01c83c8b64e4', -- Super Burrito Carnitas
    '90aee6ad-1b68-47d7-af52-128a8a6245b6', -- Super Burrito Chorizo
    '6b677dba-e30b-422e-992e-d9912ab44237', -- Super Burrito Lengua
    '4d8edca4-1b4d-4199-b0b8-ece152c962fe', -- Super Burrito Pastor
    '63afa0a7-6e96-45b4-988d-cf8286677846', -- Super Burrito Pollo
    '0aa2742b-6a87-4881-b305-0a71693dfa1f', -- Super Burrito Beans/Rice/Cheese
    'dc914aa7-ed66-4d21-ae3f-8fac731c217a', -- Super Burrito Vegetariano
    -- Platos (10)
    '11e7872a-4989-458c-8ede-793535139908', -- Plato Asada
    'b4ece60e-e4ca-44ca-888f-39bd69a189f5', -- Plato Buche
    '7981b16d-8213-497d-83aa-ecf6e0a18625', -- Plato Cabeza
    '047a1e01-f69c-428f-ad8b-1d052b3067f5', -- Plato Carnitas
    'ad4872b5-6bcf-4a59-8449-99296a715a5e', -- Plato Chorizo
    '882bd70d-9356-48ec-980e-70b0b0b6f9cd', -- Plato Jamon
    '1c143253-1389-4b7d-9122-eef1f5ffcca8', -- Plato Lengua
    '4354b1bf-644c-4c8d-b09c-0163f6982eee', -- Plato Milanesa
    'a77c05f7-e934-4f64-b1b8-fac2deb4d725', -- Plato Pastor
    'a9af332a-47bf-4525-be0a-a0b4319a087f', -- Plato Pollo
    -- Platos Desayuno (6)
    'dfd766cc-3d92-4278-914f-f6b688a99747', -- Huevos a la Mexicana
    'ceeddb23-32d7-40b6-8e31-d89ebc388ef1', -- Huevos con Asada
    '4712873a-4981-40ca-a929-33f60645bd69', -- Huevos con Chorizo
    '24641f78-3f9c-4752-a43e-8d7f7d1ff94f', -- Huevos con Jamon
    '2c0b6c17-593b-4dfc-b6ba-9915aae82131', -- Huevos con Salchicha
    '4546e8ab-5ce8-496e-b643-ef52f4edebd1', -- Huevos Rancheros
    -- Combos, Sides y Modificador Solo Arroz (4)
    'e5bb7d3e-2a4c-4293-86a8-6b2ccae940ad', -- Taco Plate
    '7ec91ecd-9e8a-4062-aa4f-a62e0b845e9a', -- Side Order Beans/Rice
    '0c31b57e-7897-4d8f-a864-73488087d602', -- Rice (Side Orders — confirmado 1 cuchara 6 fl oz = 4.6 oz)
    '67fc8644-53e6-419b-87ec-7bf21983d385'  -- Solo Arroz (In Store) [Mod] (+1 scoop sobre base Plato = 9.2 oz total)
  )
  AND (quantity IS DISTINCT FROM 4.6000 OR unit IS DISTINCT FROM 'oz');

-- 3B. Poco Arroz (2 mods) -> -2.3000 oz (media cuchara 6 fl oz)
UPDATE public.recipes
SET quantity = -2.3000,
    unit = 'oz'
WHERE inventory_item_id = 'a1bbc13a-a481-4b7f-a5c6-8a44a96ad562'::uuid -- 020W Arroz
  AND toast_menu_item_guid IN (
    'd7bdcc38-d2cd-4a6d-b914-9abfd3a3fdee', -- Poco Arroz [Mod S.Burrito Condiments]
    'ac3bf1b9-2c18-47f8-b805-70e175fafb5e'  -- Poco Arroz [Mod Burrito Condiments]
  )
  AND (quantity IS DISTINCT FROM -2.3000 OR unit IS DISTINCT FROM 'oz');

-- 3C. Extra Arroz 3 oz [Mod S.Nachos Extras] (antes 6 oz defectuoso) -> 2.3000 oz (media cuchara 6 fl oz)
UPDATE public.recipes
SET quantity = 2.3000,
    unit = 'oz'
WHERE inventory_item_id = 'a1bbc13a-a481-4b7f-a5c6-8a44a96ad562'::uuid -- 020W Arroz
  AND toast_menu_item_guid = '547a191b-a3ad-44c5-bf7d-475c82024b77'    -- Extra Arroz 3 oz [Mod]
  AND (quantity IS DISTINCT FROM 2.3000 OR unit IS DISTINCT FROM 'oz');

-- 3D. Arroz cuchara 1.5 fl oz (4.6 / 4 = 1.1500 oz proporcional por densidad) — 4 filas exactas
UPDATE public.recipes
SET quantity = 1.1500,
    unit = 'oz'
WHERE inventory_item_id = 'a1bbc13a-a481-4b7f-a5c6-8a44a96ad562'::uuid -- 020W Arroz
  AND toast_menu_item_guid IN (
    '2f30c08f-04d3-447e-afa1-85be01e837ef', -- Extra Arroz 1.5 oz (In Store) [Mod Taco Extras]
    '7b591175-fa2c-455a-83cf-2627cd11fcad', -- Taco Vegetariano
    '5bcb26d6-53ee-4c9c-9f72-bf66faba53bd', -- Taco Vegetariano [Mod Taco Plate Choices]
    'a1e7c9fa-0718-4b6e-b0b3-076be91d12d0'  -- Torta Vegetariana
  )
  AND (quantity IS DISTINCT FROM 1.1500 OR unit IS DISTINCT FROM 'oz');

-- 3E. Contraparte idempotente en `Solo Frijol (In Store)` [Mod]: -4.6000 oz de 020W Arroz
--     (cancela la cuchara base de arroz del Plato cuando el cliente pide Solo Frijol)
UPDATE public.recipes
SET quantity = -4.6000,
    unit = 'oz',
    type = 'food'
WHERE inventory_item_id = 'a1bbc13a-a481-4b7f-a5c6-8a44a96ad562'::uuid -- 020W Arroz
  AND toast_menu_item_guid = 'bc5f746a-7ddb-4b90-907e-774539902098'    -- Solo Frijol (In Store)
  AND (quantity IS DISTINCT FROM -4.6000 OR unit IS DISTINCT FROM 'oz' OR COALESCE(type, 'food') IS DISTINCT FROM 'food');

INSERT INTO public.recipes (toast_menu_item_guid, inventory_item_id, quantity, unit, type)
SELECT
  'bc5f746a-7ddb-4b90-907e-774539902098',       -- Solo Frijol (In Store)
  'a1bbc13a-a481-4b7f-a5c6-8a44a96ad562'::uuid, -- 020W Arroz
  -4.6000,
  'oz',
  'food'
WHERE NOT EXISTS (
  SELECT 1
  FROM public.recipes AS existing
  WHERE existing.toast_menu_item_guid = 'bc5f746a-7ddb-4b90-907e-774539902098'
    AND existing.inventory_item_id = 'a1bbc13a-a481-4b7f-a5c6-8a44a96ad562'::uuid
);

-- -------------------------------------------------------------------------------------
-- 4. RECETAS 022W FRIJOL MOLIDO (cuchara 4 fl oz = 5.0000 oz; media = 2.5000; doble = 10.0000)
--    + 026W QUESO RAYADO en `Burrito Beans/Cheese` (5.0 -> 6.0000 oz)
--    86 filas 022W actualizadas + 1 contraparte idempotente en Solo Arroz + 1 fila 026W;
--    7 filas Catering lb 022W y 3 filas 021W Frijol Entero INTACTAS
-- -------------------------------------------------------------------------------------

-- 4A. Cuchara completa 4 fl oz = 5.0000 oz (44 estándar + Solo Frijol [Mod] delta = 45 filas)
UPDATE public.recipes
SET quantity = 5.0000,
    unit = 'oz'
WHERE inventory_item_id = '557d9414-c769-4399-a6cc-15bb81cba85f'::uuid -- 022W Frijol Molido
  AND toast_menu_item_guid IN (
    -- Burritos (10: 8 carnes + Beans/Cheese/Rice + Vegetariano; excl. Beans/Cheese y Rice/Beans que llevan 2 scoops)
    '73072ff7-119f-48d6-bc7c-98f512543af8', -- Burrito Asada
    'b9446753-0370-450e-8a00-f71c08f32de0', -- Burrito Buche
    'c4122feb-cec7-4e81-b8e2-bf5d4fc1a82d', -- Burrito Cabeza
    '95dbfc24-0f18-4f81-9ba4-dc18516f2d42', -- Burrito Carnitas
    'fc53f549-bb27-48b0-ad79-361aef3445e8', -- Burrito Chorizo
    '242d962e-efea-426b-a15a-7d33e59b84d0', -- Burrito Lengua
    '18e3299c-b6b5-47ec-8d96-0fc0eef11152', -- Burrito Pastor
    '26f02c1b-e7ad-4a9e-9650-9219ca8a928b', -- Burrito Pollo
    '22dd2000-0e44-4639-bcc0-5ac10d03c290', -- Burrito Beans/Cheese/Rice
    '9dabcfaf-5cb7-413c-95c0-4a20d88155c7', -- Burrito Vegetariano
    -- Burritos Desayuno (6)
    'f7d9df3e-ec18-4b64-98e0-27bbf4df96db', -- Burrito Huevos con Asada
    'a3a43c21-cffe-4cbe-81d4-7afda41b724d', -- Burrito Huevos con Chorizo
    '4023f4c1-479b-4a48-86ee-9ef92e738155', -- Burrito Huevos con Jamon
    '31fdbdcc-29d2-4b07-96df-b0bfba3f0ca9', -- Burrito Huevos con Queso
    '4e3af17b-2b47-43f1-9e7e-83a1de64a0f4', -- Burrito Huevos con Salchicha
    'e5656aba-78fb-4265-be6c-8c8ec3956148', -- Burrito Huevos Mexicana
    -- Super Burritos (10: 8 carnes + Beans/Rice/Cheese + Vegetariano)
    '4d6a6144-b287-42c2-9bc1-46b3e463129c', -- Super Burrito Asada
    'ee9611d7-484e-4d82-abe3-533c3541de64', -- Super Burrito Buche
    '7863f8e5-1001-4874-83fa-1bb9df40056e', -- Super Burrito Cabeza
    '12fe9d32-b04b-48fe-8fb3-01c83c8b64e4', -- Super Burrito Carnitas
    '90aee6ad-1b68-47d7-af52-128a8a6245b6', -- Super Burrito Chorizo
    '6b677dba-e30b-422e-992e-d9912ab44237', -- Super Burrito Lengua
    '4d8edca4-1b4d-4199-b0b8-ece152c962fe', -- Super Burrito Pastor
    '63afa0a7-6e96-45b4-988d-cf8286677846', -- Super Burrito Pollo
    '0aa2742b-6a87-4881-b305-0a71693dfa1f', -- Super Burrito Beans/Rice/Cheese
    'dc914aa7-ed66-4d21-ae3f-8fac731c217a', -- Super Burrito Vegetariano
    -- Platos (10)
    '11e7872a-4989-458c-8ede-793535139908', -- Plato Asada
    'b4ece60e-e4ca-44ca-888f-39bd69a189f5', -- Plato Buche
    '7981b16d-8213-497d-83aa-ecf6e0a18625', -- Plato Cabeza
    '047a1e01-f69c-428f-ad8b-1d052b3067f5', -- Plato Carnitas
    'ad4872b5-6bcf-4a59-8449-99296a715a5e', -- Plato Chorizo
    '882bd70d-9356-48ec-980e-70b0b0b6f9cd', -- Plato Jamon
    '1c143253-1389-4b7d-9122-eef1f5ffcca8', -- Plato Lengua
    '4354b1bf-644c-4c8d-b09c-0163f6982eee', -- Plato Milanesa
    'a77c05f7-e934-4f64-b1b8-fac2deb4d725', -- Plato Pastor
    'a9af332a-47bf-4525-be0a-a0b4319a087f', -- Plato Pollo
    -- Platos Desayuno (6)
    'dfd766cc-3d92-4278-914f-f6b688a99747', -- Huevos a la Mexicana
    'ceeddb23-32d7-40b6-8e31-d89ebc388ef1', -- Huevos con Asada
    '4712873a-4981-40ca-a929-33f60645bd69', -- Huevos con Chorizo
    '24641f78-3f9c-4752-a43e-8d7f7d1ff94f', -- Huevos con Jamon
    '2c0b6c17-593b-4dfc-b6ba-9915aae82131', -- Huevos con Salchicha
    '4546e8ab-5ce8-496e-b643-ef52f4edebd1', -- Huevos Rancheros
    -- Combos, Sides y Modificador Solo Frijol (3)
    'e5bb7d3e-2a4c-4293-86a8-6b2ccae940ad', -- Taco Plate
    '7ec91ecd-9e8a-4062-aa4f-a62e0b845e9a', -- Side Order Beans/Rice
    'bc5f746a-7ddb-4b90-907e-774539902098'  -- Solo Frijol (In Store) [Mod] (+1 scoop sobre base Plato = 10.0 oz total)
  )
  AND (quantity IS DISTINCT FROM 5.0000 OR unit IS DISTINCT FROM 'oz');

-- 4B. Doble cuchara 4 fl oz (2 x 5.0 = 10.0000 oz) — 3 platillos exactos
UPDATE public.recipes
SET quantity = 10.0000,
    unit = 'oz'
WHERE inventory_item_id = '557d9414-c769-4399-a6cc-15bb81cba85f'::uuid -- 022W Frijol Molido
  AND toast_menu_item_guid IN (
    '17957b49-2c20-40fb-a3cc-a28fae7172fb', -- Burrito Beans/Cheese (2 scoops frijol + 6 oz queso)
    'fc3fdaa6-3e69-4064-8403-138be109f553', -- Burrito Rice/Beans (Prep Sheet oficial: 2 scoops frijol + 1 scoop arroz)
    'a41acfa9-e4dc-4471-88d7-9250017c286a'  -- Beans (Side Orders, vaso 8 fl oz = 2 x 4 fl oz)
  )
  AND (quantity IS DISTINCT FROM 10.0000 OR unit IS DISTINCT FROM 'oz');

-- 4C. `Burrito Beans/Cheese` — 026W Queso Rayado (Monterey Jack): 5.0 -> 6.0000 oz (confirmado por Carlos y Prep Sheet)
UPDATE public.recipes
SET quantity = 6.0000,
    unit = 'oz'
WHERE inventory_item_id = '525a859d-9f16-477b-9a30-a56abeb4ec14'::uuid -- 026W Queso Rayado
  AND toast_menu_item_guid = '17957b49-2c20-40fb-a3cc-a28fae7172fb'    -- Burrito Beans/Cheese
  AND (quantity IS DISTINCT FROM 6.0000 OR unit IS DISTINCT FROM 'oz');

-- 4D. Media cuchara 4 fl oz = 2.5000 oz (ALL 10 Sopes + ALL 20 Tortas + Pan Tostado +
--     Taco Vegetariano x2 + Extra Frijol 1.5 oz x2 + Extra Frijol 3 oz [Mod] = 36 filas exactas)
UPDATE public.recipes
SET quantity = 2.5000,
    unit = 'oz'
WHERE inventory_item_id = '557d9414-c769-4399-a6cc-15bb81cba85f'::uuid -- 022W Frijol Molido
  AND toast_menu_item_guid IN (
    -- Sopes (10)
    'a252d46d-e383-40a0-870a-3e9c39238786', -- Sope Asada
    '72477cb1-abff-445b-93d7-90f9d09a57b6', -- Sope Buche
    '94210959-8338-410e-9598-9c5ba95d206c', -- Sope Cabeza
    '09839366-98a7-4104-a241-3bb5b2904d93', -- Sope Carnitas
    '43060b97-bb7c-4648-96f8-285dae886c98', -- Sope Chorizo
    '499242f7-0536-4cdf-9a73-e9f2daba41f8', -- Sope Frijol
    'd5744409-97a9-4404-ad04-039b53c7590b', -- Sope Lengua
    '30f17c92-756e-4933-9009-0beb5254bb14', -- Sope Pastor
    'eca5a477-d8e4-4156-b692-c353f72b7ab4', -- Sope Pollo
    '776901c9-f2a6-4f77-8c4b-1f8911d7ccf3', -- Sope Queso
    -- Tortas + Pan Tostado con Fri/Que (21)
    'd40d5c8b-fad4-4de0-afbb-f0c7c9e6a589', -- Pan Tostado con Fri/Que
    '51ee8f16-2912-427d-8d79-834424ef841e', -- Torta Asada
    '7bea2551-2c99-45a8-8a0a-10c9ec18a331', -- Torta Buche
    '206a615f-422f-4783-a571-9ef35db0f54e', -- Torta Cabeza
    '3dd7d3b5-97fa-41e1-ae16-e4e9608194c8', -- Torta Carnitas
    'edbfab34-21ea-4f22-8b23-d4bdc0c3ebf9', -- Torta Chorizo
    '8bac2d2c-9ef7-45a4-8223-3419be7f28f9', -- Torta Cubana
    '0159ee8f-8c50-4263-a253-13db2013d069', -- Torta de Huevo
    'fada64bc-7bf0-43a1-b245-3c57ff50a240', -- Torta de Huevo/Asada
    '4e3f7e0c-ac55-44ea-a3be-4d8849ab1ff9', -- Torta Huevos con Asada
    'a0e3e9c6-eec2-40b7-b661-d775944f4e2d', -- Torta Huevos con Chorizo
    'f537638e-f8b9-45d6-94e0-f47a6228a7e4', -- Torta Huevos con Jamon (In Store)
    '9cf92eed-446d-4b79-844a-a797c751d55c', -- Torta Huevos con Jamon (Toast Breakfast)
    'c67941e9-2a6b-4133-ad1e-3e51b951daab', -- Torta Jamon
    '7c947000-df49-4bd5-be81-94dc6a93a1b4', -- Torta Lengua
    'd00fa5ce-281d-4c14-9dd2-cc97a784478a', -- Torta Milanesa
    '8d687908-3279-4da8-aca0-c4919e62a3eb', -- Torta Pastor
    'f5e74167-8f0f-4171-824e-5fa198bb5f95', -- Torta Pollo
    'b4156466-f837-4a08-9547-5c4427010dc7', -- Torta Queso
    '6b60fcd4-2dd7-469f-98a3-82068dc650c7', -- Torta Salchicha
    'a1e7c9fa-0718-4b6e-b0b3-076be91d12d0', -- Torta Vegetariana
    -- Tacos Vegetarianos y Extras Frijol media cuchara (5)
    '7b591175-fa2c-455a-83cf-2627cd11fcad', -- Taco Vegetariano
    '5bcb26d6-53ee-4c9c-9f72-bf66faba53bd', -- Taco Vegetariano [Mod Taco Plate Choices]
    'be792a2b-e8a2-4784-8559-1c371458322f', -- Extra Frijol 1.5 oz (In Store) [Mod Sope Extras]
    '4550353c-0d73-41d2-a175-bab3492bd3af', -- Extra Frijol 1.5 oz (In Store) [Mod Taco Extras]
    '54ef75a8-37fa-4ad0-8b2c-197e5766d035'  -- Extra Frijol 3 oz [Mod S.Nachos Extras]
  )
  AND (quantity IS DISTINCT FROM 2.5000 OR unit IS DISTINCT FROM 'oz');

-- 4E. Poco Frijol (2 mods) -> -2.5000 oz (media cuchara 4 fl oz)
UPDATE public.recipes
SET quantity = -2.5000,
    unit = 'oz'
WHERE inventory_item_id = '557d9414-c769-4399-a6cc-15bb81cba85f'::uuid -- 022W Frijol Molido
  AND toast_menu_item_guid IN (
    '3364472e-8e50-4a44-89e8-fe204a5fb643', -- Poco Frijol [Mod S.Burrito Condiments]
    'c314ebc4-5aeb-4376-92ac-11a3d7ee8de5'  -- Poco Frijol [Mod Burrito Condiments]
  )
  AND (quantity IS DISTINCT FROM -2.5000 OR unit IS DISTINCT FROM 'oz');

-- 4F. Contraparte idempotente en `Solo Arroz (In Store)` [Mod]: -5.0000 oz de 022W Frijol Molido
--     (cancela la cuchara base de frijol del Plato cuando el cliente pide Solo Arroz)
UPDATE public.recipes
SET quantity = -5.0000,
    unit = 'oz',
    type = 'food'
WHERE inventory_item_id = '557d9414-c769-4399-a6cc-15bb81cba85f'::uuid -- 022W Frijol Molido
  AND toast_menu_item_guid = '67fc8644-53e6-419b-87ec-7bf21983d385'    -- Solo Arroz (In Store)
  AND (quantity IS DISTINCT FROM -5.0000 OR unit IS DISTINCT FROM 'oz' OR COALESCE(type, 'food') IS DISTINCT FROM 'food');

INSERT INTO public.recipes (toast_menu_item_guid, inventory_item_id, quantity, unit, type)
SELECT
  '67fc8644-53e6-419b-87ec-7bf21983d385',       -- Solo Arroz (In Store)
  '557d9414-c769-4399-a6cc-15bb81cba85f'::uuid, -- 022W Frijol Molido
  -5.0000,
  'oz',
  'food'
WHERE NOT EXISTS (
  SELECT 1
  FROM public.recipes AS existing
  WHERE existing.toast_menu_item_guid = '67fc8644-53e6-419b-87ec-7bf21983d385'
    AND existing.inventory_item_id = '557d9414-c769-4399-a6cc-15bb81cba85f'::uuid
);

-- -------------------------------------------------------------------------------------
-- 5. HIGIENE DE ALERTAS PRE-CALIBRACIÓN Y CACHÉ RECIENTE DE FOOD COST
-- -------------------------------------------------------------------------------------

-- 5A. Cerrar (sin borrar historial) alertas abiertas pre-calibración en `portion_control_alerts`
UPDATE public.portion_control_alerts
SET status = 'resolved',
    is_overdue = false,
    resolved_at = COALESCE(resolved_at, NOW()),
    corrective_action_notes = CASE
      WHEN COALESCE(BTRIM(corrective_action_notes), '') = ''
        THEN '[Auto-closed 2026-12-01] Superseded by real-scale scoop & yield calibration (migration 20261202034000).'
      ELSE corrective_action_notes || E'\n[Auto-closed 2026-12-01] Superseded by real-scale scoop & yield calibration (migration 20261202034000).'
    END
WHERE status <> 'resolved'
  AND created_at < '2026-12-02T03:40:00Z'::timestamptz
  AND COALESCE(corrective_action_notes, '') NOT LIKE '%20261202034000%';

-- 5B. Limpiar caché de Food Cost desde `2026-11-23` para recalcular limpiamente con recetas calibradas
DELETE FROM public.food_cost_daily_cache
WHERE business_date >= DATE '2026-11-23';
