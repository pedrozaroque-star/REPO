/**
 * @module api/drive-thru/kore/shadow-ingest
 * @description Receptor seguro de grabaciones pasivas ("Modo Escucha Real HME") desde las Mini PCs
 *   de Drive-Thru (`MeLE Quieter 4C`). Recibe clips WAV mono de 16 kHz por carril (`L = J7 Carril 1`,
 *   `R = J16 Carril 2`), archiva el audio de entrenamiento en el bucket privado `order-ready-tts`
 *   (`dt-training/...`), transcribe y diariza Conductor vs Acompañante vs Cajera con Gemini 4
 *   (`gemini-4-hydrogen` -> `gemini-4-neon`), cotiza contra el catálogo real de Toast POS con 2.ª pasada
 *   graciosa y registra la conversación estructurada (`observedItems`, `customerSlang`, `cashierPhrases`,
 *   `companionChatter`, `unavailableRequests`, `splitOrders`, `multiCarMerged`) en `dt_kore_sim_sessions`
 *   con `analyzed_at` sellado para destilación segura por lotes (`distillShadowCorpusInsights`).
 * @businessRules
 * - Autenticación exclusiva por token criptográfico de agente Windows (`authenticateWindowsAgent` —
 *   `X-TEG-Agent-Token`), cero llaves Gemini/Supabase almacenadas en las Mini PCs de tienda.
 * - Solo ingesta conversaciones con habla real (`is_meaningful_conversation === true`); descarta
 *   automáticamente ruido de motor, viento o estática sin contaminar `dt_kore_sim_sessions`.
 * - Los audios de entrenamiento se guardan únicamente en bucket privado (`public = false`) bajo
 *   `dt-training/{storeCode}/{YYYY-MM-DD}/{clipName}`.
 * - Idempotente por `clipName` acotado a las últimas 48 horas (`created_at >= cutoff48h`, aprovechando
 *   `idx_dt_kore_sim_sessions_store_created` sin escaneos históricos crecientes sobre JSONB).
 * - Blindaje anti-contaminación (`shadowMode: true`): las grabaciones pasivas reales NO representan un
 *   fallo de Kore ni una intervención de rescate de cajera (`cashierIntervention.active = false`), y
 *   se insertan con `analyzed_at` sellado para impedir reglas `auto_applied` ruidosas; el aprendizaje
 *   continuo se destila por recurrencia (`>= 3` carros) vía `distillShadowCorpusInsights` en el cron.
 * - Compatibilidad UI: los turnos de acompañante se guardan con `role: 'customer'` y `speaker: 'companion'`
 *   (nunca un rol desconocido que la UI pudiera pintar como Kore), preservando 100% del diálogo en carro.
 * @dataFlow
 *   Mini PC `dt-shadow-uploader` (audio/wav + X-TEG-Agent-Token) → `POST /api/drive-thru/kore/shadow-ingest`
 *   → Gemini 4 (`gemini-4-hydrogen` -> `gemini-4-neon`) + Supabase Storage (`order-ready-tts/dt-training/...`)
 *   + Toast POS pricing (`applyKoreTool`) → `dt_kore_sim_sessions` → cron `distillShadowCorpusInsights`.
 * @notes
 * - Presupuesto global de tiempo `48_000 ms` en `transcribeShadowWav` (tope `22_000 ms`/intento) dentro de
 *   `maxDuration = 60`, `dynamic = 'force-dynamic'`, con corte temprano ante `HTTP 400` de audio inválido.
 * - Tope estricto de payload de audio `<= 4.2 MB` para permanecer seguro bajo el límite `4.5 MB` de Vercel.
 * - Upgrade 2026-12-13: calibración POS (Champurrado/Café 16 oz directo, Super Nachos `Queso on the chips`,
 *   `Partido en Dos` vs `Half <Meat>`, `remove_modifiers -> No X`, lechuga de cortesía `$0.00` bajo pedido
 *   `Con Lechuga` / `Lechuga aparte` / `"sin lechuga"` en 1 paso y cero jerga interna `"papelito"`, 2.ª pasada graciosa en `invalid_modifiers`,
 *   cotización de drivers híbridos con ítems propios, detección `multiCarMerged` y captura de acompañantes).
 * - Blindaje `server-db-protection.md` (2026-12-15): caché RAM single-flight de 5 min en `resolveStoreByCode`,
 *   backoff con jitter ante `429/502/503/504` en el pool Gemini, y sanitización de errores internos en respuestas `500`/`502`.
 * - Interruptor de ahorro Gemini (2026-12-22 / actualizado 2026-12-23 — Opción A): la transcripción Gemini 4 está
 *   pausada por defecto (`DT_SHADOW_INGEST_ENABLED !== 'true'`) para eliminar ~$20+/día de consumo en `gemini-4-hydrogen`.
 *   Mientras Gemini esté pausado, `isShadowArchiveWavOnlyEnabled()` (`DT_SHADOW_ARCHIVE_WAV_ONLY !== 'false'`, activo por defecto)
 *   archiva **únicamente el archivo `.wav`** en `order-ready-tts/dt-training/...` (`$0` Gemini, cero filas en `dt_kore_sim_sessions`,
 *   soportando los 3 modos: `upload-url`, `ingest-from-storage` sin borrar el WAV, y `POST audio/wav` directo) para que la
 *   Bóveda de Audios (`/drive-thru?tab=audios`) muestre todas las grabaciones reales del día emparejadas con la sesión Kore en vivo.
 *   Para pausa total (ni Gemini ni Storage), fijar `DT_SHADOW_ARCHIVE_WAV_ONLY=false`. Para reactivar Gemini, `DT_SHADOW_INGEST_ENABLED=true`.
 * - TEG-KoreNative v1.5.9 (2026-12-23): `computeKoreTotals` aplica `Taco Tuesday` (`applyTacoTuesday: true`, anclado a
 *   `startedAt`) y guarda `discountCents` + `promoApplied: 'Taco Tuesday'` en `order_json` cuando `discountCents > 0`.
 */

import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { authenticateWindowsAgent } from '@/lib/remote-control-server'
import { getGeminiKeyPoolWithRemote } from '@/lib/order-ready-tts'
import { getKoreStoreTaxRate, loadKoreMenu } from '@/lib/drive-thru-kore'
import {
  applyKoreTool,
  computeKoreTotals,
  createKoreOrderState,
  type KoreOrderState,
} from '@/lib/drive-thru-kore-order'
import {
  detectMultiCarMerged,
  extractInvalidModifierNames,
  normalizeShadowStructuredItem,
  type ShadowStructuredItemInput,
} from '@/lib/drive-thru-kore-learning'

export const dynamic = 'force-dynamic'
export const maxDuration = 180

const MAX_AUDIO_BYTES = 4_200_000
/** Tope de audio subido directo a Storage (~15 min a 16 kHz mono = ~28.8 MB; Gemini inline acepta < 20 MB -> ~10 min). */
const MAX_DIRECT_STORAGE_AUDIO_BYTES = 19_000_000
/** Reactivación temporal autorizada por Carlos exclusivamente para el día laboral `2026-12-29` (`06:00 AM` -> `05:59:59 AM PT`). Al cambiar al `2026-12-30 06:00 AM PT` se apaga sola automáticamente ($0 Gemini). */
const ONE_DAY_SHADOW_ONLY_BUSINESS_DATE = '2026-12-29'

function getLaBusinessDateYmd(date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date)
    const y = parts.find((p) => p.type === 'year')?.value || '2026'
    const m = parts.find((p) => p.type === 'month')?.value || '01'
    const d = parts.find((p) => p.type === 'day')?.value || '01'
    const h = Number(parts.find((p) => p.type === 'hour')?.value || '0')
    const baseUtc = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)))
    if (h < 6) baseUtc.setUTCDate(baseUtc.getUTCDate() - 1)
    return baseUtc.toISOString().slice(0, 10)
  } catch {
    return date.toISOString().slice(0, 10)
  }
}

/** Pausado por defecto para proteger saldo Gemini (~$20+/día en audio crudo). Reactivar con DT_SHADOW_INGEST_ENABLED=true o DT_SHADOW_INGEST_ONLY_BUSINESS_DATE=YYYY-MM-DD. */
function isShadowIngestEnabled(now = new Date()): boolean {
  if (String(process.env.DT_SHADOW_INGEST_ENABLED || '').trim().toLowerCase() === 'true') return true
  const envOnlyDate = String(process.env.DT_SHADOW_INGEST_ONLY_BUSINESS_DATE || '').trim()
  const onlyBizDate = /^\d{4}-\d{2}-\d{2}$/.test(envOnlyDate) ? envOnlyDate : ONE_DAY_SHADOW_ONLY_BUSINESS_DATE
  if (/^\d{4}-\d{2}-\d{2}$/.test(onlyBizDate)) {
    return getLaBusinessDateYmd(now) === onlyBizDate
  }
  return false
}
/** Opción A ($0 Gemini): con Gemini pausado, archivar solo el `.wav` en Storage para la Bóveda de Audios (default true; 'false' apaga todo). */
function isShadowArchiveWavOnlyEnabled(): boolean {
  return String(process.env.DT_SHADOW_ARCHIVE_WAV_ONLY || '').trim().toLowerCase() !== 'false'
}
const TRANSCRIBE_MODELS = [
  'gemini-4-hydrogen',
  'gemini-4-neon',
] as const

interface ShadowTranscriptResult {
  is_meaningful_conversation?: boolean
  lang?: 'es' | 'en'
  customer_lang?: 'es' | 'en' | 'mixed'
  customer_gender?: 'male' | 'female' | 'mixed' | 'unknown'
  session_kind?: 'customer_order' | 'driver_pickup'
  outcome?: 'confirmed' | 'cancelled' | 'abandoned'
  summary?: string
  observed_items?: string[]
  structured_items?: ShadowStructuredItemInput[]
  unavailable_requests?: string[]
  customer_slang?: string[]
  cashier_phrases?: string[]
  has_companion_chatter?: boolean
  companion_chatter?: string[]
  split_orders?: boolean
  multi_car_merged?: boolean
  transcript?: Array<{ role?: string; text?: string; start_sec?: number; end_sec?: number }>
}

function getLaDateYmd(date: Date): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date)
    const y = parts.find((p) => p.type === 'year')?.value || '2026'
    const m = parts.find((p) => p.type === 'month')?.value || '01'
    const d = parts.find((p) => p.type === 'day')?.value || '01'
    return `${y}-${m}-${d}`
  } catch {
    return date.toISOString().slice(0, 10)
  }
}

function sanitizeClipName(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96)
  return cleaned || `clip_${Date.now()}.wav`
}

/**
 * Extrae el instante UTC real de inicio desde `laneX_YYYYMMDD_HHMMSS_NNs.wav` (hora local `America/Los_Angeles`).
 * Evita desalinear `started_at` por la hora de subida/término del WAV y maneja PST/PDT de forma exacta.
 */
function parseShadowClipStartUtc(clipName: string): Date | null {
  const m = /^lane[12]_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})_\d+s\.wav$/i.exec(clipName.trim())
  if (!m) return null
  const [, yy, mo, dd, hh, mi, ss] = m
  const wallUtcMs = Date.UTC(Number(yy), Number(mo) - 1, Number(dd), Number(hh), Number(mi), Number(ss))
  if (!Number.isFinite(wallUtcMs)) return null
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const getLaWallAsUtcMs = (utcMs: number) => {
    const parts = fmt.formatToParts(new Date(utcMs))
    const p: Record<string, number> = {}
    for (const part of parts) {
      if (part.type !== 'literal') p[part.type] = Number(part.value)
    }
    return Date.UTC(p.year, p.month - 1, p.day, p.hour === 24 ? 0 : p.hour, p.minute, p.second)
  }
  // Dos pasadas convergen incluso en cruces de cambio de horario DST (PST <-> PDT).
  let guessMs = wallUtcMs + 8 * 3600_000
  for (let i = 0; i < 2; i++) {
    const diff = getLaWallAsUtcMs(guessMs) - wallUtcMs
    guessMs -= diff
  }
  const out = new Date(guessMs)
  return Number.isFinite(out.getTime()) ? out : null
}

const STORE_DIRECTORY_TTL_MS = 5 * 60 * 1000

interface StoreDirectoryRow {
  id: number
  name?: string | null
  code?: string | null
  external_id?: string | null
}

let storesDirectoryCache: { rows: StoreDirectoryRow[]; fetchedAt: number } | null = null
let storesDirectoryInflight: Promise<StoreDirectoryRow[]> | null = null

function sanitizeInternalErrorLog(raw: unknown): string {
  const msg =
    raw instanceof Error
      ? raw.message
      : raw && typeof raw === 'object' && 'message' in raw
        ? String((raw as { message?: unknown }).message || '')
        : String(raw ?? 'UNKNOWN_ERROR')
  return msg
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_KEY]')
    .replace(/AQ\.[0-9A-Za-z._-]{20,}/g, '[REDACTED_KEY]')
    .replace(/eyJ[0-9A-Za-z_-]{15,}\.[0-9A-Za-z_-]{15,}\.[0-9A-Za-z_-]{10,}/g, '[REDACTED_JWT]')
    .slice(0, 280)
}

async function loadActiveStoresDirectoryCached(): Promise<StoreDirectoryRow[]> {
  const now = Date.now()
  if (storesDirectoryCache && now - storesDirectoryCache.fetchedAt < STORE_DIRECTORY_TTL_MS) {
    return storesDirectoryCache.rows
  }
  if (storesDirectoryInflight) {
    return storesDirectoryInflight
  }
  const job = (async (): Promise<StoreDirectoryRow[]> => {
    const { data, error } = await supabaseAdmin
      .from('stores')
      .select('id, name, code, external_id')
      .eq('is_active', true)
      .limit(30)
    if (error || !Array.isArray(data) || data.length === 0) {
      return storesDirectoryCache?.rows || []
    }
    const rows = data as StoreDirectoryRow[]
    storesDirectoryCache = { rows, fetchedAt: Date.now() }
    return rows
  })().finally(() => {
    if (storesDirectoryInflight === job) storesDirectoryInflight = null
  })
  storesDirectoryInflight = job
  return job
}

async function resolveStoreByCode(storeCode: string): Promise<{ id: number; externalId: string | null } | null> {
  const code = String(storeCode || '').trim().toUpperCase()
  if (!code) return null
  const rows = await loadActiveStoresDirectoryCached()
  const exact = rows.find((r) => String(r.code || '').trim().toUpperCase() === code)
  if (exact) return { id: Number(exact.id), externalId: exact.external_id || null }
  if (code === 'LACENTRAL') {
    const central = rows.find((r) => /central/i.test(String(r.name || '')))
    if (central) return { id: Number(central.id), externalId: central.external_id || null }
    return { id: 6, externalId: null }
  }
  const byName = rows.find((r) => String(r.name || '').toUpperCase().replace(/[^A-Z0-9]/g, '').includes(code))
  return byName ? { id: Number(byName.id), externalId: byName.external_id || null } : null
}

function extractJsonObject(raw: string): ShadowTranscriptResult | null {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return null
  const fenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  try {
    return JSON.parse(fenced) as ShadowTranscriptResult
  } catch {
    const s = fenced.indexOf('{')
    const e = fenced.lastIndexOf('}')
    if (s >= 0 && e > s) {
      try {
        return JSON.parse(fenced.slice(s, e + 1)) as ShadowTranscriptResult
      } catch {
        return null
      }
    }
    return null
  }
}

async function transcribeShadowWav(wavBytes: Buffer, lane: 1 | 2, storeCode: string): Promise<{
  parsed: ShadowTranscriptResult | null
  modelUsed: string
  error?: string
}> {
  const keys = await getGeminiKeyPoolWithRemote()
  if (!keys.length) {
    return { parsed: null, modelUsed: 'none', error: 'NO_GEMINI_KEY' }
  }
  const b64 = wavBytes.toString('base64')
  const prompt = [
    `Eres un auditor experto de audio de Drive-Thru de Tacos Gavilan (taquería mexicana en California, precios USD, sucursal ${storeCode}, Carril ${lane}).`,
    'Escucha con máxima atención este audio REAL grabado del intercomunicador HME del Drive-Thru.',
    'Tu tarea es transcribir fielmente lo que dicen el CONDUCTOR/CLIENTE, sus ACOMPAÑANTES dentro del carro y la CAJERA, en su idioma original exacto (español o inglés, sin traducir ni inventar palabras).',
    'Reglas estrictas:',
    '1. Si el audio contiene solo ruido de motor, viento, estática, música de carro o fragmentos incomprensibles sin una interacción real de Drive-Thru, marca is_meaningful_conversation = false y transcript = [].',
    '2. Diariza cada turno como "customer" (conductor/cliente hablando al poste), "companion" (acompañante/pareja/niño hablando dentro del carro al conductor — JAMÁS omitas estas frases; también cópialas brevemente en companion_chatter y marca has_companion_chatter = true), o "cashier" (cajera/empleado en el headset HME).',
    '3. Captura en observed_items los platillos/bebidas/modificadores que pidió el cliente (ej. "3 Tacos Asada", "1 Burrito Regular Pastor sin arroz", "1 Horchata Grande").',
    '4. Captura en structured_items cada producto REALMENTE ordenado listo para cotizar en Toast POS: [{"item_name":"string","quantity":number,"modifiers":["string"],"notes":"string"}]. Reglas de normalización Tacos Gavilan:',
    '   (a) Burrito/Quesadilla/Mulita sin decir "Super" => "Regular" (ej. "Burrito Regular Asada", "Quesadilla Regular Pastor", "Mulita Regular Pollo"); si dice "Super" o pide guacamole y crema => "Super". PROHIBIDO poner paréntesis descriptivos en item_name (ej. NO "Burrito Pollo (sin frijoles)"); pon exclusiones en modifiers.',
    '   (b) Aguas frescas y sodas de fuente "chica"/"regular"/sin tamaño => "Medium" (ej. "Horchata Medium", "Pina Medium", "Jamaica Large", "Coke Large"). EXCEPCIÓN OBLIGATORIA: Champurrado y Café de Olla son vaso único de 16 oz directo => usa SIEMPRE "Champurrado" o "Cafe de Olla" (JAMÁS "Champurrado Medium"/"Small"/"Large"); usa "Champurrado To-Go Box (96oz)" o "Cafe de Olla To-Go Box (96oz)" SOLO si piden caja/box/olla/galón/96 oz.',
    '   (c) Sinónimos y cortesías: "burro" => Burrito, "molita"/"molida" => Mulita, "chaporrado"/"san purrado"/"churro de tomar" => "Champurrado", "regáleme frijol"/"vasito de frijoles"/"frijol de la olla"/"frijoles de cortesía" => "Frijol de la Olla (Cortesía)" (NUNCA "Taco Frijol" ni "Beans"), "cebolla asada"/"grilled onions" => "Cebolla Asada (Cortesía)", "lechuga aparte"/"un poquito de lechuga aparte" (pedida suelta sin platillo) => "Lechuga aparte (Cortesía)" ($0.00, JAMÁS uses el SKU interno "Papelito").',
    '   (d) Super Nachos: incluye SIEMPRE "Queso on the chips" en modifiers por defecto, SALVO que pidan "Queso on the side" o "No Cheese".',
    '   (e) Mitad y mitad vs partido en dos: Burrito de 2 carnes (ej. buche y asada) => item_name "Burrito Regular Asada" + modifiers ["Half Buche"]. Si piden partirlo a la mitad ("partido por la mitad"/"partido en dos"/"cut in half") => modifiers ["Partido en Dos"] (JAMÁS "Half").',
    '   (f) Exclusiones y modificadores pagados vs incluidos: escribe exclusiones en modifiers como "No Rice", "No Beans", "No Lettuce", "No Tomato", "No Mayo", "No Guacamole", "No Cheese", "No Sour Cream" (incluyendo "No Lettuce" o "No Tomato" si piden preventivamente "sin lechuga"/"sin tomate" en Sopes/Tacos). Si el cliente pide explícitamente agregar lechuga en Sopes, Tacos, Burritos, Mulitas, Quesadillas o Taco Plate ("con lechuga", "extra lettuce", "lechuga aparte", "lettuce on the side"), escribe "Con Lechuga" (arriba/adentro) o "Lechuga aparte" (aparte) en modifiers (cortesía $0.00; JAMÁS uses "Papelito"). ATENCIÓN CON EXTRAS PAGADOS: un Burrito Regular, Meat Only Burrito, Burrito de Desayuno (salvo Queso), Taco, Taco Plate o Plato de Desayuno NO incluye queso, crema ni guacamole por defecto (un Burrito Regular solo trae carne, arroz y frijol; un Taco solo tortilla y carne). Por lo tanto, si en esos platillos piden "with cheese"/"con queso"/"poquito queso"/"queso aparte", "with sour cream"/"con crema"/"poca crema", o "with guacamole"/"con aguacate", SÍ DEBES incluir "Jack Cheese", "Sour Cream" o "Guacamole" en modifiers (dejando matices como "poquito queso" o "aparte" en notes; y si en Burrito Regular piden "solo carne y queso" o "solo con queso", pon ["No Rice", "No Beans", "Jack Cheese"] en modifiers). Solo omite de modifiers ingredientes que ESE platillo ya trae de base (ej. "rice" y "beans" en Burrito Regular, o "cheese" sin decir "extra" en Quesadilla/Mulita/Torta/Super Burrito/Super Nachos). Usa "Double Meat" para "extra carne"/"doble carne"/"extra asada".',
    '   (g) Verdura (cebolla y cilantro) y salsas SIEMPRE van aparte ($0.00) por defecto; inclúyelas en modifiers ("Onions & Cilantro", "Con Cebolla", "Con Cilantro", "Salsa Verde", "Salsa Roja") solo si el cliente las pidió explícitamente.',
    '   (h) Solo incluye productos finales confirmados (si cambió un platillo por otro, deja solo el final). Productos que NO vendemos (Tripa, Dr Pepper, Pepsi, Churros, Birria, Suadero, Fries, Tamales, Menudo, Pasteles) van SOLO en unavailable_requests, NUNCA en structured_items.',
    '5. Captura en customer_slang modismos reales, Spanglish o formas coloquiales de pedir comida/modificadores (omite muletillas triviales como "es todo", "gracias", "me da").',
    '6. Captura en cashier_phrases cómo agilizó o respondió la cajera.',
    '7. Marca session_kind = "driver_pickup" solo si es repartidor DoorDash/Uber Eats/Grubhub recogiendo pedido (si además ordena comida para sí mismo, inclúyela en structured_items). Marca split_orders = true si pide 2+ órdenes separadas. Marca multi_car_merged = true si el clip grabó claramente 2 carros distintos seguidos.',
    '8. Clasifica customer_gender según la voz REAL del conductor/cliente ("male" = hombre, "female" = mujer, "mixed" = hombre y mujer piden juntos, "unknown" = no distinguible). Clasifica customer_lang según lo que habla el cliente ("es", "en", o "mixed" si mezcla/cambia entre ambos). En cada turno de transcript incluye start_sec y end_sec aproximados en segundos desde el inicio del WAV.',
    'Devuelve EXCLUSIVAMENTE un JSON válido con esta forma exacta:',
    '{"is_meaningful_conversation":boolean,"lang":"es"|"en","customer_lang":"es"|"en"|"mixed","customer_gender":"male"|"female"|"mixed"|"unknown","session_kind":"customer_order"|"driver_pickup","outcome":"confirmed"|"cancelled"|"abandoned","summary":"string breve en español","observed_items":["string"],"structured_items":[{"item_name":"string","quantity":1,"modifiers":["string"],"notes":""}],"unavailable_requests":["string"],"customer_slang":["string"],"cashier_phrases":["string"],"has_companion_chatter":boolean,"companion_chatter":["string"],"split_orders":boolean,"multi_car_merged":boolean,"transcript":[{"role":"customer"|"companion"|"cashier","text":"string","start_sec":0,"end_sec":2}]}',
  ].join('\n')

  // Priorizar llaves AQ. y luego clásicas (igual que generateGeminiLearningJson en lib/order-ready-tts.ts)
  const aqKeys = keys.filter((k) => k.startsWith('AQ.'))
  const classicKeys = keys.filter((k) => !k.startsWith('AQ.'))
  const orderedKeys = [...aqKeys, ...classicKeys].slice(0, 6)

  const deadlineMs = Date.now() + 48_000
  let lastErr = 'UNKNOWN'
  let abortAll = false
  let transientBackoffCount = 0
  for (const model of TRANSCRIBE_MODELS) {
    if (abortAll || Date.now() >= deadlineMs - 5_000) break
    for (const key of orderedKeys) {
      const remainingMs = deadlineMs - Date.now()
      if (remainingMs < 5_000) {
        lastErr = `TIME_BUDGET_EXCEEDED_${model}`
        abortAll = true
        break
      }
      const attemptTimeoutMs = Math.min(22_000, Math.max(5_000, remainingMs - 1_000))
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
          {
            method: 'POST',
            headers: {
              'x-goog-api-key': key,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              contents: [
                {
                  role: 'user',
                  parts: [
                    { text: prompt },
                    { inlineData: { mimeType: 'audio/wav', data: b64 } },
                  ],
                },
              ],
              generationConfig: {
                temperature: 0.1,
                maxOutputTokens: 4096,
                responseMimeType: 'application/json',
                thinkingConfig: { thinkingLevel: 'low' },
              },
            }),
            signal: AbortSignal.timeout(attemptTimeoutMs),
          }
        )
        if (!res.ok) {
          const errBody = await res.text().catch(() => '')
          lastErr = `HTTP_${res.status}_${model}`
          if (res.status === 404) break
          if (res.status === 400 && !/API_KEY_INVALID|API key not valid/i.test(errBody)) {
            abortAll = true
            break
          }
          if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
            transientBackoffCount += 1
            const backoffMs = Math.min(800, 260 + transientBackoffCount * 110 + Math.floor(Math.random() * 120))
            if (deadlineMs - Date.now() > backoffMs + 5_500) {
              await new Promise((resolve) => setTimeout(resolve, backoffMs))
            }
          }
          continue
        }
        const json = (await res.json()) as any
        const parts: any[] = Array.isArray(json?.candidates?.[0]?.content?.parts)
          ? json.candidates[0].content.parts
          : []
        const text = parts
          .filter((p: any) => !p?.thought && typeof p?.text === 'string')
          .map((p: any) => p.text)
          .join('')
        const parsed = extractJsonObject(text)
        if (parsed) {
          return { parsed, modelUsed: model }
        }
        lastErr = `INVALID_JSON_${model}`
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e)
      }
    }
  }
  return { parsed: null, modelUsed: 'failed', error: lastErr }
}

export async function POST(request: Request) {
  try {
    const auth = await authenticateWindowsAgent(request)
    if (!auth.authenticated || !auth.device) {
      return auth.response || NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const storeCode = String(auth.device.store_code || 'LACENTRAL').toUpperCase()
    const resolvedStore = await resolveStoreByCode(storeCode)
    if (!resolvedStore) {
      return NextResponse.json({ error: `Store not resolved for code ${storeCode}` }, { status: 400 })
    }
    const storeId = resolvedStore.id

    const rawLane = request.headers.get('x-teg-lane') || '1'
    const lane: 1 | 2 = rawLane.trim() === '2' ? 2 : 1
    const clipName = sanitizeClipName(request.headers.get('x-teg-clip-name') || `lane${lane}_${Date.now()}.wav`)
    const rawStartedAt = request.headers.get('x-teg-started-at') || ''
    const rawDur = Number(request.headers.get('x-teg-duration-sec') || '0')
    const durationSec = Number.isFinite(rawDur) && rawDur > 0 ? Math.min(300, Math.round(rawDur)) : 15

    const teMode = (request.headers.get('x-teg-mode') || '').trim().toLowerCase()
    const clipParsedStart = parseShadowClipStartUtc(clipName)
    const parsedDirectStart = rawStartedAt ? new Date(rawStartedAt) : null
    const safeDirectStart =
      clipParsedStart ||
      (parsedDirectStart && Number.isFinite(parsedDirectStart.getTime()) ? parsedDirectStart : new Date())
    const directDayYmd = getLaDateYmd(safeDirectStart)
    const directStoragePath = `dt-training/${storeCode}/${directDayYmd}/${clipName}`

    // Candado de ahorro Gemini: si shadow-ingest está pausado (default):
    // - Opción A (`DT_SHADOW_ARCHIVE_WAV_ONLY !== 'false'`): archivar solo el `.wav` en Storage ($0 Gemini, cero DB)
    //   para que la Bóveda de Audios (`/drive-thru?tab=audios`) siga mostrando todos los audios reales del día.
    // - Si `DT_SHADOW_ARCHIVE_WAV_ONLY === 'false'`: pausa total (cero Gemini, cero Storage).
    if (!isShadowIngestEnabled()) {
      if (!isShadowArchiveWavOnlyEnabled()) {
        if (teMode === 'ingest-from-storage') {
          await supabaseAdmin.storage.from('order-ready-tts').remove([directStoragePath]).catch(() => null)
        }
        return NextResponse.json({
          ok: true,
          skipped: true,
          paused: true,
          reason: 'shadow_ingest_paused',
          audioUploaded: false,
          audioStoragePath: null,
        })
      }

      if (teMode === 'upload-url') {
        const { data: signed, error: signErr } = await supabaseAdmin.storage
          .from('order-ready-tts')
          .createSignedUploadUrl(directStoragePath, { upsert: true })
        if (signErr || !signed?.signedUrl) {
          return NextResponse.json({ ok: false, error: signErr?.message || 'SIGN_FAILED' }, { status: 500 })
        }
        return NextResponse.json({
          ok: true,
          uploadUrl: signed.signedUrl,
          audioStoragePath: directStoragePath,
          archiveOnly: true,
          geminiSkipped: true,
        })
      }

      if (teMode === 'ingest-from-storage') {
        // Verificar metadata ligera sin descargar hasta 19 MB por Vercel ni borrar el WAV ya subido.
        const folderPath = `dt-training/${storeCode}/${directDayYmd}`
        const { data: listed, error: listErr } = await supabaseAdmin.storage
          .from('order-ready-tts')
          .list(folderPath, { limit: 10, search: clipName })
        if (!listErr && Array.isArray(listed)) {
          const match = listed.find((f) => f?.name === clipName)
          if (!match) {
            return NextResponse.json({ ok: false, error: 'NOT_FOUND_IN_STORAGE' }, { status: 404 })
          }
          const sizeBytes = Number((match.metadata as { size?: unknown } | null)?.size)
          if (Number.isFinite(sizeBytes) && sizeBytes >= 0 && sizeBytes < 4096) {
            await supabaseAdmin.storage.from('order-ready-tts').remove([directStoragePath]).catch(() => null)
            return NextResponse.json({
              ok: true,
              skipped: true,
              paused: true,
              archiveOnly: true,
              geminiSkipped: true,
              reason: 'audio_too_short',
              audioUploaded: false,
              audioStoragePath: null,
            })
          }
        }
        return NextResponse.json({
          ok: true,
          skipped: true,
          paused: true,
          archiveOnly: true,
          geminiSkipped: true,
          reason: 'gemini_paused_wav_archived',
          audioUploaded: true,
          audioStoragePath: directStoragePath,
          lane,
          durationSec,
        })
      }

      const wavOnlyBuf = await request.arrayBuffer()
      if (!wavOnlyBuf || wavOnlyBuf.byteLength < 4096) {
        return NextResponse.json({
          ok: true,
          skipped: true,
          paused: true,
          archiveOnly: true,
          geminiSkipped: true,
          reason: 'audio_too_short',
          audioUploaded: false,
          audioStoragePath: null,
        })
      }
      if (wavOnlyBuf.byteLength > MAX_AUDIO_BYTES) {
        return NextResponse.json(
          { error: `Audio excede el límite seguro (${MAX_AUDIO_BYTES} bytes)` },
          { status: 413 }
        )
      }
      const { error: upOnlyErr } = await supabaseAdmin.storage
        .from('order-ready-tts')
        .upload(directStoragePath, Buffer.from(wavOnlyBuf), {
          contentType: 'audio/wav',
          upsert: true,
        })
      if (upOnlyErr) {
        console.warn('[shadow-ingest] WAV-only Storage upload error:', sanitizeInternalErrorLog(upOnlyErr))
        return NextResponse.json(
          { ok: false, error: 'STORAGE_UPLOAD_FAILED', audioUploaded: false, audioStoragePath: null },
          { status: 502 }
        )
      }
      return NextResponse.json({
        ok: true,
        skipped: true,
        paused: true,
        archiveOnly: true,
        geminiSkipped: true,
        reason: 'gemini_paused_wav_archived',
        audioUploaded: true,
        audioStoragePath: directStoragePath,
        lane,
        durationSec: Math.max(durationSec, Math.round((wavOnlyBuf.byteLength - 44) / 32000)),
      })
    }

    const arrayBuf = await request.arrayBuffer()
    // Modo directo a Storage (2026-12-19): audios largos (> límite 4.5 MB de Vercel) se suben directo a Supabase
    // con URL firmada y luego se procesan desde Storage, para que cada carro quede en UN solo WAV sin importar la duración.

    if (teMode === 'upload-url') {
      const { data: signed, error: signErr } = await supabaseAdmin.storage
        .from('order-ready-tts')
        .createSignedUploadUrl(directStoragePath, { upsert: true })
      if (signErr || !signed?.signedUrl) {
        return NextResponse.json({ ok: false, error: signErr?.message || 'SIGN_FAILED' }, { status: 500 })
      }
      return NextResponse.json({ ok: true, uploadUrl: signed.signedUrl, audioStoragePath: directStoragePath })
    }
    let fromStorage = false
    let wavBytes: Buffer
    if (teMode === 'ingest-from-storage') {
      const { data: blob, error: dlErr } = await supabaseAdmin.storage.from('order-ready-tts').download(directStoragePath)
      if (dlErr || !blob) {
        return NextResponse.json({ ok: false, error: dlErr?.message || 'NOT_FOUND_IN_STORAGE' }, { status: 404 })
      }
      wavBytes = Buffer.from(await blob.arrayBuffer())
      fromStorage = true
      if (wavBytes.byteLength < 4096) {
        await supabaseAdmin.storage.from('order-ready-tts').remove([directStoragePath])
        return NextResponse.json({ ok: true, skipped: true, reason: 'audio_too_short' })
      }
      if (wavBytes.byteLength > MAX_DIRECT_STORAGE_AUDIO_BYTES) {
        return NextResponse.json({ error: 'Audio excede el límite de transcripción' }, { status: 413 })
      }
    } else {
      if (!arrayBuf || arrayBuf.byteLength < 4096) {
        return NextResponse.json({ ok: true, skipped: true, reason: 'audio_too_short' })
      }
      if (arrayBuf.byteLength > MAX_AUDIO_BYTES) {
        return NextResponse.json(
          { error: `Audio excede el límite seguro (${MAX_AUDIO_BYTES} bytes)` },
          { status: 413 }
        )
      }
      wavBytes = Buffer.from(arrayBuf)
    }

    const effectiveDurationSec = fromStorage
      ? Math.max(durationSec, Math.round((wavBytes.byteLength - 44) / 32000))
      : durationSec
    const now = new Date()
    const parsedHeaderStart = rawStartedAt ? new Date(rawStartedAt) : null
    const startedAt =
      clipParsedStart ||
      (parsedHeaderStart && Number.isFinite(parsedHeaderStart.getTime())
        ? parsedHeaderStart
        : new Date(now.getTime() - effectiveDurationSec * 1000))
    const endedAt = new Date(Math.max(startedAt.getTime() + 1000, startedAt.getTime() + effectiveDurationSec * 1000))
    const dayYmd = getLaDateYmd(startedAt)

    // 1) Idempotencia por clipName acotada a las últimas 48h (aprovecha idx_dt_kore_sim_sessions_store_created)
    const cutoff48h = new Date(now.getTime() - 48 * 3600_000).toISOString()
    const { data: existing } = await supabaseAdmin
      .from('dt_kore_sim_sessions')
      .select('id')
      .eq('store_id', storeId)
      .gte('created_at', cutoff48h)
      .contains('order_json', { clipName })
      .limit(1)
    if (existing && existing.length > 0) {
      return NextResponse.json({ ok: true, duplicate: true, sessionId: existing[0].id })
    }

    // 2) Transcribir y diarizar audio real con Gemini 4 (gemini-4-hydrogen -> gemini-4-neon)
    const audioStoragePath = fromStorage ? directStoragePath : `dt-training/${storeCode}/${dayYmd}/${clipName}`
    const tr = await transcribeShadowWav(wavBytes, lane, storeCode)
    if (!tr.parsed) {
      console.warn('[shadow-ingest] Transcription failed:', sanitizeInternalErrorLog(tr.error || 'TRANSCRIPTION_FAILED'))
      return NextResponse.json(
        { ok: false, error: 'TRANSCRIPTION_FAILED', audioUploaded: false, audioStoragePath: null },
        { status: 502 }
      )
    }

    // Mantener role estrictamente 'customer' | 'cashier' para 100% compatibilidad UI,
    // preservando speaker: 'driver' | 'companion' | 'cashier' para auditoría y entrenamiento de acompañantes.
    const cleanedTranscript = (Array.isArray(tr.parsed.transcript) ? tr.parsed.transcript : [])
      .map((t, idx) => {
        const rawRole = String(t?.role || '').toLowerCase().trim()
        const isCashier = rawRole === 'cashier'
        const isCompanion = rawRole === 'companion' || rawRole === 'passenger'
        const sSec = Number.isFinite(Number(t?.start_sec)) ? Math.max(0, Number(t.start_sec)) : null
        const eSec = Number.isFinite(Number(t?.end_sec)) ? Math.max(0, Number(t.end_sec)) : null
        return {
          role: isCashier ? 'cashier' : 'customer',
          speaker: isCashier ? 'cashier' : isCompanion ? 'companion' : 'driver',
          text: String(t?.text || '').trim().slice(0, 1800),
          ts: sSec !== null ? new Date(startedAt.getTime() + sSec * 1000).toISOString() : new Date(startedAt.getTime() + idx * 2000).toISOString(),
          ...(sSec !== null ? { startSec: sSec } : {}),
          ...(eSec !== null ? { endSec: eSec } : {}),
        }
      })
      .filter((t) => t.text.length >= 2)

    if (!tr.parsed.is_meaningful_conversation || cleanedTranscript.length === 0) {
      if (fromStorage) {
        await supabaseAdmin.storage.from('order-ready-tts').remove([directStoragePath])
      }
      return NextResponse.json({
        ok: true,
        skipped: true,
        reason: 'no_meaningful_speech',
        audioUploaded: false,
        audioStoragePath: null,
      })
    }

    // 3) Archivar copia privada del audio WAV en Supabase Storage SOLO cuando hubo conversación real
    let audioUploaded = fromStorage
    try {
      if (fromStorage) throw new Error('__already_in_storage__')
      const { error: upErr } = await supabaseAdmin.storage
        .from('order-ready-tts')
        .upload(audioStoragePath, wavBytes, {
          contentType: 'audio/wav',
          upsert: true,
        })
      if (upErr) {
        console.warn('[shadow-ingest] Storage upload warning:', upErr.message)
      }
      audioUploaded = !upErr
    } catch (upCatch) {
      if (!(upCatch instanceof Error && upCatch.message === '__already_in_storage__')) {
        console.warn(
          '[shadow-ingest] Storage upload exception:',
          upCatch instanceof Error ? upCatch.message : String(upCatch)
        )
        audioUploaded = false
      }
    }

    const lang: 'es' | 'en' = tr.parsed.lang === 'en' ? 'en' : 'es'
    const sessionKind: 'customer_order' | 'driver_pickup' =
      tr.parsed.session_kind === 'driver_pickup' ? 'driver_pickup' : 'customer_order'
    const outcome: 'confirmed' | 'cancelled' | 'abandoned' =
      tr.parsed.outcome === 'cancelled' || tr.parsed.outcome === 'abandoned'
        ? tr.parsed.outcome
        : 'confirmed'
    const observedItems = (Array.isArray(tr.parsed.observed_items) ? tr.parsed.observed_items : [])
      .map((x) => String(x || '').trim())
      .filter(Boolean)
      .slice(0, 40)
    const unavailableRequests = (Array.isArray(tr.parsed.unavailable_requests) ? tr.parsed.unavailable_requests : [])
      .map((x) => String(x || '').trim())
      .filter(Boolean)
      .slice(0, 20)
    const customerSlang = (Array.isArray(tr.parsed.customer_slang) ? tr.parsed.customer_slang : [])
      .map((x) => String(x || '').trim())
      .filter(Boolean)
      .slice(0, 20)
    const cashierPhrases = (Array.isArray(tr.parsed.cashier_phrases) ? tr.parsed.cashier_phrases : [])
      .map((x) => String(x || '').trim())
      .filter(Boolean)
      .slice(0, 20)
    const companionFromTurns = cleanedTranscript
      .filter((t) => t.speaker === 'companion')
      .map((t) => t.text.slice(0, 240))
    const companionChatter = Array.from(
      new Set([
        ...(Array.isArray(tr.parsed.companion_chatter)
          ? tr.parsed.companion_chatter.map((x) => String(x || '').trim().slice(0, 240)).filter(Boolean)
          : []),
        ...companionFromTurns,
      ])
    ).slice(0, 20)
    const hasCompanionChatter = Boolean(tr.parsed.has_companion_chatter) || companionChatter.length > 0
    const splitOrders = Boolean(tr.parsed.split_orders)
    const multiCarMerged = detectMultiCarMerged(cleanedTranscript, tr.parsed.multi_car_merged)

    // 4) Cotizar contra el menú real Toast POS de la sucursal (`loadKoreMenu` + tasa real)
    // También cotiza drivers híbridos que recogen pedido de app Y piden comida para sí mismos (`rawStructured.length > 0`).
    let pricedState: KoreOrderState = createKoreOrderState()
    let taxRatePct: number | null = null
    let taxIsEstimate = true
    let unmatchedItems: Array<Record<string, unknown>> = []
    const unmatchedModifiers: Array<{ itemName: string; droppedModifiers: string[] }> = []
    const rawStructured = Array.isArray(tr.parsed.structured_items) ? tr.parsed.structured_items : []

    if (sessionKind === 'customer_order' || rawStructured.length > 0) {
      try {
        const [menu, taxInfo] = await Promise.all([
          loadKoreMenu(storeId),
          getKoreStoreTaxRate({ id: storeId, externalId: resolvedStore.externalId }),
        ])
        taxRatePct = taxInfo.taxRatePct
        taxIsEstimate = taxInfo.taxIsEstimate

        const candidateItems: Array<{ item_name: string; quantity: number; modifiers?: string[]; notes?: string }> = []
        for (const entry of rawStructured.slice(0, 25)) {
          const normalized = normalizeShadowStructuredItem(entry)
          if (normalized) candidateItems.push(normalized)
        }
        // Fallback si Gemini solo llenó observed_items en una orden de cliente
        if (candidateItems.length === 0 && sessionKind === 'customer_order' && observedItems.length > 0) {
          for (const rawObs of observedItems.slice(0, 20)) {
            const mQty = rawObs.match(/^(\d+)\s+(.+)$/)
            const normalized = normalizeShadowStructuredItem({
              item_name: mQty ? mQty[2].trim() : rawObs,
              quantity: mQty ? Math.min(30, Math.max(1, Number(mQty[1]) || 1)) : 1,
            })
            if (normalized) candidateItems.push(normalized)
          }
        }
        if (candidateItems.length > 0 && menu.length > 0) {
          const outcomeRes = applyKoreTool(
            pricedState,
            menu,
            'add_items',
            { items: candidateItems },
            { lang, taxRatePct, now: startedAt }
          )
          pricedState = outcomeRes.state
          const rawFailed = (outcomeRes.result as any)?.failed_items
          if (Array.isArray(rawFailed) && rawFailed.length > 0) {
            const remainingFailed: Array<Record<string, unknown>> = []
            const consumedCandidateIdx = new Set<number>()

            // 2.ª pasada graciosa: si el SKU existe pero falló solo por modificadores libres (`invalid_modifiers`)
            // o por tortilla no mencionada en Plato (`modifier_rules`), mover notas a `notes` y cotizar el SKU real.
            for (const failed of rawFailed.slice(0, 20)) {
              const errCode = String(failed?.error_code || '')
              const failedName = String(failed?.item_name || '').trim()
              const candIdx = candidateItems.findIndex(
                (c, i) => !consumedCandidateIdx.has(i) && c.item_name.toLowerCase() === failedName.toLowerCase()
              )
              if (candIdx === -1) {
                remainingFailed.push(failed)
                continue
              }
              const orig = candidateItems[candIdx]

              if (errCode === 'invalid_modifiers') {
                consumedCandidateIdx.add(candIdx)
                const badMods = extractInvalidModifierNames(String(failed?.message || ''))
                const badSet = new Set(badMods.map((b) => b.toLowerCase()))
                const keptMods = (orig.modifiers || []).filter((m) => !badSet.has(m.toLowerCase()))
                const dropped = badMods.length > 0 ? badMods : orig.modifiers || []
                const fallbackNote = [orig.notes, dropped.length ? `[obs: ${dropped.join(', ')}]` : '']
                  .filter(Boolean)
                  .join(' | ')
                  .slice(0, 200)
                let retry = applyKoreTool(
                  pricedState,
                  menu,
                  'add_item',
                  {
                    item_name: orig.item_name,
                    quantity: orig.quantity,
                    ...(keptMods.length > 0 ? { modifiers: keptMods } : {}),
                    ...(fallbackNote ? { notes: fallbackNote } : {}),
                  },
                  { lang, taxRatePct, now: startedAt }
                )
                if (retry.result.ok !== true && keptMods.length > 0) {
                  retry = applyKoreTool(
                    pricedState,
                    menu,
                    'add_item',
                    {
                      item_name: orig.item_name,
                      quantity: orig.quantity,
                      ...(fallbackNote ? { notes: fallbackNote } : {}),
                    },
                    { lang, taxRatePct, now: startedAt }
                  )
                }
                if (retry.result.ok === true) {
                  pricedState = retry.state
                  if (dropped.length > 0) {
                    unmatchedModifiers.push({ itemName: orig.item_name, droppedModifiers: dropped.slice(0, 8) })
                  }
                  continue
                }
              } else if (
                errCode === 'modifier_rules' &&
                /\bTortillas\b/i.test(String(failed?.message || '')) &&
                /\bplato\b/i.test(orig.item_name)
              ) {
                consumedCandidateIdx.add(candIdx)
                const retryPlato = applyKoreTool(
                  pricedState,
                  menu,
                  'add_item',
                  {
                    item_name: orig.item_name,
                    quantity: orig.quantity,
                    modifiers: [...(orig.modifiers || []), 'Corn Tortillas'],
                    notes: [orig.notes, '[shadow-default: Corn Tortillas]'].filter(Boolean).join(' | ').slice(0, 200),
                  },
                  { lang, taxRatePct, now: startedAt }
                )
                if (retryPlato.result.ok === true) {
                  pricedState = retryPlato.state
                  unmatchedModifiers.push({
                    itemName: orig.item_name,
                    droppedModifiers: ['missing_tortillas_defaulted'],
                  })
                  continue
                }
              } else if (
                errCode === 'modifier_rules' &&
                /\btaco\s*plate\b/i.test(orig.item_name) &&
                /pass\s+"(3x\s+Taco\s+[^"]+)"/i.test(String(failed?.message || ''))
              ) {
                consumedCandidateIdx.add(candIdx)
                const mThree = /pass\s+"(3x\s+Taco\s+([^"]+))"/i.exec(String(failed?.message || ''))
                const targetThreeMod = mThree?.[1]?.trim() || ''
                const singleMeatCore = (mThree?.[2] || '').trim().toLowerCase()
                if (targetThreeMod) {
                  const otherMods = (orig.modifiers || []).filter((m) => {
                    const low = m.trim().toLowerCase().replace(/^1x\s+/, '').replace(/^taco\s+/, '')
                    return !singleMeatCore || low !== singleMeatCore
                  })
                  const retryTacoPlate = applyKoreTool(
                    pricedState,
                    menu,
                    'add_item',
                    {
                      item_name: orig.item_name,
                      quantity: orig.quantity,
                      modifiers: [targetThreeMod, ...otherMods],
                      notes: [orig.notes, `[shadow-default: ${targetThreeMod}]`].filter(Boolean).join(' | ').slice(0, 200),
                    },
                    { lang, taxRatePct, now: startedAt }
                  )
                  if (retryTacoPlate.result.ok === true) {
                    pricedState = retryTacoPlate.state
                    unmatchedModifiers.push({
                      itemName: orig.item_name,
                      droppedModifiers: ['single_meat_expanded_to_3x'],
                    })
                    continue
                  }
                }
              }
              remainingFailed.push(failed)
            }
            unmatchedItems = remainingFailed.slice(0, 20)
          }
        }
      } catch (priceErr) {
        console.warn('[shadow-ingest] Toast menu pricing fallback:', priceErr)
      }
    }

    const totals = computeKoreTotals(pricedState, taxRatePct, {
      applyTacoTuesday: true,
      now: startedAt,
    })
    const effectiveItemCount = totals.itemCount > 0 ? totals.itemCount : observedItems.length

    const rawGender = String(tr.parsed.customer_gender || '').toLowerCase().trim()
    const customerGender: 'male' | 'female' | 'mixed' | 'unknown' =
      rawGender === 'male' || rawGender === 'female' || rawGender === 'mixed' ? rawGender : 'unknown'
    const rawCustLang = String(tr.parsed.customer_lang || '').toLowerCase().trim()
    const customerLang: 'es' | 'en' | 'mixed' =
      rawCustLang === 'en' || rawCustLang === 'es' || rawCustLang === 'mixed' ? rawCustLang : lang

    const orderJson = {
      source: 'live_hme_shadow',
      shadowMode: true,
      customerGender,
      customerLang,
      ...(totals.discountCents && totals.discountCents > 0
        ? { discountCents: totals.discountCents, promoApplied: 'Taco Tuesday' }
        : {}),
      lane,
      hmeConnector: lane === 1 ? 'J7' : 'J16',
      clipName,
      audioStoragePath: audioUploaded ? audioStoragePath : null,
      audioBytes: wavBytes.byteLength,
      summary: String(tr.parsed.summary || '').trim().slice(0, 500),
      observedItems,
      unmatchedItems,
      unmatchedModifiers,
      unavailableRequests,
      customerSlang,
      cashierPhrases,
      hasCompanionChatter,
      companionChatter,
      splitOrders,
      multiCarMerged,
      shadowDistilledAt: null,
      lines: pricedState.lines,
      cashierIntervention: {
        active: false,
        shadowLiveObservation: true,
        trigger: 'shadow_live_observation',
        lane,
        cashierTurnsCount: cleanedTranscript.filter((t) => t.role === 'cashier').length,
      },
    }

    const { data: inserted, error: insErr } = await supabaseAdmin
      .from('dt_kore_sim_sessions')
      .insert({
        store_id: storeId,
        started_at: startedAt.toISOString(),
        ended_at: endedAt.toISOString(),
        duration_sec: effectiveDurationSec,
        lang,
        transcript: cleanedTranscript,
        order_json: orderJson,
        subtotal_cents: totals.subtotalCents,
        tax_cents: totals.taxCents,
        total_cents: totals.totalCents,
        tax_rate_pct: taxRatePct,
        tax_is_estimate: taxIsEstimate,
        item_count: effectiveItemCount,
        outcome,
        model: `shadow-observer-${tr.modelUsed}`,
        avg_latency_ms: null,
        p95_latency_ms: null,
        barge_in_count: 0,
        session_kind: sessionKind,
        analyzed_at: now.toISOString(),
        created_by: null,
        created_by_name: `Escucha Real HME (Carril ${lane} · ${lane === 1 ? 'J7' : 'J16'})`,
      })
      .select('id')
      .single()

    if (insErr || !inserted?.id) {
      console.error('[shadow-ingest] DB insert error:', sanitizeInternalErrorLog(insErr))
      return NextResponse.json(
        { ok: false, error: 'DB_INSERT_FAILED', message: 'No se pudo guardar la sesión de entrenamiento.' },
        { status: 500 }
      )
    }

    return NextResponse.json({
      ok: true,
      sessionId: inserted.id,
      lane,
      lang,
      turns: cleanedTranscript.length,
      observedItemsCount: observedItems.length,
      pricedItemCount: totals.itemCount,
      totalCents: totals.totalCents,
      unmatchedCount: unmatchedItems.length,
      unmatchedModifiersCount: unmatchedModifiers.length,
      unavailableCount: unavailableRequests.length,
      hasCompanionChatter,
      splitOrders,
      multiCarMerged,
      audioUploaded,
      audioStoragePath: audioUploaded ? audioStoragePath : null,
    })
  } catch (e) {
    console.error('[shadow-ingest] Unhandled error:', sanitizeInternalErrorLog(e))
    return NextResponse.json(
      { ok: false, error: 'INTERNAL_ERROR', message: 'Error interno procesando audio de entrenamiento.' },
      { status: 500 }
    )
  }
}
