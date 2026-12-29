/**
 * @module lib/checklistValidators
 * @description Funciones de validación y umbrales para parámetros de control de calidad e inocuidad alimentaria en Tacos Gavilan.
 * @businessRules
 * - Alimentos y equipos fríos / Refrigeración / Walk-In (Cold holding): <= 40°F (40°F o menos).
 * - Congelación (Freezer): <= 32°F (óptimo 0°F).
 * - Mantenimiento caliente (Hot holding / Vaporeras): >= 140°F.
 * - Valores `'NA'` / `'N/A'` se excluyen del denominador en puntajes (sin penalización).
 * @dataFlow
 * - Consumido por `lib/temperature-helpers.ts`, `components/checklists/TemperatureLogForm.tsx`,
 *   `components/checklists/WeeklyTempLogView.tsx`, `components/checklists/AnswerDisplay.tsx` y `components/ChecklistReviewModal.tsx`.
 * @notes
 * - Normaliza tildes y mayúsculas para coincidencia bilingüe exacta y prioriza contexto caliente
 *   (vaporera/steamer/caliente/carnes/huevo ranchero/chile asado) antes de palabras frías genéricas como 'salsa'.
 * - [2026-12-29] Exportados `TemperatureZoneType` y `getTempThresholds` como fuente única de verdad para rangos, presets y steppers.
 */

export type TemperatureZoneType = 'freezer' | 'cold' | 'hot'

export interface TemperatureThresholds {
    type: TemperatureZoneType
    max?: number
    min?: number
    /** Valor inicial seguro al pulsar +/- cuando el campo está vacío (evita caer en -1°F en comidas calientes). */
    defaultStepStart: number
    /** Valores rápidos de un toque adaptados al tipo de equipo. */
    presets: number[]
    rangeLabelEs: string
    rangeLabelEn: string
}

const normalizeTempText = (questionText: string = '', sectionTitle?: string): string =>
    `${questionText || ''} ${sectionTitle || ''}`
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()

export const classifyTemperatureZone = (
    questionText: string = '',
    sectionTitle?: string
): TemperatureZoneType => {
    const normalized = normalizeTempText(questionText, sectionTitle)

    const isFreezer =
        normalized.includes('freezer') ||
        normalized.includes('congelador') ||
        normalized.includes('nieve')

    if (isFreezer) return 'freezer'

    const hasColdEquipment =
        normalized.includes('refrig') ||
        normalized.includes('frio') ||
        normalized.includes('fria') ||
        /\bcold\b/.test(normalized) ||
        normalized.includes('cooler') ||
        normalized.includes('walk-in') ||
        normalized.includes('walking') ||
        normalized.includes('hiel')

    const isHotHolding =
        normalized.includes('vaporera') ||
        normalized.includes('caliente') ||
        normalized.includes('steam') ||
        normalized.includes('parrilla') ||
        normalized.includes('plancha') ||
        /\bhot\b/.test(normalized) ||
        normalized.includes('huevo ranchero') ||
        normalized.includes('chile asado') ||
        normalized.includes('roasted chile') ||
        (!hasColdEquipment &&
            (normalized.includes('arroz') ||
                /\brice\b/.test(normalized) ||
                normalized.includes('frijol') ||
                normalized.includes('frijo') ||
                normalized.includes('beans') ||
                normalized.includes('carnitas') ||
                normalized.includes('cabeza') ||
                normalized.includes('lengua') ||
                normalized.includes('buche') ||
                normalized.includes('chorizo') ||
                normalized.includes('asada') ||
                normalized.includes('pastor') ||
                normalized.includes('pollo') ||
                normalized.includes('chicken') ||
                normalized.includes('champurrado')))

    if (isHotHolding) return 'hot'

    const isColdFood =
        hasColdEquipment ||
        normalized.includes('salsa') ||
        normalized.includes('papelito') ||
        normalized.includes('paper') ||
        normalized.includes('quesadilla') ||
        normalized.includes('jamon') ||
        normalized.includes('salchicha') ||
        normalized.includes('sausage') ||
        normalized.includes('queso') ||
        normalized.includes('cheese') ||
        normalized.includes('lechuga') ||
        normalized.includes('lettuce') ||
        normalized.includes('limon') ||
        normalized.includes('limes') ||
        normalized.includes('carnes para cocinar') ||
        normalized.includes('raw meat')

    return isColdFood ? 'cold' : 'hot'
}

export const getTempThresholds = (
    questionText: string = '',
    sectionTitle?: string
): TemperatureThresholds => {
    const type = classifyTemperatureZone(questionText, sectionTitle)
    if (type === 'freezer') {
        return {
            type: 'freezer',
            max: 32,
            defaultStepStart: 0,
            presets: [-5, 0, 10, 20],
            rangeLabelEs: '≤ 32°F',
            rangeLabelEn: '≤ 32°F',
        }
    }
    if (type === 'cold') {
        return {
            type: 'cold',
            max: 40,
            defaultStepStart: 38,
            presets: [34, 36, 38, 40],
            rangeLabelEs: '≤ 40°F',
            rangeLabelEn: '≤ 40°F',
        }
    }
    return {
        type: 'hot',
        min: 140,
        defaultStepStart: 165,
        presets: [150, 165, 175, 185],
        rangeLabelEs: '≥ 140°F',
        rangeLabelEn: '≥ 140°F',
    }
}

export const getTempValidation = (questionText: string = '', value: number, sectionTitle?: string) => {
    const zone = classifyTemperatureZone(questionText, sectionTitle)
    const isFreezer = zone === 'freezer'
    const isRefrig = zone === 'cold'

    const num = Number(value)
    if (value === null || value === undefined || (typeof value === 'string' && value === '') || isNaN(num)) {
        return { isValid: false, isRefrig, isFreezer }
    }

    let isValid = false
    if (isFreezer) {
        isValid = num <= 32 // Congelador debe estar en punto de congelación o menor
    } else if (isRefrig) {
        isValid = num <= 40 // 40°F o menos es lo requerido para lo frío
    } else {
        isValid = num >= 140 // Mantenimiento caliente seguro (>= 140°F)
    }

    return { isValid, isRefrig, isFreezer }
}

