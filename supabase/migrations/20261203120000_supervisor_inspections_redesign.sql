-- ============================================================================
-- Migration: 20261203120000_supervisor_inspections_redesign.sql
-- Project: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq)
-- Description:
--   Additive, zero-downtime schema, trigger, backfill & RLS hardening for the
--   redesigned Supervisor Inspections module (`/inspecciones`):
--   1. Adds 8th section score (`equipment_score`), findings/failure counters,
--      store correction workflow columns (`correction_status`, `correction_notes`,
--      `correction_photos`, `corrected_by`, `corrected_at`), and `idempotency_key`.
--   2. Backfills `photos_count` where stuck at 0 despite non-empty `photos[]`.
--   3. Attaches `updated_at` trigger via existing `public.update_updated_at_column()`.
--   4. Hardens RLS on `supervisor_inspections`, `inspection_comments`, and
--      `storage.objects` DELETE policy on `checklist-photos`.
-- Note: Online `CREATE INDEX CONCURRENTLY` statements live in companion file
--       `20261203120100_supervisor_inspections_indexes_concurrently.sql` so they
--       run cleanly outside transaction blocks (table size is ~13 MB).
-- ============================================================================

-- 1. Additive columns on public.supervisor_inspections
ALTER TABLE public.supervisor_inspections
  ADD COLUMN IF NOT EXISTS equipment_score integer,
  ADD COLUMN IF NOT EXISTS findings_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS failed_items_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS partial_items_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS correction_status text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS correction_notes text,
  ADD COLUMN IF NOT EXISTS correction_photos text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS corrected_by bigint REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS corrected_at timestamptz,
  ADD COLUMN IF NOT EXISTS idempotency_key text;

-- Safe CHECK constraints (idempotent)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.supervisor_inspections'::regclass
      AND conname = 'supervisor_inspections_correction_status_check'
  ) THEN
    ALTER TABLE public.supervisor_inspections
      ADD CONSTRAINT supervisor_inspections_correction_status_check
      CHECK (correction_status IN ('none', 'action_required', 'corrected', 'verified'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.supervisor_inspections'::regclass
      AND conname = 'supervisor_inspections_equipment_score_check'
  ) THEN
    ALTER TABLE public.supervisor_inspections
      ADD CONSTRAINT supervisor_inspections_equipment_score_check
      CHECK (equipment_score IS NULL OR (equipment_score >= 0 AND equipment_score <= 100));
  END IF;
END $$;

-- 2. Safe backfill of photos_count (only rows currently 0 with non-empty photos[])
UPDATE public.supervisor_inspections
SET photos_count = COALESCE(array_length(photos, 1), 0)
WHERE COALESCE(photos_count, 0) = 0
  AND COALESCE(array_length(photos, 1), 0) > 0;

-- 3. Attach updated_at trigger on public.supervisor_inspections
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'supervisor_inspections'
      AND t.tgname = 'trg_supervisor_inspections_updated_at'
      AND NOT t.tgisinternal
  ) THEN
    CREATE TRIGGER trg_supervisor_inspections_updated_at
      BEFORE UPDATE ON public.supervisor_inspections
      FOR EACH ROW
      EXECUTE FUNCTION public.update_updated_at_column();
  END IF;
END $$;

-- 4. Harden table privileges & RLS on public.supervisor_inspections
ALTER TABLE public.supervisor_inspections ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.supervisor_inspections FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.supervisor_inspections TO authenticated;
GRANT ALL ON TABLE public.supervisor_inspections TO service_role;

DROP POLICY IF EXISTS "teg_staff_all_supervisor_inspections" ON public.supervisor_inspections;
DROP POLICY IF EXISTS "service_role_all_supervisor_inspections" ON public.supervisor_inspections;
DROP POLICY IF EXISTS "teg_ops_select_supervisor_inspections" ON public.supervisor_inspections;
DROP POLICY IF EXISTS "teg_sup_insert_supervisor_inspections" ON public.supervisor_inspections;
DROP POLICY IF EXISTS "teg_sup_update_supervisor_inspections" ON public.supervisor_inspections;
DROP POLICY IF EXISTS "teg_admin_delete_supervisor_inspections" ON public.supervisor_inspections;

CREATE POLICY "service_role_all_supervisor_inspections"
  ON public.supervisor_inspections
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

CREATE POLICY "teg_ops_select_supervisor_inspections"
  ON public.supervisor_inspections
  FOR SELECT
  TO authenticated
  USING (
    public.teg_staff_role() = ANY (ARRAY[
      'admin',
      'supervisor',
      'regional_manager',
      'manager',
      'gerente',
      'general_manager',
      'asistente',
      'assistant',
      'shift_leader',
      'shift leader',
      'auditor',
      'planificador',
      'raquel'
    ])
  );

CREATE POLICY "teg_sup_insert_supervisor_inspections"
  ON public.supervisor_inspections
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_teg_admin_or_supervisor());

CREATE POLICY "teg_sup_update_supervisor_inspections"
  ON public.supervisor_inspections
  FOR UPDATE
  TO authenticated
  USING (public.is_teg_admin_or_supervisor())
  WITH CHECK (public.is_teg_admin_or_supervisor());

CREATE POLICY "teg_admin_delete_supervisor_inspections"
  ON public.supervisor_inspections
  FOR DELETE
  TO authenticated
  USING (public.teg_staff_role() = 'admin');

-- 5. Harden table privileges & RLS on public.inspection_comments
ALTER TABLE public.inspection_comments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.inspection_comments FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.inspection_comments TO authenticated;
GRANT ALL ON TABLE public.inspection_comments TO service_role;

DROP POLICY IF EXISTS "teg_staff_all_inspection_comments" ON public.inspection_comments;
DROP POLICY IF EXISTS "service_role_all_inspection_comments" ON public.inspection_comments;
DROP POLICY IF EXISTS "teg_ops_select_inspection_comments" ON public.inspection_comments;
DROP POLICY IF EXISTS "teg_sup_insert_inspection_comments" ON public.inspection_comments;
DROP POLICY IF EXISTS "teg_ops_insert_inspection_comments" ON public.inspection_comments;
DROP POLICY IF EXISTS "teg_sup_update_inspection_comments" ON public.inspection_comments;
DROP POLICY IF EXISTS "teg_admin_delete_inspection_comments" ON public.inspection_comments;

CREATE POLICY "service_role_all_inspection_comments"
  ON public.inspection_comments
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

CREATE POLICY "teg_ops_select_inspection_comments"
  ON public.inspection_comments
  FOR SELECT
  TO authenticated
  USING (
    public.teg_staff_role() = ANY (ARRAY[
      'admin',
      'supervisor',
      'regional_manager',
      'manager',
      'gerente',
      'general_manager',
      'asistente',
      'assistant',
      'shift_leader',
      'shift leader',
      'auditor',
      'planificador',
      'raquel'
    ])
  );

-- Operational store staff (incl. managers/assistants reviewing checklists) may insert comments;
-- blocks employee, basecamp, and external_accounting.
CREATE POLICY "teg_ops_insert_inspection_comments"
  ON public.inspection_comments
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.teg_staff_role() = ANY (ARRAY[
      'admin',
      'supervisor',
      'regional_manager',
      'manager',
      'gerente',
      'general_manager',
      'asistente',
      'assistant',
      'shift_leader',
      'shift leader',
      'auditor'
    ])
  );

CREATE POLICY "teg_sup_update_inspection_comments"
  ON public.inspection_comments
  FOR UPDATE
  TO authenticated
  USING (public.is_teg_admin_or_supervisor())
  WITH CHECK (public.is_teg_admin_or_supervisor());

CREATE POLICY "teg_admin_delete_inspection_comments"
  ON public.inspection_comments
  FOR DELETE
  TO authenticated
  USING (public.teg_staff_role() = 'admin');

-- 6. Harden Storage DELETE policy on checklist-photos
--    (Blocks `employee`, `basecamp`, `external_accounting` globally and restricts
--     deletion of inspection evidence prefixes `inspector-evidence/%` and `question-%`
--     strictly to `admin`, `supervisor`, `regional_manager`. Keeps existing INSERT policy
--     untouched to preserve legacy tablet/kiosk uploads.)
DROP POLICY IF EXISTS "teg_staff_delete_checklist_photos" ON storage.objects;
CREATE POLICY "teg_staff_delete_checklist_photos"
  ON storage.objects
  FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'checklist-photos'
    AND (
      CASE
        WHEN name LIKE 'inspector-evidence/%' OR name LIKE 'question-%' THEN
          public.is_teg_admin_or_supervisor()
        ELSE
          public.teg_staff_role() = ANY (ARRAY[
            'admin',
            'supervisor',
            'regional_manager',
            'manager',
            'gerente',
            'general_manager',
            'asistente',
            'assistant',
            'shift_leader',
            'shift leader',
            'auditor',
            'planificador',
            'raquel'
          ])
      END
    )
  );
