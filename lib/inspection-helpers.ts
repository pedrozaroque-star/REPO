/**
 * @module lib/inspection-helpers
 * @description Fuente única de verdad para el módulo Supervisor (`/inspecciones`) de Tacos Gavilan:
 *              semáforo de calificaciones, fechas/turnos/duración en zona horaria `America/Los_Angeles`,
 *              resolución bilingüe de respuestas/comentarios/fotos JSONB, cálculo de puntajes con `N/A`
 *              en las 8 secciones (incluyendo `equipment_score`) y matriz RBAC unificada.
 * @businessRules
 * - Semáforo oficial unificado: Verde `>= 87%`, Ámbar `70%–86%`, Rojo `< 70%`, Neutro cuando es `null` (100% N/A).
 * - Día laboral en `America/Los_Angeles`: inicia a las `06:00 AM` y termina a las `05:59 AM` del día siguiente.
 * - Turno `AM`: `06:00–16:59`; Turno `PM`: `17:00–05:59`.
 * - Respuestas `'NA'` / `'N/A'` se excluyen del denominador; secciones 100% `N/A` devuelven `null` (nunca `0%` ni `NaN`).
 * - `overallScore` usa promedio ponderado por ítem evaluado (`Math.round(totalScoredSum / totalScoredCount)`), en paridad 1:1 con `analyzeInspectionAnswers` en `app/api/inspections/_shared.ts`.
 * - `findings_count = failed_items_count + partial_items_count` (ítems con puntaje `< 100` excluyendo `N/A`).
 * - RBAC estricto:
 *   * `admin` puede crear, editar sin GPS (`canAdminEditWithoutGps`), aprobar/rechazar, subir corrección y eliminar.
 *   * `supervisor` ve por defecto `'mine'` (sus tiendas asignadas) con opción a `'all'`, puede crear/editar propias, y NUNCA auto-aprobarse.
 *   * `regional_manager` accede a todas las tiendas, puede crear/editar y aprobar.
 *   * `manager` (`gerente`/`general_manager`) estrictamente acotado a su tienda (nunca *fail-open*), solo lectura + subir correcciones.
 *   * `auditor` solo lectura global.
 * @dataFlow
 * - Consumido por `app/inspecciones/*`, `components/inspections/InspectionForm.tsx`, `components/ChecklistReviewModal.tsx`,
 *   `components/checklists/ScoreGauge.tsx`, `components/checklists/AnswerDisplay.tsx` y rutas `/api/inspections/*`.
 * @notes
 * - Creado en la remodelación integral del módulo Supervisor (2026-12-03) eliminando 7 duplicaciones históricas.
 * - Todos los cálculos de fecha/hora usan `Intl.DateTimeFormat.formatToParts` (inmune a bugs de Safari/DST).
 */

import { getTranslatedSupervisor, normalizeTranslationKey } from './supervisor-translations'
import { getNumericValue } from './scoreCalculator'

export const LA_TIMEZONE = 'America/Los_Angeles'

export const SCORE_GREEN_MIN = 87
export const SCORE_AMBER_MIN = 70

export type InspectionScoreTone = 'green' | 'amber' | 'red' | 'neutral'

export interface InspectionScoreStyles {
    tone: InspectionScoreTone
    textClass: string
    badgeClass: string
    borderClass: string
    strokeColor: string
}

export function getInspectionScoreTone(score: number | null | undefined): InspectionScoreTone {
    if (score === null || score === undefined || !Number.isFinite(score)) return 'neutral'
    if (score >= SCORE_GREEN_MIN) return 'green'
    if (score >= SCORE_AMBER_MIN) return 'amber'
    return 'red'
}

export function getInspectionScoreStyles(score: number | null | undefined): InspectionScoreStyles {
    const tone = getInspectionScoreTone(score)
    switch (tone) {
        case 'green':
            return {
                tone,
                textClass: 'text-emerald-700 dark:text-emerald-400',
                badgeClass:
                    'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800',
                borderClass: 'border-emerald-200 dark:border-emerald-800',
                strokeColor: '#10b981',
            }
        case 'amber':
            return {
                tone,
                textClass: 'text-amber-700 dark:text-amber-400',
                badgeClass:
                    'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800',
                borderClass: 'border-amber-200 dark:border-amber-800',
                strokeColor: '#f59e0b',
            }
        case 'red':
            return {
                tone,
                textClass: 'text-red-700 dark:text-red-400',
                badgeClass:
                    'bg-red-50 text-red-800 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-800',
                borderClass: 'border-red-200 dark:border-red-800',
                strokeColor: '#ef4444',
            }
        default:
            return {
                tone: 'neutral',
                textClass: 'text-slate-600 dark:text-slate-400',
                badgeClass:
                    'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
                borderClass: 'border-slate-200 dark:border-slate-700',
                strokeColor: '#94a3b8',
            }
    }
}

// ============================================================================
// ZONA HORARIA LA (America/Los_Angeles), DÍA LABORAL 6:00 AM Y DURACIÓN
// ============================================================================

interface LAParts {
    year: number
    month: number
    day: number
    hour: number
    minute: number
    second: number
}

function getLAParts(date: Date): LAParts {
    const fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: LA_TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
    })
    const parts = fmt.formatToParts(date)
    const map: Record<string, string> = {}
    for (const p of parts) {
        if (p.type !== 'literal') map[p.type] = p.value
    }
    const rawHour = Number(map.hour ?? 0)
    return {
        year: Number(map.year ?? 1970),
        month: Number(map.month ?? 1),
        day: Number(map.day ?? 1),
        hour: rawHour === 24 ? 0 : rawHour,
        minute: Number(map.minute ?? 0),
        second: Number(map.second ?? 0),
    }
}

export function shiftIsoDateDays(isoDate: string, deltaDays: number): string {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim())
    if (!match) return isoDate
    const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0))
    d.setUTCDate(d.getUTCDate() + deltaDays)
    const y = d.getUTCFullYear()
    const m = String(d.getUTCMonth() + 1).padStart(2, '0')
    const day = String(d.getUTCDate()).padStart(2, '0')
    return `${y}-${m}-${day}`
}

/**
 * Devuelve la fecha de día laboral (`YYYY-MM-DD`) en `America/Los_Angeles` aplicando el corte de `06:00 AM`.
 * Si ya se recibe un string plano `YYYY-MM-DD`, se respeta intacto sin corrimiento de zona horaria.
 */
export function getLABusinessDateISO(date?: Date | string | null): string {
    if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
        return date.trim()
    }
    const target = date ? (date instanceof Date ? date : new Date(date)) : new Date()
    if (isNaN(target.getTime())) {
        return getLABusinessDateISO(new Date())
    }
    const p = getLAParts(target)
    const calIso = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
    return p.hour < 6 ? shiftIsoDateDays(calIso, -1) : calIso
}

/**
 * Devuelve la hora actual o del instante indicado en `America/Los_Angeles` en formato `HH:mm` (24h).
 */
export function getLATimeHHMM(date?: Date | string | null): string {
    const target = date ? (date instanceof Date ? date : new Date(date)) : new Date()
    if (isNaN(target.getTime())) return '00:00'
    const p = getLAParts(target)
    return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`
}

/**
 * Determina el turno operativo (`'AM'` o `'PM'`) en `America/Los_Angeles`:
 * - `AM`: `06:00` a `16:59`
 * - `PM`: `17:00` a `05:59`
 * Acepta `Date`, timestamp ISO o string horario `'HH:mm'` / `'HH:mm:ss'`.
 */
export function getLAShift(dateOrTime?: Date | string | null): 'AM' | 'PM' {
    if (typeof dateOrTime === 'string') {
        const trimmed = dateOrTime.trim()
        const hhmm = /^(\d{1,2}):(\d{2})(?::\d{2})?/.exec(trimmed)
        if (hhmm) {
            const hour = Number(hhmm[1])
            if (Number.isFinite(hour) && hour >= 0 && hour <= 23) {
                return hour >= 6 && hour < 17 ? 'AM' : 'PM'
            }
        }
        const parsed = new Date(trimmed)
        if (!isNaN(parsed.getTime())) {
            const { hour } = getLAParts(parsed)
            return hour >= 6 && hour < 17 ? 'AM' : 'PM'
        }
        return 'AM'
    }
    const target = dateOrTime instanceof Date && !isNaN(dateOrTime.getTime()) ? dateOrTime : new Date()
    const { hour } = getLAParts(target)
    return hour >= 6 && hour < 17 ? 'AM' : 'PM'
}

/**
 * Formatea una fecha de inspección (`YYYY-MM-DD` o timestamp ISO) en idioma `'es'` o `'en'`
 * sin sufrir corrimientos `-1 día` por UTC.
 */
export function formatInspectionDate(
    isoDate: string | Date | null | undefined,
    lang: 'es' | 'en' = 'es'
): string {
    if (!isoDate) return '—'
    try {
        const locale = lang === 'en' ? 'en-US' : 'es-MX'
        if (typeof isoDate === 'string') {
            const trimmed = isoDate.trim()
            const plain = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed)
            if (plain) {
                const utcNoon = new Date(Date.UTC(Number(plain[1]), Number(plain[2]) - 1, Number(plain[3]), 12, 0, 0))
                return new Intl.DateTimeFormat(locale, {
                    timeZone: 'UTC',
                    day: '2-digit',
                    month: 'short',
                    year: 'numeric',
                })
                    .format(utcNoon)
                    .replace(/\./g, '')
            }
        }
        const d = isoDate instanceof Date ? isoDate : new Date(isoDate)
        if (isNaN(d.getTime())) return '—'
        return new Intl.DateTimeFormat(locale, {
            timeZone: LA_TIMEZONE,
            day: '2-digit',
            month: 'short',
            year: 'numeric',
        })
            .format(d)
            .replace(/\./g, '')
    } catch {
        return '—'
    }
}

/**
 * Convierte `'14:43'`, `'14:43:00'` o un timestamp ISO a formato legible 12h (`'2:43 PM'`).
 */
export function formatInspectionTime12h(timeStr?: string | null): string {
    if (!timeStr) return '—'
    const trimmed = String(timeStr).trim()
    if (!trimmed) return '—'

    const hhmm = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(trimmed)
    if (hhmm && !trimmed.includes('T') && !trimmed.includes('-')) {
        const h24 = Number(hhmm[1])
        const mins = Number(hhmm[2])
        if (!Number.isFinite(h24) || !Number.isFinite(mins) || h24 < 0 || h24 > 23 || mins < 0 || mins > 59) {
            return '—'
        }
        const suffix = h24 >= 12 ? 'PM' : 'AM'
        const h12 = h24 % 12 === 0 ? 12 : h24 % 12
        return `${h12}:${String(mins).padStart(2, '0')} ${suffix}`
    }

    const d = new Date(trimmed)
    if (isNaN(d.getTime())) return trimmed
    const p = getLAParts(d)
    const suffix = p.hour >= 12 ? 'PM' : 'AM'
    const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12
    return `${h12}:${String(p.minute).padStart(2, '0')} ${suffix}`
}

/**
 * Calcula la duración en minutos entre `startTime` y `endTime` (`HH:mm` o `HH:mm:ss`),
 * contemplando cruces de medianoche (ej. `23:50` -> `00:25` = `35` min).
 */
export function calculateInspectionDurationMinutes(
    startTime?: string | null,
    endTime?: string | null
): number | null {
    if (!startTime || !endTime) return null
    const startMatch = /^(\d{1,2}):(\d{2})/.exec(String(startTime).trim())
    const endMatch = /^(\d{1,2}):(\d{2})/.exec(String(endTime).trim())
    if (!startMatch || !endMatch) return null

    const startH = Number(startMatch[1])
    const startM = Number(startMatch[2])
    const endH = Number(endMatch[1])
    const endM = Number(endMatch[2])
    if (
        !Number.isFinite(startH) ||
        !Number.isFinite(startM) ||
        !Number.isFinite(endH) ||
        !Number.isFinite(endM)
    ) {
        return null
    }

    let diff = endH * 60 + endM - (startH * 60 + startM)
    if (diff < 0) diff += 24 * 60
    return diff
}

/**
 * Formatea la duración entre `startTime` y `endTime` (`'45 min'`, `'1h 15m'`, o `'N/A'`).
 */
export function calculateInspectionDuration(
    startTime?: string | null,
    endTime?: string | null
): string {
    const minsTotal = calculateInspectionDurationMinutes(startTime, endTime)
    if (minsTotal === null) return 'N/A'
    const hours = Math.floor(minsTotal / 60)
    const mins = minsTotal % 60
    return hours > 0 ? `${hours}h ${mins}m` : `${mins} min`
}

// ============================================================================
// NORMALIZACIÓN BILINGÜE, RESOLUCIÓN DE RESPUESTAS Y SCORING CON N/A (8 SECCIONES)
// ============================================================================

export type InspectionSectionScoreColumn =
    | 'service_score'
    | 'meat_score'
    | 'food_score'
    | 'tortilla_score'
    | 'cleaning_score'
    | 'log_score'
    | 'grooming_score'
    | 'equipment_score'

export interface InspectionTemplateQuestionLike {
    id: string
    text: string
    original_text?: string
    text_en?: string | null
    type?: string
    required_photo?: boolean
    photo_policy?: 'optional' | 'always' | 'rotating' | 'on_finding' | string | null
    applies_only_drivethru?: boolean | null
}

export interface InspectionTemplateSectionLike {
    id?: string
    title: string
    original_title?: string
    title_en?: string | null
    questions: InspectionTemplateQuestionLike[]
}

/**
 * Normaliza texto eliminando tildes, backticks/grados (`°F` / `` `F ``), mayúsculas y signos
 * para garantizar emparejamiento exacto entre español, inglés y variantes tipográficas históricas.
 */
export function normalizeTextKey(str?: string | null): string {
    return normalizeTranslationKey(str || '')
}

const SECTION_COLUMN_BY_NORMALIZED_TITLE: Record<string, InspectionSectionScoreColumn> = {
    [normalizeTextKey('Servicio al Cliente')]: 'service_score',
    [normalizeTextKey('Customer Service')]: 'service_score',
    [normalizeTextKey('Procedimiento de Carnes')]: 'meat_score',
    [normalizeTextKey('Meat Procedures')]: 'meat_score',
    [normalizeTextKey('Preparación de Alimentos')]: 'food_score',
    [normalizeTextKey('Food Preparation')]: 'food_score',
    [normalizeTextKey('Seguimiento a Tortillas')]: 'tortilla_score',
    [normalizeTextKey('Tortilla Monitoring')]: 'tortilla_score',
    [normalizeTextKey('Limpieza General y Baños')]: 'cleaning_score',
    [normalizeTextKey('General Cleaning & Bathrooms')]: 'cleaning_score',
    [normalizeTextKey('Checklists y Bitácoras')]: 'log_score',
    [normalizeTextKey('Checklists & Logs')]: 'log_score',
    [normalizeTextKey('Aseo Personal')]: 'grooming_score',
    [normalizeTextKey('Personal Grooming')]: 'grooming_score',
    [normalizeTextKey('Equipo/Estaciones')]: 'equipment_score',
    [normalizeTextKey('Equipo / Estaciones')]: 'equipment_score',
    [normalizeTextKey('Equipment/Stations')]: 'equipment_score',
    [normalizeTextKey('Equipment / Stations')]: 'equipment_score',
}

export function getSectionScoreColumn(sectionTitle?: string | null): InspectionSectionScoreColumn | null {
    if (!sectionTitle) return null
    const norm = normalizeTextKey(sectionTitle)
    if (SECTION_COLUMN_BY_NORMALIZED_TITLE[norm]) {
        return SECTION_COLUMN_BY_NORMALIZED_TITLE[norm]
    }
    const engNorm = normalizeTextKey(getTranslatedSupervisor(sectionTitle, 'en'))
    if (SECTION_COLUMN_BY_NORMALIZED_TITLE[engNorm]) {
        return SECTION_COLUMN_BY_NORMALIZED_TITLE[engNorm]
    }
    if (norm.includes('servicio') || norm.includes('customer service')) return 'service_score'
    if (norm.includes('carne') || norm.includes('meat')) return 'meat_score'
    if (norm.includes('alimento') || norm.includes('food prep')) return 'food_score'
    if (norm.includes('tortilla')) return 'tortilla_score'
    if (norm.includes('limpieza') || norm.includes('bano') || norm.includes('cleaning')) return 'cleaning_score'
    if (norm.includes('bitacora') || norm.includes('checklist') || norm.includes('log')) return 'log_score'
    if (norm.includes('aseo') || norm.includes('grooming')) return 'grooming_score'
    if (norm.includes('equipo') || norm.includes('estacion') || norm.includes('equipment')) return 'equipment_score'
    return null
}

export function parseRawAnswers(rawAnswers: unknown): Record<string, any> {
    if (!rawAnswers) return {}
    if (typeof rawAnswers === 'string') {
        try {
            const parsed = JSON.parse(rawAnswers)
            return parsed && typeof parsed === 'object' ? parsed : {}
        } catch {
            return {}
        }
    }
    return typeof rawAnswers === 'object' ? (rawAnswers as Record<string, any>) : {}
}

/**
 * Determina si una respuesta representa `N/A` (explícito o envuelto en objeto enriquecido).
 */
export function isAnswerNA(value: unknown): boolean {
    if (value === undefined || value === null) return false
    if (typeof value === 'object') {
        const obj = value as Record<string, any>
        if (obj.score !== undefined) return isAnswerNA(obj.score)
        if (obj.value !== undefined) return isAnswerNA(obj.value)
        if (obj.response !== undefined) return isAnswerNA(obj.response)
        return false
    }
    const upper = String(value).toUpperCase().trim()
    return upper === 'NA' || upper === 'N/A'
}

function getCandidateNormalizedLabels(question: InspectionTemplateQuestionLike): string[] {
    const out = new Set<string>()
    const add = (s?: string | null) => {
        const n = normalizeTextKey(s)
        if (n) out.add(n)
    }
    add(question.text)
    add(question.original_text)
    add(question.text_en)
    add(getTranslatedSupervisor(question.original_text || question.text, 'en'))
    add(getTranslatedSupervisor(question.text, 'es'))
    return Array.from(out)
}

function findMatchedSectionItems(
    answersObj: Record<string, any>,
    section: InspectionTemplateSectionLike
): { sectionKey: string; items: Record<string, any> } | null {
    if (section.title && answersObj[section.title]?.items) {
        return { sectionKey: section.title, items: answersObj[section.title].items }
    }
    if (section.original_title && answersObj[section.original_title]?.items) {
        return { sectionKey: section.original_title, items: answersObj[section.original_title].items }
    }
    if (section.title_en && answersObj[section.title_en]?.items) {
        return { sectionKey: section.title_en, items: answersObj[section.title_en].items }
    }

    const targets = new Set<string>(
        [
            normalizeTextKey(section.title),
            normalizeTextKey(section.original_title),
            normalizeTextKey(section.title_en),
            normalizeTextKey(getTranslatedSupervisor(section.original_title || section.title, 'en')),
            normalizeTextKey(getTranslatedSupervisor(section.title, 'es')),
        ].filter(Boolean)
    )

    for (const key of Object.keys(answersObj)) {
        if (key.startsWith('__')) continue
        const val = answersObj[key]
        if (!val || typeof val !== 'object' || !val.items) continue
        if (targets.has(normalizeTextKey(key))) {
            return { sectionKey: key, items: val.items }
        }
    }
    return null
}

function normalizePhotoArray(val: unknown): string[] {
    if (Array.isArray(val)) {
        return val.filter((u): u is string => typeof u === 'string' && u.trim().length > 5)
    }
    if (typeof val === 'string' && val.trim().length > 5) {
        return [val.trim()]
    }
    return []
}

const LEGACY_PHOTO_ID_RULES: Array<{ keywords: string[]; id: string }> = [
    { keywords: ['escurre', 'carnes', 'fifo'], id: '1585' },
    { keywords: ['frijoles', 'olla', 'cebollas'], id: '1774' },
    { keywords: ['controla', 'temperatura', '450'], id: '1584' },
    { keywords: ['utensilios', 'limpios', 'golpear'], id: '1586' },
    { keywords: ['vigila', 'cebolla', 'asada'], id: '1587' },
    { keywords: ['apertura', 'cierre', 'completo'], id: '1566' },
    { keywords: ['temperatura', 'agua', 'caliente'], id: '1556' },
]

function extractPhotosForQuestion(
    answersObj: Record<string, any>,
    question: InspectionTemplateQuestionLike,
    matchedItem?: { key?: string; item?: any } | null
): string[] {
    const photoSet = new Set<string>()
    const addAll = (urls: string[]) => urls.forEach(u => photoSet.add(u))

    const questionPhotosMap =
        answersObj['__question_photos'] || answersObj['question_photos'] || answersObj['photos'] || {}
    const textPhotosMap = answersObj['__text_photos'] || {}
    const candidateNorms = getCandidateNormalizedLabels(question)

    // 1. Direct by question.id
    if (question.id && questionPhotosMap[question.id]) {
        addAll(normalizePhotoArray(questionPhotosMap[question.id]))
    }
    // 2. Direct by exact text / original_text
    if (photoSet.size === 0 && question.text && questionPhotosMap[question.text]) {
        addAll(normalizePhotoArray(questionPhotosMap[question.text]))
    }
    if (photoSet.size === 0 && question.original_text && questionPhotosMap[question.original_text]) {
        addAll(normalizePhotoArray(questionPhotosMap[question.original_text]))
    }
    // 3. __text_photos exact or normalized (bilingual ES/EN)
    if (photoSet.size === 0 && textPhotosMap && typeof textPhotosMap === 'object') {
        for (const [tk, tv] of Object.entries(textPhotosMap)) {
            if (candidateNorms.includes(normalizeTextKey(tk))) {
                addAll(normalizePhotoArray(tv))
                if (photoSet.size > 0) break
            }
        }
    }
    // 4. Inside matched item itself or via its keys
    if (photoSet.size === 0 && matchedItem?.item) {
        const itm = matchedItem.item
        if (typeof itm === 'object') {
            addAll(normalizePhotoArray(itm.photos))
            addAll(normalizePhotoArray(itm.photo))
            const itemKeys = [
                itm.question_id,
                itm.id,
                itm.label,
                matchedItem.key,
                matchedItem.key?.startsWith('i') ? matchedItem.key.slice(1) : undefined,
            ].filter(Boolean) as string[]
            for (const pk of itemKeys) {
                if (questionPhotosMap[pk]) {
                    addAll(normalizePhotoArray(questionPhotosMap[pk]))
                    if (photoSet.size > 0) break
                }
            }
        }
    }
    // 5. Normalized key match directly in questionPhotosMap
    if (photoSet.size === 0 && questionPhotosMap && typeof questionPhotosMap === 'object') {
        for (const [pk, pv] of Object.entries(questionPhotosMap)) {
            const npk = normalizeTextKey(pk)
            if (npk.length > 5 && candidateNorms.includes(npk)) {
                addAll(normalizePhotoArray(pv))
                if (photoSet.size > 0) break
            }
        }
    }
    // 6. Legacy hardcoded ID bridge
    if (photoSet.size === 0 && questionPhotosMap && typeof questionPhotosMap === 'object') {
        const baseNorm = normalizeTextKey(question.original_text || question.text)
        for (const rule of LEGACY_PHOTO_ID_RULES) {
            if (rule.keywords.every(kw => baseNorm.includes(kw)) && questionPhotosMap[rule.id]) {
                addAll(normalizePhotoArray(questionPhotosMap[rule.id]))
                break
            }
        }
    }

    return Array.from(photoSet)
}

function normalizeResolvedAnswerValue(rawVal: any, questionType?: string): any {
    if (rawVal === undefined || rawVal === null) return undefined
    const unwrapped =
        typeof rawVal === 'object' && rawVal !== null
            ? rawVal.score !== undefined
                ? rawVal.score
                : rawVal.value !== undefined
                  ? rawVal.value
                  : rawVal.response !== undefined
                    ? rawVal.response
                    : undefined
            : rawVal

    if (unwrapped === undefined || unwrapped === null || unwrapped === '') return undefined
    if (isAnswerNA(unwrapped)) return 'NA'

    // En preguntas compliance / score_100 normalizar legacy 'SI'/'NO'/'PARCIAL' a 100/0/60
    if (questionType === 'compliance' || questionType === 'score_100') {
        const numeric = getNumericValue(unwrapped)
        if (numeric !== null) return numeric
    }

    return unwrapped
}

export interface ExtractedQuestionDetails {
    value: any
    comment: string
    photos: string[]
}

/**
 * Extrae valor, comentario y fotos de una pregunta individual de manera completamente bilingüe (ES <-> EN).
 * Diseñado para `ChecklistReviewModal` y `resolveInspectionAnswersForForm`.
 */
export function extractQuestionCommentAndPhotos(
    rawAnswers: unknown,
    section: InspectionTemplateSectionLike,
    question: InspectionTemplateQuestionLike,
    qIdx: number
): ExtractedQuestionDetails {
    const answersObj = parseRawAnswers(rawAnswers)
    const candidateNorms = getCandidateNormalizedLabels(question)
    const matchedSection = findMatchedSectionItems(answersObj, section)

    let matchedItemEntry: { key?: string; item: any } | null = null

    // 1. Buscar por question_id dentro de la sección
    if (matchedSection && question.id) {
        for (const [k, itm] of Object.entries(matchedSection.items)) {
            if (itm && typeof itm === 'object' && (String(itm.question_id) === String(question.id) || String(itm.id) === String(question.id))) {
                matchedItemEntry = { key: k, item: itm }
                break
            }
        }
    }

    // 2. Buscar por label exacto o normalizado (ES/EN) dentro de la sección
    if (!matchedItemEntry && matchedSection) {
        for (const [k, itm] of Object.entries(matchedSection.items)) {
            const labelNorm = normalizeTextKey(itm?.label)
            if (labelNorm && candidateNorms.includes(labelNorm)) {
                matchedItemEntry = { key: k, item: itm }
                break
            }
        }
    }

    // 3. Buscar por índice posicional `i${qIdx}` o `${qIdx}` dentro de la sección
    //    (verificando que no haya conflicto obvio con otro label cuando el label existe)
    if (!matchedItemEntry && matchedSection) {
        const positionalKey =
            matchedSection.items[`i${qIdx}`] !== undefined
                ? `i${qIdx}`
                : matchedSection.items[String(qIdx)] !== undefined
                  ? String(qIdx)
                  : undefined
        if (positionalKey !== undefined) {
            const itm = matchedSection.items[positionalKey]
            const itemLabelNorm = normalizeTextKey(itm?.label)
            if (!itemLabelNorm || candidateNorms.includes(itemLabelNorm)) {
                matchedItemEntry = { key: positionalKey, item: itm }
            } else {
                // Comprobar si algún token significativo coincide (ej. pregunta renombrada ligeramente)
                const itemTokens = new Set(itemLabelNorm.split(' ').filter(w => w.length > 3))
                const hasOverlap = candidateNorms.some(cn => {
                    const qTokens = cn.split(' ').filter(w => w.length > 3)
                    if (qTokens.length === 0) return true
                    const hits = qTokens.filter(t => itemTokens.has(t)).length
                    return hits >= 1
                })
                if (hasOverlap) {
                    matchedItemEntry = { key: positionalKey, item: itm }
                }
            }
        }
    }

    // 4. Buscar por question_id o label normalizado en TODAS las secciones (sin colisión de 10 caracteres!)
    if (!matchedItemEntry) {
        for (const [secKey, secVal] of Object.entries(answersObj)) {
            if (secKey.startsWith('__') || !secVal || typeof secVal !== 'object' || !secVal.items) continue
            for (const [k, itm] of Object.entries(secVal.items as Record<string, any>)) {
                if (
                    question.id &&
                    itm &&
                    typeof itm === 'object' &&
                    (String(itm.question_id) === String(question.id) || String(itm.id) === String(question.id))
                ) {
                    matchedItemEntry = { key: k, item: itm }
                    break
                }
                const labelNorm = normalizeTextKey(itm?.label)
                if (labelNorm && candidateNorms.includes(labelNorm)) {
                    matchedItemEntry = { key: k, item: itm }
                    break
                }
            }
            if (matchedItemEntry) break
        }
    }

    // 5. Fallback en nivel raíz (plantillas planas o legacy por ID / texto)
    let rawValue: any = matchedItemEntry ? matchedItemEntry.item : undefined
    if (rawValue === undefined && question.id && answersObj[question.id] !== undefined) {
        rawValue = answersObj[question.id]
    }
    if (rawValue === undefined && question.text && answersObj[question.text] !== undefined) {
        rawValue = answersObj[question.text]
    }
    if (rawValue === undefined && question.original_text && answersObj[question.original_text] !== undefined) {
        rawValue = answersObj[question.original_text]
    }
    if (rawValue === undefined) {
        for (const [k, v] of Object.entries(answersObj)) {
            if (k.startsWith('__')) continue
            if (v && typeof v === 'object' && v.items) continue
            if (candidateNorms.includes(normalizeTextKey(k))) {
                rawValue = v
                break
            }
        }
    }

    const value = normalizeResolvedAnswerValue(rawValue, question.type)
    const comment =
        matchedItemEntry?.item && typeof matchedItemEntry.item === 'object' && typeof matchedItemEntry.item.comment === 'string'
            ? matchedItemEntry.item.comment
            : ''
    const photos = extractPhotosForQuestion(answersObj, question, matchedItemEntry)

    return { value, comment, photos }
}

export interface ResolvedFormInspectionData {
    answers: Record<string, any>
    comments: Record<string, string>
    photos: Record<string, string[]>
}

/**
 * Resuelve respuestas, comentarios y fotos de una inspección existente hacia las claves `question.id`
 * del formulario, siendo 100% inmune a cambios de idioma (ES <-> EN) y sin colisiones de prefijo de 10 chars.
 */
export function resolveInspectionAnswersForForm(
    rawAnswers: unknown,
    sections: InspectionTemplateSectionLike[]
): ResolvedFormInspectionData {
    const answers: Record<string, any> = {}
    const comments: Record<string, string> = {}
    const photos: Record<string, string[]> = {}

    if (!Array.isArray(sections) || sections.length === 0) {
        return { answers, comments, photos }
    }

    for (const section of sections) {
        const questions = Array.isArray(section.questions) ? section.questions : []
        questions.forEach((q, qIdx) => {
            const extracted = extractQuestionCommentAndPhotos(rawAnswers, section, q, qIdx)
            if (extracted.value !== undefined) {
                answers[q.id] = extracted.value
            }
            if (extracted.comment) {
                comments[q.id] = extracted.comment
            }
            if (extracted.photos.length > 0) {
                photos[q.id] = extracted.photos
            }
        })
    }

    return { answers, comments, photos }
}

export interface ComputedInspectionScores {
    /** Promedio global ponderado por ítem evaluado (excluyendo `N/A`), o `null` si TODAS las preguntas son `N/A` / sin evaluar. */
    overallScore: number | null
    /** Puntaje por título de sección (`null` si la sección es 100% `N/A` o sin respuestas evaluables). */
    sectionScores: Record<string, number | null>
    /** Puntaje mapeado a las 8 columnas de `public.supervisor_inspections` (incluyendo `equipment_score`). */
    sectionColumns: Record<InspectionSectionScoreColumn, number | null>
    /** Total de hallazgos operativos (`failedItemsCount + partialItemsCount`). */
    findingsCount: number
    /** Ítems con calificación `0` (`NO CUMPLE` / `NO`). */
    failedItemsCount: number
    /** Ítems con calificación parcial (`1..99`, típicamente `60`). */
    partialItemsCount: number
    /** Ítems respondidos como `N/A` (excluidos del denominador). */
    naItemsCount: number
    /** Ítems con comentario inline no vacío. */
    inlineCommentsCount: number
    /** Ítems con respuesta válida (incluyendo `N/A`, texto no vacío, etc.). */
    answeredCount: number
    /** Total de preguntas en la plantilla. */
    totalQuestions: number
}

/**
 * Calcula puntajes por las 8 secciones y global ponderado por ítem evaluado excluyendo `N/A`
 * del denominador (en paridad 1:1 con `analyzeInspectionAnswers` del servidor), junto con
 * conteos de hallazgos (`failed`, `partial`, `findings`, `inlineComments`).
 */
export function computeInspectionScores(
    sections: InspectionTemplateSectionLike[],
    answers: Record<string, any>,
    itemComments?: Record<string, string>
): ComputedInspectionScores {
    const sectionScores: Record<string, number | null> = {}
    const sectionColumns: Record<InspectionSectionScoreColumn, number | null> = {
        service_score: null,
        meat_score: null,
        food_score: null,
        tortilla_score: null,
        cleaning_score: null,
        log_score: null,
        grooming_score: null,
        equipment_score: null,
    }
    const columnAgg = new Map<InspectionSectionScoreColumn, { sum: number; count: number }>()

    let totalScoredSum = 0
    let totalScoredCount = 0
    let failedItemsCount = 0
    let partialItemsCount = 0
    let naItemsCount = 0
    let inlineCommentsCount = 0
    let answeredCount = 0
    let totalQuestions = 0

    for (const section of sections || []) {
        const questions = Array.isArray(section.questions) ? section.questions : []
        let secSum = 0
        let secCount = 0

        for (const q of questions) {
            totalQuestions++
            const rawVal = answers?.[q.id]

            // Comentario inline
            const explicitComment = itemComments?.[q.id]
            const nestedComment =
                rawVal && typeof rawVal === 'object' && typeof rawVal.comment === 'string' ? rawVal.comment : ''
            if ((explicitComment && explicitComment.trim().length > 0) || nestedComment.trim().length > 0) {
                inlineCommentsCount++
            }

            if (isAnswerNA(rawVal)) {
                naItemsCount++
                answeredCount++
                continue
            }

            if (rawVal !== undefined && rawVal !== null && (typeof rawVal !== 'string' || rawVal.trim().length > 0)) {
                answeredCount++
            }

            const numVal = getNumericValue(rawVal, { questionType: q.type })
            if (numVal !== null) {
                secSum += numVal
                secCount++
                totalScoredSum += numVal
                totalScoredCount++
                if (numVal === 0) failedItemsCount++
                else if (numVal < 100) partialItemsCount++
            }
        }

        const sectionScore = secCount > 0 ? Math.round(secSum / secCount) : null
        sectionScores[section.title] = sectionScore

        const col = getSectionScoreColumn(section.original_title || section.title)
        if (col && secCount > 0) {
            const prev = columnAgg.get(col) || { sum: 0, count: 0 }
            columnAgg.set(col, { sum: prev.sum + secSum, count: prev.count + secCount })
        }
    }

    for (const [col, agg] of columnAgg.entries()) {
        if (agg.count > 0) {
            sectionColumns[col] = Math.round(agg.sum / agg.count)
        }
    }

    const overallScore = totalScoredCount > 0 ? Math.round(totalScoredSum / totalScoredCount) : null

    return {
        overallScore,
        sectionScores,
        sectionColumns,
        findingsCount: failedItemsCount + partialItemsCount,
        failedItemsCount,
        partialItemsCount,
        naItemsCount,
        inlineCommentsCount,
        answeredCount,
        totalQuestions,
    }
}

// ============================================================================
// RBAC UNIFICADO DEL MÓDULO DE INSPECCIONES
// ============================================================================

export type NormalizedInspectionRole =
    | 'admin'
    | 'supervisor'
    | 'regional_manager'
    | 'manager'
    | 'auditor'
    | 'asistente'
    | 'other'

export interface InspectionRoleCapabilities {
    normalizedRole: NormalizedInspectionRole
    canAccessModule: boolean
    canCreate: boolean
    canEditOwn: boolean
    canAdminEditWithoutGps: boolean
    canApproveStatus: boolean
    canSubmitStoreCorrection: boolean
    canDelete: boolean
    isStoreScopedManager: boolean
    defaultScope: 'mine' | 'all'
}

export interface InspectionUserLike {
    id?: string | number | null
    role?: string | null
    user_role?: string | null
    store_id?: string | number | null
    store_scope?: string[] | string | null
}

export function normalizeInspectionRole(rawRole?: string | null): NormalizedInspectionRole {
    const r = String(rawRole || '').toLowerCase().trim()
    if (r === 'admin' || r === 'administrador' || r === 'superadmin') return 'admin'
    if (r === 'supervisor') return 'supervisor'
    if (r === 'regional_manager' || r === 'gerente_regional' || r === 'regional') return 'regional_manager'
    if (r === 'manager' || r === 'gerente' || r === 'general_manager' || r === 'gm') return 'manager'
    if (r === 'auditor') return 'auditor'
    if (r === 'asistente' || r === 'assistant') return 'asistente'
    return 'other'
}

/**
 * Matriz RBAC canónica para el módulo `/inspecciones`.
 * Normaliza alias (`admin`, `supervisor`, `regional_manager`, `manager`/`gerente`/`general_manager`, `auditor`).
 */
export function getInspectionRoleCapabilities(
    user?: InspectionUserLike | null
): InspectionRoleCapabilities {
    const normalizedRole = normalizeInspectionRole(user?.role || user?.user_role)

    switch (normalizedRole) {
        case 'admin':
            return {
                normalizedRole,
                canAccessModule: true,
                canCreate: true,
                canEditOwn: true,
                canAdminEditWithoutGps: true,
                canApproveStatus: true,
                canSubmitStoreCorrection: true,
                canDelete: true,
                isStoreScopedManager: false,
                defaultScope: 'all',
            }
        case 'regional_manager':
            return {
                normalizedRole,
                canAccessModule: true,
                canCreate: true,
                canEditOwn: true,
                canAdminEditWithoutGps: false,
                canApproveStatus: true,
                canSubmitStoreCorrection: true,
                canDelete: false,
                isStoreScopedManager: false,
                defaultScope: 'all',
            }
        case 'supervisor':
            return {
                normalizedRole,
                canAccessModule: true,
                canCreate: true,
                canEditOwn: true,
                canAdminEditWithoutGps: false,
                canApproveStatus: false, // Solo puede aprobar inspecciones de OTRO supervisor vía canApproveInspection()
                canSubmitStoreCorrection: false,
                canDelete: false,
                isStoreScopedManager: false,
                defaultScope: 'mine',
            }
        case 'manager':
            return {
                normalizedRole,
                canAccessModule: true,
                canCreate: false,
                canEditOwn: false,
                canAdminEditWithoutGps: false,
                canApproveStatus: false,
                canSubmitStoreCorrection: true,
                canDelete: false,
                isStoreScopedManager: true,
                defaultScope: 'mine',
            }
        case 'auditor':
            return {
                normalizedRole,
                canAccessModule: true,
                canCreate: false,
                canEditOwn: false,
                canAdminEditWithoutGps: false,
                canApproveStatus: false,
                canSubmitStoreCorrection: false,
                canDelete: false,
                isStoreScopedManager: false,
                defaultScope: 'all',
            }
        default:
            return {
                normalizedRole,
                canAccessModule: false,
                canCreate: false,
                canEditOwn: false,
                canAdminEditWithoutGps: false,
                canApproveStatus: false,
                canSubmitStoreCorrection: false,
                canDelete: false,
                isStoreScopedManager: false,
                defaultScope: 'mine',
            }
    }
}

/**
 * Verifica si un usuario puede aprobar/rechazar/cerrar una inspección de supervisor específica.
 * Regla anti auto-aprobación: un supervisor NUNCA puede aprobar/cerrar su propia inspección,
 * y un manager NUNCA puede aprobar/rechazar la inspección de un supervisor.
 */
export function canApproveSupervisorInspection(
    user: InspectionUserLike | null | undefined,
    inspection: { inspector_id?: string | number | null } | null | undefined
): boolean {
    if (!user || !inspection) return false
    const caps = getInspectionRoleCapabilities(user)
    if (caps.normalizedRole === 'admin' || caps.normalizedRole === 'regional_manager') return true
    if (caps.normalizedRole === 'supervisor') {
        if (!inspection.inspector_id || !user.id) return false
        return String(inspection.inspector_id) !== String(user.id)
    }
    return false
}

// ============================================================================
// ESTADO UNIFICADO DE DISPLAY PARA INSPECCIONES DE SUPERVISOR (OPCIÓN A)
// ============================================================================

export type SupervisorUnifiedStatusKey =
    | 'completed'
    | 'submitted_store_fix'
    | 'corrected_to_verify'
    | 'verified'
    | 'rejected_store_redo'
    | 'admin_review'

export interface SupervisorUnifiedStatusInfo {
    key: SupervisorUnifiedStatusKey
    i18nKey: `inspections.unified_status.${SupervisorUnifiedStatusKey}`
    tone: 'emerald' | 'amber' | 'blue' | 'red'
    badgeClass: string
}

/**
 * Resuelve el estado visual único (sin duplicar badges ni usar la palabra ambigua "Pendiente")
 * combinando `estatus_admin` + `correction_status` de `supervisor_inspections`.
 * Los valores crudos en BD no cambian; solo la etiqueta visible deja claro en qué etapa está la inspección.
 */
export function resolveSupervisorUnifiedStatus(
    estatusAdmin?: string | null,
    correctionStatus?: string | null
): SupervisorUnifiedStatusInfo {
    const adminNorm = String(estatusAdmin || 'pendiente').trim().toLowerCase()
    const corrNorm = String(correctionStatus || 'none').trim().toLowerCase()

    if (adminNorm === 'rechazado') {
        return {
            key: 'rejected_store_redo',
            i18nKey: 'inspections.unified_status.rejected_store_redo',
            tone: 'red',
            badgeClass:
                'bg-red-50 text-red-800 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-800',
        }
    }

    if (corrNorm === 'verified') {
        return {
            key: 'verified',
            i18nKey: 'inspections.unified_status.verified',
            tone: 'emerald',
            badgeClass:
                'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800',
        }
    }

    if (adminNorm === 'aprobado' || adminNorm === 'cerrado') {
        return {
            key: 'completed',
            i18nKey: 'inspections.unified_status.completed',
            tone: 'emerald',
            badgeClass:
                'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800',
        }
    }

    if (corrNorm === 'action_required') {
        return {
            key: 'submitted_store_fix',
            i18nKey: 'inspections.unified_status.submitted_store_fix',
            tone: 'amber',
            badgeClass:
                'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800',
        }
    }

    if (corrNorm === 'corrected') {
        return {
            key: 'corrected_to_verify',
            i18nKey: 'inspections.unified_status.corrected_to_verify',
            tone: 'blue',
            badgeClass:
                'bg-blue-50 text-blue-800 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800',
        }
    }

    return {
        key: 'admin_review',
        i18nKey: 'inspections.unified_status.admin_review',
        tone: 'amber',
        badgeClass:
            'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800',
    }
}
