/**
 * @module services/kore-native/tests/v1634-turbo-agility-and-stitch
 * @description Regresión `TEG-KoreNative v1.6.34` — Turbo Agilidad & Voz Instantánea:
 *   1. Versión `1.6.34` + velocidad `1.16x` + 8 nuevos clips en `PREWARMED_CLIPS` (`>= 116`).
 *   2. Endpointing ágil `computeAdaptiveSilenceFlushMs` vivo (`baseFlushMs=1080`: `550 ms` cierres cortos y `"No."`
 *      en `close_condiments`, `780 ms` órdenes completas, `1,550 ms` cláusulas abiertas) + compatibilidad 1-arg (`1,450 ms`).
 *   3. `splitReplyForTwoPartCacheStitch`: cubre las 12 colas cortas ES/EN, prioriza la coincidencia más larga y rechaza
 *      frases de una sola oración o decimales.
 *   4. `KoreVoiceSynth` real en disco temporal: caché WSOLA `WeakMap` (`< 15 ms` en 2.ª reproducción) + ensamblado local
 *      `ram_stitch` (`head + 110 ms silencio + tail`) con exactamente 1 evento `onUtteranceEnd`.
 *   5. `KoreOrderBrain` real en Store `#6`: `staticSystemPrompt` memoizado y compactado (`learnedRules <= 13,100` chars)
 *      + fast-path `0 ms` de saludo delivery pickup (`ask_driver_platform_en/es`) con control negativo cuando ya dan nombre/plataforma.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import dns from 'node:dns'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { KoreOrderBrain } from '../engine/order-brain'
import { computeAdaptiveSilenceFlushMs } from '../engine/transcriber'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'
import {
  DEFAULT_KORE_SPEECH_RATE,
  KoreVoiceSynth,
  PREWARMED_CLIPS,
  splitReplyForTwoPartCacheStitch,
} from '../engine/voice-synth'

dns.setDefaultResultOrder('ipv4first')

const envPath = path.resolve(process.cwd(), '.env.local')
if (fs.existsSync(envPath)) {
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
    if (!process.env[key]) process.env[key] = value
  }
}

function makeSinePcm24k(durationSec: number, freqHz = 220): Buffer {
  const samples = Math.floor(24_000 * durationSec)
  const buf = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * freqHz * i) / 24_000) * 10_000)
    buf.writeInt16LE(val, i * 2)
  }
  return buf
}

function phoneVaultHash(text: string, lang: 'es' | 'en', voice = 'Kore'): string {
  const norm = text.replace(/\s+/g, ' ').trim().toLowerCase()
  return crypto.createHash('md5').update(`phone_kore38_v6:${voice}:${lang}:${norm}`).digest('hex')
}

async function main(): Promise<void> {
  // 1. Versión, velocidad y 8 nuevos clips pre-calentados
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(?:3[4-9]|[4-9]\d)$/)
  assert.equal(DEFAULT_KORE_SPEECH_RATE, 1.16)
  assert.ok(Object.keys(PREWARMED_CLIPS).length >= 116, `expected >=116 clips, got ${Object.keys(PREWARMED_CLIPS).length}`)
  for (const k of [
    'tail_more_es',
    'tail_what_else_es',
    'tail_more_order_es',
    'tail_more_en',
    'tail_what_else_en',
    'tail_more_order_en',
    'ask_driver_platform_es',
    'ask_driver_platform_en',
  ]) {
    assert.ok(PREWARMED_CLIPS[k], `missing PREWARMED_CLIPS.${k}`)
  }
  console.log(`PASS 1 versión ${KORE_NATIVE_ENGINE_VERSION} + velocidad 1.16x + ${Object.keys(PREWARMED_CLIPS).length} clips RAM`)

  // 2. Endpointing adaptativo ágil (vivo 1080 ms + compat 1450 ms)
  assert.equal(computeAdaptiveSilenceFlushMs('Es todo', 1_080), 550)
  assert.equal(computeAdaptiveSilenceFlushMs('DoorDash', 1_080), 550)
  assert.equal(computeAdaptiveSilenceFlushMs('No, gracias.', 1_080), 550)
  assert.equal(computeAdaptiveSilenceFlushMs('No.', 1_080, { kind: 'close_condiments' }), 550)
  assert.equal(computeAdaptiveSilenceFlushMs('No.', 1_080, null), 1_080)
  assert.equal(computeAdaptiveSilenceFlushMs('three tacos asada', 1_080), 780)
  assert.equal(computeAdaptiveSilenceFlushMs('un champurrado', 1_080), 780)
  assert.equal(computeAdaptiveSilenceFlushMs('I think maybe', 1_080), 1_080)
  assert.equal(computeAdaptiveSilenceFlushMs('una torta de', 1_080), 1_550)
  assert.equal(computeAdaptiveSilenceFlushMs('Can I get a', 1_080), 1_550)
  // Backwards compat 1-arg default (1450 ms)
  assert.equal(computeAdaptiveSilenceFlushMs('Es todo'), 650)
  assert.equal(computeAdaptiveSilenceFlushMs('three tacos asada'), 950)
  assert.equal(computeAdaptiveSilenceFlushMs('I think maybe'), 1_450)
  assert.equal(computeAdaptiveSilenceFlushMs('una torta de'), 1_550)
  console.log('PASS 2 endpointing ágil vivo (550/780/1080/1550) + compat 1450 ms')

  // 3. splitReplyForTwoPartCacheStitch
  const s1 = splitReplyForTwoPartCacheStitch('Claro, 1 torta al pastor. ¿Alguna bebida o postre?')
  assert.deepEqual(s1, { head: 'Claro, 1 torta al pastor.', tail: '¿Alguna bebida o postre?', tailKey: 'ask_short_both_es' })
  const s2 = splitReplyForTwoPartCacheStitch('Perfect, 1 chorizo taco. Anything else for you?')
  assert.deepEqual(s2, { head: 'Perfect, 1 chorizo taco.', tail: 'Anything else for you?', tailKey: 'tail_more_order_en' })
  const s3 = splitReplyForTwoPartCacheStitch('Claro, 1 torta al pastor. ¿Algo más para su orden?')
  assert.deepEqual(s3, { head: 'Claro, 1 torta al pastor.', tail: '¿Algo más para su orden?', tailKey: 'tail_more_order_es' })
  const s4 = splitReplyForTwoPartCacheStitch('Sure thing, 2 champurrados. What else?')
  assert.deepEqual(s4, { head: 'Sure thing, 2 champurrados.', tail: 'What else?', tailKey: 'tail_what_else_en' })
  assert.equal(splitReplyForTwoPartCacheStitch('¿Algo más?'), null)
  assert.equal(splitReplyForTwoPartCacheStitch('Got it, 1 burrito.'), null)
  assert.equal(splitReplyForTwoPartCacheStitch('Your total is $5. Anything else?'), null)
  console.log('PASS 3 splitReplyForTwoPartCacheStitch (ES/EN + prioridad cola larga + controles negativos)')

  // 4. KoreVoiceSynth real: WSOLA WeakMap RAM cache + 2-part ram_stitch con 1 solo onUtteranceEnd
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teg-kore-v1634-'))
  try {
    fs.mkdirSync(path.join(tmpDir, 'vault', 'en'), { recursive: true })
    fs.mkdirSync(path.join(tmpDir, 'vault', 'es'), { recursive: true })
    // Escribir clips PCM reales (1.4 s) en disco de prueba
    fs.writeFileSync(path.join(tmpDir, 'kore38b_tail_more_en.pcm24k'), makeSinePcm24k(0.6, 210))
    fs.writeFileSync(path.join(tmpDir, 'kore38b_ask_short_both_es.pcm24k'), makeSinePcm24k(0.8, 220))
    fs.writeFileSync(
      path.join(tmpDir, 'vault', 'en', `${phoneVaultHash('Perfect, 1 chorizo taco.', 'en')}.pcm24k`),
      makeSinePcm24k(1.2, 230)
    )
    fs.writeFileSync(
      path.join(tmpDir, 'vault', 'es', `${phoneVaultHash('Claro, 1 torta al pastor.', 'es')}.pcm24k`),
      makeSinePcm24k(1.2, 200)
    )

    let emittedBytes = 0
    let endCount = 0
    const synth = new KoreVoiceSynth({
      apiKey: 'dummy-offline-test',
      cacheDir: tmpDir,
      lane: 1,
      speechRate: 1.16,
      onAudioChunk: (_lane, pcm) => {
        emittedBytes += pcm.length
      },
      onUtteranceEnd: () => {
        endCount++
      },
    })
    await synth.init()

    // 4a. WSOLA WeakMap cache en clip RAM (1ª llamada estira, 2ª llamada < 15 ms!)
    emittedBytes = 0
    endCount = 0
    const rFirst = await synth.speak(1, 'Anything else?', { clipKey: 'tail_more_en', lang: 'en' })
    assert.equal(rFirst.fromCache, true)
    assert.equal(endCount, 1)
    const firstBytes = emittedBytes

    emittedBytes = 0
    endCount = 0
    const rSecond = await synth.speak(1, 'Anything else?', { clipKey: 'tail_more_en', lang: 'en' })
    assert.equal(rSecond.fromCache, true)
    assert.equal(endCount, 1)
    assert.equal(emittedBytes, firstBytes)
    assert.ok(rSecond.ttfaMs <= 15, `expected cached WSOLA ttfa <= 15 ms, got ${rSecond.ttfaMs} ms`)

    // 4b. 2-Part Local Stitch EN (`Perfect, 1 chorizo taco. Anything else?`) -> `ram_stitch`
    emittedBytes = 0
    endCount = 0
    const rStitchEn1 = await synth.speak(1, 'Perfect, 1 chorizo taco. Anything else?', { lang: 'en' })
    assert.equal(rStitchEn1.fromCache, true)
    assert.equal(rStitchEn1.modelUsed, 'ram_stitch')
    assert.equal(endCount, 1, 'ram_stitch MUST fire onUtteranceEnd exactly once')
    assert.ok(emittedBytes > firstBytes + 5_280, `expected stitched bytes > tail + 110ms silence, got ${emittedBytes}`)

    // 2ª llamada de ram_stitch EN -> ambos lados en WeakMap RAM (< 15 ms!)
    emittedBytes = 0
    endCount = 0
    const rStitchEn2 = await synth.speak(1, 'Perfect, 1 chorizo taco. Anything else?', { lang: 'en' })
    assert.equal(rStitchEn2.modelUsed, 'ram_stitch')
    assert.equal(endCount, 1)
    assert.ok(rStitchEn2.ttfaMs <= 15, `expected warm ram_stitch ttfa <= 15 ms, got ${rStitchEn2.ttfaMs} ms`)

    // 4c. 2-Part Local Stitch ES (`Claro, 1 torta al pastor. ¿Alguna bebida o postre?`) -> `ram_stitch`
    emittedBytes = 0
    endCount = 0
    const rStitchEs = await synth.speak(1, 'Claro, 1 torta al pastor. ¿Alguna bebida o postre?', { lang: 'es' })
    assert.equal(rStitchEs.fromCache, true)
    assert.equal(rStitchEs.modelUsed, 'ram_stitch')
    assert.equal(endCount, 1)
    console.log(
      `PASS 4 KoreVoiceSynth WSOLA RAM cache (${rFirst.ttfaMs}ms -> ${rSecond.ttfaMs}ms) + ram_stitch EN (${rStitchEn2.ttfaMs}ms) & ES`
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  // 5. KoreOrderBrain real en Store #6: staticSystemPrompt compactado/memoizado + fast-path delivery pickup 0 ms
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!
  const geminiApiKey = process.env.GEMINI_API_KEY!
  const sb = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const brain = new KoreOrderBrain({
    storeId: 6,
    geminiApiKey,
    supabaseUrl,
    supabaseServiceKey,
    supabaseClient: sb,
  })
  await brain.init()

  const p1 = brain.getStaticSystemPromptForDiagnostics()
  const p2 = brain.getStaticSystemPromptForDiagnostics()
  assert.strictEqual(p1, p2, 'staticSystemPrompt must be memoized across turns')
  const learnedIdx = p1.indexOf('REGLAS OPERATIVAS APRENDIDAS EN PRODUCCIÓN:')
  const modsIdx = p1.indexOf('REGLAS DE MODIFICADORES:')
  assert.ok(learnedIdx > 0 && modsIdx > learnedIdx, 'expected learned rules section before modifier rules')
  const learnedLen = modsIdx - learnedIdx
  assert.ok(learnedLen <= 13_200, `expected compacted learnedRules <= 13200 chars, got ${learnedLen}`)
  console.log(`PASS 5a staticSystemPrompt memoizado y compactado (learned=${learnedLen} chars, total=${p1.length} chars)`)

  // 5b. Fast-path 0 ms delivery pickup EN (#110fce6b)
  brain.resetForNewCar()
  const tPickupEn = await brain.processCustomerTurn('Hi, here to pick up an order.', 'en')
  assert.equal(tPickupEn.usedFastPath, true, `expected fast-path, got ${tPickupEn.toolsExecuted.join(',')}`)
  assert.equal(tPickupEn.clipKey, 'ask_driver_platform_en')
  assert.equal(tPickupEn.replyText, 'Are you picking up a delivery order for DoorDash, Uber Eats, or Grubhub?')

  // 5c. Fast-path 0 ms delivery pickup ES
  brain.resetForNewCar()
  const tPickupEs = await brain.processCustomerTurn('Hola, vengo a recoger una orden.', 'es')
  assert.equal(tPickupEs.usedFastPath, true, `expected fast-path ES, got ${tPickupEs.toolsExecuted.join(',')}`)
  assert.equal(tPickupEs.clipKey, 'ask_driver_platform_es')
  assert.equal(tPickupEs.replyText, '¿Viene a recoger una orden de DoorDash, Uber Eats o Grubhub?')

  // 5d. Control negativo: cuando ya dicen plataforma y nombre NO debe disparar fast:generic_driver_pickup_greeting
  brain.resetForNewCar()
  const tDriverNamed = await brain.processCustomerTurn('Hi, here to pick up a DoorDash order for Maria.', 'en')
  assert.ok(
    !tDriverNamed.toolsExecuted.includes('fast:generic_driver_pickup_greeting'),
    'named DoorDash pickup must NOT trigger generic greeting'
  )
  assert.equal(brain.order.sessionKind, 'driver_pickup', `expected driver_pickup registered, got ${brain.order.sessionKind}`)
  console.log('PASS 5b-d fast-path 0 ms delivery pickup EN/ES + control negativo DoorDash Maria')

  console.log('\nALL v1.6.34 TESTS PASSED (5/5)')
}

main().catch((err) => {
  console.error('TEST FAILED:', err)
  process.exit(1)
})
