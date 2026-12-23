/**
 * @module api/drive-thru/kore/native-sim
 * @description Endpoint de simulación web conectado al **MISMO motor real `KoreOrderBrain` de `#6 LA Central`**
 *   (`services/kore-native/engine/order-brain.ts`). Elimina por completo la desincronización histórica entre
 *   el Simulador Web (`gemini-4-live` legacy) y el servicio nativo Windows `TEG-KoreNative`.
 *
 * @businessRules
 * - Auth obligatoria: `authorizePhoneModuleRequest(request, { permission: 'simulate', targetStoreId })`.
 * - Cero llamadas extras a DB por turno: cachea el cerebro inicializado (`menu`, `learnedRules`, `knowledgeEntries`,
 *   `specialHoursRows`, `outOfStock`) por `storeId` en RAM y reutiliza `supabaseAdmin` compartido.
 * - Estado 100 % stateless entre instancias serverless de Vercel mediante `exportSnapshot()` / `hydrateSnapshot()`.
 * - Solo lectura/simulación: jamás escribe en Toast ni cocina (solo guarda en `dt_kore_sim_sessions` vía `/sessions`
 *   cuando el usuario confirma o pulsa "Guardar simulación").
 *
 * @dataFlow
 * - `POST { action: 'start' | 'turn', storeId, lang?, text?, snapshot? }`
 *   -> hidrata `KoreOrderBrain` -> `processCustomerTurn(text)` -> `{ replyText, order, totals, toolsExecuted,
 *      usedFastPath, brainMs, snapshot, engineVersion, store, ... }`.
 *
 * @notes
 * - TEG-KoreNative v1.6.7 (2026-12-23): creado para atender Opción A aprobada por Carlos tras las 2 simulaciones
 *   (`488efddb` y `9776acb4`) donde el simulador viejo `gemini-4-live` cobró `Side Order Carne ($5.59)` por jalapeños gratis.
 */

import { NextRequest, NextResponse } from 'next/server'
import { authorizePhoneModuleRequest } from '@/lib/phone-agent-access'
import { formatCustomerStoreName } from '@/lib/customer-store-names'
import { supabaseAdmin } from '@/lib/supabase'
import {
  KORE_NATIVE_ENGINE_VERSION,
  KoreOrderBrain,
  type KoreOrderBrainSnapshot,
} from '@/services/kore-native/engine/order-brain'
import type { KoreLang } from '@/services/kore-native/engine/types'
import { computeKoreTotals } from '@/lib/drive-thru-kore-order'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' }
const BRAIN_CACHE_TTL_MS = 10 * 60 * 1000
const MAX_SIM_TEXT_CHARS = 600
const MAX_RATE_BUCKETS = 1000

const rateBuckets = new Map<string, number[]>()
const brainCache = new Map<number, { brain: KoreOrderBrain; initAtMs: number; busyChain: Promise<void> }>()

function checkRateLimit(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now()
  if (rateBuckets.size >= MAX_RATE_BUCKETS && !rateBuckets.has(key)) {
    const oldest = rateBuckets.keys().next().value
    if (oldest) rateBuckets.delete(oldest)
  }
  const hits = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs)
  if (hits.length >= limit) {
    rateBuckets.set(key, hits)
    return false
  }
  hits.push(now)
  rateBuckets.set(key, hits)
  return true
}

function jsonErr(message: string, status: number): NextResponse {
  return NextResponse.json({ error: message }, { status, headers: NO_STORE_HEADERS })
}

async function getOrInitBrain(storeId: number): Promise<KoreOrderBrain> {
  const cached = brainCache.get(storeId)
  if (cached && Date.now() - cached.initAtMs < BRAIN_CACHE_TTL_MS) {
    await cached.brain.refreshKnowledgeAndRulesIfNeeded(false)
    await cached.brain.refreshOutOfStockIfNeeded(false)
    return cached.brain
  }
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  const geminiApiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY || ''
  if (!supabaseUrl || !supabaseServiceKey || !geminiApiKey) {
    throw new Error('Faltan variables de entorno de Supabase o Gemini en el servidor.')
  }
  const brain = new KoreOrderBrain({
    storeId,
    geminiApiKey,
    supabaseUrl,
    supabaseServiceKey,
    supabaseClient: supabaseAdmin,
  })
  await brain.init()
  brainCache.set(storeId, { brain, initAtMs: Date.now(), busyChain: Promise.resolve() })
  return brain
}

async function withStoreBrainLock<T>(storeId: number, fn: (brain: KoreOrderBrain) => Promise<T>): Promise<T> {
  const brain = await getOrInitBrain(storeId)
  const entry = brainCache.get(storeId)!
  let release!: () => void
  const next = new Promise<void>((res) => {
    release = res
  })
  const prev = entry.busyChain
  entry.busyChain = prev.then(() => next, () => next)
  await prev
  try {
    return await fn(brain)
  } finally {
    release()
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return jsonErr('JSON inválido.', 400)
  }

  const storeId = Number(body.storeId)
  if (!Number.isInteger(storeId) || storeId <= 0) {
    return jsonErr('storeId inválido.', 400)
  }

  const auth = await authorizePhoneModuleRequest(request, { permission: 'simulate', targetStoreId: storeId })
  if (!auth.authorized || !auth.user) {
    return jsonErr(auth.error || 'No autorizado.', auth.status || 401)
  }

  if (!checkRateLimit(`native-sim:${auth.user.id}`, 90, 60_000)) {
    return jsonErr('Demasiadas peticiones seguidas. Espera unos segundos.', 429)
  }

  const action = body.action === 'start' ? 'start' : body.action === 'turn' ? 'turn' : ''
  if (!action) {
    return jsonErr("action inválida (usa 'start' o 'turn').", 400)
  }

  const reqLang: KoreLang = body.lang === 'en' ? 'en' : 'es'

  try {
    const payload = await withStoreBrainLock(storeId, async (brain) => {
      const storeMeta = {
        id: brain.store?.id ?? storeId,
        name: brain.store?.name ?? `Store #${storeId}`,
        customerName: formatCustomerStoreName(brain.store?.name ?? `Store #${storeId}`, reqLang),
        taxRatePct: brain.taxRatePct,
        taxIsEstimate: brain.taxIsEstimate,
        menuCount: brain.menu.length,
      }

      if (action === 'start') {
        const now = new Date()
        brain.resetForNewCar(now)
        brain.lang = reqLang
        brain.langLocked = false
        const greeting =
          body.lang === 'en'
            ? 'Welcome to Tacos Gavilan! How can I help you today?'
            : 'Welcome to Tacos Gavilan, ¿cómo te puedo ayudar?'
        brain.history.push({
          id: `kore-greet-${now.getTime()}`,
          role: 'kore',
          text: greeting,
          final: true,
          at: now.toISOString(),
          lang: reqLang,
        })
        const totals = computeKoreTotals(brain.order, brain.taxRatePct, {
          applyTacoTuesday: true,
          now: brain.getSessionNow(),
        })
        return {
          ok: true,
          action: 'start',
          engineVersion: KORE_NATIVE_ENGINE_VERSION,
          model: `kore-native-v${KORE_NATIVE_ENGINE_VERSION}`,
          replyText: greeting,
          lang: brain.lang,
          order: brain.order,
          totals,
          toolsExecuted: [] as string[],
          usedFastPath: true,
          brainMs: 0,
          shouldCloseSession: false,
          closeReason: undefined,
          shouldHandoffToCashier: false,
          handoffReason: undefined,
          pending: brain.pending,
          snapshot: brain.exportSnapshot(),
          store: storeMeta,
          startedAt: now.toISOString(),
        }
      }

      const rawText = typeof body.text === 'string' ? body.text.trim() : ''
      if (!rawText) {
        return { error: 'text requerido.', status: 400 } as const
      }
      if (rawText.length > MAX_SIM_TEXT_CHARS) {
        return { error: `El turno no puede exceder ${MAX_SIM_TEXT_CHARS} caracteres.`, status: 400 } as const
      }

      const snap = body.snapshot as KoreOrderBrainSnapshot | undefined
      if (snap && typeof snap === 'object') {
        brain.hydrateSnapshot(snap)
      } else {
        brain.resetForNewCar(new Date())
        brain.lang = reqLang
      }

      const res = await brain.processCustomerTurn(rawText)
      return {
        ok: true,
        action: 'turn',
        engineVersion: KORE_NATIVE_ENGINE_VERSION,
        model: `kore-native-v${KORE_NATIVE_ENGINE_VERSION}`,
        replyText: res.replyText,
        lang: res.lang,
        order: res.order,
        totals: res.totals,
        toolsExecuted: res.toolsExecuted,
        usedFastPath: res.usedFastPath,
        brainMs: res.brainMs,
        shouldCloseSession: res.shouldCloseSession,
        closeReason: res.closeReason,
        shouldHandoffToCashier: Boolean(res.shouldHandoffToCashier),
        handoffReason: res.handoffReason,
        pending: brain.pending,
        snapshot: brain.exportSnapshot(),
        store: storeMeta,
      }
    })

    if ('error' in payload) {
      return jsonErr(payload.error || 'Error procesando turno.', payload.status || 400)
    }
    return NextResponse.json(payload, { headers: NO_STORE_HEADERS })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[kore/native-sim] error:', msg)
    return jsonErr('No se pudo ejecutar el motor real de Kore. Intenta nuevamente.', 500)
  }
}
