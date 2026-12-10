-- ============================================================================
-- Migración: 20261210113500_add_supervisor_priorities_question_required_comment
-- Proyecto: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq)
-- Objetivo:
--   1. Agregar columna `required_comment boolean NOT NULL DEFAULT false` en `public.template_questions`
--      para exigir comentario obligatorio SIEMPRE (incluso al marcar CUMPLE / 100) en preguntas clave.
--   2. Agregar en `supervisor_inspection_v1` (sección 142 `Checklists y Bitácoras`) la pregunta de
--      prioridades operativas actuales (Food Cost, control de porciones y breaks/lunches sin infracciones):
--      - `photo_policy = 'optional'`, `required_photo = false` (CERO fotos obligatorias)
--      - `required_comment = true` (comentario obligatorio SIEMPRE, salvo N/A)
--      - 100% bilingüe (ES / EN)
-- ============================================================================

ALTER TABLE public.template_questions
  ADD COLUMN IF NOT EXISTS required_comment boolean NOT NULL DEFAULT false;

INSERT INTO public.template_questions (
  section_id,
  text,
  text_en,
  type,
  weight,
  order_index,
  active,
  required,
  required_photo,
  photo_policy,
  applies_only_drivethru,
  required_comment
)
SELECT
  142,
  'Seguimiento a prioridades operativas: Food Cost, control de porciones y cumplimiento de breaks/lunches sin infracciones',
  'Operational priorities review: Food Cost, portion control, and meal/rest breaks compliance (zero infractions)',
  'compliance',
  1,
  4,
  true,
  true,
  false,
  'optional',
  false,
  true
WHERE NOT EXISTS (
  SELECT 1
  FROM public.template_questions
  WHERE section_id = 142
    AND lower(text) LIKE '%food cost%porciones%breaks%'
    AND active = true
);
