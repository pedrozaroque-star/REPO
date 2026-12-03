/**
 * @module lib/scoreCalculator
 * @description Motor de conversión numérica y cálculo de puntaje porcentual para inspecciones de supervisores
 *              y checklists de Tacos Gavilan.
 * @businessRules
 * - Valores `'NA'` / `'N/A'` / vacíos retornan `null` y se excluyen del denominador (nunca castigan el puntaje ni generan `NaN`).
 * - Objetos enriquecidos (`{ score, value, response }`) se desenvuelven recursivamente para soportar respuestas mixtas (`'SI'`, `'NO'`, `'NA'`, `100`, `60`, `0`).
 * - Para puntajes de inspección (`getNumericValue`), rechaza `NaN`, `Infinity` y valores fuera de rango `[0, 100]` salvo que se solicite `allowOutOfRange: true` (temperaturas/sobrantes).
 * - Soporte consciente de `questionType`: `'number'` devuelve `null` en promedios `0..100` (ej. `38 °F` jamás califica como `38%`), `'rating_5'` escala `1..5 -> 20..100`, `'nps_10'` escala `0..10 -> 0..100`.
 * - El puntaje global de una inspección en `calculateInspectionScore` promedia las secciones con al menos 1 ítem evaluado.
 * @dataFlow
 * - Consumido por `lib/inspection-helpers.ts`, `lib/inspection-photo-rotation.ts`, `components/ChecklistReviewModal.tsx` y `components/inspections/InspectionForm.tsx`.
 * @notes
 * - [2026-12-03] Corregido bug donde Strategy 3 sobrescribía Strategy 0 sin guarda `value === undefined`,
 *   blindado `JSON.parse` en `try/catch`, corregida coerción de `{ score: 'SI' | 'NA' | null | '' }`,
 *   y añadido soporte de `questionType` (`number`, `rating_5`, `nps_10`, `text`, `photo`).
 */

import { getTranslatedSupervisor, normalizeTranslationKey } from './supervisor-translations'

export interface NumericValueOptions {
    /**
     * Cuando es `true`, permite números fuera de `[0, 100]` (por ejemplo temperaturas en °F negativas o >100°F
     * y pesos en libras). Por defecto `false` para proteger puntajes porcentuales de inspección.
     */
    allowOutOfRange?: boolean
    /**
     * Tipo de pregunta de la plantilla (`'compliance'`, `'score_100'`, `'yes_no'`, `'boolean'`,
     * `'number'`, `'rating_5'`, `'nps_10'`, `'text'`, `'photo'`).
     * - `'number'`: devuelve `null` para promedios `0..100` (salvo `allowOutOfRange: true`).
     * - `'rating_5'`: escala `1..5` a `Math.round((n / 5) * 100)`.
     * - `'nps_10'`: escala `0..10` a `Math.round((n / 10) * 100)`.
     */
    questionType?: string
}

const MAX_UNWRAP_DEPTH = 4

function normalizeNumericByQuestionType(num: number, options?: NumericValueOptions): number | null {
    if (!Number.isFinite(num)) return null
    if (options?.allowOutOfRange) return num

    const qType = options?.questionType ? String(options.questionType).trim().toLowerCase() : undefined
    if (qType === 'number' || qType === 'text' || qType === 'photo') return null
    if (qType === 'rating_5') {
        if (num < 1 || num > 5) return null
        return Math.round((num / 5) * 100)
    }
    if (qType === 'nps_10') {
        if (num < 0 || num > 10) return null
        return Math.round((num / 10) * 100)
    }

    if (num < 0 || num > 100) return null
    return num
}

/**
 * Convierte cualquier valor de respuesta (`SI`/`NO`/`PARCIAL`/`NA`, número o objeto enriquecido)
 * en un puntaje numérico válido (`0..100`) o `null` cuando no aplica / está vacío / es inválido.
 */
export const getNumericValue = (
    val: any,
    options?: NumericValueOptions,
    _depth = 0
): number | null => {
    if (val === undefined || val === null || val === '') return null
    if (_depth > MAX_UNWRAP_DEPTH) return null

    const qType = options?.questionType ? String(options.questionType).trim().toLowerCase() : undefined
    if (!options?.allowOutOfRange && (qType === 'number' || qType === 'text' || qType === 'photo')) {
        return null
    }

    // Desenvolver objetos enriquecidos recursivamente (evita Number('SI') => NaN y Number('') => 0)
    if (typeof val === 'object') {
        if ('score' in val && val.score !== undefined) {
            return getNumericValue(val.score, options, _depth + 1)
        }
        if ('value' in val && val.value !== undefined) {
            return getNumericValue(val.value, options, _depth + 1)
        }
        if ('response' in val && val.response !== undefined) {
            return getNumericValue(val.response, options, _depth + 1)
        }
        return null
    }

    if (typeof val === 'boolean') {
        return val ? 100 : 0
    }

    if (typeof val === 'number') {
        return normalizeNumericByQuestionType(val, options)
    }

    const sVal = String(val)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase()
        .trim()

    if (!sVal || sVal === 'NA' || sVal === 'N/A' || sVal === 'NULL' || sVal === 'UNDEFINED') return null
    if (sVal === 'SI' || sVal === 'YES' || sVal === 'CUMPLE' || sVal === 'COMPLIES' || sVal === 'TRUE') return 100
    if (sVal === 'NO' || sVal === 'NO CUMPLE' || sVal === 'DOES NOT COMPLY' || sVal === 'FALSE') return 0
    if (
        sVal === 'PARCIAL' ||
        sVal === 'PARTIAL' ||
        sVal === 'INCOMPLETO' ||
        sVal === 'CUMPLE CON OBSERVACIONES' ||
        sVal === 'REGULAR'
    ) {
        return 60
    }

    const num = Number(sVal)
    return normalizeNumericByQuestionType(num, options)
}

/**
 * Variante sin restricción de rango `[0, 100]` para campos de medición física (temperaturas en °F, sobrantes en Lbs).
 */
export const getRawNumericValue = (val: any): number | null => {
    return getNumericValue(val, { allowOutOfRange: true })
}

function safeParseAnswers(raw: unknown): Record<string, any> {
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

export const calculateInspectionScore = (checklist: any, template: any): number => {
    if (!template || !Array.isArray(template.sections) || !checklist) {
        return typeof checklist?.overall_score === 'number' && Number.isFinite(checklist.overall_score)
            ? checklist.overall_score
            : 0
    }

    const answersObj = safeParseAnswers(checklist.answers)

    let totalSectionScores = 0
    let validSections = 0
    const normalize = (t?: string) => normalizeTranslationKey(t || '')

    template.sections.forEach((section: any) => {
        let sectionSum = 0
        let sectionCount = 0

        // Búsqueda robusta de sección (independiente del idioma ES/EN)
        let sectionItems: Record<string, any> | null = null
        const normTitle = normalize(section.title)
        const normOriginal = normalize(section.original_title)
        const engTitle = getTranslatedSupervisor(section.original_title || section.title || '', 'en')
        const engNorm = normalize(engTitle)

        if (answersObj[section.title]?.items) {
            sectionItems = answersObj[section.title].items
        } else if (section.original_title && answersObj[section.original_title]?.items) {
            sectionItems = answersObj[section.original_title].items
        } else {
            const matchKey = Object.keys(answersObj).find(k => {
                if (k.startsWith('__')) return false
                const nk = normalize(k)
                return nk === normTitle || (Boolean(normOriginal) && nk === normOriginal) || (Boolean(engNorm) && nk === engNorm)
            })
            if (matchKey && answersObj[matchKey]?.items) {
                sectionItems = answersObj[matchKey].items
            }
        }

        const questions = Array.isArray(section.questions) ? section.questions : []
        questions.forEach((q: any, qIdx: number) => {
            let value: any = undefined

            // Strategy 0: Positional Index Match (Supervisor V1)
            if (sectionItems && (sectionItems[`i${qIdx}`] !== undefined || sectionItems[qIdx] !== undefined)) {
                const item = sectionItems[`i${qIdx}`] !== undefined ? sectionItems[`i${qIdx}`] : sectionItems[qIdx]
                value = item && typeof item === 'object' && item.score !== undefined ? item.score : item
            }

            // Strategy 1: ID match (Top Level) — solo si Strategy 0 no resolvió
            if (value === undefined && q.id !== undefined && answersObj[q.id] !== undefined) {
                value = answersObj[q.id]
            }

            // Strategy 2: Exact text / original_text match (Top Level)
            if (value === undefined && q.text && answersObj[q.text] !== undefined) {
                value = answersObj[q.text]
            }
            if (value === undefined && q.original_text && answersObj[q.original_text] !== undefined) {
                value = answersObj[q.original_text]
            }

            // Strategy 3: Deep Structure (Inside matched Section) — con guarda explícita `value === undefined`
            if (value === undefined && sectionItems) {
                const normQ = normalize(q.text)
                const normOrig = normalize(q.original_text)
                const normEn = normalize(getTranslatedSupervisor(q.original_text || q.text || '', 'en'))
                const match = Object.values(sectionItems).find((itm: any) => {
                    const nl = normalize(itm?.label)
                    return Boolean(nl) && (nl === normQ || (Boolean(normOrig) && nl === normOrig) || (Boolean(normEn) && nl === normEn))
                })
                if (match !== undefined) {
                    value = (match as any)?.score !== undefined ? (match as any).score : match
                } else {
                    const qWords = normalize(q.original_text || q.text || '')
                        .split(/\s+/)
                        .filter((w: string) => w.length > 3)
                    if (qWords.length > 0) {
                        const fuzzyMatch = Object.values(sectionItems).find((itm: any) => {
                            const labelLower = normalize((itm as any)?.label || '')
                            const matchCount = qWords.filter((w: string) => labelLower.includes(w)).length
                            return matchCount / qWords.length >= 0.5
                        })
                        if (fuzzyMatch !== undefined) {
                            value = (fuzzyMatch as any)?.score !== undefined ? (fuzzyMatch as any).score : fuzzyMatch
                        }
                    }
                }
            }

            // Strategy 4: Aggressive Fuzzy across all sections / flat keys
            if (value === undefined) {
                const qWords = normalize(q.original_text || q.text || '')
                    .split(/\s+/)
                    .filter((w: string) => w.length > 3)
                if (qWords.length > 0) {
                    for (const key of Object.keys(answersObj)) {
                        if (key.startsWith('__')) continue
                        const val = answersObj[key]

                        if (val && typeof val === 'object' && val.items) {
                            for (const subKey of Object.keys(val.items)) {
                                const subItem = val.items[subKey]
                                const label = normalize(subItem?.label || subKey)
                                const matchCount = qWords.filter((w: string) => label.includes(w)).length
                                if (matchCount >= 2 || (qWords.length === 1 && matchCount === 1)) {
                                    value = subItem?.score !== undefined ? subItem.score : subItem
                                    break
                                }
                            }
                            if (value !== undefined) break
                            continue
                        }

                        if (typeof val !== 'object') {
                            const keyLower = normalize(key)
                            const matchCount = qWords.filter((w: string) => keyLower.includes(w)).length
                            if (matchCount / qWords.length >= 0.5) {
                                value = answersObj[key]
                                break
                            }
                        }
                    }
                }
            }

            const numVal = getNumericValue(value, { questionType: q.type })
            if (numVal !== null) {
                sectionSum += numVal
                sectionCount++
            }
        })

        if (sectionCount > 0) {
            const sectionAvg = Math.round(sectionSum / sectionCount)
            totalSectionScores += sectionAvg
            validSections++
        }
    })

    return validSections > 0 ? Math.round(totalSectionScores / validSections) : 0
}
