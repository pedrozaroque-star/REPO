/**
 * @module lib/temperature-helpers
 * @description Fuente única de verdad (isomórfica, Client + Server) para la Bitácora Diaria de Temperaturas
 *              de Tacos Gavilan (`temperaturas_v1`, 13 equipos / 26 lecturas).
 * @businessRules
 * - **Estándares oficiales de inocuidad**: Frío / Refrigeración / Walk-In `≤ 40°F`, Congelador `≤ 32°F`, Caliente / Vaporeras `≥ 140°F`.
 * - **Cero colisión de llaves duplicadas**: El formato oficial **v3** (`__schema_version: 3`, **1 lectura por equipo = 13 equipos**)
 *   guarda cada equipo bajo `__equipment_entries[section.id]` (y refleja la lectura hacia `__temp_entries[question.id]` y llaves planas
 *   en español canónico para compatibilidad 100% hacia atrás con `v2`, `v1` y `v0`), evitando que `REFRIGERADOR 5` sobrescriba a
 *   `REFRIGERADOR 4` o que `VAPORERA 6` sobrescriba a `VAPORERA 2`.
 * - **Compatibilidad 100% con los 4,346 registros históricos (`v0`/`v1`/`v2`)**: `resolveEquipmentReading` lee primero `v3` y, en
 *   registros previos, agrega las lecturas de la unidad preservando siempre el peor caso (alerta más severa; `cold`: mayor, `hot`: menor)
 *   y adjuntando `legacyDetails` únicamente si difieren entre ítems del mismo equipo.
 * - **Soporte `N/A` (Sin producto / Equipo apagado)**: Excluido del denominador del puntaje (nunca genera `NaN` ni obliga a escribir `1°F` / `-1°F`).
 * - **Notas y fotos por equipo**: Igual que la hoja `temperaturas.xlsx` (`NOTAS` por equipo), se guardan en
 *   `__equipment_notes[section.id]` y `__question_photos[section.id]`.
 * - **Zona horaria estricta `America/Los_Angeles`**: Día laboral `06:00 AM–05:59 AM`, Turno AM `06:00–16:59`, PM `17:00–05:59`.
 * @dataFlow
 * - Consumido por `components/checklists/TemperatureLogForm.tsx`, `components/checklists/WeeklyTempLogView.tsx`,
 *   `components/ChecklistReviewModal.tsx` y `components/checklists/AnswerDisplay.tsx`.
 * @notes
 * - [2026-12-29] Evolucionado a `v3` (`13 equipos · 1 lectura c/u`, celda combinada real de `temperaturas.xlsx`/PDF),
 *   manteniendo intactos los helpers `v2` (`resolveTemperatureReading`, `buildTemperatureAnswersPayload`).
 */

import {
    getTempThresholds,
    getTempValidation,
    type TemperatureZoneType,
} from '@/lib/checklistValidators'
import {
    LA_TIMEZONE,
    shiftIsoDateDays,
    formatInspectionTime12h,
    parseRawAnswers,
    isAnswerNA,
} from '@/lib/inspection-helpers'

export const TEMP_SCHEMA_VERSION = 3

export type TempEntryValue = number | 'NA'
export type TempReadingStatus = 'ok' | 'alert' | 'na' | 'pending'

export interface EquipmentEntryV3 {
    value: TempEntryValue
    status: Exclude<TempReadingStatus, 'pending'>
    section_id: string
    section_title: string
    items: string[]
    type: TemperatureZoneType
    checked_at: string
}

export interface LegacyTempItemDetail {
    question_id: string
    label: string
    value: TempEntryValue
    status: Exclude<TempReadingStatus, 'pending'>
    checked_at: string | null
}

export interface ResolvedEquipmentReading {
    value: TempEntryValue | null
    numericValue: number | null
    status: TempReadingStatus
    zone: TemperatureZoneType
    checkedAt: string | null
    source: 'v3' | 'legacy_aggregated' | 'none'
    /** Presente únicamente cuando un registro histórico (v0/v1/v2) tiene valores distintos dentro del mismo equipo. */
    legacyDetails?: LegacyTempItemDetail[]
}

export interface TempEntryV2 {
    value: TempEntryValue
    status: Exclude<TempReadingStatus, 'pending'>
    section_id: string
    section_title: string
    label: string
    type: TemperatureZoneType
    checked_at: string
}

export interface TempQuestionRef {
    id: string | number
    text: string
    original_text?: string
    text_en?: string | null
    section_id?: string | number
}

export interface TempSectionRef {
    id: string | number
    title: string
    original_title?: string
    title_en?: string | null
    questions: TempQuestionRef[]
}

export interface ResolvedTempReading {
    value: TempEntryValue | null
    numericValue: number | null
    status: TempReadingStatus
    zone: TemperatureZoneType
    checkedAt: string | null
    source: 'v2' | 'flat_id' | 'flat_text' | 'alias' | 'none'
}

export interface TempSummaryStats {
    total: number
    captured: number
    pending: number
    ok: number
    alert: number
    na: number
    score: number
    coldCount: number
    hotCount: number
    freezerCount: number
}

/** Normalización agresiva sin acentos ni puntuación para matching histórico seguro. */
export const normalizeTempKey = (raw?: string | null): string =>
    String(raw || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/gi, ' ')
        .trim()
        .toLowerCase()

/** Aliases conocidos entre typos / llaves antiguas en inglés y el texto canónico en español. */
const LEGACY_KEY_ALIASES: Readonly<Record<string, string[]>> = {
    'frijol entero': ['frijo entero', 'whole beans'],
    'frijo entero': ['frijol entero', 'whole beans'],
    'papelitos mayo': ['papers mayo', 'papelitos (mayo)'],
    'papelitos no mayo': ['papers no mayo', 'papers (no mayo)'],
    'quesadillas jamon salchicha': ['quesadillas ham sausage'],
    'carnes para cocinar': ['raw meats', 'raw meats to cook'],
    'asada pollo pastor': ['asada chicken pastor'],
    'queso monterrey tomate': ['monterrey cheese tomato'],
    'queso cotija mixta': ['cotija cheese mixed'],
    'salsa roja verde y mixta': ['red green mixed salsa', 'red green and mixed salsa'],
    'lechuga limones': ['lettuce limes', 'chiles limones', 'chiles y limones', 'chiles limes'],
    'chiles limones': ['chiles y limones', 'chiles limes', 'lechuga limones', 'lettuce limes', 'lechuga y limones'],
    'chiles limes': ['chiles limones', 'chiles y limones', 'lechuga limones', 'lettuce limes'],
    'refrigerador walking': ['walk in cooler', 'walking', 'walk in'],
    'cabeza': ['beef head cabeza', 'beef head'],
    'lengua': ['beef tongue lengua', 'beef tongue'],
    'asada': ['carne asada'],
    'pastor': ['al pastor'],
    'salsa huevo ranchero': ['huevo ranchero salsa'],
    'pollo': ['chicken pollo', 'chicken'],
    'frijol molido': ['refried beans'],
    'chile asado': ['roasted chiles', 'roasted chile'],
}

/**
 * Mapeo exacto por sección (`refrig1..5`, `walking`, `vapor1..7`) hacia las llaves `snake_case`
 * de los registros históricos `v0` (nov–dic 2025, `id <= 120`), evitando cualquier colisión
 * entre `refrig4_salsas` vs `refrig5_salsas` o `vapor2_asada` vs `vapor6_asada`.
 */
const V0_SECTION_QUESTION_KEYS: Readonly<Record<string, string[]>> = {
    'refrig1|papelitos mayo': ['refrig1_papelitos_mayo'],
    'refrig1|papelitos no mayo': ['refrig1_papelitos_no_mayo'],
    'refrig1|quesadillas jamon salchicha': ['refrig1_quesadillas'],
    'refrig2|carnes para cocinar': ['refrig2_carnes_cocinar'],
    'refrig2|asada pollo pastor': ['refrig2_asada_pollo'],
    'refrig3|queso monterrey tomate': ['refrig3_queso_monterrey'],
    'refrig3|queso cotija mixta': ['refrig3_queso_cotija'],
    'refrig4|salsa roja verde y mixta': ['refrig4_salsas'],
    'refrig4|lechuga limones': ['refrig4_lechuga'],
    'refrig4|chiles limones': ['refrig4_lechuga'],
    'refrig5|salsa roja verde y mixta': ['refrig5_salsas'],
    'refrig5|lechuga limones': ['refrig5_lechuga'],
    'refrig5|chiles limones': ['refrig5_lechuga'],
    'walking|refrigerador walking': ['walking'],
    'vapor1|cabeza': ['vapor1_cabeza'],
    'vapor1|lengua': ['vapor1_lengua'],
    'vapor2|asada': ['vapor2_asada'],
    'vapor2|pastor': ['vapor2_pastor'],
    'vapor3|chorizo': ['vapor3_chorizo'],
    'vapor3|salsa huevo ranchero': ['vapor3_salsa_huevo'],
    'vapor4|pollo': ['vapor4_pollo'],
    'vapor4|buche carnitas': ['vapor4_buche'],
    'vapor5|arroz': ['vapor5_arroz'],
    'vapor5|frijol molido': ['vapor5_frijol'],
    'vapor6|asada': ['vapor6_asada'],
    'vapor6|pastor': ['vapor6_pastor'],
    'vapor7|chile asado': ['vapor7_chile_asado'],
    'vapor7|frijol entero': ['vapor7_frijol_entero'],
}

/** Convierte título de sección ES/EN a prefijo canónico `v0` (`refrig1..5`, `walking`, `vapor1..7`). */
const canonicalizeSectionForV0 = (rawTitle?: string | null): string | null => {
    const norm = normalizeTempKey(rawTitle)
    if (!norm) return null
    const refMatch = norm.match(/(?:refrigerador|refrigerator|refrig)\s*(\d+)/)
    if (refMatch) return `refrig${refMatch[1]}`
    if (norm.includes('walk')) return 'walking'
    const vapMatch = norm.match(/(?:vaporera|steamer|vapor)\s*(\d+)/)
    if (vapMatch) return `vapor${vapMatch[1]}`
    return null
}

/** Convierte texto de pregunta ES/EN o typo histórico a llave canónica `v0`. */
const canonicalizeQuestionForV0 = (question: TempQuestionRef): string[] => {
    const out = new Set<string>()
    for (const raw of [question.original_text, question.text, question.text_en]) {
        const n = normalizeTempKey(raw)
        if (!n) continue
        out.add(n)
        const aliases = LEGACY_KEY_ALIASES[n]
        if (aliases) aliases.forEach(a => out.add(normalizeTempKey(a)))
    }
    return Array.from(out)
}

/**
 * Devuelve la hora actual (o de un `Date`) en `America/Los_Angeles` en formato `HH:mm:ss`.
 */
export function getLATimeHHMMSS(date?: Date | null): string {
    const target = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date()
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: LA_TIMEZONE,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(target)
    const map: Record<string, string> = {}
    for (const p of parts) {
        if (p.type !== 'literal') map[p.type] = p.value
    }
    const hh = map.hour === '24' ? '00' : map.hour || '00'
    return `${hh}:${map.minute || '00'}:${map.second || '00'}`
}

/**
 * Devuelve hora compacta `HH:mm` en `America/Los_Angeles` para sellos `checked_at` por equipo.
 */
export function getLATimeHHMMShort(date?: Date | null): string {
    return getLATimeHHMMSS(date).slice(0, 5)
}

export const formatTempTime12h = (timeStr?: string | null): string =>
    formatInspectionTime12h(timeStr)

/**
 * Valida y convierte un valor crudo de lectura a `number | 'NA' | null`.
 * Hace `.trim()` estricto (ej. `'   '` -> `null`, nunca `0`), rechaza booleanos y acepta lecturas
 * históricas `v0` con sufijo térmico (`'183°F'`, `'40°'`).
 */
export function parseTempRawValue(raw: unknown): TempEntryValue | null {
    if (raw === undefined || raw === null || typeof raw === 'boolean') return null
    if (typeof raw === 'number') {
        return Number.isFinite(raw) ? raw : null
    }
    if (typeof raw === 'object') {
        const obj = raw as Record<string, any>
        if ('value' in obj) return parseTempRawValue(obj.value)
        if ('response' in obj) return parseTempRawValue(obj.response)
        if ('score' in obj) return parseTempRawValue(obj.score)
        return null
    }
    const trimmed = String(raw).trim()
    if (!trimmed) return null
    if (isAnswerNA(trimmed)) return 'NA'
    const cleaned = trimmed.replace(/\s*°\s*[Ff]?$/i, '').trim()
    if (!cleaned) return null
    const n = Number(cleaned)
    return Number.isFinite(n) ? n : null
}

/**
 * Resuelve una lectura individual priorizando `__temp_entries[question.id]` (cero colisiones entre
 * Refrigerador 4 vs 5 y Vaporera 2 vs 6) con respaldo completo a registros históricos `v1`.
 */
export function resolveTemperatureReading(
    rawAnswers: unknown,
    question: TempQuestionRef,
    section?: Pick<TempSectionRef, 'id' | 'title' | 'original_title' | 'title_en'> | null
): ResolvedTempReading {
    const answers = parseRawAnswers(rawAnswers)
    const canonicalSectionTitle = section?.original_title || section?.title || ''
    const canonicalQuestionText = question.original_text || question.text || ''
    const thresholds = getTempThresholds(canonicalQuestionText, canonicalSectionTitle)
    const qId = String(question.id)

    const buildResult = (
        val: TempEntryValue | null,
        checkedAt: string | null,
        source: ResolvedTempReading['source']
    ): ResolvedTempReading => {
        if (val === null) {
            return { value: null, numericValue: null, status: 'pending', zone: thresholds.type, checkedAt: null, source: 'none' }
        }
        if (val === 'NA') {
            return { value: 'NA', numericValue: null, status: 'na', zone: thresholds.type, checkedAt, source }
        }
        const { isValid } = getTempValidation(canonicalQuestionText, val, canonicalSectionTitle)
        return {
            value: val,
            numericValue: val,
            status: isValid ? 'ok' : 'alert',
            zone: thresholds.type,
            checkedAt,
            source,
        }
    }

    // 1. Formato v2 autoritativo (por question.id — cero colisiones!)
    const v2Map = answers.__temp_entries
    if (v2Map && typeof v2Map === 'object' && v2Map[qId] !== undefined) {
        const entry = v2Map[qId]
        const parsed = parseTempRawValue(entry)
        const checkedAt =
            entry && typeof entry === 'object' && typeof entry.checked_at === 'string'
                ? entry.checked_at
                : null
        if (parsed !== null) {
            return buildResult(parsed, checkedAt, 'v2')
        }
    }

    // 2. Llave plana exacta por ID
    if (answers[qId] !== undefined) {
        const parsed = parseTempRawValue(answers[qId])
        if (parsed !== null) return buildResult(parsed, null, 'flat_id')
    }

    // 3. Llave plana exacta por texto canónico / traducido
    const exactCandidates = [question.original_text, question.text, question.text_en].filter(
        (s): s is string => Boolean(s && s.trim())
    )
    for (const key of exactCandidates) {
        if (answers[key] !== undefined) {
            const parsed = parseTempRawValue(answers[key])
            if (parsed !== null) return buildResult(parsed, null, 'flat_text')
        }
    }

    // 4. Mapeo v0 snake_case acotado por sección (nov–dic 2025, cero colisión vapor2_asada vs vapor6_asada y refrig4 vs refrig5)
    const v0Section = canonicalizeSectionForV0(canonicalSectionTitle) || canonicalizeSectionForV0(section?.title_en)
    if (v0Section) {
        const qCandidates = canonicalizeQuestionForV0(question)
        for (const qCand of qCandidates) {
            const v0Keys = V0_SECTION_QUESTION_KEYS[`${v0Section}|${qCand}`]
            if (!v0Keys) continue
            for (const v0Key of v0Keys) {
                if (answers[v0Key] !== undefined) {
                    const parsed = parseTempRawValue(answers[v0Key])
                    if (parsed !== null) return buildResult(parsed, null, 'alias')
                }
            }
        }
    }

    // 5. Búsqueda normalizada y por aliases históricos (ej. FRIJO ENTERO <-> FRIJOL ENTERO, RAW MEATS)
    const normalizedCandidates = new Set<string>()
    for (const c of exactCandidates) {
        const n = normalizeTempKey(c)
        if (!n) continue
        normalizedCandidates.add(n)
        const aliases = LEGACY_KEY_ALIASES[n]
        if (aliases) aliases.forEach(a => normalizedCandidates.add(normalizeTempKey(a)))
    }

    for (const [k, v] of Object.entries(answers)) {
        if (k.startsWith('__')) continue
        const nk = normalizeTempKey(k)
        if (normalizedCandidates.has(nk)) {
            const parsed = parseTempRawValue(v)
            if (parsed !== null) return buildResult(parsed, null, 'alias')
        }
    }

    return buildResult(null, null, 'none')
}

/**
 * Extrae el mapa de notas por equipo (`__equipment_notes[sectionId]`).
 */
export function resolveEquipmentNotesMap(rawAnswers: unknown): Record<string, string> {
    const answers = parseRawAnswers(rawAnswers)
    const rawNotes = answers.__equipment_notes
    if (!rawNotes || typeof rawNotes !== 'object') return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(rawNotes)) {
        if (typeof v === 'string' && v.trim().length > 0) {
            out[String(k)] = v
        }
    }
    return out
}

/**
 * Extrae el mapa de fotos por equipo (`__question_photos[sectionId]`).
 */
export function resolveEquipmentPhotosMap(rawAnswers: unknown): Record<string, string[]> {
    const answers = parseRawAnswers(rawAnswers)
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
 * Calcula estadísticas completas y puntaje oficial (`ok / (ok + alert) * 100`, excluyendo `NA` y pendientes).
 */
export function computeTemperatureStats(
    sections: TempSectionRef[],
    valuesByQuestionId: Record<string, TempEntryValue | null | undefined>
): TempSummaryStats {
    let total = 0
    let ok = 0
    let alert = 0
    let na = 0
    let coldCount = 0
    let hotCount = 0
    let freezerCount = 0

    for (const sec of sections) {
        const secCanonical = sec.original_title || sec.title
        for (const q of sec.questions) {
            total++
            const qCanonical = q.original_text || q.text
            const zone = getTempThresholds(qCanonical, secCanonical).type
            if (zone === 'freezer') freezerCount++
            else if (zone === 'cold') coldCount++
            else hotCount++

            const raw = valuesByQuestionId[String(q.id)]
            const val = parseTempRawValue(raw)
            if (val === null) continue
            if (val === 'NA') {
                na++
                continue
            }
            const { isValid } = getTempValidation(qCanonical, val, secCanonical)
            if (isValid) ok++
            else alert++
        }
    }

    const captured = ok + alert + na
    const pending = Math.max(0, total - captured)
    const evaluated = ok + alert
    const score = evaluated === 0 ? 100 : Math.round((ok / evaluated) * 100)

    return { total, captured, pending, ok, alert, na, score, coldCount, hotCount, freezerCount }
}

/**
 * Construye el payload JSONB v2 de `assistant_checklists.answers` con:
 * - `__schema_version: 2`
 * - `__temp_entries` indexado por `question.id` (cero colisiones!)
 * - `__equipment_notes` indexado por `section.id`
 * - `__question_photos` indexado por `section.id`
 * - Llaves planas en español canónico (`original_text`) para compatibilidad con reportes heredados.
 */
export function buildTemperatureAnswersPayload(params: {
    sections: TempSectionRef[]
    valuesByQuestionId: Record<string, TempEntryValue | null | undefined>
    checkedAtByQuestionId: Record<string, string | undefined>
    equipmentNotesBySectionId: Record<string, string | undefined>
    equipmentPhotosBySectionId: Record<string, string[] | undefined>
    fallbackCheckedAt?: string
}): { answers: Record<string, any>; stats: TempSummaryStats; allPhotos: string[] } {
    const {
        sections,
        valuesByQuestionId,
        checkedAtByQuestionId,
        equipmentNotesBySectionId,
        equipmentPhotosBySectionId,
        fallbackCheckedAt,
    } = params

    const defaultTime = fallbackCheckedAt || getLATimeHHMMShort()
    const tempEntries: Record<string, TempEntryV2> = {}
    const flatCompat: Record<string, TempEntryValue> = {}
    const equipmentNotes: Record<string, string> = {}
    const equipmentPhotos: Record<string, string[]> = {}
    const photoUrlSet = new Set<string>()

    for (const sec of sections) {
        const secId = String(sec.id)
        const secCanonical = sec.original_title || sec.title

        const cleanNote = (equipmentNotesBySectionId[secId] || '').trim()
        if (cleanNote) equipmentNotes[secId] = cleanNote

        const secPhotos = (equipmentPhotosBySectionId[secId] || []).filter(
            (u): u is string => typeof u === 'string' && u.trim().length > 5
        )
        if (secPhotos.length > 0) {
            equipmentPhotos[secId] = secPhotos
            secPhotos.forEach(u => photoUrlSet.add(u))
        }

        for (const q of sec.questions) {
            const qId = String(q.id)
            const qCanonical = q.original_text || q.text
            const val = parseTempRawValue(valuesByQuestionId[qId])
            if (val === null) continue

            const zone = getTempThresholds(qCanonical, secCanonical).type
            const status: TempEntryV2['status'] =
                val === 'NA'
                    ? 'na'
                    : getTempValidation(qCanonical, val, secCanonical).isValid
                      ? 'ok'
                      : 'alert'

            tempEntries[qId] = {
                value: val,
                status,
                section_id: secId,
                section_title: secCanonical,
                label: qCanonical,
                type: zone,
                checked_at: checkedAtByQuestionId[qId] || defaultTime,
            }

            // Respaldo plano en español canónico (si hay llave duplicada en legacy, conserva lectura numérica o alerta)
            if (!(qCanonical in flatCompat)) {
                flatCompat[qCanonical] = val
            } else if (flatCompat[qCanonical] === 'NA' && val !== 'NA') {
                flatCompat[qCanonical] = val
            } else if (status === 'alert' && flatCompat[qCanonical] !== 'NA') {
                flatCompat[qCanonical] = val
            }
        }
    }

    const stats = computeTemperatureStats(sections, valuesByQuestionId)
    const answers: Record<string, any> = {
        ...flatCompat,
        __schema_version: 2,
        __temp_entries: tempEntries,
        ...(Object.keys(equipmentNotes).length > 0 ? { __equipment_notes: equipmentNotes } : {}),
        ...(Object.keys(equipmentPhotos).length > 0 ? { __question_photos: equipmentPhotos } : {}),
    }

    return { answers, stats, allPhotos: Array.from(photoUrlSet) }
}

/**
 * Resuelve la lectura ÚNICA de un equipo (`section`) siguiendo el esquema oficial **v3** (13 equipos · 1 lectura c/u):
 * 1. Prioriza `__equipment_entries[section.id]` (`v3`).
 * 2. En registros históricos (`v0`/`v1`/`v2`), agrega las lecturas de `section.questions`:
 *    - Si hay cualquier alerta, conserva la **peor alerta** (`cold`/`freezer`: mayor, `hot`: menor).
 *    - Si todas las numéricas están en rango, conserva el peor caso válido (`cold`/`freezer`: mayor, `hot`: menor).
 *    - Adjunta `legacyDetails` **solo** cuando existen valores distintos dentro del mismo equipo.
 *    - Si todas las capturadas son `'NA'`, devuelve `'NA'`; si no hay lecturas, `'pending'`.
 */
export function resolveEquipmentReading(
    rawAnswers: unknown,
    section: TempSectionRef
): ResolvedEquipmentReading {
    const answers = parseRawAnswers(rawAnswers)
    const secId = String(section.id)
    const secCanonical = section.original_title || section.title || ''
    const firstQCanonical = section.questions?.[0]?.original_text || section.questions?.[0]?.text || ''
    const zone = getTempThresholds(firstQCanonical, secCanonical).type

    // 1. Formato v3 autoritativo (1 lectura por equipo, cero colisiones!)
    const v3Map = answers.__equipment_entries
    if (v3Map && typeof v3Map === 'object' && v3Map[secId] !== undefined) {
        const entry = v3Map[secId]
        const parsed = parseTempRawValue(entry)
        const checkedAt =
            entry && typeof entry === 'object' && typeof entry.checked_at === 'string'
                ? entry.checked_at
                : null
        if (parsed !== null) {
            if (parsed === 'NA') {
                return { value: 'NA', numericValue: null, status: 'na', zone, checkedAt, source: 'v3' }
            }
            const { isValid } = getTempValidation(firstQCanonical, parsed, secCanonical)
            return {
                value: parsed,
                numericValue: parsed,
                status: isValid ? 'ok' : 'alert',
                zone,
                checkedAt,
                source: 'v3',
            }
        }
    }

    // 2. Respaldo y agregación de registros históricos (v0/v1/v2)
    const found: LegacyTempItemDetail[] = []
    let checkedAt: string | null = null
    for (const q of section.questions || []) {
        const r = resolveTemperatureReading(answers, q, section)
        if (r.value === null || r.status === 'pending') continue
        if (!checkedAt && r.checkedAt) checkedAt = r.checkedAt
        found.push({
            question_id: String(q.id),
            label: q.text || q.original_text || String(q.id),
            value: r.value,
            status: r.status,
            checked_at: r.checkedAt,
        })
    }

    if (found.length === 0) {
        return { value: null, numericValue: null, status: 'pending', zone, checkedAt: null, source: 'none' }
    }

    const hasDiff = new Set(found.map(f => String(f.value))).size > 1
    const isColdSide = zone === 'cold' || zone === 'freezer'
    const pickWorst = (list: LegacyTempItemDetail[]): LegacyTempItemDetail =>
        list.reduce((worst, curr) => {
            const wNum = Number(worst.value)
            const cNum = Number(curr.value)
            if (isColdSide) return cNum > wNum ? curr : worst
            return cNum < wNum ? curr : worst
        })

    const alerts = found.filter(f => f.status === 'alert' && typeof f.value === 'number')
    if (alerts.length > 0) {
        const worst = pickWorst(alerts)
        return {
            value: worst.value,
            numericValue: worst.value as number,
            status: 'alert',
            zone,
            checkedAt: worst.checked_at || checkedAt,
            source: 'legacy_aggregated',
            ...(hasDiff ? { legacyDetails: found } : {}),
        }
    }

    const oks = found.filter(f => f.status === 'ok' && typeof f.value === 'number')
    if (oks.length > 0) {
        const worst = pickWorst(oks)
        return {
            value: worst.value,
            numericValue: worst.value as number,
            status: 'ok',
            zone,
            checkedAt: worst.checked_at || checkedAt,
            source: 'legacy_aggregated',
            ...(hasDiff ? { legacyDetails: found } : {}),
        }
    }

    return {
        value: 'NA',
        numericValue: null,
        status: 'na',
        zone,
        checkedAt,
        source: 'legacy_aggregated',
        ...(hasDiff ? { legacyDetails: found } : {}),
    }
}

/**
 * Calcula estadísticas y puntaje oficial **v3** sobre los **13 equipos** (`sections.length`),
 * excluyendo `'NA'` y pendientes del denominador (0/0 -> `100`, nunca `NaN`).
 */
export function computeEquipmentTemperatureStats(
    sections: TempSectionRef[],
    valuesBySectionId: Record<string, TempEntryValue | null | undefined>
): TempSummaryStats {
    const total = sections.length
    let ok = 0
    let alert = 0
    let na = 0
    let coldCount = 0
    let hotCount = 0
    let freezerCount = 0

    for (const sec of sections) {
        const secCanonical = sec.original_title || sec.title || ''
        const firstQCanonical = sec.questions?.[0]?.original_text || sec.questions?.[0]?.text || ''
        const zone = getTempThresholds(firstQCanonical, secCanonical).type
        if (zone === 'freezer') freezerCount++
        else if (zone === 'cold') coldCount++
        else hotCount++

        const val = parseTempRawValue(valuesBySectionId[String(sec.id)])
        if (val === null) continue
        if (val === 'NA') {
            na++
            continue
        }
        const { isValid } = getTempValidation(firstQCanonical, val, secCanonical)
        if (isValid) ok++
        else alert++
    }

    const captured = ok + alert + na
    const pending = Math.max(0, total - captured)
    const evaluated = ok + alert
    const score = evaluated === 0 ? 100 : Math.round((ok / evaluated) * 100)

    return { total, captured, pending, ok, alert, na, score, coldCount, hotCount, freezerCount }
}

/**
 * Construye el payload JSONB oficial **v3** de `assistant_checklists.answers` (13 equipos · 1 lectura c/u):
 * - `__schema_version: 3`
 * - `__equipment_entries[section.id]` (fuente autoritativa v3)
 * - `__temp_entries[question.id]` (espejo por ítem para compatibilidad con lectores v2)
 * - Llaves planas en español canónico (`original_text`) para reportes heredados
 * - `__equipment_notes[section.id]` y `__question_photos[section.id]` por equipo.
 */
export function buildEquipmentTemperaturePayload(params: {
    sections: TempSectionRef[]
    valuesBySectionId: Record<string, TempEntryValue | null | undefined>
    checkedAtBySectionId: Record<string, string | undefined>
    equipmentNotesBySectionId: Record<string, string | undefined>
    equipmentPhotosBySectionId: Record<string, string[] | undefined>
    fallbackCheckedAt?: string
}): { answers: Record<string, any>; stats: TempSummaryStats; allPhotos: string[] } {
    const {
        sections,
        valuesBySectionId,
        checkedAtBySectionId,
        equipmentNotesBySectionId,
        equipmentPhotosBySectionId,
        fallbackCheckedAt,
    } = params

    const defaultTime = fallbackCheckedAt || getLATimeHHMMShort()
    const equipmentEntries: Record<string, EquipmentEntryV3> = {}
    const tempEntries: Record<string, TempEntryV2> = {}
    const flatCompat: Record<string, TempEntryValue> = {}
    const equipmentNotes: Record<string, string> = {}
    const equipmentPhotos: Record<string, string[]> = {}
    const photoUrlSet = new Set<string>()

    for (const sec of sections) {
        const secId = String(sec.id)
        const secCanonical = sec.original_title || sec.title || ''
        const firstQCanonical = sec.questions?.[0]?.original_text || sec.questions?.[0]?.text || ''

        const cleanNote = (equipmentNotesBySectionId[secId] || '').trim()
        if (cleanNote) equipmentNotes[secId] = cleanNote

        const secPhotos = (equipmentPhotosBySectionId[secId] || []).filter(
            (u): u is string => typeof u === 'string' && u.trim().length > 5
        )
        if (secPhotos.length > 0) {
            equipmentPhotos[secId] = secPhotos
            secPhotos.forEach(u => photoUrlSet.add(u))
        }

        const val = parseTempRawValue(valuesBySectionId[secId])
        if (val === null) continue

        const zone = getTempThresholds(firstQCanonical, secCanonical).type
        const status: EquipmentEntryV3['status'] =
            val === 'NA'
                ? 'na'
                : getTempValidation(firstQCanonical, val, secCanonical).isValid
                  ? 'ok'
                  : 'alert'
        const checkedAt = checkedAtBySectionId[secId] || defaultTime
        const itemLabels = (sec.questions || []).map(q => q.original_text || q.text)

        equipmentEntries[secId] = {
            value: val,
            status,
            section_id: secId,
            section_title: secCanonical,
            items: itemLabels,
            type: zone,
            checked_at: checkedAt,
        }

        // Espejo v2 + respaldo plano en español canónico para compatibilidad 100% hacia atrás
        for (const q of sec.questions || []) {
            const qId = String(q.id)
            const qCanonical = q.original_text || q.text
            tempEntries[qId] = {
                value: val,
                status,
                section_id: secId,
                section_title: secCanonical,
                label: qCanonical,
                type: zone,
                checked_at: checkedAt,
            }

            if (!(qCanonical in flatCompat)) {
                flatCompat[qCanonical] = val
            } else if (flatCompat[qCanonical] === 'NA' && val !== 'NA') {
                flatCompat[qCanonical] = val
            } else if (status === 'alert' && flatCompat[qCanonical] !== 'NA') {
                flatCompat[qCanonical] = val
            }
        }
    }

    const stats = computeEquipmentTemperatureStats(sections, valuesBySectionId)
    const answers: Record<string, any> = {
        ...flatCompat,
        __schema_version: TEMP_SCHEMA_VERSION,
        __equipment_entries: equipmentEntries,
        __temp_entries: tempEntries,
        ...(Object.keys(equipmentNotes).length > 0 ? { __equipment_notes: equipmentNotes } : {}),
        ...(Object.keys(equipmentPhotos).length > 0 ? { __question_photos: equipmentPhotos } : {}),
    }

    return { answers, stats, allPhotos: Array.from(photoUrlSet) }
}

/**
 * Detecta lecturas probablemente erróneas por dedo/stepper (como `1°F` o `-1°F` en Arroz o Asada
 * caliente, o `170°F` en un refrigerador) para sugerir al usuario usar `N/A` o corregir.
 */
export function getTempSanityWarning(
    value: TempEntryValue | null | undefined,
    zone: TemperatureZoneType
): 'hot_too_low' | 'cold_too_high' | null {
    if (value === null || value === undefined || value === 'NA') return null
    const num = Number(value)
    if (!Number.isFinite(num)) return null
    if (zone === 'hot' && num <= 45) return 'hot_too_low'
    if ((zone === 'cold' || zone === 'freezer') && num >= 100) return 'cold_too_high'
    return null
}

/**
 * Calcula el lunes (`YYYY-MM-DD`) de la semana laboral para una fecha ISO dada (`YYYY-MM-DD`).
 */
export function getWeekStartMondayISO(isoDate: string): string {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec((isoDate || '').trim())
    if (!match) return isoDate
    const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0))
    const dow = d.getUTCDay() // 0 = Sun, 1 = Mon, ...
    const diffToMonday = dow === 0 ? -6 : 1 - dow
    return shiftIsoDateDays(isoDate.trim(), diffToMonday)
}

export interface WeekDaySlot {
    iso: string
    dayNum: string
    labelEs: string
    labelEn: string
    shortEs: string
    shortEn: string
    bilingualHeader: string
}

const WEEKDAY_META: ReadonlyArray<{
    labelEs: string
    labelEn: string
    shortEs: string
    shortEn: string
    bilingual: string
}> = [
    { labelEs: 'Lunes', labelEn: 'Monday', shortEs: 'LUN', shortEn: 'MON', bilingual: 'LUN/MON' },
    { labelEs: 'Martes', labelEn: 'Tuesday', shortEs: 'MAR', shortEn: 'TUE', bilingual: 'MAR/TUE' },
    { labelEs: 'Miércoles', labelEn: 'Wednesday', shortEs: 'MIÉ', shortEn: 'WED', bilingual: 'MIÉ/WED' },
    { labelEs: 'Jueves', labelEn: 'Thursday', shortEs: 'JUE', shortEn: 'THU', bilingual: 'JUE/THU' },
    { labelEs: 'Viernes', labelEn: 'Friday', shortEs: 'VIE', shortEn: 'FRI', bilingual: 'VIE/FRI' },
    { labelEs: 'Sábado', labelEn: 'Saturday', shortEs: 'SÁB', shortEn: 'SAT', bilingual: 'SÁB/SAT' },
    { labelEs: 'Domingo', labelEn: 'Sunday', shortEs: 'DOM', shortEn: 'SUN', bilingual: 'DOM/SUN' },
]

/**
 * Devuelve los 7 días de la semana (`Lunes` a `Domingo`) para cualquier fecha ISO dada.
 */
export function getWeekDaysMondayToSunday(anchorIsoDate: string): WeekDaySlot[] {
    const monday = getWeekStartMondayISO(anchorIsoDate)
    return WEEKDAY_META.map((meta, idx) => {
        const iso = shiftIsoDateDays(monday, idx)
        const dayNum = iso.slice(8, 10)
        return {
            iso,
            dayNum,
            labelEs: meta.labelEs,
            labelEn: meta.labelEn,
            shortEs: meta.shortEs,
            shortEn: meta.shortEn,
            bilingualHeader: meta.bilingual,
        }
    })
}

/**
 * Formatea un rango semanal legible (ej. `28 Dic 2026 – 03 Ene 2027` / `Dec 28, 2026 – Jan 3, 2027`).
 */
export function formatWeekRangeLabel(mondayIso: string, lang: 'es' | 'en' = 'es'): string {
    const sundayIso = shiftIsoDateDays(mondayIso, 6)
    const fmt = (iso: string, includeYear: boolean) => {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
        if (!m) return iso
        const utcNoon = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0))
        return new Intl.DateTimeFormat(lang === 'en' ? 'en-US' : 'es-MX', {
            timeZone: 'UTC',
            day: '2-digit',
            month: 'short',
            ...(includeYear ? { year: 'numeric' } : {}),
        })
            .format(utcNoon)
            .replace(/\./g, '')
    }
    const sameYear = mondayIso.slice(0, 4) === sundayIso.slice(0, 4)
    return `${fmt(mondayIso, !sameYear)} – ${fmt(sundayIso, true)}`
}

/**
 * Etiqueta corta de equipo para pestañas compactas o notas en tabla semanal (`Refri 1`, `Walk-In`, `Vap 3`).
 */
export function getShortEquipmentLabel(title: string, lang: 'es' | 'en' = 'es'): string {
    const norm = normalizeTempKey(title)
    const refMatch = norm.match(/(?:refrigerador|refrigerator)\s*(\d+)/)
    if (refMatch) return `${lang === 'en' ? 'Fridge' : 'Refri'} ${refMatch[1]}`
    if (norm.includes('walk')) return 'Walk-In'
    const vapMatch = norm.match(/(?:vaporera|steamer)\s*(\d+)/)
    if (vapMatch) return `${lang === 'en' ? 'Stm' : 'Vap'} ${vapMatch[1]}`
    return title
}
