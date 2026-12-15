'use client'

/**
 * @module app/drive-thru/manual-instalacion/page
 * @description Manual Interactivo Paso a Paso estilo "armado industrial premium" para la instalación física de
 * **Kore Drive-Thru ↔ HME EOS|HD** en las sucursales con Drive-Thru de **Tacos Gavilan**, integrando:
 * 1) Las 6 láminas isométricas de alta resolución (`/manual-dt/paso-0..5-*.png`) con visor Lightbox ampliable,
 * 2) Cajitas exactas de piezas y herramientas por paso con ajuste dinámico entre **2 Carriles · Los Ángeles (Central y Washington)**
 *    (`J7 + J16`, 4 cables MOBOREST) y **1 Carril · Lynwood / West Covina / Otras** (`Solo J7`, 2 cables MOBOREST),
 * 3) Lupas técnicas vectoriales SVG con zoom infinito (`1×`, `1.4×`, `1.8×`) de cada conector, polaridad y pantalla HME, y
 * 4) **Simulador 3D Interactivo del Cuarto HME (Genie 4 Live World — `models/genie-4`)** sobre WebRTC en tiempo real.
 *
 * @businessRules
 * - **Bilingüe 100% (`ES` / `EN`)**: todos los textos visibles provienen de `useLanguage()` (`dtManual.*` en `lib/i18n.tsx`).
 * - **Nomenclatura oficial de sucursales LA (`lib/customer-store-names.ts`)**: la sucursal #6 se presenta siempre como
 *   `Los Ángeles (Central y Washington)` / `Los Angeles (Central & Washington)`.
 * - **Diseño visual nativo SM TEG (`ui-design-native-teg.md` & `mandatory-surprise-loader.md`)**: cabecera limpia sobre
 *   fondo claro con ícono `bg-red-50 text-red-600 border-red-200`, cero banners oscuros tipo IA y `<SurpriseLoader />`
 *   oficial en todos los estados de carga de láminas y conexión WebRTC.
 * - **Seguridad y control de costos Genie 4 (`models/genie-4`, `v1beta`)**:
 *   * Nunca se expone `GEMINI_API_KEY` en el navegador: `POST /api/drive-thru/kore/genie-world` entrega un token efímero
 *     (`auth_tokens/...`) acotado a la interacción y autenticado por rol gerencial.
 *   * La lámina actual se comprime en `<canvas>` `16:9` (`640×360` / `480×270`) `image/jpeg` estrictamente `< 40 KB`
 *     raw bytes para que el evento `world_setup` sobre el `RTCDataChannel` (`"events"`) jamás supere el límite SCTP de `64 KB`.
 *   * `reference_image` (`{ mime_type, data }`, sin `"type"`) va al nivel raíz de `world_setup` como hermano de
 *     `world_prompt` (`{ text }`, sin `"type"`).
 *   * Contador preventivo de `90 segundos` con auto-cierre, liberación de teclas en `blur` / `visibilitychange`, cierre
 *     explícito de facturación mediante `await session.complete()` y respaldo `DELETE /api/drive-thru/kore/genie-world`
 *     (`keepalive: true`) en `pagehide` / desmontaje.
 *
 * @dataFlow
 * - Estado local (`laneMode`: `'dual' | 'single'`, `activeStep`: `0..5`, `completedSteps` en `localStorage`).
 * - Láminas estáticas `/manual-dt/paso-0-inventario.png` .. `/manual-dt/paso-5-menu-hme-prueba.png`.
 * - Simulador 3D: `POST /api/drive-thru/kore/genie-world` -> `{ interactionId, authToken }`
 *   -> `new GoogleGenAI({ apiKey: authToken, apiVersion: 'v1beta' })`
 *   -> `clientAi.interactions.connect(interactionId, { transport: 'webrtc', api_version: 'v1beta' }, { timeout_ms: 30_000 })`
 *   -> `session.transport.setVideoElement(videoEl)` -> `session.send({ event_type: 'world_setup', ... })`
 *   -> `user_action` (`key_down`/`key_up`) + `session.send(text)` -> `await session.complete()` (+ `DELETE` fallback).
 *
 * @notes
 * - Compatible con impresión limpia PDF (`window.print()`) ocultando controles interactivos secundarios.
 * - Incluye cruceta táctil (`onPointerDown` / `onPointerUp`) además de teclado `WASD` / Flechas para uso desde iPads en tienda.
 * - **5 Descubrimientos Físicos Certificados en Campo (`#6 Los Ángeles — Central y Washington`)**:
 *   a) `NOYITO PC817 (12V)` en modo interruptor óptico aislado de 2 hilos SIN jumper (`J6-4 +12VDC -> IN+`, `J1-2 /A1 Talk -> IN-`,
 *      `PC817 OUT -> DB9 #7 RTS`, `PC817 GND -> DB9 #8 CTS`, dejando `V+` y `DB9 #5` VACÍOS para evitar el divisor `+2.33 V`
 *      `10 kΩ / 5 kΩ` EIA-232 del cable `Sabrent FTDI` y silenciar a Kore en `< 15 ms`).
 *   b) Gain Staging exacto `HME Line Out = 12–13` + Windows 11 `Microphone (USB Audio CODEC) = 73%–75% (+5.0 a +6.0 dB)`,
 *      prohibiendo `100% (+30.0 dB = 31.62×)` digital sobre el chip `TI PCM2902` (sin PGA analógico) que causa clipping cuadrado.
 *   c) Monitoreo de Kore en Cocina/Caja en 2 min por el jack frontal independiente `PHONES 3.5 mm` de la `Behringer UFO202-BK`
 *      (`0.00 dB` de carga RCA) con bocinas activas estéreo `2.0` conectadas a cargador USB de pared `110V AC` (jamás USB de Mini PC
 *      y jamás uniendo `L+R` pasivamente a mono).
 *   d) Aislamiento `0.0` diafonía Torre 2 -> Torre 1 en `HME BS6200` (`Ceiling 1 = Solo Lane 1`, `Ceiling 2 = Solo Lane 2`,
 *      `Vehicle Tones = 0`, `Operator Mode = Dedicated`, y `A channel = 0` una vez cableado `/A1 Talk`).
 *   e) Eliminación de batería `BAT51` mediante *Dummy Battery* regulada a `3.85 V DC` (`LD1117ADJ 1.5A + 470 µF` sobre plaquita
 *      original `BAT51` con termistor `NTC 10 kΩ` y micrófono desconectado) + arquitectura Fase 2 con Relevador *Fail-Safe* `DPDT`
 *      (`Line In to: Inbound`).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { GoogleGenAI } from '@google/genai'
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Box,
  Cable,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Compass,
  Cpu,
  Layers,
  Loader2,
  Maximize2,
  Play,
  Printer,
  Radio,
  RotateCcw,
  Send,
  ShieldCheck,
  Square,
  Volume2,
  Wrench,
  X,
  ZoomIn,
} from 'lucide-react'
import ProtectedRoute from '@/components/ProtectedRoute'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useLanguage } from '@/lib/i18n'

type LaneMode = 'dual' | 'single'
type StepIndex = 0 | 1 | 2 | 3 | 4 | 5
type LoupeZoom = 1 | 1.4 | 1.8
type GeniePhase = 'idle' | 'connecting' | 'live' | 'stopping' | 'ended' | 'timeout' | 'error'
type FieldDiscoveryFilter = 'all' | 'a' | 'b' | 'c' | 'd' | 'e'

interface StepPartRequirement {
  code: string
  nameKey: string
  specKey: string
  qtyDual: number
  qtySingle: number
  isMeters?: boolean
  accentClass: string
}

interface StepDefinition {
  index: StepIndex
  imagePath: string
  titleKey: string
  subtitleKey: string
  instructionKeys: [string, string, string]
  safetyKey: string
  checkKey: string
  geniePromptKey: string
  parts: StepPartRequirement[]
}

interface CompressedReferenceImage {
  base64: string
  rawBytes: number
  width: number
  height: number
}

interface ActiveGenieHandle {
  interactionId: string
  session: {
    send: (payload: unknown) => Promise<void>
    receive: () => AsyncGenerator<unknown>
    complete: () => Promise<void>
    cancel: () => Promise<void>
    detach: () => void
    transport: {
      setVideoElement: (el: HTMLVideoElement | null) => void
    }
  }
  eventLoop: Promise<void>
  completedCleanly: boolean
}

const STORAGE_PROGRESS_KEY = 'teg_dt_manual_done_v1'
const STORAGE_LANE_KEY = 'teg_dt_manual_lane_v1'
const GENIE_MAX_SECONDS = 90
const MAX_RAW_JPEG_BYTES = 39_000 // < 40 KB raw bytes => JSON payload well below 64 KB WebRTC SCTP limit
const MAX_WEBRTC_JSON_BYTES = 62_000

const KEY_MAP: Record<string, string> = {
  KeyW: 'key_w',
  KeyA: 'key_a',
  KeyS: 'key_s',
  KeyD: 'key_d',
  ArrowUp: 'arrow_up',
  ArrowDown: 'arrow_down',
  ArrowLeft: 'arrow_left',
  ArrowRight: 'arrow_right',
}

const STEPS: StepDefinition[] = [
  {
    index: 0,
    imagePath: '/manual-dt/paso-0-inventario.png',
    titleKey: 'dtManual.step0Title',
    subtitleKey: 'dtManual.step0Subtitle',
    instructionKeys: ['dtManual.step0Inst1', 'dtManual.step0Inst2', 'dtManual.step0Inst3'],
    safetyKey: 'dtManual.step0Safety',
    checkKey: 'dtManual.step0Check',
    geniePromptKey: 'dtManual.step0GeniePrompt',
    parts: [
      { code: '#1', nameKey: 'dtManual.part1Name', specKey: 'dtManual.part1Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700' },
      { code: '#2', nameKey: 'dtManual.part2Name', specKey: 'dtManual.part2Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700' },
      { code: '#3', nameKey: 'dtManual.part3Name', specKey: 'dtManual.part3Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-sky-50 dark:bg-sky-950/50 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800' },
      { code: '#4', nameKey: 'dtManual.part4Name', specKey: 'dtManual.part4Spec', qtyDual: 4, qtySingle: 2, isMeters: true, accentClass: 'bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800' },
      { code: '#5', nameKey: 'dtManual.part5Name', specKey: 'dtManual.part5Spec', qtyDual: 4, qtySingle: 2, accentClass: 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800' },
      { code: '#6', nameKey: 'dtManual.part6Name', specKey: 'dtManual.part6Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800' },
      { code: '#7', nameKey: 'dtManual.part7Name', specKey: 'dtManual.part7Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700' },
      { code: '#8', nameKey: 'dtManual.part8Name', specKey: 'dtManual.part8Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800' },
      { code: '#9', nameKey: 'dtManual.part9Name', specKey: 'dtManual.part9Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-teal-50 dark:bg-teal-950/50 text-teal-700 dark:text-teal-300 border border-teal-200 dark:border-teal-800' },
      { code: '#10', nameKey: 'dtManual.part10Name', specKey: 'dtManual.part10Spec', qtyDual: 2, qtySingle: 2, accentClass: 'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800' },
      { code: 'T1', nameKey: 'dtManual.tool1Name', specKey: 'dtManual.tool1Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700' },
      { code: 'T2', nameKey: 'dtManual.tool2Name', specKey: 'dtManual.tool2Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700' },
    ],
  },
  {
    index: 1,
    imagePath: '/manual-dt/paso-1-cables-moborest.png',
    titleKey: 'dtManual.step1Title',
    subtitleKey: 'dtManual.step1Subtitle',
    instructionKeys: ['dtManual.step1Inst1', 'dtManual.step1Inst2', 'dtManual.step1Inst3'],
    safetyKey: 'dtManual.step1Safety',
    checkKey: 'dtManual.step1Check',
    geniePromptKey: 'dtManual.step1GeniePrompt',
    parts: [
      { code: '#4', nameKey: 'dtManual.part4Name', specKey: 'dtManual.part4Spec', qtyDual: 4, qtySingle: 2, isMeters: true, accentClass: 'bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800' },
      { code: '#5', nameKey: 'dtManual.part5Name', specKey: 'dtManual.part5Spec', qtyDual: 4, qtySingle: 2, accentClass: 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800' },
      { code: 'T1', nameKey: 'dtManual.tool1Name', specKey: 'dtManual.tool1Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700' },
      { code: 'T2', nameKey: 'dtManual.tool2Name', specKey: 'dtManual.tool2Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700' },
    ],
  },
  {
    index: 2,
    imagePath: '/manual-dt/paso-2-mele-behringer.png',
    titleKey: 'dtManual.step2Title',
    subtitleKey: 'dtManual.step2Subtitle',
    instructionKeys: ['dtManual.step2Inst1', 'dtManual.step2Inst2', 'dtManual.step2Inst3'],
    safetyKey: 'dtManual.step2Safety',
    checkKey: 'dtManual.step2Check',
    geniePromptKey: 'dtManual.step2GeniePrompt',
    parts: [
      { code: '#1', nameKey: 'dtManual.part1Name', specKey: 'dtManual.part1Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700' },
      { code: '#2', nameKey: 'dtManual.part2Name', specKey: 'dtManual.part2Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700' },
      { code: '#3', nameKey: 'dtManual.part3Name', specKey: 'dtManual.part3Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-sky-50 dark:bg-sky-950/50 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800' },
      { code: '#7', nameKey: 'dtManual.part7Name', specKey: 'dtManual.part7Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700' },
    ],
  },
  {
    index: 3,
    imagePath: '/manual-dt/paso-3-hme-j7-j16.png',
    titleKey: 'dtManual.step3Title',
    subtitleKey: 'dtManual.step3Subtitle',
    instructionKeys: ['dtManual.step3Inst1', 'dtManual.step3Inst2', 'dtManual.step3Inst3'],
    safetyKey: 'dtManual.step3Safety',
    checkKey: 'dtManual.step3Check',
    geniePromptKey: 'dtManual.step3GeniePrompt',
    parts: [
      { code: '#5', nameKey: 'dtManual.part5Name', specKey: 'dtManual.part5Spec', qtyDual: 4, qtySingle: 2, accentClass: 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800' },
      { code: '#7', nameKey: 'dtManual.part7Name', specKey: 'dtManual.part7Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700' },
    ],
  },
  {
    index: 4,
    imagePath: '/manual-dt/paso-4-diadema-j1-sabrent.png',
    titleKey: 'dtManual.step4Title',
    subtitleKey: 'dtManual.step4Subtitle',
    instructionKeys: ['dtManual.step4Inst1', 'dtManual.step4Inst2', 'dtManual.step4Inst3'],
    safetyKey: 'dtManual.step4Safety',
    checkKey: 'dtManual.step4Check',
    geniePromptKey: 'dtManual.step4GeniePrompt',
    parts: [
      { code: '#6', nameKey: 'dtManual.part6Name', specKey: 'dtManual.part6Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800' },
      { code: '#8', nameKey: 'dtManual.part8Name', specKey: 'dtManual.part8Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800' },
      { code: '#9', nameKey: 'dtManual.part9Name', specKey: 'dtManual.part9Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-teal-50 dark:bg-teal-950/50 text-teal-700 dark:text-teal-300 border border-teal-200 dark:border-teal-800' },
      { code: '#10', nameKey: 'dtManual.part10Name', specKey: 'dtManual.part10Spec', qtyDual: 2, qtySingle: 2, accentClass: 'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800' },
      { code: 'T1', nameKey: 'dtManual.tool1Name', specKey: 'dtManual.tool1Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700' },
    ],
  },
  {
    index: 5,
    imagePath: '/manual-dt/paso-5-menu-hme-prueba.png',
    titleKey: 'dtManual.step5Title',
    subtitleKey: 'dtManual.step5Subtitle',
    instructionKeys: ['dtManual.step5Inst1', 'dtManual.step5Inst2', 'dtManual.step5Inst3'],
    safetyKey: 'dtManual.step5Safety',
    checkKey: 'dtManual.step5Check',
    geniePromptKey: 'dtManual.step5GeniePrompt',
    parts: [
      { code: '#1', nameKey: 'dtManual.part1Name', specKey: 'dtManual.part1Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700' },
      { code: '#7', nameKey: 'dtManual.part7Name', specKey: 'dtManual.part7Spec', qtyDual: 1, qtySingle: 1, accentClass: 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700' },
    ],
  },
]

function getAuthHeaders(): Record<string, string> {
  const token = typeof window !== 'undefined' ? localStorage.getItem('teg_token') : null
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
}

/**
 * Comprime la lámina ilustrada del paso actual en un `<canvas>` 16:9 (`640×360` o `480×270`)
 * como `image/jpeg` estrictamente por debajo de 40 KB raw bytes para garantizar que el JSON
 * `world_setup` sobre el `RTCDataChannel` ("events") de WebRTC jamás rebase 64 KB (`65,536` bytes).
 */
async function compressStepPlateTo16x9Jpeg(imageUrl: string): Promise<CompressedReferenceImage | null> {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null

  return new Promise((resolve) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    const timeoutId = window.setTimeout(() => resolve(null), 8_000)

    img.onload = () => {
      window.clearTimeout(timeoutId)
      try {
        const targets: Array<{ w: number; h: number; qualities: number[] }> = [
          { w: 640, h: 360, qualities: [0.72, 0.62, 0.52, 0.42, 0.34] },
          { w: 480, h: 270, qualities: [0.55, 0.44, 0.34, 0.26] },
        ]

        const canvas = document.createElement('canvas')
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          resolve(null)
          return
        }

        for (const target of targets) {
          canvas.width = target.w
          canvas.height = target.h
          ctx.fillStyle = '#FAF9F6'
          ctx.fillRect(0, 0, target.w, target.h)

          const scale = Math.min(target.w / img.naturalWidth, target.h / img.naturalHeight)
          const drawW = Math.round(img.naturalWidth * scale)
          const drawH = Math.round(img.naturalHeight * scale)
          const offsetX = Math.round((target.w - drawW) / 2)
          const offsetY = Math.round((target.h - drawH) / 2)
          ctx.drawImage(img, offsetX, offsetY, drawW, drawH)

          for (const q of target.qualities) {
            const dataUrl = canvas.toDataURL('image/jpeg', q)
            const commaIdx = dataUrl.indexOf(',')
            if (commaIdx < 0) continue
            const base64 = dataUrl.slice(commaIdx + 1)
            const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
            const rawBytes = Math.floor((base64.length * 3) / 4) - padding
            if (rawBytes > 0 && rawBytes < MAX_RAW_JPEG_BYTES) {
              resolve({ base64, rawBytes, width: target.w, height: target.h })
              return
            }
          }
        }
        resolve(null)
      } catch {
        resolve(null)
      }
    }

    img.onerror = () => {
      window.clearTimeout(timeoutId)
      resolve(null)
    }

    img.src = imageUrl
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// Lupas Técnicas Vectoriales SVG (Zoom Infinito, 0 Pixelación)
// ─────────────────────────────────────────────────────────────────────────────

function StepVectorLoupe({
  step,
  laneMode,
  t,
}: {
  step: StepIndex
  laneMode: LaneMode
  t: (key: string, options?: Record<string, unknown>) => string
}) {
  const isDual = laneMode === 'dual'

  if (step === 0) {
    const items = [
      { n: '1', label: 'MeLE Quieter 4C', sub: 'Mini PC Fanless', x: 24, y: 26, color: '#1e293b' },
      { n: '2', label: 'HDMI 2.0', sub: '→ ViewSonic', x: 204, y: 26, color: '#334155' },
      { n: '3', label: '52Pi Isolator', sub: 'USB Ground-Loop', x: 384, y: 26, color: '#0284c7' },
      { n: '4', label: 'BNTECHGO 18 AWG', sub: isDual ? '4 × 1.2 m (R/N)' : '2 × 1.2 m (R/N)', x: 564, y: 26, color: '#dc2626' },
      { n: '5', label: 'MOBOREST RCA', sub: isDual ? '4 × (+ / -)' : '2 × (+ / -)', x: 24, y: 122, color: '#059669' },
      { n: '6', label: 'Sabrent USB-DB9', sub: 'FTDI Serial', x: 204, y: 122, color: '#2563eb' },
      { n: '7', label: 'Behringer UFO202', sub: 'Switch = LINE', x: 384, y: 122, color: '#0f172a' },
      { n: '8', label: 'DB9 Female 1..9', sub: 'Screw Breakout', x: 564, y: 122, color: '#047857' },
      { n: '9', label: 'NOYITO PC817', sub: '12V Optocoupler', x: 24, y: 218, color: '#0f766e' },
      { n: '10', label: 'WAGO 221-413', sub: '2 × (3 levers)', x: 204, y: 218, color: '#d97706' },
      { n: 'T1', label: 'Flathead 2.5 mm', sub: 'Screwdriver', x: 384, y: 218, color: '#475569' },
      { n: 'T2', label: 'Stripper 18 AWG', sub: '8 mm gauge', x: 564, y: 218, color: '#475569' },
    ]
    return (
      <svg viewBox="0 0 744 316" className="w-full h-auto select-none" role="img" aria-label={t('dtManual.step0Title')}>
        <rect x="2" y="2" width="740" height="312" rx="16" fill="#FAF9F6" stroke="#E2E8F0" strokeWidth="2" />
        {items.map((it) => (
          <g key={it.n} transform={`translate(${it.x}, ${it.y})`}>
            <rect x="0" y="0" width="160" height="76" rx="12" fill="#FFFFFF" stroke="#CBD5E1" strokeWidth="1.5" />
            <rect x="10" y="12" width="30" height="30" rx="8" fill={it.color} />
            <text x="25" y="32" textAnchor="middle" fill="#FFFFFF" fontSize="12" fontWeight="800" fontFamily="system-ui, sans-serif">
              {it.n}
            </text>
            <text x="48" y="29" fill="#0F172A" fontSize="11.5" fontWeight="700" fontFamily="system-ui, sans-serif">
              {it.label}
            </text>
            <text x="48" y="46" fill="#475569" fontSize="10.5" fontWeight="600" fontFamily="system-ui, sans-serif">
              {it.sub}
            </text>
            <line x1="12" y1="60" x2="148" y2="60" stroke="#E2E8F0" strokeWidth="1.5" strokeDasharray="3 3" />
          </g>
        ))}
      </svg>
    )
  }

  if (step === 1) {
    return (
      <svg viewBox="0 0 760 300" className="w-full h-auto select-none" role="img" aria-label={t('dtManual.step1Title')}>
        <rect x="2" y="2" width="756" height="296" rx="16" fill="#FAF9F6" stroke="#E2E8F0" strokeWidth="2" />
        {/* Cable BNTECHGO 18 AWG */}
        <rect x="34" y="114" width="170" height="22" rx="4" fill="#DC2626" />
        <rect x="34" y="140" width="170" height="22" rx="4" fill="#1E293B" />
        <text x="118" y="130" textAnchor="middle" fill="#FFFFFF" fontSize="11" fontWeight="700">
          BNTECHGO 18 AWG (RED)
        </text>
        <text x="118" y="155" textAnchor="middle" fill="#FFFFFF" fontSize="11" fontWeight="700">
          BNTECHGO 18 AWG (BLACK)
        </text>
        {/* Puntas peladas 8 mm */}
        <rect x="204" y="120" width="44" height="10" rx="2" fill="#D97706" />
        <rect x="204" y="146" width="44" height="10" rx="2" fill="#D97706" />
        <line x1="204" y1="96" x2="248" y2="96" stroke="#0F172A" strokeWidth="1.5" />
        <line x1="204" y1="90" x2="204" y2="102" stroke="#0F172A" strokeWidth="1.5" />
        <line x1="248" y1="90" x2="248" y2="102" stroke="#0F172A" strokeWidth="1.5" />
        <text x="226" y="83" textAnchor="middle" fill="#0F172A" fontSize="11" fontWeight="700">
          {t('dtManual.svgStrip8mm')}
        </text>

        {/* Bloque verde MOBOREST */}
        <rect x="252" y="88" width="176" height="102" rx="12" fill="#059669" stroke="#065F46" strokeWidth="2.5" />
        <circle cx="305" cy="122" r="15" fill="#E2E8F0" stroke="#334155" strokeWidth="2" />
        <line x1="296" y1="122" x2="314" y2="122" stroke="#334155" strokeWidth="2.5" />
        <circle cx="305" cy="160" r="15" fill="#E2E8F0" stroke="#334155" strokeWidth="2" />
        <line x1="296" y1="160" x2="314" y2="160" stroke="#334155" strokeWidth="2.5" />

        <text x="348" y="127" fill="#FFFFFF" fontSize="18" fontWeight="900">
          (+)
        </text>
        <text x="348" y="166" fill="#FFFFFF" fontSize="18" fontWeight="900">
          (-)
        </text>
        <text x="340" y="76" textAnchor="middle" fill="#065F46" fontSize="13" fontWeight="800">
          MOBOREST RCA MALE
        </text>

        {/* Cuerpo negro y punta RCA */}
        <rect x="428" y="103" width="84" height="72" rx="8" fill="#1E293B" />
        <rect x="512" y="118" width="38" height="42" rx="4" fill="#CBD5E1" stroke="#475569" strokeWidth="2" />
        <rect x="550" y="132" width="44" height="14" rx="7" fill="#F59E0B" stroke="#B45309" strokeWidth="1.5" />

        {/* Etiquetas claras de polaridad */}
        <rect x="252" y="210" width="225" height="32" rx="8" fill="#FEF2F2" stroke="#FECACA" strokeWidth="1.5" />
        <text x="364" y="230" textAnchor="middle" fill="#B91C1C" fontSize="12" fontWeight="800">
          {t('dtManual.svgRedPlus')}
        </text>
        <rect x="492" y="210" width="234" height="32" rx="8" fill="#F1F5F9" stroke="#CBD5E1" strokeWidth="1.5" />
        <text x="609" y="230" textAnchor="middle" fill="#0F172A" fontSize="12" fontWeight="800">
          {t('dtManual.svgBlackMinus')}
        </text>

        {/* Contador dinámico 4 vs 2 cables */}
        <rect x="606" y="88" width="126" height="102" rx="12" fill="#FFFFFF" stroke="#DC2626" strokeWidth="2" />
        <text x="669" y="132" textAnchor="middle" fill="#DC2626" fontSize="30" fontWeight="900">
          {isDual ? '×4' : '×2'}
        </text>
        <text x="669" y="156" textAnchor="middle" fill="#334155" fontSize="11" fontWeight="700">
          {isDual ? 'J7 + J16 (1.2 m)' : 'J7 (1.2 m)'}
        </text>
      </svg>
    )
  }

  if (step === 2) {
    return (
      <svg viewBox="0 0 760 300" className="w-full h-auto select-none" role="img" aria-label={t('dtManual.step2Title')}>
        <rect x="2" y="2" width="756" height="296" rx="16" fill="#FAF9F6" stroke="#E2E8F0" strokeWidth="2" />

        {/* Monitor ViewSonic arriba */}
        <rect x="30" y="26" width="190" height="84" rx="10" fill="#FFFFFF" stroke="#334155" strokeWidth="2.5" />
        <rect x="40" y="36" width="170" height="54" rx="6" fill="#FEF2F2" stroke="#FECACA" strokeWidth="1.5" />
        <text x="125" y="60" textAnchor="middle" fill="#DC2626" fontSize="12" fontWeight="800">
          {t('dtManual.svgViewsonicWin1')}
        </text>
        <text x="125" y="77" textAnchor="middle" fill="#475569" fontSize="10" fontWeight="600">
          Kore Live Ticket (HDMI)
        </text>

        {/* Mini PC MeLE Quieter 4C */}
        <rect x="30" y="152" width="190" height="106" rx="14" fill="#1E293B" />
        <text x="125" y="186" textAnchor="middle" fill="#FFFFFF" fontSize="13.5" fontWeight="800">
          MeLE Quieter 4C
        </text>
        <text x="125" y="206" textAnchor="middle" fill="#94A3B8" fontSize="10.5" fontWeight="600">
          HDMI · Ethernet · 12V DC
        </text>
        <rect x="148" y="220" width="60" height="24" rx="6" fill="#0284C7" />
        <text x="178" y="236" textAnchor="middle" fill="#FFFFFF" fontSize="10.5" fontWeight="800">
          USB 1
        </text>

        {/* Cable HDMI subiendo */}
        <path d="M 125 152 L 125 110" stroke="#334155" strokeWidth="4" />

        {/* Aislador 52Pi */}
        <line x1="220" y1="232" x2="266" y2="232" stroke="#0284C7" strokeWidth="5" />
        <rect x="266" y="196" width="136" height="70" rx="12" fill="#E0F2FE" stroke="#0284C7" strokeWidth="2.5" />
        <text x="334" y="226" textAnchor="middle" fill="#0369A1" fontSize="12.5" fontWeight="800">
          52Pi USB Isolator
        </text>
        <text x="334" y="245" textAnchor="middle" fill="#0284C7" fontSize="10" fontWeight="700">
          0 Hz Ground-Loop Hum
        </text>

        {/* Cable USB hacia Behringer */}
        <line x1="402" y1="232" x2="454" y2="232" stroke="#0F172A" strokeWidth="5" />

        {/* Behringer UFO202-BK + Lupa del switch LINE */}
        <rect x="454" y="42" width="276" height="232" rx="16" fill="#FFFFFF" stroke="#CBD5E1" strokeWidth="2" />
        <rect x="474" y="60" width="236" height="72" rx="10" fill="#0F172A" />
        <text x="592" y="90" textAnchor="middle" fill="#FFFFFF" fontSize="14" fontWeight="800">
          Behringer UFO202-BK
        </text>
        <text x="592" y="112" textAnchor="middle" fill="#CBD5E1" fontSize="11" fontWeight="600">
          INPUT (L/R) · OUTPUT (L/R)
        </text>

        {/* Switch PHONO tachado vs LINE activo */}
        <rect x="478" y="150" width="104" height="44" rx="8" fill="#FEF2F2" stroke="#FCA5A5" strokeWidth="1.5" />
        <text x="530" y="177" textAnchor="middle" fill="#DC2626" fontSize="13" fontWeight="800">
          PHONO
        </text>
        <line x1="486" y1="158" x2="574" y2="186" stroke="#DC2626" strokeWidth="3" />
        <line x1="574" y1="158" x2="486" y2="186" stroke="#DC2626" strokeWidth="3" />

        <rect x="598" y="146" width="112" height="52" rx="10" fill="#DCFCE7" stroke="#16A34A" strokeWidth="2.5" />
        <text x="654" y="177" textAnchor="middle" fill="#15803D" fontSize="15" fontWeight="900">
          ✓ LINE
        </text>

        <text x="592" y="224" textAnchor="middle" fill="#15803D" fontSize="11.5" fontWeight="800">
          {t('dtManual.svgSwitchLockedLine')}
        </text>
        <text x="592" y="246" textAnchor="middle" fill="#B91C1C" fontSize="10.5" fontWeight="700">
          {t('dtManual.svgNeverPhono')}
        </text>
      </svg>
    )
  }

  if (step === 3) {
    const pins = [
      { n: '1', name: 'LINE OUT', wire: 'RED (+)', target: '→ Behringer INPUT (+)', fill: '#DC2626' },
      { n: '2', name: 'GROUND', wire: 'BLACK (-)', target: '→ Behringer INPUT (-)', fill: '#1E293B' },
      { n: '3', name: 'LINE IN', wire: 'RED (+)', target: '← Behringer OUTPUT (+)', fill: '#DC2626' },
      { n: '4', name: 'GROUND', wire: 'BLACK (-)', target: '← Behringer OUTPUT (-)', fill: '#1E293B' },
      { n: '5', name: 'NC / EMPTY', wire: t('dtManual.svgEmptyPin'), target: '—', fill: '#94A3B8' },
    ]
    return (
      <svg viewBox="0 0 760 330" className="w-full h-auto select-none" role="img" aria-label={t('dtManual.step3Title')}>
        <rect x="2" y="2" width="756" height="326" rx="16" fill="#FAF9F6" stroke="#E2E8F0" strokeWidth="2" />

        {/* Aviso superior: Apagar corriente + Sin desarmador */}
        <rect x="24" y="18" width="338" height="32" rx="8" fill="#FEF2F2" stroke="#FECACA" strokeWidth="1.5" />
        <text x="193" y="38" textAnchor="middle" fill="#B91C1C" fontSize="11" fontWeight="800">
          {t('dtManual.svgPowerOffFirst')}
        </text>
        <rect x="374" y="18" width="362" height="32" rx="8" fill="#ECFDF5" stroke="#A7F3D0" strokeWidth="1.5" />
        <text x="555" y="38" textAnchor="middle" fill="#065F46" fontSize="10.5" fontWeight="800">
          {t('dtManual.svgNoScrewdriver')}
        </text>

        {/* Bloque J7 (Carril 1 -> Blanco L) */}
        <rect x="24" y="64" width="430" height="244" rx="14" fill="#FFFFFF" stroke="#059669" strokeWidth="2.5" />
        <rect x="38" y="76" width="402" height="32" rx="8" fill="#059669" />
        <text x="239" y="96" textAnchor="middle" fill="#FFFFFF" fontSize="12.5" fontWeight="800">
          HME J7 (LANE 1) ↔ Behringer WHITE (L)
        </text>

        {pins.map((p, idx) => {
          const y = 120 + idx * 36
          return (
            <g key={p.n} transform={`translate(38, ${y})`}>
              {/* Palanquita negra superior */}
              <rect x="0" y="2" width="26" height="26" rx="5" fill="#0F172A" />
              <text x="13" y="19" textAnchor="middle" fill="#FFFFFF" fontSize="12" fontWeight="900">
                {p.n}
              </text>
              <text x="36" y="19" fill="#0F172A" fontSize="11.5" fontWeight="800">
                {p.name}
              </text>
              <rect x="122" y="4" width="96" height="22" rx="6" fill={p.fill} />
              <text x="170" y="19" textAnchor="middle" fill="#FFFFFF" fontSize="10.5" fontWeight="800">
                {p.wire}
              </text>
              <text x="230" y="19" fill="#334155" fontSize="11" fontWeight="700">
                {p.target}
              </text>
            </g>
          )
        })}

        {/* Bloque J16 (Carril 2 -> Rojo R) con estado dinámico 2 carriles vs 1 carril */}
        <g opacity={isDual ? 1 : 0.52}>
          <rect
            x="472"
            y="64"
            width="264"
            height="244"
            rx="14"
            fill="#FFFFFF"
            stroke={isDual ? '#DC2626' : '#94A3B8'}
            strokeWidth="2.5"
            strokeDasharray={isDual ? undefined : '6 4'}
          />
          <rect x="486" y="76" width="236" height="32" rx="8" fill={isDual ? '#DC2626' : '#64748B'} />
          <text x="604" y="96" textAnchor="middle" fill="#FFFFFF" fontSize="12" fontWeight="800">
            HME J16 (LANE 2) ↔ RED (R)
          </text>
          <text x="604" y="132" textAnchor="middle" fill={isDual ? '#B91C1C' : '#475569'} fontSize="10.5" fontWeight="800">
            {isDual ? t('dtManual.svgActive2Lanes') : t('dtManual.svgSkipped1Lane')}
          </text>
          <text x="604" y="166" textAnchor="middle" fill="#0F172A" fontSize="11.5" fontWeight="700">
            Pin 1 RED + Pin 2 BLACK → INPUT R
          </text>
          <text x="604" y="196" textAnchor="middle" fill="#0F172A" fontSize="11.5" fontWeight="700">
            Pin 3 RED + Pin 4 BLACK ← OUTPUT R
          </text>
          <text x="604" y="226" textAnchor="middle" fill="#64748B" fontSize="11" fontWeight="700">
            {t('dtManual.svgEmptyPin')}
          </text>
        </g>
      </svg>
    )
  }

  if (step === 4) {
    return (
      <svg viewBox="0 0 760 330" className="w-full h-auto select-none" role="img" aria-label={t('dtManual.step4Title')}>
        <rect x="2" y="2" width="756" height="326" rx="16" fill="#FAF9F6" stroke="#E2E8F0" strokeWidth="2" />

        {/* Columna izquierda: HME J6 + J1 */}
        <rect x="22" y="24" width="194" height="106" rx="12" fill="#FFFFFF" stroke="#059669" strokeWidth="2" />
        <text x="119" y="48" textAnchor="middle" fill="#065F46" fontSize="12" fontWeight="800">
          HME J6 &amp; J1 (HEADSET A1)
        </text>
        <rect x="36" y="60" width="166" height="26" rx="6" fill="#FEF2F2" stroke="#FCA5A5" />
        <text x="119" y="77" textAnchor="middle" fill="#B91C1C" fontSize="11" fontWeight="800">
          J6 Pin 4 (+12VDC)
        </text>
        <rect x="36" y="92" width="166" height="26" rx="6" fill="#EFF6FF" stroke="#93C5FD" />
        <text x="119" y="109" textAnchor="middle" fill="#1D4ED8" fontSize="11" fontWeight="800">
          J1 Pin 2 (/A1 Talk)
        </text>

        <rect x="22" y="152" width="194" height="152" rx="12" fill="#FFFFFF" stroke="#D97706" strokeWidth="2" />
        <text x="119" y="176" textAnchor="middle" fill="#B45309" fontSize="12" fontWeight="800">
          HME J1 (CAR DETECTOR)
        </text>
        <rect x="36" y="190" width="166" height="26" rx="6" fill="#FFFBEB" stroke="#FCD34D" />
        <text x="119" y="207" textAnchor="middle" fill="#92400E" fontSize="11" fontWeight="800">
          J1 Pin 3 (Loop +)
        </text>
        <rect x="36" y="224" width="166" height="26" rx="6" fill="#FFFBEB" stroke="#FCD34D" />
        <text x="119" y="241" textAnchor="middle" fill="#92400E" fontSize="11" fontWeight="800">
          J1 Pin 4 (Loop -)
        </text>
        <text x="119" y="276" textAnchor="middle" fill="#475569" fontSize="10" fontWeight="700">
          {t('dtManual.svgWhiteZoomTimer')}
        </text>

        {/* Columna central: NOYITO PC817 12V (SIN JUMPER · 2 HILOS EN SECUNDARIO) + 2× WAGO 221-413 */}
        <line x1="216" y1="73" x2="274" y2="73" stroke="#DC2626" strokeWidth="3" />
        <line x1="216" y1="105" x2="274" y2="105" stroke="#2563EB" strokeWidth="3" />

        <rect x="274" y="24" width="206" height="118" rx="12" fill="#ECFDF5" stroke="#0F766E" strokeWidth="2.5" />
        <text x="377" y="45" textAnchor="middle" fill="#0F766E" fontSize="12" fontWeight="900">
          NOYITO PC817 (12V)
        </text>
        <rect x="288" y="52" width="178" height="20" rx="5" fill="#FEF2F2" stroke="#FCA5A5" strokeWidth="1.2" />
        <text x="377" y="66" textAnchor="middle" fill="#B91C1C" fontSize="10" fontWeight="900">
          {t('dtManual.svgRemoveJumper')}
        </text>
        <text x="308" y="92" fill="#B91C1C" fontSize="11" fontWeight="800">
          IN+
        </text>
        <text x="308" y="116" fill="#1D4ED8" fontSize="11" fontWeight="800">
          IN-
        </text>
        <text x="412" y="92" textAnchor="middle" fill="#065F46" fontSize="10.5" fontWeight="900">
          OUT→#7 · GND→#8
        </text>
        <text x="412" y="114" textAnchor="middle" fill="#047857" fontSize="9.5" fontWeight="700">
          {t('dtManual.svgTwoWireSwitch')}
        </text>

        {/* 2 Pinzas WAGO 221-413 */}
        <line x1="216" y1="203" x2="274" y2="203" stroke="#D97706" strokeWidth="3" />
        <line x1="216" y1="237" x2="274" y2="237" stroke="#92400E" strokeWidth="3" />

        <rect x="274" y="162" width="206" height="142" rx="12" fill="#FFFBEB" stroke="#D97706" strokeWidth="2.5" />
        <text x="377" y="186" textAnchor="middle" fill="#B45309" fontSize="12.5" fontWeight="900">
          2× WAGO 221-413 (&quot;Y&quot;)
        </text>
        {/* 3 palanquitas naranjas ilustrativas */}
        <rect x="304" y="198" width="40" height="18" rx="4" fill="#F97316" />
        <rect x="356" y="198" width="40" height="18" rx="4" fill="#F97316" />
        <rect x="408" y="198" width="40" height="18" rx="4" fill="#F97316" />
        <text x="377" y="238" textAnchor="middle" fill="#78350F" fontSize="10.5" fontWeight="700">
          1: J1 Pin 3/4 · 2: ZOOM · 3: DB9
        </text>
        <text x="377" y="262" textAnchor="middle" fill="#B45309" fontSize="10" fontWeight="800">
          {t('dtManual.svgExistingZoomKeep')}
        </text>

        {/* Columna derecha: DB9 Hembra a Tornillos + Sabrent USB 2 */}
        <line x1="480" y1="84" x2="532" y2="84" stroke="#0F766E" strokeWidth="3.5" />
        <line x1="480" y1="216" x2="532" y2="216" stroke="#D97706" strokeWidth="3.5" />

        <rect x="532" y="24" width="206" height="280" rx="14" fill="#FFFFFF" stroke="#1D4ED8" strokeWidth="2.5" />
        <rect x="546" y="38" width="178" height="32" rx="8" fill="#1D4ED8" />
        <text x="635" y="58" textAnchor="middle" fill="#FFFFFF" fontSize="12" fontWeight="800">
          DB9 SCREWS → SABRENT USB 2
        </text>

        <text x="546" y="88" fill="#64748B" fontSize="10" fontWeight="800">
          {t('dtManual.svgPc817VplusEmpty')}
        </text>
        <text x="546" y="110" fill="#0F766E" fontSize="10.5" fontWeight="900">
          {t('dtManual.svgDb9Pin7Out')}
        </text>
        <text x="546" y="132" fill="#0F766E" fontSize="10.5" fontWeight="900">
          {t('dtManual.svgDb9Pin8Gnd')}
        </text>
        <text x="546" y="154" fill="#64748B" fontSize="10" fontWeight="800">
          {t('dtManual.svgDb9Pin5Empty')}
        </text>

        <line x1="550" y1="170" x2="720" y2="170" stroke="#E2E8F0" strokeWidth="1.5" />

        <text x="546" y="196" fill="#B45309" fontSize="10.5" fontWeight="800">
          {t('dtManual.svgDb9Pin4Wago')}
        </text>
        <text x="546" y="220" fill="#B45309" fontSize="10.5" fontWeight="800">
          {t('dtManual.svgDb9Pin6Wago')}
        </text>

        <rect x="550" y="252" width="170" height="34" rx="8" fill="#EFF6FF" stroke="#BFDBFE" />
        <text x="635" y="273" textAnchor="middle" fill="#1E40AF" fontSize="11" fontWeight="800">
          Sabrent FTDI → MeLE USB 2
        </text>
      </svg>
    )
  }

  // Step 5: Pantalla táctil HME EOS|HD Installer setup + Prueba Ventana 1
  return (
    <svg viewBox="0 0 760 300" className="w-full h-auto select-none" role="img" aria-label={t('dtManual.step5Title')}>
      <rect x="2" y="2" width="756" height="296" rx="16" fill="#FAF9F6" stroke="#E2E8F0" strokeWidth="2" />

      {/* Pantalla frontal HME EOS|HD */}
      <rect x="26" y="24" width="444" height="252" rx="16" fill="#1E293B" />
      <rect x="42" y="40" width="412" height="220" rx="10" fill="#FFFFFF" />
      <rect x="42" y="40" width="412" height="34" rx="10" fill="#0284C7" />
      <text x="248" y="62" textAnchor="middle" fill="#FFFFFF" fontSize="12" fontWeight="800">
        {t('dtManual.svgTouchscreenPath')}
      </text>

      {/* Parámetros exactos */}
      <rect x="58" y="88" width="182" height="58" rx="10" fill="#ECFDF5" stroke="#10B981" strokeWidth="2" />
      <text x="149" y="110" textAnchor="middle" fill="#047857" fontSize="11" fontWeight="700">
        Line In
      </text>
      <text x="149" y="133" textAnchor="middle" fill="#065F46" fontSize="16" fontWeight="900">
        Outbound
      </text>

      <rect x="256" y="88" width="182" height="58" rx="10" fill="#ECFDF5" stroke="#10B981" strokeWidth="2" />
      <text x="347" y="109" textAnchor="middle" fill="#047857" fontSize="10.5" fontWeight="700">
        {t('dtManual.svgHmeLineOut1213')}
      </text>
      <text x="347" y="133" textAnchor="middle" fill="#065F46" fontSize="14.5" fontWeight="900">
        Ceiling · Vol 12–13
      </text>

      <rect x="58" y="156" width="380" height="94" rx="10" fill="#F8FAFC" stroke="#CBD5E1" strokeWidth="1.5" />
      <text x="248" y="176" textAnchor="middle" fill="#0F172A" fontSize="10.5" fontWeight="800">
        {t('dtManual.svgHmeIsolationRow')}
      </text>
      <text x="114" y="204" textAnchor="middle" fill="#059669" fontSize="13" fontWeight="900">
        Inbound = 10
      </text>
      <text x="248" y="204" textAnchor="middle" fill="#DC2626" fontSize="12" fontWeight="900">
        {t('dtManual.svgHmeAchZero')}
      </text>
      <text x="386" y="204" textAnchor="middle" fill="#DC2626" fontSize="13" fontWeight="900">
        B ch = 0
      </text>
      <text x="248" y="234" textAnchor="middle" fill="#0369A1" fontSize="11" fontWeight="800">
        {t('dtManual.svgWinMic7375')}
      </text>

      {/* Prueba en vivo Ventana 1 */}
      <rect x="492" y="24" width="242" height="252" rx="16" fill="#FFFFFF" stroke="#CBD5E1" strokeWidth="2" />
      <rect x="508" y="42" width="210" height="70" rx="10" fill="#FEF2F2" stroke="#FECACA" strokeWidth="1.5" />
      <text x="613" y="70" textAnchor="middle" fill="#DC2626" fontSize="12" fontWeight="800">
        {t('dtManual.svgTestStep1')}
      </text>
      <text x="613" y="92" textAnchor="middle" fill="#7F1D1D" fontSize="10.5" fontWeight="600">
        ViewSonic Live Ticket (USD)
      </text>

      <rect x="508" y="128" width="210" height="70" rx="10" fill="#EFF6FF" stroke="#BFDBFE" strokeWidth="1.5" />
      <text x="613" y="156" textAnchor="middle" fill="#1D4ED8" fontSize="12" fontWeight="800">
        {t('dtManual.svgTestStep2')}
      </text>
      <text x="613" y="178" textAnchor="middle" fill="#1E3A8A" fontSize="10.5" fontWeight="600">
        PC817 OUT→#7 · GND→#8
      </text>

      <rect x="508" y="212" width="210" height="46" rx="10" fill="#ECFDF5" stroke="#A7F3D0" strokeWidth="1.5" />
      <text x="613" y="240" textAnchor="middle" fill="#065F46" fontSize="11.5" fontWeight="900">
        {t('dtManual.svgTestReady')}
      </text>
    </svg>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Panel Maestro: 5 Descubrimientos Físicos Certificados en Campo (#6 LA Central)
// ─────────────────────────────────────────────────────────────────────────────

function FieldCertifiedEngineeringSection({
  t,
}: {
  t: (key: string, options?: Record<string, unknown>) => string
}) {
  const [filter, setFilter] = useState<FieldDiscoveryFilter>('all')

  const filterButtons: Array<{ id: FieldDiscoveryFilter; labelKey: string }> = [
    { id: 'all', labelKey: 'dtManual.fieldFilterAll' },
    { id: 'a', labelKey: 'dtManual.fieldFilterA' },
    { id: 'b', labelKey: 'dtManual.fieldFilterB' },
    { id: 'c', labelKey: 'dtManual.fieldFilterC' },
    { id: 'd', labelKey: 'dtManual.fieldFilterD' },
    { id: 'e', labelKey: 'dtManual.fieldFilterE' },
  ]

  const pc817Rows = [
    {
      orig: t('dtManual.fieldARow1Orig'),
      wire: t('dtManual.fieldARow1Wire'),
      dest: t('dtManual.fieldARow1Dest'),
      elec: t('dtManual.fieldARow1Elec'),
      badgeClass: 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300 border border-red-300 dark:border-red-800',
    },
    {
      orig: t('dtManual.fieldARow2Orig'),
      wire: t('dtManual.fieldARow2Wire'),
      dest: t('dtManual.fieldARow2Dest'),
      elec: t('dtManual.fieldARow2Elec'),
      badgeClass: 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-900',
    },
    {
      orig: t('dtManual.fieldARow3Orig'),
      wire: t('dtManual.fieldARow3Wire'),
      dest: t('dtManual.fieldARow3Dest'),
      elec: t('dtManual.fieldARow3Elec'),
      badgeClass: 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700',
    },
    {
      orig: t('dtManual.fieldARow4Orig'),
      wire: t('dtManual.fieldARow4Wire'),
      dest: t('dtManual.fieldARow4Dest'),
      elec: t('dtManual.fieldARow4Elec'),
      badgeClass: 'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800',
    },
    {
      orig: t('dtManual.fieldARow5Orig'),
      wire: t('dtManual.fieldARow5Wire'),
      dest: t('dtManual.fieldARow5Dest'),
      elec: t('dtManual.fieldARow5Elec'),
      badgeClass: 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800',
    },
    {
      orig: t('dtManual.fieldARow6Orig'),
      wire: t('dtManual.fieldARow6Wire'),
      dest: t('dtManual.fieldARow6Dest'),
      elec: t('dtManual.fieldARow6Elec'),
      badgeClass: 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800',
    },
    {
      orig: t('dtManual.fieldARow7Orig'),
      wire: t('dtManual.fieldARow7Wire'),
      dest: t('dtManual.fieldARow7Dest'),
      elec: t('dtManual.fieldARow7Elec'),
      badgeClass: 'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800',
    },
  ]

  const gainStagingRows = [
    { pct: '54%', db: '0.0 dB', mult: '1.00×', status: t('dtManual.fieldBRow1Status'), rowClass: '' },
    { pct: '69%', db: '+3.0 dB', mult: '1.41×', status: t('dtManual.fieldBRow2Status'), rowClass: '' },
    { pct: '71%', db: '+4.0 dB', mult: '1.58×', status: t('dtManual.fieldBRow3Status'), rowClass: '' },
    {
      pct: '73% – 75%',
      db: '+5.0 a +6.0 dB',
      mult: '1.78× – 2.00×',
      status: t('dtManual.fieldBRow4Status'),
      rowClass: 'bg-emerald-50/80 dark:bg-emerald-950/30 font-semibold',
    },
    { pct: '81%', db: '+10.0 dB', mult: '3.16×', status: t('dtManual.fieldBRow5Status'), rowClass: '' },
    { pct: '83% – 84%', db: '+12.0 dB', mult: '3.98×', status: t('dtManual.fieldBRow6Status'), rowClass: '' },
    { pct: '85%', db: '+13.3 dB', mult: '4.62×', status: t('dtManual.fieldBRow7Status'), rowClass: '' },
    {
      pct: '100%',
      db: '+30.0 dB',
      mult: '31.62×',
      status: t('dtManual.fieldBRow8Status'),
      rowClass: 'bg-red-50/80 dark:bg-red-950/30 text-red-900 dark:text-red-200 font-semibold',
    },
  ]

  return (
    <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600 p-4 sm:p-6 shadow-2xs space-y-5">
      {/* Cabecera limpia SM TEG (cero gradiente oscuro tipo IA) */}
      <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
        <div className="flex items-start gap-3.5">
          <span className="p-2.5 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 rounded-xl border border-red-200 dark:border-red-900/60 shrink-0 mt-0.5">
            <ShieldCheck className="w-5 h-5" />
          </span>
          <div>
            <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-[11px] font-bold tracking-wide text-red-700 dark:text-red-300 mb-1.5">
              {t('dtManual.fieldSectionBadge')}
            </div>
            <h2 className="text-lg sm:text-xl font-bold text-slate-900 dark:text-white">
              {t('dtManual.fieldSectionTitle')}
            </h2>
            <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-0.5 max-w-4xl">
              {t('dtManual.fieldSectionSubtitle')}
            </p>
          </div>
        </div>
      </div>

      {/* Barra de filtros sobria sobre fondo claro */}
      <div className="flex flex-wrap items-center gap-2 print:hidden">
        {filterButtons.map((btn) => {
          const active = filter === btn.id
          return (
            <button
              key={btn.id}
              type="button"
              onClick={() => setFilter(btn.id)}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-colors cursor-pointer ${
                active
                  ? 'bg-red-600 border-red-600 text-white shadow-2xs'
                  : 'bg-white dark:bg-slate-950 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
            >
              {t(btn.labelKey)}
            </button>
          )
        })}
      </div>

      <div className="space-y-5">
        {/* (A) Conexión Exacta Salvavidas NOYITO PC817 (12V) -> Sabrent COM3 (< 15 ms) */}
        {(filter === 'all' || filter === 'a') && (
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 p-4 sm:p-5 space-y-3.5">
            <div>
              <span className="inline-block px-2.5 py-0.5 rounded-md bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900/60 text-[11px] font-extrabold text-red-700 dark:text-red-300 mb-1.5">
                {t('dtManual.fieldABadge')}
              </span>
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                {t('dtManual.fieldATitle')}
              </h3>
              <p className="text-xs sm:text-sm text-slate-700 dark:text-slate-300 mt-1.5 leading-relaxed">
                {t('dtManual.fieldAWhyTrap')}
              </p>
            </div>

            <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-100 dark:bg-slate-800/90 text-slate-900 dark:text-white border-b-2 border-slate-300 dark:border-slate-700">
                    <th className="py-2.5 px-3 font-extrabold">{t('dtManual.fieldATableColOrigin')}</th>
                    <th className="py-2.5 px-3 font-extrabold">{t('dtManual.fieldATableColWire')}</th>
                    <th className="py-2.5 px-3 font-extrabold">{t('dtManual.fieldATableColDest')}</th>
                    <th className="py-2.5 px-3 font-extrabold">{t('dtManual.fieldATableColElec')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {pc817Rows.map((row) => (
                    <tr key={row.orig} className="text-slate-800 dark:text-slate-200">
                      <td className="py-2.5 px-3 font-bold whitespace-nowrap">{row.orig}</td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span className={`inline-block px-2 py-0.5 rounded-md text-[11px] font-extrabold ${row.badgeClass}`}>
                          {row.wire}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 font-bold whitespace-nowrap">{row.dest}</td>
                      <td className="py-2.5 px-3 text-slate-600 dark:text-slate-300">{row.elec}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* (B) Tabla Exacta de Gain Staging (HME Line Out 12-13 + Behringer UFO202-BK TI PCM2902) */}
        {(filter === 'all' || filter === 'b') && (
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 p-4 sm:p-5 space-y-3.5">
            <div>
              <span className="inline-block px-2.5 py-0.5 rounded-md bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900/60 text-[11px] font-extrabold text-red-700 dark:text-red-300 mb-1.5">
                {t('dtManual.fieldBBadge')}
              </span>
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                {t('dtManual.fieldBTitle')}
              </h3>
              <p className="text-xs sm:text-sm text-slate-700 dark:text-slate-300 mt-1.5 leading-relaxed">
                {t('dtManual.fieldBWhyClip')}
              </p>
            </div>

            <div className="rounded-xl border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 p-3.5 text-xs sm:text-sm font-semibold text-emerald-950 dark:text-emerald-200 leading-relaxed">
              {t('dtManual.fieldBRecipeBox')}
            </div>

            <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-100 dark:bg-slate-800/90 text-slate-900 dark:text-white border-b-2 border-slate-300 dark:border-slate-700">
                    <th className="py-2.5 px-3 font-extrabold">{t('dtManual.fieldBColWinPct')}</th>
                    <th className="py-2.5 px-3 font-extrabold">{t('dtManual.fieldBColDb')}</th>
                    <th className="py-2.5 px-3 font-extrabold">{t('dtManual.fieldBColMult')}</th>
                    <th className="py-2.5 px-3 font-extrabold">{t('dtManual.fieldBColStatus')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {gainStagingRows.map((row) => (
                    <tr key={row.pct} className={`text-slate-800 dark:text-slate-200 ${row.rowClass}`}>
                      <td className="py-2.5 px-3 font-extrabold whitespace-nowrap">{row.pct}</td>
                      <td className="py-2.5 px-3 font-bold whitespace-nowrap">{row.db}</td>
                      <td className="py-2.5 px-3 font-mono whitespace-nowrap">{row.mult}</td>
                      <td className="py-2.5 px-3">{row.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              {t('dtManual.fieldBUfoWarrantyNote')}
            </p>
          </div>
        )}

        {/* (C) Audio de Kore en Cocina y Caja Hoy Mismo (PHONES 3.5 mm · 2 Minutos) + (D) Aislamiento 0.0 Torre 2 -> Torre 1 */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {(filter === 'all' || filter === 'c') && (
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 p-4 sm:p-5 space-y-3">
              <div>
                <span className="inline-block px-2.5 py-0.5 rounded-md bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900/60 text-[11px] font-extrabold text-red-700 dark:text-red-300 mb-1.5">
                  {t('dtManual.fieldCBadge')}
                </span>
                <h3 className="text-base font-bold text-slate-900 dark:text-white">
                  {t('dtManual.fieldCTitle')}
                </h3>
              </div>

              <div className="space-y-2 text-xs sm:text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                <p className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3">
                  {t('dtManual.fieldCStep1')}
                </p>
                <p className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3">
                  {t('dtManual.fieldCStep2')}
                </p>
              </div>

              <div className="space-y-2">
                <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 p-3 text-xs text-amber-950 dark:text-amber-200 leading-relaxed font-medium">
                  {t('dtManual.fieldCRule1')}
                </div>
                <div className="rounded-xl border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 p-3 text-xs text-red-950 dark:text-red-200 leading-relaxed font-medium">
                  {t('dtManual.fieldCRule2')}
                </div>
              </div>
            </div>
          )}

          {(filter === 'all' || filter === 'd') && (
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 p-4 sm:p-5 space-y-3">
              <div>
                <span className="inline-block px-2.5 py-0.5 rounded-md bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900/60 text-[11px] font-extrabold text-red-700 dark:text-red-300 mb-1.5">
                  {t('dtManual.fieldDBadge')}
                </span>
                <h3 className="text-base font-bold text-slate-900 dark:text-white">
                  {t('dtManual.fieldDTitle')}
                </h3>
                <p className="text-xs sm:text-sm text-slate-700 dark:text-slate-300 mt-1.5 leading-relaxed">
                  {t('dtManual.fieldDRootCause')}
                </p>
              </div>

              <ul className="space-y-2 text-xs sm:text-sm text-slate-800 dark:text-slate-200 leading-relaxed">
                <li className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3">
                  {t('dtManual.fieldDItem1')}
                </li>
                <li className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3">
                  {t('dtManual.fieldDItem2')}
                </li>
                <li className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3">
                  {t('dtManual.fieldDItem3')}
                </li>
                <li className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3">
                  {t('dtManual.fieldDItem4')}
                </li>
              </ul>
            </div>
          )}
        </div>

        {/* (E) Eliminación de Batería BAT51 (Dummy Battery 3.85 V DC) + Caja Industrial Fase 2 (DPDT Fail-Safe Relay) */}
        {(filter === 'all' || filter === 'e') && (
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 p-4 sm:p-5 space-y-3.5">
            <div>
              <span className="inline-block px-2.5 py-0.5 rounded-md bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900/60 text-[11px] font-extrabold text-red-700 dark:text-red-300 mb-1.5">
                {t('dtManual.fieldEBadge')}
              </span>
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                {t('dtManual.fieldETitle')}
              </h3>
              <p className="text-xs sm:text-sm text-slate-700 dark:text-slate-300 mt-1.5 leading-relaxed">
                {t('dtManual.fieldEStep0')}
              </p>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 space-y-2">
                <h4 className="text-xs sm:text-sm font-extrabold text-slate-900 dark:text-white">
                  {t('dtManual.fieldEPhase1Title')}
                </h4>
                <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                  {t('dtManual.fieldEPhase1Body')}
                </p>
              </div>

              <div className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 space-y-2">
                <h4 className="text-xs sm:text-sm font-extrabold text-slate-900 dark:text-white">
                  {t('dtManual.fieldEPhase2Title')}
                </h4>
                <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                  {t('dtManual.fieldEPhase2Body')}
                </p>
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Contenido Principal del Manual + Simulador 3D Genie 4
// ─────────────────────────────────────────────────────────────────────────────

function DriveThruInstallManualContent() {
  const { t } = useLanguage()

  const [laneMode, setLaneMode] = useState<LaneMode>('dual')
  const [activeStep, setActiveStep] = useState<StepIndex>(0)
  const [completedSteps, setCompletedSteps] = useState<number[]>([])
  const [loupeZoom, setLoupeZoom] = useState<LoupeZoom>(1)

  // Carga visual de la lámina Nano Banana + Lightbox
  const [sheetLoading, setSheetLoading] = useState<boolean>(true)
  const [sheetError, setSheetError] = useState<boolean>(false)
  const [lightboxOpen, setLightboxOpen] = useState<boolean>(false)
  const [lightboxZoom, setLightboxZoom] = useState<1 | 1.5 | 2.25>(1)

  // Estado del Simulador 3D Genie 4 (`models/genie-4`)
  const [genieOpen, setGenieOpen] = useState<boolean>(false)
  const [geniePhase, setGeniePhase] = useState<GeniePhase>('idle')
  const [genieError, setGenieError] = useState<string | null>(null)
  const [genieSecondsLeft, setGenieSecondsLeft] = useState<number>(GENIE_MAX_SECONDS)
  const [genieCompressedKb, setGenieCompressedKb] = useState<string | null>(null)
  const [genieSteerText, setGenieSteerText] = useState<string>('')
  const [activeKeysUi, setActiveKeysUi] = useState<string[]>([])

  const sheetImgRef = useRef<HTMLImageElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const genieHandleRef = useRef<ActiveGenieHandle | null>(null)
  const heldKeysRef = useRef<Set<string>>(new Set())
  const countdownTimerRef = useRef<number | null>(null)
  const stoppingLockRef = useRef<boolean>(false)

  const currentStepDef = STEPS[activeStep]

  // Hidratar progreso y selector de carriles desde localStorage
  useEffect(() => {
    try {
      const savedDone = localStorage.getItem(STORAGE_PROGRESS_KEY)
      if (savedDone) {
        const parsed = JSON.parse(savedDone)
        if (Array.isArray(parsed)) {
          setCompletedSteps(parsed.filter((n) => typeof n === 'number' && n >= 0 && n <= 5))
        }
      }
      const savedLane = localStorage.getItem(STORAGE_LANE_KEY)
      if (savedLane === 'dual' || savedLane === 'single') {
        setLaneMode(savedLane)
      }
    } catch {
      // ignore localStorage parse failure
    }
  }, [])

  const goToStep = useCallback(
    (idx: StepIndex) => {
      if (idx === activeStep) return
      setSheetLoading(true)
      setSheetError(false)
      setLightboxZoom(1)
      setActiveStep(idx)
    },
    [activeStep],
  )

  // Si la lámina PNG ya estaba decodificada en caché del navegador, limpiar el loader de inmediato tras el commit
  useEffect(() => {
    const imgEl = sheetImgRef.current
    if (imgEl && imgEl.complete && imgEl.naturalWidth > 0) {
      setSheetLoading(false)
    }
  }, [activeStep])

  const selectLaneMode = useCallback((mode: LaneMode) => {
    setLaneMode(mode)
    try {
      localStorage.setItem(STORAGE_LANE_KEY, mode)
    } catch {
      // ignore
    }
  }, [])

  const toggleStepCompleted = useCallback((idx: StepIndex) => {
    setCompletedSteps((prev) => {
      const exists = prev.includes(idx)
      const next = exists ? prev.filter((item) => item !== idx) : [...prev, idx].sort((a, b) => a - b)
      try {
        localStorage.setItem(STORAGE_PROGRESS_KEY, JSON.stringify(next))
      } catch {
        // ignore
      }
      return next
    })
  }, [])

  const resetAllProgress = useCallback(() => {
    setCompletedSteps([])
    try {
      localStorage.removeItem(STORAGE_PROGRESS_KEY)
    } catch {
      // ignore
    }
  }, [])

  // Respaldo de cancelación en backend (`DELETE /api/drive-thru/kore/genie-world`)
  const sendBackendCancelKeepalive = useCallback((interactionId: string) => {
    if (!interactionId) return
    try {
      void fetch('/api/drive-thru/kore/genie-world', {
        method: 'DELETE',
        headers: getAuthHeaders(),
        body: JSON.stringify({ interactionId }),
        keepalive: true,
      }).catch(() => {})
    } catch {
      // ignore
    }
  }, [])

  // Liberación segura de todas las teclas presionadas (`blur` / `visibilitychange` / `stop`)
  const releaseAllHeldKeys = useCallback(() => {
    const activeHandle = genieHandleRef.current
    if (heldKeysRef.current.size === 0) return
    for (const input of heldKeysRef.current) {
      if (activeHandle && !activeHandle.completedCleanly) {
        void activeHandle.session
          .send({
            event_type: 'user_action',
            action: 'key_up',
            input,
          })
          .catch(() => {})
      }
    }
    heldKeysRef.current.clear()
    setActiveKeysUi([])
  }, [])

  // Cierre limpio y corte inmediato de facturación (`await session.complete()`)
  const stopGenieWorld = useCallback(
    async (reason: 'manual' | 'timeout' | 'unmount' = 'manual') => {
      if (stoppingLockRef.current) return
      const handle = genieHandleRef.current
      if (!handle) {
        if (reason !== 'unmount') {
          setGeniePhase(reason === 'timeout' ? 'timeout' : 'idle')
        }
        return
      }

      stoppingLockRef.current = true
      if (countdownTimerRef.current !== null) {
        window.clearInterval(countdownTimerRef.current)
        countdownTimerRef.current = null
      }

      releaseAllHeldKeys()
      if (reason !== 'unmount') {
        setGeniePhase('stopping')
      }

      genieHandleRef.current = null

      try {
        await Promise.race([
          handle.session.complete(),
          new Promise((_, reject) => window.setTimeout(() => reject(new Error('complete_timeout')), 6_000)),
        ])
        handle.completedCleanly = true
        await Promise.race([
          handle.eventLoop,
          new Promise((resolve) => window.setTimeout(resolve, 1_500)),
        ])
      } catch {
        // Si session.complete() no alcanzó a confirmar, disparamos respaldo DELETE al servidor
        sendBackendCancelKeepalive(handle.interactionId)
      } finally {
        try {
          handle.session.transport.setVideoElement(null)
        } catch {
          // ignore
        }
        if (videoRef.current) {
          videoRef.current.srcObject = null
        }
        stoppingLockRef.current = false
        if (reason !== 'unmount') {
          setGeniePhase(reason === 'timeout' ? 'timeout' : 'ended')
        }
      }
    },
    [releaseAllHeldKeys, sendBackendCancelKeepalive],
  )

  // Iniciar sesión interactiva 3D con Genie 4 (`models/genie-4` en `v1beta` sobre WebRTC)
  const startGenieWorld = useCallback(async () => {
    if (geniePhase === 'connecting' || geniePhase === 'live' || geniePhase === 'stopping') return

    setGenieError(null)
    setGenieCompressedKb(null)
    setGenieSecondsLeft(GENIE_MAX_SECONDS)
    setGeniePhase('connecting')

    let mintedInteractionId = ''

    try {
      // 1. Comprimir en paralelo la lámina 16:9 actual (< 40 KB JPEG raw) y pedir token efímero autenticado
      const [compressedImage, tokenResponse] = await Promise.all([
        compressStepPlateTo16x9Jpeg(currentStepDef.imagePath),
        fetch('/api/drive-thru/kore/genie-world', {
          method: 'POST',
          headers: getAuthHeaders(),
          signal: AbortSignal.timeout(30_000),
        }),
      ])

      const tokenJson = (await tokenResponse.json().catch(() => null)) as
        | { interactionId?: string; authToken?: string; error?: string }
        | null

      if (!tokenResponse.ok || !tokenJson?.interactionId || !tokenJson?.authToken) {
        throw new Error(tokenJson?.error || `HTTP ${tokenResponse.status}`)
      }

      mintedInteractionId = tokenJson.interactionId
      const ephemeralAuthToken = tokenJson.authToken

      // 2. Autenticar cliente navegador con el token efímero (jamás GEMINI_API_KEY)
      const clientAi = new GoogleGenAI({
        apiKey: ephemeralAuthToken,
        apiVersion: 'v1beta',
      })

      // 3. Abrir conexión WebRTC con el transporte integrado del SDK
      const session = await clientAi.interactions.connect(
        mintedInteractionId,
        { transport: 'webrtc', api_version: 'v1beta' },
        { timeout_ms: 30_000 },
      )

      const videoEl = videoRef.current
      if (videoEl) {
        session.transport.setVideoElement(videoEl)
      }

      // 4. Un único consumidor `session.receive()` activo en segundo plano (sin while(true) externo)
      const eventLoop = (async () => {
        try {
          for await (const rawEvent of session.receive()) {
            const ev = rawEvent as { event_type?: string; error?: { message?: string } | string }
            if (ev?.event_type === 'error') {
              const errText =
                typeof ev.error === 'string'
                  ? ev.error
                  : ev.error?.message || 'Genie 4 stream error'
              setGenieError(errText)
            } else if (
              ev?.event_type === 'interaction.completed' ||
              ev?.event_type === 'interaction.canceled'
            ) {
              break
            }
          }
        } catch (streamErr) {
          const msg = streamErr instanceof Error ? streamErr.message : String(streamErr ?? '')
          if (msg && !/closed|aborted|completed|canceled/i.test(msg)) {
            setGenieError(msg)
          }
        }
      })()

      const handle: ActiveGenieHandle = {
        interactionId: mintedInteractionId,
        session: session as unknown as ActiveGenieHandle['session'],
        eventLoop,
        completedCleanly: false,
      }
      genieHandleRef.current = handle

      // 5. Construir y verificar `world_setup` con `reference_image` al nivel raíz (sin campo "type")
      const promptText = t(currentStepDef.geniePromptKey)
      const worldSetupPayload: {
        event_type: 'world_setup'
        world_prompt: { text: string }
        reference_image?: { mime_type: 'image/jpeg'; data: string }
      } = {
        event_type: 'world_setup',
        world_prompt: { text: promptText },
      }

      if (compressedImage && compressedImage.rawBytes < MAX_RAW_JPEG_BYTES) {
        const candidateWithImage = {
          ...worldSetupPayload,
          reference_image: {
            mime_type: 'image/jpeg' as const,
            data: compressedImage.base64,
          },
        }
        const serializedBytes = new TextEncoder().encode(JSON.stringify(candidateWithImage)).byteLength
        if (serializedBytes < MAX_WEBRTC_JSON_BYTES) {
          worldSetupPayload.reference_image = candidateWithImage.reference_image
          setGenieCompressedKb((compressedImage.rawBytes / 1024).toFixed(1))
        }
      }

      await session.send(worldSetupPayload)

      setGeniePhase('live')

      // 6. Contador visible de 90s con auto-cierre preventivo para proteger consumo de video tokens
      const startedAt = Date.now()
      if (countdownTimerRef.current !== null) {
        window.clearInterval(countdownTimerRef.current)
      }
      countdownTimerRef.current = window.setInterval(() => {
        const elapsedSec = Math.floor((Date.now() - startedAt) / 1000)
        const remaining = Math.max(0, GENIE_MAX_SECONDS - elapsedSec)
        setGenieSecondsLeft(remaining)
        if (remaining <= 0) {
          void stopGenieWorld('timeout')
        }
      }, 500)
    } catch (err) {
      if (mintedInteractionId) {
        sendBackendCancelKeepalive(mintedInteractionId)
      }
      genieHandleRef.current = null
      const msg = err instanceof Error ? err.message : String(err ?? 'Error')
      setGenieError(msg)
      setGeniePhase('error')
    }
  }, [currentStepDef, geniePhase, sendBackendCancelKeepalive, stopGenieWorld, t])

  // Controles de teclado en tiempo real (`WASD` + Flechas, ignorando `e.repeat` y liberando en `blur`)
  useEffect(() => {
    if (geniePhase !== 'live') return

    const isTypingInField = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false
      const tag = target.tagName
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || isTypingInField(e.target)) return
      const input = KEY_MAP[e.code]
      const handle = genieHandleRef.current
      if (!input || !handle || heldKeysRef.current.has(input)) return
      e.preventDefault()
      heldKeysRef.current.add(input)
      setActiveKeysUi(Array.from(heldKeysRef.current))
      void handle.session
        .send({
          event_type: 'user_action',
          action: 'key_down',
          input,
        })
        .catch(() => {})
    }

    const onKeyUp = (e: KeyboardEvent) => {
      const input = KEY_MAP[e.code]
      const handle = genieHandleRef.current
      if (!input || !heldKeysRef.current.delete(input)) return
      e.preventDefault()
      setActiveKeysUi(Array.from(heldKeysRef.current))
      if (handle) {
        void handle.session
          .send({
            event_type: 'user_action',
            action: 'key_up',
            input,
          })
          .catch(() => {})
      }
    }

    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') {
        releaseAllHeldKeys()
      }
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', releaseAllHeldKeys)
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', releaseAllHeldKeys)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      releaseAllHeldKeys()
    }
  }, [geniePhase, releaseAllHeldKeys])

  // Respaldo de corte de facturación en `pagehide` y desmontaje del componente
  useEffect(() => {
    const onPageHide = () => {
      const handle = genieHandleRef.current
      if (!handle || handle.completedCleanly) return
      sendBackendCancelKeepalive(handle.interactionId)
    }

    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      if (countdownTimerRef.current !== null) {
        window.clearInterval(countdownTimerRef.current)
      }
      const handle = genieHandleRef.current
      if (handle && !handle.completedCleanly) {
        sendBackendCancelKeepalive(handle.interactionId)
        void stopGenieWorld('unmount')
      }
    }
  }, [sendBackendCancelKeepalive, stopGenieWorld])

  // Botones táctiles / puntero para iPad y pantallas touch
  const pressVirtualKey = useCallback((input: string) => {
    const handle = genieHandleRef.current
    if (!handle || heldKeysRef.current.has(input)) return
    heldKeysRef.current.add(input)
    setActiveKeysUi(Array.from(heldKeysRef.current))
    void handle.session
      .send({
        event_type: 'user_action',
        action: 'key_down',
        input,
      })
      .catch(() => {})
  }, [])

  const releaseVirtualKey = useCallback((input: string) => {
    const handle = genieHandleRef.current
    if (!heldKeysRef.current.delete(input)) return
    setActiveKeysUi(Array.from(heldKeysRef.current))
    if (handle) {
      void handle.session
        .send({
          event_type: 'user_action',
          action: 'key_up',
          input,
        })
        .catch(() => {})
    }
  }, [])

  // Guía de escena mid-session (`session.send(text)`)
  const sendSteeringPrompt = useCallback((text: string) => {
    const trimmed = text.trim()
    const handle = genieHandleRef.current
    if (!trimmed || !handle) return
    void handle.session.send(trimmed).catch(() => {})
  }, [])

  const handleCloseGenieModal = useCallback(async () => {
    if (genieHandleRef.current) {
      await stopGenieWorld('manual')
    }
    setGenieOpen(false)
    setGeniePhase('idle')
    setGenieError(null)
  }, [stopGenieWorld])

  const steerPresets = useMemo(
    () => [
      { label: t('dtManual.genieSteerPreset1Label'), prompt: t('dtManual.genieSteerPreset1Prompt') },
      { label: t('dtManual.genieSteerPreset2Label'), prompt: t('dtManual.genieSteerPreset2Prompt') },
      { label: t('dtManual.genieSteerPreset3Label'), prompt: t('dtManual.genieSteerPreset3Prompt') },
      { label: t('dtManual.genieSteerPreset4Label'), prompt: t('dtManual.genieSteerPreset4Prompt') },
    ],
    [t],
  )

  const isCurrentStepDone = completedSteps.includes(activeStep)
  const progressPct = Math.round((completedSteps.length / STEPS.length) * 100)

  const formatPartQty = (part: StepPartRequirement) => {
    const count = laneMode === 'dual' ? part.qtyDual : part.qtySingle
    if (part.isMeters) return t('dtManual.qtyMeters', { count })
    return count === 1 ? t('dtManual.qtySingular', { count }) : t('dtManual.qtyPlural', { count })
  }

  return (
    <div className="max-w-7xl mx-auto px-3 sm:px-6 py-6 print:px-0 print:py-0 space-y-5">
      {/* Cabecera Principal — Estándar nativo limpio SM TEG (ui-design-native-teg.md) */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-5">
        <div className="flex items-start gap-3.5">
          <span className="p-2.5 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 rounded-xl border border-red-200 dark:border-red-900/60 shadow-2xs shrink-0 mt-0.5 print:hidden">
            <Wrench className="w-5 h-5" />
          </span>
          <div>
            <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-[11px] font-bold tracking-wide text-red-700 dark:text-red-300 mb-1.5">
              <Radio className="w-3.5 h-3.5" />
              {t('dtManual.badgeOfficial')}
            </div>
            <h1 className="text-xl md:text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
              {t('dtManual.pageTitle')}
            </h1>
            <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5 max-w-3xl">
              {t('dtManual.pageSubtitle')}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 print:hidden">
          <Link
            href="/drive-thru?tab=kore"
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-sm font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            {t('dtManual.backToSimulator')}
          </Link>

          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-sm font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <Printer className="w-4 h-4" />
            {t('dtManual.printManual')}
          </button>

          <button
            type="button"
            onClick={() => setGenieOpen(true)}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-bold bg-red-600 hover:bg-red-700 text-white shadow-2xs transition-colors cursor-pointer"
          >
            <Compass className="w-4 h-4" />
            {t('dtManual.openGenieBtn')}
          </button>
        </div>
      </div>

      {/* Barra Superior Blanca: Selector 2 Carriles (Los Ángeles · Central y Washington) vs 1 Carril + Progreso */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Layers className="w-4 h-4 text-red-600" />
              {t('dtManual.laneSelectorLabel')}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              {t('dtManual.laneSelectorHint')}
            </p>
          </div>

          {/* Barra de progreso compacta */}
          <div className="flex items-center gap-3">
            <div className="min-w-[190px]">
              <div className="flex items-center justify-between text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                <span>{t('dtManual.progressLabel')}</span>
                <span>{t('dtManual.stepsCompletedCount', { done: completedSteps.length, total: STEPS.length })}</span>
              </div>
              <div className="h-2 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-red-600 transition-all duration-300"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </div>
            {completedSteps.length > 0 && (
              <button
                type="button"
                onClick={resetAllProgress}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer print:hidden"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                {t('dtManual.resetProgress')}
              </button>
            )}
          </div>
        </div>

        {/* Tarjetas selectoras de carril */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => selectLaneMode('dual')}
            className={`text-left rounded-xl p-3.5 border-2 transition-all cursor-pointer ${
              laneMode === 'dual'
                ? 'border-red-600 bg-red-50/50 dark:bg-red-950/20'
                : 'border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/40 hover:border-slate-300'
            }`}
          >
            <div className="flex items-center justify-between gap-2 mb-1">
              <span className="text-sm font-bold text-slate-900 dark:text-white">
                {t('dtManual.laneDualTitle')}
              </span>
              <span
                className={`px-2 py-0.5 rounded-md text-[11px] font-extrabold ${
                  laneMode === 'dual'
                    ? 'bg-red-600 text-white'
                    : 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200'
                }`}
              >
                {t('dtManual.laneDualBadge')}
              </span>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-400">{t('dtManual.laneDualSub')}</p>
          </button>

          <button
            type="button"
            onClick={() => selectLaneMode('single')}
            className={`text-left rounded-xl p-3.5 border-2 transition-all cursor-pointer ${
              laneMode === 'single'
                ? 'border-red-600 bg-red-50/50 dark:bg-red-950/20'
                : 'border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/40 hover:border-slate-300'
            }`}
          >
            <div className="flex items-center justify-between gap-2 mb-1">
              <span className="text-sm font-bold text-slate-900 dark:text-white">
                {t('dtManual.laneSingleTitle')}
              </span>
              <span
                className={`px-2 py-0.5 rounded-md text-[11px] font-extrabold ${
                  laneMode === 'single'
                    ? 'bg-red-600 text-white'
                    : 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200'
                }`}
              >
                {t('dtManual.laneSingleBadge')}
              </span>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-400">{t('dtManual.laneSingleSub')}</p>
          </button>
        </div>

        {/* Navegador de capítulos del Libro Paso 0 .. Paso 5 */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 pt-1 print:hidden">
          {STEPS.map((st) => {
            const isCurrent = st.index === activeStep
            const isDone = completedSteps.includes(st.index)
            return (
              <button
                key={st.index}
                type="button"
                onClick={() => goToStep(st.index)}
                className={`flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                  isCurrent
                    ? 'bg-red-600 border-red-600 text-white shadow-2xs'
                    : isDone
                      ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-300 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200'
                      : 'bg-white dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-900'
                }`}
              >
                <div className="min-w-0">
                  <div className="text-[11px] font-extrabold uppercase tracking-wider opacity-90">
                    {t('dtManual.stepLabel', { num: st.index })}
                  </div>
                  <div className="text-xs font-semibold truncate mt-0.5">
                    {t(st.titleKey)}
                  </div>
                </div>
                {isDone && (
                  <CheckCircle2
                    className={`w-4 h-4 shrink-0 ${isCurrent ? 'text-white' : 'text-emerald-600 dark:text-emerald-400'}`}
                  />
                )}
              </button>
            )
          })}
        </div>
      </div>

      {/* Página Activa del Libro de Armado */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600 p-4 sm:p-6 shadow-2xs space-y-6">
        {/* Encabezado del Paso */}
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div className="flex items-start gap-3.5">
            <div className="w-11 h-11 rounded-xl bg-red-600 text-white font-black text-lg flex items-center justify-center shrink-0">
              {activeStep}
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs font-extrabold uppercase tracking-wider text-red-600 dark:text-red-400">
                  {t('dtManual.stepLabel', { num: activeStep })}
                </span>
                {isCurrentStepDone && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300">
                    <Check className="w-3.5 h-3.5" />
                    {t('dtManual.stepDoneBadge')}
                  </span>
                )}
              </div>
              <h2 className="text-lg sm:text-xl font-bold text-slate-900 dark:text-white mt-0.5">
                {t(currentStepDef.titleKey)}
              </h2>
              <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
                {t(currentStepDef.subtitleKey)}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 print:hidden">
            <button
              type="button"
              onClick={() => setGenieOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs sm:text-sm font-semibold bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              <Play className="w-3.5 h-3.5 text-red-600" />
              {t('dtManual.genieStartBtn')}
            </button>

            <button
              type="button"
              onClick={() => toggleStepCompleted(activeStep)}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition-colors cursor-pointer ${
                isCurrentStepDone
                  ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                  : 'bg-red-600 hover:bg-red-700 text-white'
              }`}
            >
              <CheckCircle2 className="w-4 h-4" />
              {isCurrentStepDone ? t('dtManual.unmarkStepDone') : t('dtManual.markStepDone')}
            </button>
          </div>
        </div>

        {/* (A) Cajita estilo Manual de Mueble Premium: Piezas y Cantidades Exactas en este Paso */}
        <div className="bg-slate-50 dark:bg-slate-800/60 rounded-2xl border border-slate-200 dark:border-slate-700/80 p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Box className="w-4 h-4 text-red-600" />
              {t('dtManual.partsBoxTitle')}
            </h3>
            <span className="text-xs text-slate-500 dark:text-slate-400">
              {t('dtManual.partsBoxSubtitle')}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
            {currentStepDef.parts.map((part) => (
              <div
                key={`${activeStep}-${part.code}`}
                className="flex items-start justify-between gap-2.5 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3"
              >
                <div className="flex items-start gap-2.5 min-w-0">
                  <span
                    className={`px-2 py-1 rounded-lg text-xs font-extrabold shrink-0 ${part.accentClass}`}
                  >
                    {part.code}
                  </span>
                  <div className="min-w-0">
                    <p className="text-xs font-bold text-slate-900 dark:text-white leading-snug">
                      {t(part.nameKey)}
                    </p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug mt-0.5">
                      {t(part.specKey)}
                    </p>
                  </div>
                </div>
                <span className="px-2 py-0.5 rounded-md bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900/60 text-red-700 dark:text-red-300 text-xs font-extrabold whitespace-nowrap shrink-0">
                  {formatPartQty(part)}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* (B) Lámina Ilustrada Nano Banana (/manual-dt/paso-X-....png) + Lightbox + (D) Instrucciones */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Columna de Lámina Ilustrada (7/12) */}
          <div className="lg:col-span-7 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <Cable className="w-4 h-4 text-red-600" />
                {t('dtManual.sheetSectionTitle')}
              </h3>
              {!sheetError && (
                <button
                  type="button"
                  onClick={() => setLightboxOpen(true)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 cursor-pointer print:hidden"
                >
                  <Maximize2 className="w-3.5 h-3.5" />
                  {t('dtManual.sheetExpandBtn')}
                </button>
              )}
            </div>

            <div className="relative rounded-2xl border border-slate-200 dark:border-slate-800 bg-[#FAF9F6] dark:bg-slate-950 overflow-hidden aspect-video flex items-center justify-center">
              {sheetLoading && !sheetError && (
                <SurpriseLoader
                  overlay
                  size="sm"
                  message={t('dtManual.loadingSheet')}
                />
              )}

              {sheetError ? (
                <div className="p-6 text-center space-y-2">
                  <SurpriseLoader size="sm" message={t('dtManual.sheetPendingNotice')} />
                </div>
              ) : (
                <img
                  ref={sheetImgRef}
                  key={currentStepDef.imagePath}
                  src={currentStepDef.imagePath}
                  alt={t(currentStepDef.titleKey)}
                  onLoad={() => setSheetLoading(false)}
                  onError={() => {
                    setSheetLoading(false)
                    setSheetError(true)
                  }}
                  onClick={() => setLightboxOpen(true)}
                  className="w-full h-full object-contain cursor-zoom-in"
                />
              )}
            </div>
          </div>

          {/* Columna de Instrucciones Exactas + Regla de Oro + Verificación (5/12) */}
          <div className="lg:col-span-5 space-y-3.5">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Cpu className="w-4 h-4 text-red-600" />
              {t('dtManual.instructionsTitle')}
            </h3>

            <ol className="space-y-2.5">
              {currentStepDef.instructionKeys.map((instKey, idx) => (
                <li
                  key={instKey}
                  className="flex items-start gap-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/50 p-3"
                >
                  <span className="w-6 h-6 rounded-full bg-red-600 text-white text-xs font-extrabold flex items-center justify-center shrink-0 mt-0.5">
                    {idx + 1}
                  </span>
                  <p className="text-xs sm:text-sm text-slate-800 dark:text-slate-200 leading-relaxed">
                    {t(instKey)}
                  </p>
                </li>
              ))}
            </ol>

            {/* Regla de Oro / Seguridad */}
            <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 p-3.5 flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div>
                <p className="text-xs font-extrabold uppercase tracking-wide text-amber-800 dark:text-amber-300">
                  {t('dtManual.safetyTitle')}
                </p>
                <p className="text-xs text-amber-900 dark:text-amber-200 mt-0.5 leading-relaxed">
                  {t(currentStepDef.safetyKey)}
                </p>
              </div>
            </div>

            {/* Comprobación rápida */}
            <div className="rounded-xl border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 p-3.5 flex items-start gap-2.5">
              <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
              <div>
                <p className="text-xs font-extrabold uppercase tracking-wide text-emerald-800 dark:text-emerald-300">
                  {t('dtManual.verifyCheckTitle')}
                </p>
                <p className="text-xs text-emerald-900 dark:text-emerald-200 mt-0.5 leading-relaxed">
                  {t(currentStepDef.checkKey)}
                </p>
              </div>
            </div>

            {/* Ajuste Windows 11 Estéreo 2 Canales + Gain Staging 73%–75% + 2 Ventanas Edge 50/50 en Paso 2 y Paso 3 */}
            {(activeStep === 2 || activeStep === 3) && (
              <div className="rounded-xl border border-sky-300 dark:border-sky-800 bg-sky-50 dark:bg-sky-950/30 p-3.5 space-y-1.5">
                <p className="text-xs font-extrabold uppercase tracking-wide text-sky-900 dark:text-sky-300 flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400 shrink-0" />
                  {t('dtManual.manualWin11StereoTitle')}
                </p>
                <p className="text-xs text-sky-950 dark:text-sky-200 leading-relaxed">
                  1. {t('dtManual.manualWin11StereoStep1')}
                </p>
                <p className="text-xs text-sky-950 dark:text-sky-200 leading-relaxed">
                  2. {t('dtManual.manualWin11StereoStep2')}
                </p>
              </div>
            )}

            {/* Alerta Eléctrica Salvavidas en Paso 4: NOYITO PC817 de 2 Hilos Sin Jumper */}
            {activeStep === 4 && (
              <div className="rounded-xl border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 p-3.5 space-y-1.5">
                <p className="text-xs font-extrabold uppercase tracking-wide text-red-800 dark:text-red-300 flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-red-600 dark:text-red-400 shrink-0" />
                  {t('dtManual.step4Pc817AlertTitle')}
                </p>
                <p className="text-xs text-red-950 dark:text-red-200 leading-relaxed">
                  {t('dtManual.step4Pc817AlertBody')}
                </p>
              </div>
            )}
          </div>
        </div>

        {/* (C) Lupa Técnica Vectorial SVG (Zoom Infinito) */}
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <ZoomIn className="w-4 h-4 text-red-600" />
                {t('dtManual.svgLoupeTitle')}
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {t('dtManual.svgLoupeSubtitle')}
              </p>
            </div>

            <div className="inline-flex items-center gap-1 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl p-1 print:hidden">
              {(
                [
                  { z: 1 as LoupeZoom, labelKey: 'dtManual.zoom1x' },
                  { z: 1.4 as LoupeZoom, labelKey: 'dtManual.zoom15x' },
                  { z: 1.8 as LoupeZoom, labelKey: 'dtManual.zoom2x' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.z}
                  type="button"
                  onClick={() => setLoupeZoom(opt.z)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                    loupeZoom === opt.z
                      ? 'bg-red-600 text-white'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  {t(opt.labelKey)}
                </button>
              ))}
            </div>
          </div>

          <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-700 bg-[#FAF9F6] p-2">
            <div
              style={{
                width: `${Math.round(loupeZoom * 100)}%`,
                minWidth: '100%',
              }}
              className="transition-all duration-200"
            >
              <StepVectorLoupe step={activeStep} laneMode={laneMode} t={t} />
            </div>
          </div>
        </div>

        {/* Pie de navegación entre Pasos */}
        <div className="flex items-center justify-between gap-3 pt-2 border-t border-slate-200 dark:border-slate-800 print:hidden">
          <button
            type="button"
            disabled={activeStep === 0}
            onClick={() => goToStep(Math.max(0, activeStep - 1) as StepIndex)}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
          >
            <ChevronLeft className="w-4 h-4" />
            {t('dtManual.prevStep')}
          </button>

          <span className="text-xs font-bold text-slate-500 dark:text-slate-400">
            {t('dtManual.stepLabel', { num: activeStep })} · {activeStep + 1} / {STEPS.length}
          </span>

          <button
            type="button"
            disabled={activeStep === 5}
            onClick={() => goToStep(Math.min(5, activeStep + 1) as StepIndex)}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-bold bg-red-600 hover:bg-red-700 text-white disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
          >
            {t('dtManual.nextStep')}
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Panel Maestro de Ingeniería Eléctrica Certificada en Campo (5 Descubrimientos Verificados en #6 LA Central) */}
      <FieldCertifiedEngineeringSection t={t} />

      {/* Modal Lightbox de Alta Resolución para las Láminas Nano Banana */}
      {lightboxOpen && !sheetError && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6 print:hidden"
          onClick={() => setLightboxOpen(false)}
        >
          <div
            className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 max-w-6xl w-full max-h-[92dvh] flex flex-col overflow-hidden shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-slate-200 dark:border-slate-800">
              <div>
                <span className="text-xs font-extrabold uppercase text-red-600">
                  {t('dtManual.stepLabel', { num: activeStep })}
                </span>
                <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white">
                  {t(currentStepDef.titleKey)}
                </h3>
              </div>
              <div className="flex items-center gap-2">
                <div className="inline-flex items-center gap-1 bg-slate-100 dark:bg-slate-800 rounded-lg p-1">
                  {(
                    [
                      { z: 1 as const, k: 'dtManual.sheetZoom100' },
                      { z: 1.5 as const, k: 'dtManual.sheetZoom150' },
                      { z: 2.25 as const, k: 'dtManual.sheetZoom225' },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.z}
                      type="button"
                      onClick={() => setLightboxZoom(item.z)}
                      className={`px-2 py-1 rounded-md text-xs font-bold cursor-pointer ${
                        lightboxZoom === item.z
                          ? 'bg-red-600 text-white'
                          : 'text-slate-700 dark:text-slate-300'
                      }`}
                    >
                      {t(item.k)}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => setLightboxOpen(false)}
                  aria-label={t('dtManual.sheetCloseLightbox')}
                  className="p-2 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="overflow-auto p-4 bg-[#FAF9F6] dark:bg-slate-950 flex-1">
              <img
                src={currentStepDef.imagePath}
                alt={t(currentStepDef.titleKey)}
                style={{ width: `${Math.round(lightboxZoom * 100)}%`, maxWidth: 'none' }}
                className="mx-auto rounded-lg"
              />
            </div>
          </div>
        </div>
      )}

      {/* Modal Integrado: Simulador 3D Interactivo del Cuarto HME (Genie 4 Live World) */}
      {genieOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5 print:hidden">
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 max-w-5xl w-full max-h-[94dvh] flex flex-col overflow-hidden shadow-xl">
            {/* Cabecera limpia SM TEG (cero gradiente oscuro) */}
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-5 py-4 border-b border-slate-200 dark:border-slate-800">
              <div className="flex items-start gap-3">
                <span className="p-2.5 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 rounded-xl border border-red-200 dark:border-red-900/60 shrink-0">
                  <Compass className="w-5 h-5" />
                </span>
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white">
                      {t('dtManual.genieTitle')}
                    </h2>
                    {geniePhase === 'live' && (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-extrabold bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300">
                        <Volume2 className="w-3.5 h-3.5" />
                        {t('dtManual.genieLiveBadge')}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    {t('dtManual.genieSubtitle')}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {(geniePhase === 'live' || geniePhase === 'stopping') && (
                  <button
                    type="button"
                    disabled={geniePhase === 'stopping'}
                    onClick={() => void stopGenieWorld('manual')}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-extrabold bg-red-600 hover:bg-red-700 text-white shadow-2xs disabled:opacity-70 cursor-pointer"
                  >
                    {geniePhase === 'stopping' ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Square className="w-4 h-4 fill-current" />
                    )}
                    {geniePhase === 'stopping' ? t('dtManual.genieStopping') : t('dtManual.genieStopBtn')}
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => void handleCloseGenieModal()}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                  {t('dtManual.closeModal')}
                </button>
              </div>
            </div>

            {/* Cuerpo scrollable del Simulador 3D */}
            <div className="overflow-y-auto p-4 sm:p-5 space-y-4">
              {/* Barra informativa de paso activo + contador 90s + tamaño JPEG */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 px-3.5 py-2.5 text-xs">
                <div className="flex items-center gap-2 text-slate-700 dark:text-slate-200">
                  <span className="font-semibold text-slate-500 dark:text-slate-400">
                    {t('dtManual.genieStepContext')}
                  </span>
                  <span className="font-bold">
                    {t('dtManual.stepLabel', { num: activeStep })} — {t(currentStepDef.titleKey)}
                  </span>
                </div>

                <div className="flex items-center gap-2.5 flex-wrap">
                  {genieCompressedKb && (
                    <span className="px-2.5 py-0.5 rounded-md bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 font-bold">
                      {t('dtManual.genieRefImageCompressed', { kb: genieCompressedKb })}
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 font-extrabold text-slate-800 dark:text-slate-100">
                    <Clock className="w-3.5 h-3.5 text-red-600" />
                    {t('dtManual.genieTimerLabel', { sec: genieSecondsLeft })}
                  </span>
                </div>
              </div>

              {/* Viewport 16:9 WebRTC Video + Stereo 48 kHz Audio */}
              <div className="relative w-full aspect-video rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 overflow-hidden flex items-center justify-center">
                <video
                  ref={videoRef}
                  autoPlay
                  playsInline
                  className={`w-full h-full object-cover ${geniePhase === 'live' ? 'opacity-100' : 'opacity-0 pointer-events-none absolute inset-0'}`}
                />

                {geniePhase === 'connecting' && (
                  <SurpriseLoader
                    size="md"
                    message={t('dtManual.genieConnecting')}
                    subMessage={t('dtManual.genieConnectingSub')}
                  />
                )}

                {(geniePhase === 'idle' ||
                  geniePhase === 'ended' ||
                  geniePhase === 'timeout' ||
                  geniePhase === 'error') && (
                  <div className="p-6 max-w-xl text-center space-y-4">
                    {geniePhase === 'ended' && (
                      <div className="rounded-xl border border-emerald-300 bg-emerald-50 text-emerald-900 px-3.5 py-2.5 text-xs font-semibold">
                        {t('dtManual.genieEndedNotice')}
                      </div>
                    )}
                    {geniePhase === 'timeout' && (
                      <div className="rounded-xl border border-amber-300 bg-amber-50 text-amber-900 px-3.5 py-2.5 text-xs font-semibold">
                        {t('dtManual.genieTimeoutNotice')}
                      </div>
                    )}
                    {genieError && (
                      <div className="rounded-xl border border-red-300 bg-red-50 text-red-900 px-3.5 py-2.5 text-xs font-semibold">
                        {t('dtManual.genieErrorPrefix')} {genieError}
                      </div>
                    )}

                    <div className="space-y-1.5">
                      <h3 className="text-base font-bold text-slate-900 dark:text-white">
                        {t('dtManual.genieIdlePreviewTitle')}
                      </h3>
                      <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                        {t('dtManual.genieIdlePreviewDesc')}
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() => void startGenieWorld()}
                      className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-sm font-bold bg-red-600 hover:bg-red-700 text-white shadow-2xs cursor-pointer"
                    >
                      <Play className="w-4 h-4 fill-current" />
                      {t('dtManual.genieStartBtn')}
                    </button>

                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      {t('dtManual.genieCostNotice')}
                    </p>
                  </div>
                )}
              </div>

              {/* Panel de Controles WASD / Táctiles + Mid-Session Steering */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
                {/* Cruceta WASD / Flechas (5/12) */}
                <div className="lg:col-span-5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 p-3.5 space-y-3">
                  <div>
                    <h4 className="text-xs font-extrabold uppercase tracking-wide text-slate-800 dark:text-slate-200">
                      {t('dtManual.genieControlsTitle')}
                    </h4>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                      {t('dtManual.genieControlsHint')}
                    </p>
                  </div>

                  <div className="grid grid-cols-3 gap-2 max-w-[230px] mx-auto select-none">
                    <div />
                    <button
                      type="button"
                      disabled={geniePhase !== 'live'}
                      onPointerDown={() => pressVirtualKey('key_w')}
                      onPointerUp={() => releaseVirtualKey('key_w')}
                      onPointerLeave={() => releaseVirtualKey('key_w')}
                      onPointerCancel={() => releaseVirtualKey('key_w')}
                      className={`flex flex-col items-center justify-center py-2 rounded-xl border text-xs font-bold transition-colors cursor-pointer disabled:opacity-40 ${
                        activeKeysUi.includes('key_w') || activeKeysUi.includes('arrow_up')
                          ? 'bg-red-600 border-red-600 text-white'
                          : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200'
                      }`}
                    >
                      <ArrowUp className="w-4 h-4" />
                      <span>W · {t('dtManual.genieKeyForward')}</span>
                    </button>
                    <div />

                    <button
                      type="button"
                      disabled={geniePhase !== 'live'}
                      onPointerDown={() => pressVirtualKey('key_a')}
                      onPointerUp={() => releaseVirtualKey('key_a')}
                      onPointerLeave={() => releaseVirtualKey('key_a')}
                      onPointerCancel={() => releaseVirtualKey('key_a')}
                      className={`flex flex-col items-center justify-center py-2 rounded-xl border text-xs font-bold transition-colors cursor-pointer disabled:opacity-40 ${
                        activeKeysUi.includes('key_a') || activeKeysUi.includes('arrow_left')
                          ? 'bg-red-600 border-red-600 text-white'
                          : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200'
                      }`}
                    >
                      <ArrowLeft className="w-4 h-4" />
                      <span>A · {t('dtManual.genieKeyLeft')}</span>
                    </button>

                    <button
                      type="button"
                      disabled={geniePhase !== 'live'}
                      onPointerDown={() => pressVirtualKey('key_s')}
                      onPointerUp={() => releaseVirtualKey('key_s')}
                      onPointerLeave={() => releaseVirtualKey('key_s')}
                      onPointerCancel={() => releaseVirtualKey('key_s')}
                      className={`flex flex-col items-center justify-center py-2 rounded-xl border text-xs font-bold transition-colors cursor-pointer disabled:opacity-40 ${
                        activeKeysUi.includes('key_s') || activeKeysUi.includes('arrow_down')
                          ? 'bg-red-600 border-red-600 text-white'
                          : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200'
                      }`}
                    >
                      <ArrowDown className="w-4 h-4" />
                      <span>S · {t('dtManual.genieKeyBack')}</span>
                    </button>

                    <button
                      type="button"
                      disabled={geniePhase !== 'live'}
                      onPointerDown={() => pressVirtualKey('key_d')}
                      onPointerUp={() => releaseVirtualKey('key_d')}
                      onPointerLeave={() => releaseVirtualKey('key_d')}
                      onPointerCancel={() => releaseVirtualKey('key_d')}
                      className={`flex flex-col items-center justify-center py-2 rounded-xl border text-xs font-bold transition-colors cursor-pointer disabled:opacity-40 ${
                        activeKeysUi.includes('key_d') || activeKeysUi.includes('arrow_right')
                          ? 'bg-red-600 border-red-600 text-white'
                          : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200'
                      }`}
                    >
                      <ArrowRight className="w-4 h-4" />
                      <span>D · {t('dtManual.genieKeyRight')}</span>
                    </button>
                  </div>
                </div>

                {/* Botones Rápidos de Guía Mid-Session (`session.send(...)`) (7/12) */}
                <div className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 p-3.5 space-y-3">
                  <h4 className="text-xs font-extrabold uppercase tracking-wide text-slate-800 dark:text-slate-200">
                    {t('dtManual.genieSteerTitle')}
                  </h4>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {steerPresets.map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        disabled={geniePhase !== 'live'}
                        onClick={() => sendSteeringPrompt(preset.prompt)}
                        className="text-left px-3 py-2 rounded-xl text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>

                  <form
                    onSubmit={(e) => {
                      e.preventDefault()
                      if (geniePhase !== 'live' || !genieSteerText.trim()) return
                      sendSteeringPrompt(genieSteerText)
                      setGenieSteerText('')
                    }}
                    className="flex items-center gap-2"
                  >
                    <input
                      type="text"
                      value={genieSteerText}
                      disabled={geniePhase !== 'live'}
                      onChange={(e) => setGenieSteerText(e.target.value)}
                      placeholder={t('dtManual.genieSteerPlaceholder')}
                      className="flex-1 px-3 py-2 rounded-xl text-xs bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 outline-none focus:ring-2 focus:ring-red-500 disabled:opacity-50"
                    />
                    <button
                      type="submit"
                      disabled={geniePhase !== 'live' || !genieSteerText.trim()}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold bg-red-600 hover:bg-red-700 text-white disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                    >
                      <Send className="w-3.5 h-3.5" />
                      {t('dtManual.genieSteerSend')}
                    </button>
                  </form>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default function DriveThruInstallManualPage() {
  return (
    <ProtectedRoute allowedRoles={['manager', 'supervisor', 'admin']}>
      <DriveThruInstallManualContent />
    </ProtectedRoute>
  )
}
