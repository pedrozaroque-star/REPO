'use client'

/**
 * @module components/checklists/AssistantChecklistForm
 * @description Formulario unificado Gavilán Heritage 1992 para los 5 checklists operativos restantes del asistente
 *              de Tacos Gavilan: `daily`, `sobrante`, `recorrido`, `cierre` y `apertura` (modos `create` y `edit`).
 * @businessRules
 * - Usa formato JSONB `v2` (`__schema_version: 2`, `__entries[q.id]`, `__question_comments[q.id]`,
 *   `__question_photos[q.id]`, más llaves planas en español canónico) vía `lib/assistant-checklist-helpers.ts`,
 *   eliminando fugas de llaves en inglés y colisiones de duplicados en `cierre` (46 tareas).
 * - **`sobrante`**: 11 productos con regla `≤ 2 Lbs` (`0 · 0.5 · 1 · 1.5 · 2` presets rápidos, stepper `±0.5` con piso `0`,
 *   decimal `inputMode="decimal"`, `N/A`), alerta roja `> 2 Lbs` con nota/foto auto-expandida y puntaje real consistente.
 * - **`yes_no` (`daily`, `recorrido`, `cierre`, `apertura`)**: 3 botones táctiles `SÍ` / `NO` / `N/A`,
 *   auto-expande nota + cámara al marcar `NO`, opcional en `SÍ`/`N/A`.
 * - **Auto-detección y confirmación 1 toque**: `ChecklistContextBanner` (`schedules` hint opcional, reloj LA,
 *   turno AM/PM con defaults `apertura=AM`, `cierre=PM`).
 * - **Fix notificaciones `apertura`**: Consulta `users` usando `store.code` (nunca `store_id` numérico),
 *   maneja errores explícitamente y escribe **ambas** columnas `photos` y `photo_urls` en los 5 tipos.
 * - **Auto-guardado `localStorage` v2** protegido por `allowAutoSaveRef` (nunca borra borradores al montar en edición).
 * - **Cero resurrección de fotos eliminadas**: solo guarda fotos activas + fotos legacy no mapeadas por pregunta.
 * - Zona horaria estricta `America/Los_Angeles` (`06:00 AM–05:59 AM`, PM `17:00`).
 * @dataFlow
 * - `useDynamicChecklist` (`*_v1`) + `stores` -> `ChecklistContextBanner` + estado local por `question.id`
 *   -> `uploadPhotos('checklist-photos', type)` -> `assistant_checklists` (+ `notifications` en `apertura`) -> Pantalla éxito.
 * @notes
 * - [2026-12-29] Creado para unificar y modernizar los 5 checklists restantes sin `.checklist-container` ni `alert()`.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import {
    AlertTriangle,
    Camera,
    CheckCircle2,
    ChevronDown,
    ChevronLeft,
    ChevronUp,
    Clock,
    ExternalLink,
    Home,
    ListChecks,
    Loader2,
    Minus,
    Moon,
    Plus,
    RotateCcw,
    Save,
    Scale,
    Sun,
    Trash2,
    ClipboardCheck,
    Footprints,
    X,
} from 'lucide-react'
import { getSupabaseClient } from '@/lib/supabase'
import { useAuth } from '@/components/ProtectedRoute'
import { useLanguage } from '@/lib/i18n'
import {
    formatStoreDisplayName,
    getInternalStoreNameById,
    sortStoresAlphabetically,
} from '@/lib/store-display'
import { useDynamicChecklist, type Question, type Section } from '@/hooks/useDynamicChecklist'
import { getBusinessDateISO, getCurrentShift } from '@/lib/checklistPermissions'
import {
    formatTempTime12h,
    getLATimeHHMMSS,
    getLATimeHHMMShort,
} from '@/lib/temperature-helpers'
import {
    buildAssistantAnswersPayload,
    computeAssistantScore,
    doesStoreMatchScope,
    normalizeYesNoNA,
    parseSobranteValue,
    resolveAssistantAnswer,
    resolveAssistantItemComments,
    resolveAssistantItemPhotos,
    type AssistantAnswerValue,
    type AssistantChecklistKind,
    type YesNoNA,
} from '@/lib/assistant-checklist-helpers'
import { uploadPhotos } from '@/lib/uploadPhotos'
import { ImageViewer } from '@/components/checklists/ImageViewer'
import ChecklistContextBanner, { type ContextStoreOption } from '@/components/checklists/ChecklistContextBanner'
import SurpriseLoader from '@/components/SurpriseLoader'

export interface AssistantChecklistFormProps {
    mode: 'create' | 'edit'
    type: AssistantChecklistKind
    initialData?: any
    onBack?: () => void
}

const TEMPLATE_BY_TYPE: Readonly<Record<AssistantChecklistKind, string>> = {
    daily: 'daily_checklist_v1',
    sobrante: 'sobrante_v1',
    recorrido: 'recorrido_v1',
    cierre: 'cierre_v1',
    apertura: 'apertura_v1',
}

const SOBRANTE_PRESETS = [0, 0.5, 1, 1.5, 2] as const
const SOBRANTE_LIMIT_LBS = 2
const VALID_NONNEG_DECIMAL_RE = /^\d*(?:\.\d*)?$/

interface DuplicateLogInfo {
    id: number
    user_name: string | null
    score: number | null
    start_time: string | null
    end_time: string | null
}

interface StoredDraftV2 {
    values: Record<string, AssistantAnswerValue>
    commentsByQ: Record<string, string>
    photosByQ: Record<string, string[]>
    checkedAtByQ: Record<string, string>
    generalComments: string
    savedAt: string
}

interface FlatAssistantQuestion {
    qId: string
    secId: string
    secTitle: string
    q: Question
    qType: string
    orderInSec: number
}

type StatusFilter = 'all' | 'pending' | 'findings'

const getDefaultShiftForType = (type: AssistantChecklistKind): 'AM' | 'PM' => {
    if (type === 'apertura') return 'AM'
    if (type === 'cierre') return 'PM'
    return getCurrentShift()
}

const getTypeIcon = (type: AssistantChecklistKind, size = 20) => {
    switch (type) {
        case 'apertura':
            return <Sun size={size} className="text-[#C98A1A]" />
        case 'cierre':
            return <Moon size={size} className="text-stone-700 dark:text-stone-200" />
        case 'sobrante':
            return <Scale size={size} className="text-[#B91C1C] dark:text-red-400" />
        case 'recorrido':
            return <Footprints size={size} className="text-emerald-700 dark:text-emerald-400" />
        default:
            return <ClipboardCheck size={size} className="text-[#B91C1C] dark:text-red-400" />
    }
}

const filterStoresForUser = (loaded: ContextStoreOption[], user: any): ContextStoreOption[] => {
    const role = String(user?.role || '').toLowerCase().trim()
    const rawScope = user?.store_scope
    if ((role === 'asistente' || role === 'assistant') && Array.isArray(rawScope) && rawScope.length > 0) {
        const filtered = loaded.filter(s => doesStoreMatchScope(s, rawScope))
        return filtered.length > 0 ? filtered : loaded
    }
    return loaded
}

const resolveAutoStoreId = (list: ContextStoreOption[], user: any): string => {
    if (list.length === 0) return ''
    if (list.length === 1) return String(list[0].id)
    if (Array.isArray(user?.store_scope) && user.store_scope.length > 0) {
        const matches = list.filter(s => doesStoreMatchScope(s, user.store_scope))
        if (matches.length === 1) return String(matches[0].id)
    }
    if (user?.store_id !== null && user?.store_id !== undefined && String(user.store_id) !== '') {
        const match = list.find(s => String(s.id) === String(user.store_id))
        if (match) return String(match.id)
    }
    return ''
}

const isItemAnswered = (
    item: FlatAssistantQuestion,
    val: AssistantAnswerValue | null | undefined,
    photos: string[] | undefined
): boolean => {
    if (item.qType === 'photo') return Array.isArray(photos) && photos.length > 0
    if (item.qType === 'text') return typeof val === 'string' && val.trim().length > 0
    if (item.qType === 'number') return val === 'NA' || (typeof val === 'number' && Number.isFinite(val))
    return val === 'SI' || val === 'NO' || val === 'NA'
}

const isItemFinding = (
    type: AssistantChecklistKind,
    item: FlatAssistantQuestion,
    val: AssistantAnswerValue | null | undefined
): boolean => {
    if (type === 'sobrante' || item.qType === 'number') {
        return typeof val === 'number' && Number.isFinite(val) && val > SOBRANTE_LIMIT_LBS
    }
    return val === 'NO'
}

export default function AssistantChecklistForm({
    mode,
    type,
    initialData,
    onBack,
}: AssistantChecklistFormProps) {
    const router = useRouter()
    const { user } = useAuth()
    const { t } = useLanguage()

    const isEdit = mode === 'edit' && Boolean(initialData?.id)
    const isSobrante = type === 'sobrante'
    const templateCode = TEMPLATE_BY_TYPE[type]

    const { data: template, loading: templateLoading, error: templateError, isCached, refresh } =
        useDynamicChecklist(templateCode)
    const sections: Section[] = useMemo(() => template?.sections || [], [template])

    // Stores
    const [stores, setStores] = useState<ContextStoreOption[]>([])
    const [storesLoading, setStoresLoading] = useState<boolean>(true)
    const [storeId, setStoreId] = useState<string>(() =>
        isEdit && initialData?.store_id ? String(initialData.store_id) : ''
    )

    useEffect(() => {
        if (!user) return
        let cancelled = false
        const fetchStores = async () => {
            setStoresLoading(true)
            try {
                const supabase = await getSupabaseClient()
                const { data, error } = await supabase
                    .from('stores')
                    .select('id, name, code')
                    .order('name', { ascending: true })
                if (error) throw error
                if (cancelled) return
                const sorted = sortStoresAlphabetically(
                    ((data as any[]) || []).map(s => ({
                        id: String(s.id),
                        name: s.name,
                        code: s.code,
                    })),
                    s => s.name
                )
                const scoped = isEdit ? sorted : filterStoresForUser(sorted, user)
                setStores(scoped)
                if (!isEdit) {
                    setStoreId(prev => prev || resolveAutoStoreId(scoped, user))
                }
            } catch (err) {
                if (!cancelled) console.error(`[AssistantChecklistForm:${type}] Error loading stores:`, err)
            } finally {
                if (!cancelled) setStoresLoading(false)
            }
        }
        fetchStores()
        return () => {
            cancelled = true
        }
    }, [user, isEdit, type])

    // Metadata
    const [checklistDate, setChecklistDate] = useState<string>(() =>
        isEdit && initialData?.checklist_date ? String(initialData.checklist_date) : getBusinessDateISO()
    )
    const [shift, setShift] = useState<'AM' | 'PM'>(() => {
        if (isEdit && initialData?.shift) {
            return String(initialData.shift).toUpperCase().trim() === 'PM' ? 'PM' : 'AM'
        }
        return getDefaultShiftForType(type)
    })
    const [generalComments, setGeneralComments] = useState<string>(() =>
        isEdit && typeof initialData?.comments === 'string' ? initialData.comments : ''
    )
    const [contextConfirmed, setContextConfirmed] = useState<boolean>(isEdit)
    const [pulseConfirm, setPulseConfirm] = useState<boolean>(false)

    // Capture LA times
    const [startTime] = useState<string>(() =>
        isEdit && initialData?.start_time ? String(initialData.start_time) : getLATimeHHMMSS()
    )
    const [savedEndTime, setSavedEndTime] = useState<string | null>(null)

    const [liveClock, setLiveClock] = useState<string>(() => getLATimeHHMMShort())
    useEffect(() => {
        const tick = () => {
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
            setLiveClock(getLATimeHHMMShort())
        }
        const timer = setInterval(tick, 30_000)
        document.addEventListener('visibilitychange', tick)
        return () => {
            clearInterval(timer)
            document.removeEventListener('visibilitychange', tick)
        }
    }, [])

    // Answers, comments, photos & timestamps keyed strictly by question.id
    const [values, setValues] = useState<Record<string, AssistantAnswerValue>>({})
    const [rawNumericInputs, setRawNumericInputs] = useState<Record<string, string>>({})
    const [commentsByQ, setCommentsByQ] = useState<Record<string, string>>({})
    const [photosByQ, setPhotosByQ] = useState<Record<string, string[]>>({})
    const [checkedAtByQ, setCheckedAtByQ] = useState<Record<string, string>>({})
    const [unmappedLegacyPhotos, setUnmappedLegacyPhotos] = useState<string[]>([])

    // UI states
    const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
    const [sectionFilter, setSectionFilter] = useState<string>('all')
    const [manualDrawerOpen, setManualDrawerOpen] = useState<Record<string, boolean>>({})
    const [uploadingByQ, setUploadingByQ] = useState<Record<string, boolean>>({})
    const [photoErrorByQ, setPhotoErrorByQ] = useState<Record<string, string>>({})
    const [pulsedQId, setPulsedQId] = useState<string | null>(null)
    const [formError, setFormError] = useState<string | null>(null)
    const [saving, setSaving] = useState<boolean>(false)
    const [showSuccess, setShowSuccess] = useState<boolean>(false)
    const [draftRestored, setDraftRestored] = useState<boolean>(false)
    const [duplicateLog, setDuplicateLog] = useState<DuplicateLogInfo | null>(null)

    // Lightbox viewer
    const [viewerImages, setViewerImages] = useState<string[]>([])
    const [viewerIndex, setViewerIndex] = useState<number>(0)
    const [viewerOpen, setViewerOpen] = useState<boolean>(false)

    // Refs
    const inputRefs = useRef<Record<string, HTMLInputElement | null>>({})
    const fileInputRefs = useRef<Record<string, HTMLInputElement | null>>({})
    const storeSelectRef = useRef<HTMLSelectElement | null>(null)
    const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const confirmPulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const hydratedDraftKeyRef = useRef<string | null>(null)
    const allowAutoSaveRef = useRef<boolean>(false)
    const dupReqRef = useRef<number>(0)

    useEffect(() => {
        return () => {
            if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current)
            if (confirmPulseTimerRef.current) clearTimeout(confirmPulseTimerRef.current)
        }
    }, [])

    const flatQuestions: FlatAssistantQuestion[] = useMemo(() => {
        const list: FlatAssistantQuestion[] = []
        for (const sec of sections) {
            const secId = String(sec.id)
            sec.questions.forEach((q, idx) => {
                list.push({
                    qId: String(q.id),
                    secId,
                    secTitle: sec.title,
                    q,
                    qType: isSobrante ? 'number' : String(q.type || 'yes_no'),
                    orderInSec: idx + 1,
                })
            })
        }
        return list
    }, [sections, isSobrante])

    const flatMap = useMemo(() => {
        const map = new Map<string, FlatAssistantQuestion>()
        for (const item of flatQuestions) map.set(item.qId, item)
        return map
    }, [flatQuestions])

    // Hydrate edit baseline cleanly from initialData
    const hydrateFromInitialData = useCallback(() => {
        if (!isEdit || !initialData || sections.length === 0) return
        const nextValues: Record<string, AssistantAnswerValue> = {}
        const nextRaw: Record<string, string> = {}
        const nextChecked: Record<string, string> = {}

        for (const item of flatQuestions) {
            const resolved = resolveAssistantAnswer(initialData.answers, item.q, type)
            if (resolved.value !== null) {
                if (item.qType === 'number') {
                    const parsed = parseSobranteValue(resolved.value)
                    if (parsed !== null) {
                        nextValues[item.qId] = parsed
                        nextRaw[item.qId] = parsed === 'NA' ? '' : String(parsed)
                    }
                } else if (item.qType === 'yes_no') {
                    const norm = normalizeYesNoNA(resolved.value)
                    if (norm !== null) nextValues[item.qId] = norm
                } else {
                    nextValues[item.qId] = resolved.value
                }
                if (resolved.checkedAt) nextChecked[item.qId] = resolved.checkedAt
            }
        }

        const nextComments = resolveAssistantItemComments(initialData.answers)
        const nextPhotos = resolveAssistantItemPhotos(initialData.answers)
        const mappedSet = new Set(Object.values(nextPhotos).flat())
        const topUrls: string[] = [
            ...(Array.isArray(initialData.photo_urls) ? initialData.photo_urls : []),
            ...(Array.isArray(initialData.photos) ? initialData.photos : []),
        ].filter((u): u is string => typeof u === 'string' && u.trim().length > 5)

        // Unmapped top-level legacy photos stay preserved separately so deleting a question's photo works cleanly!
        setUnmappedLegacyPhotos(Array.from(new Set(topUrls.filter(u => !mappedSet.has(u)))))
        setValues(nextValues)
        setRawNumericInputs(nextRaw)
        setCommentsByQ(nextComments)
        setPhotosByQ(nextPhotos)
        setCheckedAtByQ(nextChecked)
        setGeneralComments(typeof initialData.comments === 'string' ? initialData.comments : '')
    }, [isEdit, initialData, sections.length, flatQuestions, type])

    const draftKey = useMemo(() => {
        if (isEdit) return `assistant_checklist_draft_v2_edit_${type}_${initialData.id}`
        if (!storeId) return null
        return `assistant_checklist_draft_v2_${type}_${user?.id || 'anon'}_${storeId}_${checklistDate}_${shift}`
    }, [isEdit, type, initialData?.id, user?.id, storeId, checklistDate, shift])

    // Race-free hydration (NEVER wipes saved drafts on initial mount!)
    useEffect(() => {
        if (sections.length === 0) return
        const activeKey = draftKey || '__pending_store__'
        if (hydratedDraftKeyRef.current === activeKey) return

        if (!isEdit && !draftKey) {
            hydratedDraftKeyRef.current = activeKey
            allowAutoSaveRef.current = false
            return
        }

        hydratedDraftKeyRef.current = activeKey
        allowAutoSaveRef.current = false

        if (isEdit) {
            hydrateFromInitialData()
        } else {
            setDraftRestored(false)
        }

        if (typeof window !== 'undefined' && draftKey) {
            try {
                const raw = localStorage.getItem(draftKey)
                if (raw) {
                    const parsed = JSON.parse(raw) as Partial<StoredDraftV2>
                    const hasAny =
                        (parsed.values && Object.keys(parsed.values).length > 0) ||
                        (parsed.commentsByQ && Object.values(parsed.commentsByQ).some(v => v && v.trim())) ||
                        (parsed.photosByQ && Object.values(parsed.photosByQ).some(a => a && a.length > 0)) ||
                        Boolean(parsed.generalComments && parsed.generalComments.trim())

                    if (hasAny) {
                        const validQIds = new Set(flatQuestions.map(i => i.qId))
                        const restoredVals: Record<string, AssistantAnswerValue> = {}
                        const restoredRaw: Record<string, string> = {}
                        for (const [k, v] of Object.entries(parsed.values || {})) {
                            if (!validQIds.has(String(k))) continue
                            const meta = flatMap.get(String(k))
                            if (!meta) continue
                            if (meta.qType === 'number') {
                                const p = parseSobranteValue(v)
                                if (p !== null) {
                                    restoredVals[k] = p
                                    restoredRaw[k] = p === 'NA' ? '' : String(p)
                                }
                            } else if (meta.qType === 'yes_no') {
                                const yn = normalizeYesNoNA(v)
                                if (yn !== null) restoredVals[k] = yn
                            } else if (typeof v === 'string' && v.trim()) {
                                restoredVals[k] = v
                            }
                        }

                        if (
                            Object.keys(restoredVals).length > 0 ||
                            (parsed.commentsByQ && Object.values(parsed.commentsByQ).some(v => v && v.trim())) ||
                            (parsed.photosByQ && Object.values(parsed.photosByQ).some(a => a && a.length > 0)) ||
                            Boolean(parsed.generalComments && parsed.generalComments.trim())
                        ) {
                            setValues(restoredVals)
                            setRawNumericInputs(restoredRaw)
                            setCommentsByQ(
                                parsed.commentsByQ && typeof parsed.commentsByQ === 'object' ? parsed.commentsByQ : {}
                            )
                            setPhotosByQ(
                                parsed.photosByQ && typeof parsed.photosByQ === 'object' ? parsed.photosByQ : {}
                            )
                            setCheckedAtByQ(
                                parsed.checkedAtByQ && typeof parsed.checkedAtByQ === 'object'
                                    ? parsed.checkedAtByQ
                                    : {}
                            )
                            if (typeof parsed.generalComments === 'string') {
                                setGeneralComments(parsed.generalComments)
                            }
                            setDraftRestored(true)
                        }
                    }
                }
            } catch (err) {
                console.warn(`[AssistantChecklistForm:${type}] Draft restore failed:`, err)
            }
        }

        const enableTimer = setTimeout(() => {
            allowAutoSaveRef.current = true
        }, 120)
        return () => clearTimeout(enableTimer)
    }, [draftKey, isEdit, sections.length, flatQuestions, flatMap, hydrateFromInitialData, type])

    // Debounced auto-save draft (strictly guarded by allowAutoSaveRef)
    useEffect(() => {
        if (!draftKey || !allowAutoSaveRef.current || showSuccess || typeof window === 'undefined') return
        const hasAny =
            Object.keys(values).length > 0 ||
            Object.values(commentsByQ).some(v => v && v.trim()) ||
            Object.values(photosByQ).some(arr => arr && arr.length > 0) ||
            Boolean(generalComments.trim())

        const timer = setTimeout(() => {
            try {
                if (!hasAny) {
                    localStorage.removeItem(draftKey)
                    return
                }
                const payload: StoredDraftV2 = {
                    values,
                    commentsByQ,
                    photosByQ,
                    checkedAtByQ,
                    generalComments,
                    savedAt: new Date().toISOString(),
                }
                localStorage.setItem(draftKey, JSON.stringify(payload))
            } catch {
                // Storage quota — non-fatal
            }
        }, 350)
        return () => clearTimeout(timer)
    }, [draftKey, values, commentsByQ, photosByQ, checkedAtByQ, generalComments, showSuccess])

    const handleClearDraft = () => {
        if (typeof window !== 'undefined' && !window.confirm(t('temperatures.draft_clear_confirm'))) return
        if (draftKey && typeof window !== 'undefined') {
            try {
                localStorage.removeItem(draftKey)
            } catch {
                // non-fatal
            }
        }
        setDraftRestored(false)
        setFormError(null)
        setManualDrawerOpen({})
        if (isEdit) {
            hydrateFromInitialData()
        } else {
            setValues({})
            setRawNumericInputs({})
            setCommentsByQ({})
            setPhotosByQ({})
            setCheckedAtByQ({})
            setGeneralComments('')
        }
    }

    // Duplicate-log check in create mode (limit 1, explicit scalar cols)
    useEffect(() => {
        if (isEdit || !storeId || !checklistDate || !shift || showSuccess) {
            setDuplicateLog(null)
            return
        }
        const storeNum = parseInt(storeId, 10)
        if (!Number.isFinite(storeNum)) {
            setDuplicateLog(null)
            return
        }
        const currentReq = ++dupReqRef.current
        const checkDup = async () => {
            try {
                const supabase = await getSupabaseClient()
                const { data, error } = await supabase
                    .from('assistant_checklists')
                    .select('id, user_name, score, start_time, end_time')
                    .eq('checklist_type', type)
                    .eq('store_id', storeNum)
                    .eq('checklist_date', checklistDate)
                    .eq('shift', shift)
                    .order('id', { ascending: false })
                    .limit(1)
                if (currentReq !== dupReqRef.current) return
                if (error) {
                    console.error(`[AssistantChecklistForm:${type}] Duplicate check error:`, error)
                    setDuplicateLog(null)
                    return
                }
                setDuplicateLog(data && data.length > 0 ? (data[0] as DuplicateLogInfo) : null)
            } catch (err) {
                if (currentReq === dupReqRef.current) {
                    console.error(`[AssistantChecklistForm:${type}] Duplicate check failed:`, err)
                    setDuplicateLog(null)
                }
            }
        }
        checkDup()
    }, [isEdit, type, storeId, checklistDate, shift, showSuccess])

    // Answer mutators
    const setItemAnswer = useCallback(
        (qId: string, val: AssistantAnswerValue | null) => {
            setFormError(null)
            if (val === null) {
                setValues(prev => {
                    if (!(qId in prev)) return prev
                    const next = { ...prev }
                    delete next[qId]
                    return next
                })
                setRawNumericInputs(prev => {
                    const next = { ...prev }
                    delete next[qId]
                    return next
                })
                setCheckedAtByQ(prev => {
                    if (!(qId in prev)) return prev
                    const next = { ...prev }
                    delete next[qId]
                    return next
                })
                return
            }

            const stamp = getLATimeHHMMShort()
            setValues(prev => ({ ...prev, [qId]: val }))
            setCheckedAtByQ(prev => ({ ...prev, [qId]: stamp }))

            const meta = flatMap.get(qId)
            if (meta?.qType === 'number') {
                setRawNumericInputs(prev => ({ ...prev, [qId]: val === 'NA' ? '' : String(val) }))
            }

            const isFinding =
                (meta && isItemFinding(type, meta, val)) || val === 'NO'
            if (isFinding) {
                setManualDrawerOpen(prev => {
                    if (prev[qId] === false) {
                        const next = { ...prev }
                        delete next[qId]
                        return next
                    }
                    return prev
                })
            }
        },
        [flatMap, type]
    )

    const handleYesNoTap = useCallback(
        (qId: string, choice: YesNoNA) => {
            const current = values[qId]
            setItemAnswer(qId, current === choice ? null : choice)
        },
        [values, setItemAnswer]
    )

    const handleSobranteStep = useCallback(
        (item: FlatAssistantQuestion, delta: number) => {
            const current = values[item.qId]
            const base = typeof current === 'number' && Number.isFinite(current) ? current : 0
            const nextVal = Math.max(0, Math.round((base + delta) * 100) / 100)
            setItemAnswer(item.qId, nextVal)
        },
        [values, setItemAnswer]
    )

    const handleSobranteManualChange = useCallback(
        (item: FlatAssistantQuestion, rawStr: string) => {
            setFormError(null)
            const trimmed = rawStr.trim()
            if (trimmed === '') {
                setItemAnswer(item.qId, null)
                return
            }
            if (!VALID_NONNEG_DECIMAL_RE.test(trimmed)) return
            setRawNumericInputs(prev => ({ ...prev, [item.qId]: trimmed }))
            if (trimmed === '.') {
                setValues(prev => {
                    const next = { ...prev }
                    delete next[item.qId]
                    return next
                })
                return
            }
            const num = Number(trimmed)
            if (Number.isFinite(num) && num >= 0) {
                const stamp = getLATimeHHMMShort()
                setValues(prev => ({ ...prev, [item.qId]: num }))
                setCheckedAtByQ(prev => ({ ...prev, [item.qId]: stamp }))
                if (num > SOBRANTE_LIMIT_LBS) {
                    setManualDrawerOpen(prev => {
                        if (prev[item.qId] === false) {
                            const next = { ...prev }
                            delete next[item.qId]
                            return next
                        }
                        return prev
                    })
                }
            }
        },
        [setItemAnswer]
    )

    const handleSobranteBlur = useCallback(
        (item: FlatAssistantQuestion) => {
            const raw = rawNumericInputs[item.qId]
            if (raw === '.') {
                setRawNumericInputs(prev => {
                    const next = { ...prev }
                    delete next[item.qId]
                    return next
                })
            } else if (typeof values[item.qId] === 'number' && Number.isFinite(values[item.qId] as number)) {
                setRawNumericInputs(prev => ({ ...prev, [item.qId]: String(values[item.qId]) }))
            }
        },
        [rawNumericInputs, values]
    )

    const handleNumericKeyDown = useCallback(
        (e: React.KeyboardEvent<HTMLInputElement>, item: FlatAssistantQuestion) => {
            if (e.key !== 'Enter') return
            e.preventDefault()
            const idx = flatQuestions.findIndex(q => q.qId === item.qId)
            if (idx < 0) return
            for (let i = idx + 1; i < flatQuestions.length; i++) {
                const nextEl = inputRefs.current[flatQuestions[i].qId]
                if (nextEl) {
                    nextEl.focus()
                    nextEl.select()
                    nextEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
                    return
                }
            }
            e.currentTarget.blur()
        },
        [flatQuestions]
    )

    // Quick chip append
    const handleAppendChip = useCallback((qId: string, chipText: string) => {
        setCommentsByQ(prev => {
            const existing = (prev[qId] || '').trim()
            if (!existing) return { ...prev, [qId]: chipText }
            if (existing.toLowerCase().includes(chipText.toLowerCase())) return prev
            return { ...prev, [qId]: `${existing} · ${chipText}` }
        })
    }, [])

    // Per-question photo upload
    const handlePhotoUpload = useCallback(
        async (qId: string, fileList: FileList | null) => {
            if (!fileList || fileList.length === 0) return
            const files = Array.from(fileList)
            setUploadingByQ(prev => ({ ...prev, [qId]: true }))
            setPhotoErrorByQ(prev => {
                const next = { ...prev }
                delete next[qId]
                return next
            })
            try {
                const urls = await uploadPhotos(files, 'checklist-photos', type)
                if (urls.length > 0) {
                    setPhotosByQ(prev => ({
                        ...prev,
                        [qId]: [...(prev[qId] || []), ...urls],
                    }))
                }
            } catch (err: any) {
                console.error(`[AssistantChecklistForm:${type}] Photo upload error:`, err)
                setPhotoErrorByQ(prev => ({
                    ...prev,
                    [qId]: err?.message || t('assistant_form.photo_error'),
                }))
            } finally {
                setUploadingByQ(prev => ({ ...prev, [qId]: false }))
            }
        },
        [type, t]
    )

    const handleRemovePhoto = useCallback((qId: string, idx: number) => {
        setPhotosByQ(prev => {
            const current = prev[qId] || []
            const updated = current.filter((_, i) => i !== idx)
            const next = { ...prev }
            if (updated.length > 0) next[qId] = updated
            else delete next[qId]
            return next
        })
    }, [])

    const openPhotoViewer = useCallback((urls: string[], index: number) => {
        setViewerImages(urls)
        setViewerIndex(index)
        setViewerOpen(true)
    }, [])

    // Live score & counts (consistent across DB, list, edit, and modal!)
    const stats = useMemo(
        () => computeAssistantScore(type, sections, values),
        [type, sections, values]
    )
    const progressPct = stats.total > 0 ? Math.round((stats.answered / stats.total) * 100) : 0

    // Findings summary for completion screen
    const findingsSummary = useMemo(() => {
        const out: Array<{ label: string; secTitle: string; displayVal: string }> = []
        for (const item of flatQuestions) {
            const v = values[item.qId]
            if (isItemFinding(type, item, v)) {
                out.push({
                    label: item.q.text,
                    secTitle: item.secTitle,
                    displayVal:
                        typeof v === 'number'
                            ? `${v} ${t('assistant_form.lbs_unit')}`
                            : String(v || 'NO'),
                })
            }
        }
        return out
    }, [flatQuestions, values, type, t])

    // Filter visible sections/items
    const filteredSections = useMemo(() => {
        return sections
            .filter(sec => sectionFilter === 'all' || String(sec.id) === sectionFilter)
            .map(sec => {
                const items = flatQuestions.filter(i => {
                    if (i.secId !== String(sec.id)) return false
                    if (statusFilter === 'pending') return !isItemAnswered(i, values[i.qId], photosByQ[i.qId])
                    if (statusFilter === 'findings') return isItemFinding(type, i, values[i.qId])
                    return true
                })
                return { sec, items }
            })
            .filter(group => group.items.length > 0)
    }, [sections, sectionFilter, statusFilter, flatQuestions, values, photosByQ, type])

    const firstMissingItem = useMemo(
        () => flatQuestions.find(i => !isItemAnswered(i, values[i.qId], photosByQ[i.qId])) || null,
        [flatQuestions, values, photosByQ]
    )

    const focusQuestion = useCallback((target: FlatAssistantQuestion) => {
        setStatusFilter('all')
        setSectionFilter('all')
        setTimeout(() => {
            requestAnimationFrame(() => {
                const el = document.getElementById(`asst-q-${target.qId}`)
                el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
                setPulsedQId(target.qId)
                if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current)
                pulseTimerRef.current = setTimeout(() => setPulsedQId(null), 2400)
                inputRefs.current[target.qId]?.focus({ preventScroll: true })
            })
        }, 60)
    }, [])

    // Submit handler (zero ugly alerts, fixes apertura store.code notification bug!)
    const handleSubmit = async (e?: React.FormEvent) => {
        if (e) e.preventDefault()
        setFormError(null)

        if (!user) {
            setFormError(t('assistant_form.save_error').replace('{msg}', 'Sesión expirada'))
            return
        }

        if (!storeId) {
            setFormError(t('assistant_form.select_store_error'))
            storeSelectRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
            storeSelectRef.current?.focus({ preventScroll: true })
            return
        }

        if (!isEdit && !contextConfirmed) {
            setFormError(t('checklist_ctx.confirm_required'))
            setPulseConfirm(true)
            if (confirmPulseTimerRef.current) clearTimeout(confirmPulseTimerRef.current)
            confirmPulseTimerRef.current = setTimeout(() => setPulseConfirm(false), 2400)
            document.getElementById('checklist-context-banner')?.scrollIntoView({
                behavior: 'smooth',
                block: 'center',
            })
            return
        }

        const missingItems = flatQuestions.filter(i => !isItemAnswered(i, values[i.qId], photosByQ[i.qId]))
        if (missingItems.length > 0) {
            setFormError(t('assistant_form.missing_warning').replace('{count}', String(missingItems.length)))
            focusQuestion(missingItems[0])
            return
        }

        const missingReqPhoto = flatQuestions.find(
            i => i.q.required_photo && (!photosByQ[i.qId] || photosByQ[i.qId].length === 0)
        )
        if (missingReqPhoto) {
            setFormError(t('assistant_form.photo_error'))
            setManualDrawerOpen(prev => ({ ...prev, [missingReqPhoto.qId]: true }))
            focusQuestion(missingReqPhoto)
            return
        }

        const storeNum = parseInt(storeId, 10)
        if (!Number.isFinite(storeNum)) {
            setFormError(t('assistant_form.select_store_error'))
            return
        }

        setSaving(true)
        try {
            const supabase = await getSupabaseClient()
            const endTimeNow = getLATimeHHMMSS()
            const { answers, stats: finalStats, allPhotos } = buildAssistantAnswersPayload({
                type,
                sections,
                valuesByQuestionId: values,
                commentsByQuestionId: commentsByQ,
                photosByQuestionId: photosByQ,
                checkedAtByQuestionId: checkedAtByQ,
                fallbackCheckedAt: endTimeNow.slice(0, 5),
            })

            // Only active question photos + unmapped legacy top-level photos (deleted photos stay deleted!)
            const mergedPhotos = Array.from(new Set([...unmappedLegacyPhotos, ...allPhotos].filter(Boolean)))
            const authorFallback = user.name || user.email || ''

            if (isEdit) {
                const updatePayload = {
                    checklist_type: type,
                    store_id: initialData?.store_id ?? storeNum,
                    user_id: initialData?.user_id ?? user.id,
                    user_name: initialData?.user_name || initialData?.created_by || authorFallback,
                    created_by: initialData?.created_by || initialData?.user_name || authorFallback,
                    checklist_date: checklistDate,
                    shift,
                    answers,
                    score: finalStats.score,
                    comments: generalComments.trim() || null,
                    start_time: initialData?.start_time || startTime,
                    end_time: initialData?.end_time || endTimeNow,
                    photos: mergedPhotos.length > 0 ? mergedPhotos : null,
                    photo_urls: mergedPhotos.length > 0 ? mergedPhotos : null,
                }

                const { error } = await supabase
                    .from('assistant_checklists')
                    .update(updatePayload)
                    .eq('id', initialData.id)
                if (error) throw error
                setSavedEndTime(updatePayload.end_time)
            } else {
                const insertPayload = {
                    checklist_type: type,
                    store_id: storeNum,
                    user_id: user.id,
                    user_name: authorFallback,
                    created_by: authorFallback,
                    checklist_date: checklistDate,
                    shift,
                    answers,
                    score: finalStats.score,
                    comments: generalComments.trim() || null,
                    start_time: startTime,
                    end_time: endTimeNow,
                    photos: mergedPhotos.length > 0 ? mergedPhotos : null,
                    photo_urls: mergedPhotos.length > 0 ? mergedPhotos : null,
                }

                const { error } = await supabase.from('assistant_checklists').insert([insertPayload])
                if (error) throw error
                setSavedEndTime(endTimeNow)

                // Fix Apertura manager notification: match store.code (string), NOT numeric store_id!
                if (type === 'apertura') {
                    try {
                        const storeObj = stores.find(s => String(s.id) === String(storeNum))
                        const cleanStoreName = storeObj
                            ? formatStoreDisplayName(storeObj.name)
                            : getInternalStoreNameById(storeNum) || 'Tacos Gavilan'
                        const storeCode = String(storeObj?.code || '').trim()

                        let managers: Array<{ id: number | string; store_scope?: string[] | null }> = []
                        if (storeCode) {
                            const { data: mgrData, error: mgrErr } = await supabase
                                .from('users')
                                .select('id, store_scope')
                                .eq('role', 'manager')
                                .contains('store_scope', [storeCode])
                            if (mgrErr) {
                                console.error('[AssistantChecklistForm:apertura] Manager lookup failed:', mgrErr)
                            } else {
                                managers = (mgrData as any[]) || []
                            }
                        } else if (storeObj) {
                            const { data: mgrData, error: mgrErr } = await supabase
                                .from('users')
                                .select('id, store_scope')
                                .eq('role', 'manager')
                            if (mgrErr) {
                                console.error('[AssistantChecklistForm:apertura] Manager fallback failed:', mgrErr)
                            } else {
                                managers = ((mgrData as any[]) || []).filter(m =>
                                    doesStoreMatchScope(storeObj, m.store_scope)
                                )
                            }
                        }

                        if (managers.length > 0) {
                            const notifs = managers.map(m => ({
                                user_id: m.id,
                                title: `Apertura Realizada: ${cleanStoreName}`,
                                message: `${authorFallback} completó la apertura con ${finalStats.score}%`,
                                type: finalStats.score < 87 ? 'alert' : 'info',
                                link: '/checklists',
                            }))
                            const { error: notifErr } = await supabase.from('notifications').insert(notifs)
                            if (notifErr) {
                                console.error('[AssistantChecklistForm:apertura] Notification insert failed:', notifErr)
                            }
                        }
                    } catch (notifCatch) {
                        console.error('[AssistantChecklistForm:apertura] Notification exception:', notifCatch)
                    }
                }
            }

            if (draftKey && typeof window !== 'undefined') {
                try {
                    localStorage.removeItem(draftKey)
                } catch {
                    // non-fatal
                }
            }
            setDraftRestored(false)
            setShowSuccess(true)
            if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' })
        } catch (err: any) {
            console.error(`[AssistantChecklistForm:${type}] Save failed:`, err)
            setFormError(
                t('assistant_form.save_error').replace('{msg}', err?.message || 'Error inesperado')
            )
        } finally {
            setSaving(false)
        }
    }

    const selectedStoreObj = useMemo(
        () => stores.find(s => String(s.id) === String(storeId)),
        [stores, storeId]
    )
    const selectedStoreLabel = selectedStoreObj
        ? formatStoreDisplayName(selectedStoreObj.name)
        : getInternalStoreNameById(storeId) || ''

    // Loading state (official SurpriseLoader)
    if (!user) return null
    if (templateLoading && sections.length === 0) {
        return <SurpriseLoader fullScreen message={t('assistant_form.loading')} />
    }

    // Error state
    if (templateError && sections.length === 0) {
        return (
            <div className="max-w-xl mx-auto px-4 py-12">
                <div className="relative overflow-hidden rounded-2xl border border-[#E7E2D8] dark:border-stone-800 bg-white dark:bg-stone-900 p-8 text-center shadow-xs space-y-4">
                    <div
                        aria-hidden="true"
                        className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-[#B91C1C] via-[#C98A1A] to-[#B91C1C]"
                    />
                    <AlertTriangle size={36} className="mx-auto text-[#B91C1C] dark:text-red-400" />
                    <h2 className="text-lg font-bold text-[#1C1917] dark:text-stone-100">
                        {t('assistant_form.load_error')}
                    </h2>
                    <p className="text-sm text-stone-500 dark:text-stone-400">{templateError}</p>
                    <div className="flex items-center justify-center gap-3 pt-2">
                        <button
                            type="button"
                            onClick={() => (onBack ? onBack() : router.back())}
                            className="min-h-[42px] px-4 py-2 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-sm font-bold text-stone-700 dark:text-stone-200 hover:bg-stone-50 cursor-pointer"
                        >
                            {t('assistant_form.back')}
                        </button>
                        <button
                            type="button"
                            onClick={() => refresh()}
                            className="min-h-[42px] px-4 py-2 rounded-xl bg-[#B91C1C] hover:bg-[#991B1B] text-white text-sm font-bold flex items-center gap-1.5 cursor-pointer"
                        >
                            <RotateCcw size={15} />
                            <span>{t('assistant_form.retry')}</span>
                        </button>
                    </div>
                </div>
            </div>
        )
    }

    // Heritage 1992 Completion Screen
    if (showSuccess) {
        return (
            <div className="max-w-lg mx-auto px-3 sm:px-4 py-8 sm:py-12">
                <div className="relative overflow-hidden rounded-3xl border border-[#E7E2D8] dark:border-stone-800 bg-white dark:bg-stone-900 shadow-sm">
                    <div
                        aria-hidden="true"
                        className="h-1.5 w-full bg-gradient-to-r from-[#B91C1C] via-[#C98A1A] to-[#B91C1C]"
                    />
                    <div className="p-6 sm:p-8 text-center space-y-5">
                        <div className="w-16 h-16 mx-auto rounded-2xl bg-white border-2 border-[#B91C1C] p-1.5 shadow-xs flex items-center justify-center">
                            <img src="/logo.png" alt="Tacos Gavilan" className="w-full h-full object-contain" />
                        </div>

                        <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs font-bold">
                            <CheckCircle2 size={14} />
                            <span>{template?.title || t(`checklists.descriptions.${type}_title`)}</span>
                        </div>

                        <div>
                            <h1 className="text-2xl sm:text-3xl font-black tracking-tight text-[#1C1917] dark:text-stone-100">
                                {isEdit ? t('assistant_form.success_edit_title') : t('assistant_form.success_title')}
                            </h1>
                            <p className="text-sm text-stone-500 dark:text-stone-400 mt-1.5">
                                {t('assistant_form.success_subtitle')}
                            </p>
                        </div>

                        <div className="rounded-2xl bg-[#FAF8F4] dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-800 p-3.5 text-xs text-stone-600 dark:text-stone-300 space-y-1">
                            <div className="font-bold text-[#1C1917] dark:text-stone-100 text-sm">
                                {selectedStoreLabel} · {checklistDate} · {shift}
                            </div>
                            <div className="inline-flex items-center gap-1.5 text-stone-500 dark:text-stone-400">
                                <Clock size={12} />
                                <span>
                                    {t('assistant_form.success_time_label')}: {formatTempTime12h(savedEndTime || liveClock)}
                                </span>
                            </div>
                        </div>

                        <div className="grid grid-cols-4 gap-2">
                            <div className="rounded-xl bg-white dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-800 py-2.5 px-1">
                                <div className="text-lg font-black tabular-nums text-[#1C1917] dark:text-stone-100">
                                    {stats.score}%
                                </div>
                                <div className="text-[10px] font-bold uppercase text-stone-500 dark:text-stone-400">
                                    {t('assistant_form.score')}
                                </div>
                            </div>
                            <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 py-2.5 px-1">
                                <div className="text-lg font-black tabular-nums text-emerald-700 dark:text-emerald-300">
                                    {stats.ok}
                                </div>
                                <div className="text-[10px] font-bold uppercase text-emerald-700/80 dark:text-emerald-400">
                                    {t('assistant_form.ok_label')}
                                </div>
                            </div>
                            <div className={`rounded-xl border py-2.5 px-1 ${
                                stats.findings > 0
                                    ? 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-800'
                                    : 'bg-stone-50 dark:bg-stone-950 border-stone-200 dark:border-stone-800'
                            }`}>
                                <div className={`text-lg font-black tabular-nums ${
                                    stats.findings > 0 ? 'text-red-700 dark:text-red-300' : 'text-stone-400 dark:text-stone-500'
                                }`}>
                                    {stats.findings}
                                </div>
                                <div className="text-[10px] font-bold uppercase text-stone-500 dark:text-stone-400">
                                    {t('assistant_form.findings_label')}
                                </div>
                            </div>
                            <div className="rounded-xl bg-stone-50 dark:bg-stone-950 border border-stone-200 dark:border-stone-800 py-2.5 px-1">
                                <div className="text-lg font-black tabular-nums text-stone-700 dark:text-stone-300">
                                    {stats.na}
                                </div>
                                <div className="text-[10px] font-bold uppercase text-stone-500 dark:text-stone-400">
                                    {t('assistant_form.na_label')}
                                </div>
                            </div>
                        </div>

                        {findingsSummary.length > 0 && (
                            <div className="text-left rounded-2xl bg-red-50/70 dark:bg-red-950/30 border border-red-200 dark:border-red-800 p-3.5 space-y-2">
                                <div className="flex items-center gap-1.5 text-xs font-bold text-red-700 dark:text-red-300">
                                    <AlertTriangle size={14} className="shrink-0" />
                                    <span>
                                        {t('assistant_form.success_findings_note').replace(
                                            '{count}',
                                            String(findingsSummary.length)
                                        )}
                                    </span>
                                </div>
                                <ul className="space-y-1 text-xs text-red-800 dark:text-red-200 max-h-40 overflow-y-auto">
                                    {findingsSummary.map((f, idx) => (
                                        <li key={idx} className="flex items-center justify-between gap-2">
                                            <span className="truncate">{f.label}</span>
                                            <span className="font-black tabular-nums shrink-0">{f.displayVal}</span>
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}

                        <div className="grid grid-cols-2 gap-2.5 pt-1">
                            <button
                                type="button"
                                onClick={() => router.push('/checklists')}
                                className="min-h-[44px] px-3 py-2 rounded-xl bg-[#B91C1C] hover:bg-[#991B1B] text-white text-xs sm:text-sm font-bold flex items-center justify-center gap-1.5 shadow-xs transition-colors cursor-pointer"
                            >
                                <ListChecks size={15} />
                                <span>{t('assistant_form.success_list_btn')}</span>
                            </button>
                            <button
                                type="button"
                                onClick={() => router.push('/dashboard')}
                                className="min-h-[44px] px-3 py-2 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-stone-700 dark:text-stone-200 hover:bg-stone-50 dark:hover:bg-stone-800 text-xs sm:text-sm font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                            >
                                <Home size={15} />
                                <span>{t('assistant_form.success_home_btn')}</span>
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        )
    }

    const findingChips = isSobrante
        ? [
              t('assistant_form.chip_sobrante_1'),
              t('assistant_form.chip_sobrante_2'),
              t('assistant_form.chip_sobrante_3'),
          ]
        : [
              t('assistant_form.chip_finding_1'),
              t('assistant_form.chip_finding_2'),
              t('assistant_form.chip_finding_3'),
          ]
    const naChips = [t('assistant_form.chip_na_1'), t('assistant_form.chip_na_2')]

    return (
        <div className="max-w-4xl mx-auto pb-48 lg:pb-28 space-y-4">
            {/* HERITAGE 1992 HEADER */}
            <header className="relative overflow-hidden rounded-2xl border border-[#E7E2D8] dark:border-stone-800 bg-white dark:bg-stone-900 shadow-xs">
                <div
                    aria-hidden="true"
                    className="h-1 w-full bg-gradient-to-r from-[#B91C1C] via-[#C98A1A] to-[#B91C1C]"
                />
                <div className="px-3.5 py-3 sm:px-5 sm:py-4 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                        <button
                            type="button"
                            onClick={() => (onBack ? onBack() : router.back())}
                            aria-label={t('assistant_form.back')}
                            className="w-9 h-9 rounded-xl border border-[#E7E2D8] dark:border-stone-700 bg-[#FAF8F4] dark:bg-stone-950 hover:bg-stone-100 dark:hover:bg-stone-800 flex items-center justify-center text-stone-700 dark:text-stone-200 shrink-0 transition-colors cursor-pointer"
                        >
                            <ChevronLeft size={19} />
                        </button>
                        <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-2xl bg-white border-2 border-[#B91C1C] p-1 shadow-xs shrink-0 flex items-center justify-center">
                            <img src="/logo.png" alt="Tacos Gavilan" className="w-full h-full object-contain" />
                        </div>
                        <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-[10px] font-black uppercase tracking-[0.16em] text-[#B91C1C] dark:text-red-400">
                                    Tacos Gavilan
                                </span>
                                {isEdit && (
                                    <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                                        {t('assistant_form.edit_badge')}
                                    </span>
                                )}
                                {isCached && (
                                    <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-stone-100 dark:bg-stone-800 text-stone-600 dark:text-stone-300 border border-stone-200 dark:border-stone-700">
                                        {t('assistant_form.offline_badge')}
                                    </span>
                                )}
                            </div>
                            <h1 className="text-lg sm:text-xl font-bold tracking-tight text-[#1C1917] dark:text-stone-100 truncate">
                                {template?.title || t(`checklists.descriptions.${type}_title`)}
                            </h1>
                            <p className="text-[11px] sm:text-xs text-stone-500 dark:text-stone-400 truncate">
                                {isSobrante
                                    ? `${t('assistant_form.sobrante_rule_hint')} · ${stats.total}`
                                    : t(`checklists.descriptions.${type}`)}
                            </p>
                        </div>
                    </div>

                    <div className="hidden sm:flex w-10 h-10 rounded-xl bg-[#FAF8F4] dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-800 items-center justify-center shrink-0">
                        {getTypeIcon(type, 20)}
                    </div>
                </div>
            </header>

            {/* SHARED AUTO-DETECT & 1-TAP CONFIRM BANNER */}
            <ChecklistContextBanner
                user={user}
                stores={stores}
                storeId={storeId}
                onStoreChange={setStoreId}
                checklistDate={checklistDate}
                onDateChange={setChecklistDate}
                shift={shift}
                onShiftChange={setShift}
                liveTime12h={formatTempTime12h(liveClock)}
                confirmed={contextConfirmed}
                onConfirmChange={(next) => {
                    setContextConfirmed(next)
                    if (next) {
                        setPulseConfirm(false)
                        setFormError(prev => (prev === t('checklist_ctx.confirm_required') ? null : prev))
                    }
                }}
                mode={isEdit ? 'edit' : 'create'}
                pulseConfirm={pulseConfirm}
                storeDisabled={isEdit}
                storesLoading={storesLoading}
                storeSelectRef={storeSelectRef}
                authorOverride={isEdit ? (initialData?.user_name || initialData?.created_by || undefined) : undefined}
            />

            {/* DUPLICATE WARNING BANNER (Create Mode) */}
            {!isEdit && duplicateLog && (
                <div className="rounded-2xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/35 px-4 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
                    <div className="flex items-start gap-2.5 min-w-0">
                        <AlertTriangle size={18} className="text-amber-700 dark:text-amber-400 shrink-0 mt-0.5" />
                        <div className="min-w-0">
                            <div className="text-xs sm:text-sm font-bold text-amber-900 dark:text-amber-200">
                                {t('assistant_form.duplicate_title').replace('{shift}', shift)}
                            </div>
                            <div className="text-xs text-amber-800 dark:text-amber-300/90 mt-0.5">
                                {t('assistant_form.duplicate_desc')
                                    .replace('{user}', duplicateLog.user_name || '—')
                                    .replace('{time}', formatTempTime12h(duplicateLog.end_time || duplicateLog.start_time))
                                    .replace('{score}', String(duplicateLog.score ?? '—'))}
                            </div>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={() => router.push(`/checklists?id=${duplicateLog.id}`)}
                        className="shrink-0 min-h-[38px] px-3 py-1.5 rounded-xl bg-white dark:bg-stone-900 border border-amber-400 dark:border-amber-600 text-amber-900 dark:text-amber-200 text-xs font-bold inline-flex items-center justify-center gap-1.5 hover:bg-amber-100/60 dark:hover:bg-stone-800 cursor-pointer"
                    >
                        <span>{t('assistant_form.duplicate_view')}</span>
                        <ExternalLink size={13} />
                    </button>
                </div>
            )}

            {/* DRAFT RESTORED BANNER */}
            {draftRestored && (
                <div className="rounded-2xl border border-[#C98A1A]/40 bg-[#FAF8F4] dark:bg-stone-900 px-4 py-2.5 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 text-xs font-bold text-[#1C1917] dark:text-stone-200">
                        <Save size={14} className="text-[#C98A1A] shrink-0" />
                        <span>{t('assistant_form.draft_restored')}</span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                        <button
                            type="button"
                            onClick={handleClearDraft}
                            className="px-2.5 py-1 rounded-lg bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-[11px] font-bold text-stone-700 dark:text-stone-300 hover:bg-red-50 hover:text-red-700 hover:border-red-300 transition-colors cursor-pointer"
                        >
                            {t('assistant_form.draft_clear')}
                        </button>
                        <button
                            type="button"
                            onClick={() => setDraftRestored(false)}
                            aria-label="Cerrar aviso"
                            className="p-1 text-stone-400 hover:text-stone-700 dark:hover:text-stone-200 cursor-pointer"
                        >
                            <X size={15} />
                        </button>
                    </div>
                </div>
            )}

            {/* INLINE FORM ERROR BANNER */}
            {formError && (
                <div
                    role="alert"
                    className="rounded-2xl border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 px-4 py-3 flex items-center justify-between gap-3"
                >
                    <div className="flex items-center gap-2 text-xs sm:text-sm font-bold text-red-800 dark:text-red-200">
                        <AlertTriangle size={16} className="shrink-0" />
                        <span>{formError}</span>
                    </div>
                    <button
                        type="button"
                        onClick={() => setFormError(null)}
                        aria-label="Cerrar error"
                        className="p-1 text-red-500 hover:text-red-800 dark:hover:text-red-200 cursor-pointer"
                    >
                        <X size={15} />
                    </button>
                </div>
            )}

            {/* STICKY COMPACT PROGRESS STRIP + FILTER PILLS */}
            <div className="sticky top-14 z-30 bg-[#FAF8F4]/95 dark:bg-[#141210]/95 backdrop-blur-md -mx-1 px-1 py-2 space-y-2 border-b border-[#E7E2D8]/80 dark:border-stone-800/80">
                <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 px-3 py-2.5 shadow-xs space-y-2">
                    <div className="flex items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-2 min-w-0">
                            <span className="font-black text-[#1C1917] dark:text-stone-100 tabular-nums">
                                {stats.answered}/{stats.total}
                            </span>
                            <span className="text-[11px] font-bold uppercase tracking-wide text-stone-500 dark:text-stone-400 truncate">
                                {t('assistant_form.captured')}
                            </span>
                            <span className={`px-2 py-0.5 rounded-full text-[11px] font-black tabular-nums ${
                                stats.findings > 0
                                    ? 'bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300'
                                    : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'
                            }`}>
                                {stats.score}%
                            </span>
                        </div>
                        <div className="flex items-center gap-1 text-[11px] font-bold text-stone-500 dark:text-stone-400 tabular-nums shrink-0">
                            <Clock size={12} className="text-[#C98A1A]" />
                            <span>{formatTempTime12h(liveClock)}</span>
                        </div>
                    </div>

                    <div className="h-2 w-full rounded-full bg-stone-100 dark:bg-stone-800 overflow-hidden">
                        <div
                            className={`h-full rounded-full transition-all duration-300 ${
                                stats.pending === 0 && stats.findings === 0
                                    ? 'bg-emerald-600'
                                    : stats.findings > 0
                                      ? 'bg-[#B91C1C]'
                                      : 'bg-[#C98A1A]'
                            }`}
                            style={{ width: `${progressPct}%` }}
                        />
                    </div>

                    <div className="flex items-center gap-3 text-[11px] font-bold tabular-nums">
                        <span className="text-emerald-700 dark:text-emerald-400">
                            {t('assistant_form.ok_label')}: {stats.ok}
                        </span>
                        <span className={stats.findings > 0 ? 'text-red-600 dark:text-red-400' : 'text-stone-400 dark:text-stone-500'}>
                            {t('assistant_form.findings_label')}: {stats.findings}
                        </span>
                        <span className="text-stone-600 dark:text-stone-300">
                            {t('assistant_form.na_label')}: {stats.na}
                        </span>
                        <span className={stats.pending > 0 ? 'text-[#C98A1A] dark:text-amber-400' : 'text-stone-400 dark:text-stone-500'}>
                            {t('assistant_form.pending_label')}: {stats.pending}
                        </span>
                    </div>
                </div>

                {/* Status + Optional Section Pills */}
                <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar">
                    {(
                        [
                            { id: 'all', label: t('assistant_form.filter_all'), count: stats.total },
                            { id: 'pending', label: t('assistant_form.filter_pending'), count: stats.pending },
                            {
                                id: 'findings',
                                label: t('assistant_form.filter_findings'),
                                count: stats.findings,
                                isAlert: stats.findings > 0,
                            },
                        ] as Array<{ id: StatusFilter; label: string; count: number; isAlert?: boolean }>
                    ).map(btn => {
                        const isActive = statusFilter === btn.id
                        return (
                            <button
                                key={btn.id}
                                type="button"
                                onClick={() => setStatusFilter(btn.id)}
                                className={`shrink-0 min-h-[34px] px-3 py-1 rounded-full text-xs font-bold border transition-all inline-flex items-center gap-1.5 cursor-pointer ${
                                    isActive
                                        ? 'bg-[#B91C1C] border-[#B91C1C] text-white shadow-xs'
                                        : btn.isAlert
                                          ? 'bg-red-50 dark:bg-red-950/40 border-red-300 dark:border-red-700 text-red-700 dark:text-red-300'
                                          : 'bg-white dark:bg-stone-900 border-[#E7E2D8] dark:border-stone-700 text-stone-700 dark:text-stone-300 hover:bg-stone-50 dark:hover:bg-stone-800'
                                }`}
                            >
                                <span>{btn.label}</span>
                                <span className={`px-1.5 py-0.2 rounded-full text-[10px] tabular-nums ${
                                    isActive ? 'bg-white/20 text-white' : 'bg-stone-100 dark:bg-stone-800 text-stone-600 dark:text-stone-300'
                                }`}>
                                    {btn.count}
                                </span>
                            </button>
                        )
                    })}

                    {sections.length > 1 && (
                        <>
                            <span className="h-5 w-px bg-[#E7E2D8] dark:bg-stone-700 shrink-0 mx-0.5" />
                            {sections.map(sec => {
                                const sid = String(sec.id)
                                const active = sectionFilter === sid
                                return (
                                    <button
                                        key={sid}
                                        type="button"
                                        onClick={() => setSectionFilter(active ? 'all' : sid)}
                                        className={`shrink-0 min-h-[34px] px-3 py-1 rounded-full text-xs font-bold border transition-all whitespace-nowrap cursor-pointer ${
                                            active
                                                ? 'bg-[#1C1917] dark:bg-stone-100 border-[#1C1917] dark:border-stone-100 text-white dark:text-stone-900'
                                                : 'bg-white dark:bg-stone-900 border-[#E7E2D8] dark:border-stone-700 text-stone-600 dark:text-stone-300 hover:bg-stone-50 dark:hover:bg-stone-800'
                                        }`}
                                    >
                                        {sec.title}
                                    </button>
                                )
                            })}
                        </>
                    )}
                </div>
            </div>

            {/* SECTIONS & ITEMS */}
            <form onSubmit={handleSubmit} className="space-y-4">
                {filteredSections.length === 0 ? (
                    <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 p-8 text-center space-y-3">
                        <CheckCircle2 size={32} className="mx-auto text-emerald-500" />
                        <p className="text-sm font-bold text-[#1C1917] dark:text-stone-100">
                            {t('assistant_form.empty_filter')}
                        </p>
                        <button
                            type="button"
                            onClick={() => {
                                setStatusFilter('all')
                                setSectionFilter('all')
                            }}
                            className="min-h-[38px] px-4 py-1.5 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-xs font-bold text-[#1C1917] dark:text-stone-100 hover:bg-stone-50 cursor-pointer"
                        >
                            {t('assistant_form.show_all')}
                        </button>
                    </div>
                ) : (
                    filteredSections.map(({ sec, items }) => {
                        const secId = String(sec.id)
                        const secAllItems = flatQuestions.filter(i => i.secId === secId)
                        const secDone = secAllItems.filter(i =>
                            isItemAnswered(i, values[i.qId], photosByQ[i.qId])
                        ).length
                        const secFindings = secAllItems.filter(i =>
                            isItemFinding(type, i, values[i.qId])
                        ).length

                        return (
                            <section
                                key={secId}
                                className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 overflow-hidden shadow-2xs"
                            >
                                {/* Section Header */}
                                <div className="px-3.5 py-2.5 sm:px-4 bg-[#FAF8F4] dark:bg-stone-950 border-b border-[#E7E2D8] dark:border-stone-800 flex items-center justify-between gap-2">
                                    <h2 className="text-xs sm:text-sm font-black uppercase tracking-wide text-[#1C1917] dark:text-stone-100 truncate">
                                        {sec.title}
                                    </h2>
                                    <span className={`shrink-0 px-2.5 py-0.5 rounded-full text-[11px] font-black tabular-nums border ${
                                        secFindings > 0
                                            ? 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-800'
                                            : secDone === secAllItems.length && secAllItems.length > 0
                                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800'
                                              : 'bg-white text-stone-600 border-[#E7E2D8] dark:bg-stone-900 dark:text-stone-300 dark:border-stone-700'
                                    }`}>
                                        {secDone}/{secAllItems.length}
                                    </span>
                                </div>

                                <div className="divide-y divide-stone-100 dark:divide-stone-800/80">
                                    {items.map(item => {
                                        const qId = item.qId
                                        const val = values[qId]
                                        const qNote = commentsByQ[qId] || ''
                                        const qPhotos = photosByQ[qId] || []
                                        const qStamp = checkedAtByQ[qId]
                                        const isUploading = Boolean(uploadingByQ[qId])
                                        const qPhotoErr = photoErrorByQ[qId]
                                        const finding = isItemFinding(type, item, val)
                                        const isNA = val === 'NA'
                                        const isPulsed = pulsedQId === qId
                                        const autoExpand =
                                            finding ||
                                            Boolean(item.q.required_photo) ||
                                            qNote.trim().length > 0 ||
                                            qPhotos.length > 0
                                        const drawerOpen =
                                            manualDrawerOpen[qId] !== undefined ? manualDrawerOpen[qId] : autoExpand

                                        const displayNum =
                                            item.qType === 'number' && !isNA
                                                ? rawNumericInputs[qId] !== undefined
                                                    ? rawNumericInputs[qId]
                                                    : typeof val === 'number' && Number.isFinite(val)
                                                      ? String(val)
                                                      : ''
                                                : ''

                                        const chips = finding ? findingChips : isNA ? naChips : findingChips

                                        return (
                                            <div
                                                key={qId}
                                                id={`asst-q-${qId}`}
                                                className={`p-3 sm:p-3.5 space-y-2.5 transition-colors scroll-mt-44 ${
                                                    isPulsed
                                                        ? 'ring-2 ring-inset ring-[#B91C1C] bg-red-50/60 dark:bg-red-950/30 animate-pulse'
                                                        : finding
                                                          ? 'bg-red-50/40 dark:bg-red-950/15'
                                                          : val === 'SI' ||
                                                              (item.qType === 'number' &&
                                                                  typeof val === 'number' &&
                                                                  val <= SOBRANTE_LIMIT_LBS)
                                                            ? 'bg-emerald-50/25 dark:bg-emerald-950/10'
                                                            : isNA
                                                              ? 'bg-stone-50/80 dark:bg-stone-950/40'
                                                              : 'bg-white dark:bg-stone-900'
                                                }`}
                                            >
                                                {/* Row Header */}
                                                <div className="flex items-start justify-between gap-2">
                                                    <div className="min-w-0 flex-1">
                                                        <div className="text-sm font-bold text-[#1C1917] dark:text-stone-100 leading-snug">
                                                            {item.q.text}
                                                        </div>
                                                        <div className="flex flex-wrap items-center gap-2 mt-0.5">
                                                            {isSobrante && (
                                                                <span className="text-[10px] font-bold text-stone-500 dark:text-stone-400">
                                                                    {t('assistant_form.sobrante_rule_hint')}
                                                                </span>
                                                            )}
                                                            {qStamp && (
                                                                <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold text-stone-500 dark:text-stone-400 tabular-nums">
                                                                    <Clock size={10} />
                                                                    {formatTempTime12h(qStamp)}
                                                                </span>
                                                            )}
                                                        </div>
                                                    </div>

                                                    {finding && isSobrante && (
                                                        <span className="shrink-0 px-2 py-0.5 rounded-full bg-red-100 dark:bg-red-950/60 border border-red-300 dark:border-red-800 text-red-800 dark:text-red-300 text-[10px] font-black uppercase tracking-wide">
                                                            {t('assistant_form.over_limit_badge')}
                                                        </span>
                                                    )}
                                                </div>

                                                {/* CONTROLS */}
                                                {item.qType === 'number' ? (
                                                    <div className="flex flex-col md:flex-row md:items-center gap-2">
                                                        {/* 5 Quick-Tap Presets: 0, 0.5, 1, 1.5, 2 */}
                                                        <div className="grid grid-cols-5 gap-1.5 md:w-[270px] shrink-0">
                                                            {SOBRANTE_PRESETS.map(preset => {
                                                                const active =
                                                                    typeof val === 'number' && val === preset
                                                                return (
                                                                    <button
                                                                        key={preset}
                                                                        type="button"
                                                                        onClick={() => setItemAnswer(qId, preset)}
                                                                        className={`min-h-[40px] rounded-xl border text-xs font-black tabular-nums transition-all active:scale-95 cursor-pointer ${
                                                                            active
                                                                                ? 'bg-emerald-600 border-emerald-600 text-white shadow-xs'
                                                                                : 'bg-white dark:bg-stone-950 border-stone-300 dark:border-stone-700 text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800'
                                                                        }`}
                                                                    >
                                                                        {preset}
                                                                    </button>
                                                                )
                                                            })}
                                                        </div>

                                                        {/* Tactile -0.5 / decimal input / +0.5 + N/A */}
                                                        <div className="flex items-center gap-1.5 flex-1">
                                                            <button
                                                                type="button"
                                                                onClick={() => handleSobranteStep(item, -0.5)}
                                                                aria-label={t('assistant_form.minus_aria')}
                                                                className="min-w-[44px] min-h-[44px] rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 text-stone-800 dark:text-stone-100 flex items-center justify-center active:scale-95 transition-all cursor-pointer"
                                                            >
                                                                <Minus size={18} />
                                                            </button>

                                                            <div className="relative flex-1 min-w-[82px]">
                                                                <input
                                                                    ref={el => {
                                                                        inputRefs.current[qId] = el
                                                                    }}
                                                                    type="text"
                                                                    inputMode="decimal"
                                                                    enterKeyHint="next"
                                                                    value={displayNum}
                                                                    onChange={e =>
                                                                        handleSobranteManualChange(item, e.target.value)
                                                                    }
                                                                    onBlur={() => handleSobranteBlur(item)}
                                                                    onKeyDown={e => handleNumericKeyDown(e, item)}
                                                                    placeholder={isNA ? t('assistant_form.na_short') : '0'}
                                                                    aria-label={item.q.text}
                                                                    className={`w-full min-h-[44px] pl-3 pr-9 rounded-xl border text-center text-lg font-black tabular-nums outline-none transition-all ${
                                                                        finding
                                                                            ? 'bg-white dark:bg-stone-950 border-red-400 dark:border-red-700 text-red-700 dark:text-red-300 focus:ring-2 focus:ring-red-200'
                                                                            : typeof val === 'number'
                                                                              ? 'bg-white dark:bg-stone-950 border-emerald-400 dark:border-emerald-700 text-emerald-800 dark:text-emerald-300 focus:ring-2 focus:ring-emerald-200'
                                                                              : isNA
                                                                                ? 'bg-stone-100 dark:bg-stone-800 border-stone-300 dark:border-stone-700 text-stone-500 italic'
                                                                                : 'bg-white dark:bg-stone-950 border-stone-300 dark:border-stone-700 text-[#1C1917] dark:text-stone-100 focus:border-[#B91C1C] focus:ring-2 focus:ring-[#B91C1C]/15'
                                                                    }`}
                                                                />
                                                                {!isNA && (
                                                                    <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[10px] font-bold text-stone-400 dark:text-stone-500">
                                                                        {t('assistant_form.lbs_unit')}
                                                                    </span>
                                                                )}
                                                            </div>

                                                            <button
                                                                type="button"
                                                                onClick={() => handleSobranteStep(item, 0.5)}
                                                                aria-label={t('assistant_form.plus_aria')}
                                                                className="min-w-[44px] min-h-[44px] rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 text-stone-800 dark:text-stone-100 flex items-center justify-center active:scale-95 transition-all cursor-pointer"
                                                            >
                                                                <Plus size={18} />
                                                            </button>

                                                            <button
                                                                type="button"
                                                                onClick={() => setItemAnswer(qId, isNA ? null : 'NA')}
                                                                title={t('assistant_form.na_hint_sobrante')}
                                                                aria-pressed={isNA}
                                                                className={`min-w-[56px] min-h-[44px] px-2.5 rounded-xl border text-xs font-black uppercase tracking-wide transition-all active:scale-95 cursor-pointer shrink-0 ${
                                                                    isNA
                                                                        ? 'bg-stone-700 dark:bg-stone-200 border-stone-700 dark:border-stone-200 text-white dark:text-stone-900 shadow-xs'
                                                                        : 'bg-white dark:bg-stone-950 border-stone-300 dark:border-stone-700 text-stone-600 dark:text-stone-300 hover:bg-stone-100 dark:hover:bg-stone-800'
                                                                }`}
                                                            >
                                                                {t('assistant_form.na_short')}
                                                            </button>
                                                        </div>
                                                    </div>
                                                ) : item.qType === 'text' ? (
                                                    <textarea
                                                        rows={2}
                                                        value={typeof val === 'string' ? val : ''}
                                                        onChange={e => setItemAnswer(qId, e.target.value)}
                                                        placeholder={t('assistant_form.note_placeholder')}
                                                        className="w-full px-3 py-2 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-sm text-[#1C1917] dark:text-stone-100 outline-none focus:border-[#B91C1C] focus:ring-2 focus:ring-[#B91C1C]/15 resize-none"
                                                    />
                                                ) : (
                                                    <div className="grid grid-cols-3 gap-2">
                                                        {(
                                                            [
                                                                {
                                                                    code: 'SI' as YesNoNA,
                                                                    label: t('assistant_form.yes_label'),
                                                                    activeCls:
                                                                        'bg-emerald-600 border-emerald-600 text-white shadow-xs',
                                                                },
                                                                {
                                                                    code: 'NO' as YesNoNA,
                                                                    label: t('assistant_form.no_label'),
                                                                    activeCls:
                                                                        'bg-[#B91C1C] border-[#B91C1C] text-white shadow-xs',
                                                                },
                                                                {
                                                                    code: 'NA' as YesNoNA,
                                                                    label: t('assistant_form.na_short'),
                                                                    activeCls:
                                                                        'bg-stone-700 dark:bg-stone-200 border-stone-700 dark:border-stone-200 text-white dark:text-stone-900 shadow-xs',
                                                                },
                                                            ]
                                                        ).map(opt => {
                                                            const active = val === opt.code
                                                            return (
                                                                <button
                                                                    key={opt.code}
                                                                    type="button"
                                                                    aria-pressed={active}
                                                                    onClick={() => handleYesNoTap(qId, opt.code)}
                                                                    className={`min-h-[44px] rounded-xl border text-xs sm:text-sm font-black uppercase tracking-wide transition-all active:scale-[0.98] cursor-pointer ${
                                                                        active
                                                                            ? opt.activeCls
                                                                            : 'bg-white dark:bg-stone-950 border-stone-300 dark:border-stone-700 text-stone-700 dark:text-stone-200 hover:bg-stone-50 dark:hover:bg-stone-800'
                                                                    }`}
                                                                >
                                                                    {opt.label}
                                                                </button>
                                                            )
                                                        })}
                                                    </div>
                                                )}

                                                {/* Note & Photo Drawer Toggle */}
                                                <div className="pt-0.5">
                                                    <button
                                                        type="button"
                                                        onClick={() =>
                                                            setManualDrawerOpen(prev => ({
                                                                ...prev,
                                                                [qId]: !drawerOpen,
                                                            }))
                                                        }
                                                        className={`inline-flex items-center gap-1.5 text-[11px] font-bold cursor-pointer ${
                                                            finding
                                                                ? 'text-red-700 dark:text-red-300'
                                                                : 'text-stone-500 dark:text-stone-400 hover:text-[#1C1917] dark:hover:text-stone-100'
                                                        }`}
                                                    >
                                                        {drawerOpen ? (
                                                            <>
                                                                <ChevronUp size={13} />
                                                                <span>{t('assistant_form.note_hide')}</span>
                                                            </>
                                                        ) : (
                                                            <>
                                                                <ChevronDown size={13} />
                                                                <span>{t('assistant_form.note_add')}</span>
                                                            </>
                                                        )}
                                                        {qNote.trim().length > 0 && !drawerOpen && (
                                                            <span className="w-1.5 h-1.5 rounded-full bg-[#C98A1A]" />
                                                        )}
                                                        {qPhotos.length > 0 && (
                                                            <span className="px-1.5 py-0.2 rounded-full bg-stone-200 dark:bg-stone-800 text-[10px] font-black tabular-nums">
                                                                {qPhotos.length}
                                                            </span>
                                                        )}
                                                    </button>

                                                    {drawerOpen && (
                                                        <div className={`mt-2 p-2.5 rounded-xl border space-y-2 ${
                                                            finding
                                                                ? 'bg-red-50/70 dark:bg-red-950/30 border-red-200 dark:border-red-900'
                                                                : 'bg-[#FAF8F4] dark:bg-stone-950 border-[#E7E2D8] dark:border-stone-800'
                                                        }`}>
                                                            {finding && (
                                                                <p className="text-[11px] font-bold text-red-700 dark:text-red-300">
                                                                    {isSobrante
                                                                        ? t('assistant_form.note_prompt_sobrante')
                                                                        : t('assistant_form.note_prompt_finding')}
                                                                </p>
                                                            )}

                                                            <div className="flex flex-wrap gap-1.5">
                                                                {chips.map((chip, cIdx) => (
                                                                    <button
                                                                        key={cIdx}
                                                                        type="button"
                                                                        onClick={() => handleAppendChip(qId, chip)}
                                                                        className={`px-2.5 py-1 rounded-full border text-[11px] font-semibold transition-colors cursor-pointer ${
                                                                            finding
                                                                                ? 'bg-white dark:bg-stone-900 border-red-200 dark:border-red-800 text-red-800 dark:text-red-200 hover:bg-red-100/70'
                                                                                : 'bg-white dark:bg-stone-900 border-stone-300 dark:border-stone-700 text-stone-700 dark:text-stone-300 hover:bg-stone-100 dark:hover:bg-stone-800'
                                                                        }`}
                                                                    >
                                                                        + {chip}
                                                                    </button>
                                                                ))}
                                                            </div>

                                                            <textarea
                                                                rows={2}
                                                                value={qNote}
                                                                onChange={e =>
                                                                    setCommentsByQ(prev => ({
                                                                        ...prev,
                                                                        [qId]: e.target.value,
                                                                    }))
                                                                }
                                                                placeholder={t('assistant_form.note_placeholder')}
                                                                className="w-full px-3 py-2 rounded-xl bg-white dark:bg-stone-900 border border-stone-300 dark:border-stone-700 text-xs sm:text-sm text-[#1C1917] dark:text-stone-100 outline-none focus:border-[#B91C1C] focus:ring-2 focus:ring-[#B91C1C]/15 resize-none"
                                                            />

                                                            <div className="flex flex-wrap items-center gap-2">
                                                                <input
                                                                    ref={el => {
                                                                        fileInputRefs.current[qId] = el
                                                                    }}
                                                                    type="file"
                                                                    accept="image/*"
                                                                    capture="environment"
                                                                    multiple
                                                                    className="hidden"
                                                                    onChange={e => {
                                                                        const files = e.target.files
                                                                        handlePhotoUpload(qId, files)
                                                                        e.target.value = ''
                                                                    }}
                                                                />
                                                                <button
                                                                    type="button"
                                                                    disabled={isUploading}
                                                                    onClick={() => fileInputRefs.current[qId]?.click()}
                                                                    className="min-h-[38px] px-3 py-1.5 rounded-xl bg-white dark:bg-stone-900 border border-stone-300 dark:border-stone-700 text-xs font-bold text-stone-700 dark:text-stone-200 hover:bg-stone-50 dark:hover:bg-stone-800 disabled:opacity-60 inline-flex items-center gap-1.5 cursor-pointer"
                                                                >
                                                                    {isUploading ? (
                                                                        <>
                                                                            <Loader2 size={14} className="animate-spin text-[#B91C1C]" />
                                                                            <span>{t('assistant_form.photo_uploading')}</span>
                                                                        </>
                                                                    ) : (
                                                                        <>
                                                                            <Camera size={14} className="text-[#B91C1C]" />
                                                                            <span>{t('assistant_form.photo_add')}</span>
                                                                        </>
                                                                    )}
                                                                </button>

                                                                {qPhotos.map((url, pIdx) => (
                                                                    <div key={`${qId}-photo-${pIdx}`} className="relative">
                                                                        <button
                                                                            type="button"
                                                                            onClick={() => openPhotoViewer(qPhotos, pIdx)}
                                                                            className="block w-14 h-14 rounded-xl overflow-hidden border border-stone-300 dark:border-stone-700 bg-stone-100 dark:bg-stone-800 cursor-pointer"
                                                                        >
                                                                            <img
                                                                                src={url}
                                                                                alt={`${item.q.text} ${pIdx + 1}`}
                                                                                className="w-full h-full object-cover"
                                                                            />
                                                                        </button>
                                                                        <button
                                                                            type="button"
                                                                            aria-label={t('assistant_form.photo_remove_aria')}
                                                                            onClick={() => handleRemovePhoto(qId, pIdx)}
                                                                            className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-red-600 text-white flex items-center justify-center shadow-xs hover:bg-red-700 cursor-pointer"
                                                                        >
                                                                            <Trash2 size={10} />
                                                                        </button>
                                                                    </div>
                                                                ))}
                                                            </div>

                                                            {qPhotoErr && (
                                                                <p className="text-[11px] font-bold text-red-600 dark:text-red-400">
                                                                    {qPhotoErr}
                                                                </p>
                                                            )}
                                                        </div>
                                                    )}
                                                </div>
                                            </div>
                                        )
                                    })}
                                </div>
                            </section>
                        )
                    })
                )}

                {/* GENERAL NOTES */}
                <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 p-4 shadow-2xs space-y-2">
                    <label
                        htmlFor={`asst-general-notes-${type}`}
                        className="block text-[10px] font-black uppercase tracking-wider text-stone-500 dark:text-stone-400"
                    >
                        {t('assistant_form.general_notes_label')}
                    </label>
                    <textarea
                        id={`asst-general-notes-${type}`}
                        rows={3}
                        value={generalComments}
                        onChange={e => setGeneralComments(e.target.value)}
                        placeholder={t('assistant_form.general_notes_placeholder')}
                        className="w-full px-3.5 py-2.5 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-sm text-[#1C1917] dark:text-stone-100 outline-none focus:border-[#B91C1C] focus:ring-2 focus:ring-[#B91C1C]/15 resize-none"
                    />
                </div>
            </form>

            {/* STICKY BOTTOM BAR (clears BottomTabBar on mobile) */}
            <div className="fixed bottom-[calc(80px+env(safe-area-inset-bottom))] lg:bottom-4 left-0 right-0 z-30 px-3 sm:px-4 pointer-events-none">
                <div className="max-w-4xl mx-auto pointer-events-auto rounded-2xl border border-[#E7E2D8] dark:border-stone-700 bg-white/95 dark:bg-stone-900/95 backdrop-blur-md shadow-lg p-2.5 sm:p-3 flex items-center gap-2">
                    {firstMissingItem && (
                        <button
                            type="button"
                            onClick={() => focusQuestion(firstMissingItem)}
                            className="flex-1 sm:flex-none min-h-[44px] px-3 sm:px-4 py-2 rounded-xl bg-[#FAF8F4] dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-xs sm:text-sm font-bold text-[#1C1917] dark:text-stone-100 hover:bg-stone-100 dark:hover:bg-stone-800 transition-colors cursor-pointer whitespace-nowrap truncate"
                        >
                            {t('assistant_form.next_missing')} ({stats.pending})
                        </button>
                    )}

                    <button
                        type="button"
                        onClick={() => handleSubmit()}
                        disabled={saving}
                        className="flex-1 min-h-[44px] px-4 py-2 rounded-xl bg-[#B91C1C] hover:bg-[#991B1B] disabled:opacity-60 text-white text-sm font-bold flex items-center justify-center gap-2 shadow-xs transition-all active:scale-[0.98] cursor-pointer"
                    >
                        {saving ? (
                            <>
                                <Loader2 size={16} className="animate-spin" />
                                <span>{t('assistant_form.saving')}</span>
                            </>
                        ) : (
                            <>
                                <Save size={16} />
                                <span>
                                    {isEdit ? t('assistant_form.save_changes') : t('assistant_form.save_log')}
                                </span>
                            </>
                        )}
                    </button>
                </div>
            </div>

            <ImageViewer
                isOpen={viewerOpen}
                onClose={() => setViewerOpen(false)}
                images={viewerImages}
                currentIndex={viewerIndex}
                onNext={() => setViewerIndex(prev => (prev + 1) % Math.max(1, viewerImages.length))}
                onPrev={() =>
                    setViewerIndex(
                        prev => (prev - 1 + Math.max(1, viewerImages.length)) % Math.max(1, viewerImages.length)
                    )
                }
            />
        </div>
    )
}
