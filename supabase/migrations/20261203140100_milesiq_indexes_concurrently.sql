-- ============================================================================
-- Migration: 20261203140100_milesiq_indexes_concurrently.sql
-- Project: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq)
-- Description:
--   Online non-blocking indexes (`CREATE INDEX CONCURRENTLY IF NOT EXISTS`)
--   for `public.supervisor_mileage_trips` and `public.supervisor_store_checkins`,
--   followed by `ANALYZE` to refresh planner statistics.
-- IMPORTANT: Execute each statement OUTSIDE a BEGIN/COMMIT transaction block.
-- ============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_supervisor_mileage_trips_date_id
  ON public.supervisor_mileage_trips (trip_date DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_supervisor_mileage_trips_status_date
  ON public.supervisor_mileage_trips (status, trip_date);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_supervisor_mileage_trips_hr_submission
  ON public.supervisor_mileage_trips (hr_submission_id)
  WHERE hr_submission_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_supervisor_mileage_trips_inspection_id
  ON public.supervisor_mileage_trips (inspection_id)
  WHERE inspection_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_supervisor_store_checkins_sup_date
  ON public.supervisor_store_checkins (supervisor_id, business_date, checked_in_at DESC);

ANALYZE public.supervisor_mileage_trips;
ANALYZE public.supervisor_store_checkins;
