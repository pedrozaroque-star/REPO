-- Ajuste de anclas horarias en operating_procedures para las 15 sucursales (2026-12-17)
-- 1) 9 tareas nocturnas Regular (21:00 - 00:30) ancladas a CLOSING para que se ajusten
--    al horario real de cierre de cada tienda (evitando tareas post-cierre en Azusa y
--    adelantos de 5.5-6.5h en LA Broadway / LA Central).
-- 2) Temperaturas y Daily Check (PM) (17:50) anclada a FIXED para permanecer al inicio
--    del turno PM en todas las tiendas sin desplazarse al turno AM.

UPDATE public.operating_procedures
SET overrides = jsonb_set(coalesce(overrides, '{}'::jsonb), '{time_anchor}', '"CLOSING"'::jsonb, true)
WHERE id IN (
  'e99822c9-c6b6-4e3b-b0dd-299c49d28c88', -- 21:00 Lavar Botes y Carros Negros
  '48e83794-8365-4e24-9582-5c3fcfe0bf73', -- 21:00 Lavar Cuarto Frío por Dentro
  '63586800-1c21-41fe-b2e3-8ba55fe5e66a', -- 22:00 Barrer Estacionamiento Nocturno
  'a972bbe2-076e-42af-ba45-b2416ddfbc9c', -- 23:00 Limpiar Lockers y Área de Empleados
  '720bd11e-d968-4632-a468-d2616046e4f4', -- 23:00 Limpieza General de Baños
  '328e9230-46c5-44fb-8136-8055753f20b9', -- 23:30 Lavar Compactadora de Basura
  '020dcda5-8186-40c6-805f-7ccfbdf12770', -- 23:30 Sacar Basura al Contenedor
  '771c066c-fdb4-4d0c-b27b-f3512613ec86', -- 00:00 Retiro de Efectivo (Cash Drop)
  'cf0d9156-8b39-4d23-b173-9db6208b8230'  -- 00:30 Barrer y Trapear Comedor
);

UPDATE public.operating_procedures
SET overrides = jsonb_set(coalesce(overrides, '{}'::jsonb), '{time_anchor}', '"FIXED"'::jsonb, true)
WHERE id = '641a375c-4d1f-40fb-bcb7-59de003aadbe'; -- 17:50 Temperaturas y Daily Check (PM)
