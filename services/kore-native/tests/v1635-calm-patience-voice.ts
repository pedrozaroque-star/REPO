/**
 * @module services/kore-native/tests/v1635-calm-patience-voice
 * @description Regresión `TEG-KoreNative v1.6.35` — Voz Calma y Clara en `"Tómese su tiempo"`:
 *   1. Versión `1.6.35` + velocidad base `1.16x` + clips oficiales `silence_nudge_bilingual` y `silence_nudge_bilingual_final`.
 *   2. `resolveContextualSilenceIceBreaker` (step 1 y step 2 sin turno de cliente) emite `clipKey: 'silence_nudge_bilingual'`
 *      y `clipKey: 'silence_nudge_bilingual_final'`.
 *   3. `getEffectivePlaybackRateForClip`: mantiene `1.16x` para órdenes normales, pero fuerza `1.00x` en todos los
 *      avisos de paciencia (`silence_nudge_*`, `"Tómese su tiempo..."`, `"Take your time..."`, `"Sin prisa..."`, `"No rush..."`).
 *   4. `KoreVoiceSynth` real en disco temporal:
 *      - Ignora viejos archivos acelerados `kore38b_silence_nudge_es.pcm24k` y `vault/es/<md5>` (exige `kore38d_`).
 *      - Cuando existe `kore38d_silence_nudge_bilingual.pcm24k`, lo reproduce a `1.00x` SIN encoger su duración (100% intacto vs clip normal `1.16x` que sí reduce duración ~14%).
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveContextualSilenceIceBreaker } from '../engine/index'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import {
  DEFAULT_KORE_SPEECH_RATE,
  getEffectivePlaybackRateForClip,
  KoreVoiceSynth,
  PREWARMED_CLIPS,
} from '../engine/voice-synth'

function makeSinePcm24k(durationSec: number, freqHz = 220): Buffer {
  const samples = Math.floor(24_000 * durationSec)
  const buf = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * freqHz * i) / 24_000) * 10_000)
    buf.writeInt16LE(val, i * 2)
  }
  return buf
}

async function main(): Promise<void> {
  // 1. Versión, velocidad base 1.16x y nuevos clips en PREWARMED_CLIPS
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:3[5-9]|[4-9]\d)$/)
  assert.equal(DEFAULT_KORE_SPEECH_RATE, 1.16)
  assert.equal(PREWARMED_CLIPS.silence_nudge_bilingual, 'Tómese su tiempo. Take your time, whenever you are ready.')
  assert.equal(
    PREWARMED_CLIPS.silence_nudge_bilingual_final,
    '¿Todavía está ahí? Are you still there? Go ahead when ready.'
  )
  assert.ok(Object.keys(PREWARMED_CLIPS).length >= 118)
  console.log(`PASS 1 versión ${KORE_NATIVE_ENGINE_VERSION} + ${Object.keys(PREWARMED_CLIPS).length} clips pre-calentados`)

  // 2. resolveContextualSilenceIceBreaker devuelve clipKey oficial
  const ib1 = resolveContextualSilenceIceBreaker({
    lang: 'es',
    orderLinesCount: 0,
    hasAnyDrinkLine: false,
    hasCustomerTurn: false,
    lastKoreText: '',
    lastCustomerText: '',
    pending: null,
    nudgeStep: 1,
  })
  assert.equal(ib1.clipKey, 'silence_nudge_bilingual')
  assert.equal(ib1.text, 'Tómese su tiempo. Take your time, whenever you are ready.')

  const ib2 = resolveContextualSilenceIceBreaker({
    lang: 'es',
    orderLinesCount: 0,
    hasAnyDrinkLine: false,
    hasCustomerTurn: false,
    lastKoreText: '',
    lastCustomerText: '',
    pending: null,
    nudgeStep: 2,
  })
  assert.equal(ib2.clipKey, 'silence_nudge_bilingual_final')
  assert.equal(ib2.text, '¿Todavía está ahí? Are you still there? Go ahead when ready.')
  console.log('PASS 2 resolveContextualSilenceIceBreaker emite clipKey oficial bilingüe step 1 y step 2')

  // 3. getEffectivePlaybackRateForClip: 1.00x para paciencia, 1.16x para órdenes normales
  assert.equal(getEffectivePlaybackRateForClip(1.16, 'silence_nudge_bilingual'), 1.0)
  assert.equal(getEffectivePlaybackRateForClip(1.16, 'silence_nudge_bilingual_final'), 1.0)
  assert.equal(getEffectivePlaybackRateForClip(1.16, 'silence_nudge_es'), 1.0)
  assert.equal(getEffectivePlaybackRateForClip(1.16, undefined, 'Tómese su tiempo. Take your time, whenever you are ready.'), 1.0)
  assert.equal(getEffectivePlaybackRateForClip(1.16, undefined, "Take your time. Let me know when you're ready."), 1.0)
  assert.equal(getEffectivePlaybackRateForClip(1.16, undefined, 'Sin prisa, cuando esté listo aquí le escucho.'), 1.0)
  assert.equal(getEffectivePlaybackRateForClip(1.16, undefined, "No rush at all, I'm right here."), 1.0)
  assert.equal(getEffectivePlaybackRateForClip(0.9, 'silence_nudge_bilingual'), 0.9)
  assert.equal(getEffectivePlaybackRateForClip(1.16, 'ack_1_bur_asada_es', 'Muy bien, 1 burrito regular de asada. ¿Algo más?'), 1.16)
  assert.equal(getEffectivePlaybackRateForClip(1.16, 'tail_more_en', 'Anything else?'), 1.16)
  console.log('PASS 3 getEffectivePlaybackRateForClip: 1.00x en paciencia vs 1.16x en órdenes normales')

  // 4. KoreVoiceSynth real: invalida viejos kore38b_/vault y reproduce kore38d_ a 1.00x íntegro (sin encoger)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teg-kore-v1635-'))
  try {
    fs.mkdirSync(path.join(tmpDir, 'vault', 'es'), { recursive: true })
    // Sembrar viejo kore38b_silence_nudge_es y viejo vault/es de silence_nudge_bilingual -> DEBEN ser ignorados
    fs.writeFileSync(path.join(tmpDir, 'kore38b_silence_nudge_es.pcm24k'), makeSinePcm24k(1.0, 210))
    const oldHash = crypto
      .createHash('md5')
      .update('phone_kore38_v6:Kore:es:tómese su tiempo. take your time, whenever you are ready.')
      .digest('hex')
    fs.writeFileSync(path.join(tmpDir, 'vault', 'es', `${oldHash}.pcm24k`), makeSinePcm24k(1.0, 210))

    // Sembrar clip nuevo kore38d_silence_nudge_bilingual (2.0 s exactos) + clip normal kore38b_tail_more_en (2.0 s exactos)
    const twoSecPcm = makeSinePcm24k(2.0, 220) // 96,000 bytes
    fs.writeFileSync(path.join(tmpDir, 'kore38d_silence_nudge_bilingual.pcm24k'), twoSecPcm)
    fs.writeFileSync(path.join(tmpDir, 'kore38b_tail_more_en.pcm24k'), twoSecPcm)

    let emittedBytes = 0
    const synth = new KoreVoiceSynth({
      apiKey: 'dummy-offline-test',
      cacheDir: tmpDir,
      lane: 1,
      speechRate: 1.16,
      onAudioChunk: (_lane, pcm) => {
        emittedBytes += pcm.length
      },
      onUtteranceEnd: () => {},
    })
    await synth.init()

    // silence_nudge_es NO debe haberse cargado desde el viejo kore38b_
    assert.equal(synth.hasRamClip('silence_nudge_es'), false, 'stale kore38b_silence_nudge_es MUST be ignored')
    assert.equal(synth.hasRamClip('silence_nudge_bilingual'), true, 'new kore38d_silence_nudge_bilingual MUST load')

    // Reproducir clip de paciencia -> debe salir a 1.00x (~96,000 bytes íntegros, sin aceleración 1.16x!)
    emittedBytes = 0
    const rCalm = await synth.speak(1, PREWARMED_CLIPS.silence_nudge_bilingual, {
      clipKey: 'silence_nudge_bilingual',
      lang: 'es',
    })
    assert.equal(rCalm.fromCache, true)
    assert.equal(emittedBytes, twoSecPcm.length, `expected 1.00x intact length ${twoSecPcm.length}, got ${emittedBytes}`)

    // Reproducir clip normal -> debe acelerarse a 1.16x (~82,750 bytes < 90,000 bytes)
    emittedBytes = 0
    const rFast = await synth.speak(1, 'Anything else?', { clipKey: 'tail_more_en', lang: 'en' })
    assert.equal(rFast.fromCache, true)
    assert.ok(
      emittedBytes < twoSecPcm.length * 0.92,
      `expected 1.16x accelerated clip < ${Math.round(twoSecPcm.length * 0.92)}B, got ${emittedBytes}B`
    )
    console.log(
      `PASS 4 invalidación kore38d_ + reproducción 1.00x íntegra (${twoSecPcm.length}B) vs orden normal 1.16x (${emittedBytes}B)`
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  console.log('\nALL v1.6.35 TESTS PASSED (4/4)')
}

main().catch((err) => {
  console.error('TEST FAILED:', err)
  process.exit(1)
})
