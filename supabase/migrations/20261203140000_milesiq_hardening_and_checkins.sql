-- ============================================================================
-- Migration: 20261203140000_milesiq_hardening_and_checkins.sql
-- Project: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq)
-- Description:
--   Additive, zero-downtime schema hardening & persistent GPS/inspection
--   check-in presence table for MilesIQ <-> Supervisor integration:
--   1. Aligns DEFAULT rate_per_mile / current_rate_per_mile to 0.760.
--   2. Adds `inspection_id` FK -> `public.supervisor_inspections(id)` and
--      `hr_submission_id` FK -> `public.mileage_hr_submissions(id)` on
--      `public.supervisor_mileage_trips`, plus CHECK constraints on `status`
--      and `purpose`, and `updated_at` trigger.
--   3. Creates `public.supervisor_store_checkins` with RLS enabled and
--      strict `service_role`-only access.
--   4. Replaces `public.insert_mileage_trip_atomic` (drops old 23-arg overload
--      to prevent PostgREST PGRST203 ambiguity and creates backward-compatible
--      24-arg signature with `p_inspection_id bigint DEFAULT NULL`).
-- Note: Online `CREATE INDEX CONCURRENTLY` statements live in companion file
--       `20261203140100_milesiq_indexes_concurrently.sql` so they execute
--       outside transaction blocks.
-- ============================================================================

-- 1. Align column defaults to $0.760/mi (official IRS/company rate)
ALTER TABLE public.supervisor_mileage_settings
  ALTER COLUMN current_rate_per_mile SET DEFAULT 0.76;

ALTER TABLE public.supervisor_mileage_trips
  ALTER COLUMN rate_per_mile SET DEFAULT 0.76;

-- 2. Additive column `inspection_id` on public.supervisor_mileage_trips
ALTER TABLE public.supervisor_mileage_trips
  ADD COLUMN IF NOT EXISTS inspection_id bigint NULL
    REFERENCES public.supervisor_inspections(id) ON DELETE SET NULL;

-- 3. Idempotent FK (`hr_submission_id`) and CHECK constraints (`status`, `purpose`)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.supervisor_mileage_trips'::regclass
      AND conname = 'supervisor_mileage_trips_hr_submission_id_fkey'
  ) THEN
    ALTER TABLE public.supervisor_mileage_trips
      ADD CONSTRAINT supervisor_mileage_trips_hr_submission_id_fkey
      FOREIGN KEY (hr_submission_id)
      REFERENCES public.mileage_hr_submissions(id)
      ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.supervisor_mileage_trips'::regclass
      AND conname = 'supervisor_mileage_trips_status_check'
  ) THEN
    ALTER TABLE public.supervisor_mileage_trips
      ADD CONSTRAINT supervisor_mileage_trips_status_check
      CHECK (status IN ('draft', 'pending', 'approved', 'submitted_hr', 'paid', 'rejected'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.supervisor_mileage_trips'::regclass
      AND conname = 'supervisor_mileage_trips_purpose_check'
  ) THEN
    ALTER TABLE public.supervisor_mileage_trips
      ADD CONSTRAINT supervisor_mileage_trips_purpose_check
      CHECK (purpose IN ('Business', 'Personal', 'Commute'));
  END IF;
END $$;

-- 4. Attach `updated_at` trigger on public.supervisor_mileage_trips
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'supervisor_mileage_trips'
      AND t.tgname = 'trg_supervisor_mileage_trips_updated_at'
      AND NOT t.tgisinternal
  ) THEN
    CREATE TRIGGER trg_supervisor_mileage_trips_updated_at
      BEFORE UPDATE ON public.supervisor_mileage_trips
      FOR EACH ROW
      EXECUTE FUNCTION public.update_updated_at_column();
  END IF;
END $$;

-- 5. Create lightweight presence table `public.supervisor_store_checkins`
CREATE TABLE IF NOT EXISTS public.supervisor_store_checkins (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  supervisor_id text NOT NULL,
  supervisor_name text,
  supervisor_email text,
  business_date date NOT NULL,
  store_id text,
  store_name text NOT NULL,
  source text NOT NULL DEFAULT 'gps_auto',
  latitude double precision,
  longitude double precision,
  checked_in_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.supervisor_store_checkins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.supervisor_store_checkins FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.supervisor_store_checkins TO service_role;

DROP POLICY IF EXISTS "service_role_all_supervisor_store_checkins" ON public.supervisor_store_checkins;
CREATE POLICY "service_role_all_supervisor_store_checkins"
  ON public.supervisor_store_checkins
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- 6. Replace `public.insert_mileage_trip_atomic` with backward-compatible 24-arg signature
--    (Drop exact 23-arg overload inside the same transaction so PostgREST never hits PGRST203 ambiguity.)
DROP FUNCTION IF EXISTS public.insert_mileage_trip_atomic(
  text, text, text, date, text, text, text, numeric, numeric, text, text, text, text, text, boolean, text, text, numeric, numeric, text, boolean, integer, timestamptz
);

CREATE OR REPLACE FUNCTION public.insert_mileage_trip_atomic(
  p_supervisor_id text,
  p_supervisor_name text,
  p_supervisor_email text,
  p_trip_date date,
  p_start_time text,
  p_origin_name text,
  p_destination_name text,
  p_distance_miles numeric,
  p_rate_per_mile numeric DEFAULT 0.76,
  p_origin_type text DEFAULT 'store',
  p_origin_store_id text DEFAULT NULL,
  p_destination_type text DEFAULT 'store',
  p_destination_store_id text DEFAULT NULL,
  p_end_time text DEFAULT NULL,
  p_is_round_trip boolean DEFAULT false,
  p_purpose text DEFAULT 'Business',
  p_purpose_notes text DEFAULT NULL,
  p_parking_amount numeric DEFAULT 0.00,
  p_tolls_amount numeric DEFAULT 0.00,
  p_status text DEFAULT 'pending',
  p_check_last_location boolean DEFAULT true,
  p_dedup_window_minutes integer DEFAULT 60,
  p_reference_created_at timestamptz DEFAULT NULL,
  p_inspection_id bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ref_ts timestamptz := COALESCE(p_reference_created_at, now());
  v_last_trip record;
  v_last_effective_dest text;
  v_dup_id uuid;
  v_inserted_id uuid;
  v_mileage_value numeric;
  v_total_reimbursement numeric;
  v_window integer := GREATEST(COALESCE(p_dedup_window_minutes, 60), 1);
BEGIN
  IF COALESCE(BTRIM(p_supervisor_id), '') = '' THEN
    RAISE EXCEPTION 'p_supervisor_id is required';
  END IF;
  IF COALESCE(BTRIM(p_origin_name), '') = '' OR COALESCE(BTRIM(p_destination_name), '') = '' THEN
    RAISE EXCEPTION 'p_origin_name and p_destination_name are required';
  END IF;
  IF LOWER(BTRIM(p_origin_name)) = LOWER(BTRIM(p_destination_name)) AND NOT COALESCE(p_is_round_trip, false) THEN
    RETURN jsonb_build_object(
      'inserted', false,
      'reason', 'same_origin_and_destination',
      'existing_id', NULL
    );
  END IF;

  -- Serialize concurrent writes for the same supervisor + business day (zero table lock)
  PERFORM pg_advisory_xact_lock(
    hashtext('milesiq_trip|' || BTRIM(p_supervisor_id) || '|' || p_trip_date::text)
  );

  -- 0. Idempotency by linked inspection_id when provided
  IF p_inspection_id IS NOT NULL THEN
    SELECT id
      INTO v_dup_id
      FROM public.supervisor_mileage_trips
     WHERE inspection_id = p_inspection_id
     LIMIT 1;

    IF FOUND THEN
      RETURN jsonb_build_object(
        'inserted', false,
        'reason', 'recent_duplicate',
        'existing_id', v_dup_id
      );
    END IF;
  END IF;

  -- 1. Check effective latest destination today (respecting is_round_trip, ignoring rejected trips)
  IF COALESCE(p_check_last_location, true) THEN
    SELECT id, origin_name, destination_name, is_round_trip
      INTO v_last_trip
      FROM public.supervisor_mileage_trips
     WHERE supervisor_id = BTRIM(p_supervisor_id)
       AND trip_date = p_trip_date
       AND status <> 'rejected'
     ORDER BY created_at DESC
     LIMIT 1;

    IF FOUND THEN
      v_last_effective_dest := CASE
        WHEN COALESCE(v_last_trip.is_round_trip, false) THEN v_last_trip.origin_name
        ELSE v_last_trip.destination_name
      END;

      IF LOWER(BTRIM(COALESCE(v_last_effective_dest, ''))) = LOWER(BTRIM(p_destination_name)) THEN
        RETURN jsonb_build_object(
          'inserted', false,
          'reason', 'already_at_destination',
          'existing_id', v_last_trip.id
        );
      END IF;
    END IF;
  END IF;

  -- 2. Check recent identical leg deduplication within time window (ignoring rejected trips)
  SELECT id
    INTO v_dup_id
    FROM public.supervisor_mileage_trips
   WHERE supervisor_id = BTRIM(p_supervisor_id)
     AND trip_date = p_trip_date
     AND status <> 'rejected'
     AND LOWER(BTRIM(origin_name)) = LOWER(BTRIM(p_origin_name))
     AND LOWER(BTRIM(destination_name)) = LOWER(BTRIM(p_destination_name))
     AND created_at >= (v_ref_ts - make_interval(mins => v_window))
     AND created_at <= (v_ref_ts + make_interval(mins => v_window))
   ORDER BY created_at DESC
   LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'inserted', false,
      'reason', 'recent_duplicate',
      'existing_id', v_dup_id
    );
  END IF;

  -- 3. Insert strictly non-generated columns (PostgreSQL computes mileage_value & total_reimbursement)
  INSERT INTO public.supervisor_mileage_trips (
    supervisor_id,
    supervisor_name,
    supervisor_email,
    trip_date,
    start_time,
    end_time,
    origin_type,
    origin_store_id,
    origin_name,
    destination_type,
    destination_store_id,
    destination_name,
    is_round_trip,
    purpose,
    purpose_notes,
    distance_miles,
    rate_per_mile,
    parking_amount,
    tolls_amount,
    status,
    inspection_id
  ) VALUES (
    BTRIM(p_supervisor_id),
    BTRIM(p_supervisor_name),
    BTRIM(p_supervisor_email),
    p_trip_date,
    p_start_time,
    p_end_time,
    COALESCE(NULLIF(BTRIM(p_origin_type), ''), 'store'),
    NULLIF(BTRIM(COALESCE(p_origin_store_id, '')), ''),
    BTRIM(p_origin_name),
    COALESCE(NULLIF(BTRIM(p_destination_type), ''), 'store'),
    NULLIF(BTRIM(COALESCE(p_destination_store_id, '')), ''),
    BTRIM(p_destination_name),
    COALESCE(p_is_round_trip, false),
    COALESCE(NULLIF(BTRIM(p_purpose), ''), 'Business'),
    p_purpose_notes,
    ROUND(COALESCE(p_distance_miles, 0)::numeric, 2),
    COALESCE(p_rate_per_mile, 0.76),
    COALESCE(p_parking_amount, 0.00),
    COALESCE(p_tolls_amount, 0.00),
    COALESCE(NULLIF(BTRIM(p_status), ''), 'pending'),
    p_inspection_id
  )
  RETURNING id, mileage_value, total_reimbursement
    INTO v_inserted_id, v_mileage_value, v_total_reimbursement;

  RETURN jsonb_build_object(
    'inserted', true,
    'reason', 'created',
    'trip_id', v_inserted_id,
    'mileage_value', v_mileage_value,
    'total_reimbursement', v_total_reimbursement
  );
END;
$$;

REVOKE ALL ON FUNCTION public.insert_mileage_trip_atomic(
  text, text, text, date, text, text, text, numeric, numeric, text, text, text, text, text, boolean, text, text, numeric, numeric, text, boolean, integer, timestamptz, bigint
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.insert_mileage_trip_atomic(
  text, text, text, date, text, text, text, numeric, numeric, text, text, text, text, text, boolean, text, text, numeric, numeric, text, boolean, integer, timestamptz, bigint
) TO service_role;

NOTIFY pgrst, 'reload schema';
