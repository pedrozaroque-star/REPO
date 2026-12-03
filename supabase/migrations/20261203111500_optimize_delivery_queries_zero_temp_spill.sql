-- Migration: 20261203111500_optimize_delivery_queries_zero_temp_spill.sql
-- Purpose: Eliminate PostgreSQL temp-disk spills (`work_mem = 5 MB` on `ci_small`) across
--          delivery_packing_audits, delivery_platform_orders, and get_delivery_orders_sync_summary().
-- Applied online in production (`teg-tacos-gavilan`, `ywwwdcvgfculqmcfkihq`) via CONCURRENTLY statements
-- on 2026-12-03 prior to lunch peak (11:13-11:16 AM PST).

-- 1. delivery_packing_audits: add global (created_at DESC) index for all-stores Disputes/Handoffs
--    queries and drop exact duplicate non-unique toast_order_guid index.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_delivery_audits_created_at_desc
  ON public.delivery_packing_audits (created_at DESC);

DROP INDEX CONCURRENTLY IF EXISTS public.idx_delivery_audits_toast_guid;

-- 2. delivery_platform_orders: covering partial index for get_delivery_orders_sync_summary()
--    plus composite indexes aligning with store/date/id, platform/date/id, and cross-payout lookup.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_deliv_orders_sync_summary_cov
  ON public.delivery_platform_orders (store_id, platform, payout_reference_id, business_date)
  INCLUDE (updated_at, toast_order_guid)
  WHERE (match_confidence IS NULL OR match_confidence <> 'TOAST_ONLY');

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_deliv_orders_store_bdate_id
  ON public.delivery_platform_orders (store_id, business_date DESC, id ASC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_deliv_orders_real_plat_bdate_id
  ON public.delivery_platform_orders (platform, business_date DESC, id ASC)
  WHERE (match_confidence <> 'TOAST_ONLY');

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_deliv_orders_store_plat_order_id
  ON public.delivery_platform_orders (store_id, platform, platform_order_id);

-- 3. Rewrite get_delivery_orders_sync_summary() to pre-aggregate into ~687 disjoint rolled rows
--    instead of materializing ~70k raw rows (> work_mem) across 3 CTE scans.
CREATE OR REPLACE FUNCTION public.get_delivery_orders_sync_summary()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH rolled AS (
    SELECT
      store_id,
      platform,
      NULLIF(payout_reference_id, '') AS payout_ref,
      CASE WHEN NULLIF(payout_reference_id, '') IS NULL THEN business_date ELSE NULL END AS unlinked_bdate,
      count(*)::int AS orders_count,
      max(updated_at) AS last_synced_at,
      max(business_date) AS latest_business_date,
      (count(*) FILTER (WHERE toast_order_guid IS NOT NULL AND toast_order_guid <> ''))::int AS toast_orders_count,
      max(updated_at) FILTER (WHERE toast_order_guid IS NOT NULL AND toast_order_guid <> '') AS toast_last_synced_at,
      max(business_date) FILTER (WHERE toast_order_guid IS NOT NULL AND toast_order_guid <> '') AS toast_latest_business_date
    FROM public.delivery_platform_orders
    WHERE match_confidence IS NULL OR match_confidence <> 'TOAST_ONLY'
    GROUP BY 1, 2, 3, 4
  ),
  by_store_platform AS (
    SELECT
      store_id,
      platform,
      sum(orders_count)::int AS orders_count,
      max(last_synced_at) AS last_synced_at,
      max(latest_business_date)::text AS latest_business_date,
      sum(toast_orders_count)::int AS toast_orders_count,
      max(toast_last_synced_at) AS toast_last_synced_at,
      max(toast_latest_business_date)::text AS toast_latest_business_date
    FROM rolled
    GROUP BY store_id, platform
  ),
  explicit_payout_counts AS (
    SELECT
      store_id,
      platform,
      payout_ref AS payout_reference_id,
      orders_count
    FROM rolled
    WHERE payout_ref IS NOT NULL
  ),
  unlinked_by_day AS (
    SELECT
      store_id,
      platform,
      unlinked_bdate::text AS business_date,
      orders_count
    FROM rolled
    WHERE payout_ref IS NULL
      AND store_id > 0
      AND unlinked_bdate IS NOT NULL
  )
  SELECT jsonb_build_object(
    'by_store_platform', COALESCE((SELECT jsonb_agg(row_to_json(s)) FROM by_store_platform s), '[]'::jsonb),
    'explicit_payout_counts', COALESCE((SELECT jsonb_agg(row_to_json(p)) FROM explicit_payout_counts p), '[]'::jsonb),
    'unlinked_by_day', COALESCE((SELECT jsonb_agg(row_to_json(u)) FROM unlinked_by_day u), '[]'::jsonb)
  );
$$;

ANALYZE public.delivery_platform_orders;
ANALYZE public.delivery_packing_audits;
