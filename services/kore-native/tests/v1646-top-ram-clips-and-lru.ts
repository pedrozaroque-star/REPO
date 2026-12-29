/**
 * @module services/kore-native/tests/v1646-top-ram-clips-and-lru
 * @description Verifica los 26 clips históricos top agregados a `PREWARMED_CLIPS` (`151` total),
 *   que `repeat_pull_screen_es/en` ("acercarse a la pantalla") sigan fijos en RAM a `1.00x`,
 *   que `splitReplyForTwoPartCacheStitch` aproveche los nuevos tails en RAM y que la bóveda SSD
 *   (`localVaultSSD`, tope `15,000`) actualice `mtime` en lecturas `> 1 h` (LRU real).
 *
 * @businessRules
 * - Cero ofertas proactivas de condimentos (`v1.6.43`).
 * - Cero llamadas de red ni mutaciones en Supabase; usa un directorio temporal local aislado.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  computePhoneVaultHash,
  getEffectivePlaybackRateForClip,
  KoreVoiceSynth,
  PREWARMED_CLIPS,
  splitReplyForTwoPartCacheStitch,
} from '../engine/voice-synth'

async function main(): Promise<void> {
  // PASS 1 — Total clips & pull-closer pinned at calm 1.00x
  const keys = Object.keys(PREWARMED_CLIPS)
  assert.ok(keys.length >= 151, `Expected >= 151 PREWARMED_CLIPS, got ${keys.length}`)
  assert.equal(
    PREWARMED_CLIPS.repeat_pull_screen_es,
    '¿Podría acercarse un poco más a la pantalla, por favor? No logro escucharle bien.'
  )
  assert.equal(
    PREWARMED_CLIPS.repeat_pull_screen_en,
    "Could you please pull a little closer to the screen? I'm having trouble hearing you clearly."
  )
  assert.equal(getEffectivePlaybackRateForClip(1.16, 'repeat_pull_screen_es'), 1.0)
  assert.equal(getEffectivePlaybackRateForClip(1.16, 'repeat_pull_screen_en'), 1.0)
  console.log(`PASS 1 — ${keys.length} RAM fast-clips + pull-closer ES/EN pinned at 1.00x`)

  // PASS 2 — Zero retired proactive condiment clips
  for (const [k, txt] of Object.entries(PREWARMED_CLIPS)) {
    assert.ok(
      !/ya lleva sus condimentos|it already comes with condiments|need anything extra\?/i.test(txt),
      `Retired proactive condiment phrase found in ${k}: ${txt}`
    )
  }
  console.log('PASS 2 — Zero retired proactive condiment clips in PREWARMED_CLIPS')

  // PASS 3 — Exact historical top replies present + stitchable tails work
  for (const reqKey of [
    'ask_tier_bur_asada_es',
    'ask_tier_bur_asada_en',
    'ask_tier_ques_asada_es',
    'ask_tier_mul_asada_es',
    'ask_tier_bur_pollo_es',
    'ask_tier_bur_pollo_en',
    'ask_tier_bur_cabeza_es',
    'ask_tier_mul_pollo_plural_es',
    'ask_tier_bur_chorizo_en',
    'ask_meat_super_burrito_es',
    'ask_what_else_order_es',
    'ask_which_drinks_es',
    'ask_what_else_en',
    'ask_what_extra_en',
    'repeat_item_es',
    'repeat_item_en',
    'ask_split_order_2_es',
    'ask_split_order_2_en',
    'got_it_anything_else_en',
  ]) {
    assert.ok(PREWARMED_CLIPS[reqKey], `Missing PREWARMED_CLIPS.${reqKey}`)
  }
  const st1 = splitReplyForTwoPartCacheStitch(
    'Perfecto, 2 quesadillas regulares de pollo. ¿Su burrito de pollo lo prefiere Regular o Super?'
  )
  assert.ok(st1, 'Expected 2-part stitch match for real 12/29 cold miss')
  assert.equal(st1.tailKey, 'ask_tier_bur_pollo_es')
  const st2 = splitReplyForTwoPartCacheStitch(
    'Got it, 1 taco. Would you like your asada burrito Regular or Super?'
  )
  assert.ok(st2)
  assert.equal(st2.tailKey, 'ask_tier_bur_asada_en')
  console.log('PASS 3 — Top historical ES/EN clips present & 2-part RAM stitch splits real 12/29 cold misses')

  // PASS 4 — Real SSD vault LRU mtime touch (updates >1h old mtime; skips <1h old)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kore-lru-test-'))
  try {
    const vaultEs = path.join(tmpDir, 'vault', 'es')
    fs.mkdirSync(vaultEs, { recursive: true })
    const phrase = 'Hola prueba lru boveda local.'
    const hash = computePhoneVaultHash(phrase, 'es', 'Kore')
    const clipPath = path.join(vaultEs, `${hash}.pcm24k`)
    fs.writeFileSync(clipPath, Buffer.alloc(12_000, 1))
    const twoDaysAgo = new Date(Date.now() - 48 * 3_600_000)
    fs.utimesSync(clipPath, twoDaysAgo, twoDaysAgo)

    const synth = new KoreVoiceSynth({
      apiKey: 'dummy',
      cacheDir: tmpDir,
      onAudioChunk: () => {},
      onUtteranceEnd: () => {},
    })
    const priv = synth as unknown as {
      vaultDiskIndex: Set<string>
      lookupDynamicOrVaultClip: (text: string, lang: 'es' | 'en') => { pcm: Buffer; source: string } | null
    }
    priv.vaultDiskIndex.add(`es/${hash}`)
    const hit1 = priv.lookupDynamicOrVaultClip(phrase, 'es')
    assert.ok(hit1 && hit1.source === 'ssd_vault')
    const mtimeAfter = fs.statSync(clipPath).mtimeMs
    assert.ok(Date.now() - mtimeAfter < 10_000, `Expected mtime updated to now, delta=${Date.now() - mtimeAfter}ms`)

    // Verify throttle: if mtime is only 5 min old, do NOT rewrite
    const fiveMinAgo = new Date(Date.now() - 5 * 60_000)
    fs.utimesSync(clipPath, fiveMinAgo, fiveMinAgo)
    ;(synth as unknown as { touchVaultClipMtime: (p: string) => void }).touchVaultClipMtime(clipPath)
    const mtimeThrottled = fs.statSync(clipPath).mtimeMs
    assert.ok(Math.abs(mtimeThrottled - fiveMinAgo.getTime()) < 2_000, 'Should throttle mtime updates < 1h')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
  console.log('PASS 4 — SSD vault true LRU mtime touch (updates >1h, throttles <1h)')

  console.log('\nALL v1646 TOP RAM CLIPS & SSD LRU CHECKS PASSED (4/4)!')
}

main().catch((e) => {
  console.error('FAIL:', e)
  process.exit(1)
})
