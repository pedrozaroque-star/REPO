-- ============================================================================
-- Migration: Food Cost & Packaging Remediation (Catalog, Recipes, Trigger, Usage Log)
-- Date: 2026-12-02
-- Project: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq, us-west-1)
-- Description:
--   1. Restricts `public.invalidate_food_cost_cache_on_inventory_change()` so
--      daily supplier/QuickBooks price updates ONLY invalidate `business_date >= todayLA`
--      (6:00 AM America/Los_Angeles business day rollover) and NEVER wipe closed
--      historical days (eliminating the daily 05:23-05:44 AM PST 8-day blackout).
--   2. Adds `updated_at TIMESTAMPTZ DEFAULT now()` to `public.inventory_usage_log`
--      (instant O(1) metadata DDL, zero table rewrite on 67k+ rows).
--   3. Fixes incorrect pack multipliers on two active Viele catalog items used
--      in POS recipes + heals their corrupted Aug/Sep 2026 `inventory_price_history`:
--      - `CRCOMA` (`1a274ecd-aac7-4208-8a95-6c98ea6339ac`): `50 -> 1000` ($0.04393/pza)
--      - `PCSUIN500` (`71430c60-3826-47cb-a300-a08d3d8273fb`): `1200 -> 500` ($0.02574/pza)
--   4. Reclassifies `721PR` (Foil Sheets) on modifier `"En Aluminio (In Store)"`
--      (`8c55685a-4d53-4ab3-b1b4-0b67fde3062d`) from `type = 'food'` to packaging
--      across all 4 channels (`cogs_dine_in`, `cogs_takeout`, `cogs_drive_thru`,
--      `cogs_delivery`) matching the other 64 active `721PR` recipes.
--   5. Adds missing `cogs_dine_in` and `cogs_takeout` packaging recipes for `Flan`
--      (`0075526b-...`) and `Cheesecake` (`03e71aca-...`), aligned 100% with
--      `lib/inventory/ticket-packaging.ts` (`HESP`/`HEFO` in-store utensils +
--      `0.4 pza ELTSBALA` takeout bag matching existing `cogs_drive_thru`).
--   6. Removes duplicate `Cover Para Taco` (`cb91a193-...`) from `store_order_template`
--      `order_type = 'daily'` at La Puente (`store_id = 10`, retaining `'liquids'`),
--      and safely unifies orphaned duplicate `315W Cover Para Taco` (`fdd02dab-...`,
--      0 QB mappings, 0 recipes) into canonical `cb91a193-...` preserving all
--      historical order lines, counts, PARs (including Store #6), and price history.
-- ============================================================================

-- 1. Restrict `invalidate_food_cost_cache_on_inventory_change()` to `business_date >= todayLA`
--    (Applied FIRST so catalog updates in Step 3 never wipe closed historical days.)
CREATE OR REPLACE FUNCTION public.invalidate_food_cost_cache_on_inventory_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_today_la date;
BEGIN
  IF (OLD.purchase_unit_cost IS DISTINCT FROM NEW.purchase_unit_cost)
     OR (OLD.quantity_per_unit IS DISTINCT FROM NEW.quantity_per_unit)
     OR (OLD.unit_measure IS DISTINCT FROM NEW.unit_measure)
     OR (OLD.unit_type IS DISTINCT FROM NEW.unit_type)
     OR (OLD.yield_percent IS DISTINCT FROM NEW.yield_percent) THEN
    -- Business day in America/Los_Angeles starts at 06:00 AM.
    -- Closed past days are priced historically via `inventory_price_history`
    -- and MUST NEVER be deleted by daily supplier/QuickBooks price updates.
    v_today_la := ((NOW() AT TIME ZONE 'America/Los_Angeles') - INTERVAL '6 hours')::date;
    DELETE FROM public.food_cost_daily_cache
     WHERE business_date >= v_today_la;
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE EXECUTE ON FUNCTION
  public.invalidate_food_cost_cache_on_inventory_change()
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.invalidate_food_cost_cache_on_inventory_change()
TO service_role;

-- 2. Add `updated_at` column to `public.inventory_usage_log` (metadata-only O(1) DDL)
ALTER TABLE public.inventory_usage_log
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();

-- 3. Fix pack multipliers for `CRCOMA` (50 -> 1000) and `PCSUIN500` (1200 -> 500)
--    across `inventory_items`, `supplier_item_mappings`, and corrupted Aug/Sep 2026
--    rows in `inventory_price_history` so historical backfills compute exact unit costs.
UPDATE public.inventory_items
SET quantity_per_unit = 1000,
    updated_at = NOW()
WHERE id = '1a274ecd-aac7-4208-8a95-6c98ea6339ac' -- CRCOMA (Nestle Coffee-Mate Original Creamer)
  AND quantity_per_unit IS DISTINCT FROM 1000;

UPDATE public.supplier_item_mappings
SET pack_quantity = 1000,
    updated_at = NOW()
WHERE id = 'db04c25c-d020-4cfa-91a6-3301c7c1db77' -- CRCOMA -> 1a274ecd
  AND supplier_sku = 'CRCOMA'
  AND pack_quantity IS DISTINCT FROM 1000;

UPDATE public.inventory_price_history
SET quantity_per_unit = 1000
WHERE inventory_item_id = '1a274ecd-aac7-4208-8a95-6c98ea6339ac'
  AND quantity_per_unit = 50;

UPDATE public.inventory_items
SET quantity_per_unit = 500,
    updated_at = NOW()
WHERE id = '71430c60-3826-47cb-a300-a08d3d8273fb' -- PCSUIN500 (Sugar in the Raw Packets)
  AND quantity_per_unit IS DISTINCT FROM 500;

UPDATE public.supplier_item_mappings
SET pack_quantity = 500,
    updated_at = NOW()
WHERE id = '034c2d1e-e74c-4bec-9e31-8a87ca1bd293' -- PCSUIN500 -> 71430c60
  AND supplier_sku = 'PCSUIN500'
  AND pack_quantity IS DISTINCT FROM 500;

UPDATE public.inventory_price_history
SET quantity_per_unit = 500
WHERE inventory_item_id = '71430c60-3826-47cb-a300-a08d3d8273fb'
  AND quantity_per_unit = 1200;

-- 4. Reclassify `721PR` on `"En Aluminio (In Store)"` from `type = 'food'` to all 4 `cogs_*` channels
UPDATE public.recipes
SET type = 'cogs_takeout'
WHERE id = '5e22fea0-ad2a-4362-b116-ba60a62627d8'
  AND toast_menu_item_guid = '8c55685a-4d53-4ab3-b1b4-0b67fde3062d'
  AND inventory_item_id = 'c037c42a-8ad9-4aed-a6da-5143ecdee737'
  AND type = 'food'
  AND NOT EXISTS (
    SELECT 1
    FROM public.recipes r2
    WHERE r2.toast_menu_item_guid = '8c55685a-4d53-4ab3-b1b4-0b67fde3062d'
      AND r2.inventory_item_id = 'c037c42a-8ad9-4aed-a6da-5143ecdee737'
      AND r2.type = 'cogs_takeout'
  );

DELETE FROM public.recipes
WHERE toast_menu_item_guid = '8c55685a-4d53-4ab3-b1b4-0b67fde3062d'
  AND inventory_item_id = 'c037c42a-8ad9-4aed-a6da-5143ecdee737'
  AND type = 'food';

INSERT INTO public.recipes (toast_menu_item_guid, inventory_item_id, quantity, unit, type)
VALUES
  ('8c55685a-4d53-4ab3-b1b4-0b67fde3062d', 'c037c42a-8ad9-4aed-a6da-5143ecdee737', 1, 'pza', 'cogs_dine_in'),
  ('8c55685a-4d53-4ab3-b1b4-0b67fde3062d', 'c037c42a-8ad9-4aed-a6da-5143ecdee737', 1, 'pza', 'cogs_takeout'),
  ('8c55685a-4d53-4ab3-b1b4-0b67fde3062d', 'c037c42a-8ad9-4aed-a6da-5143ecdee737', 1, 'pza', 'cogs_drive_thru'),
  ('8c55685a-4d53-4ab3-b1b4-0b67fde3062d', 'c037c42a-8ad9-4aed-a6da-5143ecdee737', 1, 'pza', 'cogs_delivery')
ON CONFLICT (toast_menu_item_guid, inventory_item_id, type) DO NOTHING;

-- 5. Add missing `cogs_dine_in` and `cogs_takeout` packaging recipes for `Flan` and `Cheesecake`
--    Verified against existing `cogs_drive_thru`/`cogs_delivery` rows and `lib/inventory/ticket-packaging.ts`:
--      - Flan (`0075526b-...`): `HESP` (in-store/takeout white spoon, `d11c55da-...`) + `0.4 ELTSBALA` (`a6314be5-...`) in takeout
--      - Cheesecake (`03e71aca-...`): `HEFO` (in-store/takeout white fork, `d920800f-...`) + `0.4 ELTSBALA` (`a6314be5-...`) in takeout
INSERT INTO public.recipes (toast_menu_item_guid, inventory_item_id, quantity, unit, type)
VALUES
  -- Flan (`0075526b-a9dc-4f4e-a734-a4e4195fe4c7`)
  ('0075526b-a9dc-4f4e-a734-a4e4195fe4c7', 'd11c55da-7bd1-4133-883c-f28eb9a31936', 1,   'pza', 'cogs_dine_in'), -- HESP Spoon
  ('0075526b-a9dc-4f4e-a734-a4e4195fe4c7', 'd11c55da-7bd1-4133-883c-f28eb9a31936', 1,   'pza', 'cogs_takeout'), -- HESP Spoon
  ('0075526b-a9dc-4f4e-a734-a4e4195fe4c7', 'a6314be5-ded6-45de-8a42-4fe1a48582a0', 0.4, 'pza', 'cogs_takeout'), -- ELTSBALA Bag

  -- Cheesecake (`03e71aca-a566-425e-bf6a-31ae9148b7b2`)
  ('03e71aca-a566-425e-bf6a-31ae9148b7b2', 'd920800f-e0ca-4799-8434-fea7712f7e98', 1,   'pza', 'cogs_dine_in'), -- HEFO Fork
  ('03e71aca-a566-425e-bf6a-31ae9148b7b2', 'd920800f-e0ca-4799-8434-fea7712f7e98', 1,   'pza', 'cogs_takeout'), -- HEFO Fork
  ('03e71aca-a566-425e-bf6a-31ae9148b7b2', 'a6314be5-ded6-45de-8a42-4fe1a48582a0', 0.4, 'pza', 'cogs_takeout')  -- ELTSBALA Bag
ON CONFLICT (toast_menu_item_guid, inventory_item_id, type) DO NOTHING;

-- 6. Remove `Cover Para Taco` from La Puente (`store_id = 10`) `daily` order template
--    (keeps existing `order_type = 'liquids'` row `335d8fed-...`, matching all other 14 stores)
DELETE FROM public.store_order_template
WHERE store_id = 10
  AND inventory_item_id = 'cb91a193-87fd-402b-88ca-f9cec8d15a25'
  AND order_type = 'daily';

-- 7. Safely unify duplicate `315W Cover Para Taco` (`fdd02dab-...`) into canonical
--    `Cover Para Taco` (`cb91a193-...`, owner of QB item `593` and 144 recipes).
--    Note: `public.inventory_items` has no `is_active` column, so we repoint all
--    non-conflicting history (7 order lines, 8 counts, 2 price history rows,
--    Store #6 `inventory_par_ideal`, non-overlapping `inventory_weekly_bases`),
--    assign `sku = '315W'` onto canonical `cb91a193-...`, and delete the orphaned duplicate.
DO $$
DECLARE
  v_main_id constant uuid := 'cb91a193-87fd-402b-88ca-f9cec8d15a25';
  v_dup_id  constant uuid := 'fdd02dab-c6c8-4b6b-89a2-8e557af07622';
BEGIN
  IF EXISTS (SELECT 1 FROM public.inventory_items WHERE id = v_main_id)
     AND EXISTS (SELECT 1 FROM public.inventory_items WHERE id = v_dup_id) THEN

    -- Preserve warehouse SKU `315W` on canonical item if currently unset
    UPDATE public.inventory_items
    SET sku = '315W',
        updated_at = NOW()
    WHERE id = v_main_id
      AND (sku IS NULL OR btrim(sku) = '');

    -- Repoint historical order lines (7 July 2026 rows, 0 order conflicts)
    UPDATE public.inventory_order_lines l
    SET inventory_item_id = v_main_id
    WHERE l.inventory_item_id = v_dup_id
      AND NOT EXISTS (
        SELECT 1 FROM public.inventory_order_lines m
        WHERE m.order_id = l.order_id
          AND m.inventory_item_id = v_main_id
      );

    -- Repoint historical counts (8 July 2026 rows, 0 store/date conflicts)
    UPDATE public.inventory_counts c
    SET inventory_item_id = v_main_id
    WHERE c.inventory_item_id = v_dup_id
      AND NOT EXISTS (
        SELECT 1 FROM public.inventory_counts m
        WHERE m.store_id = c.store_id
          AND m.count_date = c.count_date
          AND m.inventory_item_id = v_main_id
      );

    -- Repoint March/June 2026 $81.60 price history onto canonical item
    UPDATE public.inventory_price_history
    SET inventory_item_id = v_main_id
    WHERE inventory_item_id = v_dup_id;

    -- Preserve any store PAR ideal missing on canonical item (specifically Store #6 LA Central)
    UPDATE public.inventory_par_ideal p
    SET inventory_item_id = v_main_id
    WHERE p.inventory_item_id = v_dup_id
      AND NOT EXISTS (
        SELECT 1 FROM public.inventory_par_ideal m
        WHERE m.store_id = p.store_id
          AND m.inventory_item_id = v_main_id
      );

    DELETE FROM public.inventory_par_ideal
    WHERE inventory_item_id = v_dup_id;

    -- Preserve any non-overlapping weekly base rows, then remove redundant duplicate copies
    UPDATE public.inventory_weekly_bases w
    SET inventory_item_id = v_main_id
    WHERE w.inventory_item_id = v_dup_id
      AND NOT EXISTS (
        SELECT 1 FROM public.inventory_weekly_bases m
        WHERE m.store_id = w.store_id
          AND m.week_start_date = w.week_start_date
          AND m.inventory_item_id = v_main_id
      );

    DELETE FROM public.inventory_weekly_bases
    WHERE inventory_item_id = v_dup_id;

    -- Safety guard: never delete if any unexpected QBO mapping or recipe was added
    IF NOT EXISTS (SELECT 1 FROM public.quickbooks_mappings WHERE inventory_item_id = v_dup_id)
       AND NOT EXISTS (SELECT 1 FROM public.recipes WHERE inventory_item_id = v_dup_id)
       AND NOT EXISTS (SELECT 1 FROM public.store_order_template WHERE inventory_item_id = v_dup_id)
       AND NOT EXISTS (SELECT 1 FROM public.supplier_item_mappings WHERE master_item_id = v_dup_id) THEN
      BEGIN
        DELETE FROM public.inventory_items WHERE id = v_dup_id;
      EXCEPTION WHEN foreign_key_violation THEN
        UPDATE public.inventory_items
        SET name = '[INACTIVO DUPLICADO] Cover Para Taco (usar cb91a193)',
            sku = NULL,
            updated_at = NOW()
        WHERE id = v_dup_id;
      END;
    END IF;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
