-- Web Push Subscriptions (Mobile PWA iOS/Android + Desktop Chrome/Edge) + Secure VAPID Keys
CREATE TABLE IF NOT EXISTS public.push_vapid_keys (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  subject TEXT NOT NULL,
  public_key TEXT NOT NULL,
  private_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.user_push_subscriptions (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  device_label TEXT,
  user_agent TEXT,
  is_active BOOLEAN NOT NULL DEFAULT true,
  last_success_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_push_subscriptions_user_active
  ON public.user_push_subscriptions (user_id, is_active)
  WHERE is_active = true;

ALTER TABLE public.push_vapid_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_push_subscriptions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.push_vapid_keys FROM anon, authenticated;
REVOKE ALL ON TABLE public.user_push_subscriptions FROM anon;
