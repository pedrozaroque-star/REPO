/**
 * @module lib/remote-pc-rollout-followup
 * @description Motor automatizado de envío de guía de instalación paso a paso (con capturas reales
 *              embebidas vía `cid:`) y seguimiento cada 2 días a los managers de las sucursales de
 *              Tacos Gavilan cuya PC de Oficina (`office_speaker_pc`) aún no se ha conectado a Control Remoto.
 *
 * @businessRules
 * - Marca oficial exclusiva: **Tacos Gavilan** (nombres de sucursal limpios sin `#`, orden alfabético A–Z).
 * - Remitente para gerentes/supervisores (por instrucción expresa de Carlos): **`carlos@tacosgavilan.com`** vía
 *   Gmail REST API OAuth2 (`sendEmailAsCarlos`), manteniendo el bloqueo global de `sendSystemEmail` intacto.
 * - **Bell sin manager titular**: se asigna automáticamente a su supervisor **Willian Aguilar (`willian@tacosgavilan.com`)**.
 * - **Copia ejecutiva única (`execCcSent`)**: copia a `gonzalo@tacosgavilan.com` y `roberto@tacosgavilan.com`
 *   ÚNICAMENTE en el primer correo del despliegue inicial (nunca repetida en los demás ni en recordatorios).
 * - **Candado de Seguridad Inicial (`armed: false`)**: El seguimiento automático permanece desactivado hasta
 *   que Carlos apruebe el correo de prueba (`?testTo=carlos@tacosgavilan.com`) y active el rollout (`?action=arm`).
 * - **Criterio objetivo de sucursal pendiente**: `remote_fleet_devices` con `device_type = 'windows_pc'`,
 *   `device_role = 'office_speaker_pc'` y `last_heartbeat_at IS NULL` sobre tiendas activas (`stores.is_active = true`).
 * - **Seguimiento cada 2 días con anti-duplicado (`>= 44 h`)**: solo envía recordatorios a sucursales que sigan
 *   sin conectarse; se auto-desactiva permanentemente (`armed = false`, `completedAt = now`) y envía reporte final
 *   de cierre a `carlos@tacosgavilan.com` en cuanto las **15/15 sucursales** quedan conectadas.
 * - **Acceso temporal auto-revocable**: el correo enlaza a `/admin/control-remoto`, donde el manager solo ve la
 *   PC de Oficina de SU sucursal y pierde el acceso automáticamente al reportar el primer heartbeat.
 *
 * @dataFlow
 * - Vercel Cron (`29 16 *\/2 * *`, cada 2 días a las 8:29 AM PST / 9:29 AM PDT) o disparo Admin
 *   -> GET `/api/cron/remote-pc-install-followup` -> `runRemotePcInstallFollowup()`
 *   -> Supabase (`stores`, `remote_fleet_devices`, `users`, `integrations.remote_pc_install_rollout`)
 *   -> `sendSystemEmail()` con 3 PNGs inline (`public/email-guides/remote-pc-install/step{1,2,3}-*.png`).
 */

import fs from 'node:fs'
import path from 'node:path'
import nodemailer from 'nodemailer'
import type Mail from 'nodemailer/lib/mailer'
import { supabaseAdmin } from '@/lib/supabase'
import { sendSystemEmail } from '@/lib/system-mailer'
import { formatStoreDisplayName } from '@/lib/store-display'

const ROLLOUT_SERVICE_NAME = 'remote_pc_install_rollout'
const ADMIN_REPORT_EMAIL = 'carlos@tacosgavilan.com'
const CARLOS_SENDER_EMAIL = 'carlos@tacosgavilan.com'
const CARLOS_SENDER_NAME = 'Carlos Velazquez - Tacos Gavilan'
const CARLOS_SIGNATURE_LOGO =
  'https://ci3.googleusercontent.com/mail-sig/AIorK4wysS19Polf0fLlW978t7mWpaGhQr2HgSef6nBTqAskwh9oJFDTHStPHHsWMS9jnoiezvc3-Hg'
const EXEC_ONE_TIME_CC = ['gonzalo@tacosgavilan.com', 'roberto@tacosgavilan.com'] as const
const PORTAL_INSTALL_URL = 'https://tacosgavilan.vercel.app/admin/control-remoto'
const MIN_HOURS_BETWEEN_SENDS = 44

/**
 * Sucursales sin manager titular cuyo correo debe dirigirse a su supervisor asignado.
 */
const STORE_RECIPIENT_OVERRIDES: Record<string, { full_name: string; email: string }> = {
  BELL: { full_name: 'Willian Aguilar', email: 'willian@tacosgavilan.com' },
}

const GUIDE_IMAGES = [
  {
    cid: 'teg-pc-step1',
    filename: 'step1-descargar-instalador.png',
    relPath: 'public/email-guides/remote-pc-install/step1-descargar-instalador.png',
  },
  {
    cid: 'teg-pc-step2',
    filename: 'step2-ejecutar-admin-smartscreen.png',
    relPath: 'public/email-guides/remote-pc-install/step2-ejecutar-admin-smartscreen.png',
  },
  {
    cid: 'teg-pc-step3',
    filename: 'step3-ventana-ok-conectada.png',
    relPath: 'public/email-guides/remote-pc-install/step3-ventana-ok-conectada.png',
  },
] as const

export interface RolloutStoreStatus {
  storeId: number
  storeCode: string
  storeName: string
  deviceId: string | null
  displayName: string
  connected: boolean
  lastHeartbeatAt: string | null
  managerName: string | null
  managerEmail: string | null
}

export interface RolloutStoreHistoryEntry {
  sendCount: number
  lastSentAt: string | null
  lastRecipient: string | null
  connectedAt: string | null
}

export interface PersistedRolloutState {
  version: number
  armed: boolean
  armedAt: string | null
  completedAt: string | null
  lastRunAt: string | null
  updatedAt: string
  execCcSent?: boolean
  storeHistory: Record<string, RolloutStoreHistoryEntry>
}

export interface RunRolloutFollowupOptions {
  dryRun?: boolean
  forceRun?: boolean
  testTo?: string | null
  sampleStoreCode?: string | null
}

export interface RunRolloutFollowupReport {
  checkedAt: string
  armed: boolean
  dryRun: boolean
  isTestMode: boolean
  totalStores: number
  connectedCount: number
  pendingCount: number
  completedNow: boolean
  skippedReason?: string
  pendingStores: RolloutStoreStatus[]
  connectedStores: RolloutStoreStatus[]
  newlyConnectedStoreNames: string[]
  sentTo: Array<{
    storeName: string
    storeCode: string
    to: string
    cc?: string[]
    fromEmail?: string
    managerName: string
    sendNumber: number
  }>
  skippedStores: Array<{ storeName: string; reason: string }>
  errors: Array<{ storeName: string; error: string }>
  adminSummarySent: boolean
}

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function loadInlineGuideAttachments(): { attachments: Mail.Attachment[]; availableCids: Set<string> } {
  const attachments: Mail.Attachment[] = []
  const availableCids = new Set<string>()
  const cwd = process.cwd()

  for (const img of GUIDE_IMAGES) {
    const abs = path.join(cwd, img.relPath)
    if (fs.existsSync(abs)) {
      attachments.push({
        filename: img.filename,
        content: fs.readFileSync(abs),
        contentType: 'image/png',
        cid: img.cid,
        contentDisposition: 'inline',
      })
      availableCids.add(img.cid)
    }
  }
  return { attachments, availableCids }
}

async function getCarlosGmailAccessToken(): Promise<string> {
  const clientId = process.env.GOOGLE_CLIENT_ID
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET
  if (!clientId || !clientSecret) {
    throw new Error('[RemotePcRollout] Faltan GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET para enviar desde Carlos.')
  }

  const { data: rows, error } = await supabaseAdmin
    .from('users')
    .select('id, is_active, google_refresh_token')
    .eq('google_email_connected', CARLOS_SENDER_EMAIL)
    .not('google_refresh_token', 'is', null)
    .order('is_active', { ascending: false })
    .limit(5)

  if (error || !rows || rows.length === 0) {
    throw new Error(`[RemotePcRollout] No se encontró token OAuth de ${CARLOS_SENDER_EMAIL} en users.`)
  }

  let lastErr = 'Token inválido'
  for (const row of rows) {
    const refreshToken = String(row.google_refresh_token || '').trim()
    if (!refreshToken) continue
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
      signal: AbortSignal.timeout(20_000),
    })
    const tokenJson: any = await tokenRes.json().catch(() => ({}))
    if (tokenRes.ok && tokenJson?.access_token) {
      return String(tokenJson.access_token)
    }
    lastErr = tokenJson?.error_description || tokenJson?.error || `HTTP ${tokenRes.status}`
  }

  throw new Error(`[RemotePcRollout] No se pudo refrescar token OAuth de ${CARLOS_SENDER_EMAIL}: ${lastErr}`)
}

/**
 * Envía un correo MIME RFC 2822 completo (con capturas PNG inline `cid:`) directamente desde la cuenta
 * de Google Workspace de Carlos (`carlos@tacosgavilan.com`) vía Gmail REST API OAuth2.
 */
async function sendEmailAsCarlos(params: {
  to: string
  cc?: string[]
  subject: string
  html: string
  attachments?: Mail.Attachment[]
}): Promise<{ messageId: string; fromEmail: string }> {
  const accessToken = await getCarlosGmailAccessToken()
  const transport = nodemailer.createTransport({
    streamTransport: true,
    newline: 'unix',
    buffer: true,
  })

  const info = await transport.sendMail({
    from: `"${CARLOS_SENDER_NAME}" <${CARLOS_SENDER_EMAIL}>`,
    to: params.to,
    cc: params.cc && params.cc.length > 0 ? params.cc : undefined,
    replyTo: CARLOS_SENDER_EMAIL,
    subject: params.subject,
    html: params.html,
    attachments: params.attachments,
  })

  const rawBuffer = info.message as Buffer
  const rawBase64Url = rawBuffer
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')

  const sendRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ raw: rawBase64Url }),
    signal: AbortSignal.timeout(20_000),
  })

  const sendJson: any = await sendRes.json().catch(() => ({}))
  if (!sendRes.ok) {
    throw new Error(
      `[RemotePcRollout] Gmail API (${CARLOS_SENDER_EMAIL}) error HTTP ${sendRes.status}: ${sendJson?.error?.message || JSON.stringify(sendJson)}`
    )
  }

  return {
    messageId: String(sendJson?.id || 'sent'),
    fromEmail: CARLOS_SENDER_EMAIL,
  }
}

async function loadRolloutState(): Promise<PersistedRolloutState> {
  try {
    const { data } = await supabaseAdmin
      .from('integrations')
      .select('access_token')
      .eq('service_name', ROLLOUT_SERVICE_NAME)
      .maybeSingle()

    if (data?.access_token) {
      const parsed = JSON.parse(data.access_token)
      if (parsed && typeof parsed === 'object') {
        return {
          version: 1,
          armed: Boolean(parsed.armed),
          armedAt: parsed.armedAt || null,
          completedAt: parsed.completedAt || null,
          lastRunAt: parsed.lastRunAt || null,
          updatedAt: parsed.updatedAt || new Date().toISOString(),
          execCcSent: Boolean(parsed.execCcSent),
          storeHistory: parsed.storeHistory && typeof parsed.storeHistory === 'object' ? parsed.storeHistory : {},
        }
      }
    }
  } catch (err) {
    console.warn('⚠️ [RemotePcRollout] Error leyendo estado persistido:', err)
  }

  return {
    version: 1,
    armed: false,
    armedAt: null,
    completedAt: null,
    lastRunAt: null,
    updatedAt: new Date().toISOString(),
    execCcSent: false,
    storeHistory: {},
  }
}

async function saveRolloutState(state: PersistedRolloutState): Promise<void> {
  const nowIso = new Date().toISOString()
  state.updatedAt = nowIso
  const serialized = JSON.stringify(state)
  const farFutureIso = new Date(Date.now() + 3650 * 24 * 60 * 60 * 1000).toISOString()

  const { data: existing, error: selErr } = await supabaseAdmin
    .from('integrations')
    .select('id')
    .eq('service_name', ROLLOUT_SERVICE_NAME)
    .maybeSingle()

  if (selErr) {
    throw new Error(`[RemotePcRollout] Error leyendo estado: ${selErr.message}`)
  }

  if (existing?.id) {
    const { error: updErr } = await supabaseAdmin
      .from('integrations')
      .update({
        access_token: serialized,
        expires_at: farFutureIso,
        updated_at: nowIso,
      })
      .eq('id', existing.id)
    if (updErr) throw new Error(`[RemotePcRollout] Error actualizando estado: ${updErr.message}`)
  } else {
    const { error: insErr } = await supabaseAdmin.from('integrations').insert({
      service_name: ROLLOUT_SERVICE_NAME,
      access_token: serialized,
      refresh_token: 'remote_pc_rollout_state',
      token_type: 'rollout_state',
      expires_at: farFutureIso,
      updated_at: nowIso,
    })
    if (insErr) throw new Error(`[RemotePcRollout] Error guardando estado: ${insErr.message}`)
  }
}

export async function setRemotePcRolloutArmed(armed: boolean): Promise<{
  armed: boolean
  armedAt: string | null
  completedAt: string | null
}> {
  const state = await loadRolloutState()
  state.armed = armed
  if (armed) {
    state.armedAt = new Date().toISOString()
    state.completedAt = null
  }
  await saveRolloutState(state)
  return {
    armed: state.armed,
    armedAt: state.armedAt,
    completedAt: state.completedAt,
  }
}

export async function fetchAllStoreRolloutStatus(): Promise<RolloutStoreStatus[]> {
  const [storesRes, pcsRes, usersRes] = await Promise.all([
    supabaseAdmin
      .from('stores')
      .select('id, name, code, is_active')
      .eq('is_active', true)
      .order('name', { ascending: true }),
    supabaseAdmin
      .from('remote_fleet_devices')
      .select('id, store_code, display_name, last_heartbeat_at')
      .eq('device_type', 'windows_pc')
      .eq('device_role', 'office_speaker_pc')
      .limit(30),
    supabaseAdmin
      .from('users')
      .select('id, full_name, email, role, store_id, is_active')
      .eq('is_active', true)
      .in('role', ['manager', 'general_manager', 'gerente'])
      .limit(60),
  ])

  if (storesRes.error) throw new Error(`Error consultando stores: ${storesRes.error.message}`)
  if (pcsRes.error) throw new Error(`Error consultando remote_fleet_devices: ${pcsRes.error.message}`)
  if (usersRes.error) throw new Error(`Error consultando managers: ${usersRes.error.message}`)

  const pcByCode = new Map<string, any>()
  for (const d of pcsRes.data || []) {
    pcByCode.set(String(d.store_code || '').trim().toUpperCase(), d)
  }

  const mgrByStoreId = new Map<number, { full_name: string; email: string }>()
  for (const u of usersRes.data || []) {
    const sid = Number(u.store_id)
    if (!Number.isInteger(sid) || sid <= 0 || !u.email) continue
    // Preferir general_manager/manager si hubiera más de uno
    if (!mgrByStoreId.has(sid) || String(u.role).toLowerCase() === 'general_manager') {
      mgrByStoreId.set(sid, {
        full_name: String(u.full_name || '').trim(),
        email: String(u.email || '').trim().toLowerCase(),
      })
    }
  }

  const list: RolloutStoreStatus[] = (storesRes.data || []).map((st: any) => {
    const code = String(st.code || '').trim().toUpperCase()
    const cleanName = formatStoreDisplayName(st.name || code) || String(st.name || code)
    const pc = pcByCode.get(code) || null
    const overrideContact = STORE_RECIPIENT_OVERRIDES[code] || null
    const mgr = overrideContact || mgrByStoreId.get(Number(st.id)) || null
    return {
      storeId: Number(st.id),
      storeCode: code,
      storeName: cleanName,
      deviceId: pc?.id || null,
      displayName: pc?.display_name || `${cleanName} — PC Oficina / Bocina`,
      connected: Boolean(pc?.last_heartbeat_at),
      lastHeartbeatAt: pc?.last_heartbeat_at || null,
      managerName: mgr?.full_name || null,
      managerEmail: mgr?.email || null,
    }
  })

  return list.sort((a, b) => a.storeName.localeCompare(b.storeName, 'es'))
}

function buildManagerInstallGuideEmail(params: {
  store: RolloutStoreStatus
  sendNumber: number
  availableCids: Set<string>
  testSummary?: {
    connectedCount: number
    totalStores: number
    pendingList: RolloutStoreStatus[]
  }
}): { subject: string; html: string } {
  const { store, sendNumber, availableCids, testSummary } = params
  const isTest = Boolean(testSummary)
  const isReminder = sendNumber > 1
  const greetingName =
    store.managerName && store.managerName.toLowerCase() !== store.storeName.toLowerCase()
      ? store.managerName
      : `equipo gerencial de ${store.storeName}`

  const expectedFile = `Instalar-TEG-PC-${store.storeCode}.cmd`

  const subjectPrefix = isTest
    ? '🧪 [PRUEBA TEST] '
    : isReminder
      ? `⏰ [Recordatorio #${sendNumber}] `
      : '🖥️ [Acción Requerida] '

  const subject = `${subjectPrefix}Instalar herramienta de soporte remoto en la PC de ${store.storeName} (2 minutos) — Tacos Gavilan`

  const testBannerHtml = testSummary
    ? `
    <div style="background:#fefce8;border:2px solid #eab308;border-radius:10px;padding:14px 16px;margin-bottom:18px;">
      <div style="font-weight:700;color:#854d0e;font-size:14px;">🧪 CORREO DE PRUEBA (SOLO ENVIADO A CARLOS — AÚN NO SE ENVÍA A NINGÚN MANAGER)</div>
      <div style="color:#713f12;font-size:13px;margin-top:6px;line-height:1.5;">
        Avance actual: <strong>${testSummary.connectedCount} / ${testSummary.totalStores} sucursales conectadas</strong>.<br>
        Sucursales pendientes (${testSummary.pendingList.length}) que recibirán este correo personalizado con su propia sucursal y seguimiento automático cada 2 días al aprobar:
      </div>
      <ul style="margin:8px 0 0 18px;padding:0;color:#713f12;font-size:12px;line-height:1.6;">
        ${testSummary.pendingList
          .map(
            (p) =>
              `<li><strong>${escapeHtml(p.storeName)}</strong> → ${escapeHtml(p.managerName || 'Sin nombre')} (<code>${escapeHtml(p.managerEmail || 'SIN CORREO')}</code>)</li>`
          )
          .join('')}
      </ul>
      <div style="color:#854d0e;font-size:12px;margin-top:8px;">
        <strong>Muestra debajo:</strong> exactamente lo que verá <strong>${escapeHtml(greetingName)}</strong> (${escapeHtml(store.storeName)}).
      </div>
    </div>`
    : ''

  const imgBlock = (cid: string, caption: string) =>
    availableCids.has(cid)
      ? `<div style="margin:12px 0 6px 0;border:1px solid #e2e8f0;border-radius:8px;overflow:hidden;background:#f8fafc;">
           <img src="cid:${cid}" alt="${escapeHtml(caption)}" style="display:block;width:100%;max-width:600px;height:auto;" />
           <div style="padding:6px 10px;font-size:11px;color:#475569;background:#f1f5f9;border-top:1px solid #e2e8f0;">${escapeHtml(caption)}</div>
         </div>`
      : ''

  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;max-width:660px;margin:0 auto;background:#ffffff;color:#0f172a;padding:12px;">
    ${testBannerHtml}

    <div style="border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;background:#ffffff;">
      <!-- Cabecera limpia estilo Tacos Gavilan -->
      <div style="background:#ffffff;border-bottom:3px solid #dc2626;padding:20px 24px;">
        <div style="font-size:11px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;color:#dc2626;">
          Tacos Gavilan · Sistemas &amp; Soporte Técnico
        </div>
        <h1 style="margin:6px 0 4px 0;font-size:21px;line-height:1.3;color:#0f172a;">
          Instalar Herramienta de Soporte Remoto en la PC de ${escapeHtml(store.storeName)}
        </h1>
        <p style="margin:0;font-size:13px;color:#475569;">
          Proceso guiado en 3 pasos (toma menos de 2 minutos) · Solo se hace una vez.
        </p>
      </div>

      <div style="padding:22px 24px;font-size:14px;line-height:1.6;color:#1e293b;">
        <p style="margin-top:0;">Hola <strong>${escapeHtml(greetingName)}</strong>,</p>

        <p>
          Estamos terminando de conectar las 15 sucursales de <strong>Tacos Gavilan</strong> a nuestro sistema de soporte remoto
          (<strong>TEG Agent + Action1</strong>) para poder ayudarles de inmediato con la PC de oficina y la bocina de
          <em>Order Ready</em> sin que tengan que esperar visitas físicas.
          Actualmente falta únicamente conectar la computadora de oficina de <strong>${escapeHtml(store.storeName)}</strong>.
        </p>

        <!-- Aviso de acceso temporal restringido -->
        <div style="background:#eff6ff;border-left:4px solid #2563eb;border-radius:6px;padding:12px 14px;margin:16px 0;font-size:13px;color:#1e3a8a;">
          <strong>🔒 Acceso temporal exclusivo para ${escapeHtml(store.storeName)}:</strong><br>
          Abrimos temporalmente en tu cuenta de <strong>SM TEG</strong> el módulo <strong>"Instalar Control Remoto (PC)"</strong>
          mostrando únicamente la <strong>PC de Oficina de ${escapeHtml(store.storeName)}</strong>. En cuanto termines la
          instalación y la PC se conecte, este acceso temporal se cerrará automáticamente por seguridad.
        </div>

        <!-- Aviso importante: hacerlo en la PC de la oficina -->
        <div style="background:#fffbeb;border:1px solid #fcd34d;border-radius:8px;padding:12px 14px;margin:16px 0;font-size:13px;color:#92400e;">
          <strong>⚠️ MUY IMPORTANTE:</strong> Abre este enlace y haz los pasos <strong>directamente desde la computadora Windows de la oficina de ${escapeHtml(store.storeName)}</strong> (NO desde tu celular ni desde una tableta).
        </div>

        <!-- Botón CTA principal -->
        <div style="text-align:center;margin:22px 0;">
          <a href="${PORTAL_INSTALL_URL}" style="display:inline-block;background:#dc2626;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:13px 26px;border-radius:10px;">
            🖥️ Abrir Instalador de ${escapeHtml(store.storeName)} en SM TEG
          </a>
          <div style="font-size:11px;color:#64748b;margin-top:6px;">
            Enlace directo: <a href="${PORTAL_INSTALL_URL}" style="color:#dc2626;">${PORTAL_INSTALL_URL}</a>
          </div>
        </div>

        <hr style="border:none;border-top:1px solid #e2e8f0;margin:22px 0;" />

        <h2 style="font-size:16px;color:#0f172a;margin:0 0 14px 0;">📋 Paso a paso exacto (sigue las capturas)</h2>

        <!-- PASO 1 -->
        <div style="border:1px solid #e2e8f0;border-radius:10px;padding:14px 16px;margin-bottom:16px;background:#ffffff;">
          <div style="font-weight:700;font-size:15px;color:#0f172a;">
            <span style="display:inline-block;background:#dc2626;color:#ffffff;width:24px;height:24px;line-height:24px;text-align:center;border-radius:6px;margin-right:8px;font-size:13px;">1</span>
            Entra a SM TEG en la PC de oficina y descarga el instalador
          </div>
          <p style="margin:8px 0 4px 0;font-size:13px;color:#334155;">
            Inicia sesión con tu usuario de SM TEG en la PC de la oficina, haz clic en el botón rojo arriba (o en el menú lateral
            <strong>"Instalar Control Remoto (PC)"</strong>) y presiona <strong>"Descargar Instalador 1-Clic (.cmd)"</strong>.
            Se descargará el archivo <code>${escapeHtml(expectedFile)}</code> en tu carpeta <strong>Descargas</strong>.
          </p>
          ${imgBlock('teg-pc-step1', `Captura Paso 1: Pantalla del módulo temporal en SM TEG — haz clic en "Descargar Instalador 1-Clic (.cmd)".`)}
        </div>

        <!-- PASO 2 -->
        <div style="border:1px solid #e2e8f0;border-radius:10px;padding:14px 16px;margin-bottom:16px;background:#ffffff;">
          <div style="font-weight:700;font-size:15px;color:#0f172a;">
            <span style="display:inline-block;background:#dc2626;color:#ffffff;width:24px;height:24px;line-height:24px;text-align:center;border-radius:6px;margin-right:8px;font-size:13px;">2</span>
            Abre el archivo como Administrador (y acepta el aviso de Windows)
          </div>
          <ol style="margin:8px 0 6px 18px;padding:0;font-size:13px;color:#334155;line-height:1.6;">
            <li>Abre la carpeta <strong>Descargas</strong> (<em>Downloads</em>) y ubica <code>${escapeHtml(expectedFile)}</code>.</li>
            <li>Haz <strong>clic derecho</strong> sobre el archivo y elige <strong>"Ejecutar como administrador"</strong> (<em>Run as administrator</em>).</li>
            <li>Si aparece la ventana azul <em>"Windows protegió tu PC"</em> (<em>Windows protected your PC</em> — SmartScreen), haz clic en <strong>"Más información"</strong> (<em>More info</em>) y luego en el botón <strong>"Ejecutar de todas formas"</strong> (<em>Run anyway</em>).</li>
            <li>Cuando Windows pregunte <em>"¿Quieres permitir que esta aplicación haga cambios?"</em>, haz clic en <strong>"Sí"</strong> (<em>Yes</em>).</li>
          </ol>
          ${imgBlock('teg-pc-step2', 'Captura Paso 2: Clic derecho -> "Ejecutar como administrador" y cómo aprobar la ventana azul de Windows SmartScreen.')}
        </div>

        <!-- PASO 3 -->
        <div style="border:1px solid #e2e8f0;border-radius:10px;padding:14px 16px;margin-bottom:16px;background:#ffffff;">
          <div style="font-weight:700;font-size:15px;color:#0f172a;">
            <span style="display:inline-block;background:#10b981;color:#ffffff;width:24px;height:24px;line-height:24px;text-align:center;border-radius:6px;margin-right:8px;font-size:13px;">3</span>
            Espera 30–60 segundos hasta ver la confirmación verde
          </div>
          <p style="margin:8px 0 4px 0;font-size:13px;color:#334155;">
            Se abrirá una ventana negra que instalará automáticamente <strong>TEG Agent</strong> y <strong>Action1</strong> (no la cierres mientras trabaja).
            En cuanto aparezca el mensaje verde <strong>"[OK] Conexión verificada con SM TEG"</strong>, ya terminaste:
            la página de SM TEG confirmará <strong>"¡Excelente! Tu PC ya está conectada"</strong> y cerrará tu acceso temporal automáticamente.
          </p>
          ${imgBlock('teg-pc-step3', 'Captura Paso 3: Confirmación verde "[OK]" en la ventana de instalación y pantalla de éxito en SM TEG.')}
        </div>

        <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px 14px;font-size:12px;color:#475569;margin-top:16px;">
          <strong>¿Necesitas ayuda durante la instalación?</strong><br>
          Respóndeme directamente a este correo (<a href="mailto:carlos@tacosgavilan.com" style="color:#dc2626;">carlos@tacosgavilan.com</a>) o llámame al <strong>(424) 319-5019</strong> y te apoyo al momento.
        </div>

        <!-- Firma oficial de Carlos Velazquez -->
        <div style="margin-top:20px;padding-top:14px;border-top:1px solid #e2e8f0;font-size:13px;color:#1e293b;line-height:1.5;">
          <div>Gracias de antemano por el apoyo,</div>
          <div style="margin-top:10px;">
            <strong style="color:#0f172a;font-size:14px;">Carlos Velazquez</strong><br>
            <span style="color:#475569;font-size:12.5px;">IT &amp; Systems Manager · Tacos Gavilan</span><br>
            <span style="color:#475569;font-size:12.5px;">📞 (424) 319-5019 · ✉️ <a href="mailto:carlos@tacosgavilan.com" style="color:#dc2626;text-decoration:none;">carlos@tacosgavilan.com</a></span>
          </div>
          <div style="margin-top:10px;">
            <img src="${CARLOS_SIGNATURE_LOGO}" alt="Tacos Gavilan" width="180" style="display:block;max-width:180px;height:auto;" />
          </div>
        </div>
      </div>

      <div style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:10px 24px;font-size:11px;color:#64748b;text-align:center;">
        <strong>Tacos Gavilan</strong> · Sistema de Monitoreo SM TEG
      </div>
    </div>
  </div>`

  return { subject, html }
}

/**
 * Ejecuta el envío de correo de prueba (si `testTo` está presente) o la ronda real de seguimiento cada 2 días.
 */
export async function runRemotePcInstallFollowup(
  options: RunRolloutFollowupOptions = {}
): Promise<RunRolloutFollowupReport> {
  const now = new Date()
  const nowIso = now.toISOString()
  const dryRun = Boolean(options.dryRun)
  const forceRun = Boolean(options.forceRun)
  const testTo = options.testTo ? options.testTo.trim().toLowerCase() : null
  const isTestMode = Boolean(testTo)

  const [state, allStores] = await Promise.all([loadRolloutState(), fetchAllStoreRolloutStatus()])
  const connectedStores = allStores.filter((s) => s.connected)
  const pendingStores = allStores.filter((s) => !s.connected)

  // Detectar tiendas que se acaban de conectar desde la última corrida
  const newlyConnectedStoreNames: string[] = []
  for (const st of connectedStores) {
    const prev = state.storeHistory[st.storeCode]
    if (prev && !prev.connectedAt) {
      newlyConnectedStoreNames.push(st.storeName)
      prev.connectedAt = st.lastHeartbeatAt || nowIso
    }
  }

  const baseReport: RunRolloutFollowupReport = {
    checkedAt: nowIso,
    armed: state.armed,
    dryRun,
    isTestMode,
    totalStores: allStores.length,
    connectedCount: connectedStores.length,
    pendingCount: pendingStores.length,
    completedNow: false,
    pendingStores,
    connectedStores,
    newlyConnectedStoreNames,
    sentTo: [],
    skippedStores: [],
    errors: [],
    adminSummarySent: false,
  }

  const { attachments, availableCids } = loadInlineGuideAttachments()

  // MODO TEST: envía una sola copia exacta a Carlos (testTo) sin tocar estado ni managers reales
  if (isTestMode && testTo) {
    const requestedCode = (options.sampleStoreCode || '').trim().toUpperCase()
    const sampleStore =
      pendingStores.find((p) => p.storeCode === requestedCode) ||
      pendingStores[0] ||
      allStores[0]

    if (!sampleStore) {
      baseReport.skippedReason = 'No hay sucursales registradas para generar correo de prueba.'
      return baseReport
    }

    const { subject, html } = buildManagerInstallGuideEmail({
      store: sampleStore,
      sendNumber: 1,
      availableCids,
      testSummary: {
        connectedCount: connectedStores.length,
        totalStores: allStores.length,
        pendingList: pendingStores,
      },
    })

    if (!dryRun) {
      await sendSystemEmail({
        fromName: 'Tacos Gavilan — Soporte IT',
        to: testTo,
        replyTo: ADMIN_REPORT_EMAIL,
        subject,
        html,
        attachments,
      })
    }

    baseReport.sentTo.push({
      storeName: sampleStore.storeName,
      storeCode: sampleStore.storeCode,
      to: testTo,
      managerName: sampleStore.managerName || 'Manager',
      sendNumber: 1,
    })
    return baseReport
  }

  // Si ya llegaron las 15/15 sucursales conectadas: auto-desactivar y notificar cierre a Carlos
  if (pendingStores.length === 0) {
    if (state.armed && !dryRun) {
      state.armed = false
      state.completedAt = nowIso
      state.lastRunAt = nowIso
      await saveRolloutState(state)
      try {
        await sendSystemEmail({
          fromName: 'Tacos Gavilan — Soporte IT',
          to: ADMIN_REPORT_EMAIL,
          subject: `🎉 [15/15 COMPLETADO] Todas las PCs de Oficina están conectadas — Tacos Gavilan`,
          html: `
            <div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;padding:18px;border:1px solid #a7f3d0;border-radius:12px;background:#ecfdf5;color:#065f46;">
              <h2 style="margin-top:0;">🎉 ¡Rollout 100% Completado (${connectedStores.length}/${allStores.length})!</h2>
              <p>Todas las sucursales de <strong>Tacos Gavilan</strong> ya tienen instalada y en línea la herramienta de Control Remoto en su PC de oficina.</p>
              <p>El seguimiento automático cada 2 días y todos los accesos temporales de managers han quedado <strong>cerrados automáticamente</strong>.</p>
            </div>`,
        })
        baseReport.adminSummarySent = true
      } catch (err: any) {
        baseReport.errors.push({ storeName: 'Admin Summary', error: err?.message || 'error' })
      }
      baseReport.completedNow = true
      baseReport.armed = false
    } else {
      baseReport.skippedReason = 'Las 15/15 sucursales ya están conectadas.'
    }
    return baseReport
  }

  // Candado de seguridad: si no está armado y no se pidió forceRun, no envía correos reales
  if (!state.armed && !forceRun) {
    baseReport.skippedReason =
      'Rollout en espera de aprobación (armed=false). Envía ?testTo=carlos@tacosgavilan.com primero y luego activa ?action=arm.'
    return baseReport
  }

  // Envío secuencial a cada sucursal pendiente (respetando 44h anti-duplicado salvo forceRun)
  let execCcApplied = Boolean(state.execCcSent)
  for (const st of pendingStores) {
    if (!st.managerEmail) {
      baseReport.skippedStores.push({ storeName: st.storeName, reason: 'Sin correo de manager activo en users' })
      continue
    }

    const hist: RolloutStoreHistoryEntry = state.storeHistory[st.storeCode] || {
      sendCount: 0,
      lastSentAt: null,
      lastRecipient: null,
      connectedAt: null,
    }

    if (!forceRun && hist.lastSentAt) {
      const elapsedHrs = (now.getTime() - Date.parse(hist.lastSentAt)) / 3_600_000
      if (Number.isFinite(elapsedHrs) && elapsedHrs < MIN_HOURS_BETWEEN_SENDS) {
        baseReport.skippedStores.push({
          storeName: st.storeName,
          reason: `Ya notificada hace ${Math.round(elapsedHrs)}h (esperando 44h para próximo seguimiento)`,
        })
        continue
      }
    }

    const nextSendNumber = hist.sendCount + 1
    const { subject, html } = buildManagerInstallGuideEmail({
      store: st,
      sendNumber: nextSendNumber,
      availableCids,
    })

    // Copiar a Gonzalo y Roberto ÚNICAMENTE en UN solo correo (el primero de la ronda inicial)
    const shouldIncludeExecCc = !execCcApplied && nextSendNumber === 1
    const ccList = shouldIncludeExecCc ? [...EXEC_ONE_TIME_CC] : undefined

    if (!dryRun) {
      try {
        const sentRes = await sendEmailAsCarlos({
          to: st.managerEmail,
          cc: ccList,
          subject,
          html,
          attachments,
        })
        if (shouldIncludeExecCc) {
          execCcApplied = true
          state.execCcSent = true
        }
        hist.sendCount = nextSendNumber
        hist.lastSentAt = nowIso
        hist.lastRecipient = st.managerEmail
        state.storeHistory[st.storeCode] = hist
        baseReport.sentTo.push({
          storeName: st.storeName,
          storeCode: st.storeCode,
          to: st.managerEmail,
          cc: ccList,
          fromEmail: sentRes.fromEmail,
          managerName: st.managerName || st.storeName,
          sendNumber: nextSendNumber,
        })
      } catch (err: any) {
        baseReport.errors.push({
          storeName: st.storeName,
          error: err?.message || 'Error enviando correo',
        })
      }
    } else {
      if (shouldIncludeExecCc) {
        execCcApplied = true
      }
      baseReport.sentTo.push({
        storeName: st.storeName,
        storeCode: st.storeCode,
        to: st.managerEmail,
        cc: ccList,
        fromEmail: CARLOS_SENDER_EMAIL,
        managerName: st.managerName || st.storeName,
        sendNumber: nextSendNumber,
      })
    }
  }

  if (!dryRun) {
    state.lastRunAt = nowIso
    await saveRolloutState(state)

    // Enviar resumen ejecutivo a Carlos solo si hubo envíos o tiendas recién conectadas
    if (baseReport.sentTo.length > 0 || newlyConnectedStoreNames.length > 0) {
      try {
        await sendSystemEmail({
          fromName: 'Tacos Gavilan — Soporte IT',
          to: ADMIN_REPORT_EMAIL,
          subject: `📊 [Seguimiento Control Remoto] ${connectedStores.length}/${allStores.length} conectadas · ${baseReport.sentTo.length} recordatorios enviados`,
          html: `
            <div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;padding:18px;border:1px solid #e2e8f0;border-radius:12px;background:#ffffff;color:#0f172a;">
              <h2 style="margin:0 0 10px 0;font-size:18px;color:#0f172a;">Avance de Instalación Control Remoto PCs (${connectedStores.length}/${allStores.length})</h2>
              ${
                newlyConnectedStoreNames.length > 0
                  ? `<div style="background:#ecfdf5;border:1px solid #a7f3d0;padding:10px 12px;border-radius:8px;margin-bottom:12px;font-size:13px;color:#065f46;">
                       <strong>✅ Recién conectadas (acceso temporal cerrado automáticamente):</strong> ${escapeHtml(newlyConnectedStoreNames.join(', '))}
                     </div>`
                  : ''
              }
              <p style="font-size:13px;color:#334155;margin:8px 0;"><strong>Correos de seguimiento enviados hoy (${baseReport.sentTo.length}):</strong></p>
              <ul style="font-size:13px;color:#1e293b;margin:4px 0 12px 18px;padding:0;">
                ${baseReport.sentTo
                  .map(
                    (s) =>
                      `<li><strong>${escapeHtml(s.storeName)}</strong> → ${escapeHtml(s.managerName)} (<code>${escapeHtml(s.to)}</code>) — Envío #${s.sendNumber}</li>`
                  )
                  .join('')}
              </ul>
              <p style="font-size:12px;color:#64748b;margin:0;">Próximo seguimiento automático: en 2 días (se detiene solo al llegar a 15/15).</p>
            </div>`,
        })
        baseReport.adminSummarySent = true
      } catch (err: any) {
        baseReport.errors.push({ storeName: 'Admin Summary', error: err?.message || 'error' })
      }
    }
  }

  return baseReport
}
