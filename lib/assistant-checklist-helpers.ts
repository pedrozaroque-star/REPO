/**
 * @module lib/assistant-checklist-helpers
 * @description Fuente única de verdad (isomórfica, Client + Server) para los 5 checklists operativos de asistente
 *              de Tacos Gavilan (`daily`, `sobrante`, `recorrido`, `cierre`, `apertura`).
 * @businessRules
 * - **Esquema JSONB v2 (`__schema_version: 2`)**: indexado por `question.id` en `__entries`, `__question_comments` y
 *   `__question_photos`, eliminando colisiones de llaves duplicadas en `cierre` (`Coladeras limpias y poner cloro` /
 *   `Botes de basura vacios y con bolsa`) y fugas de llaves en inglés.
 * - **Compatibilidad 100% con registros históricos (`v0` snake_case y `v1` planos ES/EN/typos)**: `resolveAssistantAnswer`
 *   resuelve `v2` -> `flat_id` -> `flat_text` -> `alias` (incluyendo typos corregidos de `cierre`/`apertura`/`daily` y
 *   llaves `v0` de nov–dic 2025).
 * - **Cálculo oficial de puntajes (excluyendo `N/A` y pendientes del denominador, `0/0 -> 100` sin `NaN`)**:
 *   * `sobrante`: `ok` = numérico `<= 2` Lbs (incluye `0`), `findings` = numérico `> 2` Lbs, `na` = `'NA'`.
 *     `parseSobranteValue` limpia sufijo `'lb'`/`'lbs'` (registros `v0` `'8.10 lb'`), recorta espacios y rechaza negativos/booleanos.
 *   * `daily` / `recorrido` / `cierre` / `apertura` (`yes_no`): `ok` = `'SI'`, `findings` = `'NO'`, `na` = `'NA'`.
 * - **Respaldo de llaves planas en español canónico**: si dos ítems comparten llave plana heredada en `cierre`,
 *   `'NO'` prevalece sobre `'SI'` para nunca ocultar un hallazgo en reportes legacy.
 * - **Sin resurrección de fotos borradas**: `buildAssistantAnswersPayload` serializa únicamente las fotos activas recibidas.
 * @dataFlow
 * - Consumido por `components/checklists/AssistantChecklistForm.tsx`, `components/checklists/ChecklistContextBanner.tsx`,
 *   `components/checklists/TemperatureLogForm.tsx`, `components/ChecklistReviewModal.tsx` y `components/checklists/AnswerDisplay.tsx`.
 * @notes
 * - [2026-12-29] Creado para unificar y blindar los 5 checklists restantes de asistente (paridad con Temperaturas v3).
 */

import { CHECKLIST_TRANSLATIONS } from '@/lib/checklist-translations'
import { getLATimeHHMMShort } from '@/lib/temperature-helpers'
import { formatStoreDisplayName } from '@/lib/store-display'
import { isAnswerNA } from '@/lib/inspection-helpers'

export const ASSISTANT_SCHEMA_VERSION = 2

export type AssistantChecklistKind = 'daily' | 'sobrante' | 'recorrido' | 'cierre' | 'apertura'
export type YesNoNA = 'SI' | 'NO' | 'NA'
export type SobranteValue = number | 'NA'
export type AssistantAnswerValue = YesNoNA | SobranteValue | string

export interface AssistantEntryV2 {
    value: AssistantAnswerValue
    section_id: string
    section_title: string
    label: string
    type: string
    checked_at: string
}

export interface AssistantQuestionRef {
    id: string | number
    text: string
    original_text?: string
    text_en?: string | null
    type?: string
}

export interface AssistantSectionRef {
    id: string | number
    title: string
    original_title?: string
    questions: AssistantQuestionRef[]
}

export interface AssistantScoreStats {
    total: number
    answered: number
    pending: number
    ok: number
    findings: number
    na: number
    score: number
}

/** Normalización agresiva sin acentos ni signos para matching histórico seguro ES/EN. */
export const normalizeAssistantKey = (raw?: string | null): string =>
    String(raw || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/gi, ' ')
        .trim()
        .toLowerCase()

/**
 * Aliases históricos por `question.id` (`v0` snake_case nov–dic 2025 + typos corregidos + reglas anteriores).
 */
const LEGACY_ALIASES_BY_QUESTION_ID: Readonly<Record<string, string[]>> = {
    // APERTURA (v0 + typo Walking)
    '1387': ['desarmar_alarma'],
    '1388': ['encender_vaporeras'],
    '1389': ['encender_refrigeradores'],
    '1390': ['encender_planchas'],
    '1391': ['encender_luces'],
    '1392': ['encender_pantallas'],
    '1393': ['revision_areas'],
    '1394': ['recepcion_mercancias'],
    '1395': ['ordenar_mercancias'],
    '1396': ['limpieza_walking', 'Limpieza de Walking'],
    '1397': ['apertura_tiempo'],
    '1398': ['linea_produccion_abastecida'],
    '1399': ['apertura_cajas'],

    // CIERRE (8 typos corregidos en template 82)
    '1656': ['Refrijerador de planchas limpios'],
    '1657': ['Utencilios acomodados en las planchas'],
    '1658': ['Charolas de grasa de plachas limpias'],
    '1660': ['Productos sobrandes cerrados o guardados'],
    '1663': ['Contenedor de basura vacios y con bolsa'],
    '1664': ['Refrijeradores de salsa Bar limpios y apagados'],
    '1672': ['Tvs apagada'],
    '1674': ['Salon limpio(no charolas y comida en mesas)'],

    // SOBRANTE (v0 snake_case + EN aliases)
    '1680': ['arroz', 'RICE'],
    '1681': ['frijol', 'BEANS', 'REFRIED BEANS'],
    '1682': ['asada', 'CARNE ASADA'],
    '1683': ['pastor', 'AL PASTOR'],
    '1684': ['pollo', 'CHICKEN'],
    '1685': ['carnitas', 'CARNITAS'],
    '1686': ['buche', 'BUCHE'],
    '1687': ['chorizo', 'CHORIZO'],
    '1688': ['cabeza', 'HEAD (CABEZA)'],
    '1689': ['lengua', 'TONGUE (LENGUA)'],
    '1690': ['frijoles_olla', 'WHOLE BEANS', 'FRIJOL ENTERO'],

    // DAILY (v0 snake_case + old q=1716 temp rule)
    '1716': [
        'temp_equipment',
        'El equipo alcanza la temperatura adecuada (fría 34°F / caliente 160°F)',
        'Equipment reaches proper temp (cold 34°F / hot 160°F)',
    ],
    '1717': ['lights_working'],
    '1718': ['steel_clean'],
    '1719': ['sanitizer_bucket'],
    '1720': ['slicers_scissors'],
    '1721': ['ice_machine'],
    '1722': ['drains_clean'],
    '1723': ['floors_baseboards'],
    '1724': ['mop_sink'],
    '1725': ['microwave'],
    '1726': ['handwashing'],
    '1727': ['broom_area'],
    '1728': ['champurrado'],
    '1729': ['employee_bathroom'],
    '1730': ['fifo'],
    '1731': ['towels_sanitizer'],
    '1732': ['expediter'],
    '1733': ['soda_tank'],
    '1734': ['greeting_5sec'],
    '1735': ['eye_contact'],
    '1736': ['windows_clean'],
    '1737': ['bathrooms'],
    '1738': ['parking_lot'],
    '1739': ['tv_ac'],
    '1740': ['lighting'],
    '1741': ['tables_chairs'],
    '1742': ['cameras'],
    '1743': ['food_handler'],
    '1744': ['checklists_used'],
    '1745': ['mgmt_aware'],
    '1746': ['sos_dt_time'],
    '1747': ['cash_handling'],
    '1748': ['repairs_reported'],
    '1749': ['soda_co2'],

    // RECORRIDO (v0 snake_case + horarios)
    '1750': ['quitar_publicidad', 'REMOVE PUBLICITY'],
    '1751': ['barrer_areas', 'limpieza_parking', 'SWEEP PARKING'],
    '1752': ['barrer_trapear_cocinas', 'KITCHENS MOP AND SWEEP'],
    '1753': ['cambiar_bolsas', 'CHANGE GARBAGE BAGS'],
    '1754': ['limpieza_banos', 'CLEANING BATHROOM'],
    '1755': ['horario_8_9am', '8AM - 9AM', '8AM–9AM'],
    '1756': ['horario_1_2pm', '1PM - 2PM', '1PM–2PM'],
    '1757': ['horario_3_4pm', '3PM - 4PM', '3PM–4PM'],
    '1758': ['horario_6_7pm', '6PM - 7PM', '6PM–7PM'],
    '1759': ['horario_10_11pm', '10PM - 11PM', '10PM–11PM'],
    '1760': ['horario_1_2am', '1AM - 2AM', '1AM–2AM'],
    '1761': ['horario_3_4am', '3AM - 4AM', '3AM–4AM'],
}

function parseRawObject(raw: unknown): Record<string, any> {
    if (!raw) return {}
    if (typeof raw === 'string') {
        try {
            const parsed = JSON.parse(raw)
            return parsed && typeof parsed === 'object' ? parsed : {}
        } catch {
            return {}
        }
    }
    return typeof raw === 'object' ? (raw as Record<string, any>) : {}
}

/**
 * Parsea un valor de Sobrante (libras) de manera estricta:
 * - Recorta espacios (`'   '` -> `null`, nunca `0`).
 * - Rechaza booleanos y números negativos (`-1` -> `null`).
 * - Elimina sufijos `'lb'`/`'lbs'` (ej. `'8.10 lb'` en `v0` -> `8.1`).
 * - Preserva `0` y decimales, y acepta `'NA'` / `'N/A'`.
 */
export function parseSobranteValue(raw: unknown): SobranteValue | null {
    if (raw === undefined || raw === null || typeof raw === 'boolean') return null
    if (typeof raw === 'number') {
        if (!Number.isFinite(raw) || raw < 0) return null
        return raw
    }
    if (typeof raw === 'object') {
        const obj = raw as Record<string, any>
        if ('value' in obj) return parseSobranteValue(obj.value)
        if ('response' in obj) return parseSobranteValue(obj.response)
        if ('score' in obj) return parseSobranteValue(obj.score)
        return null
    }
    const trimmed = String(raw).trim()
    if (!trimmed) return null
    if (isAnswerNA(trimmed)) return 'NA'
    const cleaned = trimmed.replace(/\s*lbs?\.?$/i, '').trim()
    if (!cleaned) return null
    const n = Number(cleaned)
    if (!Number.isFinite(n) || n < 0) return null
    return n
}

/**
 * Normaliza una respuesta `yes_no` / `NA` hacia `'SI' | 'NO' | 'NA' | null`.
 */
export function normalizeYesNoNA(raw: unknown): YesNoNA | null {
    if (raw === undefined || raw === null) return null
    if (typeof raw === 'boolean') return raw ? 'SI' : 'NO'
    if (typeof raw === 'number') {
        if (raw === 100 || raw === 1) return 'SI'
        if (raw === 0) return 'NO'
        return null
    }
    if (typeof raw === 'object') {
        const obj = raw as Record<string, any>
        if ('value' in obj) return normalizeYesNoNA(obj.value)
        if ('response' in obj) return normalizeYesNoNA(obj.response)
        if ('score' in obj) return normalizeYesNoNA(obj.score)
        return null
    }
    const upper = String(raw)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase()
        .trim()
    if (!upper) return null
    if (upper === 'SI' || upper === 'YES' || upper === 'Y' || upper === 'TRUE' || upper === '100' || upper === 'OK') {
        return 'SI'
    }
    if (upper === 'NO' || upper === 'N' || upper === 'FALSE' || upper === '0') {
        return 'NO'
    }
    if (upper === 'NA' || upper === 'N/A') {
        return 'NA'
    }
    return null
}

function coerceByChecklistType(raw: unknown, type: AssistantChecklistKind, qType?: string): AssistantAnswerValue | null {
    if (raw === undefined || raw === null) return null
    if (type === 'sobrante' || qType === 'number') {
        return parseSobranteValue(raw)
    }
    if (qType === 'text') {
        const unwrapped = typeof raw === 'object' ? (raw as any).value ?? (raw as any).response ?? (raw as any).score : raw
        if (unwrapped === undefined || unwrapped === null) return null
        const s = String(unwrapped).trim()
        return s ? s : null
    }
    return normalizeYesNoNA(raw)
}

/**
 * Resuelve la respuesta de una pregunta priorizando `__entries[question.id]` (`v2`),
 * con compatibilidad completa hacia `flat_id`, `flat_text`, `v1` EN/typos y `v0` snake_case.
 */
export function resolveAssistantAnswer(
    rawAnswers: unknown,
    question: AssistantQuestionRef,
    type: AssistantChecklistKind
): { value: AssistantAnswerValue | null; source: 'v2' | 'flat_id' | 'flat_text' | 'alias' | 'none'; checkedAt: string | null } {
    const answers = parseRawObject(rawAnswers)
    const qId = String(question.id)

    // 1. Formato v2 autoritativo (__entries[question.id] — cero colisión en cierre!)
    const v2Map = answers.__entries
    if (v2Map && typeof v2Map === 'object' && v2Map[qId] !== undefined) {
        const entry = v2Map[qId]
        const coerced = coerceByChecklistType(entry, type, question.type)
        const checkedAt =
            entry && typeof entry === 'object' && typeof entry.checked_at === 'string'
                ? entry.checked_at
                : null
        if (coerced !== null) {
            return { value: coerced, source: 'v2', checkedAt }
        }
    }

    // 2. Llave plana exacta por ID
    if (answers[qId] !== undefined) {
        const coerced = coerceByChecklistType(answers[qId], type, question.type)
        if (coerced !== null) return { value: coerced, source: 'flat_id', checkedAt: null }
    }

    // 3. Llave plana exacta por texto canónico / traducido
    const exactCandidates = [
        question.original_text,
        question.text,
        question.text_en,
        CHECKLIST_TRANSLATIONS[qId]?.en,
    ].filter((s): s is string => Boolean(s && s.trim()))

    for (const key of exactCandidates) {
        if (answers[key] !== undefined) {
            const coerced = coerceByChecklistType(answers[key], type, question.type)
            if (coerced !== null) return { value: coerced, source: 'flat_text', checkedAt: null }
        }
    }

    // 4. Aliases exactos (v0 snake_case + typos históricos corregidos + texto normalizado ES/EN)
    const idAliases = LEGACY_ALIASES_BY_QUESTION_ID[qId] || []
    for (const alias of idAliases) {
        if (answers[alias] !== undefined) {
            const coerced = coerceByChecklistType(answers[alias], type, question.type)
            if (coerced !== null) return { value: coerced, source: 'alias', checkedAt: null }
        }
    }

    const normSet = new Set<string>()
    for (const s of [...exactCandidates, ...idAliases]) {
        const n = normalizeAssistantKey(s)
        if (n) normSet.add(n)
    }

    for (const [k, v] of Object.entries(answers)) {
        if (k.startsWith('__')) continue
        if (normSet.has(normalizeAssistantKey(k))) {
            const coerced = coerceByChecklistType(v, type, question.type)
            if (coerced !== null) return { value: coerced, source: 'alias', checkedAt: null }
        }
    }

    return { value: null, source: 'none', checkedAt: null }
}

/**
 * Extrae comentarios por pregunta (`__question_comments[question.id]`).
 */
export function resolveAssistantItemComments(rawAnswers: unknown): Record<string, string> {
    const answers = parseRawObject(rawAnswers)
    const rawComments = answers.__question_comments
    if (!rawComments || typeof rawComments !== 'object') return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(rawComments)) {
        if (typeof v === 'string' && v.trim().length > 0) {
            out[String(k)] = v
        }
    }
    return out
}

/**
 * Extrae fotos por pregunta (`__question_photos[question.id]`).
 */
export function resolveAssistantItemPhotos(rawAnswers: unknown): Record<string, string[]> {
    const answers = parseRawObject(rawAnswers)
    const rawPhotos = answers.__question_photos
    if (!rawPhotos || typeof rawPhotos !== 'object') return {}
    const out: Record<string, string[]> = {}
    for (const [k, v] of Object.entries(rawPhotos)) {
        if (Array.isArray(v)) {
            const urls = v.filter((u): u is string => typeof u === 'string' && u.trim().length > 5)
            if (urls.length > 0) out[String(k)] = urls
        }
    }
    return out
}

/**
 * Calcula puntaje y contadores oficiales excluyendo `'NA'` y pendientes del denominador (`0/0 -> 100`, sin `NaN`).
 * - `sobrante`: `ok` = numérico `<= 2` Lbs, `findings` = numérico `> 2` Lbs.
 * - `daily`/`recorrido`/`cierre`/`apertura`: `ok` = `'SI'`, `findings` = `'NO'`.
 */
export function computeAssistantScore(
    type: AssistantChecklistKind,
    sections: Array<{ questions: Array<{ id: string | number; type?: string }> }>,
    valuesByQuestionId: Record<string, AssistantAnswerValue | null | undefined>
): AssistantScoreStats {
    let total = 0
    let ok = 0
    let findings = 0
    let na = 0

    for (const sec of sections) {
        for (const q of sec.questions || []) {
            total++
            const raw = valuesByQuestionId[String(q.id)]
            const val = coerceByChecklistType(raw, type, q.type)
            if (val === null) continue
            if (type === 'sobrante' || q.type === 'number') {
                if (val === 'NA') {
                    na++
                } else if (typeof val === 'number') {
                    if (val <= 2) ok++
                    else findings++
                }
            } else {
                if (val === 'NA') na++
                else if (val === 'SI') ok++
                else if (val === 'NO') findings++
            }
        }
    }

    const answered = ok + findings + na
    const pending = Math.max(0, total - answered)
    const evaluated = ok + findings
    const score = evaluated === 0 ? 100 : Math.round((ok / evaluated) * 100)

    return { total, answered, pending, ok, findings, na, score }
}

/**
 * Construye el payload JSONB oficial **v2** para `assistant_checklists.answers`:
 * - `__schema_version: 2`
 * - `__entries[question.id]` (cero colisión en `cierre` y cero llaves en inglés!)
 * - `__question_comments[question.id]`
 * - `__question_photos[question.id]` (exclusivamente fotos activas — jamás resucita fotos eliminadas)
 * - Respaldo de llaves planas en español canónico (`'NO'` prevalece sobre `'SI'` ante duplicados legacy en `cierre`).
 */
export function buildAssistantAnswersPayload(params: {
    type: AssistantChecklistKind
    sections: AssistantSectionRef[]
    valuesByQuestionId: Record<string, AssistantAnswerValue | null | undefined>
    commentsByQuestionId: Record<string, string | undefined>
    photosByQuestionId: Record<string, string[] | undefined>
    checkedAtByQuestionId: Record<string, string | undefined>
    fallbackCheckedAt?: string
}): { answers: Record<string, any>; stats: AssistantScoreStats; allPhotos: string[] } {
    const {
        type,
        sections,
        valuesByQuestionId,
        commentsByQuestionId,
        photosByQuestionId,
        checkedAtByQuestionId,
        fallbackCheckedAt,
    } = params

    const defaultTime = fallbackCheckedAt || getLATimeHHMMShort()
    const entries: Record<string, AssistantEntryV2> = {}
    const flatCompat: Record<string, AssistantAnswerValue> = {}
    const itemComments: Record<string, string> = {}
    const itemPhotos: Record<string, string[]> = {}
    const photoUrlSet = new Set<string>()

    for (const sec of sections) {
        const secId = String(sec.id)
        const secCanonical = sec.original_title || sec.title || ''

        for (const q of sec.questions || []) {
            const qId = String(q.id)
            const qCanonical = q.original_text || q.text

            const cleanComment = (commentsByQuestionId[qId] || '').trim()
            if (cleanComment) itemComments[qId] = cleanComment

            const activePhotos = (photosByQuestionId[qId] || []).filter(
                (u): u is string => typeof u === 'string' && u.trim().length > 5
            )
            if (activePhotos.length > 0) {
                itemPhotos[qId] = activePhotos
                activePhotos.forEach(u => photoUrlSet.add(u))
            }

            const val = coerceByChecklistType(valuesByQuestionId[qId], type, q.type)
            if (val === null) continue

            entries[qId] = {
                value: val,
                section_id: secId,
                section_title: secCanonical,
                label: qCanonical,
                type: q.type || (type === 'sobrante' ? 'number' : 'yes_no'),
                checked_at: checkedAtByQuestionId[qId] || defaultTime,
            }

            // Respaldo plano en español canónico (`NO` gana a `SI`, y hallazgo >2 Lbs / numérico gana a `NA`)
            if (!(qCanonical in flatCompat)) {
                flatCompat[qCanonical] = val
            } else {
                const prev = flatCompat[qCanonical]
                if (type === 'sobrante' || q.type === 'number') {
                    if (prev === 'NA' && val !== 'NA') {
                        flatCompat[qCanonical] = val
                    } else if (typeof prev === 'number' && typeof val === 'number' && val > prev) {
                        flatCompat[qCanonical] = val
                    }
                } else if (val === 'NO' || (prev === 'NA' && val !== 'NA')) {
                    flatCompat[qCanonical] = val
                }
            }
        }
    }

    const stats = computeAssistantScore(type, sections, valuesByQuestionId)
    const answers: Record<string, any> = {
        ...flatCompat,
        __schema_version: ASSISTANT_SCHEMA_VERSION,
        __entries: entries,
        ...(Object.keys(itemComments).length > 0 ? { __question_comments: itemComments } : {}),
        ...(Object.keys(itemPhotos).length > 0 ? { __question_photos: itemPhotos } : {}),
    }

    return { answers, stats, allPhotos: Array.from(photoUrlSet) }
}

/**
 * Determina si una sucursal coincide con `user.store_scope` soportando:
 * - Código de tienda (`"LABROADWY"`, `"LYNWOOD"`, `"HPARK"`),
 * - Nombre interno o limpio (`"Lynwood"`, `"LA Broadway"`),
 * - Formato supervisor (`"Tacos Gavilan Lynwood"` limpiado vía `formatStoreDisplayName`).
 */
export function doesStoreMatchScope(
    store: { name: string; code?: string | null },
    storeScope: string[] | null | undefined
): boolean {
    if (!Array.isArray(storeScope) || storeScope.length === 0) return false
    const cleanStoreName = normalizeAssistantKey(formatStoreDisplayName(store.name))
    const rawStoreName = normalizeAssistantKey(store.name)
    const storeCode = normalizeAssistantKey(store.code)

    return storeScope.some(rawEntry => {
        if (!rawEntry) return false
        const entryRawNorm = normalizeAssistantKey(rawEntry)
        const entryCleanNorm = normalizeAssistantKey(formatStoreDisplayName(rawEntry))
        if (!entryRawNorm && !entryCleanNorm) return false
        return (
            (storeCode !== '' && entryRawNorm === storeCode) ||
            (rawStoreName !== '' && (entryRawNorm === rawStoreName || entryCleanNorm === rawStoreName)) ||
            (cleanStoreName !== '' && (entryCleanNorm === cleanStoreName || entryRawNorm === cleanStoreName))
        )
    })
}
