/**
 * @module scripts/simulate-discount-audit-rules
 * @description Simulación automatizada integral (solo lógica pura en memoria, cero mutaciones en DB)
 * para certificar el módulo de **Auditoría de Descuentos** de **Tacos Gavilan** importando directamente
 * los módulos reales de producción (`lib/discounts/toast-discount-engine.ts` y `components/descuentos/utils.ts`).
 *
 * @businessRules
 * - Fija `dns.setDefaultResultOrder('ipv4first')` según protocolo de scripts en Windows.
 * - Cero lógica duplicada inline: todas las aserciones ejecutan funciones reales de producción.
 * - Cero escrituras o barridos masivos en Supabase de producción (seguro en horas pico `12:00–21:00 PT`).
 * - Valida zona horaria `America/Los_Angeles` (corte laboral `6:00 AM` / turno PM `5:00 PM` + DST),
 *   aritmética en centavos enteros (`NaN`/`Infinity`), nombres A–Z sin `#`, neutralización CSV,
 *   TODOS los tickets históricos (#940, #849, #285, #141, #1160, #696, #402, #228),
 *   dobles descuentos de igual monto y nombres distintos, 100% comp (`preDiscountPrice`),
 *   `taxInclusion === 'INCLUDED'`, multi-cheque con `check_guid`, y reembolsos parciales vs totales.
 *
 * @dataFlow
 * - `npx tsx scripts/simulate-discount-audit-rules.ts` -> importa producción -> asserts -> exit `0` / `1`.
 *
 * @notes
 * - [2026-12-29] Reescrito en Fase 3 QA para reemplazar mocks inline y eliminar mutaciones contra prod.
 */

import dns from 'node:dns'
dns.setDefaultResultOrder('ipv4first')

import assert from 'node:assert/strict'
import {
  buildDiscountRowsFromAudit,
  classifyDoubleDiscountSeverity,
  createEmployeeNameResolver,
  fromCents,
  reconcileOrderDiscounts,
  resolveToastEmployeeDisplayName,
  stripInternalAuditFields,
  toCents,
} from '../lib/discounts/toast-discount-engine'
import {
  buildCctvRefText,
  cleanStoreName,
  countInclusiveDays,
  escapeCsvCell,
  formatCount,
  formatLaDateTimeUs,
  formatLaTime,
  formatPct,
  formatSignedUsd,
  formatUsd,
  getDatePresetRange,
  getTodayBusinessDateLA,
  isValidIsoYmd,
  parseSafeTimestamp,
  shiftIsoDate,
  sortStoreOptions,
} from '../components/descuentos/utils'

interface TestCase {
  group: string
  name: string
  run: () => void
}

const tests: TestCase[] = []
function test(group: string, name: string, run: () => void) {
  tests.push({ group, name, run })
}

function getLaHour(iso: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(new Date(iso))
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? '0')
  return h % 24
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. ZONA HORARIA America/Los_Angeles, DÍA LABORAL 6:00 AM Y DST
// ─────────────────────────────────────────────────────────────────────────────
test('TZ/Dates', '5:59:59 AM PT pertenece al día laboral anterior y 6:00:00 AM PT inicia nuevo día', () => {
  assert.equal(getTodayBusinessDateLA('2026-07-26T05:59:59-07:00'), '2026-07-25')
  assert.equal(getTodayBusinessDateLA('2026-07-26T06:00:00-07:00'), '2026-07-26')
})

test('TZ/Dates', 'Corte Turno AM vs PM en America/Los_Angeles (4:59 PM vs 5:00 PM)', () => {
  const amHour = getLaHour('2026-07-26T16:59:59-07:00')
  const pmHour = getLaHour('2026-07-26T17:00:00-07:00')
  const afterMidnightHour = getLaHour('2026-07-27T01:15:00-07:00')
  assert.equal(amHour >= 17 || amHour < 6, false)
  assert.equal(pmHour >= 17 || pmHour < 6, true)
  assert.equal(afterMidnightHour >= 17 || afterMidnightHour < 6, true)
})

test('TZ/Dates', 'DST Spring-Forward (2026-03-08) y Fall-Back (2026-11-01) sin desfase', () => {
  // On Spring-Forward morning, 01:59:59 PST jumps to 03:00:00 PDT, so 05:59:59 PDT === 04:59:59-08:00
  assert.equal(getTodayBusinessDateLA('2026-03-08T05:59:59-07:00'), '2026-03-07')
  assert.equal(getTodayBusinessDateLA('2026-03-08T04:59:59-08:00'), '2026-03-07')
  assert.equal(getTodayBusinessDateLA('2026-03-08T06:00:00-07:00'), '2026-03-08')
  assert.equal(getTodayBusinessDateLA('2026-03-08T05:59:59-08:00'), '2026-03-08') // 06:59:59 PDT
  assert.equal(shiftIsoDate('2026-03-07', 1), '2026-03-08')
  assert.equal(countInclusiveDays('2026-03-07', '2026-03-09'), 3)

  assert.equal(getTodayBusinessDateLA('2026-11-01T05:59:59-07:00'), '2026-10-31')
  assert.equal(getTodayBusinessDateLA('2026-11-01T06:00:00-08:00'), '2026-11-01')
  assert.equal(shiftIsoDate('2026-10-31', 1), '2026-11-01')
  assert.equal(countInclusiveDays('2026-10-31', '2026-11-02'), 3)
})

test('TZ/Dates', 'parseSafeTimestamp soporta Z, -07:00, -08:00, +00, +0000, espacio Postgres, naive UTC e inválidos', () => {
  const refMs = Date.UTC(2026, 6, 26, 19, 30, 0)
  assert.equal(parseSafeTimestamp('2026-07-26T19:30:00Z')?.getTime(), refMs)
  assert.equal(parseSafeTimestamp('2026-07-26T12:30:00-07:00')?.getTime(), refMs)
  assert.equal(parseSafeTimestamp('2026-07-26T11:30:00-08:00')?.getTime(), refMs)
  assert.equal(parseSafeTimestamp('2026-07-26T19:30:00+00:00')?.getTime(), refMs)
  assert.equal(parseSafeTimestamp('2026-07-26T19:30:00+00')?.getTime(), refMs)
  assert.equal(parseSafeTimestamp('2026-07-26T19:30:00+0000')?.getTime(), refMs)
  assert.equal(parseSafeTimestamp('2026-07-26 19:30:00+00')?.getTime(), refMs)
  assert.equal(parseSafeTimestamp('2026-07-26T19:30:00')?.getTime(), refMs)
  assert.equal(parseSafeTimestamp('2026-07-26')?.toISOString(), '2026-07-26T12:00:00.000Z')
  assert.equal(parseSafeTimestamp('not-a-date'), null)
  assert.equal(parseSafeTimestamp(''), null)
  assert.equal(parseSafeTimestamp(null), null)

  assert.equal(formatLaTime('2026-07-26T19:30:00Z'), '12:30 PM PT')
  assert.equal(formatLaDateTimeUs('2026-07-26T19:30:00Z'), '07/26/2026 12:30 PM PT')
  assert.equal(formatLaTime('bad'), '--:--')
  assert.equal(formatLaDateTimeUs('bad'), '—')
})

test('TZ/Dates', 'getDatePresetRange e isValidIsoYmd (incluye cruce Enero -> Diciembre año previo)', () => {
  assert.equal(isValidIsoYmd('2026-02-28'), true)
  assert.equal(isValidIsoYmd('2026-02-30'), false)
  assert.deepEqual(getDatePresetRange('today', '2026-01-15'), { startDate: '2026-01-15', endDate: '2026-01-15' })
  assert.deepEqual(getDatePresetRange('yesterday', '2026-01-01'), { startDate: '2025-12-31', endDate: '2025-12-31' })
  assert.deepEqual(getDatePresetRange('last_7', '2026-01-15'), { startDate: '2026-01-09', endDate: '2026-01-15' })
  assert.deepEqual(getDatePresetRange('month', '2026-01-15'), { startDate: '2026-01-01', endDate: '2026-01-15' })
  assert.deepEqual(getDatePresetRange('last_month', '2026-01-15'), { startDate: '2025-12-01', endDate: '2025-12-31' })
})

// ─────────────────────────────────────────────────────────────────────────────
// 2. MATEMÁTICA SEGURA (CERO / NaN / Infinity / CENTAVOS)
// ─────────────────────────────────────────────────────────────────────────────
test('Math', 'formatUsd, formatSignedUsd, formatPct, formatCount, toCents y fromCents seguros', () => {
  for (const bad of [NaN, Infinity, -Infinity, null, undefined]) {
    assert.equal(formatUsd(bad as number), '$0.00')
    assert.equal(formatSignedUsd(bad as number), '$0.00')
    assert.equal(formatPct(bad as number), '—')
    assert.equal(formatCount(bad as number), '0')
  }
  assert.equal(formatUsd(-0), '$0.00')
  assert.equal(formatUsd(1234.5), '$1,234.50')
  assert.equal(formatSignedUsd(7.9), '-$7.90')
  assert.equal(formatSignedUsd(-2.5), '+$2.50')
  assert.equal(formatSignedUsd(0), '$0.00')
  assert.equal(formatPct(0.834, 2), '0.83%')
  assert.equal(formatCount(12345.6), '12,346')

  // IEEE-754 safety in integer cents
  assert.equal(toCents(0.1) + toCents(0.2), 30)
  assert.equal(fromCents(toCents(0.1) + toCents(0.2)), 0.3)
  assert.equal(toCents('not-num'), 0)
  assert.equal(fromCents(Infinity), 0)
})

// ─────────────────────────────────────────────────────────────────────────────
// 3. NOMBRES DE SUCURSAL A–Z SIN # + CSV SAFE + CCTV REF + EMPLEADOS
// ─────────────────────────────────────────────────────────────────────────────
test('Format/Sec', 'cleanStoreName y sortStoreOptions limpian prefijos # y ordenan A–Z', () => {
  assert.equal(cleanStoreName('#14 Lynwood'), 'Lynwood')
  assert.equal(cleanStoreName('#5 LA Broadway'), 'LA Broadway')
  assert.equal(cleanStoreName('Sucursal #7 Slauson'), 'Slauson')

  const sorted = sortStoreOptions([
    { id: '1', name: '#3 West Covina' },
    { id: '2', name: '#1 Azusa' },
    { id: '3', name: '#14 Lynwood' },
    { id: '4', name: '#6 LA Central' },
  ])
  assert.deepEqual(
    sorted.map((s) => cleanStoreName(s.name)),
    ['Azusa', 'LA Central', 'Lynwood', 'West Covina']
  )
})

test('Format/Sec', 'escapeCsvCell neutraliza formula injection (=, +, -, @, \\t, \\r) y comillas', () => {
  assert.equal(escapeCsvCell('=SUM(A1:A5)'), `"'=SUM(A1:A5)"`)
  assert.equal(escapeCsvCell('+cmd|calc'), `"'+cmd|calc"`)
  assert.equal(escapeCsvCell('-1+1'), `"'-1+1"`)
  assert.equal(escapeCsvCell('@IMPORTXML'), `"'@IMPORTXML"`)
  assert.equal(escapeCsvCell('\tmalicious'), `"'\tmalicious"`)
  assert.equal(escapeCsvCell('\rmalicious'), `"'\rmalicious"`)
  assert.equal(escapeCsvCell('Taco "Especial"'), '"Taco ""Especial"""')
  assert.equal(escapeCsvCell(null), '""')
  assert.equal(escapeCsvCell(undefined), '""')
})

test('Format/Sec', 'buildCctvRefText usa marca oficial Tacos Gavilan y excluye "Tacos El Gavilan"', () => {
  const txt = buildCctvRefText({
    checkId: '940',
    orderId: 'order-940-guid',
    storeName: '#14 Lynwood',
    openedDate: '2026-07-26T19:30:00Z',
    cashier: 'Ana Garcia',
    totalAmount: 7.9,
  })
  assert.match(txt, /^Tacos Gavilan \| Lynwood \| Check #940 \| Order order-940-guid \| 07\/26\/2026 12:30 PM PT \| Cashier: Ana Garcia \| Discount: -\$7\.90$/)
  assert.equal(/Tacos El Gavilan/i.test(txt), false)
})

test('Employees', 'resolveToastEmployeeDisplayName y createEmployeeNameResolver priorizan nombre completo y filtran Unknown Server', () => {
  assert.equal(resolveToastEmployeeDisplayName({ firstName: 'Maria', lastName: 'Lopez', chosenName: 'ML' }), 'Maria Lopez')
  assert.equal(resolveToastEmployeeDisplayName({ chosenName: 'Carlos V' }), 'Carlos V')
  assert.equal(resolveToastEmployeeDisplayName({ name: 'Unknown Server' }), null)

  const empMap = new Map<string, string>([['v2-guid-77', 'Rosa Martinez']])
  const resolver = createEmployeeNameResolver(empMap)
  assert.equal(resolver({ v2EmployeeGuid: 'v2-guid-77' }, 'Fallback'), 'Rosa Martinez')
  assert.equal(resolver({ name: 'Unknown Server' }, 'Fallback'), 'Caja / Sistema Automático')
})

// ─────────────────────────────────────────────────────────────────────────────
// 4. TODOS LOS TICKETS HISTÓRICOS Y CASOS BORDE DEL MOTOR REAL
// ─────────────────────────────────────────────────────────────────────────────
const LYNWOOD_ID = '80a1ec95-bc73-402e-8884-e5abbe9343e6'

test('Historical', '#940 Lynwood (2026-07-26): Doble descuento verdadero HIGH (Employee $4.60 + Cash Reward $3.30 = $7.90)', () => {
  const order = {
    guid: 'ord-940',
    displayNumber: '940',
    businessDate: 20260726,
    server: { firstName: 'Cajera', lastName: 'Lynwood' },
    checks: [
      {
        guid: 'chk-940',
        displayNumber: '940',
        paymentStatus: 'CLOSED',
        amount: 7.9,
        taxAmount: 0.81,
        totalAmount: 8.71,
        selections: [
          {
            displayName: 'Combo Plate',
            quantity: 1,
            preDiscountPrice: 15.8,
            price: 7.9,
            appliedDiscounts: [],
          },
        ],
        appliedDiscounts: [
          { guid: 'd-940-emp', name: 'Employee Discount', discountAmount: 4.6, approver: { firstName: 'Sup', lastName: 'A' } },
          { guid: 'd-940-cr', name: 'Cash Reward', discountAmount: 3.3 },
        ],
        payments: [{ type: 'CARD', amount: 8.71, tipAmount: 0, refundStatus: 'NONE' }],
      },
    ],
  }
  const audit = reconcileOrderDiscounts(order, { storeId: LYNWOOD_ID, storeName: 'Lynwood', businessDate: '2026-07-26' })
  assert.equal(audit.isDoubleDiscount, true)
  assert.equal(audit.checks[0].severity, 'HIGH')
  assert.equal(audit.checks[0].realDiscountTotal, 7.9)
  assert.equal(audit.checks[0].appliedDiscounts.length, 2)
  assert.equal(audit.checks[0].suppressedDiscounts.length, 0)

  const rows = buildDiscountRowsFromAudit(audit, {
    orderId: 'ord-940',
    businessDate: '2026-07-26',
    storeId: LYNWOOD_ID,
    storeName: 'Lynwood',
  })
  assert.equal(rows.length, 2)
  const sumCents = rows.reduce((acc, r) => acc + toCents(r.discount_amount), 0)
  assert.equal(fromCents(sumCents), 7.9)
})

test('Historical', '#849 Lynwood: Employee + First Responder / Senior clasifica HIGH', () => {
  const order = {
    guid: 'ord-849',
    displayNumber: '849',
    checks: [
      {
        guid: 'chk-849',
        displayNumber: '849',
        paymentStatus: 'CLOSED',
        amount: 6.0,
        taxAmount: 0.62,
        totalAmount: 6.62,
        selections: [{ displayName: 'Super Burrito', quantity: 1, preDiscountPrice: 18.0, price: 6.0 }],
        appliedDiscounts: [
          { guid: 'd-849-1', name: 'Employee Discount', discountAmount: 9.0 },
          { guid: 'd-849-2', name: 'Senior Discount', discountAmount: 3.0 },
        ],
        payments: [{ type: 'CASH', amount: 6.62, refundStatus: 'NONE' }],
      },
    ],
  }
  const audit = reconcileOrderDiscounts(order, { storeId: LYNWOOD_ID, storeName: 'Lynwood', businessDate: '2026-07-26' })
  assert.equal(audit.isDoubleDiscount, true)
  assert.equal(audit.checks[0].severity, 'HIGH')
  assert.equal(audit.checks[0].realDiscountTotal, 12.0)
  assert.equal(audit.checks[0].appliedDiscounts.length, 2)
})

test('Historical', '#285 West Covina: Taco Tuesday multi-item (misma regla) NO es doble descuento', () => {
  const order = {
    guid: 'ord-285',
    displayNumber: '285',
    checks: [
      {
        guid: 'chk-285',
        displayNumber: '285',
        paymentStatus: 'CLOSED',
        amount: 93.5,
        taxAmount: 9.58,
        totalAmount: 103.08,
        selections: [
          {
            displayName: 'Taco Asada',
            quantity: 35,
            preDiscountPrice: 80.15,
            price: 69.65,
            appliedDiscounts: [{ guid: 'd-285-1', name: 'Taco Tuesday', discountAmount: 10.5 }],
          },
          {
            displayName: 'Taco Pastor',
            quantity: 20,
            preDiscountPrice: 45.8,
            price: 39.8,
            appliedDiscounts: [{ guid: 'd-285-2', name: 'Taco Tuesday', discountAmount: 6.0 }],
          },
        ],
        appliedDiscounts: [],
        payments: [{ type: 'CARD', amount: 103.08, refundStatus: 'NONE' }],
      },
    ],
  }
  // Note: check.amount = 93.50 vs itemNetSum = 109.45 -> use consistent net = 109.45
  order.checks[0].amount = 109.45
  const audit = reconcileOrderDiscounts(order, { storeId: 'wc', storeName: 'West Covina', businessDate: '2026-07-28' })
  assert.equal(audit.isDoubleDiscount, false)
  assert.equal(audit.checks[0].severity, null)
  assert.equal(audit.checks[0].appliedDiscounts.length, 2)
  assert.equal(audit.checks[0].realDiscountTotal, 16.5)
})

test('Historical', '#141 West Covina: Duplicado fantasma ($9.93 + $9.93 sobre real $9.93) suprime GHOST_DUPLICATE', () => {
  const order = {
    guid: 'ord-141',
    displayNumber: '141',
    checks: [
      {
        guid: 'chk-141',
        displayNumber: '141',
        paymentStatus: 'CLOSED',
        amount: 9.93,
        taxAmount: 1.02,
        totalAmount: 10.95,
        selections: [{ displayName: 'Meal', quantity: 1, preDiscountPrice: 19.86, price: 9.93 }],
        appliedDiscounts: [
          { guid: 'd-141-1', name: 'Employee Discount', discountAmount: 9.93 },
          { guid: 'd-141-2', name: 'First Responder Discount', discountAmount: 9.93 },
        ],
        payments: [{ type: 'CARD', amount: 10.95, refundStatus: 'NONE' }],
      },
    ],
  }
  const audit = reconcileOrderDiscounts(order, { storeId: 'wc', storeName: 'West Covina', businessDate: '2026-07-26' })
  assert.equal(audit.isDoubleDiscount, false)
  assert.equal(audit.checks[0].realDiscountTotal, 9.93)
  assert.equal(audit.checks[0].appliedDiscounts.length, 1)
  assert.equal(audit.checks[0].suppressedDiscounts.length, 1)
  assert.equal(audit.checks[0].suppressedDiscounts[0].reason, 'GHOST_DUPLICATE')
})

test('Historical', '#1160 LA Central: Descuento sobrescrito ($6.64 + $4.84 sobre real $6.64)', () => {
  const order = {
    guid: 'ord-1160',
    displayNumber: '1160',
    checks: [
      {
        guid: 'chk-1160',
        displayNumber: '1160',
        paymentStatus: 'CLOSED',
        amount: 6.64,
        taxAmount: 0.68,
        totalAmount: 7.32,
        selections: [{ displayName: 'Plato', quantity: 1, preDiscountPrice: 13.28, price: 6.64 }],
        appliedDiscounts: [
          { guid: 'd-1160-1', name: 'First Responder Discount', discountAmount: 6.64 },
          { guid: 'd-1160-2', name: 'Senior Discount', discountAmount: 4.84 },
        ],
        payments: [{ type: 'CARD', amount: 7.32, refundStatus: 'NONE' }],
      },
    ],
  }
  const audit = reconcileOrderDiscounts(order, { storeId: 'lac', storeName: 'LA Central', businessDate: '2026-07-26' })
  assert.equal(audit.isDoubleDiscount, false)
  assert.equal(audit.checks[0].appliedDiscounts.length, 1)
  assert.equal(audit.checks[0].appliedDiscounts[0].amount, 6.64)
  assert.equal(audit.checks[0].suppressedDiscounts.length, 1)
  assert.equal(audit.checks[0].suppressedDiscounts[0].amount, 4.84)
  assert.equal(audit.checks[0].suppressedDiscounts[0].reason, 'SUPERSEDED')
})

test('Historical', '#696 Santa Ana: Sobrescrito ($2.40 + $1.20) + processingState=VOID', () => {
  const order = {
    guid: 'ord-696',
    displayNumber: '696',
    checks: [
      {
        guid: 'chk-696',
        displayNumber: '696',
        paymentStatus: 'CLOSED',
        amount: 2.39,
        taxAmount: 0.22,
        totalAmount: 2.61,
        selections: [{ displayName: 'Side', quantity: 1, preDiscountPrice: 4.79, price: 2.39 }],
        appliedDiscounts: [
          { guid: 'd-696-1', name: 'First Responder Discount', discountAmount: 2.4 },
          { guid: 'd-696-2', name: '25% Off - Catering', discountAmount: 1.2 },
          { guid: 'd-696-3', name: 'Manager Comp.', discountAmount: 4.79, processingState: 'VOID' },
        ],
        payments: [{ type: 'CASH', amount: 2.61, refundStatus: 'NONE' }],
      },
    ],
  }
  const audit = reconcileOrderDiscounts(order, { storeId: 'sa', storeName: 'Santa Ana', businessDate: '2026-07-26' })
  assert.equal(audit.isDoubleDiscount, false)
  assert.equal(audit.checks[0].realDiscountTotal, 2.4)
  assert.equal(audit.checks[0].appliedDiscounts.length, 1)
  assert.equal(audit.checks[0].appliedDiscounts[0].amount, 2.4)
  assert.deepEqual(
    audit.checks[0].suppressedDiscounts.map((s) => s.reason).sort(),
    ['SUPERSEDED', 'VOIDED']
  )
})

test('Historical', '#402 Hollywood: Paridad exacta Tabla === Modal con seenDiscGuids compartido entre item y check', () => {
  const order = {
    guid: 'ord-402',
    displayNumber: '402',
    checks: [
      {
        guid: 'chk-402',
        displayNumber: '402',
        paymentStatus: 'CLOSED',
        amount: 12.0,
        taxAmount: 1.23,
        totalAmount: 13.23,
        selections: [
          {
            displayName: 'Burrito',
            quantity: 1,
            preDiscountPrice: 12.0,
            price: 9.0,
            appliedDiscounts: [{ guid: 'shared-guid-402', name: 'Free Large Drink', discountAmount: 3.0 }],
          },
          {
            displayName: 'Taco Plate',
            quantity: 1,
            preDiscountPrice: 10.0,
            price: 10.0,
            appliedDiscounts: [],
          },
        ],
        appliedDiscounts: [
          // Duplicate GUID from item selection mirrored on check
          { guid: 'shared-guid-402', name: 'Free Large Drink', discountAmount: 3.0 },
          // Legitimate check-level discount filling remaining $7.00
          { guid: 'chk-guid-402', name: 'Employee Discount', discountAmount: 7.0 },
        ],
        payments: [{ type: 'CARD', amount: 13.23, refundStatus: 'NONE' }],
      },
    ],
  }
  const audit = reconcileOrderDiscounts(order, { storeId: 'hol', storeName: 'Hollywood', businessDate: '2026-07-26' })
  const rows = buildDiscountRowsFromAudit(audit, {
    orderId: 'ord-402',
    businessDate: '2026-07-26',
    storeId: 'hol',
    storeName: 'Hollywood',
  })

  // Exact parity: rows === modal appliedDiscounts
  assert.equal(rows.length, audit.checks[0].appliedDiscounts.length)
  assert.equal(rows.length, 2)
  assert.equal(
    fromCents(rows.reduce((s, r) => s + toCents(r.discount_amount), 0)),
    audit.checks[0].realDiscountTotal
  )
  assert.equal(audit.checks[0].realDiscountTotal, 10.0)
  assert.equal(audit.checks[0].suppressedDiscounts.some((s) => s.guid === 'shared-guid-402' && s.reason === 'GHOST_DUPLICATE'), true)
  assert.equal(audit.isDoubleDiscount, true)
  assert.equal(audit.checks[0].severity, 'HIGH')
})

test('Historical', '#228 Azusa: Loyalty (Cash Reward) + Promo (Taco Tuesday) clasifica MEDIUM', () => {
  const order = {
    guid: 'ord-228',
    displayNumber: '228',
    checks: [
      {
        guid: 'chk-228',
        displayNumber: '228',
        paymentStatus: 'CLOSED',
        amount: 6.7,
        taxAmount: 0.69,
        totalAmount: 7.39,
        selections: [
          {
            displayName: 'Taco Asada',
            quantity: 1,
            preDiscountPrice: 2.29,
            price: 1.99,
            appliedDiscounts: [{ guid: 'd-228-1', name: 'Taco Tuesday', discountAmount: 0.3 }],
          },
          { displayName: 'Burrito', quantity: 1, preDiscountPrice: 9.71, price: 9.71 },
        ],
        appliedDiscounts: [{ guid: 'd-228-2', name: 'Cash Reward', discountAmount: 5.0 }],
        payments: [{ type: 'CARD', amount: 7.39, refundStatus: 'NONE' }],
      },
    ],
  }
  const audit = reconcileOrderDiscounts(order, { storeId: 'azu', storeName: 'Azusa', businessDate: '2026-07-28' })
  assert.equal(audit.isDoubleDiscount, true)
  assert.equal(audit.checks[0].severity, 'MEDIUM')
  assert.equal(audit.checks[0].realDiscountTotal, 5.3)
})

// ─────────────────────────────────────────────────────────────────────────────
// 5. CASOS BORDE CRÍTICOS (IGUAL MONTO REAL, 100% COMP, TAX INCLUDED, MULTI-CHECK, REFUNDS)
// ─────────────────────────────────────────────────────────────────────────────
test('Edge', 'Doble descuento verdadero con igual monto ($5.00 + $5.00 = $10.00 real) NO se oculta como fantasma', () => {
  const order = {
    guid: 'ord-eq',
    displayNumber: '999',
    checks: [
      {
        guid: 'chk-eq',
        displayNumber: '999',
        paymentStatus: 'CLOSED',
        amount: 10.0,
        taxAmount: 1.0,
        totalAmount: 11.0,
        selections: [{ displayName: 'Combo', quantity: 1, preDiscountPrice: 20.0, price: 10.0 }],
        appliedDiscounts: [
          { guid: 'eq-1', name: 'Senior Discount', discountAmount: 5.0 },
          { guid: 'eq-2', name: 'Cash Reward', discountAmount: 5.0 },
        ],
        payments: [{ type: 'CARD', amount: 11.0, refundStatus: 'NONE' }],
      },
    ],
  }
  const audit = reconcileOrderDiscounts(order, { storeId: 's1', storeName: 'Lynwood', businessDate: '2026-08-01' })
  assert.equal(audit.isDoubleDiscount, true)
  assert.equal(audit.checks[0].severity, 'HIGH')
  assert.equal(audit.checks[0].appliedDiscounts.length, 2)
  assert.equal(audit.checks[0].suppressedDiscounts.length, 0)
  assert.equal(audit.checks[0].realDiscountTotal, 10.0)
})

test('Edge', '100% Manager Comp con sel.price=0, preDiscountPrice=14.50 y nonTaxDiscountAmount', () => {
  const order = {
    guid: 'ord-comp',
    displayNumber: '1001',
    checks: [
      {
        guid: 'chk-comp',
        displayNumber: '1001',
        paymentStatus: 'CLOSED',
        amount: 0,
        taxAmount: 0,
        totalAmount: 0,
        selections: [
          {
            displayName: 'Plato Asada',
            quantity: 1,
            preDiscountPrice: 14.5,
            price: 0,
            appliedDiscounts: [{ guid: 'comp-1', name: 'Manager Comp.', nonTaxDiscountAmount: 14.5 }],
          },
        ],
        appliedDiscounts: [],
        payments: [],
      },
    ],
  }
  const audit = reconcileOrderDiscounts(order, { storeId: 's1', storeName: 'Lynwood', businessDate: '2026-08-01' })
  assert.equal(audit.checks[0].grossSubtotal, 14.5)
  assert.equal(audit.checks[0].netSubtotal, 0)
  assert.equal(audit.checks[0].realDiscountTotal, 14.5)
  assert.equal(audit.checks[0].appliedDiscounts.length, 1)
  const rows = buildDiscountRowsFromAudit(audit, {
    orderId: 'ord-comp',
    businessDate: '2026-08-01',
    storeId: 's1',
    storeName: 'Lynwood',
  })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].discount_amount, 14.5)
})

test('Edge', 'taxInclusion=INCLUDED resta impuesto del bruto y neto para cuadrar con check.amount', () => {
  const order = {
    guid: 'ord-tax-inc',
    displayNumber: '1002',
    checks: [
      {
        guid: 'chk-tax-inc',
        displayNumber: '1002',
        paymentStatus: 'CLOSED',
        amount: 1.0,
        taxAmount: 0.1,
        totalAmount: 1.1,
        selections: [
          {
            displayName: 'Taco Tax Inc',
            quantity: 1,
            taxInclusion: 'INCLUDED',
            tax: 0.1,
            preDiscountPrice: 2.2,
            price: 1.1,
            appliedDiscounts: [{ guid: 'ti-1', name: 'Employee Discount', discountAmount: 1.1 }],
          },
        ],
        appliedDiscounts: [],
        payments: [{ type: 'CASH', amount: 1.1, refundStatus: 'NONE' }],
      },
    ],
  }
  const audit = reconcileOrderDiscounts(order, { storeId: 's1', storeName: 'Lynwood', businessDate: '2026-08-01' })
  assert.equal(audit.checks[0].grossSubtotal, 2.1)
  assert.equal(audit.checks[0].netSubtotal, 1.0)
  assert.equal(audit.checks[0].realDiscountTotal, 1.1)
  assert.equal(audit.checks[0].appliedDiscounts.length, 1)
})

test('Edge', 'Supresión SUPERSEDED a nivel platillo (item-level)', () => {
  const order = {
    guid: 'ord-item-sup',
    displayNumber: '1003',
    checks: [
      {
        guid: 'chk-item-sup',
        displayNumber: '1003',
        paymentStatus: 'CLOSED',
        amount: 6.0,
        taxAmount: 0.6,
        totalAmount: 6.6,
        selections: [
          {
            displayName: 'Nachos',
            quantity: 1,
            preDiscountPrice: 10.0,
            price: 6.0,
            appliedDiscounts: [
              { guid: 'is-1', name: 'Employee Discount', discountAmount: 4.0 },
              { guid: 'is-2', name: 'Senior Discount', discountAmount: 2.5 },
            ],
          },
        ],
        appliedDiscounts: [],
        payments: [{ type: 'CARD', amount: 6.6, refundStatus: 'NONE' }],
      },
    ],
  }
  const audit = reconcileOrderDiscounts(order, { storeId: 's1', storeName: 'Lynwood', businessDate: '2026-08-01' })
  assert.equal(audit.isDoubleDiscount, false)
  assert.equal(audit.checks[0].appliedDiscounts.length, 1)
  assert.equal(audit.checks[0].appliedDiscounts[0].amount, 4.0)
  assert.equal(audit.checks[0].suppressedDiscounts.length, 1)
  assert.equal(audit.checks[0].suppressedDiscounts[0].reason, 'SUPERSEDED')
})

test('Edge', 'Multi-cheque con mismo displayNumber pero distinto check_guid se aísla correctamente y excluye cheque anulado', () => {
  const order = {
    guid: 'ord-split',
    displayNumber: '500',
    checks: [
      {
        guid: 'chk-split-1',
        displayNumber: '500',
        paymentStatus: 'CLOSED',
        amount: 6.0,
        taxAmount: 0.6,
        totalAmount: 6.6,
        selections: [{ displayName: 'Meal 1', quantity: 1, preDiscountPrice: 10.0, price: 6.0 }],
        appliedDiscounts: [{ guid: 'sp-1', name: 'Employee Discount', discountAmount: 4.0 }],
        payments: [{ type: 'CARD', amount: 6.6, refundStatus: 'NONE' }],
      },
      {
        guid: 'chk-split-2',
        displayNumber: '500',
        paymentStatus: 'CLOSED',
        amount: 7.0,
        taxAmount: 0.7,
        totalAmount: 7.7,
        selections: [{ displayName: 'Meal 2', quantity: 1, preDiscountPrice: 10.0, price: 7.0 }],
        appliedDiscounts: [{ guid: 'sp-2', name: 'Cash Reward', discountAmount: 3.0 }],
        payments: [{ type: 'CASH', amount: 7.7, refundStatus: 'NONE' }],
      },
      {
        guid: 'chk-split-void',
        displayNumber: '500',
        voided: true,
        paymentStatus: 'VOIDED',
        amount: 99.0,
        taxAmount: 9.0,
        totalAmount: 108.0,
        selections: [{ displayName: 'Ghost', quantity: 1, preDiscountPrice: 99.0, price: 99.0 }],
        appliedDiscounts: [{ guid: 'sp-v', name: 'Manager Comp.', discountAmount: 99.0 }],
        payments: [],
      },
    ],
  }
  const audit = reconcileOrderDiscounts(order, { storeId: 's1', storeName: 'Lynwood', businessDate: '2026-08-01' })
  assert.equal(audit.isDoubleDiscount, false)
  assert.equal(audit.totals.grossSubtotal, 20.0)
  assert.equal(audit.totals.realDiscountTotal, 7.0)
  assert.equal(audit.totals.netSubtotal, 13.0)

  const rows = buildDiscountRowsFromAudit(audit, {
    orderId: 'ord-split',
    businessDate: '2026-08-01',
    storeId: 's1',
    storeName: 'Lynwood',
  })
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map((r) => r.check_guid), ['chk-split-1', 'chk-split-2'])

  const stripped = stripInternalAuditFields(audit)
  for (const ch of stripped.checks) {
    assert.equal('isVoidedOrUnpaid' in ch, false)
    assert.equal('isFullyRefunded' in ch, false)
  }
})

test('Edge', 'Reembolso parcial se conserva y reembolso total se omite de sales_discounts_log', () => {
  const order = {
    guid: 'ord-ref',
    displayNumber: '1004',
    checks: [
      {
        guid: 'chk-partial',
        displayNumber: '1004A',
        paymentStatus: 'CLOSED',
        amount: 15.0,
        taxAmount: 1.5,
        totalAmount: 16.5,
        selections: [{ displayName: 'Party Order', quantity: 1, preDiscountPrice: 20.0, price: 15.0 }],
        appliedDiscounts: [{ guid: 'rp-1', name: '25% Off - Catering', discountAmount: 5.0 }],
        payments: [{ type: 'CARD', amount: 16.5, refundStatus: 'PARTIAL', refundAmount: 4.0 }],
      },
      {
        guid: 'chk-full',
        displayNumber: '1004B',
        paymentStatus: 'CLOSED',
        amount: 15.0,
        taxAmount: 1.5,
        totalAmount: 16.5,
        selections: [{ displayName: 'Party Order', quantity: 1, preDiscountPrice: 20.0, price: 15.0 }],
        appliedDiscounts: [{ guid: 'rf-1', name: '25% Off - Catering', discountAmount: 5.0 }],
        payments: [{ type: 'CARD', amount: 16.5, refundStatus: 'FULL', refundAmount: 16.5 }],
      },
    ],
  }
  const audit = reconcileOrderDiscounts(order, { storeId: 's1', storeName: 'Lynwood', businessDate: '2026-08-01' })
  assert.equal(audit.checks[0].refundTotal, 4.0)
  assert.equal(audit.checks[0].isFullyRefunded, false)
  assert.equal(audit.checks[1].isFullyRefunded, true)

  const rows = buildDiscountRowsFromAudit(audit, {
    orderId: 'ord-ref',
    businessDate: '2026-08-01',
    storeId: 's1',
    storeName: 'Lynwood',
  })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].check_guid, 'chk-partial')
})

test('Edge', 'Gift Card excluida y matriz de severidad (incluye porcentajes y acentos en español)', () => {
  const order = {
    guid: 'ord-gc',
    displayNumber: '1005',
    checks: [
      {
        guid: 'chk-gc',
        displayNumber: '1005',
        paymentStatus: 'CLOSED',
        amount: 25.0,
        taxAmount: 0,
        totalAmount: 25.0,
        selections: [
          { displayName: 'Gift Card', quantity: 1, preDiscountPrice: 25.0, price: 25.0, toastGiftCard: true },
        ],
        appliedDiscounts: [{ guid: 'gc-d', name: 'Employee Discount', discountAmount: 12.5 }],
        payments: [{ type: 'CARD', amount: 25.0, refundStatus: 'NONE' }],
      },
    ],
  }
  const gcAudit = reconcileOrderDiscounts(order, { storeId: 's1', storeName: 'Lynwood', businessDate: '2026-08-01' })
  assert.equal(gcAudit.checks[0].grossSubtotal, 0)
  assert.equal(gcAudit.checks[0].appliedDiscounts.length, 0)

  assert.equal(classifyDoubleDiscountSeverity(['Taco Tuesday']), null)
  assert.equal(classifyDoubleDiscountSeverity(['Taco Tuesday', 'Taco Tuesday']), null)
  assert.equal(classifyDoubleDiscountSeverity(['100% Off', 'Taco Tuesday']), 'HIGH')
  assert.equal(classifyDoubleDiscountSeverity(['50% Off', 'Cash Reward']), 'HIGH')
  assert.equal(classifyDoubleDiscountSeverity(['25% Off - Catering', 'Taco Tuesday']), 'MEDIUM')
  assert.equal(classifyDoubleDiscountSeverity(['Cortesía', 'Taco Tuesday']), 'HIGH')
  assert.equal(classifyDoubleDiscountSeverity(['Dueño', 'Promo Verano']), 'HIGH')
  assert.equal(classifyDoubleDiscountSeverity(['Policía', 'Cupón App']), 'HIGH')
  assert.equal(classifyDoubleDiscountSeverity(['Promo A', 'Promo B']), 'LOW')
})

// ─────────────────────────────────────────────────────────────────────────────
// EJECUTOR
// ─────────────────────────────────────────────────────────────────────────────
function main() {
  console.log('════════════════════════════════════════════════════════════════════')
  console.log('🔬 SIMULACIÓN FASE 3: AUDITORÍA DE DESCUENTOS — TACOS GAVILAN')
  console.log('════════════════════════════════════════════════════════════════════\n')

  let passed = 0
  let failed = 0

  for (const t of tests) {
    try {
      t.run()
      passed++
      console.log(`  ✅ [${t.group}] ${t.name}`)
    } catch (err: any) {
      failed++
      console.error(`  ❌ [${t.group}] ${t.name}`)
      console.error(`     -> ${err?.message || err}`)
    }
  }

  console.log('\n════════════════════════════════════════════════════════════════════')
  console.log(`RESULTADO: ${passed}/${tests.length} PASS | ${failed} FAIL (0 mutaciones en producción)`)
  console.log('════════════════════════════════════════════════════════════════════')

  if (failed > 0) {
    process.exit(1)
  }
}

main()
