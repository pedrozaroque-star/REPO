/**
 * @module lib/inventory/daily-asada-supervisors-email
 * @description Motor y plantilla bilingüe (`ES` + `EN` en un solo correo compacto) del
 *   **Reporte Diario de Avance de Carne Asada** para los Supervisores Regionales y Directiva
 *   Operativa de **Tacos Gavilan**, ejecutado automáticamente de **Lunes a Sábado** a las **~9:30 AM**
 *   hora California (`28 17 * * 1-6` UTC, 10 minutos después de `/api/cron/sync-pmix`; **sin envío los
 *   domingos** porque los sábados no se capturan sobrantes físicos).
 *
 * @businessRules
 *   - **Alcance exclusivo**: Únicamente **Carne Asada** en las 15 sucursales (en **bolsas**, nunca en libras ni báscula),
 *     auditando el cierre inmediato anterior (`Mar–Sáb` audita `Lun–Vie` de 1 día; **`Lunes` audita el bloque
 *     `Sáb–Dom` de 2 días** porque el sábado no se capturan sobrantes; **`Domingo` NO envía reporte**).
 *   - **Clasificación inteligente anti-falsos positivos**:
 *     1. `uncounted`: sucursales sin conteo válido de cierre o con conteo negativo anómalo.
 *     2. `check` (Revisión de Conteo y Calidad):
 *        - **Rebote de conteo**: si ayer excedió (`>= +0.75` bolsas y `>= +8%`), pero en el acumulado semanal
 *          (`>= 2` días) sigue negativo (`<= -2.0%`) o anteayer cerró `<= -15%`, se reporta como rebote de
 *          conteo físico y NO como exceso falso de cocina.
 *        - **Muy por debajo (`<= -10.0%`)**: alerta constructiva para verificar conteo físico y asegurar
 *          que sirvan la **cuchara oficial completa al ras** sin quedar cortos con el cliente.
 *     3. `red_flag` (Focos Rojos): exceso real ayer (`>= +0.75` bolsas y `>= +5.0%`, o `>= +1.5` bolsas)
 *        que no sea rebote de conteo, ordenado de mayor a menor impacto USD.
 *     4. `in_control` (En Control y Mejoras): resto de tiendas dentro de margen o mejora destacada.
 *   - **Destinatarios dinámicos y vacaciones**:
 *     * Supervisores Regionales activos leídos desde `public.stores.supervisor_id -> public.users`.
 *     * Ventana de vacaciones configurada (`SUPERVISOR_VACATION_BCC_WINDOWS`): mientras un supervisor esté
 *       en vacaciones (ej. Javier Pastor `2026-12-14..2026-12-20`), pasa automáticamente a `BCC` (oculto)
 *       y sale del saludo; al terminar sus vacaciones regresa automáticamente a `To` y al saludo.
 *     * `CC`: `FOOD_COST_LEADERSHIP_CC` (`roberto@tacosgavilan.com`, `gonzalo@tacosgavilan.com`).
 *     * `BCC`: `carlos@tacosgavilan.com` (+ supervisores en vacaciones).
 *     * **Exclusión obligatoria** (`sanitizeFoodCostRecipientList`): jamás `raquel@`, `erick@` ni `eliseo@`.
 *   - **Remitente oficial de sistema (`lib/system-mailer.ts`)**:
 *     * Despacha vía `sendSystemEmail()` desde `noreply@tacosgavilan.com` con `replyTo: carlos@tacosgavilan.com`,
 *       cumpliendo la política anti-remitente ejecutivo para crons automáticos en Vercel.
 *   - **Restricciones editoriales obligatorias**:
 *     * Cero menciones a `"ejecutivo"` / `"executive"`, `"Gonzalo"`, `"6:00 AM"`, `"báscula"` / `"pesado"`,
 *       rendimientos internos (`51.88`/`50.5`) ni tecnicismos (`COGS`, `QBO`, `POS`, `PMIX`, `SKU`, `MTD`, `TVF`).
 *     * Horario expresado como `"desde la apertura hasta el cierre"` / `"from open to close"`.
 *     * Recuerda en ambos idiomas que iniciamos con Carne Asada paso a paso y al consolidar su control
 *       pasaremos a revisar el resto de las carnes con el mismo nivel de detalle.
 *     * Tamaño compacto (`< 65 KB`) para garantizar cero recorte en Gmail (`102 KB`).
 *
 * @dataFlow
 *   `/api/cron/daily-asada-supervisors-digest` → `loadToastMeatContext` (1 solo `ctx` compartido, máx. 9 días)
 *   → `computeToastVsFridgeForIngredient` (ayer, anteayer, semana en curso)
 *   → `buildDailyAsadaSupervisorsEmail()` → `dispatchDailyAsadaSupervisorsDigest()` → `sendSystemEmail()`.
 *
 * @notes
 *   - [2026-12-16] Creado a solicitud de Carlos Velazquez para automatizar diariamente a las ~9:30 AM LA
 *     el reporte bilingüe ES/EN de Carne Asada enviado manualmente el 12/15 y 12/16.
 *   - [2026-12-28] Soporte automático de bloques festivos (`Bloque Festivo` / `Holiday Period` cuando incluye
 *     festivo oficial de `lib/holidays.ts`, o `Bloque de N Días` / `N-Day Period` si es hueco ordinario) vía
 *     `resolveModalMeasuredStartDate()`, copy dinámico libre de `"ayer"`/`"yesterday"` en bloques multi-día,
 *     umbrales `excessBags` escalados por `daySpanDays` (desactivando el rebote de 1 día `prevDayPct <= -15%`
 *     cuando `daySpanDays >= 3`), unificación `google_email_connected || email`, limpieza de ventana vencida de
 *     Javier, bloqueo defensivo `measuredCount === 0` antes de enviar a supervisores y alerta exclusiva a Carlos
 *     (`sendDailyAsadaZeroMeasuredAdminAlert`).
 *   - [2026-12-28] Política de **1 Solo Correo Diario de Food Cost (Fase Carne Asada)**: integrado resumen compacto
 *     opcional de 1 línea (`missingModifierStores`) desde `public.missing_meat_modifier_alerts` para reportar
 *     únicamente cuando hubo órdenes en caja cobradas sin elegir tipo de carne (descontadas temporalmente de Asada),
 *     eliminando todos los correos sueltos de Food Cost hacia Supervisores y Managers.
 */

import { getSupabaseAdminClient } from '@/lib/supabase'
import { sendSystemEmail, type SystemMailResult } from '@/lib/system-mailer'
import { resolveAppBaseUrl } from '@/lib/basecamp-todo-email'
import { formatStoreDisplayName } from '@/lib/store-display'
import { getOfficialStoreHolidaySchedule } from '@/lib/holidays'
import {
  addDaysIso,
  diffCalendarDays,
  getBusinessDateLA,
  isValidIsoDate,
} from '@/lib/inventory/food-cost-sales-resolver'
import {
  type StoreFridgeVsToastSummary,
  type computeToastVsFridgeForIngredient,
} from '@/lib/inventory/toast-meat-sold-resolver'
import {
  buildBasecampPortionVideosUrl,
  FOOD_COST_CARLOS_EMAIL,
  FOOD_COST_LEADERSHIP_CC,
  isExcludedFromFoodCostEmails,
  sanitizeFoodCostRecipientList,
} from '@/lib/inventory/food-cost-email-policy'
import {
  CORPORATE_EMAIL_GUARD_REGEX,
  normalizeCorporateEmail,
} from '@/lib/inventory/portion-control-alerts'

export type AsadaMeterResult = Awaited<ReturnType<typeof computeToastVsFridgeForIngredient>>

export const OFFICIAL_LOGO_BANNER_URL =
  'https://ci3.googleusercontent.com/mail-sig/AIorK4wysS19Polf0fLlW978t7mWpaGhQr2HgSef6nBTqAskwh9oJFDTHStPHHsWMS9jnoiezvc3-Hg'

/**
 * Ventanas temporales de vacaciones en las que un supervisor debe ir oculto en `BCC`
 * y excluido del saludo principal (vuelve automáticamente a `To` al día siguiente de `endDate`).
 * Formato: `{ email: 'nombre@tacosgavilan.com', startDate: 'YYYY-MM-DD', endDate: 'YYYY-MM-DD' }`.
 * Nota: la ventana de Javier Pastor (`2026-12-14..2026-12-20`) ya venció y fue retirada.
 */
export const SUPERVISOR_VACATION_BCC_WINDOWS: ReadonlyArray<{
  email: string
  startDate: string
  endDate: string
}> = []

export function isSupervisorOnVacationBcc(email: string, refDateLA: string): boolean {
  const clean = email.trim().toLowerCase()
  return SUPERVISOR_VACATION_BCC_WINDOWS.some(
    (w) => w.email === clean && refDateLA >= w.startDate && refDateLA <= w.endDate
  )
}

export function validateDailyAsadaTestTo(raw?: string | null): {
  valid: boolean
  email: string | null
  error?: string
} {
  if (!raw || !raw.trim()) return { valid: true, email: null }
  const clean = normalizeCorporateEmail(raw)
  if (!clean || !CORPORATE_EMAIL_GUARD_REGEX.test(clean)) {
    return {
      valid: false,
      email: null,
      error: 'El parámetro test_to debe ser un correo corporativo válido @tacosgavilan.com.',
    }
  }
  if (isExcludedFromFoodCostEmails(clean)) {
    return {
      valid: false,
      email: null,
      error: `El destinatario ${clean} está excluido por política de Food Cost.`,
    }
  }
  return { valid: true, email: clean }
}

/**
 * Devuelve el lunes de la semana calendario (Lun–Dom) que contiene a `isoDate`.
 */
export function getMondayOfWeekIso(isoDate: string): string {
  const d = new Date(`${isoDate}T12:00:00Z`)
  const dow = d.getUTCDay() // 0=Dom, 1=Lun .. 6=Sáb
  const offsetToMon = dow === 0 ? -6 : 1 - dow
  return addDaysIso(isoDate, offsetToMon)
}

/**
 * Resuelve la fecha inicial real (`t0 + 1`) más frecuente entre las tiendas válidamente medidas
 * que cerraron en `targetEndDate` (ej. tras el puente de Navidad `12/23 -> 12/27`, devuelve `12/24`
 * en vez de `12/26`). En empate, prioriza el `t0` más reciente.
 */
export function resolveModalMeasuredStartDate(
  meter: AsadaMeterResult,
  fallbackStartDate: string,
  targetEndDate: string
): string {
  const countsByT0 = new Map<string, number>()
  for (const s of meter.storesSummaries) {
    if (
      !s.hasMeasuredSpan ||
      s.hasNegativeCountAnomaly ||
      s.fridgeUsedBags == null ||
      !s.t0 ||
      s.t1 !== targetEndDate
    ) {
      continue
    }
    countsByT0.set(s.t0, (countsByT0.get(s.t0) || 0) + 1)
  }
  let modalT0: string | null = null
  let modalCount = 0
  for (const [t0, cnt] of countsByT0.entries()) {
    if (cnt > modalCount || (cnt === modalCount && (!modalT0 || t0 > modalT0))) {
      modalT0 = t0
      modalCount = cnt
    }
  }
  if (!modalT0) return fallbackStartDate
  const firstMeasuredDate = addDaysIso(modalT0, 1)
  return firstMeasuredDate < fallbackStartDate ? firstMeasuredDate : fallbackStartDate
}

const WEEKDAYS_ES = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado']
const WEEKDAYS_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const SHORT_WEEKDAYS_ES = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb']
const SHORT_WEEKDAYS_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function formatUsDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-')
  return `${m}/${d}/${y}`
}

function formatShortUsDate(isoDate: string): string {
  const [, m, d] = isoDate.split('-')
  return `${m}/${d}`
}

function getWeekdayIdx(isoDate: string): number {
  return new Date(`${isoDate}T12:00:00Z`).getUTCDay()
}

function fmtSignedPct(n: number): string {
  return `${n > 0 ? '+' : ''}${n.toFixed(1)}%`
}

function fmtSignedBags(n: number): string {
  return `${n > 0 ? '+' : ''}${n.toFixed(1)}`
}

function fmtSignedMoney(n: number): string {
  const abs = Math.round(Math.abs(n)).toLocaleString('en-US')
  return n > 0 ? `+$${abs}` : n < 0 ? `-$${abs}` : '$0'
}

function esc(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export type DailyStoreBucket = 'in_control' | 'red_flag' | 'count_rebound' | 'under_portion' | 'uncounted'

export interface DailyAsadaStoreRow {
  storeId: number
  store: string
  supervisor: string
  supervisorFirst: string
  hasData: boolean
  openingBags: number | null
  arrivedBags: number
  closingBags: number | null
  closingCountedBy: string | null
  toastBags: number
  usedBags: number | null
  excessBags: number | null
  excessPct: number | null
  excessUsd: number | null
  prevDayPct: number | null
  prevDayBags: number | null
  daySpanDays: number
  weekSpanDays: number
  weekToastBags: number
  weekUsedBags: number | null
  weekExcessBags: number | null
  weekExcessPct: number | null
  weekExcessUsd: number | null
  bucket: DailyStoreBucket
}

export interface DailyAsadaRecipients {
  to: string[]
  cc: string[]
  bcc: string[]
  activeGreetingFirstNames: string[]
  vacationSupervisorEmails: string[]
}

export async function resolveDailyAsadaRecipients(refDateLA: string): Promise<DailyAsadaRecipients> {
  const supabase = await getSupabaseAdminClient()
  const { data: stores, error: storesErr } = await supabase
    .from('stores')
    .select('id, supervisor_id')
    .eq('is_active', true)

  if (storesErr) {
    throw new Error(`Error consultando sucursales para destinatarios diarios: ${storesErr.message}`)
  }

  const supIds = Array.from(
    new Set((stores || []).map((s: any) => Number(s.supervisor_id)).filter((n) => Number.isFinite(n) && n > 0))
  )

  const { data: users, error: usersErr } = await supabase
    .from('users')
    .select('id, full_name, email, google_email_connected, is_active')
    .in('id', supIds)
    .eq('is_active', true)

  if (usersErr) {
    throw new Error(`Error consultando supervisores para reporte diario: ${usersErr.message}`)
  }

  const activeSupEmails: string[] = []
  const vacationSupEmails: string[] = []
  const greetingNames: string[] = []

  const sortedUsers = [...(users || [])].sort((a: any, b: any) =>
    String(a.full_name || '').localeCompare(String(b.full_name || ''), 'es')
  )

  for (const u of sortedUsers) {
    const cleanEmail = normalizeCorporateEmail(u.google_email_connected || u.email)
    if (!cleanEmail || isExcludedFromFoodCostEmails(cleanEmail)) continue
    const firstName = String(u.full_name || '').trim().split(/\s+/)[0] || ''
    if (isSupervisorOnVacationBcc(cleanEmail, refDateLA)) {
      vacationSupEmails.push(cleanEmail)
    } else {
      activeSupEmails.push(cleanEmail)
      if (firstName) greetingNames.push(firstName)
    }
  }

  const to = sanitizeFoodCostRecipientList(activeSupEmails)
  const cc = sanitizeFoodCostRecipientList([...FOOD_COST_LEADERSHIP_CC], to)
  const bcc = sanitizeFoodCostRecipientList([FOOD_COST_CARLOS_EMAIL, ...vacationSupEmails], [...to, ...cc])

  if (to.length === 0) {
    throw new Error('No se encontraron supervisores activos entregables para el reporte diario de Carne Asada.')
  }

  return {
    to,
    cc,
    bcc,
    activeGreetingFirstNames: greetingNames,
    vacationSupervisorEmails: vacationSupEmails,
  }
}

function classifyDailyStoreRow(row: Omit<DailyAsadaStoreRow, 'bucket'>): DailyStoreBucket {
  if (!row.hasData || row.usedBags == null || row.excessBags == null || row.excessPct == null) {
    return 'uncounted'
  }

  const span = Math.max(1, row.daySpanDays || 1)
  const reboundMinBags = 0.75 * span
  const redFlagMinBags = 1.5 * span
  const redFlagPctMinBags = 0.75 * span

  // 1) Rebote confirmado de error de conteo físico previo
  //    En bloques >= 3 días desactivamos el gatillo de 1 día (`prevDayPct <= -15%`) para evitar falsos rebotes.
  const hasPrevDayReboundDip = span < 3 && row.prevDayPct != null && row.prevDayPct <= -15.0
  const isReboundFromPrevDay =
    row.excessBags >= reboundMinBags &&
    row.excessPct >= 8.0 &&
    ((row.weekSpanDays >= 2 && row.weekExcessPct != null && row.weekExcessPct <= -2.0) || hasPrevDayReboundDip)
  if (isReboundFromPrevDay) return 'count_rebound'

  // 2) Exceso real en cocina / porcionado elevado (escalado proporcionalmente a `daySpanDays`)
  if (row.excessBags >= redFlagMinBags || (row.excessBags >= redFlagPctMinBags && row.excessPct >= 5.0)) {
    return 'red_flag'
  }

  // 3) Demasiado por debajo (posible error de conteo a la baja o servir cuchara incompleta)
  if (row.excessPct <= -10.0) {
    return 'under_portion'
  }

  // 4) Dentro de control / mejora positiva
  return 'in_control'
}

export function buildDailyAsadaRows(params: {
  dayMeter: AsadaMeterResult
  prevDayMeter: AsadaMeterResult
  weekMeter: AsadaMeterResult
}): DailyAsadaStoreRow[] {
  const prevByStore = new Map<number, StoreFridgeVsToastSummary>(
    params.prevDayMeter.storesSummaries.map((s) => [s.storeId, s])
  )
  const weekByStore = new Map<number, StoreFridgeVsToastSummary>(
    params.weekMeter.storesSummaries.map((s) => [s.storeId, s])
  )

  return params.dayMeter.storesSummaries.map((s) => {
    const store = formatStoreDisplayName(s.storeName)
    const supervisor = s.supervisorName || 'Sin supervisor'
    const supervisorFirst = supervisor.split(/\s+/)[0] || supervisor
    const hasData = Boolean(s.hasMeasuredSpan && !s.hasNegativeCountAnomaly && s.fridgeUsedBags != null)
    const excessBags = hasData ? s.fridgeUsedBags! - s.toastSoldSpanBags : null
    const excessPct = hasData && s.toastSoldSpanBags > 0 ? (excessBags! / s.toastSoldSpanBags) * 100 : null
    const excessUsd =
      hasData && s.cumulativeFridgeBalanceDollarStore != null ? -s.cumulativeFridgeBalanceDollarStore : null

    const prev = prevByStore.get(s.storeId)
    const prevOk = Boolean(prev && prev.hasMeasuredSpan && !prev.hasNegativeCountAnomaly && prev.fridgeUsedBags != null)
    const prevDayBags = prevOk ? prev!.fridgeUsedBags! - prev!.toastSoldSpanBags : null
    const prevDayPct =
      prevOk && prev!.toastSoldSpanBags > 0 ? (prevDayBags! / prev!.toastSoldSpanBags) * 100 : null

    const wk = weekByStore.get(s.storeId)
    const wkOk = Boolean(wk && wk.hasMeasuredSpan && !wk.hasNegativeCountAnomaly && wk.fridgeUsedBags != null)
    const weekExcessBags = wkOk ? wk!.fridgeUsedBags! - wk!.toastSoldSpanBags : null
    const weekExcessPct =
      wkOk && wk!.toastSoldSpanBags > 0 ? (weekExcessBags! / wk!.toastSoldSpanBags) * 100 : null
    const weekExcessUsd =
      wkOk && wk!.cumulativeFridgeBalanceDollarStore != null ? -wk!.cumulativeFridgeBalanceDollarStore : null

    const base: Omit<DailyAsadaStoreRow, 'bucket'> = {
      storeId: s.storeId,
      store,
      supervisor,
      supervisorFirst,
      hasData,
      openingBags: s.openingBags,
      arrivedBags: s.arrivedBags,
      closingBags: s.closingBags,
      closingCountedBy: s.closingCountedBy,
      toastBags: s.toastSoldSpanBags,
      usedBags: s.fridgeUsedBags,
      excessBags,
      excessPct,
      excessUsd,
      prevDayPct,
      prevDayBags,
      daySpanDays: Math.max(1, s.spanDays || 1),
      weekSpanDays: wk?.spanDays || 1,
      weekToastBags: wk?.toastSoldSpanBags || s.toastSoldSpanBags,
      weekUsedBags: wkOk ? wk!.fridgeUsedBags : null,
      weekExcessBags,
      weekExcessPct,
      weekExcessUsd,
    }

    return {
      ...base,
      bucket: classifyDailyStoreRow(base),
    }
  })
}

export function assertDailyAsadaEmailGuards(params: {
  subject: string
  html: string
  text: string
  recipients: string[]
  isTest: boolean
}): { htmlBytes: number } {
  const htmlClean = params.isTest
    ? params.html.replace(/<div data-test-banner="1"[\s\S]*?<\/div>/i, '')
    : params.html
  const combined = `${params.subject}\n${htmlClean.replace(/<[^>]+>/g, ' ')}\n${params.text}`

  const forbidden: Array<{ label: string; regex: RegExp }> = [
    { label: 'ejecutivo/executive', regex: /\b(ejecutiv[oa]s?|executive)\b/i },
    { label: 'mención a Gonzalo', regex: /\bgonzalo\b/i },
    { label: 'rendimiento interno', regex: /\b(51\.88|50\.5|yield|rendimiento)\b/i },
    { label: 'báscula/pesado/scale', regex: /\b(b[aá]scula|pesado|scale|weigh\w*)\b/i },
    { label: 'tecnicismos', regex: /\b(COGS|QBO|POS|PMIX|SKU|MTD|TVF|Prime Cost|Overtime)\b/ },
    { label: 'Tacos El Gavilan', regex: /Tacos\s+El\s+Gavilan/i },
    { label: 'Store # tokens', regex: /#\d{1,2}\b/ },
    { label: 'Old Lynwood signature', regex: /Tacos Gavilan\s*-\s*Lynwood/i },
    { label: '6am opening error', regex: /\b6(?::00)?\s*am\b/i },
  ]
  for (const rule of forbidden) {
    const m = combined.match(rule.regex)
    if (m) {
      throw new Error(`[DailyAsadaEmail] Guardia de contenido bloqueada (${rule.label}): "${m[0]}"`)
    }
  }
  for (const r of params.recipients) {
    if (isExcludedFromFoodCostEmails(r)) {
      throw new Error(`[DailyAsadaEmail] Destinatario excluido por política Food Cost: ${r}`)
    }
  }
  const htmlBytes = Buffer.byteLength(params.html, 'utf8')
  if (htmlBytes > 90_000) {
    throw new Error(`[DailyAsadaEmail] HTML excede límite seguro anti-recorte Gmail (${htmlBytes} bytes > 90 KB)`)
  }
  return { htmlBytes }
}

export function formatGreetingList(names: string[], isEn: boolean): string {
  if (names.length === 0) return isEn ? 'Supervisors' : 'Supervisores'
  if (names.length === 1) return names[0]
  const last = names[names.length - 1]
  const rest = names.slice(0, -1).join(', ')
  return isEn ? `${rest}, and ${last}` : `${rest} y ${last}`
}

export interface MissingMeatModifierSummaryItem {
  storeId: number
  store: string
  ordersCount: number
  shifts: string[]
}

export function buildDailyAsadaSupervisorsEmail(params: {
  auditStartDate?: string
  targetDate: string
  prevDayDate: string
  prevStartDate?: string
  weekStartDate: string
  todayDateLA: string
  rows: DailyAsadaStoreRow[]
  handoverCountTargetDate: number
  missingModifierStores?: MissingMeatModifierSummaryItem[]
  recipients: DailyAsadaRecipients
  isTest: boolean
}): {
  subject: string
  html: string
  text: string
  htmlBytes: number
  stats: {
    measuredCount: number
    inControlCount: number
    redFlagCount: number
    checkCount: number
    uncountedCount: number
    dayNetPct: number
    weekNetPct: number
    redFlagExcessUsd: number
    totalOverUsd: number
    missingModifierStoresCount: number
    missingModifierOrdersCount: number
  }
} {
  const { targetDate, prevDayDate, weekStartDate, todayDateLA, rows, handoverCountTargetDate, recipients, isTest } =
    params
  const auditStartDate = params.auditStartDate || targetDate
  const prevStartDate = params.prevStartDate || prevDayDate
  const auditSpanDays = diffCalendarDays(auditStartDate, targetDate) + 1
  const isMultiDayBlock = auditStartDate < targetDate
  const isStandardWeekend =
    auditSpanDays === 2 && getWeekdayIdx(auditStartDate) === 6 && getWeekdayIdx(targetDate) === 0
  let hasOfficialHolidayInRange = false
  if (isMultiDayBlock) {
    for (let d = auditStartDate; d <= targetDate; d = addDaysIso(d, 1)) {
      if (getOfficialStoreHolidaySchedule(d)) {
        hasOfficialHolidayInRange = true
        break
      }
    }
  }
  const isHolidayBridge = isMultiDayBlock && !isStandardWeekend && hasOfficialHolidayInRange
  const isGenericMultiDay = isMultiDayBlock && !isStandardWeekend && !isHolidayBridge

  const periodShortCapEs = isStandardWeekend ? 'Fin de Sem.' : isMultiDayBlock ? 'Bloque' : 'Ayer'
  const periodShortCapEn = isStandardWeekend ? 'Weekend' : isMultiDayBlock ? 'Period' : 'Yesterday'
  const periodTitleEs = isStandardWeekend ? 'del Fin de Semana' : isMultiDayBlock ? 'del Bloque' : 'de Ayer'
  const periodTitleEn = isStandardWeekend ? 'for the Weekend' : isMultiDayBlock ? 'for the Period' : 'Yesterday'
  const periodSubjectVerbEs = isStandardWeekend
    ? 'el fin de semana marcó'
    : isMultiDayBlock
      ? 'el bloque marcó'
      : 'ayer marcó'
  const periodSubjectVerbEn = isStandardWeekend
    ? 'the weekend showed'
    : isMultiDayBlock
      ? 'the period showed'
      : 'yesterday showed'
  const periodPlainEs = isStandardWeekend ? 'fin de semana' : isMultiDayBlock ? 'bloque' : 'ayer'
  const periodEmptyEs = isStandardWeekend
    ? 'en el fin de semana'
    : isMultiDayBlock
      ? 'en el bloque'
      : 'ayer'
  const periodEmptyEn = isStandardWeekend
    ? 'for the weekend'
    : isMultiDayBlock
      ? 'for the period'
      : 'yesterday'

  const prevSpanDays = diffCalendarDays(prevStartDate, prevDayDate) + 1
  const isPrevMultiDay = prevStartDate < prevDayDate
  const isPrevStandardWeekend =
    prevSpanDays === 2 && getWeekdayIdx(prevStartDate) === 6 && getWeekdayIdx(prevDayDate) === 0

  const videosUrl = buildBasecampPortionVideosUrl(resolveAppBaseUrl())
  const auditStartDow = getWeekdayIdx(auditStartDate)
  const dayDow = getWeekdayIdx(targetDate)
  const prevStartDow = getWeekdayIdx(prevStartDate)
  const prevDow = getWeekdayIdx(prevDayDate)
  const todayDow = getWeekdayIdx(todayDateLA)

  const targetDayNameEs = isStandardWeekend
    ? `Fin de Semana (${SHORT_WEEKDAYS_ES[auditStartDow]} ${formatShortUsDate(auditStartDate)} – ${SHORT_WEEKDAYS_ES[dayDow]} ${formatShortUsDate(targetDate)})`
    : isHolidayBridge
      ? `Bloque Festivo (${SHORT_WEEKDAYS_ES[auditStartDow]} ${formatShortUsDate(auditStartDate)} – ${SHORT_WEEKDAYS_ES[dayDow]} ${formatShortUsDate(targetDate)})`
      : isGenericMultiDay
        ? `Bloque de ${auditSpanDays} Días (${SHORT_WEEKDAYS_ES[auditStartDow]} ${formatShortUsDate(auditStartDate)} – ${SHORT_WEEKDAYS_ES[dayDow]} ${formatShortUsDate(targetDate)})`
        : `${WEEKDAYS_ES[dayDow]} ${formatUsDate(targetDate)}`
  const targetDayNameEn = isStandardWeekend
    ? `Weekend (${SHORT_WEEKDAYS_EN[auditStartDow]} ${formatShortUsDate(auditStartDate)} – ${SHORT_WEEKDAYS_EN[dayDow]} ${formatShortUsDate(targetDate)})`
    : isHolidayBridge
      ? `Holiday Period (${SHORT_WEEKDAYS_EN[auditStartDow]} ${formatShortUsDate(auditStartDate)} – ${SHORT_WEEKDAYS_EN[dayDow]} ${formatShortUsDate(targetDate)})`
      : isGenericMultiDay
        ? `${auditSpanDays}-Day Period (${SHORT_WEEKDAYS_EN[auditStartDow]} ${formatShortUsDate(auditStartDate)} – ${SHORT_WEEKDAYS_EN[dayDow]} ${formatShortUsDate(targetDate)})`
        : `${WEEKDAYS_EN[dayDow]} ${formatUsDate(targetDate)}`
  const targetUsDate = formatUsDate(targetDate)
  const targetShortEs = isStandardWeekend
    ? 'Sáb–Dom'
    : isMultiDayBlock
      ? `${SHORT_WEEKDAYS_ES[auditStartDow]}–${SHORT_WEEKDAYS_ES[dayDow]}`
      : `${SHORT_WEEKDAYS_ES[dayDow]} ${formatShortUsDate(targetDate)}`
  const targetShortEn = isStandardWeekend
    ? 'Sat–Sun'
    : isMultiDayBlock
      ? `${SHORT_WEEKDAYS_EN[auditStartDow]}–${SHORT_WEEKDAYS_EN[dayDow]}`
      : `${SHORT_WEEKDAYS_EN[dayDow]} ${formatShortUsDate(targetDate)}`
  const prevShortEs = isPrevStandardWeekend
    ? 'Sáb–Dom'
    : isPrevMultiDay
      ? `${SHORT_WEEKDAYS_ES[prevStartDow]}–${SHORT_WEEKDAYS_ES[prevDow]}`
      : `${SHORT_WEEKDAYS_ES[prevDow]} ${formatShortUsDate(prevDayDate)}`
  const prevShortEn = isPrevStandardWeekend
    ? 'Sat–Sun'
    : isPrevMultiDay
      ? `${SHORT_WEEKDAYS_EN[prevStartDow]}–${SHORT_WEEKDAYS_EN[prevDow]}`
      : `${SHORT_WEEKDAYS_EN[prevDow]} ${formatShortUsDate(prevDayDate)}`
  const todayNameEs = `${WEEKDAYS_ES[todayDow]} ${formatShortUsDate(todayDateLA)}`
  const todayNameEn = `${WEEKDAYS_EN[todayDow]} ${formatShortUsDate(todayDateLA)}`

  const measured = rows.filter((r) => r.hasData)
  const uncounted = rows.filter((r) => r.bucket === 'uncounted')
  const redFlags = rows
    .filter((r) => r.bucket === 'red_flag')
    .sort((a, b) => (b.excessUsd ?? 0) - (a.excessUsd ?? 0))
  const checks = rows
    .filter((r) => r.bucket === 'count_rebound' || r.bucket === 'under_portion')
    .sort((a, b) => (b.excessPct ?? 0) - (a.excessPct ?? 0))
  const inControlAll = rows
    .filter((r) => r.bucket === 'in_control')
    .sort((a, b) => Math.abs(a.excessPct ?? 0) - Math.abs(b.excessPct ?? 0))

  // Highlight up to 7 stores in Table 1 (exact 0% + strong recoveries first), rest in compact steady bar
  const prioritizedInControl = [...inControlAll].sort((a, b) => {
    const aScore =
      Math.abs(a.excessPct ?? 0) <= 1.0
        ? 0
        : (a.prevDayPct ?? 0) >= 8.0
          ? 1
          : Math.abs(a.excessPct ?? 0)
    const bScore =
      Math.abs(b.excessPct ?? 0) <= 1.0
        ? 0
        : (b.prevDayPct ?? 0) >= 8.0
          ? 1
          : Math.abs(b.excessPct ?? 0)
    return aScore - bScore
  })
  const mainInControl = prioritizedInControl.slice(0, 8)
  const steadyInControl = prioritizedInControl.slice(8)

  const totDayPos = measured.reduce((s, r) => s + r.toastBags, 0)
  const totDayUsed = measured.reduce((s, r) => s + (r.usedBags ?? 0), 0)
  const dayNetPct = totDayPos > 0 ? ((totDayUsed - totDayPos) / totDayPos) * 100 : 0

  const wkMeasured = rows.filter((r) => r.weekUsedBags != null && r.weekToastBags > 0)
  const totWkPos = wkMeasured.reduce((s, r) => s + r.weekToastBags, 0)
  const totWkUsed = wkMeasured.reduce((s, r) => s + (r.weekUsedBags ?? 0), 0)
  const weekNetPct = totWkPos > 0 ? ((totWkUsed - totWkPos) / totWkPos) * 100 : 0
  const weekDaysCount = Math.max(1, ...wkMeasured.map((r) => r.weekSpanDays))

  const allOverRows = measured.filter((r) => (r.excessBags ?? 0) >= 0.75 * Math.max(1, r.daySpanDays || 1))
  const totalOverUsd = Math.round(allOverRows.reduce((s, r) => s + Math.max(0, r.excessUsd ?? 0), 0))
  const redFlagExcessUsd = Math.round(redFlags.reduce((s, r) => s + Math.max(0, r.excessUsd ?? 0), 0))
  const redFlagExcessBags = redFlags.reduce((s, r) => s + Math.max(0, r.excessBags ?? 0), 0)
  const reboundCount = checks.filter((r) => r.bucket === 'count_rebound').length

  const subjectBase = `Avance en Carne Asada (${targetDayNameEs}) — Seguimiento Diario | Carne Asada Daily Update (${targetDayNameEn})`
  const subject = isTest ? `[PRUEBA] ${subjectBase}` : subjectBase

  const td = 'padding:6px 8px;border-bottom:1px solid #e2e8f0;'
  const th = 'padding:7px 8px;border-bottom:1px solid '

  const renderSection = (lang: 'es' | 'en') => {
    const isEn = lang === 'en'
    const greetingNames = formatGreetingList(recipients.activeGreetingFirstNames, isEn)

    const statusBadge = (r: DailyAsadaStoreRow) => {
      const pct = r.excessPct ?? 0
      const prev = r.prevDayPct
      if (Math.abs(pct) <= 1.0) {
        return { txt: isEn ? 'Exact 0%' : 'Exacta 0%', bg: '#dcfce7', fg: '#166534' }
      }
      if (prev != null && prev >= 10.0) {
        return { txt: isEn ? 'Strong drop' : 'Gran bajada', bg: '#dcfce7', fg: '#166534' }
      }
      if (prev != null && prev <= -10.0) {
        return { txt: isEn ? 'Normalized' : 'Normalizó', bg: '#dcfce7', fg: '#166534' }
      }
      return { txt: isEn ? 'In control' : 'En control', bg: '#dcfce7', fg: '#166534' }
    }

    const inControlRowsHtml = mainInControl
      .map((r, i) => {
        const bg = i % 2 === 1 ? '#f8fafc' : '#fff'
        const st = statusBadge(r)
        const wkStr = r.weekExcessPct != null ? fmtSignedPct(r.weekExcessPct) : '—'
        const prevStr = r.prevDayPct != null ? fmtSignedPct(r.prevDayPct) : '—'
        return `<tr style="background:${bg}"><td style="${td}font-weight:700;color:#0f172a">${esc(r.store)}</td><td style="${td}color:#475569">${esc(r.supervisorFirst)}</td><td style="${td}text-align:right;color:#64748b">${wkStr}</td><td style="${td}text-align:right;color:#64748b">${prevStr}</td><td style="${td}text-align:right;font-weight:800;color:#15803d">${fmtSignedPct(r.excessPct!)}</td><td style="${td}text-align:right;color:#334155;white-space:nowrap">${r.toastBags.toFixed(1)} / ${r.usedBags!.toFixed(1)}<br/><span style="font-size:10.5px;font-weight:700;color:#15803d">(${fmtSignedBags(r.excessBags!)} ${isEn ? 'bags' : 'bolsas'})</span></td><td style="${td}text-align:right;font-weight:700;color:#15803d">${fmtSignedMoney(r.excessUsd!)}</td><td style="${td}"><span style="display:inline-block;background:${st.bg};color:${st.fg};font-size:10.5px;font-weight:700;padding:2px 7px;border-radius:99px">${esc(st.txt)}</span></td></tr>`
      })
      .join('')

    const steadyHtml =
      steadyInControl.length > 0
        ? `<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:7px;padding:8px 11px;font-size:12px;line-height:1.45;color:#334155;margin-bottom:16px"><strong>${isEn ? 'Also steady in control:' : 'También firmes en control:'}</strong> ${steadyInControl
            .map(
              (r) =>
                `<strong>${esc(r.store)}</strong> (${fmtSignedPct(r.excessPct!)}: ${r.toastBags.toFixed(1)} vs. ${r.usedBags!.toFixed(1)} ${isEn ? 'bags' : 'bolsas'}, ${fmtSignedBags(r.excessBags!)})`
            )
            .join(' &middot; ')}.</div>`
        : '<div style="margin-bottom:16px"></div>'

    const redRowsHtml = redFlags
      .map((r, i) => {
        const bg = i % 2 === 1 ? '#fff7f7' : '#fff'
        const prevStr = r.prevDayPct != null ? fmtSignedPct(r.prevDayPct) : '—'
        const wkNote =
          weekDaysCount >= 2 && r.weekExcessPct != null && r.weekExcessBags != null
            ? isEn
              ? ` (${weekDaysCount}-day total: ${fmtSignedPct(r.weekExcessPct)} / ${fmtSignedBags(r.weekExcessBags)} bags)`
              : ` (acumulado ${weekDaysCount} días: ${fmtSignedPct(r.weekExcessPct)} / ${fmtSignedBags(r.weekExcessBags)} bolsas)`
            : ''
        const countDetail =
          r.openingBags != null && r.closingBags != null
            ? isEn
              ? ` [count: ${r.openingBags} + ${r.arrivedBags} - ${r.closingBags}]`
              : ` [conteo: ${r.openingBags} + ${r.arrivedBags} - ${r.closingBags}]`
            : ''
        const note = isEn
          ? `Used ${r.usedBags!.toFixed(1)} vs. ${r.toastBags.toFixed(1)} bags sold${countDetail}${wkNote}. Verify closing count and enforce level official scoops on both AM and PM shifts today.`
          : `Usó ${r.usedBags!.toFixed(1)} contra ${r.toastBags.toFixed(1)} bolsas vendidas${countDetail}${wkNote}. Verificar conteo de cierre y apretar cuchara oficial al ras en ambos turnos AM y PM hoy.`
        return `<tr style="background:${bg}"><td style="${td}font-weight:700;color:#0f172a;white-space:nowrap">${esc(r.store)}<br/><span style="font-size:10.5px;font-weight:400;color:#64748b">${esc(r.supervisorFirst)}</span></td><td style="${td}text-align:right;color:#64748b;white-space:nowrap">${prevStr}</td><td style="${td}text-align:right;font-weight:800;color:#b91c1c;white-space:nowrap">${fmtSignedPct(r.excessPct!)}<br/><span style="font-size:10.5px;font-weight:600">(${fmtSignedBags(r.excessBags!)} ${isEn ? 'bags' : 'bolsas'})</span></td><td style="${td}text-align:right;font-weight:800;color:#b91c1c;white-space:nowrap">${fmtSignedMoney(r.excessUsd!)}</td><td style="${td}font-size:11.5px;color:#334155;line-height:1.4">${note}</td></tr>`
      })
      .join('')

    const checkRowsHtml = checks
      .map((r, i) => {
        const bg = i % 2 === 1 ? '#f8fafc' : '#fff'
        const isRebound = r.bucket === 'count_rebound'
        const valColor = isRebound ? '#b45309' : '#0369a1'
        const wkStr =
          weekDaysCount >= 2 && r.weekExcessPct != null && r.weekExcessBags != null
            ? isEn
              ? `${weekDaysCount}-day total is <strong>${fmtSignedPct(r.weekExcessPct)} (${fmtSignedBags(r.weekExcessBags)} bags)</strong>`
              : `el acumulado de ${weekDaysCount} días va en <strong>${fmtSignedPct(r.weekExcessPct)} (${fmtSignedBags(r.weekExcessBags)} bolsas)</strong>`
            : ''
        const note = isRebound
          ? isEn
            ? `<strong>Likely closing-count rebound:</strong> ${periodSubjectVerbEn} ${r.toastBags.toFixed(1)} sold vs. ${r.usedBags!.toFixed(1)} bags used (${fmtSignedMoney(r.excessUsd!)}), yet ${wkStr || `previous day was ${fmtSignedPct(r.prevDayPct ?? 0)}`}. Verify physical closing count accuracy.`
            : `<strong>Probable rebote de conteo físico anterior:</strong> ${periodSubjectVerbEs} ${r.toastBags.toFixed(1)} vendidas vs. ${r.usedBags!.toFixed(1)} bolsas usadas (${fmtSignedMoney(r.excessUsd!)}), pero ${wkStr || `el día previo cerró en ${fmtSignedPct(r.prevDayPct ?? 0)}`}. Cuidar la exactitud del conteo al cierre.`
          : isEn
            ? `${r.toastBags.toFixed(1)} sold vs. ${r.usedBags!.toFixed(1)} bags used${wkStr ? ` (${wkStr})` : ''}. Verify closing count accuracy and confirm kitchen staff serve a <strong>full level official scoop</strong> so customers are never shortchanged.`
            : `${r.toastBags.toFixed(1)} vendidas vs. ${r.usedBags!.toFixed(1)} bolsas usadas${wkStr ? ` (${wkStr})` : ''}. Confirmar exactitud del conteo físico y verificar en cocina que sirvan siempre la <strong>cuchara oficial completa al ras</strong> para no quedar cortos con el cliente.`
        return `<tr style="background:${bg}"><td style="${td}font-weight:700;color:#0f172a;white-space:nowrap">${esc(r.store)}<br/><span style="font-size:10.5px;font-weight:400;color:#64748b">${esc(r.supervisorFirst)}</span></td><td style="${td}text-align:right;font-weight:800;color:${valColor};white-space:nowrap">${fmtSignedPct(r.excessPct!)}<br/><span style="font-size:10.5px;font-weight:600">(${fmtSignedBags(r.excessBags!)} ${isEn ? 'bags' : 'bolsas'})</span></td><td style="${td}font-size:11.5px;color:#334155;line-height:1.4">${note}</td></tr>`
      })
      .join('')

    const uncountedHtml =
      uncounted.length > 0
        ? `<div style="background:#fff7ed;border:1px solid #fed7aa;border-left:4px solid #ea580c;border-radius:7px;padding:9px 12px;font-size:12px;color:#9a3412;margin-bottom:14px"><strong>${isEn ? 'Pending closing count at 9:30 AM cutoff:' : 'Sin conteo válido al corte de 9:30 AM:'}</strong> ${uncounted.map((u) => esc(u.store)).join(', ')}. ${isEn ? 'Please verify closing count immediately.' : 'Favor de confirmar el conteo de cierre de inmediato.'}</div>`
        : ''

    const cleanMissingMods = (params.missingModifierStores || []).filter((m) => m.ordersCount > 0)
    const totMissingOrders = cleanMissingMods.reduce((s, m) => s + m.ordersCount, 0)
    const missingModHtml =
      cleanMissingMods.length > 0
        ? `<div style="background:#f8fafc;border:1px solid #cbd5e1;border-left:4px solid #64748b;border-radius:7px;padding:8px 12px;font-size:11.8px;line-height:1.45;color:#334155;margin-bottom:14px"><strong>${
            isEn
              ? `Cashier orders without meat selection (${totMissingOrders} ${totMissingOrders === 1 ? 'order' : 'orders'} temporarily deducted from Carne Asada):`
              : `Órdenes en caja sin elegir tipo de carne (${totMissingOrders} ${totMissingOrders === 1 ? 'orden descontada' : 'órdenes descontadas'} temporalmente de Carne Asada):`
          }</strong> ${cleanMissingMods
            .map((m) => {
              const sh = m.shifts.length > 0 ? `, ${isEn ? `${m.shifts.join('/')} shift` : `turno ${m.shifts.join('/')}`}` : ''
              return `<strong>${esc(m.store)}</strong> (${m.ordersCount}${esc(sh)})`
            })
            .join(' &middot; ')}. ${
            isEn
              ? 'Please remind cashiers to always select the exact meat ordered.'
              : 'Recordar a cajeras seleccionar siempre qué carne pidió el cliente.'
          }</div>`
        : ''

    const redFlagStoresList = redFlags.map((r) => r.store).join(', ')
    const handoverRefEs = isMultiDayBlock ? `el ${formatShortUsDate(targetDate)}` : 'ayer'
    const handoverRefEn = isMultiDayBlock ? `on ${formatShortUsDate(targetDate)}` : 'yesterday'
    const handoverStatusEs =
      handoverCountTargetDate === 0
        ? `${handoverRefEs} hubo 0 registros`
        : `${handoverRefEs} se registraron ${handoverCountTargetDate} cortes`
    const handoverStatusEn =
      handoverCountTargetDate === 0
        ? `still 0 logged ${handoverRefEn}`
        : `${handoverCountTargetDate} logged ${handoverRefEn}`

    return `
      <p style="margin:0 0 10px 0;font-size:13.5px;line-height:1.55;color:#1e293b">
        ${isEn ? `Good morning, <strong>${esc(greetingNames)}</strong>:` : `Buen día, <strong>${esc(greetingNames)}</strong>:`}
      </p>
      <p style="margin:0 0 14px 0;font-size:13.5px;line-height:1.55;color:#1e293b">
        ${
          isEn
            ? `Here is the daily <strong>Carne Asada (in bags)</strong> report for <strong>${targetDayNameEn}</strong> (${measured.length} of ${rows.length} stores measured). <strong>${inControlAll.length} of ${rows.length} stores closed in control</strong> and the chain net closed at <strong>${fmtSignedPct(dayNetPct)}</strong> (${totDayPos.toFixed(1)} sold vs. ${totDayUsed.toFixed(1)} bags used).${
                weekDaysCount >= 2
                  ? ` Across the current week (<strong>${formatShortUsDate(weekStartDate)}–${formatShortUsDate(targetDate)}</strong>, ${weekDaysCount} days), the chain stands at <strong>${fmtSignedPct(weekNetPct)}</strong> (${totWkPos.toFixed(1)} vs. ${totWkUsed.toFixed(1)} bags).`
                  : ''
              }`
            : `Les comparto el reporte diario de <strong>Carne Asada (en bolsas)</strong> de <strong>${targetDayNameEs}</strong> (${measured.length} de ${rows.length} tiendas cerradas). <strong>${inControlAll.length} de ${rows.length} tiendas cerraron en control</strong> y la cadena neta quedó en <strong>${fmtSignedPct(dayNetPct)}</strong> (${totDayPos.toFixed(1)} vendidas vs. ${totDayUsed.toFixed(1)} bolsas usadas).${
                weekDaysCount >= 2
                  ? ` En el acumulado de esta semana (<strong>${formatShortUsDate(weekStartDate)}–${formatShortUsDate(targetDate)}</strong>, ${weekDaysCount} días), la cadena va en <strong>${fmtSignedPct(weekNetPct)}</strong> (${totWkPos.toFixed(1)} vs. ${totWkUsed.toFixed(1)} bolsas).`
                  : ''
              }`
        }
      </p>

      <!-- 3 KPI CARDS -->
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-bottom:16px">
        <tr>
          <td width="33%" style="padding-right:5px;vertical-align:top">
            <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-left:4px solid #16a34a;border-radius:8px;padding:10px 11px">
              <div style="font-size:10.5px;font-weight:700;text-transform:uppercase;color:#166534">${isEn ? `In Control (${periodShortCapEn})` : `En Control (${periodShortCapEs})`}</div>
              <div style="font-size:19px;font-weight:800;color:#15803d;margin-top:2px">${inControlAll.length} ${isEn ? 'of' : 'de'} ${rows.length}</div>
              <div style="font-size:11px;color:#166534;margin-top:2px">${redFlags.length} ${isEn ? 'red flags' : 'focos rojos'} &middot; ${checks.length} ${isEn ? 'count/quality check' : 'revisión conteo/calidad'}</div>
            </div>
          </td>
          <td width="33%" style="padding:0 3px;vertical-align:top">
            <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-left:4px solid #16a34a;border-radius:8px;padding:10px 11px">
              <div style="font-size:10.5px;font-weight:700;text-transform:uppercase;color:#166534">${
                weekDaysCount >= 2
                  ? isEn
                    ? `Week-to-Date (${weekDaysCount}d Bags)`
                    : `Acumulado Sem. (${weekDaysCount}d)`
                  : isEn
                    ? 'Chain Net (Bags)'
                    : 'Cadena Neta (Bolsas)'
              }</div>
              <div style="font-size:19px;font-weight:800;color:#15803d;margin-top:2px">${fmtSignedPct(weekDaysCount >= 2 ? weekNetPct : dayNetPct)}</div>
              <div style="font-size:11px;color:#166534;margin-top:2px">${
                weekDaysCount >= 2
                  ? `${isEn ? `${periodShortCapEn}:` : `${periodShortCapEs}:`} ${fmtSignedPct(dayNetPct)} (${totDayPos.toFixed(1)} vs ${totDayUsed.toFixed(1)})`
                  : `${totDayPos.toFixed(1)} vs ${totDayUsed.toFixed(1)} ${isEn ? 'bags' : 'bolsas'}`
              }</div>
            </div>
          </td>
          <td width="33%" style="padding-left:5px;vertical-align:top">
            <div style="background:#fef2f2;border:1px solid #fecaca;border-left:4px solid #dc2626;border-radius:8px;padding:10px 11px">
              <div style="font-size:10.5px;font-weight:700;text-transform:uppercase;color:#991b1b">${isEn ? 'Red-Flag Overages' : 'Exceso Focos Rojos'}</div>
              <div style="font-size:19px;font-weight:800;color:#b91c1c;margin-top:2px">+$${redFlagExcessUsd.toLocaleString('en-US')}</div>
              <div style="font-size:11px;color:#991b1b;margin-top:2px">+${redFlagExcessBags.toFixed(1)} ${isEn ? 'bags' : 'bolsas'}${
                reboundCount > 0
                  ? isEn
                    ? ` (+$${totalOverUsd.toLocaleString('en-US')} incl. rebound)`
                    : ` (+$${totalOverUsd.toLocaleString('en-US')} incl. rebote)`
                  : ''
              }</div>
            </div>
          </td>
        </tr>
      </table>

      ${uncountedHtml}
      ${missingModHtml}

      <!-- 1. IN CONTROL -->
      <div style="font-size:14px;font-weight:800;color:#166534;border-bottom:2px solid #bbf7d0;padding-bottom:4px;margin:0 0 8px 0">
        ${isEn ? `1. Stores in Control & Improvements ${periodTitleEn} (Carne Asada — Bags)` : `1. Tiendas en Control y Mejoras ${periodTitleEs} (Carne Asada — Bolsas)`}
      </div>
      ${
        mainInControl.length > 0
          ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;border:1px solid #e2e8f0;font-size:11.8px;margin-bottom:9px">
              <thead>
                <tr style="background:#f0fdf4;color:#166534">
                  <th style="${th}#bbf7d0;text-align:left">${isEn ? 'Store' : 'Sucursal'}</th>
                  <th style="${th}#bbf7d0;text-align:left">Sup.</th>
                  <th style="${th}#bbf7d0;text-align:right">${isEn ? `Wk (${weekDaysCount}d)` : `Sem (${weekDaysCount}d)`}</th>
                  <th style="${th}#bbf7d0;text-align:right">${isEn ? prevShortEn : prevShortEs}</th>
                  <th style="${th}#bbf7d0;text-align:right">${isEn ? targetShortEn : targetShortEs}</th>
                  <th style="${th}#bbf7d0;text-align:right">${isEn ? 'Bags<br/>(Sold / Used)' : 'Bolsas<br/>(Caja / Usó)'}</th>
                  <th style="${th}#bbf7d0;text-align:right">${isEn ? 'Impact' : 'Impacto'}</th>
                  <th style="${th}#bbf7d0;text-align:left">${isEn ? 'Status' : 'Estado'}</th>
                </tr>
              </thead>
              <tbody>${inControlRowsHtml}</tbody>
            </table>${steadyHtml}`
          : `<p style="margin:0 0 14px 0;font-size:12.5px;color:#475569">${isEn ? `No stores closed inside the target range ${periodEmptyEn}.` : `Ninguna tienda cerró dentro del rango de control ${periodEmptyEs}.`}</p>`
      }

      <!-- 2. RED FLAGS -->
      <div style="font-size:14px;font-weight:800;color:#991b1b;border-bottom:2px solid #fecaca;padding-bottom:4px;margin:0 0 8px 0">
        ${
          redFlags.length > 0
            ? isEn
              ? `2. Red Flags ${periodTitleEn} in Carne Asada (${redFlags.length} ${redFlags.length === 1 ? 'Store' : 'Stores'} — Action Today)`
              : `2. Focos Rojos ${periodTitleEs} en Carne Asada (${redFlags.length} ${redFlags.length === 1 ? 'Tienda' : 'Tiendas'} — Atención Hoy)`
            : isEn
              ? `2. Red Flags ${periodTitleEn} in Carne Asada — Zero Red Flags!`
              : `2. Focos Rojos ${periodTitleEs} en Carne Asada — ¡Cero Focos Rojos!`
        }
      </div>
      ${
        redFlags.length > 0
          ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;border:1px solid #e2e8f0;font-size:11.8px;margin-bottom:16px">
              <thead>
                <tr style="background:#fef2f2;color:#991b1b">
                  <th style="${th}#fecaca;text-align:left">${isEn ? 'Store' : 'Sucursal'}</th>
                  <th style="${th}#fecaca;text-align:right">${isEn ? prevShortEn : prevShortEs}</th>
                  <th style="${th}#fecaca;text-align:right">${isEn ? targetShortEn : targetShortEs}</th>
                  <th style="${th}#fecaca;text-align:right">${isEn ? 'Impact' : 'Impacto'}</th>
                  <th style="${th}#fecaca;text-align:left">${isEn ? 'Operational Read & Next Step' : 'Lectura y Seguimiento Hoy'}</th>
                </tr>
              </thead>
              <tbody>${redRowsHtml}</tbody>
            </table>`
          : `<div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:7px;padding:10px 12px;font-size:12.5px;color:#166534;margin-bottom:16px"><strong>${isEn ? 'Great job:' : 'Excelente resultado:'}</strong> ${isEn ? `No stores had genuine kitchen overages in Carne Asada ${periodEmptyEn}.` : `Ninguna sucursal presentó exceso real de cocina en Carne Asada ${periodEmptyEs}.`}</div>`
      }

      <!-- 3. COUNT & QUALITY CHECK -->
      ${
        checks.length > 0
          ? `<div style="font-size:14px;font-weight:800;color:#0369a1;border-bottom:2px solid #bae6fd;padding-bottom:4px;margin:0 0 8px 0">
              ${isEn ? `3. Count Accuracy & Customer Portion Check (${checks.length} ${checks.length === 1 ? 'Store' : 'Stores'})` : `3. Revisión de Conteo y Calidad al Cliente (${checks.length} ${checks.length === 1 ? 'Tienda' : 'Tiendas'})`}
            </div>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;border:1px solid #e2e8f0;font-size:11.8px;margin-bottom:16px">
              <thead>
                <tr style="background:#f0f9ff;color:#0369a1">
                  <th style="${th}#bae6fd;text-align:left">${isEn ? 'Store' : 'Sucursal'}</th>
                  <th style="${th}#bae6fd;text-align:right">${isEn ? targetShortEn : targetShortEs}</th>
                  <th style="${th}#bae6fd;text-align:left">${isEn ? 'What to Verify Today' : 'Qué Verificar Hoy'}</th>
                </tr>
              </thead>
              <tbody>${checkRowsHtml}</tbody>
            </table>`
          : ''
      }

      <!-- 4. FOCUS FOR TODAY -->
      <div style="background:#fef2f2;border:1px solid #fca5a5;border-left:5px solid #dc2626;border-radius:9px;padding:12px 15px;margin-bottom:14px">
        <div style="font-size:13.5px;font-weight:800;color:#991b1b;margin:0 0 6px 0">
          ${isEn ? `Focus for Today, ${todayNameEn} (Keep Consistency AM & PM)` : `Enfoque para Hoy ${todayNameEs} (Sostener Consistencia AM y PM)`}
        </div>
        <ul style="margin:0;padding-left:18px;font-size:12.3px;line-height:1.55;color:#1e293b">
          <li style="margin-bottom:4px">${
            isEn
              ? '<strong>Hold the line on BOTH shifts (AM and PM):</strong> Keep the exact same level official scoop from open to close — never heaped, never under-filled.'
              : '<strong>Sostener el ritmo en AMBOS turnos (AM y PM):</strong> Mantener exactamente la cuchara oficial al ras desde la apertura hasta el cierre — ni copeteada ni incompleta.'
          }</li>
          ${
            redFlagStoresList
              ? `<li style="margin-bottom:4px">${
                  isEn
                    ? `<strong>Priority floor follow-up today:</strong> Confirm count &amp; kitchen compliance at <strong>${esc(redFlagStoresList)}</strong>.`
                    : `<strong>Seguimiento puntual hoy:</strong> Confirmar conteo y disciplina en cocina en <strong>${esc(redFlagStoresList)}</strong>.`
                }</li>`
              : ''
          }
          <li style="margin-bottom:5px">${
            isEn
              ? `<strong>5:00 PM shift-change count (${handoverStatusEn}):</strong> Activate the 5:00 PM count at stores showing overages so we know clearly whether AM or PM needs correction.`
              : `<strong>Corte de cambio de turno 5:00 PM (${handoverStatusEs}):</strong> Activarlo en las tiendas que sigan con exceso para saber con precisión si la corrección corresponde al turno AM o al turno PM.`
          }</li>
          <li style="margin-bottom:0">${
            isEn
              ? '<strong>Next phase (remaining meats):</strong> Remember we are starting our focus with <strong>Carne Asada</strong> step by step; <strong>as soon as we have Carne Asada under steady control, we will begin reviewing all other meats with the same level of detail</strong> (Cabeza, Pastor, Pollo, Lengua, Carnitas, Buche, and Chorizo).'
              : '<strong>Siguiente paso (demás carnes):</strong> Recuerden que estamos iniciando el enfoque de lleno con la <strong>Carne Asada</strong> paso a paso; <strong>en cuanto tomemos el control firme de la Carne Asada, empezaremos a revisar con el mismo detalle todas las demás carnes</strong> (Cabeza, Pastor, Pollo, Lengua, Carnitas, Buche y Chorizo).'
          }</li>
        </ul>
        <div style="margin-top:10px">
          <a href="${esc(videosUrl)}" target="_blank" style="display:inline-block;background:#dc2626;color:#fff;text-decoration:none;font-size:12px;font-weight:700;padding:8px 14px;border-radius:7px">
            ${isEn ? '4 Official Portion Training Videos' : 'Ver los 4 Videos Oficiales de Porcionado'}
          </a>
        </div>
      </div>`
  }

  const testBannerHtml = isTest
    ? `<div data-test-banner="1" style="background:#fffbeb;border:1px solid #f59e0b;border-left:4px solid #d97706;border-radius:8px;padding:10px 12px;margin-bottom:14px;font-size:12px;color:#78350f;line-height:1.45"><strong>CORREO DE PRUEBA DEL CRON DIARIO 9:30 AM (SOLO ENVIADO A PRUEBA)</strong><br/><strong>Para (To):</strong> ${esc(recipients.to.join(', '))}<br/><strong>Copia (CC):</strong> ${esc(recipients.cc.join(', '))}<br/><strong>Copia Oculta (BCC):</strong> ${esc(recipients.bcc.join(', '))}</div>`
    : ''

  const html = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1.0" />
  <title>${esc(subject)}</title>
</head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0f172a">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f1f5f9;padding:16px 8px">
    <tr>
      <td align="center">
        <table role="presentation" width="680" cellspacing="0" cellpadding="0" style="max-width:680px;width:100%;background:#fff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden">
          <tr><td style="height:5px;background:#dc2626;font-size:0;line-height:0">&nbsp;</td></tr>
          <tr>
            <td style="padding:18px 22px 14px 22px;border-bottom:1px solid #e2e8f0;background:#fff">
              <div style="font-size:18px;font-weight:800;color:#0f172a;line-height:1.2">Avance Diario de Carne Asada — ${targetDayNameEs}</div>
              <div style="font-size:13px;font-weight:700;color:#dc2626;margin-top:2px">Carne Asada Daily Progress Update — ${targetDayNameEn}</div>
              <div style="font-size:12px;color:#64748b;margin-top:2px">Tacos Gavilan &middot; ${measured.length} de ${rows.length} tiendas cerradas &middot; Cantidades en <strong>bolsas / bags</strong></div>
              <div style="margin-top:10px;padding:6px 10px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;font-size:12px;color:#334155">
                <strong>Español</strong> abajo &nbsp;&middot;&nbsp; <a href="#english-version" style="color:#dc2626;font-weight:700;text-decoration:none">English version below (for Estefani) &darr;</a>
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:20px 22px">
              ${testBannerHtml}

              <div style="display:inline-block;background:#fee2e2;color:#991b1b;font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:0.5px;padding:3px 9px;border-radius:99px;margin-bottom:10px">Versión en Español</div>
              ${renderSection('es')}

              <div id="english-version" style="margin:22px 0 16px 0;border-top:2px solid #cbd5e1;padding-top:16px">
                <a name="english-version"></a>
                <div style="display:inline-block;background:#dbeafe;color:#1e40af;font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:0.5px;padding:3px 9px;border-radius:99px;margin-bottom:10px">English Version</div>
                ${renderSection('en')}
              </div>

              <p style="margin:14px 0 10px 0;font-size:13.5px;line-height:1.5;color:#0f172a">Saludos / Best regards,</p>
              <div dir="ltr" style="font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.45;color:#222222">
                <b>Carlos Velazquez</b>
                <div>IT &amp; Systems Manager</div>
                <div>Tacos Gavilan</div>
                <div><a href="tel:+14243195019" style="color:#222222;text-decoration:none">(424) 319-5019</a></div>
                <div><a href="mailto:carlos@tacosgavilan.com" target="_blank" style="color:#1155cc">carlos@tacosgavilan.com</a></div>
                <div style="margin-top:6px"><img width="200" height="56" alt="Tacos Gavilan" src="${OFFICIAL_LOGO_BANNER_URL}" style="display:block;border:0" /></div>
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:11px 22px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:11px;color:#64748b;text-align:center">
              Tacos Gavilan &middot; Control de Porciones (Carne Asada) &middot; ${targetUsDate}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

  const activeMissingMods = (params.missingModifierStores || []).filter((m) => m.ordersCount > 0)
  const totalMissingOrders = activeMissingMods.reduce((s, m) => s + m.ordersCount, 0)
  const missingModTextLines =
    activeMissingMods.length > 0
      ? [
          `ÓRDENES EN CAJA SIN ELEGIR TIPO DE CARNE (${totalMissingOrders}): ${activeMissingMods
            .map((m) => `${m.store} (${m.ordersCount}${m.shifts.length ? `, turno ${m.shifts.join('/')}` : ''})`)
            .join(', ')}.`,
          '',
        ]
      : []

  const text = [
    `=== CARNE ASADA (${targetDayNameEs.toUpperCase()}) — EN BOLSAS ===`,
    `En control: ${inControlAll.length}/${rows.length} | Cadena ${periodPlainEs}: ${fmtSignedPct(dayNetPct)} (${totDayPos.toFixed(1)} vs ${totDayUsed.toFixed(1)} bolsas) | Acumulado semana (${weekDaysCount}d): ${fmtSignedPct(weekNetPct)}`,
    '',
    ...missingModTextLines,
    '1. EN CONTROL:',
    ...inControlAll.map(
      (r) =>
        ` - ${r.store} (${r.supervisorFirst}): ${fmtSignedPct(r.excessPct!)} (${r.toastBags.toFixed(1)} / ${r.usedBags!.toFixed(1)} bolsas, ${fmtSignedMoney(r.excessUsd!)})`
    ),
    '',
    `2. FOCOS ROJOS (${redFlags.length}):`,
    ...redFlags.map(
      (r) =>
        ` - ${r.store} (${r.supervisorFirst}): ${fmtSignedPct(r.excessPct!)} (${fmtSignedBags(r.excessBags!)} bolsas, ${fmtSignedMoney(r.excessUsd!)})`
    ),
    '',
    `3. REVISIÓN CONTEO / CALIDAD (${checks.length}):`,
    ...checks.map(
      (r) =>
        ` - ${r.store} (${r.supervisorFirst}): ${fmtSignedPct(r.excessPct!)} (${fmtSignedBags(r.excessBags!)} bolsas)`
    ),
    '',
    `4 Videos Oficiales de Porcionado: ${videosUrl}`,
    '',
    'Saludos / Best regards,',
    'Carlos Velazquez | IT & Systems Manager | Tacos Gavilan | (424) 319-5019 | carlos@tacosgavilan.com',
  ].join('\n')

  const { htmlBytes } = assertDailyAsadaEmailGuards({
    subject,
    html,
    text,
    recipients: isTest ? [FOOD_COST_CARLOS_EMAIL] : [...recipients.to, ...recipients.cc, ...recipients.bcc],
    isTest,
  })

  return {
    subject,
    html,
    text,
    htmlBytes,
    stats: {
      measuredCount: measured.length,
      inControlCount: inControlAll.length,
      redFlagCount: redFlags.length,
      checkCount: checks.length,
      uncountedCount: uncounted.length,
      dayNetPct: Number(dayNetPct.toFixed(1)),
      weekNetPct: Number(weekNetPct.toFixed(1)),
      redFlagExcessUsd,
      totalOverUsd,
      missingModifierStoresCount: activeMissingMods.length,
      missingModifierOrdersCount: totalMissingOrders,
    },
  }
}

export async function dispatchDailyAsadaSupervisorsDigest(params: {
  auditStartDate?: string
  targetDate: string
  prevDayDate: string
  prevStartDate?: string
  weekStartDate: string
  todayDateLA?: string
  dayMeter: AsadaMeterResult
  prevDayMeter: AsadaMeterResult
  weekMeter: AsadaMeterResult
  handoverCountTargetDate: number
  missingModifierStores?: MissingMeatModifierSummaryItem[]
  dryRun?: boolean
  testTo?: string | null
}): Promise<{
  sent: boolean
  dryRun: boolean
  isTest: boolean
  subject: string
  to: string[]
  cc: string[]
  bcc: string[]
  htmlBytes: number
  stats: ReturnType<typeof buildDailyAsadaSupervisorsEmail>['stats']
  mailRes: SystemMailResult | null
}> {
  const todayDateLA =
    params.todayDateLA && isValidIsoDate(params.todayDateLA) ? params.todayDateLA : getBusinessDateLA()
  const recipients = await resolveDailyAsadaRecipients(todayDateLA)
  const rows = buildDailyAsadaRows({
    dayMeter: params.dayMeter,
    prevDayMeter: params.prevDayMeter,
    weekMeter: params.weekMeter,
  })

  const isTest = Boolean(params.testTo)
  const built = buildDailyAsadaSupervisorsEmail({
    auditStartDate: params.auditStartDate,
    targetDate: params.targetDate,
    prevDayDate: params.prevDayDate,
    prevStartDate: params.prevStartDate,
    weekStartDate: params.weekStartDate,
    todayDateLA,
    rows,
    handoverCountTargetDate: params.handoverCountTargetDate,
    missingModifierStores: params.missingModifierStores,
    recipients,
    isTest,
  })

  const finalTo = isTest ? [params.testTo!] : recipients.to
  const finalCc = isTest ? [] : recipients.cc
  const finalBcc = isTest ? [] : recipients.bcc

  if (params.dryRun) {
    return {
      sent: false,
      dryRun: true,
      isTest,
      subject: built.subject,
      to: finalTo,
      cc: finalCc,
      bcc: finalBcc,
      htmlBytes: built.htmlBytes,
      stats: built.stats,
      mailRes: null,
    }
  }

  if (!params.dryRun && !isTest && built.stats.measuredCount === 0) {
    const effectiveAuditStart = params.auditStartDate || params.targetDate
    throw new Error(
      `[DailyAsadaEmail] Envío bloqueado por seguridad: 0 de ${rows.length} tiendas tienen conteo medido para ${effectiveAuditStart}..${params.targetDate}.`
    )
  }

  const mailRes = await sendSystemEmail({
    fromName: 'Tacos Gavilan · Control de Porciones',
    to: finalTo,
    cc: finalCc.length > 0 ? finalCc : undefined,
    bcc: finalBcc.length > 0 ? finalBcc : undefined,
    replyTo: FOOD_COST_CARLOS_EMAIL,
    subject: built.subject,
    html: built.html,
    text: built.text,
  })

  return {
    sent: true,
    dryRun: false,
    isTest,
    subject: built.subject,
    to: finalTo,
    cc: finalCc,
    bcc: finalBcc,
    htmlBytes: built.htmlBytes,
    stats: built.stats,
    mailRes,
  }
}

/**
 * Envía una alerta técnica breve únicamente a Carlos cuando el cron automático bloquea un envío
 * porque 0 de N sucursales tuvieron conteo físico medido (jamás envía ceros a supervisores).
 */
export async function sendDailyAsadaZeroMeasuredAdminAlert(params: {
  auditStartDate: string
  targetDate: string
  totalStores: number
  reasonDetail?: string
}): Promise<SystemMailResult> {
  const rangeLabel =
    params.auditStartDate < params.targetDate
      ? `${formatUsDate(params.auditStartDate)} – ${formatUsDate(params.targetDate)}`
      : formatUsDate(params.targetDate)
  const subject = `[ALERTA] Reporte diario de Carne Asada bloqueado (${rangeLabel}) — 0 de ${params.totalStores} tiendas medidas`
  const detailLine = params.reasonDetail ? `<p style="margin:8px 0 0 0;font-size:13px;color:#475569">${esc(params.reasonDetail)}</p>` : ''
  const html = `<!DOCTYPE html><html lang="es"><body style="margin:0;padding:18px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0f172a">
    <div style="max-width:600px;margin:0 auto;background:#fff;border:1px solid #fecaca;border-left:5px solid #dc2626;border-radius:10px;padding:18px 20px">
      <div style="font-size:16px;font-weight:800;color:#991b1b;margin-bottom:8px">Envío automático bloqueado por seguridad</div>
      <p style="margin:0;font-size:13.5px;line-height:1.5;color:#1e293b">
        El reporte diario de <strong>Carne Asada</strong> para <strong>${esc(rangeLabel)}</strong> detectó
        <strong>0 de ${params.totalStores} sucursales medidas</strong>. Por seguridad,
        <strong>NO se envió ningún correo en ceros a los supervisores</strong> ni se marcó la fecha como enviada.
      </p>
      ${detailLine}
      <p style="margin:12px 0 0 0;font-size:12.5px;color:#64748b">
        Revisa los conteos físicos de cierre y el rango de puente festivo antes de reintentar.<br/>
        Tacos Gavilan &middot; Alerta interna solo para Carlos Velazquez
      </p>
    </div>
  </body></html>`
  const text = [
    `ALERTA: Reporte diario de Carne Asada bloqueado (${rangeLabel}).`,
    `0 de ${params.totalStores} sucursales medidas. NO se envió ningún correo en ceros a los supervisores ni se marcó la fecha como enviada.`,
    params.reasonDetail || '',
  ]
    .filter(Boolean)
    .join('\n')

  return sendSystemEmail({
    fromName: 'Tacos Gavilan · Alerta Control de Porciones',
    to: [FOOD_COST_CARLOS_EMAIL],
    replyTo: FOOD_COST_CARLOS_EMAIL,
    subject,
    html,
    text,
  })
}
