-- ============================================================================
-- Migration: 20261203125500_refine_supervisor_photo_policies.sql
-- Project: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq)
-- Description:
--   Intelligent, common-sense 3-layer photo classification for all 44 active
--   questions of `supervisor_inspection_v1` (template_id = 88):
--   RULE 1 (Visual Proof): Never force photos for digital checklists/logs,
--     cash/safe/breaks, verbal customer service, employee grooming/privacy, or
--     intangible/in-motion actions.
--   RULE 2 (Always-Present Physical): Only physical areas ALWAYS present on
--     site regardless of customer traffic may be `always` or `rotating` (never
--     force a mandatory surprise photo of a made-to-order dish or Uber order
--     that may not exist during a 10-minute walkthrough!).
--
--   Distribution (44 active):
--   - `always` (4 + selfie): Bathrooms, Salsa bar, Cooked meat volume/steamers,
--     Walk-in cooler & fans.
--   - `rotating` (13 always-present physical areas -> 4 daily surprise photos
--     across 4 distinct sections): Parking/dumpster, Dining room, Soda/aguas,
--     Sanitizer buckets, Drive-Thru windows (DT stores only), Clean grill,
--     Draining/flipping steamers, Tortilla volume, Pot beans/onions,
--     Thermometer 135/41 spot-check, FIFO labels, Ice machine, Hood/grease
--     trap/pest control.
--   - `on_finding` (11 physical/order-dependent items): required ONLY when
--     marked PARCIAL or NO CUMPLE (Cook-to-order buche/carnitas/chorizo,
--     Grill 420/300 temp, Champurrado LOW, Handwash 100°F, Quesadillas,
--     Mulitas, Tortas, Burritos, Delivery sealed/complete, Uber condiments,
--     Drive-Thru condiments).
--   - `optional` (16 items — ZERO photo forced, written note on finding):
--     Checklists & Logs (4/4), Customer Service (5/5), Personal Grooming &
--     Gloves (5), Tortilla heat & Spoon portion in-motion (2).
-- ============================================================================

-- Layer 1: ALWAYS (4 always-present critical physical photos + arrival selfie)
UPDATE public.template_questions
SET photo_policy = 'always', required_photo = true
WHERE id IN (1596, 1773, 1787, 1779);

-- Layer 2: ROTATING (13 always-present physical areas -> 4 surprise photos/day)
UPDATE public.template_questions
SET photo_policy = 'rotating', required_photo = false
WHERE id IN (
  1597, 1783, 1775, 1594, 1777, -- Limpieza (5; #1777 auto-skipped on non-DT stores)
  1595, 1585,                   -- Carnes (2)
  1785,                         -- Tortillas (1)
  1774, 1792, 1793,             -- Alimentos siempre presentes (3)
  1795, 1796                    -- Equipo/Estaciones (2)
);

-- Layer 3: ON_FINDING (11 items -> photo ONLY if supervisor catches a defect)
UPDATE public.template_questions
SET photo_policy = 'on_finding', required_photo = false
WHERE id IN (
  1784,                         -- Buche/carnitas/chorizo al momento (foto si cachan pre-cocido)
  1583, 1776, 1778,             -- Temperaturas de equipo/agua (foto de dial/termómetro si falla)
  1588, 1788, 1789, 1589,       -- Quesadillas, mulitas, tortas, burritos (solo si hay orden mal hecha)
  1794, 1790, 1791              -- Delivery sellado, condimentos Uber y DT (solo si hay orden incompleta)
);

-- NO PHOTO REQUIRED: OPTIONAL (16 items -> written note only on finding)
UPDATE public.template_questions
SET photo_policy = 'optional', required_photo = false
WHERE id IN (
  1598, 1599, 1600, 1797,       -- Checklists y Bitácoras (4/4 — ya digitales en SM TEG / nunca efectivo)
  1579, 1580, 1581, 1582, 1786, -- Servicio al Cliente (5/5 — verbal/actitud)
  1601, 1602, 1603, 1782, 1780, -- Aseo Personal y Guantes (5 — privacidad / acción instantánea)
  1591, 1587                    -- Tortillas calientes y porciones en cuchara (táctil / en movimiento)
);
