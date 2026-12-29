-- ============================================================================
-- Migration: Actividades Realtime on operating_procedures & Replica Identity
-- Date: 2026-12-29
-- Project: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq)
-- Description:
--   1. Enables `REPLICA IDENTITY FULL` on `public.operating_procedures` and
--      `public.shifts` so store-filtered Realtime DELETE/UPDATE events
--      (e.g. `shifts` filtered by `store_id=eq...`) and catalog edits reach
--      all 24/7 kiosk tablets reliably.
--   2. Idempotently adds `public.operating_procedures` (and confirms
--      `public.shifts`) to the `supabase_realtime` publication so Step 1
--      catalog edits propagate immediately to `/actividades?kiosk=1` boards.
-- ============================================================================

ALTER TABLE public.operating_procedures REPLICA IDENTITY FULL;
ALTER TABLE public.position_activities REPLICA IDENTITY FULL;
ALTER TABLE public.shifts REPLICA IDENTITY FULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime'
  ) THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = 'operating_procedures'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.operating_procedures;
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = 'shifts'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.shifts;
    END IF;
  END IF;
END
$$;
