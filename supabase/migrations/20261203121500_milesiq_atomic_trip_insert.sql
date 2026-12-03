-- ============================================================================
-- Migration: 20261203121500_milesiq_atomic_trip_insert.sql
-- Project: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq)
-- Description:
--   Adds an atomic, race-free PostgreSQL RPC (`public.insert_mileage_trip_atomic`)
--   guarded by `pg_advisory_xact_lock` per (supervisor_id, trip_date) to
--   permanently eliminate millisecond-level duplicate/triple GPS check-in &
--   inspection auto-sync trips in `public.supervisor_mileage_trips`.
--   - Strictly omits generated columns (`mileage_value`, `total_reimbursement`).
--   - Respects `is_round_trip` when computing effective last destination.
--   - Callable strictly by `service_role` (revoked from PUBLIC/anon/authenticated).
-- ============================================================================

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
  p_reference_created_at timestamptz DEFAULT NULL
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

  -- 1. Check effective latest destination today (respecting is_round_trip)
  IF COALESCE(p_check_last_location, true) THEN
    SELECT id, origin_name, destination_name, is_round_trip
      INTO v_last_trip
      FROM public.supervisor_mileage_trips
     WHERE supervisor_id = BTRIM(p_supervisor_id)
       AND trip_date = p_trip_date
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

  -- 2. Check recent identical leg deduplication within time window
  SELECT id
    INTO v_dup_id
    FROM public.supervisor_mileage_trips
   WHERE supervisor_id = BTRIM(p_supervisor_id)
     AND trip_date = p_trip_date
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
    status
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
    COALESCE(NULLIF(BTRIM(p_status), ''), 'pending')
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
  text, text, text, date, text, text, text, numeric, numeric, text, text, text, text, text, boolean, text, text, numeric, numeric, text, boolean, integer, timestamptz
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.insert_mileage_trip_atomic(
  text, text, text, date, text, text, text, numeric, numeric, text, text, text, text, text, boolean, text, text, numeric, numeric, text, boolean, integer, timestamptz
) TO service_role;
