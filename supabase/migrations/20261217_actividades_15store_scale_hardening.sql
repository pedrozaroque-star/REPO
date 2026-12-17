-- ============================================================================
-- Migration: Actividades 15-Store Scale, Realtime & RLS Hardening
-- Date: 2026-12-17
-- Project: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq)
-- Description:
--   1. Notes concurrent index `idx_shifts_store_shift_date` created outside
--      transaction block in production to avoid write locks on `public.shifts`.
--   2. Enables `REPLICA IDENTITY FULL` on `station_assignments` and
--      `checklist_completions` so store-filtered Supabase Realtime subscriptions
--      deliver complete DELETE/UPDATE payloads per branch across 15–30 tablets.
--   3. Adds `position_activities` and `checklist_completions` to the
--      `supabase_realtime` publication (idempotently).
--   4. Hardens the 4 Actividades tables (`station_assignments`,
--      `checklist_completions`, `position_activities`, `operating_procedures`)
--      to server-API-only writes: revokes direct client INSERT/UPDATE/DELETE/TRUNCATE
--      from `authenticated`, `anon`, and `PUBLIC`, leaving `SELECT`-only policies
--      for authenticated TEG staff (`public.is_teg_staff()`) and full `service_role`.
--   5. Hardens `public.shifts`: revokes `TRUNCATE` from client roles and restricts
--      authenticated `INSERT/UPDATE/DELETE` policies strictly to managerial and
--      planner roles while preserving `/planificador` and `/descansos` browser writes.
-- ============================================================================

-- NOTE: The following index was created CONCURRENTLY outside a transaction block
-- in production (2026-12-17) per `server-db-protection.md` Law 8:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_shifts_store_shift_date
--     ON public.shifts USING btree (store_id, shift_date DESC, id ASC);
--   ANALYZE public.shifts;

-- 1. Replica Identity FULL for filtered Realtime DELETE/UPDATE events per store
ALTER TABLE public.station_assignments REPLICA IDENTITY FULL;
ALTER TABLE public.checklist_completions REPLICA IDENTITY FULL;

-- 2. Ensure Realtime publication includes position_activities & checklist_completions
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'position_activities'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.position_activities;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'checklist_completions'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.checklist_completions;
  END IF;
END
$$;

-- 3. Lock the 4 Actividades tables to SELECT-only for authenticated TEG staff (all writes via server API / service_role)
DO $$
DECLARE
  v_table text;
  v_pol record;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'station_assignments',
    'checklist_completions',
    'position_activities',
    'operating_procedures'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', v_table);

    EXECUTE format(
      'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.%I FROM authenticated, anon, PUBLIC;',
      v_table
    );
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO authenticated;', v_table);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role;', v_table);

    -- Drop all existing policies on the table so no legacy permissive write policies survive
    FOR v_pol IN
      SELECT policyname
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = v_table
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', v_pol.policyname, v_table);
    END LOOP;

    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true);',
      'service_role_all_' || v_table,
      v_table
    );

    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (public.is_teg_staff());',
      'teg_staff_select_' || v_table,
      v_table
    );
  END LOOP;
END
$$;

-- 4. Harden public.shifts: revoke TRUNCATE and restrict authenticated writes to managerial/planner roles
ALTER TABLE public.shifts ENABLE ROW LEVEL SECURITY;
REVOKE TRUNCATE ON TABLE public.shifts FROM authenticated, anon, PUBLIC;
REVOKE ALL ON TABLE public.shifts FROM anon, PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.shifts TO authenticated;
GRANT ALL ON TABLE public.shifts TO service_role;

DO $$
DECLARE
  v_pol record;
BEGIN
  FOR v_pol IN
    SELECT policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'shifts'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.shifts;', v_pol.policyname);
  END LOOP;
END
$$;

CREATE POLICY service_role_all_shifts
  ON public.shifts
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

CREATE POLICY teg_staff_select_shifts
  ON public.shifts
  FOR SELECT
  TO authenticated
  USING (public.is_teg_staff());

CREATE POLICY teg_managers_insert_shifts
  ON public.shifts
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
      'planificador'
    ])
  );

CREATE POLICY teg_managers_update_shifts
  ON public.shifts
  FOR UPDATE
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
      'planificador'
    ])
  )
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
      'planificador'
    ])
  );

CREATE POLICY teg_managers_delete_shifts
  ON public.shifts
  FOR DELETE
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
      'planificador'
    ])
  );

-- 5. Single-scan revisions bundle RPC (returns ALL, AM, PM revisions in 1 scan for ci_small + concurrent AM/PM edits)
CREATE OR REPLACE FUNCTION public.get_station_assignments_revisions_bundle(
    p_store_id text,
    p_start_date date,
    p_end_date date
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_all_count bigint;
    v_all_fp text;
    v_am_count bigint;
    v_am_fp text;
    v_pm_count bigint;
    v_pm_fp text;
BEGIN
    SELECT
        count(*),
        md5(coalesce(string_agg(md5(to_jsonb(sa)::text), '' ORDER BY sa.id::text), '')),
        count(*) FILTER (
            WHERE coalesce(sa.sub_position, '') LIKE '%\_AM' ESCAPE '\'
               OR (
                   coalesce(sa.sub_position, '') NOT LIKE '%\_AM' ESCAPE '\'
                   AND coalesce(sa.sub_position, '') NOT LIKE '%\_PM' ESCAPE '\'
               )
        ),
        md5(coalesce(
            string_agg(md5(to_jsonb(sa)::text), '' ORDER BY sa.id::text) FILTER (
                WHERE coalesce(sa.sub_position, '') LIKE '%\_AM' ESCAPE '\'
                   OR (
                       coalesce(sa.sub_position, '') NOT LIKE '%\_AM' ESCAPE '\'
                       AND coalesce(sa.sub_position, '') NOT LIKE '%\_PM' ESCAPE '\'
                   )
            ),
            ''
        )),
        count(*) FILTER (
            WHERE coalesce(sa.sub_position, '') LIKE '%\_PM' ESCAPE '\'
        ),
        md5(coalesce(
            string_agg(md5(to_jsonb(sa)::text), '' ORDER BY sa.id::text) FILTER (
                WHERE coalesce(sa.sub_position, '') LIKE '%\_PM' ESCAPE '\'
            ),
            ''
        ))
    INTO
        v_all_count, v_all_fp,
        v_am_count, v_am_fp,
        v_pm_count, v_pm_fp
    FROM public.station_assignments AS sa
    WHERE sa.store_id = p_store_id
      AND sa.assignment_date >= p_start_date
      AND sa.assignment_date <= p_end_date;

    RETURN jsonb_build_object(
        'ALL', coalesce(v_all_count, 0)::text || ':' || coalesce(v_all_fp, md5('')),
        'AM',  coalesce(v_am_count, 0)::text  || ':' || coalesce(v_am_fp,  md5('')),
        'PM',  coalesce(v_pm_count, 0)::text  || ':' || coalesce(v_pm_fp,  md5(''))
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_station_assignments_revisions_bundle(text, date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_station_assignments_revisions_bundle(text, date, date) TO service_role;
