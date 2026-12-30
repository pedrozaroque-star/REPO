-- Additive source tracking columns for public.schedules (zero breaking changes, zero generated columns).
-- Tracks real origin of each row so /horarios never displays fake 'RONOS' badges on manual absences
-- and so Planner sync protects RONOS absences & unpublished Week 2 plans.

ALTER TABLE public.schedules
  ADD COLUMN IF NOT EXISTS source text,
  ADD COLUMN IF NOT EXISTS source_updated_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.schedules'::regclass
      AND conname = 'schedules_source_check'
  ) THEN
    ALTER TABLE public.schedules
      ADD CONSTRAINT schedules_source_check
      CHECK (source IS NULL OR source IN ('planner', 'ronos', 'manual', 'replicated'));
  END IF;
END $$;

COMMENT ON COLUMN public.schedules.source IS 'Real origin of schedule entry: planner, ronos, manual, or replicated (null for legacy rows).';
COMMENT ON COLUMN public.schedules.source_updated_at IS 'Timestamp when an automated sync (planner or ronos) last wrote this row.';
