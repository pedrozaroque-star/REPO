-- ============================================================================
-- Migration: Discount Audit Additive Columns, Concurrent Indexes & SQL RPCs
-- Target DB: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq) — Supabase ci_small (2 GB RAM)
-- Table: public.sales_discounts_log (~616k rows, 176 MB total, 128 MB heap)
-- ============================================================================
-- IMPORTANT DEPLOYMENT NOTES:
--   1. Execute Part A (metadata-only nullable columns) first.
--   2. Execute EACH statement in Part B INDIVIDUALLY OUTSIDE any BEGIN/COMMIT block
--      (Postgres forbids CREATE INDEX CONCURRENTLY inside a transaction).
--   3. Execute Part C (4 atomic / aggregate SQL RPCs) and confirm privileges.
--   4. Do NOT alter existing RLS policies on public.sales_discounts_log
--      (preserves existing Dashboard reads).
-- ============================================================================

-- ============================================================================
-- PART A: Additive Nullable Columns (Instant metadata-only DDL in Postgres 17)
-- ============================================================================
ALTER TABLE public.sales_discounts_log
  ADD COLUMN IF NOT EXISTS check_guid text,
  ADD COLUMN IF NOT EXISTS discount_guid text,
  ADD COLUMN IF NOT EXISTS discount_scope text,
  ADD COLUMN IF NOT EXISTS check_real_discount numeric(10, 2),
  ADD COLUMN IF NOT EXISTS check_gross_subtotal numeric(10, 2);

-- ============================================================================
-- PART B: Non-Blocking Concurrent Indexes (RUN EACH OUTSIDE BEGIN/COMMIT!)
-- ============================================================================
-- 1. Primary multi-store / single-store date filter & atomic replace lookup (store_id = Toast GUID text)
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sales_discounts_date_store_id
  ON public.sales_discounts_log (business_date, store_id);

-- 2. Double-discount grouping index by date + store + order + check
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sales_discounts_date_order_check
  ON public.sales_discounts_log (business_date, store_id, order_id, check_id);

-- 3. Deterministic keyset pagination index for transactions list & CSV export
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sales_discounts_date_id
  ON public.sales_discounts_log (business_date DESC, id DESC);

-- 4. Covering index for 15-day Risk Radar (enables Index-Only Scans without heavy heap hits)
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sales_discounts_radar
  ON public.sales_discounts_log (business_date, discount_name)
  INCLUDE (store_id, store_name, discount_amount, approver_name, server_name);

ANALYZE public.sales_discounts_log;

-- ============================================================================
-- PART C: Service-Role-Only SQL RPCs (SECURITY INVOKER, locked search_path)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- RPC 1: Atomic single-transaction replace per (store_id, business_date)
-- Eliminates DELETE + chunked INSERT data-loss hazard on timeout/network failure.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.replace_store_date_discounts(
  p_store_id text,
  p_business_date date,
  p_rows jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted integer := 0;
  v_inserted integer := 0;
BEGIN
  IF NULLIF(BTRIM(COALESCE(p_store_id, '')), '') IS NULL THEN
    RAISE EXCEPTION 'p_store_id is required';
  END IF;
  IF p_business_date IS NULL THEN
    RAISE EXCEPTION 'p_business_date is required';
  END IF;
  IF p_rows IS NOT NULL AND jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'p_rows must be a JSON array';
  END IF;

  DELETE FROM public.sales_discounts_log
  WHERE store_id = p_store_id
    AND business_date = p_business_date;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  IF p_rows IS NOT NULL AND jsonb_array_length(p_rows) > 0 THEN
    INSERT INTO public.sales_discounts_log (
      store_id,
      store_name,
      business_date,
      discount_name,
      discount_amount,
      approver_name,
      server_name,
      order_id,
      check_id,
      check_guid,
      discount_guid,
      discount_scope,
      check_real_discount,
      check_gross_subtotal,
      opened_date
    )
    SELECT
      p_store_id,
      COALESCE(NULLIF(BTRIM(r.store_name), ''), 'Unknown'),
      p_business_date,
      COALESCE(NULLIF(BTRIM(r.discount_name), ''), 'Unknown'),
      ROUND(COALESCE(r.discount_amount, 0)::numeric, 2),
      NULLIF(BTRIM(r.approver_name), ''),
      NULLIF(BTRIM(r.server_name), ''),
      NULLIF(BTRIM(r.order_id), ''),
      NULLIF(BTRIM(r.check_id), ''),
      NULLIF(BTRIM(r.check_guid), ''),
      NULLIF(BTRIM(r.discount_guid), ''),
      CASE WHEN r.discount_scope IN ('CHECK', 'ITEM') THEN r.discount_scope ELSE NULL END,
      CASE WHEN r.check_real_discount IS NOT NULL THEN ROUND(r.check_real_discount::numeric, 2) ELSE NULL END,
      CASE WHEN r.check_gross_subtotal IS NOT NULL THEN ROUND(r.check_gross_subtotal::numeric, 2) ELSE NULL END,
      r.opened_date
    FROM jsonb_to_recordset(p_rows) AS r(
      store_name text,
      discount_name text,
      discount_amount numeric,
      approver_name text,
      server_name text,
      order_id text,
      check_id text,
      check_guid text,
      discount_guid text,
      discount_scope text,
      check_real_discount numeric,
      check_gross_subtotal numeric,
      opened_date timestamptz
    )
    WHERE COALESCE(r.discount_amount, 0) > 0;

    GET DIAGNOSTICS v_inserted = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'deleted', v_deleted,
    'inserted', v_inserted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.replace_store_date_discounts(text, date, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replace_store_date_discounts(text, date, jsonb) TO service_role;

-- ----------------------------------------------------------------------------
-- RPC 2: Discount Audit Summary (KPIs, ByReason, ByStore + Net Sales, ByCashier, DailyTrend)
-- Joins scalar sales_daily_cache columns ONLY (no hourly_data JSONB).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_discount_audit_summary(
  p_start date,
  p_end date,
  p_store_ids text[] DEFAULT NULL,
  p_focus text DEFAULT 'all',
  p_search text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_days integer;
  v_focus text := COALESCE(NULLIF(BTRIM(p_focus), ''), 'all');
  v_focus_lower text := LOWER(COALESCE(NULLIF(BTRIM(p_focus), ''), 'all'));
  v_search text := NULLIF(BTRIM(COALESCE(p_search, '')), '');
  v_like text := NULL;
  v_result jsonb;
BEGIN
  IF p_start IS NULL OR p_end IS NULL THEN
    RAISE EXCEPTION 'p_start and p_end are required';
  END IF;
  v_days := (p_end - p_start) + 1;
  IF v_days < 1 OR v_days > 95 THEN
    RAISE EXCEPTION 'Date range must be between 1 and 95 days (got %)', v_days;
  END IF;

  IF v_search IS NOT NULL THEN
    v_search := LEFT(v_search, 80);
    v_like := '%' || REPLACE(REPLACE(REPLACE(v_search, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  END IF;

  WITH base_all AS (
    SELECT
      d.id,
      d.store_id,
      d.store_name,
      d.business_date,
      d.discount_name,
      d.discount_amount::numeric AS amount,
      COALESCE(NULLIF(BTRIM(d.approver_name), ''), NULLIF(BTRIM(d.server_name), ''), 'Autoservicio / Sistema') AS cashier,
      CASE
        WHEN NULLIF(BTRIM(COALESCE(d.check_guid, '')), '') IS NOT NULL
          THEN d.store_id || '|' || d.business_date::text || '|g|' || BTRIM(d.check_guid)
        WHEN NULLIF(BTRIM(COALESCE(d.order_id, '')), '') IS NOT NULL AND UPPER(BTRIM(d.order_id)) <> 'N/A'
          THEN d.store_id || '|' || d.business_date::text || '|o|' || BTRIM(d.order_id) || '|c|' || COALESCE(NULLIF(BTRIM(d.check_id), ''), 'NONE')
        WHEN NULLIF(BTRIM(COALESCE(d.check_id, '')), '') IS NOT NULL AND UPPER(BTRIM(d.check_id)) <> 'N/A'
          THEN d.store_id || '|' || d.business_date::text || '|c|' || BTRIM(d.check_id)
        ELSE d.store_id || '|' || d.business_date::text || '|r|' || d.id::text
      END AS ticket_key,
      CASE
        WHEN v_focus_lower = 'all' THEN true
        WHEN v_focus_lower = 'senior' THEN LOWER(d.discount_name) LIKE '%senior%'
        WHEN v_focus_lower = 'employee' THEN (
          LOWER(d.discount_name) LIKE '%employee%'
          OR LOWER(d.discount_name) LIKE '%empleado%'
          OR LOWER(d.discount_name) LIKE '%staff%'
          OR LOWER(d.discount_name) LIKE '%team member%'
        )
        WHEN v_focus_lower = 'first_responder' THEN (
          LOWER(d.discount_name) LIKE '%first responder%'
          OR LOWER(d.discount_name) LIKE '%police%'
          OR LOWER(d.discount_name) LIKE '%fire%'
        )
        ELSE LOWER(BTRIM(d.discount_name)) = v_focus_lower
      END AS is_focus
    FROM public.sales_discounts_log d
    WHERE d.business_date >= p_start
      AND d.business_date <= p_end
      AND (p_store_ids IS NULL OR d.store_id = ANY(p_store_ids))
      AND (
        v_like IS NULL
        OR d.discount_name ILIKE v_like ESCAPE '\'
        OR COALESCE(d.approver_name, '') ILIKE v_like ESCAPE '\'
        OR COALESCE(d.server_name, '') ILIKE v_like ESCAPE '\'
        OR COALESCE(d.check_id, '') ILIKE v_like ESCAPE '\'
        OR COALESCE(d.order_id, '') ILIKE v_like ESCAPE '\'
      )
  ),
  available_reasons AS (
    SELECT
      d.discount_name AS name,
      COUNT(*)::int AS count
    FROM public.sales_discounts_log d
    WHERE d.business_date >= p_start
      AND d.business_date <= p_end
      AND (p_store_ids IS NULL OR d.store_id = ANY(p_store_ids))
    GROUP BY d.discount_name
    ORDER BY COUNT(*) DESC, d.discount_name ASC
    LIMIT 100
  ),
  sales_by_store AS (
    SELECT
      s.store_id,
      ROUND(SUM(COALESCE(s.net_sales, 0))::numeric, 2) AS net_sales,
      ROUND(SUM(COALESCE(s.discounts, 0))::numeric, 2) AS cache_discounts
    FROM public.sales_daily_cache s
    WHERE s.business_date >= p_start
      AND s.business_date <= p_end
      AND (p_store_ids IS NULL OR s.store_id = ANY(p_store_ids))
    GROUP BY s.store_id
  ),
  sales_by_date AS (
    SELECT
      s.business_date,
      ROUND(SUM(COALESCE(s.net_sales, 0))::numeric, 2) AS net_sales
    FROM public.sales_daily_cache s
    WHERE s.business_date >= p_start
      AND s.business_date <= p_end
      AND (p_store_ids IS NULL OR s.store_id = ANY(p_store_ids))
    GROUP BY s.business_date
  ),
  sales_totals AS (
    SELECT
      ROUND(SUM(net_sales)::numeric, 2) AS total_net_sales,
      ROUND(SUM(cache_discounts)::numeric, 2) AS total_cache_discounts
    FROM sales_by_store
  ),
  totals AS (
    SELECT
      COALESCE(ROUND(SUM(amount), 2), 0) AS total_amount,
      COUNT(*)::int AS total_count,
      COALESCE(ROUND(SUM(CASE WHEN is_focus THEN amount ELSE 0 END), 2), 0) AS focus_amount,
      COUNT(*) FILTER (WHERE is_focus)::int AS focus_count,
      COALESCE(ROUND(SUM(CASE WHEN NOT is_focus THEN amount ELSE 0 END), 2), 0) AS other_amount,
      COUNT(*) FILTER (WHERE NOT is_focus)::int AS other_count,
      COUNT(DISTINCT ticket_key)::int AS distinct_tickets
    FROM base_all
  ),
  reason_agg AS (
    SELECT
      discount_name AS name,
      COUNT(*)::int AS count,
      ROUND(SUM(amount), 2) AS amount,
      ROUND(AVG(amount), 2) AS avg_amount
    FROM base_all
    WHERE is_focus
    GROUP BY discount_name
    ORDER BY SUM(amount) DESC, COUNT(*) DESC
    LIMIT 60
  ),
  disc_by_store AS (
    SELECT
      store_id,
      MAX(store_name) AS store_name,
      COUNT(*)::int AS count,
      ROUND(SUM(amount), 2) AS amount
    FROM base_all
    WHERE is_focus
    GROUP BY store_id
  ),
  store_combined AS (
    SELECT
      COALESCE(ds.store_id, ss.store_id) AS store_id,
      COALESCE(ds.store_name, st.name, ss.store_id) AS store_name,
      COALESCE(ds.count, 0)::int AS count,
      COALESCE(ds.amount, 0)::numeric AS amount,
      ss.net_sales,
      ss.cache_discounts
    FROM disc_by_store ds
    FULL OUTER JOIN sales_by_store ss ON ss.store_id = ds.store_id
    LEFT JOIN public.stores st ON st.external_id = COALESCE(ds.store_id, ss.store_id)
    ORDER BY COALESCE(ds.amount, 0) DESC, COALESCE(ds.store_name, st.name, ss.store_id) ASC
  ),
  cashier_reason AS (
    SELECT
      cashier,
      discount_name AS name,
      COUNT(*)::int AS count,
      ROUND(SUM(amount), 2) AS amount,
      ROUND(AVG(amount), 2) AS avg_amount
    FROM base_all
    GROUP BY cashier, discount_name
  ),
  cashier_totals AS (
    SELECT
      b.cashier,
      ARRAY_AGG(DISTINCT b.store_name ORDER BY b.store_name) AS stores,
      COUNT(*)::int AS total_count,
      ROUND(SUM(b.amount), 2) AS total_amount,
      COUNT(*) FILTER (WHERE b.is_focus)::int AS focus_count,
      COALESCE(ROUND(SUM(CASE WHEN b.is_focus THEN b.amount ELSE 0 END), 2), 0) AS focus_amount
    FROM base_all b
    GROUP BY b.cashier
    HAVING v_focus_lower = 'all' OR COUNT(*) FILTER (WHERE b.is_focus) > 0
    ORDER BY
      CASE WHEN v_focus_lower = 'all' THEN SUM(b.amount) ELSE COALESCE(SUM(CASE WHEN b.is_focus THEN b.amount ELSE 0 END), 0) END DESC,
      COUNT(*) DESC
    LIMIT 50
  ),
  cashier_enriched AS (
    SELECT
      ct.cashier AS name,
      ct.stores,
      ct.total_count,
      ct.total_amount,
      ct.focus_count,
      ct.focus_amount,
      (
        SELECT cr.name FROM cashier_reason cr
        WHERE cr.cashier = ct.cashier
        ORDER BY cr.amount DESC, cr.count DESC
        LIMIT 1
      ) AS top_discount,
      (
        SELECT COALESCE(jsonb_agg(
          jsonb_build_object(
            'name', sub.name,
            'count', sub.count,
            'amount', sub.amount,
            'avgAmount', sub.avg_amount
          ) ORDER BY sub.amount DESC
        ), '[]'::jsonb)
        FROM (
          SELECT name, count, amount, avg_amount
          FROM cashier_reason cr
          WHERE cr.cashier = ct.cashier
          ORDER BY cr.amount DESC, cr.count DESC
          LIMIT 8
        ) sub
      ) AS breakdowns
    FROM cashier_totals ct
    ORDER BY
      CASE WHEN v_focus_lower = 'all' THEN ct.total_amount ELSE ct.focus_amount END DESC,
      ct.total_count DESC
  ),
  trend_disc AS (
    SELECT
      business_date,
      COUNT(*)::int AS count,
      ROUND(SUM(amount), 2) AS amount
    FROM base_all
    WHERE is_focus
    GROUP BY business_date
  ),
  trend_dates AS (
    SELECT generate_series(p_start, p_end, interval '1 day')::date AS d
  )
  SELECT jsonb_build_object(
    'kpis', jsonb_build_object(
      'totalAmount', t.total_amount,
      'totalCount', t.total_count,
      'focusAmount', t.focus_amount,
      'focusCount', t.focus_count,
      'otherAmount', t.other_amount,
      'otherCount', t.other_count,
      'avgDiscount', CASE WHEN t.total_count > 0 THEN ROUND(t.total_amount / t.total_count, 2) ELSE 0 END,
      'distinctTickets', t.distinct_tickets,
      'netSales', st.total_net_sales,
      'cacheDiscountsTotal', st.total_cache_discounts,
      'pctOfNetSales', CASE WHEN COALESCE(st.total_net_sales, 0) > 0 THEN ROUND((t.total_amount / st.total_net_sales) * 100, 2) ELSE NULL END,
      'varianceVsCache', CASE WHEN st.total_cache_discounts IS NOT NULL THEN ROUND(t.total_amount - st.total_cache_discounts, 2) ELSE NULL END
    ),
    'byReason', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'name', r.name,
          'count', r.count,
          'amount', r.amount,
          'avgAmount', r.avg_amount,
          'pctShare', CASE WHEN t.focus_amount > 0 THEN ROUND((r.amount / t.focus_amount) * 100, 2) ELSE 0 END
        ) ORDER BY r.amount DESC, r.count DESC
      )
      FROM reason_agg r
    ), '[]'::jsonb),
    'byStore', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'storeId', sc.store_id,
          'storeName', sc.store_name,
          'count', sc.count,
          'amount', sc.amount,
          'netSales', sc.net_sales,
          'cacheDiscounts', sc.cache_discounts,
          'pctOfNetSales', CASE WHEN COALESCE(sc.net_sales, 0) > 0 THEN ROUND((sc.amount / sc.net_sales) * 100, 2) ELSE NULL END,
          'varianceVsCache', CASE WHEN sc.cache_discounts IS NOT NULL THEN ROUND(sc.amount - sc.cache_discounts, 2) ELSE NULL END
        ) ORDER BY sc.amount DESC, sc.store_name ASC
      )
      FROM store_combined sc
    ), '[]'::jsonb),
    'byCashier', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'name', ce.name,
          'stores', to_jsonb(ce.stores),
          'totalCount', ce.total_count,
          'totalAmount', ce.total_amount,
          'focusCount', ce.focus_count,
          'focusAmount', ce.focus_amount,
          'topDiscount', COALESCE(ce.top_discount, ''),
          'breakdowns', ce.breakdowns
        ) ORDER BY (CASE WHEN v_focus_lower = 'all' THEN ce.total_amount ELSE ce.focus_amount END) DESC, ce.total_count DESC
      )
      FROM cashier_enriched ce
    ), '[]'::jsonb),
    'dailyTrend', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'date', td.d::text,
          'amount', COALESCE(tr.amount, 0),
          'count', COALESCE(tr.count, 0),
          'netSales', sd.net_sales
        ) ORDER BY td.d ASC
      )
      FROM trend_dates td
      LEFT JOIN trend_disc tr ON tr.business_date = td.d
      LEFT JOIN sales_by_date sd ON sd.business_date = td.d
    ), '[]'::jsonb),
    'availableReasons', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object('name', ar.name, 'count', ar.count)
        ORDER BY ar.count DESC, ar.name ASC
      )
      FROM available_reasons ar
    ), '[]'::jsonb)
  )
  INTO v_result
  FROM totals t
  CROSS JOIN sales_totals st;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.get_discount_audit_summary(date, date, text[], text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_discount_audit_summary(date, date, text[], text, text) TO service_role;

-- ----------------------------------------------------------------------------
-- RPC 3: Double-Discount Ticket Detector (Server-side grouping, zero ghost hiding)
-- Uses check_guid / order_id+check_id / row id fallback so split checks & N/A rows never collide.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_discount_double_tickets(
  p_start date,
  p_end date,
  p_store_ids text[] DEFAULT NULL,
  p_focus text DEFAULT 'all',
  p_search text DEFAULT NULL,
  p_limit integer DEFAULT 100,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_days integer;
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 100), 200));
  v_offset integer := GREATEST(0, COALESCE(p_offset, 0));
  v_focus_lower text := LOWER(COALESCE(NULLIF(BTRIM(p_focus), ''), 'all'));
  v_search text := NULLIF(BTRIM(COALESCE(p_search, '')), '');
  v_like text := NULL;
  v_result jsonb;
BEGIN
  IF p_start IS NULL OR p_end IS NULL THEN
    RAISE EXCEPTION 'p_start and p_end are required';
  END IF;
  v_days := (p_end - p_start) + 1;
  IF v_days < 1 OR v_days > 95 THEN
    RAISE EXCEPTION 'Date range must be between 1 and 95 days (got %)', v_days;
  END IF;

  IF v_search IS NOT NULL THEN
    v_search := LEFT(v_search, 80);
    v_like := '%' || REPLACE(REPLACE(REPLACE(v_search, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  END IF;

  WITH rows_keyed AS (
    SELECT
      d.id,
      d.store_id,
      d.store_name,
      d.business_date,
      d.opened_date,
      d.order_id,
      d.check_id,
      d.check_guid,
      d.discount_scope,
      d.check_real_discount::numeric AS check_real_discount,
      d.check_gross_subtotal::numeric AS check_gross_subtotal,
      d.discount_name,
      d.discount_amount::numeric AS discount_amount,
      NULLIF(BTRIM(d.approver_name), '') AS approver_name,
      COALESCE(NULLIF(BTRIM(d.approver_name), ''), NULLIF(BTRIM(d.server_name), ''), 'Autoservicio / Sistema') AS cashier,
      CASE
        WHEN NULLIF(BTRIM(COALESCE(d.check_guid, '')), '') IS NOT NULL
          THEN d.store_id || '|' || d.business_date::text || '|g|' || BTRIM(d.check_guid)
        WHEN NULLIF(BTRIM(COALESCE(d.order_id, '')), '') IS NOT NULL AND UPPER(BTRIM(d.order_id)) <> 'N/A'
          THEN d.store_id || '|' || d.business_date::text || '|o|' || BTRIM(d.order_id) || '|c|' || COALESCE(NULLIF(BTRIM(d.check_id), ''), 'NONE')
        WHEN NULLIF(BTRIM(COALESCE(d.check_id, '')), '') IS NOT NULL AND UPPER(BTRIM(d.check_id)) <> 'N/A'
          THEN d.store_id || '|' || d.business_date::text || '|c|' || BTRIM(d.check_id)
        ELSE d.store_id || '|' || d.business_date::text || '|r|' || d.id::text
      END AS ticket_key,
      CASE
        WHEN v_focus_lower = 'all' THEN true
        WHEN v_focus_lower = 'senior' THEN LOWER(d.discount_name) LIKE '%senior%'
        WHEN v_focus_lower = 'employee' THEN (
          LOWER(d.discount_name) LIKE '%employee%'
          OR LOWER(d.discount_name) LIKE '%empleado%'
          OR LOWER(d.discount_name) LIKE '%staff%'
          OR LOWER(d.discount_name) LIKE '%team member%'
        )
        WHEN v_focus_lower = 'first_responder' THEN (
          LOWER(d.discount_name) LIKE '%first responder%'
          OR LOWER(d.discount_name) LIKE '%police%'
          OR LOWER(d.discount_name) LIKE '%fire%'
        )
        ELSE LOWER(BTRIM(d.discount_name)) = v_focus_lower
      END AS matches_focus,
      CASE
        WHEN v_like IS NULL THEN true
        ELSE (
          d.discount_name ILIKE v_like ESCAPE '\'
          OR COALESCE(d.approver_name, '') ILIKE v_like ESCAPE '\'
          OR COALESCE(d.server_name, '') ILIKE v_like ESCAPE '\'
          OR COALESCE(d.check_id, '') ILIKE v_like ESCAPE '\'
          OR COALESCE(d.order_id, '') ILIKE v_like ESCAPE '\'
          OR d.store_name ILIKE v_like ESCAPE '\'
        )
      END AS matches_search
    FROM public.sales_discounts_log d
    WHERE d.business_date >= p_start
      AND d.business_date <= p_end
      AND (p_store_ids IS NULL OR d.store_id = ANY(p_store_ids))
  ),
  grouped AS (
    SELECT
      rk.ticket_key,
      MAX(rk.order_id) AS order_id,
      MAX(rk.check_id) AS check_id,
      MAX(rk.check_guid) AS check_guid,
      MAX(rk.store_id) AS store_id,
      MAX(rk.store_name) AS store_name,
      MAX(rk.business_date) AS business_date,
      MIN(rk.opened_date) AS opened_date,
      MAX(rk.cashier) AS cashier,
      ARRAY_AGG(DISTINCT rk.discount_name ORDER BY rk.discount_name) AS discount_types,
      COUNT(DISTINCT LOWER(BTRIM(rk.discount_name)))::int AS distinct_type_count,
      ROUND(SUM(rk.discount_amount), 2) AS total_amount,
      MAX(rk.check_real_discount) AS check_real_discount,
      MAX(rk.check_gross_subtotal) AS check_gross_subtotal,
      BOOL_OR(rk.check_real_discount IS NOT NULL) AS is_verified_db,
      (COUNT(*) > 1 AND (MAX(rk.discount_amount) - MIN(rk.discount_amount)) < 0.01) AS same_amount_warning,
      BOOL_OR(rk.matches_focus) AS has_focus,
      BOOL_OR(rk.matches_search) AS has_search,
      jsonb_agg(
        jsonb_build_object(
          'name', rk.discount_name,
          'amount', ROUND(rk.discount_amount, 2),
          'approverName', rk.approver_name,
          'scope', rk.discount_scope
        ) ORDER BY rk.discount_amount DESC, rk.discount_name ASC
      ) AS discounts
    FROM rows_keyed rk
    GROUP BY rk.ticket_key
    HAVING COUNT(DISTINCT LOWER(BTRIM(rk.discount_name))) > 1
       AND BOOL_OR(rk.matches_focus)
       AND BOOL_OR(rk.matches_search)
  ),
  classified AS (
    SELECT
      g.*,
      (
        SELECT COUNT(*)::int FROM unnest(g.discount_types) dt
        WHERE LOWER(dt) ~ '\m(employee|empleado|staff|team member|manager|comp|free|courtesy|cortesia|cortesía|owner|dueno|dueño|remake|re-make|guest recovery|void)\M|100\s*%'
      ) AS staff_cnt,
      (
        SELECT COUNT(*)::int FROM unnest(g.discount_types) dt
        WHERE LOWER(dt) !~ '\m(employee|empleado|staff|team member|manager|comp|free|courtesy|cortesia|cortesía|owner|dueno|dueño|remake|re-make|guest recovery|void)\M|100\s*%'
          AND LOWER(dt) ~ '\m(first responder|police|policia|policía|fire|bombero|emt|paramedic|military|militar|veteran|senior|teacher|student|catering)\M|(^|[^0-9])(25|50|75)\s*%'
      ) AS high_exp_cnt,
      (
        SELECT COUNT(*)::int FROM unnest(g.discount_types) dt
        WHERE LOWER(dt) !~ '\m(employee|empleado|staff|team member|manager|comp|free|courtesy|cortesia|cortesía|owner|dueno|dueño|remake|re-make|guest recovery|void)\M|100\s*%'
          AND LOWER(dt) !~ '\m(first responder|police|policia|policía|fire|bombero|emt|paramedic|military|militar|veteran|senior|teacher|student|catering)\M|(^|[^0-9])(25|50|75)\s*%'
          AND LOWER(dt) ~ '\m(cash reward|reward|loyalty|points|puntos|gift|birthday|app reward|coupon|cupon|cupón)\M'
      ) AS loyalty_cnt
    FROM grouped g
  ),
  with_severity AS (
    SELECT
      c.*,
      CASE
        WHEN c.staff_cnt >= 2 OR (c.staff_cnt >= 1 AND c.distinct_type_count >= 2)
          OR c.high_exp_cnt >= 2 OR (c.high_exp_cnt >= 1 AND c.loyalty_cnt >= 1)
          THEN 'HIGH'
        WHEN c.loyalty_cnt >= 1 OR c.high_exp_cnt >= 1
          THEN 'MEDIUM'
        ELSE 'LOW'
      END AS severity
    FROM classified c
  ),
  total_cte AS (
    SELECT COUNT(*)::int AS total_count FROM with_severity
  ),
  paged AS (
    SELECT *
    FROM with_severity
    ORDER BY
      CASE severity WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END ASC,
      business_date DESC,
      total_amount DESC,
      ticket_key ASC
    LIMIT v_limit
    OFFSET v_offset
  )
  SELECT jsonb_build_object(
    'totalCount', tc.total_count,
    'tickets', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'ticketKey', p.ticket_key,
          'orderId', COALESCE(p.order_id, 'N/A'),
          'checkId', COALESCE(p.check_id, 'N/A'),
          'checkGuid', p.check_guid,
          'storeId', p.store_id,
          'storeName', p.store_name,
          'businessDate', p.business_date::text,
          'openedDate', p.opened_date,
          'cashier', p.cashier,
          'discountTypes', to_jsonb(p.discount_types),
          'discounts', p.discounts,
          'totalAmount', p.total_amount,
          'checkRealDiscount', p.check_real_discount,
          'checkGrossSubtotal', p.check_gross_subtotal,
          'verificationStatus', CASE WHEN p.is_verified_db THEN 'VERIFIED_DB' ELSE 'LEGACY_AUDIT' END,
          'sameAmountWarning', (NOT p.is_verified_db AND p.same_amount_warning),
          'severity', p.severity
        ) ORDER BY (CASE p.severity WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END) ASC, p.business_date DESC, p.total_amount DESC, p.ticket_key ASC
      )
      FROM paged p
    ), '[]'::jsonb)
  )
  INTO v_result
  FROM total_cte tc;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.get_discount_double_tickets(date, date, text[], text, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_discount_double_tickets(date, date, text[], text, text, integer, integer) TO service_role;

-- ----------------------------------------------------------------------------
-- RPC 4: C.O.R.E. Risk Radar (Exact p_days window, single indexed query)
-- Replaces 16 parallel browser PostgREST pagination loops.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_discount_risk_radar(
  p_end_date date,
  p_days integer DEFAULT 15,
  p_store_ids text[] DEFAULT NULL,
  p_min_risk numeric DEFAULT 30,
  p_limit integer DEFAULT 25
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_days integer := GREATEST(7, LEAST(COALESCE(p_days, 15), 31));
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 25), 100));
  v_min_risk numeric := GREATEST(0, COALESCE(p_min_risk, 30));
  v_start date := p_end_date - (v_days - 1);
  v_result jsonb;
BEGIN
  IF p_end_date IS NULL THEN
    RAISE EXCEPTION 'p_end_date is required';
  END IF;

  WITH classified AS (
    SELECT
      d.store_id,
      d.store_name,
      d.discount_amount::numeric AS amount,
      COALESCE(NULLIF(BTRIM(d.approver_name), ''), NULLIF(BTRIM(d.server_name), ''), 'Autoservicio / Sistema') AS cashier,
      CASE
        WHEN LOWER(d.discount_name) ~ '(first responder|police|policia|policía|fire|bombero|emt|paramedic)' THEN 'first_responder'
        WHEN LOWER(d.discount_name) ~ '(employee|empleado|staff|team member)' THEN 'employee'
        WHEN LOWER(d.discount_name) ~ 'senior' THEN 'senior'
        WHEN LOWER(d.discount_name) ~ '(comp|manager|free|100\s*%|courtesy|cortesia|cortesía|open\s*%|open\s*\$|manual|misc)' THEN 'comp_manual'
        ELSE NULL
      END AS risk_cat
    FROM public.sales_discounts_log d
    WHERE d.business_date >= v_start
      AND d.business_date <= p_end_date
      AND (p_store_ids IS NULL OR d.store_id = ANY(p_store_ids))
  ),
  filtered AS (
    SELECT * FROM classified WHERE risk_cat IS NOT NULL
  ),
  store_rank AS (
    SELECT
      cashier,
      store_id,
      MAX(store_name) AS store_name,
      SUM(amount) AS store_amount,
      ROW_NUMBER() OVER (PARTITION BY cashier ORDER BY SUM(amount) DESC, MAX(store_name) ASC) AS rn
    FROM filtered
    GROUP BY cashier, store_id
  ),
  agg AS (
    SELECT
      f.cashier,
      ARRAY_AGG(DISTINCT f.store_name ORDER BY f.store_name) AS stores,
      COUNT(*)::int AS total_count,
      ROUND(SUM(f.amount), 2) AS total_amount,
      COUNT(*) FILTER (WHERE f.risk_cat = 'first_responder')::int AS fr_cnt,
      COUNT(*) FILTER (WHERE f.risk_cat = 'employee')::int AS emp_cnt,
      COUNT(*) FILTER (WHERE f.risk_cat = 'senior')::int AS sen_cnt,
      COUNT(*) FILTER (WHERE f.risk_cat = 'comp_manual')::int AS comp_cnt,
      COALESCE(ROUND(SUM(f.amount) FILTER (WHERE f.risk_cat = 'first_responder'), 2), 0) AS fr_amt,
      COALESCE(ROUND(SUM(f.amount) FILTER (WHERE f.risk_cat = 'employee'), 2), 0) AS emp_amt,
      COALESCE(ROUND(SUM(f.amount) FILTER (WHERE f.risk_cat = 'senior'), 2), 0) AS sen_amt,
      COALESCE(ROUND(SUM(f.amount) FILTER (WHERE f.risk_cat = 'comp_manual'), 2), 0) AS comp_amt,
      COUNT(DISTINCT f.risk_cat)::int AS cat_count
    FROM filtered f
    GROUP BY f.cashier
    HAVING SUM(f.amount) >= v_min_risk
  ),
  scored AS (
    SELECT
      a.*,
      sr.store_id AS highest_store_id,
      sr.store_name AS highest_store,
      LEAST(
        100,
        (
          LEAST(60, ROUND(a.total_amount / 5.0))
          + CASE WHEN a.cat_count >= 3 THEN 25 WHEN a.cat_count = 2 THEN 15 ELSE 0 END
          + LEAST(15, ROUND(a.total_count * 1.5))
        )::int
      ) AS risk_score
    FROM agg a
    LEFT JOIN store_rank sr ON sr.cashier = a.cashier AND sr.rn = 1
    ORDER BY a.total_amount DESC, a.total_count DESC, a.cashier ASC
    LIMIT v_limit
  )
  SELECT jsonb_build_object(
    'startDate', v_start::text,
    'endDate', p_end_date::text,
    'days', v_days,
    'entries', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'cashier', s.cashier,
          'highestStoreId', COALESCE(s.highest_store_id, ''),
          'highestStore', COALESCE(s.highest_store, ''),
          'stores', to_jsonb(s.stores),
          'totalCount', s.total_count,
          'totalAmount', s.total_amount,
          'riskScore', s.risk_score,
          'riskLevel', CASE
            WHEN s.risk_score >= 65 OR s.total_amount >= 150 THEN 'HIGH'
            WHEN s.risk_score >= 40 OR s.total_amount >= 75 THEN 'MEDIUM'
            ELSE 'WATCH'
          END,
          'breakdown', jsonb_build_object(
            'firstResponder', s.fr_cnt,
            'employee', s.emp_cnt,
            'senior', s.sen_cnt,
            'compManual', s.comp_cnt
          ),
          'breakdownAmounts', jsonb_build_object(
            'firstResponder', s.fr_amt,
            'employee', s.emp_amt,
            'senior', s.sen_amt,
            'compManual', s.comp_amt
          )
        ) ORDER BY s.total_amount DESC, s.total_count DESC, s.cashier ASC
      )
      FROM scored s
    ), '[]'::jsonb)
  )
  INTO v_result;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.get_discount_risk_radar(date, integer, text[], numeric, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_discount_risk_radar(date, integer, text[], numeric, integer) TO service_role;
