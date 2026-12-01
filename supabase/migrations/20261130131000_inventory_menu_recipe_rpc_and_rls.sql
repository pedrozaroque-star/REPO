-- Migration: Transactional save_menu_item_recipe RPC, public.recipes safety checks, and RLS hardening on recipe_automation_rules
-- Project: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq)

-- 1. Harden RLS on public.recipe_automation_rules: SELECT-only for authenticated staff (mutations via service_role APIs with RBAC)
DROP POLICY IF EXISTS teg_staff_all_recipe_automation_rules ON public.recipe_automation_rules;
DROP POLICY IF EXISTS teg_staff_select_recipe_automation_rules ON public.recipe_automation_rules;
CREATE POLICY teg_staff_select_recipe_automation_rules
  ON public.recipe_automation_rules
  FOR SELECT
  TO authenticated
  USING (public.is_teg_staff());

-- 2. Enforce structural safety constraints on public.recipes (non-zero quantity, valid type, non-empty unit)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.recipes'::regclass
      AND conname = 'recipes_type_valid_check'
  ) THEN
    ALTER TABLE public.recipes
      ADD CONSTRAINT recipes_type_valid_check
      CHECK (type IN ('food', 'raw', 'cooked', 'cogs_dine_in', 'cogs_takeout', 'cogs_drive_thru', 'cogs_delivery'))
      NOT VALID;
    ALTER TABLE public.recipes VALIDATE CONSTRAINT recipes_type_valid_check;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.recipes'::regclass
      AND conname = 'recipes_quantity_nonzero_check'
  ) THEN
    ALTER TABLE public.recipes
      ADD CONSTRAINT recipes_quantity_nonzero_check
      CHECK (quantity IS NOT NULL AND quantity <> 0)
      NOT VALID;
    ALTER TABLE public.recipes VALIDATE CONSTRAINT recipes_quantity_nonzero_check;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.recipes'::regclass
      AND conname = 'recipes_unit_nonblank_check'
  ) THEN
    ALTER TABLE public.recipes
      ADD CONSTRAINT recipes_unit_nonblank_check
      CHECK (length(trim(unit)) > 0)
      NOT VALID;
    ALTER TABLE public.recipes VALIDATE CONSTRAINT recipes_unit_nonblank_check;
  END IF;
END $$;

-- 3. Transactional RPC for atomic recipe replacement (replaces non-atomic UPDATE + DELETE + INSERT)
CREATE OR REPLACE FUNCTION public.save_menu_item_recipe(
  p_toast_guid text,
  p_recipe_na boolean,
  p_ingredients jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_is_modifier boolean;
  v_clean_na boolean := COALESCE(p_recipe_na, false);
  v_inserted_count integer := 0;
  v_dup_count integer := 0;
  v_missing_inv_count integer := 0;
  v_bad_row_count integer := 0;
BEGIN
  IF p_toast_guid IS NULL OR length(trim(p_toast_guid)) = 0 THEN
    RAISE EXCEPTION 'INVALID_TOAST_GUID';
  END IF;

  -- Lock menu item row to serialize concurrent saves for the same dish and verify existence
  SELECT COALESCE(is_modifier, false)
    INTO v_is_modifier
    FROM public.toast_menu_items
   WHERE guid = p_toast_guid
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MENU_ITEM_NOT_FOUND:%', p_toast_guid;
  END IF;

  IF p_ingredients IS NULL THEN
    p_ingredients := '[]'::jsonb;
  END IF;

  IF jsonb_typeof(p_ingredients) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_INGREDIENTS_ARRAY';
  END IF;

  -- Pre-validate all rows BEFORE modifying any existing recipes
  IF NOT v_clean_na AND jsonb_array_length(p_ingredients) > 0 THEN
    WITH parsed AS (
      SELECT
        NULLIF(trim(elem->>'inventory_item_id'), '') AS raw_inv_id,
        lower(trim(COALESCE(elem->>'type', 'food'))) AS norm_type,
        trim(COALESCE(elem->>'unit', '')) AS norm_unit,
        CASE
          WHEN elem->>'quantity' ~ '^-?[0-9]+(\.[0-9]+)?$' THEN (elem->>'quantity')::numeric
          ELSE NULL
        END AS norm_qty
      FROM jsonb_array_elements(p_ingredients) AS elem
    )
    SELECT count(*)
      INTO v_bad_row_count
      FROM parsed
     WHERE raw_inv_id IS NULL
        OR raw_inv_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        OR norm_unit = ''
        OR norm_type NOT IN ('food', 'raw', 'cooked', 'cogs_dine_in', 'cogs_takeout', 'cogs_drive_thru', 'cogs_delivery')
        OR norm_qty IS NULL
        OR norm_qty = 0
        OR (norm_qty < 0 AND (NOT v_is_modifier OR norm_type LIKE 'cogs_%'));

    IF v_bad_row_count > 0 THEN
      RAISE EXCEPTION 'INVALID_INGREDIENT_ROWS:%', v_bad_row_count;
    END IF;

    -- Check duplicate (inventory_item_id, type) before deleting existing rows
    WITH parsed AS (
      SELECT
        (trim(elem->>'inventory_item_id'))::uuid AS inv_id,
        lower(trim(COALESCE(elem->>'type', 'food'))) AS norm_type
      FROM jsonb_array_elements(p_ingredients) AS elem
    )
    SELECT count(*)
      INTO v_dup_count
      FROM (
        SELECT inv_id, norm_type
          FROM parsed
         GROUP BY inv_id, norm_type
        HAVING count(*) > 1
      ) d;

    IF v_dup_count > 0 THEN
      RAISE EXCEPTION 'DUPLICATE_INGREDIENT_TYPE:%', v_dup_count;
    END IF;

    -- Check that all referenced inventory_item_id values exist
    WITH parsed AS (
      SELECT DISTINCT (trim(elem->>'inventory_item_id'))::uuid AS inv_id
      FROM jsonb_array_elements(p_ingredients) AS elem
    )
    SELECT count(*)
      INTO v_missing_inv_count
      FROM parsed p
      LEFT JOIN public.inventory_items i ON i.id = p.inv_id
     WHERE i.id IS NULL;

    IF v_missing_inv_count > 0 THEN
      RAISE EXCEPTION 'MISSING_INVENTORY_ITEMS:%', v_missing_inv_count;
    END IF;
  END IF;

  -- Atomic mutation block (rolls back completely on any error)
  UPDATE public.toast_menu_items
     SET recipe_na = v_clean_na
   WHERE guid = p_toast_guid;

  DELETE FROM public.recipes
   WHERE toast_menu_item_guid = p_toast_guid;

  IF NOT v_clean_na AND jsonb_array_length(p_ingredients) > 0 THEN
    INSERT INTO public.recipes (
      toast_menu_item_guid,
      inventory_item_id,
      quantity,
      unit,
      type
    )
    SELECT
      p_toast_guid,
      (trim(elem->>'inventory_item_id'))::uuid,
      (elem->>'quantity')::numeric,
      trim(elem->>'unit'),
      lower(trim(COALESCE(elem->>'type', 'food')))
    FROM jsonb_array_elements(p_ingredients) AS elem;

    GET DIAGNOSTICS v_inserted_count = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'toast_guid', p_toast_guid,
    'recipe_na', v_clean_na,
    'is_modifier', v_is_modifier,
    'inserted_count', v_inserted_count
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.save_menu_item_recipe(text, boolean, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_menu_item_recipe(text, boolean, jsonb) TO service_role;
