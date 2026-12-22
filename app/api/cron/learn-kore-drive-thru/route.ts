/**
 * @module api/cron/learn-kore-drive-thru
 * @description Cron de Aprendizaje Continuo para "Kore Drive-Thru" (`29 5,8,11 * * *` UTC = 9:29 PM, 12:29 AM y
 * 3:29 AM PST — 3×/día en horario valle fuera de `12:00–21:00 PT` y con `>= 3 min` de separación de todos los
 * demás crons). Ejecuta secuencialmente con presupuesto interno de tiempo (`46_000 ms` dentro de `maxDuration = 60`):
 *   1) Análisis de simulaciones pendientes (`dt_kore_sim_sessions` con `analyzed_at IS NULL`) y llamadas telefónicas
 *      (`phone_calls` con `kore_analyzed_at IS NULL`).
 *   2) Destilación segura por lotes del corpus real de audios HME (`distillShadowCorpusInsights`: `<= 120` carros
 *      por corrida, umbral `>= 3` carros recurrentes, 1 llamada Gemini 4 consolidada, todo nuevo hallazgo nace en
 *      `needs_owner_input` `drive_thru_only` + digest de telemetría con 0 slots del prompt).
 *   3) Pre-calentamiento acotado de Fast Clips (`prewarmAllKoreFastClips`, concurrencia `<= 2`).
 *
 * @businessRules
 * - **Fail-closed auth**: exige `Authorization: Bearer <CRON_SECRET>` válido (comparación en tiempo constante) O una
 *   sesión administrativa autenticada con permiso global (`admin` / `supervisor` vía `authorizePhoneModuleRequest`).
 *   Si ninguna credencial es válida, rechaza con `401`/`403` incluso en entornos sin `CRON_SECRET`.
 * - **Protección de servidores (`server-db-protection.md`)**: ejecución 100% secuencial (sin `Promise.all` paralelo
 *   entre análisis DB/LLM y TTS), concurrencia máxima `<= 2` en prewarm, presupuesto de tiempo `46_000 ms`.
 * - **Idempotencia**: seguro de ejecutar múltiples veces al día; nunca borra sesiones reales ni duplica hallazgos.
 *
 * @dataFlow
 * - Vercel Cron (`29 5,8,11 * * *`) o Admin -> `GET / POST /api/cron/learn-kore-drive-thru`
 *   -> `analyzeUnprocessedKoreSessions` -> `distillShadowCorpusInsights` -> `prewarmAllKoreFastClips` -> JSON resumen.
 *
 * @notes
 * - Configurado en `vercel.json` preservando intactos todos los crons críticos (`/api/cron/sync-sales`, `/api/cron/sync-labor`, etc.).
 * - Upgrade 2026-12-13: integra `distillShadowCorpusInsights` (Nivel 2), baja concurrencia de `4` a `<= 2`,
 *   elimina `Promise.all` simultáneo y añade `deadlineMs = startedAt + 46_000`.
 */

import { timingSafeEqual } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { getCronSecret } from '@/lib/auth-server'
import { authorizePhoneModuleRequest } from '@/lib/phone-agent-access'
import {
  analyzeUnprocessedKoreSessions,
  distillShadowCorpusInsights,
  getKoreLearningDashboard,
  type ShadowCorpusDistillationSummary
} from '@/lib/drive-thru-kore-learning'
import { prewarmAllKoreFastClips } from '@/lib/drive-thru-kore-fast-clips'
import { getGeminiKeyPoolWithRemote } from '@/lib/order-ready-tts'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' }
const CRON_TIME_BUDGET_MS = 46_000

function hasValidCronBearer(request: NextRequest): boolean {
  const secret = getCronSecret()
  if (!secret) return false
  const authHeader = request.headers.get('authorization') || request.headers.get('Authorization') || ''
  if (!authHeader.startsWith('Bearer ')) return false
  const provided = authHeader.slice(7).trim()
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(secret, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

async function handleRun(request: NextRequest) {
  const startedAtMs = Date.now()
  const deadlineMs = startedAtMs + CRON_TIME_BUDGET_MS
  try {
    if (!hasValidCronBearer(request)) {
      const auth = await authorizePhoneModuleRequest(request, { permission: 'manage_global' })
      if (!auth.authorized || !auth.user) {
        return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401, headers: NO_STORE_HEADERS })
      }
    }

    const storeParam = request.nextUrl.searchParams.get('storeId')
    const storeId = storeParam && /^\d+$/.test(storeParam) ? Number(storeParam) : null
    const keyPool = await getGeminiKeyPoolWithRemote()
    const isSingleKey = keyPool.length <= 1

    // Fase 1: Sesiones en vivo Kore (`kore-native-*` prioritarias + intervenciones de cajera) + llamadas telefónicas (acotado a 20s / 18 sesiones)
    const summary = await analyzeUnprocessedKoreSessions({
      storeId,
      limit: 18,
      includePhoneCalls: true,
      triggerSource: 'cron_daily',
      deadlineMs: startedAtMs + 20_000
    })

    // Fase 2: Destilación segura por lotes del corpus real HME (exige >= 25s restantes para garantizar ventana completa >= 18s a Gemini 4)
    let shadowDistillation: ShadowCorpusDistillationSummary | { skipped: string } | { error: string }
    if (deadlineMs - Date.now() >= 25_000) {
      shadowDistillation = await distillShadowCorpusInsights({
        storeId: storeId ?? 6,
        maxSessions: 120,
        minRecurrence: 3,
        deadlineMs: Math.min(deadlineMs - 6_000, Date.now() + 26_000)
      }).catch((e: any) => ({ error: String(e?.message || e).slice(0, 180) }))
    } else {
      shadowDistillation = { skipped: 'time_budget_low' }
    }

    // Fase 3: Pre-calentamiento acotado de Fast Clips (secuencial o concurrencia <= 2, nunca 4)
    let fastClipsPrewarm:
      | Awaited<ReturnType<typeof prewarmAllKoreFastClips>>
      | { skipped: string }
      | { error: string }
    if (deadlineMs - Date.now() >= 10_000) {
      fastClipsPrewarm = await prewarmAllKoreFastClips({
        storeIds: storeId ? [storeId] : undefined,
        concurrency: isSingleKey ? 1 : 2,
        maxClipsToSynthesize: 15,
        deadlineMs: Math.max(Date.now() + 4_000, deadlineMs - 2_000)
      }).catch((e: any) => ({ error: String(e?.message || e).slice(0, 180) }))
    } else {
      fastClipsPrewarm = { skipped: 'time_budget_low' }
    }

    const dashboard = await getKoreLearningDashboard(storeId)

    return NextResponse.json(
      {
        ok: true,
        ranAt: new Date().toISOString(),
        elapsedMs: Date.now() - startedAtMs,
        summary,
        shadowDistillation,
        fastClipsPrewarm,
        stats: dashboard.stats
      },
      { headers: NO_STORE_HEADERS }
    )
  } catch (err: any) {
    console.error('[CRON learn-kore-drive-thru] Error:', String(err?.message || err).slice(0, 300))
    return NextResponse.json(
      { ok: false, error: 'Error ejecutando el aprendizaje continuo de Kore Drive-Thru.' },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }
}

export async function GET(request: NextRequest) {
  return handleRun(request)
}

export async function POST(request: NextRequest) {
  return handleRun(request)
}
