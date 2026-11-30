-- ============================================================================
-- Migration: 20261130100000_harden_mobile_app_grants_and_email_auth.sql
-- Project: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq) ONLY
-- Description:
--   Wave 1A Backend Security & Data Integrity Hardening for Tacos Gavilan Customer App:
--   1. Revokes over-broad table grants (TRUNCATE, TRIGGER, REFERENCES, INSERT,
--      UPDATE, DELETE) from `authenticated` (and `PUBLIC`/`anon`) on all 8
--      customer tables (`app_users`, `app_carts`, `app_devices`,
--      `app_favorite_orders`, `app_orders`, `app_quotes`, `app_rewards_balances`,
--      `app_rewards_transactions`), granting ONLY `SELECT` to `authenticated`
--      and full access to `service_role`. All mobile writes flow exclusively
--      through validated `/api/mobile/*` server endpoints.
--   2. Drops direct client write RLS policies on `app_users`, `app_carts`,
--      `app_devices`, and `app_favorite_orders`, replacing them with least-
--      privilege `SELECT`-only policies for `authenticated` + explicit
--      `service_role` full-access policies.
--   3. Normalizes `email` to strictly `lower(trim(email))` on `public.app_users`
--      and `public.app_mobile_otp_challenges`, installs `BEFORE INSERT OR UPDATE`
--      normalization triggers (pinned `search_path = public, pg_temp`), and adds
--      case-insensitive unique index `idx_app_users_email_lower_unique` so
--      application code can use exact `.eq('email', cleanEmail)` without SQL
--      `ILIKE` wildcard injection (`%`/`_`).
--   4. Brings `public.app_menu_cache` into parity with `202610140001`
--      (`category_sort_order`, `item_sort_order`) and adds a covering index for
--      `GET /api/mobile/menu` (`store_id, is_available, last_synced, id`).
--
-- Note on `public.stores` `anon` column restriction:
--   Intentionally deferred in this migration because public page
--   `app/feedback-publico/page.tsx:62` (outside Wave 1A backend scope) currently
--   executes `supabase.from('stores').select('*')` as `anon`. Restricting `anon`
--   columns on `public.stores` before updating `feedback-publico` would trigger
--   `42501 permission denied`. Apply column-level `anon` restriction immediately
--   after `feedback-publico/page.tsx` switches to explicit public columns.
-- ============================================================================

-- 1. Lock down table-level grants on all 8 customer tables (zero TRUNCATE / direct writes for authenticated)
REVOKE ALL ON TABLE
  public.app_users,
  public.app_carts,
  public.app_devices,
  public.app_favorite_orders,
  public.app_orders,
  public.app_quotes,
  public.app_rewards_balances,
  public.app_rewards_transactions
FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE
  public.app_users,
  public.app_carts,
  public.app_devices,
  public.app_favorite_orders,
  public.app_orders,
  public.app_quotes,
  public.app_rewards_balances,
  public.app_rewards_transactions
TO authenticated;

GRANT ALL ON TABLE
  public.app_users,
  public.app_carts,
  public.app_devices,
  public.app_favorite_orders,
  public.app_orders,
  public.app_quotes,
  public.app_rewards_balances,
  public.app_rewards_transactions
TO service_role;

-- 2. Replace write-capable `authenticated` RLS policies with SELECT-only + explicit service_role policies

-- 2a. public.app_users
DROP POLICY IF EXISTS "Users update own app_users profile" ON public.app_users;
DROP POLICY IF EXISTS "Users can view and edit their own profile" ON public.app_users;
DROP POLICY IF EXISTS "Users select own app_users profile" ON public.app_users;
DROP POLICY IF EXISTS "Service role full access app_users" ON public.app_users;

CREATE POLICY "Users select own app_users profile"
  ON public.app_users
  FOR SELECT
  TO authenticated
  USING (auth.uid() = id);

CREATE POLICY "Service role full access app_users"
  ON public.app_users
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- 2b. public.app_carts
DROP POLICY IF EXISTS "Users can manage their own cart" ON public.app_carts;
DROP POLICY IF EXISTS "Users can read own cart" ON public.app_carts;
DROP POLICY IF EXISTS "Service role full access app_carts" ON public.app_carts;

CREATE POLICY "Users can read own cart"
  ON public.app_carts
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY "Service role full access app_carts"
  ON public.app_carts
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- 2c. public.app_devices
DROP POLICY IF EXISTS "Users can manage their own device tokens" ON public.app_devices;
DROP POLICY IF EXISTS "Users can read own devices" ON public.app_devices;
DROP POLICY IF EXISTS "Service role full access app_devices" ON public.app_devices;

CREATE POLICY "Users can read own devices"
  ON public.app_devices
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY "Service role full access app_devices"
  ON public.app_devices
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- 2d. public.app_favorite_orders
DROP POLICY IF EXISTS "Users can manage their favorite orders" ON public.app_favorite_orders;
DROP POLICY IF EXISTS "Users can read own favorite orders" ON public.app_favorite_orders;
DROP POLICY IF EXISTS "Service role full access app_favorite_orders" ON public.app_favorite_orders;

CREATE POLICY "Users can read own favorite orders"
  ON public.app_favorite_orders
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY "Service role full access app_favorite_orders"
  ON public.app_favorite_orders
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- 2e. Ensure explicit service_role policies on app_orders, app_rewards_balances, app_rewards_transactions
DROP POLICY IF EXISTS "Service role full access app_orders" ON public.app_orders;
CREATE POLICY "Service role full access app_orders"
  ON public.app_orders
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access app_rewards_balances" ON public.app_rewards_balances;
CREATE POLICY "Service role full access app_rewards_balances"
  ON public.app_rewards_balances
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access app_rewards_transactions" ON public.app_rewards_transactions;
CREATE POLICY "Service role full access app_rewards_transactions"
  ON public.app_rewards_transactions
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- 3. Normalize emails strictly to lower(trim(email)) + trigger + unique lower(email) index
UPDATE public.app_users
SET email = lower(trim(email))
WHERE email IS NOT NULL
  AND email <> lower(trim(email));

UPDATE public.app_mobile_otp_challenges
SET email = lower(trim(email))
WHERE email <> lower(trim(email));

CREATE OR REPLACE FUNCTION public.fn_normalize_mobile_email_lowercase()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.email IS NOT NULL THEN
    NEW.email := NULLIF(lower(trim(NEW.email)), '');
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_normalize_mobile_email_lowercase() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_normalize_mobile_email_lowercase() TO service_role;

DROP TRIGGER IF EXISTS trg_normalize_app_users_email ON public.app_users;
CREATE TRIGGER trg_normalize_app_users_email
  BEFORE INSERT OR UPDATE OF email ON public.app_users
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_normalize_mobile_email_lowercase();

DROP TRIGGER IF EXISTS trg_normalize_app_mobile_otp_email ON public.app_mobile_otp_challenges;
CREATE TRIGGER trg_normalize_app_mobile_otp_email
  BEFORE INSERT OR UPDATE OF email ON public.app_mobile_otp_challenges
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_normalize_mobile_email_lowercase();

CREATE UNIQUE INDEX IF NOT EXISTS idx_app_users_email_lower_unique
  ON public.app_users (lower(email))
  WHERE email IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_app_favorite_orders_user_name
  ON public.app_favorite_orders (user_id, name);

-- 4. Parity & covering index on public.app_menu_cache (~7.5 MB, < 10 MB)
ALTER TABLE public.app_menu_cache
  ADD COLUMN IF NOT EXISTS category_sort_order INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS item_sort_order INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_app_menu_cache_store_sort
  ON public.app_menu_cache (store_id, is_available, category_sort_order, item_sort_order);

CREATE INDEX IF NOT EXISTS idx_app_menu_cache_store_avail_synced
  ON public.app_menu_cache (store_id, is_available, last_synced, id);

ANALYZE public.app_users;
ANALYZE public.app_mobile_otp_challenges;
ANALYZE public.app_favorite_orders;
ANALYZE public.app_menu_cache;
