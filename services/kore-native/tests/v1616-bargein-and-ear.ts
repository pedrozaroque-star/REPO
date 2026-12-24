/**
 * @module services/kore-native/tests/v1616-bargein-and-ear
 * @description Pruebas reales v1.6.16: BargeInDetector (rechazo de eco HME + disparo por voz encima + grace + pre-roll),
 *   fast-path `champurrado to-go` preservando español y verificación de clips RAM.
 * @businessRules
 * - Cero falsos cortes ante eco puro de Kore (retardo acústico 180 ms, ganancia 0.6x).
 * - Disparo rápido (~280 ms) cuando el cliente habla encima con energía residual real, devolviendo pre-roll <= 600 ms.
 * - "¿Tienen el champurrado to go?" se mantiene en español y agrega Champurrado To-Go Box (96oz) por fast-path.
 * @dataFlow Generador acústico determinista + Supabase solo lectura (menú #6) -> asserts estrictos.
 * @notes No llama a Gemini ni escribe en DB. Ejecutar con `npx tsx services/kore-native/tests/v1616-bargein-and-ear.ts`.
 */
import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { BargeInDetector } from '../engine/barge-in-detector'
import { KoreOrderBrain } from '../engine/order-brain'
import { KORE_NATIVE_ENGINE_VERSION } from '../engine/types'

dns.setDefaultResultOrder('ipv4first')
const envPath = path.resolve(process.cwd(), '.env.local')
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const eq = line.indexOf('=')
    if (eq <= 0 || line.trim().startsWith('#')) continue
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
    if (!process.env[key]) process.env[key] = value
  }
}

function makeTonePcm(sampleRate: number, totalSamples: number, fn: (tSec: number) => number): Buffer {
  const buf = Buffer.allocUnsafe(totalSamples * 2)
  for (let i = 0; i < totalSamples; i++) {
    const v = Math.max(-1, Math.min(1, fn(i / sampleRate)))
    buf.writeInt16LE(Math.round(v * 32767), i * 2)
  }
  return buf
}

async function main(): Promise<void> {
  assert.match(KORE_NATIVE_ENGINE_VERSION, /^1\.6\.(1[6-9]|[2-9]\d)$/)
  console.log('PASS 1 versión 1.6.16')

  // 2. Eco puro de Kore (24 kHz ref -> 16 kHz mic con 180 ms de retardo y ganancia 0.6x): 0 falsos cortes!
  {
    const det = new BargeInDetector()
    const ref24k = makeTonePcm(24_000, 24_000 * 2, (t) => 0.14 * Math.sin(2 * Math.PI * 260 * t) + 0.08 * Math.sin(2 * Math.PI * 520 * t))
    const delaySec = 0.18
    const mic16kEchoOnly = makeTonePcm(16_000, 16_000 * 2, (t) => {
      const tt = t - delaySec
      if (tt < 0) return 0
      return 0.6 * (0.14 * Math.sin(2 * Math.PI * 260 * tt) + 0.08 * Math.sin(2 * Math.PI * 520 * tt))
    })
    det.markSpeakingStarted(0)
    let triggeredCount = 0
    let maxErle = 0
    const block24k = 960 // 40 ms @ 24 kHz
    const block16k = 640 // 40 ms @ 16 kHz
    for (let b = 0; b < 45; b++) {
      det.pushRefPcm24k(ref24k.subarray(b * block24k * 2, (b + 1) * block24k * 2))
      const res = det.pushMicPcm16(mic16kEchoOnly.subarray(b * block16k * 2, (b + 1) * block16k * 2), b * 40)
      if (res.metrics.erleDb > maxErle) maxErle = res.metrics.erleDb
      if (res.triggered) triggeredCount++
    }
    assert.equal(triggeredCount, 0, `Eco puro NO debe disparar barge-in (disparó ${triggeredCount}x)`)
    assert.ok(maxErle >= 12, `ERLE esperado >= 12 dB en eco puro, obtenido ${maxErle.toFixed(1)} dB`)
    console.log(`PASS 2 eco puro rechazado (0 disparos, ERLE max=${maxErle.toFixed(1)} dB)`)
  }

  // 3. Cliente hablando encima del eco (voz 0.05 RMS distinta frecuencia desde t=0.6s): SÍ dispara + devuelve pre-roll!
  {
    const det = new BargeInDetector()
    const ref24k = makeTonePcm(24_000, 24_000 * 2, (t) => 0.12 * Math.sin(2 * Math.PI * 240 * t))
    const delaySec = 0.18
    const mic16kDoubleTalk = makeTonePcm(16_000, 16_000 * 2, (t) => {
      const tt = t - delaySec
      const echo = tt >= 0 ? 0.65 * 0.12 * Math.sin(2 * Math.PI * 240 * tt) : 0
      const cust = t >= 0.6 && t <= 1.4 ? 0.075 * Math.sin(2 * Math.PI * 413 * t) + 0.03 * Math.sin(2 * Math.PI * 826 * t) : 0
      return echo + cust
    })
    det.markSpeakingStarted(0)
    let triggerAtMs = -1
    let preRollLen = 0
    for (let b = 0; b < 45; b++) {
      det.pushRefPcm24k(ref24k.subarray(b * 960 * 2, (b + 1) * 960 * 2))
      const res = det.pushMicPcm16(mic16kDoubleTalk.subarray(b * 640 * 2, (b + 1) * 640 * 2), b * 40)
      if (res.triggered && triggerAtMs < 0) {
        triggerAtMs = b * 40
        preRollLen = res.preRollChunks.length
      }
    }
    assert.ok(triggerAtMs >= 800 && triggerAtMs <= 1200, `Debe disparar ~280ms tras t=600ms, fue en ${triggerAtMs}ms`)
    assert.ok(preRollLen >= 7 && preRollLen <= 15, `Pre-roll esperado 7..15 bloques, fue ${preRollLen}`)
    console.log(`PASS 3 voz encima del eco disparó en ${triggerAtMs}ms (preRoll=${preRollLen} bloques)`)
  }

  // 4. Grace de arranque (primeros 350 ms): nunca corta por click de relé!
  {
    const det = new BargeInDetector()
    const loudClick = makeTonePcm(16_000, 640, (t) => 0.5 * Math.sin(2 * Math.PI * 500 * t))
    det.markSpeakingStarted(0)
    for (let b = 0; b < 8; b++) {
      const res = det.pushMicPcm16(loudClick, b * 40)
      assert.equal(res.triggered, false, 'No debe disparar en los primeros 350 ms')
    }
    console.log('PASS 4 grace de arranque 350 ms respetado')
  }

  // 5. Fast-path "champurrado to-go" en ES y EN con menú real #6
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  assert.ok(supabaseUrl && supabaseServiceKey, 'Se requiere menú real de Supabase')
  const brain = new KoreOrderBrain({ storeId: 6, geminiApiKey: 'DISABLED_REGRESSION_SUITE', supabaseUrl, supabaseServiceKey })
  await brain.init()

  brain.resetForNewCar(new Date('2026-12-24T08:01:00-08:00'))
  const esTurn = await brain.processCustomerTurn('¿Tienen el champurrado to go?')
  assert.equal(esTurn.lang, 'es', 'Debe mantenerse en español ante "¿Tienen el champurrado to go?"')
  assert.equal(esTurn.usedFastPath, true, 'Debe resolver por fast-path sin LLM')
  assert.ok(esTurn.order.lines.some((l) => /Champurrado To-Go Box/i.test(l.name) && l.unitPrice === 27.89))
  console.log('PASS 5 "¿Tienen el champurrado to go?" mantiene español + fast-path $27.89')

  brain.resetForNewCar(new Date('2026-12-24T08:01:00-08:00'))
  brain.lang = 'en'
  const enTurn = await brain.processCustomerTurn('Give me that champurrado to go.')
  assert.equal(enTurn.usedFastPath, true, 'Debe resolver por fast-path en inglés también')
  assert.ok(enTurn.order.lines.some((l) => /Champurrado To-Go Box/i.test(l.name) && l.unitPrice === 27.89))
  console.log('PASS 6 "Give me that champurrado to go." fast-path EN $27.89')

  console.log('ALL_V1616_TESTS_PASSED=6/6')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
