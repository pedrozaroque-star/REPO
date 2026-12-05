/**
 * @module lib/planner-employee-health
 * @description Motor centralizado de diagnóstico de cumplimiento y entregabilidad por empleado para `/planificador`
 * en **Tacos Gavilan**. Detecta en tiempo real (sin golpes pesados a Toast/SimplifyHR en carga normal) a cualquier
 * miembro del equipo que no esté recibiendo correos del sistema o que tenga discrepancias de puesto o salario
 * entre Toast POS y SimplifyHR.
 *
 * @businessRules
 * 1. Entregabilidad de Correo Electrónico (`category: 'email'`, `severity: 'critical'`, `emailBlocked: true`):
 *    - Valida ausencia de correo, sintaxis inválida, dominios ficticios (`@example.com`), errores de escritura
 *      (`@gamail.com`, `@gnail.com`, etc. con sugerencia), reglas estrictas de proveedor (Gmail `_`/`-`, longitud),
 *      direcciones `@tacosgavilan.com` de solo inicio de sesión sin buzón real en Google Workspace (ej. `isidro@`, `hugo@`),
 *      cuentas rebotadas inexistentes (`550 NoSuchUser`, `KNOWN_BOUNCED_EXTERNAL_EMAILS` + `smtpCache`) y
 *      buzones llenos (`452 4.2.2 OverQuota`, `smtpCache` reciente <= 21 días).
 * 2. Puesto / Rol vs SimplifyHR (`category: 'job'`):
 *    - Detecta empleados reales sin puesto operativo asignado en Toast POS (`JOB_MISSING_TOAST`).
 *    - En SimplifyHR/Cingular HR, el campo `job_title` frecuentemente conserva la etiqueta inicial de contratación
 *      (`Cashier`, `Cook`, `pre cook`, `Restaurant worker`, `FOH`, `BOH`, `Tacos Gavilan - ...`, `TEG - ...`) incluso
 *      cuando el empleado rota entre estaciones o asciende a `Shift Leader` / `Asst Manager` en Toast POS (10 de 15
 *      sucursales tienen 0 registros `Shift Lead` en SimplifyHR). Por ello, para garantizar cero falsos positivos,
 *      `JOB_MISMATCH_SIMPLIFY` solo dispara ante discrepancias de alta confianza y 100% accionables:
 *        a) SimplifyHR registra explícitamente un puesto de liderazgo/gerencia (`Manager`, `General Manager`,
 *           `assistant manager`, `Shift Lead`) y Toast POS NO refleja esa familia de puesto.
 *        b) Toast POS asigna `Manager` puro (lo cual oculta salario y excluye horas del presupuesto) a un empleado
 *           que en SimplifyHR figura explícitamente como no-gerente por hora (`Cashier`, `Cook`, `Shift Lead`, `assistant manager`).
 * 3. Salario por Hora vs SimplifyHR (`category: 'wage'`, `severity: 'critical'`):
 *    - Fuente primaria autoritativa: `integrations[employee_wage_audit_state].discrepanciesByStore[storeExternalId]`,
 *      calculado en vivo desde Toast POS API vs SimplifyHR API (ya que `toast_employees.wage_data` en Supabase es
 *      sobrescrito por sincronizaciones de nómina).
 *    - Excluye estrictamente cuentas bot del POS, ejecutivos corporativos y gerentes asalariados/exentos.
 * 4. Protección de Servidores (Supabase `ci_small` 2 GB RAM):
 *    - Todas las consultas usan proyección explícita de columnas escalares (cero `SELECT *`), filtros por sucursal
 *      y caché corto en memoria (30 s) por sucursal.
 *
 * @dataFlow
 *   `GET /api/planner/employee-health?storeId=<external_id>` -> `evaluateStoreEmployeeHealth`
 *   -> Supabase (`stores`, `toast_employees`, `toast_jobs`, `simplify_employee_rates`, `ronos_employee_mappings`,
 *      `users`, `integrations`) -> `StoreEmployeeHealthReport` -> `/planificador` (`EmployeeRow`, `MobilePlannerView`).
 *
 * @notes
 * - [2026-11-30] Creado para dar visibilidad continua y obligatoria (indicador parpadeante + globo informativo)
 *   a los Store Managers sobre correos no entregables y desajustes de puesto/salario contra SimplifyHR.
 * - [2026-11-30] Endurecimiento pre-release: concurrencia acotada <= 3 en consultas DB (2 oleadas), propagación
 *   estricta de errores DB sin envenenar caché, caché RAM acotada (máx 100 entradas), validación UUID + alcance
 *   por tienda para `extraEmployeeIds`, paridad `isNonRoutableDomain` (`.local`/`.example`/`.invalid`), corrección
 *   de `chosen_name` vacío en matching de apellidos compuestos, precisión exacta de 1 centavo (`Math.round`), y
 *   normalización en minúsculas de claves `smtpCache`.
 */

import { getSupabaseAdminClient } from '@/lib/supabase'
import { RONOS_STORES_MAP } from '@/lib/ronos-api'
import {
  buildVerifiedCorporateEmailSet,
  canonicalizeCorporateEmail,
  CORPORATE_DOMAIN,
  isNonRoutableDomain,
  KNOWN_BOUNCED_EXTERNAL_EMAILS,
} from '@/lib/email-recipient-guard'
import {
  validateProviderSyntax,
  type SmtpCacheEntry,
} from '@/lib/employee-email-auditor'
import {
  levenshteinDistance,
  normalizePersonName,
  type StoredWageAuditState,
  type StoredWageDiscrepancySnapshot,
} from '@/lib/employee-wage-auditor'

export type PlannerHealthIssueCategory = 'email' | 'job' | 'wage'
export type PlannerHealthIssueSeverity = 'critical' | 'warning'

export type PlannerHealthIssueCode =
  | 'EMAIL_MISSING'
  | 'EMAIL_PLACEHOLDER'
  | 'EMAIL_TYPO_DOMAIN'
  | 'EMAIL_SYNTAX'
  | 'EMAIL_PROVIDER_RULE'
  | 'EMAIL_CORPORATE_NO_MAILBOX'
  | 'EMAIL_BOUNCED_NONEXISTENT'
  | 'EMAIL_INBOX_FULL'
  | 'JOB_MISSING_TOAST'
  | 'JOB_MISMATCH_SIMPLIFY'
  | 'WAGE_MISSING_TOAST'
  | 'WAGE_MISMATCH_SIMPLIFY'

export interface PlannerHealthIssue {
  code: PlannerHealthIssueCode
  category: PlannerHealthIssueCategory
  severity: PlannerHealthIssueSeverity
  shortTagEs: string
  shortTagEn: string
  titleEs: string
  titleEn: string
  detailEs: string
  detailEn: string
  actionEs: string
  actionEn: string
  currentValue?: string | null
  expectedValue?: string | null
  suggestedEmail?: string | null
}

export interface EmployeeHealthAlert {
  employeeId: string
  toastGuid: string
  fullName: string
  email: string
  severity: PlannerHealthIssueSeverity
  emailBlocked: boolean
  hasJobIssue: boolean
  hasWageIssue: boolean
  primaryTagEs: string
  primaryTagEn: string
  issues: PlannerHealthIssue[]
}

export interface StoreEmployeeHealthReport {
  storeExternalId: string
  storeId: number | null
  storeName: string
  evaluatedCount: number
  flaggedCount: number
  emailIssueCount: number
  jobIssueCount: number
  wageIssueCount: number
  lastEmailAuditAt: string | null
  lastWageAuditAt: string | null
  alertsByEmployeeId: Record<string, EmployeeHealthAlert>
  alertsByToastGuid: Record<string, EmployeeHealthAlert>
}

export type RoleFamily =
  | 'MANAGER'
  | 'ASST_MANAGER'
  | 'SHIFT_LEADER'
  | 'CASHIER'
  | 'COOK_PREP'

const OVERQUOTA_DISPLAY_MAX_AGE_MS = 21 * 24 * 60 * 60 * 1000
const MEMORY_CACHE_TTL_MS = 30 * 1000
const MAX_REPORT_CACHE_ENTRIES = 100
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const POS_SYSTEM_EMAIL_DOMAINS = new Set(['toasttab.com', 'tryotter.com'])

const POS_BOT_EXACT_NAMES = new Set([
  'default online ordering',
  'resturant default',
  'restaurant default',
  'tds driver',
  'toast support',
  'online ordering',
  'kiosk kiosk',
  'kiosk',
  'gavilan sg',
  'doordash',
  'uber eats',
  'uber',
  'grubhub',
])

const EXCLUDED_CORPORATE_EMAILS = new Set([
  'carlos@tacosgavilan.com',
  'roque@tacosgavilan.com',
  'raquel@tacosgavilan.com',
  'roberto@tacosgavilan.com',
  'gonzalo@tacosgavilan.com',
  'erick@tacosgavilan.com',
  'alex@tacosgavilan.com',
  'eliseo@tacosgavilan.com',
  'willian@tacosgavilan.com',
  'javier@tacosgavilan.com',
  'ricardo@tacosgavilan.com',
  'estefani@tacosgavilan.com',
  'noreply@tacosgavilan.com',
  'ap@tacosgavilan.com',
  'support@tacosgavilan.com',
])

const NON_OPERATIONAL_TOAST_JOB_PATTERNS = [
  'super user',
  'willian supervisor',
  'accounting',
  'kds',
  'delivery service driver',
]

export interface HealthToastEmployeeRow {
  id: string
  toast_guid: string | null
  v2_toast_guid?: string | null
  first_name?: string | null
  last_name?: string | null
  chosen_name?: string | null
  email?: string | null
  job_references?: Array<{ guid?: string; title?: string }> | null
  wage_data?: Array<{ job_guid?: string; wage?: number; synced_from?: string }> | null
  deleted?: boolean | null
  last_updated?: string | null
}

export interface HealthToastJobRow {
  id?: string | null
  guid: string
  title: string
}

export interface HealthSimplifyRateRow {
  employee_id?: string | null
  ronos_company_id?: number | null
  full_name?: string | null
  normalized_name?: string | null
  first_last_name?: string | null
  pay_rate?: number | null
  pay_type?: string | null
  is_salaried?: boolean | null
  job_title?: string | null
  synced_at?: string | null
}

export interface HealthRonosMappingRow {
  ronos_company_id?: number | null
  ronos_full_name?: string | null
  toast_guid?: string | null
  is_confirmed?: boolean | null
}

const reportCache = new Map<string, { expiresAt: number; report: StoreEmployeeHealthReport }>()

function setReportCacheBounded(key: string, report: StoreEmployeeHealthReport): void {
  const now = Date.now()
  if (!reportCache.has(key) && reportCache.size >= MAX_REPORT_CACHE_ENTRIES) {
    for (const [k, v] of reportCache) {
      if (v.expiresAt <= now) reportCache.delete(k)
      if (reportCache.size < MAX_REPORT_CACHE_ENTRIES) break
    }
    if (reportCache.size >= MAX_REPORT_CACHE_ENTRIES) {
      const oldestKey = reportCache.keys().next().value
      if (oldestKey !== undefined) reportCache.delete(oldestKey)
    }
  }
  reportCache.set(key, { expiresAt: now + MEMORY_CACHE_TTL_MS, report })
}

export function invalidateStoreEmployeeHealthCache(storeExternalId?: string): void {
  if (!storeExternalId) {
    reportCache.clear()
    return
  }
  const prefix = `${storeExternalId}::`
  for (const key of reportCache.keys()) {
    if (key.startsWith(prefix)) reportCache.delete(key)
  }
}

function isNonOperationalToastJobTitle(rawTitle?: string | null): boolean {
  const lower = String(rawTitle || '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (!lower) return true
  return NON_OPERATIONAL_TOAST_JOB_PATTERNS.some((p) => lower.includes(p))
}

/**
 * Clasifica el título de puesto de SimplifyHR en una familia operativa comparable.
 * Devuelve `null` para etiquetas genéricas o de ubicación (`Restaurant worker`, `FOH`, `BOH`,
 * `Tacos Gavilan - Lynwood`, `TEG - ...`, `Supervisor`, `warehouse worker`) evitando falsos positivos.
 */
export function classifySimplifyRoleFamily(rawTitle?: string | null): RoleFamily | null {
  const clean = normalizePersonName(rawTitle)
  if (!clean) return null

  // Ignorar etiquetas genéricas de tienda o departamento en SimplifyHR
  if (
    clean === 'restaurant worker' ||
    clean === 'warehouse worker' ||
    clean === 'foh' ||
    clean === 'boh' ||
    clean.includes('tacos gavilan') ||
    clean.includes('tacosgavilan') ||
    clean.startsWith('teg ') ||
    clean === 'teg' ||
    clean.includes('supervisor') ||
    clean.includes('driver')
  ) {
    return null
  }

  if (
    clean.includes('assistant manager') ||
    clean.includes('asst manager') ||
    clean.includes('asistente')
  ) {
    return 'ASST_MANAGER'
  }
  if (clean.includes('shift lead')) {
    return 'SHIFT_LEADER'
  }
  if (clean.includes('general manager') || clean === 'manager') {
    return 'MANAGER'
  }
  if (clean.includes('cashier') || clean.includes('cajer')) {
    return 'CASHIER'
  }
  if (
    clean.includes('cook') ||
    clean.includes('prep') ||
    clean.includes('taquer') ||
    clean.includes('cocin') ||
    clean.includes('kitchen')
  ) {
    return 'COOK_PREP'
  }

  return null
}

/**
 * Clasifica un puesto de Toast POS en la misma familia operativa comparable.
 */
export function classifyToastRoleFamily(rawTitle?: string | null): RoleFamily | null {
  const clean = normalizePersonName(rawTitle)
  if (!clean || isNonOperationalToastJobTitle(rawTitle)) return null

  if (
    clean.includes('assistant') ||
    clean.includes('asst') ||
    clean.includes('asistente')
  ) {
    return 'ASST_MANAGER'
  }
  if (clean.includes('shift lead')) {
    return 'SHIFT_LEADER'
  }
  if (clean.includes('manager')) {
    return 'MANAGER'
  }
  if (clean.includes('cashier') || clean.includes('cajer')) {
    return 'CASHIER'
  }
  if (
    clean.includes('cook') ||
    clean.includes('prep') ||
    clean.includes('taquer') ||
    clean.includes('cocin') ||
    clean.includes('kitchen')
  ) {
    return 'COOK_PREP'
  }

  return null
}

function isExcludedSystemOrExecutiveEmployee(
  emp: HealthToastEmployeeRow,
  resolvedJobTitles: string[]
): boolean {
  const firstTrim = String(emp.first_name || '').trim()
  const lastTrim = String(emp.last_name || '').trim()
  const chosenTrim = String(emp.chosen_name || '').trim()

  const fullName = normalizePersonName(`${firstTrim} ${lastTrim}`)
  const chosenFull = chosenTrim ? normalizePersonName(`${chosenTrim} ${lastTrim}`) : ''
  const chosenOnly = chosenTrim ? normalizePersonName(chosenTrim) : ''
  if (
    (fullName && POS_BOT_EXACT_NAMES.has(fullName)) ||
    (chosenFull && POS_BOT_EXACT_NAMES.has(chosenFull)) ||
    (chosenOnly && POS_BOT_EXACT_NAMES.has(chosenOnly))
  ) {
    return true
  }

  const email = String(emp.email || '').trim().toLowerCase()
  if (email) {
    const domain = email.split('@')[1] || ''
    if (POS_SYSTEM_EMAIL_DOMAINS.has(domain)) return true
    if (EXCLUDED_CORPORATE_EMAILS.has(canonicalizeCorporateEmail(email))) return true
  }

  // Si todos sus puestos asignados en Toast son exclusivamente de sistema/corporativo (Super User, Supervisor, KDS, Driver)
  if (
    resolvedJobTitles.length > 0 &&
    resolvedJobTitles.every((title) => isNonOperationalToastJobTitle(title))
  ) {
    return true
  }

  return false
}

function matchToastEmployeeToSimplify(
  emp: HealthToastEmployeeRow,
  simplifyRows: HealthSimplifyRateRow[],
  mappingsByToastGuid: Map<string, string>
): HealthSimplifyRateRow | null {
  if (!simplifyRows.length) return null

  const guidKey = String(emp.toast_guid || '').trim().toLowerCase()
  const v2Key = String(emp.v2_toast_guid || '').trim().toLowerCase()

  // 1. Mapeo confirmado en ronos_employee_mappings
  const mappedName =
    (guidKey ? mappingsByToastGuid.get(guidKey) : undefined) ||
    (v2Key ? mappingsByToastGuid.get(v2Key) : undefined)
  if (mappedName) {
    const normMapped = normalizePersonName(mappedName)
    const hit = simplifyRows.find(
      (s) =>
        normalizePersonName(s.full_name) === normMapped ||
        normalizePersonName(s.normalized_name) === normMapped ||
        normalizePersonName(s.first_last_name) === normMapped
    )
    if (hit) return hit
  }

  const firstTrim = String(emp.first_name || '').trim()
  const lastTrim = String(emp.last_name || '').trim()
  const chosenTrim = String(emp.chosen_name || '').trim()
  const normLast = normalizePersonName(lastTrim)
  const normChosen = normalizePersonName(chosenTrim)

  const rawCandidates: string[] = []
  if (firstTrim || lastTrim) {
    rawCandidates.push(normalizePersonName(`${firstTrim} ${lastTrim}`))
  }
  if (chosenTrim) {
    if (lastTrim && normLast && !normChosen.includes(normLast)) {
      rawCandidates.push(normalizePersonName(`${chosenTrim} ${lastTrim}`))
    }
    rawCandidates.push(normChosen)
  }

  const candidateNames = Array.from(new Set(rawCandidates.filter(Boolean)))

  if (!candidateNames.length) return null

  // 2. Coincidencia exacta por nombre normalizado o first_last_name
  for (const cand of candidateNames) {
    const exactMatches = simplifyRows.filter((s) => {
      const sFull = normalizePersonName(s.full_name)
      const sNorm = normalizePersonName(s.normalized_name)
      const sFirstLast = normalizePersonName(s.first_last_name)
      return sFull === cand || sNorm === cand || sFirstLast === cand
    })
    if (exactMatches.length === 1) return exactMatches[0]
  }

  // 3. Contención única de tokens compuestos (ej. "Brenda Flores" ↔ "Brenda Paola Flores")
  for (const cand of candidateNames) {
    const tTokens = cand.split(' ').filter((tok) => tok.length >= 2)
    if (tTokens.length < 2) continue
    const containedMatches = simplifyRows.filter((s) => {
      const sTokens = new Set(
        normalizePersonName(s.full_name || s.normalized_name)
          .split(' ')
          .filter((tok) => tok.length >= 2)
      )
      if (sTokens.size < 2) return false
      const allTInS = tTokens.every((tok) => sTokens.has(tok))
      const allSInT = Array.from(sTokens).every((tok) => tTokens.includes(tok))
      return allTInS || allSInT
    })
    if (containedMatches.length === 1) return containedMatches[0]
  }

  // 4. Coincidencia difusa única (mismo primer nombre + Levenshtein <= 2 en apellido)
  for (const cand of candidateNames) {
    const tTokens = cand.split(' ').filter(Boolean)
    if (tTokens.length < 2) continue
    const tFirst = tTokens[0]
    const tLast = tTokens[tTokens.length - 1]
    if (tFirst.length < 3 || tLast.length < 3) continue

    const fuzzyMatches = simplifyRows.filter((s) => {
      const sTokens = normalizePersonName(s.full_name || s.normalized_name).split(' ').filter(Boolean)
      if (sTokens.length < 2) return false
      const sFirst = sTokens[0]
      if (sFirst !== tFirst) return false
      return sTokens.slice(1).some((sPart) => sPart.length >= 3 && levenshteinDistance(tLast, sPart) <= 2)
    })
    if (fuzzyMatches.length === 1) return fuzzyMatches[0]
  }

  return null
}

function evaluateEmailIssues(params: {
  rawEmail?: string | null
  verifiedCorporateEmails: ReadonlySet<string>
  smtpCache: Record<string, SmtpCacheEntry>
  nowMs: number
}): PlannerHealthIssue[] {
  const { rawEmail, verifiedCorporateEmails, smtpCache, nowMs } = params
  const trimmed = String(rawEmail || '').trim()

  if (!trimmed) {
    return [
      {
        code: 'EMAIL_MISSING',
        category: 'email',
        severity: 'critical',
        shortTagEs: 'Sin correo',
        shortTagEn: 'No email',
        titleEs: 'Sin correo electrónico en Toast POS',
        titleEn: 'Missing email address in Toast POS',
        detailEs: 'Este empleado no tiene correo capturado y no recibe sus horarios ni avisos del sistema.',
        detailEn: 'No email is saved in Toast POS, so this employee receives no schedule or system alerts.',
        actionEs: 'Capturar el correo personal real del empleado en Toast POS → Employees y volver a sincronizar.',
        actionEn: 'Enter the employee’s real personal email in Toast POS → Employees and re-sync.',
        currentValue: null,
      },
    ]
  }

  const syntax = validateProviderSyntax(trimmed)
  if (!syntax.ok) {
    if (syntax.issueType === 'INVALID_PLACEHOLDER') {
      return [
        {
          code: 'EMAIL_PLACEHOLDER',
          category: 'email',
          severity: 'critical',
          shortTagEs: 'Correo ficticio',
          shortTagEn: 'Fake email',
          titleEs: 'Correo temporal / ficticio en Toast POS',
          titleEn: 'Placeholder / fake email in Toast POS',
          detailEs: `La dirección "${syntax.cleanEmail}" usa un dominio ficticio y nunca entregará notificaciones.`,
          detailEn: `"${syntax.cleanEmail}" uses a non-routable placeholder domain and cannot deliver emails.`,
          actionEs: 'Reemplazar en Toast POS por el correo personal real del empleado.',
          actionEn: 'Replace in Toast POS with the employee’s real personal email.',
          currentValue: syntax.cleanEmail,
        },
      ]
    }
    if (syntax.issueType === 'INVALID_TYPO_DOMAIN') {
      return [
        {
          code: 'EMAIL_TYPO_DOMAIN',
          category: 'email',
          severity: 'critical',
          shortTagEs: 'Correo mal',
          shortTagEn: 'Email typo',
          titleEs: 'Dominio de correo mal escrito',
          titleEn: 'Misspelled email domain',
          detailEs: `El correo "${syntax.cleanEmail}" tiene el dominio mal escrito y rebota todos los envíos.`,
          detailEn: `"${syntax.cleanEmail}" has a misspelled domain and bounces every message.`,
          actionEs: syntax.suggestedEmail
            ? `Corregir en Toast POS a "${syntax.suggestedEmail}" (confirmar con el empleado).`
            : 'Confirmar y corregir el dominio del correo en Toast POS.',
          actionEn: syntax.suggestedEmail
            ? `Fix in Toast POS to "${syntax.suggestedEmail}" (confirm with the employee).`
            : 'Confirm and fix the email domain in Toast POS.',
          currentValue: syntax.cleanEmail,
          suggestedEmail: syntax.suggestedEmail || null,
        },
      ]
    }
    if (syntax.issueType === 'INVALID_PROVIDER_RULE') {
      return [
        {
          code: 'EMAIL_PROVIDER_RULE',
          category: 'email',
          severity: 'critical',
          shortTagEs: 'Correo mal',
          shortTagEn: 'Invalid email',
          titleEs: 'Correo rechazado por el proveedor',
          titleEn: 'Email rejected by provider rules',
          detailEs: syntax.reason || `La dirección "${syntax.cleanEmail}" viola las reglas de su proveedor de correo.`,
          detailEn: `"${syntax.cleanEmail}" violates provider naming rules and cannot receive messages.`,
          actionEs: syntax.suggestedEmail
            ? `Verificar con el empleado si su correo real es "${syntax.suggestedEmail}" y corregirlo en Toast POS.`
            : 'Solicitar el correo correcto al empleado y actualizarlo en Toast POS.',
          actionEn: syntax.suggestedEmail
            ? `Confirm with the employee if their real email is "${syntax.suggestedEmail}" and update Toast POS.`
            : 'Confirm the employee’s real email and update it in Toast POS.',
          currentValue: syntax.cleanEmail,
          suggestedEmail: syntax.suggestedEmail || null,
        },
      ]
    }
    return [
      {
        code: 'EMAIL_SYNTAX',
        category: 'email',
        severity: 'critical',
        shortTagEs: 'Correo mal',
        shortTagEn: 'Bad email',
        titleEs: 'Formato de correo inválido',
        titleEn: 'Invalid email syntax',
        detailEs: syntax.reason || `La dirección "${trimmed}" tiene errores de formato y no puede recibir correos.`,
        detailEn: `"${trimmed}" has invalid syntax and cannot receive system notifications.`,
        actionEs: 'Corregir el correo electrónico en Toast POS → Employees.',
        actionEn: 'Fix the email address in Toast POS → Employees.',
        currentValue: trimmed,
      },
    ]
  }

  const cleanEmail = syntax.cleanEmail
  const domain = syntax.domain

  // Paridad estricta con email-recipient-guard para TLDs no enrutables (.local, .example, .invalid)
  if (isNonRoutableDomain(domain)) {
    return [
      {
        code: 'EMAIL_PLACEHOLDER',
        category: 'email',
        severity: 'critical',
        shortTagEs: 'Correo ficticio',
        shortTagEn: 'Fake email',
        titleEs: 'Correo temporal / ficticio en Toast POS',
        titleEn: 'Placeholder / fake email in Toast POS',
        detailEs: `La dirección "${cleanEmail}" usa un dominio no enrutable y nunca entregará notificaciones.`,
        detailEn: `"${cleanEmail}" uses a non-routable placeholder domain and cannot deliver emails.`,
        actionEs: 'Reemplazar en Toast POS por el correo personal real del empleado.',
        actionEn: 'Replace in Toast POS with the employee’s real personal email.',
        currentValue: cleanEmail,
      },
    ]
  }

  // Correos corporativos @tacosgavilan.com sin buzón real en Google Workspace (solo login de portal)
  if (domain === CORPORATE_DOMAIN) {
    const canonical = canonicalizeCorporateEmail(cleanEmail)
    if (!verifiedCorporateEmails.has(canonical)) {
      return [
        {
          code: 'EMAIL_CORPORATE_NO_MAILBOX',
          category: 'email',
          severity: 'critical',
          shortTagEs: 'Sin buzón',
          shortTagEn: 'No inbox',
          titleEs: 'Correo corporativo sin buzón real',
          titleEn: 'Corporate login without real mailbox',
          detailEs: `"${cleanEmail}" es un acceso del portal sin buzón de correo real; todos los horarios y alertas rebotan (5.1.3).`,
          detailEn: `"${cleanEmail}" is a portal login with no Google Workspace inbox; all schedule & alert emails bounce.`,
          actionEs: 'Cambiar en Toast POS al correo personal real del empleado (Gmail / iCloud / Outlook).',
          actionEn: 'Change in Toast POS to the employee’s real personal email (Gmail / iCloud / Outlook).',
          currentValue: cleanEmail,
        },
      ]
    }
    return []
  }

  // Rebotes externos conocidos (ej. iCloud 550 confirmado por DSN real)
  const knownBounce = KNOWN_BOUNCED_EXTERNAL_EMAILS.get(cleanEmail)
  if (knownBounce) {
    if (knownBounce.status === 'INVALID_OVERQUOTA') {
      return [
        {
          code: 'EMAIL_INBOX_FULL',
          category: 'email',
          severity: 'critical',
          shortTagEs: 'Buzón lleno',
          shortTagEn: 'Inbox full',
          titleEs: 'Buzón de correo lleno (452 OverQuota)',
          titleEn: 'Mailbox full (452 OverQuota)',
          detailEs: `El buzón "${cleanEmail}" está lleno al 100% y rechaza horarios y notificaciones.`,
          detailEn: `Mailbox "${cleanEmail}" is 100% full and rejecting all schedule and system emails.`,
          actionEs: 'Pedir al empleado liberar espacio en su cuenta o cambiar a otro correo personal en Toast POS.',
          actionEn: 'Ask the employee to free mailbox storage or update to another personal email in Toast POS.',
          currentValue: cleanEmail,
        },
      ]
    }
    return [
      {
        code: 'EMAIL_BOUNCED_NONEXISTENT',
        category: 'email',
        severity: 'critical',
        shortTagEs: 'Correo rebota',
        shortTagEn: 'Email bounces',
        titleEs: 'Correo inexistente (rebota 550)',
        titleEn: 'Nonexistent email (550 bounce)',
        detailEs: `El servidor de correo confirmó que "${cleanEmail}" no existe y rechaza todos los envíos.`,
        detailEn: `The mail provider confirmed "${cleanEmail}" does not exist and bounces all emails.`,
        actionEs: 'Pedir al empleado su correo real y corregirlo inmediatamente en Toast POS.',
        actionEn: 'Verify the employee’s real email address and fix it immediately in Toast POS.',
        currentValue: cleanEmail,
      },
    ]
  }

  // Caché SMTP de la auditoría de correos (employee_email_audit_state)
  const smtpEntry = smtpCache[cleanEmail]
  if (smtpEntry) {
    if (smtpEntry.status === 'INVALID_NONEXISTENT') {
      const suggestion =
        smtpEntry.suggestedCandidate && smtpEntry.suggestedValid !== false
          ? smtpEntry.suggestedCandidate
          : null
      return [
        {
          code: 'EMAIL_BOUNCED_NONEXISTENT',
          category: 'email',
          severity: 'critical',
          shortTagEs: 'Correo rebota',
          shortTagEn: 'Email bounces',
          titleEs: 'Cuenta de correo inexistente (Error 550)',
          titleEn: 'Email account does not exist (550)',
          detailEs: `La cuenta "${cleanEmail}" no existe en el servidor y no recibe horarios ni alertas.`,
          detailEn: `"${cleanEmail}" does not exist on the mail server and receives no schedules or alerts.`,
          actionEs: suggestion
            ? `Verificar con el empleado si su correo es "${suggestion}" y corregirlo en Toast POS.`
            : 'Solicitar el correo correcto al empleado y corregirlo en Toast POS.',
          actionEn: suggestion
            ? `Check with the employee if their email is "${suggestion}" and update Toast POS.`
            : 'Ask the employee for their real email and update Toast POS.',
          currentValue: cleanEmail,
          suggestedEmail: suggestion,
        },
      ]
    }

    if (smtpEntry.status === 'INVALID_OVERQUOTA') {
      const verifiedMs = smtpEntry.verifiedAt ? Date.parse(smtpEntry.verifiedAt) : 0
      if (!verifiedMs || nowMs - verifiedMs <= OVERQUOTA_DISPLAY_MAX_AGE_MS) {
        const isGmail = domain === 'gmail.com'
        return [
          {
            code: 'EMAIL_INBOX_FULL',
            category: 'email',
            severity: 'critical',
            shortTagEs: 'Buzón lleno',
            shortTagEn: 'Inbox full',
            titleEs: 'Buzón de correo lleno al 100% (452 OverQuota)',
            titleEn: 'Mailbox 100% full (452 OverQuota)',
            detailEs: isGmail
              ? `Google rechaza los correos para "${cleanEmail}" por falta de almacenamiento; no recibe horarios ni avisos.`
              : `El proveedor de correo rechaza envíos para "${cleanEmail}" por buzón lleno; no recibe horarios ni avisos.`,
            detailEn: isGmail
              ? `Google is rejecting emails to "${cleanEmail}" because storage is 100% full; schedules are not delivered.`
              : `The mail provider is rejecting emails to "${cleanEmail}" because storage is 100% full; schedules are not delivered.`,
            actionEs: isGmail
              ? 'Indicar al empleado liberar espacio en Google (Gmail/Fotos/Drive) o capturar otro correo en Toast POS.'
              : 'Indicar al empleado liberar espacio en su buzón o capturar otro correo personal en Toast POS.',
            actionEn: isGmail
              ? 'Have the employee free Google storage (Gmail/Photos/Drive) or enter another email in Toast POS.'
              : 'Have the employee free mailbox storage or enter another personal email in Toast POS.',
            currentValue: cleanEmail,
          },
        ]
      }
    }
  }

  return []
}

function selectPrimaryTag(issues: PlannerHealthIssue[]): { es: string; en: string } {
  const priorityOrder: PlannerHealthIssueCode[] = [
    'EMAIL_INBOX_FULL',
    'EMAIL_MISSING',
    'EMAIL_BOUNCED_NONEXISTENT',
    'EMAIL_CORPORATE_NO_MAILBOX',
    'EMAIL_PLACEHOLDER',
    'EMAIL_TYPO_DOMAIN',
    'EMAIL_PROVIDER_RULE',
    'EMAIL_SYNTAX',
    'WAGE_MISSING_TOAST',
    'WAGE_MISMATCH_SIMPLIFY',
    'JOB_MISSING_TOAST',
    'JOB_MISMATCH_SIMPLIFY',
  ]
  for (const code of priorityOrder) {
    const found = issues.find((i) => i.code === code)
    if (found) return { es: found.shortTagEs, en: found.shortTagEn }
  }
  const first = issues[0]
  return { es: first?.shortTagEs || 'Revisar', en: first?.shortTagEn || 'Review' }
}

/**
 * Función pura y 100% testeable que evalúa un lote de empleados de una sucursal
 * contra reglas de entregabilidad de correo, puestos y salarios de SimplifyHR.
 */
export function evaluateEmployeesHealthPure(params: {
  storeExternalId: string
  storeId: number | null
  storeName: string
  employees: HealthToastEmployeeRow[]
  jobs: HealthToastJobRow[]
  simplifyRates: HealthSimplifyRateRow[]
  ronosMappings: HealthRonosMappingRow[]
  verifiedCorporateEmails: ReadonlySet<string>
  smtpCache: Record<string, SmtpCacheEntry>
  wageSnapshotsForStore: StoredWageDiscrepancySnapshot[] | null
  lastEmailAuditAt: string | null
  lastWageAuditAt: string | null
  nowMs?: number
}): StoreEmployeeHealthReport {
  const nowMs = params.nowMs ?? Date.now()

  // Índice de puestos Toast por GUID
  const jobTitleByGuid = new Map<string, string>()
  for (const j of params.jobs || []) {
    if (j.guid && j.title) {
      jobTitleByGuid.set(String(j.guid).trim().toLowerCase(), String(j.title).trim())
    }
  }

  // Deduplicar simplifyRates por nombre normalizado conservando el registro más reciente (y con puesto si empatan)
  const dedupedSimplifyMap = new Map<string, HealthSimplifyRateRow>()
  for (const s of params.simplifyRates || []) {
    const key =
      normalizePersonName(s.normalized_name || s.full_name) ||
      String(s.employee_id || '')
    if (!key) continue
    const prev = dedupedSimplifyMap.get(key)
    const sTime = String(s.synced_at || '')
    const pTime = String(prev?.synced_at || '')
    if (!prev || sTime > pTime || (sTime === pTime && (!prev.job_title || Boolean(s.job_title)))) {
      dedupedSimplifyMap.set(key, s)
    }
  }
  const simplifyRows = Array.from(dedupedSimplifyMap.values())

  // Mapeos confirmados RONOS -> Toast GUID
  const mappingsByToastGuid = new Map<string, string>()
  for (const m of params.ronosMappings || []) {
    if (m.is_confirmed === false) continue
    const g = String(m.toast_guid || '').trim().toLowerCase()
    const n = String(m.ronos_full_name || '').trim()
    if (g && n) mappingsByToastGuid.set(g, n)
  }

  // Índice de discrepancias de salario en vivo (desde employee_wage_audit_state) por toastEmployeeGuid
  const hasAuthoritativeWageSnapshot = Array.isArray(params.wageSnapshotsForStore)
  const wageDiscrepanciesByGuid = new Map<string, StoredWageDiscrepancySnapshot[]>()
  for (const d of params.wageSnapshotsForStore || []) {
    const g = String(d.toastEmployeeGuid || '').trim().toLowerCase()
    if (!g) continue
    const list = wageDiscrepanciesByGuid.get(g) || []
    list.push(d)
    wageDiscrepanciesByGuid.set(g, list)
  }

  const alertsByEmployeeId: Record<string, EmployeeHealthAlert> = {}
  const alertsByToastGuid: Record<string, EmployeeHealthAlert> = {}
  let evaluatedCount = 0
  let emailIssueCount = 0
  let jobIssueCount = 0
  let wageIssueCount = 0

  for (const emp of params.employees || []) {
    if (emp.deleted === true) continue

    const jobRefs = Array.isArray(emp.job_references) ? emp.job_references : []
    const resolvedAllTitles: string[] = []
    const seenTitleKeys = new Set<string>()
    const activeJobGuidSet = new Set<string>()
    for (const ref of jobRefs) {
      const refGuid = String(ref?.guid || '').trim().toLowerCase()
      if (refGuid) activeJobGuidSet.add(refGuid)
      const title = (refGuid && jobTitleByGuid.get(refGuid)) || String(ref?.title || '').trim()
      if (title) {
        const titleKey = title.toLowerCase()
        if (!seenTitleKeys.has(titleKey)) {
          seenTitleKeys.add(titleKey)
          resolvedAllTitles.push(title)
        }
      }
    }

    if (isExcludedSystemOrExecutiveEmployee(emp, resolvedAllTitles)) {
      continue
    }

    evaluatedCount++
    const issues: PlannerHealthIssue[] = []

    // 1. Auditoría de entregabilidad de correo electrónico
    const emailIssues = evaluateEmailIssues({
      rawEmail: emp.email,
      verifiedCorporateEmails: params.verifiedCorporateEmails,
      smtpCache: params.smtpCache,
      nowMs,
    })
    issues.push(...emailIssues)

    // 2. Auditoría de Puesto / Rol en Toast POS vs SimplifyHR
    const operationalToastTitles = resolvedAllTitles.filter((t) => !isNonOperationalToastJobTitle(t))
    const toastFamilies = Array.from(
      new Set(
        operationalToastTitles
          .map((t) => classifyToastRoleFamily(t))
          .filter((f): f is RoleFamily => f !== null)
      )
    )

    const matchedSimplify = matchToastEmployeeToSimplify(emp, simplifyRows, mappingsByToastGuid)

    if (operationalToastTitles.length === 0) {
      issues.push({
        code: 'JOB_MISSING_TOAST',
        category: 'job',
        severity: 'warning',
        shortTagEs: 'Sin puesto',
        shortTagEn: 'No role',
        titleEs: 'Sin puesto operativo asignado en Toast POS',
        titleEn: 'No operational job role in Toast POS',
        detailEs: 'El empleado no tiene un puesto activo asignado en Toast POS.',
        detailEn: 'This employee has no active operational job role assigned in Toast POS.',
        actionEs: 'Asignar el puesto correcto en Toast POS → Employees → Jobs & Pay.',
        actionEn: 'Assign the correct job role in Toast POS → Employees → Jobs & Pay.',
        currentValue: null,
        expectedValue: matchedSimplify?.job_title || null,
      })
    } else if (matchedSimplify?.job_title) {
      const simplifyFamily = classifySimplifyRoleFamily(matchedSimplify.job_title)
      const isSimplifyExplicitLeadership =
        simplifyFamily === 'MANAGER' ||
        simplifyFamily === 'ASST_MANAGER' ||
        simplifyFamily === 'SHIFT_LEADER'
      const isErroneousPureManagerInToast =
        toastFamilies.includes('MANAGER') &&
        simplifyFamily !== null &&
        simplifyFamily !== 'MANAGER' &&
        !Boolean(matchedSimplify.is_salaried)

      const shouldFlagJobMismatch =
        simplifyFamily !== null &&
        toastFamilies.length > 0 &&
        !toastFamilies.includes(simplifyFamily) &&
        (isSimplifyExplicitLeadership || isErroneousPureManagerInToast)

      if (shouldFlagJobMismatch) {
        const toastDisplay = operationalToastTitles.join(' / ')
        const simplifyDisplay = String(matchedSimplify.job_title).trim()
        issues.push({
          code: 'JOB_MISMATCH_SIMPLIFY',
          category: 'job',
          severity: 'warning',
          shortTagEs: 'Puesto ≠ HR',
          shortTagEn: 'Role ≠ HR',
          titleEs: 'Puesto distinto vs SimplifyHR',
          titleEn: 'Job role mismatch vs SimplifyHR',
          detailEs: `Toast POS tiene "${toastDisplay}" mientras SimplifyHR registra "${simplifyDisplay}".`,
          detailEn: `Toast POS lists "${toastDisplay}" while SimplifyHR records "${simplifyDisplay}".`,
          actionEs: 'Alinear el puesto en Toast POS o notificar a Recursos Humanos si hubo cambio de puesto.',
          actionEn: 'Align the job role in Toast POS or notify HR if the employee was promoted/reassigned.',
          currentValue: toastDisplay,
          expectedValue: simplifyDisplay,
        })
      }
    }

    // 3. Auditoría de Salario por Hora vs SimplifyHR
    const guidLower = String(emp.toast_guid || '').trim().toLowerCase()
    const v2Lower = String(emp.v2_toast_guid || '').trim().toLowerCase()
    const liveWageDiscrepancies =
      wageDiscrepanciesByGuid.get(guidLower) ||
      (v2Lower ? wageDiscrepanciesByGuid.get(v2Lower) : undefined) ||
      []

    const assignedJobGuidsLower = new Set(
      (Array.isArray(emp.job_references) ? emp.job_references : [])
        .map((r) => String(r?.guid || '').trim().toLowerCase())
        .filter(Boolean)
    )
    const lastWageAuditMs = params.lastWageAuditAt ? Date.parse(params.lastWageAuditAt) : 0
    const empLastUpdatedMs = emp.last_updated ? Date.parse(emp.last_updated) : 0
    const isEmpSyncedAfterWageAudit =
      Number.isFinite(empLastUpdatedMs) &&
      empLastUpdatedMs > 0 &&
      (!Number.isFinite(lastWageAuditMs) || lastWageAuditMs <= 0 || empLastUpdatedMs > lastWageAuditMs)

    const nativeToastWageByJobGuid = new Map<string, number>()
    for (const w of Array.isArray(emp.wage_data) ? emp.wage_data : []) {
      const wg = String(w?.job_guid || '').trim().toLowerCase()
      const wn = Number(w?.wage)
      if (
        wg &&
        wg !== 'simplify-hr-sync' &&
        w?.synced_from !== 'simplify_hr_raquel' &&
        Number.isFinite(wn) &&
        wn > 0
      ) {
        nativeToastWageByJobGuid.set(wg, wn)
      }
    }

    if (liveWageDiscrepancies.length > 0) {
      for (const wd of liveWageDiscrepancies) {
        const simplifyRateNum = Number(wd.simplifyHourlyRate)
        if (!Number.isFinite(simplifyRateNum) || simplifyRateNum <= 0) continue

        const wdJobGuidLower = String(wd.toastJobGuid || '').trim().toLowerCase()

        // Si el gerente ya removió este puesto antiguo/duplicado en Toast POS (ej. "cashier" -> "Cashier"),
        // no seguir mostrando una alerta fantasma sobre un puesto que el empleado ya no tiene asignado.
        if (
          assignedJobGuidsLower.size > 0 &&
          wdJobGuidLower &&
          wdJobGuidLower !== 'unassigned' &&
          !assignedJobGuidsLower.has(wdJobGuidLower)
        ) {
          continue
        }

        // Si `toast_employees` se sincronizó desde Toast POS DESPUÉS del último snapshot semanal de salarios
        // y ya trae el `wageOverride` nativo de Toast actualizado, reconciliar en vivo para limpiar alertas ya corregidas.
        let effectiveToastWage = wd.effectiveToastWage
        let effectiveType = wd.discrepancyType
        if (isEmpSyncedAfterWageAudit && wdJobGuidLower && nativeToastWageByJobGuid.has(wdJobGuidLower)) {
          const freshToastWage = nativeToastWageByJobGuid.get(wdJobGuidLower)!
          if (Math.round(Math.abs(freshToastWage - simplifyRateNum) * 100) < 1) {
            continue
          }
          effectiveToastWage = freshToastWage
          effectiveType = 'WAGE_MISMATCH'
        }

        const simplifyUsd = `$${simplifyRateNum.toFixed(2)}/hr`
        if (effectiveType === 'MISSING_TOAST_WAGE') {
          issues.push({
            code: 'WAGE_MISSING_TOAST',
            category: 'wage',
            severity: 'critical',
            shortTagEs: 'Sin salario',
            shortTagEn: 'No wage',
            titleEs: `Sin salario en Toast POS (${wd.toastJobTitle})`,
            titleEn: `Missing wage in Toast POS (${wd.toastJobTitle})`,
            detailEs: `El puesto "${wd.toastJobTitle}" aparece en $0.00/hr en Toast POS vs ${simplifyUsd} en SimplifyHR.`,
            detailEn: `Job "${wd.toastJobTitle}" has $0.00/hr in Toast POS vs ${simplifyUsd} in SimplifyHR.`,
            actionEs: `Capturar ${simplifyUsd} en Toast POS → Employees → Jobs & Pay (${wd.toastJobTitle}).`,
            actionEn: `Set ${simplifyUsd} in Toast POS → Employees → Jobs & Pay (${wd.toastJobTitle}).`,
            currentValue: '$0.00/hr',
            expectedValue: simplifyUsd,
          })
        } else {
          const toastNum =
            effectiveToastWage !== null && Number.isFinite(Number(effectiveToastWage))
              ? Number(effectiveToastWage)
              : 0
          const toastUsd = `$${toastNum.toFixed(2)}/hr`
          const deltaNum = toastNum - simplifyRateNum
          const deltaStr = `${deltaNum >= 0 ? '+' : '-'}$${Math.abs(deltaNum).toFixed(2)}/hr`
          issues.push({
            code: 'WAGE_MISMATCH_SIMPLIFY',
            category: 'wage',
            severity: 'critical',
            shortTagEs: 'Salario ≠ HR',
            shortTagEn: 'Wage ≠ HR',
            titleEs: `Salario distinto vs SimplifyHR (${wd.toastJobTitle})`,
            titleEn: `Wage mismatch vs SimplifyHR (${wd.toastJobTitle})`,
            detailEs: `Toast POS marca ${toastUsd} vs ${simplifyUsd} oficial en SimplifyHR (${deltaStr}).`,
            detailEn: `Toast POS has ${toastUsd} vs official ${simplifyUsd} in SimplifyHR (${deltaStr}).`,
            actionEs: `Actualizar salario a ${simplifyUsd} en Toast POS → Employees → Jobs & Pay.`,
            actionEn: `Update hourly wage to ${simplifyUsd} in Toast POS → Employees → Jobs & Pay.`,
            currentValue: toastUsd,
            expectedValue: simplifyUsd,
          })
        }
      }
    } else if (!hasAuthoritativeWageSnapshot && matchedSimplify) {
      // Fallback seguro si aún no se sembró la instantánea en vivo de la tienda:
      // solo compara overrides nativos de Toast (excluyendo filas ya sobrescritas por simplify_hr_raquel) y excluye asalariados/managers
      const payTypeLower = String(matchedSimplify.pay_type || '').trim().toLowerCase()
      const isSalaried =
        Boolean(matchedSimplify.is_salaried) ||
        payTypeLower === 'yearly' ||
        payTypeLower === 'salary' ||
        payTypeLower === 'salaried' ||
        payTypeLower === 'exempt' ||
        toastFamilies.includes('MANAGER')
      const simplifyRate = Number(matchedSimplify.pay_rate || 0)
      if (!isSalaried && Number.isFinite(simplifyRate) && simplifyRate > 0 && simplifyRate <= 200) {
        const nativeOverrides = (Array.isArray(emp.wage_data) ? emp.wage_data : []).filter((w) => {
          if (!w || w.job_guid === 'simplify-hr-sync' || w.synced_from === 'simplify_hr_raquel') {
            return false
          }
          const wageNum = Number(w.wage)
          if (!Number.isFinite(wageNum) || wageNum <= 0) return false
          const ovJobGuid = String(w.job_guid || '').trim().toLowerCase()
          if (ovJobGuid) {
            if (activeJobGuidSet.size > 0 && !activeJobGuidSet.has(ovJobGuid)) return false
            const ovJobTitle = jobTitleByGuid.get(ovJobGuid)
            if (ovJobTitle && isNonOperationalToastJobTitle(ovJobTitle)) return false
          }
          return true
        })
        for (const ov of nativeOverrides) {
          const toastWage = Number(ov.wage)
          if (Math.round(Math.abs(toastWage - simplifyRate) * 100) >= 1) {
            const toastUsd = `$${toastWage.toFixed(2)}/hr`
            const simplifyUsd = `$${simplifyRate.toFixed(2)}/hr`
            issues.push({
              code: 'WAGE_MISMATCH_SIMPLIFY',
              category: 'wage',
              severity: 'critical',
              shortTagEs: 'Salario ≠ HR',
              shortTagEn: 'Wage ≠ HR',
              titleEs: 'Salario distinto vs SimplifyHR',
              titleEn: 'Wage mismatch vs SimplifyHR',
              detailEs: `Toast POS marca ${toastUsd} vs ${simplifyUsd} oficial en SimplifyHR.`,
              detailEn: `Toast POS has ${toastUsd} vs official ${simplifyUsd} in SimplifyHR.`,
              actionEs: `Actualizar tarifa a ${simplifyUsd} en Toast POS → Employees → Jobs & Pay.`,
              actionEn: `Update hourly wage to ${simplifyUsd} in Toast POS → Employees → Jobs & Pay.`,
              currentValue: toastUsd,
              expectedValue: simplifyUsd,
            })
            break
          }
        }
      }
    }

    if (issues.length === 0) continue

    const emailBlocked = issues.some((i) => i.category === 'email')
    const hasJobIssue = issues.some((i) => i.category === 'job')
    const hasWageIssue = issues.some((i) => i.category === 'wage')
    const severity: PlannerHealthIssueSeverity = issues.some((i) => i.severity === 'critical')
      ? 'critical'
      : 'warning'
    const primaryTag = selectPrimaryTag(issues)

    if (emailBlocked) emailIssueCount++
    if (hasJobIssue) jobIssueCount++
    if (hasWageIssue) wageIssueCount++

    const fullName = `${emp.chosen_name || emp.first_name || ''} ${emp.last_name || ''}`.trim()
    const alert: EmployeeHealthAlert = {
      employeeId: String(emp.id),
      toastGuid: String(emp.toast_guid || ''),
      fullName,
      email: String(emp.email || '').trim(),
      severity,
      emailBlocked,
      hasJobIssue,
      hasWageIssue,
      primaryTagEs: primaryTag.es,
      primaryTagEn: primaryTag.en,
      issues,
    }

    alertsByEmployeeId[alert.employeeId] = alert
    if (alert.toastGuid) {
      alertsByToastGuid[alert.toastGuid] = alert
    }
  }

  return {
    storeExternalId: params.storeExternalId,
    storeId: params.storeId,
    storeName: params.storeName,
    evaluatedCount,
    flaggedCount: Object.keys(alertsByEmployeeId).length,
    emailIssueCount,
    jobIssueCount,
    wageIssueCount,
    lastEmailAuditAt: params.lastEmailAuditAt,
    lastWageAuditAt: params.lastWageAuditAt,
    alertsByEmployeeId,
    alertsByToastGuid,
  }
}

/**
 * Evalúa la salud de correos, puestos y salarios del equipo de una sucursal en Supabase
 * usando proyecciones escalares ligeras y caché en memoria (30 s).
 */
export async function evaluateStoreEmployeeHealth(params: {
  storeExternalId: string
  extraEmployeeIds?: string[]
  bypassCache?: boolean
  restrictExtrasToStoreHistory?: boolean
}): Promise<StoreEmployeeHealthReport> {
  const storeExternalId = String(params.storeExternalId || '').trim()
  const restrictExtras = Boolean(params.restrictExtrasToStoreHistory)
  const extraIds = Array.from(
    new Set(
      (params.extraEmployeeIds || [])
        .map((id) => String(id || '').trim())
        .filter((id) => UUID_REGEX.test(id))
    )
  ).slice(0, 150)

  const scopeTag = restrictExtras ? 'scoped' : 'global'
  const cacheKey = `${storeExternalId}::${scopeTag}::${extraIds.slice().sort().join(',')}`
  if (!params.bypassCache) {
    const cached = reportCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) {
      return cached.report
    }
  }

  const supabase = await getSupabaseAdminClient()

  // 1. Resolver sucursal (external_id -> id, name, ronosCompanyId)
  const { data: storeRow, error: storeErr } = await supabase
    .from('stores')
    .select('id, code, name, external_id')
    .eq('external_id', storeExternalId)
    .maybeSingle()
  if (storeErr) {
    throw new Error(`Error loading store ${storeExternalId}: ${storeErr.message}`)
  }

  const ronosMeta = storeRow?.id
    ? RONOS_STORES_MAP.find((r) => r.tegStoreId === Number(storeRow.id))
    : undefined
  const ronosCompanyId = ronosMeta?.ronosCompanyId || null

  // 2. Lecturas escalares ligeras en 2 oleadas acotadas (concurrencia <= 3, cero SELECT *, sin silenciar errores)
  const [storeEmpsRes, jobsRes, usersRes] = await Promise.all([
    supabase
      .from('toast_employees')
      .select('id, toast_guid, v2_toast_guid, first_name, last_name, chosen_name, email, job_references, wage_data, deleted, last_updated')
      .contains('store_ids', JSON.stringify([storeExternalId]))
      .eq('deleted', false),
    supabase.from('toast_jobs').select('id, guid, title'),
    supabase
      .from('users')
      .select('id, email, google_email_connected, role, is_active')
      .eq('is_active', true),
  ])

  if (storeEmpsRes.error) {
    throw new Error(`Error loading toast_employees: ${storeEmpsRes.error.message}`)
  }
  if (jobsRes.error) {
    throw new Error(`Error loading toast_jobs: ${jobsRes.error.message}`)
  }
  if (usersRes.error) {
    throw new Error(`Error loading users: ${usersRes.error.message}`)
  }

  const [integrationsRes, simplifyRes, mappingsRes] = await Promise.all([
    supabase
      .from('integrations')
      .select('service_name, access_token, updated_at')
      .in('service_name', ['employee_email_audit_state', 'employee_wage_audit_state']),
    ronosCompanyId
      ? supabase
          .from('simplify_employee_rates')
          .select('employee_id, ronos_company_id, full_name, normalized_name, first_last_name, pay_rate, pay_type, is_salaried, job_title, synced_at')
          .eq('ronos_company_id', ronosCompanyId)
      : Promise.resolve({ data: [] as HealthSimplifyRateRow[], error: null }),
    ronosCompanyId
      ? supabase
          .from('ronos_employee_mappings')
          .select('ronos_company_id, ronos_full_name, toast_guid, is_confirmed')
          .eq('ronos_company_id', ronosCompanyId)
          .eq('is_confirmed', true)
      : Promise.resolve({ data: [] as HealthRonosMappingRow[], error: null }),
  ])

  if (integrationsRes.error) {
    throw new Error(`Error loading audit state integrations: ${integrationsRes.error.message}`)
  }
  if (simplifyRes.error) {
    throw new Error(`Error loading simplify_employee_rates: ${simplifyRes.error.message}`)
  }
  if (mappingsRes.error) {
    throw new Error(`Error loading ronos_employee_mappings: ${mappingsRes.error.message}`)
  }

  const storeEmps = storeEmpsRes.data
  const jobsData = jobsRes.data
  const usersData = usersRes.data
  const integrationsData = integrationsRes.data

  const employeesList: HealthToastEmployeeRow[] = [...((storeEmps as HealthToastEmployeeRow[]) || [])]

  // Incluir empleados prestados que estén visibles esta semana en el planificador
  if (extraIds.length > 0) {
    const existingIdSet = new Set(employeesList.map((e) => String(e.id)))
    const missingIds = extraIds.filter((id) => !existingIdSet.has(id))
    if (missingIds.length > 0) {
      const { data: extraEmps, error: extraErr } = await supabase
        .from('toast_employees')
        .select('id, toast_guid, v2_toast_guid, first_name, last_name, chosen_name, email, job_references, wage_data, deleted, last_updated')
        .in('id', missingIds)
        .eq('deleted', false)
      if (extraErr) {
        throw new Error(`Error loading borrowed toast_employees: ${extraErr.message}`)
      }
      let eligibleExtras = (extraEmps as HealthToastEmployeeRow[]) || []
      if (restrictExtras && eligibleExtras.length > 0) {
        const { data: shiftMatches, error: shiftErr } = await supabase
          .from('shifts')
          .select('employee_id')
          .eq('store_id', storeExternalId)
          .in('employee_id', eligibleExtras.map((e) => String(e.id)))
          .limit(200)
        if (shiftErr) {
          throw new Error(`Error verifying borrowed shifts scope: ${shiftErr.message}`)
        }
        const allowedEmpIds = new Set((shiftMatches || []).map((r: any) => String(r.employee_id)))
        const remaining = eligibleExtras.filter((e) => !allowedEmpIds.has(String(e.id)))
        const remainingGuids = remaining
          .map((e) => String(e.toast_guid || '').trim())
          .filter(Boolean)
        if (remainingGuids.length > 0) {
          const cutoff90d = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
          const { data: punchMatches, error: punchErr } = await supabase
            .from('punches')
            .select('employee_toast_guid')
            .eq('store_id', storeExternalId)
            .gte('business_date', cutoff90d)
            .in('employee_toast_guid', remainingGuids)
            .limit(200)
          if (punchErr) {
            throw new Error(`Error verifying borrowed punches scope: ${punchErr.message}`)
          }
          const allowedGuids = new Set(
            (punchMatches || []).map((r: any) => String(r.employee_toast_guid || '').trim().toLowerCase())
          )
          for (const e of remaining) {
            if (e.toast_guid && allowedGuids.has(String(e.toast_guid).trim().toLowerCase())) {
              allowedEmpIds.add(String(e.id))
            }
          }
        }
        eligibleExtras = eligibleExtras.filter((e) => allowedEmpIds.has(String(e.id)))
      }
      if (eligibleExtras.length > 0) {
        employeesList.push(...eligibleExtras)
      }
    }
  }

  let smtpCache: Record<string, SmtpCacheEntry> = {}
  let lastEmailAuditAt: string | null = null
  let wageState: StoredWageAuditState = {}
  let lastWageAuditAt: string | null = null

  for (const row of integrationsData || []) {
    try {
      if (row.service_name === 'employee_email_audit_state') {
        const parsed = JSON.parse(row.access_token || '{}')
        const rawCache = parsed?.smtpCache || {}
        const normalizedSmtpCache: Record<string, SmtpCacheEntry> = {}
        for (const [k, v] of Object.entries<SmtpCacheEntry>(rawCache)) {
          const cleanK = String(k || '').trim().toLowerCase()
          if (cleanK && v) normalizedSmtpCache[cleanK] = v
        }
        smtpCache = normalizedSmtpCache
        lastEmailAuditAt = parsed?.lastRunAt || row.updated_at || null
      } else if (row.service_name === 'employee_wage_audit_state') {
        const parsed = JSON.parse(row.access_token || '{}')
        wageState = parsed || {}
        lastWageAuditAt =
          parsed?.storeSyncedAt?.[storeExternalId] || parsed?.lastRunAt || row.updated_at || null
      }
    } catch {
      // Ignorar JSON corrupto sin romper el endpoint
    }
  }

  const verifiedCorporateEmails = buildVerifiedCorporateEmailSet((usersData as any[]) || [])
  const wageSnapshotsForStore =
    wageState.discrepanciesByStore &&
    Object.prototype.hasOwnProperty.call(wageState.discrepanciesByStore, storeExternalId)
      ? wageState.discrepanciesByStore[storeExternalId]
      : null

  const report = evaluateEmployeesHealthPure({
    storeExternalId,
    storeId: storeRow?.id ? Number(storeRow.id) : null,
    storeName: storeRow?.name || storeExternalId,
    employees: employeesList,
    jobs: (jobsData as HealthToastJobRow[]) || [],
    simplifyRates: (simplifyRes?.data as HealthSimplifyRateRow[]) || [],
    ronosMappings: (mappingsRes?.data as HealthRonosMappingRow[]) || [],
    verifiedCorporateEmails,
    smtpCache,
    wageSnapshotsForStore,
    lastEmailAuditAt,
    lastWageAuditAt,
  })

  setReportCacheBounded(cacheKey, report)

  return report
}
