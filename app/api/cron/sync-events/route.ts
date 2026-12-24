/**
 * @module Cron/SyncEvents
 * @description Cron job diario que usa Gemini API con Google Search Grounding para
 * descubrir eventos próximos en el área de Los Angeles que puedan impactar las
 * ventas de Tacos Gavilan. Los eventos se guardan en la tabla `event_intelligence`.
 * @businessRules
 * - Se ejecuta diariamente a las 6:00 AM Pacific (13:00 UTC)
 * - Busca eventos en un radio de 14 días hacia adelante
 * - Los multiplicadores de impacto se calibran con datos históricos reales:
 *   Cinco de Mayo (1.25-1.40), Halloween (1.20), Super Bowl (0.88),
 *   Thanksgiving (0.35), 4th of July (0.78), etc.
 * - Incluye coordenadas de venues para cálculo de distancia a cada tienda
 * @dataFlow
 * Vercel Cron → GET /api/cron/sync-events → Gemini API (Google Search) → parse JSON → upsert event_intelligence
 * @notes
 * - Usa la REST API de Gemini directamente (no SDK) para evitar dependencias extras
 * - El proyecto ya usa este patrón en support-chat/route.ts
 * - Google Search Grounding permite buscar eventos en tiempo real
 * - Blindaje Paid Tier 1 (2026-11-20): modelos GA/3.x unificados (`gemini-3.5-flash`, `gemini-3.5-flash-lite`, `gemini-3-flash-preview`), header `x-goog-api-key`, salto inmediato ante `quota_limit_value: 0` y filtrado `!p?.thought`.
 * - Blindaje Fail-Closed (`verifyStaffAuth`): previene el bug `"Bearer undefined"` exigiendo `CRON_SECRET` configurado o sesión `admin`/`supervisor`.
 * - [2026-12-23] V3.2: se agrega `AbortSignal.timeout(20000)`, se elimina el fallback sin Google Search Grounding (evita eventos/coordenadas inventadas ante 429), se alinea clamp a [0.70, 1.30] con `lib/event-statistics.ts`, y se deduplican variantes de título contra la misma fecha en DB (`isDuplicateEventName`).
 */

import { NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { getGeminiKeyPoolWithRemote } from '@/lib/order-ready-tts'
import { verifyStaffAuth } from '@/lib/auth-server'
import { clampEventMultiplier, isDuplicateEventName } from '@/lib/event-statistics'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models'
const MODERN_MODELS = ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3-flash-preview']
const LEGACY_MODELS = ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3-flash-preview']

export async function GET(request: Request) {
    const auth = await verifyStaffAuth(request, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
    if (!auth.authorized) {
        return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
    }

    try {
        const keyPool = await getGeminiKeyPoolWithRemote()
        if (keyPool.length === 0) {
            return NextResponse.json({ error: 'No Gemini API keys configured' }, { status: 500 })
        }

        // Build today's date in PST for the prompt
        const now = new Date()
        const todayPST = now.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
        const dayName = now.toLocaleDateString('es-ES', { weekday: 'long', timeZone: 'America/Los_Angeles' })
        const maxDate = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000)
        const maxDatePST = maxDate.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })

        const PROMPT_TEXT = `Hoy es ${dayName} ${todayPST} (Zona horaria Pacific Time / America/Los_Angeles).
El rango de búsqueda de eventos futuros es estrictamente desde HOY ${todayPST} hasta el ${maxDatePST}.

Busca en internet eventos importantes programados para los próximos 14 días en el Condado de Los Angeles y ciudades cercanas (Azusa, Bell, Downey, Hollywood, Huntington Park, Los Angeles, La Puente, Lynwood, Norwalk, Rialto, Santa Ana, South Gate, West Covina, Inglewood).

REGLAS CRÍTICAS DE PRECISIÓN DE FECHAS (OBLIGATORIAS):
1. CERO EVENTOS PASADOS: NUNCA incluyas eventos que ocurrieron ayer o en días anteriores. Si un artículo periodístico dice "anoche", "celebró", "se presentó el miércoles" o reporta un evento ya finalizado (conciertos o partidos concluidos), DESCÁRTALO de inmediato.
2. FECHA REAL DE CARTELERA: Busca y confirma la fecha exacta programada en la cartelera o calendario oficial del recinto (Hollywood Bowl, Crypto.com Arena, SoFi Stadium, BMO Stadium, Dodger Stadium, The Forum, Rose Bowl, etc.). NUNCA asumas que un evento ocurre hoy solo porque la noticia se publicó hoy o hace unas horas.
3. COHERENCIA DE FECHA: Confirma que la fecha YYYY-MM-DD corresponda exactamente al día futuro en que se celebrará la función o partido.
4. NO DUPLICAR FERIADOS NACIONALES: Feriados como 15-16 de Septiembre (Grito), Cinco de Mayo, Halloween, Thanksgiving ya están integrados en el sistema central. Solo captura conciertos masivos, eventos deportivos de grandes ligas (NFL, NBA, MLB, MLS, UFC), festivales con sede física y alertas de clima severo.

Busca específicamente en recintos clave:
- SoFi Stadium (33.9534,-118.3390)
- Crypto.com Arena (34.0430,-118.2673)
- Dodger Stadium (34.0739,-118.2400)
- BMO Stadium (34.0126,-118.2845)
- Hollywood Bowl (34.1122,-118.3390)
- The Forum / Kia Forum (33.9583,-118.3416)
- Rose Bowl (34.1613,-118.1676)
- Angel Stadium (33.8003,-117.8827)

Multiplicadores históricos de calibración para ventas de restaurantes de tacos:
- Partido deportivo masivo o concierto masivo cercano (>20k personas): 1.03 - 1.06
- Concierto o evento mediano (5k-20k personas): 1.02 - 1.04
- Lluvia fuerte o tormenta severa: 0.85 - 0.95

Responde ÚNICAMENTE con un array JSON válido. Cada objeto debe tener:
{
  "event_date": "YYYY-MM-DD",
  "event_name": "nombre oficial del evento",
  "event_type": "sports|cultural|holiday|concert|festival|weather|school|community",
  "event_scope": "national|regional|local",
  "impact_prediction": "very_high_boost|high_boost|moderate_boost|slight_boost|neutral|slight_drop|high_drop|severe_drop",
  "impact_multiplier": 1.03,
  "confidence": "high|medium|low",
  "description": "descripción concisa en español indicando artista/equipos y fecha confirmada",
  "venue_name": "nombre del recinto o null",
  "venue_latitude": 34.0000,
  "venue_longitude": -118.0000
}

Si no encuentras eventos nuevos programados para el rango, devuelve un array vacío [].`

        // Call Gemini API with multi-key + multi-model failover
        let geminiResult: any = null
        let lastStatus = 500
        let lastErrText = ''

        for (const apiKey of keyPool) {
            const models = apiKey.startsWith('AQ.') ? MODERN_MODELS : LEGACY_MODELS
            let moveToNextKey = false

            for (const model of models) {
                // Strictly require Google Search Grounding to prevent hallucinated dates/venues/coordinates.
                const response = await fetch(
                    `${GEMINI_BASE}/${model}:generateContent`,
                    {
                        method: 'POST',
                        headers: {
                            'x-goog-api-key': apiKey,
                            'Content-Type': 'application/json',
                        },
                        body: JSON.stringify({
                            contents: [{ parts: [{ text: PROMPT_TEXT }] }],
                            tools: [{ googleSearch: {} }],
                            generationConfig: {
                                temperature: 0.1,
                            }
                        }),
                        signal: AbortSignal.timeout(20_000),
                    }
                )

                if (response.ok) {
                    geminiResult = await response.json()
                    break
                }

                lastStatus = response.status
                lastErrText = await response.text()

                const isZeroOrDailyQuota = /quota_limit_value["':\s]*0\b|PerDay/i.test(lastErrText)

                // 402 (prepayment depleted), 401/403 (invalid key), or hard 0/daily quota: switch to next key immediately
                if (
                    response.status === 402 ||
                    response.status === 401 ||
                    response.status === 403 ||
                    isZeroOrDailyQuota
                ) {
                    moveToNextKey = true
                    break
                }

                // If multiple keys exist and 429 occurs, move to next key instead of disabling grounding
                if (response.status === 429 && keyPool.length > 1) {
                    moveToNextKey = true
                    break
                }

                if (geminiResult || moveToNextKey) break
            }

            if (geminiResult) break
        }

        if (!geminiResult) {
            console.error('[sync-events] All Gemini keys/models failed:', lastStatus, lastErrText.substring(0, 300))
            return NextResponse.json({ error: 'Gemini API error', status: lastStatus }, { status: 500 })
        }

        const parts = geminiResult?.candidates?.[0]?.content?.parts
        const rawText =
            (Array.isArray(parts)
                ? parts
                      .filter((p: any) => !p?.thought && typeof p?.text === 'string')
                      .map((p: any) => p.text)
                      .join('')
                      .trim()
                : '') || '[]'
        
        let events: any[] = []
        try {
            let cleanJsonStr = rawText.trim()
            if (cleanJsonStr.startsWith('```json')) {
                cleanJsonStr = cleanJsonStr.replace(/^```json\s*/, '').replace(/\s*```$/, '')
            } else if (cleanJsonStr.startsWith('```')) {
                cleanJsonStr = cleanJsonStr.replace(/^```\s*/, '').replace(/\s*```$/, '')
            }
            events = JSON.parse(cleanJsonStr)
            if (!Array.isArray(events)) events = [events]
        } catch (parseErr) {
            console.error('[sync-events] JSON parse error:', parseErr, 'Raw:', rawText.substring(0, 200))
            return NextResponse.json({ error: 'Failed to parse Gemini response', raw: rawText.substring(0, 200) }, { status: 500 })
        }

        // Load existing rows in the 14-day window to prevent near-duplicate LLM event titles
        const supabase = await getSupabaseAdminClient()
        const { data: existingWindowEvents } = await supabase
            .from('event_intelligence')
            .select('event_date, event_name, venue_name')
            .gte('event_date', todayPST)
            .lte('event_date', maxDatePST)
        const seenByDate = new Map<string, Array<{ event_name: string; venue_name?: string | null }>>()
        for (const row of existingWindowEvents || []) {
            const list = seenByDate.get(row.event_date) || []
            list.push({ event_name: row.event_name, venue_name: row.venue_name })
            seenByDate.set(row.event_date, list)
        }

        let insertedCount = 0
        let skippedDuplicates = 0
        const errors: string[] = []

        for (const event of events) {
            if (!event.event_date || !event.event_name) continue

            // 1. Validación estricta de formato ISO YYYY-MM-DD
            if (!/^\d{4}-\d{2}-\d{2}$/.test(event.event_date)) {
                console.warn(`[sync-events] Descartado por formato inválido: "${event.event_name}" (${event.event_date})`)
                continue
            }

            // 2. DESCARTAR EVENTOS PASADOS: Nunca guardar eventos anteriores a hoy
            if (event.event_date < todayPST) {
                console.warn(`[sync-events] Descartado por ser fecha pasada: "${event.event_name}" (${event.event_date} < ${todayPST})`)
                continue
            }

            // 3. DESCARTAR EVENTOS FUERA DEL RANGO DE 14 DÍAS
            if (event.event_date > maxDatePST) {
                console.warn(`[sync-events] Descartado por estar fuera de ventana: "${event.event_name}" (${event.event_date} > ${maxDatePST})`)
                continue
            }

            const trimmedName = String(event.event_name).trim()
            const existingForDate = seenByDate.get(event.event_date) || []
            const exactExists = existingForDate.some(e => e.event_name.trim().toLowerCase() === trimmedName.toLowerCase())
            const fuzzyDup = !exactExists && existingForDate.some(e => isDuplicateEventName(e.event_name, trimmedName, e.venue_name, event.venue_name))
            if (fuzzyDup) {
                skippedDuplicates++
                continue
            }

            // 4. Clampear multiplicador alineado con lib/event-statistics.ts ([0.70, 1.30])
            const rawMult = Number(event.impact_multiplier)
            const clampedMultiplier = clampEventMultiplier(rawMult)

            const { error } = await supabase.from('event_intelligence').upsert({
                event_date: event.event_date,
                event_name: trimmedName,
                event_type: event.event_type || 'other',
                event_scope: event.event_scope || 'regional',
                impact_prediction: event.impact_prediction || 'neutral',
                impact_multiplier: clampedMultiplier,
                confidence: event.confidence || 'medium',
                description: event.description || null,
                source: 'gemini_search',
                venue_name: event.venue_name || null,
                venue_latitude: Number.isFinite(Number(event.venue_latitude)) ? Number(event.venue_latitude) : null,
                venue_longitude: Number.isFinite(Number(event.venue_longitude)) ? Number(event.venue_longitude) : null,
                raw_search_data: { raw: rawText.substring(0, 1000), fetched_at: todayPST },
            }, { onConflict: 'event_date,event_name' })

            if (error) {
                errors.push(`${trimmedName}: ${error.message}`)
            } else {
                insertedCount++
                if (!exactExists) {
                    existingForDate.push({ event_name: trimmedName, venue_name: event.venue_name || null })
                    seenByDate.set(event.event_date, existingForDate)
                }
            }
        }

        console.log(`[sync-events] ✅ Synced ${insertedCount}/${events.length} events (${skippedDuplicates} near-duplicates skipped)`)

        return NextResponse.json({
            success: true,
            message: `Event sync completed. ${insertedCount}/${events.length} events upserted (${skippedDuplicates} duplicates skipped).`,
            eventsProcessed: insertedCount,
            skippedDuplicates,
            errors: errors.length > 0 ? errors : undefined,
            eventNames: events.map((e: any) => `${e.event_date}: ${e.event_name}`).slice(0, 10),
        })

    } catch (error) {
        console.error('[sync-events] Error:', error)
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 })
    }
}
