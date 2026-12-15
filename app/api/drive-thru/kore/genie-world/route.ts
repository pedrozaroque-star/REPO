/**
 * @module api/drive-thru/kore/genie-world
 * @description Endpoint de servidor para el **Simulador 3D Interactivo del Cuarto HME (Genie 4 Live World)**
 * dentro del Manual de Instalación Física de Kore Drive-Thru ↔ HME EOS|HD (`/drive-thru/manual-instalacion`).
 * Crea interacciones en vivo de `models/genie-4` (`v1beta`), emite un token efímero (`auth_tokens/...`) acotado
 * únicamente a esa interacción para conexión WebRTC directa desde el navegador, y expone un respaldo de cancelación
 * (`DELETE`) para cortar de inmediato la generación y facturación de tokens de video (`~$0.101/s`).
 *
 * @businessRules
 * - **Autenticación obligatoria y RBAC estricto**: usa `authorizePhoneModuleRequest(request, { permission: 'simulate' })`
 *   y exige pertenecer a `KORE_SIM_ALLOWED_ROLES` (`admin`, `administrador`, `supervisor`, `regional_manager`,
 *   `manager`, `general_manager`, `gerente`). Jamás se expone este endpoint sin sesión interna válida.
 * - **Seguridad de credenciales (Zero API Key Leak)**: `GEMINI_API_KEY` permanece exclusivamente en el servidor.
 *   El navegador solo recibe `{ interactionId, authToken }` (`auth_tokens/...`) y cualquier mensaje de error se
 *   sanitiza antes de responder o registrar en consola.
 * - **Control de costos y ciclo de vida (`models/genie-4`)**:
 *   1. Tope anti-abuso de máximo 3 aperturas de mundo 3D por minuto por usuario (protege cuota Tier 1/2/3).
 *   2. Si `authTokens.create(...)` falla tras crear la interacción, el servidor cancela inmediatamente
 *      `interaction.id` vía `serverAi.interactions.cancel(...)` para no dejar sesiones huérfanas facturando.
 *   3. `DELETE` recibe `{ interactionId }` (incluyendo llamadas `fetch(..., { keepalive: true })` en `pagehide`
 *      o desmontaje) y ejecuta `serverAi.interactions.cancel(interactionId, { api_version: 'v1beta' }, { timeout_ms: 15_000 })`.
 *      Es idempotente entre instancias serverless aisladas de Vercel.
 *
 * @dataFlow
 * - `POST /api/drive-thru/kore/genie-world`
 *   -> `authorizePhoneModuleRequest('simulate')` -> `KORE_SIM_ALLOWED_ROLES` -> rate limit por usuario
 *   -> `serverAi.interactions.create({ model: 'models/genie-4', api_version: 'v1beta' }, { timeout_ms: 11_000 })`
 *   -> `serverAi.interactions.authTokens.create(interaction.id, { api_version: 'v1beta' }, { timeout_ms: 11_000 })`
 *   -> `{ interactionId, authToken, expiresAt, maxSessionSec: 90 }`.
 * - `DELETE /api/drive-thru/kore/genie-world` `{ interactionId }`
 *   -> `authorizePhoneModuleRequest('simulate')` -> validación de `interactionId`
 *   -> `serverAi.interactions.cancel(interactionId, { api_version: 'v1beta' }, { timeout_ms: 11_000 })`
 *   -> `{ ok: true, interactionId }`.
 *
 * @notes
 * - Requiere `@google/genai >= 3.5.0` (`^3.6.1` instalado) con `apiVersion: 'v1beta'`.
 * - `models/genie-4` no soporta `system_instruction`, `tools`, `response_format` ni entrada de audio; el prompt
 *   y `reference_image` (`< 40 KB` JPEG 16:9) se envían desde el cliente en el primer evento `world_setup` sobre WebRTC.
 */

import { NextRequest, NextResponse } from 'next/server'
import { GoogleGenAI } from '@google/genai'
import { authorizePhoneModuleRequest } from '@/lib/phone-agent-access'
import { KORE_SIM_ALLOWED_ROLES } from '@/lib/drive-thru-kore'
import { getGeminiKeyPoolWithRemote } from '@/lib/order-ready-tts'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const GENIE_MODEL_ID = 'models/genie-4'
const GENIE_API_VERSION = 'v1beta'
const GENIE_MAX_CLIENT_SESSION_SEC = 90
const GENIE_STEP_TIMEOUT_MS = 11_000
const GENIE_ROLLBACK_CANCEL_TIMEOUT_MS = 6_500
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' }

const RATE_WINDOW_MS = 60_000
const RATE_MAX_PER_WINDOW = 3
const genieStartsByUser = new Map<string, number[]>()

const INTERACTION_ID_PATTERN = /^[A-Za-z0-9._:/-]{4,200}$/

function jsonError(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: NO_STORE_HEADERS })
}

function sanitizeSecretMessage(raw: unknown): string {
  const text = raw instanceof Error ? raw.message : String(raw ?? 'Error desconocido')
  return text
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_KEY]')
    .replace(/AQ\.[0-9A-Za-z._-]{20,}/g, '[REDACTED_KEY]')
    .replace(/auth_tokens\/[0-9A-Za-z._/-]+/g, 'auth_tokens/[REDACTED]')
    .slice(0, 320)
}

function allowGenieRate(userId: string, now = Date.now()): boolean {
  const recent = (genieStartsByUser.get(userId) || []).filter((t) => now - t < RATE_WINDOW_MS)
  if (recent.length >= RATE_MAX_PER_WINDOW) {
    genieStartsByUser.set(userId, recent)
    return false
  }
  recent.push(now)
  genieStartsByUser.set(userId, recent)
  if (genieStartsByUser.size > 500) {
    for (const [k, v] of genieStartsByUser) {
      if (!v.some((t) => now - t < RATE_WINDOW_MS)) genieStartsByUser.delete(k)
    }
  }
  return true
}

async function resolveServerGenieApiKey(): Promise<string> {
  const directKey = process.env.GEMINI_API_KEY?.trim()
  if (directKey) return directKey
  try {
    const pool = await getGeminiKeyPoolWithRemote()
    return pool[0]?.trim() || ''
  } catch {
    return ''
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authorizePhoneModuleRequest(request, { permission: 'simulate' })
    if (!auth.authorized || !auth.user) {
      return auth.response || jsonError(auth.error || 'No autenticado.', auth.status || 401)
    }
    if (!KORE_SIM_ALLOWED_ROLES.has(auth.user.role)) {
      return jsonError(
        `Acceso denegado: el rol '${auth.user.role}' no tiene autorización para iniciar simulaciones Genie 4.`,
        403,
      )
    }

    if (!allowGenieRate(auth.user.id)) {
      return jsonError(
        'Límite preventivo alcanzado (máx. 3 sesiones 3D por minuto). Espera unos segundos antes de abrir otro recorrido.',
        429,
      )
    }

    const apiKey = await resolveServerGenieApiKey()
    if (!apiKey) {
      return jsonError('GEMINI_API_KEY no está configurada en el servidor.', 503)
    }

    const serverAi = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY?.trim() || apiKey,
      apiVersion: GENIE_API_VERSION,
    })

    const interaction = await serverAi.interactions.create(
      {
        model: GENIE_MODEL_ID,
        api_version: GENIE_API_VERSION,
      },
      { timeout_ms: GENIE_STEP_TIMEOUT_MS },
    )

    if (!interaction?.id) {
      return jsonError('Genie 4 no devolvió un interaction.id válido.', 502)
    }

    try {
      const tokenResp = await serverAi.interactions.authTokens.create(
        interaction.id,
        { api_version: GENIE_API_VERSION },
        { timeout_ms: GENIE_STEP_TIMEOUT_MS },
      )

      const authToken = tokenResp?.auth_token?.trim()
      if (!authToken) {
        throw new Error('Genie 4 devolvió un token efímero vacío.')
      }

      return NextResponse.json(
        {
          interactionId: interaction.id,
          authToken,
          expiresAt: tokenResp?.expires_at ?? null,
          maxSessionSec: GENIE_MAX_CLIENT_SESSION_SEC,
        },
        { status: 200, headers: NO_STORE_HEADERS },
      )
    } catch (tokenErr) {
      await serverAi.interactions
        .cancel(interaction.id, { api_version: GENIE_API_VERSION }, { timeout_ms: GENIE_ROLLBACK_CANCEL_TIMEOUT_MS })
        .catch(() => {})
      const safeMsg = sanitizeSecretMessage(tokenErr)
      console.error('[genie-world POST authTokens.create error]', safeMsg)
      return jsonError(`No se pudo emitir el token efímero de Genie 4: ${safeMsg}`, 502)
    }
  } catch (err) {
    const safeMsg = sanitizeSecretMessage(err)
    console.error('[genie-world POST error]', safeMsg)
    return jsonError(`No se pudo iniciar la sesión 3D de Genie 4: ${safeMsg}`, 502)
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const auth = await authorizePhoneModuleRequest(request, { permission: 'simulate' })
    if (!auth.authorized || !auth.user) {
      return auth.response || jsonError(auth.error || 'No autenticado.', auth.status || 401)
    }
    if (!KORE_SIM_ALLOWED_ROLES.has(auth.user.role)) {
      return jsonError(
        `Acceso denegado: el rol '${auth.user.role}' no tiene autorización sobre sesiones Genie 4.`,
        403,
      )
    }

    const body = await request.json().catch(() => null)
    const rawId =
      body && typeof body === 'object' && !Array.isArray(body)
        ? String((body as Record<string, unknown>).interactionId ?? '').trim()
        : request.nextUrl.searchParams.get('interactionId')?.trim() || ''

    if (!rawId || !INTERACTION_ID_PATTERN.test(rawId)) {
      return jsonError('interactionId inválido o faltante.', 400)
    }

    const apiKey = await resolveServerGenieApiKey()
    if (!apiKey) {
      return jsonError('GEMINI_API_KEY no está configurada en el servidor.', 503)
    }

    const serverAi = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY?.trim() || apiKey,
      apiVersion: GENIE_API_VERSION,
    })

    try {
      await serverAi.interactions.cancel(
        rawId,
        { api_version: GENIE_API_VERSION },
        { timeout_ms: GENIE_STEP_TIMEOUT_MS },
      )
      return NextResponse.json(
        { ok: true, interactionId: rawId, cancelled: true },
        { status: 200, headers: NO_STORE_HEADERS },
      )
    } catch (cancelErr) {
      const safeMsg = sanitizeSecretMessage(cancelErr)
      // Si la sesión ya fue cerrada previamente con session.complete() o expiró, tratamos como cierre idempotente
      if (/already|completed|canceled|cancelled|not[_\s-]?found|terminal|404|409/i.test(safeMsg)) {
        return NextResponse.json(
          { ok: true, interactionId: rawId, cancelled: false, alreadyTerminal: true },
          { status: 200, headers: NO_STORE_HEADERS },
        )
      }
      console.warn('[genie-world DELETE cancel warning]', safeMsg)
      return jsonError(`No se pudo confirmar la cancelación de Genie 4: ${safeMsg}`, 502)
    }
  } catch (err) {
    const safeMsg = sanitizeSecretMessage(err)
    console.error('[genie-world DELETE error]', safeMsg)
    return jsonError(`Error al cerrar respaldo de sesión Genie 4: ${safeMsg}`, 500)
  }
}
