/**
 * @module lib/gavilan-pos/register-layout
 * @description Configuración y lógica pura (client + server safe) de la pantalla de Caja de Gavilan POS.
 *              Define familias (pestañas), orden fijo de proteínas, matriz Proteína × Familia,
 *              grupos obligatorios (required modifiers), descuentos autorizados y utilidades del ticket
 *              (precio por línea, validación de obligatorios, agrupación por Plato/Bolsa, etiquetas de cocina).
 *
 * @businessRules
 * - **Basado en datos reales**: El orden de pestañas sale de 13.48M unidades vendidas en caja
 *   (For Here / To Go / Drive Thru / Phone) en `pmix_daily_cache` (349 días × 15 tiendas, validado 1:1 contra tickets).
 * - **Orden fijo de proteínas (muscle memory)**: Asada → Pastor → Pollo → Cabeza → Lengua → Carnitas → Buche → Chorizo,
 *   igual en TODAS las pestañas (los POS QSR — Simphony / NP6 — no mueven botones de posición).
 * - **Ocultos**: 13 variantes de Tripa descontinuadas permanentemente (`active = false`), `Test Item` (prueba de POS, no comida),
 *   14 separadores (reemplazados por la acción "Separador" / "Separar plato/bolsa") y `Empleado`/`Policia`
 *   (reemplazados por descuento autorizado con PIN de gerente).
 * - **"Más…"**: botones con < 0.15 unidades/día en toda la cadena (ej. Plato Jamón, Mulita Jamón, Full Flan).
 * - **Obligatorios**: Tortilla en Platos y Huevos (default Maíz 72.7%), Queso en Super Nachos (default "on the chips" 96.5%),
 *   estilo de huevo (Huevos Rancheros / Egg, sin default), 3 tacos en Taco Plate, 2 carnes + aguas (3/4/5/6 según tamaño) + 1 tortilla
 *   en Party Trays, 1 carne por libra en "2/6/12 lb Meat".
 * - **Descuentos Oficiales (Auditoría 12 meses 584,291 tickets + ToastWeb 15 sucursales)**:
 *   * Automático Martes: `TACO_TUESDAY` (`13.1%` ITEM -> `$2.29 -> $1.99` en los 9 tacos regulares exactos de ToastWeb).
 *   * Manuales por Platillo (`ITEM`): `SENIOR` (`15%`), `FREE_LARGE_DRINK` (`$3.59` fijo máx 1 unidad), `MANAGER_COMP_ITEM` (`100%`, motivo obligatorio).
 *   * Manuales por Cuenta (`CHECK`): `EMPLOYEE` (`50%`), `FIRST_RESPONDER` (`50%`), `CATERING_25` (`25%`), `MANAGER_COMP_CHECK` (`100%`, motivo obligatorio).
 *   * Lealtad acumulable (`nonExclusive: true`): `Cash Reward` (automático vía programa Loyalty, tope `$30.00`).
 *   * Sin PIN de gerente: todos se aplican directo bajo el nombre de la cajera activa y quedan auditados en `gavilan_pos_discount_approvals` + `gavilan_pos_orders`.
 *   * Excluidos definitivamente: `Buy One Get One`, `Buy Two Get One`, `Free Flan/Cheesecake Slice`, `Open %`/`Open $` de Rialto y descuentos con 0 usos.
 * - **Drive-Thru Condiments**: solo visibles en modo DRIVE-THRU (99.8% de su uso es Drive-Thru).
 *
 * @dataFlow
 * - `GET /api/gavilan-pos/register-catalog` → items reales (`toast_menu_items` In Store) + modificadores
 *   (`gavilan_pos_register_modifiers`) → `CashierRegister` usa estas utilidades para armar el ticket.
 * - El ticket (`RegisterCartLine[]`) se cobra con el flujo existente de `app/gavilan-pos/page.tsx` (`CREATE_ORDER`).
 *
 * @notes
 * - Archivo sin dependencias de Node.js para poder usarse en Client Components.
 * - Comparaciones de texto insensibles a acentos/mayúsculas (`normalizeText`), ej. "Piña" vs "Pina".
 */

export type PrepStation = 'PARRILLA' | 'LINEA' | 'TORTILLAS' | 'BEBIDAS' | 'NONE'
export type DiningMode = 'FOR HERE' | 'TO GO' | 'DRIVE-THRU'

export type RegisterFamilyKey =
    | 'tacos' | 'bebidas' | 'burritos' | 'tortas' | 'super_burritos' | 'sopes' | 'mulitas' | 'quesadillas'
    | 'sides' | 'super_mulitas' | 'super_quesadillas' | 'platos' | 'super_nachos' | 'postres' | 'desayunos'
    | 'catering' | 'dt_condiments'

export interface RegisterFamily {
    key: RegisterFamilyKey
    /** i18n key under gavilan_pos.register.families */
    labelKey: string
    /** Toast group names (after "In Store Menu > " / "In Store Drinks > ", without "(In Store)"), lowercase */
    toastGroups: string[]
    prepStation: PrepStation
    /** Tailwind classes (light mode, WCAG contrast with dark text) */
    tile: string
    accent: string
    driveThruOnly?: boolean
    /** Units sold by cashiers in 349 days (for documentation / ordering) */
    units349d: number
}

/** Ordered by real cashier volume (pmix_daily_cache, 349 days × 15 stores). */
export const REGISTER_FAMILIES: RegisterFamily[] = [
    { key: 'tacos', labelKey: 'tacos', toastGroups: ['tacos'], prepStation: 'PARRILLA', tile: 'bg-red-50 border-red-200', accent: 'bg-red-600', units349d: 6505698 },
    { key: 'bebidas', labelKey: 'bebidas', toastGroups: ['lg. fountain drinks', 'md. fountain drinks', 'misc. drinks'], prepStation: 'BEBIDAS', tile: 'bg-sky-50 border-sky-200', accent: 'bg-sky-600', units349d: 2539658 },
    { key: 'burritos', labelKey: 'burritos', toastGroups: ['burritos', 'pura carne burritos'], prepStation: 'LINEA', tile: 'bg-emerald-50 border-emerald-200', accent: 'bg-emerald-600', units349d: 959000 },
    { key: 'tortas', labelKey: 'tortas', toastGroups: ['tortas'], prepStation: 'LINEA', tile: 'bg-amber-50 border-amber-200', accent: 'bg-amber-600', units349d: 467201 },
    { key: 'super_burritos', labelKey: 'super_burritos', toastGroups: ['super burritos', 'super pc burritos'], prepStation: 'LINEA', tile: 'bg-green-50 border-green-200', accent: 'bg-green-700', units349d: 423048 },
    { key: 'sopes', labelKey: 'sopes', toastGroups: ['sopes'], prepStation: 'PARRILLA', tile: 'bg-orange-50 border-orange-200', accent: 'bg-orange-600', units349d: 379905 },
    { key: 'mulitas', labelKey: 'mulitas', toastGroups: ['mulitas'], prepStation: 'PARRILLA', tile: 'bg-yellow-50 border-yellow-200', accent: 'bg-yellow-600', units349d: 362146 },
    { key: 'quesadillas', labelKey: 'quesadillas', toastGroups: ['quesadillas'], prepStation: 'PARRILLA', tile: 'bg-lime-50 border-lime-200', accent: 'bg-lime-700', units349d: 241802 },
    { key: 'sides', labelKey: 'sides', toastGroups: ['side orders'], prepStation: 'LINEA', tile: 'bg-stone-50 border-stone-200', accent: 'bg-stone-600', units349d: 192993 },
    { key: 'super_mulitas', labelKey: 'super_mulitas', toastGroups: ['super mulitas'], prepStation: 'PARRILLA', tile: 'bg-yellow-50 border-yellow-300', accent: 'bg-yellow-700', units349d: 185272 },
    { key: 'super_quesadillas', labelKey: 'super_quesadillas', toastGroups: ['super quesadillas'], prepStation: 'PARRILLA', tile: 'bg-lime-50 border-lime-300', accent: 'bg-lime-800', units349d: 153157 },
    { key: 'platos', labelKey: 'platos', toastGroups: ['platos', 'combos'], prepStation: 'LINEA', tile: 'bg-teal-50 border-teal-200', accent: 'bg-teal-600', units349d: 209197 },
    { key: 'super_nachos', labelKey: 'super_nachos', toastGroups: ['super nachos'], prepStation: 'LINEA', tile: 'bg-rose-50 border-rose-200', accent: 'bg-rose-600', units349d: 106984 },
    { key: 'postres', labelKey: 'postres', toastGroups: ['desserts'], prepStation: 'NONE', tile: 'bg-pink-50 border-pink-200', accent: 'bg-pink-600', units349d: 75136 },
    { key: 'desayunos', labelKey: 'desayunos', toastGroups: ['desayunos'], prepStation: 'LINEA', tile: 'bg-indigo-50 border-indigo-200', accent: 'bg-indigo-600', units349d: 68647 },
    { key: 'catering', labelKey: 'catering', toastGroups: ['catering'], prepStation: 'LINEA', tile: 'bg-purple-50 border-purple-200', accent: 'bg-purple-600', units349d: 7411 },
    { key: 'dt_condiments', labelKey: 'dt_condiments', toastGroups: ['dt condiments'], prepStation: 'NONE', tile: 'bg-slate-50 border-slate-300', accent: 'bg-slate-700', units349d: 72271, driveThruOnly: true },
]

export const PROTEIN_ORDER = ['asada', 'pastor', 'pollo', 'cabeza', 'lengua', 'carnitas', 'buche', 'chorizo'] as const
export type ProteinKey = typeof PROTEIN_ORDER[number]

/** Matriz rápida Proteína × Familia (familias de proteína con más volumen). */
export const MATRIX_COLUMNS: RegisterFamilyKey[] = ['tacos', 'burritos', 'super_burritos', 'tortas', 'sopes', 'mulitas', 'quesadillas']

/** Accent / case-insensitive normalization ("Piña" === "pina", "Jamón" === "jamon"). */
export function normalizeText(value: string | null | undefined): string {
    return String(value || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s*\(in store\)\s*/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase()
}

/** Maps a Toast group name ("In Store Menu > Tacos (In Store)") to a register family. Only In Store menus. */
export function familyFromToastGroup(groupName: string | null | undefined): RegisterFamilyKey | null {
    const raw = String(groupName || '')
    if (!/^in store (menu|drinks)\s*>/i.test(raw)) return null
    const g = normalizeText(raw.replace(/^in store (menu|drinks)\s*>\s*/i, ''))
    for (const fam of REGISTER_FAMILIES) {
        if (fam.toastGroups.includes(g)) return fam.key
    }
    return null
}

export function proteinOf(itemName: string): ProteinKey | null {
    const n = normalizeText(itemName)
    for (const p of PROTEIN_ORDER) {
        if (new RegExp(`\\b${p}\\b`).test(n)) return p
    }
    return null
}

/** Sort key: fixed protein order first, then non-protein items alphabetically. */
export function proteinSortKey(itemName: string): number {
    const p = proteinOf(itemName)
    return p ? PROTEIN_ORDER.indexOf(p) : PROTEIN_ORDER.length
}

export type HiddenReason = 'NEVER_SOLD_349D' | 'POS_TEST_ITEM' | 'SEPARATOR_REPLACED_BY_ACTION' | 'DISCOUNT_REPLACED_BY_MANAGER_APPROVAL' | 'DUPLICATE_GUID'

/** Returns why an item must not appear as a button (or null if it is visible). */
export function hiddenReasonFor(itemName: string, guid?: string): HiddenReason | null {
    const n = normalizeText(itemName)
    if (/separator/.test(n) || /^-{2,}/.test(String(itemName).trim())) return 'SEPARATOR_REPLACED_BY_ACTION'
    if (n === 'empleado' || n === 'policia') return 'DISCOUNT_REPLACED_BY_MANAGER_APPROVAL'
    if (n === 'test item' || n === 'test') return 'POS_TEST_ITEM'
    // Tripa descontinuada permanentemente en Tacos Gavilan (todas las variantes ocultas)
    if (/\btripa\b/.test(n)) return 'NEVER_SOLD_349D'
    if (guid && DUPLICATE_GUIDS_TO_HIDE[guid]) return 'DUPLICATE_GUID'
    return null
}

/**
 * Same item exists twice in Toast with two GUIDs. Keep the one cashiers use most (349-day PMIX).
 * Large Horchata: 04c3493c… = 387,507 u (catalog) vs 717ae4d3… = 40,322 u.
 */
export const DUPLICATE_GUIDS_TO_HIDE: Record<string, string> = {
    '717ae4d3-04a7-4a24-83f7-e89111102a1e': 'Large Horchata (duplicate of 04c3493c-4f2c-4e95-b3ba-6872acaf2846)',
}

/** < 0.15 units/day chain-wide in 349 days → shown under "Más…" at the end of the family grid. */
export const SECONDARY_ITEMS = new Set([
    'plato jamon', 'mulita jamon', 'full flan', 'full cheesecake',
])

export function isSecondaryItem(itemName: string): boolean {
    return SECONDARY_ITEMS.has(normalizeText(itemName))
}

/** True when a Burrito or Super Burrito is the "Meat Only / Pura Carne" variant ($11.19 / $12.89). */
export function isMeatOnlyBurrito(itemName: string | null | undefined): boolean {
    const n = normalizeText(itemName)
    return /^(meat only\b|burrito pc\b|super burrito pc\b)/.test(n) || /\bpura carne\b/.test(n)
}

/**
 * Given a Burrito or Super Burrito with one of the 8 core proteins (`Burrito Asada` ↔ `Meat Only Burrito Asada`,
 * `Super Burrito Asada` ↔ `Meat Only Super Burrito Asada`), returns its opposite Regular / Meat Only counterpart
 * preserving exact real Toast GUID and price ($9.19 ↔ $11.19; $11.69 ↔ $12.89).
 * Excludes vegetarian / beans & cheese and breakfast burritos (`Burrito Huevos *`).
 */
export function findCounterpartBurritoMeatOnly(
    currentItemName: string,
    burritoItems: RegisterCatalogItem[]
): RegisterCatalogItem | null {
    const n = normalizeText(currentItemName)
    const m = n.match(/^(meat only )?(super )?burrito (asada|pastor|pollo|cabeza|lengua|carnitas|buche|chorizo)$/)
    if (!m) return null
    const isCurrentlyMeatOnly = Boolean(m[1])
    const isSuper = Boolean(m[2])
    const protein = m[3]
    const targetName = `${isCurrentlyMeatOnly ? '' : 'meat only '}${isSuper ? 'super ' : ''}burrito ${protein}`
    return burritoItems.find(it => normalizeText(it.name) === targetName) || null
}

// -----------------------------------------------------------------------------
// Required modifier groups (options live in DB: gavilan_pos_register_modifiers kind=REQUIRED)
// -----------------------------------------------------------------------------
export interface RequiredGroupRule {
    /** Key stored on the ticket line modifiers (unique per item) */
    groupKey: string
    /** DB option set (`gavilan_pos_register_modifiers.group_key`, kind=REQUIRED) */
    optionGroup: string
    /** i18n key under gavilan_pos.register.required */
    labelKey: string
    family: RegisterFamilyKey
    /** Regex (on normalized item name) of items that need this group; null = every item of the family */
    appliesTo: RegExp | null
    min: number
    max: number
    /** Options may be picked more than once (e.g. 3× Taco Asada in a Taco Plate) */
    allowRepeat: boolean
}

/**
 * Counts validated with PMIX & Toast Web All Locations (2026-12-22):
 * - Taco Plate ≈ 3 tacos (regla documentada en daily-order-consumption-engine).
 * - Party Trays / Fiesta Platters: 4 grupos calibrados de carne con porciones exactas por tamaño
 *   (15-20 → 6×1 lb = 6 lbs, 20-25 → 6×1.25 lb = 7.5 lbs, 25-30 → 10×1 lb = 10 lbs, 30-40 → 6×2 lb = 12 lbs,
 *   permitiendo duplicados desde 1 sola proteína hasta combinaciones desiguales tipo 4+2 / 7+3),
 *   1 tortilla (Maiz, Harina o Half Maiz / Half Harina),
 *   aguas: 15-20 → 3, 20-25 → 4, 25-30 → 5, 30-40 → 6; más extras pagados Extra 2 lb Meat ($25.69) y Extra Gallon ($14.59).
 * - Carne por libra: se elige 1 carne por libra (las cajeras escribían "2 Pastor 2 Pollo 2 Lengua" en 6 lb).
 */
export const REQUIRED_GROUP_RULES: RequiredGroupRule[] = [
    { groupKey: 'tortilla', optionGroup: 'tortilla', labelKey: 'tortilla', family: 'platos', appliesTo: /^plato\b/, min: 1, max: 1, allowRepeat: false },
    { groupKey: 'taco_pick', optionGroup: 'taco_pick', labelKey: 'taco_pick', family: 'platos', appliesTo: /^taco plate$/, min: 3, max: 3, allowRepeat: true },
    { groupKey: 'tortilla', optionGroup: 'tortilla', labelKey: 'tortilla', family: 'desayunos', appliesTo: /^huevos\b/, min: 1, max: 1, allowRepeat: false },
    { groupKey: 'egg_style', optionGroup: 'egg_style', labelKey: 'egg_style', family: 'desayunos', appliesTo: /^huevos rancheros$/, min: 1, max: 1, allowRepeat: false },
    { groupKey: 'egg_style', optionGroup: 'egg_style', labelKey: 'egg_style', family: 'sides', appliesTo: /^egg$/, min: 1, max: 1, allowRepeat: false },
    { groupKey: 'queso_nachos', optionGroup: 'queso_nachos', labelKey: 'queso_nachos', family: 'super_nachos', appliesTo: null, min: 1, max: 1, allowRepeat: false },
    { groupKey: 'meat_pick', optionGroup: 'meat_pick', labelKey: 'meat_pick', family: 'sides', appliesTo: /^side order carne$/, min: 1, max: 1, allowRepeat: false },
    { groupKey: 'meat_lbs', optionGroup: 'meat_pick', labelKey: 'meat_lbs', family: 'catering', appliesTo: /^2 lb meat$/, min: 2, max: 2, allowRepeat: true },
    { groupKey: 'meat_lbs', optionGroup: 'meat_pick', labelKey: 'meat_lbs', family: 'catering', appliesTo: /^6 lb meat$/, min: 6, max: 6, allowRepeat: true },
    { groupKey: 'meat_lbs', optionGroup: 'meat_pick', labelKey: 'meat_lbs', family: 'catering', appliesTo: /^12 lb meat$/, min: 12, max: 12, allowRepeat: true },
    { groupKey: 'tray_meat', optionGroup: 'meat_pick_1lb', labelKey: 'meat_tray_15_20', family: 'catering', appliesTo: /^15 - 20 people$/, min: 6, max: 6, allowRepeat: true },
    { groupKey: 'tray_meat', optionGroup: 'meat_pick_1_25lb', labelKey: 'meat_tray_20_25', family: 'catering', appliesTo: /^20 - 25 people$/, min: 6, max: 6, allowRepeat: true },
    { groupKey: 'tray_meat', optionGroup: 'meat_pick_1lb', labelKey: 'meat_tray_25_30', family: 'catering', appliesTo: /^25 - 30 people$/, min: 10, max: 10, allowRepeat: true },
    { groupKey: 'tray_meat', optionGroup: 'meat_pick_2lb', labelKey: 'meat_tray_30_40', family: 'catering', appliesTo: /^30 - 40 people$/, min: 6, max: 6, allowRepeat: true },
    { groupKey: 'tray_agua', optionGroup: 'agua_pick', labelKey: 'agua_pick', family: 'catering', appliesTo: /^15 - 20 people$/, min: 3, max: 3, allowRepeat: true },
    { groupKey: 'tray_agua', optionGroup: 'agua_pick', labelKey: 'agua_pick', family: 'catering', appliesTo: /^20 - 25 people$/, min: 4, max: 4, allowRepeat: true },
    { groupKey: 'tray_agua', optionGroup: 'agua_pick', labelKey: 'agua_pick', family: 'catering', appliesTo: /^25 - 30 people$/, min: 5, max: 5, allowRepeat: true },
    { groupKey: 'tray_agua', optionGroup: 'agua_pick', labelKey: 'agua_pick', family: 'catering', appliesTo: /^30 - 40 people$/, min: 6, max: 6, allowRepeat: true },
    { groupKey: 'tray_tortilla', optionGroup: 'tortilla_pick', labelKey: 'tortilla', family: 'catering', appliesTo: /^\d+ - \d+ people$/, min: 1, max: 1, allowRepeat: false },
    { groupKey: 'gallon_agua', optionGroup: 'agua_pick', labelKey: 'agua_pick', family: 'catering', appliesTo: /^gallon agua$/, min: 1, max: 1, allowRepeat: false },
]

export function requiredRulesFor(family: RegisterFamilyKey | undefined, itemName: string): RequiredGroupRule[] {
    if (!family) return []
    const n = normalizeText(itemName)
    return REQUIRED_GROUP_RULES.filter(r => r.family === family && (r.appliesTo === null || r.appliesTo.test(n)))
}

// -----------------------------------------------------------------------------
// Official Gavilan POS Discounts (Audited 12m 584,291 tickets + ToastWeb 15 stores)
// -----------------------------------------------------------------------------
export type DiscountType =
    | 'TACO_TUESDAY'
    | 'SENIOR'
    | 'EMPLOYEE'
    | 'FIRST_RESPONDER'
    | 'CATERING_25'
    | 'FREE_LARGE_DRINK'
    | 'MANAGER_COMP_CHECK'
    | 'MANAGER_COMP_ITEM'

export type DiscountValueKind = 'PERCENT' | 'FIXED'
export type DiscountScope = 'ITEM' | 'CHECK'

export type ManagerCompReasonCode =
    | 'GUEST_SATISFACTION'
    | 'EMPLOYEE_REWARD'
    | 'DISLIKE'
    | 'OTHER'

export interface ManagerCompReasonOption {
    code: ManagerCompReasonCode
    toastName: string
    labelEs: string
    labelEn: string
}

/** Exact 4 ToastWeb Discount Reasons assigned to `Manager Comp.` (Check & Item). */
export const MANAGER_COMP_REASONS: ManagerCompReasonOption[] = [
    { code: 'GUEST_SATISFACTION', toastName: 'Guest Satisfaccion', labelEs: 'Satisfacción del Cliente', labelEn: 'Guest Satisfaction' },
    { code: 'EMPLOYEE_REWARD', toastName: 'Employee Reward', labelEs: 'Recompensa a Empleado', labelEn: 'Employee Reward' },
    { code: 'DISLIKE', toastName: 'Dislike', labelEs: 'No le gustó al Cliente', labelEn: 'Dislike' },
    { code: 'OTHER', toastName: 'Other', labelEs: 'Otro', labelEn: 'Other' },
]

export interface PosDiscountDefinition {
    type: DiscountType
    toastName: string
    valueKind: DiscountValueKind
    percentage: number
    fixedAmount: number
    scope: DiscountScope
    autoApply: boolean
    tuesdayOnly: boolean
    requiresReason: boolean
    requiresPin: boolean
    manualSelectable: boolean
    labelKey: string
    valueBadge: string
}

export const OFFICIAL_POS_DISCOUNTS: Record<DiscountType, PosDiscountDefinition> = {
    TACO_TUESDAY: {
        type: 'TACO_TUESDAY',
        toastName: 'Taco Tuesday',
        valueKind: 'PERCENT',
        percentage: 13.1,
        fixedAmount: 0,
        scope: 'ITEM',
        autoApply: true,
        tuesdayOnly: true,
        requiresReason: false,
        requiresPin: false,
        manualSelectable: false,
        labelKey: 'discount_taco_tuesday',
        valueBadge: '13.1% ($1.99)',
    },
    SENIOR: {
        type: 'SENIOR',
        toastName: 'Senior Discount',
        valueKind: 'PERCENT',
        percentage: 15,
        fixedAmount: 0,
        scope: 'ITEM',
        autoApply: false,
        tuesdayOnly: false,
        requiresReason: false,
        requiresPin: false,
        manualSelectable: true,
        labelKey: 'discount_senior',
        valueBadge: '15%',
    },
    EMPLOYEE: {
        type: 'EMPLOYEE',
        toastName: 'Employee Discount',
        valueKind: 'PERCENT',
        percentage: 50,
        fixedAmount: 0,
        scope: 'CHECK',
        autoApply: false,
        tuesdayOnly: false,
        requiresReason: false,
        requiresPin: false,
        manualSelectable: true,
        labelKey: 'discount_employee',
        valueBadge: '50%',
    },
    FIRST_RESPONDER: {
        type: 'FIRST_RESPONDER',
        toastName: 'First Responder Discount',
        valueKind: 'PERCENT',
        percentage: 50,
        fixedAmount: 0,
        scope: 'CHECK',
        autoApply: false,
        tuesdayOnly: false,
        requiresReason: false,
        requiresPin: false,
        manualSelectable: true,
        labelKey: 'discount_first_responder',
        valueBadge: '50%',
    },
    CATERING_25: {
        type: 'CATERING_25',
        toastName: '25% Off - Catering',
        valueKind: 'PERCENT',
        percentage: 25,
        fixedAmount: 0,
        scope: 'CHECK',
        autoApply: false,
        tuesdayOnly: false,
        requiresReason: false,
        requiresPin: false,
        manualSelectable: true,
        labelKey: 'discount_catering_25',
        valueBadge: '25%',
    },
    FREE_LARGE_DRINK: {
        type: 'FREE_LARGE_DRINK',
        toastName: 'Free Large Drink',
        valueKind: 'FIXED',
        percentage: 0,
        fixedAmount: 3.59,
        scope: 'ITEM',
        autoApply: false,
        tuesdayOnly: false,
        requiresReason: false,
        requiresPin: false,
        manualSelectable: true,
        labelKey: 'discount_free_large_drink',
        valueBadge: '-$3.59',
    },
    MANAGER_COMP_ITEM: {
        type: 'MANAGER_COMP_ITEM',
        toastName: 'Manager Comp.',
        valueKind: 'PERCENT',
        percentage: 100,
        fixedAmount: 0,
        scope: 'ITEM',
        autoApply: false,
        tuesdayOnly: false,
        requiresReason: true,
        requiresPin: false,
        manualSelectable: true,
        labelKey: 'discount_manager_comp_item',
        valueBadge: '100%',
    },
    MANAGER_COMP_CHECK: {
        type: 'MANAGER_COMP_CHECK',
        toastName: 'Manager Comp.',
        valueKind: 'PERCENT',
        percentage: 100,
        fixedAmount: 0,
        scope: 'CHECK',
        autoApply: false,
        tuesdayOnly: false,
        requiresReason: true,
        requiresPin: false,
        manualSelectable: true,
        labelKey: 'discount_manager_comp_check',
        valueBadge: '100%',
    },
}

/** Ordered list of manual discounts shown in the Cashier POS picker (by real operational volume). */
export const MANUAL_POS_DISCOUNTS: PosDiscountDefinition[] = [
    OFFICIAL_POS_DISCOUNTS.SENIOR,
    OFFICIAL_POS_DISCOUNTS.EMPLOYEE,
    OFFICIAL_POS_DISCOUNTS.FIRST_RESPONDER,
    OFFICIAL_POS_DISCOUNTS.CATERING_25,
    OFFICIAL_POS_DISCOUNTS.FREE_LARGE_DRINK,
    OFFICIAL_POS_DISCOUNTS.MANAGER_COMP_ITEM,
    OFFICIAL_POS_DISCOUNTS.MANAGER_COMP_CHECK,
]

/** Exact 9 regular tacos configured in ToastWeb for Taco Tuesday auto-apply (13.1% off -> $2.29 to $1.99). */
export const TACO_TUESDAY_ELIGIBLE_NAMES = new Set<string>([
    'taco asada',
    'taco pastor',
    'taco chorizo',
    'taco pollo',
    'taco cabeza',
    'taco lengua',
    'taco carnitas',
    'taco buche',
    'taco vegetariano',
])

export function isTacoTuesdayEligibleItem(item: { name: string; price?: number; unitPrice?: number }): boolean {
    const unit = Number(item.unitPrice ?? item.price ?? 0)
    if (!Number.isFinite(unit) || unit <= 0) return false
    return TACO_TUESDAY_ELIGIBLE_NAMES.has(normalizeText(item.name))
}

export interface AppliedDiscount {
    type: DiscountType
    pct: number
    fixedAmount?: number
    scope: DiscountScope
    targetLineIds?: string[]
    approverName: string
    reasonCode?: ManagerCompReasonCode | null
    reasonLabel?: string | null
}

export const DISCOUNT_PRESETS: Record<DiscountType, { allowedPcts: number[]; defaultPct: number; fixedAmount: number; scope: DiscountScope }> = {
    TACO_TUESDAY: { allowedPcts: [13.1], defaultPct: 13.1, fixedAmount: 0, scope: 'ITEM' },
    SENIOR: { allowedPcts: [15], defaultPct: 15, fixedAmount: 0, scope: 'ITEM' },
    EMPLOYEE: { allowedPcts: [50], defaultPct: 50, fixedAmount: 0, scope: 'CHECK' },
    FIRST_RESPONDER: { allowedPcts: [50], defaultPct: 50, fixedAmount: 0, scope: 'CHECK' },
    CATERING_25: { allowedPcts: [25], defaultPct: 25, fixedAmount: 0, scope: 'CHECK' },
    FREE_LARGE_DRINK: { allowedPcts: [0], defaultPct: 0, fixedAmount: 3.59, scope: 'ITEM' },
    MANAGER_COMP_ITEM: { allowedPcts: [100], defaultPct: 100, fixedAmount: 0, scope: 'ITEM' },
    MANAGER_COMP_CHECK: { allowedPcts: [100], defaultPct: 100, fixedAmount: 0, scope: 'CHECK' },
}

export function isAllowedDiscount(type: string, pct?: number, fixedAmount?: number): type is DiscountType {
    const def = (OFFICIAL_POS_DISCOUNTS as Record<string, PosDiscountDefinition | undefined>)[type]
    if (!def) return false
    if (def.valueKind === 'FIXED') {
        const amt = fixedAmount !== undefined ? Number(fixedAmount) : def.fixedAmount
        return Math.abs(amt - def.fixedAmount) < 0.005 && (pct === undefined || Number(pct) === 0)
    }
    const p = pct !== undefined ? Number(pct) : def.percentage
    return Math.abs(p - def.percentage) < 0.01
}

export function isValidManagerCompReason(code: unknown): code is ManagerCompReasonCode {
    return MANAGER_COMP_REASONS.some(r => r.code === String(code || ''))
}

export function formatAppliedDiscountLabel(d: AppliedDiscount, isEs: boolean): string {
    const def = OFFICIAL_POS_DISCOUNTS[d.type]
    if (!def) return `${d.type} ${d.pct}%`
    const reasonText = d.reasonCode
        ? MANAGER_COMP_REASONS.find(r => r.code === d.reasonCode)?.[isEs ? 'labelEs' : 'labelEn'] || d.reasonLabel
        : d.reasonLabel
    if (def.type === 'MANAGER_COMP_CHECK' || def.type === 'MANAGER_COMP_ITEM') {
        const scopeTag = def.scope === 'ITEM' ? (isEs ? 'Platillo' : 'Item') : (isEs ? 'Cuenta' : 'Check')
        return reasonText ? `Manager Comp. (${scopeTag} · ${reasonText})` : `Manager Comp. (${scopeTag} 100%)`
    }
    if (def.valueKind === 'FIXED') {
        return `${def.toastName} (-$${def.fixedAmount.toFixed(2)})`
    }
    return `${def.toastName} (${def.percentage}%)`
}

// -----------------------------------------------------------------------------
// Catalog & ticket model
// -----------------------------------------------------------------------------
export interface RegisterCatalogItem {
    guid: string
    name: string
    family: RegisterFamilyKey
    price: number
    prepStation: PrepStation
    protein: ProteinKey | null
    secondary: boolean
    inStock: boolean
}

export interface RegisterModifierOption {
    id: string
    family: RegisterFamilyKey
    kind: 'CHIP' | 'REQUIRED' | 'NOTE'
    groupKey: string
    label: string
    toastGuid: string | null
    price: number
    isDefault: boolean
    isAlert: boolean
    usageUnits: number
    sortOrder: number
}

export type PreModifierCode = 'NO' | 'POCO' | 'EXTRA' | 'SEPARADO' | 'SOLO' | 'CON' | 'SUB'

export interface PreModifierMeta {
    code: PreModifierCode
    labelEs: string
    labelEn: string
    prefixEs: string
    prefixEn: string
    isAlert: boolean
}

/** Exact live Tacos Gavilan / Toast Spanish Pre-Modifiers (`NO`, `POCO`, `EXTRA`, `SEPARADO`, `SOLO`, `CON`, `CAMBIAR`) available across 100% of modifier groups. */
export const PRE_MODIFIER_OPTIONS: PreModifierMeta[] = [
    { code: 'NO', labelEs: 'NO / SIN', labelEn: 'NO', prefixEs: 'NO', prefixEn: 'NO', isAlert: true },
    { code: 'POCO', labelEs: 'POCO', labelEn: 'LIGHT', prefixEs: 'POCO', prefixEn: 'LIGHT', isAlert: true },
    { code: 'EXTRA', labelEs: 'EXTRA', labelEn: 'EXTRA', prefixEs: 'EXTRA', prefixEn: 'EXTRA', isAlert: true },
    { code: 'SEPARADO', labelEs: 'SEPARADO', labelEn: 'ON SIDE', prefixEs: 'SEPARADO', prefixEn: 'ON SIDE', isAlert: true },
    { code: 'SOLO', labelEs: 'SOLO', labelEn: 'ONLY', prefixEs: 'SOLO', prefixEn: 'ONLY', isAlert: true },
    { code: 'CON', labelEs: 'CON', labelEn: 'WITH', prefixEs: 'CON', prefixEn: 'WITH', isAlert: false },
    { code: 'SUB', labelEs: 'CAMBIAR', labelEn: 'SUB', prefixEs: 'CAMBIAR', prefixEn: 'SUB', isAlert: true },
]

/** Formats a base modifier label with a Toast-style Pre-Modifier prefix without double-prefixing. */
export function applyPreModifierToLabel(code: PreModifierCode, baseLabel: string, isEs: boolean): string {
    const cleanBase = String(baseLabel || '')
        .trim()
        .replace(/^(sin|no|extra|poco|light|aparte|separado|on\s+side|solo|only|con|with|cambiar|sub)\s*[:\-]?\s+/i, '')
        .trim() || String(baseLabel || '').trim()
    const meta = PRE_MODIFIER_OPTIONS.find(p => p.code === code)
    const prefix = meta ? (isEs ? meta.prefixEs : meta.prefixEn) : code
    return `${prefix}: ${cleanBase}`
}

export interface RegisterLineModifier {
    name: string
    price: number
    isAlert?: boolean
    guid?: string | null
    kind?: 'CHIP' | 'REQUIRED' | 'NOTE' | 'ACTION'
    groupKey?: string
    /** For repeatable required options (e.g. 2× Taco Asada in Taco Plate) */
    count?: number
    /** Optional Toast-style Pre-Modifier applied (`NO` | `EXTRA` | `LIGHT` | `ON_SIDE` | `SUB`) */
    preModifier?: PreModifierCode
}

export interface RegisterCartLine {
    id: string
    guid: string
    name: string
    unitPrice: number
    qty: number
    prepStation: PrepStation
    modifiers: RegisterLineModifier[]
    family?: RegisterFamilyKey
    /** Plate / bag number (1-based). "Nueva Bolsa" / "Separar Plato" increments it. */
    plate?: number
    /** Separator / container subgroup inside a bag or plate (1-based). "Separador" increments it. */
    separatorGroup?: number
}

const round2 = (n: number) => Math.round((Number.isFinite(n) ? n : 0) * 100) / 100

/** Unit price including modifiers (repeatable modifiers multiply by count). */
export function lineUnitPrice(line: Pick<RegisterCartLine, 'unitPrice' | 'modifiers'>): number {
    const mods = line.modifiers.reduce((s, m) => s + (Number(m.price) || 0) * Math.max(1, Number(m.count || 1)), 0)
    return round2((Number(line.unitPrice) || 0) + mods)
}

export function lineTotal(line: Pick<RegisterCartLine, 'unitPrice' | 'modifiers' | 'qty'>): number {
    return round2(lineUnitPrice(line) * Math.max(0, Number(line.qty) || 0))
}

export interface RequiredStatus { rule: RequiredGroupRule; picked: number; satisfied: boolean }

export function requiredStatusForLine(line: RegisterCartLine): RequiredStatus[] {
    return requiredRulesFor(line.family, line.name).map(rule => {
        const picked = line.modifiers
            .filter(m => m.kind === 'REQUIRED' && m.groupKey === rule.groupKey)
            .reduce((s, m) => s + Math.max(1, Number(m.count || 1)), 0)
        return { rule, picked, satisfied: picked >= rule.min && picked <= rule.max }
    })
}

export function cartHasUnmetRequired(lines: RegisterCartLine[]): boolean {
    return lines.some(l => requiredStatusForLine(l).some(s => !s.satisfied))
}

/** Lines grouped by plate/bag number, preserving insertion order. */
export function groupLinesByPlate(lines: RegisterCartLine[]): { plate: number; lines: RegisterCartLine[] }[] {
    const map = new Map<number, RegisterCartLine[]>()
    for (const l of lines) {
        const p = Math.max(1, Number(l.plate || 1))
        if (!map.has(p)) map.set(p, [])
        map.get(p)!.push(l)
    }
    return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([plate, ls]) => ({ plate, lines: ls }))
}

/** Lines inside a single bag/plate grouped by separator subgroup (1-based), preserving order. */
export function groupLinesBySeparator(
    lines: RegisterCartLine[]
): { separatorGroup: number; lines: RegisterCartLine[] }[] {
    const map = new Map<number, RegisterCartLine[]>()
    for (const l of lines) {
        const s = Math.max(1, Number(l.separatorGroup || 1))
        if (!map.has(s)) map.set(s, [])
        map.get(s)!.push(l)
    }
    return [...map.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([separatorGroup, ls]) => ({ separatorGroup, lines: ls }))
}

/** Plate word by dining mode: For Here → PLATO, To Go / Drive-Thru → BOLSA. */
export function plateWord(mode: DiningMode, isEs: boolean): string {
    if (mode === 'FOR HERE') return isEs ? 'PLATO' : 'PLATE'
    return isEs ? 'BOLSA' : 'BAG'
}

/** Detects legacy Toast separator placeholder items (e.g. `------- Taco Separator-------`, `-------`). */
export function isSeparatorLineName(rawName: string): boolean {
    const clean = String(rawName || '').trim()
    if (!clean) return false
    if (/^-{3,}$/.test(clean)) return true
    if (/^[-=*_]{2,}.*separat(or|e|ed)?.*[-=*_]{0,}$/i.test(clean)) return true
    if (/^separat(or|e)(\s+\d+)?$/i.test(clean)) return true
    if (/^separador(\s+\d+)?$/i.test(clean)) return true
    return false
}

export interface ParsedContainerModifier {
    kind: 'BAG' | 'PLATE' | 'SEPARATOR'
    index: number
}

/** Parses bag/plate/separator tags from kitchen modifier strings (e.g. `BOLSA 4`, `PLATO 2`, `SEPARADOR 2`). */
export function parseContainerModifier(rawLabel: string): ParsedContainerModifier | null {
    const clean = String(rawLabel || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\*{2,}/g, '')
        .trim()
        .replace(/^[\[\(]+|[\]\)]+$/g, '')
        .trim()
        .toUpperCase()
    if (!clean) return null

    const bagMatch = /^(?:BOLSA|BAG)\s*#?\s*(\d+)$/.exec(clean)
    if (bagMatch) return { kind: 'BAG', index: Math.max(1, Number(bagMatch[1])) }

    const plateMatch = /^(?:PLATO|PLATE)\s*#?\s*(\d+)$/.exec(clean)
    if (plateMatch) return { kind: 'PLATE', index: Math.max(1, Number(plateMatch[1])) }

    const sepMatch = /^(?:SEPARADOR|SEPARADO|SEPARATOR|GRUPO|GROUP|CONTENEDOR|CONTAINER)\s*#?\s*(\d+)$/.exec(clean)
    if (sepMatch) return { kind: 'SEPARATOR', index: Math.max(1, Number(sepMatch[1])) }

    return null
}

export function isContainerTagModifier(rawLabel: string): boolean {
    return parseContainerModifier(rawLabel) !== null
}

/** Kitchen/KDS modifier labels (repeat counts expanded, bag/plate & separator headers when split). */
export function kitchenModifierLabels(
    line: RegisterCartLine,
    plateCount: number,
    mode: DiningMode,
    separatorGroupCount = 1
): string[] {
    const labels: string[] = []
    if (plateCount > 1) labels.push(`${plateWord(mode, true)} ${Math.max(1, Number(line.plate || 1))}`)
    if (separatorGroupCount > 1) labels.push(`SEPARADOR ${Math.max(1, Number(line.separatorGroup || 1))}`)
    for (const m of line.modifiers) {
        const c = Math.max(1, Number(m.count || 1))
        labels.push(c > 1 ? `${c}× ${m.name}` : m.name)
    }
    return labels
}

export function nextPlateNumber(lines: RegisterCartLine[]): number {
    return lines.reduce((max, l) => Math.max(max, Number(l.plate || 1)), 1) + 1
}

export function nextSeparatorGroupForPlate(lines: RegisterCartLine[], plate: number): number {
    return (
        lines
            .filter(l => Math.max(1, Number(l.plate || 1)) === plate)
            .reduce((max, l) => Math.max(max, Number(l.separatorGroup || 1)), 1) + 1
    )
}

// -----------------------------------------------------------------------------
// Enterprise QSR Visual Taxonomy (Simphony / NP6 / Taco Bell / Square POS)
// -----------------------------------------------------------------------------
export interface ItemVisualStyle {
    /** Left accent bar & border styling */
    cardCls: string
    /** Badge background & text */
    badgeCls: string
    /** Small indicator dot color class */
    dotCls?: string
    /** Short uppercase protein / variant tag for rapid visual scanning */
    tagLabel: string
    /** Price pill styling */
    priceCls: string
}

export const PROTEIN_VISUAL_STYLES: Record<ProteinKey, ItemVisualStyle> = {
    asada: {
        cardCls: 'bg-red-50/70 border-red-200/90 border-l-4 border-l-red-500 hover:bg-red-50',
        badgeCls: 'bg-red-600 text-white',
        dotCls: 'bg-red-500',
        tagLabel: 'ASADA',
        priceCls: 'text-slate-700',
    },
    pastor: {
        cardCls: 'bg-orange-50/70 border-orange-200/90 border-l-4 border-l-orange-500 hover:bg-orange-50',
        badgeCls: 'bg-orange-600 text-white',
        dotCls: 'bg-orange-500',
        tagLabel: 'PASTOR',
        priceCls: 'text-slate-700',
    },
    pollo: {
        cardCls: 'bg-amber-50/70 border-amber-200/90 border-l-4 border-l-amber-500 hover:bg-amber-50',
        badgeCls: 'bg-amber-500 text-slate-950',
        dotCls: 'bg-amber-500',
        tagLabel: 'POLLO',
        priceCls: 'text-slate-700',
    },
    cabeza: {
        cardCls: 'bg-rose-50/70 border-rose-200/90 border-l-4 border-l-rose-500 hover:bg-rose-50',
        badgeCls: 'bg-rose-700 text-white',
        dotCls: 'bg-rose-500',
        tagLabel: 'CABEZA',
        priceCls: 'text-slate-700',
    },
    lengua: {
        cardCls: 'bg-purple-50/70 border-purple-200/90 border-l-4 border-l-purple-500 hover:bg-purple-50',
        badgeCls: 'bg-purple-700 text-white',
        dotCls: 'bg-purple-500',
        tagLabel: 'LENGUA',
        priceCls: 'text-slate-700',
    },
    carnitas: {
        cardCls: 'bg-yellow-50/75 border-yellow-200/90 border-l-4 border-l-yellow-600 hover:bg-yellow-50',
        badgeCls: 'bg-yellow-800 text-white',
        dotCls: 'bg-yellow-600',
        tagLabel: 'CARNITAS',
        priceCls: 'text-slate-700',
    },
    buche: {
        cardCls: 'bg-teal-50/70 border-teal-200/90 border-l-4 border-l-teal-500 hover:bg-teal-50',
        badgeCls: 'bg-teal-700 text-white',
        dotCls: 'bg-teal-500',
        tagLabel: 'BUCHE',
        priceCls: 'text-slate-700',
    },
    chorizo: {
        cardCls: 'bg-red-50/80 border-red-200/90 border-l-4 border-l-red-800 hover:bg-red-100/60',
        badgeCls: 'bg-red-900 text-white',
        dotCls: 'bg-red-800',
        tagLabel: 'CHORIZO',
        priceCls: 'text-slate-700',
    },
}

/**
 * Computes consistent QSR visual color coding for any register button so cashiers
 * recognize proteins, vegetarian options, specialty tortas, and drink sizes at a glance.
 */
export function itemVisualStyle(item: Pick<RegisterCatalogItem, 'name' | 'family' | 'protein'>): ItemVisualStyle {
    if (item.protein && PROTEIN_VISUAL_STYLES[item.protein]) {
        return PROTEIN_VISUAL_STYLES[item.protein]
    }
    const n = normalizeText(item.name)
    if (/\b(vegetariano|no carne|frijol|beans\/cheese|beans\/rice|rice\/beans|queso)\b/.test(n)) {
        return {
            cardCls: 'bg-emerald-50/70 border-emerald-200/90 border-l-4 border-l-emerald-500 hover:bg-emerald-50',
            badgeCls: 'bg-emerald-700 text-white',
            dotCls: 'bg-emerald-500',
            tagLabel: /\b(queso|cheese)\b/.test(n) && !/\b(no carne|frijol|beans|rice)\b/.test(n) ? 'QUESO' : 'VEGETARIANO',
            priceCls: 'text-slate-700',
        }
    }
    if (/\bcubana\b/.test(n)) {
        return {
            cardCls: 'bg-amber-50/80 border-amber-200/90 border-l-4 border-l-amber-600 hover:bg-amber-50',
            badgeCls: 'bg-amber-800 text-white',
            dotCls: 'bg-amber-600',
            tagLabel: 'ESPECIAL',
            priceCls: 'text-slate-700',
        }
    }
    if (/\bmilanesa\b/.test(n)) {
        return {
            cardCls: 'bg-orange-50/70 border-orange-200/90 border-l-4 border-l-orange-500 hover:bg-orange-50',
            badgeCls: 'bg-orange-700 text-white',
            dotCls: 'bg-orange-500',
            tagLabel: 'MILANESA',
            priceCls: 'text-slate-700',
        }
    }
    if (/\b(jamon|salchicha)\b/.test(n)) {
        return {
            cardCls: 'bg-pink-50/70 border-pink-200/90 border-l-4 border-l-pink-500 hover:bg-pink-50',
            badgeCls: 'bg-pink-700 text-white',
            dotCls: 'bg-pink-500',
            tagLabel: /\bjamon\b/.test(n) ? 'JAMÓN' : 'SALCHICHA',
            priceCls: 'text-slate-700',
        }
    }
    if (item.family === 'bebidas') {
        const bMeta = classifyBeverageItem(item.name)
        if (/^large\b/.test(n)) {
            return {
                cardCls: `${bMeta.cardTintCls} border-l-4 ${bMeta.accentBorderCls} hover:brightness-98`,
                badgeCls: 'bg-blue-700 text-white',
                dotCls: 'bg-blue-600',
                tagLabel: 'LARGE 32oz',
                priceCls: 'text-blue-900',
            }
        }
        if (/^medium\b/.test(n)) {
            return {
                cardCls: `${bMeta.cardTintCls} border-l-4 ${bMeta.accentBorderCls} hover:brightness-98`,
                badgeCls: 'bg-sky-600 text-white',
                dotCls: 'bg-sky-500',
                tagLabel: 'MEDIUM 22oz',
                priceCls: 'text-sky-900',
            }
        }
        return {
            cardCls: `${bMeta.cardTintCls} border-l-4 ${bMeta.accentBorderCls} hover:brightness-98`,
            badgeCls: bMeta.flavorBadgeCls,
            dotCls: 'bg-cyan-600',
            tagLabel: 'BEBIDA',
            priceCls: 'text-slate-700',
        }
    }
    const fam = REGISTER_FAMILIES.find(f => f.key === item.family)
    return {
        cardCls: `${fam?.tile || 'bg-white border-slate-200'} border-l-4 border-l-slate-400 hover:brightness-98`,
        badgeCls: 'bg-slate-700 text-white',
        dotCls: 'bg-slate-400',
        tagLabel: (fam?.labelKey || 'ITEM').toUpperCase().slice(0, 10),
        priceCls: 'text-slate-700',
    }
}

/**
 * Formats an item's display into a calm, non-redundant hierarchy:
 * - `subtitle`: subtle category/size descriptor (e.g. 'Taco', 'Super Burrito', 'Grande · 32 oz', 'Complemento')
 * - `primaryTitle`: the distinguishing protein/flavor/dish name (e.g. 'Asada', 'Horchata', 'Cubana')
 */
export function formatRegisterCardLabels(
    item: Pick<RegisterCatalogItem, 'name' | 'family' | 'protein'>,
    isEs = true
): { subtitle: string; primaryTitle: string } {
    const clean = String(item.name || '').replace(/\s*\(In Store\)\s*$/i, '').trim()
    if (item.family === 'bebidas') {
        const bMeta = classifyBeverageItem(clean)
        const cleanFlavor = isEs ? bMeta.displayEs : bMeta.displayEn
        if (bMeta.size === 'LARGE') {
            return {
                subtitle: 'L',
                primaryTitle: cleanFlavor,
            }
        }
        if (bMeta.size === 'MEDIUM') {
            return {
                subtitle: 'M',
                primaryTitle: cleanFlavor,
            }
        }
        return {
            subtitle: isEs ? 'Bebida' : 'Drink',
            primaryTitle: cleanFlavor,
        }
    }

    const prefixPatterns: { re: RegExp; subEs: string; subEn: string }[] = [
        { re: /^Meat Only Super Burrito\s+/i, subEs: 'Pura Carne', subEn: 'Meat Only' },
        { re: /^Meat Only Burrito\s+/i, subEs: 'Pura Carne', subEn: 'Meat Only' },
        { re: /^Super Burrito\s+/i, subEs: 'Super Burrito', subEn: 'Super Burrito' },
        { re: /^Burrito Huevos\s+/i, subEs: 'Burrito Desayuno', subEn: 'Breakfast Burrito' },
        { re: /^Burrito\s+/i, subEs: 'Burrito', subEn: 'Burrito' },
        { re: /^Super Quesadilla\s+/i, subEs: 'Super Quesadilla', subEn: 'Super Quesadilla' },
        { re: /^Quesadilla\s+/i, subEs: 'Quesadilla', subEn: 'Quesadilla' },
        { re: /^Super Mulita\s+/i, subEs: 'Super Mulita', subEn: 'Super Mulita' },
        { re: /^Mulita\s+/i, subEs: 'Mulita', subEn: 'Mulita' },
        { re: /^Super Nachos\s+/i, subEs: 'Super Nachos', subEn: 'Super Nachos' },
        { re: /^Taco\s+(?!Plate\b)/i, subEs: 'Taco', subEn: 'Taco' },
        { re: /^Torta de\s+/i, subEs: 'Torta Desayuno', subEn: 'Breakfast Torta' },
        { re: /^Torta Huevos\s+/i, subEs: 'Torta Desayuno', subEn: 'Breakfast Torta' },
        { re: /^Torta\s+/i, subEs: 'Torta', subEn: 'Torta' },
        { re: /^Sope\s+/i, subEs: 'Sope', subEn: 'Sope' },
        { re: /^Plato\s+/i, subEs: 'Plato', subEn: 'Plate' },
        { re: /^Side Order\s+/i, subEs: 'Complemento', subEn: 'Side Order' },
    ]
    for (const p of prefixPatterns) {
        if (p.re.test(clean)) {
            const remainder = clean.replace(p.re, '').trim()
            if (remainder) {
                return {
                    subtitle: isEs ? p.subEs : p.subEn,
                    primaryTitle: remainder,
                }
            }
        }
    }

    const FAMILY_SUBTITLE_MAP: Record<RegisterFamilyKey, { es: string; en: string }> = {
        tacos: { es: 'Taco', en: 'Taco' },
        bebidas: { es: 'Bebida', en: 'Drink' },
        burritos: { es: 'Burrito', en: 'Burrito' },
        tortas: { es: 'Torta', en: 'Torta' },
        super_burritos: { es: 'Super Burrito', en: 'Super Burrito' },
        sopes: { es: 'Sope', en: 'Sope' },
        mulitas: { es: 'Mulita', en: 'Mulita' },
        quesadillas: { es: 'Quesadilla', en: 'Quesadilla' },
        sides: { es: 'Complemento', en: 'Side Order' },
        super_mulitas: { es: 'Super Mulita', en: 'Super Mulita' },
        super_quesadillas: { es: 'Super Quesadilla', en: 'Super Quesadilla' },
        platos: { es: 'Plato / Combo', en: 'Plate / Combo' },
        super_nachos: { es: 'Super Nachos', en: 'Super Nachos' },
        postres: { es: 'Postre', en: 'Dessert' },
        desayunos: { es: 'Desayuno', en: 'Breakfast' },
        catering: { es: 'Fiesta Tray', en: 'Party Tray' },
        dt_condiments: { es: 'Drive-Thru', en: 'Drive-Thru' },
    }
    const famSub = item.family ? FAMILY_SUBTITLE_MAP[item.family] : null
    return {
        subtitle: famSub ? (isEs ? famSub.es : famSub.en) : (isEs ? 'Platillo' : 'Item'),
        primaryTitle: clean,
    }
}

/**
 * Filters family-level optional modifiers (`CHIP` / `NOTE`) so nonsensical options are hidden
 * for specific items (e.g. `No Arroz`/`No Frijol` on Meat Only burritos, `No Yolk` on Chips/Guac,
 * `No Ice` on hot coffee/champurrado, `Double Meat`/`Half *` on cheese/vegetarian items,
 * and salad/tortilla modifiers on `Taco Plate`).
 */
export function filterModifiersForItem(
    mods: RegisterModifierOption[],
    itemName: string,
    family: RegisterFamilyKey | undefined
): RegisterModifierOption[] {
    if (!mods.length) return mods
    const n = normalizeText(itemName)
    const meatOnly = isMeatOnlyBurrito(n)
    const isTacoPlate = n === 'taco plate'
    const isEggSide = family === 'sides' && n === 'egg'
    const isCheeseOrVegOnly =
        !proteinOf(n) &&
        /\b(queso|frijol|beans\/cheese|beans\/rice|rice\/beans|vegetariano|no carne|pan tostado)\b/.test(n)
    const isHotDrink =
        family === 'bebidas' && /\b(champurrado|cafe|coffee|olla)\b/.test(n)
    const isColdDrink =
        family === 'bebidas' && !isHotDrink
    const isFiestaPlatter =
        family === 'catering' && /^\d+\s*-\s*\d+\s*people$/.test(n)

    return mods.filter(m => {
        if (m.kind === 'REQUIRED') return true
        const ml = normalizeText(m.label)
        if (family === 'catering' && !isFiestaPlatter && /^extra\s+(2\s*lb|gallon)\b/.test(ml)) return false
        if (meatOnly && /^(no|poco)\s+(arroz|frijol|rice|beans)\b/.test(ml)) return false
        if (family === 'sides' && !isEggSide && /\b(yolk|eggs?)\b/.test(ml)) return false
        if (isHotDrink && /\b(ice|hielo)\b/.test(ml)) return false
        if (isColdDrink && /\b(creamer|splenda|sugar|coffee mate)\b/.test(ml)) return false
        if (isCheeseOrVegOnly) {
            if (m.groupKey === 'half') return false
            if (/\b(double meat|double carne|extra carne|carne dorada|carne aparte|solo carne|no salchicha)\b/.test(ml)) return false
        }
        if (isTacoPlate) {
            if (m.groupKey === 'half') return false
            if (/\b(verdura|lechuga|tomate|cotija|aguacate|queso|tortilla|ensalada|carne)\b/.test(ml)) return false
        }
        return true
    })
}

export type ModifierSemanticBucket = 'NO' | 'EXTRA' | 'PREP'

/**
 * Groups optional CHIP modifiers into semantic QSR rows:
 * - 'NO': Exclusions ("No Cebolla", "No Cilantro", "No Queso", "Tortilla No Grasa")
 * - 'EXTRA': Paid add-ons (price > 0, e.g. "Extra Carne", "Double Carne", "Jack Cheese")
 * - 'PREP': Free preparation / salsa / tortilla / cut instructions
 */
export function classifyModifierBucket(opt: Pick<RegisterModifierOption, 'label' | 'price' | 'isAlert'>): ModifierSemanticBucket {
    const n = normalizeText(opt.label)
    if (opt.price > 0) return 'EXTRA'
    if (opt.isAlert || /^no\b|\bno\s+(grasa|cebolla|cilantro|queso|crema|frijol|arroz|salsa|aguacate|guacamole|hielo|ice)\b|^sin\b/.test(n)) {
        return 'NO'
    }
    return 'PREP'
}

/**
 * Generates up to 3 smart cash bill denominations strictly greater than `total`
 * for 1-tap Fast Cash checkout (Toast Quick Order / Square Fast Cash pattern).
 */
export function smartCashDenominations(total: number): number[] {
    const t = round2(total)
    if (t <= 0) return []
    const candidates = new Set<number>()
    const nextDollar = Math.ceil(t)
    if (nextDollar > t) candidates.add(nextDollar)
    else candidates.add(nextDollar + 1)

    const next5 = Math.ceil((t + 0.01) / 5) * 5
    candidates.add(next5)

    const next10 = Math.ceil((t + 0.01) / 10) * 10
    candidates.add(next10)

    const next20 = Math.ceil((t + 0.01) / 20) * 20
    candidates.add(next20)

    for (const bill of [10, 20, 50, 100]) {
        if (bill > t) candidates.add(bill)
    }

    return [...candidates]
        .filter(v => v > t)
        .sort((a, b) => a - b)
        .slice(0, 3)
}

// -----------------------------------------------------------------------------
// Universal Split Payment & Multi-Tender Engine
// (Toast Multi-Tender / Square Split Check / Oracle Simphony Equal Payment /
//  California CDTFA Reg. 1603 & Revenue and Taxation Code §6373 EBT Compliance)
// -----------------------------------------------------------------------------
export type SplitPaymentMode = 'BY_AMOUNT' | 'BY_EQUAL' | 'BY_PLATE' | 'BY_ITEM'

export type SplitTenderMethod = 'CASH' | 'CARD_NFC' | 'EBT_FOOD' | 'EBT_CASH' | 'GIFT_CARD'

export interface SplitTenderLeg {
    id: string
    method: SplitTenderMethod
    /** Dollar amount applied toward the check */
    amount: number
    /** Optional cash bill handed by guest (when > amount, produces changeDue) */
    cashTendered?: number
    /** Human-readable leg description (e.g. 'Tramo #1', 'Persona 1/3', 'PLATO 1', 'Pagador 2') */
    label: string
}

export interface MultiTenderSummary {
    /** Discounted food subtotal before tax */
    subtotal: number
    /** Portion of food subtotal covered by EBT_FOOD (0% sales tax under CDTFA Reg. 1603 / R&TC §6373) */
    ebtFoodSubtotalCovered: number
    /** Remaining food subtotal subject to California sales tax */
    taxableRemainingSubtotal: number
    /** Calculated California sales tax on taxableRemainingSubtotal */
    taxAmount: number
    /** Total due after adjusting tax for any EBT_FOOD legs */
    adjustedOrderTotal: number
    /** Total non-EBT amount applied across CASH, CARD_NFC, EBT_CASH, GIFT_CARD */
    nonEbtPaid: number
    /** Total amount applied across all legs (ebtFoodSubtotalCovered + nonEbtPaid) */
    totalApplied: number
    /** Remaining unpaid balance on the check (0 when fully covered) */
    remainingDue: number
    /** Total applied from CASH legs toward the check */
    cashAppliedTotal: number
    /** Total physical cash bills handed by the customer */
    cashHandedTotal: number
    /** Physical cash change to hand back to customer */
    changeDue: number
    /** Total charged across CARD_NFC legs */
    cardChargedTotal: number
    /** Number of distinct card swipes/taps (each swipe incurs per-txn processor cents) */
    cardSwipeCount: number
    /** Total redeemed on GIFT_CARD legs */
    giftCardTotal: number
    /** Total charged on EBT_CASH (CalWORKs) legs */
    ebtCashTotal: number
    /** True if at least one leg uses CASH (triggers RJ12 Pin 2 + Pin 5 cash drawer kick) */
    requiresCashDrawerKick: boolean
    /** True when remainingDue <= 0.009 and adjustedOrderTotal > 0 */
    isFullyPaid: boolean
}

export const SPLIT_TENDER_METHOD_META: Record<SplitTenderMethod, {
    shortEs: string
    shortEn: string
    badgeCls: string
    iconEmoji: string
}> = {
    CARD_NFC: {
        shortEs: 'Tarjeta / NFC',
        shortEn: 'Card / NFC',
        badgeCls: 'bg-blue-100 text-blue-900 border-blue-300',
        iconEmoji: '',
    },
    CASH: {
        shortEs: 'Efectivo',
        shortEn: 'Cash',
        badgeCls: 'bg-emerald-100 text-emerald-900 border-emerald-300',
        iconEmoji: '',
    },
    EBT_FOOD: {
        shortEs: 'EBT Food (0% Tax)',
        shortEn: 'EBT Food (0% Tax)',
        badgeCls: 'bg-teal-100 text-teal-900 border-teal-300',
        iconEmoji: '',
    },
    EBT_CASH: {
        shortEs: 'EBT Cash',
        shortEn: 'EBT Cash',
        badgeCls: 'bg-purple-100 text-purple-900 border-purple-300',
        iconEmoji: '',
    },
    GIFT_CARD: {
        shortEs: 'Gift Card',
        shortEn: 'Gift Card',
        badgeCls: 'bg-amber-100 text-amber-900 border-amber-300',
        iconEmoji: '',
    },
}

/**
 * Computes exact California CDTFA Reg. 1603 / R&TC §6373 multi-tender totals
 * across any number of sequential payment legs (`CASH`, `CARD_NFC`, `EBT_FOOD`, `EBT_CASH`, `GIFT_CARD`).
 */
export function computeMultiTenderSummary(
    subtotal: number,
    taxRatePct: number,
    legs: SplitTenderLeg[]
): MultiTenderSummary {
    const cleanSubtotal = round2(Math.max(0, Number(subtotal || 0)))
    const cleanTaxRate = Math.max(0, Number(taxRatePct || 0))

    let rawEbtFood = 0
    let nonEbtPaid = 0
    let cashAppliedTotal = 0
    let cashHandedTotal = 0
    let cardChargedTotal = 0
    let cardSwipeCount = 0
    let giftCardTotal = 0
    let ebtCashTotal = 0

    for (const leg of legs) {
        const amt = round2(Math.max(0, Number(leg.amount || 0)))
        if (amt <= 0) continue
        if (leg.method === 'EBT_FOOD') {
            rawEbtFood = round2(rawEbtFood + amt)
        } else {
            nonEbtPaid = round2(nonEbtPaid + amt)
            if (leg.method === 'CASH') {
                cashAppliedTotal = round2(cashAppliedTotal + amt)
                const handed = round2(Math.max(amt, Number(leg.cashTendered ?? amt)))
                cashHandedTotal = round2(cashHandedTotal + handed)
            } else if (leg.method === 'CARD_NFC') {
                cardChargedTotal = round2(cardChargedTotal + amt)
                cardSwipeCount += 1
            } else if (leg.method === 'GIFT_CARD') {
                giftCardTotal = round2(giftCardTotal + amt)
            } else if (leg.method === 'EBT_CASH') {
                ebtCashTotal = round2(ebtCashTotal + amt)
            }
        }
    }

    // Under CDTFA Reg. 1603 / R&TC §6373, EBT SNAP/CalFresh food benefits apply directly
    // to the food subtotal first and are 100% exempt from state/local sales tax.
    const ebtFoodSubtotalCovered = round2(Math.min(cleanSubtotal, rawEbtFood))
    const taxableRemainingSubtotal = round2(Math.max(0, cleanSubtotal - ebtFoodSubtotalCovered))
    const taxAmount = taxableRemainingSubtotal <= 0
        ? 0
        : round2((taxableRemainingSubtotal * cleanTaxRate) / 100)
    const adjustedOrderTotal = round2(cleanSubtotal + taxAmount)

    const totalApplied = round2(ebtFoodSubtotalCovered + nonEbtPaid)
    const remainingDue = round2(Math.max(0, adjustedOrderTotal - totalApplied))
    const overpaidNonEbt = round2(Math.max(0, totalApplied - adjustedOrderTotal))
    const explicitCashOver = round2(Math.max(0, cashHandedTotal - cashAppliedTotal))
    const changeDue = round2(explicitCashOver + (cashAppliedTotal > 0 ? overpaidNonEbt : 0))

    return {
        subtotal: cleanSubtotal,
        ebtFoodSubtotalCovered,
        taxableRemainingSubtotal,
        taxAmount,
        adjustedOrderTotal,
        nonEbtPaid,
        totalApplied,
        remainingDue,
        cashAppliedTotal,
        cashHandedTotal,
        changeDue,
        cardChargedTotal,
        cardSwipeCount,
        giftCardTotal,
        ebtCashTotal,
        requiresCashDrawerKick: cashAppliedTotal > 0,
        isFullyPaid: adjustedOrderTotal > 0 && remainingDue <= 0.009,
    }
}

/**
 * Splits an order into `ways` equal shares (2..10), assigning any $0.01 rounding
 * remainder to the final share and respecting 0% tax on any share paid via `EBT_FOOD`.
 */
export function computeEqualSplitLegs(
    subtotal: number,
    taxRatePct: number,
    ways: number,
    methodsByShare: SplitTenderMethod[],
    isEs = true
): SplitTenderLeg[] {
    const n = Math.max(2, Math.min(10, Math.floor(Number(ways) || 2)))
    const cleanSubtotal = round2(Math.max(0, Number(subtotal || 0)))
    if (cleanSubtotal <= 0) return []

    // 1. Divide food subtotal into N equal parts with exact cent remainder on the last share
    const baseSubShare = Math.floor((cleanSubtotal * 100) / n) / 100
    const subShares: number[] = []
    let accSub = 0
    for (let i = 0; i < n; i++) {
        if (i === n - 1) {
            subShares.push(round2(cleanSubtotal - accSub))
        } else {
            subShares.push(baseSubShare)
            accSub = round2(accSub + baseSubShare)
        }
    }

    // 2. Determine methods for each share
    const resolvedMethods: SplitTenderMethod[] = []
    for (let i = 0; i < n; i++) {
        resolvedMethods.push(methodsByShare[i] || 'CARD_NFC')
    }

    // 3. Calculate total taxable subtotal across non-EBT_FOOD shares so total tax matches CDTFA Reg. 1603
    const taxableIndexes: number[] = []
    let taxableSubSum = 0
    for (let i = 0; i < n; i++) {
        if (resolvedMethods[i] !== 'EBT_FOOD') {
            taxableIndexes.push(i)
            taxableSubSum = round2(taxableSubSum + subShares[i])
        }
    }
    const totalTax = taxableSubSum <= 0 ? 0 : round2((taxableSubSum * Math.max(0, taxRatePct)) / 100)

    const taxShares = new Array<number>(n).fill(0)
    if (taxableIndexes.length > 0 && totalTax > 0) {
        let accTax = 0
        for (let k = 0; k < taxableIndexes.length; k++) {
            const idx = taxableIndexes[k]
            if (k === taxableIndexes.length - 1) {
                taxShares[idx] = round2(totalTax - accTax)
            } else {
                const shareTax = Math.floor(((subShares[idx] / taxableSubSum) * totalTax) * 100) / 100
                taxShares[idx] = shareTax
                accTax = round2(accTax + shareTax)
            }
        }
    }

    return subShares.map((sub, i) => ({
        id: `equal-${i + 1}`,
        method: resolvedMethods[i],
        amount: round2(sub + taxShares[i]),
        label: isEs ? `Persona ${i + 1} de ${n}` : `Guest ${i + 1} of ${n}`,
    }))
}

export interface SplitGroupInput {
    key: string
    label: string
    rawSubtotal: number
    method: SplitTenderMethod
}

/**
 * Computes exact split tender legs for Plate/Bag Split (`BY_PLATE`) or Item/Payer Split (`BY_ITEM`),
 * prorating order discounts across groups and applying 0% tax to any group tendered with `EBT_FOOD`.
 */
export function computeGroupSplitLegs(
    groups: SplitGroupInput[],
    discountedSubtotal: number,
    taxRatePct: number
): SplitTenderLeg[] {
    const active = groups.filter(g => g.rawSubtotal > 0)
    const cleanSub = round2(Math.max(0, Number(discountedSubtotal || 0)))
    if (active.length === 0 || cleanSub <= 0) return []

    const rawTotal = active.reduce((s, g) => round2(s + g.rawSubtotal), 0)
    if (rawTotal <= 0) return []

    // 1. Prorate discountedSubtotal across active groups to the exact penny
    const netSubShares: number[] = []
    let accSub = 0
    for (let i = 0; i < active.length; i++) {
        if (i === active.length - 1) {
            netSubShares.push(round2(Math.max(0, cleanSub - accSub)))
        } else {
            const share = round2((active[i].rawSubtotal / rawTotal) * cleanSub)
            netSubShares.push(share)
            accSub = round2(accSub + share)
        }
    }

    // 2. Compute tax only on non-EBT_FOOD groups
    const taxableIndexes: number[] = []
    let taxableSubSum = 0
    for (let i = 0; i < active.length; i++) {
        if (active[i].method !== 'EBT_FOOD') {
            taxableIndexes.push(i)
            taxableSubSum = round2(taxableSubSum + netSubShares[i])
        }
    }
    const totalTax = taxableSubSum <= 0 ? 0 : round2((taxableSubSum * Math.max(0, taxRatePct)) / 100)

    const taxShares = new Array<number>(active.length).fill(0)
    if (taxableIndexes.length > 0 && totalTax > 0) {
        let accTax = 0
        for (let k = 0; k < taxableIndexes.length; k++) {
            const idx = taxableIndexes[k]
            if (k === taxableIndexes.length - 1) {
                taxShares[idx] = round2(totalTax - accTax)
            } else {
                const shareTax = round2((netSubShares[idx] / taxableSubSum) * totalTax)
                taxShares[idx] = shareTax
                accTax = round2(accTax + shareTax)
            }
        }
    }

    return active.map((g, i) => ({
        id: `grp-${g.key}`,
        method: g.method,
        amount: round2(netSubShares[i] + taxShares[i]),
        label: g.label,
    }))
}

/**
 * Formats a concise receipt & database description of all legs in a Multi-Tender order.
 */
export function formatSplitTenderReceiptLabel(
    mode: SplitPaymentMode,
    legs: SplitTenderLeg[],
    summary: MultiTenderSummary
): string {
    const modeTag =
        mode === 'BY_EQUAL'
            ? `PARTES IGUALES (${legs.length})`
            : mode === 'BY_PLATE'
                ? `POR PLATO/BOLSA (${legs.length})`
                : mode === 'BY_ITEM'
                    ? `POR ARTÍCULOS (${legs.length})`
                    : `MULTI-MÉTODO (${legs.length})`
    const parts = legs
        .filter(l => l.amount > 0)
        .map(l => `${SPLIT_TENDER_METHOD_META[l.method].shortEs} $${l.amount.toFixed(2)}`)
    const changeTag = summary.changeDue > 0 ? ` · CAMBIO $${summary.changeDue.toFixed(2)}` : ''
    return `PAGO DIVIDIDO [${modeTag}]: ${parts.join(' + ')}${changeTag}`
}

// -----------------------------------------------------------------------------
// Drive-Thru & Counter Beverage Organization Engine
// Eliminates alphabetical chaos by grouping drinks into 3 operational zones
// (Aguas Frescas -> Sodas/Dispensador -> Calientes/Botella/Ollas) and pairing
// Medium 22oz + Large 32oz side-by-side inside each flavor card.
// -----------------------------------------------------------------------------
export type BeverageCategory = 'AGUAS_FRESCAS' | 'SODAS_FOUNTAIN' | 'HOT_BOTTLED_OLLA'

export type BeverageSize = 'MEDIUM' | 'LARGE' | 'SINGLE'

export type BeverageViewFilter = 'PAIRED' | 'LARGE_ONLY' | 'MEDIUM_ONLY' | 'HOT_ONLY'

export interface BeverageFlavorMeta {
    flavorKey: string
    category: BeverageCategory
    size: BeverageSize
    displayEs: string
    displayEn: string
    emoji: string
    accentBorderCls: string
    cardTintCls: string
    flavorBadgeCls: string
    sortOrder: number
}

interface FlavorDefinition {
    flavorKey: string
    match: RegExp
    category: BeverageCategory
    displayEs: string
    displayEn: string
    emoji: string
    accentBorderCls: string
    cardTintCls: string
    flavorBadgeCls: string
    baseOrder: number
}

const BEVERAGE_FLAVOR_DEFINITIONS: FlavorDefinition[] = [
    // 1. AGUAS FRESCAS CASERAS (Ordered by real chain sales: Horchata #1 -> Jamaica #2 -> Piña #3 -> Tamarindo #4)
    {
        flavorKey: 'horchata',
        match: /\bhorchata\b/,
        category: 'AGUAS_FRESCAS',
        displayEs: 'Horchata',
        displayEn: 'Horchata',
        emoji: '',
        accentBorderCls: 'border-l-amber-600',
        cardTintCls: 'bg-amber-50/75 border-amber-200',
        flavorBadgeCls: 'bg-amber-600 text-white',
        baseOrder: 10,
    },
    {
        flavorKey: 'jamaica',
        match: /\bjamaica\b/,
        category: 'AGUAS_FRESCAS',
        displayEs: 'Jamaica',
        displayEn: 'Hibiscus (Jamaica)',
        emoji: '',
        accentBorderCls: 'border-l-rose-700',
        cardTintCls: 'bg-rose-50/75 border-rose-200',
        flavorBadgeCls: 'bg-rose-700 text-white',
        baseOrder: 20,
    },
    {
        flavorKey: 'pina',
        match: /\bpina\b/,
        category: 'AGUAS_FRESCAS',
        displayEs: 'Piña',
        displayEn: 'Pineapple (Piña)',
        emoji: '',
        accentBorderCls: 'border-l-yellow-500',
        cardTintCls: 'bg-yellow-50/80 border-yellow-300',
        flavorBadgeCls: 'bg-yellow-500 text-slate-950',
        baseOrder: 30,
    },
    {
        flavorKey: 'tamarindo',
        match: /\btamarindo\b/,
        category: 'AGUAS_FRESCAS',
        displayEs: 'Tamarindo',
        displayEn: 'Tamarind',
        emoji: '',
        accentBorderCls: 'border-l-orange-800',
        cardTintCls: 'bg-orange-50/75 border-orange-200',
        flavorBadgeCls: 'bg-orange-800 text-white',
        baseOrder: 40,
    },

    // 2. SODAS Y REFRESCOS DE FUENTE / DISPENSADOR (Ordered by real Drive-Thru demand)
    {
        flavorKey: 'coke_zero',
        match: /\bcoke zero\b/,
        category: 'SODAS_FOUNTAIN',
        displayEs: 'Coke Zero',
        displayEn: 'Coke Zero',
        emoji: '',
        accentBorderCls: 'border-l-slate-900',
        cardTintCls: 'bg-slate-100/85 border-slate-300',
        flavorBadgeCls: 'bg-slate-900 text-white',
        baseOrder: 180,
    },
    {
        flavorKey: 'diet_coke',
        match: /\bdiet coke\b/,
        category: 'SODAS_FOUNTAIN',
        displayEs: 'Diet Coke',
        displayEn: 'Diet Coke',
        emoji: '',
        accentBorderCls: 'border-l-slate-500',
        cardTintCls: 'bg-slate-50 border-slate-300',
        flavorBadgeCls: 'bg-slate-600 text-white',
        baseOrder: 170,
    },
    {
        flavorKey: 'coke',
        match: /\bcoke\b/,
        category: 'SODAS_FOUNTAIN',
        displayEs: 'Coca-Cola',
        displayEn: 'Coca-Cola (Coke)',
        emoji: '',
        accentBorderCls: 'border-l-red-600',
        cardTintCls: 'bg-red-50/75 border-red-200',
        flavorBadgeCls: 'bg-red-600 text-white',
        baseOrder: 110,
    },
    {
        flavorKey: 'sprite',
        match: /\bsprite\b/,
        category: 'SODAS_FOUNTAIN',
        displayEs: 'Sprite',
        displayEn: 'Sprite',
        emoji: '',
        accentBorderCls: 'border-l-emerald-600',
        cardTintCls: 'bg-emerald-50/75 border-emerald-200',
        flavorBadgeCls: 'bg-emerald-600 text-white',
        baseOrder: 120,
    },
    {
        flavorKey: 'orange_fanta',
        match: /\borange fanta\b/,
        category: 'SODAS_FOUNTAIN',
        displayEs: 'Fanta Naranja',
        displayEn: 'Orange Fanta',
        emoji: '',
        accentBorderCls: 'border-l-orange-500',
        cardTintCls: 'bg-orange-50/80 border-orange-200',
        flavorBadgeCls: 'bg-orange-500 text-white',
        baseOrder: 130,
    },
    {
        flavorKey: 'strawberry_fanta',
        match: /\bstrawberry fanta\b/,
        category: 'SODAS_FOUNTAIN',
        displayEs: 'Fanta Fresa',
        displayEn: 'Strawberry Fanta',
        emoji: '',
        accentBorderCls: 'border-l-pink-600',
        cardTintCls: 'bg-pink-50/80 border-pink-200',
        flavorBadgeCls: 'bg-pink-600 text-white',
        baseOrder: 140,
    },
    {
        flavorKey: 'lemonade',
        match: /\blemonade\b/,
        category: 'SODAS_FOUNTAIN',
        displayEs: 'Limonada',
        displayEn: 'Lemonade',
        emoji: '',
        accentBorderCls: 'border-l-amber-400',
        cardTintCls: 'bg-amber-50/75 border-amber-200',
        flavorBadgeCls: 'bg-amber-500 text-slate-950',
        baseOrder: 150,
    },
    {
        flavorKey: 'iced_tea',
        match: /\biced tea\b/,
        category: 'SODAS_FOUNTAIN',
        displayEs: 'Té Helado (Iced Tea)',
        displayEn: 'Iced Tea',
        emoji: '',
        accentBorderCls: 'border-l-amber-700',
        cardTintCls: 'bg-amber-50/70 border-amber-200',
        flavorBadgeCls: 'bg-amber-800 text-white',
        baseOrder: 160,
    },

    // 3. CALIENTES, AGUA EMBOTELLADA Y OLLAS
    {
        flavorKey: 'bottled_water',
        match: /\bbottled water\b/,
        category: 'HOT_BOTTLED_OLLA',
        displayEs: 'Agua Embotellada',
        displayEn: 'Bottled Water',
        emoji: '',
        accentBorderCls: 'border-l-cyan-500',
        cardTintCls: 'bg-cyan-50/85 border-cyan-200',
        flavorBadgeCls: 'bg-cyan-600 text-white',
        baseOrder: 210,
    },
    {
        flavorKey: 'champurrado',
        match: /^champurrado$/,
        category: 'HOT_BOTTLED_OLLA',
        displayEs: 'Champurrado (16oz)',
        displayEn: 'Champurrado (16oz)',
        emoji: '',
        accentBorderCls: 'border-l-amber-900',
        cardTintCls: 'bg-amber-100/70 border-amber-300',
        flavorBadgeCls: 'bg-amber-900 text-white',
        baseOrder: 220,
    },
    {
        flavorKey: 'cafe_de_olla',
        match: /^cafe de olla$/,
        category: 'HOT_BOTTLED_OLLA',
        displayEs: 'Café de Olla (16oz)',
        displayEn: 'Café de Olla (16oz)',
        emoji: '',
        accentBorderCls: 'border-l-amber-800',
        cardTintCls: 'bg-amber-50/85 border-amber-200',
        flavorBadgeCls: 'bg-amber-800 text-white',
        baseOrder: 230,
    },
    {
        flavorKey: 'coffee',
        match: /^coffee$/,
        category: 'HOT_BOTTLED_OLLA',
        displayEs: 'Café Regular (16oz)',
        displayEn: 'Regular Coffee (16oz)',
        emoji: '',
        accentBorderCls: 'border-l-stone-700',
        cardTintCls: 'bg-stone-100/80 border-stone-300',
        flavorBadgeCls: 'bg-stone-700 text-white',
        baseOrder: 240,
    },
    {
        flavorKey: 'olla_champurrado',
        match: /\bolla champurrado\b/,
        category: 'HOT_BOTTLED_OLLA',
        displayEs: 'Olla Champurrado (96oz · Caja)',
        displayEn: 'Champurrado Box (96oz · Olla)',
        emoji: '',
        accentBorderCls: 'border-l-purple-700',
        cardTintCls: 'bg-purple-50/80 border-purple-200',
        flavorBadgeCls: 'bg-purple-700 text-white',
        baseOrder: 250,
    },
    {
        flavorKey: 'olla_cafe_de_olla',
        match: /\bolla cafe de olla\b/,
        category: 'HOT_BOTTLED_OLLA',
        displayEs: 'Olla Café de Olla (96oz · Caja)',
        displayEn: 'Café de Olla Box (96oz · Olla)',
        emoji: '',
        accentBorderCls: 'border-l-purple-700',
        cardTintCls: 'bg-purple-50/80 border-purple-200',
        flavorBadgeCls: 'bg-purple-700 text-white',
        baseOrder: 260,
    },
]

/**
 * Classifies any beverage item by operational Drive-Thru category, canonical flavor,
 * and size (`MEDIUM` 22oz, `LARGE` 32oz, or `SINGLE`).
 */
export function classifyBeverageItem(itemName: string): BeverageFlavorMeta {
    const n = normalizeText(itemName)
    const size: BeverageSize = /^large\b/.test(n)
        ? 'LARGE'
        : /^medium\b/.test(n)
            ? 'MEDIUM'
            : 'SINGLE'

    for (const def of BEVERAGE_FLAVOR_DEFINITIONS) {
        if (def.match.test(n)) {
            // Within the same flavor, Medium (22oz) sorts right before Large (32oz)
            const sizeOffset = size === 'MEDIUM' ? 0 : size === 'LARGE' ? 1 : 2
            return {
                flavorKey: def.flavorKey,
                category: def.category,
                size,
                displayEs: def.displayEs,
                displayEn: def.displayEn,
                emoji: '',
                accentBorderCls: def.accentBorderCls,
                cardTintCls: def.cardTintCls,
                flavorBadgeCls: def.flavorBadgeCls,
                sortOrder: def.baseOrder + sizeOffset,
            }
        }
    }

    const stripped = String(itemName || '').replace(/^(Large|Medium)\s+/i, '').replace(/\s*\(In Store\)\s*$/i, '').trim()
    return {
        flavorKey: normalizeText(stripped) || 'other_drink',
        category: 'HOT_BOTTLED_OLLA',
        size,
        displayEs: stripped || itemName,
        displayEn: stripped || itemName,
        emoji: '',
        accentBorderCls: 'border-l-sky-600',
        cardTintCls: 'bg-sky-50/75 border-sky-200',
        flavorBadgeCls: 'bg-sky-700 text-white',
        sortOrder: 300,
    }
}

/** Deterministic sort key for `bebidas` items so Aguas Frescas -> Sodas -> Hot/Bottled always sort cleanly. */
export function beverageSortKey(itemName: string): number {
    return classifyBeverageItem(itemName).sortOrder
}

export interface BeverageFlavorPair {
    flavorKey: string
    category: BeverageCategory
    displayEs: string
    displayEn: string
    emoji: string
    accentBorderCls: string
    cardTintCls: string
    flavorBadgeCls: string
    sortOrder: number
    mediumItem: RegisterCatalogItem | null
    largeItem: RegisterCatalogItem | null
    singleItem: RegisterCatalogItem | null
}

/**
 * Groups `bebidas` items into 3 Drive-Thru sections (`aguasFrescas`, `sodasFountain`, `hotAndBottled`),
 * pairing `Medium 22oz` and `Large 32oz` on the same flavor card so the cashier never hunts across rows.
 */
export function groupBeveragesByFlavor(items: RegisterCatalogItem[]): {
    aguasFrescas: BeverageFlavorPair[]
    sodasFountain: BeverageFlavorPair[]
    hotAndBottled: BeverageFlavorPair[]
} {
    const map = new Map<string, BeverageFlavorPair>()
    for (const item of items) {
        if (item.family !== 'bebidas') continue
        const meta = classifyBeverageItem(item.name)
        let entry = map.get(meta.flavorKey)
        if (!entry) {
            entry = {
                flavorKey: meta.flavorKey,
                category: meta.category,
                displayEs: meta.displayEs,
                displayEn: meta.displayEn,
                emoji: meta.emoji,
                accentBorderCls: meta.accentBorderCls,
                cardTintCls: meta.cardTintCls,
                flavorBadgeCls: meta.flavorBadgeCls,
                sortOrder: meta.sortOrder,
                mediumItem: null,
                largeItem: null,
                singleItem: null,
            }
            map.set(meta.flavorKey, entry)
        }
        if (meta.size === 'MEDIUM') entry.mediumItem = item
        else if (meta.size === 'LARGE') entry.largeItem = item
        else entry.singleItem = item
    }

    const all = [...map.values()].sort((a, b) => a.sortOrder - b.sortOrder)
    return {
        aguasFrescas: all.filter(p => p.category === 'AGUAS_FRESCAS'),
        sodasFountain: all.filter(p => p.category === 'SODAS_FOUNTAIN'),
        hotAndBottled: all.filter(p => p.category === 'HOT_BOTTLED_OLLA'),
    }
}

/**
 * Given a cold drink item name (`Medium Horchata` or `Large Horchata`), finds its opposite-size
 * counterpart (`Large Horchata` or `Medium Horchata`) for 1-tap size swapping on the ticket.
 */
export function findCounterpartBeverageSize(
    currentItemName: string,
    bebidasItems: RegisterCatalogItem[]
): RegisterCatalogItem | null {
    const meta = classifyBeverageItem(currentItemName)
    if (meta.size !== 'MEDIUM' && meta.size !== 'LARGE') return null
    const targetSize: BeverageSize = meta.size === 'MEDIUM' ? 'LARGE' : 'MEDIUM'
    return (
        bebidasItems.find(it => {
            const m = classifyBeverageItem(it.name)
            return m.flavorKey === meta.flavorKey && m.size === targetSize
        }) || null
    )
}
