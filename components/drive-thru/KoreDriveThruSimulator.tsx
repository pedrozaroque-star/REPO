/**
 * @module components/drive-thru/KoreDriveThruSimulator
 * @description Simulador "Kore Drive-Thru" (pestaña `kore` de `/drive-thru`). Un gerente habla por el
 *   micrófono del navegador como si fuera el cliente en el carro y la asistente de voz Kore
 *   (Gemini Live API, modelo `gemini-4-live` con respaldo `gemini-3.8-live`, voz `Kore`/`Zephyr`/`Aoede`) le toma la orden con el menú
 *   y los precios reales de la tienda, mientras se arma un ticket en vivo (live ticket).
 *
 * @businessRules
 * - SIMULACIÓN: NADA se envía a Toast POS ni a cocina (la llave Toast no tiene `orders:write`).
 *   La UI lo indica con un badge permanente.
 * - Solo tiendas con Drive-Thru (`stores.has_drive_thru = true`: hoy #3 West Covina, #6 LA Central,
 *   #10 La Puente, #12 Norwalk, #14 Lynwood, #15 South Gate). El API de Kore usa `stores.id` numérico.
 * - Roles: manager / supervisor / admin (lo protege la página con ProtectedRoute y el backend).
 *   Al montar se lee `teg_user` de `localStorage`: los roles globales (`admin`, `administrador`,
 *   `supervisor`, `regional_manager`) ven las 6 sucursales Drive-Thru; los roles por sucursal
 *   (`manager`, `general_manager`, `gerente`) ven únicamente las tiendas Drive-Thru incluidas en su
 *   `store_id` / `store_scope`, seleccionando la primera permitida ANTES de pedir el historial.
 *   Si un gerente solo tiene una sucursal sin Drive-Thru (p. ej. #1 Rialto), se muestra aviso
 *   bilingüe (`drive_thru.kore_no_dt_access`), se deshabilita el inicio y no se disparan 403/422.
 * - Las herramientas (tools) de Kore se ejecutan con el motor puro `applyKoreTool`
 *   (`lib/drive-thru-kore-order.ts`): `add_item`, `add_items` (lote), `update_item`, `remove_item`,
 *   `get_order`, `search_menu`, `confirm_order`, `cancel_order` y `end_session` (cierre automático
 *   del auto tras confirmar y despedir sin cortar el audio de Kore); mientras que
 *   `register_driver_pickup` cruza EN TIEMPO REAL contra `POST /api/drive-thru/kore/driver-lookup`
 *   (`fetchOffPremiseOrders` de Blindaje Delivery + envío a **Ventana 2 / Window 2**), con timeout
 *   seguro de 4.5 s y degradación automática a `applyKoreTool` local si la red tarda o falla.
 * - Banco de voz pregrabada instantánea (`<25 ms`, cero doble voz): precarga en RAM (`Float32Array`)
 *   los clips bilingües `Kore 3.8` (`GET /api/drive-thru/kore/fast-clips`) minados sobre los tickets
 *   históricos reales de Drive-Thru (`toast_ticket_consumption_snapshots` + `dt_orders`), reproduce
 *   al instante la bienvenida inicial (`initialGreetingClips` + `clientContent` `turnComplete: false`),
 *   las aclaraciones/confirmaciones (`matchKoreFastClipForToolOutcome`) silenciando el turno tardío de
 *   Gemini (`suppressGeminiTurnAudioRef`), y las despedidas finales (`isTerminalSendoff`).
 * - Cambio instantáneo de idioma (`ES <-> EN`): detecta en tiempo real sobre `interimInputTranscription`
 *   e `inputTranscription` (`detectKoreSpokenLanguage`) si el cliente habla en inglés (o español),
 *   actualiza al instante `sessionMetaRef.current.lang`, inyecta `lang` en todas las llamadas a herramientas
 *   (`applyKoreTool` + `/api/drive-thru/kore/driver-lookup`), habilita los botones `ES / EN` en caliente
 *   y cuenta con red de seguridad silenciosa al terminar el turno (`!playbackRef.current?.isActive`).
 * - Intervención automática de cajera por Headset (`A1` — Fase 15): detecta en `<15 ms` cuando la
 *   cajera abre su línea del headset por cualquiera de 3 vías automáticas — (1) señal física `HME EOS|HD J1,2`
 *   (`/A1 Talk` vía Web Serial `CTS` o interfaz/tecla HID `F9`), (2) voz sostenida en micrófono o Canal 2
 *   estéreo de cajera (`KoreCashierChannelMonitor`), o (3) frase inequívoca de cajera en `inputTranscription`
 *   (`detectKoreCashierVerbalTakeoverCue`) — más botón de respaldo manual. Al activarse, silencia la voz y
 *   herramientas de Kore al instante (`KORE_HUMAN_TAKEOVER_OBSERVER_CUE`), mantiene viva al 100% la
 *   transcripción (`role: 'cashier'` vs `'customer'`) con Smart Latch para el resto del auto (o hasta
 *   presionar `Devolver turno a Kore`) y guarda todo para el autoaprendizaje continuo.
 * - Anti-ruido y modos de voz: incluye `KoreNoiseGate` opcional por umbral RMS (`0.008`, ataque `64 ms`,
 *   pre-roll `192 ms`, hangover `512 ms`, sostenimiento adaptativo en ralentí hasta `0.028`) para ignorar TV/motor
 *   sin recortar inicios de frase ni pausas breves, piso anti-eco calibrado (`0.028` / `0.036` sin AEC), y modo Push-to-Talk.
 * - Telemetría de latencia: mide en vivo `ms` desde el fin de voz del cliente hasta el primer chunk
 *   PCM de Kore (`avgLatencyMs`, `p95LatencyMs`, `bargeInCount`, `sessionKind`) y lo envía al guardar.
 * - Totales en centavos enteros con `computeKoreTotals` y moneda USD (`$0.00` en `driver_pickup`).
 * - Tope de seguridad de 8 minutos por sesión (KORE_SESSION_CAP_SEC).
 * - Al terminar (confirmada / cancelada / abandonada) se guarda la simulación en
 *   `dt_kore_sim_sessions` vía `/api/drive-thru/kore/sessions`, se muestra el historial reciente y
 *   se integra `KoreLearningPanel` (`/api/drive-thru/kore/learning`) para criterios y reglas aprendidas.
 *
 * @dataFlow
 * 1. GET `/api/stores` → tiendas con Drive-Thru (id numérico + external_id UUID).
 * 2. Click "Iniciar": AudioContext (gesto del usuario) → getUserMedia (echoCancellation,
 *    noiseSuppression, autoGainControl) → AudioWorklet PCM16 16 kHz (`kore-audio.ts`).
 * 3. POST `/api/drive-thru/kore/session` {storeId, lang} → {token efímero, wsUrl, setup, menu, store}.
 * 4. `new WebSocket(wsUrl)` (endpoint `BidiGenerateContentConstrained?access_token=…`) → envía
 *    `{setup}` → espera `setupComplete` → `realtimeInput.text` (señal de llegada del carro).
 * 5. Micrófono → `realtimeInput.audio` (base64, `audio/pcm;rate=16000`); pausa → `audioStreamEnd`.
 * 6. Servidor → `serverContent.modelTurn.parts[].inlineData` (PCM16 24 kHz) → cola gapless;
 *    `interrupted` → vacía la cola (barge-in); `inputTranscription` / `outputTranscription` →
 *    conversación en vivo; `toolCall` → cola asíncrona serializada (`driver-lookup` en vivo para
 *    `register_driver_pickup` o `applyKoreTool` local) → `toolResponse`; `toolCallCancellation`
 *    → aborta/deshace las acciones canceladas si fueron las últimas; `goAway` → aviso visible.
 * 7. Fin → limpieza total (socket, tracks, worklet, AudioContext) → POST sessions → GET historial.
 *
 * @notes
 * - Los handlers del WebSocket se crean una vez por sesión: SOLO leen refs (nunca estado de React)
 *   para evitar cierres obsoletos (stale closures). `genRef` invalida flujos asíncronos viejos
 *   (p. ej. si el usuario termina mientras se pide el token).
 * - El medidor de nivel del mic se pinta directo al DOM (sin re-render a ~31 fps).
 * - `ws.binaryType = 'arraybuffer'`: Gemini Live manda frames binarios con JSON UTF-8.
 * - Las herramientas son `behavior: 'BLOCKING'` (el modelo espera la respuesta); si el backend
 *   declarara alguna `NON_BLOCKING`, se agrega `scheduling: 'WHEN_IDLE'` a su respuesta.
 * - Al desmontar con una sesión viva se intenta guardar como "abandonada" con `fetch keepalive`.
 * - Usa audífonos: el eco del altavoz puede provocar que Kore se interrumpa sola.
 * - Dual-Lane Stereo Split (`L=J7 Carril 1` / `R=J16 Carril 2` sobre una sola `Behringer UFO202-BK`): inicializa el canal
 *   aislado por pestaña/ventana (`?lane=1` -> `'left'`, `?lane=2` -> `'right'`, `?lane=both` -> `'both'` y `sessionStorage`,
 *   nunca `localStorage`), pide captura estéreo sin DSP (`echoCancellation: false`, `channelCount: { ideal: 2 }`) con
 *   `channelCountMode: 'max'` + `channelInterpretation: 'discrete'`, silencia a `0.0` (`-∞ dB`) el canal opuesto y alerta si `inputChannels < 2`.
 * - [2026-12-11] Blindaje forense 61 pruebas + `fdb665ef`: `scheduling: 'SILENT'` en `NON_BLOCKING` si Kore ya preguntó/habló,
 *   espaciado automático `joinKoreTranscriptDelta`, filtro de eco/alucinación tardía >3s (`isKoreSelfEchoOrStaleHallucination`),
 *   nudge + auto-cierre por inactividad 100% en idioma activo (`40 s` / `85 s`), sellado post-`end_session` sin mezcla de carros,
 *   guardado resiliente con `savedSessionRef` + bytes UTF-8 `keepalive` + botón reintentar, `KorePlaybackBargeInGuard` calibrado
 *   sobre piso de Noise Gate + perfil `noAec`, `stereoStream` en `stereo_right`, y drenado PCM de cajera durante silencios VAD.
 * - [2026-12-12] Voz alegre y ágil Drive-Thru: selector de voz (`Kore` / `Zephyr` / `Aoede`, persistido en `localStorage`
 *   solo tras mount para 0 hydration mismatch) + selector de ritmo de voz en vivo (`1.00×` / `1.06×` / `1.12×`, default `1.06×`)
 *   conectado a `KorePlaybackQueue.setPlaybackRate()`. Para 100% consistencia vocal, cuando `voiceName !== 'Kore'` se omiten
 *   los Fast Clips pregrabados de `Kore` (saludo, aclaraciones y despedidas) para que Gemini Live hable toda la sesión con una sola voz.
 * - [2026-12-14] Ingeniería DSP HME & Máquinas de Estado Deterministas: filtro `KoreVoiceBandFilter` (110–3800 Hz),
 *   cierre determinista de turno con `{ realtimeInput: { audioStreamEnd: true } }` (10 bloques post-hangover y anti-colapso >= 9.5 s
 *   en tráfico diurno), pico vocal sin decaimiento de hangover + piso anti-acompañante `clamp(primaryPeak * 0.24, 0.013, 0.025)`,
 *   prioridad `customer_hold` en peticiones explícitas (`A11`), saludo `KORE_SEEDED_GREETING_CUE` fonéticamente neutral ES/EN,
 *   coordinación `NON_BLOCKING` anti-amputación (`>= 4` palabras), supresión de Fast Clips `item_ack` en multi-tool / repartidor híbrido
 *   (`A20`) y prioridad `ebt_cancel_go_inside` (`A19`), bloqueo de carne suelta (`clarify_dish_type`, `a2abad85`), escudo determinista
 *   anti-confirmación fantasma en `turnComplete` (`d82f6d51`, `A01`, `e3079b73`, `A20`), techo `learnedEchoRms = 0.135` en `noAec`
 *   durante playback activo + `240 ms` de cola del poste HME, y sincronización `BroadcastChannel` + `DCD/RI` para `COM3` Dual-Lane.
 * - [2026-12-14 Ronda 2] Cierre de 5 micro-residuos de certificación a ciegas: preservación de `lastCompletedKoreTurnTextRef`
 *   + `buildKoreToolContextText` en herramientas `NON_BLOCKING` (`af73d90f`), auto-switch `ES -> EN` en pedidos sin verbo inicial
 *   (`5bab69b2`, `d82f6d51`), bloqueo `clarify_dish_type` ante modificador huérfano con carrito vacío `0` líneas (`a2abad85`),
 *   nudge correctivo `unbacked_verbal_add_recovery` ante promesa verbal sin `toolCall` (`A12`, `e03b7c02`) + deduplicación
 *   `SILENT` en 2.º `toolCall` `NON_BLOCKING` antes de que Kore hable (`A14`, `A15`, `A17`), y AGC vocal suave HME en `handleMicChunk`.
 * - [2026-12-14 Fix 6c12c7fd] Cierre forense de simulación móvil: ampliación de `KORE_ASKED_MEAT_CONTEXT_RE` ("indicar la carne",
 *   "otra carne", "no manejamos tripa") + memoria de platillo previo en `isBareMeatFragmentWithoutDishContext`, liberación inmediata
 *   de `wasHoldSuppressed` obsoleto ante pedido directo del cliente ("Quiero un sope."), limpieza de `suppressGeminiTurnAudioRef` en
 *   barge-in post-Fast-Clip y deduplicación de llamadas `update_item` idénticas dentro del mismo lote.
 * - [2026-12-15 Blindaje Forense DSP, Cero Doble Voz BLOCKING & Mini PC 24/7] Separación `rawBandRms` (pre-AGC) vs `pcm`
 *   post-AGC en `handleMicChunk` con tope `KORE_HME_NO_AEC_MAX_LEARNED_ECHO_RMS = 0.075` y restauración `snapshotAgcState`
 *   cuando `bgStep.suppressed === true`; `consumePendingOnsetAndReset()` al salir de `echoWindowActive` (`0` sílabas
 *   amputadas en `240–360 ms`); supresión total de Fast Clips no terminales en lotes con tools `BLOCKING` (`HALLAZGO-A`)
 *   y de `isTerminalSendoff` si Gemini ya habló en vivo (`SIM-05`); reset automático `lang = 'es'` por llegada de vehículo
 *   (`Orden 1239 / #46`); `resolveJ1VehiclePresenceAction` con `prev === null`, `useWakeLock`, reconexión exponencial
 *   del canal Realtime Host, ahorro de `288` WAVs en modo espejo puro `?cashier=1`, `buildKoreReconnectContextSummary`
 *   con `[lineId]`/notas/`driverPickup` + `goAway` diferido y atribución limpia de rol cliente en `manual_button`.
 * - [2026-12-17 Fix 08202155 — Guardia Anti-Traslape del Re-Saludo 15 s / Nudge de Inactividad] `shouldTriggerKoreInactivityNudge`
 *   mide el silencio real desde el fin del último audio de Kore (`lastKorePlaybackEndedMsRef`, evitando que el saludo de 6 s
 *   recorte la ventana de 15 s a 9 s) y bloquea el nudge cuando el micrófono detectó voz sostenida (`>= 3` bloques) en los
 *   últimos `4 s` (`KORE_IDLE_NUDGE_MIC_SPEECH_GUARD_MS`), impidiendo hablar encima del cliente mientras termina su frase.
 * - [2026-12-17 Fix Voz Suave #6 LA Central (`f4bf4582`, `99e1ca35`, `3454d2f5`, `faecd96c`)] Recorte de silencio final en Fast Clips
 *   (`decodeKoreFastClipVariant` a `16 ms`), reducción del puente `koreModelStreamingRef` (`450 -> 160 ms`), liberación anticipada
 *   `postPlaybackLineCleared` tras `64 ms` de silencio real en línea HME (evita tragarse `"No, that's it."` / `"Solamente."` / `"No."`
 *   / `"Es todo."` al responder rápido) y techo `KORE_HME_NO_AEC_MAX_LEARNED_ECHO_RMS = 0.155` para tolerar `+8 dB` en micrófono USB.
 */
'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import {
    Mic, MicOff, PhoneCall, PhoneOff, Headphones, Loader2, AlertTriangle, Volume2, Car,
    History, RefreshCw, ShieldAlert, Bot, User, Wrench, X, Radio, Info, Gauge, Sliders, Truck, Zap,
    ChevronDown, ChevronUp, Search, ExternalLink, Maximize2
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { useWakeLock } from '@/lib/use-wake-lock'
import SurpriseLoader from '@/components/SurpriseLoader'
import { CANONICAL_CUSTOMER_STORES_BY_ID, formatCustomerGreetingTarget, formatCustomerStoreName } from '@/lib/customer-store-names'
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'
import {
    KORE_HUMAN_TAKEOVER_OBSERVER_CUE,
    applyKoreTool,
    buildKoreHumanTakeoverReleaseCue,
    computeKoreTotals,
    createKoreOrderState,
    customerAskedOrderTotal,
    detectKoreCashierVerbalTakeoverCue,
    detectKoreSpokenLanguage,
    isKoreClosingSendoffText,
    type KoreCashierInterventionMeta,
    type KoreCashierTriggerSource,
    type KoreDriverPickup,
    type KoreMenuItem,
    type KoreOrderState,
    type KoreSessionKind,
} from '@/lib/drive-thru-kore-order'
import {
    detectKoreCustomerHoldRequest,
    detectKoreInCarCompanionConsultation,
    detectKoreThirdLanguage,
    endsWithDanglingClauseConnector,
    findUnfulfilledSessionOrderCategories,
    hasUnresolvedCompoundOrderItems,
    isCustomerResumingFromHold,
    isDanglingIncompleteOrderFragment,
    isExplicitBaseLanguageSwitchRequest,
    isLikelyBackgroundMediaSpeech,
    isLikelyKoreSelfEchoTranscript,
    isNonLatinNoiseTranscript,
    matchesThirdLanguageScript,
    shouldBlockUnconfirmedCancelOrder,
    type KoreThirdLanguageCode,
    type KoreThirdLanguageMatch,
} from '@/lib/kore-shared-speech'
import {
    KORE_FAST_CLIP_SPECS,
    matchKoreFastClipForToolOutcome,
    type KoreFastClipCategory,
    type KoreFastClipMatch,
} from '@/lib/drive-thru-kore-fast-match'
import {
    KORE_CAPTURE_PROCESSOR,
    KORE_CHUNK_SAMPLES,
    KORE_DEFAULT_NOISE_GATE_RMS,
    KORE_DEFAULT_PLAYBACK_RATE,
    KORE_INPUT_SAMPLE_RATE,
    KORE_NOISE_GATE_FLOOR_MULTIPLIER,
    KoreCashierChannelMonitor,
    KoreHeadsetSignalMonitor,
    KoreNoiseGate,
    KorePlaybackQueue,
    KoreTurnEndVadTracker,
    KoreVoiceBandFilter,
    base64ToBytes,
    buildLanePlaybackFrames,
    bytesToBase64,
    clampKorePlaybackRate,
    computeKoreLatencyStats,
    decodePcm16ToFloat32,
    isKoreWebSerialSupported,
    loadKoreCaptureWorklet,
    mixPcm16Buffers,
    parsePcmRate,
    playLaneTestTone,
    type KoreCaptureChannelMode,
    type KoreLaneAudioChannel,
    type KoreLatencyStats,
} from './kore-audio'
import KoreLiveTicket, { formatUsdCents } from './KoreLiveTicket'
import KoreNativeSimulatorPanel from './KoreNativeSimulatorPanel'
import KoreLearningPanel from './KoreLearningPanel'
import KoreCashierFullscreenBoard from './KoreCashierFullscreenBoard'
import KoreNativeControlCard from './KoreNativeControlCard'
import { createClient } from '@/lib/supabase-client'
import {
    buildKoreLiveBroadcastSnapshot,
    buildKoreLiveLaneChannelName,
    KORE_LIVE_BROADCAST_EVENT_CONTROL,
    KORE_LIVE_BROADCAST_EVENT_REQUEST,
    KORE_LIVE_BROADCAST_EVENT_SNAPSHOT,
    resolveKoreLaneNumberFromAudioChannel,
    type KoreLiveBroadcastSnapshot,
    type KoreLiveControlPayload,
} from '@/lib/kore-live-broadcast'

// ─────────────────────────────────────────────────────────
// Constantes
// ─────────────────────────────────────────────────────────

/** Tope de seguridad por sesión (8 minutos). */
const KORE_SESSION_CAP_SEC = 8 * 60
/** Tiempo máximo para recibir `setupComplete` tras abrir el socket. */
const SETUP_TIMEOUT_MS = 15000
/** Tiempo máximo para cruzar órdenes de repartidor con Blindaje Delivery antes de fallback local. */
export const KORE_DRIVER_LOOKUP_TIMEOUT_MS = 4500
/** Colchón natural tras terminar audio de despedida cuando Kore invocó `end_session` explícito. */
export const KORE_AUTO_END_EXPLICIT_CUSHION_MS = 650
/** Silencio de respaldo tras enviar el auto a ventanilla (`isKoreClosingSendoffText`) sin pregunta abierta (`2.2 s` fluido, cancelable si el cliente habla). */
export const KORE_AUTO_END_SENDOFF_CUSHION_MS = 2200

export type KoreAutoEndMode = 'none' | 'explicit_tool' | 'confirmed_sendoff'

/**
 * Determina el colchón de cierre automático al concluir el turno de Kore (`turnComplete === true`):
 * - `'explicit_tool'` (`end_session`) -> `650 ms` tras vaciar todo el audio de `KorePlaybackQueue`.
 * - `'confirmed_sendoff'` (orden confirmada/cancelada + despedida a ventanilla sin `?`) -> `3200 ms`.
 * - En cualquier otro caso -> `null` (la sesión permanece abierta).
 */
export function evaluateKoreTurnCompleteAutoEnd(params: {
    currentMode: KoreAutoEndMode
    orderStatus: KoreOrderState['status']
    lastKoreText: string
}): number | null {
    if (params.currentMode === 'explicit_tool') {
        return KORE_AUTO_END_EXPLICIT_CUSHION_MS
    }
    if (
        (params.currentMode === 'none' || params.currentMode === 'confirmed_sendoff') &&
        (params.orderStatus === 'confirmed' || params.orderStatus === 'cancelled') &&
        isKoreClosingSendoffText(params.lastKoreText)
    ) {
        return KORE_AUTO_END_SENDOFF_CUSHION_MS
    }
    return null
}
/** Piso RMS mínimo de barge-in en modo VAD mientras Kore habla sin AGC (bloquea eco/chispazos sin tragarse "Un flan" a 0.032+). */
export const KORE_LOCAL_CLIP_ECHO_RMS_FLOOR = 0.028
/** Segundo refresco automático del panel de aprendizaje tras terminar `after()` en backend. */
export const KORE_POST_SAVE_LEARNING_REFRESH_MS = 3500

export const KORE_BARGE_IN_MIN_CONSECUTIVE_CHUNKS = 4
export const KORE_BARGE_IN_THRESHOLD_MULTIPLIER = 1.15
export const KORE_BARGE_IN_MAX_THRESHOLD_RMS = 0.048
/** Piso RMS reducido en modo `noAec` cuando Kore NO emite audio activo fuera de la cola acústica de 140 ms (no bloquea finales suaves del conductor). */
export const KORE_BARGE_IN_NO_AEC_FLOOR_RMS = 0.014
/** Piso RMS activo en modo `noAec` mientras Kore emite audio o dentro de los `140 ms` de retorno acústico del poste HME. */
export const KORE_BARGE_IN_NO_AEC_ACTIVE_ECHO_FLOOR_RMS = 0.030
export const KORE_BARGE_IN_NO_AEC_MAX_THRESHOLD_RMS = 0.062
/** Cola acústica física del poste exterior HME con Caja Negra Zulkit (`90 ms`; medido en 4 WAVs reales que el eco cae a `0.0001` en `<= 96 ms`). */
export const KORE_HME_POST_ECHO_TAIL_SEC = 0.09
/** Tope máximo del piso de auto-eco aprendido del poste HME (en unidades `rawBandRms` pre-AGC) en modo `noAec: true` (tolera hasta `+8 dB` en Windows Capture sin auto-barge-in). */
export const KORE_HME_NO_AEC_MAX_LEARNED_ECHO_RMS = 0.155
/** Margen multiplicador sobre `learnedEchoRms` exigido junto con `>= 6` bloques para barge-in real del conductor sobre rebote HME. */
export const KORE_HME_NO_AEC_ECHO_MARGIN_MULTIPLIER = 1.22
export const KORE_BARGE_IN_PRE_ONSET_CHUNKS = 7
/** Ventana máxima (ms) tras un barge-in local sobre voz viva de Gemini para descartar paquetes modelTurn en vuelo previos a sc.interrupted. */
export const KORE_LIVE_BARGE_IN_RTT_SHIELD_MS = 480
/** Cooldown (ms) entre cortes asistidos por transcripción ante monólogos de TV/YouTube en vivo. */
export const KORE_TRANSCRIPT_TV_CUT_COOLDOWN_MS = 1500
/** Bloques consecutivos sobre `bargeInThreshold` exigidos para cancelar un `autoEnd` con socket aún abierto. */
export const KORE_AUTO_END_CANCEL_CONSECUTIVE_CHUNKS = 3
/** Ventana (ms) tras un arranque truncado o conector colgante ("Hola. Quiero", "...hablar con el") para continuación suave. */
export const KORE_CONTINUATION_GRACE_WINDOW_MS = 3000
/** Bloques consecutivos requeridos en modo continuación suave (2 × 32 ms = 64 ms). */
export const KORE_CONTINUATION_GRACE_MIN_CHUNKS = 2
/** Umbral RMS reducido en continuación suave (`Math.min(bargeInThreshold, 0.024)`) para retomar palabra en 64 ms bloqueando eco 0.018. */
export const KORE_CONTINUATION_GRACE_RMS_THRESHOLD = 0.024
/** Duración (ms) del modo espera silencioso cuando el cliente pide tiempo ("espérame, estoy pensando", "no me apresures"). */
export const KORE_CUSTOMER_HOLD_STANDBY_MS = 45_000
/** Duración (ms) de paciencia silenciosa cuando el hablante principal consulta a un acompañante en cabina (hombre/mujer/niño). */
export const KORE_COMPANION_CONSULTATION_HOLD_MS = 18_000
/** Tiempo (ms) de silencio inicial sin que el cliente haya hablado aún antes de hacer un re-saludo cálido (evita dejarlo 40 s esperando si no oyó el primer saludo: Incidente Orden 1257). */
export const KORE_INITIAL_SILENCE_REGREET_MS = 15_000
/** Tiempo (ms) de silencio real sin voz del cliente (cuando ya empezó a hablar) antes de enviar un recordatorio breve en el idioma activo. */
export const KORE_IDLE_NUDGE_MS = 40_000
/** Tiempo (ms) de silencio real antes de cerrar automáticamente la sesión (evita sesiones zombi de 8 min como fdb665ef). */
export const KORE_IDLE_AUTO_END_MS = 85_000
/** Tiempo (ms) de silencio real tras confirmar una orden antes de cerrar automáticamente si el auto ya avanzó. */
export const KORE_IDLE_AUTO_END_CONFIRMED_MS = 55_000
/** Margen mínimo (ms) tras voz activa sostenida en el micrófono antes de disparar un nudge de inactividad (evita hablar encima del cliente mientras llega inputTranscription: Incidente 08202155). */
export const KORE_IDLE_NUDGE_MIC_SPEECH_GUARD_MS = 4_000

/** Evalúa de forma pura si procede disparar el re-saludo inicial (15 s) o el recordatorio de inactividad (40 s) sin pisar la voz del cliente. */
export function shouldTriggerKoreInactivityNudge(params: {
    nowMs: number
    lastRealCustomerActivityMs: number
    lastKorePlaybackEndedMs: number
    lastSustainedCustomerSpeechMs: number
    customerNeverSpokeYet: boolean
    idleNudgeAlreadySent: boolean
}): {
    shouldSend: boolean
    effectiveIdleMs: number
    targetNudgeMs: number
    suppressedByRecentMicSpeech: boolean
} {
    const targetNudgeMs = params.customerNeverSpokeYet ? KORE_INITIAL_SILENCE_REGREET_MS : KORE_IDLE_NUDGE_MS
    const baselineMs = Math.max(params.lastRealCustomerActivityMs, params.lastKorePlaybackEndedMs)
    const effectiveIdleMs = Math.max(0, params.nowMs - baselineMs)
    const suppressedByRecentMicSpeech =
        params.lastSustainedCustomerSpeechMs > 0 &&
        params.nowMs - params.lastSustainedCustomerSpeechMs < KORE_IDLE_NUDGE_MIC_SPEECH_GUARD_MS
    const shouldSend =
        !params.idleNudgeAlreadySent && !suppressedByRecentMicSpeech && effectiveIdleMs >= targetNudgeMs
    return { shouldSend, effectiveIdleMs, targetNudgeMs, suppressedByRecentMicSpeech }
}

/** Une un fragmento incremental de transcripción insertando espacio tras puntuación de cierre (`centavos.Su` -> `centavos. Su`) sin romper decimales ni subpalabras. */
export function joinKoreTranscriptDelta(existing: string, delta: string): string {
    if (!existing) return delta
    if (!delta) return existing
    const prevLast = existing[existing.length - 1]
    const nextFirst = delta[0]
    if (
        (prevLast === '.' || prevLast === '!' || prevLast === '?') &&
        /[A-Za-zÁÉÍÓÚÜÑáéíóúüñ¿¡]/.test(nextFirst)
    ) {
        return `${existing} ${delta}`
    }
    if (
        (prevLast === '!' || prevLast === '?') &&
        /[0-9$]/.test(nextFirst)
    ) {
        return `${existing} ${delta}`
    }
    return existing + delta
}

const DANGLING_KORE_SNAPSHOT_TAIL_RE =
    /\b(?:el|la|los|las|un|una|unos|unas|de|del|al|con|sin|para|por|y|e|o|u|que|the|a|an|of|with|without|for|to|and|or)\s*[,;:\-–—]*$/i

const FALSE_PREMATURE_ACK_IN_SNAPSHOT_RE =
    /\b(?:list[oa]s?|perfecto|anotad[oa]s?|agregad[oa]s?|agregu[eé]|le\s+(?:pongo|agrego|anoto|puse)|se\s+l[oa]s?\s+(?:pongo|agrego|anoto)|claro[,!\s]+(?:un[oa]?|dos|tres|cuatro|cinco|el|la|los|las)|got\s+it|added|i['’]?(?:ve\s+added|ll\s+add|m\s+adding)|putting\s+down)\b/i

/** Detecta si Kore comenzó a confirmar prematuramente en voz alta antes de recibir `ok: false` de la herramienta `NON_BLOCKING`. */
export function hasFalsePrematureConfirmationInSnapshot(koreTurnTextSnapshot: string): boolean {
    const clean = String(koreTurnTextSnapshot ?? '').trim()
    if (!clean) return false
    if (/[?¿]/.test(clean)) return false
    return FALSE_PREMATURE_ACK_IN_SNAPSHOT_RE.test(clean)
}

/**
 * Calcula el `scheduling` seguro (`SILENT` vs `WHEN_IDLE`) para una respuesta `NON_BLOCKING`:
 * - Si ya sonó un Fast Clip local (`fastClipPlayed === true`), devuelve `'SILENT'`.
 * - Si NO sonó Fast Clip (`fastClipPlayed !== true`), JAMÁS devuelve `'SILENT'` sobre fragmentos truncados de 1–3 palabras
 *   (`"las mulitas"`, `"dos burritos"`, `"quedo lista. Y para los"`) para no amputarle la frase a Kore: devuelve `'SILENT'`
 *   únicamente cuando `response.ok === true`, no hay guías/ítems pendientes y `koreTurnTextSnapshot` contiene una confirmación
 *   completa (`>= 4` palabras con contenido léxico y sin preposición/artículo colgante).
 * - Si `response.ok === false` y Kore había empezado a decir falsamente *"Listo / Perfecto, le pongo..."*, fuerza `'WHEN_IDLE'`
 *   para recuperación inmediata sin dejar una confirmación fantasma.
 */
export function computeKoreNonBlockingScheduling(params: {
    toolName: string
    response: Record<string, unknown>
    koreAlreadySpokeThisTurn: boolean
    koreTurnTextSnapshot: string
    fastClipPlayed?: boolean
    /** `true` cuando en el mismo turno de cliente ya se envió/agendó una continuación `WHEN_IDLE` o `BLOCKING` antes de que Kore hable. */
    priorContinuationScheduledInTurn?: boolean
}): 'SILENT' | 'WHEN_IDLE' {
    const {
        toolName,
        response,
        koreAlreadySpokeThisTurn,
        koreTurnTextSnapshot,
        fastClipPlayed = false,
        priorContinuationScheduledInTurn = false,
    } = params
    if (fastClipPlayed) return 'SILENT'
    const itemTool =
        toolName === 'add_item' ||
        toolName === 'add_items' ||
        toolName === 'update_item' ||
        toolName === 'remove_item'
    if (!koreAlreadySpokeThisTurn) {
        if (priorContinuationScheduledInTurn && itemTool && response.ok === true) {
            const hasDirectItemClarification =
                response.needs_clarification === true ||
                response.needs_salsa_choice === true ||
                response.needs_size_choice === true ||
                response.needs_condiment_or_salsa_question === true
            if (!hasDirectItemClarification) {
                return 'SILENT'
            }
        }
        return 'WHEN_IDLE'
    }
    if (!itemTool) return 'WHEN_IDLE'
    const cleanSnap = String(koreTurnTextSnapshot ?? '').trim()
    const spokenWords = cleanSnap.split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w))
    const hasCompleteSpokenPhrase =
        spokenWords.length >= 4 && !DANGLING_KORE_SNAPSHOT_TAIL_RE.test(cleanSnap)

    if (response.ok === true) {
        const hasPendingGuidance =
            response.needs_clarification === true ||
            response.needs_salsa_choice === true ||
            response.needs_size_choice === true ||
            response.needs_condiment_or_salsa_question === true ||
            (Array.isArray(response.unfulfilled_session_items) && response.unfulfilled_session_items.length > 0)
        if (hasPendingGuidance) return 'WHEN_IDLE'
        return hasCompleteSpokenPhrase ? 'SILENT' : 'WHEN_IDLE'
    }

    if (hasFalsePrematureConfirmationInSnapshot(cleanSnap)) {
        return 'WHEN_IDLE'
    }
    const errCode = typeof response.error_code === 'string' ? response.error_code : ''
    const alreadyAskedCompleteQuestion = hasCompleteSpokenPhrase && /[?¿]/.test(cleanSnap)
    if (
        alreadyAskedCompleteQuestion &&
        (errCode === 'clarify_regular_or_super' || errCode === 'ambiguous_item') &&
        /\b(?:regular(?:es)?|s[uú]per|super)\b/i.test(cleanSnap)
    ) {
        return 'SILENT'
    }
    if (
        alreadyAskedCompleteQuestion &&
        errCode === 'clarify_drink_size' &&
        /\b(?:median[oa]s?|grandes?|chicas?|gal[oó]n|medium|large|small|gallon|tama[ñn]o|size)\b/i.test(cleanSnap)
    ) {
        return 'SILENT'
    }
    return 'WHEN_IDLE'
}

/** Determina si un `error_code` de herramienta corresponde a una aclaración pendiente del cliente (no a un alta/modificación). */
export function isKoreClarificationErrorCode(errorCode: unknown): boolean {
    if (typeof errorCode !== 'string') return false
    const code = errorCode.trim().toLowerCase()
    if (!code) return false
    return (
        code.startsWith('clarify_') ||
        code.startsWith('needs_') ||
        code === 'ambiguous_item' ||
        code === 'missing_required_modifiers' ||
        code === 'incomplete_customer_utterance' ||
        code === 'confirm_whole_order_cancel_first' ||
        code === 'customer_asked_menu_question'
    )
}

/** Formatea la etiqueta de log para herramientas con `ok: false` (jamás "Agregó"/"Added" ni "Modificó"/"Updated"). */
export function formatKoreFailedToolLogLabel(params: {
    errorCode?: unknown
    clarifyLabel: string
    blockedLabel: string
}): string {
    return isKoreClarificationErrorCode(params.errorCode) ? params.clarifyLabel : params.blockedLabel
}

/**
 * Determina si un `serverContent.interrupted = true` corresponde a un barge-in REAL del cliente:
 * exige que Kore estuviera hablando activamente y que el cliente haya hablado por encima (evita falsos `barge_in_count`
 * cuando Gemini emite `interrupted` interno en transiciones de turno o llamadas `NON_BLOCKING` estando Kore callada).
 */
export function shouldCountKoreServerBargeIn(params: {
    koreWasAudiblySpeaking: boolean
    cashierTakeoverActive: boolean
    micMode: KoreMicMode
    pttTalking: boolean
    customerBargeInActive: boolean
    customerSpokeSinceFastClip: boolean
    alreadyCountedThisTurn: boolean
}): boolean {
    if (params.alreadyCountedThisTurn) return false
    if (!params.koreWasAudiblySpeaking) return false
    if (params.cashierTakeoverActive) return false
    return params.micMode === 'ptt'
        ? params.pttTalking
        : params.customerBargeInActive || params.customerSpokeSinceFastClip
}

/** Construye un recordatorio de inactividad estrictamente en el idioma activo de la sesión (jamás en inglés si `lang === 'es'`). */
export function buildKoreInactivityNudgeCue(
    lang: 'es' | 'en',
    thirdLang: KoreThirdLanguageMatch | null = null,
    opts?: { customerNeverSpokeYet?: boolean }
): string {
    const initialRegreet = opts?.customerNeverSpokeYet === true
    if (thirdLang) {
        return `[SYSTEM INACTIVITY NUDGE -> ${thirdLang.nameEn.toUpperCase()} (${thirdLang.code})] Customer has been quiet. Say ONE very brief, warm line 100% in ${thirdLang.nameEn} letting them know you are listening and ready to take their order. Do NOT add or confirm any item.`
    }
    if (initialRegreet) {
        return '[SYSTEM INITIAL RE-GREET — BILINGUAL] The customer has not spoken yet (they may have missed the first greeting while rolling down their window, and we do not know yet if they prefer English or Spanish). Say ONE brief, warm bilingual greeting inviting them to order right now: "Welcome to Tacos Gavilan, ¿cómo te puedo ayudar?" Do NOT say "take your time" and do NOT add or confirm any item.'
    }
    if (lang === 'en') {
        return '[SYSTEM INACTIVITY NUDGE — ENGLISH ONLY] The customer has been silent for 40 seconds. Say ONE very brief, warm line 100% in ENGLISH (e.g., "Take your time, I am right here whenever you are ready."). Do NOT add or confirm any item.'
    }
    return '[SYSTEM INACTIVITY NUDGE — ESPAÑOL OBLIGATORIO] El cliente lleva 40 segundos en silencio. Di UNA sola frase muy breve y amable 100% en ESPAÑOL (ej. "Tómese su tiempo, aquí sigo lista cuando guste ordenar."). NUNCA respondas en inglés y NO agregues ni confirmes ningún producto.'
}

function normalizeEchoCheckTokens(raw: string): string[] {
    return String(raw ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
}

const SHORT_GENUINE_CUSTOMER_REPLY_RE =
    /^(?:si|sí|no|ok|okay|yes|yeah|yep|nope|gracias|thanks|thank\s+you|correcto|exacto|claro|bueno|bien|listo|es\s+todo|thats\s+all|that\s+s\s+all|regular|super|súper|asada|pastor|pollo|chorizo|carnitas|cabeza|lengua|buche|horchata|jamaica|verde|roja|ambas|both|mediana|grande|medium|large)$/i

/**
 * Detecta tanto auto-eco acústico inmediato (<= 3.5 s) como alucinaciones tardías del ASR de Gemini Live
 * que repiten la última frase de Kore minutos después durante silencio (ej. `"¿Está correcta su orden?"` a +76 s / +398 s en `fdb665ef`).
 */
export function isKoreSelfEchoOrStaleHallucination(params: {
    customerText: string
    currentKoreText: string
    lastSpokenKoreText: string
    koreRecentlySpoke: boolean
    lastSpokenKoreAtMs: number
    nowMs: number
}): boolean {
    const clean = String(params.customerText ?? '').trim()
    if (!clean) return false
    const refText = params.currentKoreText.trim() || params.lastSpokenKoreText.trim()
    if (!refText) return false
    if (params.koreRecentlySpoke && isLikelyKoreSelfEchoTranscript(clean, refText)) {
        return true
    }
    const lastKore = params.lastSpokenKoreText.trim()
    if (!lastKore || !(params.lastSpokenKoreAtMs > 0)) return false
    if (SHORT_GENUINE_CUSTOMER_REPLY_RE.test(clean.replace(/[.,!?¿¡]+/g, '').trim())) return false
    const custTokens = normalizeEchoCheckTokens(clean)
    const koreTokens = normalizeEchoCheckTokens(lastKore)
    if (custTokens.length < 3 || koreTokens.length < 3) return false
    const custJoined = custTokens.join(' ')
    const koreJoined = koreTokens.join(' ')
    // Coincidencia exacta de frase o sufijo de la última emisión de Kore (ej. "¿Está correcta su orden?" / "Bienvenido a Tacos Gavilan")
    if (custJoined.length >= 12 && koreJoined.includes(custJoined)) {
        return true
    }
    if (custTokens.length >= 3 && custTokens.length <= koreTokens.length + 2) {
        const koreSet = new Set(koreTokens)
        let overlap = 0
        for (const tok of custTokens) {
            if (koreSet.has(tok)) overlap += 1
        }
        if (overlap / custTokens.length >= 0.85 && custJoined.length >= 12) {
            return true
        }
    }
    // Alucinación tardía ASR con voz de cajera (ej. "¿Qué más le gustaría agregar a esta nueva orden?" en f5b69065 sin palabras de comida)
    const KORE_CASHIER_PROMPT_HALLUCINATION_RE =
        /^[¿¡\s]*(?:(?:y|entonces)\s+)?(?:qu[eé]\s+m[aá]s\s+le\s+(?:gustar[ií]a\s+agregar|servimos|podemos\s+servir|ofrecemos)|desea\s+(?:ordenar|agregar)\s+algo\s+m[aá]s|algo\s+m[aá]s\s+(?:que\s+(?:se\s+le\s+ofrezca|le\s+podamos\s+servir)|en\s+lo\s+que\s+le\s+pueda\s+ayudar)|ser[ií]a\s+todo\s+por\s+hoy|est[aá]\s+todo\s+correcto|what\s+else\s+can\s+i\s+get\s+(?:started\s+)?for\s+you|would\s+you\s+like\s+to\s+add\s+anything\s+else|anything\s+else\s+for\s+you\s+today|does\s+everything\s+look\s+right)\b/i
    if (
        clean.length >= 16 &&
        /[?¿]/.test(clean) &&
        KORE_CASHIER_PROMPT_HALLUCINATION_RE.test(clean) &&
        !/\b(?:tacos?|burritos?|tortas?|sopes?|mulitas?|quesadillas?|nachos?|platos?|horchata|jamaica|pi[ñn]a|lim[oó]n|tamarindo|soda|coca|coke|sprite|fanta|agua|water|flan|cheesecake|guacamole|asada|pastor|pollo|carnitas|chorizo|cabeza|lengua|buche|milanesa|jam[oó]n|cebolla|frijol|salsa|precio|cuesta|cu[aá]nto|horas?|cierran|abren|ebt)\b/i.test(
            clean
        )
    ) {
        return true
    }
    return false
}

/**
 * Serializa y compacta el payload de guardado midiendo BYTES UTF-8 reales (no `.length` UTF-16)
 * para cumplir estrictamente el tope de 64 KiB de `fetch(..., { keepalive: true })` en Chromium/Edge.
 */
export function serializeKoreSavePayloadForKeepalive(
    payload: Record<string, unknown>,
    maxUtf8Bytes = 60_000
): { body: string; byteLength: number; fitsKeepalive: boolean } {
    const encoder = new TextEncoder()
    const measure = (obj: Record<string, unknown>) => {
        const body = JSON.stringify(obj)
        const byteLength = encoder.encode(body).byteLength
        return { body, byteLength, fitsKeepalive: byteLength <= maxUtf8Bytes }
    }
    let attempt = measure(payload)
    if (attempt.fitsKeepalive) return attempt
    const rawTranscript = Array.isArray(payload.transcript) ? payload.transcript : null
    if (!rawTranscript) return attempt
    const tiers: [number, number][] = [
        [120, 400],
        [60, 240],
        [25, 140],
        [0, 0],
    ]
    for (const [maxTurns, maxChars] of tiers) {
        const compactTranscript =
            maxTurns === 0
                ? []
                : rawTranscript.slice(-maxTurns).map((e: unknown) => {
                      if (!isPlainObject(e)) return e
                      const txt = typeof e.text === 'string' ? e.text.slice(0, maxChars) : ''
                      return { ...e, text: txt }
                  })
        attempt = measure({ ...payload, transcript: compactTranscript })
        if (attempt.fitsKeepalive) return attempt
    }
    return attempt
}

/** Herramientas de artículos que jamás deben adivinar productos/tamaños ante un arranque truncado ("Quiero una"). */
export const KORE_ITEM_MUTATION_TOOL_NAMES: ReadonlySet<string> = new Set([
    'add_item',
    'add_items',
    'update_item',
    'remove_item',
])

const VALID_SHORT_REPEAT_OR_ANSWER_RE =
    /^(?:(?:dame|deme|quiero|ponme|agregame|agrégame)\s+otr[oa]s?|(?:give\s+me|i\s+want|can\s+i\s+get|add)\s+another(?:\s+one)?|ponle|pónle)[\s.,!?]*$/i
const SINGLE_QTY_WORD_REPLY_RE = /^(?:un[oa]|dos|tres|cuatro|cinco|one|two|three|four|five)[\s.,!?]*$/i
const DANGLING_REPLACEMENT_ONLY_RE =
    /^(?:(?:mejor|entonces|oye|pero|actually)\s+)*(?:en\s+vez\s+de|en\s+lugar\s+de|instead\s+of)\s+(?:los?|las?|el|la|un[oa]s?|my|the)?\s*[a-zA-ZÁÉÍÓÚÜÑáéíóúüñ0-9\s]{2,45}[\s.,!?]*$/i

const BARE_MEAT_WRAPPER_PREFIX_RE =
    /^(?:(?:hola|buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches|hey|hi|hello|s[ií]|yes|yeah|eh|um|uh|este|pues)[\s,.!]+)*/i
const BARE_MEAT_WRAPPER_SUFFIX_RE =
    /(?:[\s,]+(?:por\s+favor|porfa|porfas|please|gracias|thanks|thank\s+you))*[\s.,!?]*$/i
const BARE_MEAT_CORE_ONLY_RE =
    /^(?:(?:de|al|con|with)\s+)?(?:carne\s+asada|asada|steak|beef|al\s+pastor|pastor|adobada|pollo|chicken|cabeza|lengua|tongue|buche|chorizo|carnitas|jam[oó]n|ham|salchicha|sausage)$/i
const KORE_ASKED_MEAT_CONTEXT_RE =
    /\b(?:(?:qu[eé]|cu[aá]l|otr[ao])\s+(?:carne|prote[ií]na|tipo|guisado|sabor|opci[oó]n)|(?:indicar(?:me)?|decir(?:me)?|repetir(?:me)?|elegir)\s+(?:la|otra)\s+(?:carne|prote[ií]na)|la\s+carne\s+(?:para|de)\b|cambiarl[ao]\s+por\s+otra|no\s+(?:manejamos|tenemos)\s+tripa|(?:no\s+longer\s+carry|don['’]?t\s+(?:carry|have))\s+tripa|(?:what|which|another|different|other)\s+(?:meat|protein|(?:kind|type|choice)\s+of\s+(?:meat|protein))|for\s+(?:the|your)\s+meat|con\s+qu[eé]\s+carne|de\s+qu[eé]\s+(?:carne|l[oa]s?\s+(?:quiere|prefiere|gustar[ií]a|va\s+a\s+querer|desea))|asada[,\s]+pastor|chorizo[,\s]+salchicha)\b/i

const KORE_SNAPSHOT_QUESTION_CONTEXT_RE =
    /[?¿]|\b(?:qu[eé]\s+(?:carne|prote[ií]na|tipo|guisado|sabor|opci[oó]n|tama[ñn]o)|cu[aá]l\s+carne|(?:what|which)\s+(?:meat|protein|size)|de\s+qu[eé]\s+carne|cu[aá]nt[oa]s?|how\s+many|uno\s+o|una\s+o|one\s+or|correcta|correct|algo\s+m[aá]s|anything\s+else|bien\s+as[ií]|cancelar|cancel|segur[oa]\s+de\s+cancelar|regular\s+o\s+s[uú]per|regular\s+or\s+super|ma[ií]z\s+o\s+(?:de\s+)?harina|corn\s+or\s+flour)\b/i

/**
 * Construye el contexto de texto de Kore para validar herramientas `NON_BLOCKING` (`af73d90f`):
 * - Preserva siempre `lastCompletedKoreText` (la pregunta previa real que escuchó el cliente, ej. *"¿Las prefiere Regular o Super, y de qué carne?"*)
 *   para que una palabra inicial del nuevo turno `NON_BLOCKING` (*"Anotado,"*) jamás la oculte.
 * - Si `koreTurnTextSnapshot` también aporta una pregunta activa (ej. barge-in antes de `turnComplete`), concatena ambos contextos.
 */
export function buildKoreToolContextText(lastCompletedKoreText: string, koreTurnTextSnapshot = ''): string {
    const prev = String(lastCompletedKoreText ?? '').trim()
    const snap = String(koreTurnTextSnapshot ?? '').trim()
    if (!prev) return snap
    if (!snap || snap === prev) return prev
    if (KORE_SNAPSHOT_QUESTION_CONTEXT_RE.test(snap)) {
        return `${prev} ${snap}`
    }
    return prev
}

function normalizeAsciiForDishCheck(raw: string): string {
    return String(raw ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
}

const KORE_DISH_OR_DRINK_NOUN_NORM_RE =
    /\b(?:tacos?|taquitos?|burritos?|tortas?|sopes?|sopas?|sopitas?|quesadillas?|mulitas?|molitas?|platos?|plates?|combos?|nachos?|huevos?|eggs?|chilaquiles|pan(?:es)?|bolillos?|telera|champurrados?|cafes?|coffees?|aguas?|waters?|horchatas?|jamaicas?|pinas?|pineapple|tamarindos?|cocas?|cokes?|sprites?|fantas?|jarritos|sidral|mundet|sangrias?|teas?|sodas?|refrescos?|bebidas?|drinks?|flan(?:es)?|cheesecakes?|postres?|desserts?|orden(?:es)?|libras?|pounds?|lbs?|frijol(?:es)?|beans?|arroz|rice|chips|totopos|cebollitas?\s+asadas?|grilled\s+onions?|chiles?\s+toreados?|bandejas?|charolas?|trays?)\b/i

const KORE_ORPHAN_PREP_OR_MODIFIER_NORM_RE =
    /\b(?:partir\w*|partid[oa]s?|a\s+la\s+mitad|por\s+la\s+mitad|en\s+dos|cut\s+(?:it\s+)?in\s+half|split\s+(?:it\s+)?in\s+half|con\s+todo|with\s+everything|sin\s+(?:cebolla|cilantro|salsa|queso|crema|guacamole|frijol\w*|arroz|lechuga|tomate|jalapeno\w*)|(?:no|without)\s+(?:onions?|cilantro|salsa|cheese|sour\s+cream|cream|guacamole|beans?|rice|lettuce|tomato\w*)|(?:de|con|tortillas?\s+de)\s+(?:harina|maiz)|(?:corn|flour)\s+tortillas?|bien\s+dorad[oa]s?|extra\s+crispy|salsa\s+(?:roja|verde)|(?:red|green)\s+salsa|sin\s+salsa|pura\s+carne|meat\s+only|aparte|a\s+un\s+lado|on\s+the\s+side)\b/i

const KORE_PENDING_MODIFIER_CLARIFICATION_QUESTION_NORM_RE =
    /\b(?:maiz\s+o\s+(?:de\s+)?harina|harina\s+o\s+(?:de\s+)?maiz|corn\s+or\s+flour|flour\s+or\s+corn|salsa\s+roja\s+o\s+verde|red\s+or\s+green\s+salsa|con\s+todo\s+o|como\s+(?:desea|quiere|prefiere)\s+los\s+huevos|how\s+would\s+you\s+like\s+(?:your|the)\s+eggs)\b/i

export interface DanglingFragmentBlockOptions {
    hasPendingMeatClarification?: boolean
    /** Número actual de líneas en el carrito (`order.lines.length`). Cuando es `0`, bloquea modificadores huérfanos sin platillo (`a2abad85`). */
    cartLinesCount?: number
    /** Turnos previos del cliente en la sesión para verificar si ya mencionó algún platillo pendiente de aclaración. */
    sessionCustomerTurns?: readonly string[]
}

/**
 * Detecta cuando el carrito está vacío (`0` líneas) y el cliente solo pronunció un modificador o instrucción de preparación
 * (`"¿Puedes partir a la mitad, por favor?"`, `"con todo"`, `"sin cebolla"`, `"de harina"`, `"de maíz"`) sin ningún sustantivo
 * de platillo/bebida en el turno ni en la sesión pendiente (`a2abad85` -> `clarify_dish_type`).
 */
export function isOrphanModifierWithoutDishContext(
    toolName: string,
    customerTurnText: string,
    lastKoreText = '',
    opts?: DanglingFragmentBlockOptions
): boolean {
    if (toolName !== 'add_item' && toolName !== 'add_items') return false
    const clean = String(customerTurnText ?? '').trim()
    if (!clean) return false
    if (opts?.cartLinesCount !== undefined && opts.cartLinesCount > 0) return false

    const normTurn = normalizeAsciiForDishCheck(clean)
    if (KORE_DISH_OR_DRINK_NOUN_NORM_RE.test(normTurn)) return false
    if (!KORE_ORPHAN_PREP_OR_MODIFIER_NORM_RE.test(normTurn)) return false

    if (Array.isArray(opts?.sessionCustomerTurns) && opts.sessionCustomerTurns.length > 0) {
        const anyDishInSession = opts.sessionCustomerTurns.some(t =>
            KORE_DISH_OR_DRINK_NOUN_NORM_RE.test(normalizeAsciiForDishCheck(t))
        )
        if (anyDishInSession) return false
    }

    const normLastKore = normalizeAsciiForDishCheck(lastKoreText)
    if (KORE_PENDING_MODIFIER_CLARIFICATION_QUESTION_NORM_RE.test(normLastKore)) {
        return false
    }
    // Si el llamador no pasó cartLinesCount (arnés externo), exigir además que el último turno de Kore tampoco haya mencionado un platillo específico
    if (opts?.cartLinesCount === undefined && KORE_DISH_OR_DRINK_NOUN_NORM_RE.test(normLastKore)) {
        return false
    }
    return true
}

/**
 * Detecta cuando el turno del cliente es únicamente una carne suelta (`"de cabeza"`, `"asada"`, `"pollo"`) sin platillo ni cantidad,
 * y Kore NO acaba de preguntar *"¿De qué carne?"* ni existe una aclaración de carne pendiente (caso real `a2abad85`).
 */
export function isBareMeatFragmentWithoutDishContext(
    toolName: string,
    customerTurnText: string,
    lastKoreText = '',
    opts?: DanglingFragmentBlockOptions
): boolean {
    if (toolName !== 'add_item' && toolName !== 'add_items') return false
    if (opts?.hasPendingMeatClarification === true) return false
    const clean = String(customerTurnText ?? '').trim()
    if (!clean) return false
    const stripped = clean
        .replace(BARE_MEAT_WRAPPER_PREFIX_RE, '')
        .replace(BARE_MEAT_WRAPPER_SUFFIX_RE, '')
        .trim()
    if (!stripped || !BARE_MEAT_CORE_ONLY_RE.test(stripped)) return false
    if (KORE_ASKED_MEAT_CONTEXT_RE.test(String(lastKoreText ?? ''))) return false
    // Si el cliente YA mencionó un platillo en turnos previos de la sesión (ej. "Quiero una mulita y tres tacos" -> "asada" / "buche")
    // y hay carrito vacío o Kore acaba de hacer una pregunta, jamás bloquear la respuesta de carne como "frase incompleta" (6c12c7fd).
    if (Array.isArray(opts?.sessionCustomerTurns) && opts.sessionCustomerTurns.length > 0) {
        const lastTurnIsCurrent =
            String(opts.sessionCustomerTurns[opts.sessionCustomerTurns.length - 1] ?? '').trim() === clean
        const priorTurns = (lastTurnIsCurrent
            ? opts.sessionCustomerTurns.slice(0, -1)
            : opts.sessionCustomerTurns
        ).slice(-8)
        const hadPriorDishInSession = priorTurns.some(
            t =>
                KORE_DISH_OR_DRINK_NOUN_NORM_RE.test(normalizeAsciiForDishCheck(t)) ||
                ANY_NON_LATIN_SCRIPT_CHAR_RE.test(String(t ?? ''))
        )
        if (hadPriorDishInSession && (opts.cartLinesCount === 0 || /[?¿]/.test(String(lastKoreText ?? '')))) {
            return false
        }
    }
    return true
}

/** Bloquea llamadas adivinadas a add_item/add_items/update_item/remove_item cuando el turno del cliente quedó truncado ("Quiero una", "de cabeza", "¿Puedes partir a la mitad?", "en vez de los tacos de asada"). */
export function shouldBlockDanglingFragmentToolCall(
    toolName: string,
    customerTurnText: string,
    lastKoreText = '',
    opts?: DanglingFragmentBlockOptions
): boolean {
    if (!KORE_ITEM_MUTATION_TOOL_NAMES.has(toolName)) return false
    const clean = String(customerTurnText ?? '').trim()
    if (!clean) return false
    if (isBareMeatFragmentWithoutDishContext(toolName, clean, lastKoreText, opts)) {
        return true
    }
    if (isOrphanModifierWithoutDishContext(toolName, clean, lastKoreText, opts)) {
        return true
    }
    // Caso #4 T33: "en vez de los tacos de asada" sin indicar por qué reemplazarlos -> jamás ejecutar remove_item prematuro
    if (
        toolName === 'remove_item' &&
        DANGLING_REPLACEMENT_ONLY_RE.test(clean) &&
        !/\b(?:por|dame|deme|quiero|ponme|cambia|cambialo|give\s+me|make\s+it|for)\b/i.test(clean)
    ) {
        return true
    }
    if (VALID_SHORT_REPEAT_OR_ANSWER_RE.test(clean)) return false
    if (
        SINGLE_QTY_WORD_REPLY_RE.test(clean) &&
        /\b(?:cu[aá]nt[oa]s?|how\s+many|uno\s+o|una\s+o|one\s+or)\b/i.test(lastKoreText)
    ) {
        return false
    }
    return isDanglingIncompleteOrderFragment(clean)
}

const EXPLICIT_CANCEL_CONFIRM_OR_DEPART_RE =
    /\b(?:canc[eé]lal[ao]s?|cancel\s+it|cancel\s+everything|cancel\s+all|solita\s+te\s+contestaste|bye|adi[oó]s|ya\s+me\s+voy|me\s+voy|olv[ií]dalo\s+bye)\b/i
const AFFIRMATIVE_CANCEL_FOLLOWUP_RE =
    /^(?:s[ií]|yes|yeah|yep|claro|aj[aá]|por\s+favor|please)(?:[\s,]+(?:por\s+favor|please|canc[eé]lal[ao]|cancel\s+it|gracias|thanks))*[\s.,!?]*$/i

/**
 * Impide que frases ambiguas de descarte ("Olvídalo entonces.", "Mejor no", "Never mind", "cancelar hablar con el manager")
 * borren una orden activa con artículos ya capturados; permite `cancel_order` cuando hay intención explícita,
 * salida real ("Bye"), confirmación en 2.º turno tras pregunta de cancelación de Kore, o motivo EBT.
 */
export function shouldBlockAmbiguousCancelOrderToolCall(
    toolName: string,
    args: Record<string, unknown>,
    customerTurnText: string,
    hasActiveOrderLines: boolean,
    lastKoreText = ''
): boolean {
    if (toolName !== 'cancel_order') return false
    if (!hasActiveOrderLines) return false
    const clean = String(customerTurnText ?? '').trim()
    if (EXPLICIT_CANCEL_CONFIRM_OR_DEPART_RE.test(clean)) return false
    if (
        AFFIRMATIVE_CANCEL_FOLLOWUP_RE.test(clean) &&
        /\b(?:cancelar|cancel|segur[oa]\s+de\s+cancelar)\b/i.test(lastKoreText)
    ) {
        return false
    }
    const rawReason = typeof args?.reason === 'string' ? args.reason : null
    return shouldBlockUnconfirmedCancelOrder(clean, rawReason)
}

/** Evalúa si debe activarse la ventana de continuación suave (64 ms @ 0.024) tras un corte en arranque truncado o conector colgante (excluye preguntas completas terminadas en `?`). */
export function isKoreContinuationGraceActive(
    turnText: string,
    nowMs: number,
    lastSpeechMs: number,
    windowMs = KORE_CONTINUATION_GRACE_WINDOW_MS
): boolean {
    if (!(lastSpeechMs > 0)) return false
    const elapsed = nowMs - lastSpeechMs
    if (elapsed < 0 || elapsed >= windowMs) return false
    const clean = String(turnText ?? '').trim()
    if (!clean) return false
    if (/[?¿]$/.test(clean) || /^¿/.test(clean)) return false
    return isDanglingIncompleteOrderFragment(clean) || endsWithDanglingClauseConnector(clean)
}

export type KoreHoldReason = 'none' | 'customer_hold' | 'companion_consultation'

export interface KoreCustomerHoldEvaluateOptions {
    /** RMS vocal del turno actual para distinguir voz lejana de acompañante durante `companion_consultation`. */
    currentTurnVoiceRms?: number
    /** RMS calibrado del hablante principal (conductor en ventana). */
    primarySpeakerPeakRms?: number
}

export interface KoreCustomerHoldEvaluation {
    holdActive: boolean
    holdUntilMs: number
    holdReason: KoreHoldReason
    activatedOrRenewedHold: boolean
    resumedFromHold: boolean
    suppressGeminiTurn: boolean
    shouldLockNoiseFloor: boolean
    nonLatinNoise: boolean
    companionConsultation: boolean
}

const DIRECT_ADDRESS_TO_KORE_IN_HOLD_RE =
    /\b(?:dame|deme|me\s+(?:das?|da|puede\s+dar|puedes\s+dar|pones?|pone)|ponme|pongame|agregame|cambiame|cambialo|quitale|quiero|quisiera|voy\s+a\s+(?:querer|llevar|pedir|ordenar)|es\s+todo|ya\s+es\s+todo|nada\s+m[aá]s|ya\s+estoy\s+list[oa]|ya\s+list[oa]|oye|oiga|se[ñn]orita|disculp[ae]|can\s+i\s+(?:get|have|order)|let\s+me\s+(?:get|have|order)|give\s+me|i\s+want|i['’]?d\s+like|i\s+would\s+like|all\s+right|that['’]?s\s+(?:all|it)|i['’]?m\s+ready|im\s+ready|ready\s+now|excuse\s+me)\b/i

/**
 * Controlador determinista de espera del cliente ("espérame, estoy pensando", "no me apresures") y consultas en cabina:
 * - Distingue `holdReason: 'customer_hold' | 'companion_consultation'` para jamás elevar el piso del Noise Gate
 *   sobre conversación humana en el carro (solo bloquea piso ante `nonLatinNoise` o `isLikelyBackgroundMediaSpeech`).
 * - Expone `peekTurnText()` sin mutar estado para que `interimInputTranscription` y `inputTranscription`
 *   compartan exactamente la misma lógica (incluyendo modificadores y frases extendidas de reanudación).
 * - Durante `companion_consultation` con conductor calibrado fuerte (`>= 0.070`), filtra respuestas lejanas del
 *   acompañante (`< min(0.048, primary * 0.52)`) salvo verbo directo a Kore.
 */
export class KoreCustomerHoldController {
    private holdUntilMs = 0
    private holdReason: KoreHoldReason = 'none'

    get holdUntilTimestampMs(): number {
        return this.holdUntilMs
    }

    getActiveHoldReason(nowMs: number): KoreHoldReason {
        return this.isHoldActive(nowMs) ? this.holdReason : 'none'
    }

    isHoldActive(nowMs: number): boolean {
        return this.holdUntilMs > 0 && Number.isFinite(nowMs) && nowMs < this.holdUntilMs
    }

    reset(): void {
        this.holdUntilMs = 0
        this.holdReason = 'none'
    }

    private computeTurnEvaluation(
        turnText: string,
        nowMs: number,
        standbyMs: number,
        activeThirdLangCode: KoreThirdLanguageCode | null,
        mutate: boolean,
        opts?: KoreCustomerHoldEvaluateOptions
    ): KoreCustomerHoldEvaluation {
        const safeNow = Number.isFinite(nowMs) && nowMs >= 0 ? nowMs : 0
        let effHoldUntil = this.holdUntilMs
        let effReason: KoreHoldReason = this.holdReason
        if (effHoldUntil > 0 && safeNow >= effHoldUntil) {
            effHoldUntil = 0
            effReason = 'none'
            if (mutate) {
                this.holdUntilMs = 0
                this.holdReason = 'none'
            }
        }
        const wasHoldActive = effHoldUntil > 0 && safeNow < effHoldUntil
        const clean = String(turnText ?? '').trim()
        if (!clean) {
            return {
                holdActive: wasHoldActive,
                holdUntilMs: effHoldUntil,
                holdReason: wasHoldActive ? effReason : 'none',
                activatedOrRenewedHold: false,
                resumedFromHold: false,
                suppressGeminiTurn: false,
                shouldLockNoiseFloor: false,
                nonLatinNoise: false,
                companionConsultation: false,
            }
        }

        if (isNonLatinNoiseTranscript(clean, activeThirdLangCode)) {
            return {
                holdActive: wasHoldActive,
                holdUntilMs: effHoldUntil,
                holdReason: wasHoldActive ? effReason : 'none',
                activatedOrRenewedHold: false,
                resumedFromHold: false,
                suppressGeminiTurn: true,
                shouldLockNoiseFloor: true,
                nonLatinNoise: true,
                companionConsultation: false,
            }
        }

        const hasModifierOrOrderEditIntent =
            /\b(?:sin\s+(?:cebolla|cilantro|queso|crema|guacamole|arroz|frijol|frijoles|chile|salsa|lechuga|tomate|mayo)|no\s+(?:onions?|cilantro|cheese|sour\s+cream|cream|guacamole|rice|beans?|salsa)|extra\s+(?:queso|cheese|crema|guacamole|salsa|carne)|con\s+(?:todo|cebolla|cilantro|salsa|chile|queso|crema)|cambia|c[aá]mbial[ao]|qu[ií]tal[ae]|qu[ií]tame|ponle|agr[eé]gale|change|remove|make\s+it)\b/i.test(
                clean
            )
        const hasExpandedHoldResumeIntent =
            /\b(?:what\s+do\s+you\s+recommend|qu[eé]\s+(?:tienen|recomiendas?|me\s+recomiendas?)|adelante|go\s+ahead|i['’]?m\s+back|im\s+back|una\s+pregunta|a\s+question|ya\s+estoy\s+list[oa]|ya\s+s[eé]|ready\s+now|i['’]?m\s+ready)\b/i.test(
                clean
            )

        // Prioridad A11: cuando el conductor se dirige explícitamente a Kore pidiendo espera ("espérame, que este no sabe qué quiere",
        // "hold on", "un momento") y aún no está en customer_hold activo, priorizar customer_hold (1 confirmación breve "¡Claro, tómese su tiempo!"
        // y luego espera silenciosa) sobre companion_consultation mudo.
        const hasExplicitHoldCueToKore =
            /\b(?:esp[eé]r(?:a|e)me|espere(?:\s+un)?|perm[ií]t[ae]me|agu[aá]nt[ae]me|(?:me\s+da|me\s+das|dame|deme)\s+un\s+(?:segundo|momento|minuto|segundito|momentito)|un\s+(?:momento|momentito|segundo|segundito)|hold\s+on|hang\s+on|wait\s+a\s+(?:sec|second|moment|minute)|give\s+(?:me|us)\s+a\s+(?:sec|second|moment|minute)|one\s+(?:moment|second|minute)|just\s+a\s+(?:sec|second|moment|minute))\b/i.test(
                clean
            )
        if (
            !hasModifierOrOrderEditIntent &&
            !(wasHoldActive && effReason === 'customer_hold') &&
            hasExplicitHoldCueToKore &&
            detectKoreCustomerHoldRequest(clean, activeThirdLangCode)
        ) {
            const nextUntil = safeNow + Math.max(1000, standbyMs)
            if (mutate) {
                this.holdUntilMs = nextUntil
                this.holdReason = 'customer_hold'
            }
            return {
                holdActive: true,
                holdUntilMs: nextUntil,
                holdReason: 'customer_hold',
                activatedOrRenewedHold: true,
                resumedFromHold: false,
                suppressGeminiTurn: false,
                shouldLockNoiseFloor: false,
                nonLatinNoise: false,
                companionConsultation: false,
            }
        }

        // Consulta interna con acompañante en cabina (hombre/mujer/niño) o llamada: paciencia silenciosa SIN subir piso de ruido ni interrumpir.
        // Se evalúa ANTES de `!hasModifierOrOrderEditIntent` porque consultas en cabina como "¿Lo quieres con todo o sin cebolla, mi amor?"
        // contienen tokens de modificador pero van dirigidas al acompañante (`detectKoreInCarCompanionConsultation` ya aplica su veto directo a Kore).
        if (detectKoreInCarCompanionConsultation(clean, activeThirdLangCode)) {
            const nextUntil = Math.max(effHoldUntil, safeNow + KORE_COMPANION_CONSULTATION_HOLD_MS)
            const nextReason: KoreHoldReason =
                wasHoldActive && effReason === 'customer_hold' ? 'customer_hold' : 'companion_consultation'
            if (mutate) {
                this.holdUntilMs = nextUntil
                this.holdReason = nextReason
            }
            return {
                holdActive: true,
                holdUntilMs: nextUntil,
                holdReason: nextReason,
                activatedOrRenewedHold: true,
                resumedFromHold: false,
                suppressGeminiTurn: true,
                shouldLockNoiseFloor: false,
                nonLatinNoise: false,
                companionConsultation: true,
            }
        }

        if (!hasModifierOrOrderEditIntent && detectKoreCustomerHoldRequest(clean, activeThirdLangCode)) {
            const nextUntil = safeNow + Math.max(1000, standbyMs)
            if (mutate) {
                this.holdUntilMs = nextUntil
                this.holdReason = 'customer_hold'
            }
            return {
                holdActive: true,
                holdUntilMs: nextUntil,
                holdReason: 'customer_hold',
                activatedOrRenewedHold: true,
                resumedFromHold: false,
                suppressGeminiTurn: false,
                shouldLockNoiseFloor: false,
                nonLatinNoise: false,
                companionConsultation: false,
            }
        }

        if (wasHoldActive) {
            if (
                hasModifierOrOrderEditIntent ||
                hasExpandedHoldResumeIntent ||
                isCustomerResumingFromHold(clean, activeThirdLangCode)
            ) {
                // Durante consulta con acompañante, si el conductor está calibrado (>= 0.050) y la respuesta
                // llega lejana (< min(0.036, max(0.015, primary * 0.36))) sin dirigirse a Kore, es el acompañante contestándole al conductor
                const curRms = opts?.currentTurnVoiceRms
                const primRms = opts?.primarySpeakerPeakRms
                const isFarCompanionAnswerDuringConsult =
                    effReason === 'companion_consultation' &&
                    typeof curRms === 'number' &&
                    Number.isFinite(curRms) &&
                    curRms > 0 &&
                    typeof primRms === 'number' &&
                    Number.isFinite(primRms) &&
                    primRms >= 0.050 &&
                    !DIRECT_ADDRESS_TO_KORE_IN_HOLD_RE.test(clean) &&
                    curRms < Math.min(0.036, Math.max(0.015, primRms * 0.36))
                if (isFarCompanionAnswerDuringConsult) {
                    return {
                        holdActive: true,
                        holdUntilMs: effHoldUntil,
                        holdReason: effReason,
                        activatedOrRenewedHold: false,
                        resumedFromHold: false,
                        suppressGeminiTurn: true,
                        shouldLockNoiseFloor: false,
                        nonLatinNoise: false,
                        companionConsultation: true,
                    }
                }
                if (mutate) {
                    this.holdUntilMs = 0
                    this.holdReason = 'none'
                }
                return {
                    holdActive: false,
                    holdUntilMs: 0,
                    holdReason: 'none',
                    activatedOrRenewedHold: false,
                    resumedFromHold: true,
                    suppressGeminiTurn: false,
                    shouldLockNoiseFloor: false,
                    nonLatinNoise: false,
                    companionConsultation: false,
                }
            }
            const wordCount = clean.split(/\s+/).filter(Boolean).length
            // Jamás subir el piso del Noise Gate sobre plática humana dentro del carro; solo ante TV/YouTube confirmado
            const shouldLockFloorForMedia =
                effReason !== 'companion_consultation' &&
                wordCount >= 3 &&
                isLikelyBackgroundMediaSpeech(clean, activeThirdLangCode)
            return {
                holdActive: true,
                holdUntilMs: effHoldUntil,
                holdReason: effReason,
                activatedOrRenewedHold: false,
                resumedFromHold: false,
                suppressGeminiTurn: true,
                shouldLockNoiseFloor: shouldLockFloorForMedia,
                nonLatinNoise: false,
                companionConsultation: effReason === 'companion_consultation',
            }
        }

        return {
            holdActive: false,
            holdUntilMs: 0,
            holdReason: 'none',
            activatedOrRenewedHold: false,
            resumedFromHold: false,
            suppressGeminiTurn: false,
            shouldLockNoiseFloor: false,
            nonLatinNoise: false,
            companionConsultation: false,
        }
    }

    /** Evalúa una transcripción provisional (`interimInputTranscription`) con las mismas reglas sin mutar el reloj de hold. */
    peekTurnText(
        turnText: string,
        nowMs: number,
        standbyMs = KORE_CUSTOMER_HOLD_STANDBY_MS,
        activeThirdLangCode: KoreThirdLanguageCode | null = null,
        opts?: KoreCustomerHoldEvaluateOptions
    ): KoreCustomerHoldEvaluation {
        return this.computeTurnEvaluation(turnText, nowMs, standbyMs, activeThirdLangCode, false, opts)
    }

    evaluateTurnText(
        turnText: string,
        nowMs: number,
        standbyMs = KORE_CUSTOMER_HOLD_STANDBY_MS,
        activeThirdLangCode: KoreThirdLanguageCode | null = null,
        opts?: KoreCustomerHoldEvaluateOptions
    ): KoreCustomerHoldEvaluation {
        return this.computeTurnEvaluation(turnText, nowMs, standbyMs, activeThirdLangCode, true, opts)
    }

    inspectCustomerTurn(
        turnText: string,
        nowMs: number,
        standbyMs = KORE_CUSTOMER_HOLD_STANDBY_MS,
        activeThirdLangCode: KoreThirdLanguageCode | null = null,
        opts?: KoreCustomerHoldEvaluateOptions
    ): KoreCustomerHoldEvaluation {
        return this.evaluateTurnText(turnText, nowMs, standbyMs, activeThirdLangCode, opts)
    }
}

/** Cuenta cuántos artículos distintos se agregaron exitosamente en el lote actual de herramientas. */
export function countAddedOrderItemsInToolBatch(
    executedCalls: readonly { name: string; args: Record<string, unknown>; response: Record<string, unknown> }[]
): number {
    let count = 0
    for (const c of executedCalls) {
        if (c.response.ok !== true) continue
        if (c.name === 'add_item') {
            count += 1
        } else if (c.name === 'add_items') {
            if (typeof c.response.added_count === 'number' && Number.isFinite(c.response.added_count) && c.response.added_count > 0) {
                count += c.response.added_count
            } else if (Array.isArray(c.response.added) && c.response.added.length > 0) {
                count += c.response.added.length
            } else if (Array.isArray(c.args.items) && c.args.items.length > 0) {
                count += c.args.items.length
            } else {
                count += 1
            }
        }
    }
    return count
}

/** Reúne en orden cronológico todos los turnos válidos del cliente en la sesión actual (sin duplicar el turno activo ni incluir basura no latina). */
export function collectSessionCustomerTurns(
    transcript: readonly { role: string; text: string }[],
    activeTurnCustomerText = '',
    activeThirdLangCode: KoreThirdLanguageCode | null = null
): string[] {
    const turns: string[] = []
    for (const entry of transcript) {
        if (!entry || entry.role !== 'customer') continue
        const clean = String(entry.text ?? '').trim()
        if (!clean || isNonLatinNoiseTranscript(clean, activeThirdLangCode)) continue
        turns.push(clean)
    }
    const activeClean = String(activeTurnCustomerText ?? '').trim()
    if (
        activeClean &&
        !isNonLatinNoiseTranscript(activeClean, activeThirdLangCode) &&
        turns[turns.length - 1] !== activeClean
    ) {
        turns.push(activeClean)
    }
    return turns
}

const MULTI_TOOL_SUPPRESS_ITEM_ACK_NAMES: ReadonlySet<string> = new Set([
    'register_driver_pickup',
    'search_menu',
    'confirm_order',
    'cancel_order',
    'end_session',
])

/**
 * Suprime Fast Clips de tipo `item_ack` (`SILENT`) cuando:
 * - Existe `driverPickup` activo en la orden (**repartidor híbrido**, `A20`), o
 * - En el mismo turno del cliente ya se ejecutó o viene en el lote otra herramienta de flujo/consulta
 *   (`register_driver_pickup`, `search_menu`, `confirm_order`, `cancel_order`, `end_session`).
 */
export function shouldSuppressItemAckFastClipForTurnContext(params: {
    clipCategory?: KoreFastClipCategory | null
    batchToolNames: readonly string[]
    priorTurnToolNames?: Iterable<string> | null
    driverPickupOrdersCount?: number
}): boolean {
    if (params.clipCategory !== 'item_ack') return false
    if ((params.driverPickupOrdersCount ?? 0) > 0) return true
    for (const name of params.batchToolNames) {
        if (MULTI_TOOL_SUPPRESS_ITEM_ACK_NAMES.has(name)) return true
    }
    if (params.priorTurnToolNames) {
        for (const prior of params.priorTurnToolNames) {
            if (MULTI_TOOL_SUPPRESS_ITEM_ACK_NAMES.has(prior)) return true
        }
    }
    return false
}

/**
 * Selecciona el candidato ganador de Fast Clip en un lote de herramientas:
 * - Si en el mismo lote vienen `cancel_order` (`ebt_cancel_go_inside`) + `end_session` (`sendoff_cancelled`),
 *   prioriza `ebt_cancel_go_inside` como despedida terminal (`A19`) sobre el `sendoff_cancelled` genérico.
 */
export function selectWinningBatchFastClipCandidate(params: {
    allowTerminal: boolean
    validResponses: readonly { name: string; response: Record<string, unknown> }[]
    validCandidates: readonly { idx: number; match: KoreFastClipMatch }[]
    failedCallsCount: number
    allFunctionResponses: readonly { name: string; response: Record<string, unknown> }[]
}): { idx: number; match: KoreFastClipMatch } | undefined {
    const { allowTerminal, validResponses, validCandidates, failedCallsCount, allFunctionResponses } = params
    if (allowTerminal) {
        const ebtCandidate = validCandidates.find(c => c.match.clipId === 'ebt_cancel_go_inside')
        if (ebtCandidate) {
            return {
                idx: ebtCandidate.idx,
                match: { ...ebtCandidate.match, isTerminalSendoff: true },
            }
        }
        const terminalCandidate = validCandidates.find(c => c.match.isTerminalSendoff === true)
        if (terminalCandidate) return terminalCandidate
    }
    if (validResponses.length === 1 && validCandidates.length === 1) {
        return validCandidates[0]
    }
    if (
        failedCallsCount === 1 &&
        validResponses.every(fn => fn.name !== 'search_menu' && fn.name !== 'get_order') &&
        validCandidates.length === 1 &&
        allFunctionResponses[validCandidates[0].idx]?.response.ok === false
    ) {
        return validCandidates[0]
    }
    return undefined
}

export const KORE_WINDOW_DISPATCH_RE =
    /\b(?:pas(?:e|en|a)\s+(?:por\s+favor\s+)?a\s+la\s+(?:(?:primera|segunda)\s+)?ventan(?:a|illa)(?:\s*(?:1|2|uno|dos))?|adelante\s+a\s+la\s+(?:(?:primera|segunda)\s+)?ventan(?:a|illa)|l[oa]s?\s+esperamos\s+en\s+la\s+(?:(?:primera|segunda)\s+)?ventan(?:a|illa)|nos\s+vemos\s+en\s+la\s+(?:(?:primera|segunda)\s+)?ventan(?:a|illa)|pull\s+(?:forward|up|ahead)\s+to\s+(?:the\s+)?(?:(?:first|second)\s+)?window(?:\s*(?:1|2))?|please\s+proceed\s+to\s+(?:the\s+)?(?:(?:first|second)\s+)?window|see\s+you\s+at\s+(?:the\s+)?(?:(?:first|second)\s+)?window)\b/i

const CUSTOMER_CLOSING_OR_CONFIRM_INTENT_RE =
    /\b(?:es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|eso\s+ser[ií]a\s+todo|ya\s+es\s+todo|nada\s+m[aá]s|as[ií]\s+est[aá]\s+bien|est[aá]\s+bien|correcto|s[ií]|claro|ok|okay|gracias|muchas\s+gracias|that['’]?s\s+(?:all|it)|that\s+will\s+be\s+(?:all|it)|that['’]?ll\s+be\s+(?:all|it)|nothing\s+else|all\s+set|good\s+to\s+go|looks\s+good|sounds\s+good|yes|yeah|yep|correct|thank\s+you|thanks)\b/i

export const KORE_VERBAL_ADD_PROMISE_RE =
    /(?:^|[^\p{L}\p{N}_])(?:ya\s+(?:la|lo|los|las|le|se\s+lo|se\s+la|se\s+los|se\s+las)\s+agregu[eé]|le\s+agregu[eé]|se\s+l[oa]s?\s+agregu[eé]|qued[oó]\s+agregad[oa]|quedaron\s+agregad[oa]s|i(?:['’]ve|\s+have|\s+will|['’]ll)\s+add(?:ed)?(?:\s+(?:the|your|that|those|a|an))?)(?=$|[^\p{L}\p{N}_])/iu

const KORE_CONDITIONAL_FUTURE_ADD_GUARD_RE =
    /\bi(?:['’]ll|\s+will)\s+add\b[^.?!]{0,35}\b(?:once|when|after|if|as\s+soon\s+as)\b/i

/** Detecta si Kore afirmó verbalmente haber agregado un producto/extra ("Ya la agregué", "I'll add grilled onions") en su turno hablado. */
export function hasKoreUnbackedVerbalAddPromise(spokenKoreTurn: string): boolean {
    const clean = String(spokenKoreTurn ?? '').trim()
    if (!clean) return false
    if (!KORE_VERBAL_ADD_PROMISE_RE.test(clean)) return false
    if (KORE_CONDITIONAL_FUTURE_ADD_GUARD_RE.test(clean)) return false
    return true
}

export type KoreWindowSendoffShieldDecision =
    | { action: 'none' }
    | { action: 'empty_cart_recovery'; correctiveCue: string }
    | { action: 'unbacked_verbal_add_recovery'; correctiveCue: string }
    | { action: 'auto_confirm_and_close' }

/**
 * Escudo determinista anti-confirmación fantasma y anti-abandono zombi al concluir un turno de Kore (`turnComplete === true`):
 * - **Caso 0 (`'unbacked_verbal_add_recovery'`, `A12`, `e03b7c02`)**: Kore afirmó verbalmente haber agregado algo
 *   (*"Ya la agregué"*, *"I'll add grilled onions"*) en un turno donde `mutatedInCurrentTurn === false` -> dispara máx 1 nudge
 *   correctivo `clientContent` (`turnComplete: true`) exigiendo ejecutar `add_item` para ese artículo.
 * - **Caso 1 (`'empty_cart_recovery'`, `d82f6d51`)**: Kore mandó al cliente a la ventanilla con carrito `$0.00` vacío,
 *   sin `driverPickup` y sin estar cancelada -> devuelve `clientContent` correctivo (`turnComplete: true`) inmediato.
 * - **Caso 2 (`'auto_confirm_and_close'`, `A01`, `e3079b73`, `A20`)**: Kore mandó a la ventanilla con artículos o `driverPickup`
 *   tras confirmación/cierre del cliente pero olvidó llamar `confirm_order` / `end_session` (`status === 'building'`, sin errores pendientes) ->
 *   ejecuta transición limpia a `confirmed` + auto-cierre seguro para que jamás quede pegada `85 s` como `abandoned`.
 */
export function evaluateKoreWindowSendoffShield(params: {
    spokenKoreTurn: string
    orderStatus: KoreOrderState['status']
    linesCount: number
    driverPickupOrdersCount: number
    hasPendingSalsaChoice: boolean
    hadPendingClarificationInTurn: boolean
    lastCustomerTurnText: string
    lang: 'es' | 'en'
    emptyCartCorrectionAttempts: number
    sessionEndedSealed: boolean
    mutatedInCurrentTurn?: boolean
    verbalAddNudgeAttempts?: number
}): KoreWindowSendoffShieldDecision {
    const cleanKore = String(params.spokenKoreTurn ?? '').trim()
    if (!cleanKore || params.sessionEndedSealed) return { action: 'none' }

    // Caso 0 (A12 / e03b7c02): Promesa verbal ("Ya la agregué" / "I'll add grilled onions") sin mutación real en el turno
    if (
        params.mutatedInCurrentTurn === false &&
        params.orderStatus !== 'cancelled' &&
        (params.verbalAddNudgeAttempts ?? 0) < 1 &&
        hasKoreUnbackedVerbalAddPromise(cleanKore)
    ) {
        const customerReq = String(params.lastCustomerTurnText ?? '').trim().slice(0, 140)
        const correctiveCue =
            params.lang === 'en'
                ? `[CRITICAL POS CART GUARD — MISSING add_item CALL]: You just verbally told the customer you added an item/side, but you did NOT call add_item in this turn so the POS cart was NOT updated${customerReq ? ` (customer said: "${customerReq}")` : ''}. Call add_item right now for that requested item and confirm briefly in 1 short natural sentence in English (or clarify Regular/Super if still needed).`
                : `[CANDADO CRÍTICO POS — FALTA EJECUTAR add_item]: Acabas de decirle verbalmente al cliente que ya agregaste un artículo o extra, pero NO llamaste a add_item en este turno y el carrito POS NO se actualizó${customerReq ? ` (el cliente dijo: "${customerReq}")` : ''}. Llama a add_item ahora mismo para ese artículo y confirma brevemente en 1 oración corta en español (o aclara Regular/Super si aún falta).`
        return { action: 'unbacked_verbal_add_recovery', correctiveCue }
    }

    if (!KORE_WINDOW_DISPATCH_RE.test(cleanKore)) return { action: 'none' }
    // Si Kore formuló una pregunta abierta, aún no está despachando definitivamente al auto
    if (/[?¿]/.test(cleanKore)) return { action: 'none' }

    const hasCartItems = params.linesCount > 0
    const hasDriverOrders = params.driverPickupOrdersCount > 0

    // Caso 1: Carrito $0.00 vacío y sin recolección de repartidor (confirmación fantasma d82f6d51)
    if (!hasCartItems && !hasDriverOrders && params.orderStatus !== 'cancelled') {
        if (params.emptyCartCorrectionAttempts >= 2) return { action: 'none' }
        const correctiveCue =
            params.lang === 'en'
                ? '[CRITICAL POS CART GUARD — EMPTY CART ($0.00)]: You just told the customer to pull forward to the window, but the POS cart currently has 0 items ($0.00) and no driver pickup registered (your previous add_item call failed or was skipped). Immediately correct this in 1 brief natural sentence in English: call add_item right now for what the customer ordered (or clarify Regular/Super, meat, or drink size if needed) before sending them to the window.'
                : '[CANDADO CRÍTICO POS — CARRITO VACÍO ($0.00)]: Acabas de mandar al cliente a la ventanilla, pero el carrito tiene 0 artículos ($0.00) y no hay recolección de repartidor registrada (tu llamada previa a add_item falló o faltó ejecutarla). Corrige de inmediato en 1 oración breve y natural en español: llama ahora mismo a add_item con lo que pidió el cliente (o aclara Regular/Super, carne o tamaño si hacía falta) antes de despacharlo a la ventanilla.'
        return { action: 'empty_cart_recovery', correctiveCue }
    }

    // Caso 2: Orden con artículos o driverPickup despachada a ventanilla dejando status === 'building'
    if (
        (hasCartItems || hasDriverOrders) &&
        params.orderStatus === 'building' &&
        !params.hasPendingSalsaChoice &&
        !params.hadPendingClarificationInTurn
    ) {
        const customerClosedOrConfirmed =
            CUSTOMER_CLOSING_OR_CONFIRM_INTENT_RE.test(String(params.lastCustomerTurnText ?? '')) ||
            (!hasCartItems && hasDriverOrders)
        if (customerClosedOrConfirmed) {
            return { action: 'auto_confirm_and_close' }
        }
    }

    return { action: 'none' }
}

/** Detecta si el cliente incluyó una pregunta informativa real en su turno de cierre (ej. "Sí. ¿Qué horas cierran hoy?", "Sí, ¿cuánto sería?") que requiere respuesta viva de Kore antes de despedir. */
export function hasCustomerClosingQuestionRequiringLiveAnswer(customerTurnText: string): boolean {
    const clean = String(customerTurnText ?? '').trim()
    if (!clean) return false
    if (customerAskedOrderTotal(clean)) return true
    const norm = clean
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
    const hasInfoQuestionTopic =
        /\b(?:(?:a\s+)?que\s+horas?\s+(?:cierran|abren|cerramos|abrimos)|horario|what\s+time\s+do\s+you\s+(?:close|open)|when\s+do\s+you\s+(?:close|open)|store\s+hours|cuanto\s+(?:es|seria|cuesta|sale|debo)|how\s+much\s+(?:is\s+it|do\s+i\s+owe|will\s+that\s+be)|aceptan\s+(?:ebt|tarjeta|efectivo|apple\s+pay|google\s+pay)|do\s+you\s+(?:take|accept)\s+(?:ebt|apple\s+pay|google\s+pay|cash|card)|donde\s+(?:estan|quedan|pago)|which\s+window|cual\s+ventan(?:a|illa)|cuanto\s+(?:tarda|se\s+tarda|tiempo)|how\s+long)\b/i.test(
            norm
        )
    if (hasInfoQuestionTopic) return true
    if (/[?¿]/.test(clean)) {
        const isPureConfirmQuestion =
            /^(?:s[ií]|yes|ok|okay|gracias|thanks|eso\s+es\s+todo|es\s+todo|ya\s+es\s+todo|est[aá]\s+bien|todo\s+bien|correcto)[\s.,!?¿]*$/i.test(
                clean
            )
        if (!isPureConfirmQuestion && /\b(?:que|cual|cuando|donde|cuanto|como|quien|tienen|hacen|aceptan|cierran|abren|what|when|where|how|which|do\s+you|are\s+you|can\s+i)\b/i.test(norm)) {
            return true
        }
    }
    return false
}

/** Impide que un fast-clip parcial (ej. ack_1_super_burrito_asada) calle la pregunta/acción viva de Kore cuando el cliente pidió el costo/total de su orden o faltan platillos compuestos del turno/sesión, o que un sendoff pregrabado corte una pregunta final del cliente (b6ba376c). */
export function shouldSuppressFastClipForCompoundTurn(params: {
    isTerminalSendoff: boolean
    customerTurnText: string
    addedItemsCount: number
    unfulfilledSessionCategories?: readonly string[] | null
    clipCategory?: KoreFastClipCategory | null
}): boolean {
    if (customerAskedOrderTotal(params.customerTurnText)) {
        return true
    }
    if (params.isTerminalSendoff) {
        return hasCustomerClosingQuestionRequiringLiveAnswer(params.customerTurnText)
    }
    if (params.addedItemsCount <= 0) return false
    if (
        Array.isArray(params.unfulfilledSessionCategories) &&
        params.unfulfilledSessionCategories.length > 0 &&
        (params.clipCategory == null || params.clipCategory === 'item_ack')
    ) {
        return true
    }
    return hasUnresolvedCompoundOrderItems(params.customerTurnText, params.addedItemsCount)
}

/** Verifica si todo el lote de herramientas es de solo lectura (search_menu / get_order). */
export function isReadOnlyLookupToolBatch(calls: readonly unknown[]): boolean {
    if (calls.length === 0) return false
    let validCount = 0
    for (const raw of calls) {
        if (!isPlainObject(raw)) continue
        const name = typeof raw.name === 'string' ? raw.name : ''
        if (name !== 'search_menu' && name !== 'get_order') return false
        validCount += 1
    }
    return validCount > 0
}

/** Detecta si Kore ya pronunció una pregunta en el turno actual antes de emitir un lookup de solo lectura. */
export function hasKoreAlreadyAskedQuestionInTurn(
    currentKoreTurnText: string,
    transcript: readonly { role: string; text: string }[]
): boolean {
    if (/[?¿]/.test(currentKoreTurnText)) return true
    for (let i = transcript.length - 1; i >= 0; i -= 1) {
        const entry = transcript[i]
        if (!entry || entry.role === 'system') continue
        if (entry.role === 'kore') {
            return /[?¿]/.test(entry.text)
        }
        break
    }
    return false
}

/** Herramientas mutantes que jamás deben ejecutarse si el turno del micrófono fue 100% TV/YouTube sin orden del cliente. */
export const KORE_MUTATING_TOOL_NAMES: ReadonlySet<string> = new Set([
    'add_item',
    'add_items',
    'update_item',
    'remove_item',
    'register_driver_pickup',
    'confirm_order',
    'cancel_order',
    'end_session',
])

const EXTRA_ORDER_DOMAIN_GUARD_RE =
    /\b(?:sopes?|tacos?|burritos?|mulitas?|quesadillas?|tortas?|platos?|nachos?|horchatas?|jamaicas?|champurrados?|flan|cheesecake|pork|chilaquiles|jarritos|iced\s*tea|t[eé]\s+helado|jam[oó]n|ham|regular(?:es)?|s[uú]per|super|medium|large|mediana|grande|quiero|dame|deme|qu[ií]tame|quitar|ponme|make\s+it|good\s+to\s+go|two\s+of\s+those|another|otr[oa]|separados|cebolla|cilantro|crema|queso|salsa|chile|frijol|frijoles|arroz|aguacate|guacamole|lim[oó]n|limones)\b/i

const EXPLICIT_SHORT_YOUTUBE_MEDIA_RE =
    /\b(?:dejen\s+su\s+like|suscr[ií]banse|like\s+and\s+subscribe|hit\s+the\s+bell|activa\s+la\s+campanita|no\s+olviden\s+suscribirse)\b/i

/** Determina si una llamada a herramienta mutante debe bloquearse por espera activa sin retomar, basura no latina o TV/YouTube. */
export function shouldBlockGhostMediaToolCall(
    toolName: string,
    customerTurnText: string,
    holdSuppressed = false,
    activeThirdLangCode: KoreThirdLanguageCode | null = null
): boolean {
    if (!KORE_MUTATING_TOOL_NAMES.has(toolName)) return false
    if (holdSuppressed) return true
    const clean = String(customerTurnText ?? '').trim()
    if (!clean) return false
    // Caso #17 (Japonés): si el cliente habla en el script real del 3.er idioma activo, jamás bloquear como ruido/TV
    if (activeThirdLangCode !== null && matchesThirdLanguageScript(clean, activeThirdLangCode)) {
        return false
    }
    if (isNonLatinNoiseTranscript(clean, activeThirdLangCode)) return true
    if (detectKoreInCarCompanionConsultation(clean, activeThirdLangCode)) return true
    if (EXTRA_ORDER_DOMAIN_GUARD_RE.test(clean)) return false
    return isLikelyBackgroundMediaSpeech(clean, activeThirdLangCode)
}

/** Determina si la transcripción parcial/final acumulada amerita anclar el piso anti-TV y cortar el stream de inmediato. */
export function shouldTriggerTranscriptTvCut(
    turnText: string,
    nowMs: number,
    lastCutAtMs: number,
    cooldownMs = KORE_TRANSCRIPT_TV_CUT_COOLDOWN_MS,
    activeThirdLangCode: KoreThirdLanguageCode | null = null
): boolean {
    if (lastCutAtMs > 0 && nowMs - lastCutAtMs < cooldownMs) return false
    const clean = String(turnText ?? '').trim()
    if (!clean) return false
    if (activeThirdLangCode !== null && matchesThirdLanguageScript(clean, activeThirdLangCode)) {
        return false
    }
    if (EXPLICIT_SHORT_YOUTUBE_MEDIA_RE.test(clean)) return true
    if (EXTRA_ORDER_DOMAIN_GUARD_RE.test(clean)) return false
    const words = clean.split(/\s+/).filter(Boolean)
    if (words.length < 10) return false
    return isLikelyBackgroundMediaSpeech(clean, activeThirdLangCode)
}

/** Verifica si el WebSocket sigue abierto (`readyState === 1`); tras `fast_sendoff` (`null`) el cierre automático es irrevocable. */
export function isKoreSocketOpenForAutoEndCancel(ws: { readyState: number } | null | undefined): boolean {
    return Boolean(ws && ws.readyState === 1)
}

/**
 * Calcula el umbral RMS de barge-in cercano mientras Kore habla en modo VAD:
 * - Siempre se mantiene >= `effectiveGateThresholdRms * 1.15` para que el ruido bloqueado por el Noise Gate jamás dispare falsos cortes.
 * - En modo sin AEC (`noAec: true`, Dual-Lane J7/J16 o `stereo_right`) eleva piso y techo para contener sangrado de bocina.
 */
export function computeKoreBargeInThresholdRms(
    effectiveGateThresholdRms: number,
    opts?: { noAec?: boolean; activeEcho?: boolean }
): number {
    const safeEff =
        Number.isFinite(effectiveGateThresholdRms) && effectiveGateThresholdRms > 0
            ? effectiveGateThresholdRms
            : KORE_DEFAULT_NOISE_GATE_RMS
    const noAec = opts?.noAec === true
    const activeEcho = opts?.activeEcho === true
    const floor = noAec
        ? activeEcho
            ? KORE_BARGE_IN_NO_AEC_ACTIVE_ECHO_FLOOR_RMS
            : KORE_BARGE_IN_NO_AEC_FLOOR_RMS
        : KORE_LOCAL_CLIP_ECHO_RMS_FLOOR
    const ceiling = noAec
        ? activeEcho
            ? 0.168
            : KORE_BARGE_IN_NO_AEC_MAX_THRESHOLD_RMS
        : KORE_BARGE_IN_MAX_THRESHOLD_RMS
    const scaledGate = safeEff * (noAec ? 1.25 : KORE_BARGE_IN_THRESHOLD_MULTIPLIER)
    return Math.min(ceiling, Math.max(floor, scaledGate))
}

export interface KoreBargeInGuardStep {
    suppressed: boolean
    justTriggeredBargeIn: boolean
    bargeInLatched: boolean
    bargeInThresholdRms: number
    chunksToForward: ArrayBuffer[]
}

/**
 * Escudo anti-barge-in mientras Kore habla (`playbackActive === true && micMode === 'vad'`):
 * - Impide que TV/YouTube de fondo o picos aislados disparen `serverContent.interrupted = true` cortando a Kore.
 * - Soporta perfil `noAec: true` para Dual-Lane HME J7/J16 (`echoCancellation: false`): eleva el techo de `learnedEchoRms`
 *   a `0.135` *exclusivamente mientras Kore reproduce audio activo + `240 ms` de cola acústica del poste* (`activePostEchoWindow`),
 *   exigiendo `>= 6` bloques sobre `learnedEchoRms * 1.22` para evitar autocortes por retorno HME (`RMS 0.065–0.125`).
 */
export interface KorePlaybackBargeInGuardOptions {
    continuationGraceActive?: boolean
    minConsecutiveChunks?: number
    thresholdOverrideRms?: number
    outputRms?: number
    playbackElapsedMs?: number
    noAec?: boolean
    /** `true` exclusivamente mientras Kore reproduce audio activo + `240 ms` de cola acústica del poste HME. */
    activePostEchoWindow?: boolean
    /** Piso RMS aprendido del hablante principal (`<= 0.025`) para que voces lejanas de acompañante no disparen barge-in. */
    companionFloorRms?: number
    /** `true` mientras hay audio de Kore reproduciéndose activamente; `false` durante la cola silenciosa post-playback. */
    playbackActive?: boolean
}

/** Orden 277: bloques de 32 ms de cola de eco del poste HME tras terminar Kore (8 ≈ 256 ms). */
const KORE_POST_PLAYBACK_ECHO_TAIL_CHUNKS = 8
/** Orden 277: bloques sostenidos de voz (3 ≈ 96 ms) después de la cola de eco para liberar la voz del cliente. */
const KORE_POST_PLAYBACK_SUSTAINED_VOICE_CHUNKS = 3

export class KorePlaybackBargeInGuard {
    private latched = false
    private consecutiveAbove = 0
    private lastRegime: 1 | 2 | 3 = 3
    private preOnsetQueue: ArrayBuffer[] = []
    private onsetChunks: ArrayBuffer[] = []
    private learnedEchoRms = 0
    private postPlaybackQuietChunks = 0
    private postPlaybackLineCleared = false
    /** Bloques (32 ms) transcurridos desde que Kore dejó de reproducir audio (orden 277). */
    private postPlaybackChunks = 0
    /** Voz sostenida del cliente capturada tras la cola de eco del poste (orden 277: no perder lo dicho al terminar Kore). */
    private postPlaybackTailHeld: ArrayBuffer[] = []
    private silenceCache = new Map<number, ArrayBuffer>()

    get isLatched(): boolean {
        return this.latched
    }

    get learnedEchoFloorRms(): number {
        return this.learnedEchoRms
    }

    get hasPendingState(): boolean {
        return this.latched || this.consecutiveAbove > 0 || this.preOnsetQueue.length > 0
    }

    /** Calibra hacia arriba el piso de auto-eco aprendido (tope `0.135` en `noAec: true` para retorno HME LINE IN; `0.058` con AEC). */
    bumpLearnedEchoFloor(rms: number, opts?: { noAec?: boolean }): number {
        const safe = Number.isFinite(rms) && rms > 0 ? rms : 0
        if (safe > 0) {
            const maxCap = opts?.noAec ? KORE_HME_NO_AEC_MAX_LEARNED_ECHO_RMS : 0.058
            this.learnedEchoRms = Math.min(maxCap, Math.max(this.learnedEchoRms, safe))
        }
        return this.learnedEchoRms
    }

    /** Decae gradualmente el piso aprendido de eco tras un turno limpio para no bloquear interrupciones legítimas. */
    decayLearnedEchoFloor(): number {
        if (this.learnedEchoRms > 0) {
            const next = this.learnedEchoRms * 0.90
            this.learnedEchoRms = next < 0.015 ? 0 : next
        }
        return this.learnedEchoRms
    }

    /**
     * Drena y devuelve los bloques iniciales de voz (`preOnsetQueue` reciente + `onsetChunks`) acumulados
     * justo antes de que expire `echoWindowActive` (`240..360 ms` post-Kore), evitando amputar primeras sílabas (`DSP-02`).
     */
    consumePendingOnsetAndReset(): ArrayBuffer[] {
        const flushed =
            !this.latched && this.consecutiveAbove > 0 && this.onsetChunks.length > 0
                ? [...this.preOnsetQueue.slice(-2), ...this.onsetChunks]
                : []
        this.reset()
        return flushed
    }

    reset(): void {
        this.latched = false
        this.consecutiveAbove = 0
        this.lastRegime = 3
        this.preOnsetQueue = []
        this.onsetChunks = []
        this.postPlaybackQuietChunks = 0
        this.postPlaybackLineCleared = false
        this.postPlaybackChunks = 0
        this.postPlaybackTailHeld = []
    }

    /** Limpieza completa al iniciar o cerrar sesión de un vehículo (borra también learnedEchoRms). */
    resetSession(): void {
        this.reset()
        this.learnedEchoRms = 0
    }

    private getSilence(byteLength: number): ArrayBuffer {
        let buf = this.silenceCache.get(byteLength)
        if (!buf) {
            buf = new ArrayBuffer(byteLength)
            this.silenceCache.set(byteLength, buf)
        }
        return buf
    }

    processDuringPlayback(
        pcm: ArrayBuffer,
        rms: number,
        effectiveGateThresholdRms: number,
        opts?: KorePlaybackBargeInGuardOptions
    ): KoreBargeInGuardStep {
        const grace = opts?.continuationGraceActive === true
        const noAec = opts?.noAec === true
        const safeOutputRms =
            typeof opts?.outputRms === 'number' && Number.isFinite(opts.outputRms) && opts.outputRms > 0
                ? opts.outputRms
                : 0
        const playbackElapsedMs =
            typeof opts?.playbackElapsedMs === 'number' && Number.isFinite(opts.playbackElapsedMs)
                ? opts.playbackElapsedMs
                : 9999
        // Ventana activa de eco del poste HME: activa mientras hay audio de Kore + 240 ms post-playback
        const activePostEchoWindow =
            typeof opts?.activePostEchoWindow === 'boolean'
                ? opts.activePostEchoWindow
                : safeOutputRms > 0 || (playbackElapsedMs >= 0 && playbackElapsedMs < 9000)
        const baseThreshold = computeKoreBargeInThresholdRms(effectiveGateThresholdRms, {
            noAec,
            activeEcho: noAec && activePostEchoWindow,
        })
        const safeCompanionFloor =
            typeof opts?.companionFloorRms === 'number' && Number.isFinite(opts.companionFloorRms) && opts.companionFloorRms > 0
                ? Math.min(0.025, opts.companionFloorRms)
                : 0
        const effectiveLearnedEcho =
            noAec && activePostEchoWindow
                ? Math.min(KORE_HME_NO_AEC_MAX_LEARNED_ECHO_RMS, this.learnedEchoRms)
                : !noAec
                    ? Math.min(0.058, this.learnedEchoRms)
                    : 0
        const echoMarginFloor =
            noAec && activePostEchoWindow
                ? effectiveLearnedEcho * KORE_HME_NO_AEC_ECHO_MARGIN_MULTIPLIER
                : effectiveLearnedEcho * 1.15

        let currentRegime: 1 | 2 | 3
        let autoThreshold: number
        let autoRequiredChunks: number
        if (playbackElapsedMs >= 0 && playbackElapsedMs < 650) {
            // Régimen 1: ventana inicial de convergencia AEC / ataque del poste HME (0–650 ms)
            currentRegime = 1
            autoThreshold = Math.max(
                baseThreshold,
                safeOutputRms * (noAec ? 0.65 : 0.55),
                echoMarginFloor,
                noAec ? 0.095 : 0.085
            )
            autoRequiredChunks = 6
        } else if (safeOutputRms >= (noAec ? 0.040 : 0.055)) {
            // Régimen 2: sílabas activas en bocina — techo en escala rawBandRms pre-AGC coherente con learnedEchoRms <= 0.075 * 1.22 = 0.0915
            currentRegime = 2
            autoThreshold = Math.min(
                noAec && activePostEchoWindow ? 0.195 : noAec ? 0.145 : 0.095,
                Math.max(
                    baseThreshold,
                    safeOutputRms * (noAec ? 0.52 : 0.38),
                    noAec && activePostEchoWindow ? echoMarginFloor : effectiveLearnedEcho * 1.25,
                    safeCompanionFloor,
                    noAec ? 0.060 : 0.052
                )
            )
            autoRequiredChunks = 6
        } else {
            // Régimen 3: si sigue dentro de playback activo + 240 ms de cola HME en noAec, exige >= 6 bloques sobre learnedEchoRms * 1.22;
            // fuera de esa cola (activePostEchoWindow === false), cae al piso suave (<= 0.025) para no bloquear finales suaves del conductor.
            currentRegime = 3
            const enforceHmeBounceGuard = noAec && activePostEchoWindow && effectiveLearnedEcho > 0
            autoThreshold =
                grace && !noAec
                    ? Math.min(baseThreshold, KORE_CONTINUATION_GRACE_RMS_THRESHOLD)
                    : Math.max(baseThreshold, echoMarginFloor, safeCompanionFloor)
            autoRequiredChunks = enforceHmeBounceGuard
                ? 6
                : grace
                    ? KORE_CONTINUATION_GRACE_MIN_CHUNKS
                    : KORE_BARGE_IN_MIN_CONSECUTIVE_CHUNKS
        }
        // Evita acarreo al bajar de un régimen estricto (R1/R2) a R3: 3 bloques en R2 + 1 bloque débil en R3 no deben disparar corte
        if (!this.latched && currentRegime > this.lastRegime && this.consecutiveAbove > 0) {
            this.consecutiveAbove = 0
            this.onsetChunks = []
        }
        this.lastRegime = currentRegime

        const threshold =
            typeof opts?.thresholdOverrideRms === 'number' &&
            Number.isFinite(opts.thresholdOverrideRms) &&
            opts.thresholdOverrideRms > 0
                ? opts.thresholdOverrideRms
                : autoThreshold
        const requiredChunks =
            typeof opts?.minConsecutiveChunks === 'number' &&
            Number.isInteger(opts.minConsecutiveChunks) &&
            opts.minConsecutiveChunks >= 1
                ? opts.minConsecutiveChunks
                : autoRequiredChunks
        if (this.latched) {
            return {
                suppressed: false,
                justTriggeredBargeIn: false,
                bargeInLatched: true,
                bargeInThresholdRms: threshold,
                chunksToForward: [pcm],
            }
        }

        const safeRms = Number.isFinite(rms) && rms >= 0 ? rms : 0
        if (opts?.playbackActive === true) {
            this.postPlaybackQuietChunks = 0
            this.postPlaybackLineCleared = false
            this.postPlaybackChunks = 0
            this.postPlaybackTailHeld = []
        } else if (opts?.playbackActive === false) {
            if (this.postPlaybackLineCleared) {
                return {
                    suppressed: false,
                    justTriggeredBargeIn: false,
                    bargeInLatched: false,
                    bargeInThresholdRms: effectiveGateThresholdRms,
                    chunksToForward: [pcm],
                }
            }
            this.postPlaybackChunks += 1
            // Orden 277: el eco del poste HME se apaga en <= ~256 ms (8 bloques). Si después de eso sigue habiendo
            // energía sostenida, es el cliente hablando: se libera su voz en lugar de reemplazarla por silencio.
            if (safeRms >= 0.0038 && this.postPlaybackChunks > KORE_POST_PLAYBACK_ECHO_TAIL_CHUNKS) {
                this.postPlaybackTailHeld.push(pcm.slice(0))
                if (this.postPlaybackTailHeld.length >= KORE_POST_PLAYBACK_SUSTAINED_VOICE_CHUNKS) {
                    this.latched = true
                    const flushed = [...this.postPlaybackTailHeld]
                    this.postPlaybackTailHeld = []
                    this.preOnsetQueue = []
                    this.onsetChunks = []
                    this.consecutiveAbove = 0
                    return {
                        suppressed: false,
                        justTriggeredBargeIn: false,
                        bargeInLatched: true,
                        bargeInThresholdRms: effectiveGateThresholdRms,
                        chunksToForward: flushed,
                    }
                }
            }
            if (safeRms < 0.0038) {
                this.postPlaybackQuietChunks += 1
                if (this.postPlaybackQuietChunks >= 2) {
                    this.postPlaybackLineCleared = true
                    this.preOnsetQueue = []
                    this.onsetChunks = []
                    this.consecutiveAbove = 0
                    return {
                        suppressed: false,
                        justTriggeredBargeIn: false,
                        bargeInLatched: false,
                        bargeInThresholdRms: effectiveGateThresholdRms,
                        chunksToForward: [pcm],
                    }
                }
            } else {
                this.postPlaybackQuietChunks = 0
            }
        }
        if (safeRms >= threshold) {
            this.consecutiveAbove += 1
            this.onsetChunks.push(pcm.slice(0))
            if (this.consecutiveAbove >= requiredChunks) {
                this.latched = true
                const flushed = [...this.preOnsetQueue, ...this.onsetChunks]
                this.preOnsetQueue = []
                this.onsetChunks = []
                return {
                    suppressed: false,
                    justTriggeredBargeIn: true,
                    bargeInLatched: true,
                    bargeInThresholdRms: threshold,
                    chunksToForward: flushed,
                }
            }
            return {
                suppressed: true,
                justTriggeredBargeIn: false,
                bargeInLatched: false,
                bargeInThresholdRms: threshold,
                chunksToForward: [this.getSilence(pcm.byteLength)],
            }
        }

        if (this.onsetChunks.length > 0) {
            this.preOnsetQueue.push(...this.onsetChunks)
            this.onsetChunks = []
        }
        this.consecutiveAbove = 0
        this.preOnsetQueue.push(pcm.slice(0))
        while (this.preOnsetQueue.length > KORE_BARGE_IN_PRE_ONSET_CHUNKS) {
            this.preOnsetQueue.shift()
        }
        return {
            suppressed: true,
            justTriggeredBargeIn: false,
            bargeInLatched: false,
            bargeInThresholdRms: threshold,
            chunksToForward: [this.getSilence(pcm.byteLength)],
        }
    }

    process(
        pcm: ArrayBuffer,
        rms: number,
        effectiveGateThresholdRms: number,
        opts?: KorePlaybackBargeInGuardOptions
    ): KoreBargeInGuardStep {
        return this.processDuringPlayback(pcm, rms, effectiveGateThresholdRms, opts)
    }
}

export function shouldSuppressLocalFastClipSpeakerEcho(params: {
    playbackActive: boolean
    localFastClipStartedAt: number
    micMode: 'vad' | 'ptt'
    rms: number
}): boolean {
    if (!params.playbackActive || !(params.localFastClipStartedAt > 0) || params.micMode !== 'vad') {
        return false
    }
    return !(Number.isFinite(params.rms) && params.rms >= KORE_LOCAL_CLIP_ECHO_RMS_FLOOR)
}

/** Si el socket acumula más de esto sin enviar, se descartan bloques de mic (backpressure). */
const WS_BACKPRESSURE_BYTES = 512 * 1024

/** Señal de llegada del carro cuando no hay saludo pregrabado en caché (saludo oficial bilingüe del dueño). */
const ARRIVAL_CUE: Record<KoreLang, string> = {
    es: '[DRIVE-THRU ARRIVAL] A customer just pulled up to the speaker. Greet them NOW with the exact bilingual greeting: "Welcome to Tacos Gavilan, ¿cómo te puedo ayudar?"',
    en: '[DRIVE-THRU ARRIVAL] A customer just pulled up to the speaker. Greet them NOW with the exact bilingual greeting: "Welcome to Tacos Gavilan, ¿cómo te puedo ayudar?"',
}

/** Contexto inicial fonéticamente neutral bilingüe (ES/EN) inyectado en `clientContent` junto al saludo pregrabado bilingüe. */
export const KORE_SEEDED_GREETING_CUE: Record<'es' | 'en', string> = {
    es: '[DRIVE-THRU SPEAKER ARRIVAL — BILINGUAL PHONETIC LISTENING (ENGLISH / ESPAÑOL / SPANGLISH): The car at the speaker just heard our pre-recorded bilingual greeting ("Welcome to Tacos Gavilan, ¿cómo te puedo ayudar?") shown in the next model turn. CRITICAL ASR & LANGUAGE RULE: We do NOT know the driver\'s language yet — the driver may start speaking 100% in ENGLISH, 100% in SPANISH, or SPANGLISH. Listen strictly to the real acoustic phonemes without forcing Spanish words onto English audio (or vice versa), and respond 100% in whichever language the driver actually speaks.]',
    en: '[DRIVE-THRU SPEAKER ARRIVAL — BILINGUAL PHONETIC LISTENING (ENGLISH / ESPAÑOL / SPANGLISH): The car at the speaker just heard our pre-recorded bilingual greeting ("Welcome to Tacos Gavilan, ¿cómo te puedo ayudar?") shown in the next model turn. CRITICAL ASR & LANGUAGE RULE: We do NOT know the driver\'s language yet — the driver may start speaking 100% in ENGLISH, 100% in SPANISH, or SPANGLISH. Listen strictly to the real acoustic phonemes without forcing English words onto Spanish audio (or vice versa), and respond 100% in whichever language the driver actually speaks.]',
}

/** Directiva silenciosa para conmutar o bloquear idioma en caliente (solo cuando Kore no está reproduciendo audio). */
export const KORE_SYSTEM_LANG_SWITCH_CUE: Record<'es' | 'en', string> = {
    en: '[SYSTEM LANGUAGE LOCK -> ENGLISH] Selected language is ENGLISH. Respond strictly 100% in English from now on and keep it locked unless the customer explicitly asks to switch languages.',
    es: '[SYSTEM LANGUAGE LOCK -> SPANISH] Idioma seleccionado: ESPAÑOL. Mantente estrictamente 100% en español y no cambies de idioma salvo que el cliente pida cambiar explícitamente.',
}

/** Evalúa el siguiente idioma activo de la sesión a partir de lo hablado por el cliente (ignorando basura STT no latina). */
export function resolveNextKoreSessionLang(
    text: string,
    currentLang: 'es' | 'en',
    activeThirdLangCode: KoreThirdLanguageCode | null = null
): 'es' | 'en' {
    const clean = String(text ?? '').trim()
    if (!clean || isNonLatinNoiseTranscript(clean, activeThirdLangCode)) return currentLang
    return detectKoreSpokenLanguage(clean, currentLang)
}

const NON_LATIN_THIRD_LANG_CODES: ReadonlySet<KoreThirdLanguageCode> = new Set([
    'ja',
    'ko',
    'zh',
    'ar',
    'ru',
    'hi',
    'hy',
])

const NEUTRAL_MENU_LOANWORD_ONLY_RE =
    /^\s*(?:(?:el|la|los|las|un|una|de|con|sin|y|and|with|no|a|the|tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|platos?|plates?|nachos?|asada|pastor|adobada|pollo|chicken|steak|beef|pork|cabeza|lengua|buche|chorizo|carnitas|veggie|vegetariano|vegetariana|super|súper|supreme|regular|horchata|jamaica|tamarindo|pina|piña|champurrado|coffee|cafe|café|coca|coke|sprite|fanta|jarritos|agua|flan|cheesecake|medium|mediana|large|grande|gallon|galon|corn|maiz|maíz|flour|harina|ok|okay|yes|\d+)[\s.,!?]*){1,6}$/i

/** Evidencia clara de saludo, cortesía, pedido o gramática real en inglés (incluye frases cuyo verbo inicial fue recortado en el poste HME: 5bab69b2, d82f6d51). */
const CLEAR_ENGLISH_AUTO_SWITCH_INTENT_RE =
    /\b(?:hi|hello|hey(?:\s+there)?|yeah|yep|how\s+are\s+you|good\s+(?:morning|afternoon|evening)|excuse\s+me|please|thank\s+you|thanks|sure|sounds\s+good|i['’]?m\s+ready|im\s+ready|what\s+do\s+you\s+have|two\s+of\s+them|one\s+of\s+them|three\s+of\s+them|can\s+i\s+(?:get|have|order|add|do)|could\s+i\s+(?:get|have|order|add)|may\s+i\s+(?:get|have|order)|let\s+me\s+(?:get|have|do)|give\s+me|gimme|i\s+(?:want|would\s+like|need|ordered|will\s+take)|i['’]?d\s+like|i['’]?ll\s+(?:take|have|do|get)|we['’]?ll\s+(?:take|have|get)|we\s+(?:want|would\s+like|need)|make\s+it|add\s+(?:some|extra|a|one|two|three)|take\s+off|remove\s+the|a\s+(?:sprite|coke|diet\s+coke|lemonade|iced\s+tea|fanta|horchata|jamaica|burrito|super\s+burrito|taco|quesadilla|mulita|torta|sope|medium|large)|with\s+cheese|tacos?\s+with|rice(?:,\s*|\s+)and\s+beans|beans(?:,\s*|\s+)and\s+rice|(?:one|two|three|four|five|six)\s+(?:carne\s+asada|steak|chicken|chorizo|carnitas|cabeza|lengua|al\s+pastor)|(?:chicken|steak)\s+(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|plates?)|grilled\s+onions?|on\s+the\s+side|sour\s+cream|however\s+it\s+(?:usually|normally)\s+comes|that(?:['’]?ll|\s+will)\s+be\s+(?:all|it|everything)|without\s+(?:onion|onions|cilantro|cheese|beans|rice|salsa|cream|sour\s+cream|guacamole)|no\s+(?:onion|onions|cilantro|cheese|beans|rice|salsa|sour\s+cream|guacamole)|that['’]?s\s+(?:all|it|everything|right|correct)|nothing\s+else|all\s+set|hold\s+on|wait\s+a\s+(?:second|sec|moment|minute)|one\s+(?:moment|second|minute)|just\s+a\s+(?:moment|second|minute)|cancel\s+(?:my|the)\s+order|never\s+mind|how\s+much|what['’]?s\s+my\s+total|my\s+order|the\s+menu|pick\s+up|picking\s+up|drive[\s-]*thru|apple\s+pay|hear\s+me)\b/i

const SPANISH_SPANGLISH_CONNECTOR_RE = /\b(?:de\s+asada|de\s+pastor|de\s+pollo|de\s+chorizo|de\s+carnitas|de\s+cabeza|de\s+lengua|de\s+buche|con\s+todo|sin\s+cebolla|sin\s+cilantro|por\s+favor|quiero|dame|deme|voy\s+a|para\s+llevar)\b/i
const SPANISH_SYMMETRIC_SWITCH_RE = /\b(?:hola|buenos\s+d[ií]as|buenas\s+(?:tardes|noches)|quiero|quisiera|dame|deme|ponme|me\s+das?|queda|quedan|reg[aá]l[ea]me|me\s+pone|por\s+favor|gracias|cu[aá]nto|es\s+todo|nada\s+m[aá]s|sin\s+cebolla|sin\s+cilantro|con\s+todo|uno|una|dos|tres|cuatro|cinco|para\s+llevar|est[aá]\s+bien|correcto|esp[eé]rame|cancela)\b/i

const ANY_NON_LATIN_SCRIPT_CHAR_RE =
    /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Arabic}\p{Script=Cyrillic}\p{Script=Devanagari}\p{Script=Armenian}]/u

/** Verifica si una frase en inglés tiene intención real de cliente (saludo, pedido o dominio de restaurante) para evitar falsos giros como "What's the other three?". */
export function hasClearEnglishCustomerIntentForAutoSwitch(rawText: string): boolean {
    const clean = String(rawText ?? '').trim()
    if (!clean) return false
    return CLEAR_ENGLISH_AUTO_SWITCH_INTENT_RE.test(clean)
}

/**
 * Construye un mensaje `clientContent` para inyectar contexto de sistema/idioma en Gemini Live:
 * - `shouldTriggerModelReply = false` (por defecto): inyecta en silencio (`turnComplete: false`) sin obligar a Kore a hablar.
 * - `shouldTriggerModelReply = true`: usado únicamente en `ARRIVAL_CUE` y `releaseCue` cuando Kore sí debe tomar la palabra.
 */
export function buildSilentContextClientContent(
    cueText: string,
    shouldTriggerModelReply = false
): {
    clientContent: {
        turns: [{ role: 'user'; parts: [{ text: string }] }]
        turnComplete: boolean
    }
} {
    return {
        clientContent: {
            turns: [{ role: 'user', parts: [{ text: String(cueText ?? '').trim() }] }],
            turnComplete: Boolean(shouldTriggerModelReply),
        },
    }
}

/** Retorna `true` si el texto de salida carece de letras y dígitos (ej. `"..."`, `"…"`, `". . ."`, `""`). */
export function isMeaninglessEllipsisOrPunctuationOutput(text: string): boolean {
    const trimmed = String(text ?? '').trim()
    if (!trimmed) return true
    return !/[\p{L}\p{N}]/u.test(trimmed)
}

export function buildKoreThirdLangSwitchCue(match: KoreThirdLanguageMatch): string {
    return '[SYSTEM LANGUAGE SWITCH -> ' + match.nameEn.toUpperCase() + ' (' + match.code + ')] Customer is speaking ' + match.nameEn + '. Respond warmly and concisely 100% in natural ' + match.nameEn + ' while keeping Tacos Gavilan menu item names clear, prices strictly in USD dollars ($), and standard POS tool calls.'
}

export function buildKoreThirdLangLockCue(match: KoreThirdLanguageMatch): string {
    return '[SYSTEM LANGUAGE LOCK -> ' + match.nameEn.toUpperCase() + ' (' + match.code + ')] Keep responding 100% in ' + match.nameEn + ' to the customer; ignore background Spanish/English bystander chatter.'
}

export interface KoreLiveLanguageResolution {
    baseLang: 'es' | 'en'
    thirdLang: KoreThirdLanguageMatch | null
    switchCue: string | null
    /** `true` cuando el idioma del cliente ya fue establecido en Turno 1 o seleccionado explícitamente (queda bloqueado hasta nueva petición). */
    langLocked: boolean
    /** `true` cuando el idioma fue fijado por petición explícita del cliente o botón manual. */
    explicitlyLocked: boolean
}

export interface ResolveKoreLiveLanguageOptions {
    hadRecentNonLatinNoise?: boolean
    /** Si `true`, el idioma actual ya fue seleccionado/establecido y NO debe auto-cambiar sin petición explícita del cliente (Regla dueño Orden #489). */
    langLocked?: boolean
    /** Si `true`, el bloqueo vino de petición explícita o selector manual. */
    explicitlyLocked?: boolean
}

/**
 * Resuelve y mantiene bloqueado el idioma seleccionado del vehículo actual (Regla dueño 2026-12-17 Orden #489):
 * 1. Petición explícita de cambio de idioma (`isExplicitBaseLanguageSwitchRequest` ES↔EN o petición de 3.er idioma):
 *    siempre cambia al instante (ilimitadas veces ES ↔ EN ↔ 3.er idioma) y bloquea el nuevo idioma elegido.
 * 2. Antes de establecer idioma en Turno 1 (`langLocked === false`): escucha de forma neutral ES/EN;
 *    detecta inglés o español real en el primer turno del cliente y bloquea ese idioma (palabras neutras del menú
 *    como "regular"/"Sprite"/"al pastor" o ruido corto "lo" mantienen `langLocked: false` hasta escuchar idioma real).
 * 3. Una vez establecido o seleccionado (`langLocked === true`): MANTIENE BLOQUEADO ese idioma durante toda la orden
 *    sin deriva por nombres del menú ni frases sueltas; únicamente cambia si el cliente pide cambiar de idioma.
 */
export function resolveKoreLiveLanguageState(
    text: string,
    currentBaseLang: 'es' | 'en',
    currentThirdLang: KoreThirdLanguageMatch | null,
    opts?: ResolveKoreLiveLanguageOptions
): KoreLiveLanguageResolution {
    const activeCode = currentThirdLang?.code ?? null
    const wasLocked = opts?.langLocked === true
    const wasExplicit = opts?.explicitlyLocked === true
    const clean = String(text ?? '').trim()
    if (!clean || isNonLatinNoiseTranscript(clean, activeCode)) {
        return {
            baseLang: currentBaseLang,
            thirdLang: currentThirdLang,
            switchCue: null,
            langLocked: wasLocked,
            explicitlyLocked: wasExplicit,
        }
    }

    // 1) Cambio explícito solicitado por el cliente (ES <-> EN): permitido ilimitadas veces y bloquea el nuevo idioma elegido.
    const explicitBaseSwitch = isExplicitBaseLanguageSwitchRequest(clean)
    if (explicitBaseSwitch !== null) {
        const changed = currentThirdLang !== null || explicitBaseSwitch !== currentBaseLang || !wasLocked
        return {
            baseLang: explicitBaseSwitch,
            thirdLang: null,
            switchCue: changed ? KORE_SYSTEM_LANG_SWITCH_CUE[explicitBaseSwitch] : null,
            langLocked: true,
            explicitlyLocked: true,
        }
    }

    // 2) Petición o habla clara de 3.er idioma: solo cambia si no hay candado base activo O si es una petición explícita de idioma
    const detectedThird = detectKoreThirdLanguage(clean)
    if (detectedThird) {
        const isExplicitThirdReq =
            /\b(?:do\s+you\s+speak|can\s+(?:you|we)\s+speak|speak(?:\s+in)?|switch(?:\s+to)?|hablas?|hablan|puedes?\s+hablar|cambia(?:me|r)?|cambie(?:mos)?|fala(?:m)?|parlez|sprechen|parla|marunong)\b/i.test(
                clean
            )
        if (!wasLocked || currentThirdLang !== null || isExplicitThirdReq) {
            const changed = currentThirdLang?.code !== detectedThird.code
            return {
                baseLang: currentBaseLang,
                thirdLang: detectedThird,
                switchCue: changed ? buildKoreThirdLangSwitchCue(detectedThird) : null,
                langLocked: true,
                explicitlyLocked: isExplicitThirdReq || wasExplicit,
            }
        }
    }

    // 3) Si hay un 3.er idioma bloqueado, mantenerlo firme salvo petición explícita arriba
    if (currentThirdLang !== null) {
        const isNonLatinSession = NON_LATIN_THIRD_LANG_CODES.has(currentThirdLang.code)
        const hasLatinChars = /[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/.test(clean)
        const hasClientScript = matchesThirdLanguageScript(clean, currentThirdLang.code)
        const shouldReinforceLock =
            isNonLatinSession &&
            hasLatinChars &&
            !hasClientScript &&
            !NEUTRAL_MENU_LOANWORD_ONLY_RE.test(clean)
        return {
            baseLang: currentBaseLang,
            thirdLang: currentThirdLang,
            switchCue: shouldReinforceLock ? buildKoreThirdLangLockCue(currentThirdLang) : null,
            langLocked: true,
            explicitlyLocked: wasExplicit,
        }
    }

    // 4) Si el idioma base (ES o EN) ya estaba activo:
    // - Si fue bloqueado por petición EXPLÍCITA del cliente ("en español"/"speak English"): mantenerlo firme hasta otra petición explícita.
    // - Si solo fue detectado automáticamente (ej. cliente dijo "Hello." en Turno 1 pero luego pidió "Dos tacos de carne asada" en español):
    //   cambiar fluidamente al idioma claro que el cliente está hablando (ES ↔ EN), ignorando palabras neutras sueltas ("Regular", "Asada").
    if (wasLocked) {
        if (!wasExplicit) {
            const hasClearSpanish =
                SPANISH_SPANGLISH_CONNECTOR_RE.test(clean) || SPANISH_SYMMETRIC_SWITCH_RE.test(clean)
            const hasClearEnglish = hasClearEnglishCustomerIntentForAutoSwitch(clean)
            if (currentBaseLang === 'en' && hasClearSpanish && !hasClearEnglish) {
                return {
                    baseLang: 'es',
                    thirdLang: null,
                    switchCue: KORE_SYSTEM_LANG_SWITCH_CUE.es,
                    langLocked: true,
                    explicitlyLocked: false,
                }
            }
            if (currentBaseLang === 'es' && hasClearEnglish && !hasClearSpanish) {
                return {
                    baseLang: 'en',
                    thirdLang: null,
                    switchCue: KORE_SYSTEM_LANG_SWITCH_CUE.en,
                    langLocked: true,
                    explicitlyLocked: false,
                }
            }
        }
        const reinforceAfterNoise =
            currentBaseLang === 'es' &&
            opts?.hadRecentNonLatinNoise === true &&
            NEUTRAL_MENU_LOANWORD_ONLY_RE.test(clean)
        return {
            baseLang: currentBaseLang,
            thirdLang: null,
            switchCue: reinforceAfterNoise ? KORE_SYSTEM_LANG_SWITCH_CUE.es : null,
            langLocked: true,
            explicitlyLocked: wasExplicit,
        }
    }

    // 5) Turno 1 sin idioma bloqueado todavía: detección bilingüe neutral ES/EN
    const loanwordNeutralizedForDetect = clean.replace(/\bal\s+pastor\b/gi, 'pastor')
    const rawDetectedBase = detectKoreSpokenLanguage(loanwordNeutralizedForDetect, currentBaseLang)
    const hasClearSpanishMarkers =
        SPANISH_SPANGLISH_CONNECTOR_RE.test(clean) || SPANISH_SYMMETRIC_SWITCH_RE.test(clean)
    const hasClearEnglishIntent = hasClearEnglishCustomerIntentForAutoSwitch(clean)
    const isNeutralOrShortOnly =
        NEUTRAL_MENU_LOANWORD_ONLY_RE.test(clean) || clean.replace(/[^\p{L}]/gu, '').length <= 3

    // Palabras sueltas neutras ("lo", "regular", "Sprite", "al pastor") NO bloquean idioma todavía: esperan el siguiente turno
    if (isNeutralOrShortOnly && !hasClearEnglishIntent && !hasClearSpanishMarkers) {
        return {
            baseLang: currentBaseLang,
            thirdLang: null,
            switchCue: opts?.hadRecentNonLatinNoise && currentBaseLang === 'es' ? KORE_SYSTEM_LANG_SWITCH_CUE.es : null,
            langLocked: false,
            explicitlyLocked: false,
        }
    }

    // Si en Turno 1 el cliente habla claro inglés (sin gramática española real) -> cambiar y BLOQUEAR en inglés al instante
    if ((rawDetectedBase === 'en' || hasClearEnglishIntent) && !hasClearSpanishMarkers) {
        const switched = currentBaseLang !== 'en'
        return {
            baseLang: 'en',
            thirdLang: null,
            switchCue: switched ? KORE_SYSTEM_LANG_SWITCH_CUE.en : null,
            langLocked: true,
            explicitlyLocked: false,
        }
    }

    // Si en Turno 1 el cliente habla claro español (marcadores reales de español, evitando bloquear por gibberish sin intención de restaurante) -> BLOQUEAR en español
    if (hasClearSpanishMarkers || (rawDetectedBase === 'es' && !hasClearEnglishIntent && !isNeutralOrShortOnly)) {
        const switched = currentBaseLang !== 'es'
        return {
            baseLang: 'es',
            thirdLang: null,
            switchCue: switched || opts?.hadRecentNonLatinNoise ? KORE_SYSTEM_LANG_SWITCH_CUE.es : null,
            langLocked: true,
            explicitlyLocked: false,
        }
    }

    return {
        baseLang: currentBaseLang,
        thirdLang: null,
        switchCue: null,
        langLocked: false,
        explicitlyLocked: false,
    }
}

/** Valor centinela en el selector de canal secundario para leer el Canal 2 (Right) de una interfaz USB estéreo. */
export const KORE_STEREO_RIGHT_CHANNEL_ID = '__stereo_right__'
export const KORE_LANE_SESSION_STORAGE_KEY = 'teg_kore_lane_channel'
export const KORE_OUTPUT_CHANNEL_SESSION_STORAGE_KEY = 'teg_kore_output_channel'

/** Voces femeninas soportadas por Gemini Live para Kore Drive-Thru. */
export type KoreVoiceName = 'Kore' | 'Zephyr' | 'Aoede'
export const KORE_VOICE_OPTIONS: readonly KoreVoiceName[] = ['Kore', 'Zephyr', 'Aoede'] as const
export const KORE_DEFAULT_VOICE_NAME: KoreVoiceName = 'Kore'
export const KORE_VOICE_PACE_OPTIONS = [1.0, 1.06, 1.12] as const
export type KoreVoicePace = (typeof KORE_VOICE_PACE_OPTIONS)[number]
export const KORE_VOICE_STORAGE_KEY = 'teg_kore_voice_name'
export const KORE_PACE_STORAGE_KEY = 'teg_kore_voice_pace'

export function parseKoreVoiceName(raw: unknown): KoreVoiceName {
    return raw === 'Kore' || raw === 'Zephyr' || raw === 'Aoede' ? raw : KORE_DEFAULT_VOICE_NAME
}

export function parseKoreVoicePace(raw: unknown): KoreVoicePace {
    const num = typeof raw === 'number' ? raw : Number(raw)
    if (Math.abs(num - 1.0) < 0.005) return 1.0
    if (Math.abs(num - 1.12) < 0.005) return 1.12
    if (Math.abs(num - 1.06) < 0.005) return 1.06
    return KORE_DEFAULT_PLAYBACK_RATE
}

/**
 * Garantiza consistencia vocal 100%: los Fast Clips pregrabados en Supabase fueron grabados únicamente con voz `Kore`,
 * por lo que SOLO se reproducen cuando la sesión activa usa `voiceName === 'Kore'`.
 */
export function shouldUseKorePreRecordedFastClips(voiceName: KoreVoiceName): boolean {
    return voiceName === 'Kore'
}

export function parseKoreLaneChannelParam(raw: string | null | undefined): KoreLaneAudioChannel | null {
    const norm = String(raw ?? '').trim().toLowerCase()
    if (norm === '1' || norm === 'left' || norm === 'l' || norm === 'j7') return 'left'
    if (norm === '2' || norm === 'right' || norm === 'r' || norm === 'j16') return 'right'
    if (norm === 'both' || norm === '0' || norm === 'mono' || norm === 'standard') return 'both'
    return null
}

export function resolveInitialKoreLaneChannel(search: string, sessionStored: string | null | undefined): KoreLaneAudioChannel {
    try {
        const params = new URLSearchParams(search || '')
        const fromUrl = parseKoreLaneChannelParam(params.get('lane'))
        if (fromUrl) return fromUrl
    } catch {
        // ignore malformed URLSearchParams
    }
    const fromSession = parseKoreLaneChannelParam(sessionStored)
    return fromSession ?? 'both'
}

export function resolveInitialKoreOutputChannelOverride(
    search: string,
    sessionStored: string | null | undefined,
): KoreLaneAudioChannel | null {
    try {
        const params = new URLSearchParams(search || '')
        const rawUrl = params.get('out') ?? params.get('output')
        if (rawUrl !== null) {
            const norm = rawUrl.trim().toLowerCase()
            if (norm === 'auto' || norm === 'same' || norm === '') return null
            const parsed = parseKoreLaneChannelParam(rawUrl)
            if (parsed) return parsed
        }
    } catch {
        // ignore malformed URLSearchParams
    }
    return parseKoreLaneChannelParam(sessionStored)
}

/** Ventana de gracia (ms) tras soltar A1 / terminar VAD de cajera para que el paquete final de transcripción siga siendo 'cashier'. */
export const KORE_CASHIER_SPEECH_GRACE_MS = 900

export function createEmptyKoreCashierMeta(): KoreCashierInterventionMeta {
    return {
        triggered: false,
        triggerSource: null,
        triggeredAt: null,
        resumedToKoreCount: 0,
        cashierTurnCount: 0,
    }
}

/** Sintetiza los turnos hablados durante la intervención de cajera para inyectarlos al devolver el control a Kore. */
export function buildKoreTakeoverTranscriptSummary(
    entries: readonly { role: string; text: string }[],
    lang: 'es' | 'en'
): string {
    const parts: string[] = []
    for (const entry of entries) {
        const clean = String(entry.text ?? '').replace(/\s+/g, ' ').trim()
        if (!clean) continue
        if (entry.role === 'cashier') {
            parts.push(lang === 'en' ? `Cashier: ${clean}` : `Cajera: ${clean}`)
        } else if (entry.role === 'customer') {
            parts.push(lang === 'en' ? `Customer: ${clean}` : `Cliente: ${clean}`)
        }
    }
    const joined = parts.join(' | ')
    return joined.length > 850 ? joined.slice(-850) : joined
}

const CUSTOMER_WINDOW_CONFIRM_OR_KORE_SENDOFF_RE =
    /\b(?:pase\s+a\s+la\s+primera\s+ventana|pull\s+(?:up|forward)\s+to\s+the\s+first\s+window)\b/i

/**
 * Controlador puro de sesión para la intervención automática de cajera (`A1` Headset Takeover):
 * gestiona los 4 orígenes de disparo, el Smart Latch por vehículo, la atribución de rol (`cashier` vs `customer`),
 * la promoción de burbuja abierta ante `verbal_cue` y la devolución opcional del turno a Kore.
 */
export class KoreCashierSessionController {
    private active = false
    private speaking = false
    private manualEngaged = false
    private verbalCueActive = false
    private attributionUntilMs = 0
    private takeoverStartIdx = 0
    private meta: KoreCashierInterventionMeta = createEmptyKoreCashierMeta()

    get isActive(): boolean {
        return this.active
    }

    get isCashierSpeaking(): boolean {
        return this.speaking
    }

    get currentMeta(): KoreCashierInterventionMeta {
        return { ...this.meta }
    }

    reset(): void {
        this.active = false
        this.speaking = false
        this.manualEngaged = false
        this.verbalCueActive = false
        this.attributionUntilMs = 0
        this.takeoverStartIdx = 0
        this.meta = createEmptyKoreCashierMeta()
    }

    engage(
        source: KoreCashierTriggerSource,
        nowMs: number,
        currentTranscriptLen: number,
        opts?: { markSpeaking?: boolean; isoNow?: string }
    ): { newlyActivated: boolean; sendObserverCue: boolean; meta: KoreCashierInterventionMeta } {
        let newlyActivated = false
        if (!this.active) {
            this.active = true
            newlyActivated = true
            this.takeoverStartIdx = Math.max(0, currentTranscriptLen)
            if (!this.meta.triggered) {
                this.meta = {
                    ...this.meta,
                    triggered: true,
                    triggerSource: source,
                    triggeredAt: opts?.isoNow ?? new Date().toISOString(),
                }
            }
        }
        if (source === 'manual_button') {
            this.manualEngaged = true
        }
        if (opts?.markSpeaking) {
            this.speaking = true
            this.attributionUntilMs = Number.POSITIVE_INFINITY
        }
        return {
            newlyActivated,
            sendObserverCue: newlyActivated,
            meta: { ...this.meta },
        }
    }

    setPhysicalSpeaking(
        speaking: boolean,
        source: 'headset_signal' | 'cashier_mic_vad',
        nowMs: number,
        currentTranscriptLen: number,
        isoNow?: string
    ): { newlyActivated: boolean; sendObserverCue: boolean; speakingChanged: boolean; meta: KoreCashierInterventionMeta } {
        if (speaking) {
            const prevSpeaking = this.speaking
            const res = this.engage(source, nowMs, currentTranscriptLen, { markSpeaking: true, isoNow })
            return {
                ...res,
                speakingChanged: !prevSpeaking,
            }
        }
        const prevSpeaking = this.speaking
        this.speaking = false
        if (prevSpeaking) {
            this.attributionUntilMs = nowMs + KORE_CASHIER_SPEECH_GRACE_MS
        }
        return {
            newlyActivated: false,
            sendObserverCue: false,
            speakingChanged: prevSpeaking,
            meta: { ...this.meta },
        }
    }

    inspectInputText(
        combinedTurnText: string,
        nowMs: number,
        currentTranscriptLen: number,
        hasOpenCustomerBubble: boolean,
        isoNow?: string,
        opts?: { koreRecentlySpoke?: boolean }
    ): {
        triggeredVerbalCue: boolean
        newlyActivated: boolean
        sendObserverCue: boolean
        promoteOpenCustomerBubble: boolean
        role: 'cashier' | 'customer'
        meta: KoreCashierInterventionMeta
    } {
        let newlyActivated = false
        let sendObserverCue = false
        let triggeredVerbalCue = false
        let promoteOpenCustomerBubble = false

        const trimmedTurn = String(combinedTurnText ?? '').trim()
        const allowCashierQuestions = opts?.koreRecentlySpoke !== true
        const isKoreWindowEchoOrConfirm = CUSTOMER_WINDOW_CONFIRM_OR_KORE_SENDOFF_RE.test(trimmedTurn)

        if (
            !isKoreWindowEchoOrConfirm &&
            detectKoreCashierVerbalTakeoverCue(trimmedTurn, { allowCashierQuestions })
        ) {
            triggeredVerbalCue = !this.verbalCueActive
            this.verbalCueActive = true
            this.attributionUntilMs = Math.max(this.attributionUntilMs, nowMs + KORE_CASHIER_SPEECH_GRACE_MS)
            const startIdx = hasOpenCustomerBubble ? Math.max(0, currentTranscriptLen - 1) : currentTranscriptLen
            const engaged = this.engage('verbal_cue', nowMs, startIdx, { isoNow })
            newlyActivated = engaged.newlyActivated
            sendObserverCue = engaged.sendObserverCue
            promoteOpenCustomerBubble = hasOpenCustomerBubble
        } else if (this.verbalCueActive && nowMs > this.attributionUntilMs) {
            this.verbalCueActive = false
        }

        const isCashier =
            this.active &&
            (this.speaking || this.verbalCueActive || nowMs <= this.attributionUntilMs)

        return {
            triggeredVerbalCue,
            newlyActivated,
            sendObserverCue,
            promoteOpenCustomerBubble,
            role: isCashier ? 'cashier' : 'customer',
            meta: { ...this.meta },
        }
    }

    recordNewCashierBubble(): KoreCashierInterventionMeta {
        this.meta = {
            ...this.meta,
            triggered: true,
            cashierTurnCount: this.meta.cashierTurnCount + 1,
        }
        return { ...this.meta }
    }

    onTurnComplete(): void {
        this.verbalCueActive = false
        // Preserva attributionUntilMs (ventana de gracia de 900 ms) para no atribuir cierres rezagados de cajera al cliente
    }

    releaseToKore(
        lang: 'es' | 'en',
        transcriptEntries: readonly { role: string; text: string }[]
    ): { released: boolean; releaseCue: string; summary: string; meta: KoreCashierInterventionMeta } {
        if (!this.active) {
            return { released: false, releaseCue: '', summary: '', meta: { ...this.meta } }
        }
        const slice = transcriptEntries.slice(this.takeoverStartIdx)
        const summary = buildKoreTakeoverTranscriptSummary(slice, lang)
        const releaseCue = buildKoreHumanTakeoverReleaseCue(lang, summary)
        this.active = false
        this.speaking = false
        this.manualEngaged = false
        this.verbalCueActive = false
        this.attributionUntilMs = 0
        this.meta = {
            ...this.meta,
            resumedToKoreCount: this.meta.resumedToKoreCount + 1,
        }
        return {
            released: true,
            releaseCue,
            summary,
            meta: { ...this.meta },
        }
    }
}

/** Respaldo si `/api/stores` falla (stores.id numérico; nombres internos de la DB). */
const FALLBACK_DT_STORES: DtStoreOption[] = sortStoresAlphabetically(
    [
        { id: 6, name: 'LA Central', externalId: '8685e942-3f07-403a-afb6-faec697cd2cb' },
        { id: 10, name: 'La Puente', externalId: '3a803939-eb13-4def-a1a4-462df8e90623' },
        { id: 14, name: 'Lynwood', externalId: '80a1ec95-bc73-402e-8884-e5abbe9343e6' },
        { id: 12, name: 'Norwalk', externalId: '42ed15a6-106b-466a-9076-1e8f72451f6b' },
        { id: 15, name: 'South Gate', externalId: '95866cfc-eeb8-4af9-9586-f78931e1ea04' },
        { id: 3, name: 'West Covina', externalId: '5f4a006e-9a6e-4bcf-b5bd-7f5e9d801a02' },
    ],
    (s) => s.name
)

// ─────────────────────────────────────────────────────────
// Tipos
// ─────────────────────────────────────────────────────────

type KoreLang = 'es' | 'en'
type KoreMicMode = 'vad' | 'ptt'
type SessionPhase = 'idle' | 'requesting' | 'connecting' | 'live' | 'ending' | 'ended' | 'error'
type KoreOutcome = 'confirmed' | 'cancelled' | 'abandoned'

/** Códigos de cierre WebSocket recuperables en caliente conservando ticket y audio del vehículo actual. */
export function isKoreReconnectableCloseCode(code: number, wasGoAway = false): boolean {
    if (wasGoAway) return true
    return code === 1001 || code === 1006 || code === 1011 || code === 1012 || code === 1013
}

/** Construye un contexto compacto silencioso para reanudar un WebSocket tras `goAway`/corte sin repetir saludo ni duplicar platillos. */
export function buildKoreReconnectContextSummary(
    order: KoreOrderState,
    transcript: readonly { role: string; text: string }[],
    lang: 'es' | 'en'
): string {
    const itemsList =
        order.lines.length > 0
            ? order.lines
                  .map(l => {
                      const lineTag = l.lineId ? `[${l.lineId}] ` : ''
                      const mods = l.modifiers?.length
                          ? ` (${l.modifiers.map(m => (m.quantity && m.quantity > 1 ? `${m.quantity}x ${m.name}` : m.name)).join(', ')})`
                          : ''
                      const noteTag = l.notes?.trim() ? ` [note: ${l.notes.trim()}]` : ''
                      return `${lineTag}${l.quantity}x ${l.name}${mods}${noteTag}`
                  })
                  .join('; ')
            : lang === 'en'
                ? 'none yet'
                : 'ninguno todavía'
    const dp = order.driverPickup
    const driverPickupSummary =
        dp && Array.isArray(dp.orders) && dp.orders.length > 0
            ? `${dp.platform || 'Delivery'}: ${dp.orders
                  .map(o => {
                      const code = o.orderCode ? ` #${o.orderCode}` : ''
                      const disp = o.matchedDisplayNumber ? ` (Toast #${o.matchedDisplayNumber})` : ''
                      const st = o.lookupStatus ? ` [${o.lookupStatus}]` : ''
                      return `${o.customerName || 'Driver'}${code}${disp}${st}`
                  })
                  .join(', ')}${dp.notes?.trim() ? ` [note: ${dp.notes.trim()}]` : ''}`
            : ''
    const driverClauseEn = driverPickupSummary ? ` Driver pickup registered: ${driverPickupSummary}.` : ''
    const driverClauseEs = driverPickupSummary ? ` Recolección de repartidor registrada: ${driverPickupSummary}.` : ''
    const recentTurns = transcript
        .filter(e => e.role === 'customer' || e.role === 'kore' || e.role === 'cashier')
        .slice(-4)
        .map(e => `${e.role}: ${String(e.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 140)}`)
        .filter(Boolean)
        .join(' | ')
    if (lang === 'en') {
        return `[SYSTEM SEAMLESS RECONNECT — DO NOT RE-GREET] The live audio socket reconnected mid-car. Already greeted customer. Order status: ${order.status}. Current ticket items already captured (do NOT re-add them; use [lineId] for update_item/remove_item): ${itemsList}.${driverClauseEn} Recent turns: ${recentTurns || 'n/a'}. Wait quietly for the customer to continue in English.`
    }
    return `[RECONEXIÓN TRANSPARENTE DE SISTEMA — NO VOLVER A SALUDAR] El enlace de voz se reconectó a mitad del mismo auto. Ya saludaste al cliente. Estado de orden: ${order.status}. Artículos ya capturados en ticket (NO volver a agregarlos; usa [lineId] para update_item/remove_item): ${itemsList}.${driverClauseEs} Últimos turnos: ${recentTurns || 'n/a'}. Espera en silencio a que continúe el cliente en español.`
}

export type KoreJ1VehicleAction = 'start' | 'queue_start' | 'finish' | 'clear_queued' | 'noop'

/** Resuelve la acción determinista ante cambio de presencia física `J1 COM3 DSR` para operación 24/7 sin bloqueos (incluyendo auto ya presente al abrir/reconectar `COM3`). */
export function resolveJ1VehiclePresenceAction(params: {
    prev: boolean | null
    present: boolean
    phase: SessionPhase
    isEnding: boolean
    isStarting: boolean
}): KoreJ1VehicleAction {
    if ((params.prev === false || params.prev === null) && params.present === true) {
        if (params.isEnding || params.phase === 'ending') return 'queue_start'
        if (!params.isStarting && (params.phase === 'idle' || params.phase === 'ended' || params.phase === 'error')) {
            return 'start'
        }
        return 'noop'
    }
    if (params.prev === true && params.present === false) {
        if (
            params.phase === 'live' ||
            params.phase === 'requesting' ||
            params.phase === 'connecting' ||
            params.isStarting
        ) {
            return 'finish'
        }
        return 'clear_queued'
    }
    return 'noop'
}
type TranscriptRole = 'customer' | 'kore' | 'cashier' | 'system'

export interface DtStoreOption {
    id: number
    name: string
    externalId: string | null
    code?: string | null
}

/** Alcance del usuario autenticado (`teg_user`) para filtrar sucursales Drive-Thru en cliente. */
export interface KoreViewerScope {
    isGlobal: boolean
    tokens: string[]
    primaryTokens: string[]
}

interface KoreSessionStore {
    id: number
    internalName: string
    customerName: string
    customerNameEs?: string
    customerNameEn?: string
    acceptsEbt?: boolean
    taxRatePct: number
    taxIsEstimate: boolean
}

export interface KoreRawFastClipVariant {
    text: string
    pcm16Base64: string
    sampleRate?: number
}

export interface KoreDecodedFastClipVariant {
    text: string
    samples: Float32Array
    sampleRate: number
}

export interface KoreDecodedFastClipPair {
    es: KoreDecodedFastClipVariant | null
    en: KoreDecodedFastClipVariant | null
}

export interface KoreFastClipsStats {
    totalClips: number
    cachedClips: number
    historicalDtOrdersCount: number
    historicalDetailedSnapshotsCount: number
    topDriveThruItems: string[]
}

interface KoreSessionKnowledgeItem {
    category?: string
    title?: string
    titleEn?: string
    answerEs?: string
    answerEn?: string
}

interface KoreSessionResponse {
    token: string
    wsUrl: string
    model: string
    voiceName?: KoreVoiceName
    setup: Record<string, unknown>
    menu: KoreMenuItem[]
    knowledge?: KoreSessionKnowledgeItem[]
    store: KoreSessionStore
    initialGreetingClips?: {
        es?: KoreRawFastClipVariant | null
        en?: KoreRawFastClipVariant | null
    } | null
    expiresAt: string
}

interface TranscriptEntry {
    id: string
    role: TranscriptRole
    text: string
    at: string
    final: boolean
    kind?: 'event' | 'tool' | 'tool_error' | 'warning'
    toolName?: string
}

/** Fila de GET /api/drive-thru/kore/sessions (camelCase; totales recalculados por el servidor). */
interface KoreHistoryRow {
    id: string | number
    storeId: number
    startedAt: string | null
    endedAt: string | null
    durationSec: number | null
    lang: string | null
    outcome: KoreOutcome | string | null
    subtotalCents: number | null
    taxCents: number | null
    totalCents: number | null
    itemCount: number | null
    avgLatencyMs?: number | null
    p95LatencyMs?: number | null
    bargeInCount?: number | null
    sessionKind?: KoreSessionKind | string | null
    lane?: 1 | 2 | null
    createdBy?: string | number | null
    createdByName?: string | null
    createdAt?: string | null
    order?: { lane?: 1 | 2 | null; cashierIntervention?: { triggered?: boolean } | null } | null
    transcript?: { role?: string; text?: string }[]
}

interface MicChunkMessage {
    pcm: ArrayBuffer
    rms: number
    /** RMS pre-AGC en banda vocal 110–3800 Hz para VAD, Barge-In y piso anti-acompañante sin compresión 8.5×. */
    rawBandRms?: number
    leftRms?: number
    rightRms?: number
    inputChannels?: number
    isStereoInput?: boolean
    voiceBandFiltered?: boolean
    vocalAgcApplied?: boolean
}

// ─────────────────────────────────────────────────────────
// Helpers puros
// ─────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Decodifica una variante de clip rápido (`pcm16Base64` 24 kHz) a `Float32Array` listo para `AudioContext`. */
export function decodeKoreFastClipVariant(raw: unknown): KoreDecodedFastClipVariant | null {
    if (!isPlainObject(raw)) return null
    const text = typeof raw.text === 'string' ? raw.text.trim() : ''
    const b64 = typeof raw.pcm16Base64 === 'string' ? raw.pcm16Base64.trim() : ''
    if (!text || !b64) return null
    const samples = decodePcm16ToFloat32(base64ToBytes(b64))
    if (samples.length === 0) return null
    const rate =
        typeof raw.sampleRate === 'number' && Number.isFinite(raw.sampleRate) && raw.sampleRate >= 8000 && raw.sampleRate <= 192000
            ? Math.round(raw.sampleRate)
            : 24000
    // Recortar cola muda (>16 ms bajo 0.008) para liberar el micrófono justo al concluir la última sílaba de Kore
    let lastAudibleIdx = samples.length - 1
    while (lastAudibleIdx > 0 && Math.abs(samples[lastAudibleIdx]) < 0.008) {
        lastAudibleIdx -= 1
    }
    const keepEnd = Math.min(samples.length, lastAudibleIdx + Math.round(rate * 0.016) + 1)
    const trimmed = keepEnd < samples.length && keepEnd > Math.round(rate * 0.12) ? samples.subarray(0, keepEnd) : samples
    return { text, samples: trimmed, sampleRate: rate }
}

/** Límite seguro por página (36 situaciones = máx 72 clips <= 2.6 MB, bajo el tope de 4.5 MB de Vercel). */
export const KORE_FAST_CLIPS_PAGE_LIMIT = 36

/** Concurrencia controlada para hidratar páginas secundarias del banco de audios en segundo plano. */
export const KORE_FAST_CLIPS_BG_CONCURRENCY = 2

export interface KoreFastClipsPagination {
    offset: number
    limit: number
    totalSituations: number
    hasMore: boolean
    nextOffset: number | null
}

/** Pre-decodifica una página de `/api/drive-thru/kore/fast-clips` a RAM (`Float32Array`) + estadísticas + paginación. */
export function decodeKoreFastClipsPayload(data: unknown): {
    map: Map<string, KoreDecodedFastClipPair>
    stats: KoreFastClipsStats | null
    pagination: KoreFastClipsPagination | null
} {
    const map = new Map<string, KoreDecodedFastClipPair>()
    if (!isPlainObject(data)) return { map, stats: null, pagination: null }
    let countedTotal = 0
    let countedCached = 0
    if (isPlainObject(data.clips)) {
        for (const [clipId, rawPair] of Object.entries(data.clips)) {
            if (!clipId || !isPlainObject(rawPair)) continue
            const es = decodeKoreFastClipVariant(rawPair.es)
            const en = decodeKoreFastClipVariant(rawPair.en)
            countedTotal += 2
            if (es) countedCached += 1
            if (en) countedCached += 1
            if (es || en) map.set(clipId, { es, en })
        }
    }
    const rawStats = isPlainObject(data.stats) ? data.stats : null
    const topItems: string[] = []
    if (rawStats && Array.isArray(rawStats.topDriveThruItems)) {
        for (const entry of rawStats.topDriveThruItems) {
            if (typeof entry === 'string' && entry.trim()) topItems.push(entry.trim())
            else if (isPlainObject(entry)) {
                const nm = typeof entry.name === 'string'
                    ? entry.name.trim()
                    : typeof entry.itemName === 'string'
                        ? entry.itemName.trim()
                        : typeof entry.displayName === 'string'
                            ? entry.displayName.trim()
                            : ''
                if (nm) topItems.push(nm)
            }
        }
    }
    const totalClips =
        rawStats && typeof rawStats.totalClips === 'number' && Number.isFinite(rawStats.totalClips) && rawStats.totalClips >= 0
            ? Math.round(rawStats.totalClips)
            : countedTotal
    const cachedClips =
        rawStats && typeof rawStats.cachedClips === 'number' && Number.isFinite(rawStats.cachedClips) && rawStats.cachedClips >= 0
            ? Math.round(rawStats.cachedClips)
            : countedCached
    const historicalDtOrdersCount =
        rawStats && typeof rawStats.historicalDtOrdersCount === 'number' && Number.isFinite(rawStats.historicalDtOrdersCount)
            ? Math.max(0, Math.round(rawStats.historicalDtOrdersCount))
            : 0
    const historicalDetailedSnapshotsCount =
        rawStats && typeof rawStats.historicalDetailedSnapshotsCount === 'number' && Number.isFinite(rawStats.historicalDetailedSnapshotsCount)
            ? Math.max(0, Math.round(rawStats.historicalDetailedSnapshotsCount))
            : 0
    const stats: KoreFastClipsStats | null =
        rawStats || map.size > 0
            ? {
                  totalClips,
                  cachedClips,
                  historicalDtOrdersCount,
                  historicalDetailedSnapshotsCount,
                  topDriveThruItems: topItems.slice(0, 16),
              }
            : null

    let pagination: KoreFastClipsPagination | null = null
    if (isPlainObject(data.pagination)) {
        const rawPag = data.pagination
        const offset =
            typeof rawPag.offset === 'number' && Number.isFinite(rawPag.offset) && rawPag.offset >= 0
                ? Math.round(rawPag.offset)
                : 0
        const limit =
            typeof rawPag.limit === 'number' && Number.isFinite(rawPag.limit) && rawPag.limit > 0
                ? Math.round(rawPag.limit)
                : KORE_FAST_CLIPS_PAGE_LIMIT
        const totalSituations =
            typeof rawPag.totalSituations === 'number' && Number.isFinite(rawPag.totalSituations) && rawPag.totalSituations >= 0
                ? Math.round(rawPag.totalSituations)
                : Math.round(totalClips / 2)
        const nextOffset =
            typeof rawPag.nextOffset === 'number' && Number.isFinite(rawPag.nextOffset) && rawPag.nextOffset > offset
                ? Math.round(rawPag.nextOffset)
                : null
        const hasMore = Boolean(rawPag.hasMore) && (nextOffset !== null || offset + limit < totalSituations)
        pagination = { offset, limit, totalSituations, hasMore, nextOffset }
    }
    return { map, stats, pagination }
}

/** Fusiona progresivamente pares decodificados (`Float32Array`) sin vaciar ni reemplazar entradas ya hidratadas. */
export function mergeKoreDecodedFastClipsMap(
    target: Map<string, KoreDecodedFastClipPair>,
    incoming: ReadonlyMap<string, KoreDecodedFastClipPair>
): void {
    for (const [clipId, pair] of incoming.entries()) {
        const prev = target.get(clipId)
        if (!prev) {
            target.set(clipId, { es: pair.es, en: pair.en })
        } else {
            target.set(clipId, {
                es: pair.es ?? prev.es,
                en: pair.en ?? prev.en,
            })
        }
    }
}

export interface KorePaginatedFastClipsCallbacks {
    storeId: number
    pageLimit?: number
    concurrency?: number
    signal: AbortSignal
    fetchPage?: (url: string, signal: AbortSignal) => Promise<unknown>
    onPage0?: (payload: {
        map: Map<string, KoreDecodedFastClipPair>
        stats: KoreFastClipsStats | null
        pagination: KoreFastClipsPagination | null
    }) => void
    onBackgroundPage?: (payload: {
        map: Map<string, KoreDecodedFastClipPair>
        stats: KoreFastClipsStats | null
        loadedSituations: number
        totalSituations: number
    }) => void
}

/**
 * Hidrata en RAM el banco completo de voces `Kore 3.8` de forma paginada (segura bajo el límite de 4.5 MB de Vercel):
 * 1) Descarga primero Página 0 (`offset=0&limit=36`) e hidrata al instante bienvenidas, aclaraciones, reglas, despedidas y stats (`288/288`).
 * 2) Si `pagination.hasMore`, descarga en segundo plano las páginas restantes (`offset = 36, 72, 108...`) con concurrencia `2`
 *    y cancelación limpia vía `AbortSignal`.
 */
export async function hydrateKoreFastClipsPaginated(
    opts: KorePaginatedFastClipsCallbacks
): Promise<{ map: Map<string, KoreDecodedFastClipPair>; stats: KoreFastClipsStats | null; aborted: boolean }> {
    const pageLimit = Math.max(1, Math.round(opts.pageLimit ?? KORE_FAST_CLIPS_PAGE_LIMIT))
    const concurrency = Math.max(1, Math.min(4, Math.round(opts.concurrency ?? KORE_FAST_CLIPS_BG_CONCURRENCY)))
    const defaultFetchPage = async (url: string, sig: AbortSignal): Promise<unknown> => {
        const pageCtrl = new AbortController()
        const onOuterAbort = () => pageCtrl.abort()
        sig.addEventListener('abort', onOuterAbort, { once: true })
        const timer = setTimeout(() => pageCtrl.abort(), 15_000)
        try {
            const res = await fetch(url, { headers: getAuthHeaders(), signal: pageCtrl.signal })
            if (!res.ok) return null
            return res.json().catch(() => null)
        } finally {
            clearTimeout(timer)
            sig.removeEventListener('abort', onOuterAbort)
        }
    }
    const fetchPage = opts.fetchPage ?? defaultFetchPage
    const buildUrl = (offset: number) =>
        `/api/drive-thru/kore/fast-clips?storeId=${opts.storeId}&offset=${offset}&limit=${pageLimit}`

    if (opts.signal.aborted) {
        return { map: new Map(), stats: null, aborted: true }
    }

    let rawPage0: unknown = null
    try {
        rawPage0 = await fetchPage(buildUrl(0), opts.signal)
    } catch {
        return { map: new Map(), stats: null, aborted: opts.signal.aborted }
    }
    if (opts.signal.aborted || !isPlainObject(rawPage0)) {
        return { map: new Map(), stats: null, aborted: opts.signal.aborted }
    }

    const decoded0 = decodeKoreFastClipsPayload(rawPage0)
    const accumulatedMap = new Map<string, KoreDecodedFastClipPair>(decoded0.map)
    let latestStats = decoded0.stats

    opts.onPage0?.({
        map: accumulatedMap,
        stats: latestStats,
        pagination: decoded0.pagination,
    })

    const pag0 = decoded0.pagination
    if (!pag0 || !pag0.hasMore) {
        return { map: accumulatedMap, stats: latestStats, aborted: false }
    }

    const stepLimit = pag0.limit > 0 ? pag0.limit : pageLimit
    const totalSituations =
        pag0.totalSituations > stepLimit
            ? pag0.totalSituations
            : latestStats && latestStats.totalClips > 0
                ? Math.round(latestStats.totalClips / 2)
                : 0

    if (totalSituations > stepLimit) {
        const offsets: number[] = []
        const startOffset = pag0.nextOffset ?? stepLimit
        for (let off = startOffset; off < totalSituations && offsets.length < 24; off += stepLimit) {
            offsets.push(off)
        }
        let cursor = 0
        const worker = async () => {
            while (!opts.signal.aborted) {
                const idx = cursor++
                if (idx >= offsets.length) return
                const off = offsets[idx]
                try {
                    const pageRaw = await fetchPage(buildUrl(off), opts.signal)
                    if (opts.signal.aborted || !isPlainObject(pageRaw)) continue
                    const pageDecoded = decodeKoreFastClipsPayload(pageRaw)
                    mergeKoreDecodedFastClipsMap(accumulatedMap, pageDecoded.map)
                    if (pageDecoded.stats) latestStats = pageDecoded.stats
                    opts.onBackgroundPage?.({
                        map: accumulatedMap,
                        stats: latestStats,
                        loadedSituations: accumulatedMap.size,
                        totalSituations,
                    })
                } catch {
                    if (opts.signal.aborted) return
                }
            }
        }
        const workerCount = Math.min(concurrency, offsets.length)
        await Promise.all(Array.from({ length: workerCount }, () => worker()))
    } else {
        // Respaldo secuencial si pagination no trajo totalSituations pero sí nextOffset
        let nextOff = pag0.nextOffset
        let safety = 0
        while (!opts.signal.aborted && nextOff !== null && safety < 24) {
            safety += 1
            try {
                const pageRaw = await fetchPage(buildUrl(nextOff), opts.signal)
                if (opts.signal.aborted || !isPlainObject(pageRaw)) break
                const pageDecoded = decodeKoreFastClipsPayload(pageRaw)
                mergeKoreDecodedFastClipsMap(accumulatedMap, pageDecoded.map)
                if (pageDecoded.stats) latestStats = pageDecoded.stats
                opts.onBackgroundPage?.({
                    map: accumulatedMap,
                    stats: latestStats,
                    loadedSituations: accumulatedMap.size,
                    totalSituations: Math.max(accumulatedMap.size, totalSituations),
                })
                if (!pageDecoded.pagination?.hasMore) break
                nextOff = pageDecoded.pagination.nextOffset
            } catch {
                break
            }
        }
    }

    return { map: accumulatedMap, stats: latestStats, aborted: opts.signal.aborted }
}

export type KoreFastClipCatalogGroup = 'greeting' | 'item_ack' | 'clarify' | 'modifiers' | 'ops' | 'sendoff'
export type KoreFastClipCatalogFilter = 'all' | KoreFastClipCatalogGroup

export interface KoreFastClipCatalogRow {
    clipId: string
    category: 'greeting' | KoreFastClipCategory
    group: KoreFastClipCatalogGroup
    greetingNum?: number
    textEs: string
    textEn: string
    hasEs: boolean
    hasEn: boolean
}

/**
 * Clasifica cada situación bilingüe en exactamente uno de los 6 grupos visuales del catálogo:
 * `greeting`, `item_ack` (Platillos Top DT), `clarify` (Aclaraciones), `modifiers` (Modificadores / Cortesías),
 * `ops` (Repartidores y Reglas) o `sendoff` (Despedidas).
 */
export function classifyKoreFastClipGroup(
    clipId: string,
    category: 'greeting' | KoreFastClipCategory,
    textEs = '',
    textEn = ''
): KoreFastClipCatalogGroup {
    if (category === 'greeting' || clipId.startsWith('greeting')) return 'greeting'
    if (category === 'clarify' || clipId.startsWith('clarify_')) return 'clarify'
    if (category === 'sendoff' || clipId.startsWith('sendoff_')) return 'sendoff'
    if (
        /^(?:mod_|modifier_|update_|removed_ack_|courtesy_|cortesia_)/i.test(clipId) ||
        (category === 'item_ack' &&
            (/(?:^|_)(?:cebolla_asada|frijol_(?:de_la_)?olla|cortesia|courtesy)(?:_|$)/i.test(clipId) ||
                /\bcortes[ií]a\b|\bsin costo\b|\bfree courtesy\b|\bno charge\b/i.test(`${textEs} ${textEn}`)))
    ) {
        return 'modifiers'
    }
    if (category === 'item_ack') return 'item_ack'
    return 'ops'
}

function normalizeFastClipSearchText(raw: string): string {
    return raw
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim()
}

/** Filtra instantáneamente el catálogo por grupo visual y búsqueda libre (ES, EN o clipId, sin importar acentos). */
export function filterKoreFastClipCatalogRows(
    rows: readonly KoreFastClipCatalogRow[],
    groupFilter: KoreFastClipCatalogFilter,
    searchQuery: string
): KoreFastClipCatalogRow[] {
    const byGroup = groupFilter === 'all' ? rows : rows.filter(r => r.group === groupFilter)
    const normQuery = normalizeFastClipSearchText(searchQuery)
    if (!normQuery) return [...byGroup]
    const tokens = normQuery.split(/\s+/).filter(Boolean)
    return byGroup.filter(row => {
        const haystack = normalizeFastClipSearchText(`${row.clipId} ${row.textEs} ${row.textEn}`)
        return tokens.every(tok => haystack.includes(tok))
    })
}

/** Construye la lista completa y legible del catálogo de audios pregrabados (ES/EN) para la tienda activa. */
export function buildKoreFastClipCatalogRows(
    storeId: number,
    map: ReadonlyMap<string, KoreDecodedFastClipPair>
): KoreFastClipCatalogRow[] {
    const rows: KoreFastClipCatalogRow[] = []
    const seen = new Set<string>()
    if (Number.isInteger(storeId) && storeId > 0) {
        const targetEs = formatCustomerGreetingTarget(storeId, 'es')
        const targetEn = formatCustomerGreetingTarget(storeId, 'en')
        const esGreetings = [
            `¡Bienvenido a Tacos Gavilan ${targetEs}! ¿Cómo le podemos ayudar?`,
            `¡Bienvenido a Tacos Gavilan ${targetEs}! ¿Qué se le antoja ordenar hoy?`,
            `¡Bienvenido a Tacos Gavilan ${targetEs}! ¿Cómo le podemos ayudar hoy?`,
            `¡Hola, bienvenido a Tacos Gavilan ${targetEs}! ¿Qué le gustaría ordenar hoy?`,
        ]
        const enGreetings = [
            `Welcome to Tacos Gavilan ${targetEn}! How can we help you?`,
            `Welcome to Tacos Gavilan ${targetEn}! What are you craving today?`,
            `Welcome to Tacos Gavilan ${targetEn}! How can we help you today?`,
            `Hi, welcome to Tacos Gavilan ${targetEn}! What would you like to order today?`,
        ]
        for (let v = 0; v < 4; v++) {
            const clipId = `greeting_v${v}`
            const pair = map.get(clipId)
            seen.add(clipId)
            rows.push({
                clipId,
                category: 'greeting',
                group: 'greeting',
                greetingNum: v + 1,
                textEs: pair?.es?.text || esGreetings[v],
                textEn: pair?.en?.text || enGreetings[v],
                hasEs: Boolean(pair?.es && pair.es.samples.length > 0),
                hasEn: Boolean(pair?.en && pair.en.samples.length > 0),
            })
        }
    }
    for (const spec of KORE_FAST_CLIP_SPECS) {
        const pair = map.get(spec.clipId)
        seen.add(spec.clipId)
        const textEs = pair?.es?.text || spec.textEs
        const textEn = pair?.en?.text || spec.textEn
        rows.push({
            clipId: spec.clipId,
            category: spec.category,
            group: classifyKoreFastClipGroup(spec.clipId, spec.category, textEs, textEn),
            textEs,
            textEn,
            hasEs: Boolean(pair?.es && pair.es.samples.length > 0),
            hasEn: Boolean(pair?.en && pair.en.samples.length > 0),
        })
    }
    for (const [clipId, pair] of map.entries()) {
        if (seen.has(clipId)) continue
        const inferredCat: 'greeting' | KoreFastClipCategory = clipId.startsWith('greeting')
            ? 'greeting'
            : clipId.startsWith('clarify_')
                ? 'clarify'
                : clipId.startsWith('sendoff_')
                    ? 'sendoff'
                    : clipId.startsWith('ack_') || clipId.startsWith('added_ack_') || clipId.startsWith('combo_')
                        ? 'item_ack'
                        : 'ops'
        const textEs = pair.es?.text || '—'
        const textEn = pair.en?.text || '—'
        rows.push({
            clipId,
            category: inferredCat,
            group: classifyKoreFastClipGroup(clipId, inferredCat, textEs, textEn),
            textEs,
            textEn,
            hasEs: Boolean(pair.es && pair.es.samples.length > 0),
            hasEn: Boolean(pair.en && pair.en.samples.length > 0),
        })
    }
    return rows
}

function getAuthHeaders(): Record<string, string> {
    const token = typeof window !== 'undefined' ? localStorage.getItem('teg_token') : null
    return {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }
}

export interface KoreDriverLookupFetchDeps {
    storeId: number
    headers: Record<string, string>
    lang?: 'es' | 'en'
    thirdLanguage?: KoreThirdLanguageMatch | null
    acceptsEbt?: boolean
    fetchImpl?: typeof fetch
    timeoutMs?: number
    externalSignal?: AbortSignal
}

/**
 * Ejecuta `register_driver_pickup` cruzando en vivo contra `POST /api/drive-thru/kore/driver-lookup`
 * (`fetchOffPremiseOrders` de Blindaje Delivery + envío a Ventana 2), con timeout seguro (4.5 s)
 * y degradación automática a `applyKoreTool` local si la red tarda o falla.
 */
export async function resolveKoreDriverPickupTool(
    before: KoreOrderState,
    menu: KoreMenuItem[],
    args: Record<string, unknown>,
    taxRatePct: number | null,
    deps: KoreDriverLookupFetchDeps
): Promise<{ state: KoreOrderState; response: Record<string, unknown>; cancelled?: boolean; usedFallback: boolean }> {
    const fallbackOut = applyKoreTool(before, menu, 'register_driver_pickup', args, {
        taxRatePct,
        ...(deps.lang ? { lang: deps.lang } : {}),
        ...(deps.thirdLanguage ? { thirdLanguage: deps.thirdLanguage } : {}),
        ...(typeof deps.acceptsEbt === 'boolean' ? { acceptsEbt: deps.acceptsEbt } : {}),
    })
    if (deps.externalSignal?.aborted) {
        return { state: before, response: {}, cancelled: true, usedFallback: false }
    }

    const rawOrders = Array.isArray(args.orders) ? args.orders : []
    const normalizedOrders = rawOrders
        .filter(isPlainObject)
        .map(o => {
            const cname = typeof o.customer_name === 'string'
                ? o.customer_name
                : typeof o.customerName === 'string'
                    ? o.customerName
                    : undefined
            const code = typeof o.order_code === 'string'
                ? o.order_code
                : typeof o.orderCode === 'string'
                    ? o.orderCode
                    : undefined
            return {
                ...(cname !== undefined ? { customer_name: cname } : {}),
                ...(code !== undefined ? { order_code: code } : {}),
            }
        })

    if (normalizedOrders.length === 0) {
        return {
            state: fallbackOut.state,
            response: isPlainObject(fallbackOut.result) ? { ...fallbackOut.result } : { result: fallbackOut.result },
            usedFallback: true,
        }
    }

    const shouldDiscardExisting = Boolean(args.replace) || before.status === 'cancelled'
    const hasPersonalFood = before.status !== 'cancelled' && before.lines.length > 0
    const existingPickup: KoreDriverPickup | null =
        !shouldDiscardExisting && (before.driverPickup?.orders?.length ?? 0) > 0
            ? before.driverPickup!
            : null

    const reqBody: Record<string, unknown> = {
        storeId: deps.storeId,
        ...(deps.lang ? { lang: deps.lang } : {}),
        ...(deps.thirdLanguage ? { thirdLanguage: deps.thirdLanguage } : {}),
        ...(typeof args.platform === 'string' && args.platform.trim() ? { platform: args.platform.trim() } : {}),
        orders: normalizedOrders,
        existingPickup,
        ...(typeof args.notes === 'string' ? { notes: args.notes } : {}),
        ...(typeof args.confirm_pickup === 'boolean' ? { confirm_pickup: args.confirm_pickup } : {}),
        ...(typeof args.replace === 'boolean' ? { replace: args.replace } : {}),
    }

    const ctrl = new AbortController()
    const onExternalAbort = () => ctrl.abort()
    if (deps.externalSignal) {
        deps.externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
    const timeoutMs = deps.timeoutMs ?? KORE_DRIVER_LOOKUP_TIMEOUT_MS
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)

    try {
        const doFetch = deps.fetchImpl ?? fetch
        const res = await doFetch('/api/drive-thru/kore/driver-lookup', {
            method: 'POST',
            headers: deps.headers,
            body: JSON.stringify(reqBody),
            signal: ctrl.signal,
        })
        if (deps.externalSignal?.aborted) {
            return { state: before, response: {}, cancelled: true, usedFallback: false }
        }
        const data: unknown = await res.json().catch(() => null)
        if (res.ok && isPlainObject(data)) {
            if (data.ok === true && isPlainObject(data.driverPickup)) {
                const ordersList = Array.isArray(data.driverPickup.orders) ? data.driverPickup.orders : []
                const toolResult: Record<string, unknown> = isPlainObject(data.toolResult)
                    ? { ...data.toolResult }
                    : (isPlainObject(fallbackOut.result) ? { ...fallbackOut.result } : { ok: true })
                if (ordersList.length > 0) {
                    const dp = data.driverPickup as unknown as KoreDriverPickup
                    const nextVersion = (before.version ?? 0) + 1
                    const preservedLines = hasPersonalFood ? before.lines : []
                    const confirmNow = args.confirm_pickup === true && !hasPersonalFood
                    const nextState: KoreOrderState = {
                        lines: preservedLines,
                        status: confirmNow ? 'confirmed' : 'building',
                        sessionKind: hasPersonalFood ? 'customer_order' : 'driver_pickup',
                        driverPickup: dp,
                        ...(before.lane !== undefined ? { lane: before.lane } : {}),
                        ...(before.cashierIntervention ? { cashierIntervention: before.cashierIntervention } : {}),
                        ...(confirmNow ? { confirmedAtVersion: nextVersion } : {}),
                        nextLineNumber: before.nextLineNumber ?? 1,
                        version: nextVersion,
                    }
                    if (hasPersonalFood) {
                        toolResult.hybrid_driver_order = true
                        toolResult.session_kind = 'customer_order'
                        toolResult.item_count = preservedLines.reduce((acc, l) => acc + l.quantity, 0)
                    }
                    return { state: nextState, response: toolResult, usedFallback: false }
                }
                return { state: before, response: toolResult, usedFallback: false }
            }
            if (data.ok === false && isPlainObject(data.toolResult)) {
                return { state: before, response: { ...data.toolResult }, usedFallback: false }
            }
        }
    } catch {
        if (deps.externalSignal?.aborted) {
            return { state: before, response: {}, cancelled: true, usedFallback: false }
        }
    } finally {
        clearTimeout(timer)
        if (deps.externalSignal) {
            deps.externalSignal.removeEventListener('abort', onExternalAbort)
        }
    }

    return {
        state: fallbackOut.state,
        response: isPlainObject(fallbackOut.result) ? { ...fallbackOut.result } : { result: fallbackOut.result },
        usedFallback: true,
    }
}

/** Duración protobuf JSON ("12s", "1.5s") → segundos enteros. */
function parseDurationSec(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value))
    if (typeof value !== 'string') return null
    const n = parseFloat(value)
    return Number.isFinite(n) ? Math.max(0, Math.round(n)) : null
}

function formatClock(totalSec: number): string {
    const safe = Number.isFinite(totalSec) && totalSec > 0 ? Math.floor(totalSec) : 0
    const m = Math.floor(safe / 60)
    const s = safe % 60
    return `${m}:${s.toString().padStart(2, '0')}`
}

let entrySeq = 0
function newEntryId(): string {
    entrySeq += 1
    return `k${Date.now().toString(36)}${entrySeq}`
}

const GLOBAL_KORE_ROLES = new Set(['admin', 'administrador', 'supervisor', 'regional_manager'])
const SCOPED_KORE_ROLES = new Set(['manager', 'general_manager', 'gerente'])

function normalizeStoreToken(raw: unknown): string {
    return String(raw ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/tacos\s*(?:el\s*)?gavilan/g, '')
        .replace(/[^a-z0-9]/g, '')
}

function collectRawTokens(source: unknown, target: string[]): void {
    if (source === null || source === undefined) return
    if (Array.isArray(source)) {
        for (const item of source) collectRawTokens(item, target)
        return
    }
    if (typeof source === 'number' && Number.isFinite(source)) {
        target.push(String(source))
        return
    }
    if (typeof source === 'string') {
        for (const piece of source.split(',')) {
            const trimmed = piece.trim()
            if (trimmed && trimmed !== 'null' && trimmed !== 'undefined') target.push(trimmed)
        }
    }
}

/** Parsea `localStorage.getItem('teg_user')` para determinar alcance global vs por sucursal. */
export function parseKoreViewerScope(rawTegUser: string | null | undefined): KoreViewerScope {
    if (rawTegUser === null || rawTegUser === undefined) {
        return { isGlobal: true, tokens: [], primaryTokens: [] }
    }
    let obj: unknown
    try {
        obj = JSON.parse(rawTegUser)
    } catch {
        return { isGlobal: false, tokens: [], primaryTokens: [] }
    }
    if (!isPlainObject(obj)) return { isGlobal: false, tokens: [], primaryTokens: [] }
    const meta = isPlainObject(obj.user_metadata) ? obj.user_metadata : null
    const rawRole = obj.role || obj.user_role || meta?.role || ''
    const role = String(rawRole).trim().toLowerCase()
    if (GLOBAL_KORE_ROLES.has(role)) return { isGlobal: true, tokens: [], primaryTokens: [] }
    if (!SCOPED_KORE_ROLES.has(role)) return { isGlobal: false, tokens: [], primaryTokens: [] }

    const primaryTokens: string[] = []
    collectRawTokens(obj.store_id, primaryTokens)
    collectRawTokens(meta?.store_id, primaryTokens)
    const tokens: string[] = [...primaryTokens]
    collectRawTokens(obj.store_ids, tokens)
    collectRawTokens(obj.store_scope, tokens)
    collectRawTokens(meta?.store_ids, tokens)
    collectRawTokens(meta?.store_scope, tokens)
    return {
        isGlobal: false,
        tokens: Array.from(new Set(tokens)),
        primaryTokens: Array.from(new Set(primaryTokens)),
    }
}

function storeMatchesTokens(store: DtStoreOption, tokens: string[]): boolean {
    if (tokens.length === 0) return false
    const canonical = CANONICAL_CUSTOMER_STORES_BY_ID[store.id]
    const normCandidates = new Set(
        [store.name, store.code, String(store.id), canonical?.code, canonical?.internalName, canonical?.slug]
            .map(normalizeStoreToken)
            .filter(Boolean)
    )
    const extLower = store.externalId ? store.externalId.toLowerCase() : null
    return tokens.some(tok => {
        if (/^\d+$/.test(tok) && Number(tok) === store.id) return true
        if (extLower && tok.toLowerCase() === extLower) return true
        const norm = normalizeStoreToken(tok)
        return Boolean(norm && normCandidates.has(norm))
    })
}

/** Filtra las tiendas Drive-Thru a las autorizadas para el usuario (`teg_user`). */
export function filterDtStoresForViewer(allDtStores: DtStoreOption[], scope: KoreViewerScope): DtStoreOption[] {
    if (scope.isGlobal) return allDtStores
    return allDtStores.filter(s => storeMatchesTokens(s, scope.tokens))
}

/** Selecciona el `storeId` inicial permitido antes de disparar cualquier petición. */
export function pickInitialKoreStoreId(
    allowedStores: DtStoreOption[],
    scope: KoreViewerScope,
    defaultExternalId?: string | null
): number {
    if (allowedStores.length === 0) return 0
    if (defaultExternalId) {
        const extLower = defaultExternalId.toLowerCase()
        const byExternal = allowedStores.find(s => s.externalId && s.externalId.toLowerCase() === extLower)
        if (byExternal) return byExternal.id
    }
    if (!scope.isGlobal && scope.primaryTokens.length > 0) {
        const primary = allowedStores.find(s => storeMatchesTokens(s, scope.primaryTokens))
        if (primary) return primary.id
    }
    if (scope.isGlobal && allowedStores.some(s => s.id === 14)) return 14
    return allowedStores[0].id
}

function readBrowserViewerScope(): KoreViewerScope {
    if (typeof window === 'undefined') return { isGlobal: true, tokens: [], primaryTokens: [] }
    try {
        return parseKoreViewerScope(window.localStorage.getItem('teg_user'))
    } catch {
        return { isGlobal: true, tokens: [], primaryTokens: [] }
    }
}

/** Mapa nombre → behavior de las functionDeclarations del setup (BLOCKING / NON_BLOCKING). */
function extractToolBehaviors(setup: Record<string, unknown>): Map<string, string> {
    const map = new Map<string, string>()
    const inner = isPlainObject(setup.setup) ? setup.setup : setup
    const tools = Array.isArray(inner.tools) ? inner.tools : []
    for (const tool of tools) {
        if (!isPlainObject(tool) || !Array.isArray(tool.functionDeclarations)) continue
        for (const decl of tool.functionDeclarations) {
            if (isPlainObject(decl) && typeof decl.name === 'string') {
                map.set(decl.name, typeof decl.behavior === 'string' ? decl.behavior : 'BLOCKING')
            }
        }
    }
    return map
}

// ─────────────────────────────────────────────────────────
// Componente
// ─────────────────────────────────────────────────────────

interface KoreDriveThruSimulatorProps {
    /** UUID (external_id) de la tienda preseleccionada en la página, si existe. */
    defaultStoreExternalId?: string | null
}

export default function KoreDriveThruSimulator({ defaultStoreExternalId }: KoreDriveThruSimulatorProps) {
    const { t, language } = useLanguage()

    // ─── Estado de UI (alcance por rol resuelto ANTES del primer efecto) ───
    const [viewerScope, setViewerScope] = useState<KoreViewerScope>(() => readBrowserViewerScope())
    const [rawStores, setRawStores] = useState<DtStoreOption[]>(FALLBACK_DT_STORES)
    const stores = useMemo(() => sortStoresAlphabetically(filterDtStoresForViewer(rawStores, viewerScope), (s) => s.name), [rawStores, viewerScope])
    const [storeId, setStoreId] = useState<number>(() => {
        const scope = readBrowserViewerScope()
        return pickInitialKoreStoreId(filterDtStoresForViewer(FALLBACK_DT_STORES, scope), scope, defaultStoreExternalId)
    })
    const [lang, setLang] = useState<KoreLang>(language === 'en' ? 'en' : 'es')
    const [voiceName, setVoiceName] = useState<KoreVoiceName>(KORE_DEFAULT_VOICE_NAME)
    const [voicePace, setVoicePace] = useState<KoreVoicePace>(KORE_DEFAULT_PLAYBACK_RATE)
    const [phase, setPhase] = useState<SessionPhase>('idle')
    const [micMode, setMicMode] = useState<KoreMicMode>('vad')
    const [pttTalking, setPttTalking] = useState(false)
    const [noiseGateEnabled, setNoiseGateEnabled] = useState(false)
    const [noiseGatedNow, setNoiseGatedNow] = useState(false)
    const [micEnabled, setMicEnabled] = useState(true)
    const [koreSpeaking, setKoreSpeaking] = useState(false)
    const [latencyStats, setLatencyStats] = useState<KoreLatencyStats>(() => computeKoreLatencyStats([]))
    const [bargeInCount, setBargeInCount] = useState(0)
    const [learningRefreshKey, setLearningRefreshKey] = useState(0)
    const [simEngine, setSimEngine] = useState<'native' | 'legacy'>('native')
    const [order, setOrder] = useState<KoreOrderState>(() => createKoreOrderState())
    const [sessionStore, setSessionStore] = useState<KoreSessionStore | null>(null)
    const [transcript, setTranscript] = useState<TranscriptEntry[]>([])
    const [interimText, setInterimText] = useState('')
    const [elapsedSec, setElapsedSec] = useState(0)
    const [error, setError] = useState<string | null>(null)
    const [saveError, setSaveError] = useState<string | null>(null)
    const [savingRetry, setSavingRetry] = useState(false)
    const [notice, setNotice] = useState<string | null>(null)
    const [savedOk, setSavedOk] = useState(false)
    const [resetKey, setResetKey] = useState(0)
    const [history, setHistory] = useState<KoreHistoryRow[]>([])
    const [historyLoading, setHistoryLoading] = useState(false)
    const [historyError, setHistoryError] = useState<string | null>(null)
    const [fastClipsStats, setFastClipsStats] = useState<KoreFastClipsStats | null>(null)
    const [fastClipsLoading, setFastClipsLoading] = useState(false)
    const [fastClipsWarming, setFastClipsWarming] = useState(false)
    const [fastClipsVersion, setFastClipsVersion] = useState(0)
    const [showFastClipsCatalog, setShowFastClipsCatalog] = useState(false)
    const [fastClipsCategory, setFastClipsCategory] = useState<KoreFastClipCatalogFilter>('all')
    const [fastClipsSearch, setFastClipsSearch] = useState('')
    const [fastClipsHydratingBg, setFastClipsHydratingBg] = useState<{ loaded: number; total: number } | null>(null)
    const [previewingClipKey, setPreviewingClipKey] = useState<string | null>(null)
    const [cashierTakeoverActive, setCashierTakeoverActive] = useState(false)
    const [cashierSpeaking, setCashierSpeaking] = useState(false)
    const [cashierTriggerSource, setCashierTriggerSource] = useState<KoreCashierTriggerSource | null>(null)
    const [showCashierConfig, setShowCashierConfig] = useState(false)
    const [cashierChannelId, setCashierChannelId] = useState<string>('')
    const [audioInputDevices, setAudioInputDevices] = useState<{ deviceId: string; label: string }[]>([])
    const [serialConnected, setSerialConnected] = useState(false)
    const [serialSupported, setSerialSupported] = useState(false)
    const [vehiclePresentAtJ1, setVehiclePresentAtJ1] = useState<boolean | null>(null)
    const prevVehiclePresentRef = useRef<boolean | null>(null)
    const [laneAudioChannel, setLaneAudioChannel] = useState<KoreLaneAudioChannel>(() => {
        if (typeof window === 'undefined') return 'both'
        try {
            return resolveInitialKoreLaneChannel(
                window.location.search,
                window.sessionStorage.getItem(KORE_LANE_SESSION_STORAGE_KEY),
            )
        } catch {
            return 'both'
        }
    })
    const [outputChannelOverride, setOutputChannelOverride] = useState<KoreLaneAudioChannel | null>(() => {
        if (typeof window === 'undefined') return null
        try {
            return resolveInitialKoreOutputChannelOverride(
                window.location.search,
                window.sessionStorage.getItem(KORE_OUTPUT_CHANNEL_SESSION_STORAGE_KEY),
            )
        } catch {
            return null
        }
    })
    const [detectedInputChannels, setDetectedInputChannels] = useState<number | null>(null)
    const [kioskMode, setKioskMode] = useState<boolean>(() => {
        if (typeof window === 'undefined') return false
        try {
            return new URLSearchParams(window.location.search || '').get('kiosk') === '1'
        } catch {
            return false
        }
    })
    const [kioskConfigOpen, setKioskConfigOpen] = useState(false)
    const [cashierFullscreenOpen, setCashierFullscreenOpen] = useState<boolean>(() => {
        if (typeof window === 'undefined') return false
        try {
            return new URLSearchParams(window.location.search || '').get('cashier') === '1'
        } catch {
            return false
        }
    })

    // ─── Refs de sesión (los handlers del socket SOLO leen refs) ───
    const tRef = useRef(t)
    tRef.current = t
    const mountedRef = useRef(true)
    const genRef = useRef(0)
    const wsRef = useRef<WebSocket | null>(null)
    const ctxRef = useRef<AudioContext | null>(null)
    const streamRef = useRef<MediaStream | null>(null)
    const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null)
    const workletRef = useRef<AudioWorkletNode | null>(null)
    const sinkRef = useRef<GainNode | null>(null)
    const outNodeRef = useRef<GainNode | null>(null)
    const playbackRef = useRef<KorePlaybackQueue | null>(null)
    // Passthrough limpio hacia gemini-4-live (mismo PCM crudo que oyen las diademas y dt-shadow)
    const voiceBandFilterRef = useRef<KoreVoiceBandFilter>(new KoreVoiceBandFilter({ enabled: false, enableAgc: false }))
    const noiseGateRef = useRef<KoreNoiseGate>(new KoreNoiseGate({ enabled: false }))
    const turnEndVadRef = useRef<KoreTurnEndVadTracker>(new KoreTurnEndVadTracker())
    const toolsExecutedInCurrentTurnRef = useRef<Set<string>>(new Set())
    const pendingMeatClarificationRef = useRef(false)
    const lastTurnHadPendingClarificationErrorRef = useRef(false)
    const emptyCartSendoffCorrectionsRef = useRef(0)
    const pendingToolCallsCountRef = useRef(0)
    const noiseGatedRef = useRef(false)
    const micModeRef = useRef<KoreMicMode>('vad')
    const pttTalkingRef = useRef(false)
    const micEnabledRef = useRef(true)
    const phaseRef = useRef<SessionPhase>(phase)
    phaseRef.current = phase
    const liveRef = useRef(false)
    const startingSessionRef = useRef(false)
    const endingRef = useRef(false)
    const pendingAutoStartOnVehicleRef = useRef(false)
    const latencySamplesRef = useRef<number[]>([])
    const bargeInCountRef = useRef(0)
    const initialGreetingPendingRef = useRef(true)
    const lastCustomerVoiceMsRef = useRef<number | null>(null)
    const koreTurnFirstAudioRecordedRef = useRef(false)
    const koreTurnInterruptedRef = useRef(false)
    const orderRef = useRef<KoreOrderState>(order)
    const menuRef = useRef<KoreMenuItem[]>([])
    const sessionRef = useRef<KoreSessionResponse | null>(null)
    const sessionMetaRef = useRef<{ storeId: number; lang: KoreLang }>({ storeId: 14, lang: 'es' })
    const toolBehaviorRef = useRef<Map<string, string>>(new Map())
    const toolHistoryRef = useRef<{ id: string; name: string; before: KoreOrderState }[]>([])
    const toolQueueRef = useRef<Promise<void>>(Promise.resolve())
    const cancelledToolIdsRef = useRef<Set<string>>(new Set())
    const inFlightToolAbortsRef = useRef<Map<string, AbortController>>(new Map())
    const autoEndModeRef = useRef<KoreAutoEndMode>('none')
    const autoEndTimerRef = useRef<number | null>(null)
    const currentKoreTurnTextRef = useRef('')
    const currentCustomerTurnTextRef = useRef('')
    const lastCompletedCustomerTurnTextRef = useRef('')
    const customerTurnFreshRef = useRef(true)
    const lastCompletedKoreTurnTextRef = useRef('')
    const confirmedOrderInCurrentTurnRef = useRef(false)
    const mutatedOrderInCurrentTurnRef = useRef(false)
    const mutatedInCurrentModelTurnRef = useRef(false)
    const verbalAddNudgeAttemptsInTurnRef = useRef(0)
    const continuationScheduledInCurrentTurnRef = useRef(false)
    const hadPriorConfirmInSessionRef = useRef(false)
    const koreSpokenTotalForVersionRef = useRef<number | null>(null)
    const lastSpokenOrConfirmedTotalCentsRef = useRef<number | null>(null)
    const lastTranscriptTvCutMsRef = useRef(0)
    const lastCustomerSpeechTimestampMsRef = useRef(0)
    const recentRawMicRmsRef = useRef(0)
    const activeTurnVoiceRmsPeakRef = useRef(0)
    const lastCompletedTurnVoiceRmsRef = useRef(0)
    const activeTurnVoiceSamplesRef = useRef(0)
    const recordedPrimarySpeakerForCurrentTurnRef = useRef(false)
    const lastEchoMicPeakRmsRef = useRef(0)
    const voiceTurnSeqRef = useRef(0)
    const lastSpeechEndMsRef = useRef(0)
    const lastInputTranscriptionAtMsRef = useRef(0)
    const autoEndCancelConsecRef = useRef(0)
    const langCueTimerRef = useRef<number | null>(null)
    const activeThirdLangRef = useRef<KoreThirdLanguageMatch | null>(null)
    const fastClipsMapRef = useRef<Map<string, KoreDecodedFastClipPair>>(new Map())
    const fastClipsStoreIdRef = useRef<number>(0)
    const fastClipsInflightStoreIdRef = useRef<number>(0)
    const fastClipsAbortRef = useRef<AbortController | null>(null)
    const fastClipsReqRef = useRef(0)
    const suppressGeminiTurnAudioRef = useRef(false)
    const localFastClipStartedAtRef = useRef(0)
    const customerSpokeSinceFastClipRef = useRef(false)
    const bargeInGuardRef = useRef<KorePlaybackBargeInGuard>(new KorePlaybackBargeInGuard())
    const customerBargeInActiveRef = useRef(false)
    const pendingLiveBargeInUntilMsRef = useRef(0)
    const koreModelStreamingRef = useRef(false)
    const lastModelAudioChunkMsRef = useRef(0)
    const lastSpokenKoreTextRef = useRef('')
    const lastSpokenKoreAtMsRef = useRef(0)
    const fastClipSeedRef = useRef(0)
    const playedFastClipIdsRef = useRef<Set<string>>(new Set())
    const knowledgeRef = useRef<KoreSessionKnowledgeItem[]>([])
    const autoRecycledCountRef = useRef(0)
    const sawRecentNonLatinNoiseRef = useRef(false)
    const pendingKorePrefixRef = useRef('')
    const previewCtxRef = useRef<AudioContext | null>(null)
    const previewSourceRef = useRef<AudioBufferSourceNode | null>(null)
    const postSaveLearnTimerRef = useRef<number | null>(null)
    const cashierControllerRef = useRef<KoreCashierSessionController>(new KoreCashierSessionController())
    const customerHoldRef = useRef<KoreCustomerHoldController>(new KoreCustomerHoldController())
    const holdSuppressedCurrentTurnRef = useRef(false)
    const holdSuppressedAtMsRef = useRef(0)
    const holdSuppressedTurnSeqRef = useRef(-1)
    const freshCustomerSpeechAfterHoldSuppressRef = useRef(false)
    const wsReconnectAttemptsRef = useRef(0)
    const wsReconnectingRef = useRef(false)
    const wsReconnectTimerRef = useRef<number | null>(null)
    const goAwayPendingRef = useRef(false)
    const serialReconnectTimerRef = useRef<number | null>(null)
    const serialReconnectAttemptsRef = useRef(0)
    const cashierTakeoverActiveRef = useRef(false)
    const cashierSpeakingRef = useRef(false)
    const cashierChannelIdRef = useRef<string>('')
    cashierChannelIdRef.current = cashierChannelId
    const cashierMonitorRef = useRef<KoreCashierChannelMonitor | null>(null)
    const headsetSignalMonitorRef = useRef<KoreHeadsetSignalMonitor | null>(null)
    const transcriptRef = useRef<TranscriptEntry[]>([])
    const openEntryRef = useRef<{ customer: string | null; kore: string | null; cashier: string | null }>({
        customer: null,
        kore: null,
        cashier: null,
    })
    const startedAtRef = useRef<number | null>(null)
    const savedSessionRef = useRef(false)
    const pendingSavePayloadRef = useRef<Record<string, unknown> | null>(null)
    const fastClipSuppressedTurnRef = useRef(false)
    const sessionEndedSealedRef = useRef(false)
    const lastRealCustomerActivityMsRef = useRef(0)
    const lastKorePlaybackEndedMsRef = useRef(0)
    const lastSustainedCustomerSpeechMsRef = useRef(0)
    const idleNudgeSentRef = useRef(false)
    const sessionReqAbortRef = useRef<AbortController | null>(null)
    const historyAbortRef = useRef<AbortController | null>(null)
    const storeTouchedByUserRef = useRef(false)
    const selectedStoreIdRef = useRef<number>(storeId)
    selectedStoreIdRef.current = storeId
    const timersRef = useRef<{ setup: number | null; cap: number | null; tick: number | null }>({ setup: null, cap: null, tick: null })
    const meterRef = useRef<HTMLDivElement | null>(null)
    const meterLevelRef = useRef(0)
    const leftMeterBarRef = useRef<HTMLDivElement | null>(null)
    const rightMeterBarRef = useRef<HTMLDivElement | null>(null)
    const laneAudioChannelRef = useRef<KoreLaneAudioChannel>(laneAudioChannel)
    laneAudioChannelRef.current = laneAudioChannel
    const outputChannelOverrideRef = useRef<KoreLaneAudioChannel | null>(outputChannelOverride)
    outputChannelOverrideRef.current = outputChannelOverride
    const voiceNameRef = useRef<KoreVoiceName>(voiceName)
    voiceNameRef.current = voiceName
    const voicePaceRef = useRef<KoreVoicePace>(voicePace)
    voicePaceRef.current = voicePace
    const activeSessionVoiceRef = useRef<KoreVoiceName>(KORE_DEFAULT_VOICE_NAME)
    const lastInputChannelsRef = useRef<number | null>(null)
    const baseDocTitleRef = useRef<string | null>(null)
    const transcriptBoxRef = useRef<HTMLDivElement | null>(null)

    const kioskModeRef = useRef(kioskMode)
    kioskModeRef.current = kioskMode
    const goAwayDrainTimerRef = useRef<number | null>(null)
    const isBusy = phase === 'requesting' || phase === 'connecting' || phase === 'live' || phase === 'ending'
    const isLocalHostActive = isBusy || order.lines.length > 0 || serialConnected || kioskMode
    const isPureCashierMirror = cashierFullscreenOpen && !isLocalHostActive
    const simulatorWakeLock = useWakeLock(kioskMode || isBusy || serialConnected || cashierFullscreenOpen)

    // Inicialización aislada por pestaña/ventana (?lane=1|2|both -> sessionStorage, jamás localStorage)
    useEffect(() => {
        if (typeof window === 'undefined') return
        try {
            const resolved = resolveInitialKoreLaneChannel(
                window.location.search,
                window.sessionStorage.getItem(KORE_LANE_SESSION_STORAGE_KEY),
            )
            window.sessionStorage.setItem(KORE_LANE_SESSION_STORAGE_KEY, resolved)
            setLaneAudioChannel(prev => (prev === resolved ? prev : resolved))
            const resolvedOut = resolveInitialKoreOutputChannelOverride(
                window.location.search,
                window.sessionStorage.getItem(KORE_OUTPUT_CHANNEL_SESSION_STORAGE_KEY),
            )
            if (resolvedOut) {
                window.sessionStorage.setItem(KORE_OUTPUT_CHANNEL_SESSION_STORAGE_KEY, resolvedOut)
            } else {
                window.sessionStorage.removeItem(KORE_OUTPUT_CHANNEL_SESSION_STORAGE_KEY)
            }
            outputChannelOverrideRef.current = resolvedOut
            setOutputChannelOverride(prev => (prev === resolvedOut ? prev : resolvedOut))
            try {
                const urlParams = new URLSearchParams(window.location.search || '')
                setKioskMode(urlParams.get('kiosk') === '1')
                if (urlParams.get('cashier') === '1') {
                    setCashierFullscreenOpen(true)
                }
            } catch {
                // ignore malformed URLSearchParams
            }
            if (resolved !== 'both' && cashierChannelIdRef.current === KORE_STEREO_RIGHT_CHANNEL_ID) {
                setCashierChannelId('')
                cashierChannelIdRef.current = ''
            }
        } catch {
            // ignore sessionStorage restrictions
        }
    }, [])

    // Hidratación de voz y ritmo desde localStorage únicamente tras mount (0 hydration mismatch)
    useEffect(() => {
        if (typeof window === 'undefined') return
        try {
            const storedVoice = window.localStorage.getItem(KORE_VOICE_STORAGE_KEY)
            if (storedVoice) {
                const parsedVoice = parseKoreVoiceName(storedVoice)
                voiceNameRef.current = parsedVoice
                setVoiceName(parsedVoice)
            }
            const storedPace = window.localStorage.getItem(KORE_PACE_STORAGE_KEY)
            if (storedPace) {
                const parsedPace = parseKoreVoicePace(storedPace)
                voicePaceRef.current = parsedPace
                setVoicePace(parsedPace)
            }
        } catch {
            // ignore localStorage restrictions
        }
    }, [])

    const handleVoiceNameChange = useCallback((nextRaw: string) => {
        if (liveRef.current || endingRef.current) return
        const next = parseKoreVoiceName(nextRaw)
        voiceNameRef.current = next
        setVoiceName(next)
        if (typeof window !== 'undefined') {
            try {
                window.localStorage.setItem(KORE_VOICE_STORAGE_KEY, next)
            } catch {
                // ignore localStorage restrictions
            }
        }
    }, [])

    const handleVoicePaceChange = useCallback((nextRaw: string | number) => {
        const next = parseKoreVoicePace(nextRaw)
        voicePaceRef.current = next
        setVoicePace(next)
        playbackRef.current?.setPlaybackRate(next)
        if (previewSourceRef.current?.playbackRate && typeof previewSourceRef.current.playbackRate === 'object') {
            try {
                previewSourceRef.current.playbackRate.value = clampKorePlaybackRate(next)
            } catch {
                // ignore ended preview source
            }
        }
        if (typeof window !== 'undefined') {
            try {
                window.localStorage.setItem(KORE_PACE_STORAGE_KEY, String(next))
            } catch {
                // ignore localStorage restrictions
            }
        }
    }, [])

    // Distingue ambas ventanas lado a lado en la barra de tareas de Windows 11
    useEffect(() => {
        if (typeof document === 'undefined') return
        if (baseDocTitleRef.current === null) {
            baseDocTitleRef.current = document.title
        }
        if (laneAudioChannel === 'left') {
            document.title = t('dtManual.dualLaneWindowTitleLeft')
        } else if (laneAudioChannel === 'right') {
            document.title = t('dtManual.dualLaneWindowTitleRight')
        } else if (baseDocTitleRef.current) {
            document.title = baseDocTitleRef.current
        }
        return () => {
            if (baseDocTitleRef.current) {
                document.title = baseDocTitleRef.current
            }
        }
    }, [laneAudioChannel, t])

    const handleLaneAudioChannelChange = useCallback((next: KoreLaneAudioChannel) => {
        if (liveRef.current || endingRef.current) return
        laneAudioChannelRef.current = next
        setLaneAudioChannel(next)
        headsetSignalMonitorRef.current?.setTargetLane(next === 'right' ? 2 : 1)
        if (typeof window !== 'undefined') {
            try {
                window.sessionStorage.setItem(KORE_LANE_SESSION_STORAGE_KEY, next)
            } catch {
                // ignore
            }
        }
        if (next !== 'both' && cashierChannelIdRef.current === KORE_STEREO_RIGHT_CHANNEL_ID) {
            cashierChannelIdRef.current = ''
            setCashierChannelId('')
            if (cashierMonitorRef.current) {
                cashierMonitorRef.current.stop()
                cashierMonitorRef.current = null
            }
        }
        playbackRef.current?.setOutputChannel(outputChannelOverrideRef.current ?? next)
        const nextCaptureMode: KoreCaptureChannelMode =
            next === 'left'
                ? 'left'
                : next === 'right'
                    ? 'right'
                    : cashierChannelIdRef.current === KORE_STEREO_RIGHT_CHANNEL_ID
                        ? 'left'
                        : 'mix'
        try {
            workletRef.current?.port.postMessage({ channelMode: nextCaptureMode })
        } catch {
            // ignore if worklet inactive
        }
    }, [])

    const handleOutputChannelOverrideChange = useCallback((raw: string) => {
        const nextOverride: KoreLaneAudioChannel | null =
            raw === 'auto' ? null : parseKoreLaneChannelParam(raw)
        outputChannelOverrideRef.current = nextOverride
        setOutputChannelOverride(nextOverride)
        if (typeof window !== 'undefined') {
            try {
                if (nextOverride) {
                    window.sessionStorage.setItem(KORE_OUTPUT_CHANNEL_SESSION_STORAGE_KEY, nextOverride)
                } else {
                    window.sessionStorage.removeItem(KORE_OUTPUT_CHANNEL_SESSION_STORAGE_KEY)
                }
            } catch {
                // ignore
            }
        }
        playbackRef.current?.setOutputChannel(nextOverride ?? laneAudioChannelRef.current)
    }, [])

    const handlePlayLaneTestTone = useCallback(() => {
        if (typeof window === 'undefined') return
        try {
            let audioCtx = ctxRef.current
            if (!audioCtx || audioCtx.state === 'closed') {
                if (!previewCtxRef.current || previewCtxRef.current.state === 'closed') {
                    const Ctor: typeof AudioContext | undefined =
                        window.AudioContext ||
                        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
                    if (!Ctor) return
                    previewCtxRef.current = new Ctor({ latencyHint: 'interactive' })
                }
                audioCtx = previewCtxRef.current
            }
            if (audioCtx.state === 'suspended') {
                void audioCtx.resume().catch(() => undefined)
            }
            playLaneTestTone(audioCtx, outputChannelOverrideRef.current ?? laneAudioChannelRef.current)
        } catch (err) {
            console.warn('[Kore DT] Error reproduciendo tono de poste:', err)
        }
    }, [])

    const handleOpenCompanionLaneWindow = useCallback(() => {
        if (typeof window === 'undefined') return
        const targetLane = laneAudioChannelRef.current === 'right' ? '1' : '2'
        const url = `/drive-thru?tab=kore&lane=${targetLane}`
        window.open(url, '_blank', 'noopener')
    }, [])

    // Sincroniza teg_user al montar por si cambió entre login y navegación cliente
    useEffect(() => {
        const fresh = readBrowserViewerScope()
        setViewerScope(prev => {
            if (
                prev.isGlobal === fresh.isGlobal &&
                prev.tokens.join('|') === fresh.tokens.join('|') &&
                prev.primaryTokens.join('|') === fresh.primaryTokens.join('|')
            ) {
                return prev
            }
            return fresh
        })
    }, [])

    // ─────────────────────────────────────────────
    // Tiendas con Drive-Thru
    // ─────────────────────────────────────────────
    useEffect(() => {
        let cancelled = false
        fetch('/api/stores', { headers: getAuthHeaders(), signal: AbortSignal.timeout(10_000) })
            .then(res => (res.ok ? res.json() : null))
            .then((data: unknown) => {
                if (cancelled || !Array.isArray(data)) return
                const list: DtStoreOption[] = sortStoresAlphabetically(
                    data
                        .filter((s): s is Record<string, unknown> => isPlainObject(s) && s.has_drive_thru === true)
                        .map(s => ({
                            id: Number(s.id),
                            name: formatStoreDisplayName(String(s.name ?? '')),
                            externalId: typeof s.external_id === 'string' ? s.external_id : null,
                            code: typeof s.code === 'string' ? s.code : null,
                        }))
                        .filter(s => Number.isInteger(s.id) && s.id > 0),
                    (s) => s.name
                )
                if (list.length > 0) setRawStores(list)
            })
            .catch(err => console.error('[Kore DT] Error cargando tiendas:', err))
        return () => { cancelled = true }
    }, [])

    // Idioma de arranque por carro sigue al idioma de la UI (ES en #6 LA Central) hasta que el gerente lo cambie a mano;
    // un cliente en inglés JAMÁS contamina el saludo inicial del siguiente carro (Incidente Orden 1239).
    const langTouchedRef = useRef(false)
    const preferredStartLangRef = useRef<KoreLang>(language === 'en' ? 'en' : 'es')
    const customerLangLockedRef = useRef(false)
    const customerLangExplicitLockRef = useRef(false)
    useEffect(() => {
        if (!langTouchedRef.current && !isBusy) {
            const nextDefault: KoreLang = language === 'en' ? 'en' : 'es'
            preferredStartLangRef.current = nextDefault
            setLang(nextDefault)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [language])

    // Ajusta storeId únicamente dentro de las tiendas Drive-Thru autorizadas del usuario
    useEffect(() => {
        if (isBusy) return
        if (stores.length === 0) {
            if (storeId !== 0) setStoreId(0)
            return
        }
        const byExternal =
            !storeTouchedByUserRef.current && defaultStoreExternalId
                ? stores.find(s => s.externalId && s.externalId.toLowerCase() === defaultStoreExternalId.toLowerCase())
                : undefined
        if (byExternal) {
            if (storeId !== byExternal.id) setStoreId(byExternal.id)
        } else if (!stores.some(s => s.id === storeId)) {
            setStoreId(pickInitialKoreStoreId(stores, viewerScope, defaultStoreExternalId))
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [stores, viewerScope, defaultStoreExternalId])

    const selectedStore = stores.find(s => s.id === storeId) || null
    const hasDtAccess = stores.length > 0

    // ─────────────────────────────────────────────
    // Historial (SOLO para tiendas autorizadas con Drive-Thru; nunca 403/422)
    // ─────────────────────────────────────────────
    const historyReqRef = useRef(0)
    const loadHistory = useCallback(async (forStoreId: number) => {
        if (!Number.isInteger(forStoreId) || forStoreId <= 0) return
        historyAbortRef.current?.abort()
        const ctrl = new AbortController()
        historyAbortRef.current = ctrl
        const timer = window.setTimeout(() => ctrl.abort(), 10_000)
        const reqId = ++historyReqRef.current
        setHistoryLoading(true)
        setHistoryError(null)
        try {
            const res = await fetch(`/api/drive-thru/kore/sessions?storeId=${forStoreId}&limit=10`, {
                headers: getAuthHeaders(),
                signal: ctrl.signal,
            })
            const data: unknown = await res.json().catch(() => null)
            if (reqId !== historyReqRef.current || !mountedRef.current) return
            if (!res.ok) {
                const msg = isPlainObject(data) && typeof data.error === 'string' ? data.error : `HTTP ${res.status}`
                throw new Error(msg)
            }
            const rows = isPlainObject(data) && Array.isArray(data.sessions) ? data.sessions : Array.isArray(data) ? data : []
            setHistory(rows.filter(isPlainObject) as unknown as KoreHistoryRow[])
        } catch (e) {
            if (reqId !== historyReqRef.current || !mountedRef.current) return
            if (e instanceof DOMException && e.name === 'AbortError' && historyAbortRef.current !== ctrl) return
            setHistoryError(e instanceof Error ? e.message : String(e))
            setHistory([])
        } finally {
            window.clearTimeout(timer)
            if (reqId === historyReqRef.current && mountedRef.current) setHistoryLoading(false)
        }
    }, [])

    const stopFastClipPreview = useCallback((closeCtx = false) => {
        const src = previewSourceRef.current
        previewSourceRef.current = null
        if (src) {
            src.onended = null
            try { src.stop() } catch { /* ya detenida */ }
            try { src.disconnect() } catch { /* ya desconectada */ }
        }
        setPreviewingClipKey(null)
        if (closeCtx) {
            const pctx = previewCtxRef.current
            previewCtxRef.current = null
            if (pctx && pctx.state !== 'closed') {
                pctx.close().catch(() => undefined)
            }
        }
    }, [])

    const playFastClipPreview = async (clipId: string, clipLang: KoreLang) => {
        if (isBusy) return
        const key = `${clipId}:${clipLang}`
        if (previewingClipKey === key) {
            stopFastClipPreview(false)
            return
        }
        stopFastClipPreview(false)
        const variant = fastClipsMapRef.current.get(clipId)?.[clipLang]
        if (!variant || variant.samples.length === 0) return
        try {
            let pctx = previewCtxRef.current
            if (!pctx || pctx.state === 'closed') {
                const Ctor: typeof AudioContext | undefined =
                    window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
                if (!Ctor) return
                pctx = new Ctor({ latencyHint: 'interactive' })
                previewCtxRef.current = pctx
            }
            if (pctx.state === 'suspended') {
                await pctx.resume().catch(() => undefined)
            }
            if (!mountedRef.current || liveRef.current) return
            const frames = buildLanePlaybackFrames(variant.samples, outputChannelOverrideRef.current ?? laneAudioChannelRef.current)
            if (frames.channels === 2) {
                try {
                    if (pctx.destination.maxChannelCount >= 2) {
                        pctx.destination.channelCount = 2
                        pctx.destination.channelCountMode = 'explicit'
                    }
                } catch { /* fallback mono */ }
            }
            const buffer = pctx.createBuffer(frames.channels, frames.left.length, variant.sampleRate)
            buffer.copyToChannel(frames.left as Float32Array<ArrayBuffer>, 0)
            if (frames.channels === 2 && frames.right) {
                buffer.copyToChannel(frames.right as Float32Array<ArrayBuffer>, 1)
            }
            const src = pctx.createBufferSource()
            src.buffer = buffer
            if (src.playbackRate && typeof src.playbackRate === 'object') {
                src.playbackRate.value = clampKorePlaybackRate(voicePaceRef.current)
            }
            src.connect(pctx.destination)
            previewSourceRef.current = src
            setPreviewingClipKey(key)
            src.onended = () => {
                try { src.disconnect() } catch { /* noop */ }
                if (previewSourceRef.current === src) {
                    previewSourceRef.current = null
                    setPreviewingClipKey(null)
                }
            }
            src.start(0)
        } catch {
            stopFastClipPreview(false)
        }
    }

    const loadFastClips = useCallback(async (forStoreId: number) => {
        if (!Number.isInteger(forStoreId) || forStoreId <= 0) return
        fastClipsAbortRef.current?.abort()
        const abortCtrl = new AbortController()
        fastClipsAbortRef.current = abortCtrl
        fastClipsInflightStoreIdRef.current = forStoreId
        const reqId = ++fastClipsReqRef.current
        setFastClipsLoading(true)
        setFastClipsHydratingBg(null)
        try {
            await hydrateKoreFastClipsPaginated({
                storeId: forStoreId,
                pageLimit: KORE_FAST_CLIPS_PAGE_LIMIT,
                concurrency: KORE_FAST_CLIPS_BG_CONCURRENCY,
                signal: abortCtrl.signal,
                onPage0: ({ map, stats, pagination }) => {
                    if (reqId !== fastClipsReqRef.current || !mountedRef.current || abortCtrl.signal.aborted) return
                    fastClipsMapRef.current = map
                    fastClipsStoreIdRef.current = forStoreId
                    setFastClipsStats(stats)
                    setFastClipsLoading(false)
                    if (pagination?.hasMore && pagination.totalSituations > map.size) {
                        setFastClipsHydratingBg({ loaded: map.size, total: pagination.totalSituations })
                    }
                    setFastClipsVersion(v => v + 1)
                },
                onBackgroundPage: ({ map, stats, loadedSituations, totalSituations }) => {
                    if (reqId !== fastClipsReqRef.current || !mountedRef.current || abortCtrl.signal.aborted) return
                    fastClipsMapRef.current = map
                    if (stats) setFastClipsStats(stats)
                    setFastClipsHydratingBg(
                        loadedSituations < totalSituations
                            ? { loaded: loadedSituations, total: totalSituations }
                            : null
                    )
                    setFastClipsVersion(v => v + 1)
                },
            })
        } catch {
            // Degradación silenciosa: si el banco pregrabado no responde, Gemini Live habla directo
        } finally {
            if (reqId === fastClipsReqRef.current) {
                fastClipsInflightStoreIdRef.current = 0
                if (mountedRef.current) {
                    setFastClipsLoading(false)
                    setFastClipsHydratingBg(null)
                }
            }
        }
    }, [])

    const handleWarmFastClips = async () => {
        if (!selectedStore || fastClipsWarming) return
        const targetStoreId = selectedStore.id
        setFastClipsWarming(true)
        try {
            const res = await fetch('/api/drive-thru/kore/fast-clips', {
                method: 'POST',
                headers: getAuthHeaders(),
                body: JSON.stringify({ storeId: targetStoreId }),
                signal: AbortSignal.timeout(25_000),
            })
            const data: unknown = await res.json().catch(() => null)
            if (!res.ok) {
                const msg = isPlainObject(data) && typeof data.error === 'string' ? data.error : `HTTP ${res.status}`
                throw new Error(msg)
            }
            if (mountedRef.current && selectedStoreIdRef.current === targetStoreId) {
                await loadFastClips(targetStoreId)
            }
        } catch (e) {
            if (mountedRef.current) {
                const msg = e instanceof Error ? e.message : String(e)
                setNotice(tRef.current('drive_thru.kore_fast_clips_warm_error', { message: msg }))
            }
        } finally {
            if (mountedRef.current) setFastClipsWarming(false)
        }
    }

    useEffect(() => {
        if (isBusy || isPureCashierMirror) return
        stopFastClipPreview(false)
        if (!selectedStore) {
            historyReqRef.current += 1
            fastClipsAbortRef.current?.abort()
            fastClipsAbortRef.current = null
            fastClipsInflightStoreIdRef.current = 0
            fastClipsReqRef.current += 1
            fastClipsMapRef.current = new Map()
            fastClipsStoreIdRef.current = 0
            setFastClipsStats(null)
            setFastClipsHydratingBg(null)
            setFastClipsVersion(v => v + 1)
            setFastClipsLoading(false)
            setHistory([])
            setHistoryError(null)
            setHistoryLoading(false)
            return
        }
        void loadHistory(selectedStore.id)
        void loadFastClips(selectedStore.id)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedStore?.id, isPureCashierMirror, loadHistory, loadFastClips])

    // ─────────────────────────────────────────────
    // Transcripción
    // ─────────────────────────────────────────────
    const publishTranscript = () => setTranscript(transcriptRef.current.slice())

    const pushEntry = (entry: Omit<TranscriptEntry, 'id' | 'at'>) => {
        transcriptRef.current = [...transcriptRef.current, { ...entry, id: newEntryId(), at: new Date().toISOString() }]
        publishTranscript()
    }

    const pushSystem = (text: string, kind: TranscriptEntry['kind'] = 'event', toolName?: string) => {
        pushEntry({ role: 'system', text, final: true, kind, toolName })
    }

    /** Agrega un fragmento (delta) a la entrada abierta del rol, o abre una nueva (descartando "..." vacío en Kore). */
    const appendSpeech = (role: 'customer' | 'kore' | 'cashier', delta: string) => {
        if (!delta) return
        const openId = openEntryRef.current[role]
        const list = transcriptRef.current
        const idx = openId ? list.findIndex(e => e.id === openId) : -1
        if (idx >= 0) {
            const updated = { ...list[idx], text: joinKoreTranscriptDelta(list[idx].text, delta) }
            transcriptRef.current = [...list.slice(0, idx), updated, ...list.slice(idx + 1)]
        } else {
            let initialText = delta
            if (role === 'kore') {
                const combined = pendingKorePrefixRef.current + delta
                if (isMeaninglessEllipsisOrPunctuationOutput(combined)) {
                    pendingKorePrefixRef.current = combined
                    return
                }
                const cleanedPrefix = pendingKorePrefixRef.current.replace(/^[.\u2026\s]+/, '')
                pendingKorePrefixRef.current = ''
                initialText = cleanedPrefix + delta
            }
            if (role === 'cashier') {
                const updatedMeta = cashierControllerRef.current.recordNewCashierBubble()
                orderRef.current = { ...orderRef.current, cashierIntervention: updatedMeta }
                setOrder(orderRef.current)
            }
            const id = newEntryId()
            transcriptRef.current = [...list, { id, role, text: initialText, at: new Date().toISOString(), final: false }]
            openEntryRef.current[role] = id
        }
        publishTranscript()
    }

    const finalizeSpeech = (role: 'customer' | 'kore' | 'cashier') => {
        if (role === 'kore') {
            pendingKorePrefixRef.current = ''
        }
        const openId = openEntryRef.current[role]
        if (!openId) return
        openEntryRef.current[role] = null
        if (role === 'kore') {
            const openEntry = transcriptRef.current.find(e => e.id === openId)
            if (openEntry && isMeaninglessEllipsisOrPunctuationOutput(openEntry.text)) {
                transcriptRef.current = transcriptRef.current.filter(e => e.id !== openId)
                publishTranscript()
                return
            }
            if (openEntry && orderRef.current.lines.length > 0 && orderRef.current.status === 'building') {
                const curTotals = computeKoreTotals(orderRef.current, sessionRef.current?.store.taxRatePct ?? 0, {
                    applyTacoTuesday: true,
                    ...(startedAtRef.current !== null ? { now: new Date(startedAtRef.current) } : {}),
                })
                const totalStr = (curTotals.totalCents / 100).toFixed(2)
                const [dollarsPart, centsPart] = totalStr.split('.')
                const spokenTxt = openEntry.text
                const centsNoZero = String(Number(centsPart))
                const centsAlt = centsPart === centsNoZero ? centsPart : `(?:${centsPart}|${centsNoZero})`
                const mentionsExactTotal =
                    spokenTxt.includes(totalStr) ||
                    (centsPart === '00' &&
                        new RegExp(`(?:\\$\\s*${dollarsPart}(?:\\.00)?|\\b${dollarsPart}\\s*(?:d[oó]lares?|dollars?))\\b`, 'i').test(
                            spokenTxt
                        )) ||
                    (centsPart !== '00' &&
                        new RegExp(`\\b${dollarsPart}\\s*(?:d[oó]lares?\\s+|dollars?\\s+)?(?:con|and|punto|point)\\s*${centsAlt}\\b`, 'i').test(
                            spokenTxt
                        ))
                const mentionsUnchangedConfirmedTotal =
                    lastSpokenOrConfirmedTotalCentsRef.current !== null &&
                    curTotals.totalCents > 0 &&
                    curTotals.totalCents === lastSpokenOrConfirmedTotalCentsRef.current &&
                    /\b(?:el\s+total\s+(?:se\s+mantiene|queda|sigue)\s+igual|mismo\s+total|sin\s+cargo\s+extra|(?:the\s+)?total\s+(?:stays|remains)\s+the\s+same|same\s+total)\b/i.test(
                        spokenTxt
                    )
                if (mentionsExactTotal || mentionsUnchangedConfirmedTotal) {
                    koreSpokenTotalForVersionRef.current = orderRef.current.version ?? 0
                    if (curTotals.totalCents > 0) {
                        lastSpokenOrConfirmedTotalCentsRef.current = curTotals.totalCents
                    }
                }
            }
        }
        transcriptRef.current = transcriptRef.current.map(e => (e.id === openId ? { ...e, final: true } : e))
        publishTranscript()
    }

    /** Promueve la burbuja abierta de 'customer' a 'cashier' cuando una frase dispara verbal_cue a mitad de oración. */
    const promoteOpenCustomerBubbleToCashier = () => {
        const openCustId = openEntryRef.current.customer
        if (!openCustId) return
        const list = transcriptRef.current
        const idx = list.findIndex(e => e.id === openCustId)
        openEntryRef.current.customer = null
        if (idx < 0) return
        const updatedMeta = cashierControllerRef.current.recordNewCashierBubble()
        orderRef.current = { ...orderRef.current, cashierIntervention: updatedMeta }
        setOrder(orderRef.current)
        const promoted: TranscriptEntry = { ...list[idx], role: 'cashier' }
        transcriptRef.current = [...list.slice(0, idx), promoted, ...list.slice(idx + 1)]
        openEntryRef.current.cashier = openCustId
        publishTranscript()
    }

    // Auto-scroll de la conversación
    useEffect(() => {
        const box = transcriptBoxRef.current
        if (box) box.scrollTop = box.scrollHeight
    }, [transcript, interimText])

    // ─────────────────────────────────────────────
    // Envío por WebSocket
    // ─────────────────────────────────────────────
    const sendJson = (payload: unknown): boolean => {
        const ws = wsRef.current
        if (!ws || ws.readyState !== WebSocket.OPEN) return false
        try {
            ws.send(JSON.stringify(payload))
            return true
        } catch (e) {
            console.error('[Kore DT] Error enviando por WebSocket:', e)
            return false
        }
    }

    const clearAutoEnd = (resetMode = true, opts?: { force?: boolean }) => {
        // Candado anti-zombie: si el WebSocket ya fue cerrado por fast_sendoff, el drenado y cierre es irrevocable
        if (
            resetMode &&
            !opts?.force &&
            liveRef.current &&
            !endingRef.current &&
            !isKoreSocketOpenForAutoEndCancel(wsRef.current)
        ) {
            return
        }
        autoEndCancelConsecRef.current = 0
        if (autoEndTimerRef.current !== null) {
            window.clearTimeout(autoEndTimerRef.current)
            autoEndTimerRef.current = null
        }
        if (resetMode) {
            autoEndModeRef.current = 'none'
            if (orderRef.current.status !== 'cancelled') {
                sessionEndedSealedRef.current = false
            }
        }
    }

    const formatCashierSourceLabel = (source: KoreCashierTriggerSource | null): string => {
        switch (source) {
            case 'headset_signal': return tRef.current('drive_thru.kore_cashier_src_headset')
            case 'cashier_mic_vad': return tRef.current('drive_thru.kore_cashier_src_mic')
            case 'verbal_cue': return tRef.current('drive_thru.kore_cashier_src_verbal')
            case 'manual_button': return tRef.current('drive_thru.kore_cashier_src_manual')
            default: return tRef.current('drive_thru.kore_cashier_src_headset')
        }
    }

    /** Silencia a Kore en <15 ms al activarse cualquiera de los 3 detectores automáticos o el botón de respaldo. */
    const applyImmediateCashierTakeoverEffects = (
        meta: KoreCashierInterventionMeta,
        sendObserverCue: boolean
    ) => {
        playbackRef.current?.stop()
        koreModelStreamingRef.current = false
        lastModelAudioChunkMsRef.current = 0
        localFastClipStartedAtRef.current = 0
        customerSpokeSinceFastClipRef.current = false
        bargeInGuardRef.current.reset()
        customerBargeInActiveRef.current = false
        pendingLiveBargeInUntilMsRef.current = 0
        abortInFlightTools()
        clearAutoEnd(true)
        clearLangCueTimer()
        activeThirdLangRef.current = null
        suppressGeminiTurnAudioRef.current = true
        currentKoreTurnTextRef.current = ''
        pendingKorePrefixRef.current = ''
        finalizeSpeech('kore')
        setKoreSpeaking(false)

        cashierTakeoverActiveRef.current = true
        setCashierTakeoverActive(true)
        setCashierTriggerSource(meta.triggerSource)
        orderRef.current = { ...orderRef.current, cashierIntervention: meta }
        setOrder(orderRef.current)

        if (sendObserverCue) {
            pushSystem(
                tRef.current('drive_thru.kore_cashier_event_engaged', {
                    source: formatCashierSourceLabel(meta.triggerSource),
                }),
                'warning'
            )
            sendJson(buildSilentContextClientContent(KORE_HUMAN_TAKEOVER_OBSERVER_CUE[sessionMetaRef.current.lang], false))
        }
    }

    const handlePhysicalCashierVoiceChange = (
        speaking: boolean,
        source: 'headset_signal' | 'cashier_mic_vad'
    ) => {
        if (!liveRef.current || endingRef.current) return
        if (speaking) {
            finalizeSpeech('customer')
        }
        const res = cashierControllerRef.current.setPhysicalSpeaking(
            speaking,
            source,
            performance.now(),
            transcriptRef.current.length
        )
        cashierSpeakingRef.current = cashierControllerRef.current.isCashierSpeaking
        setCashierSpeaking(cashierSpeakingRef.current)
        if (res.newlyActivated) {
            applyImmediateCashierTakeoverEffects(res.meta, res.sendObserverCue)
        } else if (res.speakingChanged && cashierControllerRef.current.isActive) {
            orderRef.current = { ...orderRef.current, cashierIntervention: res.meta }
            setOrder(orderRef.current)
        }
    }

    const handleManualCashierTakeover = () => {
        if (!liveRef.current || endingRef.current) return
        if (cashierTakeoverActiveRef.current) return
        finalizeSpeech('customer')
        const res = cashierControllerRef.current.engage(
            'manual_button',
            performance.now(),
            transcriptRef.current.length
        )
        applyImmediateCashierTakeoverEffects(res.meta, res.sendObserverCue)
    }

    const releaseCashierTakeoverToKore = () => {
        if (!liveRef.current || endingRef.current || !cashierTakeoverActiveRef.current) return
        finalizeSpeech('cashier')
        finalizeSpeech('customer')
        setInterimText('')
        currentCustomerTurnTextRef.current = ''
        currentKoreTurnTextRef.current = ''
        pendingKorePrefixRef.current = ''
        const rel = cashierControllerRef.current.releaseToKore(sessionMetaRef.current.lang, transcriptRef.current)
        if (!rel.released) return
        cashierTakeoverActiveRef.current = false
        cashierSpeakingRef.current = false
        suppressGeminiTurnAudioRef.current = false
        holdSuppressedCurrentTurnRef.current = false
        holdSuppressedAtMsRef.current = 0
        holdSuppressedTurnSeqRef.current = -1
        freshCustomerSpeechAfterHoldSuppressRef.current = false
        customerHoldRef.current.reset()
        bargeInGuardRef.current.reset()
        lastRealCustomerActivityMsRef.current = performance.now()
        lastKorePlaybackEndedMsRef.current = 0
        lastSustainedCustomerSpeechMsRef.current = 0
        idleNudgeSentRef.current = false
        setCashierTakeoverActive(false)
        setCashierSpeaking(false)
        orderRef.current = { ...orderRef.current, cashierIntervention: rel.meta }
        setOrder(orderRef.current)
        pushSystem(tRef.current('drive_thru.kore_cashier_event_released'))
        sendJson(buildSilentContextClientContent(rel.releaseCue, true))
    }

    const refreshAudioInputDevices = useCallback(async () => {
        if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return
        try {
            const list = await navigator.mediaDevices.enumerateDevices()
            if (!mountedRef.current) return
            const seen = new Set<string>()
            const mics: { deviceId: string; label: string }[] = []
            for (const d of list) {
                if (d.kind !== 'audioinput' || !d.deviceId || d.deviceId === 'default' || d.deviceId === 'communications') continue
                if (seen.has(d.deviceId)) continue
                seen.add(d.deviceId)
                mics.push({ deviceId: d.deviceId, label: d.label.trim() })
            }
            setAudioInputDevices(mics)
        } catch {
            // Permiso aún no concedido o navegador sin soporte
        }
    }, [])

    const handleConnectSerialJ1 = async () => {
        void simulatorWakeLock.requestNow()
        const mon = headsetSignalMonitorRef.current
        if (!mon) return
        try {
            await mon.connectSerialPort()
        } catch (e) {
            const name = e instanceof DOMException ? e.name : ''
            if (name === 'NotFoundError' || name === 'AbortError') return
            const msg = e instanceof Error ? e.message : String(e)
            setNotice(tRef.current('drive_thru.kore_cashier_cfg_serial_error', { message: msg }))
        }
    }

    const handleDisconnectSerialJ1 = async () => {
        await headsetSignalMonitorRef.current?.disconnectSerialPort()
    }

    const handleMicChunk = (rawChunk: MicChunkMessage) => {
        if (!rawChunk || !(rawChunk.pcm instanceof ArrayBuffer)) return
        const agcSnapBeforeChunk = voiceBandFilterRef.current.snapshotAgcState()
        let rawBandRms = Number.isFinite(rawChunk.rms) && rawChunk.rms >= 0 ? rawChunk.rms : 0
        let data = rawChunk
        if (rawChunk.voiceBandFiltered !== true) {
            const filtered = voiceBandFilterRef.current.processPcm16Chunk(rawChunk.pcm)
            rawBandRms = filtered.rawBandRms
            data = {
                ...rawChunk,
                pcm: filtered.pcm,
                rms: filtered.rms,
                rawBandRms,
                voiceBandFiltered: true,
                vocalAgcApplied: true,
            }
        } else if (rawChunk.vocalAgcApplied !== true) {
            rawBandRms =
                Number.isFinite(rawChunk.rms) && rawChunk.rms >= 0
                    ? rawChunk.rms
                    : voiceBandFilterRef.current.measureBandOnlyRms(rawChunk.pcm)
            const agcOut = voiceBandFilterRef.current.applyAgcPcm16Chunk(rawChunk.pcm)
            data = {
                ...rawChunk,
                pcm: agcOut.pcm,
                rms: agcOut.rms,
                rawBandRms,
                vocalAgcApplied: true,
            }
        } else if (typeof rawChunk.rawBandRms === 'number' && Number.isFinite(rawChunk.rawBandRms) && rawChunk.rawBandRms >= 0) {
            rawBandRms = rawChunk.rawBandRms
        }
        if (typeof data.inputChannels === 'number' && data.inputChannels > 0 && data.inputChannels !== lastInputChannelsRef.current) {
            lastInputChannelsRef.current = data.inputChannels
            setDetectedInputChannels(data.inputChannels)
        }
        if (leftMeterBarRef.current && typeof data.leftRms === 'number' && Number.isFinite(data.leftRms)) {
            const pctL = Math.min(100, Math.round(Math.sqrt(Math.min(1, data.leftRms * 5.5)) * 100))
            leftMeterBarRef.current.style.width = `${pctL}%`
        }
        if (rightMeterBarRef.current && typeof data.rightRms === 'number' && Number.isFinite(data.rightRms)) {
            const pctR = Math.min(100, Math.round(Math.sqrt(Math.min(1, data.rightRms * 5.5)) * 100))
            rightMeterBarRef.current.style.width = `${pctR}%`
        }
        if (
            laneAudioChannelRef.current === 'both' &&
            cashierChannelIdRef.current === KORE_STEREO_RIGHT_CHANNEL_ID &&
            !cashierMonitorRef.current?.managesOwnStereoStream &&
            typeof data.rightRms === 'number' &&
            Number.isFinite(data.rightRms)
        ) {
            cashierMonitorRef.current?.feedRightChannelRms(data.rightRms)
        }
        if (Number.isFinite(rawBandRms) && rawBandRms >= 0) {
            recentRawMicRmsRef.current =
                recentRawMicRmsRef.current === 0 ? rawBandRms : recentRawMicRmsRef.current * 0.85 + rawBandRms * 0.15
        }
        const canTransmit = micModeRef.current === 'ptt' ? pttTalkingRef.current : micEnabledRef.current
        if (!canTransmit) {
            const decayed = meterLevelRef.current * 0.78
            meterLevelRef.current = decayed < 0.01 ? 0 : decayed
            if (meterRef.current) meterRef.current.style.width = `${Math.round(meterLevelRef.current * 100)}%`
            if (noiseGatedRef.current) {
                noiseGatedRef.current = false
                setNoiseGatedNow(false)
            }
            return
        }

        // Si el WebSocket ya fue cerrado (ej. fast_sendoff drenando despedida), jamás permitir barge-in ni cancelar autoEnd
        if (liveRef.current && !isKoreSocketOpenForAutoEndCancel(wsRef.current)) {
            return
        }

        const nowMicMs = performance.now()
        if (koreModelStreamingRef.current && nowMicMs - lastModelAudioChunkMsRef.current >= 600) {
            koreModelStreamingRef.current = false
        }
        const echoWindowActive =
            Boolean(playbackRef.current?.isEchoShieldActive()) ||
            (koreModelStreamingRef.current && nowMicMs - lastModelAudioChunkMsRef.current < 160)
        let pbActive = echoWindowActive
        if (echoWindowActive && Number.isFinite(rawBandRms) && rawBandRms >= 0) {
            lastEchoMicPeakRmsRef.current = Math.max(lastEchoMicPeakRmsRef.current * 0.96, rawBandRms)
        }
        const useVadBargeInShield = echoWindowActive && micModeRef.current === 'vad' && !cashierTakeoverActiveRef.current

        // DSP-02: al expirar echoWindowActive (360 ms post-Kore) con inicio vocal pendiente (240..360 ms),
        // drenar onsetChunks en vez de destruirlos para preservar el 100% de las primeras sílabas ("Can I", "Quiero")
        let pendingEchoTailOnsetChunks: ArrayBuffer[] = []
        if (!useVadBargeInShield && !customerBargeInActiveRef.current && bargeInGuardRef.current.hasPendingState) {
            pendingEchoTailOnsetChunks = bargeInGuardRef.current.consumePendingOnsetAndReset()
            if (pendingEchoTailOnsetChunks.length > 0) {
                noiseGateRef.current.primeOpenFromBargeIn()
            }
        }

        if (useVadBargeInShield) {
            const lastTurnTxt =
                currentCustomerTurnTextRef.current.trim() || lastCompletedCustomerTurnTextRef.current.trim()
            const continuationGraceActive = isKoreContinuationGraceActive(
                lastTurnTxt,
                nowMicMs,
                lastCustomerSpeechTimestampMsRef.current
            )
            const currentOutputRms = playbackRef.current?.getRecentOutputRms() ?? 0
            const activePostEchoWindow = Boolean(playbackRef.current?.isEchoShieldActive(KORE_HME_POST_ECHO_TAIL_SEC))
            const currentElapsedMs = playbackRef.current?.isEchoShieldActive()
                ? playbackRef.current.getPlaybackElapsedMs()
                : 9999
            const noAecMode =
                laneAudioChannelRef.current !== 'both' ||
                cashierChannelIdRef.current === KORE_STEREO_RIGHT_CHANNEL_ID
            // DSP-01: Calibración preventiva del rebote acústico del poste HME en escala rawBandRms pre-AGC (0..550 ms)
            if (
                noAecMode &&
                activePostEchoWindow &&
                !customerBargeInActiveRef.current &&
                currentElapsedMs >= 0 &&
                currentElapsedMs <= 550 &&
                currentOutputRms >= 0.045 &&
                rawBandRms >= 0.018 &&
                rawBandRms <= KORE_HME_NO_AEC_MAX_LEARNED_ECHO_RMS &&
                (lastCustomerSpeechTimestampMsRef.current === 0 || nowMicMs - lastCustomerSpeechTimestampMsRef.current >= 900)
            ) {
                bargeInGuardRef.current.bumpLearnedEchoFloor(rawBandRms * 0.96, { noAec: true })
            }
            const bgStep = bargeInGuardRef.current.processDuringPlayback(
                data.pcm,
                rawBandRms,
                noiseGateRef.current.effectiveThresholdRms,
                {
                    continuationGraceActive,
                    outputRms: currentOutputRms,
                    playbackElapsedMs: currentElapsedMs,
                    noAec: noAecMode,
                    activePostEchoWindow,
                    companionFloorRms: noiseGateRef.current.getCompanionBargeInFloorRms({ noAec: noAecMode }),
                    playbackActive: Boolean(playbackRef.current?.isActive),
                }
            )
            customerBargeInActiveRef.current = bgStep.bargeInLatched
            if (!bgStep.suppressed && !bgStep.bargeInLatched) {
                pbActive = false
            }

            if (bgStep.suppressed) {
                // Congelar adaptación del AGC durante eco suprimido para que la voz de Kore no hunda ni infle agcGain/agcNoiseFloorRms
                voiceBandFilterRef.current.restoreAgcState(agcSnapBeforeChunk)
                // Cierra solo la ventana transitoria SIN borrar ambientFloorRms aprendido de la TV
                noiseGateRef.current.closeTransientGate()
                const decayedEcho = meterLevelRef.current * 0.8
                meterLevelRef.current = decayedEcho < 0.01 ? 0 : decayedEcho
                if (meterRef.current) meterRef.current.style.width = `${Math.round(meterLevelRef.current * 100)}%`
                const filteringNow = Number.isFinite(rawBandRms) && rawBandRms >= 0.004
                if (filteringNow !== noiseGatedRef.current) {
                    noiseGatedRef.current = filteringNow
                    setNoiseGatedNow(filteringNow)
                }
                if (!liveRef.current) return
                // Cero envío de silencios mientras Kore habla (solo transmitir si el Canal 2 de cajera trae audio activo)
                const cashierExtraOnly = cashierMonitorRef.current?.popPendingPcm() ?? null
                if (!cashierExtraOnly) return
                const wsSilent = wsRef.current
                if (!wsSilent || wsSilent.readyState !== WebSocket.OPEN || wsSilent.bufferedAmount > WS_BACKPRESSURE_BYTES) return
                sendJson({
                    realtimeInput: {
                        audio: {
                            data: bytesToBase64(new Uint8Array(cashierExtraOnly)),
                            mimeType: `audio/pcm;rate=${KORE_INPUT_SAMPLE_RATE}`,
                        },
                    },
                })
                return
            }

            if (bgStep.justTriggeredBargeIn) {
                noiseGateRef.current.primeOpenFromBargeIn()
                const rawBurst = Math.min(1, Math.sqrt(Math.min(1, Math.max(0, rawBandRms) * 5.5)))
                meterLevelRef.current = Math.max(rawBurst, meterLevelRef.current * 0.82)
                if (meterRef.current) meterRef.current.style.width = `${Math.round(meterLevelRef.current * 100)}%`
                if (noiseGatedRef.current) {
                    noiseGatedRef.current = false
                    setNoiseGatedNow(false)
                }
                if (!liveRef.current) return
                const nowBargeMs = performance.now()
                const wasLocalFastClip = localFastClipStartedAtRef.current > 0
                customerBargeInActiveRef.current = true
                if (!wasLocalFastClip) {
                    pendingLiveBargeInUntilMsRef.current = nowBargeMs + KORE_LIVE_BARGE_IN_RTT_SHIELD_MS
                }
                initialGreetingPendingRef.current = false
                lastCustomerVoiceMsRef.current = nowBargeMs
                lastCustomerSpeechTimestampMsRef.current = nowBargeMs
                lastSustainedCustomerSpeechMsRef.current = nowBargeMs
                customerSpokeSinceFastClipRef.current = true
                fastClipSuppressedTurnRef.current = false
                if (!holdSuppressedCurrentTurnRef.current && !cashierTakeoverActiveRef.current) {
                    suppressGeminiTurnAudioRef.current = false
                }
                clearAutoEnd(true)
                localFastClipStartedAtRef.current = 0
                koreModelStreamingRef.current = false
                lastModelAudioChunkMsRef.current = 0
                playbackRef.current?.clear()
                finalizeSpeech('kore')
                if (!koreTurnInterruptedRef.current) {
                    koreTurnInterruptedRef.current = true
                    bargeInCountRef.current += 1
                    setBargeInCount(bargeInCountRef.current)
                }
                koreTurnFirstAudioRecordedRef.current = false
                const wsBurst = wsRef.current
                if (!wsBurst || wsBurst.readyState !== WebSocket.OPEN || wsBurst.bufferedAmount > WS_BACKPRESSURE_BYTES) return
                for (const onsetBuf of bgStep.chunksToForward) {
                    const cashierExtra = cashierMonitorRef.current?.popPendingPcm() ?? null
                    const outboundBuf = cashierExtra ? mixPcm16Buffers(onsetBuf, cashierExtra, 2.4) : onsetBuf
                    sendJson({
                        realtimeInput: {
                            audio: {
                                data: bytesToBase64(new Uint8Array(outboundBuf)),
                                mimeType: `audio/pcm;rate=${KORE_INPUT_SAMPLE_RATE}`,
                            },
                        },
                    })
                }
                return
            }
        }

        const gate = noiseGateRef.current.process(data.pcm, rawBandRms)
        if (!gate.speechActive && (customerBargeInActiveRef.current || bargeInGuardRef.current.hasPendingState)) {
            bargeInGuardRef.current.reset()
            customerBargeInActiveRef.current = false
            customerSpokeSinceFastClipRef.current = false
        }

        const raw = Math.min(1, Math.sqrt(Math.min(1, Math.max(0, gate.effectiveRms) * 5.5)))
        const level = Math.max(raw, meterLevelRef.current * 0.82)
        meterLevelRef.current = level
        if (meterRef.current) meterRef.current.style.width = `${Math.round(level * 100)}%`

        const activelyFilteringNoise = gate.gated && Number.isFinite(rawBandRms) && rawBandRms >= 0.004
        if (activelyFilteringNoise !== noiseGatedRef.current) {
            noiseGatedRef.current = activelyFilteringNoise
            setNoiseGatedNow(activelyFilteringNoise)
        }

        if (!liveRef.current) return
        const bargeInOrPtt = !pbActive || micModeRef.current === 'ptt' || customerBargeInActiveRef.current
        const turnVadStep = turnEndVadRef.current.step({
            speechActive: gate.speechActive && bargeInOrPtt,
            speechJustEnded: gate.speechJustEnded,
            forcedTvCut: gate.forcedTvCut,
            rms: rawBandRms,
            baseGateThresholdRms: gate.effectiveThresholdRms,
        })
        if (turnVadStep.shouldForceCloseGate) {
            noiseGateRef.current.closeTransientGate()
        }
        if (gate.speechJustEnded || turnVadStep.shouldForceCloseGate) {
            lastSpeechEndMsRef.current = nowMicMs
            const finishedPeak =
                turnVadStep.completedTurnPeakRms > 0
                    ? turnVadStep.completedTurnPeakRms
                    : activeTurnVoiceRmsPeakRef.current
            if (
                (turnVadStep.completedVoicedChunks >= 3 || activeTurnVoiceSamplesRef.current >= 3) &&
                finishedPeak > 0
            ) {
                lastCompletedTurnVoiceRmsRef.current = finishedPeak
            }
        }
        if (gate.speechActive && bargeInOrPtt && !turnVadStep.shouldForceCloseGate) {
            const nowSpeechMs = performance.now()
            // Nuevo turno vocal tras pausa >= 500 ms: incrementa secuencia y reinicia acumuladores de energía del turno
            if (
                activeTurnVoiceSamplesRef.current === 0 ||
                (lastSpeechEndMsRef.current > 0 && nowSpeechMs - lastSpeechEndMsRef.current >= 500)
            ) {
                voiceTurnSeqRef.current += 1
                lastSpeechEndMsRef.current = 0
                activeTurnVoiceRmsPeakRef.current = 0
                activeTurnVoiceSamplesRef.current = 0
                recordedPrimarySpeakerForCurrentTurnRef.current = false
            }
            activeTurnVoiceSamplesRef.current += 1
            if (activeTurnVoiceSamplesRef.current >= 3) {
                lastSustainedCustomerSpeechMsRef.current = nowSpeechMs
            }
            // Pico vocal suavizado SOLO en bloques con voz activa real (rms >= effectiveThresholdRms * 1.35; CERO decaimiento * 0.95 en hangover)
            if (turnVadStep.activeTurnPeakRms > 0) {
                activeTurnVoiceRmsPeakRef.current = turnVadStep.activeTurnPeakRms
            }
            // Anti-muting race guard: si holdSuppressedCurrentTurnRef quedó pegado de un turno previo sin turnComplete
            if (
                holdSuppressedCurrentTurnRef.current &&
                !cashierTakeoverActiveRef.current &&
                voiceTurnSeqRef.current !== holdSuppressedTurnSeqRef.current &&
                activeTurnVoiceSamplesRef.current >= 3
            ) {
                freshCustomerSpeechAfterHoldSuppressRef.current = true
                if (!customerHoldRef.current.isHoldActive(nowSpeechMs)) {
                    holdSuppressedCurrentTurnRef.current = false
                    holdSuppressedAtMsRef.current = 0
                    holdSuppressedTurnSeqRef.current = -1
                    suppressGeminiTurnAudioRef.current = false
                }
            }
            initialGreetingPendingRef.current = false
            if (
                !holdSuppressedCurrentTurnRef.current &&
                !cashierTakeoverActiveRef.current &&
                (!fastClipSuppressedTurnRef.current ||
                    customerBargeInActiveRef.current ||
                    (!playbackRef.current?.isActive &&
                        !koreModelStreamingRef.current &&
                        activeTurnVoiceSamplesRef.current >= 2) ||
                    (micModeRef.current === 'ptt' && pttTalkingRef.current))
            ) {
                fastClipSuppressedTurnRef.current = false
                if (!playbackRef.current?.isActive) {
                    localFastClipStartedAtRef.current = 0
                }
                suppressGeminiTurnAudioRef.current = false
            }
            lastCustomerVoiceMsRef.current = nowSpeechMs
            lastCustomerSpeechTimestampMsRef.current = nowSpeechMs
            koreTurnFirstAudioRecordedRef.current = false
            if (
                localFastClipStartedAtRef.current > 0 &&
                performance.now() - localFastClipStartedAtRef.current > 350 &&
                ((micModeRef.current === 'ptt' && pttTalkingRef.current) || customerBargeInActiveRef.current)
            ) {
                customerSpokeSinceFastClipRef.current = true
            }
            // Si el socket sigue vivo y el cliente habla fuerte durante el colchón (>= 3 bloques sobre bargeInThreshold), cancela el cierre
            if (
                autoEndTimerRef.current !== null &&
                isKoreSocketOpenForAutoEndCancel(wsRef.current) &&
                (!pbActive || micModeRef.current === 'ptt')
            ) {
                if (micModeRef.current === 'ptt' && pttTalkingRef.current) {
                    clearAutoEnd(true)
                } else {
                    const noAecCancel =
                        laneAudioChannelRef.current !== 'both' ||
                        cashierChannelIdRef.current === KORE_STEREO_RIGHT_CHANNEL_ID
                    const cancelThr = computeKoreBargeInThresholdRms(noiseGateRef.current.effectiveThresholdRms, {
                        noAec: noAecCancel,
                    })
                    if (rawBandRms >= cancelThr) {
                        autoEndCancelConsecRef.current += 1
                        if (autoEndCancelConsecRef.current >= KORE_AUTO_END_CANCEL_CONSECUTIVE_CHUNKS) {
                            clearAutoEnd(true)
                        }
                    } else {
                        autoEndCancelConsecRef.current = 0
                    }
                }
            }
        } else if (autoEndTimerRef.current !== null) {
            autoEndCancelConsecRef.current = 0
        }

        if (turnVadStep.shouldSendAudioStreamEnd) {
            noiseGateRef.current.suppressPostSpeechSilence()
        }
        const ws = wsRef.current
        if (!ws || ws.readyState !== WebSocket.OPEN) return
        if (ws.bufferedAmount > WS_BACKPRESSURE_BYTES) return
        const baseChunksOut = turnVadStep.suppressIdleSilence && gate.gated ? [] : gate.chunksToSend
        const chunksOut =
            pendingEchoTailOnsetChunks.length > 0 ? [...pendingEchoTailOnsetChunks, ...baseChunksOut] : baseChunksOut
        if (chunksOut.length > 0) {
            for (const chunkBuf of chunksOut) {
                const cashierExtra = cashierMonitorRef.current?.popPendingPcm() ?? null
                const outboundBuf = cashierExtra ? mixPcm16Buffers(chunkBuf, cashierExtra, 2.4) : chunkBuf
                sendJson({
                    realtimeInput: {
                        audio: { data: bytesToBase64(new Uint8Array(outboundBuf)), mimeType: `audio/pcm;rate=${KORE_INPUT_SAMPLE_RATE}` },
                    },
                })
            }
        } else {
            // Drena audio del micrófono/canal R de cajera aun cuando el Noise Gate silencia al cliente (fix #257 P0 #2)
            let cashierOnly = cashierMonitorRef.current?.popPendingPcm() ?? null
            let drained = 0
            while (cashierOnly && drained < 4 && ws.bufferedAmount <= WS_BACKPRESSURE_BYTES) {
                sendJson({
                    realtimeInput: {
                        audio: { data: bytesToBase64(new Uint8Array(cashierOnly)), mimeType: `audio/pcm;rate=${KORE_INPUT_SAMPLE_RATE}` },
                    },
                })
                drained += 1
                cashierOnly = cashierMonitorRef.current?.popPendingPcm() ?? null
            }
        }
        if (turnVadStep.shouldSendAudioStreamEnd && !cashierTakeoverActiveRef.current) {
            sendJson({ realtimeInput: { audioStreamEnd: true } })
        }
    }

    // ─────────────────────────────────────────────
    // Limpieza de recursos (idempotente)
    // ─────────────────────────────────────────────
    const clearTimers = () => {
        const timers = timersRef.current
        if (timers.setup !== null) window.clearTimeout(timers.setup)
        if (timers.cap !== null) window.clearTimeout(timers.cap)
        if (timers.tick !== null) window.clearInterval(timers.tick)
        timersRef.current = { setup: null, cap: null, tick: null }
        if (goAwayDrainTimerRef.current !== null) {
            window.clearTimeout(goAwayDrainTimerRef.current)
            goAwayDrainTimerRef.current = null
        }
    }

    const abortInFlightTools = () => {
        inFlightToolAbortsRef.current.forEach(ctrl => {
            try { ctrl.abort() } catch { /* noop */ }
        })
        inFlightToolAbortsRef.current.clear()
    }

    const clearLangCueTimer = () => {
        if (langCueTimerRef.current !== null) {
            window.clearTimeout(langCueTimerRef.current)
            langCueTimerRef.current = null
        }
    }

    const teardownMedia = () => {
        liveRef.current = false
        startingSessionRef.current = false
        activeThirdLangRef.current = null
        suppressGeminiTurnAudioRef.current = false
        holdSuppressedCurrentTurnRef.current = false
        holdSuppressedAtMsRef.current = 0
        holdSuppressedTurnSeqRef.current = -1
        freshCustomerSpeechAfterHoldSuppressRef.current = false
        customerHoldRef.current.reset()
        voiceBandFilterRef.current.reset()
        turnEndVadRef.current.reset()
        toolsExecutedInCurrentTurnRef.current.clear()
        pendingMeatClarificationRef.current = false
        lastTurnHadPendingClarificationErrorRef.current = false
        emptyCartSendoffCorrectionsRef.current = 0
        pendingToolCallsCountRef.current = 0
        activeTurnVoiceRmsPeakRef.current = 0
        lastCompletedTurnVoiceRmsRef.current = 0
        activeTurnVoiceSamplesRef.current = 0
        recordedPrimarySpeakerForCurrentTurnRef.current = false
        lastEchoMicPeakRmsRef.current = 0
        voiceTurnSeqRef.current = 0
        lastSpeechEndMsRef.current = 0
        lastInputTranscriptionAtMsRef.current = 0
        wsReconnectingRef.current = false
        wsReconnectAttemptsRef.current = 0
        goAwayPendingRef.current = false
        if (wsReconnectTimerRef.current !== null) {
            window.clearTimeout(wsReconnectTimerRef.current)
            wsReconnectTimerRef.current = null
        }
        fastClipSuppressedTurnRef.current = false
        sessionEndedSealedRef.current = false
        lastRealCustomerActivityMsRef.current = 0
        lastKorePlaybackEndedMsRef.current = 0
        lastSustainedCustomerSpeechMsRef.current = 0
        idleNudgeSentRef.current = false
        sessionReqAbortRef.current?.abort()
        sessionReqAbortRef.current = null
        localFastClipStartedAtRef.current = 0
        customerSpokeSinceFastClipRef.current = false
        koreModelStreamingRef.current = false
        lastModelAudioChunkMsRef.current = 0
        lastSpokenKoreTextRef.current = ''
        lastCompletedKoreTurnTextRef.current = ''
        lastSpokenKoreAtMsRef.current = 0
        playedFastClipIdsRef.current.clear()
        sawRecentNonLatinNoiseRef.current = false
        pendingKorePrefixRef.current = ''
        bargeInGuardRef.current.resetSession()
        customerBargeInActiveRef.current = false
        pendingLiveBargeInUntilMsRef.current = 0
        confirmedOrderInCurrentTurnRef.current = false
        mutatedOrderInCurrentTurnRef.current = false
        mutatedInCurrentModelTurnRef.current = false
        verbalAddNudgeAttemptsInTurnRef.current = 0
        continuationScheduledInCurrentTurnRef.current = false
        hadPriorConfirmInSessionRef.current = false
        koreSpokenTotalForVersionRef.current = null
        lastSpokenOrConfirmedTotalCentsRef.current = null
        lastCustomerSpeechTimestampMsRef.current = 0
        autoEndCancelConsecRef.current = 0
        clearAutoEnd(true, { force: true })
        clearLangCueTimer()
        abortInFlightTools()
        clearTimers()
        const ws = wsRef.current
        wsRef.current = null
        if (ws) {
            ws.onopen = null
            ws.onmessage = null
            ws.onerror = null
            ws.onclose = null
            try {
                if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(1000, 'client_end')
            } catch { /* ya cerrado */ }
        }
        playbackRef.current?.clear()
        playbackRef.current = null
        if (workletRef.current) {
            workletRef.current.port.onmessage = null
            try { workletRef.current.disconnect() } catch { /* noop */ }
            workletRef.current = null
        }
        if (sourceNodeRef.current) {
            try { sourceNodeRef.current.disconnect() } catch { /* noop */ }
            sourceNodeRef.current = null
        }
        if (sinkRef.current) {
            try { sinkRef.current.disconnect() } catch { /* noop */ }
            sinkRef.current = null
        }
        if (outNodeRef.current) {
            try { outNodeRef.current.disconnect() } catch { /* noop */ }
            outNodeRef.current = null
        }
        if (cashierMonitorRef.current) {
            cashierMonitorRef.current.stop()
            cashierMonitorRef.current = null
        }
        if (streamRef.current) {
            streamRef.current.getTracks().forEach(track => {
                track.onended = null
                track.stop()
            })
            streamRef.current = null
        }
        const ctx = ctxRef.current
        ctxRef.current = null
        if (ctx && ctx.state !== 'closed') ctx.close().catch(() => undefined)
        meterLevelRef.current = 0
        if (meterRef.current) meterRef.current.style.width = '0%'
        pttTalkingRef.current = false
        noiseGatedRef.current = false
        noiseGateRef.current.reset()
        cashierTakeoverActiveRef.current = false
        cashierSpeakingRef.current = false
        setCashierTakeoverActive(false)
        setCashierSpeaking(false)
        setPttTalking(false)
        setNoiseGatedNow(false)
        lastInputChannelsRef.current = null
        setDetectedInputChannels(null)
        if (leftMeterBarRef.current) leftMeterBarRef.current.style.width = '0%'
        if (rightMeterBarRef.current) rightMeterBarRef.current.style.width = '0%'
        setKoreSpeaking(false)
    }

    // ─────────────────────────────────────────────
    // Guardado de la simulación
    // ─────────────────────────────────────────────
    const buildSavePayload = (): Record<string, unknown> | null => {
        const session = sessionRef.current
        const started = startedAtRef.current
        if (!session || started === null) return null
        const ended = Math.max(started, Date.now())
        const cashierMeta = cashierControllerRef.current.currentMeta
        const rawFinalOrder: KoreOrderState = cashierMeta.triggered
            ? { ...orderRef.current, cashierIntervention: cashierMeta }
            : orderRef.current
        const hasPersonalLines = rawFinalOrder.lines.length > 0
        const hasDriverOrders = (rawFinalOrder.driverPickup?.orders?.length ?? 0) > 0
        const sessionKind: KoreSessionKind =
            !hasPersonalLines && (rawFinalOrder.sessionKind === 'driver_pickup' || hasDriverOrders)
                ? 'driver_pickup'
                : 'customer_order'
        const finalOrder: KoreOrderState = {
            ...rawFinalOrder,
            sessionKind,
            driverPickup: hasDriverOrders ? rawFinalOrder.driverPickup! : null,
        }
        const hasConfirmableContent = hasPersonalLines || hasDriverOrders
        const outcome: KoreOutcome =
            finalOrder.status === 'confirmed' && hasConfirmableContent
                ? 'confirmed'
                : finalOrder.status === 'cancelled'
                    ? 'cancelled'
                    : 'abandoned'
        const stats = computeKoreLatencyStats(latencySamplesRef.current)
        return {
            storeId: sessionMetaRef.current.storeId,
            lang: sessionMetaRef.current.lang,
            lane: laneAudioChannelRef.current === 'left' ? 1 : laneAudioChannelRef.current === 'right' ? 2 : null,
            ...(session.model ? { model: session.model } : {}),
            startedAt: new Date(started).toISOString(),
            endedAt: new Date(ended).toISOString(),
            outcome,
            sessionKind,
            bargeInCount: bargeInCountRef.current,
            ...(stats.avgLatencyMs !== null ? { avgLatencyMs: stats.avgLatencyMs } : {}),
            ...(stats.p95LatencyMs !== null ? { p95LatencyMs: stats.p95LatencyMs } : {}),
            // Contrato del backend: role customer|kore|cashier|system|tool (máx 400 turnos / 2000 chars)
            transcript: transcriptRef.current
                .map(e => ({
                    role: e.role === 'system' && (e.kind === 'tool' || e.kind === 'tool_error') ? 'tool' : e.role,
                    text: e.text.trim().slice(0, 2000),
                    at: e.at,
                }))
                .filter(e => e.text.length > 0 && !(e.role === 'kore' && isMeaninglessEllipsisOrPunctuationOutput(e.text)))
                .slice(-400),
            order: finalOrder,
            ...(cashierMeta.triggered ? { cashierIntervention: cashierMeta } : {}),
            taxRatePct: session.store.taxRatePct,
        }
    }

    const saveSession = async (overridePayload?: Record<string, unknown> | null): Promise<boolean> => {
        if (savedSessionRef.current) return true
        const payload = overridePayload ?? pendingSavePayloadRef.current ?? buildSavePayload()
        if (!payload) return true
        pendingSavePayloadRef.current = payload
        try {
            const res = await fetch('/api/drive-thru/kore/sessions', {
                method: 'POST',
                headers: getAuthHeaders(),
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(12_000),
            })
            if (!res.ok) {
                const data: unknown = await res.json().catch(() => null)
                const msg = isPlainObject(data) && typeof data.error === 'string' ? data.error : `HTTP ${res.status}`
                throw new Error(msg)
            }
            savedSessionRef.current = true
            startedAtRef.current = null
            pendingSavePayloadRef.current = null
            if (!mountedRef.current) return true
            setSaveError(null)
            setSavedOk(true)
            setLearningRefreshKey(k => k + 1)
            if (postSaveLearnTimerRef.current !== null) {
                window.clearTimeout(postSaveLearnTimerRef.current)
            }
            postSaveLearnTimerRef.current = window.setTimeout(() => {
                postSaveLearnTimerRef.current = null
                if (mountedRef.current) setLearningRefreshKey(k => k + 1)
            }, KORE_POST_SAVE_LEARNING_REFRESH_MS)
            return true
        } catch (e) {
            if (mountedRef.current) {
                setSavedOk(false)
                setSaveError(tRef.current('drive_thru.kore_err_save', { message: e instanceof Error ? e.message : String(e) }))
            }
            return false
        }
    }

    const retrySaveSession = async () => {
        if (savingRetry || savedSessionRef.current || !pendingSavePayloadRef.current) return
        setSavingRetry(true)
        try {
            const ok = await saveSession(pendingSavePayloadRef.current)
            if (ok && mountedRef.current && sessionMetaRef.current.storeId > 0) {
                void loadHistory(sessionMetaRef.current.storeId)
            }
        } finally {
            if (mountedRef.current) setSavingRetry(false)
        }
    }

    // ─────────────────────────────────────────────
    // Fin de sesión (único punto de salida — try/finally anti-deadlock)
    // ─────────────────────────────────────────────
    const finishSession = async (errorMessage?: string) => {
        if (endingRef.current) return
        endingRef.current = true
        const wasLive = startedAtRef.current !== null
        let saveOk = true
        try {
            clearAutoEnd(true, { force: true })
            genRef.current += 1 // invalida flujos asíncronos de start()
            if (mountedRef.current) setPhase('ending')
            finalizeSpeech('customer')
            finalizeSpeech('cashier')
            finalizeSpeech('kore')
            if (mountedRef.current) setInterimText('')
            // Congelar el payload ANTES de teardownMedia por si el usuario cierra pestaña en medio del POST
            const snapshotPayload = wasLive ? buildSavePayload() : null
            if (snapshotPayload) pendingSavePayloadRef.current = snapshotPayload
            teardownMedia()
            if (errorMessage && mountedRef.current) setError(errorMessage)
            if (wasLive) {
                saveOk = await saveSession(snapshotPayload)
            }
            if (!mountedRef.current) return
            setPhase(errorMessage || !saveOk ? 'error' : wasLive ? 'ended' : 'idle')
            if (saveOk && sessionMetaRef.current.storeId > 0) {
                void loadHistory(sessionMetaRef.current.storeId)
            }
        } finally {
            endingRef.current = false
            startingSessionRef.current = false
            if (
                pendingAutoStartOnVehicleRef.current &&
                prevVehiclePresentRef.current === true &&
                mountedRef.current
            ) {
                pendingAutoStartOnVehicleRef.current = false
                window.setTimeout(() => {
                    if (
                        mountedRef.current &&
                        prevVehiclePresentRef.current === true &&
                        !endingRef.current &&
                        !startingSessionRef.current &&
                        (phaseRef.current === 'idle' || phaseRef.current === 'ended' || phaseRef.current === 'error')
                    ) {
                        void startSession({ autoVehicleArrival: true })
                    }
                }, 60)
            }
        }
    }

    /**
     * Espera a que termine al 100% el audio agendado de Kore (`!isActive && remainingMs === 0`) y luego
     * aplica el colchón natural (`650 ms` en `explicit_tool` o `3200 ms` en `confirmed_sendoff`) antes
     * de cerrar la sesión del auto, sin cortar jamás su voz a media frase.
     */
    const scheduleAutoEndAfterAudioDrain = (cushionMs: number, gen: number) => {
        clearAutoEnd(false, { force: true })
        const waitDrain = () => {
            autoEndTimerRef.current = null
            if (gen !== genRef.current || !liveRef.current || endingRef.current || autoEndModeRef.current === 'none') return
            const pb = playbackRef.current
            const active = Boolean(pb?.isActive)
            const rem = pb?.remainingMs ?? 0
            if (active || rem > 0) {
                const pollMs = Math.min(200, Math.max(50, rem > 0 ? Math.min(rem + 25, 200) : 60))
                autoEndTimerRef.current = window.setTimeout(waitDrain, pollMs)
                return
            }
            autoEndTimerRef.current = window.setTimeout(() => {
                autoEndTimerRef.current = null
                if (gen !== genRef.current || !liveRef.current || endingRef.current || autoEndModeRef.current === 'none') return
                const pbAfter = playbackRef.current
                if (pbAfter?.isActive || (pbAfter?.remainingMs ?? 0) > 0) {
                    waitDrain()
                    return
                }
                autoEndModeRef.current = 'none'
                const autoEndKey =
                    orderRef.current.status === 'cancelled'
                        ? 'drive_thru.kore_auto_ended_cancelled'
                        : orderRef.current.status === 'confirmed'
                            ? 'drive_thru.kore_auto_ended_notice'
                            : 'drive_thru.kore_auto_ended_generic'
                const autoEndText = tRef.current(autoEndKey)
                setNotice(autoEndText)
                pushSystem(autoEndText)
                void finishSession()
            }, cushionMs)
        }
        waitDrain()
    }

    // ─────────────────────────────────────────────
    // Mensajes del servidor
    // ─────────────────────────────────────────────
    const onSetupComplete = () => {
        const timers = timersRef.current
        if (timers.setup !== null) {
            window.clearTimeout(timers.setup)
            timers.setup = null
        }
        if (wsReconnectingRef.current && liveRef.current) {
            wsReconnectingRef.current = false
            goAwayPendingRef.current = false
            if (goAwayDrainTimerRef.current !== null) {
                window.clearTimeout(goAwayDrainTimerRef.current)
                goAwayDrainTimerRef.current = null
            }
            koreModelStreamingRef.current = false
            lastModelAudioChunkMsRef.current = 0
            fastClipSuppressedTurnRef.current = false
            localFastClipStartedAtRef.current = 0
            pendingKorePrefixRef.current = ''
            currentKoreTurnTextRef.current = ''
            continuationScheduledInCurrentTurnRef.current = false
            mutatedInCurrentModelTurnRef.current = false
            toolsExecutedInCurrentTurnRef.current.clear()
            turnEndVadRef.current.reset()
            suppressGeminiTurnAudioRef.current =
                cashierTakeoverActiveRef.current || holdSuppressedCurrentTurnRef.current
            const ctxCue = buildKoreReconnectContextSummary(
                orderRef.current,
                transcriptRef.current,
                sessionMetaRef.current.lang
            )
            sendJson(buildSilentContextClientContent(ctxCue, false))
            if (activeThirdLangRef.current !== null) {
                sendJson(buildSilentContextClientContent(buildKoreThirdLangLockCue(activeThirdLangRef.current), false))
            }
            if (cashierTakeoverActiveRef.current) {
                sendJson(
                    buildSilentContextClientContent(
                        KORE_HUMAN_TAKEOVER_OBSERVER_CUE[sessionMetaRef.current.lang],
                        false
                    )
                )
            }
            setNotice(null)
            return
        }
        if (liveRef.current) return
        startingSessionRef.current = false
        liveRef.current = true
        initialGreetingPendingRef.current = true
        lastCustomerVoiceMsRef.current = null
        koreTurnFirstAudioRecordedRef.current = false
        koreTurnInterruptedRef.current = false
        currentKoreTurnTextRef.current = ''
        const nowStartMs = Date.now()
        startedAtRef.current = nowStartMs
        lastRealCustomerActivityMsRef.current = performance.now()
        lastKorePlaybackEndedMsRef.current = 0
        lastSustainedCustomerSpeechMsRef.current = 0
        idleNudgeSentRef.current = false
        setElapsedSec(0)
        setPhase('live')
        timers.tick = window.setInterval(() => {
            const started = startedAtRef.current
            if (started !== null) setElapsedSec(Math.floor((Date.now() - started) / 1000))
            // Vigilancia de inactividad real del cliente (re-saludo 15s post-saludo / nudge 40s sin pisar voz activa, cierre limpio a 85s / 55s confirmada)
            if (
                !liveRef.current ||
                endingRef.current ||
                cashierTakeoverActiveRef.current ||
                autoEndModeRef.current !== 'none' ||
                playbackRef.current?.isActive ||
                koreModelStreamingRef.current
            ) {
                return
            }
            const nowPerf = performance.now()
            if (customerHoldRef.current.isHoldActive(nowPerf)) return
            const idleMs = nowPerf - lastRealCustomerActivityMsRef.current
            const speakingRightNow =
                lastSustainedCustomerSpeechMsRef.current > 0 &&
                nowPerf - lastSustainedCustomerSpeechMsRef.current < 2_000
            const autoCloseLimitMs =
                orderRef.current.status === 'confirmed' ? KORE_IDLE_AUTO_END_CONFIRMED_MS : KORE_IDLE_AUTO_END_MS
            if (idleMs >= autoCloseLimitMs && !speakingRightNow) {
                const idleNotice = tRef.current('drive_thru.kore_auto_ended_idle', {
                    seconds: Math.round(idleMs / 1000),
                })
                setNotice(idleNotice)
                pushSystem(idleNotice, 'warning')
                void finishSession()
            } else {
                const customerNeverSpokeYet =
                    orderRef.current.lines.length === 0 &&
                    !orderRef.current.driverPickup?.orders.length &&
                    lastCompletedCustomerTurnTextRef.current.trim().length === 0 &&
                    currentCustomerTurnTextRef.current.trim().length === 0
                const nudgeEval = shouldTriggerKoreInactivityNudge({
                    nowMs: nowPerf,
                    lastRealCustomerActivityMs: lastRealCustomerActivityMsRef.current,
                    lastKorePlaybackEndedMs: lastKorePlaybackEndedMsRef.current,
                    lastSustainedCustomerSpeechMs: lastSustainedCustomerSpeechMsRef.current,
                    customerNeverSpokeYet,
                    idleNudgeAlreadySent: idleNudgeSentRef.current,
                })
                if (nudgeEval.shouldSend) {
                    idleNudgeSentRef.current = true
                    if (!cashierTakeoverActiveRef.current) {
                        holdSuppressedCurrentTurnRef.current = false
                        holdSuppressedAtMsRef.current = 0
                        holdSuppressedTurnSeqRef.current = -1
                        freshCustomerSpeechAfterHoldSuppressRef.current = false
                        suppressGeminiTurnAudioRef.current = false
                    }
                    const nudgeCue = buildKoreInactivityNudgeCue(
                        sessionMetaRef.current.lang,
                        activeThirdLangRef.current,
                        { customerNeverSpokeYet }
                    )
                    sendJson(buildSilentContextClientContent(nudgeCue, true))
                }
            }
        }, 1000)
        timers.cap = window.setTimeout(() => {
            setNotice(tRef.current('drive_thru.kore_warn_cap', { minutes: Math.round(KORE_SESSION_CAP_SEC / 60) }))
            void finishSession()
        }, KORE_SESSION_CAP_SEC * 1000)
        pushSystem(tRef.current('drive_thru.kore_car_arrived'))
        const activeLang = sessionMetaRef.current.lang
        // Si la cajera ya tenía abierta la línea A1 o hablando por VAD al llegar el auto, Kore entra en silencio desde el segundo 0
        if (headsetSignalMonitorRef.current?.isHeadsetTalkActive) {
            initialGreetingPendingRef.current = false
            handlePhysicalCashierVoiceChange(true, 'headset_signal')
            return
        }
        if (cashierMonitorRef.current?.isSpeaking || cashierTakeoverActiveRef.current) {
            initialGreetingPendingRef.current = false
            handlePhysicalCashierVoiceChange(true, 'cashier_mic_vad')
            return
        }
        const allowPreRecordedClips = shouldUseKorePreRecordedFastClips(activeSessionVoiceRef.current)
        const greetClip = allowPreRecordedClips
            ? decodeKoreFastClipVariant(sessionRef.current?.initialGreetingClips?.[activeLang])
            : null
        if (greetClip) {
            initialGreetingPendingRef.current = false
            const nowGreetMs = performance.now()
            localFastClipStartedAtRef.current = nowGreetMs
            customerSpokeSinceFastClipRef.current = false
            lastSpokenKoreTextRef.current = greetClip.text
            lastCompletedKoreTurnTextRef.current = greetClip.text
            lastSpokenKoreAtMsRef.current = nowGreetMs
            playbackRef.current?.enqueue(greetClip.samples, greetClip.sampleRate, { localCompleteClip: true })
            appendSpeech('kore', greetClip.text)
            finalizeSpeech('kore')
            sendJson({
                clientContent: {
                    turns: [
                        { role: 'user', parts: [{ text: KORE_SEEDED_GREETING_CUE[activeLang] }] },
                        { role: 'model', parts: [{ text: greetClip.text }] },
                    ],
                    turnComplete: false,
                },
            })
        } else {
            sendJson(buildSilentContextClientContent(ARRIVAL_CUE[activeLang], true))
        }
    }

    /**
     * Envía en silencio (`turnComplete: false`) una directiva `[SYSTEM LANGUAGE SWITCH/LOCK -> ...]` únicamente
     * cuando Kore NO está reproduciendo audio (`!playbackRef.current?.isActive && remainingMs === 0`), sin provocar
     * un turno hablado adicional de Gemini Live.
     */
    const scheduleSilentCueTextWhenIdle = (cueText: string, expectedLangKey: string, gen: number) => {
        clearLangCueTimer()
        const waitIdle = () => {
            langCueTimerRef.current = null
            if (gen !== genRef.current || !liveRef.current || endingRef.current || autoEndModeRef.current !== 'none') return
            if (cashierTakeoverActiveRef.current) return
            const activeKey = activeThirdLangRef.current?.code ?? sessionMetaRef.current.lang
            if (activeKey !== expectedLangKey) return
            const pb = playbackRef.current
            if (pb?.isActive || (pb?.remainingMs ?? 0) > 0 || koreModelStreamingRef.current) {
                langCueTimerRef.current = window.setTimeout(waitIdle, 90)
                return
            }
            sendJson(buildSilentContextClientContent(cueText, false))
        }
        waitIdle()
    }

    const scheduleSilentLangCueWhenIdle = (targetLang: KoreLang, gen: number) => {
        scheduleSilentCueTextWhenIdle(KORE_SYSTEM_LANG_SWITCH_CUE[targetLang], targetLang, gen)
    }

    const applyLiveLanguageSwitch = (nextLang: KoreLang, opts?: { sendCueWhenIdle?: boolean; gen?: number }) => {
        const changed = sessionMetaRef.current.lang !== nextLang
        sessionMetaRef.current = { ...sessionMetaRef.current, lang: nextLang }
        setLang(nextLang)
        setSessionStore(prev => {
            if (!prev) return null
            const nextCustomerName =
                nextLang === 'en'
                    ? (prev.customerNameEn || formatCustomerStoreName(prev.id, 'en', { style: 'display' }))
                    : (prev.customerNameEs || formatCustomerStoreName(prev.id, 'es', { style: 'display' }))
            return { ...prev, customerName: nextCustomerName }
        })
        if (changed && liveRef.current) {
            pushSystem(tRef.current(nextLang === 'en' ? 'drive_thru.kore_lang_switched_en' : 'drive_thru.kore_lang_switched_es'))
        }
        if (opts?.sendCueWhenIdle && liveRef.current) {
            scheduleSilentLangCueWhenIdle(nextLang, opts.gen ?? genRef.current)
        }
    }

    const applyLiveLanguageResolution = (
        resolved: KoreLiveLanguageResolution,
        gen: number,
        opts?: { allowAutoLock?: boolean }
    ) => {
        const prevThirdCode = activeThirdLangRef.current?.code ?? null
        const nextThirdCode = resolved.thirdLang?.code ?? null
        activeThirdLangRef.current = resolved.thirdLang
        if (resolved.explicitlyLocked) {
            customerLangLockedRef.current = true
            customerLangExplicitLockRef.current = true
        } else if (resolved.langLocked && (opts?.allowAutoLock !== false || resolved.baseLang !== sessionMetaRef.current.lang || resolved.thirdLang !== null)) {
            customerLangLockedRef.current = true
        }
        if (resolved.baseLang !== sessionMetaRef.current.lang) {
            applyLiveLanguageSwitch(resolved.baseLang, { gen })
        }
        if (nextThirdCode !== prevThirdCode && resolved.thirdLang && liveRef.current) {
            const langLabel = language === 'en' ? resolved.thirdLang.nameEn : resolved.thirdLang.nameEs
            pushSystem(tRef.current('drive_thru.kore_mirror_lang_active', { name: langLabel, code: resolved.thirdLang.code }))
        }
        if (nextThirdCode !== null || resolved.baseLang !== 'es' || resolved.switchCue !== null) {
            sawRecentNonLatinNoiseRef.current = false
        }
        if (resolved.switchCue && liveRef.current) {
            scheduleSilentCueTextWhenIdle(resolved.switchCue, nextThirdCode ?? resolved.baseLang, gen)
        }
    }

    const handleManualLanguageSelect = (code: KoreLang) => {
        langTouchedRef.current = true
        preferredStartLangRef.current = code
        customerLangLockedRef.current = true
        customerLangExplicitLockRef.current = true
        activeThirdLangRef.current = null
        sawRecentNonLatinNoiseRef.current = false
        sessionMetaRef.current = { ...sessionMetaRef.current, lang: code }
        if (liveRef.current) {
            currentCustomerTurnTextRef.current = ''
            applyLiveLanguageSwitch(code, { sendCueWhenIdle: true, gen: genRef.current })
        } else {
            setLang(code)
        }
    }

    const handleServerContent = (sc: Record<string, unknown>, gen: number) => {
        const localFastClipPlayingUninterrupted =
            localFastClipStartedAtRef.current > 0 &&
            !customerSpokeSinceFastClipRef.current &&
            Boolean(playbackRef.current?.isActive)
        if (sc.interrupted === true) {
            pendingLiveBargeInUntilMsRef.current = 0
            const koreWasAudiblySpeaking = Boolean(playbackRef.current?.isActive) || koreModelStreamingRef.current
            const localClipActive = localFastClipStartedAtRef.current > 0 && Boolean(playbackRef.current?.isActive)
            const vadProtectedPlayback =
                micModeRef.current === 'vad' &&
                Boolean(playbackRef.current?.isActive) &&
                !cashierTakeoverActiveRef.current &&
                !customerBargeInActiveRef.current
            const shouldClearPlayback = (!localClipActive || customerSpokeSinceFastClipRef.current) && !vadProtectedPlayback
            if (shouldClearPlayback) {
                const countAsCustomerBargeIn = shouldCountKoreServerBargeIn({
                    koreWasAudiblySpeaking,
                    cashierTakeoverActive: cashierTakeoverActiveRef.current,
                    micMode: micModeRef.current,
                    pttTalking: pttTalkingRef.current,
                    customerBargeInActive: customerBargeInActiveRef.current,
                    customerSpokeSinceFastClip: customerSpokeSinceFastClipRef.current,
                    alreadyCountedThisTurn: koreTurnInterruptedRef.current,
                })
                fastClipSuppressedTurnRef.current = false
                suppressGeminiTurnAudioRef.current = cashierTakeoverActiveRef.current || holdSuppressedCurrentTurnRef.current
                clearLangCueTimer()
                currentKoreTurnTextRef.current = ''
                pendingKorePrefixRef.current = ''
                koreTurnFirstAudioRecordedRef.current = false
                if (koreWasAudiblySpeaking) {
                    clearAutoEnd(true)
                }
                localFastClipStartedAtRef.current = 0
                customerSpokeSinceFastClipRef.current = false
                koreModelStreamingRef.current = false
                lastModelAudioChunkMsRef.current = 0
                playbackRef.current?.clear()
                finalizeSpeech('kore')
                if (countAsCustomerBargeIn) {
                    koreTurnInterruptedRef.current = true
                    bargeInCountRef.current += 1
                    setBargeInCount(bargeInCountRef.current)
                }
            }
        }
        const liveBargeInRttShieldActive =
            pendingLiveBargeInUntilMsRef.current > 0 && performance.now() < pendingLiveBargeInUntilMsRef.current
        if (!liveBargeInRttShieldActive && pendingLiveBargeInUntilMsRef.current > 0) {
            pendingLiveBargeInUntilMsRef.current = 0
        }
        const modelTurn = isPlainObject(sc.modelTurn) ? sc.modelTurn : null
        if (
            !cashierTakeoverActiveRef.current &&
            !suppressGeminiTurnAudioRef.current &&
            !localFastClipPlayingUninterrupted &&
            !liveBargeInRttShieldActive &&
            modelTurn &&
            Array.isArray(modelTurn.parts)
        ) {
            // Procesar TODAS las parts de cada mensaje
            for (const part of modelTurn.parts) {
                if (!isPlainObject(part) || !isPlainObject(part.inlineData)) continue
                const inline = part.inlineData
                const mime = typeof inline.mimeType === 'string' ? inline.mimeType : ''
                if (typeof inline.data !== 'string' || (mime && !mime.toLowerCase().startsWith('audio/pcm'))) continue
                const samples = decodePcm16ToFloat32(base64ToBytes(inline.data))
                if (samples.length > 0) {
                    koreModelStreamingRef.current = true
                    lastModelAudioChunkMsRef.current = performance.now()
                }
                if (samples.length > 0 && !koreTurnFirstAudioRecordedRef.current) {
                    koreTurnFirstAudioRecordedRef.current = true
                    koreTurnInterruptedRef.current = false
                    if (!initialGreetingPendingRef.current && lastCustomerVoiceMsRef.current !== null) {
                        const deltaMs = Math.round(performance.now() - lastCustomerVoiceMsRef.current)
                        lastCustomerVoiceMsRef.current = null
                        if (deltaMs >= 30 && deltaMs <= 15000) {
                            latencySamplesRef.current = [...latencySamplesRef.current, deltaMs]
                            setLatencyStats(computeKoreLatencyStats(latencySamplesRef.current))
                        }
                    }
                }
                playbackRef.current?.enqueue(samples, parsePcmRate(mime))
            }
        }
        if (isPlainObject(sc.inputTranscription) && typeof sc.inputTranscription.text === 'string') {
            const nowInMs = performance.now()
            const activeThirdCode = activeThirdLangRef.current?.code ?? null
            const rawDelta = sc.inputTranscription.text
            const candidateTurn = (currentCustomerTurnTextRef.current + rawDelta).trim()
            const koreActivelySpeaking =
                Boolean(playbackRef.current?.isActive) || koreModelStreamingRef.current
            const koreRecentlySpoke =
                Boolean(playbackRef.current?.isEchoShieldActive()) ||
                koreActivelySpeaking ||
                (lastSpokenKoreAtMsRef.current > 0 && nowInMs - lastSpokenKoreAtMsRef.current <= 3500)
            const isSelfEchoTurn =
                !cashierTakeoverActiveRef.current &&
                candidateTurn.length > 0 &&
                isKoreSelfEchoOrStaleHallucination({
                    customerText: candidateTurn,
                    currentKoreText: currentKoreTurnTextRef.current,
                    lastSpokenKoreText: lastSpokenKoreTextRef.current,
                    koreRecentlySpoke,
                    lastSpokenKoreAtMs: lastSpokenKoreAtMsRef.current,
                    nowMs: nowInMs,
                })
            if (isSelfEchoTurn) {
                if (koreRecentlySpoke) {
                    const noAecEcho =
                        laneAudioChannelRef.current !== 'both' ||
                        cashierChannelIdRef.current === KORE_STEREO_RIGHT_CHANNEL_ID
                    bargeInGuardRef.current.bumpLearnedEchoFloor(
                        Math.max(recentRawMicRmsRef.current, lastEchoMicPeakRmsRef.current),
                        { noAec: noAecEcho }
                    )
                }
                if (!koreActivelySpeaking) {
                    // Alucinación tardía de ASR en silencio (ej. "¿Está correcta su orden?" a +76s): suprimir respuesta y limpiar sin escribir turno 'customer'
                    suppressGeminiTurnAudioRef.current = true
                    holdSuppressedCurrentTurnRef.current = true
                    holdSuppressedAtMsRef.current = nowInMs
                    holdSuppressedTurnSeqRef.current = voiceTurnSeqRef.current
                    freshCustomerSpeechAfterHoldSuppressRef.current = false
                    currentCustomerTurnTextRef.current = ''
                    customerTurnFreshRef.current = true
                    sendJson({ realtimeInput: { audioStreamEnd: true } })
                } else {
                    // Eco mientras Kore aún habla: NO amputar su voz en vivo; solo descartar eco de transcripción
                    currentCustomerTurnTextRef.current = ''
                    customerTurnFreshRef.current = true
                }
                setInterimText('')
            } else {
                // Si cambió el turno vocal tras supresión previa o pasaron >= 1.4 s sin turnComplete (ej. Regla #16), iniciar turno limpio
                const crossedSuppressedTurnBoundary =
                    holdSuppressedTurnSeqRef.current >= 0 &&
                    voiceTurnSeqRef.current !== holdSuppressedTurnSeqRef.current
                if (
                    rawDelta.trim() &&
                    currentCustomerTurnTextRef.current.trim().length > 0 &&
                    (crossedSuppressedTurnBoundary ||
                        (lastInputTranscriptionAtMsRef.current > 0 &&
                            nowInMs - lastInputTranscriptionAtMsRef.current >= 1400))
                ) {
                    currentCustomerTurnTextRef.current = ''
                    customerTurnFreshRef.current = true
                    recordedPrimarySpeakerForCurrentTurnRef.current = false
                }
                if (rawDelta.trim()) {
                    lastInputTranscriptionAtMsRef.current = nowInMs
                }
                if (customerTurnFreshRef.current && rawDelta.trim()) {
                    lastCompletedCustomerTurnTextRef.current = ''
                    customerTurnFreshRef.current = false
                    toolsExecutedInCurrentTurnRef.current.clear()
                    lastTurnHadPendingClarificationErrorRef.current = false
                    if (!koreModelStreamingRef.current && pendingToolCallsCountRef.current === 0) {
                        verbalAddNudgeAttemptsInTurnRef.current = 0
                        continuationScheduledInCurrentTurnRef.current = false
                    }
                }
                currentCustomerTurnTextRef.current += rawDelta
                const trimmedTurn = currentCustomerTurnTextRef.current.trim()
                const turnVoiceRmsNow =
                    activeTurnVoiceRmsPeakRef.current > 0
                        ? activeTurnVoiceRmsPeakRef.current
                        : lastCompletedTurnVoiceRmsRef.current
                const holdEval = !cashierTakeoverActiveRef.current
                    ? customerHoldRef.current.evaluateTurnText(
                          trimmedTurn,
                          nowInMs,
                          KORE_CUSTOMER_HOLD_STANDBY_MS,
                          activeThirdCode,
                          {
                              currentTurnVoiceRms: turnVoiceRmsNow,
                              primarySpeakerPeakRms: noiseGateRef.current.primarySpeakerRmsValue,
                          }
                      )
                    : null
                const isCompanionTurn = Boolean(holdEval?.companionConsultation)
                if (holdEval?.suppressGeminiTurn) {
                    suppressGeminiTurnAudioRef.current = true
                    holdSuppressedCurrentTurnRef.current = true
                    holdSuppressedAtMsRef.current = nowInMs
                    holdSuppressedTurnSeqRef.current = voiceTurnSeqRef.current
                    freshCustomerSpeechAfterHoldSuppressRef.current = false
                    // Guarda el texto suprimido para bloquear toolCalls en vuelo de ESTE turno;
                    // el buffer activo se limpia automáticamente al iniciar el siguiente turno vocal o tras pausa >= 1.4 s
                    if (trimmedTurn) {
                        lastCompletedCustomerTurnTextRef.current = trimmedTurn
                    }
                    if (playbackRef.current?.isActive && localFastClipStartedAtRef.current === 0) {
                        koreModelStreamingRef.current = false
                        lastModelAudioChunkMsRef.current = 0
                        playbackRef.current.clear()
                        currentKoreTurnTextRef.current = ''
                    }
                } else if (holdSuppressedCurrentTurnRef.current) {
                    holdSuppressedCurrentTurnRef.current = false
                    holdSuppressedAtMsRef.current = 0
                    holdSuppressedTurnSeqRef.current = -1
                    freshCustomerSpeechAfterHoldSuppressRef.current = false
                    suppressGeminiTurnAudioRef.current =
                        cashierTakeoverActiveRef.current || fastClipSuppressedTurnRef.current
                }
                if (holdEval?.shouldLockNoiseFloor) {
                    noiseGateRef.current.lockBackgroundMediaFloor(recentRawMicRmsRef.current)
                }
                const chunkNonLatinNoise =
                    trimmedTurn.length > 0 &&
                    (Boolean(holdEval?.nonLatinNoise) ||
                        isNonLatinNoiseTranscript(trimmedTurn, activeThirdCode) ||
                        (activeThirdCode === null &&
                            ANY_NON_LATIN_SCRIPT_CHAR_RE.test(trimmedTurn) &&
                            !detectKoreThirdLanguage(trimmedTurn)))
                if (!cashierTakeoverActiveRef.current && chunkNonLatinNoise && activeThirdCode === null) {
                    sawRecentNonLatinNoiseRef.current = true
                    scheduleSilentLangCueWhenIdle(sessionMetaRef.current.lang, gen)
                }
                const isPureTvTurn =
                    trimmedTurn.length > 0 &&
                    (Boolean(holdEval?.nonLatinNoise) ||
                        (Boolean(holdEval?.suppressGeminiTurn) && !isCompanionTurn) ||
                        isNonLatinNoiseTranscript(trimmedTurn, activeThirdCode) ||
                        (!isCompanionTurn &&
                            !EXTRA_ORDER_DOMAIN_GUARD_RE.test(trimmedTurn) &&
                            isLikelyBackgroundMediaSpeech(trimmedTurn, activeThirdCode)))
                if (trimmedTurn && !isPureTvTurn && !isCompanionTurn) {
                    lastCompletedCustomerTurnTextRef.current = trimmedTurn
                    if (!cashierTakeoverActiveRef.current && !recordedPrimarySpeakerForCurrentTurnRef.current) {
                        const calibrationRms = turnVoiceRmsNow > 0 ? turnVoiceRmsNow : recentRawMicRmsRef.current
                        if (calibrationRms >= 0.025) {
                            noiseGateRef.current.recordPrimarySpeakerSpeech(calibrationRms)
                            recordedPrimarySpeakerForCurrentTurnRef.current = true
                        }
                    }
                }
                if (rawDelta.trim()) {
                    initialGreetingPendingRef.current = false
                    if (isCompanionTurn) {
                        // La familia está activa consultando en el poste: mantener vivo el reloj de inactividad y evitar auto-cierre sendoff
                        lastRealCustomerActivityMsRef.current = nowInMs
                        idleNudgeSentRef.current = false
                        if (
                            autoEndModeRef.current === 'confirmed_sendoff' &&
                            isKoreSocketOpenForAutoEndCancel(wsRef.current)
                        ) {
                            clearAutoEnd(true)
                        }
                    } else if (!isPureTvTurn) {
                        lastCustomerSpeechTimestampMsRef.current = nowInMs
                        lastRealCustomerActivityMsRef.current = nowInMs
                        idleNudgeSentRef.current = false
                        confirmedOrderInCurrentTurnRef.current = false
                        mutatedOrderInCurrentTurnRef.current = false
                        if (autoEndModeRef.current !== 'none' && isKoreSocketOpenForAutoEndCancel(wsRef.current)) {
                            clearAutoEnd(true)
                        }
                    }
                    if (
                        !isPureTvTurn &&
                        !isCompanionTurn &&
                        ((localFastClipStartedAtRef.current > 0 &&
                            nowInMs - localFastClipStartedAtRef.current > 280 &&
                            (micModeRef.current === 'ptt' ||
                                customerBargeInActiveRef.current ||
                                !playbackRef.current?.isActive)) ||
                            (fastClipSuppressedTurnRef.current &&
                                !playbackRef.current?.isActive &&
                                !koreModelStreamingRef.current))
                    ) {
                        customerSpokeSinceFastClipRef.current = true
                        fastClipSuppressedTurnRef.current = false
                        suppressGeminiTurnAudioRef.current =
                            cashierTakeoverActiveRef.current || holdSuppressedCurrentTurnRef.current
                        if (playbackRef.current?.isActive) {
                            playbackRef.current.clear()
                        }
                        localFastClipStartedAtRef.current = 0
                    }
                }
                if (
                    !cashierTakeoverActiveRef.current &&
                    shouldTriggerTranscriptTvCut(
                        trimmedTurn,
                        nowInMs,
                        lastTranscriptTvCutMsRef.current,
                        KORE_TRANSCRIPT_TV_CUT_COOLDOWN_MS,
                        activeThirdCode
                    )
                ) {
                    lastTranscriptTvCutMsRef.current = nowInMs
                    noiseGateRef.current.lockBackgroundMediaFloor(recentRawMicRmsRef.current)
                    sendJson({ realtimeInput: { audioStreamEnd: true } })
                }
                const openCustIdx = openEntryRef.current.customer
                    ? transcriptRef.current.findIndex(e => e.id === openEntryRef.current.customer)
                    : -1
                const koreRecentlySpokeForTakeover =
                    Boolean(playbackRef.current?.isEchoShieldActive()) ||
                    Boolean(playbackRef.current?.isActive) ||
                    (lastSpokenKoreAtMsRef.current > 0 && nowInMs - lastSpokenKoreAtMsRef.current <= 2800)
                const inspected = !isPureTvTurn && !isCompanionTurn
                    ? cashierControllerRef.current.inspectInputText(
                          trimmedTurn,
                          nowInMs,
                          openCustIdx >= 0 ? openCustIdx + 1 : transcriptRef.current.length,
                          openCustIdx >= 0,
                          undefined,
                          { koreRecentlySpoke: koreRecentlySpokeForTakeover }
                      )
                    : {
                          triggeredVerbalCue: false,
                          newlyActivated: false,
                          sendObserverCue: false,
                          promoteOpenCustomerBubble: false,
                          role: cashierTakeoverActiveRef.current && cashierControllerRef.current.isCashierSpeaking ? ('cashier' as const) : ('customer' as const),
                          meta: cashierControllerRef.current.currentMeta,
                      }
                if (inspected.newlyActivated) {
                    applyImmediateCashierTakeoverEffects(inspected.meta, inspected.sendObserverCue)
                }
                if (inspected.promoteOpenCustomerBubble) {
                    promoteOpenCustomerBubbleToCashier()
                }
                if (!cashierTakeoverActiveRef.current && !isPureTvTurn && !isCompanionTurn) {
                    const resolvedLang = resolveKoreLiveLanguageState(
                        currentCustomerTurnTextRef.current,
                        sessionMetaRef.current.lang,
                        activeThirdLangRef.current,
                        {
                            hadRecentNonLatinNoise: sawRecentNonLatinNoiseRef.current,
                            langLocked: customerLangLockedRef.current,
                            explicitlyLocked: customerLangExplicitLockRef.current,
                        }
                    )
                    applyLiveLanguageResolution(resolvedLang, gen, { allowAutoLock: true })
                }
                if (inspected.role === 'cashier') {
                    finalizeSpeech('customer')
                    appendSpeech('cashier', rawDelta)
                } else {
                    finalizeSpeech('cashier')
                    appendSpeech('customer', rawDelta)
                }
                setInterimText('')
            }
        }
        if (isPlainObject(sc.interimInputTranscription) && typeof sc.interimInputTranscription.text === 'string') {
            const nowInterimMs = performance.now()
            const previewThirdCode = activeThirdLangRef.current?.code ?? null
            const rawInterim = sc.interimInputTranscription.text
            const crossedInterimTurnBoundary =
                (holdSuppressedTurnSeqRef.current >= 0 &&
                    voiceTurnSeqRef.current !== holdSuppressedTurnSeqRef.current) ||
                (lastInputTranscriptionAtMsRef.current > 0 &&
                    nowInterimMs - lastInputTranscriptionAtMsRef.current >= 1400)
            const previewBase = crossedInterimTurnBoundary ? '' : currentCustomerTurnTextRef.current
            const combinedPreview = joinKoreTranscriptDelta(previewBase, rawInterim).trim()
            const koreRecentlySpokeInterim =
                Boolean(playbackRef.current?.isEchoShieldActive()) ||
                Boolean(playbackRef.current?.isActive) ||
                koreModelStreamingRef.current ||
                (lastSpokenKoreAtMsRef.current > 0 && nowInterimMs - lastSpokenKoreAtMsRef.current <= 3500)
            const isSelfEchoPreview =
                !cashierTakeoverActiveRef.current &&
                combinedPreview.length > 0 &&
                isKoreSelfEchoOrStaleHallucination({
                    customerText: combinedPreview,
                    currentKoreText: currentKoreTurnTextRef.current,
                    lastSpokenKoreText: lastSpokenKoreTextRef.current,
                    koreRecentlySpoke: koreRecentlySpokeInterim,
                    lastSpokenKoreAtMs: lastSpokenKoreAtMsRef.current,
                    nowMs: nowInterimMs,
                })
            if (!isSelfEchoPreview) {
                const previewVoiceRmsNow =
                    activeTurnVoiceRmsPeakRef.current > 0
                        ? activeTurnVoiceRmsPeakRef.current
                        : lastCompletedTurnVoiceRmsRef.current
                const previewEval = !cashierTakeoverActiveRef.current
                    ? customerHoldRef.current.peekTurnText(
                          combinedPreview,
                          nowInterimMs,
                          KORE_CUSTOMER_HOLD_STANDBY_MS,
                          previewThirdCode,
                          {
                              currentTurnVoiceRms: previewVoiceRmsNow,
                              primarySpeakerPeakRms: noiseGateRef.current.primarySpeakerRmsValue,
                          }
                      )
                    : null
                const previewNonLatin = Boolean(previewEval?.nonLatinNoise)
                const previewCompanionConsultation = Boolean(previewEval?.companionConsultation)
                const previewSuppressed = Boolean(previewEval?.suppressGeminiTurn)
                if (previewSuppressed) {
                    suppressGeminiTurnAudioRef.current = true
                    holdSuppressedCurrentTurnRef.current = true
                    holdSuppressedAtMsRef.current = nowInterimMs
                    holdSuppressedTurnSeqRef.current = voiceTurnSeqRef.current
                    freshCustomerSpeechAfterHoldSuppressRef.current = false
                    if (previewEval?.shouldLockNoiseFloor) {
                        noiseGateRef.current.lockBackgroundMediaFloor(recentRawMicRmsRef.current)
                    }
                } else if (
                    holdSuppressedCurrentTurnRef.current &&
                    !fastClipSuppressedTurnRef.current &&
                    combinedPreview.length > 0 &&
                    previewEval &&
                    (!previewEval.holdActive || previewEval.resumedFromHold)
                ) {
                    customerHoldRef.current.evaluateTurnText(
                        combinedPreview,
                        nowInterimMs,
                        KORE_CUSTOMER_HOLD_STANDBY_MS,
                        previewThirdCode,
                        {
                            currentTurnVoiceRms: previewVoiceRmsNow,
                            primarySpeakerPeakRms: noiseGateRef.current.primarySpeakerRmsValue,
                        }
                    )
                    holdSuppressedCurrentTurnRef.current = false
                    holdSuppressedAtMsRef.current = 0
                    holdSuppressedTurnSeqRef.current = -1
                    freshCustomerSpeechAfterHoldSuppressRef.current = false
                    suppressGeminiTurnAudioRef.current =
                        cashierTakeoverActiveRef.current || fastClipSuppressedTurnRef.current
                }
                const isPureTvPreview =
                    combinedPreview.length > 0 &&
                    (previewNonLatin ||
                        (previewSuppressed && !previewCompanionConsultation) ||
                        (!previewCompanionConsultation &&
                            !EXTRA_ORDER_DOMAIN_GUARD_RE.test(combinedPreview) &&
                            isLikelyBackgroundMediaSpeech(combinedPreview, previewThirdCode)))
                if (combinedPreview && !isPureTvPreview && !previewCompanionConsultation) {
                    lastCompletedCustomerTurnTextRef.current = combinedPreview
                }
                if (rawInterim.trim()) {
                    initialGreetingPendingRef.current = false
                    if (previewCompanionConsultation) {
                        lastRealCustomerActivityMsRef.current = nowInterimMs
                        idleNudgeSentRef.current = false
                        if (
                            autoEndModeRef.current === 'confirmed_sendoff' &&
                            isKoreSocketOpenForAutoEndCancel(wsRef.current)
                        ) {
                            clearAutoEnd(true)
                        }
                    } else if (!isPureTvPreview) {
                        lastRealCustomerActivityMsRef.current = nowInterimMs
                        idleNudgeSentRef.current = false
                    }
                    if (
                        !isPureTvPreview &&
                        !previewCompanionConsultation &&
                        autoEndModeRef.current !== 'none' &&
                        isKoreSocketOpenForAutoEndCancel(wsRef.current)
                    ) {
                        clearAutoEnd(true)
                    }
                    if (
                        !isPureTvPreview &&
                        !previewCompanionConsultation &&
                        ((localFastClipStartedAtRef.current > 0 &&
                            nowInterimMs - localFastClipStartedAtRef.current > 280 &&
                            (micModeRef.current === 'ptt' ||
                                customerBargeInActiveRef.current ||
                                !playbackRef.current?.isActive)) ||
                            (fastClipSuppressedTurnRef.current &&
                                !playbackRef.current?.isActive &&
                                !koreModelStreamingRef.current))
                    ) {
                        customerSpokeSinceFastClipRef.current = true
                        fastClipSuppressedTurnRef.current = false
                        suppressGeminiTurnAudioRef.current =
                            cashierTakeoverActiveRef.current || holdSuppressedCurrentTurnRef.current
                        if (playbackRef.current?.isActive) {
                            playbackRef.current.clear()
                        }
                        localFastClipStartedAtRef.current = 0
                    }
                }
                if (combinedPreview) {
                    if (
                        !cashierTakeoverActiveRef.current &&
                        shouldTriggerTranscriptTvCut(
                            combinedPreview,
                            nowInterimMs,
                            lastTranscriptTvCutMsRef.current,
                            KORE_TRANSCRIPT_TV_CUT_COOLDOWN_MS,
                            previewThirdCode
                        )
                    ) {
                        lastTranscriptTvCutMsRef.current = nowInterimMs
                        noiseGateRef.current.lockBackgroundMediaFloor(recentRawMicRmsRef.current)
                        sendJson({ realtimeInput: { audioStreamEnd: true } })
                    }
                    // No activar verbal_cue ni bloquear 3.er idioma de forma irreversible desde texto provisional (interim) inestable
                    if (!cashierTakeoverActiveRef.current && !isPureTvPreview && !previewCompanionConsultation && activeThirdLangRef.current === null) {
                        const resolvedLang = resolveKoreLiveLanguageState(
                            combinedPreview,
                            sessionMetaRef.current.lang,
                            null,
                            {
                                hadRecentNonLatinNoise: sawRecentNonLatinNoiseRef.current,
                                langLocked: customerLangLockedRef.current,
                                explicitlyLocked: customerLangExplicitLockRef.current,
                            }
                        )
                        if (resolvedLang.thirdLang === null) {
                            applyLiveLanguageResolution(resolvedLang, gen, { allowAutoLock: false })
                        }
                    }
                }
                setInterimText(rawInterim)
            }
        }
        if (isPlainObject(sc.outputTranscription) && typeof sc.outputTranscription.text === 'string' && !liveBargeInRttShieldActive) {
            if (!cashierTakeoverActiveRef.current && !suppressGeminiTurnAudioRef.current && !localFastClipPlayingUninterrupted) {
                if (autoEndTimerRef.current !== null) clearAutoEnd(false, { force: true })
                if (currentCustomerTurnTextRef.current.trim()) {
                    lastCompletedCustomerTurnTextRef.current = currentCustomerTurnTextRef.current.trim()
                }
                currentCustomerTurnTextRef.current = ''
                customerTurnFreshRef.current = true
                currentKoreTurnTextRef.current = joinKoreTranscriptDelta(currentKoreTurnTextRef.current, sc.outputTranscription.text)
                const trimmedKoreOut = currentKoreTurnTextRef.current.trim()
                if (trimmedKoreOut && !isMeaninglessEllipsisOrPunctuationOutput(trimmedKoreOut)) {
                    lastSpokenKoreTextRef.current = trimmedKoreOut
                    lastSpokenKoreAtMsRef.current = performance.now()
                }
                finalizeSpeech('customer')
                finalizeSpeech('cashier')
                appendSpeech('kore', sc.outputTranscription.text)
            }
        }
        if (sc.turnComplete === true) {
            pendingLiveBargeInUntilMsRef.current = 0
            koreModelStreamingRef.current = false
            playbackRef.current?.resetUnderruns()
            bargeInGuardRef.current.decayLearnedEchoFloor()
            const wasSuppressedTurn = suppressGeminiTurnAudioRef.current
            holdSuppressedCurrentTurnRef.current = false
            holdSuppressedAtMsRef.current = 0
            holdSuppressedTurnSeqRef.current = -1
            freshCustomerSpeechAfterHoldSuppressRef.current = false
            recordedPrimarySpeakerForCurrentTurnRef.current = false
            activeTurnVoiceRmsPeakRef.current = 0
            activeTurnVoiceSamplesRef.current = 0
            lastEchoMicPeakRmsRef.current = 0
            fastClipSuppressedTurnRef.current = false
            suppressGeminiTurnAudioRef.current = cashierTakeoverActiveRef.current
            initialGreetingPendingRef.current = false
            koreTurnFirstAudioRecordedRef.current = false
            koreTurnInterruptedRef.current = false
            if (currentCustomerTurnTextRef.current.trim()) {
                lastCompletedCustomerTurnTextRef.current = currentCustomerTurnTextRef.current.trim()
            }
            currentCustomerTurnTextRef.current = ''
            customerTurnFreshRef.current = true
            cashierControllerRef.current.onTurnComplete()
            finalizeSpeech('customer')
            finalizeSpeech('cashier')
            finalizeSpeech('kore')
            setInterimText('')
            const rawSpokenKoreTurn = currentKoreTurnTextRef.current.trim()
            const spokenKoreTurn = isMeaninglessEllipsisOrPunctuationOutput(rawSpokenKoreTurn) ? '' : rawSpokenKoreTurn
            if (spokenKoreTurn) {
                lastSpokenKoreTextRef.current = spokenKoreTurn
                lastCompletedKoreTurnTextRef.current = spokenKoreTurn
                lastSpokenKoreAtMsRef.current = performance.now()
                // Auto-reciclaje en segundo plano: filtra PII/precios en dígitos o palabras y usa AbortSignal.timeout
                const hasAmountOrPii =
                    /\$\s*\d|\b\d+\s*(?:d[oó]lares?|dollars?|centavos?|cents?)\b|#\s*\d{2,}|\b(?:d[oó]lares?|dollars?|centavos?|cents?|orden\s+de|order\s+for|para\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+|doordash|uber\s*eats|grubhub)\b/i.test(
                        spokenKoreTurn
                    )
                if (
                    shouldUseKorePreRecordedFastClips(activeSessionVoiceRef.current) &&
                    autoRecycledCountRef.current < 2 &&
                    activeThirdLangRef.current === null &&
                    orderRef.current.sessionKind !== 'driver_pickup' &&
                    spokenKoreTurn.length >= 12 &&
                    spokenKoreTurn.length <= 140 &&
                    !hasAmountOrPii
                ) {
                    const langNow = sessionMetaRef.current.lang
                    let alreadyInRam = false
                    fastClipsMapRef.current.forEach(pair => {
                        const v = pair[langNow]
                        if (v && v.text.trim().toLowerCase() === spokenKoreTurn.toLowerCase()) alreadyInRam = true
                    })
                    if (!alreadyInRam) {
                        autoRecycledCountRef.current += 1
                        void fetch('/api/drive-thru/kore/fast-clips', {
                            method: 'POST',
                            headers: getAuthHeaders(),
                            body: JSON.stringify({ dynamicPhrase: spokenKoreTurn, lang: langNow }),
                            signal: AbortSignal.timeout(8_000),
                        }).catch(() => undefined)
                    }
                }
            }
            currentKoreTurnTextRef.current = ''
            toolsExecutedInCurrentTurnRef.current.clear()
            continuationScheduledInCurrentTurnRef.current = false
            const mutatedDuringCompletedModelTurn = mutatedInCurrentModelTurnRef.current
            mutatedInCurrentModelTurnRef.current = false
            if (cashierTakeoverActiveRef.current) return
            if (wasSuppressedTurn && autoEndModeRef.current !== 'explicit_tool') return

            const runWindowSendoffAndAutoEndEvaluation = () => {
                if (gen !== genRef.current || !liveRef.current || cashierTakeoverActiveRef.current) return
                if (orderRef.current.lines.length > 0 || (orderRef.current.driverPickup?.orders?.length ?? 0) > 0) {
                    emptyCartSendoffCorrectionsRef.current = 0
                }
                const shieldDecision = evaluateKoreWindowSendoffShield({
                    spokenKoreTurn,
                    orderStatus: orderRef.current.status,
                    linesCount: orderRef.current.lines.length,
                    driverPickupOrdersCount: orderRef.current.driverPickup?.orders?.length ?? 0,
                    hasPendingSalsaChoice: orderRef.current.lines.some(l => l.needsSalsaChoice === true),
                    hadPendingClarificationInTurn: lastTurnHadPendingClarificationErrorRef.current,
                    lastCustomerTurnText: lastCompletedCustomerTurnTextRef.current,
                    lang: sessionMetaRef.current.lang,
                    emptyCartCorrectionAttempts: emptyCartSendoffCorrectionsRef.current,
                    sessionEndedSealed: sessionEndedSealedRef.current,
                    mutatedInCurrentTurn: mutatedDuringCompletedModelTurn,
                    verbalAddNudgeAttempts: verbalAddNudgeAttemptsInTurnRef.current,
                })
                lastTurnHadPendingClarificationErrorRef.current = false

                if (shieldDecision.action === 'unbacked_verbal_add_recovery') {
                    verbalAddNudgeAttemptsInTurnRef.current += 1
                    clearAutoEnd(true, { force: true })
                    sendJson(buildSilentContextClientContent(shieldDecision.correctiveCue, true))
                    return
                }

                if (shieldDecision.action === 'empty_cart_recovery') {
                    emptyCartSendoffCorrectionsRef.current += 1
                    clearAutoEnd(true, { force: true })
                    sendJson(buildSilentContextClientContent(shieldDecision.correctiveCue, true))
                    return
                }

                if (shieldDecision.action === 'auto_confirm_and_close') {
                    if (orderRef.current.lines.length > 0 && orderRef.current.status === 'building') {
                        const sessionTurns = collectSessionCustomerTurns(
                            transcriptRef.current,
                            lastCompletedCustomerTurnTextRef.current,
                            activeThirdLangRef.current?.code ?? null
                        )
                        const autoConfirmOut = applyKoreTool(
                            orderRef.current,
                            menuRef.current,
                            'confirm_order',
                            {},
                            {
                                taxRatePct: sessionRef.current?.store.taxRatePct ?? null,
                                lang: sessionMetaRef.current.lang,
                                thirdLanguage: activeThirdLangRef.current,
                                sessionCustomerTurns: sessionTurns,
                                knowledge: knowledgeRef.current,
                            }
                        )
                        if (isPlainObject(autoConfirmOut.result) && autoConfirmOut.result.ok === true) {
                            orderRef.current = autoConfirmOut.state
                        } else {
                            orderRef.current = {
                                ...orderRef.current,
                                status: 'confirmed',
                            }
                        }
                    } else if (orderRef.current.status === 'building') {
                        orderRef.current = {
                            ...orderRef.current,
                            status: 'confirmed',
                        }
                    }
                    confirmedOrderInCurrentTurnRef.current = true
                    hadPriorConfirmInSessionRef.current = true
                    setOrder(orderRef.current)
                    autoEndModeRef.current = 'confirmed_sendoff'
                    scheduleAutoEndAfterAudioDrain(KORE_AUTO_END_SENDOFF_CUSHION_MS, gen)
                    return
                }

                const cushionMs = evaluateKoreTurnCompleteAutoEnd({
                    currentMode: autoEndModeRef.current,
                    orderStatus: orderRef.current.status,
                    lastKoreText: spokenKoreTurn,
                })
                if (cushionMs !== null) {
                    if (autoEndModeRef.current === 'none') {
                        autoEndModeRef.current = 'confirmed_sendoff'
                    }
                    scheduleAutoEndAfterAudioDrain(cushionMs, gen)
                } else {
                    if (autoEndModeRef.current === 'confirmed_sendoff' && spokenKoreTurn.length > 0) {
                        clearAutoEnd(true)
                    }
                    // Red de seguridad bidireccional sin cortar audio: re-bloquea idioma si Gemini se desvió
                    if (autoEndModeRef.current === 'none' && spokenKoreTurn.length > 0) {
                        const lockedThird = activeThirdLangRef.current
                        if (lockedThird !== null) {
                            if (
                                NON_LATIN_THIRD_LANG_CODES.has(lockedThird.code) &&
                                /[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/.test(spokenKoreTurn) &&
                                !matchesThirdLanguageScript(spokenKoreTurn, lockedThird.code)
                            ) {
                                scheduleSilentCueTextWhenIdle(buildKoreThirdLangLockCue(lockedThird), lockedThird.code, gen)
                            }
                        } else if (
                            !customerLangLockedRef.current &&
                            sessionMetaRef.current.lang === 'es' &&
                            detectKoreSpokenLanguage(spokenKoreTurn, 'es') === 'en'
                        ) {
                            // Turno 1 sin candado aún: los oídos nativos de Gemini oyeron inglés y respondieron en inglés — sincronizar y bloquear EN en vez de forzar regreso a español (Fix Orden #489)
                            customerLangLockedRef.current = true
                            applyLiveLanguageSwitch('en', { sendCueWhenIdle: true, gen })
                        } else if (
                            customerLangLockedRef.current &&
                            sessionMetaRef.current.lang === 'es' &&
                            detectKoreSpokenLanguage(spokenKoreTurn, 'es') === 'en'
                        ) {
                            scheduleSilentLangCueWhenIdle('es', gen)
                        } else if (
                            customerLangLockedRef.current &&
                            sessionMetaRef.current.lang === 'en' &&
                            detectKoreSpokenLanguage(spokenKoreTurn, 'en') === 'es'
                        ) {
                            scheduleSilentLangCueWhenIdle('en', gen)
                        }
                    }
                }
            }
            if (pendingToolCallsCountRef.current > 0) {
                void toolQueueRef.current.then(runWindowSendoffAndAutoEndEvaluation)
            } else {
                runWindowSendoffAndAutoEndEvaluation()
            }
        }
    }

    const describeTool = (
        name: string,
        args: Record<string, unknown>,
        opts?: { failed?: boolean; errorCode?: unknown }
    ): string => {
        const known = [
            'add_item', 'add_items', 'update_item', 'remove_item',
            'get_order', 'search_menu', 'register_driver_pickup', 'confirm_order', 'cancel_order', 'end_session',
        ]
        const label = opts?.failed
            ? formatKoreFailedToolLogLabel({
                  errorCode: opts.errorCode,
                  clarifyLabel: tRef.current('drive_thru.kore_tool_clarify_needed'),
                  blockedLabel: tRef.current('drive_thru.kore_tool_blocked'),
              })
            : known.includes(name)
                ? tRef.current(`drive_thru.kore_tool_${name}`)
                : tRef.current('drive_thru.kore_tool_unknown', { name })
        const detailParts: string[] = []
        if (typeof args.line_id === 'string' && args.line_id.trim()) detailParts.push(`[${args.line_id.trim()}]`)
        if (typeof args.quantity === 'number' && Number.isFinite(args.quantity)) detailParts.push(`${args.quantity}×`)
        if (typeof args.item_name === 'string' && args.item_name.trim()) detailParts.push(args.item_name.trim())
        if (Array.isArray(args.items) && args.items.length > 0) {
            const batch = args.items
                .filter(isPlainObject)
                .map(it => {
                    const q = typeof it.quantity === 'number' && Number.isFinite(it.quantity) ? `${it.quantity}× ` : ''
                    return `${q}${typeof it.item_name === 'string' ? it.item_name.trim() : ''}`.trim()
                })
                .filter(Boolean)
            if (batch.length > 0) detailParts.push(batch.join(', '))
        }
        if (typeof args.platform === 'string' && args.platform.trim()) {
            detailParts.push(args.platform.trim())
        }
        if (Array.isArray(args.orders) && args.orders.length > 0) {
            const pickups = args.orders
                .filter(isPlainObject)
                .map(o => {
                    const cname = typeof o.customer_name === 'string' ? o.customer_name.trim() : ''
                    const code = typeof o.order_code === 'string' && o.order_code.trim() ? ` #${o.order_code.trim()}` : ''
                    return `${cname}${code}`.trim()
                })
                .filter(Boolean)
            if (pickups.length > 0) detailParts.push(`${pickups.length}× (${pickups.join(', ')})`)
        }
        if (typeof args.query === 'string' && args.query.trim()) detailParts.push(`“${args.query.trim()}”`)
        if (Array.isArray(args.modifiers) && args.modifiers.length > 0) {
            detailParts.push(`(${args.modifiers.filter(m => typeof m === 'string').join(', ')})`)
        }
        if (typeof args.reason === 'string' && args.reason.trim()) {
            detailParts.push(`(${args.reason.trim()})`)
        }
        return detailParts.length > 0 ? `${label}: ${detailParts.join(' ')}` : label
    }

    const handleToolCall = async (toolCall: Record<string, unknown>, gen: number): Promise<void> => {
        if (gen !== genRef.current || !liveRef.current) return
        const calls = Array.isArray(toolCall.functionCalls) ? toolCall.functionCalls : []
        if (cashierTakeoverActiveRef.current) {
            const blockedResponses: { id?: string; name: string; scheduling?: 'SILENT' | 'WHEN_IDLE'; response: Record<string, unknown> }[] = []
            for (const rawCall of calls) {
                if (!isPlainObject(rawCall)) continue
                const name = typeof rawCall.name === 'string' ? rawCall.name.trim() : ''
                if (!name) continue
                const id = typeof rawCall.id === 'string' ? rawCall.id : undefined
                if (id && cancelledToolIdsRef.current.has(id)) continue
                const isNonBlocking = toolBehaviorRef.current.get(name) === 'NON_BLOCKING'
                const response: Record<string, unknown> = {
                    ok: false,
                    error_code: 'human_cashier_takeover_active',
                    message: KORE_HUMAN_TAKEOVER_OBSERVER_CUE[sessionMetaRef.current.lang],
                }
                blockedResponses.push({
                    ...(id ? { id } : {}),
                    name,
                    ...(isNonBlocking ? { scheduling: 'SILENT' as const } : {}),
                    response,
                })
            }
            if (blockedResponses.length > 0) sendJson({ toolResponse: { functionResponses: blockedResponses } })
            return
        }
        pendingLiveBargeInUntilMsRef.current = 0
        const nowToolMs = performance.now()
        const holdCurrentlyActive = customerHoldRef.current.isHoldActive(nowToolMs)
        const activeHoldReasonNow = customerHoldRef.current.getActiveHoldReason(nowToolMs)
        let wasHoldSuppressed = holdSuppressedCurrentTurnRef.current
        if (wasHoldSuppressed) {
            const turnVoiceNow =
                activeTurnVoiceRmsPeakRef.current > 0
                    ? activeTurnVoiceRmsPeakRef.current
                    : lastCompletedTurnVoiceRmsRef.current
            const noAecNow =
                laneAudioChannelRef.current !== 'both' ||
                cashierChannelIdRef.current === KORE_STEREO_RIGHT_CHANNEL_ID
            const companionFloorNow = noiseGateRef.current.getCompanionBargeInFloorRms({ noAec: noAecNow })
            const strongNearDriverSpeech = turnVoiceNow >= Math.max(0.040, companionFloorNow)
            const pendingOrActiveText =
                currentCustomerTurnTextRef.current.trim() || lastCompletedCustomerTurnTextRef.current.trim()
            const activeThirdCodeNow = activeThirdLangRef.current?.code ?? null
            const pendingStillBlocked = pendingOrActiveText
                ? customerHoldRef.current.peekTurnText(
                      pendingOrActiveText,
                      nowToolMs,
                      KORE_CUSTOMER_HOLD_STANDBY_MS,
                      activeThirdCodeNow,
                      {
                          currentTurnVoiceRms: turnVoiceNow,
                          primarySpeakerPeakRms: noiseGateRef.current.primarySpeakerRmsValue,
                      }
                  ).suppressGeminiTurn
                : false
            const hasClearDirectCustomerOrder =
                pendingOrActiveText.length > 0 &&
                !isNonLatinNoiseTranscript(pendingOrActiveText, activeThirdCodeNow) &&
                !detectKoreInCarCompanionConsultation(pendingOrActiveText, activeThirdCodeNow) &&
                (EXTRA_ORDER_DOMAIN_GUARD_RE.test(pendingOrActiveText) ||
                    KORE_DISH_OR_DRINK_NOUN_NORM_RE.test(normalizeAsciiForDishCheck(pendingOrActiveText)) ||
                    isCustomerResumingFromHold(pendingOrActiveText, activeThirdCodeNow))
            const freshSpeechBoundary =
                freshCustomerSpeechAfterHoldSuppressRef.current &&
                voiceTurnSeqRef.current !== holdSuppressedTurnSeqRef.current
            // Fix 6c12c7fd ("Quiero un sope." bloqueado como audio de fondo tras eco de Fast Clip):
            // si llegó un pedido directo claro del cliente y NO estamos en supresión de acompañante lejano,
            // liberar wasHoldSuppressed aunque voiceTurnSeqRef aún no haya rotado.
            const canReleaseStaleSuppression =
                !pendingStillBlocked &&
                ((freshSpeechBoundary && (!holdCurrentlyActive || strongNearDriverSpeech)) ||
                    (hasClearDirectCustomerOrder &&
                        (activeHoldReasonNow !== 'companion_consultation' ||
                            strongNearDriverSpeech ||
                            DIRECT_ADDRESS_TO_KORE_IN_HOLD_RE.test(pendingOrActiveText))))
            if (canReleaseStaleSuppression) {
                wasHoldSuppressed = false
                holdSuppressedCurrentTurnRef.current = false
                holdSuppressedAtMsRef.current = 0
                holdSuppressedTurnSeqRef.current = -1
                freshCustomerSpeechAfterHoldSuppressRef.current = false
                if (holdCurrentlyActive) customerHoldRef.current.reset()
            }
        }
        const koreTurnTextSnapshot = currentKoreTurnTextRef.current.trim()
        const koreAlreadySpokeThisTurn =
            koreModelStreamingRef.current ||
            koreTurnTextSnapshot.length > 0 ||
            (localFastClipStartedAtRef.current > 0 && Boolean(playbackRef.current?.isActive))
        if (!wasHoldSuppressed && !fastClipSuppressedTurnRef.current) {
            suppressGeminiTurnAudioRef.current = false
        } else if (wasHoldSuppressed) {
            suppressGeminiTurnAudioRef.current = true
        }
        if (currentCustomerTurnTextRef.current.trim()) {
            lastCompletedCustomerTurnTextRef.current = currentCustomerTurnTextRef.current.trim()
            currentCustomerTurnTextRef.current = ''
            customerTurnFreshRef.current = true
            recordedPrimarySpeakerForCurrentTurnRef.current = false
        }
        const activeTurnCustomerText = lastCompletedCustomerTurnTextRef.current
        const lastKoreContextText = buildKoreToolContextText(
            lastCompletedKoreTurnTextRef.current || lastSpokenKoreTextRef.current,
            koreTurnTextSnapshot
        )
        const sessionCustomerTurns = collectSessionCustomerTurns(
            transcriptRef.current,
            activeTurnCustomerText,
            activeThirdLangRef.current?.code ?? null
        )
        const readOnlyBatch = isReadOnlyLookupToolBatch(calls)
        const allIncomingNonBlocking =
            calls.length > 0 &&
            calls.every(raw => isPlainObject(raw) && typeof raw.name === 'string' && toolBehaviorRef.current.get(raw.name.trim()) === 'NON_BLOCKING')
        const koreMidSentenceStreaming =
            koreModelStreamingRef.current &&
            koreTurnTextSnapshot.length > 0 &&
            !/[.!?]$/.test(koreTurnTextSnapshot)
        const koreAlreadyAskedQuestion =
            readOnlyBatch && hasKoreAlreadyAskedQuestionInTurn(currentKoreTurnTextRef.current, transcriptRef.current)
        finalizeSpeech('customer')
        finalizeSpeech('cashier')
        if (!koreAlreadyAskedQuestion && !(allIncomingNonBlocking && koreMidSentenceStreaming)) {
            finalizeSpeech('kore')
        }
        const functionResponses: { id?: string; name: string; scheduling?: 'SILENT' | 'WHEN_IDLE'; response: Record<string, unknown> }[] = []
        const executedCallsForCount: { name: string; args: Record<string, unknown>; response: Record<string, unknown> }[] = []
        const candidateMatches: { idx: number; match: KoreFastClipMatch }[] = []
        let failedCallsCount = 0
        let mutatedAfterEndSession = false
        let endSessionSucceededInBatch = false
        let batchScheduledContinuation = continuationScheduledInCurrentTurnRef.current
        const hasAnyBlockingCallInBatch = calls.some(
            raw => isPlainObject(raw) && typeof raw.name === 'string' && raw.name.trim().length > 0 && toolBehaviorRef.current.get(raw.name.trim()) !== 'NON_BLOCKING'
        )
        const seenIdenticalUpdatesInBatch = new Map<string, Record<string, unknown>>()
        for (const rawCall of calls) {
            if (gen !== genRef.current || !liveRef.current || cashierTakeoverActiveRef.current) return
            if (!isPlainObject(rawCall)) continue
            const name = typeof rawCall.name === 'string' ? rawCall.name.trim() : ''
            if (!name) continue
            const id = typeof rawCall.id === 'string' ? rawCall.id : undefined
            if (id && cancelledToolIdsRef.current.has(id)) continue
            const rawArgs: unknown = rawCall.args
            let args: Record<string, unknown> = {}
            let argsCorrupt = false
            if (isPlainObject(rawArgs)) args = rawArgs
            else if (typeof rawArgs === 'string') {
                try {
                    const parsed: unknown = JSON.parse(rawArgs)
                    if (isPlainObject(parsed)) args = parsed
                    else argsCorrupt = true
                } catch {
                    argsCorrupt = true
                }
            } else if (rawArgs !== undefined && rawArgs !== null) {
                argsCorrupt = true
            }
            if (argsCorrupt) {
                failedCallsCount += 1
                const badArgsResp: Record<string, unknown> = {
                    ok: false,
                    error_code: 'invalid_tool_args',
                    message: 'Malformed tool arguments JSON; retry with valid structured arguments.',
                }
                pushSystem(tRef.current('drive_thru.kore_tool_error', { message: 'invalid_tool_args' }), 'tool_error', name)
                const isNbBad = toolBehaviorRef.current.get(name) === 'NON_BLOCKING'
                functionResponses.push({
                    ...(id ? { id } : {}),
                    name,
                    ...(isNbBad ? { scheduling: 'WHEN_IDLE' as const } : {}),
                    response: badArgsResp,
                })
                continue
            }

            // Deduplicar llamadas update_item 100% idénticas dentro del mismo lote (Fix 6c12c7fd líneas 111-112)
            const updateDedupKey = name === 'update_item' ? `update_item:${JSON.stringify(args)}` : null
            if (updateDedupKey && seenIdenticalUpdatesInBatch.has(updateDedupKey)) {
                const cachedResp = seenIdenticalUpdatesInBatch.get(updateDedupKey)!
                const isNbDup = toolBehaviorRef.current.get(name) === 'NON_BLOCKING'
                functionResponses.push({
                    ...(id ? { id } : {}),
                    name,
                    ...(isNbDup ? { scheduling: 'SILENT' as const } : {}),
                    response: { ...cachedResp, deduplicated_in_batch: true },
                })
                continue
            }

            // Candado post-end_session (evita mezclar 2 carros en 1 ticket como en #47)
            if (sessionEndedSealedRef.current && KORE_MUTATING_TOOL_NAMES.has(name) && name !== 'end_session') {
                failedCallsCount += 1
                const sealedResp: Record<string, unknown> = {
                    ok: false,
                    error_code: 'session_already_ended',
                    message: 'The previous car session has already ended. Do not add items to the closed ticket.',
                }
                pushSystem(tRef.current('drive_thru.kore_session_already_ended', { detail: describeTool(name, args, { failed: true, errorCode: 'session_already_ended' }) }), 'tool_error', name)
                const isNbSeal = toolBehaviorRef.current.get(name) === 'NON_BLOCKING'
                functionResponses.push({
                    ...(id ? { id } : {}),
                    name,
                    ...(isNbSeal ? { scheduling: 'SILENT' as const } : {}),
                    response: sealedResp,
                })
                continue
            }

            // Candado contra herramientas fantasma alucinadas por espera activa, basura no latina o TV/YouTube (ej. GTA 6 -> Mulita Asada)
            if (
                shouldBlockGhostMediaToolCall(
                    name,
                    activeTurnCustomerText,
                    wasHoldSuppressed,
                    activeThirdLangRef.current?.code ?? null
                )
            ) {
                failedCallsCount += 1
                // Caso #1 ("好。" en confirmación): si Kore preguntó "¿Está correcta su orden?" y llegó ruido 1-3 chars, pedir confirmación breve en lugar de 95s de silencio muerto
                const isTinyConfirmNoise =
                    !wasHoldSuppressed &&
                    (name === 'end_session' || name === 'confirm_order') &&
                    activeTurnCustomerText.trim().length > 0 &&
                    activeTurnCustomerText.trim().length <= 3 &&
                    /\b(?:correcta|correct|algo\s+m[aá]s|anything\s+else|bien\s+as[ií])\b/i.test(lastKoreContextText)
                const isNbMedia = toolBehaviorRef.current.get(name) === 'NON_BLOCKING'
                if (isTinyConfirmNoise) {
                    const clarifyResp: Record<string, unknown> = {
                        ok: false,
                        error_code: 'clarify_confirmation',
                        message:
                            sessionMetaRef.current.lang === 'en'
                                ? 'Short unclear audio heard after confirmation question. Briefly ask "Could you confirm if your order is correct?" in English.'
                                : 'Se escuchó un audio corto poco claro tras preguntar confirmación. Pregunta brevemente "¿Me confirma si está correcta su orden?" en español.',
                    }
                    pushSystem(tRef.current('drive_thru.kore_bg_media_ignored', { detail: describeTool(name, args, { failed: true, errorCode: 'clarify_confirmation' }) }), 'tool_error', name)
                    functionResponses.push({
                        ...(id ? { id } : {}),
                        name,
                        ...(isNbMedia ? { scheduling: 'WHEN_IDLE' as const } : {}),
                        response: clarifyResp,
                    })
                    continue
                }
                const blockedResp: Record<string, unknown> = {
                    ok: false,
                    error_code: 'background_media_ignored',
                    message: 'Audio was background TV/YouTube media with no customer order; ticket unchanged.',
                }
                if (!isNbMedia) {
                    suppressGeminiTurnAudioRef.current = true
                    holdSuppressedCurrentTurnRef.current = true
                    holdSuppressedAtMsRef.current = nowToolMs
                    holdSuppressedTurnSeqRef.current = voiceTurnSeqRef.current
                    freshCustomerSpeechAfterHoldSuppressRef.current = false
                }
                pushSystem(tRef.current('drive_thru.kore_bg_media_ignored', { detail: describeTool(name, args, { failed: true, errorCode: 'background_media_ignored' }) }), 'tool_error', name)
                functionResponses.push({
                    ...(id ? { id } : {}),
                    name,
                    ...(isNbMedia ? { scheduling: 'SILENT' as const } : {}),
                    response: blockedResp,
                })
                continue
            }

            // Candado contra adivinanzas cuando el cliente fue cortado a mitad de frase ("Quiero una", "de cabeza", "¿Puedes partir a la mitad?", "en vez de los tacos de asada")
            const danglingCheckOpts: DanglingFragmentBlockOptions = {
                hasPendingMeatClarification: pendingMeatClarificationRef.current,
                cartLinesCount: orderRef.current.lines.length,
                sessionCustomerTurns,
            }
            if (shouldBlockDanglingFragmentToolCall(name, activeTurnCustomerText, lastKoreContextText, danglingCheckOpts)) {
                failedCallsCount += 1
                lastTurnHadPendingClarificationErrorRef.current = true
                const isBareMeat = isBareMeatFragmentWithoutDishContext(name, activeTurnCustomerText, lastKoreContextText, danglingCheckOpts)
                const isOrphanMod = !isBareMeat && isOrphanModifierWithoutDishContext(name, activeTurnCustomerText, lastKoreContextText, danglingCheckOpts)
                const errCode = isBareMeat || isOrphanMod ? 'clarify_dish_type' : 'incomplete_customer_utterance'
                const errMsg = isBareMeat
                    ? sessionMetaRef.current.lang === 'en'
                        ? `Only a bare meat name ("${activeTurnCustomerText}") was heard without any dish type, and you did NOT just ask which meat. Do NOT guess tacos: ask briefly which dish they would like with that meat (for example tacos, burrito, quesadilla, or torta).`
                        : `Solo se escuchó la carne ("${activeTurnCustomerText}") sin el platillo, y NO acababas de preguntar "¿De qué carne?". NO adivines tacos: pregunta brevemente "¿Qué platillo le gustaría ${/^de\b/i.test(activeTurnCustomerText.trim()) ? activeTurnCustomerText.trim() : 'de ' + activeTurnCustomerText.trim()}?"`
                    : isOrphanMod
                      ? sessionMetaRef.current.lang === 'en'
                          ? `Only a modifier or preparation instruction ("${activeTurnCustomerText}") was heard while the cart is empty (0 items) with no dish type mentioned. Do NOT guess tacos or any dish: ask briefly which dish they would like to order.`
                          : `Solo se escuchó un modificador o instrucción de preparación ("${activeTurnCustomerText}") con el carrito vacío (0 artículos) sin ningún platillo. NO adivines tacos ni otro platillo: pregunta brevemente qué platillo desea ordenar.`
                      : `Customer utterance was cut mid-phrase ("${activeTurnCustomerText}"). Ask briefly what they wanted to say instead of guessing items or sizes.`
                const incompleteResp: Record<string, unknown> = {
                    ok: false,
                    error_code: errCode,
                    message: errMsg,
                }
                pushSystem(tRef.current('drive_thru.kore_incomplete_utterance', { detail: describeTool(name, args, { failed: true, errorCode: errCode }) }), 'tool_error', name)
                const isNbInc = toolBehaviorRef.current.get(name) === 'NON_BLOCKING'
                functionResponses.push({
                    ...(id ? { id } : {}),
                    name,
                    ...(isNbInc ? { scheduling: 'WHEN_IDLE' as const } : {}),
                    response: incompleteResp,
                })
                continue
            }

            // Candado contra cancel_order accidental ante frases ambiguas ("Olvídalo entonces.", "Mejor no", "Never mind")
            const hasActiveOrderLines =
                orderRef.current.status !== 'cancelled' &&
                (orderRef.current.lines.length > 0 || (orderRef.current.driverPickup?.orders?.length ?? 0) > 0)
            if (shouldBlockAmbiguousCancelOrderToolCall(name, args, activeTurnCustomerText, hasActiveOrderLines, lastKoreContextText)) {
                failedCallsCount += 1
                const cancelBlockedResp: Record<string, unknown> = {
                    ok: false,
                    error_code: 'confirm_whole_order_cancel_first',
                    message:
                        'Ambiguous dismissal ("olvídalo" / "never mind" / non-order topic) does NOT cancel an active food order. Ticket kept intact; clarify briefly or confirm their existing order in the active language.',
                }
                pushSystem(tRef.current('drive_thru.kore_cancel_blocked_ambiguous'), 'tool_error', name)
                const isNbCancel = toolBehaviorRef.current.get(name) === 'NON_BLOCKING'
                functionResponses.push({
                    ...(id ? { id } : {}),
                    name,
                    ...(isNbCancel ? { scheduling: 'WHEN_IDLE' as const } : {}),
                    response: cancelBlockedResp,
                })
                continue
            }

            const before = orderRef.current
            const activeLang = sessionMetaRef.current.lang
            const storeAcceptsEbt = sessionRef.current?.store.acceptsEbt
            let response: Record<string, unknown>
            try {
                if (name === 'register_driver_pickup') {
                    const callAbort = new AbortController()
                    if (id) inFlightToolAbortsRef.current.set(id, callAbort)
                    try {
                        const resolved = await resolveKoreDriverPickupTool(
                            before,
                            menuRef.current,
                            args,
                            sessionRef.current?.store.taxRatePct ?? null,
                            {
                                storeId: sessionMetaRef.current.storeId,
                                headers: getAuthHeaders(),
                                lang: activeLang,
                                thirdLanguage: activeThirdLangRef.current,
                                acceptsEbt: storeAcceptsEbt,
                                externalSignal: callAbort.signal,
                            }
                        )
                        if (gen !== genRef.current || !liveRef.current || cashierTakeoverActiveRef.current) return
                        if (resolved.cancelled || (id && cancelledToolIdsRef.current.has(id))) continue
                        orderRef.current = resolved.state
                        setOrder(orderRef.current)
                        response = resolved.response
                        if (response.ok === true) {
                            koreSpokenTotalForVersionRef.current = null
                            lastSpokenOrConfirmedTotalCentsRef.current = null
                            clearAutoEnd(true)
                        }
                    } finally {
                        if (id) inFlightToolAbortsRef.current.delete(id)
                    }
                } else {
                    const preCallUnfulfilled = findUnfulfilledSessionOrderCategories(sessionCustomerTurns, before.lines)
                    const beforeTotals = computeKoreTotals(before, sessionRef.current?.store.taxRatePct ?? 0, {
                        applyTacoTuesday: true,
                        ...(startedAtRef.current !== null ? { now: new Date(startedAtRef.current) } : {}),
                    })
                    const unchangedConfirmedZeroDollarEdit =
                        before.lines.length > 0 &&
                        !before.lines.some(l => l.needsSalsaChoice === true) &&
                        mutatedOrderInCurrentTurnRef.current === false &&
                        lastSpokenOrConfirmedTotalCentsRef.current !== null &&
                        beforeTotals.totalCents > 0 &&
                        beforeTotals.totalCents === lastSpokenOrConfirmedTotalCentsRef.current
                    const allowImplicitConfirm =
                        (koreSpokenTotalForVersionRef.current !== null &&
                            koreSpokenTotalForVersionRef.current === (before.version ?? 0)) ||
                        unchangedConfirmedZeroDollarEdit
                    const toolOpts: Parameters<typeof applyKoreTool>[4] = {
                        taxRatePct: sessionRef.current?.store.taxRatePct ?? null,
                        customerAskedTotal: customerAskedOrderTotal(activeTurnCustomerText),
                        lang: activeLang,
                        customerLangLocked: customerLangLockedRef.current,
                        thirdLanguage: activeThirdLangRef.current,
                        confirmedInCurrentTurn: confirmedOrderInCurrentTurnRef.current,
                        mutatedInCurrentTurn: mutatedOrderInCurrentTurnRef.current,
                        hadPriorConfirmInSession: hadPriorConfirmInSessionRef.current,
                        allowImplicitConfirmOnEndSession: allowImplicitConfirm,
                        sessionCustomerTurns,
                        unfulfilledSessionCategories: preCallUnfulfilled,
                        knowledge: knowledgeRef.current,
                        ...(typeof storeAcceptsEbt === 'boolean' ? { acceptsEbt: storeAcceptsEbt } : {}),
                    }
                    const out = applyKoreTool(before, menuRef.current, name, args, toolOpts)
                    orderRef.current = out.state
                    response = isPlainObject(out.result) ? { ...out.result } : { result: out.result }
                }
                if (id && response.ok === true && KORE_MUTATING_TOOL_NAMES.has(name)) {
                    toolHistoryRef.current.push({ id, name, before })
                    if (toolHistoryRef.current.length > 80) toolHistoryRef.current.shift()
                }
                if (response.ok === true) {
                    if (updateDedupKey) seenIdenticalUpdatesInBatch.set(updateDedupKey, response)
                    lastRealCustomerActivityMsRef.current = performance.now()
                    idleNudgeSentRef.current = false
                }
                if (name === 'confirm_order' && response.ok === true) {
                    confirmedOrderInCurrentTurnRef.current = true
                    hadPriorConfirmInSessionRef.current = true
                    const confirmedTotals = computeKoreTotals(orderRef.current, sessionRef.current?.store.taxRatePct ?? 0, {
                        applyTacoTuesday: true,
                        ...(startedAtRef.current !== null ? { now: new Date(startedAtRef.current) } : {}),
                    })
                    if (confirmedTotals.totalCents > 0) {
                        lastSpokenOrConfirmedTotalCentsRef.current = confirmedTotals.totalCents
                    }
                }
                if (name === 'cancel_order' && response.ok === true) {
                    confirmedOrderInCurrentTurnRef.current = false
                    mutatedOrderInCurrentTurnRef.current = false
                    hadPriorConfirmInSessionRef.current = false
                    koreSpokenTotalForVersionRef.current = null
                    lastSpokenOrConfirmedTotalCentsRef.current = null
                }
                if (name === 'end_session' && response.ok === true && response.should_end_session === true) {
                    clearAutoEnd(false, { force: true })
                    autoEndModeRef.current = 'explicit_tool'
                    endSessionSucceededInBatch = true
                    sessionEndedSealedRef.current = true
                } else if (
                    (name === 'add_item' || name === 'add_items' || name === 'update_item' || name === 'remove_item') &&
                    response.ok === true
                ) {
                    if (endSessionSucceededInBatch) mutatedAfterEndSession = true
                    confirmedOrderInCurrentTurnRef.current = false
                    mutatedOrderInCurrentTurnRef.current = true
                    mutatedInCurrentModelTurnRef.current = true
                    koreSpokenTotalForVersionRef.current = null
                    const afterMutTotals = computeKoreTotals(orderRef.current, sessionRef.current?.store.taxRatePct ?? 0, {
                        applyTacoTuesday: true,
                        ...(startedAtRef.current !== null ? { now: new Date(startedAtRef.current) } : {}),
                    })
                    if (
                        orderRef.current.lines.length === 0 ||
                        afterMutTotals.totalCents !== lastSpokenOrConfirmedTotalCentsRef.current
                    ) {
                        lastSpokenOrConfirmedTotalCentsRef.current = null
                    }
                    clearAutoEnd(true)
                }
                // Contrato del motor: éxito {ok:true,…}; falla {ok:false, error_code, message,…}
                const failed = response.ok === false
                if (failed) {
                    failedCallsCount += 1
                    const errCodeStr = typeof response.error_code === 'string' ? response.error_code : ''
                    if (isKoreClarificationErrorCode(errCodeStr)) {
                        lastTurnHadPendingClarificationErrorRef.current = true
                    }
                    pendingMeatClarificationRef.current =
                        errCodeStr === 'ambiguous_item' || errCodeStr === 'clarify_meat'
                    if (hasFalsePrematureConfirmationInSnapshot(koreTurnTextSnapshot)) {
                        response = {
                            ...response,
                            _false_ack_recovery:
                                sessionMetaRef.current.lang === 'en'
                                    ? 'CRITICAL: You started confirming before seeing ok:false. The item was NOT added yet — smoothly clarify right now so no phantom confirmation remains.'
                                    : 'CRÍTICO: Empezaste a confirmar antes de ver ok:false. El artículo AÚN NO está en el carrito — aclara suavemente ahora mismo para no dejar una confirmación fantasma.',
                        }
                        if (playbackRef.current?.isActive && localFastClipStartedAtRef.current === 0) {
                            playbackRef.current.clear()
                        }
                    }
                } else if (name === 'add_item' || name === 'add_items' || name === 'update_item') {
                    pendingMeatClarificationRef.current = false
                    lastTurnHadPendingClarificationErrorRef.current = false
                }
                const detail = describeTool(name, args, failed ? { failed: true, errorCode: response.error_code } : undefined)
                if (failed) {
                    const reason = typeof response.message === 'string' ? response.message : typeof response.error_code === 'string' ? response.error_code : ''
                    pushSystem(reason ? `${detail} — ${reason}` : detail, 'tool_error', name)
                } else {
                    pushSystem(detail, 'tool', name)
                }
                fastClipSeedRef.current += 1
                const fastMatch = matchKoreFastClipForToolOutcome({
                    toolName: name,
                    args,
                    stateBefore: before,
                    stateAfter: orderRef.current,
                    result: response,
                    lang: sessionMetaRef.current.lang,
                    variantSeed: fastClipSeedRef.current,
                    customerTurnText: activeTurnCustomerText,
                    alreadyPlayedClipIds: playedFastClipIdsRef.current,
                })
                if (fastMatch) {
                    candidateMatches.push({ idx: functionResponses.length, match: fastMatch })
                }
            } catch (e) {
                failedCallsCount += 1
                const message = e instanceof Error ? e.message : String(e)
                response = { ok: false, error_code: 'tool_execution_error', error: message, message }
                pushSystem(tRef.current('drive_thru.kore_tool_error', { message }), 'tool_error', name)
            }
            if (koreAlreadyAskedQuestion && (name === 'search_menu' || name === 'get_order')) {
                response = {
                    ...response,
                    _anti_repeat_hint:
                        'You already spoke to the customer before this lookup; do NOT repeat the exact same question you just asked.',
                }
            }
            executedCallsForCount.push({ name, args, response })
            const isNonBlockingCall = toolBehaviorRef.current.get(name) === 'NON_BLOCKING'
            const nbScheduling = isNonBlockingCall
                ? computeKoreNonBlockingScheduling({
                      toolName: name,
                      response,
                      koreAlreadySpokeThisTurn,
                      koreTurnTextSnapshot,
                      priorContinuationScheduledInTurn: batchScheduledContinuation || hasAnyBlockingCallInBatch,
                  })
                : undefined
            if (!isNonBlockingCall || nbScheduling === 'WHEN_IDLE') {
                batchScheduledContinuation = true
            }
            functionResponses.push({
                ...(id ? { id } : {}),
                name,
                ...(nbScheduling ? { scheduling: nbScheduling } : {}),
                response,
            })
        }
        if (gen !== genRef.current || !liveRef.current || cashierTakeoverActiveRef.current) return
        setOrder(orderRef.current)

        // Filtrar llamadas canceladas durante await (p. ej. register_driver_pickup) antes de responder a Gemini
        const validResponses = functionResponses.filter(fn => !fn.id || !cancelledToolIdsRef.current.has(fn.id))
        const validCandidates = candidateMatches.filter(c => {
            const fn = functionResponses[c.idx]
            return Boolean(fn && (!fn.id || !cancelledToolIdsRef.current.has(fn.id)))
        })

        // Selección de clip instantáneo sin doble voz (prioriza ebt_cancel_go_inside sobre sendoff_cancelled en A19)
        const allowTerminal = !mutatedAfterEndSession && autoEndModeRef.current === 'explicit_tool'
        const rawSingleCandidate = selectWinningBatchFastClipCandidate({
            allowTerminal,
            validResponses,
            validCandidates,
            failedCallsCount,
            allFunctionResponses: functionResponses,
        })
        const remainingUnfulfilledAfterBatch = findUnfulfilledSessionOrderCategories(
            sessionCustomerTurns,
            orderRef.current.lines
        )
        if (remainingUnfulfilledAfterBatch.length === 0) {
            for (const fnRes of validResponses) {
                if ('unfulfilled_session_items' in fnRes.response || 'pending_items_reminder' in fnRes.response) {
                    const cleaned = { ...fnRes.response }
                    delete cleaned.unfulfilled_session_items
                    delete cleaned.pending_items_reminder
                    fnRes.response = cleaned
                }
            }
        }
        const addedItemsCount = countAddedOrderItemsInToolBatch(executedCallsForCount)
        const candidateClipCategory =
            rawSingleCandidate !== undefined
                ? KORE_FAST_CLIP_SPECS.find(sp => sp.clipId === rawSingleCandidate.match.clipId)?.category ?? null
                : null
        const suppressForMultiToolOrHybridDriver =
            rawSingleCandidate !== undefined &&
            shouldSuppressItemAckFastClipForTurnContext({
                clipCategory: candidateClipCategory,
                batchToolNames: validResponses.map(fn => fn.name),
                priorTurnToolNames: toolsExecutedInCurrentTurnRef.current,
                driverPickupOrdersCount: orderRef.current.driverPickup?.orders?.length ?? 0,
            })
        for (const fn of validResponses) {
            toolsExecutedInCurrentTurnRef.current.add(fn.name)
        }
        const suppressForCompoundTurn =
            rawSingleCandidate !== undefined &&
            shouldSuppressFastClipForCompoundTurn({
                isTerminalSendoff: rawSingleCandidate.match.isTerminalSendoff === true,
                customerTurnText: activeTurnCustomerText,
                addedItemsCount,
                unfulfilledSessionCategories: remainingUnfulfilledAfterBatch,
                clipCategory: candidateClipCategory,
            })
        // Caso #6 (EBT): evitar reproducir el mismo clip terminal dos veces seguidas (en cancel_order y en end_session)
        const duplicateEbtClip =
            rawSingleCandidate?.match.clipId === 'ebt_cancel_go_inside' &&
            playedFastClipIdsRef.current.has('ebt_cancel_go_inside')
        // Evitar apilar/cortar dos clips item_ack en el mismo turno del cliente cuando Gemini emite múltiples toolCall seguidos (f8fb7e35 04:25:01)
        const duplicateItemAckInSameTurn =
            rawSingleCandidate !== undefined &&
            !rawSingleCandidate.match.isTerminalSendoff &&
            candidateClipCategory === 'item_ack' &&
            fastClipSuppressedTurnRef.current &&
            !customerSpokeSinceFastClipRef.current
        if (duplicateItemAckInSameTurn) {
            for (const fnEntry of validResponses) {
                if (toolBehaviorRef.current.get(fnEntry.name) === 'NON_BLOCKING') {
                    fnEntry.scheduling = 'SILENT'
                }
                fnEntry.response = {
                    ...fnEntry.response,
                    fast_clip_spoken: true,
                    already_spoken_to_customer: lastSpokenKoreTextRef.current,
                }
            }
        }
        // HALLAZGO-A (fccd5c28, f51bf09d, f6ceb406, 22f64615, a0a9833a):
        // En tools BLOCKING (behavior !== 'NON_BLOCKING'), Gemini Live ignora scheduling: 'SILENT' y SIEMPRE habla
        // tras recibir toolResponse. Reproducir un Fast Clip NO terminal causa doble/triple voz y desincroniza $0.00!
        const hasBlockingToolInValidBatch =
            hasAnyBlockingCallInBatch ||
            validResponses.some(fn => toolBehaviorRef.current.get(fn.name) !== 'NON_BLOCKING')
        const suppressNonTerminalForBlockingTool =
            rawSingleCandidate !== undefined &&
            !rawSingleCandidate.match.isTerminalSendoff &&
            hasBlockingToolInValidBatch
        // SIM-05 + Orden 1257: recalcular DESPUÉS del bucle async (register_driver_pickup) y suprimir TAMBIÉN
        // isTerminalSendoff si Gemini ya empezó a hablar en vivo en este turno (evita cortarle su despedida viva y repetirla)
        const koreSpokeByEndOfBatch =
            koreAlreadySpokeThisTurn ||
            koreModelStreamingRef.current ||
            currentKoreTurnTextRef.current.trim().length > 0 ||
            (localFastClipStartedAtRef.current > 0 && Boolean(playbackRef.current?.isActive))
        const suppressBecauseKoreAlreadySpoke =
            rawSingleCandidate !== undefined &&
            koreSpokeByEndOfBatch
        const allowPreRecordedClips = shouldUseKorePreRecordedFastClips(activeSessionVoiceRef.current)
        const singleCandidate =
            !allowPreRecordedClips ||
            wasHoldSuppressed ||
            suppressNonTerminalForBlockingTool ||
            suppressForMultiToolOrHybridDriver ||
            suppressForCompoundTurn ||
            suppressBecauseKoreAlreadySpoke ||
            duplicateEbtClip ||
            duplicateItemAckInSameTurn ||
            activeThirdLangRef.current !== null
                ? undefined
                : rawSingleCandidate
        const finalLang = sessionMetaRef.current.lang
        const chosenClip =
            allowPreRecordedClips && singleCandidate
                ? fastClipsMapRef.current.get(singleCandidate.match.clipId)?.[finalLang] ?? null
                : null

        if (duplicateEbtClip && allowTerminal) {
            scheduleAutoEndAfterAudioDrain(450, gen)
            return
        }
        if (
            allowTerminal &&
            suppressBecauseKoreAlreadySpoke &&
            rawSingleCandidate?.match.isTerminalSendoff === true &&
            !hasBlockingToolInValidBatch
        ) {
            // Si end_session fue NON_BLOCKING y Kore ya se estaba despidiendo en vivo, agendar cierre tras drenar su voz
            scheduleAutoEndAfterAudioDrain(KORE_AUTO_END_EXPLICIT_CUSHION_MS, gen)
        }

        if (singleCandidate && chosenClip && chosenClip.samples.length > 0) {
            playedFastClipIdsRef.current.add(singleCandidate.match.clipId)
            const spokenText = chosenClip.text
            koreTurnFirstAudioRecordedRef.current = true
            koreTurnInterruptedRef.current = false
            if (lastCustomerVoiceMsRef.current !== null) {
                const rawDelta = Math.round(performance.now() - lastCustomerVoiceMsRef.current)
                lastCustomerVoiceMsRef.current = null
                if (rawDelta >= 0 && rawDelta <= 15000) {
                    latencySamplesRef.current = [...latencySamplesRef.current, Math.max(8, rawDelta)]
                    setLatencyStats(computeKoreLatencyStats(latencySamplesRef.current))
                }
            }
            if (singleCandidate.match.isTerminalSendoff) {
                // Cierra el WebSocket limpiando handlers para que onclose no corte el audio de despedida
                const wsToClose = wsRef.current
                wsRef.current = null
                if (wsToClose) {
                    wsToClose.onopen = null
                    wsToClose.onmessage = null
                    wsToClose.onerror = null
                    wsToClose.onclose = null
                    try {
                        if (wsToClose.readyState === WebSocket.OPEN || wsToClose.readyState === WebSocket.CONNECTING) {
                            wsToClose.close(1000, 'fast_sendoff')
                        }
                    } catch { /* noop */ }
                }
                koreModelStreamingRef.current = false
                lastModelAudioChunkMsRef.current = 0
                playbackRef.current?.clear()
                const nowTermClipMs = performance.now()
                localFastClipStartedAtRef.current = nowTermClipMs
                customerSpokeSinceFastClipRef.current = false
                lastSpokenKoreTextRef.current = spokenText
                lastCompletedKoreTurnTextRef.current = spokenText
                lastSpokenKoreAtMsRef.current = nowTermClipMs
                playbackRef.current?.enqueue(chosenClip.samples, chosenClip.sampleRate, { localCompleteClip: true })
                appendSpeech('kore', spokenText)
                finalizeSpeech('kore')
                pushSystem(tRef.current('drive_thru.kore_fast_clip_played', { clipId: singleCandidate.match.clipId }))
                autoEndModeRef.current = 'explicit_tool'
                sessionEndedSealedRef.current = true
                scheduleAutoEndAfterAudioDrain(450, gen)
                return
            }

            // No terminal: reproduce el clip pregrabado (<10 ms) y silencia el turno actual de Gemini (incluyendo audio en vuelo de NON_BLOCKING)
            koreModelStreamingRef.current = false
            lastModelAudioChunkMsRef.current = 0
            playbackRef.current?.clear()
            for (const fnEntry of validResponses) {
                if (toolBehaviorRef.current.get(fnEntry.name) === 'NON_BLOCKING') {
                    fnEntry.scheduling = 'SILENT'
                }
            }
            suppressGeminiTurnAudioRef.current = true
            fastClipSuppressedTurnRef.current = true
            const nowClipMs = performance.now()
            localFastClipStartedAtRef.current = nowClipMs
            customerSpokeSinceFastClipRef.current = false
            lastSpokenKoreTextRef.current = spokenText
            lastCompletedKoreTurnTextRef.current = spokenText
            lastSpokenKoreAtMsRef.current = nowClipMs
            playbackRef.current?.enqueue(chosenClip.samples, chosenClip.sampleRate, { localCompleteClip: true })
            appendSpeech('kore', spokenText)
            finalizeSpeech('kore')
            pushSystem(tRef.current('drive_thru.kore_fast_clip_played', { clipId: singleCandidate.match.clipId }))
            const targetEntry = functionResponses[singleCandidate.idx]
            if (targetEntry) {
                targetEntry.response = {
                    ...targetEntry.response,
                    fast_clip_spoken: true,
                    already_spoken_to_customer: spokenText,
                }
            }
        }

        if (validResponses.length > 0) {
            const sentContinuation = validResponses.some(fn =>
                toolBehaviorRef.current.get(fn.name) !== 'NON_BLOCKING'
                    ? fn.response?.fast_clip_spoken !== true
                    : fn.scheduling === 'WHEN_IDLE'
            )
            if (sentContinuation) {
                continuationScheduledInCurrentTurnRef.current = true
            }
            sendJson({ toolResponse: { functionResponses: validResponses } })
        }
    }

    const enqueueToolCall = (toolCall: Record<string, unknown>, gen: number) => {
        pendingToolCallsCountRef.current += 1
        toolQueueRef.current = toolQueueRef.current
            .then(() => handleToolCall(toolCall, gen))
            .catch(err => console.error('[Kore DT] Error ejecutando toolCall:', err))
            .finally(() => {
                pendingToolCallsCountRef.current = Math.max(0, pendingToolCallsCountRef.current - 1)
            })
    }

    const handleToolCancellation = (cancellation: Record<string, unknown>) => {
        const ids = new Set((Array.isArray(cancellation.ids) ? cancellation.ids : []).filter((x): x is string => typeof x === 'string'))
        if (ids.size === 0) return
        let abortedInFlight = false
        ids.forEach(cid => {
            cancelledToolIdsRef.current.add(cid)
            const ctrl = inFlightToolAbortsRef.current.get(cid)
            if (ctrl) {
                abortedInFlight = true
                try { ctrl.abort() } catch { /* noop */ }
                inFlightToolAbortsRef.current.delete(cid)
            }
        })
        const hist = toolHistoryRef.current
        if (hist.some(h => ids.has(h.id) && h.name === 'end_session')) {
            clearAutoEnd(true)
        }
        const firstIdx = hist.findIndex(h => ids.has(h.id))
        if (firstIdx === -1) {
            if (abortedInFlight) pushSystem(tRef.current('drive_thru.kore_tool_cancelled'), 'warning')
            return
        }
        const onlySuffix = hist.slice(firstIdx).every(h => ids.has(h.id))
        if (onlySuffix) {
            orderRef.current = hist[firstIdx].before
            toolHistoryRef.current = hist.slice(0, firstIdx)
            confirmedOrderInCurrentTurnRef.current = false
            mutatedOrderInCurrentTurnRef.current = false
            mutatedInCurrentModelTurnRef.current = false
            continuationScheduledInCurrentTurnRef.current = false
            koreSpokenTotalForVersionRef.current = null
            lastSpokenOrConfirmedTotalCentsRef.current = null
            hadPriorConfirmInSessionRef.current = orderRef.current.status === 'confirmed'
            if (orderRef.current.status !== 'cancelled') {
                sessionEndedSealedRef.current = false
            }
            setOrder(orderRef.current)
            pushSystem(tRef.current('drive_thru.kore_tool_reverted'), 'warning')
        } else {
            pushSystem(tRef.current('drive_thru.kore_tool_cancelled'), 'warning')
        }
    }

    const processServerMessage = (msg: Record<string, unknown>, gen: number) => {
        if ('setupComplete' in msg) onSetupComplete()
        if (isPlainObject(msg.serverContent)) handleServerContent(msg.serverContent, gen)
        if (isPlainObject(msg.toolCall)) enqueueToolCall(msg.toolCall, gen)
        if (isPlainObject(msg.toolCallCancellation)) handleToolCancellation(msg.toolCallCancellation)
        if (isPlainObject(msg.goAway)) {
            const seconds = parseDurationSec(msg.goAway.timeLeft)
            const text = tRef.current('drive_thru.kore_warn_goaway', { seconds: seconds ?? '?' })
            goAwayPendingRef.current = true
            setNotice(text)
            pushSystem(text, 'warning')
            if (
                (seconds === null || seconds <= 25) &&
                !wsReconnectingRef.current &&
                !sessionEndedSealedRef.current
            ) {
                const attemptDeferredGoAwayReconnect = () => {
                    goAwayDrainTimerRef.current = null
                    if (
                        gen !== genRef.current ||
                        !liveRef.current ||
                        endingRef.current ||
                        sessionEndedSealedRef.current ||
                        wsReconnectingRef.current ||
                        !goAwayPendingRef.current
                    ) {
                        return
                    }
                    const busyWithToolsOrAudio =
                        pendingToolCallsCountRef.current > 0 ||
                        Boolean(playbackRef.current?.isActive) ||
                        (playbackRef.current?.remainingMs ?? 0) > 0 ||
                        koreModelStreamingRef.current
                    if (busyWithToolsOrAudio) {
                        goAwayDrainTimerRef.current = window.setTimeout(attemptDeferredGoAwayReconnect, 120)
                        return
                    }
                    void reconnectLiveSocketPreservingOrder(gen, 'goaway')
                }
                if (goAwayDrainTimerRef.current !== null) {
                    window.clearTimeout(goAwayDrainTimerRef.current)
                    goAwayDrainTimerRef.current = null
                }
                attemptDeferredGoAwayReconnect()
            }
        }
        if (isPlainObject(msg.error) && typeof msg.error.message === 'string') {
            setNotice(msg.error.message)
            pushSystem(msg.error.message, 'warning')
        }
    }

    const decoderRef = useRef<TextDecoder | null>(null)
    const handleSocketData = (raw: unknown, gen: number) => {
        if (gen !== genRef.current) return
        const parse = (text: string) => {
            if (gen !== genRef.current) return
            try {
                const parsed: unknown = JSON.parse(text)
                if (isPlainObject(parsed)) processServerMessage(parsed, gen)
            } catch (e) {
                console.error('[Kore DT] Mensaje inválido del servidor:', e)
            }
        }
        if (typeof raw === 'string') return parse(raw)
        if (raw instanceof ArrayBuffer) {
            if (!decoderRef.current) decoderRef.current = new TextDecoder('utf-8')
            return parse(decoderRef.current.decode(raw))
        }
        if (raw instanceof Blob) void raw.text().then(parse)
    }

    // ─────────────────────────────────────────────
    // Inicio de sesión
    // ─────────────────────────────────────────────
    const openSessionWebSocket = (
        sessionObj: KoreSessionResponse,
        gen: number,
        isReconnect: boolean,
        onInitialFail?: (msg: string) => void
    ): boolean => {
        if (gen !== genRef.current || endingRef.current) return false
        const prevWs = wsRef.current
        if (prevWs) {
            prevWs.onopen = null
            prevWs.onmessage = null
            prevWs.onerror = null
            prevWs.onclose = null
            try {
                if (prevWs.readyState === WebSocket.OPEN || prevWs.readyState === WebSocket.CONNECTING) {
                    prevWs.close(1000, isReconnect ? 'seamless_reconnect' : 'replaced')
                }
            } catch { /* noop */ }
            wsRef.current = null
        }
        let ws: WebSocket
        try {
            ws = new WebSocket(sessionObj.wsUrl)
        } catch (e) {
            const errMsg = tRef.current('drive_thru.kore_err_socket', {
                message: e instanceof Error ? e.message : String(e),
            })
            if (onInitialFail) onInitialFail(errMsg)
            return false
        }
        ws.binaryType = 'arraybuffer'
        wsRef.current = ws
        if (timersRef.current.setup !== null) {
            window.clearTimeout(timersRef.current.setup)
        }
        timersRef.current.setup = window.setTimeout(() => {
            if (gen !== genRef.current) return
            if (isReconnect && wsReconnectingRef.current) {
                wsReconnectingRef.current = false
                void finishSession(tRef.current('drive_thru.kore_err_setup_timeout'))
            } else if (!liveRef.current) {
                if (onInitialFail) onInitialFail(tRef.current('drive_thru.kore_err_setup_timeout'))
                else void finishSession(tRef.current('drive_thru.kore_err_setup_timeout'))
            }
        }, SETUP_TIMEOUT_MS)

        ws.onopen = () => {
            if (gen !== genRef.current) return
            const setupMsg = isPlainObject(sessionObj.setup.setup) ? sessionObj.setup : { setup: sessionObj.setup }
            if (!sendJson(setupMsg)) {
                const msg = tRef.current('drive_thru.kore_err_socket', { message: 'send_failed' })
                if (onInitialFail && !isReconnect) onInitialFail(msg)
                else void finishSession(msg)
            }
        }
        ws.onmessage = (ev: MessageEvent) => handleSocketData(ev.data, gen)
        ws.onerror = () => {
            console.warn('[Kore DT] WebSocket error')
        }
        ws.onclose = (ev: CloseEvent) => {
            if (gen !== genRef.current) return
            wsRef.current = null
            const reason = ev.reason ? ` · ${ev.reason}` : ''
            const canAutoReconnect =
                liveRef.current &&
                !endingRef.current &&
                !sessionEndedSealedRef.current &&
                !wsReconnectingRef.current &&
                wsReconnectAttemptsRef.current < 2 &&
                isKoreReconnectableCloseCode(ev.code, goAwayPendingRef.current)
            if (canAutoReconnect) {
                const backoffMs = wsReconnectAttemptsRef.current === 0 ? 400 : 1200
                if (wsReconnectTimerRef.current !== null) window.clearTimeout(wsReconnectTimerRef.current)
                wsReconnectTimerRef.current = window.setTimeout(() => {
                    wsReconnectTimerRef.current = null
                    void reconnectLiveSocketPreservingOrder(gen, `close_${ev.code}`)
                }, backoffMs)
                return
            }
            wsReconnectingRef.current = false
            if (ev.code === 1000 && liveRef.current) {
                pushSystem(tRef.current('drive_thru.kore_socket_closed_normal'), 'warning')
                void finishSession()
                return
            }
            void finishSession(tRef.current('drive_thru.kore_err_closed', { code: ev.code, reason }))
        }
        return true
    }

    const reconnectLiveSocketPreservingOrder = async (gen: number, _reasonTag: string): Promise<boolean> => {
        if (
            gen !== genRef.current ||
            !liveRef.current ||
            endingRef.current ||
            !mountedRef.current ||
            sessionEndedSealedRef.current ||
            wsReconnectingRef.current
        ) {
            return false
        }
        if (wsReconnectAttemptsRef.current >= 2) {
            return false
        }
        wsReconnectAttemptsRef.current += 1
        wsReconnectingRef.current = true
        const meta = sessionMetaRef.current
        const ctrl = new AbortController()
        const timer = window.setTimeout(() => ctrl.abort(), 12_000)
        try {
            const res = await fetch('/api/drive-thru/kore/session', {
                method: 'POST',
                headers: getAuthHeaders(),
                body: JSON.stringify({
                    storeId: meta.storeId,
                    lang: meta.lang,
                    voiceName: activeSessionVoiceRef.current,
                }),
                signal: ctrl.signal,
            })
            const data: unknown = await res.json().catch(() => null)
            if (gen !== genRef.current || endingRef.current || !mountedRef.current) {
                wsReconnectingRef.current = false
                return false
            }
            if (!res.ok || !isPlainObject(data) || typeof data.wsUrl !== 'string' || !isPlainObject(data.setup)) {
                throw new Error(isPlainObject(data) && typeof data.error === 'string' ? data.error : `HTTP ${res.status}`)
            }
            const freshSession = data as unknown as KoreSessionResponse
            sessionRef.current = freshSession
            if (Array.isArray(freshSession.menu) && freshSession.menu.length > 0) {
                menuRef.current = freshSession.menu
            }
            if (Array.isArray(freshSession.knowledge)) {
                knowledgeRef.current = freshSession.knowledge
            }
            toolBehaviorRef.current = extractToolBehaviors(freshSession.setup)
            const opened = openSessionWebSocket(freshSession, gen, true)
            if (!opened) {
                wsReconnectingRef.current = false
                void finishSession(tRef.current('drive_thru.kore_err_socket', { message: 'reconnect_failed' }))
            }
            return opened
        } catch (e) {
            wsReconnectingRef.current = false
            if (gen === genRef.current && !endingRef.current) {
                const msg = e instanceof Error ? e.message : String(e)
                void finishSession(tRef.current('drive_thru.kore_err_token', { message: msg }))
            }
            return false
        } finally {
            window.clearTimeout(timer)
        }
    }

    const startSession = async (opts?: { autoVehicleArrival?: boolean }) => {
        if (
            !selectedStore ||
            startingSessionRef.current ||
            endingRef.current ||
            phaseRef.current === 'requesting' ||
            phaseRef.current === 'connecting' ||
            phaseRef.current === 'live' ||
            phaseRef.current === 'ending'
        ) {
            return
        }
        void simulatorWakeLock.requestNow()
        startingSessionRef.current = true
        pendingAutoStartOnVehicleRef.current = false
        stopFastClipPreview(true)
        const gen = ++genRef.current
        // Orden 1239 / Orden #46 / 89bf2492: cada auto nuevo por J1 DSR o en modo kiosco SIEMPRE inicia en 'es'
        // limpiando cualquier 'en' o tercer idioma heredado del auto anterior (conservando cambio espejo en Turno 1 si habla inglés)
        const resetToSpanishForNewCar = opts?.autoVehicleArrival === true || kioskModeRef.current === true
        if (resetToSpanishForNewCar) {
            langTouchedRef.current = false
            preferredStartLangRef.current = 'es'
            activeThirdLangRef.current = null
            sawRecentNonLatinNoiseRef.current = false
        }
        const startLang: KoreLang = resetToSpanishForNewCar ? 'es' : preferredStartLangRef.current
        customerLangLockedRef.current = !resetToSpanishForNewCar && langTouchedRef.current
        customerLangExplicitLockRef.current = !resetToSpanishForNewCar && langTouchedRef.current
        if (lang !== startLang) setLang(startLang)
        const meta = { storeId: selectedStore.id, lang: startLang }
        sessionMetaRef.current = meta

        // Reinicio de estado visible
        sessionRef.current = null
        savedSessionRef.current = false
        pendingSavePayloadRef.current = null
        fastClipSuppressedTurnRef.current = false
        sessionEndedSealedRef.current = false
        lastRealCustomerActivityMsRef.current = 0
        lastKorePlaybackEndedMsRef.current = 0
        lastSustainedCustomerSpeechMsRef.current = 0
        idleNudgeSentRef.current = false
        setError(null)
        setSaveError(null)
        setSavingRetry(false)
        setNotice(null)
        setSavedOk(false)
        setInterimText('')
        setElapsedSec(0)
        setSessionStore(null)
        transcriptRef.current = []
        openEntryRef.current = { customer: null, kore: null, cashier: null }
        cashierControllerRef.current.reset()
        customerHoldRef.current.reset()
        voiceBandFilterRef.current.reset()
        turnEndVadRef.current.reset()
        toolsExecutedInCurrentTurnRef.current.clear()
        pendingMeatClarificationRef.current = false
        lastTurnHadPendingClarificationErrorRef.current = false
        emptyCartSendoffCorrectionsRef.current = 0
        pendingToolCallsCountRef.current = 0
        holdSuppressedCurrentTurnRef.current = false
        holdSuppressedAtMsRef.current = 0
        holdSuppressedTurnSeqRef.current = -1
        freshCustomerSpeechAfterHoldSuppressRef.current = false
        activeTurnVoiceRmsPeakRef.current = 0
        lastCompletedTurnVoiceRmsRef.current = 0
        activeTurnVoiceSamplesRef.current = 0
        recordedPrimarySpeakerForCurrentTurnRef.current = false
        lastEchoMicPeakRmsRef.current = 0
        voiceTurnSeqRef.current = 0
        lastSpeechEndMsRef.current = 0
        lastInputTranscriptionAtMsRef.current = 0
        wsReconnectAttemptsRef.current = 0
        wsReconnectingRef.current = false
        goAwayPendingRef.current = false
        if (wsReconnectTimerRef.current !== null) {
            window.clearTimeout(wsReconnectTimerRef.current)
            wsReconnectTimerRef.current = null
        }
        activeThirdLangRef.current = null
        cashierTakeoverActiveRef.current = false
        cashierSpeakingRef.current = false
        setCashierTakeoverActive(false)
        setCashierSpeaking(false)
        setCashierTriggerSource(null)
        toolHistoryRef.current = []
        toolQueueRef.current = Promise.resolve()
        cancelledToolIdsRef.current.clear()
        clearAutoEnd(true, { force: true })
        clearLangCueTimer()
        suppressGeminiTurnAudioRef.current = false
        localFastClipStartedAtRef.current = 0
        customerSpokeSinceFastClipRef.current = false
        koreModelStreamingRef.current = false
        lastModelAudioChunkMsRef.current = 0
        lastSpokenKoreTextRef.current = ''
        lastCompletedKoreTurnTextRef.current = ''
        lastSpokenKoreAtMsRef.current = 0
        bargeInGuardRef.current.resetSession()
        customerBargeInActiveRef.current = false
        pendingLiveBargeInUntilMsRef.current = 0
        confirmedOrderInCurrentTurnRef.current = false
        mutatedOrderInCurrentTurnRef.current = false
        mutatedInCurrentModelTurnRef.current = false
        verbalAddNudgeAttemptsInTurnRef.current = 0
        continuationScheduledInCurrentTurnRef.current = false
        hadPriorConfirmInSessionRef.current = false
        koreSpokenTotalForVersionRef.current = null
        lastSpokenOrConfirmedTotalCentsRef.current = null
        lastTranscriptTvCutMsRef.current = 0
        lastCustomerSpeechTimestampMsRef.current = 0
        recentRawMicRmsRef.current = 0
        autoEndCancelConsecRef.current = 0
        fastClipSeedRef.current = 0
        playedFastClipIdsRef.current.clear()
        autoRecycledCountRef.current = 0
        sawRecentNonLatinNoiseRef.current = false
        pendingKorePrefixRef.current = ''
        currentKoreTurnTextRef.current = ''
        currentCustomerTurnTextRef.current = ''
        lastCompletedCustomerTurnTextRef.current = ''
        customerTurnFreshRef.current = true
        abortInFlightTools()
        if (
            fastClipsInflightStoreIdRef.current !== meta.storeId &&
            (fastClipsStoreIdRef.current !== meta.storeId || fastClipsMapRef.current.size === 0)
        ) {
            void loadFastClips(meta.storeId)
        }
        setTranscript([])
        const fresh = createKoreOrderState()
        orderRef.current = fresh
        setOrder(fresh)
        setResetKey(k => k + 1)
        latencySamplesRef.current = []
        setLatencyStats(computeKoreLatencyStats([]))
        bargeInCountRef.current = 0
        setBargeInCount(0)
        noiseGateRef.current.reset()
        noiseGateRef.current.setEnabled(noiseGateEnabled)
        pttTalkingRef.current = false
        setPttTalking(false)
        micEnabledRef.current = true
        setMicEnabled(true)
        startedAtRef.current = null
        setPhase('requesting')

        const fail = (message: string) => {
            if (gen !== genRef.current) return
            startingSessionRef.current = false
            void finishSession(message)
        }

        if (typeof window === 'undefined' || !window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
            return fail(t('drive_thru.kore_err_insecure'))
        }

        // 1) AudioContext dentro del gesto del usuario (evita autoplay bloqueado)
        let ctx: AudioContext
        try {
            const Ctor: typeof AudioContext | undefined =
                window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
            if (!Ctor) throw new Error('AUDIO_CONTEXT_UNSUPPORTED')
            ctx = new Ctor({ latencyHint: 'interactive' })
            ctxRef.current = ctx
            void ctx.resume().catch(() => undefined)
        } catch {
            return fail(t('drive_thru.kore_err_worklet'))
        }

        // 2) Micrófono (estéreo real 2 canales sin DSP para Dual-Lane J7/J16 o Canal 2 Right cajera; mono 1ch estándar)
        const activeLaneChannel = laneAudioChannelRef.current
        const isDualLaneSplit = activeLaneChannel !== 'both'
        const wantStereoRight = !isDualLaneSplit && cashierChannelIdRef.current === KORE_STEREO_RIGHT_CHANNEL_ID
        const needStereoInput = isDualLaneSplit || wantStereoRight
        try {
            let stream: MediaStream
            if (needStereoInput) {
                try {
                    stream = await navigator.mediaDevices.getUserMedia({
                        audio: {
                            echoCancellation: false,
                            noiseSuppression: false,
                            autoGainControl: false,
                            channelCount: { ideal: 2 },
                        },
                    })
                } catch (stereoConstraintErr) {
                    const cName = stereoConstraintErr instanceof DOMException ? stereoConstraintErr.name : ''
                    if (cName === 'NotAllowedError' || cName === 'SecurityError' || cName === 'PermissionDeniedError') {
                        throw stereoConstraintErr
                    }
                    try {
                        stream = await navigator.mediaDevices.getUserMedia({
                            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
                        })
                    } catch {
                        stream = await navigator.mediaDevices.getUserMedia({ audio: true })
                    }
                }
            } else {
                stream = await navigator.mediaDevices.getUserMedia({
                    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false, channelCount: 1 },
                })
            }
            if (gen !== genRef.current) {
                stream.getTracks().forEach(track => track.stop())
                return
            }
            streamRef.current = stream
            const primaryAudioTrack = stream.getAudioTracks()[0]
            if (primaryAudioTrack) {
                primaryAudioTrack.onended = () => {
                    if (gen !== genRef.current || endingRef.current || !mountedRef.current) return
                    const msg = tRef.current('drive_thru.kore_err_mic_unavailable')
                    setNotice(msg)
                    pushSystem(msg, 'warning')
                    void finishSession(msg)
                }
            }
            const trackCh = primaryAudioTrack?.getSettings?.()?.channelCount
            if (typeof trackCh === 'number' && trackCh > 0) {
                lastInputChannelsRef.current = trackCh
                setDetectedInputChannels(trackCh)
            }
            void refreshAudioInputDevices()
        } catch (e) {
            const name = e instanceof DOMException ? e.name : ''
            if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
                return fail(t('drive_thru.kore_err_mic_denied'))
            }
            if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'NotReadableError') {
                return fail(t('drive_thru.kore_err_mic_unavailable'))
            }
            return fail(t('drive_thru.kore_err_mic_unavailable'))
        }

        // 3) Grafo de audio: mic → worklet PCM16 16 kHz (salida muda) y cola de reproducción
        try {
            await loadKoreCaptureWorklet(ctx)
            if (gen !== genRef.current) return
            if (ctx.state === 'suspended') await ctx.resume().catch(() => undefined)
            if (gen !== genRef.current) return
            const source = ctx.createMediaStreamSource(streamRef.current as MediaStream)
            const captureChannelMode: KoreCaptureChannelMode =
                activeLaneChannel === 'left'
                    ? 'left'
                    : activeLaneChannel === 'right'
                        ? 'right'
                        : wantStereoRight
                            ? 'left'
                            : 'mix'
            const node = new AudioWorkletNode(ctx, KORE_CAPTURE_PROCESSOR, {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                outputChannelCount: [1],
                ...(needStereoInput
                    ? {
                        channelCountMode: 'max' as const,
                        channelInterpretation: 'discrete' as const,
                    }
                    : {
                        channelCount: 1,
                        channelCountMode: 'explicit' as const,
                        channelInterpretation: 'speakers' as const,
                    }),
                processorOptions: {
                    targetRate: KORE_INPUT_SAMPLE_RATE,
                    chunkSamples: KORE_CHUNK_SAMPLES,
                    channelMode: captureChannelMode,
                    ...(needStereoInput ? { emitChannelRms: true } : {}),
                },
            })
            const sink = ctx.createGain()
            sink.gain.value = 0
            node.port.onmessage = (ev: MessageEvent<MicChunkMessage>) => handleMicChunk(ev.data)
            source.connect(node)
            node.connect(sink)
            sink.connect(ctx.destination)
            sourceNodeRef.current = source
            workletRef.current = node
            sinkRef.current = sink
            const out = ctx.createGain()
            out.gain.value = 1
            out.connect(ctx.destination)
            outNodeRef.current = out
            playbackRef.current = new KorePlaybackQueue(ctx, out, active => {
                if (
                    !active &&
                    !customerBargeInActiveRef.current &&
                    !playbackRef.current?.isEchoShieldActive() &&
                    !koreModelStreamingRef.current
                ) {
                    bargeInGuardRef.current.reset()
                }
                if (!active) {
                    lastKorePlaybackEndedMsRef.current = performance.now()
                    localFastClipStartedAtRef.current = 0
                    if (!customerBargeInActiveRef.current) {
                        customerSpokeSinceFastClipRef.current = false
                    }
                }
                setKoreSpeaking(active)
            }, { outputChannel: outputChannelOverrideRef.current ?? laneAudioChannelRef.current, playbackRate: voicePaceRef.current })

            const rawCashierChannel = cashierChannelIdRef.current.trim()
            const selectedCashierChannel =
                isDualLaneSplit && rawCashierChannel === KORE_STEREO_RIGHT_CHANNEL_ID ? '' : rawCashierChannel
            if (selectedCashierChannel) {
                const primaryDevId = streamRef.current?.getAudioTracks()[0]?.getSettings?.()?.deviceId ?? null
                const monitor = new KoreCashierChannelMonitor({
                    mode: selectedCashierChannel === KORE_STEREO_RIGHT_CHANNEL_ID ? 'stereo_right' : 'device',
                    cashierDeviceId: selectedCashierChannel === KORE_STEREO_RIGHT_CHANNEL_ID ? undefined : selectedCashierChannel,
                    primaryDeviceId: primaryDevId,
                    ctx,
                    ...(selectedCashierChannel === KORE_STEREO_RIGHT_CHANNEL_ID
                        ? { stereoStream: streamRef.current, rightAlreadyMixed: false }
                        : {}),
                    onCashierVoiceState: speaking => {
                        handlePhysicalCashierVoiceChange(speaking, 'cashier_mic_vad')
                    },
                    onCashierPcmChunk: pcm => {
                        if (!liveRef.current) return
                        const primaryTransmitting = micModeRef.current === 'ptt' ? pttTalkingRef.current : micEnabledRef.current
                        if (primaryTransmitting) return // Se mezcla muestra a muestra en handleMicChunk
                        cashierMonitorRef.current?.clearPendingPcm()
                        const wsNow = wsRef.current
                        if (!wsNow || wsNow.readyState !== WebSocket.OPEN || wsNow.bufferedAmount > WS_BACKPRESSURE_BYTES) return
                        sendJson({
                            realtimeInput: {
                                audio: {
                                    data: bytesToBase64(new Uint8Array(pcm)),
                                    mimeType: `audio/pcm;rate=${KORE_INPUT_SAMPLE_RATE}`,
                                },
                            },
                        })
                    },
                })
                cashierMonitorRef.current = monitor
                monitor.start().catch(err => {
                    const msg = err instanceof Error ? err.message : String(err)
                    if (mountedRef.current) {
                        setNotice(tRef.current('drive_thru.kore_cashier_cfg_mic_error', { message: msg }))
                    }
                })
            }
        } catch (e) {
            console.error('[Kore DT] Error inicializando audio:', e)
            return fail(t('drive_thru.kore_err_worklet'))
        }

        // 4) Token efímero + setup desde el backend (con AbortController + timeout 15 s)
        let session: KoreSessionResponse
        sessionReqAbortRef.current?.abort()
        const sessionCtrl = new AbortController()
        sessionReqAbortRef.current = sessionCtrl
        const sessionFetchTimer = window.setTimeout(() => sessionCtrl.abort(), 15_000)
        const selectedVoice = voiceNameRef.current
        activeSessionVoiceRef.current = selectedVoice
        try {
            const res = await fetch('/api/drive-thru/kore/session', {
                method: 'POST',
                headers: getAuthHeaders(),
                body: JSON.stringify({ storeId: meta.storeId, lang: meta.lang, voiceName: selectedVoice }),
                signal: sessionCtrl.signal,
            })
            const data: unknown = await res.json().catch(() => null)
            if (gen !== genRef.current) return
            if (!res.ok || !isPlainObject(data) || typeof data.wsUrl !== 'string' || !isPlainObject(data.setup) || !isPlainObject(data.store)) {
                const msg = isPlainObject(data) && typeof data.error === 'string' ? data.error : `HTTP ${res.status}`
                return fail(t('drive_thru.kore_err_token', { message: msg }))
            }
            session = data as unknown as KoreSessionResponse
        } catch (e) {
            if (gen !== genRef.current) return
            return fail(t('drive_thru.kore_err_token', { message: e instanceof Error ? e.message : String(e) }))
        } finally {
            window.clearTimeout(sessionFetchTimer)
            if (sessionReqAbortRef.current === sessionCtrl) sessionReqAbortRef.current = null
        }
        sessionRef.current = session
        if (session.voiceName) {
            activeSessionVoiceRef.current = parseKoreVoiceName(session.voiceName)
        }
        menuRef.current = Array.isArray(session.menu) ? session.menu : []
        knowledgeRef.current = Array.isArray(session.knowledge) ? session.knowledge : []
        toolBehaviorRef.current = extractToolBehaviors(session.setup)
        setSessionStore(session.store)

        // 5) WebSocket con Gemini Live (endpoint constrained + access_token) con reconexión transparente
        setPhase('connecting')
        openSessionWebSocket(session, gen, false, fail)
    }

    const endSession = () => {
        if (phase === 'idle' || phase === 'ended' || phase === 'error') return
        void finishSession()
    }

    const toggleMic = () => {
        const next = !micEnabledRef.current
        micEnabledRef.current = next
        setMicEnabled(next)
        streamRef.current?.getAudioTracks().forEach(track => { track.enabled = next })
        if (!next) {
            meterLevelRef.current = 0
            if (meterRef.current) meterRef.current.style.width = '0%'
            if (liveRef.current) sendJson({ realtimeInput: { audioStreamEnd: true } })
        }
    }

    const toggleNoiseGate = () => {
        setNoiseGateEnabled(prev => {
            const next = !prev
            noiseGateRef.current.setEnabled(next)
            if (!next) {
                noiseGatedRef.current = false
                setNoiseGatedNow(false)
            }
            return next
        })
    }

    const startPttTalk = useCallback(() => {
        if (!liveRef.current || micModeRef.current !== 'ptt' || pttTalkingRef.current) return
        streamRef.current?.getAudioTracks().forEach(track => { track.enabled = true })
        pttTalkingRef.current = true
        setPttTalking(true)
        noiseGateRef.current.reset()
        initialGreetingPendingRef.current = false
        koreTurnFirstAudioRecordedRef.current = false
        fastClipSuppressedTurnRef.current = false
        if (!holdSuppressedCurrentTurnRef.current && !cashierTakeoverActiveRef.current) {
            suppressGeminiTurnAudioRef.current = false
        }
        if (playbackRef.current?.isActive || koreModelStreamingRef.current) {
            const wasLocalFastClip = localFastClipStartedAtRef.current > 0
            if (!wasLocalFastClip) {
                pendingLiveBargeInUntilMsRef.current = performance.now() + KORE_LIVE_BARGE_IN_RTT_SHIELD_MS
            }
            localFastClipStartedAtRef.current = 0
            koreModelStreamingRef.current = false
            lastModelAudioChunkMsRef.current = 0
            playbackRef.current?.clear()
            finalizeSpeech('kore')
            if (!koreTurnInterruptedRef.current) {
                koreTurnInterruptedRef.current = true
                bargeInCountRef.current += 1
                setBargeInCount(bargeInCountRef.current)
            }
        }
    }, [])

    const stopPttTalk = useCallback(() => {
        if (!pttTalkingRef.current) return
        pttTalkingRef.current = false
        setPttTalking(false)
        meterLevelRef.current = 0
        if (meterRef.current) meterRef.current.style.width = '0%'
        if (liveRef.current) {
            lastCustomerVoiceMsRef.current = performance.now()
            koreTurnFirstAudioRecordedRef.current = false
            sendJson({ realtimeInput: { audioStreamEnd: true } })
        }
    }, [])

    const switchMicMode = (nextMode: KoreMicMode) => {
        if (micModeRef.current === nextMode) return
        micModeRef.current = nextMode
        setMicMode(nextMode)
        if (nextMode === 'ptt') {
            pttTalkingRef.current = false
            setPttTalking(false)
            micEnabledRef.current = true
            setMicEnabled(true)
            streamRef.current?.getAudioTracks().forEach(track => { track.enabled = true })
            meterLevelRef.current = 0
            if (meterRef.current) meterRef.current.style.width = '0%'
            if (liveRef.current) sendJson({ realtimeInput: { audioStreamEnd: true } })
        } else {
            pttTalkingRef.current = false
            setPttTalking(false)
            micEnabledRef.current = true
            setMicEnabled(true)
            streamRef.current?.getAudioTracks().forEach(track => { track.enabled = true })
        }
    }

    // Barra espaciadora para Push-to-Talk (sin interferir con inputs/textareas/selects)
    useEffect(() => {
        const isEditableTarget = (target: EventTarget | null): boolean => {
            if (!(target instanceof HTMLElement)) return false
            if (target.isContentEditable) return true
            const tag = target.tagName
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
            if (tag === 'BUTTON' && target.dataset.pttButton !== 'true') return true
            return false
        }
        const onKeyDown = (ev: KeyboardEvent) => {
            if (ev.code !== 'Space' || !liveRef.current || micModeRef.current !== 'ptt') return
            if (isEditableTarget(ev.target)) return
            ev.preventDefault()
            if (!ev.repeat) startPttTalk()
        }
        const onKeyUp = (ev: KeyboardEvent) => {
            if (ev.code !== 'Space' || micModeRef.current !== 'ptt') return
            if (pttTalkingRef.current) {
                ev.preventDefault()
                stopPttTalk()
            }
        }
        const onBlur = () => stopPttTalk()
        window.addEventListener('keydown', onKeyDown)
        window.addEventListener('keyup', onKeyUp)
        window.addEventListener('blur', onBlur)
        return () => {
            window.removeEventListener('keydown', onKeyDown)
            window.removeEventListener('keyup', onKeyUp)
            window.removeEventListener('blur', onBlur)
        }
    }, [startPttTalk, stopPttTalk])

    // ─────────────────────────────────────────────
    // Desmontaje / cierre de pestaña: limpieza total + guardado "abandonada"
    // ─────────────────────────────────────────────
    const saveOnExitRef = useRef<(isPageUnload: boolean) => void>(() => undefined)
    saveOnExitRef.current = (isPageUnload: boolean) => {
        if (savedSessionRef.current) return
        const payload = pendingSavePayloadRef.current ?? buildSavePayload()
        if (!payload) return
        savedSessionRef.current = true
        startedAtRef.current = null
        pendingSavePayloadRef.current = null
        try {
            const headers = getAuthHeaders()
            if (!isPageUnload) {
                // Desmontaje interno de React/SPA (ej. cambio de pestaña UI): fetch estándar sin límite de 64 KiB
                void fetch('/api/drive-thru/kore/sessions', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(payload),
                }).catch(() => undefined)
                return
            }
            // Cierre/recarga de pestaña: medir BYTES UTF-8 reales para cumplir tope 64 KiB de Chromium keepalive
            const serialized = serializeKoreSavePayloadForKeepalive(payload, 60_000)
            void fetch('/api/drive-thru/kore/sessions', {
                method: 'POST',
                headers,
                body: serialized.body,
                keepalive: serialized.fitsKeepalive,
            }).catch(() => {
                void fetch('/api/drive-thru/kore/sessions', {
                    method: 'POST',
                    headers,
                    body: serialized.body,
                }).catch(() => undefined)
            })
        } catch { /* noop */ }
    }
    const teardownRef = useRef<() => void>(() => undefined)
    teardownRef.current = () => {
        if (postSaveLearnTimerRef.current !== null) {
            window.clearTimeout(postSaveLearnTimerRef.current)
            postSaveLearnTimerRef.current = null
        }
        fastClipsAbortRef.current?.abort()
        fastClipsAbortRef.current = null
        stopFastClipPreview(true)
        teardownMedia()
    }

    const onHeadsetTalkSignalRef = useRef<(active: boolean) => void>(() => undefined)
    onHeadsetTalkSignalRef.current = (active: boolean) => {
        handlePhysicalCashierVoiceChange(active, 'headset_signal')
    }
    const onVehiclePresenceSignalRef = useRef<(present: boolean) => void>(() => undefined)
    onVehiclePresenceSignalRef.current = (present: boolean) => {
        if (!mountedRef.current) return
        const prev = prevVehiclePresentRef.current
        prevVehiclePresentRef.current = present
        setVehiclePresentAtJ1(present)
        const action = resolveJ1VehiclePresenceAction({
            prev,
            present,
            phase: phaseRef.current,
            isEnding: endingRef.current,
            isStarting: startingSessionRef.current,
        })
        if (action === 'start') {
            pendingAutoStartOnVehicleRef.current = false
            void startSession({ autoVehicleArrival: true })
        } else if (action === 'queue_start') {
            pendingAutoStartOnVehicleRef.current = true
        } else if (action === 'finish') {
            pendingAutoStartOnVehicleRef.current = false
            void finishSession()
        } else if (action === 'clear_queued') {
            pendingAutoStartOnVehicleRef.current = false
        }
    }

    useEffect(() => {
        setSerialSupported(isKoreWebSerialSupported())
        void refreshAudioInputDevices()
        const sigMon = new KoreHeadsetSignalMonitor({
            shortcutKey: 'F9',
            lane: laneAudioChannelRef.current === 'right' ? 2 : 1,
            onHeadsetTalkChange: active => {
                onHeadsetTalkSignalRef.current(active)
            },
            onVehiclePresenceChange: present => {
                onVehiclePresenceSignalRef.current(present)
            },
            onSerialStatusChange: (connected, errMsg) => {
                if (!mountedRef.current) return
                setSerialConnected(connected)
                if (connected) {
                    serialReconnectAttemptsRef.current = 0
                    if (serialReconnectTimerRef.current !== null) {
                        window.clearTimeout(serialReconnectTimerRef.current)
                        serialReconnectTimerRef.current = null
                    }
                    return
                }
                setVehiclePresentAtJ1(null)
                prevVehiclePresentRef.current = null
                if (errMsg) {
                    setNotice(tRef.current('drive_thru.kore_cashier_cfg_serial_error', { message: errMsg }))
                    const scheduleSerialReconnect = () => {
                        if (serialReconnectAttemptsRef.current >= 3 || serialReconnectTimerRef.current !== null) return
                        serialReconnectAttemptsRef.current += 1
                        const delayMs = 2500 * serialReconnectAttemptsRef.current
                        serialReconnectTimerRef.current = window.setTimeout(() => {
                            serialReconnectTimerRef.current = null
                            if (!mountedRef.current) return
                            void headsetSignalMonitorRef.current?.tryAutoReconnectSerialPort().then(reconnected => {
                                if (!reconnected && mountedRef.current) {
                                    scheduleSerialReconnect()
                                }
                            })
                        }, delayMs)
                    }
                    scheduleSerialReconnect()
                }
            },
        })
        sigMon.attachKeyboard()
        headsetSignalMonitorRef.current = sigMon

        // Auto-conexión Web Serial (COM3 / J1) en arranque kiosco 24/7 sin clics:
        // Carril 1 ('left'/'both') reclama COM3 de inmediato; Carril 2 ('right') espera 450 ms para recibirlo por BroadcastChannel sin pelea de puerto.
        let initialAutoConnectTimer: number | null = null
        let serialWatchdogTimer: number | null = null
        if (isKoreWebSerialSupported()) {
            const initialDelayMs = laneAudioChannelRef.current === 'right' ? 950 : 120
            initialAutoConnectTimer = window.setTimeout(() => {
                initialAutoConnectTimer = null
                if (!mountedRef.current || sigMon.isRemoteSerialBridged || sigMon.isSerialConnected) return
                void sigMon.tryAutoReconnectSerialPort()
            }, initialDelayMs)
            serialWatchdogTimer = window.setInterval(() => {
                if (!mountedRef.current || sigMon.isSerialConnected) return
                if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
                void sigMon.tryAutoReconnectSerialPort()
            }, 6000)
        }

        return () => {
            if (initialAutoConnectTimer !== null) {
                window.clearTimeout(initialAutoConnectTimer)
                initialAutoConnectTimer = null
            }
            if (serialWatchdogTimer !== null) {
                window.clearInterval(serialWatchdogTimer)
                serialWatchdogTimer = null
            }
            if (serialReconnectTimerRef.current !== null) {
                window.clearTimeout(serialReconnectTimerRef.current)
                serialReconnectTimerRef.current = null
            }
            sigMon.stop()
            headsetSignalMonitorRef.current = null
        }
    }, [refreshAudioInputDevices])

    useEffect(() => {
        mountedRef.current = true
        const onBeforeUnload = (ev: BeforeUnloadEvent) => {
            if (liveRef.current || (!savedSessionRef.current && pendingSavePayloadRef.current !== null)) {
                ev.preventDefault()
                ev.returnValue = ''
            }
        }
        const onPageHide = () => {
            if (!savedSessionRef.current && (startedAtRef.current !== null || pendingSavePayloadRef.current !== null)) {
                saveOnExitRef.current(true)
            }
            genRef.current += 1
            teardownRef.current()
            headsetSignalMonitorRef.current?.stop()
        }
        window.addEventListener('beforeunload', onBeforeUnload)
        window.addEventListener('pagehide', onPageHide)
        return () => {
            mountedRef.current = false
            window.removeEventListener('beforeunload', onBeforeUnload)
            window.removeEventListener('pagehide', onPageHide)
            historyAbortRef.current?.abort()
            if (!savedSessionRef.current && (startedAtRef.current !== null || pendingSavePayloadRef.current !== null)) {
                saveOnExitRef.current(false)
            }
            genRef.current += 1
            teardownRef.current()
        }
    }, [])

    // ─────────────────────────────────────────────
    // Derivados de UI
    // ─────────────────────────────────────────────
    const totals = useMemo(
        () =>
            computeKoreTotals(order, sessionStore?.taxRatePct ?? 0, {
                applyTacoTuesday: true,
                ...(startedAtRef.current !== null ? { now: new Date(startedAtRef.current) } : {}),
            }),
        [order, sessionStore, phase]
    )
    const fastClipCatalogRows = useMemo(
        () => buildKoreFastClipCatalogRows(selectedStore?.id ?? 0, fastClipsMapRef.current),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [selectedStore?.id, fastClipsVersion]
    )
    const filteredFastClipRows = useMemo(
        () => filterKoreFastClipCatalogRows(fastClipCatalogRows, fastClipsCategory, fastClipsSearch),
        [fastClipCatalogRows, fastClipsCategory, fastClipsSearch]
    )
    const fastClipCategoryTabs: { id: KoreFastClipCatalogFilter; labelKey: string; count: number }[] = useMemo(() => {
        const countOf = (grp: KoreFastClipCatalogGroup) => fastClipCatalogRows.filter(r => r.group === grp).length
        return [
            { id: 'all', labelKey: 'drive_thru.kore_fast_clips_cat_all', count: fastClipCatalogRows.length },
            { id: 'greeting', labelKey: 'drive_thru.kore_fast_clips_cat_greeting', count: countOf('greeting') },
            { id: 'item_ack', labelKey: 'drive_thru.kore_fast_clips_cat_item_ack', count: countOf('item_ack') },
            { id: 'clarify', labelKey: 'drive_thru.kore_fast_clips_cat_clarify', count: countOf('clarify') },
            { id: 'modifiers', labelKey: 'drive_thru.kore_fast_clips_cat_modifiers', count: countOf('modifiers') },
            { id: 'ops', labelKey: 'drive_thru.kore_fast_clips_cat_ops', count: countOf('ops') },
            { id: 'sendoff', labelKey: 'drive_thru.kore_fast_clips_cat_sendoff', count: countOf('sendoff') },
        ]
    }, [fastClipCatalogRows])
    const customerDisplayName = useMemo(() => {
        if (sessionStore?.customerName) return sessionStore.customerName
        if (!selectedStore) return null
        return formatCustomerStoreName({ id: selectedStore.id, name: selectedStore.name, code: selectedStore.code }, lang)
    }, [sessionStore, selectedStore, lang])
    const remainingSec = Math.max(0, KORE_SESSION_CAP_SEC - elapsedSec)

    const statusInfo = (() => {
        switch (phase) {
            case 'requesting': return { label: t('drive_thru.kore_status_requesting'), cls: 'bg-sky-100 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300', icon: <Loader2 size={14} className="animate-spin" /> }
            case 'connecting': return { label: t('drive_thru.kore_status_connecting'), cls: 'bg-sky-100 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300', icon: <Loader2 size={14} className="animate-spin" /> }
            case 'live':
                if (cashierTakeoverActive) {
                    return {
                        label: t('drive_thru.kore_status_cashier_takeover'),
                        cls: 'bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-200 ring-1 ring-amber-400/70',
                        icon: <Headphones size={14} className="animate-pulse text-amber-600 dark:text-amber-400" />,
                    }
                }
                if (koreSpeaking) return { label: t('drive_thru.kore_status_speaking'), cls: 'bg-violet-100 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300', icon: <Volume2 size={14} className="animate-pulse" /> }
                if (micMode === 'ptt') {
                    return pttTalking
                        ? { label: t('drive_thru.kore_status_ptt_talking'), cls: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300', icon: <Radio size={14} className="animate-pulse" /> }
                        : { label: t('drive_thru.kore_status_ptt_ready'), cls: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300', icon: <Mic size={14} /> }
                }
                if (!micEnabled) return { label: t('drive_thru.kore_status_muted'), cls: 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300', icon: <MicOff size={14} /> }
                return { label: t('drive_thru.kore_status_listening'), cls: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300', icon: <Radio size={14} className="animate-pulse" /> }
            case 'ending': return { label: t('drive_thru.kore_status_ending'), cls: 'bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300', icon: <Loader2 size={14} className="animate-spin" /> }
            case 'ended': return { label: t('drive_thru.kore_status_ended'), cls: 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300', icon: <PhoneOff size={14} /> }
            case 'error': return { label: t('drive_thru.kore_status_error'), cls: 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300', icon: <AlertTriangle size={14} /> }
            default: return { label: t('drive_thru.kore_status_idle'), cls: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300', icon: <Bot size={14} /> }
        }
    })()

    const outcomeBadge = (outcome: string | null) => {
        if (outcome === 'confirmed') return <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">{t('drive_thru.kore_outcome_confirmed')}</span>
        if (outcome === 'cancelled') return <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300">{t('drive_thru.kore_outcome_cancelled')}</span>
        return <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300">{t('drive_thru.kore_outcome_abandoned')}</span>
    }

    const dateFmt = useMemo(
        () => new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'es-MX', {
            timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
        }),
        [language]
    )

    // ─────────────────────────────────────────────
    // Emisor en vivo (Supabase Realtime Broadcast -> Pantalla Completa Cajera, 0 escrituras DB)
    // ─────────────────────────────────────────────
    const localLaneNum = resolveKoreLaneNumberFromAudioChannel(laneAudioChannel)
    const broadcastStoreId = selectedStore?.id ?? storeId
    const broadcastStoreName = selectedStore?.name ?? ''
    const liveBroadcastChannelRef = useRef<ReturnType<ReturnType<typeof createClient>['channel']> | null>(null)
    const liveBroadcastReadyRef = useRef(false)
    const latestBroadcastSnapshotRef = useRef<KoreLiveBroadcastSnapshot | null>(null)
    const broadcastThrottleTimerRef = useRef<number | null>(null)
    const lastBroadcastOrderSigRef = useRef<string>('')
    const startSessionRemoteRef = useRef(startSession)
    startSessionRemoteRef.current = startSession
    const finishSessionRemoteRef = useRef(finishSession)
    finishSessionRemoteRef.current = finishSession
    const manualTakeoverRemoteRef = useRef(handleManualCashierTakeover)
    manualTakeoverRemoteRef.current = handleManualCashierTakeover
    const releaseTakeoverRemoteRef = useRef(releaseCashierTakeoverToKore)
    releaseTakeoverRemoteRef.current = releaseCashierTakeoverToKore

    const currentBroadcastSnapshot = useMemo(
        () =>
            buildKoreLiveBroadcastSnapshot({
                storeId: broadcastStoreId,
                storeName: broadcastStoreName,
                customerStoreName: customerDisplayName,
                laneNum: localLaneNum,
                phase,
                order,
                totals,
                taxRatePct: sessionStore?.taxRatePct ?? null,
                taxIsEstimate: sessionStore?.taxIsEstimate ?? true,
                transcript,
                interimText,
                vehiclePresent: vehiclePresentAtJ1,
                koreSpeaking,
                cashierTakeoverActive,
                elapsedSec,
                resetKey,
            }),
        [
            broadcastStoreId,
            broadcastStoreName,
            customerDisplayName,
            localLaneNum,
            phase,
            order,
            totals,
            sessionStore?.taxRatePct,
            sessionStore?.taxIsEstimate,
            transcript,
            interimText,
            vehiclePresentAtJ1,
            koreSpeaking,
            cashierTakeoverActive,
            elapsedSec,
            resetKey,
        ]
    )
    latestBroadcastSnapshotRef.current = currentBroadcastSnapshot

    useEffect(() => {
        if (!isLocalHostActive || !broadcastStoreId) {
            liveBroadcastReadyRef.current = false
            liveBroadcastChannelRef.current = null
            return
        }
        let cancelled = false
        let subscribeGen = 0
        let reconnectAttempt = 0
        let reconnectTimerId: number | null = null
        const supabase = createClient()
        const channelName = buildKoreLiveLaneChannelName(broadcastStoreId, localLaneNum)
        let activeChannel: ReturnType<typeof supabase.channel> | null = null

        const clearReconnectTimer = () => {
            if (reconnectTimerId !== null) {
                window.clearTimeout(reconnectTimerId)
                reconnectTimerId = null
            }
        }

        const teardownActiveChannel = () => {
            liveBroadcastReadyRef.current = false
            liveBroadcastChannelRef.current = null
            if (activeChannel) {
                const ch = activeChannel
                activeChannel = null
                void supabase.removeChannel(ch)
            }
        }

        const scheduleReconnect = () => {
            if (cancelled || reconnectTimerId !== null) return
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
            const baseMs = Math.min(15_000, 1500 * Math.pow(2, reconnectAttempt))
            const delayMs = Math.min(15_000, Math.round(baseMs + Math.random() * 350))
            reconnectAttempt = Math.min(6, reconnectAttempt + 1)
            reconnectTimerId = window.setTimeout(() => {
                reconnectTimerId = null
                if (!cancelled) connectChannel()
            }, delayMs)
        }

        const connectChannel = () => {
            if (cancelled) return
            clearReconnectTimer()
            teardownActiveChannel()
            const myGen = ++subscribeGen
            const channel = supabase.channel(channelName, {
                config: { broadcast: { self: false } },
            })
            activeChannel = channel
            liveBroadcastChannelRef.current = channel

            channel
                .on('broadcast', { event: KORE_LIVE_BROADCAST_EVENT_REQUEST }, () => {
                    if (cancelled || myGen !== subscribeGen || !liveBroadcastReadyRef.current || !latestBroadcastSnapshotRef.current) return
                    void channel.send({
                        type: 'broadcast',
                        event: KORE_LIVE_BROADCAST_EVENT_SNAPSHOT,
                        payload: latestBroadcastSnapshotRef.current,
                    })
                })
                .on('broadcast', { event: KORE_LIVE_BROADCAST_EVENT_CONTROL }, (msg: { payload?: unknown }) => {
                    if (cancelled || myGen !== subscribeGen) return
                    const ctrl = msg?.payload as KoreLiveControlPayload | undefined
                    if (!ctrl || ctrl.storeId !== broadcastStoreId || ctrl.laneNum !== localLaneNum) return
                    if (ctrl.action === 'start') {
                        const p = phaseRef.current
                        if (p === 'idle' || p === 'ended' || p === 'error') {
                            void startSessionRemoteRef.current({ autoVehicleArrival: true })
                        }
                    } else if (ctrl.action === 'stop') {
                        const p = phaseRef.current
                        if (p === 'live' || p === 'connecting' || p === 'requesting') {
                            void finishSessionRemoteRef.current()
                        }
                    } else if (ctrl.action === 'takeover') {
                        if (phaseRef.current === 'live') {
                            manualTakeoverRemoteRef.current()
                        }
                    } else if (ctrl.action === 'release_takeover') {
                        if (phaseRef.current === 'live') {
                            releaseTakeoverRemoteRef.current()
                        }
                    }
                })
                .subscribe(status => {
                    if (cancelled || myGen !== subscribeGen) return
                    if (status === 'SUBSCRIBED') {
                        reconnectAttempt = 0
                        liveBroadcastReadyRef.current = true
                        if (latestBroadcastSnapshotRef.current) {
                            void channel.send({
                                type: 'broadcast',
                                event: KORE_LIVE_BROADCAST_EVENT_SNAPSHOT,
                                payload: latestBroadcastSnapshotRef.current,
                            })
                        }
                    } else if (status === 'CHANNEL_ERROR' || status === 'CLOSED' || status === 'TIMED_OUT') {
                        teardownActiveChannel()
                        scheduleReconnect()
                    }
                })
        }

        const handleWakeOrOnline = () => {
            if (cancelled) return
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
            if (!liveBroadcastReadyRef.current || !activeChannel) {
                reconnectAttempt = 0
                connectChannel()
            } else if (latestBroadcastSnapshotRef.current) {
                void activeChannel.send({
                    type: 'broadcast',
                    event: KORE_LIVE_BROADCAST_EVENT_SNAPSHOT,
                    payload: latestBroadcastSnapshotRef.current,
                })
            }
        }

        connectChannel()
        if (typeof window !== 'undefined') {
            window.addEventListener('online', handleWakeOrOnline)
        }
        if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', handleWakeOrOnline)
        }

        // Latido ligero de presencia cada 15 s (solo cuando pestaña visible, 0 escrituras DB) para que tabletas espejo detecten al instante la Mini PC
        const presenceIntervalId = window.setInterval(() => {
            if (cancelled) return
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
            if (!liveBroadcastReadyRef.current || !activeChannel) {
                if (reconnectTimerId === null) {
                    scheduleReconnect()
                }
                return
            }
            if (!latestBroadcastSnapshotRef.current) return
            void activeChannel.send({
                type: 'broadcast',
                event: KORE_LIVE_BROADCAST_EVENT_SNAPSHOT,
                payload: latestBroadcastSnapshotRef.current,
            })
        }, 15_000)

        return () => {
            cancelled = true
            clearReconnectTimer()
            window.clearInterval(presenceIntervalId)
            if (typeof window !== 'undefined') {
                window.removeEventListener('online', handleWakeOrOnline)
            }
            if (typeof document !== 'undefined') {
                document.removeEventListener('visibilitychange', handleWakeOrOnline)
            }
            if (broadcastThrottleTimerRef.current !== null) {
                window.clearTimeout(broadcastThrottleTimerRef.current)
                broadcastThrottleTimerRef.current = null
            }
            teardownActiveChannel()
        }
    }, [isLocalHostActive, broadcastStoreId, localLaneNum])

    useEffect(() => {
        if (!isLocalHostActive || !liveBroadcastReadyRef.current || !liveBroadcastChannelRef.current) return
        const structuralSig = [
            phase,
            order.version,
            order.status,
            order.lines.length,
            (order as { expectedSubOrders?: number }).expectedSubOrders ?? 1,
            (order as { activeSubOrder?: number }).activeSubOrder ?? 1,
            transcript.length,
            vehiclePresentAtJ1,
            cashierTakeoverActive,
            resetKey,
        ].join('|')
        const isStructuralChange = structuralSig !== lastBroadcastOrderSigRef.current
        lastBroadcastOrderSigRef.current = structuralSig

        const emitNow = () => {
            if (!liveBroadcastReadyRef.current || !liveBroadcastChannelRef.current || !latestBroadcastSnapshotRef.current) return
            void liveBroadcastChannelRef.current.send({
                type: 'broadcast',
                event: KORE_LIVE_BROADCAST_EVENT_SNAPSHOT,
                payload: latestBroadcastSnapshotRef.current,
            })
        }

        if (isStructuralChange) {
            if (broadcastThrottleTimerRef.current !== null) {
                window.clearTimeout(broadcastThrottleTimerRef.current)
                broadcastThrottleTimerRef.current = null
            }
            emitNow()
            return
        }

        if (broadcastThrottleTimerRef.current === null) {
            broadcastThrottleTimerRef.current = window.setTimeout(() => {
                broadcastThrottleTimerRef.current = null
                emitNow()
            }, 140)
        }
    }, [isLocalHostActive, currentBroadcastSnapshot, phase, order.version, order.status, order.lines.length, transcript.length, vehiclePresentAtJ1, cashierTakeoverActive, resetKey])

    // ─────────────────────────────────────────────
    // Render
    // ─────────────────────────────────────────────
    return (
        <div className="space-y-3" data-teg-live-sim={isBusy ? 'true' : 'false'}>
            <KoreCashierFullscreenBoard
                open={cashierFullscreenOpen}
                onClose={() => setCashierFullscreenOpen(false)}
                storeId={broadcastStoreId}
                storeName={broadcastStoreName}
                customerStoreName={customerDisplayName}
                defaultLaneNum={localLaneNum}
                localPhase={phase}
                localOrder={order}
                localTotals={totals}
                localTaxRatePct={sessionStore?.taxRatePct ?? null}
                localTaxIsEstimate={sessionStore?.taxIsEstimate ?? true}
                localTranscript={transcript}
                localInterimText={interimText}
                localVehiclePresent={vehiclePresentAtJ1}
                localKoreSpeaking={koreSpeaking}
                localCashierTakeoverActive={cashierTakeoverActive}
                localElapsedSec={elapsedSec}
                localResetKey={resetKey}
                isLocalHostActive={isLocalHostActive}
                onLocalStartSession={() => void startSession({ autoVehicleArrival: true })}
                onLocalStopSession={() => void finishSession()}
                onLocalCashierTakeover={handleManualCashierTakeover}
                onLocalReleaseCashierTakeover={releaseCashierTakeoverToKore}
                localStartDisabled={!selectedStore}
            />
            {/* Selector de motor en simulador web (kiosco de tienda siempre mantiene el tablero de caja) */}
            {!kioskMode && (
                <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-1.5 inline-flex items-center gap-1 shadow-2xs">
                    <button
                        type="button"
                        onClick={() => setSimEngine('native')}
                        className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-colors cursor-pointer ${
                            simEngine === 'native'
                                ? 'bg-red-600 text-white shadow-2xs'
                                : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                        }`}
                    >
                        {t('drive_thru.kore_native_sim_tab_real')}
                    </button>
                    <button
                        type="button"
                        onClick={() => setSimEngine('legacy')}
                        className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-colors cursor-pointer ${
                            simEngine === 'legacy'
                                ? 'bg-slate-700 text-white shadow-2xs'
                                : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                        }`}
                    >
                        {t('drive_thru.kore_native_sim_tab_legacy')}
                    </button>
                </div>
            )}
            {!kioskMode && simEngine === 'native' ? (
                <KoreNativeSimulatorPanel
                    stores={stores}
                    selectedStoreId={storeId}
                    onSelectStoreId={(id) => {
                        storeTouchedByUserRef.current = true
                        setStoreId(id)
                    }}
                    onSessionSaved={() => setLearningRefreshKey((k) => k + 1)}
                />
            ) : (
            <>
            {/* Barra compacta Kiosco (?kiosk=1): deja el Ticket en Vivo arriba sin scroll */}
            {kioskMode && (
                <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 px-3.5 py-2.5 flex items-center justify-between gap-2 flex-wrap shadow-2xs">
                    <div className="flex items-center gap-2 flex-wrap min-w-0">
                        <span
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-extrabold border ${
                                laneAudioChannel === 'left'
                                    ? 'bg-sky-100 dark:bg-sky-950/70 text-sky-900 dark:text-sky-200 border-sky-300 dark:border-sky-700'
                                    : laneAudioChannel === 'right'
                                        ? 'bg-amber-100 dark:bg-amber-950/70 text-amber-950 dark:text-amber-200 border-amber-300 dark:border-amber-700'
                                        : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                            }`}
                        >
                            <Radio size={12} className="shrink-0" />
                            <span>
                                {laneAudioChannel === 'left'
                                    ? t('dtManual.dualLaneBadgeLeft')
                                    : laneAudioChannel === 'right'
                                        ? t('dtManual.dualLaneBadgeRight')
                                        : t('dtManual.dualLaneBadgeStandard')}
                            </span>
                        </span>
                        <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold ${statusInfo.cls}`}>
                            {statusInfo.icon}
                            <span>{statusInfo.label}</span>
                        </span>
                        <span
                            className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold border ${
                                serialConnected
                                    ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                                    : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-700'
                            }`}
                        >
                            <Car size={12} className="shrink-0" />
                            <span>
                                {vehiclePresentAtJ1
                                    ? t('dtManual.kioskCarDetected')
                                    : serialConnected
                                        ? t('dtManual.kioskSerialOnline')
                                        : t('dtManual.kioskSerialOffline')}
                            </span>
                        </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                        {!isBusy ? (
                            <button
                                type="button"
                                onClick={() => void startSession()}
                                disabled={!selectedStore}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold transition-colors disabled:opacity-50 cursor-pointer"
                            >
                                <PhoneCall size={14} />
                                <span>{t('drive_thru.kore_start')}</span>
                            </button>
                        ) : (
                            <button
                                type="button"
                                onClick={() => void finishSession()}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold transition-colors cursor-pointer"
                            >
                                <PhoneOff size={14} />
                                <span>{t('drive_thru.kore_stop')}</span>
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={() => setCashierFullscreenOpen(true)}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-bold bg-white dark:bg-slate-900 border border-red-300 dark:border-red-700 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40 transition-colors cursor-pointer"
                        >
                            <Maximize2 size={13} />
                            <span>{t('drive_thru.kore_cashier_fs_open_short')}</span>
                        </button>
                        <button
                            type="button"
                            onClick={() => setKioskConfigOpen(v => !v)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                        >
                            <Wrench size={13} className="text-slate-500" />
                            <span>{kioskConfigOpen ? t('dtManual.kioskHideControls') : t('dtManual.kioskShowControls')}</span>
                            {kioskConfigOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                        </button>
                    </div>
                </div>
            )}

            {kioskMode && !kioskConfigOpen && error && (
                <div className="flex items-start gap-2 rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-sm text-rose-700 dark:text-rose-300">
                    <AlertTriangle size={16} className="shrink-0 mt-0.5" />
                    <span className="flex-1 break-words">{error}</span>
                    <button type="button" onClick={() => setError(null)} aria-label={t('drive_thru.kore_dismiss')} className="shrink-0 hover:opacity-70 cursor-pointer">
                        <X size={16} />
                    </button>
                </div>
            )}

            {(!kioskMode || kioskConfigOpen) && (
            <>
            {/* Badge de simulación (siempre visible) */}
            <div className="flex items-start gap-3 rounded-2xl border-2 border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 px-4 py-3">
                <ShieldAlert className="shrink-0 text-amber-600 dark:text-amber-400 mt-0.5" size={22} />
                <div>
                    <p className="text-sm sm:text-base font-black uppercase tracking-wide text-amber-800 dark:text-amber-300">{t('drive_thru.kore_sim_badge')}</p>
                    <p className="text-xs sm:text-sm text-amber-700 dark:text-amber-400/90">{t('drive_thru.kore_sim_badge_detail')}</p>
                </div>
            </div>

            {/* Controles */}
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 space-y-4">
                <div className="flex items-start justify-between gap-3 flex-wrap">
                    <div className="flex items-center gap-3">
                        <div className="p-2.5 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/60 rounded-xl">
                            <Bot size={22} />
                        </div>
                        <div>
                            <h2 className="text-lg font-black text-slate-900 dark:text-white">{t('drive_thru.kore_title')}</h2>
                            <p className="text-sm text-slate-500 dark:text-slate-400 max-w-2xl">{t('drive_thru.kore_subtitle')}</p>
                        </div>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap">
                        <span
                            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-extrabold border ${
                                laneAudioChannel === 'left'
                                    ? 'bg-sky-100 dark:bg-sky-950/70 text-sky-900 dark:text-sky-200 border-sky-300 dark:border-sky-700'
                                    : laneAudioChannel === 'right'
                                        ? 'bg-amber-100 dark:bg-amber-950/70 text-amber-950 dark:text-amber-200 border-amber-300 dark:border-amber-700'
                                        : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                            }`}
                        >
                            <Radio size={13} className="shrink-0" />
                            <span>
                                {laneAudioChannel === 'left'
                                    ? t('dtManual.dualLaneBadgeLeft')
                                    : laneAudioChannel === 'right'
                                        ? t('dtManual.dualLaneBadgeRight')
                                        : t('dtManual.dualLaneBadgeStandard')}
                            </span>
                        </span>
                        <button
                            type="button"
                            onClick={() => setCashierFullscreenOpen(true)}
                            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs sm:text-sm font-bold bg-red-600 hover:bg-red-700 text-white shadow-2xs transition-colors cursor-pointer"
                        >
                            <Maximize2 size={15} className="shrink-0" />
                            <span>{t('drive_thru.kore_cashier_fs_open_btn')}</span>
                        </button>
                        <Link
                            href="/drive-thru/manual-instalacion"
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs sm:text-sm font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                        >
                            <Wrench size={15} className="text-red-600 dark:text-red-400 shrink-0" />
                            <span>{t('dtManual.openManualBtn')}</span>
                        </Link>
                        <span className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs sm:text-sm font-bold ${statusInfo.cls}`}>
                            {statusInfo.icon}
                            {statusInfo.label}
                        </span>
                    </div>
                </div>

                <KoreNativeControlCard
                    storeId={selectedStore ? selectedStore.id : storeId}
                    laneNum={resolveKoreLaneNumberFromAudioChannel(laneAudioChannel)}
                    onSelectStore={nextStoreId => {
                        storeTouchedByUserRef.current = true
                        setStoreId(nextStoreId)
                    }}
                />

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
                    <div>
                        <label htmlFor="kore-store" className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">{t('drive_thru.kore_store')}</label>
                        <select
                            id="kore-store"
                            value={selectedStore ? selectedStore.id : ''}
                            disabled={isBusy || !hasDtAccess}
                            onChange={e => {
                                storeTouchedByUserRef.current = true
                                setStoreId(Number(e.target.value))
                            }}
                            className="w-full px-3 py-2 text-sm border border-slate-300 dark:border-slate-600 rounded-xl bg-white dark:bg-slate-800 text-slate-900 dark:text-white focus:ring-2 focus:ring-orange-500 outline-none disabled:opacity-60"
                        >
                            {hasDtAccess ? (
                                stores.map(s => (
                                    <option key={s.id} value={s.id}>{formatStoreDisplayName(s.name)}</option>
                                ))
                            ) : (
                                <option value="">{t('drive_thru.kore_no_dt_store_option')}</option>
                            )}
                        </select>
                    </div>
                    <div>
                        <span className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">{t('drive_thru.kore_language')}</span>
                        <div className="flex bg-slate-100 dark:bg-slate-800 rounded-xl p-1 gap-1">
                            {(['es', 'en'] as KoreLang[]).map(code => (
                                <button
                                    key={code}
                                    type="button"
                                    disabled={phase === 'requesting' || phase === 'connecting' || phase === 'ending'}
                                    onClick={() => handleManualLanguageSelect(code)}
                                    className={`flex-1 px-3 py-1.5 rounded-lg text-sm font-bold transition-all cursor-pointer disabled:opacity-60 ${
                                        lang === code
                                            ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm'
                                            : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
                                    }`}
                                >
                                    {code === 'es' ? t('drive_thru.kore_lang_es') : t('drive_thru.kore_lang_en')}
                                </button>
                            ))}
                        </div>
                    </div>
                    <div className="flex gap-2 lg:col-span-2">
                        {!isBusy ? (
                            <button
                                type="button"
                                onClick={() => void startSession()}
                                disabled={!selectedStore}
                                className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-gradient-to-r from-emerald-500 to-green-600 hover:from-emerald-600 hover:to-green-700 text-white font-black shadow-md shadow-emerald-500/20 transition-all active:scale-95 disabled:opacity-50 cursor-pointer"
                            >
                                <PhoneCall size={18} /> {t('drive_thru.kore_start')}
                            </button>
                        ) : (
                            <>
                                {micMode === 'ptt' ? (
                                    <button
                                        type="button"
                                        data-ptt-button="true"
                                        disabled={phase !== 'live'}
                                        onPointerDown={e => {
                                            e.preventDefault()
                                            try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* noop */ }
                                            startPttTalk()
                                        }}
                                        onPointerUp={e => {
                                            try { if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* noop */ }
                                            stopPttTalk()
                                        }}
                                        onPointerCancel={() => stopPttTalk()}
                                        className={`flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl font-black border-2 select-none touch-none transition-all disabled:opacity-50 cursor-pointer ${
                                            pttTalking
                                                ? 'bg-emerald-600 border-emerald-400 text-white shadow-lg shadow-emerald-500/30 scale-[0.99]'
                                                : 'bg-amber-50 dark:bg-amber-950/50 border-amber-400 dark:border-amber-600 text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/60'
                                        }`}
                                    >
                                        <Mic size={18} className={pttTalking ? 'animate-pulse' : ''} />
                                        <span className="truncate">{pttTalking ? t('drive_thru.kore_ptt_talking') : t('drive_thru.kore_ptt_hold')}</span>
                                    </button>
                                ) : (
                                    <button
                                        type="button"
                                        onClick={toggleMic}
                                        disabled={phase !== 'live'}
                                        className={`inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl font-bold border transition-all active:scale-95 disabled:opacity-50 cursor-pointer ${
                                            micEnabled
                                                ? 'bg-white dark:bg-slate-800 border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700'
                                                : 'bg-amber-100 dark:bg-amber-950/50 border-amber-300 dark:border-amber-700 text-amber-800 dark:text-amber-300'
                                        }`}
                                    >
                                        {micEnabled ? <MicOff size={18} /> : <Mic size={18} />}
                                        <span className="hidden sm:inline">{micEnabled ? t('drive_thru.kore_mic_pause') : t('drive_thru.kore_mic_resume')}</span>
                                    </button>
                                )}
                                <button
                                    type="button"
                                    onClick={endSession}
                                    disabled={phase === 'ending'}
                                    className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-gradient-to-r from-rose-500 to-red-600 hover:from-rose-600 hover:to-red-700 text-white font-black shadow-md shadow-rose-500/20 transition-all active:scale-95 disabled:opacity-60 cursor-pointer"
                                >
                                    {phase === 'ending' ? <Loader2 size={18} className="animate-spin" /> : <PhoneOff size={18} />}
                                    <span>{t('drive_thru.kore_end')}</span>
                                </button>
                            </>
                        )}
                    </div>
                </div>

                {/* Botón auto-activable de Cajera en Línea / Headset (A1) + respaldo manual */}
                {phase === 'live' && (
                    !cashierTakeoverActive ? (
                        <button
                            type="button"
                            onClick={handleManualCashierTakeover}
                            className="w-full flex items-center justify-between gap-3 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50/90 dark:bg-slate-800/70 hover:bg-amber-50 dark:hover:bg-amber-950/30 hover:border-amber-400 dark:hover:border-amber-600 px-3.5 py-2.5 text-left transition-all cursor-pointer group"
                        >
                            <div className="flex items-center gap-2.5 min-w-0">
                                <span className="p-2 rounded-lg bg-slate-200/80 dark:bg-slate-700 text-slate-700 dark:text-slate-200 group-hover:bg-amber-200/80 dark:group-hover:bg-amber-900/60 group-hover:text-amber-900 dark:group-hover:text-amber-200 transition-colors shrink-0">
                                    <Headphones size={18} />
                                </span>
                                <div className="min-w-0">
                                    <p className="text-xs sm:text-sm font-black text-slate-800 dark:text-slate-100 truncate">
                                        {t('drive_thru.kore_cashier_btn_ready')}
                                    </p>
                                    <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                        {t('drive_thru.kore_cashier_btn_ready_sub')}
                                    </p>
                                </div>
                            </div>
                            <span className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-[11px] font-bold text-emerald-700 dark:text-emerald-300">
                                <Radio size={12} className="animate-pulse" />
                                <span>{t('drive_thru.kore_cashier_cfg_badge_ready')}</span>
                            </span>
                        </button>
                    ) : (
                        <div className="w-full flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border-2 border-amber-400 dark:border-amber-500 bg-gradient-to-r from-amber-50 via-emerald-50 to-teal-50 dark:from-amber-950/60 dark:via-emerald-950/50 dark:to-teal-950/50 px-3.5 py-3 shadow-md shadow-amber-500/10">
                            <div className="flex items-start sm:items-center gap-2.5 min-w-0">
                                <span className="p-2 rounded-lg bg-amber-500 text-white shadow-sm shrink-0 animate-pulse">
                                    <Headphones size={18} />
                                </span>
                                <div className="min-w-0 space-y-1">
                                    <p className="text-xs sm:text-sm font-black text-amber-950 dark:text-amber-100 break-words">
                                        {t('drive_thru.kore_cashier_btn_active')}
                                    </p>
                                    <div className="flex items-center gap-2 flex-wrap">
                                        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold ${
                                            cashierSpeaking
                                                ? 'bg-emerald-600 text-white animate-pulse'
                                                : 'bg-white/80 dark:bg-slate-900/70 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-700'
                                        }`}>
                                            {cashierSpeaking ? t('drive_thru.kore_cashier_btn_active_talking') : t('drive_thru.kore_cashier_btn_active_listening')}
                                        </span>
                                        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-200/70 dark:bg-amber-900/60 text-amber-900 dark:text-amber-200">
                                            {t('drive_thru.kore_cashier_active_source_badge', {
                                                source: formatCashierSourceLabel(cashierTriggerSource),
                                            })}
                                        </span>
                                    </div>
                                </div>
                            </div>
                            <button
                                type="button"
                                onClick={releaseCashierTakeoverToKore}
                                className="shrink-0 inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs sm:text-sm font-black shadow-sm transition-all active:scale-95 cursor-pointer"
                            >
                                {t('drive_thru.kore_cashier_btn_release')}
                            </button>
                        </div>
                    )
                )}

                {/* Selector de voz (Kore / Zephyr / Aoede) + Ritmo de voz editable en vivo */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/60 px-3 py-2">
                        <div className="min-w-0">
                            <label
                                htmlFor="kore-voice-select"
                                className="text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5"
                            >
                                <Volume2 size={14} className="text-red-600 dark:text-red-400 shrink-0" />
                                <span>{t('drive_thru.kore_voice_label')}</span>
                            </label>
                            {voiceName !== 'Kore' && (
                                <span className="block text-[11px] text-amber-700 dark:text-amber-300 mt-0.5">
                                    {t('drive_thru.kore_voice_non_kore_clips_hint')}
                                </span>
                            )}
                        </div>
                        <select
                            id="kore-voice-select"
                            value={voiceName}
                            disabled={isBusy}
                            onChange={e => handleVoiceNameChange(e.target.value)}
                            className="w-full sm:w-auto sm:min-w-[210px] px-2.5 py-1.5 text-xs font-bold border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-red-500 disabled:opacity-60"
                        >
                            <option value="Kore">{t('drive_thru.kore_voice_opt_kore')}</option>
                            <option value="Zephyr">{t('drive_thru.kore_voice_opt_zephyr')}</option>
                            <option value="Aoede">{t('drive_thru.kore_voice_opt_aoede')}</option>
                        </select>
                    </div>

                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/60 px-3 py-2">
                        <div className="min-w-0">
                            <label
                                htmlFor="kore-voice-pace-select"
                                className="text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5"
                            >
                                <Gauge size={14} className="text-red-600 dark:text-red-400 shrink-0" />
                                <span>{t('drive_thru.kore_voice_pace_label')}</span>
                            </label>
                            <span className="block text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                                {t('drive_thru.kore_voice_pace_hint')}
                            </span>
                        </div>
                        <select
                            id="kore-voice-pace-select"
                            value={String(voicePace)}
                            onChange={e => handleVoicePaceChange(e.target.value)}
                            className="w-full sm:w-auto sm:min-w-[210px] px-2.5 py-1.5 text-xs font-bold border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-red-500"
                        >
                            <option value="1">{t('drive_thru.kore_voice_pace_normal')}</option>
                            <option value="1.06">{t('drive_thru.kore_voice_pace_brisk')}</option>
                            <option value="1.12">{t('drive_thru.kore_voice_pace_fast')}</option>
                        </select>
                    </div>
                </div>

                {/* Modo de voz (VAD vs Push-to-Talk) + Filtro anti-ruido */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 px-3 py-2 flex-wrap">
                        <span className="text-xs font-semibold text-slate-600 dark:text-slate-300 flex items-center gap-1.5">
                            <Mic size={14} className="text-violet-500" />
                            <span>{t('drive_thru.kore_mic_mode')}</span>
                        </span>
                        <div className="flex bg-white dark:bg-slate-900 rounded-lg p-0.5 gap-1 border border-slate-200 dark:border-slate-700">
                            {(['vad', 'ptt'] as KoreMicMode[]).map(m => (
                                <button
                                    key={m}
                                    type="button"
                                    onClick={() => switchMicMode(m)}
                                    className={`px-2.5 py-1 rounded-md text-xs font-bold transition-all cursor-pointer ${
                                        micMode === m
                                            ? 'bg-violet-600 text-white shadow-sm'
                                            : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                                    }`}
                                >
                                    {m === 'vad' ? t('drive_thru.kore_mode_vad') : t('drive_thru.kore_mode_ptt')}
                                </button>
                            ))}
                        </div>
                    </div>

                    <div className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 px-3 py-2 flex-wrap">
                        <div className="min-w-0">
                            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300 flex items-center gap-1.5">
                                <Sliders size={14} className="text-emerald-500 shrink-0" />
                                <span>{t('drive_thru.kore_noise_gate_label')}</span>
                                {noiseGateEnabled && noiseGatedNow && (
                                    <span className="px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950/70 text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                                        {t('drive_thru.kore_noise_gate_gated')}
                                    </span>
                                )}
                            </p>
                            <p className="text-[11px] text-slate-400 truncate">{t('drive_thru.kore_noise_gate_hint')}</p>
                        </div>
                        <button
                            type="button"
                            onClick={toggleNoiseGate}
                            className={`px-3 py-1 rounded-lg text-xs font-black transition-all cursor-pointer ${
                                noiseGateEnabled
                                    ? 'bg-emerald-600 text-white shadow-sm'
                                    : 'bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300'
                            }`}
                        >
                            {noiseGateEnabled ? t('drive_thru.kore_noise_gate_on') : t('drive_thru.kore_noise_gate_off')}
                        </button>
                    </div>
                </div>

                {/* Panel Dual-Lane Stereo Split (Carril 1 = Blanco L / HME J7 · Carril 2 = Rojo R / HME J16) */}
                <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 p-3 space-y-2.5">
                    <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-2.5">
                        <div className="min-w-0">
                            <p className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                                <Volume2 size={14} className="text-red-600 dark:text-red-400 shrink-0" />
                                <span>{t('dtManual.dualLaneSectionTitle')}</span>
                            </p>
                            <p className="text-[11px] text-slate-500 dark:text-slate-400">
                                {t('dtManual.dualLaneTabIsolatedHint')}
                            </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                            <select
                                id="kore-lane-channel"
                                aria-label={t('dtManual.dualLaneSectionTitle')}
                                value={laneAudioChannel}
                                disabled={isBusy}
                                onChange={e => handleLaneAudioChannelChange(e.target.value as KoreLaneAudioChannel)}
                                className="px-2.5 py-1.5 text-xs font-bold border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-red-500 disabled:opacity-60"
                            >
                                <option value="both">{t('dtManual.dualLaneOptStandard')}</option>
                                <option value="left">{t('dtManual.dualLaneOptLeft')}</option>
                                <option value="right">{t('dtManual.dualLaneOptRight')}</option>
                            </select>

                            <select
                                id="kore-output-channel"
                                aria-label={t('dtManual.dualLaneOutSelectLabel')}
                                value={outputChannelOverride ?? 'auto'}
                                onChange={e => handleOutputChannelOverrideChange(e.target.value)}
                                className="px-2.5 py-1.5 text-xs font-bold border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-red-500"
                            >
                                <option value="auto">{t('dtManual.dualLaneOutAuto')}</option>
                                <option value="left">{t('dtManual.dualLaneOutLeft')}</option>
                                <option value="right">{t('dtManual.dualLaneOutRight')}</option>
                                <option value="both">{t('dtManual.dualLaneOutBoth')}</option>
                            </select>

                            <button
                                type="button"
                                onClick={handlePlayLaneTestTone}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                            >
                                <Volume2 size={13} className="text-red-600 dark:text-red-400 shrink-0" />
                                <span>{t('dtManual.dualLaneTestToneBtn')}</span>
                            </button>

                            <button
                                type="button"
                                onClick={handleOpenCompanionLaneWindow}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-bold bg-red-600 hover:bg-red-700 text-white transition-colors cursor-pointer"
                            >
                                <ExternalLink size={13} className="shrink-0" />
                                <span>
                                    {laneAudioChannel === 'right'
                                        ? t('dtManual.dualLaneOpenLane1Btn')
                                        : t('dtManual.dualLaneOpenLane2Btn')}
                                </span>
                            </button>
                        </div>
                    </div>

                    {/* Medidor en vivo L (J7) vs R (J16) */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-0.5">
                        <div className="flex items-center gap-2">
                            <span className={`text-[11px] font-extrabold whitespace-nowrap ${laneAudioChannel === 'left' ? 'text-sky-700 dark:text-sky-300' : 'text-slate-500 dark:text-slate-400'}`}>
                                {t('dtManual.dualLaneMeterLeft')}
                            </span>
                            <div className="flex-1 h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                                <div
                                    ref={leftMeterBarRef}
                                    style={{ width: '0%' }}
                                    className="h-full bg-sky-500 transition-[width] duration-75"
                                />
                            </div>
                        </div>
                        <div className="flex items-center gap-2">
                            <span className={`text-[11px] font-extrabold whitespace-nowrap ${laneAudioChannel === 'right' ? 'text-amber-700 dark:text-amber-300' : 'text-slate-500 dark:text-slate-400'}`}>
                                {t('dtManual.dualLaneMeterRight')}
                            </span>
                            <div className="flex-1 h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                                <div
                                    ref={rightMeterBarRef}
                                    style={{ width: '0%' }}
                                    className="h-full bg-amber-500 transition-[width] duration-75"
                                />
                            </div>
                        </div>
                    </div>

                    {/* Alerta automática si Windows 11 entregó la Behringer en 1 solo canal mono (< 2 canales) */}
                    {(laneAudioChannel !== 'both' || cashierChannelId === KORE_STEREO_RIGHT_CHANNEL_ID) && detectedInputChannels !== null && detectedInputChannels < 2 && (
                        <div className="rounded-xl border border-amber-400 dark:border-amber-600 bg-amber-50 dark:bg-amber-950/40 p-2.5 flex items-start gap-2">
                            <AlertTriangle size={16} className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                            <div className="space-y-0.5">
                                <p className="text-xs font-extrabold text-amber-900 dark:text-amber-200">
                                    {t('dtManual.dualLaneMonoWarnTitle')}
                                </p>
                                <p className="text-[11px] text-amber-800 dark:text-amber-300 leading-relaxed">
                                    {t('dtManual.dualLaneMonoWarnSteps')}
                                </p>
                            </div>
                        </div>
                    )}
                </div>

                {/* Franja colapsable: Auto-detección física de Headset Cajera (HME J1 / Mic secundario / Estéreo R) */}
                <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 overflow-hidden">
                    <button
                        type="button"
                        onClick={() => {
                            const next = !showCashierConfig
                            setShowCashierConfig(next)
                            if (next) void refreshAudioInputDevices()
                        }}
                        className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left hover:bg-slate-100/80 dark:hover:bg-slate-800/80 transition-colors cursor-pointer"
                    >
                        <span className="flex items-center gap-2 text-xs font-bold text-slate-700 dark:text-slate-200 min-w-0">
                            <Headphones size={14} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
                            <span className="truncate">{t('drive_thru.kore_cashier_cfg_toggle')}</span>
                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${
                                serialConnected
                                    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/80 dark:text-emerald-300'
                                    : 'bg-slate-200/80 text-slate-600 dark:bg-slate-700 dark:text-slate-300'
                            }`}>
                                {serialConnected ? t('drive_thru.kore_cashier_cfg_serial_connected') : t('drive_thru.kore_cashier_cfg_badge_ready')}
                            </span>
                            {serialConnected && vehiclePresentAtJ1 !== null && (
                                <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${
                                    vehiclePresentAtJ1
                                        ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/80 dark:text-amber-300'
                                        : 'bg-slate-200/80 text-slate-600 dark:bg-slate-700 dark:text-slate-300'
                                }`}>
                                    {vehiclePresentAtJ1 ? t('drive_thru.kore_vehicle_present_j1') : t('drive_thru.kore_vehicle_waiting_j1')}
                                </span>
                            )}
                        </span>
                        {showCashierConfig ? <ChevronUp size={15} className="text-slate-400 shrink-0" /> : <ChevronDown size={15} className="text-slate-400 shrink-0" />}
                    </button>
                    {showCashierConfig && (
                        <div className="px-3 pb-3 pt-2 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
                            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                                <div>
                                    <div className="flex items-center justify-between gap-2 mb-1">
                                        <label htmlFor="kore-cashier-channel" className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                                            {t('drive_thru.kore_cashier_cfg_mic_label')}
                                        </label>
                                        <button
                                            type="button"
                                            onClick={() => void refreshAudioInputDevices()}
                                            className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-600 dark:text-emerald-400 hover:underline cursor-pointer"
                                        >
                                            <RefreshCw size={11} />
                                            <span>{t('drive_thru.kore_cashier_cfg_refresh_mics')}</span>
                                        </button>
                                    </div>
                                    <select
                                        id="kore-cashier-channel"
                                        value={cashierChannelId}
                                        disabled={isBusy}
                                        onChange={e => setCashierChannelId(e.target.value)}
                                        className="w-full px-2.5 py-1.5 text-xs border border-slate-300 dark:border-slate-600 rounded-lg bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 disabled:opacity-60"
                                    >
                                        <option value="">{t('drive_thru.kore_cashier_cfg_mic_none')}</option>
                                        <option value={KORE_STEREO_RIGHT_CHANNEL_ID} disabled={laneAudioChannel !== 'both'}>
                                            {t('drive_thru.kore_cashier_cfg_mic_stereo_r')}
                                        </option>
                                        {audioInputDevices.map((dev, idx) => (
                                            <option key={dev.deviceId} value={dev.deviceId}>
                                                {dev.label || t('drive_thru.kore_cashier_cfg_mic_unnamed', { num: idx + 1 })}
                                            </option>
                                        ))}
                                    </select>
                                    {laneAudioChannel !== 'both' && (
                                        <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-1">
                                            {t('dtManual.dualLaneCashierStereoDisabledNote')}
                                        </p>
                                    )}
                                </div>
                                <div className="flex flex-col justify-between">
                                    <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                                        {t('drive_thru.kore_cashier_cfg_serial_label')}
                                    </span>
                                    <div className="flex items-center gap-2 flex-wrap">
                                        {serialSupported ? (
                                            !serialConnected ? (
                                                <button
                                                    type="button"
                                                    onClick={() => void handleConnectSerialJ1()}
                                                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-bold transition-colors cursor-pointer"
                                                >
                                                    <Headphones size={13} />
                                                    <span>{t('drive_thru.kore_cashier_cfg_serial_connect')}</span>
                                                </button>
                                            ) : (
                                                <>
                                                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-100 dark:bg-emerald-950/70 text-xs font-bold text-emerald-800 dark:text-emerald-300">
                                                        {t('drive_thru.kore_cashier_cfg_serial_connected')}
                                                    </span>
                                                    <button
                                                        type="button"
                                                        onClick={() => void handleDisconnectSerialJ1()}
                                                        className="px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-600 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-200/60 dark:hover:bg-slate-700 cursor-pointer"
                                                    >
                                                        {t('drive_thru.kore_cashier_cfg_serial_disconnect')}
                                                    </button>
                                                </>
                                            )
                                        ) : (
                                            <span className="text-[11px] text-slate-500 dark:text-slate-400">
                                                {t('drive_thru.kore_cashier_cfg_serial_unsupported')}
                                            </span>
                                        )}
                                    </div>
                                </div>
                            </div>
                            <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                                {t('drive_thru.kore_cashier_cfg_hint')}
                            </p>
                        </div>
                    )}
                </div>

                {/* Medidor + latencia en vivo + tiempo + aviso de audífonos */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    <div className="flex items-center gap-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 px-3 py-2">
                        {(micMode === 'ptt' ? pttTalking : micEnabled) ? <Mic size={16} className="text-emerald-600 dark:text-emerald-400 shrink-0" /> : <MicOff size={16} className="text-amber-500 shrink-0" />}
                        <div className="flex-1">
                            <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">{t('drive_thru.kore_mic_level')}</p>
                            <div className="h-2 mt-1 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                                <div ref={meterRef} className="h-full rounded-full bg-gradient-to-r from-emerald-400 via-lime-400 to-amber-400 transition-[width] duration-75" style={{ width: '0%' }} />
                            </div>
                        </div>
                    </div>
                    <div className="flex items-center gap-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 px-3 py-2">
                        <Gauge size={16} className="text-violet-500 shrink-0" />
                        <div className="flex-1 min-w-0">
                            <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">{t('drive_thru.kore_latency_label')}</p>
                            {latencyStats.lastMs !== null && latencyStats.avgLatencyMs !== null && latencyStats.p95LatencyMs !== null ? (
                                <div>
                                    <span className={`inline-block text-sm font-black tabular-nums ${
                                        latencyStats.lastMs <= 900
                                            ? 'text-emerald-600 dark:text-emerald-400'
                                            : latencyStats.lastMs <= 1800
                                                ? 'text-amber-600 dark:text-amber-400'
                                                : 'text-rose-600 dark:text-rose-400'
                                    }`}>
                                        {t('drive_thru.kore_latency_unit_ms', { ms: latencyStats.lastMs })}
                                    </span>
                                    <p className="text-[11px] text-slate-400 truncate tabular-nums">
                                        {t('drive_thru.kore_latency_stats', {
                                            avg: latencyStats.avgLatencyMs,
                                            p95: latencyStats.p95LatencyMs,
                                            barge: bargeInCount,
                                        })}
                                    </p>
                                </div>
                            ) : (
                                <p className="text-xs font-semibold text-slate-400 truncate">{t('drive_thru.kore_latency_waiting')}</p>
                            )}
                        </div>
                    </div>
                    <div className="flex items-center gap-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 px-3 py-2">
                        <Car size={16} className="text-slate-500 shrink-0" />
                        <div className="flex-1">
                            <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">{t('drive_thru.kore_session_time')}</p>
                            <p className="text-sm font-black tabular-nums text-slate-900 dark:text-white">
                                {formatClock(elapsedSec)}
                                <span className={`ml-2 text-xs font-semibold ${phase === 'live' && remainingSec <= 60 ? 'text-rose-500' : 'text-slate-400'}`}>
                                    {t('drive_thru.kore_session_cap', { minutes: Math.round(KORE_SESSION_CAP_SEC / 60), remaining: formatClock(remainingSec) })}
                                </span>
                            </p>
                        </div>
                    </div>
                    <div className="flex items-center gap-3 rounded-xl bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-900 px-3 py-2">
                        <Headphones size={18} className="text-sky-600 dark:text-sky-400 shrink-0" />
                        <p className="text-xs font-semibold text-sky-800 dark:text-sky-300">{t('drive_thru.kore_headphones_tip')}</p>
                    </div>
                </div>

                {!hasDtAccess && (
                    <div className="flex items-start gap-2.5 rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 px-3.5 py-2.5 text-sm font-medium text-amber-800 dark:text-amber-200">
                        <AlertTriangle size={18} className="shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                        <span>{t('drive_thru.kore_no_dt_access')}</span>
                    </div>
                )}

                {hasDtAccess && (
                    <div className="rounded-xl border border-emerald-200 dark:border-emerald-900/70 bg-emerald-50/70 dark:bg-emerald-950/30 px-3.5 py-2.5 space-y-2.5">
                        <div className="flex items-center justify-between gap-2.5 flex-wrap">
                            <div className="min-w-0 flex-1 space-y-0.5">
                                <div className="text-xs font-bold text-emerald-800 dark:text-emerald-300 flex items-center gap-1.5 flex-wrap">
                                    {fastClipsLoading && !fastClipsStats ? (
                                        <div className="w-full py-1">
                                            <SurpriseLoader size="sm" message={t('drive_thru.kore_fast_clips_loading')} className="min-h-[120px]" />
                                        </div>
                                    ) : (
                                        <>
                                            <Zap size={14} className="text-amber-500 shrink-0" />
                                            <span>
                                                {t('drive_thru.kore_fast_clips_status', {
                                                    cached: fastClipsStats?.cachedClips ?? 0,
                                                    total: fastClipsStats?.totalClips ?? fastClipCatalogRows.length * 2,
                                                    tickets: new Intl.NumberFormat(language === 'en' ? 'en-US' : 'es-MX').format(
                                                        fastClipsStats?.historicalDtOrdersCount || fastClipsStats?.historicalDetailedSnapshotsCount || 0
                                                    ),
                                                })}
                                            </span>
                                        </>
                                    )}
                                </div>
                                {fastClipsStats && fastClipsStats.topDriveThruItems.length > 0 && (
                                    <p className="text-[11px] text-emerald-700/80 dark:text-emerald-400/80 break-words">
                                        {t('drive_thru.kore_fast_clips_top_hint', { items: fastClipsStats.topDriveThruItems.slice(0, 8).join(' · ') })}
                                    </p>
                                )}
                                {fastClipsHydratingBg && (
                                    <p className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5">
                                        <span className="inline-block w-2 h-2 rounded-full bg-emerald-500 animate-pulse shrink-0" />
                                        <span>
                                            {t('drive_thru.kore_fast_clips_hydrating_bg', {
                                                loaded: fastClipsHydratingBg.loaded,
                                                total: fastClipsHydratingBg.total,
                                            })}
                                        </span>
                                    </p>
                                )}
                            </div>
                            <div className="flex items-center gap-2 flex-wrap">
                                <button
                                    type="button"
                                    onClick={() => {
                                        if (showFastClipsCatalog) stopFastClipPreview(false)
                                        setShowFastClipsCatalog(v => !v)
                                    }}
                                    className="shrink-0 inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 dark:border-emerald-700 bg-white dark:bg-slate-900 hover:bg-emerald-50 dark:hover:bg-slate-800 text-emerald-800 dark:text-emerald-200 px-2.5 py-1 text-xs font-bold shadow-sm transition-all cursor-pointer"
                                >
                                    <Volume2 size={13} />
                                    <span>{showFastClipsCatalog ? t('drive_thru.kore_fast_clips_hide_btn') : t('drive_thru.kore_fast_clips_view_btn')}</span>
                                    {showFastClipsCatalog ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                                </button>
                                {fastClipsStats && fastClipsStats.totalClips > 0 && (
                                    fastClipsStats.cachedClips >= fastClipsStats.totalClips ? (
                                        <span className="shrink-0 inline-flex items-center gap-1 rounded-full bg-emerald-600 text-white px-2.5 py-0.5 text-[11px] font-black">
                                            <Zap size={11} />
                                            <span>{t('drive_thru.kore_fast_clips_ready_badge')}</span>
                                        </span>
                                    ) : (
                                        <button
                                            type="button"
                                            onClick={() => void handleWarmFastClips()}
                                            disabled={fastClipsWarming}
                                            className="shrink-0 inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white px-2.5 py-1 text-xs font-bold shadow-sm transition-all disabled:opacity-60 cursor-pointer"
                                        >
                                            {fastClipsWarming ? <Loader2 size={12} className="animate-spin" /> : <Zap size={12} />}
                                            <span>{fastClipsWarming ? t('drive_thru.kore_fast_clips_warming') : t('drive_thru.kore_fast_clips_warm_btn')}</span>
                                        </button>
                                    )
                                )}
                            </div>
                        </div>

                        {showFastClipsCatalog && (
                            <div className="rounded-xl border border-emerald-200/80 dark:border-slate-700 bg-white dark:bg-slate-900/95 p-3 space-y-2.5">
                                <div className="flex items-start justify-between gap-2 flex-wrap">
                                    <div>
                                        <p className="text-xs font-black text-slate-800 dark:text-white">{t('drive_thru.kore_fast_clips_catalog_title')}</p>
                                        <p className="text-[11px] text-slate-500 dark:text-slate-400">{t('drive_thru.kore_fast_clips_catalog_sub')}</p>
                                    </div>
                                    <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 tabular-nums">
                                        {t('drive_thru.kore_fast_clips_showing_count', {
                                            shown: filteredFastClipRows.length,
                                            total: fastClipCatalogRows.length,
                                        })}
                                    </span>
                                </div>
                                <div className="relative">
                                    <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                                    <input
                                        type="text"
                                        value={fastClipsSearch}
                                        onChange={e => setFastClipsSearch(e.target.value)}
                                        placeholder={t('drive_thru.kore_fast_clips_search_placeholder')}
                                        className="w-full pl-8 pr-8 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/80 text-slate-800 dark:text-slate-100 placeholder:text-slate-400 focus:ring-2 focus:ring-emerald-500 outline-none"
                                    />
                                    {fastClipsSearch && (
                                        <button
                                            type="button"
                                            onClick={() => setFastClipsSearch('')}
                                            aria-label={t('drive_thru.kore_fast_clips_search_clear')}
                                            className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                                        >
                                            <X size={13} />
                                        </button>
                                    )}
                                </div>
                                <div className="flex items-center gap-1.5 flex-wrap">
                                    {fastClipCategoryTabs.map(tab => (
                                        <button
                                            key={tab.id}
                                            type="button"
                                            onClick={() => setFastClipsCategory(tab.id)}
                                            className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer ${
                                                fastClipsCategory === tab.id
                                                    ? 'bg-emerald-600 text-white shadow-sm'
                                                    : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                                            }`}
                                        >
                                            {t(tab.labelKey)} ({tab.count})
                                        </button>
                                    ))}
                                </div>
                                <div className="max-h-[420px] overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 rounded-lg border border-slate-200/80 dark:border-slate-800">
                                    {filteredFastClipRows.length === 0 ? (
                                        <p className="p-6 text-center text-xs text-slate-400">
                                            {t('drive_thru.kore_fast_clips_search_empty', { query: fastClipsSearch.trim() })}
                                        </p>
                                    ) : filteredFastClipRows.map(row => {
                                        const esKey = `${row.clipId}:es`
                                        const enKey = `${row.clipId}:en`
                                        const playingEs = previewingClipKey === esKey
                                        const playingEn = previewingClipKey === enKey
                                        const catLabelKey =
                                            row.group === 'greeting'
                                                ? 'drive_thru.kore_fast_clips_cat_greeting'
                                                : row.group === 'clarify'
                                                    ? 'drive_thru.kore_fast_clips_cat_clarify'
                                                    : row.group === 'item_ack'
                                                        ? 'drive_thru.kore_fast_clips_cat_item_ack'
                                                        : row.group === 'modifiers'
                                                            ? 'drive_thru.kore_fast_clips_cat_modifiers'
                                                            : row.group === 'sendoff'
                                                                ? 'drive_thru.kore_fast_clips_cat_sendoff'
                                                                : 'drive_thru.kore_fast_clips_cat_ops'
                                        return (
                                            <div key={row.clipId} className="px-3 py-2.5 space-y-1.5 text-xs">
                                                <div className="flex items-center gap-2 flex-wrap">
                                                    <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-bold text-slate-600 dark:text-slate-300">
                                                        {t(catLabelKey)}
                                                    </span>
                                                    <code className="text-[11px] font-mono font-bold text-violet-700 dark:text-violet-300">
                                                        {row.greetingNum ? `${t('drive_thru.kore_fast_clips_greeting_label', { num: row.greetingNum })} (${row.clipId})` : row.clipId}
                                                    </code>
                                                </div>
                                                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                                                    <div className="flex items-center justify-between gap-2 rounded-lg bg-slate-50 dark:bg-slate-800/60 px-2.5 py-1.5">
                                                        <p className="min-w-0 flex-1 text-slate-700 dark:text-slate-200 break-words">
                                                            <strong className="text-emerald-700 dark:text-emerald-400 mr-1">{t('drive_thru.kore_fast_clips_lang_es_tag')}</strong>
                                                            <span>{row.textEs}</span>
                                                        </p>
                                                        <div className="shrink-0 flex items-center gap-1.5">
                                                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                                                row.hasEs
                                                                    ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300'
                                                                    : 'bg-slate-200 text-slate-500 dark:bg-slate-700 dark:text-slate-400'
                                                            }`}>
                                                                {row.hasEs ? t('drive_thru.kore_fast_clips_recorded') : t('drive_thru.kore_fast_clips_pending')}
                                                            </span>
                                                            <button
                                                                type="button"
                                                                disabled={!row.hasEs || isBusy}
                                                                onClick={() => void playFastClipPreview(row.clipId, 'es')}
                                                                className={`px-2 py-1 rounded-md text-[11px] font-black transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                                                                    playingEs
                                                                        ? 'bg-rose-600 text-white shadow-sm'
                                                                        : 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-sm'
                                                                }`}
                                                            >
                                                                {playingEs ? t('drive_thru.kore_fast_clips_stop') : t('drive_thru.kore_fast_clips_play_es')}
                                                            </button>
                                                        </div>
                                                    </div>
                                                    <div className="flex items-center justify-between gap-2 rounded-lg bg-slate-50 dark:bg-slate-800/60 px-2.5 py-1.5">
                                                        <p className="min-w-0 flex-1 text-slate-700 dark:text-slate-200 break-words">
                                                            <strong className="text-sky-700 dark:text-sky-400 mr-1">{t('drive_thru.kore_fast_clips_lang_en_tag')}</strong>
                                                            <span>{row.textEn}</span>
                                                        </p>
                                                        <div className="shrink-0 flex items-center gap-1.5">
                                                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                                                row.hasEn
                                                                    ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300'
                                                                    : 'bg-slate-200 text-slate-500 dark:bg-slate-700 dark:text-slate-400'
                                                            }`}>
                                                                {row.hasEn ? t('drive_thru.kore_fast_clips_recorded') : t('drive_thru.kore_fast_clips_pending')}
                                                            </span>
                                                            <button
                                                                type="button"
                                                                disabled={!row.hasEn || isBusy}
                                                                onClick={() => void playFastClipPreview(row.clipId, 'en')}
                                                                className={`px-2 py-1 rounded-md text-[11px] font-black transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                                                                    playingEn
                                                                        ? 'bg-rose-600 text-white shadow-sm'
                                                                        : 'bg-sky-600 hover:bg-sky-700 text-white shadow-sm'
                                                                }`}
                                                            >
                                                                {playingEn ? t('drive_thru.kore_fast_clips_stop') : t('drive_thru.kore_fast_clips_play_en')}
                                                            </button>
                                                        </div>
                                                    </div>
                                                </div>
                                            </div>
                                        )
                                    })}
                                </div>
                            </div>
                        )}
                    </div>
                )}

                {customerDisplayName && (
                    <p className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                        <Info size={13} /> {t('drive_thru.kore_customer_name', { name: customerDisplayName })}
                    </p>
                )}

                {error && (
                    <div className="flex items-start gap-2 rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-sm text-rose-700 dark:text-rose-300">
                        <AlertTriangle size={16} className="shrink-0 mt-0.5" />
                        <span className="flex-1 break-words">{error}</span>
                        <button type="button" onClick={() => setError(null)} aria-label={t('drive_thru.kore_dismiss')} className="shrink-0 hover:opacity-70 cursor-pointer">
                            <X size={16} />
                        </button>
                    </div>
                )}
                {notice && (
                    <div className="flex items-start gap-2 rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-sm text-amber-800 dark:text-amber-300">
                        <AlertTriangle size={16} className="shrink-0 mt-0.5" />
                        <span className="flex-1 break-words">{notice}</span>
                        <button type="button" onClick={() => setNotice(null)} aria-label={t('drive_thru.kore_dismiss')} className="shrink-0 hover:opacity-70 cursor-pointer">
                            <X size={16} />
                        </button>
                    </div>
                )}
                {savedOk && (phase === 'ended' || phase === 'error') && !saveError && (
                    <p className="text-sm font-semibold text-emerald-600 dark:text-emerald-400">{t('drive_thru.kore_saved')}</p>
                )}
                {order.status === 'confirmed' && phase === 'live' && (
                    <p className="text-sm font-semibold text-emerald-600 dark:text-emerald-400">{t('drive_thru.kore_confirmed_hint')}</p>
                )}
            </div>
            </>
            )}

            {/* Aviso prominente de error de guardado con botón Reintentar (siempre visible sobre Ticket/Conversación) */}
            {saveError && (
                <div className="flex items-center justify-between gap-3 flex-wrap rounded-2xl border-2 border-rose-300 dark:border-rose-700 bg-rose-50 dark:bg-rose-950/50 px-4 py-3 text-sm text-rose-800 dark:text-rose-200 shadow-sm">
                    <div className="flex items-start gap-2.5 min-w-0 flex-1">
                        <AlertTriangle size={18} className="shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
                        <span className="font-semibold break-words">{saveError}</span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                        {pendingSavePayloadRef.current && (
                            <button
                                type="button"
                                disabled={savingRetry}
                                onClick={() => void retrySaveSession()}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-bold transition-colors disabled:opacity-60 cursor-pointer"
                            >
                                {savingRetry ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                                <span>{savingRetry ? t('drive_thru.kore_save_retrying') : t('drive_thru.kore_save_retry_btn')}</span>
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={() => setSaveError(null)}
                            aria-label={t('drive_thru.kore_dismiss')}
                            className="p-1 hover:opacity-70 cursor-pointer"
                        >
                            <X size={16} />
                        </button>
                    </div>
                </div>
            )}

            {/* Ticket en vivo + conversación */}
            <div className="grid grid-cols-1 md:grid-cols-5 gap-3">
                <div className="md:col-span-3">
                    <KoreLiveTicket
                        order={order}
                        totals={totals}
                        taxRatePct={sessionStore?.taxRatePct ?? null}
                        taxIsEstimate={sessionStore?.taxIsEstimate ?? true}
                        customerStoreName={customerDisplayName}
                        active={phase === 'live'}
                        resetKey={resetKey}
                    />
                </div>
                <div className={`md:col-span-2 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 flex flex-col ${kioskMode ? 'min-h-[540px] max-h-[760px]' : 'min-h-[460px] max-h-[640px]'}`}>
                    <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                        <h3 className="text-sm font-black text-slate-900 dark:text-white">{t('drive_thru.kore_transcript')}</h3>
                        {phase === 'live' && koreSpeaking && <Volume2 size={16} className="text-violet-500 animate-pulse" />}
                    </div>
                    <div ref={transcriptBoxRef} className="flex-1 overflow-y-auto px-3 py-3 space-y-2">
                        {transcript.length === 0 && !interimText && (
                            <p className="text-sm text-slate-400 text-center py-10 px-4">{t('drive_thru.kore_transcript_empty')}</p>
                        )}
                        {transcript.map(entry => {
                            if (entry.role === 'system') {
                                const tone =
                                    entry.kind === 'tool' ? 'bg-sky-50 text-sky-700 dark:bg-sky-950/40 dark:text-sky-300'
                                        : entry.kind === 'tool_error' ? 'bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300'
                                            : entry.kind === 'warning' ? 'bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300'
                                                : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                                return (
                                    <div key={entry.id} className="flex justify-center animate-in fade-in duration-300">
                                        <span className={`inline-flex items-center gap-1.5 max-w-full rounded-full px-3 py-1 text-[11px] font-semibold ${tone}`}>
                                            {entry.kind === 'tool' || entry.kind === 'tool_error' ? <Wrench size={11} className="shrink-0" /> : entry.kind === 'warning' ? <AlertTriangle size={11} className="shrink-0" /> : <Car size={11} className="shrink-0" />}
                                            <span className="break-words">{entry.text}</span>
                                        </span>
                                    </div>
                                )
                            }
                            const isCustomer = entry.role === 'customer'
                            const isCashier = entry.role === 'cashier'
                            return (
                                <div key={entry.id} className={`flex ${isCustomer ? 'justify-end' : 'justify-start'} animate-in fade-in slide-in-from-bottom-1 duration-200`}>
                                    <div className={`max-w-[85%] rounded-2xl px-3 py-2 text-sm ${
                                        isCustomer
                                            ? 'bg-orange-500 text-white rounded-br-md'
                                            : isCashier
                                                ? 'bg-emerald-50 dark:bg-emerald-950/50 text-slate-900 dark:text-emerald-50 border-2 border-emerald-300 dark:border-emerald-700 rounded-bl-md'
                                                : 'bg-violet-50 dark:bg-violet-950/40 text-slate-800 dark:text-slate-100 border border-violet-100 dark:border-violet-900 rounded-bl-md'
                                    } ${entry.final ? '' : 'opacity-80'}`}>
                                        <p className={`flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide mb-0.5 ${
                                            isCustomer
                                                ? 'text-orange-100'
                                                : isCashier
                                                    ? 'text-emerald-700 dark:text-emerald-300'
                                                    : 'text-violet-600 dark:text-violet-300'
                                        }`}>
                                            {isCustomer ? <User size={10} /> : isCashier ? <Headphones size={10} /> : <Bot size={10} />}
                                            {isCustomer
                                                ? t('drive_thru.kore_role_customer')
                                                : isCashier
                                                    ? t('drive_thru.kore_role_cashier')
                                                    : t('drive_thru.kore_role_kore')}
                                        </p>
                                        <p className="whitespace-pre-wrap break-words">{entry.text.trim()}</p>
                                    </div>
                                </div>
                            )
                        })}
                        {interimText && (
                            <div className="flex justify-end">
                                <div className="max-w-[85%] rounded-2xl px-3 py-2 text-sm bg-orange-100 dark:bg-orange-950/40 text-orange-800 dark:text-orange-200 italic">
                                    {t('drive_thru.kore_hearing')} {interimText}
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            </div>

            {/* Historial reciente */}
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
                    <h3 className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-2">
                        <History size={16} /> {t('drive_thru.kore_history')}
                        {selectedStore && <span className="font-semibold text-slate-400">· {formatStoreDisplayName(selectedStore.name)}</span>}
                    </h3>
                    <button
                        type="button"
                        onClick={() => { if (selectedStore) void loadHistory(selectedStore.id) }}
                        disabled={historyLoading || !selectedStore}
                        className="inline-flex items-center gap-1.5 text-xs font-bold text-orange-600 dark:text-orange-400 hover:text-orange-700 disabled:opacity-50 cursor-pointer"
                    >
                        <RefreshCw size={14} className={historyLoading ? 'animate-spin' : ''} /> {t('drive_thru.kore_refresh')}
                    </button>
                </div>
                {historyError ? (
                    <p className="p-4 text-sm text-rose-600 dark:text-rose-400">{t('drive_thru.kore_history_error', { message: historyError })}</p>
                ) : historyLoading && history.length === 0 ? (
                    <SurpriseLoader size="sm" message={t('drive_thru.kore_history_loading')} />
                ) : history.length === 0 ? (
                    <p className="p-4 text-sm text-slate-400">{t('drive_thru.kore_history_empty')}</p>
                ) : (
                    <div className="relative overflow-x-auto">
                        {historyLoading && (
                            <SurpriseLoader overlay size="sm" message={t('drive_thru.kore_history_loading')} />
                        )}
                        <table className="w-full text-sm">
                            <thead className="bg-slate-50 dark:bg-slate-800/60 text-xs text-slate-500 dark:text-slate-400">
                                <tr>
                                    <th className="text-left font-semibold px-4 py-2">{t('drive_thru.kore_col_date')}</th>
                                    <th className="text-left font-semibold px-4 py-2">{t('drive_thru.kore_col_duration')}</th>
                                    <th className="text-left font-semibold px-4 py-2">{t('drive_thru.kore_col_latency')}</th>
                                    <th className="text-left font-semibold px-4 py-2">{t('drive_thru.kore_col_lang')}</th>
                                    <th className="text-right font-semibold px-4 py-2">{t('drive_thru.kore_col_items')}</th>
                                    <th className="text-right font-semibold px-4 py-2">{t('drive_thru.kore_col_total')}</th>
                                    <th className="text-left font-semibold px-4 py-2">{t('drive_thru.kore_col_outcome')}</th>
                                    <th className="text-left font-semibold px-4 py-2">{t('drive_thru.kore_col_by')}</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                                {history.map(row => {
                                    const started = row.startedAt ? new Date(row.startedAt) : null
                                    const rowAvgLat = typeof row.avgLatencyMs === 'number' && Number.isFinite(row.avgLatencyMs) ? Math.round(row.avgLatencyMs) : null
                                    return (
                                        <tr key={String(row.id)} className="text-slate-700 dark:text-slate-200">
                                            <td className="px-4 py-2 whitespace-nowrap">
                                                <div className="flex items-center gap-1.5">
                                                    <span>{started && !Number.isNaN(started.getTime()) ? dateFmt.format(started) : '—'}</span>
                                                    {(row.lane === 1 || row.lane === 2 || row.order?.lane === 1 || row.order?.lane === 2) && (
                                                        <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                                            (row.lane ?? row.order?.lane) === 1
                                                                ? 'bg-sky-100 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300'
                                                                : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                                                        }`}>
                                                            <span>{t('drive_thru.kore_history_lane_badge', { lane: row.lane ?? row.order?.lane ?? 1 })}</span>
                                                        </span>
                                                    )}
                                                    {row.sessionKind === 'driver_pickup' && (
                                                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-sky-100 dark:bg-sky-950/60 text-[10px] font-bold text-sky-700 dark:text-sky-300">
                                                            <Truck size={10} />
                                                            <span>{t('drive_thru.kore_kind_driver')}</span>
                                                        </span>
                                                    )}
                                                    {(row.order?.cashierIntervention?.triggered === true ||
                                                        (Array.isArray(row.transcript) && row.transcript.some(turn => turn?.role === 'cashier'))) && (
                                                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950/60 text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                                                            <Headphones size={10} />
                                                            <span>{t('drive_thru.kore_history_cashier_badge')}</span>
                                                        </span>
                                                    )}
                                                </div>
                                            </td>
                                            <td className="px-4 py-2 tabular-nums">{formatClock(Number(row.durationSec) || 0)}</td>
                                            <td className="px-4 py-2 tabular-nums">
                                                {rowAvgLat !== null ? t('drive_thru.kore_latency_unit_ms', { ms: rowAvgLat }) : '—'}
                                            </td>
                                            <td className="px-4 py-2 uppercase">{row.lang || '—'}</td>
                                            <td className="px-4 py-2 text-right tabular-nums">{typeof row.itemCount === 'number' ? row.itemCount : '—'}</td>
                                            <td className="px-4 py-2 text-right tabular-nums font-bold">{formatUsdCents(Number(row.totalCents) || 0)}</td>
                                            <td className="px-4 py-2">{outcomeBadge(typeof row.outcome === 'string' ? row.outcome : null)}</td>
                                            <td className="px-4 py-2 truncate max-w-[160px]">{row.createdByName || (row.createdBy != null ? String(row.createdBy) : '—')}</td>
                                        </tr>
                                    )
                                })}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>

            {/* Aprendizaje Continuo de Kore (criterios del dueño + reglas activas; omitido en modo espejo puro ?cashier=1) */}
            {selectedStore && !isPureCashierMirror && (
                <KoreLearningPanel
                    storeId={selectedStore.id}
                    isGlobalScope={viewerScope.isGlobal}
                    refreshKey={learningRefreshKey}
                />
            )}
            </>
            )}
        </div>
    )
}
