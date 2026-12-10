-- Basecamp SMS Alerts (Twilio Toll-Free) + User Consent/Opt-Out Preferences + Audit Logs
ALTER TABLE public.bc_system_config
  ADD COLUMN IF NOT EXISTS sms_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS sms_from_number TEXT,
  ADD COLUMN IF NOT EXISTS sms_phone_sid TEXT,
  ADD COLUMN IF NOT EXISTS sms_tollfree_verification_sid TEXT,
  ADD COLUMN IF NOT EXISTS sms_tollfree_status TEXT NOT NULL DEFAULT 'NOT_SUBMITTED',
  ADD COLUMN IF NOT EXISTS sms_cooldown_minutes INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS sms_notify_on_todo_comment BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS sms_notify_on_todo_assigned BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS sms_notify_on_message_published BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS sms_notify_on_message_comment BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS sms_notify_on_mentions BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS sms_notify_on_completed BOOLEAN NOT NULL DEFAULT false;

UPDATE public.bc_system_config
SET
  sms_from_number = COALESCE(NULLIF(sms_from_number, ''), '+18887753129'),
  sms_phone_sid = COALESCE(NULLIF(sms_phone_sid, ''), 'PNaefcd548ddfeadfda3e05e82c6d67665'),
  sms_tollfree_status = COALESCE(NULLIF(sms_tollfree_status, ''), 'NOT_SUBMITTED'),
  updated_at = NOW()
WHERE id = 1;

CREATE TABLE IF NOT EXISTS public.basecamp_sms_preferences (
  user_id BIGINT PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  sms_enabled BOOLEAN NOT NULL DEFAULT true,
  sms_opted_out BOOLEAN NOT NULL DEFAULT false,
  opted_in_at TIMESTAMPTZ DEFAULT NOW(),
  opted_out_at TIMESTAMPTZ,
  opt_in_source TEXT NOT NULL DEFAULT 'internal_employee_directory',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.basecamp_sms_logs (
  id BIGSERIAL PRIMARY KEY,
  twilio_message_sid TEXT,
  event_type TEXT NOT NULL,
  recording_type TEXT,
  recording_id TEXT,
  project_id TEXT,
  actor_name TEXT,
  recipient_user_id BIGINT REFERENCES public.users(id) ON DELETE SET NULL,
  recipient_name TEXT,
  recipient_phone TEXT NOT NULL,
  body_preview TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  error_code TEXT,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_basecamp_sms_logs_cooldown
  ON public.basecamp_sms_logs (recipient_user_id, recording_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_basecamp_sms_logs_twilio_sid
  ON public.basecamp_sms_logs (twilio_message_sid)
  WHERE twilio_message_sid IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_basecamp_sms_logs_created_at
  ON public.basecamp_sms_logs (created_at DESC);

ALTER TABLE public.basecamp_sms_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.basecamp_sms_logs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.basecamp_sms_preferences FROM anon;
REVOKE ALL ON TABLE public.basecamp_sms_logs FROM anon;
