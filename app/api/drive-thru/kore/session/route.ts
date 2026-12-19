/**
 * @module api/drive-thru/kore/session
 * @description Crea una sesión del simulador "Kore Drive-Thru": autentica al gerente, valida que la sucursal tenga
 * Drive-Thru, carga el menú real (`app_menu_cache`), la Base de Conocimiento y la tasa de impuesto estimada, arma el
 * system prompt + `BidiGenerateContentSetup` de Gemini Live (`gemini-4-live` con respaldo automático `gemini-3.8-live`, voz `Kore`) y devuelve un token
 * efímero (ephemeral token) de un solo uso para que el navegador abra el WebSocket constrained directo con Gemini.
 *
 * @businessRules
 * - **Solo roles de liderazgo**: `admin`/`administrador`/`supervisor`/`regional_manager` (las 15 sucursales) y
 *   `manager`/`general_manager`/`gerente` (únicamente su sucursal asignada o `store_scope`). Asistentes, shift leaders
 *   y empleados quedan fuera (403). Guard: `authorizePhoneModuleRequest` (mismo que `/api/phone/simulate`: JWT estricto
 *   sin gracia de expiración + verificación en vivo de `public.users.is_active` y paridad de email).
 * - **Solo sucursales con Drive-Thru** (`stores.has_drive_thru = true`; hoy #3, #6, #10, #12, #14, #15) y activas.
 * - **Simulación**: nada se envía a Toast; el ticket vive en el navegador (`lib/drive-thru-kore-order.ts`).
 * - **Nunca se devuelve la API key**: solo el token efímero `auth_tokens/...` (uses: 1, expira en 20 min y debe abrir
 *   sesión dentro de 60 s). El setup va BLOQUEADO dentro del token (ver @notes de `lib/drive-thru-kore.ts`).
 * - Anti-abuso: máximo 12 sesiones por minuto por usuario (soporta operación Dual-Lane en 2 carriles simultáneos).
 *
 * @dataFlow
 * - `POST /api/drive-thru/kore/session` `{ storeId: number (stores.id), lang?: 'es'|'en', voiceName?: 'Kore'|'Zephyr'|'Aoede' }`
 *   -> `authorizePhoneModuleRequest(permission 'simulate')` -> rol permitido -> alcance de tienda
 *   -> `loadKoreStore` -> `loadKoreMenu` + `loadKoreKnowledge` + `getKoreStoreTaxRate` -> `buildKoreSystemPrompt`
 *   -> `buildKoreLiveSetup(systemText, voiceName)` -> `createKoreEphemeralToken` -> `{ token, wsUrl, model, voiceName, setup, menu, store, expiresAt, ... }`.
 *
 * @notes
 * - El navegador debe enviar `{ setup }` como primer mensaje (el protocolo lo exige), aunque Gemini use el setup
 *   bloqueado en el token.
 * - `store.taxIsEstimate` siempre es `true`: la tasa sale de la matriz CDTFA oct-2026, no de Toast.
 */

import { NextRequest, NextResponse, after } from 'next/server'
import { authorizePhoneModuleRequest } from '@/lib/phone-agent-access'
import { formatCustomerStoreName } from '@/lib/customer-store-names'
import { getKorePacificBusinessDate } from '@/app/api/drive-thru/kore/out-of-stock/route'
import { supabaseAdmin } from '@/lib/supabase'
import {
  KORE_LIVE_MODEL,
  KORE_MAX_ACTIVE_LEARNED_RULES,
  KORE_SIM_ALLOWED_ROLES,
  KORE_VOICE_NAME,
  KoreTokenError,
  buildKoreHoursKnowledgeEntries,
  buildKoreLiveSetup,
  buildKoreSystemPrompt,
  buildKoreWsUrl,
  createKoreEphemeralToken,
  getKoreStoreTaxRate,
  loadAllActiveStoresDirectory,
  loadAllSpecialHoursCached,
  loadKoreEbtStoreMatrix,
  loadKoreKnowledge,
  loadKoreMenu,
  loadKoreStore,
  normalizeKoreVoiceName,
  pickKoreDriveThruGreeting,
  prewarmKoreDriverOrdersCache,
  type KoreLang,
  type KoreVoiceName
} from '@/lib/drive-thru-kore'
import { loadActiveKoreLearnedRules } from '@/lib/drive-thru-kore-learning'
import { getInitialGreetingFastClips } from '@/lib/drive-thru-kore-fast-clips'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' }
const RATE_WINDOW_MS = 60_000
const RATE_MAX_PER_WINDOW = 12
const MAX_SESSION_START_BUCKETS = 500
const sessionStartsByUser = new Map<string, number[]>()

function jsonError(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: NO_STORE_HEADERS })
}

function allowRate(userId: string, now = Date.now()): boolean {
  if (sessionStartsByUser.size >= MAX_SESSION_START_BUCKETS && !sessionStartsByUser.has(userId)) {
    const oldest = sessionStartsByUser.keys().next().value
    if (oldest) sessionStartsByUser.delete(oldest)
  }
  const recent = (sessionStartsByUser.get(userId) || []).filter((t) => now - t < RATE_WINDOW_MS)
  if (recent.length >= RATE_MAX_PER_WINDOW) {
    sessionStartsByUser.set(userId, recent)
    return false
  }
  recent.push(now)
  sessionStartsByUser.set(userId, recent)
  return true
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authorizePhoneModuleRequest(request, { permission: 'simulate' })
    if (!auth.authorized || !auth.user) {
      return auth.response || jsonError(auth.error || 'No autenticado.', auth.status || 401)
    }
    const user = auth.user
    if (!KORE_SIM_ALLOWED_ROLES.has(user.role)) {
      return jsonError(`Acceso denegado: el rol '${user.role}' no puede usar el simulador Kore Drive-Thru.`, 403)
    }

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonError('Cuerpo JSON inválido.', 400)
    const rawStoreId = (body as any).storeId ?? (body as any).store_id
    const storeId = typeof rawStoreId === 'number' ? rawStoreId : /^\d+$/.test(String(rawStoreId ?? '').trim()) ? Number(rawStoreId) : NaN
    if (!Number.isInteger(storeId) || storeId <= 0) return jsonError('storeId inválido (usa stores.id numérico).', 400)
    const rawLang = (body as any).lang
    if (rawLang !== undefined && rawLang !== null && rawLang !== 'es' && rawLang !== 'en') {
      return jsonError("lang inválido (usa 'es' o 'en').", 400)
    }
    const lang: KoreLang = rawLang === 'en' ? 'en' : 'es'
    const rawVoiceName = (body as any).voiceName ?? (body as any).voice_name
    const voiceName: KoreVoiceName = normalizeKoreVoiceName(rawVoiceName)

    if (!user.isGlobalAdmin && !user.allowedStoreIds.includes(storeId)) {
      return jsonError(`Acceso denegado: tu cuenta solo tiene autorización sobre la sucursal #${user.assignedStoreId}.`, 403)
    }
    if (!allowRate(user.id)) return jsonError('Demasiadas sesiones seguidas. Espera un minuto e intenta de nuevo.', 429)

    const store = await loadKoreStore(storeId)
    if (!store || !store.isActive) return jsonError('Sucursal no encontrada o inactiva.', 404)
    if (!store.hasDriveThru) return jsonError('Esta sucursal no tiene Drive-Thru; el simulador Kore solo aplica a tiendas con Drive-Thru.', 422)

    const pickedGreeting = pickKoreDriveThruGreeting(store.id, lang)

    // Protección de servidores (server-db-protection.md): máximo 2–3 consultas concurrentes por lote en Supabase ci_small
    // Lote 1 (3): menú + impuesto + directorio de tiendas (reutilizado para matriz EBT sin consultar `stores` 2 veces)
    const [menu, tax, allStores] = await Promise.all([
      loadKoreMenu(store.id),
      getKoreStoreTaxRate(store),
      loadAllActiveStoresDirectory().catch(() => [])
    ])
    if (menu.length === 0) return jsonError('El menú en línea de esta sucursal no está disponible en este momento.', 503)

    // Lote 2 (3): reglas aprendidas + matriz EBT (reusando allStores) + horarios festivos
    const [learnedRules, ebtMatrix, specialHours] = await Promise.all([
      loadActiveKoreLearnedRules(store.id),
      loadKoreEbtStoreMatrix({ preloadedStores: allStores }),
      loadAllSpecialHoursCached().catch(() => [])
    ])

    // Evita duplicar únicamente los synced_kb_id efectivamente inyectados en el top KORE_MAX_ACTIVE_LEARNED_RULES (cierra agujero negro >45)
    const injectedSyncedKbIds = new Set<string>()
    for (const r of learnedRules.slice(0, KORE_MAX_ACTIVE_LEARNED_RULES)) {
      if (r.syncedKbId) injectedSyncedKbIds.add(String(r.syncedKbId))
    }

    // Lote 3 (3): KB del cliente + clips pregrabados del saludo inicial + agotados del día (86'd)
    const todayBizDate = getKorePacificBusinessDate()
    const [rawKnowledge, initialGreetingClips, outOfStockRes] = await Promise.all([
      loadKoreKnowledge(store.id, { injectedSyncedKbIds }),
      voiceName === KORE_VOICE_NAME
        ? getInitialGreetingFastClips(store.id, pickedGreeting.index, 650).catch(() => ({ es: null, en: null }))
        : Promise.resolve({ es: null, en: null }),
      supabaseAdmin
        .from('dt_kore_out_of_stock')
        .select('item_key, label_es, label_en')
        .eq('store_id', store.id)
        .eq('business_date', todayBizDate)
        .limit(50)
    ])
    const outOfStockItems = (outOfStockRes.data || []).map((r) => ({
      itemKey: r.item_key,
      labelEs: r.label_es,
      labelEn: r.label_en,
    }))

    // Precalienta en background (after()) la cola de Blindaje Delivery sin competir con el arranque del token efímero
    after(() => {
      prewarmKoreDriverOrdersCache(store.id)
    })

    const liveHoursKb = buildKoreHoursKnowledgeEntries({
      store,
      allStores,
      specialHours
    })
    const knowledge = [...liveHoursKb, ...rawKnowledge]

    const systemText = buildKoreSystemPrompt({
      storeId: store.id,
      lang,
      menu,
      knowledge,
      taxRatePct: tax.taxRatePct,
      learnedRules,
      acceptsEbt: store.acceptsEbt,
      city: store.city,
      address: store.address,
      phone: store.phone,
      weeklyHours: store.weeklyHours,
      specialHours,
      ebtMatrixSummary: ebtMatrix,
      greetingVariantIndex: pickedGreeting.index,
      outOfStockItems
    })
    const setup = buildKoreLiveSetup(systemText, voiceName)
    const tok = await createKoreEphemeralToken(setup)

    return NextResponse.json(
      {
        simulation: true,
        token: tok.token,
        wsUrl: buildKoreWsUrl(tok.token),
        model: tok.modelUsed || KORE_LIVE_MODEL,
        voiceName,
        setup: tok.effectiveSetup || setup,
        menu,
        knowledge,
        lang,
        initialGreetingClips,
        store: {
          id: store.id,
          internalName: store.name,
          city: store.city,
          acceptsEbt: store.acceptsEbt,
          customerName: formatCustomerStoreName(store.id, lang, { style: 'display' }),
          customerNameEs: formatCustomerStoreName(store.id, 'es', { style: 'display' }),
          customerNameEn: formatCustomerStoreName(store.id, 'en', { style: 'display' }),
          taxRatePct: tax.taxRatePct,
          taxIsEstimate: tax.taxIsEstimate,
          taxSource: tax.taxSource,
          observedTaxRatePct: tax.observedTaxRatePct
        },
        expiresAt: tok.expiresAt,
        newSessionExpiresAt: tok.newSessionExpiresAt
      },
      { headers: NO_STORE_HEADERS }
    )
  } catch (err: any) {
    if (err instanceof KoreTokenError) return jsonError(err.message, err.status)
    console.error('[Kore DT session] Error:', String(err?.message || err).slice(0, 300))
    return jsonError('Error interno creando la sesión de Kore Drive-Thru.', 500)
  }
}
