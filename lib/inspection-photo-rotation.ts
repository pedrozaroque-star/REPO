/**
 * @module lib/inspection-photo-rotation
 * @description Motor isomórfico (cliente + servidor) de política híbrida de fotos en 3 capas para el módulo
 *              Supervisor (`/inspecciones`) de Tacos Gavilan:
 *              1. Capa Fija (`always`): 4 puntos críticos de alto impacto + selfie de llegada.
 *              2. Capa Rotativa Sorpresa (`rotating`): selección determinista de `4` puntos distintos por
 *                 sucursal y día laboral (`America/Los_Angeles`), priorizando secciones diferentes.
 *              3. Capa Por Hallazgo (`on_finding`): exige foto y comentario automáticamente cuando una
 *                 pregunta aplicable se marca `PARCIAL (60)`, `NO CUMPLE (0)`, `'NO'` o `false`.
 * @businessRules
 * - Semilla determinista compartida cliente/servidor: `${storeId}|${businessDateLA}|teg-photo-v1`
 *   vía hash FNV-1a (32-bit) + PRNG Mulberry32, tras ordenar elegibles por `Number(id) ASC`.
 * - Preguntas marcadas `applies_only_drivethru = true` se excluyen del sorteo rotativo y devuelven
 *   foto no requerida (`optional`) cuando `hasDriveThru === false`.
 * - Cualquier pregunta respondida como `'NA'` / `'N/A'` nunca exige foto ni comentario de hallazgo.
 * - Preguntas `optional` (ej. Servicio al Cliente verbal) nunca exigen foto, pero sí requieren
 *   comentario cuando se marca un hallazgo (`commentRequiredOnFinding = true`).
 * @dataFlow
 * - Consumido por `hooks/useDynamicChecklist.ts`, `components/inspections/InspectionForm.tsx`,
 *   `components/checklists/DynamicQuestion.tsx` y `app/api/inspections/{_shared,submit}`.
 * @notes
 * - Módulo puro sin dependencias de DOM, React ni Node-only APIs para garantizar paridad 1:1 exacta
 *   entre navegador (móvil/desktop) y Vercel Serverless Functions.
 */

import { getNumericValue } from './scoreCalculator'

export type PhotoPolicy = 'optional' | 'always' | 'rotating' | 'on_finding'

export interface EffectivePhotoRequirement {
    /** Indica si la foto es obligatoria para guardar/enviar la inspección. */
    required: boolean
    /** Razón efectiva del requisito (`always`, `rotating`, `on_finding` u `optional`). */
    reason: PhotoPolicy
    /** `true` únicamente cuando la pregunta fue sorteada hoy como foto sorpresa rotativa. */
    isSurpriseToday: boolean
    /** `true` cuando la pregunta exige comentario obligatorio (por hallazgo o por `required_comment = true`). */
    commentRequiredOnFinding: boolean
    /** `true` cuando la pregunta exige comentario SIEMPRE (incluso al marcar CUMPLE / 100), salvo N/A. */
    commentRequiredAlways?: boolean
}

export interface PhotoPolicyQuestionLike {
    id: string | number
    section_id?: string | number | null
    type?: string | null
    photo_policy?: PhotoPolicy | string | null
    required_photo?: boolean | null
    required_comment?: boolean | null
    applies_only_drivethru?: boolean | null
    active?: boolean | null
}

/** Número estándar de fotos sorpresa rotativas requeridas por sucursal y día laboral LA. */
export const ROTATING_PHOTO_COUNT_PER_VISIT = 4

const VALID_PHOTO_POLICIES: ReadonlySet<string> = new Set<PhotoPolicy>([
    'optional',
    'always',
    'rotating',
    'on_finding',
])

/**
 * Normaliza la política de foto de una pregunta respetando `photo_policy` explícito
 * y cayendo limpiamente en `required_photo` para plantillas legadas.
 */
export function normalizePhotoPolicy(
    question: Pick<PhotoPolicyQuestionLike, 'photo_policy' | 'required_photo'>
): PhotoPolicy {
    const raw = typeof question.photo_policy === 'string' ? question.photo_policy.trim().toLowerCase() : ''
    if (VALID_PHOTO_POLICIES.has(raw)) {
        return raw as PhotoPolicy
    }
    return question.required_photo ? 'always' : 'optional'
}

/**
 * Detecta si una respuesta corresponde a `N/A` (valor directo u objeto enriquecido `{ score | value | response }`).
 */
function isNAValue(val: unknown, _depth = 0): boolean {
    if (val === undefined || val === null || _depth > 4) return false
    if (typeof val === 'object') {
        const obj = val as Record<string, unknown>
        if ('score' in obj && obj.score !== undefined) return isNAValue(obj.score, _depth + 1)
        if ('value' in obj && obj.value !== undefined) return isNAValue(obj.value, _depth + 1)
        if ('response' in obj && obj.response !== undefined) return isNAValue(obj.response, _depth + 1)
        return false
    }
    const upper = String(val).trim().toUpperCase()
    return upper === 'NA' || upper === 'N/A'
}

/**
 * Determina si una pregunta exclusiva de Drive-Thru debe auto-marcarse como `N/A` en sucursales sin Drive-Thru.
 */
export function isDriveThruQuestionAutoNA(
    question: Pick<PhotoPolicyQuestionLike, 'applies_only_drivethru'>,
    hasDriveThru?: boolean
): boolean {
    return Boolean(question.applies_only_drivethru) && hasDriveThru === false
}

/**
 * Determina si una respuesta representa un hallazgo operativo (`PARCIAL (60)`, `NO CUMPLE (0)`, `'NO'`, `false`
 * o cualquier calificación `< 100`). Nunca marca `N/A`, `100`, `'SI'`, `true` ni mediciones numéricas (`number`).
 */
export function isFindingAnswer(value: unknown, questionType?: string): boolean {
    if (value === undefined || value === null || value === '') return false
    if (isNAValue(value)) return false

    const qType = questionType ? String(questionType).trim().toLowerCase() : undefined
    if (qType === 'number' || qType === 'text' || qType === 'photo') return false

    const num = getNumericValue(value, qType ? { questionType: qType } : undefined)
    return num !== null && num < 100
}

/**
 * Hash FNV-1a de 32 bits sin signo (determinista en cualquier motor JS).
 */
function fnv1a32(input: string): number {
    let hash = 0x811c9dc5
    for (let i = 0; i < input.length; i++) {
        hash ^= input.charCodeAt(i)
        hash = Math.imul(hash, 0x01000193)
    }
    return hash >>> 0
}

/**
 * Generador pseudoaleatorio determinista Mulberry32 sembrado por entero de 32 bits.
 */
function createMulberry32(seed: number): () => number {
    let a = seed >>> 0
    return () => {
        a = (a + 0x6d2b79f5) >>> 0
        let t = Math.imul(a ^ (a >>> 15), 1 | a)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

/**
 * Selecciona determinísticamente hasta `count` (por defecto `4`) IDs de preguntas con política `'rotating'`
 * para una sucursal y fecha laboral LA (`YYYY-MM-DD`).
 *
 * - Misma sucursal + mismo día laboral LA -> exactamente el mismo conjunto en cliente y servidor.
 * - Distinta sucursal o distinto día -> combinación distinta.
 * - Prioriza secciones distintas en la primera pasada para cubrir hasta 4 áreas operativas por visita.
 */
export function selectDailyRotatingPhotoQuestionIds(
    questions: PhotoPolicyQuestionLike[],
    storeId: string | number,
    businessDateLA: string,
    options?: { count?: number; hasDriveThru?: boolean }
): Set<number> {
    const targetCount = options?.count ?? ROTATING_PHOTO_COUNT_PER_VISIT
    const selected = new Set<number>()
    if (!Array.isArray(questions) || questions.length === 0 || targetCount <= 0) {
        return selected
    }

    // 1. Filtrar preguntas elegibles y ordenar por ID numérico ascendente para inmunidad al orden de entrada
    const eligible = questions
        .filter(q => {
            if (!q || q.active === false) return false
            if (normalizePhotoPolicy(q) !== 'rotating') return false
            if (isDriveThruQuestionAutoNA(q, options?.hasDriveThru)) return false
            const numId = Number(q.id)
            return Number.isFinite(numId)
        })
        .map(q => ({
            idNum: Number(q.id),
            sectionKey: q.section_id !== undefined && q.section_id !== null ? String(q.section_id) : null,
        }))
        .sort((a, b) => a.idNum - b.idNum)

    if (eligible.length === 0) return selected

    // 2. Barajado determinista Fisher-Yates con FNV-1a + Mulberry32
    const seedStr = `${String(storeId ?? '').trim()}|${String(businessDateLA ?? '').trim()}|teg-photo-v1`
    const rng = createMulberry32(fnv1a32(seedStr))
    const shuffled = [...eligible]
    for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1))
        const tmp = shuffled[i]
        shuffled[i] = shuffled[j]
        shuffled[j] = tmp
    }

    // 3. Primera pasada: diversidad multi-área sin clavar al 100% secciones de una sola pregunta
    // Si hay más secciones que fotos objetivo (ej. 5+ para 4), maxPerSection=1 cubre 4 secciones distintas
    // rotando las secciones. Si hay <= targetCount secciones (ej. 4 secciones donde Tortillas/Alimentos
    // tienen 1 ítem rotativo), permitir hasta 2 por sección garantizando al menos min(distinct, targetCount-1)
    // secciones distintas (3–4 áreas) para que TODAS las preguntas del pool roten de verdad.
    const distinctSectionCount = new Set(
        shuffled.map(item => item.sectionKey).filter((k): k is string => k !== null)
    ).size
    const maxPerSection = distinctSectionCount > targetCount ? 1 : 2
    const minDistinctSections = Math.min(distinctSectionCount, Math.max(1, targetCount - 1))
    const sectionCounts = new Map<string, number>()

    for (const item of shuffled) {
        if (selected.size >= targetCount) break
        const sec = item.sectionKey
        const currentSecCount = sec !== null ? (sectionCounts.get(sec) || 0) : 0
        if (sec !== null && currentSecCount >= maxPerSection) continue

        const slotsLeftAfterThis = targetCount - selected.size - 1
        const distinctAfterThis = sec !== null && currentSecCount === 0
            ? sectionCounts.size + 1
            : sectionCounts.size
        if (
            sec !== null &&
            currentSecCount > 0 &&
            distinctAfterThis + slotsLeftAfterThis < minDistinctSections
        ) {
            continue
        }

        selected.add(item.idNum)
        if (sec !== null) {
            sectionCounts.set(sec, currentSecCount + 1)
        }
    }

    // 4. Segunda pasada: completar si había menos secciones/ítems elegibles que `targetCount`
    if (selected.size < targetCount) {
        for (const item of shuffled) {
            if (selected.size >= targetCount) break
            if (!selected.has(item.idNum)) {
                selected.add(item.idNum)
            }
        }
    }

    return selected
}

/**
 * Calcula el requisito efectivo de foto y comentario para una pregunta individual en la visita actual.
 */
export function getEffectivePhotoRequirement(
    question: PhotoPolicyQuestionLike,
    ctx: { rotatingIds: Set<number>; answerValue?: unknown; hasDriveThru?: boolean }
): EffectivePhotoRequirement {
    const policy = normalizePhotoPolicy(question)

    if (isNAValue(ctx.answerValue) || isDriveThruQuestionAutoNA(question, ctx.hasDriveThru)) {
        return {
            required: false,
            reason: 'optional',
            isSurpriseToday: false,
            commentRequiredOnFinding: false,
            commentRequiredAlways: false,
        }
    }

    const isFinding = isFindingAnswer(ctx.answerValue, question.type || undefined)
    const alwaysComment = Boolean(question.required_comment)
    const commentRequired = isFinding || alwaysComment

    if (policy === 'always' || question.type === 'photo') {
        return {
            required: true,
            reason: 'always',
            isSurpriseToday: false,
            commentRequiredOnFinding: commentRequired,
            commentRequiredAlways: alwaysComment,
        }
    }

    const numericId = Number(question.id)
    if (policy === 'rotating' && Number.isFinite(numericId) && ctx.rotatingIds.has(numericId)) {
        return {
            required: true,
            reason: 'rotating',
            isSurpriseToday: true,
            commentRequiredOnFinding: commentRequired,
            commentRequiredAlways: alwaysComment,
        }
    }

    if (isFinding && policy !== 'optional') {
        return {
            required: true,
            reason: 'on_finding',
            isSurpriseToday: false,
            commentRequiredOnFinding: true,
            commentRequiredAlways: alwaysComment,
        }
    }

    if (isFinding && policy === 'optional') {
        return {
            required: false,
            reason: 'optional',
            isSurpriseToday: false,
            commentRequiredOnFinding: true,
            commentRequiredAlways: alwaysComment,
        }
    }

    return {
        required: false,
        reason: 'optional',
        isSurpriseToday: false,
        commentRequiredOnFinding: alwaysComment,
        commentRequiredAlways: alwaysComment,
    }
}
