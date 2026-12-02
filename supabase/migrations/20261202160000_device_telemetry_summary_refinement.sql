-- Refine get_device_telemetry_summary authenticated_devices count to exclude mobile app customers
-- Project: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq)

CREATE OR REPLACE FUNCTION public.get_device_telemetry_summary(
  p_days integer DEFAULT 30,
  p_online_minutes integer DEFAULT 10
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_days integer := GREATEST(1, LEAST(COALESCE(p_days, 30), 366));
  v_online_mins integer := GREATEST(1, LEAST(COALESCE(p_online_minutes, 10), 60));
  v_today_bdate date := ((now() AT TIME ZONE 'America/Los_Angeles') - interval '6 hours')::date;
  v_cutoff_bdate date := (((now() AT TIME ZONE 'America/Los_Angeles') - interval '6 hours')::date - (GREATEST(1, LEAST(COALESCE(p_days, 30), 366)) - 1));
  v_online_cutoff timestamptz := now() - make_interval(mins => GREATEST(1, LEAST(COALESCE(p_online_minutes, 10), 60)));
  v_result jsonb;
BEGIN
  WITH dev_stats AS (
    SELECT
      count(*)::int AS total_devices,
      count(*) FILTER (WHERE last_seen_at >= v_online_cutoff)::int AS online_now,
      count(*) FILTER (WHERE ((last_seen_at AT TIME ZONE 'America/Los_Angeles') - interval '6 hours')::date = v_today_bdate)::int AS active_today,
      count(*) FILTER (WHERE trust_status = 'trusted')::int AS trusted_devices,
      count(*) FILTER (WHERE trust_status = 'unverified')::int AS unverified_devices,
      count(*) FILTER (WHERE trust_status = 'flagged')::int AS flagged_devices,
      count(*) FILTER (WHERE is_blocked = true)::int AS blocked_devices,
      count(*) FILTER (
        WHERE last_user_email IS NOT NULL
          AND last_user_email <> ''
          AND COALESCE(last_user_type, '') <> 'customer'
      )::int AS authenticated_devices
    FROM public.system_devices
  ),
  log_stats AS (
    SELECT
      count(*)::int AS sessions_period,
      count(*) FILTER (WHERE event_type IN ('login_password', 'login_google_sso', 'login_employee', 'login_mobile_otp'))::int AS logins_period,
      count(*) FILTER (WHERE business_date = v_today_bdate)::int AS sessions_today,
      count(*) FILTER (WHERE business_date = v_today_bdate AND event_type IN ('login_password', 'login_google_sso', 'login_employee', 'login_mobile_otp'))::int AS logins_today,
      count(DISTINCT lower(user_email)) FILTER (WHERE user_email IS NOT NULL AND user_email <> '')::int AS unique_users_period,
      count(DISTINCT lower(user_email)) FILTER (WHERE business_date = v_today_bdate AND user_email IS NOT NULL AND user_email <> '')::int AS unique_users_today
    FROM public.device_access_logs
    WHERE business_date >= v_cutoff_bdate
  ),
  by_category AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('key', k, 'count', c) ORDER BY c DESC, k ASC), '[]'::jsonb) AS arr
    FROM (
      SELECT COALESCE(device_category, 'unknown') AS k, count(*)::int AS c
      FROM public.system_devices
      GROUP BY 1
    ) t
  ),
  by_os AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('key', k, 'count', c) ORDER BY c DESC, k ASC), '[]'::jsonb) AS arr
    FROM (
      SELECT COALESCE(NULLIF(os_name, ''), 'Unknown') AS k, count(*)::int AS c
      FROM public.system_devices
      GROUP BY 1
      ORDER BY 2 DESC
      LIMIT 10
    ) t
  ),
  by_browser AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('key', k, 'count', c) ORDER BY c DESC, k ASC), '[]'::jsonb) AS arr
    FROM (
      SELECT COALESCE(NULLIF(browser_name, ''), 'Unknown') AS k, count(*)::int AS c
      FROM public.system_devices
      GROUP BY 1
      ORDER BY 2 DESC
      LIMIT 10
    ) t
  ),
  by_surface AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('key', k, 'count', c) ORDER BY c DESC, k ASC), '[]'::jsonb) AS arr
    FROM (
      SELECT COALESCE(surface_type, 'staff_panel') AS k, count(*)::int AS c
      FROM public.system_devices
      GROUP BY 1
    ) t
  ),
  by_app_mode AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('key', k, 'count', c) ORDER BY c DESC, k ASC), '[]'::jsonb) AS arr
    FROM (
      SELECT COALESCE(app_mode, 'browser_tab') AS k, count(*)::int AS c
      FROM public.system_devices
      GROUP BY 1
    ) t
  ),
  by_store AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('code', sc, 'name', sn, 'count', c, 'online', o) ORDER BY sn ASC), '[]'::jsonb) AS arr
    FROM (
      SELECT
        COALESCE(last_store_code, 'UNASSIGNED') AS sc,
        COALESCE(NULLIF(last_store_name, ''), 'Sin Sucursal') AS sn,
        count(*)::int AS c,
        count(*) FILTER (WHERE last_seen_at >= v_online_cutoff)::int AS o
      FROM public.system_devices
      GROUP BY 1, 2
    ) t
  )
  SELECT jsonb_build_object(
    'business_date', v_today_bdate,
    'days', v_days,
    'online_minutes', v_online_mins,
    'total_devices', d.total_devices,
    'online_now', d.online_now,
    'active_today', d.active_today,
    'trusted_devices', d.trusted_devices,
    'unverified_devices', d.unverified_devices,
    'flagged_devices', d.flagged_devices,
    'blocked_devices', d.blocked_devices,
    'authenticated_devices', d.authenticated_devices,
    'sessions_period', l.sessions_period,
    'logins_period', l.logins_period,
    'sessions_today', l.sessions_today,
    'logins_today', l.logins_today,
    'unique_users_period', l.unique_users_period,
    'unique_users_today', l.unique_users_today,
    'by_category', bc.arr,
    'by_os', bo.arr,
    'by_browser', bb.arr,
    'by_surface', bs.arr,
    'by_app_mode', bm.arr,
    'by_store', bst.arr
  )
  INTO v_result
  FROM dev_stats d, log_stats l, by_category bc, by_os bo, by_browser bb, by_surface bs, by_app_mode bm, by_store bst;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.get_device_telemetry_summary(integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_device_telemetry_summary(integer, integer) TO service_role;
