-- =============================================================================
-- Migración: 20261228_kore_toast_contrast_self_learning.sql
-- Módulo: Conciliación Forense Kore Drive-Thru <-> Toast POS + Auto-Aprendizaje
--   con Compuertas (Gated Self-Learning)
-- Proyecto Supabase EXCLUSIVO: teg-tacos-gavilan (ywwwdcvgfculqmcfkihq, us-west-1)
-- Fecha: 2026-12-28
--
-- Reglas obligatorias cumplidas:
--   1) 100% aditiva: NO modifica ni borra filas en dt_kore_sim_sessions ni en
--      dt_kore_learning_items; tampoco ejecuta DELETE + INSERT.
--   2) CERO columnas generadas (GENERATED ALWAYS AS): el backend envía todos
--      los valores atómicos (ej. subtotal_delta_cents) y los CHECK garantizan
--      consistencia aritmética/semántica.
--   3) RLS estricto: acceso exclusivo para service_role (las API routes validan
--      JWT vía verifyStaffAuth + alcance de tienda antes de usar supabaseAdmin).
--   4) Día laboral oficial Tacos Gavilan: America/Los_Angeles (06:00 AM–05:59 AM PT).
--   5) Marca oficial: Tacos Gavilan | Moneda exclusiva: USD (centavos enteros).
--   6) Protección de Postgres ci_small (2 GB RAM): los índices sobre tablas
--      existentes potencialmente > 10 MB van AL FINAL, FUERA de BEGIN..COMMIT,
--      usando CREATE INDEX CONCURRENTLY IF NOT EXISTS + ANALYZE.
--
-- Nota de ejecución segura:
--   - Ejecutar el bloque 1 (BEGIN..COMMIT) primero en ventana de bajo tráfico.
--   - Luego ejecutar cada sentencia CREATE INDEX CONCURRENTLY del bloque 2 por
--     separado (fuera de transacción).
--   - Esta migración NO se ejecuta automáticamente desde código de aplicación.
-- =============================================================================

-- =============================================================================
-- BLOQUE 1: Tablas nuevas aditivas + índices propios (tablas nacen vacías)
-- =============================================================================
BEGIN;

-- -----------------------------------------------------------------------------
-- 1) kore_toast_reconciliations
--    Contraste determinista entre sesión de voz Kore Drive-Thru y ticket real
--    Drive-Thru de Toast POS (fórmula oficial por `selections`:
--    Sum(Item.Price) - Sum(Item.Discounts) - Sum(Item.Refunds) - UnlinkedRefunds).
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.kore_toast_reconciliations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Clave determinista no parcial para UPSERT atómico seguro vía PostgREST (evita 42P10):
  -- ej. "store:6:2026-12-28:sess:<uuid>" o "store:6:2026-12-28:toast:<guid>:<check>"
  reconciliation_key text NOT NULL,
  store_id bigint NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  business_date date NOT NULL,
  kore_session_id uuid REFERENCES public.dt_kore_sim_sessions(id) ON DELETE SET NULL,
  lane smallint CHECK (lane IS NULL OR lane IN (1, 2)),
  session_started_at timestamptz,
  session_ended_at timestamptz,
  audio_path text,
  audio_sha256 text,
  primary_transcript text,
  dual_ear_transcript text,
  kore_ticket_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(kore_ticket_snapshot) = 'object'),
  kore_subtotal_cents integer NOT NULL DEFAULT 0 CHECK (kore_subtotal_cents >= 0),
  kore_outcome text,
  toast_order_guid text,
  toast_check_number text,
  toast_dining_option text,
  toast_opened_at timestamptz,
  toast_closed_at timestamptz,
  toast_ticket_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(toast_ticket_snapshot) = 'object'),
  toast_subtotal_cents integer CHECK (toast_subtotal_cents IS NULL OR toast_subtotal_cents >= 0),
  -- Valor atómico calculado por el backend (kore_subtotal_cents - toast_subtotal_cents).
  -- NO usar GENERATED ALWAYS AS (regla del proyecto contra error 428C9).
  subtotal_delta_cents integer,
  diff_json jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(diff_json) = 'object'),
  match_status text NOT NULL CHECK (
    match_status IN (
      'exact_match',
      'partial_match',
      'unmatched_kore',
      'unmatched_toast',
      'ambiguous_rejected',
      'empty_turn'
    )
  ),
  match_confidence numeric(5, 4) NOT NULL DEFAULT 0
    CHECK (match_confidence >= 0 AND match_confidence <= 1),
  time_delta_ms integer,
  root_cause text NOT NULL CHECK (
    root_cause IN (
      'audio_snr_low',
      'asr_phonetic_miss',
      'cart_logic_bug',
      'modifier_scope_miss',
      'policy_gap',
      'cashier_override_or_upsell',
      'unmatched_toast',
      'exact_match'
    )
  ),
  root_cause_reason text,
  engine_version text,
  reconciliation_version text NOT NULL DEFAULT '1.0.0',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT kore_toast_reconciliations_has_anchor CHECK (
    kore_session_id IS NOT NULL OR toast_order_guid IS NOT NULL
  ),
  CONSTRAINT kore_toast_reconciliations_time_order CHECK (
    session_ended_at IS NULL OR session_started_at IS NULL OR session_ended_at >= session_started_at
  ),
  CONSTRAINT kore_toast_reconciliations_delta_check CHECK (
    toast_subtotal_cents IS NULL
    OR subtotal_delta_cents IS NULL
    OR subtotal_delta_cents = kore_subtotal_cents - toast_subtotal_cents
  )
);

COMMENT ON TABLE public.kore_toast_reconciliations IS
  'Tacos Gavilan: conciliación forense Kore Drive-Thru vs ticket real Toast POS (centavos enteros USD, día laboral PT 6am-5:59am).';

-- Unicidad idempotente no parcial para UPSERT atómico vía PostgREST sin DELETE + INSERT
CREATE UNIQUE INDEX IF NOT EXISTS uq_kore_toast_recon_key
  ON public.kore_toast_reconciliations (reconciliation_key);

CREATE UNIQUE INDEX IF NOT EXISTS uq_kore_toast_recon_store_date_session
  ON public.kore_toast_reconciliations (store_id, business_date, kore_session_id)
  WHERE kore_session_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_kore_toast_recon_store_date_toast_check
  ON public.kore_toast_reconciliations (store_id, business_date, toast_order_guid, toast_check_number)
  WHERE toast_order_guid IS NOT NULL AND toast_check_number IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_kore_toast_recon_store_date_cause
  ON public.kore_toast_reconciliations (store_id, business_date DESC, root_cause);

CREATE INDEX IF NOT EXISTS idx_kore_toast_recon_session
  ON public.kore_toast_reconciliations (kore_session_id)
  WHERE kore_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_kore_toast_recon_engine_ver
  ON public.kore_toast_reconciliations (engine_version, business_date DESC)
  WHERE engine_version IS NOT NULL;

ALTER TABLE public.kore_toast_reconciliations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.kore_toast_reconciliations FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.kore_toast_reconciliations TO service_role;

DROP POLICY IF EXISTS "Service role full access kore_toast_reconciliations" ON public.kore_toast_reconciliations;
CREATE POLICY "Service role full access kore_toast_reconciliations"
  ON public.kore_toast_reconciliations
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- -----------------------------------------------------------------------------
-- 2) kore_audio_quality_metrics
--    Telemetría acústica objetiva de grabaciones reales HME/Behringer/WASAPI.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.kore_audio_quality_metrics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Clave determinista no parcial para UPSERT idempotente (evita 42P10)
  metric_key text NOT NULL,
  store_id bigint NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  business_date date NOT NULL,
  kore_session_id uuid REFERENCES public.dt_kore_sim_sessions(id) ON DELETE SET NULL,
  reconciliation_id uuid REFERENCES public.kore_toast_reconciliations(id) ON DELETE SET NULL,
  lane smallint CHECK (lane IS NULL OR lane IN (1, 2)),
  audio_path text,
  audio_sha256 text,
  sample_rate_hz integer CHECK (sample_rate_hz IS NULL OR sample_rate_hz > 0),
  channels smallint CHECK (channels IS NULL OR (channels >= 1 AND channels <= 8)),
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  peak_dbfs numeric(6, 2),
  rms_dbfs numeric(6, 2),
  noise_floor_dbfs numeric(6, 2),
  clipping_pct numeric(6, 3) CHECK (clipping_pct IS NULL OR (clipping_pct >= 0 AND clipping_pct <= 100)),
  snr_db numeric(6, 2),
  hum_60hz_db numeric(6, 2),
  hum_120hz_db numeric(6, 2),
  hum_180hz_db numeric(6, 2),
  tone_666_7hz_db numeric(6, 2),
  dc_offset numeric(8, 6),
  soft_voice boolean NOT NULL DEFAULT false,
  clipped boolean NOT NULL DEFAULT false,
  noisy boolean NOT NULL DEFAULT false,
  echo_suspect boolean NOT NULL DEFAULT false,
  truncated boolean NOT NULL DEFAULT false,
  flags_json jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(flags_json) = 'array'),
  analyzer_version text NOT NULL DEFAULT '1.0.0',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.kore_audio_quality_metrics IS
  'Tacos Gavilan: métricas acústicas objetivas por audio Drive-Thru (dBFS, clipping, noise floor, SNR, hum 60/120/180Hz y 666.7Hz, flags).';

CREATE UNIQUE INDEX IF NOT EXISTS uq_kore_audio_quality_metric_key
  ON public.kore_audio_quality_metrics (metric_key);

CREATE UNIQUE INDEX IF NOT EXISTS uq_kore_audio_quality_session_sha
  ON public.kore_audio_quality_metrics (kore_session_id, audio_sha256)
  WHERE kore_session_id IS NOT NULL AND audio_sha256 IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_kore_audio_quality_path_sha
  ON public.kore_audio_quality_metrics (store_id, business_date, audio_path, audio_sha256)
  WHERE kore_session_id IS NULL AND audio_path IS NOT NULL AND audio_sha256 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_kore_audio_quality_store_date
  ON public.kore_audio_quality_metrics (store_id, business_date DESC);

CREATE INDEX IF NOT EXISTS idx_kore_audio_quality_flags
  ON public.kore_audio_quality_metrics (store_id, business_date DESC)
  WHERE soft_voice OR clipped OR noisy OR echo_suspect OR truncated;

CREATE INDEX IF NOT EXISTS idx_kore_audio_quality_recon
  ON public.kore_audio_quality_metrics (reconciliation_id)
  WHERE reconciliation_id IS NOT NULL;

ALTER TABLE public.kore_audio_quality_metrics ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.kore_audio_quality_metrics FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.kore_audio_quality_metrics TO service_role;

DROP POLICY IF EXISTS "Service role full access kore_audio_quality_metrics" ON public.kore_audio_quality_metrics;
CREATE POLICY "Service role full access kore_audio_quality_metrics"
  ON public.kore_audio_quality_metrics
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- -----------------------------------------------------------------------------
-- 3) kore_learning_candidates
--    Cola de candidatos de auto-aprendizaje con compuertas (risk_tier, golden set
--    regression gate, promoción canario controlada y auto-rollback medible).
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.kore_learning_candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id bigint REFERENCES public.stores(id) ON DELETE CASCADE,
  dedupe_key text NOT NULL,
  candidate_type text NOT NULL CHECK (
    candidate_type IN (
      'asr_phonetic_alias',
      'menu_synonym',
      'modifier_rule',
      'hardware_audio_alert',
      'policy_gap'
    )
  ),
  risk_tier text NOT NULL CHECK (
    risk_tier IN ('safe_auto_canary', 'owner_approval', 'hardware_ops')
  ),
  status text NOT NULL DEFAULT 'draft' CHECK (
    status IN ('draft', 'canary', 'approved', 'rejected', 'rolled_back')
  ),
  title_es text NOT NULL,
  title_en text NOT NULL,
  proposed_action_es text NOT NULL,
  proposed_action_en text NOT NULL,
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(payload_json) = 'object'),
  evidence_session_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  evidence_reconciliation_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  support_count integer NOT NULL DEFAULT 0 CHECK (support_count >= 0),
  audio_confirmed boolean NOT NULL DEFAULT false,
  regression_status text NOT NULL DEFAULT 'pending' CHECK (
    regression_status IN ('pending', 'passed', 'failed', 'skipped_hardware')
  ),
  regression_report_json jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(regression_report_json) = 'object'),
  -- Métricas antes / después para control canario y auto-rollback
  baseline_error_rate numeric(6, 5)
    CHECK (baseline_error_rate IS NULL OR (baseline_error_rate >= 0 AND baseline_error_rate <= 1)),
  baseline_sample_size integer NOT NULL DEFAULT 0 CHECK (baseline_sample_size >= 0),
  canary_error_rate numeric(6, 5)
    CHECK (canary_error_rate IS NULL OR (canary_error_rate >= 0 AND canary_error_rate <= 1)),
  canary_sample_size integer NOT NULL DEFAULT 0 CHECK (canary_sample_size >= 0),
  promoted_version text,
  rollback_reason text,
  linked_learning_item_id uuid REFERENCES public.dt_kore_learning_items(id) ON DELETE SET NULL,
  safety_notes text,
  reviewed_by bigint,
  reviewed_by_name text,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.kore_learning_candidates IS
  'Tacos Gavilan: candidatos tipados de auto-aprendizaje Kore con compuertas de riesgo, no-regresión y auto-rollback.';

CREATE UNIQUE INDEX IF NOT EXISTS uq_kore_learning_candidates_dedupe
  ON public.kore_learning_candidates (dedupe_key);

CREATE INDEX IF NOT EXISTS idx_kore_learning_candidates_status_tier
  ON public.kore_learning_candidates (status, risk_tier, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_kore_learning_candidates_store
  ON public.kore_learning_candidates (store_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_kore_learning_candidates_regression
  ON public.kore_learning_candidates (regression_status, status);

ALTER TABLE public.kore_learning_candidates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.kore_learning_candidates FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.kore_learning_candidates TO service_role;

DROP POLICY IF EXISTS "Service role full access kore_learning_candidates" ON public.kore_learning_candidates;
CREATE POLICY "Service role full access kore_learning_candidates"
  ON public.kore_learning_candidates
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

NOTIFY pgrst, 'reload schema';

COMMIT;

-- =============================================================================
-- BLOQUE 2: Índices ONLINE sobre tablas existentes potencialmente > 10 MB
-- Ejecutar CADA sentencia POR SEPARADO fuera de BEGIN..COMMIT (autocommit).
-- =============================================================================
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_dt_kore_sim_sessions_native_recon
--   ON public.dt_kore_sim_sessions (store_id, started_at ASC)
--   WHERE model ILIKE 'kore-native%';
-- ANALYZE public.dt_kore_sim_sessions;
--
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_dt_kore_learning_items_dedupe_lookup
--   ON public.dt_kore_learning_items (store_id, status, updated_at DESC)
--   WHERE status IN ('approved', 'auto_applied', 'needs_owner_input');
-- ANALYZE public.dt_kore_learning_items;
--
-- Nota de ejemplo de inserción atómica (SIN columnas GENERATED ALWAYS AS):
-- INSERT INTO public.kore_toast_reconciliations (
--   reconciliation_key, store_id, business_date, kore_session_id, lane,
--   kore_subtotal_cents, toast_order_guid, toast_check_number, toast_subtotal_cents,
--   subtotal_delta_cents, match_status, match_confidence, root_cause, engine_version
-- ) VALUES (
--   'store:6:2026-12-28:sess:00000000-0000-0000-0000-000000000000',
--   6, '2026-12-28', '00000000-0000-0000-0000-000000000000', 1,
--   1899, 'toast-guid-example', '1042', 1899,
--   0, 'exact_match', 0.9600, 'exact_match', '1.6.42'
-- ) ON CONFLICT (reconciliation_key)
--   DO UPDATE SET
--     toast_order_guid = EXCLUDED.toast_order_guid,
--     toast_check_number = EXCLUDED.toast_check_number,
--     toast_subtotal_cents = EXCLUDED.toast_subtotal_cents,
--     subtotal_delta_cents = EXCLUDED.subtotal_delta_cents,
--     diff_json = EXCLUDED.diff_json,
--     match_status = EXCLUDED.match_status,
--     match_confidence = EXCLUDED.match_confidence,
--     root_cause = EXCLUDED.root_cause,
--     updated_at = now();
