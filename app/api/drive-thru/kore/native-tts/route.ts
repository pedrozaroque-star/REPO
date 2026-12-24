/**
 * @module api/drive-thru/kore/native-tts
 * @description Síntesis de voz exacta de **`TEG-KoreNative`** para el Simulador Web: usa **`gemini-3.8-flash-tts`**
 *   (respaldo `gemini-3.8-flash-lite-tts`), voz **`Kore`**, 100 % verbatim (jamás `gemini-4-live`), con
 *   aceleración `WSOLA` que preserva el tono original (`1.16×` por defecto, idéntica a `#6 LA Central`).
 *
 * @businessRules
 * - Auth obligatoria: `authorizePhoneModuleRequest(request, { permission: 'simulate', targetStoreId })`.
 * - Rate limit acotado (`60 req/min` por usuario) y texto máximo `500` caracteres.
 * - `AbortSignal.timeout(15_000)` obligatorio en cada llamada externa a Gemini (`server-db-protection.md`).
 * - Devuelve `audio/wav` mono 24 kHz 16-bit listo para reproducir directo en `<audio>` / `Audio`.
 *
 * @dataFlow
 * - `POST { text, lang?, storeId?, speechRate? }` -> Gemini TTS (`streamGenerateContent?alt=sse` o `generateContent`)
 *   -> `timeStretchWsolaPcm24k` -> encabezado WAV 44 bytes -> `audio/wav`.
 *
 * @notes
 * - TEG-KoreNative v1.6.7 (2026-12-23): creado para paridad total de voz en el Simulador Web (`Opción A`).
 */

import { NextRequest, NextResponse } from 'next/server'
import { authorizePhoneModuleRequest } from '@/lib/phone-agent-access'
import {
  DEFAULT_KORE_SPEECH_RATE,
  TTS_FALLBACK_MODEL,
  TTS_PRIMARY_MODEL,
  parseWavToPcm24k,
  timeStretchWsolaPcm24k,
  trimTrailingSilencePcm24k,
} from '@/services/kore-native/engine/voice-synth'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const MAX_RATE_BUCKETS = 1000
const rateBuckets = new Map<string, number[]>()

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

function wrapPcm24kToWav(pcm: Buffer, sampleRate = 24000): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

async function synthesizePcm24k(text: string, lang: 'es' | 'en', apiKey: string): Promise<Buffer> {
  const stylePrompt =
    lang === 'en'
      ? 'Warm, natural, upbeat female drive-thru cashier voice speaking clear American English.'
      : 'Voz femenina cálida, amable y natural de cajera mexicana en drive-thru hablando español claro.'

  const models = [TTS_PRIMARY_MODEL, TTS_FALLBACK_MODEL]
  let lastErr = ''
  for (const model of models) {
    try {
      const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text, speech_metadata: { style: stylePrompt } }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
            },
          },
        }),
      })
      if (!resp.ok) {
        lastErr = `${model} HTTP ${resp.status}`
        continue
      }
      const data = (await resp.json()) as {
        candidates?: Array<{
          content?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }> }
        }>
      }
      const chunks: Buffer[] = []
      for (const cand of data.candidates || []) {
        for (const part of cand.content?.parts || []) {
          if (part.inlineData?.data) {
            chunks.push(Buffer.from(part.inlineData.data, 'base64'))
          }
        }
      }
      if (chunks.length > 0) {
        const joined = Buffer.concat(chunks)
        // gemini-3.8-flash-tts devuelve audio/wav con chunk C2PA/SynthID al final: extraer SOLO el chunk `data` válido
        // para jamás reproducir la metadata como estallido de ruido 0.9999 al terminar la frase!
        if (joined.length >= 44 && joined.subarray(0, 4).toString('ascii') === 'RIFF') {
          const parsedPcm = parseWavToPcm24k(joined)
          if (parsedPcm.length > 0) return trimTrailingSilencePcm24k(parsedPcm)
        }
        return trimTrailingSilencePcm24k(joined)
      }
      lastErr = `${model} sin datos de audio`
    } catch (err: unknown) {
      lastErr = `${model}: ${err instanceof Error ? err.message : String(err)}`
    }
  }
  throw new Error(lastErr || 'No se pudo sintetizar audio Kore.')
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'JSON inválido.' }, { status: 400 })
  }

  const targetStoreId = Number.isInteger(Number(body.storeId)) && Number(body.storeId) > 0 ? Number(body.storeId) : null
  const auth = await authorizePhoneModuleRequest(request, { permission: 'simulate', targetStoreId })
  if (!auth.authorized || !auth.user) {
    return NextResponse.json({ error: auth.error || 'No autorizado.' }, { status: auth.status || 401 })
  }

  if (!checkRateLimit(`native-tts:${auth.user.id}`, 60, 60_000)) {
    return NextResponse.json({ error: 'Demasiadas síntesis de voz. Espera unos segundos.' }, { status: 429 })
  }

  const text = typeof body.text === 'string' ? body.text.trim() : ''
  if (!text) return NextResponse.json({ error: 'text requerido.' }, { status: 400 })
  if (text.length > 500) return NextResponse.json({ error: 'text demasiado largo (máx. 500).' }, { status: 400 })

  const lang: 'es' | 'en' = body.lang === 'en' ? 'en' : 'es'
  const rawRate = Number(body.speechRate)
  const speechRate = Number.isFinite(rawRate) ? Math.max(0.75, Math.min(1.25, rawRate)) : DEFAULT_KORE_SPEECH_RATE

  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY || ''
  if (!apiKey) {
    return NextResponse.json({ error: 'GEMINI_API_KEY no configurada.' }, { status: 500 })
  }

  try {
    const rawPcm = await synthesizePcm24k(text, lang, apiKey)
    const stretched = timeStretchWsolaPcm24k(rawPcm, speechRate, 24000)
    const wav = wrapPcm24kToWav(stretched, 24000)
    return new NextResponse(new Uint8Array(wav), {
      status: 200,
      headers: {
        'Content-Type': 'audio/wav',
        'Cache-Control': 'no-store, max-age=0',
      },
    })
  } catch (err: unknown) {
    console.error('[kore/native-tts] error:', err instanceof Error ? err.message : String(err))
    return NextResponse.json({ error: 'Error generando voz Kore.' }, { status: 502 })
  }
}
