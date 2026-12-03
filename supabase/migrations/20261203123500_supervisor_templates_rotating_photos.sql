-- ============================================================================
-- Migration: 20261203123500_supervisor_templates_rotating_photos.sql
-- Project: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq)
-- Description:
--   1. Adds bilingual columns (`title_en`, `text_en`), 3-layer hybrid photo
--      policy (`photo_policy`: optional | always | rotating | on_finding),
--      and `applies_only_drivethru` to `template_sections` / `template_questions`.
--   2. Standardizes `supervisor_inspection_v1` (template_id = 88) questions to
--      `compliance` (enabling CUMPLE / PARCIAL / NO CUMPLE / N/A uniformly),
--      fixes `100 `F` -> `100 °F`, deactivates contradictory optional black
--      gloves item (non-destructive), marks Drive-Thru items, populates full
--      Spanish/English translations in DB, adds 6 high-impact operational
--      controls (CalCode temps, FIFO, Delivery seals, ice machine, hood/pest,
--      safe/breaks), and configures the 3-layer rotating photo matrix.
-- ============================================================================

-- 1. Additive schema columns (non-destructive)
ALTER TABLE public.template_sections
  ADD COLUMN IF NOT EXISTS title_en text;

ALTER TABLE public.template_questions
  ADD COLUMN IF NOT EXISTS text_en text,
  ADD COLUMN IF NOT EXISTS photo_policy text NOT NULL DEFAULT 'optional',
  ADD COLUMN IF NOT EXISTS applies_only_drivethru boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.template_questions'::regclass
      AND conname = 'template_questions_photo_policy_check'
  ) THEN
    ALTER TABLE public.template_questions
      ADD CONSTRAINT template_questions_photo_policy_check
      CHECK (photo_policy IN ('optional', 'always', 'rotating', 'on_finding'));
  END IF;
END $$;

-- Sync existing required_photo=true questions on non-supervisor templates to 'always'
UPDATE public.template_questions
SET photo_policy = 'always'
WHERE required_photo = true
  AND photo_policy = 'optional'
  AND section_id NOT IN (
    SELECT id FROM public.template_sections WHERE template_id = 88
  );

-- 2. Populate English section titles on supervisor_inspection_v1 (template_id = 88)
UPDATE public.template_sections SET title_en = 'General Cleaning & Bathrooms' WHERE id = 141;
UPDATE public.template_sections SET title_en = 'Customer Service' WHERE id = 137;
UPDATE public.template_sections SET title_en = 'Meat Procedures' WHERE id = 138;
UPDATE public.template_sections SET title_en = 'Tortilla Monitoring' WHERE id = 140;
UPDATE public.template_sections SET title_en = 'Food Preparation' WHERE id = 139;
UPDATE public.template_sections SET title_en = 'Checklists & Logs' WHERE id = 142;
UPDATE public.template_sections SET title_en = 'Personal Grooming' WHERE id = 143;
UPDATE public.template_sections SET title_en = 'Equipment/Stations' WHERE id = 175;

-- 3. Standardize all existing supervisor_inspection_v1 questions to `compliance`
UPDATE public.template_questions
SET type = 'compliance'
WHERE section_id IN (SELECT id FROM public.template_sections WHERE template_id = 88)
  AND type IN ('score_100', 'yes_no');

-- Fix backtick typo in q#1778
UPDATE public.template_questions
SET text = 'Temperatura de agua caliente en lavamanos (100 °F)'
WHERE id = 1778;

-- Deactivate contradictory optional item q#1781 (non-destructive, can be re-enabled in admin)
UPDATE public.template_questions
SET active = false, required = false, required_photo = false, photo_policy = 'optional'
WHERE id = 1781;

-- Mark Drive-Thru only questions (auto-N/A in non-Drive-Thru stores)
UPDATE public.template_questions
SET applies_only_drivethru = true
WHERE id IN (1777, 1791);

-- 4. Populate official English translations (text_en) on all existing 39 questions
UPDATE public.template_questions SET text_en = 'Parking lot and dumpster area clean' WHERE id = 1597;
UPDATE public.template_questions SET text_en = 'Bathrooms stocked and odor-free' WHERE id = 1596;
UPDATE public.template_questions SET text_en = 'Dining area kept clean (floors, tables, chairs, trash cans)' WHERE id = 1783;
UPDATE public.template_questions SET text_en = 'Salsa bar clean and stocked' WHERE id = 1773;
UPDATE public.template_questions SET text_en = 'Soda fountain and agua fresca full and clean' WHERE id = 1775;
UPDATE public.template_questions SET text_en = 'White gloves prohibited for handling cash and cleaning' WHERE id = 1782;
UPDATE public.template_questions SET text_en = 'Red buckets with warm sanitizer' WHERE id = 1594;
UPDATE public.template_questions SET text_en = 'Black gloves for cleaning (optional)' WHERE id = 1781;
UPDATE public.template_questions SET text_en = 'DriveThru windows clean' WHERE id = 1777;

UPDATE public.template_questions SET text_en = 'Greets and says goodbye cordially' WHERE id = 1579;
UPDATE public.template_questions SET text_en = 'Serves with patience and respect' WHERE id = 1580;
UPDATE public.template_questions SET text_en = 'Delivers orders with closing phrase (Your order is ready, Thank you!!)' WHERE id = 1581;
UPDATE public.template_questions SET text_en = 'Avoids personal chats on the line' WHERE id = 1582;
UPDATE public.template_questions SET text_en = 'Immediate attention and delivery of platform orders' WHERE id = 1786;

UPDATE public.template_questions SET text_en = 'Grill clean and residue-free' WHERE id = 1595;
UPDATE public.template_questions SET text_en = 'Controls temperature (420° searing / 300° resting)' WHERE id = 1583;
UPDATE public.template_questions SET text_en = 'Respects meat portions level with the spoon' WHERE id = 1587;
UPDATE public.template_questions SET text_en = 'Drains and flips meats in the service steamers' WHERE id = 1585;
UPDATE public.template_questions SET text_en = 'Cook buche, carnitas and chorizo to order' WHERE id = 1784;
UPDATE public.template_questions SET text_en = 'Controls the amount of cooked meats based on sales demand' WHERE id = 1787;

UPDATE public.template_questions SET text_en = 'Keep tortillas hot' WHERE id = 1591;
UPDATE public.template_questions SET text_en = 'Control tortilla quantity based on demand' WHERE id = 1785;

UPDATE public.template_questions SET text_en = 'Quesadillas hot, not burnt' WHERE id = 1588;
UPDATE public.template_questions SET text_en = 'Mulitas with half-golden tortillas and melted cheese' WHERE id = 1788;
UPDATE public.template_questions SET text_en = 'Tortas with half-toasted bread, with mayo and avocado spread' WHERE id = 1789;
UPDATE public.template_questions SET text_en = 'Burritos well rolled, with soft tortilla, not toasted' WHERE id = 1589;
UPDATE public.template_questions SET text_en = 'Pot beans hot and onions grilled properly' WHERE id = 1774;
UPDATE public.template_questions SET text_en = 'Champurrado pot at correct temperature (LOW)' WHERE id = 1776;
UPDATE public.template_questions SET text_en = 'White gloves usage' WHERE id = 1780;
UPDATE public.template_questions SET text_en = 'In Uber orders, provides the necessary amount of condiments for each order' WHERE id = 1790;
UPDATE public.template_questions SET text_en = 'In DriveThru orders, provides the necessary amount of condiments for each order' WHERE id = 1791;

UPDATE public.template_questions SET text_en = 'Opening/Closing checklist complete' WHERE id = 1598;
UPDATE public.template_questions SET text_en = 'Temperature log up to date' WHERE id = 1599;
UPDATE public.template_questions SET text_en = 'Cleaning logs signed' WHERE id = 1600;

UPDATE public.template_questions SET text_en = 'Uniform clean and complete' WHERE id = 1601;
UPDATE public.template_questions SET text_en = 'Nails short, no jewelry/headphones' WHERE id = 1602;
UPDATE public.template_questions SET text_en = 'Correct use of hat and gloves' WHERE id = 1603;

UPDATE public.template_questions SET text_en = 'Hot water temperature at handwashing sink (100 °F)' WHERE id = 1778;
UPDATE public.template_questions SET text_en = 'Walk-in cooler working and fans clean' WHERE id = 1779;

-- 5. Configure 3-Layer Hybrid Photo Policy on existing active supervisor questions
-- Layer 1: ALWAYS (4 high-impact daily fixed photos + arrival selfie = 5 fixed)
UPDATE public.template_questions
SET photo_policy = 'always', required_photo = true
WHERE id IN (1596, 1773, 1784, 1599);

-- Layer 2: ROTATING (daily surprise pool — 4 selected deterministically per store+day)
UPDATE public.template_questions
SET photo_policy = 'rotating', required_photo = false
WHERE id IN (1597, 1783, 1775, 1594, 1585, 1787, 1785, 1589, 1774, 1600, 1779);

-- Layer 3: ON_FINDING (auto-required whenever marked PARCIAL or NO CUMPLE)
UPDATE public.template_questions
SET photo_policy = 'on_finding', required_photo = false
WHERE id IN (1782, 1777, 1595, 1583, 1587, 1591, 1588, 1788, 1789, 1776, 1780, 1790, 1791, 1598, 1601, 1602, 1603, 1778);

-- Verbal customer service items: OPTIONAL photo (comment required on finding)
UPDATE public.template_questions
SET photo_policy = 'optional', required_photo = false
WHERE id IN (1579, 1580, 1581, 1582, 1786);

-- 6. Add 6 high-impact operational controls (idempotent — zero duplicates)
INSERT INTO public.template_questions (section_id, text, text_en, type, weight, order_index, active, required, required_photo, photo_policy, applies_only_drivethru)
SELECT 139,
       'Verificación con termómetro: línea caliente >= 135 °F y fría/walk-in <= 41 °F',
       'Thermometer spot-check: hot line >= 135 °F and cold/walk-in <= 41 °F',
       'compliance', 1, 9, true, true, false, 'rotating', false
WHERE NOT EXISTS (
  SELECT 1 FROM public.template_questions
  WHERE section_id = 139 AND LOWER(text) LIKE '%135%' AND LOWER(text) LIKE '%41%'
);

INSERT INTO public.template_questions (section_id, text, text_en, type, weight, order_index, active, required, required_photo, photo_policy, applies_only_drivethru)
SELECT 139,
       'Etiquetas FIFO y fechas vigentes en carnes, salsas y preparados',
       'FIFO labels and valid dates on meats, sauces and prepped items',
       'compliance', 1, 10, true, true, false, 'rotating', false
WHERE NOT EXISTS (
  SELECT 1 FROM public.template_questions
  WHERE section_id = 139 AND LOWER(text) LIKE '%fifo%'
);

INSERT INTO public.template_questions (section_id, text, text_en, type, weight, order_index, active, required, required_photo, photo_policy, applies_only_drivethru)
SELECT 139,
       'Órdenes Delivery (Uber/DoorDash/Grubhub) selladas, completas y con ticket verificado',
       'Delivery orders (Uber/DoorDash/Grubhub) sealed, complete and ticket-verified',
       'compliance', 1, 11, true, true, false, 'rotating', false
WHERE NOT EXISTS (
  SELECT 1 FROM public.template_questions
  WHERE section_id = 139 AND LOWER(text) LIKE '%doordash%'
);

INSERT INTO public.template_questions (section_id, text, text_en, type, weight, order_index, active, required, required_photo, photo_policy, applies_only_drivethru)
SELECT 175,
       'Máquina de hielo limpia y libre de moho',
       'Ice machine clean and mold-free',
       'compliance', 1, 2, true, true, false, 'rotating', false
WHERE NOT EXISTS (
  SELECT 1 FROM public.template_questions
  WHERE section_id = 175 AND LOWER(text) LIKE '%hielo%'
);

INSERT INTO public.template_questions (section_id, text, text_en, type, weight, order_index, active, required, required_photo, photo_policy, applies_only_drivethru)
SELECT 175,
       'Campana, filtros, trampa de grasa y control de plagas / puertas cerradas',
       'Hood, filters, grease trap and pest control / back doors closed',
       'compliance', 1, 3, true, true, false, 'rotating', false
WHERE NOT EXISTS (
  SELECT 1 FROM public.template_questions
  WHERE section_id = 175 AND LOWER(text) LIKE '%trampa de grasa%'
);

INSERT INTO public.template_questions (section_id, text, text_en, type, weight, order_index, active, required, required_photo, photo_policy, applies_only_drivethru)
SELECT 142,
       'Control de Caja Fuerte / efectivo y cumplimiento de descansos (breaks) en turno',
       'Safe/cash handling control and shift meal/rest breaks compliance',
       'compliance', 1, 3, true, true, false, 'on_finding', false
WHERE NOT EXISTS (
  SELECT 1 FROM public.template_questions
  WHERE section_id = 142 AND LOWER(text) LIKE '%caja fuerte%'
);
