-- Migración: Calibración individual de OLLA 1, OLLA 2 o AMBAS (`CALIBRATE_POT`) en modo `2 Ollas` Drive-Thru
-- Convención limpia sin cambiar firma de 10 parámetros (cero sobrecargas SQL):
--   p_event_type = 'CALIBRATE_POT'
--   p_bags       = 1 (OLLA 1), 2 (OLLA 2), 0 (AMBAS ollas)
--   p_level      = 'FULL' | 'THREE_QUARTERS' | 'HALF' | 'LOW' | 'EMPTY' (fracción de 1 olla física = 3.00 Bolsas)
-- También blinda `COMPLETE_COOKING` para que al hervir con OLLA 1 vacía y OLLA 2 fresca NO se borre OLLA 2.

CREATE OR REPLACE FUNCTION public.apply_champurrado_live_event(
  p_store_id bigint,
  p_business_date date,
  p_event_type text,
  p_bags numeric DEFAULT NULL::numeric,
  p_level text DEFAULT NULL::text,
  p_duration_sec integer DEFAULT 900,
  p_order_guid text DEFAULT NULL::text,
  p_bulk_boxes integer DEFAULT 0,
  p_order_label text DEFAULT NULL::text,
  p_actor text DEFAULT 'SYSTEM'::text
)
 RETURNS champurrado_live_state
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_row public.champurrado_live_state;
  v_event text := UPPER(BTRIM(COALESCE(p_event_type, '')));
  v_actor text := COALESCE(NULLIF(BTRIM(COALESCE(p_actor, '')), ''), 'SYSTEM');
  v_init_bags numeric(6,3);
  v_default_cap numeric(5,2) := 3.00;
  v_store_has_dt boolean := false;
  v_store_two_pots boolean := false;
  v_ratio numeric;
  v_new_cap numeric(5,2);
  v_new_bags numeric(6,3);
  v_cook numeric(5,2);
  v_dur integer;
  v_credit numeric(6,3);
  v_deduct numeric(6,3);
  v_guid text := NULLIF(BTRIM(COALESCE(p_order_guid, '')), '');
  v_guids text[];
  v_len integer;
  v_now timestamptz := now();
  v_is_expired boolean;
  v_has_fresh_queued boolean;
  v_next_active_rem numeric(6,3);
  v_overflow numeric(6,3);
  v_new_active_prep timestamptz;
  v_new_active_exp timestamptz;
  v_new_queued_prep timestamptz;
  v_new_queued_exp timestamptz;
  v_new_queued_bags numeric(6,3);
  v_new_discarded numeric(6,2);
  -- Variables para CALIBRATE_POT
  v_target_pot integer;
  v_per_pot numeric(6,3);
  v_target_bags numeric(6,3);
  v_p1 numeric(6,3);
  v_p2 numeric(6,3);
  v_p1_prep timestamptz;
  v_p1_exp timestamptz;
  v_p2_prep timestamptz;
  v_p2_exp timestamptz;
BEGIN
  IF p_store_id IS NULL OR p_business_date IS NULL THEN
    RAISE EXCEPTION 'p_store_id and p_business_date are required';
  END IF;

  SELECT COALESCE(has_drive_thru, false), COALESCE(champurrado_two_pots, false)
    INTO v_store_has_dt, v_store_two_pots
    FROM public.stores
   WHERE id = p_store_id;

  IF v_store_has_dt AND v_store_two_pots THEN
    v_default_cap := 6.00;
  END IF;

  v_init_bags := ROUND(GREATEST(0, LEAST(v_default_cap, COALESCE(p_bags, 0.000)))::numeric, 3);

  INSERT INTO public.champurrado_live_state (
    store_id,
    business_date,
    pot_capacity_bags,
    current_bags,
    active_batch_prepared_at,
    active_batch_expires_at,
    active_batch_remaining_bags,
    calibrated_by
  )
  VALUES (
    p_store_id,
    p_business_date,
    v_default_cap,
    CASE WHEN v_event = 'ENSURE_INIT' THEN v_init_bags ELSE 0.000 END,
    CASE WHEN (CASE WHEN v_event = 'ENSURE_INIT' THEN v_init_bags ELSE 0.000 END) > 0 THEN v_now ELSE NULL END,
    CASE WHEN (CASE WHEN v_event = 'ENSURE_INIT' THEN v_init_bags ELSE 0.000 END) > 0 THEN v_now + interval '6 hours' ELSE NULL END,
    CASE WHEN v_event = 'ENSURE_INIT' THEN v_init_bags ELSE 0.000 END,
    CASE WHEN v_event = 'ENSURE_INIT' THEN v_actor ELSE 'AUTO_INIT' END
  )
  ON CONFLICT (store_id, business_date) DO NOTHING;

  SELECT *
    INTO v_row
    FROM public.champurrado_live_state
   WHERE store_id = p_store_id
     AND business_date = p_business_date
   FOR UPDATE;

  IF v_event = 'ENSURE_INIT' THEN
    RETURN v_row;

  ELSIF v_event = 'CALIBRATE_POT' THEN
    CASE UPPER(BTRIM(COALESCE(p_level, '')))
      WHEN 'FULL' THEN v_ratio := 1.00;
      WHEN 'THREE_QUARTERS' THEN v_ratio := 0.75;
      WHEN 'HALF' THEN v_ratio := 0.50;
      WHEN 'LOW' THEN v_ratio := 0.25;
      WHEN 'EMPTY' THEN v_ratio := 0.00;
      ELSE
        RAISE EXCEPTION 'Invalid p_level for CALIBRATE_POT: %', p_level;
    END CASE;

    v_target_pot := ROUND(COALESCE(p_bags, 1))::integer;
    IF v_target_pot NOT IN (0, 1, 2) THEN
      RAISE EXCEPTION 'Invalid target pot for CALIBRATE_POT: % (expected 0=BOTH, 1=POT1, 2=POT2)', p_bags;
    END IF;

    -- En modo 1 Olla (<5.5 bolsas), calibrar siempre la única olla física
    IF v_row.pot_capacity_bags < 5.50 THEN
      v_new_bags := ROUND((v_row.pot_capacity_bags * v_ratio)::numeric, 3);
      IF v_new_bags <= 0.001 THEN
        v_new_active_prep := NULL;
        v_new_active_exp := NULL;
        v_next_active_rem := 0.000;
      ELSIF v_row.active_batch_expires_at IS NULL OR v_row.current_bags <= 0.001 THEN
        v_new_active_prep := v_now;
        v_new_active_exp := v_now + interval '6 hours';
        v_next_active_rem := v_new_bags;
      ELSE
        v_new_active_prep := v_row.active_batch_prepared_at;
        v_new_active_exp := v_row.active_batch_expires_at;
        v_next_active_rem := v_new_bags;
      END IF;
      v_new_queued_prep := NULL;
      v_new_queued_exp := NULL;
      v_new_queued_bags := 0.000;
    ELSE
      -- Reconstruir Olla 1 / Olla 2 exactamente igual que computeTwoPotVisualSplit()
      v_per_pot := ROUND((v_row.pot_capacity_bags / 2.0)::numeric, 3);
      v_target_bags := ROUND((v_per_pot * v_ratio)::numeric, 3);

      IF COALESCE(v_row.queued_batch_bags, 0) > 0.020 THEN
        v_p1 := LEAST(v_per_pot, GREATEST(0, LEAST(v_row.current_bags, COALESCE(v_row.active_batch_remaining_bags, 0))));
        v_p2 := LEAST(v_per_pot, GREATEST(0, v_row.current_bags - v_p1));
        v_p1_prep := CASE WHEN v_p1 > 0.020 THEN v_row.active_batch_prepared_at ELSE NULL END;
        v_p1_exp := CASE WHEN v_p1 > 0.020 THEN v_row.active_batch_expires_at ELSE NULL END;
        v_p2_prep := CASE WHEN v_p2 > 0.020 THEN COALESCE(v_row.queued_batch_prepared_at, v_row.active_batch_prepared_at) ELSE NULL END;
        v_p2_exp := CASE WHEN v_p2 > 0.020 THEN COALESCE(v_row.queued_batch_expires_at, v_row.active_batch_expires_at) ELSE NULL END;
      ELSE
        v_p1 := LEAST(v_per_pot, GREATEST(0, v_row.current_bags));
        v_p2 := LEAST(v_per_pot, GREATEST(0, v_row.current_bags - v_per_pot));
        v_p1_prep := CASE WHEN v_p1 > 0.020 THEN v_row.active_batch_prepared_at ELSE NULL END;
        v_p1_exp := CASE WHEN v_p1 > 0.020 THEN v_row.active_batch_expires_at ELSE NULL END;
        v_p2_prep := CASE WHEN v_p2 > 0.020 THEN v_row.active_batch_prepared_at ELSE NULL END;
        v_p2_exp := CASE WHEN v_p2 > 0.020 THEN v_row.active_batch_expires_at ELSE NULL END;
      END IF;

      -- Aplicar nivel a Olla 1, Olla 2 o Ambas preservando reloj de 6h existente cuando ya había producto
      IF v_target_pot IN (0, 1) THEN
        v_p1 := v_target_bags;
        IF v_p1 <= 0.001 THEN
          v_p1 := 0.000;
          v_p1_prep := NULL;
          v_p1_exp := NULL;
        ELSIF v_p1_exp IS NULL THEN
          v_p1_prep := v_now;
          v_p1_exp := v_now + interval '6 hours';
        END IF;
      END IF;

      IF v_target_pot IN (0, 2) THEN
        v_p2 := v_target_bags;
        IF v_p2 <= 0.001 THEN
          v_p2 := 0.000;
          v_p2_prep := NULL;
          v_p2_exp := NULL;
        ELSIF v_p2_exp IS NULL THEN
          v_p2_prep := v_now;
          v_p2_exp := v_now + interval '6 hours';
        END IF;
      END IF;

      v_new_bags := ROUND(LEAST(v_row.pot_capacity_bags, v_p1 + v_p2)::numeric, 3);
      v_next_active_rem := ROUND(v_p1::numeric, 3);
      v_new_active_prep := v_p1_prep;
      v_new_active_exp := v_p1_exp;
      v_new_queued_bags := ROUND(v_p2::numeric, 3);
      v_new_queued_prep := v_p2_prep;
      v_new_queued_exp := v_p2_exp;
    END IF;

    UPDATE public.champurrado_live_state
       SET current_bags = v_new_bags,
           active_batch_prepared_at = v_new_active_prep,
           active_batch_expires_at = v_new_active_exp,
           active_batch_remaining_bags = ROUND(v_next_active_rem::numeric, 3),
           queued_batch_prepared_at = v_new_queued_prep,
           queued_batch_expires_at = v_new_queued_exp,
           queued_batch_bags = ROUND(v_new_queued_bags::numeric, 3),
           calibrated_at = v_now,
           calibrated_by = v_actor,
           updated_at = v_now
     WHERE store_id = p_store_id
       AND business_date = p_business_date
    RETURNING * INTO v_row;
    RETURN v_row;

  ELSIF v_event = 'CALIBRATE_LEVEL' THEN
    CASE UPPER(BTRIM(COALESCE(p_level, '')))
      WHEN 'FULL' THEN v_ratio := 1.00;
      WHEN 'THREE_QUARTERS' THEN v_ratio := 0.75;
      WHEN 'HALF' THEN v_ratio := 0.50;
      WHEN 'LOW' THEN v_ratio := 0.25;
      WHEN 'EMPTY' THEN v_ratio := 0.00;
      ELSE
        IF p_bags IS NOT NULL THEN
          v_ratio := NULL;
        ELSE
          RAISE EXCEPTION 'Invalid p_level for CALIBRATE_LEVEL: %', p_level;
        END IF;
    END CASE;

    v_new_bags := CASE
      WHEN v_ratio IS NOT NULL THEN ROUND((v_row.pot_capacity_bags * v_ratio)::numeric, 3)
      ELSE ROUND(GREATEST(0, LEAST(v_row.pot_capacity_bags, p_bags))::numeric, 3)
    END;

    IF v_new_bags <= 0.001 THEN
      v_new_active_prep := NULL;
      v_new_active_exp := NULL;
      v_next_active_rem := 0.000;
      v_new_queued_prep := NULL;
      v_new_queued_exp := NULL;
      v_new_queued_bags := 0.000;
    ELSIF v_row.active_batch_expires_at IS NULL OR v_row.current_bags <= 0.001 THEN
      v_new_active_prep := v_now;
      v_new_active_exp := v_now + interval '6 hours';
      v_next_active_rem := v_new_bags;
      v_new_queued_prep := NULL;
      v_new_queued_exp := NULL;
      v_new_queued_bags := 0.000;
    ELSE
      v_new_active_prep := v_row.active_batch_prepared_at;
      v_new_active_exp := v_row.active_batch_expires_at;
      IF v_new_bags <= v_row.active_batch_remaining_bags THEN
        v_next_active_rem := v_new_bags;
        v_new_queued_prep := NULL;
        v_new_queued_exp := NULL;
        v_new_queued_bags := 0.000;
      ELSE
        v_next_active_rem := GREATEST(v_row.active_batch_remaining_bags, v_new_bags - COALESCE(v_row.queued_batch_bags, 0));
        v_new_queued_prep := v_row.queued_batch_prepared_at;
        v_new_queued_exp := v_row.queued_batch_expires_at;
        v_new_queued_bags := GREATEST(0, v_new_bags - v_next_active_rem);
        IF v_new_queued_bags <= 0.001 THEN
          v_new_queued_prep := NULL;
          v_new_queued_exp := NULL;
          v_new_queued_bags := 0.000;
        ELSIF v_new_queued_exp IS NULL THEN
          v_new_queued_prep := v_now;
          v_new_queued_exp := v_now + interval '6 hours';
        END IF;
      END IF;
    END IF;

    UPDATE public.champurrado_live_state
       SET current_bags = v_new_bags,
           active_batch_prepared_at = v_new_active_prep,
           active_batch_expires_at = v_new_active_exp,
           active_batch_remaining_bags = ROUND(v_next_active_rem::numeric, 3),
           queued_batch_prepared_at = v_new_queued_prep,
           queued_batch_expires_at = v_new_queued_exp,
           queued_batch_bags = ROUND(v_new_queued_bags::numeric, 3),
           calibrated_at = v_now,
           calibrated_by = v_actor,
           updated_at = v_now
     WHERE store_id = p_store_id
       AND business_date = p_business_date
    RETURNING * INTO v_row;
    RETURN v_row;

  ELSIF v_event = 'DISCARD_EXPIRED_POT' THEN
    v_has_fresh_queued := (
      COALESCE(v_row.queued_batch_bags, 0) > 0.050
      AND v_row.queued_batch_expires_at IS NOT NULL
      AND v_row.queued_batch_expires_at > v_now
    );

    IF v_has_fresh_queued THEN
      v_new_discarded := ROUND((COALESCE(v_row.discarded_expired_bags_today, 0) + GREATEST(0, COALESCE(v_row.active_batch_remaining_bags, 0)))::numeric, 2);
      v_new_bags := ROUND(LEAST(v_row.pot_capacity_bags, v_row.queued_batch_bags)::numeric, 3);
      v_new_active_prep := v_row.queued_batch_prepared_at;
      v_new_active_exp := v_row.queued_batch_expires_at;
      v_next_active_rem := v_new_bags;
      v_new_queued_prep := NULL;
      v_new_queued_exp := NULL;
      v_new_queued_bags := 0.000;
    ELSE
      v_new_discarded := ROUND((COALESCE(v_row.discarded_expired_bags_today, 0) + GREATEST(0, v_row.current_bags))::numeric, 2);
      v_new_bags := 0.000;
      v_new_active_prep := NULL;
      v_new_active_exp := NULL;
      v_next_active_rem := 0.000;
      v_new_queued_prep := NULL;
      v_new_queued_exp := NULL;
      v_new_queued_bags := 0.000;
    END IF;

    UPDATE public.champurrado_live_state
       SET current_bags = v_new_bags,
           active_batch_prepared_at = v_new_active_prep,
           active_batch_expires_at = v_new_active_exp,
           active_batch_remaining_bags = ROUND(v_next_active_rem::numeric, 3),
           queued_batch_prepared_at = v_new_queued_prep,
           queued_batch_expires_at = v_new_queued_exp,
           queued_batch_bags = ROUND(v_new_queued_bags::numeric, 3),
           discarded_expired_bags_today = v_new_discarded,
           calibrated_at = v_now,
           calibrated_by = v_actor,
           updated_at = v_now
     WHERE store_id = p_store_id
       AND business_date = p_business_date
    RETURNING * INTO v_row;
    RETURN v_row;

  ELSIF v_event = 'START_COOKING' THEN
    v_cook := GREATEST(1, LEAST(6, ROUND(COALESCE(p_bags, 1.00))))::numeric(5,2);
    v_dur := GREATEST(60, LEAST(7200, COALESCE(p_duration_sec, 900)));

    UPDATE public.champurrado_live_state
       SET cooking_bags = v_cook,
           cooking_started_at = v_now,
           cooking_ends_at = v_now + make_interval(secs => v_dur),
           updated_at = v_now
     WHERE store_id = p_store_id
       AND business_date = p_business_date
    RETURNING * INTO v_row;
    RETURN v_row;

  ELSIF v_event = 'CANCEL_COOKING' THEN
    UPDATE public.champurrado_live_state
       SET cooking_bags = 0.00,
           cooking_started_at = NULL,
           cooking_ends_at = NULL,
           updated_at = v_now
     WHERE store_id = p_store_id
       AND business_date = p_business_date
    RETURNING * INTO v_row;
    RETURN v_row;

  ELSIF v_event = 'COMPLETE_COOKING' THEN
    IF v_row.cooking_bags = 0
       AND v_row.last_completed_cooking_at IS NOT NULL
       AND v_row.last_completed_cooking_at > v_now - interval '12 seconds' THEN
      RETURN v_row;
    END IF;

    v_credit := CASE
      WHEN v_row.cooking_bags >= 1 THEN ROUND(v_row.cooking_bags)
      ELSE GREATEST(1, ROUND(COALESCE(p_bags, 1.00)))
    END;

    v_is_expired := (
      v_row.active_batch_expires_at IS NOT NULL
      AND v_row.active_batch_expires_at <= v_now + interval '30 minutes'
    );
    v_has_fresh_queued := (
      COALESCE(v_row.queued_batch_bags, 0) > 0.050
      AND v_row.queued_batch_expires_at IS NOT NULL
      AND v_row.queued_batch_expires_at > v_now
    );

    -- Si Olla 1 quedó vacía manualmente pero Olla 2 sigue llena y fresca: acreditar la cocción nueva en Olla 1 SIN perder Olla 2
    IF COALESCE(v_row.active_batch_remaining_bags, 0) <= 0.050 AND v_has_fresh_queued THEN
      v_new_discarded := COALESCE(v_row.discarded_expired_bags_today, 0);
      v_per_pot := ROUND((v_row.pot_capacity_bags / 2.0)::numeric, 3);
      v_next_active_rem := ROUND(LEAST(v_per_pot, v_credit)::numeric, 3);
      v_new_active_prep := v_now;
      v_new_active_exp := v_now + interval '6 hours';
      v_new_queued_bags := ROUND(LEAST(v_row.pot_capacity_bags - v_next_active_rem, v_row.queued_batch_bags)::numeric, 3);
      v_new_queued_prep := CASE WHEN v_new_queued_bags > 0.001 THEN v_row.queued_batch_prepared_at ELSE NULL END;
      v_new_queued_exp := CASE WHEN v_new_queued_bags > 0.001 THEN v_row.queued_batch_expires_at ELSE NULL END;
      v_new_bags := ROUND((v_next_active_rem + v_new_queued_bags)::numeric, 3);
    ELSIF v_is_expired AND v_has_fresh_queued THEN
      v_new_discarded := CASE
        WHEN COALESCE(v_row.active_batch_remaining_bags, 0) > 0.150
          THEN ROUND((COALESCE(v_row.discarded_expired_bags_today, 0) + v_row.active_batch_remaining_bags)::numeric, 2)
        ELSE COALESCE(v_row.discarded_expired_bags_today, 0)
      END;
      v_new_bags := ROUND(LEAST(v_row.pot_capacity_bags, v_row.queued_batch_bags + v_credit)::numeric, 3);
      v_new_active_prep := v_row.queued_batch_prepared_at;
      v_new_active_exp := v_row.queued_batch_expires_at;
      v_next_active_rem := GREATEST(0, LEAST(v_new_bags, v_row.queued_batch_bags));
      v_new_queued_bags := GREATEST(0, ROUND((v_new_bags - v_next_active_rem)::numeric, 3));
      v_new_queued_prep := CASE WHEN v_new_queued_bags > 0 THEN v_now ELSE NULL END;
      v_new_queued_exp := CASE WHEN v_new_queued_bags > 0 THEN v_now + interval '6 hours' ELSE NULL END;
    ELSIF v_row.current_bags <= 0.150 OR (v_row.active_batch_expires_at IS NULL AND NOT v_has_fresh_queued) OR v_is_expired THEN
      v_new_discarded := CASE
        WHEN v_is_expired AND v_row.current_bags > 0.150
          THEN ROUND((COALESCE(v_row.discarded_expired_bags_today, 0) + v_row.current_bags)::numeric, 2)
        ELSE COALESCE(v_row.discarded_expired_bags_today, 0)
      END;
      v_new_bags := ROUND(LEAST(v_row.pot_capacity_bags, v_credit)::numeric, 3);
      v_new_active_prep := v_now;
      v_new_active_exp := v_now + interval '6 hours';
      v_next_active_rem := v_new_bags;
      v_new_queued_prep := NULL;
      v_new_queued_exp := NULL;
      v_new_queued_bags := 0.000;
    ELSE
      v_new_discarded := COALESCE(v_row.discarded_expired_bags_today, 0);
      v_new_bags := ROUND(LEAST(v_row.pot_capacity_bags, v_row.current_bags + v_credit)::numeric, 3);
      v_new_active_prep := v_row.active_batch_prepared_at;
      v_new_active_exp := v_row.active_batch_expires_at;
      v_next_active_rem := GREATEST(0, LEAST(v_new_bags, CASE WHEN v_row.active_batch_remaining_bags > 0 THEN v_row.active_batch_remaining_bags ELSE v_row.current_bags END));
      v_new_queued_bags := GREATEST(0, ROUND((v_new_bags - v_next_active_rem)::numeric, 3));
      v_new_queued_prep := CASE WHEN v_new_queued_bags > 0 THEN v_now ELSE NULL END;
      v_new_queued_exp := CASE WHEN v_new_queued_bags > 0 THEN v_now + interval '6 hours' ELSE NULL END;
    END IF;

    UPDATE public.champurrado_live_state
       SET current_bags = v_new_bags,
           active_batch_prepared_at = v_new_active_prep,
           active_batch_expires_at = v_new_active_exp,
           active_batch_remaining_bags = ROUND(v_next_active_rem::numeric, 3),
           queued_batch_prepared_at = v_new_queued_prep,
           queued_batch_expires_at = v_new_queued_exp,
           queued_batch_bags = ROUND(v_new_queued_bags::numeric, 3),
           discarded_expired_bags_today = v_new_discarded,
           produced_bags_today = ROUND((v_row.produced_bags_today + v_credit)::numeric, 2),
           cooking_bags = 0.00,
           cooking_started_at = NULL,
           cooking_ends_at = NULL,
           last_completed_cooking_at = v_now,
           updated_at = v_now
     WHERE store_id = p_store_id
       AND business_date = p_business_date
    RETURNING * INTO v_row;
    RETURN v_row;

  ELSIF v_event = 'POS_SALE_DEDUCT' THEN
    IF v_guid IS NOT NULL AND v_guid = ANY(v_row.last_deducted_order_guids) THEN
      RETURN v_row;
    END IF;

    IF v_guid IS NOT NULL THEN
      v_guids := array_append(v_row.last_deducted_order_guids, v_guid);
      v_len := COALESCE(array_length(v_guids, 1), 0);
      IF v_len > 600 THEN
        v_guids := v_guids[(v_len - 599):v_len];
      END IF;
    ELSE
      v_guids := v_row.last_deducted_order_guids;
    END IF;

    v_deduct := ROUND(GREATEST(0, COALESCE(p_bags, 0))::numeric, 3);
    v_new_bags := ROUND(GREATEST(0, v_row.current_bags - v_deduct)::numeric, 3);

    v_next_active_rem := GREATEST(0, COALESCE(v_row.active_batch_remaining_bags, v_row.current_bags) - v_deduct);
    v_new_active_prep := v_row.active_batch_prepared_at;
    v_new_active_exp := v_row.active_batch_expires_at;
    v_new_queued_prep := v_row.queued_batch_prepared_at;
    v_new_queued_exp := v_row.queued_batch_expires_at;
    v_new_queued_bags := COALESCE(v_row.queued_batch_bags, 0);

    IF v_next_active_rem <= 0.001 THEN
      IF v_new_queued_bags > 0.001 THEN
        v_overflow := GREATEST(0, v_deduct - COALESCE(v_row.active_batch_remaining_bags, 0));
        v_new_active_prep := v_new_queued_prep;
        v_new_active_exp := v_new_queued_exp;
        v_next_active_rem := GREATEST(0, LEAST(v_new_bags, v_new_queued_bags - v_overflow));
        v_new_queued_prep := NULL;
        v_new_queued_exp := NULL;
        v_new_queued_bags := 0.000;
      ELSIF v_new_bags <= 0.001 THEN
        v_new_active_prep := NULL;
        v_new_active_exp := NULL;
        v_next_active_rem := 0.000;
      END IF;
    END IF;

    UPDATE public.champurrado_live_state
       SET current_bags = v_new_bags,
           active_batch_prepared_at = v_new_active_prep,
           active_batch_expires_at = v_new_active_exp,
           active_batch_remaining_bags = ROUND(v_next_active_rem::numeric, 3),
           queued_batch_prepared_at = v_new_queued_prep,
           queued_batch_expires_at = v_new_queued_exp,
           queued_batch_bags = ROUND(v_new_queued_bags::numeric, 3),
           sold_bags_today = ROUND((v_row.sold_bags_today + v_deduct)::numeric, 3),
           last_deducted_order_guids = v_guids,
           last_bulk_alert_at = CASE WHEN COALESCE(p_bulk_boxes, 0) >= 1 THEN v_now ELSE v_row.last_bulk_alert_at END,
           last_bulk_boxes = CASE WHEN COALESCE(p_bulk_boxes, 0) >= 1 THEN p_bulk_boxes ELSE v_row.last_bulk_boxes END,
           last_bulk_order_label = CASE WHEN COALESCE(p_bulk_boxes, 0) >= 1 THEN p_order_label ELSE v_row.last_bulk_order_label END,
           last_bulk_acknowledged_at = CASE WHEN COALESCE(p_bulk_boxes, 0) >= 1 THEN NULL ELSE v_row.last_bulk_acknowledged_at END,
           updated_at = v_now
     WHERE store_id = p_store_id
       AND business_date = p_business_date
    RETURNING * INTO v_row;
    RETURN v_row;

  ELSIF v_event = 'ACK_BULK_ALERT' THEN
    UPDATE public.champurrado_live_state
       SET last_bulk_acknowledged_at = v_now,
           updated_at = v_now
     WHERE store_id = p_store_id
       AND business_date = p_business_date
    RETURNING * INTO v_row;
    RETURN v_row;

  ELSIF v_event = 'SET_POT_CAPACITY' THEN
    v_new_cap := ROUND(GREATEST(1.00, LEAST(6.00, COALESCE(p_bags, 3.00)))::numeric, 2);
    IF v_new_cap > 3.00 AND NOT COALESCE(v_store_has_dt, false) THEN
      RAISE EXCEPTION 'Two pots capacity (>3 bags) is only allowed for Drive-Thru stores';
    END IF;

    v_new_bags := ROUND(LEAST(v_new_cap, v_row.current_bags)::numeric, 3);

    IF v_new_bags <= 0.001 THEN
      v_new_active_prep := NULL;
      v_new_active_exp := NULL;
      v_next_active_rem := 0.000;
      v_new_queued_prep := NULL;
      v_new_queued_exp := NULL;
      v_new_queued_bags := 0.000;
    ELSE
      v_new_active_prep := COALESCE(v_row.active_batch_prepared_at, v_row.queued_batch_prepared_at);
      v_new_active_exp := COALESCE(v_row.active_batch_expires_at, v_row.queued_batch_expires_at);
      v_next_active_rem := LEAST(
        v_new_bags,
        CASE WHEN COALESCE(v_row.active_batch_remaining_bags, 0) > 0 THEN v_row.active_batch_remaining_bags ELSE v_new_bags END
      );
      v_new_queued_bags := GREATEST(0, ROUND((v_new_bags - v_next_active_rem)::numeric, 3));
      IF v_new_queued_bags <= 0.001 THEN
        v_new_queued_prep := NULL;
        v_new_queued_exp := NULL;
        v_new_queued_bags := 0.000;
      ELSE
        v_new_queued_prep := COALESCE(v_row.queued_batch_prepared_at, v_now);
        v_new_queued_exp := COALESCE(v_row.queued_batch_expires_at, v_now + interval '6 hours');
      END IF;
    END IF;

    IF COALESCE(v_store_has_dt, false) THEN
      UPDATE public.stores
         SET champurrado_two_pots = (v_new_cap >= 5.50)
       WHERE id = p_store_id;
    END IF;

    UPDATE public.champurrado_live_state
       SET pot_capacity_bags = v_new_cap,
           current_bags = v_new_bags,
           active_batch_prepared_at = v_new_active_prep,
           active_batch_expires_at = v_new_active_exp,
           active_batch_remaining_bags = ROUND(v_next_active_rem::numeric, 3),
           queued_batch_prepared_at = v_new_queued_prep,
           queued_batch_expires_at = v_new_queued_exp,
           queued_batch_bags = ROUND(v_new_queued_bags::numeric, 3),
           updated_at = v_now
     WHERE store_id = p_store_id
       AND business_date = p_business_date
    RETURNING * INTO v_row;
    RETURN v_row;

  ELSE
    RAISE EXCEPTION 'Unsupported p_event_type: %', p_event_type;
  END IF;
END;
$function$;
