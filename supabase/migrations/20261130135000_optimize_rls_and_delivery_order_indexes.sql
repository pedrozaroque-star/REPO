-- Optimize RLS evaluation (eliminate PL/pgSQL EXCEPTION subtransaction storm in public.teg_staff_role())
-- and add partial B-Tree indexes on public.delivery_platform_orders to eliminate 11.9 GB Sort temp-disk spills.
-- Note: In production, the 3 CREATE INDEX CONCURRENTLY statements were executed online outside a transaction block.

CREATE OR REPLACE FUNCTION public.teg_staff_role()
RETURNS text
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(
    LOWER(
      NULLIF(
        CASE
          WHEN LEFT(BTRIM(COALESCE(current_setting('request.jwt.claims', true), '')), 1) = '{'
            THEN (current_setting('request.jwt.claims', true)::jsonb ->> 'user_role')
          ELSE NULL
        END,
        ''
      )
    ),
    ''
  );
$$;

DROP POLICY IF EXISTS teg_staff_all_toast_employees ON public.toast_employees;
CREATE POLICY teg_staff_all_toast_employees
  ON public.toast_employees
  FOR ALL
  TO authenticated
  USING ((SELECT public.is_teg_staff()))
  WITH CHECK ((SELECT public.is_teg_staff()));

DROP POLICY IF EXISTS teg_staff_all_bc_todos ON public.bc_todos;
CREATE POLICY teg_staff_all_bc_todos
  ON public.bc_todos
  FOR ALL
  TO authenticated
  USING ((SELECT public.is_teg_staff()))
  WITH CHECK ((SELECT public.is_teg_staff()));

DROP POLICY IF EXISTS teg_staff_all_meat_consumption_history ON public.meat_consumption_history;
CREATE POLICY teg_staff_all_meat_consumption_history
  ON public.meat_consumption_history
  FOR ALL
  TO authenticated
  USING ((SELECT public.is_teg_staff()))
  WITH CHECK ((SELECT public.is_teg_staff()));

DROP POLICY IF EXISTS teg_staff_all_notifications ON public.notifications;
CREATE POLICY teg_staff_all_notifications
  ON public.notifications
  FOR ALL
  TO authenticated
  USING ((SELECT public.is_teg_staff()))
  WITH CHECK ((SELECT public.is_teg_staff()));

-- Partial indexes matching quickbooks-journal/route.ts (business_date DESC, id ASC WHERE match_confidence <> 'TOAST_ONLY')
CREATE INDEX IF NOT EXISTS idx_deliv_orders_real_bdate_id
  ON public.delivery_platform_orders (business_date DESC, id ASC)
  WHERE match_confidence <> 'TOAST_ONLY';

CREATE INDEX IF NOT EXISTS idx_deliv_orders_real_store_bdate_id
  ON public.delivery_platform_orders (store_id, business_date DESC, id ASC)
  WHERE match_confidence <> 'TOAST_ONLY';

CREATE INDEX IF NOT EXISTS idx_deliv_orders_real_payout_bdate_id
  ON public.delivery_platform_orders (payout_reference_id, business_date DESC, id ASC)
  WHERE match_confidence <> 'TOAST_ONLY' AND payout_reference_id IS NOT NULL;
