/**
 * @module api/drive-thru/kore/shadow-ingest
 * @description Receptor seguro de grabaciones pasivas ("Modo Escucha Real HME") desde las Mini PCs
 *   de Drive-Thru (`MeLE Quieter 4C`). Recibe clips WAV mono de 16 kHz por carril (`L = J7 Carril 1`,
 *   `R = J16 Carril 2`), archiva el audio de entrenamiento en el bucket privado `order-ready-tts`
 *   (`dt-training/...`), transcribe y diariza Cliente vs Cajera con Gemini Flash y registra la
 *   conversación real estructurada (`observedItems`, `customerSlang`, `cashierPhrases`) en
 *   `dt_kore_sim_sessions` con `analyzed_at` sellado para revisión/curación limpia (sin inyectar
 *   reglas `auto_applied` sin curar al prompt en vivo de Kore).
 * @businessRules
 * - Autenticación exclusiva por token criptográfico de agente Windows (`authenticateWindowsAgent` —
 *   `X-TEG-Agent-Token`), cero llaves Gemini/Supabase almacenadas en las Mini PCs de tienda.
 * - Solo ingesta conversaciones con habla real (`is_meaningful_conversation === true`); descarta
 *   automáticamente ruido de motor, viento o estática sin contaminar `dt_kore_sim_sessions`.
 * - Los audios de entrenamiento se guardan únicamente en bucket privado (`public = false`) bajo
 *   `dt-training/{storeCode}/{YYYY-MM-DD}/{clipName}`.
 * - Idempotente por `clipName`: reintentos del uploader nunca duplican filas en `dt_kore_sim_sessions`.
 * - Blindaje anti-contaminación (`shadowMode: true`): las grabaciones pasivas reales NO representan un
 *   fallo de Kore ni una intervención de rescate de cajera (`cashierIntervention.active = false`), y
 *   se insertan con `analyzed_at` sellado para impedir que el analizador automático genere reglas
 *   `auto_applied` alucinadas desde ruido ambiental del carril. El aprendizaje desde estos audios se
 *   extrae mediante auditoría curada y aprobación explícita del dueño.
 * @dataFlow
 *   Mini PC `dt-shadow-uploader` (audio/wav + X-TEG-Agent-Token) → `POST /api/drive-thru/kore/shadow-ingest`
 *   → Supabase Storage (`order-ready-tts/dt-training/...`) + Gemini Flash → `dt_kore_sim_sessions`
 *   (dataset estructurado listo para curación y entrenamiento).
 * @notes
 * - `AbortSignal.timeout(28_000)` en llamadas a Gemini, `maxDuration = 60`, `dynamic = 'force-dynamic'`.
 * - Tope estricto de payload de audio `<= 4.2 MB` para permanecer seguro bajo el límite `4.5 MB` de Vercel.
 * - Fix 2026-12-11: desactivado el auto-disparo ciego `after(analyzeUnprocessedKoreSessions)` y
 *   cambiado `cashierIntervention.active` a `false` tras detectar reglas ruidosas generadas de audio
 *   ambiental crudo en vivo.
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

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const MAX_AUDIO_BYTES = 4_200_000
const TRANSCRIBE_MODELS = [
  'gemini-4-hydrogen',
  'gemini-4-neon',
] as const

interface ShadowStructuredItem {
  item_name?: string
  quantity?: number
  modifiers?: string[]
  remove_modifiers?: string[]
  notes?: string
}

interface ShadowTranscriptResult {
  is_meaningful_conversation?: boolean
  lang?: 'es' | 'en'
  session_kind?: 'customer_order' | 'driver_pickup'
  outcome?: 'confirmed' | 'cancelled' | 'abandoned'
  summary?: string
  observed_items?: string[]
  structured_items?: ShadowStructuredItem[]
  customer_slang?: string[]
  cashier_phrases?: string[]
  transcript?: Array<{ role?: string; text?: string }>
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

async function resolveStoreByCode(storeCode: string): Promise<{ id: number; externalId: string | null } | null> {
  const code = String(storeCode || '').trim().toUpperCase()
  if (!code) return null
  const { data } = await supabaseAdmin
    .from('stores')
    .select('id, name, code, external_id')
    .eq('is_active', true)
    .limit(30)
  const rows = (data || []) as Array<{
    id: number
    name?: string | null
    code?: string | null
    external_id?: string | null
  }>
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
    `Eres un auditor experto de audio de Drive-Thru de Tacos Gavilan (taquería mexicana en California, sucursal ${storeCode}, Carril ${lane}).`,
    'Escucha con máxima atención este audio REAL grabado del intercomunicador HME del Drive-Thru.',
    'Tu tarea es transcribir fielmente lo que dicen el CLIENTE y la CAJERA, en su idioma original exacto (español o inglés, sin traducir ni inventar palabras).',
    'Reglas estrictas:',
    '1. Si el audio contiene solo ruido de motor, viento, estática, música de carro o fragmentos incomprensibles sin una interacción real de Drive-Thru, marca is_meaningful_conversation = false y transcript = [].',
    '2. Diariza cada turno como "customer" (cliente en el carro) o "cashier" (cajera/empleado en el headset HME).',
    '3. Captura en observed_items los platillos/bebidas/modificadores que pidió el cliente (ej. "3 Tacos Asada", "1 Burrito Regular Pastor sin arroz", "1 Horchata Grande").',
    '4. Captura en structured_items cada producto REALMENTE ordenado listo para cotizar en Toast POS: [{"item_name":"string","quantity":number,"modifiers":["string"],"remove_modifiers":["string"],"notes":"string"}]. Reglas de normalización Tacos Gavilan: (a) Burrito/Quesadilla/Mulita sin decir "Super" => "Regular" (ej. "Burrito Regular Asada", "Quesadilla Regular Pastor", "Mulita Regular Pollo"); si dice "Super" o pide aguacate/guacamole y crema => "Super" (ej. "Super Burrito Asada", "Super Quesadilla Pollo"); (b) Bebidas/aguas "chica"/"chiquita"/"regular"/sin tamaño => "Medium" (ej. "Horchata Medium", "Pina Medium", "Jamaica Large", "Coke Large"); (c) "burro" => Burrito, "molita" => Mulita, "chaporrado"/"churro de tomar" => "Champurrado", "torta" => "Torta Asada" / "Torta Pollo" / "Torta Cubana" / "Torta Milanesa"; (d) Burrito mitad y mitad (ej. buche y asada) => item_name "Burrito Regular Asada" + modifiers ["Half Buche"]; (e) Solo incluye productos finales confirmados (si el cliente cambió un platillo por otro, deja solo el final).',
    '5. Captura en customer_slang modismos reales, formas coloquiales de pedir, pronunciaciones o combinaciones reales del cliente (ej. "de los doraditos", "con verdura aparte", "mitad y mitad").',
    '6. Captura en cashier_phrases cómo agilizó o respondió la cajera (ej. preguntas cortas, cierres rápidos, respuestas sobre menú).',
    '7. Marca session_kind = "driver_pickup" solo si es un repartidor de DoorDash/Uber Eats/Grubhub recogiendo pedido; si es cliente normal, usa "customer_order".',
    'Devuelve EXCLUSIVAMENTE un JSON válido con esta forma exacta:',
    '{"is_meaningful_conversation":boolean,"lang":"es"|"en","session_kind":"customer_order"|"driver_pickup","outcome":"confirmed"|"cancelled"|"abandoned","summary":"string breve en español","observed_items":["string"],"structured_items":[{"item_name":"string","quantity":1,"modifiers":["string"],"remove_modifiers":["string"],"notes":""}],"customer_slang":["string"],"cashier_phrases":["string"],"transcript":[{"role":"customer"|"cashier","text":"string"}]}',
  ].join('\n')

  // Priorizar llaves AQ. y luego clásicas (igual que generateGeminiLearningJson en lib/order-ready-tts.ts)
  const aqKeys = keys.filter((k) => k.startsWith('AQ.'))
  const classicKeys = keys.filter((k) => !k.startsWith('AQ.'))
  const orderedKeys = [...aqKeys, ...classicKeys].slice(0, 6)

  let lastErr = 'UNKNOWN'
  for (const model of TRANSCRIBE_MODELS) {
    for (const key of orderedKeys) {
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
            signal: AbortSignal.timeout(40_000),
          }
        )
        if (!res.ok) {
          const errBody = await res.text().catch(() => '')
          lastErr = `HTTP_${res.status}_${model}:${errBody.slice(0, 140)}`
          if (res.status === 404) break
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

    const arrayBuf = await request.arrayBuffer()
    if (!arrayBuf || arrayBuf.byteLength < 4096) {
      return NextResponse.json({ ok: true, skipped: true, reason: 'audio_too_short' })
    }
    if (arrayBuf.byteLength > MAX_AUDIO_BYTES) {
      return NextResponse.json(
        { error: `Audio excede el límite seguro (${MAX_AUDIO_BYTES} bytes)` },
        { status: 413 }
      )
    }

    const wavBytes = Buffer.from(arrayBuf)
    const now = new Date()
    const parsedStart = rawStartedAt ? new Date(rawStartedAt) : new Date(now.getTime() - durationSec * 1000)
    const startedAt = Number.isFinite(parsedStart.getTime()) ? parsedStart : new Date(now.getTime() - durationSec * 1000)
    const endedAt = new Date(Math.max(startedAt.getTime() + 1000, startedAt.getTime() + durationSec * 1000))
    const dayYmd = getLaDateYmd(startedAt)

    // 1) Idempotencia por clipName en las últimas 24h (evita duplicados por reintentos)
    const { data: existing } = await supabaseAdmin
      .from('dt_kore_sim_sessions')
      .select('id')
      .eq('store_id', storeId)
      .contains('order_json', { clipName })
      .limit(1)
    if (existing && existing.length > 0) {
      return NextResponse.json({ ok: true, duplicate: true, sessionId: existing[0].id })
    }

    // 2) Transcribir y diarizar audio real con Gemini 4 (gemini-4-hydrogen -> gemini-4-neon)
    const audioStoragePath = `dt-training/${storeCode}/${dayYmd}/${clipName}`
    const tr = await transcribeShadowWav(wavBytes, lane, storeCode)
    if (!tr.parsed) {
      return NextResponse.json(
        { ok: false, error: tr.error || 'TRANSCRIPTION_FAILED', audioUploaded: false, audioStoragePath: null },
        { status: 502 }
      )
    }

    const cleanedTranscript = (Array.isArray(tr.parsed.transcript) ? tr.parsed.transcript : [])
      .map((t, idx) => ({
        role: String(t?.role || '').toLowerCase() === 'cashier' ? 'cashier' : 'customer',
        text: String(t?.text || '').trim().slice(0, 1800),
        ts: new Date(startedAt.getTime() + idx * 2000).toISOString(),
      }))
      .filter((t) => t.text.length >= 2)

    if (!tr.parsed.is_meaningful_conversation || cleanedTranscript.length === 0) {
      return NextResponse.json({
        ok: true,
        skipped: true,
        reason: 'no_meaningful_speech',
        audioUploaded: false,
        audioStoragePath: null,
      })
    }

    // 3) Archivar copia privada del audio WAV en Supabase Storage SOLO cuando hubo conversación real
    let audioUploaded = false
    try {
      const { error: upErr } = await supabaseAdmin.storage
        .from('order-ready-tts')
        .upload(audioStoragePath, wavBytes, {
          contentType: 'audio/wav',
          upsert: true,
        })
      audioUploaded = !upErr
    } catch {
      audioUploaded = false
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
    const customerSlang = (Array.isArray(tr.parsed.customer_slang) ? tr.parsed.customer_slang : [])
      .map((x) => String(x || '').trim())
      .filter(Boolean)
      .slice(0, 20)
    const cashierPhrases = (Array.isArray(tr.parsed.cashier_phrases) ? tr.parsed.cashier_phrases : [])
      .map((x) => String(x || '').trim())
      .filter(Boolean)
      .slice(0, 20)

    // 4) Cotizar contra el menú real Toast POS de la sucursal (`loadKoreMenu` + tasa real)
    let pricedState: KoreOrderState = createKoreOrderState()
    let taxRatePct: number | null = null
    let taxIsEstimate = true
    let unmatchedItems: Array<Record<string, unknown>> = []
    if (sessionKind === 'customer_order') {
      try {
        const [menu, taxInfo] = await Promise.all([
          loadKoreMenu(storeId),
          getKoreStoreTaxRate({ id: storeId, externalId: resolvedStore.externalId }),
        ])
        taxRatePct = taxInfo.taxRatePct
        taxIsEstimate = taxInfo.taxIsEstimate

        const rawStructured = Array.isArray(tr.parsed.structured_items) ? tr.parsed.structured_items : []
        const candidateItems: Array<Record<string, unknown>> = []
        for (const entry of rawStructured.slice(0, 25)) {
          const itemName = String(entry?.item_name || '').trim()
          if (!itemName) continue
          const qty = Number(entry?.quantity)
          candidateItems.push({
            item_name: itemName,
            quantity: Number.isFinite(qty) && qty >= 1 ? Math.min(30, Math.round(qty)) : 1,
            modifiers: Array.isArray(entry?.modifiers)
              ? entry.modifiers.map((m) => String(m || '').trim()).filter(Boolean).slice(0, 12)
              : undefined,
            remove_modifiers: Array.isArray(entry?.remove_modifiers)
              ? entry.remove_modifiers.map((m) => String(m || '').trim()).filter(Boolean).slice(0, 12)
              : undefined,
            notes: entry?.notes ? String(entry.notes).trim().slice(0, 200) : undefined,
          })
        }
        // Fallback si Gemini solo llenó observed_items
        if (candidateItems.length === 0 && observedItems.length > 0) {
          for (const rawObs of observedItems.slice(0, 20)) {
            const mQty = rawObs.match(/^(\d+)\s+(.+)$/)
            candidateItems.push({
              item_name: mQty ? mQty[2].trim() : rawObs,
              quantity: mQty ? Math.min(30, Math.max(1, Number(mQty[1]) || 1)) : 1,
            })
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
            unmatchedItems = rawFailed.slice(0, 20)
          }
        }
      } catch (priceErr) {
        console.warn('[shadow-ingest] Toast menu pricing fallback:', priceErr)
      }
    }

    const totals = computeKoreTotals(pricedState, taxRatePct)
    const effectiveItemCount = totals.itemCount > 0 ? totals.itemCount : observedItems.length

    const orderJson = {
      source: 'live_hme_shadow',
      shadowMode: true,
      lane,
      hmeConnector: lane === 1 ? 'J7' : 'J16',
      clipName,
      audioStoragePath: audioUploaded ? audioStoragePath : null,
      audioBytes: wavBytes.byteLength,
      summary: String(tr.parsed.summary || '').trim().slice(0, 500),
      observedItems,
      unmatchedItems,
      customerSlang,
      cashierPhrases,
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
        duration_sec: durationSec,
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
      console.error('[shadow-ingest] DB insert error:', insErr)
      return NextResponse.json({ error: insErr?.message || 'DB_INSERT_FAILED' }, { status: 500 })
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
      audioUploaded,
      audioStoragePath: audioUploaded ? audioStoragePath : null,
    })
  } catch (e) {
    console.error('[shadow-ingest] Unhandled error:', e)
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'INTERNAL_ERROR' },
      { status: 500 }
    )
  }
}
