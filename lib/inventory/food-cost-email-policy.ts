/**
 * @module lib/inventory/food-cost-email-policy
 * @description Política centralizada de destinatarios y exclusiones obligatorias para TODOS los
 *   correos y reportes automáticos o manuales de **Food Cost, Sobrantes, Control de Porciones,
 *   Strikes de Porcionado, Coaching de Cocina y Modificadores Faltantes de Carne** en **Tacos Gavilan**.
 *
 * @businessRules
 *   - **Exclusión Estricta de Food Cost (Instrucción de Dirección `2026-12-03`)**:
 *     Queda **ESTRICTAMENTE PROHIBIDO** copiar (`To`, `CC` o `BCC`) en cualquier reporte o alerta de
 *     Food Cost a:
 *     1. **Raquel Velazquez** (`raquel@tacosgavilan.com`)
 *     2. **Erick Velazquez** (`erick@tacosgavilan.com`) — ⚠️ NO confundir con `erik@tacosgavilan.com`
 *        (Erick Martinez, General Manager de `#6 LA Central`), quien SÍ debe recibir los reportes de su tienda.
 *     3. **Eliseo** (`eliseo@tacosgavilan.com`)
 *   - **Directiva Operativa de Food Cost (`FOOD_COST_LEADERSHIP_CC`)**:
 *     Únicamente `roberto@tacosgavilan.com` y `gonzalo@tacosgavilan.com` (con `carlos@tacosgavilan.com` en
 *     `To` o `BCC` institucional según corresponda al flujo).
 *   - **Aislamiento de Módulos No-Food-Cost**:
 *     Esta política NO modifica `DEFAULT_LEADERSHIP_CC` en `lib/ronos-email.ts` (RONOS/RRHH), ni
 *     `/api/cron/report-breaks` (Breaks Toast), ni `lib/maintenance-email.ts` (Mantenimiento), ni
 *     `lib/supplier-price-email.ts` (Radar de Precios Viele & Sons), donde Contabilidad/RRHH mantienen su alcance.
 *
 * @dataFlow
 *   Importado por:
 *   - `lib/inventory/sobrantes-executive-email.ts`
 *   - `lib/inventory/portion-control-alerts.ts`
 *   - `lib/inventory/portion-discipline-policy.ts`
 *   - `lib/inventory/manager-portion-alerts-email.ts`
 *   - `lib/inventory/store-portion-coaching-email.ts`
 *   - `lib/inventory/missing-meat-modifier-alerts.ts`
 *
 * @notes
 *   - Reutiliza únicamente `canonicalizeCorporateEmail` de `lib/email-recipient-guard.ts` para evitar
 *     dependencias circulares.
 */

import { canonicalizeCorporateEmail } from '@/lib/email-recipient-guard'

export const FOOD_COST_ROBERTO_EMAIL = 'roberto@tacosgavilan.com'
export const FOOD_COST_GONZALO_EMAIL = 'gonzalo@tacosgavilan.com'
export const FOOD_COST_CARLOS_EMAIL = 'carlos@tacosgavilan.com'

/**
 * Caso oficial en nuestro sistema Basecamp (`All Locations`) donde están publicados los 4 videos
 * oficiales de porcionado (1.5 oz, 6 oz, Frijol 4 oz y Arroz 6 oz).
 */
export const BASECAMP_PORTION_VIDEOS_PROJECT_BC_ID = '21853276'
export const BASECAMP_PORTION_VIDEOS_TODO_ID = 'a0482874-b0d9-4dc8-8b21-54fe023a2fbb'
export const BASECAMP_PORTION_VIDEOS_CASE_TITLE =
  'Nuevo sistema de monitoreo diario de consumo de carnes y videos oficiales de porcionado'

export function buildBasecampPortionVideosUrl(appBaseUrl: string): string {
  const cleanBase = String(appBaseUrl || '').replace(/\/+$/, '')
  return `${cleanBase}/basecamp?project=${BASECAMP_PORTION_VIDEOS_PROJECT_BC_ID}&tool=todos&todoId=${BASECAMP_PORTION_VIDEOS_TODO_ID}`
}

/**
 * Correos estrictamente excluidos de TODOS los reportes, resúmenes y alertas de Food Cost / Porciones.
 * Nota: `erik@tacosgavilan.com` (Erick Martinez, Manager de LA Central) NO está excluido.
 */
export const FOOD_COST_EXCLUDED_EMAILS: ReadonlySet<string> = new Set([
  'raquel@tacosgavilan.com',
  'erick@tacosgavilan.com',
  'eliseo@tacosgavilan.com',
])

/**
 * Directiva autorizada para copias (`CC`) de reportes y escalamientos de Food Cost / Control de Porciones.
 */
export const FOOD_COST_LEADERSHIP_CC: readonly string[] = [
  FOOD_COST_ROBERTO_EMAIL,
  FOOD_COST_GONZALO_EMAIL,
] as const

/**
 * Directiva autorizada para escalamiento de Baja Obligatoria (Strike #3) en Control de Porciones.
 */
export const FOOD_COST_DIRECTIVA_EXPULSION_EMAILS: readonly string[] = [
  FOOD_COST_ROBERTO_EMAIL,
  FOOD_COST_GONZALO_EMAIL,
  FOOD_COST_CARLOS_EMAIL,
] as const

/**
 * Devuelve `true` si el correo pertenece a una persona excluida de reportes de Food Cost
 * (`raquel@`, `erick@`, `eliseo@`).
 */
export function isExcludedFromFoodCostEmails(raw?: string | null): boolean {
  const clean = canonicalizeCorporateEmail(raw)
  if (!clean) return false
  return FOOD_COST_EXCLUDED_EMAILS.has(clean)
}

/**
 * Normaliza, deduplica y filtra una lista de correos para cualquier despacho de Food Cost:
 * - Elimina vacíos y duplicados (case-insensitive).
 * - Excluye obligatoriamente `FOOD_COST_EXCLUDED_EMAILS` (`raquel@`, `erick@`, `eliseo@`).
 * - Excluye opcionalmente correos adicionales indicados en `excludeEmails` (ej. correos ya presentes en `To`).
 */
export function sanitizeFoodCostRecipientList(
  emails: Array<string | null | undefined>,
  excludeEmails: Array<string | null | undefined> = []
): string[] {
  const excluded = new Set<string>(FOOD_COST_EXCLUDED_EMAILS)
  for (const rawEx of excludeEmails) {
    const cleanEx = canonicalizeCorporateEmail(rawEx)
    if (cleanEx) excluded.add(cleanEx)
  }

  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of emails) {
    const clean = canonicalizeCorporateEmail(raw)
    if (!clean || !clean.includes('@') || excluded.has(clean) || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}
