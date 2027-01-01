/**
 * @module services/kore-native/engine/voice-synth
 * @description Motor de voz híbrido 100% verbatim `Kore` v1.5.1 (una instancia aislada por carril) con **Bóveda Local NVMe + *Sync* Bidireccional Silencioso**:
 *   1. **Clips instantáneos en RAM (`0–1 ms`)**: saludo bilingüe oficial, `50` preguntas/acuses pre-calentados (`kore38b_*.pcm24k`)
 *      y hasta **`1,000` clips calientes en RAM** (`~120 MB`).
 *   2. **Bóveda Local en SSD NVMe (`< 2 ms`, cero nube durante autos)**: hasta **`15,000` clips permanentes** con **LRU real (`mtime` actualizado en lecturas >1 h)** en
 *      `cache/clips/vault/{es,en}/<md5>.pcm24k` con el **mismo *hash* MD5 canónico (`phone_kore38_v6:Kore:...`)** que Supabase Storage
 *      (`order-ready-tts/phone_v6/Kore/`).
 *   3. ***Background Vault Sync* Bidireccional (solo cuando NO hay auto activo)**: descarga secuencialmente (`1` archivo a la vez)
 *      los `1,679+` audios pregrabados existentes y cualquier audio nuevo creado en la nube u otras sucursales, y sube en segundo
 *      plano cada frase nueva que invente esta Mini PC (tras validar compuerta femenina YIN `F0 >= 148 Hz`).
 *   4. **Streaming TTS dedicado 100% verbatim (`~650–850 ms` TTFA)** solo para frases 100% nuevas vía HTTPS SSE
 *      sobre **`gemini-3.8-flash-tts`** (respaldo **`gemini-3.8-flash-lite-tts`**).
 *
 * @businessRules
 * - **PROHIBIDO usar modelos conversacionales (`gemini-4-live`) como TTS**: los modelos conversacionales responden al
 *   texto del cerebro en vez de leerlo palabra por palabra (incidente real 2026-12-21 4:13 PM PT en `#6 LA Central`,
 *   donde `gemini-4-live` repitió `"Por favor, adelante con su orden."` 4 veces en lugar de confirmar los 3 tacos).
 *   `gemini-3.8-flash-tts` es un modelo TTS dedicado que pronuncia **100% verbatim** el texto exacto del cerebro.
 * - **Aislamiento Dual-Lane y cancelación `<15 ms`**: cada carril posee su propia instancia y `AbortController` activo;
 *   al pulsar `A1 Talk` (`CTS=true`), `takeover` o `set_shadow`, `cancelCurrent()` aborta el socket SSE de inmediato y
 *   bloquea cualquier chunk tardío mediante `activeCancelToken`.
 * - **Aislamiento de caché `kore38_*.pcm24k`**: el prefijo `kore38_` ignora automáticamente cualquier `.pcm24k` previo
 *   generado por `gemini-4-live` en el Mini PC y solo persiste atómicamente (`.tmp -> rename`) clips `STOP`-completos
 *   de `gemini-3.8-flash-tts` que pasan la compuerta femenina YIN (`medianHz >= 148 Hz`, `p25Hz >= 120 Hz`).
 * - **Presupuesto total acotado (`<= 14 s < 18 s` watchdog)**: TTFA watchdog `4.5 s` + idle entre chunks `3.2 s` +
 *   techo global `14 s`; solo hace failover si `emittedAudio === false` (jamás mezcla dos voces en la misma frase).
 *
 * @dataFlow
 * - `KoreOrderBrain` (`replyText` / `clipKey` / `lang`) -> `KoreVoiceSynth.speak()`
 *   -> chunks PCM16 24 kHz mono -> `AudioIoClient.sendPcmOut(lane, chunk)` -> WASAPI Behringer UFO202 -> `TEG-DT-RelayBridge`.
 *
 * @notes
 * - **v1.7.0 (`Contract AB-1`, `§A.2`, `§A.4`)**:
 *   1. `SpeakOptions.onBeforeFirstAudioChunk` + `SpeakResult.abortedPrePlayback`: hook síncrono invocado justo antes
 *      de entregar el byte #1 a `onAudioChunk` en los 3 niveles (RAM, NVMe/3-part stitch y Cloud SSE post-YIN); si
 *      retorna `false`, aborta con `0` bytes emitidos y sin llamar `onUtteranceEnd` (ventana sorda Pre-TTFA = `0 ms`).
 *   2. `PRE_VERIFY_FLASH_BYTES` reducido a `9,600` (`200 ms`) y `MAX_PRE_VERIFY_BYTES` a `24,000` (`500 ms`)
 *      manteniendo intacta la compuerta femenina YIN.
 *   3. `SSE_EOF_SILENCE_TRIM_RMS = 0.0016` + preservación de hasta `40 ms` (`960` muestras = `1,920 B`) en `flushEof()`
 *      para nunca amputar consonantes finales `/s/`, `/t/`, `/f/`.
 *   4. Ensamblador composicional de 3 partes `[Opener] + [Core Clause] + [Tail Question]` con
 *      `splicePcm24kZeroCrossingCosine` (ajuste a cruce por cero `±3 ms`, fade cosenoidal `8 ms` y micro-pausas
 *      `55 ms` / `95 ms`), caché automática de cláusulas centrales y propagación de `effectiveRate`.
 * - **v1.7.5 (Fix #10 — Pre-apertura VOX HME J7)**: `HME_J7_VOX_WAKE_PRIMER_PCM24K` (`36 ms` `285 Hz` Hann `±115` PCM16
 *   `≈ -49.1 dBFS` + `12 ms` guarda cero) emitido una sola vez tras aprobar `onBeforeFirstAudioChunk` en `emitBufferedPcm`
 *   y `rawEmitChunk` (sin contaminar `.pcm24k` en bóveda), eliminando el micro-recorte inicial de `~30 ms` en consonantes.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import type { KoreLaneNum, KoreLang } from './types'

/**
 * v1.7.5 (Fix #10): Primer sub-audible de pre-apertura VOX para HME Base Station J7 (`48 ms` @ 24 kHz = `2,304 B`):
 * - `36 ms` (`864` muestras) de tono cálido `285 Hz` con ventana de Hann (`±115` PCM16 pico ≈ `-49.1 dBFS`,
 *   por encima del umbral VOX de HME J7 `~ -52 dBFS` pero inaudible bajo el ruido exterior del carril)
 * - seguido de `12 ms` (`288` muestras) de guarda suave a cero antes de la primera consonante de Kora,
 *   eliminando el micro-recorte inicial de ~25-35 ms (`"'ot it"`, `"'Ny dessert"`, `"'Notado"`).
 */
const HME_J7_VOX_WAKE_PRIMER_PCM24K: Buffer = (() => {
  const activeSamples = 864 // 36 ms @ 24 kHz
  const guardSamples = 288  // 12 ms @ 24 kHz
  const totalSamples = activeSamples + guardSamples
  const buf = Buffer.alloc(totalSamples * 2)
  const peakAmp = 115
  const freqHz = 285
  for (let i = 0; i < activeSamples; i++) {
    const hann = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (activeSamples - 1)))
    const val = Math.round(peakAmp * hann * Math.sin((2 * Math.PI * freqHz * i) / 24_000))
    buf.writeInt16LE(val, i * 2)
  }
  return buf
})()

export const PREWARMED_CLIPS: Record<string, string> = {
  greeting_v2: 'Bienvenido a Tacos Gavilan. What can I get started for you?',
  ask_tier_es: '¿Lo prefiere Regular o Super?',
  ask_tier_f_es: '¿La prefiere Regular o Super?',
  ask_tier_en: 'Would you like that Regular or Super?',
  ask_meat_es: 'Claro, ¿de qué carne le gustaría?',
  ask_meat_en: 'Sure, which meat would you like?',
  ask_size_es: '¿La prefiere mediana o grande?',
  ask_size_m_es: '¿Lo prefiere mediano o grande?',
  ask_size_plural_f_es: '¿Las prefiere medianas o grandes?',
  ask_size_plural_m_es: '¿Los prefiere medianos o grandes?',
  ask_size_en: 'Medium or Large?',
  ask_size_plural_en: 'Medium or large for those?',
  ask_tortilla_es: '¿Con tortillas de maíz o de harina?',
  ask_tortilla_en: 'Corn or flour tortillas?',
  ask_placement_es: '¿En su platillo o aparte?',
  ask_placement_en: 'In your dish or on the side?',
  ask_salsa_es: '¿Salsa verde o salsa roja?',
  ask_salsa_en: 'Green or red salsa?',
  ask_meat_and_tier_es: 'Claro, ¿de qué carne le gustaría, y Regular o Super?',
  ask_meat_and_tier_en: 'Sure, which meat would you like, and Regular or Super?',
  silence_nudge_es: 'Tómese su tiempo, cuando guste aquí le escucho.',
  silence_nudge_en: "Take your time, I'm right here whenever you're ready.",
  silence_nudge_final_es: '¿Todavía está ahí? Cuando esté listo, dígame su orden por favor.',
  silence_nudge_final_en: "Are you still there? Whenever you're ready, just go ahead with your order.",
  cart_idle_nudge_es: '¿Le gustaría agregar algo más o sería todo?',
  cart_idle_nudge_en: 'Would you like to add anything else, or is that everything?',
  handoff_es: 'Permítame un segundito, enseguida le atiende mi compañera.',
  handoff_en: 'One quick second, a team member will be right with you.',
  repeat_es: 'Disculpe, no le escuché bien por el ruido, ¿me lo repite por favor?',
  repeat_en: 'Sorry, I missed that with the outside noise, could you repeat that please?',
  // v1.5.0 — Top 30 frases reales más frecuentes en #6 LA Central (1 ms RAM, cero espera TTS)
  hello_es: '¡Hola! Sí le escucho, ¿qué le gustaría ordenar?',
  hello_en: 'Hi! I can hear you, what can I get for you?',
  listen_es: 'Sí, dígame, aquí le escucho.',
  listen_en: "Go ahead, I'm listening.",
  no_drink_more_es: 'Muy bien, ¿algo más para su orden?',
  no_drink_more_en: 'No problem, anything else for your order?',
  ask_upsell_both_es: '¿Alguna bebida o postre para acompañar su orden?',
  ask_upsell_both_en: 'Any drink or dessert with your order?',
  ask_upsell_drink_es: '¿Alguna bebida para acompañar su orden?',
  ask_upsell_drink_en: 'Any drink with your order?',
  ask_upsell_dessert_es: '¿Algún postre para acompañar su orden?',
  ask_upsell_dessert_en: 'Any dessert with your order?',
  ask_which_both_es: 'Claro, ¿qué bebida o postre le gustaría? De postre tenemos flan o cheesecake.',
  ask_which_both_en: 'Sure, what drink or dessert would you like? We have flan or cheesecake.',
  ask_which_dessert_es: 'Claro, tenemos flan o cheesecake. ¿Cuál le gustaría?',
  ask_which_dessert_en: 'Sure, we have flan or cheesecake. Which would you like?',
  ask_short_both_es: '¿Alguna bebida o postre?',
  ask_short_both_en: 'Any drink or dessert?',
  ask_short_drink_es: '¿Alguna bebida?',
  ask_short_drink_en: 'Any drink?',
  ask_short_dessert_es: '¿Algún postre?',
  ask_short_dessert_en: 'Any dessert?',
  ask_which_extra_es: 'Claro, ¿qué extra le gustaría?',
  ask_which_extra_en: 'Sure, what extra would you like?',
  ask_tier_plural_en: 'Would you like those Regular or Super?',
  ask_tier_plural_es: '¿Los prefiere Regular o Super?',
  ask_tier_plural_f_es: '¿Las prefiere Regular o Super?',
  fast_sendoff_es: '¡Perfecto, muchas gracias, pase a la ventanilla por favor!',
  fast_sendoff_en: 'All set, thank you so much, please pull forward to the window!',
  ask_coffee_cond_es: '¿Cuántas cremas y sobres de azúcar va a querer?',
  ask_coffee_cond_en: 'How many creamers and sugars would you like?',
  ask_driver_es: 'Claro, ¿cuál es el nombre del cliente o el código de la orden en su aplicación?',
  ask_driver_en: 'Sure! What is the customer name or order code on your delivery app?',
  empty_order_es: 'Disculpe, aún no tengo platillos anotados — ¿qué le gustaría ordenar?',
  empty_order_en: "Sorry, I don't have any items on your order yet — what would you like to order?",
  ask_breakfast_burrito_es: '¿De qué le gustaría su burrito de desayuno: chorizo, jamón, asada, salchicha, a la mexicana o huevo con queso?',
  ask_breakfast_burrito_en: 'Which breakfast burrito would you like: chorizo, ham, asada, sausage, a la mexicana, or egg and cheese?',
  ack_1_champ_es: 'Muy bien, 1 champurrado. ¿Algo más?',
  ack_2_champ_es: 'Muy bien, 2 champurrados. ¿Algo más?',
  ack_3_champ_es: 'Muy bien, 3 champurrados. ¿Algo más?',
  ack_1_bur_asada_es: 'Muy bien, 1 burrito regular de asada. ¿Algo más?',
  ack_1_sbur_asada_es: 'Muy bien, 1 super burrito de asada. ¿Algo más?',
  ack_1_torta_asada_es: 'Muy bien, una torta de asada. ¿Algo más?',
  ack_2_taco_asada_drink_es: 'Muy bien, 2 tacos de asada. ¿Algo de tomar?',
  ack_2_taco_asada_more_es: 'Muy bien, 2 tacos de asada. ¿Algo más?',
  ack_3_taco_asada_drink_es: 'Muy bien, 3 tacos de asada. ¿Algo de tomar?',
  ack_4_taco_asada_drink_es: 'Muy bien, 4 tacos de asada. ¿Algo de tomar?',
  ack_1_horch_med_es: 'Muy bien, una Horchata mediana. ¿Algo más?',
  ack_1_horch_lg_es: 'Muy bien, una Horchata grande. ¿Algo más?',
  ack_1_bur_asada_en: 'Got it, 1 regular asada burrito. Anything else?',
  ack_1_sbur_asada_en: 'Got it, 1 super asada burrito. Anything else?',
  ack_1_torta_asada_en: 'Got it, 1 asada torta. Anything else?',
  // v1.6.11 — Top frases reales de #6 LA Central alineadas a ackForLines + formatKoreSpokenOrderReadback (1 ms RAM)
  ack_2_taco_asada_more_en: 'Got it, 2 asada tacos. Anything else?',
  ack_3_taco_asada_more_es: 'Muy bien, 3 tacos de asada. ¿Algo más?',
  ack_3_taco_asada_more_en: 'Got it, 3 asada tacos. Anything else?',
  ack_4_taco_asada_more_es: 'Muy bien, 4 tacos de asada. ¿Algo más?',
  ack_4_taco_asada_more_en: 'Got it, 4 asada tacos. Anything else?',
  ack_5_taco_asada_more_es: 'Muy bien, 5 tacos de asada. ¿Algo más?',
  ack_5_taco_asada_more_en: 'Got it, 5 asada tacos. Anything else?',
  ack_2_taco_pastor_more_es: 'Muy bien, 2 tacos al pastor. ¿Algo más?',
  ack_2_taco_pollo_more_es: 'Muy bien, 2 tacos de pollo. ¿Algo más?',
  ack_1_mul_asada_es: 'Muy bien, una mulita regular de asada. ¿Algo más?',
  ack_1_mul_asada_en: 'Got it, 1 regular asada mulita. Anything else?',
  ack_1_ques_asada_es: 'Muy bien, una quesadilla regular de asada. ¿Algo más?',
  ack_1_ques_asada_en: 'Got it, 1 regular asada quesadilla. Anything else?',
  ack_1_torta_pollo_es: 'Muy bien, una torta de pollo. ¿Algo más?',
  ack_1_nachos_asada_es: 'Muy bien, 1 super nachos de asada. ¿Algo más?',
  ack_1_nachos_asada_en: 'Got it, 1 asada super nachos. Anything else?',
  // v1.6.13 — Paridad EN (iguala acuses top ES en 1 ms RAM)
  ack_1_champ_en: 'Got it, 1 champurrado. Anything else?',
  ack_2_champ_en: 'Got it, 2 champurrados. Anything else?',
  ack_1_horch_med_en: 'Got it, 1 medium Horchata. Anything else?',
  ack_1_horch_lg_en: 'Got it, 1 large Horchata. Anything else?',
  ack_2_taco_pastor_more_en: 'Got it, 2 al pastor tacos. Anything else?',
  ack_2_taco_pollo_more_en: 'Got it, 2 chicken tacos. Anything else?',
  ack_1_torta_pollo_en: 'Got it, 1 chicken torta. Anything else?',
  // v1.6.16 — Disculpa de barge-in + caja de champurrado para llevar (alta demanda 8-9 AM)
  barge_in_sorry_es: 'Disculpe, ¿me dijo algo?',
  barge_in_sorry_en: 'Sorry, did you say something?',
  ack_1_champ_box_es: 'Muy bien, una caja de champurrado para llevar con seis vasos. ¿Algo más?',
  ack_1_champ_box_en: 'Got it, one champurrado to-go box with six cups. Anything else?',
  // v1.6.25/v1.6.26 (Punto B): micro-acuse 0 ms RAM cancelable si LLM > 1,600 ms
  micro_ack_es: 'Un segundito.',
  micro_ack_en: 'One quick sec.',
  // v1.6.34 — Colas cortas completas (12/12 en RAM para 2-Part TTS Stitch < 5 ms) + saludo delivery pickup 0 ms
  tail_more_es: '¿Algo más?',
  tail_what_else_es: '¿Qué más le pongo?',
  tail_more_order_es: '¿Algo más para su orden?',
  tail_more_en: 'Anything else?',
  tail_what_else_en: 'What else?',
  tail_more_order_en: 'Anything else for you?',
  ask_driver_platform_es: '¿Viene a recoger una orden de DoorDash, Uber Eats o Grubhub?',
  ask_driver_platform_en: 'Are you picking up a delivery order for DoorDash, Uber Eats, or Grubhub?',
  // v1.6.35 — Avisos bilingües de paciencia (síntesis ES + pausa 260ms + EN calma a 1.00x sin acelerar a 1.16x)
  silence_nudge_bilingual: 'Tómese su tiempo. Take your time, whenever you are ready.',
  silence_nudge_bilingual_final: '¿Todavía está ahí? Are you still there? Go ahead when ready.',
  // v1.6.36 — Invitación educada a acercarse a la pantalla cuando Kora no escucha bien (1.00x claro en RAM)
  repeat_pull_screen_es: '¿Podría acercarse un poco más a la pantalla, por favor? No logro escucharle bien.',
  repeat_pull_screen_en: "Could you please pull a little closer to the screen? I'm having trouble hearing you clearly.",
  // v1.6.38 — Confirmación suave 1-shot cuando el cierre suena ininteligible (<240 ms) en vez de 12 s de silencio (#1542)
  ask_complete_today_es: '¿Sería todo por hoy?',
  ask_complete_today_en: 'Will that complete your order?',
  // v1.6.47 — Top 26 respuestas reales más frecuentes de #6 LA Central (auditoría 2026-12-23..29 live, cero condimentos proactivos)
  ask_tier_bur_asada_es: '¿Su burrito de asada lo prefiere Regular o Super?',
  ask_tier_bur_asada_plural_es: '¿Sus burritos de asada los prefiere Regular o Super?',
  ask_tier_ques_asada_es: '¿Su quesadilla de asada la prefiere Regular o Super?',
  ask_tier_mul_asada_es: '¿Su mulita de asada la prefiere Regular o Super?',
  ask_tier_bur_pollo_es: '¿Su burrito de pollo lo prefiere Regular o Super?',
  ask_tier_bur_cabeza_es: '¿Su burrito de cabeza lo prefiere Regular o Super?',
  ask_tier_mul_pollo_plural_es: '¿Sus mulitas de pollo las prefiere Regular o Super?',
  ask_meat_super_burrito_es: '¿De qué carne le gustaría su super burrito?',
  ask_meat_two_tacos_es: '¿De qué carne le gustaría sus dos tacos?',
  ask_what_else_order_es: '¿Qué más le gustaría ordenar?',
  ask_which_drinks_es: '¿Qué bebidas le gustaría?',
  repeat_item_es: 'Disculpe, ¿me repite su platillo por favor?',
  ask_split_order_2_es: 'Claro, ¿qué le gustaría para la segunda orden?',
  ask_clarify_meat_dish_es: '¿Me podría aclarar exactamente de qué carne o qué platillo le gustaría?',
  ask_dish_asada_es: '¿Qué platillo le gustaría de asada: tacos, sope, burrito o quesadilla?',
  ask_tier_bur_asada_en: 'Would you like your asada burrito Regular or Super?',
  ask_tier_bur_pollo_en: 'Would you like your chicken burrito Regular or Super?',
  ask_tier_ques_asada_en: 'Would you like your asada quesadilla Regular or Super?',
  ask_tier_mul_asada_en: 'Would you like your asada mulita Regular or Super?',
  ask_tier_bur_chorizo_en: 'Would you like your chorizo burrito Regular or Super?',
  ask_what_else_en: 'What else would you like?',
  ask_what_extra_en: 'What extra would you like?',
  repeat_item_en: 'Sorry, could you repeat that item please?',
  repeat_tier_plural_en: 'Sorry, did you want those Regular or Super?',
  ask_split_order_2_en: 'Sure! What would you like for your second order?',
  got_it_anything_else_en: 'Got it. Anything else?',
  // v1.7.0 — Slot-1 Compositional Openers & Drink Tail (3-Part Zero-Crossing Slot Stitcher < 5 ms TTFA)
  opener_muy_bien_es: 'Muy bien,',
  opener_perfecto_es: 'Perfecto,',
  opener_claro_es: 'Claro,',
  opener_con_gusto_es: 'Con gusto,',
  opener_anotado_es: 'Anotado,',
  opener_got_it_en: 'Got it,',
  opener_perfect_en: 'Perfect,',
  opener_sounds_good_en: 'Sounds good,',
  opener_sure_thing_en: 'Sure thing,',
  tail_drink_es: '¿Algo de tomar?',
}

const PREWARMED_CLIP_LANG: Record<string, KoreLang> = {
  greeting_v2: 'es',
  ask_tier_es: 'es',
  ask_tier_f_es: 'es',
  ask_tier_en: 'en',
  ask_meat_es: 'es',
  ask_meat_en: 'en',
  ask_size_es: 'es',
  ask_size_m_es: 'es',
  ask_size_plural_f_es: 'es',
  ask_size_plural_m_es: 'es',
  ask_size_en: 'en',
  ask_size_plural_en: 'en',
  ask_tortilla_es: 'es',
  ask_tortilla_en: 'en',
  ask_placement_es: 'es',
  ask_placement_en: 'en',
  ask_salsa_es: 'es',
  ask_salsa_en: 'en',
  ask_meat_and_tier_es: 'es',
  ask_meat_and_tier_en: 'en',
  silence_nudge_es: 'es',
  silence_nudge_en: 'en',
  silence_nudge_final_es: 'es',
  silence_nudge_final_en: 'en',
  cart_idle_nudge_es: 'es',
  cart_idle_nudge_en: 'en',
  handoff_es: 'es',
  handoff_en: 'en',
  repeat_es: 'es',
  repeat_en: 'en',
  hello_es: 'es',
  hello_en: 'en',
  listen_es: 'es',
  listen_en: 'en',
  no_drink_more_es: 'es',
  no_drink_more_en: 'en',
  ask_upsell_both_es: 'es',
  ask_upsell_both_en: 'en',
  ask_upsell_drink_es: 'es',
  ask_upsell_drink_en: 'en',
  ask_upsell_dessert_es: 'es',
  ask_upsell_dessert_en: 'en',
  ask_which_both_es: 'es',
  ask_which_both_en: 'en',
  ask_which_dessert_es: 'es',
  ask_which_dessert_en: 'en',
  ask_short_both_es: 'es',
  ask_short_both_en: 'en',
  ask_short_drink_es: 'es',
  ask_short_drink_en: 'en',
  ask_short_dessert_es: 'es',
  ask_short_dessert_en: 'en',
  ask_which_extra_es: 'es',
  ask_which_extra_en: 'en',
  ask_tier_plural_en: 'en',
  ask_tier_plural_es: 'es',
  ask_tier_plural_f_es: 'es',
  fast_sendoff_es: 'es',
  fast_sendoff_en: 'en',
  ask_coffee_cond_es: 'es',
  ask_coffee_cond_en: 'en',
  ask_driver_es: 'es',
  ask_driver_en: 'en',
  empty_order_es: 'es',
  empty_order_en: 'en',
  ask_breakfast_burrito_es: 'es',
  ask_breakfast_burrito_en: 'en',
  ack_1_champ_es: 'es',
  ack_2_champ_es: 'es',
  ack_3_champ_es: 'es',
  ack_1_bur_asada_es: 'es',
  ack_1_sbur_asada_es: 'es',
  ack_1_torta_asada_es: 'es',
  ack_2_taco_asada_drink_es: 'es',
  ack_2_taco_asada_more_es: 'es',
  ack_3_taco_asada_drink_es: 'es',
  ack_4_taco_asada_drink_es: 'es',
  ack_1_horch_med_es: 'es',
  ack_1_horch_lg_es: 'es',
  ack_1_bur_asada_en: 'en',
  ack_1_sbur_asada_en: 'en',
  ack_1_torta_asada_en: 'en',
  ack_2_taco_asada_more_en: 'en',
  ack_3_taco_asada_more_es: 'es',
  ack_3_taco_asada_more_en: 'en',
  ack_4_taco_asada_more_es: 'es',
  ack_4_taco_asada_more_en: 'en',
  ack_5_taco_asada_more_es: 'es',
  ack_5_taco_asada_more_en: 'en',
  ack_2_taco_pastor_more_es: 'es',
  ack_2_taco_pollo_more_es: 'es',
  ack_1_mul_asada_es: 'es',
  ack_1_mul_asada_en: 'en',
  ack_1_ques_asada_es: 'es',
  ack_1_ques_asada_en: 'en',
  ack_1_torta_pollo_es: 'es',
  ack_1_nachos_asada_es: 'es',
  ack_1_nachos_asada_en: 'en',
  ack_1_champ_en: 'en',
  ack_2_champ_en: 'en',
  ack_1_horch_med_en: 'en',
  ack_1_horch_lg_en: 'en',
  ack_2_taco_pastor_more_en: 'en',
  ack_2_taco_pollo_more_en: 'en',
  ack_1_torta_pollo_en: 'en',
  barge_in_sorry_es: 'es',
  barge_in_sorry_en: 'en',
  ack_1_champ_box_es: 'es',
  ack_1_champ_box_en: 'en',
  micro_ack_es: 'es',
  micro_ack_en: 'en',
  tail_more_es: 'es',
  tail_what_else_es: 'es',
  tail_more_order_es: 'es',
  tail_more_en: 'en',
  tail_what_else_en: 'en',
  tail_more_order_en: 'en',
  ask_driver_platform_es: 'es',
  ask_driver_platform_en: 'en',
  silence_nudge_bilingual: 'es',
  silence_nudge_bilingual_final: 'es',
  repeat_pull_screen_es: 'es',
  repeat_pull_screen_en: 'en',
  ask_complete_today_es: 'es',
  ask_complete_today_en: 'en',
  ask_tier_bur_asada_es: 'es',
  ask_tier_bur_asada_plural_es: 'es',
  ask_tier_ques_asada_es: 'es',
  ask_tier_mul_asada_es: 'es',
  ask_tier_bur_pollo_es: 'es',
  ask_tier_bur_cabeza_es: 'es',
  ask_tier_mul_pollo_plural_es: 'es',
  ask_meat_super_burrito_es: 'es',
  ask_meat_two_tacos_es: 'es',
  ask_what_else_order_es: 'es',
  ask_which_drinks_es: 'es',
  repeat_item_es: 'es',
  ask_split_order_2_es: 'es',
  ask_clarify_meat_dish_es: 'es',
  ask_dish_asada_es: 'es',
  ask_tier_bur_asada_en: 'en',
  ask_tier_bur_pollo_en: 'en',
  ask_tier_ques_asada_en: 'en',
  ask_tier_mul_asada_en: 'en',
  ask_tier_bur_chorizo_en: 'en',
  ask_what_else_en: 'en',
  ask_what_extra_en: 'en',
  repeat_item_en: 'en',
  repeat_tier_plural_en: 'en',
  ask_split_order_2_en: 'en',
  got_it_anything_else_en: 'en',
  opener_muy_bien_es: 'es',
  opener_perfecto_es: 'es',
  opener_claro_es: 'es',
  opener_con_gusto_es: 'es',
  opener_anotado_es: 'es',
  opener_got_it_en: 'en',
  opener_perfect_en: 'en',
  opener_sounds_good_en: 'en',
  opener_sure_thing_en: 'en',
  tail_drink_es: 'es',
}

const PREWARMED_KEY_BY_LOWER_TEXT = new Map<string, string>(
  Object.entries(PREWARMED_CLIPS).map(([k, txt]) => [txt.replace(/\s+/g, ' ').trim().toLowerCase(), k])
)

// v1.6.34: Conjunto curado de preguntas de cierre/seguimiento independientes para ensamblado local 2-part (ram_stitch).
const STITCHABLE_TAIL_CLIP_KEYS = [
  'tail_more_es',
  'tail_what_else_es',
  'tail_more_order_es',
  'tail_more_en',
  'tail_what_else_en',
  'tail_more_order_en',
  'ask_short_both_es',
  'ask_short_both_en',
  'ask_short_drink_es',
  'ask_short_drink_en',
  'ask_short_dessert_es',
  'ask_short_dessert_en',
  'ask_upsell_both_es',
  'ask_upsell_both_en',
  'ask_upsell_drink_es',
  'ask_upsell_drink_en',
  'ask_upsell_dessert_es',
  'ask_upsell_dessert_en',
  'ask_tier_es',
  'ask_tier_f_es',
  'ask_tier_en',
  'ask_tier_plural_es',
  'ask_tier_plural_f_es',
  'ask_tier_plural_en',
  'ask_size_es',
  'ask_size_m_es',
  'ask_size_plural_f_es',
  'ask_size_plural_m_es',
  'ask_size_en',
  'ask_size_plural_en',
  'ask_tortilla_es',
  'ask_tortilla_en',
  'ask_salsa_es',
  'ask_salsa_en',
  'ask_placement_es',
  'ask_placement_en',
  'ask_meat_es',
  'ask_meat_en',
  'ask_meat_and_tier_es',
  'ask_meat_and_tier_en',
  'ask_coffee_cond_es',
  'ask_coffee_cond_en',
  'ask_driver_es',
  'ask_driver_en',
  'ask_what_else_order_es',
  'ask_what_else_en',
  'ask_which_drinks_es',
  'ask_what_extra_en',
  'ask_tier_bur_asada_es',
  'ask_tier_bur_asada_plural_es',
  'ask_tier_ques_asada_es',
  'ask_tier_mul_asada_es',
  'ask_tier_bur_pollo_es',
  'ask_tier_bur_cabeza_es',
  'ask_tier_mul_pollo_plural_es',
  'ask_tier_bur_asada_en',
  'ask_tier_bur_pollo_en',
  'ask_tier_ques_asada_en',
  'ask_tier_mul_asada_en',
  'ask_tier_bur_chorizo_en',
  'ask_meat_super_burrito_es',
  'ask_meat_two_tacos_es',
  'tail_drink_es',
  'ask_complete_today_es',
  'ask_complete_today_en',
  'cart_idle_nudge_es',
  'cart_idle_nudge_en',
] as const

const STITCH_TAIL_ENTRIES = STITCHABLE_TAIL_CLIP_KEYS
  .map((key) => {
    const text = PREWARMED_CLIPS[key]
    return { key, text, lower: text.toLowerCase() }
  })
  .sort((a, b) => b.text.length - a.text.length)

/** Micro-pausas naturales de ensamblado composicional v1.7.0 (§A.4): 55 ms tras Opener, 95 ms antes de Tail Question. */
export const STITCH_OPENER_GAP_MS = 55
export const STITCH_TAIL_GAP_MS = 95

interface StitchOpenerSpec {
  key: string
  text: string
  lang: KoreLang
  re: RegExp
}

const STITCH_OPENER_SPECS: readonly StitchOpenerSpec[] = [
  { key: 'opener_muy_bien_es', text: 'Muy bien,', lang: 'es', re: /^¡?muy\s+bien[,!.]\s+/i },
  { key: 'opener_perfecto_es', text: 'Perfecto,', lang: 'es', re: /^¡?perfecto[,!.]\s+/i },
  { key: 'opener_con_gusto_es', text: 'Con gusto,', lang: 'es', re: /^¡?con\s+gusto[,!.]\s+/i },
  { key: 'opener_anotado_es', text: 'Anotado,', lang: 'es', re: /^¡?anotado[,!.]\s+/i },
  { key: 'opener_claro_es', text: 'Claro,', lang: 'es', re: /^¡?claro[,!.]\s+/i },
  { key: 'opener_sounds_good_en', text: 'Sounds good,', lang: 'en', re: /^sounds\s+good[,!.]\s+/i },
  { key: 'opener_sure_thing_en', text: 'Sure thing,', lang: 'en', re: /^sure\s+thing[,!.]\s+/i },
  { key: 'opener_got_it_en', text: 'Got it,', lang: 'en', re: /^got\s+it[,!.]\s+/i },
  { key: 'opener_perfect_en', text: 'Perfect,', lang: 'en', re: /^perfect[,!.]\s+/i },
]

export interface TwoPartStitchSplit {
  head: string
  tail: string
  tailKey: string
}

export interface ThreePartStitchSplit {
  openerKey: string | null
  openerText: string | null
  core: string
  coreBare: string
  head: string
  tail: string | null
  tailKey: string | null
  lang?: KoreLang
}

/**
 * v1.6.34: Divide confirmaciones de 2 oraciones ("<acuse>. <pregunta de cierre pre-calentada>")
 * manteniendo compatibilidad 100% hacia atrás con callers existentes.
 */
export function splitReplyForTwoPartCacheStitch(cleanText: string): TwoPartStitchSplit | null {
  const text = String(cleanText || '').replace(/\s+/g, ' ').trim()
  if (!text || text.length < 10) return null
  const lower = text.toLowerCase()
  for (const entry of STITCH_TAIL_ENTRIES) {
    if (!lower.endsWith(entry.lower)) continue
    const headRaw = text.slice(0, text.length - entry.text.length)
    if (!/[.!]\s+$/.test(headRaw)) continue
    const head = headRaw.trim()
    if (head.length < 4 || head.length > 180) continue
    if (/(?:\d|\b(?:sr|sra|dr|oz|lb))\.$/i.test(head)) continue
    return { head, tail: entry.text, tailKey: entry.key }
  }
  return null
}

/**
 * v1.7.0 (§A.4): Descompone una confirmación en hasta 3 slots composicionales:
 * `[Slot 1: Opener ("Muy bien," / "Got it,")] + [Slot 2: Core Item Clause ("3 tacos de buche.")] + [Slot 3: Tail ("¿Algo más?")]`.
 * Permite reutilizar la misma cláusula central ante cualquier rotación de opener o pregunta de cierre en `< 5 ms` TTFA.
 */
export function splitReplyForThreePartCacheStitch(
  cleanText: string,
  langHint?: KoreLang
): ThreePartStitchSplit | null {
  const text = String(cleanText || '').replace(/\s+/g, ' ').trim()
  if (!text || text.length < 8) return null

  const twoPart = splitReplyForTwoPartCacheStitch(text)
  const head = twoPart ? twoPart.head : text
  const tail = twoPart ? twoPart.tail : null
  const tailKey = twoPart ? twoPart.tailKey : null
  const tailLang: KoreLang | null = tailKey
    ? tailKey.endsWith('_en')
      ? 'en'
      : tailKey.endsWith('_es')
        ? 'es'
        : null
    : null

  const lang = tailLang ?? inferSpokenLang(text, langHint)
  for (const pass of [0, 1] as const) {
    for (const spec of STITCH_OPENER_SPECS) {
      if (tailLang && spec.lang !== tailLang) continue
      if (pass === 0 && spec.lang !== lang) continue
      if (pass === 1 && spec.lang === lang) continue
      const m = spec.re.exec(head)
      if (!m) continue
      const remainder = head.slice(m[0].length).replace(/^¡+/, '').trim()
      if (remainder.length < 4 || remainder.length > 160) continue
      if (/[?¿]/.test(remainder)) continue
      if (/(?:\d|\b(?:sr|sra|dr|oz|lb))\.$/i.test(remainder)) continue
      const coreBare = remainder.replace(/[.!]+$/, '').trim()
      if (coreBare.length < 3 || !/[a-záéíóúñ0-9]/i.test(coreBare)) continue
      const core = `${coreBare}.`
      return {
        openerKey: spec.key,
        openerText: spec.text,
        core,
        coreBare,
        head,
        tail,
        tailKey,
        lang: spec.lang,
      }
    }
  }

  if (twoPart) {
    const headLang = inferSpokenLang(head, langHint)
    if (tailLang && headLang !== tailLang) return null
    const coreBare = head.replace(/[.!]+$/, '').trim()
    return {
      openerKey: null,
      openerText: null,
      core: head,
      coreBare,
      head,
      tail,
      tailKey,
      lang: tailLang ?? headLang,
    }
  }
  return null
}

function findNearestZeroCrossingPcm16(
  pcm: Buffer,
  totalSamples: number,
  targetSample: number,
  radiusSamples: number
): number {
  if (totalSamples <= 1) return 0
  const center = Math.max(0, Math.min(totalSamples - 1, targetSample))
  const lo = Math.max(1, center - radiusSamples)
  const hi = Math.min(totalSamples - 1, center + radiusSamples)

  let bestZcIdx = -1
  let bestZcDist = Number.POSITIVE_INFINITY
  let bestZcAmp = Number.POSITIVE_INFINITY

  let minAmpIdx = center
  let minAmp = Math.abs(pcm.readInt16LE(center * 2))

  for (let i = lo; i <= hi; i++) {
    const prev = pcm.readInt16LE((i - 1) * 2)
    const cur = pcm.readInt16LE(i * 2)
    const absCur = Math.abs(cur)
    if (absCur < minAmp) {
      minAmp = absCur
      minAmpIdx = i
    }
    if ((prev <= 0 && cur >= 0) || (prev >= 0 && cur <= 0)) {
      const dist = Math.abs(i - center)
      if (dist < bestZcDist || (dist === bestZcDist && absCur < bestZcAmp)) {
        bestZcDist = dist
        bestZcAmp = absCur
        bestZcIdx = i
      }
    }
  }
  return bestZcIdx >= 0 ? bestZcIdx : minAmpIdx
}

/**
 * v1.7.0 (§A.4): Une dos segmentos PCM16 mono 24 kHz ajustando bordes al cruce por cero más cercano
 * dentro de `±3 ms` (`±72` muestras), aplicando fade-out/fade-in cosenoidal elevado de `8 ms` (`192` muestras)
 * e insertando una micro-pausa natural `gapMs` (`55 ms` tras Opener, `95 ms` antes de Tail Question) con `0` clics.
 */
export function splicePcm24kZeroCrossingCosine(
  a: Buffer,
  b: Buffer,
  gapMs = STITCH_OPENER_GAP_MS,
  sampleRate = 24000
): Buffer {
  const nA = a ? a.length >> 1 : 0
  const nB = b ? b.length >> 1 : 0
  if (nA <= 0) return nB > 0 ? Buffer.from(b.subarray(0, nB * 2)) : Buffer.alloc(0)
  if (nB <= 0) return Buffer.from(a.subarray(0, nA * 2))

  const EDGE_SILENCE_THRESH = 82 // ~ -52 dBFS
  const tailKeepSamples = Math.round(sampleRate * 0.012) // 12 ms
  const headKeepSamples = Math.round(sampleRate * 0.008) // 8 ms
  const zcRadius = Math.round(sampleRate * 0.003) // ±3 ms = ±72 muestras @ 24 kHz
  const fadeSamples = Math.round(sampleRate * 0.008) // 8 ms = 192 muestras @ 24 kHz

  let lastActiveA = nA - 1
  while (lastActiveA > 0 && Math.abs(a.readInt16LE(lastActiveA * 2)) < EDGE_SILENCE_THRESH) {
    lastActiveA--
  }
  const nomEndA = lastActiveA > 0 ? Math.min(nA - 1, lastActiveA + tailKeepSamples) : nA - 1
  const snappedEndIdxA = findNearestZeroCrossingPcm16(a, nA, nomEndA, zcRadius)
  const lenA = Math.max(1, Math.min(nA, snappedEndIdxA + 1))

  let firstActiveB = 0
  while (firstActiveB < nB - 1 && Math.abs(b.readInt16LE(firstActiveB * 2)) < EDGE_SILENCE_THRESH) {
    firstActiveB++
  }
  const nomStartB = firstActiveB < nB - 1 ? Math.max(0, firstActiveB - headKeepSamples) : 0
  const startB = Math.max(0, Math.min(nB - 1, findNearestZeroCrossingPcm16(b, nB, nomStartB, zcRadius)))
  const lenB = Math.max(1, nB - startB)

  if (gapMs <= 0) {
    const ovl = Math.min(fadeSamples, lenA, lenB)
    const total = lenA + lenB - ovl
    const out = Buffer.alloc(total * 2)
    const preLenA = lenA - ovl
    for (let i = 0; i < preLenA; i++) {
      out.writeInt16LE(a.readInt16LE(i * 2), i * 2)
    }
    for (let k = 0; k < ovl; k++) {
      const wOut = 0.5 * (1 + Math.cos((Math.PI * (k + 1)) / (ovl + 1)))
      const wIn = 1 - wOut
      const sA = a.readInt16LE((preLenA + k) * 2)
      const sB = b.readInt16LE((startB + k) * 2)
      const mixed = Math.max(-32768, Math.min(32767, Math.round(sA * wOut + sB * wIn)))
      out.writeInt16LE(mixed, (preLenA + k) * 2)
    }
    for (let i = ovl; i < lenB; i++) {
      out.writeInt16LE(b.readInt16LE((startB + i) * 2), (preLenA + i) * 2)
    }
    return out
  }

  const gapSamples = Math.max(0, Math.round((sampleRate * gapMs) / 1000))
  const fadeA = Math.min(fadeSamples, lenA)
  const fadeB = Math.min(fadeSamples, lenB)
  const totalSamples = lenA + gapSamples + lenB
  const out = Buffer.alloc(totalSamples * 2) // gap queda inicializado exactamente a 0

  const fadeStartA = lenA - fadeA
  for (let i = 0; i < fadeStartA; i++) {
    out.writeInt16LE(a.readInt16LE(i * 2), i * 2)
  }
  for (let k = 0; k < fadeA; k++) {
    const gain = 0.5 * (1 + Math.cos((Math.PI * (k + 1)) / fadeA))
    const v = Math.max(-32768, Math.min(32767, Math.round(a.readInt16LE((fadeStartA + k) * 2) * gain)))
    out.writeInt16LE(v, (fadeStartA + k) * 2)
  }

  const bOutStart = lenA + gapSamples
  for (let k = 0; k < fadeB; k++) {
    const gain = 0.5 * (1 - Math.cos((Math.PI * k) / fadeB))
    const v = Math.max(-32768, Math.min(32767, Math.round(b.readInt16LE((startB + k) * 2) * gain)))
    out.writeInt16LE(v, (bOutStart + k) * 2)
  }
  for (let i = fadeB; i < lenB; i++) {
    out.writeInt16LE(b.readInt16LE((startB + i) * 2), (bOutStart + i) * 2)
  }
  return out
}

function buildGapPrefixedTailPcm24k(tailPcm: Buffer, gapMs = STITCH_TAIL_GAP_MS, sampleRate = 24000): Buffer {
  const nB = tailPcm ? tailPcm.length >> 1 : 0
  if (nB <= 0) return Buffer.alloc(0)
  const zcRadius = Math.round(sampleRate * 0.003)
  const fadeSamples = Math.round(sampleRate * 0.008)
  const headKeepSamples = Math.round(sampleRate * 0.008)
  let firstActive = 0
  while (firstActive < nB - 1 && Math.abs(tailPcm.readInt16LE(firstActive * 2)) < 82) {
    firstActive++
  }
  const nomStart = firstActive < nB - 1 ? Math.max(0, firstActive - headKeepSamples) : 0
  const startB = Math.max(0, Math.min(nB - 1, findNearestZeroCrossingPcm16(tailPcm, nB, nomStart, zcRadius)))
  const lenB = Math.max(1, nB - startB)
  const gapSamples = Math.max(0, Math.round((sampleRate * gapMs) / 1000))
  const fadeB = Math.min(fadeSamples, lenB)
  const out = Buffer.alloc((gapSamples + lenB) * 2)
  for (let k = 0; k < fadeB; k++) {
    const gain = 0.5 * (1 - Math.cos((Math.PI * k) / fadeB))
    const v = Math.max(-32768, Math.min(32767, Math.round(tailPcm.readInt16LE((startB + k) * 2) * gain)))
    out.writeInt16LE(v, (gapSamples + k) * 2)
  }
  for (let i = fadeB; i < lenB; i++) {
    out.writeInt16LE(tailPcm.readInt16LE((startB + i) * 2), (gapSamples + i) * 2)
  }
  return out
}

export const TTS_PRIMARY_MODEL = 'gemini-3.8-flash-tts'
export const TTS_FALLBACK_MODEL = 'gemini-3.8-flash-lite-tts'
const TTS_STREAM_MODELS = [TTS_PRIMARY_MODEL, TTS_FALLBACK_MODEL] as const

// Exportadas por compatibilidad con tests/diagnósticos previos
export const TTS_SESSION_MAX_AGE_MS = 7 * 60 * 1000
export const TTS_SESSION_MAX_TURNS = 8
export const TTS_SESSION_MAX_IDLE_MS = 95_000
export const DEFAULT_KORE_SPEECH_RATE = 1.16 // v1.6.29: Carlos eligió mantener 1.16x con nuevo style prompt cálido y PRE_VERIFY_FLASH_BYTES=11_520 (ajustable vía desired_config.koreSpeechRate 0.75..1.25)
export const MIN_KORE_SPEECH_RATE = 0.75
export const MAX_KORE_SPEECH_RATE = 1.25

const TTS_SPEAK_TOTAL_BUDGET_MS = 14_000 // Siempre menor al watchdog de 18 s en index.ts
const TTS_TTFA_WATCHDOG_MS = 4_500
const TTS_CHUNK_IDLE_WATCHDOG_MS = 3_200
const TTS_PREWARM_TIMEOUT_MS = 12_000
const MIN_VALID_CLIP_BYTES = 4_800 // >= 100 ms @ 24 kHz PCM16 mono
const PRE_VERIFY_FLASH_BYTES = 9_600 // v1.7.0 (§A.4): 200 ms @ 24 kHz PCM16 mono (reduce TTFA Cloud en 150-500 ms manteniendo YIN F0 guard)
const PRE_VERIFY_LITE_BYTES = 38_400 // 0.80 s estrictos en lite-tts
const MAX_PRE_VERIFY_BYTES = 24_000 // v1.7.0 (§A.4): 500 ms techo anti-silencio inicial
const MIN_FEMALE_PITCH_HZ = 124 // v1.6.11 (#1043): evita rechazos falsos +1.75 s en tomas cálidas de Kore (ej. F0=136.2Hz, p25=131.7Hz, lowMale=0.417)
const MAX_DYNAMIC_RAM_CLIPS = 1_000
const MAX_DYNAMIC_DISK_CLIPS = 180
const MAX_VAULT_DISK_CLIPS = 15_000
const MAX_DYNAMIC_CACHE_CHARS = 240
const VAULT_SYNC_INITIAL_DELAY_MS = 45_000
const VAULT_SYNC_BACKFILL_DELAY_MS = 90_000
const VAULT_SYNC_IDLE_INTERVAL_MS = 30 * 60 * 1000
const VAULT_DOWNLOAD_BATCH_LIMIT = 60
const VAULT_UPLOAD_BATCH_LIMIT = 20
const VAULT_PER_FILE_PAUSE_MS = 250
const VAULT_SUBDIR = 'vault'
const DISK_CACHE_PREFIX = 'kore38b_'
const POLITE_V2_DISK_PREFIX = 'kore38c_'
const POLITE_V2_CLIP_KEYS = new Set(['ask_meat_es', 'ask_meat_en', 'ask_meat_and_tier_es', 'ask_meat_and_tier_en'])
// v1.6.35: Prefijo kore38d_ invalida los viejos clips acelerados de paciencia en SSD/bóveda y fuerza ritmo calmo 1.00x
const CALM_V3_DISK_PREFIX = 'kore38d_'
const CALM_PACE_CLIP_KEYS = new Set([
  'silence_nudge_bilingual',
  'silence_nudge_bilingual_final',
  'silence_nudge_es',
  'silence_nudge_en',
  'silence_nudge_final_es',
  'silence_nudge_final_en',
  'repeat_pull_screen_es',
  'repeat_pull_screen_en',
])
const CALM_PACE_PHRASE_RE =
  /\b(?:t[oó]mese\s+su\s+tiempo|take\s+your\s+time|sin\s+prisa|no\s+rush|acercarse\s+un\s+poco\s+m[aá]s\s+a\s+la\s+pantalla|closer\s+to\s+the\s+screen)\b/i
const BILINGUAL_SPLIT_PREWARM_PARTS: Record<string, { es: string; en: string; pauseMs: number }> = {
  silence_nudge_bilingual: {
    es: 'Tómese su tiempo.',
    en: 'Take your time, whenever you are ready.',
    pauseMs: 260,
  },
  silence_nudge_bilingual_final: {
    es: '¿Todavía está ahí?',
    en: 'Are you still there? Go ahead when ready.',
    pauseMs: 260,
  },
}

/**
 * v1.6.35: Calcula la velocidad efectiva de reproducción para un turno o clip.
 * Mantiene el speechRate ágil (1.16x) para la toma de órdenes, pero reproduce SIEMPRE a <= 1.00x natural
 * los avisos de paciencia ("Tómese su tiempo", "Take your time", "Sin prisa", "No rush") para claridad total.
 */
export function getEffectivePlaybackRateForClip(
  baseSpeechRate: number,
  clipKey?: string,
  text?: string
): number {
  const isCalm =
    (clipKey ? CALM_PACE_CLIP_KEYS.has(clipKey) : false) ||
    (text ? CALM_PACE_PHRASE_RE.test(text) : false)
  return isCalm ? Math.min(1.0, baseSpeechRate) : baseSpeechRate
}
const LEGACY_KORE38_DISK_PREFIX = 'kore38_'
const DYNAMIC_DISK_PREFIX = 'kore38b_dyn_'
const STORAGE_BUCKET = 'order-ready-tts'
const PHONE_CACHE_PREFIX = 'phone_kore38_v6'
const PHONE_STORAGE_DIR = 'phone_v6'

export interface KoreVoiceSynthOptions {
  apiKey: string
  apiKeys?: string[]
  cacheDir: string
  lane?: KoreLaneNum
  voiceName?: string
  speechRate?: number
  officialGreetingWavPath?: string
  supabaseUrl?: string
  supabaseServiceKey?: string
  supabaseClient?: SupabaseClient
  onAudioChunk: (lane: KoreLaneNum, pcm24k: Buffer) => void
  onUtteranceEnd: (lane: KoreLaneNum, utteranceId: string) => void
  onLog?: (msg: string) => void
}

export interface SpeakOptions {
  clipKey?: string
  utteranceId?: string
  lang?: KoreLang
  /**
   * Invoked synchronously at the exact millisecond the first verified 24kHz PCM chunk
   * is ready to be written to AudioIO (0-3 ms for RAM/NVMe/3-part stitch; post-SSE+YIN for Cloud).
   * - Return `false` to abort playback BEFORE 1 byte reaches WASAPI (`emittedAudio: false, abortedPrePlayback: true`).
   * - Return `true` (or omit callback) to atomically mute ASR and stream PCM to WASAPI.
   */
  onBeforeFirstAudioChunk?: (info: {
    lane: KoreLaneNum
    utteranceId: string
    fromCache: boolean
    source: string
  }) => boolean
}

export interface SpeakResult {
  utteranceId: string
  ttfaMs: number
  fromCache: boolean
  cancelled: boolean
  emittedAudio: boolean
  abortedPrePlayback?: boolean
  modelUsed?: string
}

export interface VocalPitchAnalysis {
  medianHz: number
  p25Hz: number
  p75Hz: number
  lowMaleRatio: number
  voicedFrames: number
}

/**
 * Estima la frecuencia fundamental vocal (`F0` en Hz) sobre PCM16 mono (o WAV RIFF) mediante YIN (CMNDF)
 * con muestreo estratificado (`<= 80` cuadros, `< 2 ms` CPU) para blindar la identidad femenina de `Kore`.
 */
export function estimateVocalPitchF0(pcmOrWav: Buffer, sampleRate = 24000): VocalPitchAnalysis {
  if (!pcmOrWav || pcmOrWav.length < 2400) {
    return { medianHz: 0, p25Hz: 0, p75Hz: 0, lowMaleRatio: 0, voicedFrames: 0 }
  }
  const hasRiff = pcmOrWav.length >= 44 && pcmOrWav.subarray(0, 4).toString('ascii') === 'RIFF'
  const raw = hasRiff ? pcmOrWav.subarray(44) : pcmOrWav
  const totalSamples = Math.floor(raw.length / 2)

  const windowSamples = Math.round(sampleRate * 0.03)
  const maxLag = Math.ceil(sampleRate / 70)
  const minLag = Math.max(16, Math.floor(sampleRate / 360))
  const frameLen = windowSamples + maxLag
  const hopLen = Math.round(sampleRate * 0.015)

  if (totalSamples < frameLen) {
    return { medianHz: 0, p25Hz: 0, p75Hz: 0, lowMaleRatio: 0, voicedFrames: 0 }
  }

  const samples = new Float32Array(totalSamples)
  for (let i = 0; i < totalSamples; i++) {
    samples[i] = raw.readInt16LE(i * 2) / 32768
  }

  const diff = new Float32Array(maxLag + 1)
  const cmndf = new Float32Array(maxLag + 1)
  const f0Values: number[] = []

  const totalFrames = Math.floor((totalSamples - frameLen) / hopLen) + 1
  const frameStride = totalFrames > 80 ? Math.max(1, Math.floor(totalFrames / 80)) : 1
  const effectiveHop = hopLen * frameStride

  for (let start = 0; start + frameLen <= totalSamples; start += effectiveHop) {
    let sumSq = 0
    for (let i = 0; i < windowSamples; i++) {
      const v = samples[start + i]
      sumSq += v * v
    }
    if (Math.sqrt(sumSq / windowSamples) < 0.018) continue

    diff[0] = 0
    cmndf[0] = 1
    let runningSum = 0

    for (let tau = 1; tau <= maxLag; tau++) {
      let d = 0
      for (let i = 0; i < windowSamples; i++) {
        const delta = samples[start + i] - samples[start + i + tau]
        d += delta * delta
      }
      diff[tau] = d
      runningSum += d
      cmndf[tau] = runningSum > 1e-12 ? (d * tau) / runningSum : 1
    }

    let chosenTau = -1
    for (let tau = minLag; tau <= maxLag; tau++) {
      if (cmndf[tau] < 0.16) {
        while (tau + 1 <= maxLag && cmndf[tau + 1] < cmndf[tau]) tau++
        chosenTau = tau
        break
      }
    }

    if (chosenTau === -1) {
      let minVal = 999
      let minIdx = -1
      for (let tau = minLag; tau <= maxLag; tau++) {
        if (cmndf[tau] < minVal) {
          minVal = cmndf[tau]
          minIdx = tau
        }
      }
      if (minVal < 0.28) chosenTau = minIdx
    }

    if (chosenTau <= 0) continue

    const doubleMin = Math.floor(chosenTau * 1.9)
    const doubleMax = Math.min(maxLag, Math.ceil(chosenTau * 2.1))
    if (doubleMin <= maxLag && cmndf[chosenTau] > 0.025) {
      let bestDoubleVal = 999
      let bestDoubleTau = -1
      for (let t2 = doubleMin; t2 <= doubleMax; t2++) {
        if (cmndf[t2] < bestDoubleVal) {
          bestDoubleVal = cmndf[t2]
          bestDoubleTau = t2
        }
      }
      if (bestDoubleTau > 0 && bestDoubleVal < cmndf[chosenTau] * 0.55) {
        chosenTau = bestDoubleTau
      }
    }

    let refinedTau = chosenTau
    if (chosenTau > minLag && chosenTau < maxLag) {
      const s0 = cmndf[chosenTau - 1]
      const s1 = cmndf[chosenTau]
      const s2 = cmndf[chosenTau + 1]
      if (s1 <= s0 && s1 <= s2) {
        const denom = 2 * (2 * s1 - s2 - s0)
        if (Math.abs(denom) > 1e-9) {
          refinedTau = chosenTau + Math.max(-0.5, Math.min(0.5, (s2 - s0) / denom))
        }
      }
    }

    f0Values.push(sampleRate / refinedTau)
  }

  if (f0Values.length === 0) {
    return { medianHz: 0, p25Hz: 0, p75Hz: 0, lowMaleRatio: 0, voicedFrames: 0 }
  }

  f0Values.sort((a, b) => a - b)
  const n = f0Values.length
  const lowMaleFrames = f0Values.filter((f) => f < 135).length
  return {
    medianHz: Number(f0Values[Math.floor(n * 0.5)].toFixed(1)),
    p25Hz: Number(f0Values[Math.floor(n * 0.25)].toFixed(1)),
    p75Hz: Number(f0Values[Math.floor(n * 0.75)].toFixed(1)),
    lowMaleRatio: Number((lowMaleFrames / n).toFixed(3)),
    voicedFrames: n,
  }
}

export function isVerifiedFemalePitch(
  pcmOrWav: Buffer,
  sampleRate = 24000,
  strictLite = false
): { ok: boolean; analysis: VocalPitchAnalysis } {
  const analysis = estimateVocalPitchF0(pcmOrWav, sampleRate)
  if (analysis.voicedFrames < 8) {
    // Fix v1.6.8 + v1.6.36 (#1082): jamás aprobar PCM mudo NI dejar pasar sin verificar voz masculina o vocal-fry con <8 cuadros sonoros.
    const isWav =
      pcmOrWav.length > 44 &&
      pcmOrWav.toString('ascii', 0, 4) === 'RIFF' &&
      pcmOrWav.toString('ascii', 8, 12) === 'WAVE'
    const startOff = isWav ? 44 : 0
    const pcmLen = pcmOrWav.length - startOff
    if (analysis.voicedFrames >= 3) {
      const shortOk = strictLite
        ? analysis.medianHz >= 172 && analysis.lowMaleRatio < 0.16
        : analysis.medianHz >= MIN_FEMALE_PITCH_HZ && analysis.lowMaleRatio < 0.55
      return { ok: shortOk, analysis }
    }
    if (pcmLen >= 16_000) {
      let sumSq = 0
      let count = 0
      let activeLoudSamples = 0
      for (let i = startOff; i + 1 < pcmOrWav.length; i += 4) {
        const s = pcmOrWav.readInt16LE(i) / 32768
        sumSq += s * s
        if (Math.abs(s) >= 0.025) activeLoudSamples += 2
        count++
      }
      const rms = count > 0 ? Math.sqrt(sumSq / count) : 0
      if (rms < 0.004) {
        return { ok: false, analysis }
      }
      // >= 0.60 s de audio fuerte activo con <3 cuadros periódicos = vocal-fry / gruñido roto (#1082 clip pastor)
      const activeLoudBytes = activeLoudSamples * 2
      if (pcmLen >= 38_400 && activeLoudBytes >= 28_800 && rms >= 0.018 && analysis.voicedFrames <= 1) {
        return { ok: false, analysis }
      }
    }
    return { ok: true, analysis }
  }
  // v1.7.6 (12:18:42 PM 6a6716d0): la voz femenina cálida de Kore en cadencia descendente de confirmación cae naturalmente
  // en F0=146–168 Hz con 0% cuadros masculinos graves (`lowMaleRatio === 0`, `p25 >= 136 Hz`). Mantener bloqueo estricto
  // contra cualquier voz masculina (`median < 135 Hz` o `lowMaleRatio > 0.08`) sin silenciar confirmaciones femeninas limpias.
  const ok = strictLite
    ? (analysis.medianHz >= 172 && analysis.p25Hz >= 145 && analysis.lowMaleRatio < 0.16) ||
      (analysis.medianHz >= 145 && analysis.p25Hz >= 136 && analysis.lowMaleRatio <= 0.08)
    : analysis.medianHz >= MIN_FEMALE_PITCH_HZ && analysis.p25Hz >= 115 && analysis.lowMaleRatio < 0.48
  return { ok, analysis }
}

/**
 * Recorta el silencio digital final (`< -40 dBFS`) en clips PCM16 24 kHz mono preservando `40 ms` de cola natural.
 * Elimina los `250–350 ms` de silencio muerto al final de clips Gemini TTS que retrasaban `PLAYBACK_DONE` y recortaban
 * respuestas rápidas de 1 palabra del cliente (ej. `"Mediana"` en Orden #201).
 */
export function trimTrailingSilencePcm24k(pcm24k: Buffer): Buffer {
  const MIN_KEEP_BYTES = 12_000 // 250 ms @ 24 kHz PCM16 mono
  const TAIL_KEEP_BYTES = 1_920 // 40 ms de cola natural
  const FRAME_BYTES = 480 // 10 ms @ 24 kHz PCM16 mono
  const PEAK_THRESHOLD = 320 // ~ -40 dBFS
  if (!pcm24k) return pcm24k
  const alignedFullLen = pcm24k.length - (pcm24k.length % 2)
  const alignedPcm = alignedFullLen === pcm24k.length ? pcm24k : pcm24k.subarray(0, alignedFullLen)
  if (alignedPcm.length <= MIN_KEEP_BYTES) return alignedPcm
  let lastActiveEnd = alignedPcm.length
  let foundActive = false
  for (let end = alignedPcm.length; end >= FRAME_BYTES; end -= FRAME_BYTES) {
    const start = Math.max(0, end - FRAME_BYTES)
    let peak = 0
    for (let i = start; i + 1 < end; i += 2) {
      const a = Math.abs(alignedPcm.readInt16LE(i))
      if (a > peak) peak = a
    }
    if (peak >= PEAK_THRESHOLD) {
      lastActiveEnd = end
      foundActive = true
      break
    }
  }
  if (!foundActive) return alignedPcm
  const targetEnd = Math.min(alignedPcm.length, Math.max(MIN_KEEP_BYTES, lastActiveEnd + TAIL_KEEP_BYTES))
  const evenEnd = targetEnd - (targetEnd % 2)
  return evenEnd < alignedPcm.length ? alignedPcm.subarray(0, evenEnd) : alignedPcm
}

export const SSE_EOF_SILENCE_TRIM_RMS = 0.0016
const SSE_EOF_TRIM_BLOCK_BYTES = 960 // 20 ms @ 24 kHz PCM16 mono
const SSE_EOF_TAIL_KEEP_BYTES = 1_920 // 40 ms (960 muestras @ 24 kHz) para proteger /s/, /t/, /f/ finales (§A.2)
const SSE_EOF_MAX_HELD_SILENT_BLOCKS = 36 // 720 ms máx. de cola candidata al final del stream

export function computePcm16Rms(pcm16: Buffer): number {
  const samples = pcm16 ? pcm16.length >> 1 : 0
  if (samples <= 0) return 0
  let sumSq = 0
  for (let i = 0; i < samples; i++) {
    const s = pcm16.readInt16LE(i * 2) / 32768
    sumSq += s * s
  }
  return Math.sqrt(sumSq / samples)
}

/**
 * v1.7.0 (§A.2): Recorta bloques finales mudos (`rms < 0.0016`) en EOF preservando `40 ms` (`1,920 B`)
 * de cola natural tras el último bloque activo para proteger fricativas/oclusivas sordas finales (`/s/`, `/t/`, `/f/`).
 */
export function trimTrailingEofSilencePcm24k(
  pcm24k: Buffer,
  maxSilenceRms = SSE_EOF_SILENCE_TRIM_RMS
): Buffer {
  if (!pcm24k) return pcm24k
  const evenLen = pcm24k.length - (pcm24k.length % 2)
  const alignedPcm = evenLen === pcm24k.length ? pcm24k : pcm24k.subarray(0, evenLen)
  if (alignedPcm.length < SSE_EOF_TRIM_BLOCK_BYTES) return alignedPcm
  let cutEnd = evenLen
  let foundAudible = false
  while (cutEnd >= SSE_EOF_TRIM_BLOCK_BYTES) {
    const blockStart = cutEnd - SSE_EOF_TRIM_BLOCK_BYTES
    const block = alignedPcm.subarray(blockStart, cutEnd)
    if (computePcm16Rms(block) >= maxSilenceRms) {
      foundAudible = true
      break
    }
    cutEnd = blockStart
  }
  if (!foundAudible) return alignedPcm
  const keepEnd = Math.min(evenLen, cutEnd + SSE_EOF_TAIL_KEEP_BYTES)
  return keepEnd < alignedPcm.length ? alignedPcm.subarray(0, keepEnd) : alignedPcm
}

/**
 * v1.6.38 (P0-1): Recortador streaming de silencio final en SSE (`rms < 0.0025` SOLO en EOF).
 * - Pausas a mitad de frase se liberan intactas en cuanto llega el siguiente bloque audible (`0` bytes recortados).
 * - Al llegar EOF del stream SSE, descarta los `300-600 ms` de bloques mudos finales antes de `onUtteranceEnd`.
 */
export class StreamingEofSilenceTrimmerPcm24k {
  private carry: Buffer = Buffer.alloc(0)
  private heldSilentBlocks: Buffer[] = []
  private hasEmittedAudible = false
  private trimmedBytes = 0
  private skippedLeadingBlocks = 0

  constructor(
    private readonly onEmit: (chunk: Buffer) => void,
    private readonly maxSilenceRms = SSE_EOF_SILENCE_TRIM_RMS,
    private readonly trimLeadingSilence = false
  ) {}

  public push(pcm24k: Buffer): void {
    if (!pcm24k || pcm24k.length < 2) return
    const evenChunk = pcm24k.length % 2 === 0 ? pcm24k : pcm24k.subarray(0, pcm24k.length - 1)
    const combined = this.carry.length > 0 ? Buffer.concat([this.carry, evenChunk]) : evenChunk
    let off = 0
    while (off + SSE_EOF_TRIM_BLOCK_BYTES <= combined.length) {
      const block = Buffer.from(combined.subarray(off, off + SSE_EOF_TRIM_BLOCK_BYTES))
      off += SSE_EOF_TRIM_BLOCK_BYTES
      const rms = computePcm16Rms(block)
      if (rms >= this.maxSilenceRms) {
        if (this.heldSilentBlocks.length > 0) {
          const flushed = Buffer.concat(this.heldSilentBlocks)
          this.heldSilentBlocks = []
          this.onEmit(flushed)
        }
        this.hasEmittedAudible = true
        this.onEmit(block)
      } else if (!this.hasEmittedAudible) {
        if (this.trimLeadingSilence && this.skippedLeadingBlocks < 20) {
          this.skippedLeadingBlocks++
        } else {
          this.onEmit(block)
        }
      } else {
        this.heldSilentBlocks.push(block)
        if (this.heldSilentBlocks.length > SSE_EOF_MAX_HELD_SILENT_BLOCKS) {
          this.onEmit(this.heldSilentBlocks.shift()!)
        }
      }
    }
    this.carry = off < combined.length ? Buffer.from(combined.subarray(off)) : Buffer.alloc(0)
  }

  public flushEof(): void {
    if (this.carry.length >= 2) {
      const carryRms = computePcm16Rms(this.carry)
      if (carryRms >= this.maxSilenceRms || !this.hasEmittedAudible) {
        if (this.heldSilentBlocks.length > 0) {
          const flushed = Buffer.concat(this.heldSilentBlocks)
          this.heldSilentBlocks = []
          this.onEmit(flushed)
        }
        if (carryRms >= this.maxSilenceRms) this.hasEmittedAudible = true
        this.onEmit(this.carry)
        this.carry = Buffer.alloc(0)
        return
      }
      this.heldSilentBlocks.push(this.carry)
      this.carry = Buffer.alloc(0)
    }
    if (!this.hasEmittedAudible && this.heldSilentBlocks.length > 0) {
      this.onEmit(Buffer.concat(this.heldSilentBlocks))
      this.heldSilentBlocks = []
      this.carry = Buffer.alloc(0)
      return
    }
    if (this.heldSilentBlocks.length > 0) {
      const allTrailing =
        this.heldSilentBlocks.length === 1
          ? this.heldSilentBlocks[0]
          : Buffer.concat(this.heldSilentBlocks)
      const rawKeep = Math.min(allTrailing.length, SSE_EOF_TAIL_KEEP_BYTES)
      const evenKeep = rawKeep - (rawKeep % 2)
      if (evenKeep > 0) {
        this.onEmit(Buffer.from(allTrailing.subarray(0, evenKeep)))
      }
      this.trimmedBytes += Math.max(0, allTrailing.length - evenKeep)
      this.heldSilentBlocks = []
    }
    this.carry = Buffer.alloc(0)
  }

  public finishAtEof(): void {
    this.flushEof()
  }

  public getTrimmedMs(): number {
    return Math.round((this.trimmedBytes / 48_000) * 1000)
  }
}

/**
 * Estirador temporal WSOLA (*Waveform Similarity Overlap-Add*) en streaming para PCM16 mono 24 kHz.
 * Desacelera o acelera la velocidad de habla (`0.75..1.25`, por defecto `1.16` = 16% más ágil)
 * preservando el tono vocal (`F0`) exacto de `Kore` sin artefactos robóticos ni alterar la bóveda `phone_v6`.
 * Ventana Hann de `32 ms` (768 muestras), solapamiento `50%` (384), búsqueda NCC `±12 ms` (±288).
 */
export class StreamingWsolaPcm24k {
  private readonly tempo: number
  private readonly passthrough: boolean
  private readonly winLen: number
  private readonly synHop: number
  private readonly maxShift: number
  private readonly hann: Float32Array
  private readonly overlap: Float32Array
  private readonly overlapNorm: Float32Array
  private inBuf = new Float32Array(0)
  private inPosExact = 0
  private prevEndRef = 0
  private firstFrame = true

  constructor(tempo = DEFAULT_KORE_SPEECH_RATE, sampleRate = 24000) {
    const clamped = Number.isFinite(tempo)
      ? Math.max(MIN_KORE_SPEECH_RATE, Math.min(MAX_KORE_SPEECH_RATE, tempo))
      : 1.0
    this.tempo = clamped
    this.passthrough = Math.abs(clamped - 1.0) <= 0.015
    this.winLen = Math.round(sampleRate * 0.032) & ~1
    this.synHop = this.winLen >> 1
    this.maxShift = Math.round(sampleRate * 0.012)
    this.hann = new Float32Array(this.winLen)
    for (let i = 0; i < this.winLen; i++) {
      this.hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / this.winLen))
    }
    this.overlap = new Float32Array(this.synHop)
    this.overlapNorm = new Float32Array(this.synHop)
  }

  public push(pcm: Buffer): Buffer {
    if (!pcm || pcm.length < 2) return Buffer.alloc(0)
    if (this.passthrough) return pcm
    const addCount = Math.floor(pcm.length / 2)
    const next = new Float32Array(this.inBuf.length + addCount)
    if (this.inBuf.length > 0) next.set(this.inBuf, 0)
    for (let i = 0; i < addCount; i++) {
      next[this.inBuf.length + i] = pcm.readInt16LE(i * 2) / 32768
    }
    this.inBuf = next
    return this.drain(false)
  }

  public flush(): Buffer {
    if (this.passthrough) return Buffer.alloc(0)
    return this.drain(true)
  }

  private drain(isFinal: boolean): Buffer {
    const outChunks: Float32Array[] = []
    const { winLen, synHop, maxShift, hann, overlap, overlapNorm } = this

    if (this.firstFrame) {
      if (this.inBuf.length < winLen && !isFinal) return Buffer.alloc(0)
      if (this.inBuf.length === 0) return Buffer.alloc(0)
      if (this.inBuf.length < winLen) {
        const direct = Buffer.allocUnsafe(this.inBuf.length * 2)
        for (let i = 0; i < this.inBuf.length; i++) {
          direct.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(this.inBuf[i] * 32767))), i * 2)
        }
        this.inBuf = new Float32Array(0)
        return direct
      }
      const first = new Float32Array(synHop)
      for (let i = 0; i < synHop; i++) {
        first[i] = this.inBuf[i]
        overlap[i] = this.inBuf[synHop + i] * hann[synHop + i]
        overlapNorm[i] = hann[synHop + i]
      }
      outChunks.push(first)
      this.prevEndRef = synHop
      this.inPosExact = synHop * this.tempo
      this.firstFrame = false
    }

    const minLookahead = winLen + maxShift
    while (true) {
      const nominal = Math.round(this.inPosExact)
      const needed = isFinal ? nominal + winLen : Math.max(nominal + minLookahead, this.prevEndRef + synHop)
      if (needed > this.inBuf.length) break

      const searchStart = Math.max(0, nominal - maxShift)
      const searchEnd = Math.min(this.inBuf.length - winLen, nominal + maxShift)
      let bestPos = Math.max(0, Math.min(this.inBuf.length - winLen, nominal))
      let bestScore = -1

      if (this.prevEndRef >= 0 && this.prevEndRef + synHop <= this.inBuf.length && searchEnd > searchStart) {
        for (let cand = searchStart; cand <= searchEnd; cand += 2) {
          let dot = 0
          let eRef = 0
          let eCand = 0
          for (let k = 0; k < synHop; k += 2) {
            const r = this.inBuf[this.prevEndRef + k]
            const c = this.inBuf[cand + k]
            dot += r * c
            eRef += r * r
            eCand += c * c
          }
          const score = dot / (Math.sqrt(eRef * eCand) + 1e-8)
          if (score > bestScore) {
            bestScore = score
            bestPos = cand
          }
        }
        const refStart = Math.max(searchStart, bestPos - 1)
        const refEnd = Math.min(searchEnd, bestPos + 1)
        for (let cand = refStart; cand <= refEnd; cand++) {
          let dot = 0
          let eRef = 0
          let eCand = 0
          for (let k = 0; k < synHop; k += 2) {
            const r = this.inBuf[this.prevEndRef + k]
            const c = this.inBuf[cand + k]
            dot += r * c
            eRef += r * r
            eCand += c * c
          }
          const score = dot / (Math.sqrt(eRef * eCand) + 1e-8)
          if (score > bestScore) {
            bestScore = score
            bestPos = cand
          }
        }
      }

      const hopOut = new Float32Array(synHop)
      for (let i = 0; i < synHop; i++) {
        const denom = overlapNorm[i] + hann[i]
        hopOut[i] = denom > 1e-4 ? (overlap[i] + this.inBuf[bestPos + i] * hann[i]) / denom : overlap[i]
        overlap[i] = this.inBuf[bestPos + synHop + i] * hann[synHop + i]
        overlapNorm[i] = hann[synHop + i]
      }
      outChunks.push(hopOut)
      this.prevEndRef = bestPos + synHop
      this.inPosExact += synHop * this.tempo
    }

    if (isFinal) {
      const remStart = Math.max(0, Math.min(this.inBuf.length, this.prevEndRef))
      const tailAvail = this.inBuf.length - remStart
      const tailOut = new Float32Array(Math.max(synHop, tailAvail))
      for (let i = 0; i < tailOut.length; i++) {
        const hasOvl = i < synHop
        const hasTail = i < tailAvail
        if (hasOvl && hasTail) {
          const denom = overlapNorm[i] + hann[i]
          tailOut[i] = denom > 1e-4 ? (overlap[i] + this.inBuf[remStart + i] * hann[i]) / denom : overlap[i]
        } else if (hasOvl) {
          tailOut[i] = overlap[i]
        } else {
          tailOut[i] = this.inBuf[remStart + i]
        }
      }
      outChunks.push(tailOut)
      this.inBuf = new Float32Array(0)
      this.inPosExact = 0
      this.prevEndRef = 0
      this.firstFrame = true
      overlap.fill(0)
      overlapNorm.fill(0)
    } else {
      const safeKeepFrom = Math.max(
        0,
        Math.min(Math.floor(this.inPosExact) - maxShift - 4, this.prevEndRef - 4)
      )
      if (safeKeepFrom >= 2048) {
        this.inBuf = this.inBuf.subarray(safeKeepFrom)
        this.inPosExact -= safeKeepFrom
        this.prevEndRef -= safeKeepFrom
      }
    }

    let totalSamples = 0
    for (const c of outChunks) totalSamples += c.length
    if (totalSamples === 0) return Buffer.alloc(0)
    const outBuf = Buffer.allocUnsafe(totalSamples * 2)
    let off = 0
    for (const c of outChunks) {
      for (let i = 0; i < c.length; i++) {
        const s = Math.max(-1, Math.min(1, c[i]))
        outBuf.writeInt16LE(Math.round(s * 32767), off)
        off += 2
      }
    }
    return outBuf
  }
}

export function timeStretchWsolaPcm24k(pcm: Buffer, tempo = DEFAULT_KORE_SPEECH_RATE, sampleRate = 24000): Buffer {
  if (!pcm || pcm.length < 4800 || Math.abs(tempo - 1.0) <= 0.015) return pcm
  const w = new StreamingWsolaPcm24k(tempo, sampleRate)
  const a = w.push(pcm)
  const b = w.flush()
  if (a.length === 0) return b
  if (b.length === 0) return a
  return Buffer.concat([a, b])
}

/**
 * Valida estrictamente un archivo WAV PCM lineal 16-bit (`RIFF`/`WAVE`, `audioFormat === 1`, `bps === 16`,
 * `8000 <= rate <= 192000`) y devuelve PCM16 mono 24 kHz crudo (o Buffer vacío si es inválido/corrupto).
 */
export function parseWavToPcm24k(wavBuf: Buffer): Buffer {
  if (!wavBuf || wavBuf.length < 44) return Buffer.alloc(0)
  if (wavBuf.toString('ascii', 0, 4) !== 'RIFF' || wavBuf.toString('ascii', 8, 12) !== 'WAVE') {
    return Buffer.alloc(0)
  }

  let off = 12
  let foundFmt = false
  let foundData = false
  let audioFormat = 0
  let rate = 0
  let ch = 0
  let bps = 0
  let dataStart = 0
  let dataLen = 0

  while (off + 8 <= wavBuf.length) {
    const id = wavBuf.toString('ascii', off, off + 4)
    const sz = wavBuf.readUInt32LE(off + 4)
    const bodyStart = off + 8
    if (bodyStart > wavBuf.length) break

    if (id === 'fmt ') {
      if (sz < 16 || bodyStart + 16 > wavBuf.length) return Buffer.alloc(0)
      audioFormat = wavBuf.readUInt16LE(bodyStart)
      ch = wavBuf.readUInt16LE(bodyStart + 2)
      rate = wavBuf.readUInt32LE(bodyStart + 4)
      bps = wavBuf.readUInt16LE(bodyStart + 14)
      foundFmt = true
    } else if (id === 'data') {
      dataStart = bodyStart
      dataLen = Math.min(sz, Math.max(0, wavBuf.length - dataStart))
      foundData = true
      break
    }
    const advance = 8 + sz + (sz % 2)
    if (advance <= 0 || off + advance <= off) break
    off += advance
  }

  if (!foundFmt || !foundData) return Buffer.alloc(0)
  if (audioFormat !== 1 || bps !== 16 || ch < 1 || ch > 8 || rate < 8000 || rate > 192000) {
    return Buffer.alloc(0)
  }

  const raw = wavBuf.subarray(dataStart, dataStart + dataLen)
  const frameBytes = 2 * ch
  const inFrames = Math.floor(raw.length / frameBytes)
  if (inFrames <= 0) return Buffer.alloc(0)
  if (rate === 24000 && ch === 1) return Buffer.from(raw.subarray(0, inFrames * 2))

  const outFrames = Math.max(1, Math.floor((inFrames * 24000) / rate))
  const out = Buffer.allocUnsafe(outFrames * 2)
  for (let i = 0; i < outFrames; i++) {
    const pos = (i * rate) / 24000
    const idx0 = Math.min(inFrames - 1, Math.floor(pos))
    const idx1 = Math.min(inFrames - 1, idx0 + 1)
    const frac = pos - idx0
    const s0 = raw.readInt16LE(idx0 * frameBytes)
    const s1 = raw.readInt16LE(idx1 * frameBytes)
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac))), i * 2)
  }
  return out
}

function getDriveThruStylePrompt(lang: KoreLang): string {
  return lang === 'es'
    ? 'read the exact provided Spanish text verbatim word for word without translating, paraphrasing, or adding extra words; warm, gentle, clear, smiling, friendly Mexican Spanish female voice speaking at a comfortable, natural pace, crisp diction without long pauses or loud inhales, polite and welcoming, never low-pitched or creaky, never harsh, never exaggerated and never shouting'
    : 'read the exact provided English text verbatim word for word without translating to Spanish, paraphrasing, or adding extra words; warm, gentle, clear, smiling, friendly American English female voice speaking at a comfortable, natural pace, crisp diction without long pauses or loud inhales, pronouncing Gavilan cleanly as Gah-vee-lahn, polite and welcoming, never low-pitched or creaky, never harsh, never exaggerated and never shouting'
}

function getCalmDriveThruStylePrompt(lang: KoreLang): string {
  return lang === 'es'
    ? 'read the exact provided Spanish text verbatim word for word without translating or adding extra words; warm, calm, friendly Mexican Spanish female voice speaking at a relaxed, unhurried, natural conversational pace with clear pronunciation, polite and welcoming, never rushed and never shouting'
    : 'read the exact provided English text verbatim word for word without translating or adding extra words; warm, calm, friendly American English female voice speaking at a relaxed, unhurried, natural conversational pace with clear pronunciation, polite and welcoming, never rushed and never shouting'
}

export function inferSpokenLang(text: string, hint?: KoreLang): KoreLang {
  if (hint === 'es' || hint === 'en') return hint
  if (/[¿¡áéíóúñü]/i.test(text)) return 'es'
  if (
    /\b(?:hola|buenos|buenas|gracias|algo|mas|por favor|ventanilla|prefiere|carne|mediana|grande|aparte|listo|perfecto|muy bien|claro|cuantos|tomese|seria|serian|orden|platillo)\b/i.test(
      text
    )
  ) {
    return 'es'
  }
  return 'en'
}

export function encodePcm24kToWav(pcm24k: Buffer, sampleRate = 24000): Buffer {
  const numChannels = 1
  const bitsPerSample = 16
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8
  const blockAlign = (numChannels * bitsPerSample) / 8
  const dataSize = pcm24k.length - (pcm24k.length % 2)
  const wav = Buffer.allocUnsafe(44 + dataSize)
  wav.write('RIFF', 0, 'ascii')
  wav.writeUInt32LE(36 + dataSize, 4)
  wav.write('WAVE', 8, 'ascii')
  wav.write('fmt ', 12, 'ascii')
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(numChannels, 22)
  wav.writeUInt32LE(sampleRate, 24)
  wav.writeUInt32LE(byteRate, 28)
  wav.writeUInt16LE(blockAlign, 32)
  wav.writeUInt16LE(bitsPerSample, 34)
  wav.write('data', 36, 'ascii')
  wav.writeUInt32LE(dataSize, 40)
  pcm24k.copy(wav, 44, 0, dataSize)
  return wav
}

export function computePhoneVaultHash(text: string, lang: KoreLang, voiceName = 'Kore'): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return crypto
    .createHash('md5')
    .update(`${PHONE_CACHE_PREFIX}:${voiceName}:${lang}:${clean.toLowerCase()}`)
    .digest('hex')
}

function buildApprovedStoragePath(text: string, lang: KoreLang, voiceName: string): string {
  const hash = computePhoneVaultHash(text, lang, voiceName)
  return `${PHONE_STORAGE_DIR}/${voiceName}/${lang}/${hash}.wav`
}

function writeFileAtomic(targetPath: string, data: Buffer): void {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, data)
  fs.renameSync(tmpPath, targetPath)
}

function normalizeKeyPool(primaryKey: string, extraKeys?: string[]): string[] {
  const raw = [...(extraKeys || []), primaryKey]
    .map((k) => String(k || '').trim())
    .filter(Boolean)
  const dedup = Array.from(new Set(raw))
  const aq = dedup.filter((k) => k.startsWith('AQ.'))
  const other = dedup.filter((k) => !k.startsWith('AQ.'))
  return [...aq, ...other]
}

export class KoreVoiceSynth {
  private readonly keyPool: string[]
  private readonly keyCooldownUntil = new Map<string, number>()
  private readonly voiceName: string
  private readonly laneTag: string
  private readonly ramClips = new Map<string, Buffer>()
  private readonly dynamicRamCache = new Map<string, Buffer>()
  private readonly stretchedClipCache = new WeakMap<Buffer, { rate: number; buf: Buffer }>()
  private readonly vaultDiskIndex = new Set<string>()
  private readonly pendingUploadQueue: Array<{ lang: KoreLang; hash: string }> = []
  private readonly pendingUploadKeys = new Set<string>()
  private vaultSyncTimer: ReturnType<typeof setTimeout> | null = null
  private vaultSyncRunning = false
  private vaultSyncStopped = false
  private activeCancelToken = 0
  private activeAbortCtrl: AbortController | null = null
  private totalTurnsSpoken = 0
  private lastModelUsed = TTS_PRIMARY_MODEL
  private speechRate: number

  constructor(private readonly opts: KoreVoiceSynthOptions) {
    this.keyPool = normalizeKeyPool(opts.apiKey, opts.apiKeys)
    this.voiceName = opts.voiceName || 'Kore'
    this.laneTag = opts.lane ? `[VoiceSynth L${opts.lane}]` : '[VoiceSynth]'
    this.speechRate =
      typeof opts.speechRate === 'number' && Number.isFinite(opts.speechRate)
        ? Math.max(MIN_KORE_SPEECH_RATE, Math.min(MAX_KORE_SPEECH_RATE, opts.speechRate))
        : DEFAULT_KORE_SPEECH_RATE
  }

  public getSpeechRate(): number {
    return this.speechRate
  }

  public setSpeechRate(rate: number): void {
    if (!Number.isFinite(rate)) return
    this.speechRate = Math.max(MIN_KORE_SPEECH_RATE, Math.min(MAX_KORE_SPEECH_RATE, rate))
  }

  public getSessionStats(): {
    connected: boolean
    ageMs: number
    turnCount: number
    goAwayRequested: boolean
    cachedClips: number
    dynamicCachedClips: number
    vaultDiskClips: number
    pendingUploads: number
    lastModelUsed: string
  } {
    return {
      connected: true, // Stateless HTTPS/2 SSE: siempre listo sin sesión WS que expire cada 10 min
      ageMs: 0,
      turnCount: this.totalTurnsSpoken,
      goAwayRequested: false,
      cachedClips: this.ramClips.size,
      dynamicCachedClips: this.dynamicRamCache.size,
      vaultDiskClips: this.vaultDiskIndex.size,
      pendingUploads: this.pendingUploadQueue.length,
      lastModelUsed: this.lastModelUsed,
    }
  }

  public shouldRotateSession(_nowMs = Date.now()): boolean {
    return false
  }

  private diskClipPath(key: string): string {
    const prefix = CALM_PACE_CLIP_KEYS.has(key)
      ? CALM_V3_DISK_PREFIX
      : POLITE_V2_CLIP_KEYS.has(key)
        ? POLITE_V2_DISK_PREFIX
        : DISK_CACHE_PREFIX
    return path.join(this.opts.cacheDir, `${prefix}${key}.pcm24k`)
  }

  private legacyKore38DiskClipPath(key: string): string {
    return path.join(this.opts.cacheDir, `${LEGACY_KORE38_DISK_PREFIX}${key}.pcm24k`)
  }

  private dynamicCacheKey(text: string, lang: KoreLang): string {
    return `${this.voiceName}:${lang}:${text.replace(/\s+/g, ' ').trim().toLowerCase()}`
  }

  private dynamicCacheHash(text: string, lang: KoreLang): string {
    return crypto.createHash('md5').update(this.dynamicCacheKey(text, lang)).digest('hex')
  }

  private dynamicDiskClipPath(hash: string): string {
    return path.join(this.opts.cacheDir, `${DYNAMIC_DISK_PREFIX}${hash}.pcm24k`)
  }

  private vaultLangDir(lang: KoreLang): string {
    return path.join(this.opts.cacheDir, VAULT_SUBDIR, lang)
  }

  private vaultClipPath(lang: KoreLang, hash: string): string {
    return path.join(this.vaultLangDir(lang), `${hash}.pcm24k`)
  }

  /** Actualiza `mtime` en la bóveda SSD (máx. 1 vez/hora por archivo) para que el tope `15,000` y el precargado `hotRAM` usen LRU real. */
  private touchVaultClipMtime(diskPath: string): void {
    try {
      const nowMs = Date.now()
      const st = fs.statSync(diskPath)
      if (nowMs - st.mtimeMs > 3_600_000) {
        const nowDate = new Date(nowMs)
        fs.utimesSync(diskPath, nowDate, nowDate)
      }
    } catch {
      // noop
    }
  }

  private vaultKey(lang: KoreLang, hash: string): string {
    return `${lang}/${hash}`
  }

  private pruneVaultDiskCache(): void {
    if (this.vaultDiskIndex.size <= MAX_VAULT_DISK_CLIPS) return
    try {
      const all: Array<{ key: string; full: string; mtimeMs: number }> = []
      for (const lang of ['es', 'en'] as const) {
        const dir = this.vaultLangDir(lang)
        if (!fs.existsSync(dir)) continue
        for (const name of fs.readdirSync(dir)) {
          if (!name.endsWith('.pcm24k')) continue
          const hash = name.slice(0, -'.pcm24k'.length)
          if (!/^[a-f0-9]{32}$/i.test(hash)) continue
          const full = path.join(dir, name)
          try {
            all.push({ key: this.vaultKey(lang, hash), full, mtimeMs: fs.statSync(full).mtimeMs })
          } catch {
            // noop
          }
        }
      }
      if (all.length <= MAX_VAULT_DISK_CLIPS) return
      all.sort((a, b) => b.mtimeMs - a.mtimeMs)
      for (const stale of all.slice(MAX_VAULT_DISK_CLIPS)) {
        try {
          fs.unlinkSync(stale.full)
          this.vaultDiskIndex.delete(stale.key)
        } catch {
          // noop
        }
      }
    } catch {
      // noop
    }
  }

  private promoteToDynamicRam(cacheKey: string, pcm: Buffer): void {
    if (pcm.length < MIN_VALID_CLIP_BYTES) return
    if (this.dynamicRamCache.has(cacheKey)) {
      this.dynamicRamCache.delete(cacheKey)
    } else if (this.dynamicRamCache.size >= MAX_DYNAMIC_RAM_CLIPS) {
      const oldest = this.dynamicRamCache.keys().next().value
      if (oldest) this.dynamicRamCache.delete(oldest)
    }
    this.dynamicRamCache.set(cacheKey, pcm)
  }

  private saveToVault(lang: KoreLang, hash: string, pcm: Buffer, enqueueUpload: boolean): void {
    if (pcm.length < MIN_VALID_CLIP_BYTES) return
    const vKey = this.vaultKey(lang, hash)
    this.promoteToDynamicRam(vKey, pcm)
    try {
      fs.mkdirSync(this.vaultLangDir(lang), { recursive: true })
      writeFileAtomic(this.vaultClipPath(lang, hash), pcm)
      this.vaultDiskIndex.add(vKey)
      if (this.vaultDiskIndex.size > MAX_VAULT_DISK_CLIPS + 200) {
        this.pruneVaultDiskCache()
      }
    } catch {
      // noop si disco solo-lectura
    }
    if (enqueueUpload && !this.pendingUploadKeys.has(vKey) && this.pendingUploadQueue.length < 200) {
      this.pendingUploadKeys.add(vKey)
      this.pendingUploadQueue.push({ lang, hash })
    }
  }

  private pruneDynamicDiskCache(): void {
    try {
      const files = fs
        .readdirSync(this.opts.cacheDir)
        .filter((f) => f.startsWith(DYNAMIC_DISK_PREFIX) && f.endsWith('.pcm24k'))
      if (files.length <= MAX_DYNAMIC_DISK_CLIPS) return
      const withMtime = files
        .map((name) => {
          const full = path.join(this.opts.cacheDir, name)
          try {
            return { full, mtimeMs: fs.statSync(full).mtimeMs }
          } catch {
            return { full, mtimeMs: 0 }
          }
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
      for (const stale of withMtime.slice(MAX_DYNAMIC_DISK_CLIPS)) {
        try {
          fs.unlinkSync(stale.full)
        } catch {
          // noop
        }
      }
    } catch {
      // noop
    }
  }

  private setDynamicRamClip(cacheHash: string, pcm: Buffer, persistToDisk = true): void {
    if (pcm.length < MIN_VALID_CLIP_BYTES) return
    if (this.dynamicRamCache.has(cacheHash)) {
      this.dynamicRamCache.delete(cacheHash)
    } else if (this.dynamicRamCache.size >= MAX_DYNAMIC_RAM_CLIPS) {
      const oldest = this.dynamicRamCache.keys().next().value
      if (oldest) this.dynamicRamCache.delete(oldest)
    }
    this.dynamicRamCache.set(cacheHash, pcm)
    if (persistToDisk) {
      try {
        writeFileAtomic(this.dynamicDiskClipPath(cacheHash), pcm)
        this.pruneDynamicDiskCache()
      } catch {
        // noop si disco solo-lectura
      }
    }
  }

  public async init(): Promise<void> {
    fs.mkdirSync(this.opts.cacheDir, { recursive: true })
    fs.mkdirSync(this.vaultLangDir('es'), { recursive: true })
    fs.mkdirSync(this.vaultLangDir('en'), { recursive: true })

    const candidateGreetingPaths = [
      this.opts.officialGreetingWavPath && /v2/i.test(this.opts.officialGreetingWavPath)
        ? this.opts.officialGreetingWavPath
        : undefined,
      path.join(this.opts.cacheDir, 'greeting-official-v2.wav'),
    ].filter((p): p is string => Boolean(p && p.trim()))

    for (const wavPath of candidateGreetingPaths) {
      if (fs.existsSync(wavPath)) {
        try {
          const wav = fs.readFileSync(wavPath)
          const pcm = parseWavToPcm24k(wav)
          if (pcm.length >= MIN_VALID_CLIP_BYTES) {
            this.ramClips.set('greeting_v2', pcm)
            this.opts.onLog?.(`${this.laneTag} Loaded official greeting WAV '${path.basename(wavPath)}' (${pcm.length} B PCM24k)`)
            break
          }
        } catch (e: unknown) {
          this.opts.onLog?.(`${this.laneTag} Official greeting WAV unreadable (${wavPath}): ${e instanceof Error ? e.message : String(e)}`)
        }
      }
    }

    // Cargar SOLO clips versionados `kore38b_*.pcm24k` (con respaldo solo-lectura `kore38_*.pcm24k` salvo `silence_nudge_es`,
    // ignorando siempre cualquier archivo viejo sin prefijo generado por `gemini-4-live`)
    for (const key of Object.keys(PREWARMED_CLIPS)) {
      if (this.ramClips.has(key)) continue
      const p = this.diskClipPath(key)
      if (fs.existsSync(p)) {
        const buf = fs.readFileSync(p)
        if (buf.length >= MIN_VALID_CLIP_BYTES) {
          this.ramClips.set(key, buf)
          continue
        }
      }
      if (CALM_PACE_CLIP_KEYS.has(key)) {
        // v1.6.35: jamás cargar versiones viejas aceleradas desde kore38_/vault/ para avisos de paciencia;
        // prewarmMissingClips los genera limpios bajo kore38d_ con ritmo calmo y división ES/EN nativa.
        continue
      }
      if (!POLITE_V2_CLIP_KEYS.has(key)) {
        const legacyP = this.legacyKore38DiskClipPath(key)
        if (fs.existsSync(legacyP)) {
          const buf = fs.readFileSync(legacyP)
          if (buf.length >= MIN_VALID_CLIP_BYTES) {
            this.ramClips.set(key, buf)
            continue
          }
        }
      }
      // También aprovechar si el clip pre-calentado ya existe en la Bóveda Local (`vault/{es,en}/<phoneHash>.pcm24k`)
      const pLang: KoreLang = PREWARMED_CLIP_LANG[key] || 'es'
      const vPath = this.vaultClipPath(pLang, computePhoneVaultHash(PREWARMED_CLIPS[key], pLang, this.voiceName))
      if (fs.existsSync(vPath)) {
        const buf = fs.readFileSync(vPath)
        if (buf.length >= MIN_VALID_CLIP_BYTES) {
          this.touchVaultClipMtime(vPath)
          this.ramClips.set(key, buf)
        }
      }
    }

    // Indexar Bóveda Local NVMe (`vault/{es,en}/<md5>.pcm24k`, hasta 5,000 clips) + legado `kore38b_dyn_*.pcm24k`
    // y pre-cargar en RAM los `MAX_DYNAMIC_RAM_CLIPS` (1,000) clips más recientes (`0–1 ms`).
    try {
      const candidates: Array<{ ramKey: string; full: string; mtimeMs: number }> = []
      for (const vLang of ['es', 'en'] as const) {
        const dir = this.vaultLangDir(vLang)
        if (!fs.existsSync(dir)) continue
        for (const name of fs.readdirSync(dir)) {
          if (!name.endsWith('.pcm24k')) continue
          const hash = name.slice(0, -'.pcm24k'.length)
          if (!/^[a-f0-9]{32}$/i.test(hash)) continue
          const full = path.join(dir, name)
          const vKey = this.vaultKey(vLang, hash)
          this.vaultDiskIndex.add(vKey)
          try {
            candidates.push({ ramKey: vKey, full, mtimeMs: fs.statSync(full).mtimeMs })
          } catch {
            candidates.push({ ramKey: vKey, full, mtimeMs: 0 })
          }
        }
      }
      const legacyDynFiles = fs
        .readdirSync(this.opts.cacheDir)
        .filter((f) => f.startsWith(DYNAMIC_DISK_PREFIX) && f.endsWith('.pcm24k'))
      for (const name of legacyDynFiles) {
        const hash = name.slice(DYNAMIC_DISK_PREFIX.length, -'.pcm24k'.length)
        if (!/^[a-f0-9]{32}$/i.test(hash)) continue
        const full = path.join(this.opts.cacheDir, name)
        try {
          candidates.push({ ramKey: hash, full, mtimeMs: fs.statSync(full).mtimeMs })
        } catch {
          candidates.push({ ramKey: hash, full, mtimeMs: 0 })
        }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
      for (const entry of candidates.slice(0, MAX_DYNAMIC_RAM_CLIPS)) {
        try {
          const buf = fs.readFileSync(entry.full)
          if (buf.length >= MIN_VALID_CLIP_BYTES) {
            this.dynamicRamCache.set(entry.ramKey, buf)
          }
        } catch {
          // noop
        }
      }
    } catch {
      // noop
    }

    const missingKeys = Object.keys(PREWARMED_CLIPS).filter((k) => !this.ramClips.has(k) && !CALM_PACE_CLIP_KEYS.has(k))
    if (missingKeys.length > 0 && (this.opts.supabaseClient || (this.opts.supabaseUrl && this.opts.supabaseServiceKey))) {
      await this.hydrateMissingClipsFromStorage(missingKeys)
    }

    this.opts.onLog?.(
      `${this.laneTag} Kore 3.8 Verbatim TTS v1.5.1 ready (${TTS_PRIMARY_MODEL}) | RAM fast-clips: ${this.ramClips.size}/${Object.keys(PREWARMED_CLIPS).length} | hotRAM: ${this.dynamicRamCache.size} | localVaultSSD: ${this.vaultDiskIndex.size}`
    )
  }

  private async hydrateMissingClipsFromStorage(missingKeys: string[]): Promise<void> {
    try {
      const sb =
        this.opts.supabaseClient ??
        createClient(this.opts.supabaseUrl!, this.opts.supabaseServiceKey!, {
          auth: { persistSession: false, autoRefreshToken: false },
        })
      let downloaded = 0
      for (const key of missingKeys) {
        const text = PREWARMED_CLIPS[key]
        const lang: KoreLang = PREWARMED_CLIP_LANG[key] || 'es'
        const storagePath = buildApprovedStoragePath(text, lang, this.voiceName)
        try {
          const dl = await Promise.race([
            sb.storage.from(STORAGE_BUCKET).download(storagePath),
            new Promise<{ data: null; error: { message: string } }>((resolve) =>
              setTimeout(() => resolve({ data: null, error: { message: 'storage_timeout' } }), 4_000)
            ),
          ])
          if (!dl.error && dl.data) {
            const wavBuf = Buffer.from(await dl.data.arrayBuffer())
            const pcm = parseWavToPcm24k(wavBuf)
            if (pcm.length >= MIN_VALID_CLIP_BYTES) {
              this.ramClips.set(key, pcm)
              try {
                writeFileAtomic(this.diskClipPath(key), pcm)
              } catch {
                // noop si disco solo-lectura
              }
              downloaded += 1
            }
          }
        } catch {
          // prewarmMissingClips generará el clip si no existe en Storage
        }
      }
      if (downloaded > 0) {
        this.opts.onLog?.(`${this.laneTag} Hydrated ${downloaded} approved Kore 3.8 clip(s) from Supabase Storage '${STORAGE_BUCKET}'`)
      }
    } catch (e: unknown) {
      this.opts.onLog?.(`${this.laneTag} Storage clip hydration skipped: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /** Pre-sintetiza y persiste atómicamente (`.tmp -> rename`) solo clips verificados de `gemini-3.8-flash-tts`. */
  public async prewarmMissingClips(): Promise<void> {
    for (const [key, text] of Object.entries(PREWARMED_CLIPS)) {
      if (this.ramClips.has(key)) continue
      const lang: KoreLang = PREWARMED_CLIP_LANG[key] || 'es'
      const isCalmClip = CALM_PACE_CLIP_KEYS.has(key)
      try {
        const bilingualSpec = BILINGUAL_SPLIT_PREWARM_PARTS[key]
        if (bilingualSpec) {
          const esRes = await this.synthesizeToBuffer(bilingualSpec.es, 'es', true)
          const enRes = await this.synthesizeToBuffer(bilingualSpec.en, 'en', true)
          const esTrim = trimTrailingSilencePcm24k(esRes.pcm)
          const enTrim = trimTrailingSilencePcm24k(enRes.pcm)
          const pitchEs = isVerifiedFemalePitch(esTrim, 24000, false)
          const pitchEn = isVerifiedFemalePitch(enTrim, 24000, false)
          // Compuerta anti-prisa: parte ES >= 0.80 s (38,400 B) y parte EN >= 1.00 s (48,000 B)
          if (
            esRes.completedNormally &&
            enRes.completedNormally &&
            esTrim.length >= 38_400 &&
            enTrim.length >= 48_000 &&
            pitchEs.ok &&
            pitchEn.ok
          ) {
            const pauseBuf = Buffer.alloc(Math.round(24000 * (bilingualSpec.pauseMs / 1000)) * 2)
            const combined = Buffer.concat([esTrim, pauseBuf, enTrim])
            writeFileAtomic(this.diskClipPath(key), combined)
            this.ramClips.set(key, combined)
            this.opts.onLog?.(
              `${this.laneTag} Cached calm bilingual Kore 3.8 clip '${key}' (ES=${(esTrim.length / 48000).toFixed(2)}s F0=${pitchEs.analysis.medianHz}Hz + ${bilingualSpec.pauseMs}ms + EN=${(enTrim.length / 48000).toFixed(2)}s F0=${pitchEn.analysis.medianHz}Hz = ${(combined.length / 48000).toFixed(2)}s @1.00x)`
            )
          } else {
            this.opts.onLog?.(
              `${this.laneTag} Prewarm bilingual '${key}' rejected (esBytes=${esTrim.length} pitchEs=${pitchEs.ok} enBytes=${enTrim.length} pitchEn=${pitchEn.ok})`
            )
          }
          continue
        }

        const { pcm, completedNormally } = await this.synthesizeToBuffer(text, lang, isCalmClip)
        const pitch = isVerifiedFemalePitch(pcm, 24000, false)
        if (completedNormally && pcm.length >= MIN_VALID_CLIP_BYTES && pitch.ok) {
          writeFileAtomic(this.diskClipPath(key), pcm)
          this.ramClips.set(key, pcm)
          this.opts.onLog?.(
            `${this.laneTag} Cached${isCalmClip ? ' calm' : ''} Kore 3.8 clip '${key}' (${(pcm.length / 48000).toFixed(2)}s, F0=${pitch.analysis.medianHz}Hz)`
          )
        } else {
          this.opts.onLog?.(
            `${this.laneTag} Prewarm '${key}' rejected (completed=${completedNormally}, bytes=${pcm.length}, pitchOk=${pitch.ok}, F0=${pitch.analysis.medianHz}Hz)`
          )
        }
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e)
        this.opts.onLog?.(`${this.laneTag} Prewarm '${key}' skipped: ${msg}`)
      }
    }
  }

  /**
   * Inicia el sincronizador bidireccional silencioso de Bóveda Local (v1.5.1):
   * - Corre únicamente cuando NO hay ningún vehículo ni audio activo (`!isBusy()`).
   * - Sube frases nuevas creadas localmente a `order-ready-tts/phone_v6/Kore/{es,en}/` y baja en lotes gentiles
   *   (`concurrency = 1`, `250 ms` de pausa) los `1,679+` audios pregrabados existentes + cualquier frase nueva en la nube.
   */
  public startVaultSyncLoop(isBusy: () => boolean): void {
    if (!this.opts.supabaseClient && !(this.opts.supabaseUrl && this.opts.supabaseServiceKey)) return
    this.vaultSyncStopped = false
    const scheduleNext = (delayMs: number) => {
      if (this.vaultSyncStopped) return
      if (this.vaultSyncTimer) clearTimeout(this.vaultSyncTimer)
      this.vaultSyncTimer = setTimeout(async () => {
        this.vaultSyncTimer = null
        if (this.vaultSyncStopped) return
        if (isBusy()) {
          scheduleNext(30_000)
          return
        }
        const res = await this.runVaultSyncCycleOnce(isBusy)
        const nextDelay = res.hasMoreToBackfill ? VAULT_SYNC_BACKFILL_DELAY_MS : VAULT_SYNC_IDLE_INTERVAL_MS
        scheduleNext(nextDelay)
      }, delayMs)
      this.vaultSyncTimer.unref()
    }
    scheduleNext(VAULT_SYNC_INITIAL_DELAY_MS)
  }

  public stopVaultSyncLoop(): void {
    this.vaultSyncStopped = true
    if (this.vaultSyncTimer) {
      clearTimeout(this.vaultSyncTimer)
      this.vaultSyncTimer = null
    }
  }

  public async runVaultSyncCycleOnce(
    isBusy: () => boolean,
    opts?: { maxDownloads?: number; maxUploads?: number }
  ): Promise<{ downloaded: number; uploaded: number; hasMoreToBackfill: boolean; pausedByCar: boolean }> {
    if (this.vaultSyncRunning || this.vaultSyncStopped) {
      return { downloaded: 0, uploaded: 0, hasMoreToBackfill: false, pausedByCar: false }
    }
    if (!this.opts.supabaseClient && !(this.opts.supabaseUrl && this.opts.supabaseServiceKey)) {
      return { downloaded: 0, uploaded: 0, hasMoreToBackfill: false, pausedByCar: false }
    }

    this.vaultSyncRunning = true
    let downloaded = 0
    let uploaded = 0
    let hasMoreToBackfill = false
    let pausedByCar = false
    const maxDl = opts?.maxDownloads ?? VAULT_DOWNLOAD_BATCH_LIMIT
    const maxUl = opts?.maxUploads ?? VAULT_UPLOAD_BATCH_LIMIT

    try {
      const sb =
        this.opts.supabaseClient ??
        createClient(this.opts.supabaseUrl!, this.opts.supabaseServiceKey!, {
          auth: { persistSession: false, autoRefreshToken: false },
        })

      // Fase A: Subir silenciosamente frases nuevas inventadas por esta Mini PC (para compartir con futuras sucursales)
      while (this.pendingUploadQueue.length > 0 && uploaded < maxUl) {
        if (this.vaultSyncStopped || isBusy()) {
          pausedByCar = true
          break
        }
        const item = this.pendingUploadQueue.shift()!
        const vKey = this.vaultKey(item.lang, item.hash)
        this.pendingUploadKeys.delete(vKey)
        const localPath = this.vaultClipPath(item.lang, item.hash)
        if (!fs.existsSync(localPath)) continue
        try {
          const pcm = fs.readFileSync(localPath)
          if (pcm.length < MIN_VALID_CLIP_BYTES) continue
          const wav = encodePcm24kToWav(pcm, 24000)
          const storagePath = `${PHONE_STORAGE_DIR}/${this.voiceName}/${item.lang}/${item.hash}.wav`
          const up = await Promise.race([
            sb.storage.from(STORAGE_BUCKET).upload(storagePath, wav, {
              contentType: 'audio/wav',
              cacheControl: '31536000',
              upsert: false,
            }),
            new Promise<{ error: { message: string } }>((resolve) =>
              setTimeout(() => resolve({ error: { message: 'upload_timeout' } }), 5_000)
            ),
          ])
          const errMsg = String(up.error?.message || '')
          if (!up.error || /already exists|duplicate|409/i.test(errMsg)) {
            uploaded += 1
          }
        } catch {
          // noop — nunca interrumpir por error transitorio de red
        }
        await new Promise((r) => setTimeout(r, VAULT_PER_FILE_PAUSE_MS))
      }

      // Fase B: Descargar silenciosamente todos los audios pregrabados faltantes de `order-ready-tts/phone_v6/Kore/{es,en}/`
      if (!pausedByCar && !this.vaultSyncStopped && this.vaultDiskIndex.size < MAX_VAULT_DISK_CLIPS) {
        outer: for (const vLang of ['es', 'en'] as const) {
          const folder = `${PHONE_STORAGE_DIR}/${this.voiceName}/${vLang}`
          for (let page = 0; page < 90; page++) {
            if (this.vaultSyncStopped || isBusy()) {
              pausedByCar = true
              break outer
            }
            const listed = await Promise.race([
              sb.storage.from(STORAGE_BUCKET).list(folder, {
                limit: 100,
                offset: page * 100,
                sortBy: { column: 'created_at', order: 'desc' },
              }),
              new Promise<{ data: null; error: { message: string } }>((resolve) =>
                setTimeout(() => resolve({ data: null, error: { message: 'list_timeout' } }), 5_000)
              ),
            ])
            if (listed.error || !Array.isArray(listed.data) || listed.data.length === 0) break

            for (const entry of listed.data) {
              const fname = String(entry.name || '')
              if (!fname.endsWith('.wav')) continue
              const hash = fname.slice(0, -'.wav'.length).toLowerCase()
              if (!/^[a-f0-9]{32}$/.test(hash)) continue
              const vKey = this.vaultKey(vLang, hash)
              if (this.vaultDiskIndex.has(vKey)) continue

              if (downloaded >= maxDl || this.vaultDiskIndex.size >= MAX_VAULT_DISK_CLIPS) {
                hasMoreToBackfill = this.vaultDiskIndex.size < MAX_VAULT_DISK_CLIPS
                break outer
              }
              if (this.vaultSyncStopped || isBusy()) {
                pausedByCar = true
                hasMoreToBackfill = true
                break outer
              }

              try {
                const dl = await Promise.race([
                  sb.storage.from(STORAGE_BUCKET).download(`${folder}/${fname}`),
                  new Promise<{ data: null; error: { message: string } }>((resolve) =>
                    setTimeout(() => resolve({ data: null, error: { message: 'dl_timeout' } }), 5_000)
                  ),
                ])
                if (!dl.error && dl.data) {
                  const wavBuf = Buffer.from(await dl.data.arrayBuffer())
                  const pcm = parseWavToPcm24k(wavBuf)
                  if (pcm.length >= MIN_VALID_CLIP_BYTES) {
                    this.saveToVault(vLang, hash, pcm, false)
                    downloaded += 1
                  }
                }
              } catch {
                // noop
              }
              await new Promise((r) => setTimeout(r, VAULT_PER_FILE_PAUSE_MS))
            }

            if (listed.data.length < 100) break
          }
        }
      }

      if (downloaded > 0 || uploaded > 0) {
        this.opts.onLog?.(
          `${this.laneTag} [VaultSync] +${downloaded} descargados, +${uploaded} subidos | Bóveda SSD=${this.vaultDiskIndex.size}/${MAX_VAULT_DISK_CLIPS} RAM=${this.dynamicRamCache.size}/${MAX_DYNAMIC_RAM_CLIPS}${hasMoreToBackfill ? ' (continuará en 90s)' : ' (100% al día)'}`
        )
      }
    } catch (e: unknown) {
      this.opts.onLog?.(`${this.laneTag} [VaultSync] ciclo omitido: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      this.vaultSyncRunning = false
    }

    return { downloaded, uploaded, hasMoreToBackfill, pausedByCar }
  }

  public hasRamClip(clipKey: string): boolean {
    return this.ramClips.has(clipKey)
  }

  public cancelCurrent(): void {
    this.activeCancelToken++
    if (this.activeAbortCtrl) {
      try {
        this.activeAbortCtrl.abort()
      } catch {
        // noop
      }
      this.activeAbortCtrl = null
    }
  }

  public async close(): Promise<void> {
    this.stopVaultSyncLoop()
    this.cancelCurrent()
  }

  /**
   * v1.6.34: Caché O(1) en RAM (WeakMap) del PCM ya procesado con trimTrailingSilencePcm24k + timeStretchWsolaPcm24k
   * para el speechRate actual. Elimina los 180-229 ms de CPU síncrona en cada hit de ram_cache/ssd_vault.
   */
  private getStretchedPcm24k(rawBuf: Buffer, rateOverride?: number): Buffer {
    const targetRate = rateOverride ?? this.speechRate
    const cached = this.stretchedClipCache.get(rawBuf)
    if (cached && cached.rate === targetRate) {
      return cached.buf
    }
    const trimmed = trimTrailingSilencePcm24k(rawBuf)
    const stretched = Math.abs(targetRate - 1.0) < 0.01 ? trimmed : timeStretchWsolaPcm24k(trimmed, targetRate, 24000)
    this.stretchedClipCache.set(rawBuf, { rate: targetRate, buf: stretched })
    return stretched
  }

  private emitStretchedPcmChunks(
    lane: KoreLaneNum,
    buf: Buffer,
    myToken: number
  ): { emitted: boolean; cancelled: boolean } {
    const CHUNK = 4800 // 100 ms @ 24 kHz PCM16 mono
    let emitted = false
    for (let off = 0; off < buf.length; off += CHUNK) {
      if (this.activeCancelToken !== myToken) {
        return { emitted, cancelled: true }
      }
      this.opts.onAudioChunk(lane, buf.subarray(off, Math.min(buf.length, off + CHUNK)))
      emitted = true
    }
    return { emitted, cancelled: this.activeCancelToken !== myToken }
  }

  private lookupDynamicOrVaultClip(
    phrase: string,
    lang: KoreLang
  ): { pcm: Buffer; source: 'ram_cache' | 'ssd_vault' } | null {
    if (!phrase || phrase.length > MAX_DYNAMIC_CACHE_CHARS) return null
    const prewarmKey = PREWARMED_KEY_BY_LOWER_TEXT.get(phrase.toLowerCase())
    if (prewarmKey && this.ramClips.has(prewarmKey)) {
      return { pcm: this.ramClips.get(prewarmKey)!, source: 'ram_cache' }
    }
    const vHash = computePhoneVaultHash(phrase, lang, this.voiceName)
    const vKey = this.vaultKey(lang, vHash)
    const legacyDynKey = this.dynamicCacheHash(phrase, lang)
    const ramHitKey = this.dynamicRamCache.has(vKey)
      ? vKey
      : this.dynamicRamCache.has(legacyDynKey)
        ? legacyDynKey
        : null
    if (ramHitKey) {
      const hit = this.dynamicRamCache.get(ramHitKey)!
      this.dynamicRamCache.delete(ramHitKey)
      this.dynamicRamCache.set(ramHitKey, hit)
      return { pcm: hit, source: 'ram_cache' }
    }
    if (this.vaultDiskIndex.has(vKey)) {
      try {
        const diskPath = this.vaultClipPath(lang, vHash)
        const diskBuf = fs.readFileSync(diskPath)
        if (diskBuf.length >= MIN_VALID_CLIP_BYTES) {
          this.touchVaultClipMtime(diskPath)
          this.promoteToDynamicRam(vKey, diskBuf)
          return { pcm: diskBuf, source: 'ssd_vault' }
        }
      } catch {
        this.vaultDiskIndex.delete(vKey)
      }
    }
    return null
  }

  private lookupOpenerClip(
    openerKey: string | null,
    openerText: string | null,
    lang: KoreLang
  ): { pcm: Buffer; source: 'ram_cache' | 'ssd_vault' } | null {
    if (openerKey && this.ramClips.has(openerKey)) {
      return { pcm: this.ramClips.get(openerKey)!, source: 'ram_cache' }
    }
    if (openerText) {
      const hit =
        this.lookupDynamicOrVaultClip(openerText, lang) ||
        this.lookupDynamicOrVaultClip(openerText.replace(/[,!.]+$/, '').trim(), lang)
      if (hit) return hit
    }
    return null
  }

  private lookupCoreClauseClip(
    core: string,
    coreBare: string,
    lang: KoreLang
  ): { pcm: Buffer; source: 'ram_cache' | 'ssd_vault' } | null {
    return (
      this.lookupDynamicOrVaultClip(core, lang) ||
      (coreBare && coreBare !== core ? this.lookupDynamicOrVaultClip(coreBare, lang) : null)
    )
  }

  /**
   * Si se sintetizó una frase completa con opener ("Muy bien, 3 tacos de buche.") porque el opener aún no estaba
   * en `ramClips`, intenta aislar la cláusula central buscando el valle de energía natural de la coma (200..850 ms)
   * para dejarla lista en `dynamicRamCache` con cero riesgo de truncamiento si hubo coarticulación continua.
   */
  private tryCacheExtractedCoreFromOpenerHead(
    headPcm: Buffer,
    core: string,
    coreBare: string,
    lang: KoreLang
  ): void {
    const totalSamples = headPcm.length >> 1
    const minSearchSample = Math.round(24000 * 0.16) // 160 ms
    const maxSearchSample = Math.min(totalSamples - Math.round(24000 * 0.22), Math.round(24000 * 0.62))
    const winSamples = Math.round(24000 * 0.03) // 30 ms valley
    if (maxSearchSample <= minSearchSample + winSamples) return

    // Verificar primero que el opener haya emitido sílaba sonora real antes de buscar la primera pausa de coma
    let seenOpenerVoice = false
    for (let s = 0; s + winSamples <= minSearchSample; s += 240) {
      let sumSq = 0
      for (let i = 0; i < winSamples; i++) {
        const v = headPcm.readInt16LE((s + i) * 2) / 32768
        sumSq += v * v
      }
      if (Math.sqrt(sumSq / winSamples) >= 0.025) {
        seenOpenerVoice = true
        break
      }
    }

    // Bloquear al PRIMER valle de coma (rms <= 0.0045) tras el opener, evitando caminar hasta oclusivas sordas (/t/, /k/, /p/) dentro del core ("dos [t]acos")
    let bestStart = -1
    let bestRms = Number.POSITIVE_INFINITY
    let inFirstCommaValley = false
    for (let s = minSearchSample; s + winSamples <= maxSearchSample; s += 240) {
      let sumSq = 0
      for (let i = 0; i < winSamples; i++) {
        const v = headPcm.readInt16LE((s + i) * 2) / 32768
        sumSq += v * v
      }
      const rms = Math.sqrt(sumSq / winSamples)
      if (rms >= 0.025) seenOpenerVoice = true
      if (!seenOpenerVoice) continue
      if (rms <= 0.0045) {
        inFirstCommaValley = true
        if (rms < bestRms) {
          bestRms = rms
          bestStart = s
        }
      } else if (inFirstCommaValley && rms >= 0.012) {
        // Salió de la primera pausa de coma hacia la primera palabra del core ("dos") -> detener búsqueda aquí!
        break
      }
    }
    if (bestStart < 0 || bestRms > 0.0045) return
    const zc = findNearestZeroCrossingPcm16(headPcm, totalSamples, bestStart + (winSamples >> 1), 72)
    const extracted = Buffer.from(headPcm.subarray(zc * 2))
    if (extracted.length < MIN_VALID_CLIP_BYTES) return
    if (!isVerifiedFemalePitch(extracted, 24000, false).ok) return
    const coreHash = computePhoneVaultHash(core, lang, this.voiceName)
    this.promoteToDynamicRam(this.vaultKey(lang, coreHash), extracted)
    if (coreBare && coreBare !== core) {
      const bareHash = computePhoneVaultHash(coreBare, lang, this.voiceName)
      this.promoteToDynamicRam(this.vaultKey(lang, bareHash), extracted)
    }
  }

  private emitBufferedPcm(
    lane: KoreLaneNum,
    rawBuf: Buffer,
    myToken: number,
    utteranceId: string,
    t0: number,
    modelUsed: string = 'ram_cache',
    rateOverride?: number,
    beforeFirstChunk?: () => boolean,
    alreadyStretched = false
  ): SpeakResult {
    const buf = alreadyStretched ? rawBuf : this.getStretchedPcm24k(rawBuf, rateOverride)
    if (!buf || buf.length === 0) {
      return { utteranceId, ttfaMs: -1, fromCache: true, cancelled: false, emittedAudio: false, modelUsed }
    }
    if (this.activeCancelToken !== myToken) {
      return { utteranceId, ttfaMs: 0, fromCache: true, cancelled: true, emittedAudio: false, modelUsed }
    }
    if (beforeFirstChunk && !beforeFirstChunk()) {
      return {
        utteranceId,
        ttfaMs: Date.now() - t0,
        fromCache: true,
        cancelled: true,
        emittedAudio: false,
        abortedPrePlayback: true,
        modelUsed,
      }
    }
    // v1.7.5 (Fix #10): Pre-abrir compuerta analógica VOX de HME J7 (-49 dBFS, 36ms + 12ms guarda) para cero micro-recorte de consonante inicial ("Got" / "Any" / "Anotado")
    this.opts.onAudioChunk(lane, HME_J7_VOX_WAKE_PRIMER_PCM24K)
    const { emitted, cancelled } = this.emitStretchedPcmChunks(lane, buf, myToken)
    if (cancelled) {
      return { utteranceId, ttfaMs: 0, fromCache: true, cancelled: true, emittedAudio: emitted, modelUsed }
    }
    if (this.activeCancelToken === myToken && emitted) {
      this.totalTurnsSpoken++
      this.opts.onUtteranceEnd(lane, utteranceId)
    }
    return {
      utteranceId,
      ttfaMs: Date.now() - t0,
      fromCache: true,
      cancelled: this.activeCancelToken !== myToken,
      emittedAudio: emitted,
      modelUsed,
    }
  }

  /**
   * v1.6.58 + v1.7.0: Pre-sintetiza y guarda en `dynamicRamCache` + `ssdVault` MIENTRAS la bocina drena el turno previo,
   * cacheando directamente la cláusula central canónica cuando el texto admite 3-part stitch (`ttfa <= 5 ms`).
   */
  public async prewarmPhraseInBackground(
    text: string,
    langHint?: KoreLang,
    clipKey?: string
  ): Promise<boolean> {
    const cleanText = String(text || '').replace(/\s+/g, ' ').trim()
    if (!cleanText) return false
    const exactPrewarmKey = clipKey || PREWARMED_KEY_BY_LOWER_TEXT.get(cleanText.toLowerCase())
    if (exactPrewarmKey && this.ramClips.has(exactPrewarmKey)) return true
    const lang = inferSpokenLang(cleanText, langHint)
    if (this.lookupDynamicOrVaultClip(cleanText, lang)) return true

    const threePart = !clipKey ? splitReplyForThreePartCacheStitch(cleanText, lang) : null
    const hasTailInRam = Boolean(threePart?.tailKey && this.ramClips.has(threePart.tailKey))
    const openerHit = threePart?.openerKey
      ? this.lookupOpenerClip(threePart.openerKey, threePart.openerText, lang)
      : null
    const canUseThreePartCore = Boolean(
      threePart?.openerKey && openerHit && (!threePart.tailKey || hasTailInRam)
    )
    if (canUseThreePartCore && threePart && this.lookupCoreClauseClip(threePart.core, threePart.coreBare, lang)) {
      return true
    }

    const stitch = !clipKey ? splitReplyForTwoPartCacheStitch(cleanText) : null
    const canStitchTail = Boolean(stitch && this.ramClips.has(stitch.tailKey))
    if (canStitchTail && stitch && this.lookupDynamicOrVaultClip(stitch.head, lang)) {
      return true
    }

    const textToPrewarm =
      canUseThreePartCore && threePart
        ? threePart.core
        : canStitchTail && stitch
          ? stitch.head
          : cleanText
    if (!textToPrewarm || textToPrewarm.length > MAX_DYNAMIC_CACHE_CHARS) return false
    const vHash = computePhoneVaultHash(textToPrewarm, lang, this.voiceName)
    const effectiveRate = getEffectivePlaybackRateForClip(this.speechRate, exactPrewarmKey, cleanText)
    const isCalmTurn = effectiveRate < this.speechRate || CALM_PACE_PHRASE_RE.test(cleanText)
    try {
      const synth = await this.synthesizeToBuffer(textToPrewarm, lang, isCalmTurn)
      if (!synth.completedNormally || synth.pcm.length < MIN_VALID_CLIP_BYTES) return false
      const trimmed = trimTrailingSilencePcm24k(synth.pcm)
      if (trimmed.length < MIN_VALID_CLIP_BYTES) return false
      if (!isVerifiedFemalePitch(trimmed, 24000, false).ok) return false
      this.saveToVault(lang, vHash, trimmed, true)
      if (canUseThreePartCore && threePart && threePart.coreBare !== threePart.core) {
        const bareHash = computePhoneVaultHash(threePart.coreBare, lang, this.voiceName)
        this.promoteToDynamicRam(this.vaultKey(lang, bareHash), trimmed)
      }
      return true
    } catch {
      return false
    }
  }

  /**
   * Reproduce en `lane` 100% verbatim respetando presupuesto total `<= 14 s < 18 s` watchdog.
   * Implementa Contract `AB-1` (`onBeforeFirstAudioChunk` + `abortedPrePlayback`) y ensamblado 3-part `< 5 ms`.
   */
  public async speak(
    lane: KoreLaneNum,
    text: string,
    opts?: SpeakOptions
  ): Promise<SpeakResult> {
    const t0 = Date.now()
    const deadlineMs = t0 + TTS_SPEAK_TOTAL_BUDGET_MS
    const utteranceId = opts?.utteranceId || `utt-L${lane}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    // Cancelar cualquier stream previo en curso en este carril antes de empezar el nuevo
    if (this.activeAbortCtrl) {
      try {
        this.activeAbortCtrl.abort()
      } catch {
        // noop
      }
      this.activeAbortCtrl = null
    }
    const myToken = ++this.activeCancelToken

    const cleanText = String(text || '').replace(/\s+/g, ' ').trim()
    if (!cleanText && !(opts?.clipKey && this.ramClips.has(opts.clipKey))) {
      return { utteranceId, ttfaMs: -1, fromCache: false, cancelled: false, emittedAudio: false }
    }

    let firstChunkGateChecked = false
    let prePlaybackAborted = false
    const checkFirstChunkGate = (fromCache: boolean, source: string): boolean => {
      if (this.activeCancelToken !== myToken) return false
      if (firstChunkGateChecked) return !prePlaybackAborted
      firstChunkGateChecked = true
      if (opts?.onBeforeFirstAudioChunk) {
        const allow = opts.onBeforeFirstAudioChunk({
          lane,
          utteranceId,
          fromCache,
          source,
        })
        if (allow === false) {
          prePlaybackAborted = true
          return false
        }
      }
      return true
    }

    // Ruta 1 (0–2 ms): Clip pre-calentado oficial en RAM (por clipKey explícito o coincidencia exacta de texto!)
    const exactPrewarmKey = opts?.clipKey || PREWARMED_KEY_BY_LOWER_TEXT.get(cleanText.toLowerCase())
    const effectiveRate = getEffectivePlaybackRateForClip(this.speechRate, exactPrewarmKey, cleanText)
    const isCalmTurn = effectiveRate < this.speechRate || CALM_PACE_PHRASE_RE.test(cleanText)
    if (exactPrewarmKey && this.ramClips.has(exactPrewarmKey)) {
      return this.emitBufferedPcm(
        lane,
        this.ramClips.get(exactPrewarmKey)!,
        myToken,
        utteranceId,
        t0,
        'ram_cache',
        effectiveRate,
        () => checkFirstChunkGate(true, 'ram_cache')
      )
    }

    const lang = inferSpokenLang(cleanText, opts?.lang)

    // Ruta 2a/2b (0–3 ms RAM / SSD NVMe local — CERO viaje a la nube!): coincidencia exacta completa
    const exactHit = this.lookupDynamicOrVaultClip(cleanText, lang)
    if (exactHit) {
      return this.emitBufferedPcm(
        lane,
        exactHit.pcm,
        myToken,
        utteranceId,
        t0,
        exactHit.source,
        effectiveRate,
        () => checkFirstChunkGate(true, exactHit.source)
      )
    }

    // Ruta 2c (v1.7.0 — < 5 ms 3-Part & 2-Part Zero-Crossing Compositional Slot Stitcher):
    // [Opener ("Muy bien,")] + 55ms + [Core Clause ("3 tacos de buche.")] + 95ms + [Tail ("¿Algo más?")]
    const threePart = !opts?.clipKey ? splitReplyForThreePartCacheStitch(cleanText, lang) : null
    const stitchLang: KoreLang = threePart?.lang ?? lang
    const tailPcmRaw =
      threePart?.tailKey && this.ramClips.has(threePart.tailKey)
        ? this.ramClips.get(threePart.tailKey)!
        : null
    const tailSatisfied = !threePart?.tailKey || tailPcmRaw !== null
    const openerHit = threePart?.openerKey
      ? this.lookupOpenerClip(threePart.openerKey, threePart.openerText, stitchLang)
      : null

    if (threePart && tailSatisfied) {
      // Intento A: 3-Part (o 2-Part Opener + Core) con cláusula central canónica en RAM/NVMe
      if (threePart.openerKey && openerHit) {
        const coreHit = this.lookupCoreClauseClip(threePart.core, threePart.coreBare, stitchLang)
        if (coreHit) {
          const opStretched = this.getStretchedPcm24k(openerHit.pcm, effectiveRate)
          const coreStretched = this.getStretchedPcm24k(coreHit.pcm, effectiveRate)
          let stitched = splicePcm24kZeroCrossingCosine(opStretched, coreStretched, STITCH_OPENER_GAP_MS, 24000)
          const stitchSource = tailPcmRaw ? 'ram_stitch_3part' : 'ram_stitch_2part'
          if (tailPcmRaw) {
            const tailStretched = this.getStretchedPcm24k(tailPcmRaw, effectiveRate)
            stitched = splicePcm24kZeroCrossingCosine(stitched, tailStretched, STITCH_TAIL_GAP_MS, 24000)
          }
          return this.emitBufferedPcm(
            lane,
            stitched,
            myToken,
            utteranceId,
            t0,
            stitchSource,
            effectiveRate,
            () => checkFirstChunkGate(true, stitchSource),
            true
          )
        }
      }

      // Intento B: 2-Part clásico Head + Tail (cuando el head completo ya existe en RAM/NVMe)
      if (tailPcmRaw) {
        const headHit = this.lookupDynamicOrVaultClip(threePart.head, stitchLang)
        if (headHit) {
          const headStretched = this.getStretchedPcm24k(headHit.pcm, effectiveRate)
          const tailStretched = this.getStretchedPcm24k(tailPcmRaw, effectiveRate)
          const stitched = splicePcm24kZeroCrossingCosine(headStretched, tailStretched, STITCH_TAIL_GAP_MS, 24000)
          return this.emitBufferedPcm(
            lane,
            stitched,
            myToken,
            utteranceId,
            t0,
            'ram_stitch',
            effectiveRate,
            () => checkFirstChunkGate(true, 'ram_stitch'),
            true
          )
        }
      }
    }

    // Ruta 3: Streaming HTTPS SSE verbatim sobre `gemini-3.8-flash-tts` -> respaldo `gemini-3.8-flash-lite-tts`
    // Si Opener (y Tail opcional) están en RAM, sintetiza SOLO la cláusula central canónica (core), guardándola
    // en bóveda para desbloquear al instante TODAS las combinaciones futuras de [Opener rotado + Core + Tail rotado]!
    const streamCoreOnly = Boolean(threePart && threePart.openerKey && openerHit && tailSatisfied)
    const canStitchTailOnStream = Boolean(threePart && threePart.tailKey && tailPcmRaw)
    const textToStream = streamCoreOnly && threePart
      ? threePart.core
      : canStitchTailOnStream && threePart
        ? threePart.head
        : cleanText
    const prependOpenerStretched =
      streamCoreOnly && openerHit ? this.getStretchedPcm24k(openerHit.pcm, effectiveRate) : undefined

    const synthLang: KoreLang = (streamCoreOnly || canStitchTailOnStream) ? stitchLang : lang
    const vHash =
      textToStream.length <= MAX_DYNAMIC_CACHE_CHARS
        ? computePhoneVaultHash(textToStream, synthLang, this.voiceName)
        : null

    const attempts = this.buildCandidatePairs()
    for (let i = 0; i < attempts.length; i++) {
      if (this.activeCancelToken !== myToken) {
        return { utteranceId, ttfaMs: -1, fromCache: false, cancelled: true, emittedAudio: false }
      }
      const remainingMs = deadlineMs - Date.now()
      if (remainingMs < 1_500) break

      const { model, key } = attempts[i]
      const res = await this.streamVerbatimAttempt({
        lane,
        model,
        apiKey: key,
        text: textToStream,
        lang: synthLang,
        myToken,
        t0,
        deadlineMs,
        rateOverride: effectiveRate,
        calmPace: isCalmTurn,
        prependStretchedPcm: prependOpenerStretched,
        beforeFirstAudioChunk: (srcModel) => checkFirstChunkGate(false, srcModel),
      })

      if (res.abortedPrePlayback || prePlaybackAborted) {
        if (
          vHash &&
          model === TTS_PRIMARY_MODEL &&
          res.completedCleanly &&
          res.fullPcm.length >= MIN_VALID_CLIP_BYTES &&
          isVerifiedFemalePitch(res.fullPcm, 24000, false).ok
        ) {
          this.saveToVault(synthLang, vHash, res.fullPcm, true)
        }
        return {
          utteranceId,
          ttfaMs: res.ttfaMs >= 0 ? res.ttfaMs : Date.now() - t0,
          fromCache: false,
          cancelled: true,
          emittedAudio: false,
          abortedPrePlayback: true,
          modelUsed: model,
        }
      }

      if (this.activeCancelToken !== myToken) {
        return {
          utteranceId,
          ttfaMs: res.ttfaMs,
          fromCache: false,
          cancelled: true,
          emittedAudio: res.emittedAudio,
          modelUsed: model,
        }
      }

      if (res.emittedAudio) {
        let modelTag = streamCoreOnly ? `${model}+ram_stitch_3part` : model
        if (canStitchTailOnStream && tailPcmRaw) {
          const tailStretched = this.getStretchedPcm24k(tailPcmRaw, effectiveRate)
          const tailWithGap = buildGapPrefixedTailPcm24k(tailStretched, STITCH_TAIL_GAP_MS, 24000)
          const tailRes = this.emitStretchedPcmChunks(lane, tailWithGap, myToken)
          if (tailRes.cancelled) {
            return {
              utteranceId,
              ttfaMs: res.ttfaMs,
              fromCache: false,
              cancelled: true,
              emittedAudio: true,
              modelUsed: streamCoreOnly ? `${model}+ram_stitch_3part` : `${model}+ram_stitch`,
            }
          }
          if (!streamCoreOnly) modelTag = `${model}+ram_stitch`
        }
        this.lastModelUsed = model
        this.totalTurnsSpoken++
        this.opts.onUtteranceEnd(lane, utteranceId)
        if (
          vHash &&
          model === TTS_PRIMARY_MODEL &&
          res.completedCleanly &&
          res.fullPcm.length >= MIN_VALID_CLIP_BYTES &&
          isVerifiedFemalePitch(res.fullPcm, 24000, false).ok
        ) {
          this.saveToVault(synthLang, vHash, res.fullPcm, true)
          if (streamCoreOnly && threePart && threePart.coreBare !== threePart.core) {
            const bareHash = computePhoneVaultHash(threePart.coreBare, synthLang, this.voiceName)
            this.promoteToDynamicRam(this.vaultKey(synthLang, bareHash), res.fullPcm)
          } else if (!streamCoreOnly && threePart?.openerKey) {
            this.tryCacheExtractedCoreFromOpenerHead(res.fullPcm, threePart.core, threePart.coreBare, synthLang)
          }
        }
        return {
          utteranceId,
          ttfaMs: res.ttfaMs,
          fromCache: false,
          cancelled: false,
          emittedAudio: true,
          modelUsed: modelTag,
        }
      }

      this.opts.onLog?.(`${this.laneTag} ${model} attempt ${i + 1}/${attempts.length} failed (${res.failReason || 'no_audio'})`)
    }

    return { utteranceId, ttfaMs: -1, fromCache: false, cancelled: false, emittedAudio: false }
  }

  private buildCandidatePairs(): Array<{ model: string; key: string }> {
    const now = Date.now()
    const isSingleKey = this.keyPool.length <= 1
    const readyKeys = this.keyPool.filter((k) => isSingleKey || (this.keyCooldownUntil.get(k) || 0) <= now)
    const keys = readyKeys.length > 0 ? readyKeys : this.keyPool
    const pairs: Array<{ model: string; key: string }> = []
    // Primario SIEMPRE `gemini-3.8-flash-tts` (hasta 2 intentos si es llave única)
    for (const k of keys) {
      pairs.push({ model: TTS_PRIMARY_MODEL, key: k })
    }
    if (isSingleKey && keys[0]) {
      pairs.push({ model: TTS_PRIMARY_MODEL, key: keys[0] })
    }
    // Respaldo secundario: `gemini-3.8-flash-lite-tts` con compuerta femenina estricta
    for (const k of keys) {
      pairs.push({ model: TTS_FALLBACK_MODEL, key: k })
    }
    return pairs
  }

  private async streamVerbatimAttempt(params: {
    lane: KoreLaneNum
    model: string
    apiKey: string
    text: string
    lang: KoreLang
    myToken: number
    t0: number
    deadlineMs: number
    rateOverride?: number
    calmPace?: boolean
    prependStretchedPcm?: Buffer
    beforeFirstAudioChunk?: (model: string) => boolean
  }): Promise<{
    emittedAudio: boolean
    abortedPrePlayback?: boolean
    ttfaMs: number
    completedCleanly: boolean
    fullPcm: Buffer
    failReason?: string
  }> {
    const {
      lane,
      model,
      apiKey,
      text,
      lang,
      myToken,
      t0,
      deadlineMs,
      rateOverride,
      calmPace,
      prependStretchedPcm,
      beforeFirstAudioChunk,
    } = params
    const isLite = model.includes('lite')
    const ctrl = new AbortController()
    this.activeAbortCtrl = ctrl

    const totalBudgetMs = Math.max(1_500, deadlineMs - Date.now())
    let watchdogReason = ''
    let ttfaTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      watchdogReason = `ttfa_timeout_${TTS_TTFA_WATCHDOG_MS}ms`
      ctrl.abort()
    }, Math.min(TTS_TTFA_WATCHDOG_MS, totalBudgetMs))
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    const hardTimer = setTimeout(() => {
      watchdogReason = `hard_budget_${totalBudgetMs}ms`
      ctrl.abort()
    }, totalBudgetMs)

    const armIdleWatchdog = () => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        watchdogReason = `chunk_idle_${TTS_CHUNK_IDLE_WATCHDOG_MS}ms`
        ctrl.abort()
      }, TTS_CHUNK_IDLE_WATCHDOG_MS)
    }

    const cleanupTimers = () => {
      if (ttfaTimer) {
        clearTimeout(ttfaTimer)
        ttfaTimer = null
      }
      if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
      clearTimeout(hardTimer)
      if (this.activeAbortCtrl === ctrl) {
        this.activeAbortCtrl = null
      }
    }

    let ttfaMs = -1
    let emittedAudio = false
    let abortedPrePlayback = false
    let sawFinishStop = false
    let sawSseError = false
    let rejectedPitch = false
    const allPcmParts: Buffer[] = []
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null

    try {
      const stylePrompt = calmPace ? getCalmDriveThruStylePrompt(lang) : getDriveThruStylePrompt(lang)
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: {
            'x-goog-api-key': apiKey,
            'Content-Type': 'application/json',
          },
          signal: ctrl.signal,
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text, speech_metadata: { style: stylePrompt } }] }],
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voiceName } },
              },
            },
          }),
        }
      )

      if (!res.ok || !res.body) {
        const errBody = await res.text().catch(() => '')
        if (this.keyPool.length > 1 && (res.status === 429 || res.status >= 500 || res.status === 401 || res.status === 403)) {
          this.keyCooldownUntil.set(apiKey, Date.now() + (res.status === 429 ? 20_000 : 45_000))
        }
        return {
          emittedAudio: false,
          ttfaMs: -1,
          completedCleanly: false,
          fullPcm: Buffer.alloc(0),
          failReason: `http_${res.status}:${errBody.slice(0, 120)}`,
        }
      }

      reader = res.body.getReader()
      const decoder = new TextDecoder()
      let sseBuf = ''
      let isFirstChunk = true
      let wavDataRemainingBytes: number | null = null
      let carryByte: Buffer | null = null
      let hasVerifiedFemale = false
      let pendingChunks: Buffer[] = []
      let pendingBytes = 0
      const requiredPreVerify = isLite ? PRE_VERIFY_LITE_BYTES : PRE_VERIFY_FLASH_BYTES
      const streamWsola = new StreamingWsolaPcm24k(rateOverride ?? this.speechRate, 24000)

      const rawEmitChunk = (buf: Buffer) => {
        if (buf.length === 0 || this.activeCancelToken !== myToken || abortedPrePlayback) return
        let outBuf = buf
        if (!emittedAudio) {
          if (beforeFirstAudioChunk && !beforeFirstAudioChunk(model)) {
            abortedPrePlayback = true
            ttfaMs = Date.now() - t0
            if (!sawFinishStop) ctrl.abort()
            return
          }
          if (prependStretchedPcm && prependStretchedPcm.length > 0) {
            outBuf = splicePcm24kZeroCrossingCosine(prependStretchedPcm, buf, STITCH_OPENER_GAP_MS, 24000)
          }
          this.opts.onAudioChunk(lane, HME_J7_VOX_WAKE_PRIMER_PCM24K)
        }
        if (ttfaMs < 0) ttfaMs = Date.now() - t0
        emittedAudio = true
        this.opts.onAudioChunk(lane, outBuf)
      }
      const eofTrimmer = new StreamingEofSilenceTrimmerPcm24k(
        rawEmitChunk,
        SSE_EOF_SILENCE_TRIM_RMS,
        Boolean(prependStretchedPcm && prependStretchedPcm.length > 0)
      )
      const emitChunk = (buf: Buffer) => {
        if (buf.length === 0 || this.activeCancelToken !== myToken || abortedPrePlayback) return
        eofTrimmer.push(buf)
      }
      const emitStretched = (rawPcm: Buffer) => {
        if (rawPcm.length === 0 || this.activeCancelToken !== myToken || abortedPrePlayback) return
        const out = streamWsola.push(rawPcm)
        if (out.length > 0) emitChunk(out)
      }

      const parseSseLine = (line: string): Buffer | null => {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) return null
        const jsonStr = trimmed.slice(5).trim()
        if (!jsonStr) return null
        if (jsonStr === '[DONE]') {
          sawFinishStop = true
          return null
        }
        try {
          const parsed = JSON.parse(jsonStr) as {
            error?: unknown
            candidates?: Array<{
              finishReason?: string
              content?: { parts?: Array<{ inlineData?: { data?: string } }> }
            }>
          }
          if (parsed?.error) {
            sawSseError = true
            return null
          }
          const cand = parsed?.candidates?.[0]
          if (cand?.finishReason === 'STOP') {
            sawFinishStop = true
          } else if (cand?.finishReason && cand.finishReason !== 'STOP') {
            sawSseError = true
          }
          const b64 = cand?.content?.parts?.find((p) => p?.inlineData?.data)?.inlineData?.data
          return b64 ? Buffer.from(b64, 'base64') : null
        } catch {
          return null
        }
      }

      const processRawChunk = (input: Buffer): boolean => {
        let raw = input
        if (isFirstChunk) {
          isFirstChunk = false
          if (ttfaTimer) {
            clearTimeout(ttfaTimer)
            ttfaTimer = null
          }
          if (raw.length >= 44 && raw.subarray(0, 4).toString('ascii') === 'RIFF' && raw.subarray(8, 12).toString('ascii') === 'WAVE') {
            let off = 12
            let stripped = false
            while (off + 8 <= raw.length) {
              const id = raw.subarray(off, off + 4).toString('ascii')
              const sz = raw.readUInt32LE(off + 4)
              if (id === 'data') {
                if (sz > 0 && sz < 0x10000000) wavDataRemainingBytes = sz
                raw = raw.subarray(off + 8)
                stripped = true
                break
              }
              const adv = 8 + sz + (sz % 2)
              if (adv <= 0 || off + adv <= off) break
              off += adv
            }
            if (!stripped) raw = raw.subarray(44)
          }
        }
        // Defensa contra chunks C2PA/SynthID al final de stream WAV (evita estallido de ruido 0.9999)
        if (wavDataRemainingBytes !== null) {
          if (wavDataRemainingBytes <= 0) return true
          if (raw.length > wavDataRemainingBytes) raw = raw.subarray(0, wavDataRemainingBytes)
          wavDataRemainingBytes -= raw.length
        }
        const metaIdx = raw.indexOf('trainedAlgorithmicMedia')
        if (metaIdx >= 0) {
          const jumbIdx = raw.indexOf('jumb')
          const cutAt = jumbIdx >= 0 && jumbIdx < metaIdx ? jumbIdx : Math.max(0, metaIdx - 64)
          if (cutAt <= 0) return true
          raw = raw.subarray(0, cutAt)
        }
        if (carryByte) {
          raw = Buffer.concat([carryByte, raw])
          carryByte = null
        }
        if (raw.length % 2 !== 0) {
          carryByte = raw.subarray(raw.length - 1)
          raw = raw.subarray(0, raw.length - 1)
        }
        if (raw.length === 0) return true

        allPcmParts.push(raw)

        if (!hasVerifiedFemale) {
          pendingChunks.push(raw)
          pendingBytes += raw.length
          if (pendingBytes >= requiredPreVerify) {
            const candidate = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingBytes)
            const gate = isVerifiedFemalePitch(candidate, 24000, isLite)
            if (gate.analysis.voicedFrames < 8 && pendingBytes < MAX_PRE_VERIFY_BYTES) {
              return true
            }
            if (!gate.ok) {
              this.opts.onLog?.(
                `${this.laneTag} Pitch gate rejected ${model} (F0=${gate.analysis.medianHz}Hz, p25=${gate.analysis.p25Hz}Hz, lowMale=${gate.analysis.lowMaleRatio})`
              )
              rejectedPitch = true
              return false
            }
            hasVerifiedFemale = true
            pendingChunks = []
            pendingBytes = 0
            emitStretched(candidate)
          }
          return true
        }

        emitStretched(raw)
        return true
      }

      while (true) {
        if (this.activeCancelToken !== myToken) break
        const { done, value } = await reader.read()
        if (done) break
        armIdleWatchdog()

        sseBuf += decoder.decode(value, { stream: true })
        const lines = sseBuf.split('\n')
        sseBuf = lines.pop() || ''

        for (const line of lines) {
          const chunk = parseSseLine(line)
          if (!chunk || chunk.length === 0) continue
          if (!processRawChunk(chunk)) break
        }
        if (rejectedPitch || sawSseError || abortedPrePlayback || this.activeCancelToken !== myToken) break
      }

      if (!rejectedPitch && !sawSseError && !abortedPrePlayback && this.activeCancelToken === myToken) {
        sseBuf += decoder.decode()
        if (sseBuf.trim()) {
          for (const tailLine of sseBuf.split('\n')) {
            const tail = parseSseLine(tailLine)
            if (tail && tail.length > 0 && !processRawChunk(tail)) break
          }
        }
        // Si la frase fue corta (< requiredPreVerify bytes), verificar y emitir el bloque acumulado
        if (!rejectedPitch && !hasVerifiedFemale && pendingBytes > 0) {
          const candidate = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingBytes)
          const gate = isVerifiedFemalePitch(candidate, 24000, isLite)
          if (gate.ok) {
            hasVerifiedFemale = true
            emitStretched(candidate)
          } else {
            rejectedPitch = true
          }
        }
        if (!rejectedPitch && hasVerifiedFemale && this.activeCancelToken === myToken) {
          const tail = streamWsola.flush()
          if (tail.length > 0) emitChunk(tail)
          eofTrimmer.finishAtEof()
          const trimmedMs = eofTrimmer.getTrimmedMs()
          if (trimmedMs >= 60) {
            this.opts.onLog?.(`${this.laneTag} Trimmed ${trimmedMs}ms trailing SSE silence at EOF`)
          }
        }
      }

      const rawFullPcm = allPcmParts.length > 0 ? Buffer.concat(allPcmParts) : Buffer.alloc(0)
      const fullPcm = rawFullPcm.length > 0 ? trimTrailingEofSilencePcm24k(rawFullPcm, SSE_EOF_SILENCE_TRIM_RMS) : rawFullPcm
      return {
        emittedAudio,
        abortedPrePlayback: abortedPrePlayback || undefined,
        ttfaMs,
        completedCleanly: sawFinishStop && !sawSseError && !rejectedPitch && !watchdogReason,
        fullPcm,
        failReason: abortedPrePlayback
          ? 'aborted_pre_playback'
          : rejectedPitch
            ? 'male_pitch_rejected'
            : sawSseError
              ? 'sse_error'
              : watchdogReason || (emittedAudio ? undefined : 'empty_audio'),
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      return {
        emittedAudio,
        abortedPrePlayback: abortedPrePlayback || undefined,
        ttfaMs,
        completedCleanly: false,
        fullPcm: Buffer.alloc(0),
        failReason: abortedPrePlayback ? 'aborted_pre_playback' : watchdogReason || msg,
      }
    } finally {
      cleanupTimers()
      if (reader) {
        await reader.cancel().catch(() => null)
      }
    }
  }

  /** Pre-sintetiza un clip completo en memoria usando exclusivamente `gemini-3.8-flash-tts` verbatim. */
  private async synthesizeToBuffer(
    text: string,
    lang: KoreLang,
    calmPace = false
  ): Promise<{ pcm: Buffer; completedNormally: boolean }> {
    const apiKey = this.keyPool[0]
    if (!apiKey) return { pcm: Buffer.alloc(0), completedNormally: false }

    const stylePrompt = calmPace ? getCalmDriveThruStylePrompt(lang) : getDriveThruStylePrompt(lang)
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${TTS_PRIMARY_MODEL}:generateContent`,
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(TTS_PREWARM_TIMEOUT_MS),
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text, speech_metadata: { style: stylePrompt } }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voiceName } },
            },
          },
        }),
      }
    )
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`Prewarm HTTP ${res.status}: ${errText.slice(0, 140)}`)
    }
    const json = (await res.json()) as {
      candidates?: Array<{
        finishReason?: string
        content?: { parts?: Array<{ inlineData?: { data?: string } }> }
      }>
    }
    const cand = json.candidates?.[0]
    const b64 = cand?.content?.parts?.find((p) => p?.inlineData?.data)?.inlineData?.data
    if (!b64) return { pcm: Buffer.alloc(0), completedNormally: false }

    let raw: Buffer = Buffer.from(b64, 'base64')
    if (raw.length >= 44 && raw.subarray(0, 4).toString('ascii') === 'RIFF') {
      const parsed = parseWavToPcm24k(raw)
      raw = parsed.length > 0 ? parsed : raw.subarray(44)
    }
    if (raw.length % 2 !== 0) raw = raw.subarray(0, raw.length - 1)
    return {
      pcm: raw,
      completedNormally: !cand?.finishReason || cand.finishReason === 'STOP',
    }
  }
}

export { TTS_STREAM_MODELS }
