-- System Health Sentinel v2 RPCs:
-- 1) public.get_system_health_metrics() -> O(1) Postgres telemetry + postmaster_start_time + deadlocks + Top 6 heaviest tables
-- 2) public.get_storage_health_metrics() -> Dedicated Supabase Storage (storage.objects) summary (cached 6h by sentinel)
-- Project: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq)

DROP FUNCTION IF EXISTS public.get_system_health_metrics();

CREATE FUNCTION public.get_system_health_metrics()
RETURNS TABLE (
  db_size_bytes bigint,
  meat_rows bigint,
  sales_rows bigint,
  schedules_rows bigint,
  pmix_rows bigint,
  food_cost_cache_rows bigint,
  portion_alerts_rows bigint,
  total_connections integer,
  max_connections integer,
  active_queries integer,
  idle_in_tx integer,
  lock_waits integer,
  long_running_queries_15s integer,
  cache_hit_ratio_pct numeric,
  uptime_hours numeric,
  postmaster_start_time timestamptz,
  deadlocks bigint,
  top_tables jsonb
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH table_estimates AS (
    SELECT
      c.relname,
      GREATEST(COALESCE(c.reltuples, 0)::bigint, 0) AS approx_rows
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
      AND c.relname IN (
        'meat_consumption_history',
        'sales_daily_cache',
        'schedules',
        'pmix_daily_cache',
        'food_cost_daily_cache',
        'portion_control_alerts'
      )
  ),
  top_heavy_tables AS (
    SELECT
      c.relname AS table_name,
      pg_total_relation_size(c.oid)::bigint AS total_bytes,
      GREATEST(COALESCE(c.reltuples, 0)::bigint, 0) AS approx_rows,
      COALESCE(s.n_dead_tup, 0)::bigint AS dead_tuples
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
    ORDER BY pg_total_relation_size(c.oid) DESC
    LIMIT 6
  ),
  conn_stats AS (
    SELECT
      count(*)::int AS total_connections,
      count(*) FILTER (WHERE state = 'active' AND pid <> pg_backend_pid())::int AS active_queries,
      count(*) FILTER (WHERE state = 'idle in transaction')::int AS idle_in_tx,
      count(*) FILTER (WHERE wait_event_type = 'Lock')::int AS lock_waits,
      count(*) FILTER (
        WHERE state = 'active'
          AND pid <> pg_backend_pid()
          AND query_start < now() - interval '15 seconds'
      )::int AS long_running_queries_15s
    FROM pg_stat_activity
    WHERE datname = current_database()
      AND backend_type = 'client backend'
  ),
  db_stats AS (
    SELECT
      round((blks_hit::numeric / NULLIF(blks_hit + blks_read, 0)) * 100, 2) AS cache_hit_ratio_pct,
      COALESCE(deadlocks, 0)::bigint AS deadlocks
    FROM pg_stat_database
    WHERE datname = current_database()
  )
  SELECT
    pg_database_size(current_database())::bigint AS db_size_bytes,
    COALESCE((SELECT approx_rows FROM table_estimates WHERE relname = 'meat_consumption_history'), 0) AS meat_rows,
    COALESCE((SELECT approx_rows FROM table_estimates WHERE relname = 'sales_daily_cache'), 0) AS sales_rows,
    COALESCE((SELECT approx_rows FROM table_estimates WHERE relname = 'schedules'), 0) AS schedules_rows,
    COALESCE((SELECT approx_rows FROM table_estimates WHERE relname = 'pmix_daily_cache'), 0) AS pmix_rows,
    COALESCE((SELECT approx_rows FROM table_estimates WHERE relname = 'food_cost_daily_cache'), 0) AS food_cost_cache_rows,
    COALESCE((SELECT approx_rows FROM table_estimates WHERE relname = 'portion_control_alerts'), 0) AS portion_alerts_rows,
    cs.total_connections,
    (SELECT setting::int FROM pg_settings WHERE name = 'max_connections') AS max_connections,
    cs.active_queries,
    cs.idle_in_tx,
    cs.lock_waits,
    cs.long_running_queries_15s,
    COALESCE(ds.cache_hit_ratio_pct, 100.00) AS cache_hit_ratio_pct,
    round((extract(epoch FROM (now() - pg_postmaster_start_time())) / 3600)::numeric, 2) AS uptime_hours,
    pg_postmaster_start_time() AS postmaster_start_time,
    ds.deadlocks,
    COALESCE(
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.total_bytes DESC) FROM top_heavy_tables t),
      '[]'::jsonb
    ) AS top_tables
  FROM conn_stats cs
  CROSS JOIN db_stats ds;
$$;

REVOKE ALL ON FUNCTION public.get_system_health_metrics() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_system_health_metrics() TO service_role;

CREATE OR REPLACE FUNCTION public.get_storage_health_metrics()
RETURNS TABLE (
  total_files bigint,
  total_bytes bigint,
  buckets jsonb
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, storage, pg_temp
AS $$
  WITH per_bucket AS (
    SELECT
      bucket_id,
      count(*)::bigint AS files,
      COALESCE(
        sum(
          CASE
            WHEN (metadata->>'size') ~ '^[0-9]+$' THEN (metadata->>'size')::bigint
            ELSE 0
          END
        ),
        0
      )::bigint AS bytes
    FROM storage.objects
    GROUP BY bucket_id
  ),
  top_buckets AS (
    SELECT bucket_id, files, bytes
    FROM per_bucket
    ORDER BY bytes DESC
    LIMIT 8
  )
  SELECT
    COALESCE((SELECT sum(files)::bigint FROM per_bucket), 0) AS total_files,
    COALESCE((SELECT sum(bytes)::bigint FROM per_bucket), 0) AS total_bytes,
    COALESCE(
      (SELECT jsonb_agg(to_jsonb(b) ORDER BY b.bytes DESC) FROM top_buckets b),
      '[]'::jsonb
    ) AS buckets;
$$;

REVOKE ALL ON FUNCTION public.get_storage_health_metrics() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_storage_health_metrics() TO service_role;
