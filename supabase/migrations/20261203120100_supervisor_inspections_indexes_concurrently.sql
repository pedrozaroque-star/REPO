-- ============================================================================
-- Migration: 20261203120100_supervisor_inspections_indexes_concurrently.sql
-- Project: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq)
-- Description:
--   Online non-blocking indexes (`CREATE INDEX CONCURRENTLY IF NOT EXISTS`) for
--   `public.supervisor_inspections` (~13 MB) and `public.inspection_comments`,
--   followed by `ANALYZE` to refresh planner statistics.
-- IMPORTANT: Execute each statement OUTSIDE a BEGIN/COMMIT transaction block.
-- ============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_supervisor_inspections_created_at
  ON public.supervisor_inspections (created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_supervisor_inspections_store_date
  ON public.supervisor_inspections (store_id, inspection_date DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_supervisor_inspections_inspector_date
  ON public.supervisor_inspections (inspector_id, inspection_date DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_supervisor_inspections_status_corr
  ON public.supervisor_inspections (estatus_admin, correction_status);

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_supervisor_inspections_idempotency
  ON public.supervisor_inspections (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_inspection_comments_inspection_id
  ON public.inspection_comments (inspection_id);

ANALYZE public.supervisor_inspections;
ANALYZE public.inspection_comments;
