-- ============================================================================
-- Migration: 20261203160500_restore_original_39_supervisor_questions.sql
-- Project: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq)
-- Description:
--   Restores the exact 39 original questions of `supervisor_inspection_v1`
--   (template_id = 88) per Carlos's explicit instruction:
--   - Deactivates (non-destructively) the 6 newly added questions (#1792-#1797).
--   - Reactivates original #1781 ("Uso de guantes negros para limpieza (opcional)").
--   - Preserves bilingual `text_en`/`title_en`, `compliance` type, Drive-Thru
--     `applies_only_drivethru`, and the 3-layer rotating photo policy across the
--     39 original questions (4 always + 9 rotating [4 daily surprise] +
--     10 on_finding + 16 optional [all checklists/service/grooming exempt]).
-- ============================================================================

-- 1. Non-destructively deactivate the 6 added questions
UPDATE public.template_questions
SET active = false,
    required = false,
    required_photo = false,
    photo_policy = 'optional'
WHERE id IN (1792, 1793, 1794, 1795, 1796, 1797);

-- 2. Reactivate original #1781 so all 39 original questions are active
UPDATE public.template_questions
SET active = true,
    required = true,
    required_photo = false,
    photo_policy = 'optional'
WHERE id = 1781;
