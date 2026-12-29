'use client'

/**
 * @module components/checklists/TemperatureLogForm
 * @description Formulario unificado de captura y edición para la Bitácora Diaria de Temperaturas de Tacos Gavilan
 *              (`temperaturas_v1`, 13 equipos / 26 lecturas), diseñado bajo la identidad Gavilán Heritage 1992.
 * @businessRules
 * - Estándares oficiales de inocuidad: Frío / Refrigeración / Walk-In `≤ 40°F`, Congelador `≤ 32°F`, Caliente / Vaporeras `≥ 140°F`.
 * - Formato JSONB v2 (`__temp_entries[question.id]`, `__equipment_notes[section.id]`, `__question_photos[section.id]`)
 *   + llaves planas en español canónico (`buildTemperatureAnswersPayload`) para cero colisión entre Refrigerador 4/5 y Vaporera 2/6.
 * - Soporte `N/A` (Sin producto / Equipo apagado) excluido del denominador del puntaje; valor `0°F` siempre válido (nunca vacío).
 * - Steppers táctiles arrancan desde `defaultStepStart` (38°F frío, 0°F congelador, 165°F caliente) cuando el campo está vacío,
 *   eliminando el bug histórico de `-1°F` en Arroz/Buche.
 * - Auto-guardado de borrador en `localStorage`, alerta de registro duplicado (solo en creación), y validación de sanidad inline.
 * - En modo edición preserva estrictamente `user_id`, `user_name`, `created_by`, `store_id` y fotos previas no mapeadas.
 * - Zona horaria estricta `America/Los_Angeles` (día laboral `06:00 AM–05:59 AM`, turno PM inicia `05:00 PM`).
 * - Nombres limpios de sucursal sin `#` ordenados A–Z (`lib/store-display.ts`) y marca oficial `Tacos Gavilan`.
 * @dataFlow
 * - Plantilla `temperaturas_v1` (`useDynamicChecklist`) + `stores` -> Estado local + `localStorage` draft
 *   -> Fotos opcionales vía `uploadPhotos('checklist-photos', 'temperaturas')`
 *   -> Inserción / actualización en `assistant_checklists` -> Pantalla de confirmación o Hoja Semanal.
 * @notes
 * - [2026-12-29] Creado para reemplazar captura plana legacy y unificar creación/edición sin `.checklist-container`.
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
    Flame,
    Home,
    ListChecks,
    Loader2,
    Minus,
    Plus,
    RotateCcw,
    Save,
    Snowflake,
    Table2,
    ThermometerSnowflake,
    Trash2,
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
import { useDynamicChecklist, type Section, type Template } from '@/hooks/useDynamicChecklist'
import { getBusinessDateISO, getCurrentShift } from '@/lib/checklistPermissions'
import { getTempThresholds, type TemperatureZoneType } from '@/lib/checklistValidators'
import {
    buildTemperatureAnswersPayload,
    computeTemperatureStats,
    formatTempTime12h,
    getLATimeHHMMSS,
    getLATimeHHMMShort,
    getTempSanityWarning,
    parseTempRawValue,
    resolveEquipmentNotesMap,
    resolveEquipmentPhotosMap,
    resolveTemperatureReading,
    type TempEntryValue,
    type TempReadingStatus,
} from '@/lib/temperature-helpers'
import { uploadPhotos } from '@/lib/uploadPhotos'
import { ImageViewer } from '@/components/checklists/ImageViewer'
import SurpriseLoader from '@/components/SurpriseLoader'

export interface TempStoreOption {
    id: string
    name: string
    code?: string
}

export interface TemperatureLogFormProps {
    mode: 'create' | 'edit'
    initialData?: any
    template?: Template | null
    templateLoading?: boolean
    templateError?: string | null
    isCached?: boolean
    onRetryTemplate?: () => void
    stores?: TempStoreOption[]
    selectedStoreId?: string
    onStoreChange?: (storeId: string) => void
    onSwitchToWeekly?: (dateISO?: string, storeId?: string) => void
    headerTabs?: React.ReactNode
    onBack?: () => void
}

type ZoneFilter = 'all' | 'pending' | 'cold' | 'hot' | 'freezer' | 'alerts'

interface DuplicateLogInfo {
    id: number
    user_name: string | null
    score: number | null
    start_time: string | null
    end_time: string | null
}

interface StoredTempDraft {
    values: Record<string, TempEntryValue>
    checkedAt: Record<string, string>
    notes: Record<string, string>
    photos: Record<string, string[]>
    comments: string
    savedAt: string
}

interface FlatQuestionItem {
    qId: string
    sectionId: string
    sectionTitle: string
    sectionCanonicalTitle: string
    label: string
    canonicalLabel: string
    zone: TemperatureZoneType
    presets: number[]
    defaultStepStart: number
    rangeLabel: string
}

const VALID_DECIMAL_DRAFT_RE = /^-?\d*(?:\.\d*)?$/
const hasCapturedValue = (val: TempEntryValue | null | undefined): val is TempEntryValue =>
    val === 'NA' || (typeof val === 'number' && Number.isFinite(val))

const buildNormalizedScopeSet = (rawScope: unknown): Set<string> => {
    const out = new Set<string>()
    if (!Array.isArray(rawScope)) return out
    for (const v of rawScope) {
        const raw = String(v || '').trim().toLowerCase()
        if (raw) out.add(raw)
        const stripped = formatStoreDisplayName(String(v || '')).trim().toLowerCase()
        if (stripped) out.add(stripped)
    }
    return out
}

const matchesUserStoreScope = (s: TempStoreOption, normalizedScope: Set<string>): boolean => {
    if (normalizedScope.size === 0) return false
    const code = String(s.code || '').trim().toLowerCase()
    const name = String(s.name || '').trim().toLowerCase()
    const clean = formatStoreDisplayName(s.name).trim().toLowerCase()
    return (
        normalizedScope.has(code) ||
        normalizedScope.has(name) ||
        normalizedScope.has(clean) ||
        normalizedScope.has(String(s.id))
    )
}

const filterStoresForUser = (loaded: TempStoreOption[], user: any): TempStoreOption[] => {
    const normalizedScope = buildNormalizedScopeSet(user?.store_scope)
    const role = String(user?.role || '').toLowerCase().trim()
    if ((role === 'asistente' || role === 'assistant') && normalizedScope.size > 0) {
        const filtered = loaded.filter(s => matchesUserStoreScope(s, normalizedScope))
        return filtered.length > 0 ? filtered : loaded
    }
    return loaded
}

const resolveAutoStoreId = (list: TempStoreOption[], user: any): string => {
    if (list.length === 0) return ''
    if (list.length === 1) return String(list[0].id)
    const normalizedScope = buildNormalizedScopeSet(user?.store_scope)
    if (normalizedScope.size > 0) {
        const scopeMatches = list.filter(s => matchesUserStoreScope(s, normalizedScope))
        if (scopeMatches.length === 1) return String(scopeMatches[0].id)
    }
    if (user?.store_id !== null && user?.store_id !== undefined && String(user.store_id) !== '') {
        const match = list.find(s => String(s.id) === String(user.store_id))
        if (match) return String(match.id)
    }
    return ''
}

export default function TemperatureLogForm({
    mode,
    initialData,
    template: templateProp,
    templateLoading: templateLoadingProp,
    templateError: templateErrorProp,
    isCached: isCachedProp,
    onRetryTemplate,
    stores: storesProp,
    selectedStoreId: selectedStoreIdProp,
    onStoreChange,
    onSwitchToWeekly,
    headerTabs,
    onBack,
}: TemperatureLogFormProps) {
    const router = useRouter()
    const { user } = useAuth()
    const { t, language } = useLanguage()
    const lang: 'es' | 'en' = language === 'en' ? 'en' : 'es'

    const isEdit = mode === 'edit' && Boolean(initialData?.id)
    const shouldFetchTemplate = templateProp === undefined
    const hookTemplate = useDynamicChecklist(shouldFetchTemplate ? 'temperaturas_v1' : '')

    const template = shouldFetchTemplate ? hookTemplate.data : templateProp
    const templateLoading = shouldFetchTemplate ? hookTemplate.loading : Boolean(templateLoadingProp)
    const templateError = shouldFetchTemplate ? hookTemplate.error : (templateErrorProp ?? null)
    const isCached = shouldFetchTemplate ? hookTemplate.isCached : Boolean(isCachedProp)
    const handleRetryTemplate = shouldFetchTemplate ? hookTemplate.refresh : onRetryTemplate

    const sections: Section[] = useMemo(() => template?.sections || [], [template])

    // Stores (uses parent-provided list when available, otherwise fetches cleanly)
    const [internalStores, setInternalStores] = useState<TempStoreOption[]>([])
    const [storesLoading, setStoresLoading] = useState<boolean>(storesProp === undefined)
    const [internalStoreId, setInternalStoreId] = useState<string>(() =>
        isEdit && initialData?.store_id ? String(initialData.store_id) : ''
    )

    useEffect(() => {
        if (storesProp !== undefined) {
            setStoresLoading(false)
            return
        }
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
                setInternalStores(scoped)
                if (!isEdit) {
                    setInternalStoreId(prev => prev || resolveAutoStoreId(scoped, user))
                }
            } catch (err) {
                if (!cancelled) console.error('[TemperatureLogForm] Error loading stores:', err)
            } finally {
                if (!cancelled) setStoresLoading(false)
            }
        }
        fetchStores()
        return () => {
            cancelled = true
        }
    }, [storesProp, user, isEdit])

    const availableStores = useMemo(
        () => (storesProp !== undefined ? storesProp : internalStores),
        [storesProp, internalStores]
    )

    const resolvedStoreId = isEdit
        ? String(initialData?.store_id ?? internalStoreId ?? '')
        : selectedStoreIdProp !== undefined
          ? selectedStoreIdProp
          : internalStoreId

    const handleSelectStore = useCallback(
        (nextId: string) => {
            if (isEdit) return
            if (onStoreChange) onStoreChange(nextId)
            else setInternalStoreId(nextId)
        },
        [isEdit, onStoreChange]
    )

    // Core metadata
    const [checklistDate, setChecklistDate] = useState<string>(() =>
        isEdit && initialData?.checklist_date ? String(initialData.checklist_date) : getBusinessDateISO()
    )
    const [shift, setShift] = useState<'AM' | 'PM'>(() => {
        if (isEdit && initialData?.shift) {
            return String(initialData.shift).toUpperCase().trim() === 'PM' ? 'PM' : 'AM'
        }
        return getCurrentShift()
    })
    const [comments, setComments] = useState<string>(() =>
        isEdit && typeof initialData?.comments === 'string' ? initialData.comments : ''
    )

    // Capture start time (LA)
    const [startTime] = useState<string>(() =>
        isEdit && initialData?.start_time ? String(initialData.start_time) : getLATimeHHMMSS()
    )
    const [savedEndTime, setSavedEndTime] = useState<string | null>(null)

    // Live LA clock (pauses when tab hidden)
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

    // Readings, timestamps, per-equipment notes & photos
    const [values, setValues] = useState<Record<string, TempEntryValue>>({})
    const [rawInputs, setRawInputs] = useState<Record<string, string>>({})
    const [checkedAt, setCheckedAt] = useState<Record<string, string>>({})
    const [equipmentNotes, setEquipmentNotes] = useState<Record<string, string>>({})
    const [equipmentPhotos, setEquipmentPhotos] = useState<Record<string, string[]>>({})
    const [unmappedLegacyPhotos, setUnmappedLegacyPhotos] = useState<string[]>([])

    // UI state
    const [zoneFilter, setZoneFilter] = useState<ZoneFilter>('all')
    const [manualNotesOpen, setManualNotesOpen] = useState<Record<string, boolean>>({})
    const [uploadingBySec, setUploadingBySec] = useState<Record<string, boolean>>({})
    const [photoErrorBySec, setPhotoErrorBySec] = useState<Record<string, string>>({})
    const [pulsedSectionId, setPulsedSectionId] = useState<string | null>(null)
    const [formError, setFormError] = useState<string | null>(null)
    const [saving, setSaving] = useState<boolean>(false)
    const [showSuccess, setShowSuccess] = useState<boolean>(false)
    const [draftRestoredBanner, setDraftRestoredBanner] = useState<boolean>(false)
    const [duplicateLog, setDuplicateLog] = useState<DuplicateLogInfo | null>(null)

    // Viewer lightbox state
    const [viewerImages, setViewerImages] = useState<string[]>([])
    const [viewerIndex, setViewerIndex] = useState<number>(0)
    const [viewerOpen, setViewerOpen] = useState<boolean>(false)

    // Refs for keyboard navigation, scroll focus & race-free hydration
    const inputRefs = useRef<Record<string, HTMLInputElement | null>>({})
    const fileInputRefs = useRef<Record<string, HTMLInputElement | null>>({})
    const storeSelectRef = useRef<HTMLSelectElement | null>(null)
    const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const hydratedDraftKeyRef = useRef<string | null>(null)
    const allowAutoSaveRef = useRef<boolean>(false)
    const dupReqRef = useRef<number>(0)

    useEffect(() => {
        return () => {
            if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current)
        }
    }, [])

    // Flatten template questions once with derived zone/threshold metadata
    const flatQuestions: FlatQuestionItem[] = useMemo(() => {
        const list: FlatQuestionItem[] = []
        for (const sec of sections) {
            const secId = String(sec.id)
            const secCanonical = sec.original_title || sec.title
            for (const q of sec.questions) {
                const qId = String(q.id)
                const qCanonical = q.original_text || q.text
                const th = getTempThresholds(qCanonical, secCanonical)
                list.push({
                    qId,
                    sectionId: secId,
                    sectionTitle: sec.title,
                    sectionCanonicalTitle: secCanonical,
                    label: q.text,
                    canonicalLabel: qCanonical,
                    zone: th.type,
                    presets: th.presets,
                    defaultStepStart: th.defaultStepStart,
                    rangeLabel: lang === 'en' ? th.rangeLabelEn : th.rangeLabelEs,
                })
            }
        }
        return list
    }, [sections, lang])

    const flatQuestionMap = useMemo(() => {
        const map = new Map<string, FlatQuestionItem>()
        for (const item of flatQuestions) map.set(item.qId, item)
        return map
    }, [flatQuestions])

    // Compute edit baseline from initialData (reused when clearing edit draft)
    const hydrateFromInitialData = useCallback(() => {
        if (!isEdit || !initialData || sections.length === 0) return
        const nextValues: Record<string, TempEntryValue> = {}
        const nextRaw: Record<string, string> = {}
        const nextChecked: Record<string, string> = {}

        for (const sec of sections) {
            for (const q of sec.questions) {
                const qId = String(q.id)
                const r = resolveTemperatureReading(initialData.answers, q, sec)
                if (r.value !== null) {
                    nextValues[qId] = r.value
                    nextRaw[qId] = r.value === 'NA' ? '' : String(r.value)
                    if (r.checkedAt) nextChecked[qId] = r.checkedAt
                }
            }
        }

        const nextNotes = resolveEquipmentNotesMap(initialData.answers)
        const nextPhotos = resolveEquipmentPhotosMap(initialData.answers)
        const mappedSet = new Set(Object.values(nextPhotos).flat())
        const existingTopUrls: string[] = [
            ...(Array.isArray(initialData.photo_urls) ? initialData.photo_urls : []),
            ...(Array.isArray(initialData.photos) ? initialData.photos : []),
        ].filter((u): u is string => typeof u === 'string' && u.trim().length > 5)
        const legacyUnmapped = Array.from(new Set(existingTopUrls.filter(u => !mappedSet.has(u))))

        setValues(nextValues)
        setRawInputs(nextRaw)
        setCheckedAt(nextChecked)
        setEquipmentNotes(nextNotes)
        setEquipmentPhotos(nextPhotos)
        setUnmappedLegacyPhotos(legacyUnmapped)
        setComments(typeof initialData.comments === 'string' ? initialData.comments : '')
    }, [isEdit, initialData, sections])

    // Draft storage key (scoped per user + store + date + shift in create, or edit id)
    const draftKey = useMemo(() => {
        if (isEdit) return `temp_log_draft_v2_edit_${initialData.id}`
        if (!resolvedStoreId) return null
        return `temp_log_draft_v2_${user?.id || 'anon'}_${resolvedStoreId}_${checklistDate}_${shift}`
    }, [isEdit, initialData?.id, user?.id, resolvedStoreId, checklistDate, shift])

    // Hydrate state + check for saved draft whenever draftKey or template becomes ready
    useEffect(() => {
        if (sections.length === 0) return
        const activeKey = draftKey || '__pending_store__'
        if (hydratedDraftKeyRef.current === activeKey) return

        // Avoid re-clearing while user hasn't picked a store yet on initial create render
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
            // Only clear when transitioning between explicit store/date/shift keys that have drafts or already initialized
            setDraftRestoredBanner(false)
        }

        if (typeof window !== 'undefined' && draftKey) {
            try {
                const raw = localStorage.getItem(draftKey)
                if (raw) {
                    const parsed = JSON.parse(raw) as Partial<StoredTempDraft>
                    const hasAnyData =
                        (parsed.values && Object.keys(parsed.values).length > 0) ||
                        (parsed.notes && Object.values(parsed.notes).some(v => v && v.trim())) ||
                        (parsed.photos && Object.values(parsed.photos).some(arr => arr && arr.length > 0)) ||
                        Boolean(parsed.comments && parsed.comments.trim())

                    if (hasAnyData) {
                        const restoredValues: Record<string, TempEntryValue> = {}
                        const restoredRaw: Record<string, string> = {}
                        for (const [k, v] of Object.entries(parsed.values || {})) {
                            const safe = parseTempRawValue(v)
                            if (safe !== null) {
                                restoredValues[k] = safe
                                restoredRaw[k] = safe === 'NA' ? '' : String(safe)
                            }
                        }
                        setValues(restoredValues)
                        setRawInputs(restoredRaw)
                        setCheckedAt(parsed.checkedAt && typeof parsed.checkedAt === 'object' ? parsed.checkedAt : {})
                        setEquipmentNotes(parsed.notes && typeof parsed.notes === 'object' ? parsed.notes : {})
                        setEquipmentPhotos(parsed.photos && typeof parsed.photos === 'object' ? parsed.photos : {})
                        if (typeof parsed.comments === 'string') setComments(parsed.comments)
                        setDraftRestoredBanner(true)
                    } else {
                        setDraftRestoredBanner(false)
                    }
                } else {
                    setDraftRestoredBanner(false)
                }
            } catch (err) {
                console.warn('[TemperatureLogForm] Failed to read draft:', err)
                setDraftRestoredBanner(false)
            }
        }

        const enableTimer = setTimeout(() => {
            allowAutoSaveRef.current = true
        }, 120)
        return () => clearTimeout(enableTimer)
    }, [draftKey, isEdit, sections.length, hydrateFromInitialData])

    // Debounced auto-save draft to localStorage
    useEffect(() => {
        if (!draftKey || !allowAutoSaveRef.current || showSuccess || typeof window === 'undefined') return
        const hasAnyData =
            Object.keys(values).length > 0 ||
            Object.values(equipmentNotes).some(v => v && v.trim()) ||
            Object.values(equipmentPhotos).some(arr => arr && arr.length > 0) ||
            Boolean(comments.trim())

        const timer = setTimeout(() => {
            try {
                if (!hasAnyData) {
                    localStorage.removeItem(draftKey)
                    return
                }
                const draftPayload: StoredTempDraft = {
                    values,
                    checkedAt,
                    notes: equipmentNotes,
                    photos: equipmentPhotos,
                    comments,
                    savedAt: new Date().toISOString(),
                }
                localStorage.setItem(draftKey, JSON.stringify(draftPayload))
            } catch {
                // Storage quota full — non-fatal
            }
        }, 350)
        return () => clearTimeout(timer)
    }, [draftKey, values, checkedAt, equipmentNotes, equipmentPhotos, comments, showSuccess])

    const handleClearDraft = () => {
        if (typeof window !== 'undefined' && !window.confirm(t('temperatures.draft_clear_confirm'))) return
        if (draftKey && typeof window !== 'undefined') {
            try {
                localStorage.removeItem(draftKey)
            } catch {
                // non-fatal
            }
        }
        setDraftRestoredBanner(false)
        setFormError(null)
        setManualNotesOpen({})
        if (isEdit) {
            hydrateFromInitialData()
        } else {
            setValues({})
            setRawInputs({})
            setCheckedAt({})
            setEquipmentNotes({})
            setEquipmentPhotos({})
            setComments('')
        }
    }

    // Duplicate-log check in create mode (lightweight scalar query, limit 1)
    useEffect(() => {
        if (isEdit || !resolvedStoreId || !checklistDate || !shift || showSuccess) {
            setDuplicateLog(null)
            return
        }
        const storeNum = parseInt(resolvedStoreId, 10)
        if (!Number.isFinite(storeNum)) {
            setDuplicateLog(null)
            return
        }

        const currentReq = ++dupReqRef.current
        const checkDuplicate = async () => {
            try {
                const supabase = await getSupabaseClient()
                const { data, error } = await supabase
                    .from('assistant_checklists')
                    .select('id, user_name, score, start_time, end_time')
                    .eq('checklist_type', 'temperaturas')
                    .eq('store_id', storeNum)
                    .eq('checklist_date', checklistDate)
                    .eq('shift', shift)
                    .order('id', { ascending: false })
                    .limit(1)
                if (currentReq !== dupReqRef.current) return
                if (error) {
                    console.error('[TemperatureLogForm] Duplicate check error:', error)
                    setDuplicateLog(null)
                    return
                }
                setDuplicateLog(data && data.length > 0 ? (data[0] as DuplicateLogInfo) : null)
            } catch (err) {
                if (currentReq === dupReqRef.current) {
                    console.error('[TemperatureLogForm] Duplicate check failed:', err)
                    setDuplicateLog(null)
                }
            }
        }
        checkDuplicate()
    }, [isEdit, resolvedStoreId, checklistDate, shift, showSuccess])

    // Reading mutation helpers (always stamp LA checked_at and clear manual collapse on alert/NA)
    const setReadingValue = useCallback((qId: string, secId: string, val: TempEntryValue | null) => {
        setFormError(null)
        if (val === null) {
            setValues(prev => {
                if (!(qId in prev)) return prev
                const next = { ...prev }
                delete next[qId]
                return next
            })
            setRawInputs(prev => {
                const next = { ...prev }
                delete next[qId]
                return next
            })
            setCheckedAt(prev => {
                if (!(qId in prev)) return prev
                const next = { ...prev }
                delete next[qId]
                return next
            })
            return
        }

        const stamp = getLATimeHHMMShort()
        setValues(prev => ({ ...prev, [qId]: val }))
        setRawInputs(prev => ({ ...prev, [qId]: val === 'NA' ? '' : String(val) }))
        setCheckedAt(prev => ({ ...prev, [qId]: stamp }))

        // If reading turns into N/A or Alert, auto-expand the section's notes drawer
        const meta = flatQuestionMap.get(qId)
        if (meta) {
            const isAlert =
                val !== 'NA' &&
                ((meta.zone === 'freezer' && val > 32) ||
                    (meta.zone === 'cold' && val > 40) ||
                    (meta.zone === 'hot' && val < 140))
            if (val === 'NA' || isAlert) {
                setManualNotesOpen(prev => {
                    if (prev[secId] === false) {
                        const next = { ...prev }
                        delete next[secId]
                        return next
                    }
                    return prev
                })
            }
        }
    }, [flatQuestionMap])

    const handleStep = useCallback(
        (item: FlatQuestionItem, delta: number) => {
            const current = values[item.qId]
            if (typeof current === 'number' && Number.isFinite(current)) {
                const nextVal = Math.round((current + delta) * 10) / 10
                setReadingValue(item.qId, item.sectionId, nextVal)
            } else {
                // Safe default start prevents historic -1°F bug on empty hot items!
                setReadingValue(item.qId, item.sectionId, item.defaultStepStart)
            }
        },
        [values, setReadingValue]
    )

    const handleManualChange = useCallback(
        (item: FlatQuestionItem, rawInputStr: string) => {
            setFormError(null)
            const inputStr = rawInputStr.trim()
            if (inputStr === '') {
                setReadingValue(item.qId, item.sectionId, null)
                return
            }
            if (!VALID_DECIMAL_DRAFT_RE.test(inputStr)) return
            setRawInputs(prev => ({ ...prev, [item.qId]: inputStr }))
            if (inputStr === '-' || inputStr === '.' || inputStr === '-.') {
                setValues(prev => {
                    const next = { ...prev }
                    delete next[item.qId]
                    return next
                })
                return
            }
            const parsed = Number(inputStr)
            if (Number.isFinite(parsed)) {
                const stamp = getLATimeHHMMShort()
                setValues(prev => ({ ...prev, [item.qId]: parsed }))
                setCheckedAt(prev => ({ ...prev, [item.qId]: stamp }))
                const isAlert =
                    (item.zone === 'freezer' && parsed > 32) ||
                    (item.zone === 'cold' && parsed > 40) ||
                    (item.zone === 'hot' && parsed < 140)
                if (isAlert) {
                    setManualNotesOpen(prev => {
                        if (prev[item.sectionId] === false) {
                            const next = { ...prev }
                            delete next[item.sectionId]
                            return next
                        }
                        return prev
                    })
                }
            }
        },
        [setReadingValue]
    )

    const handleManualBlur = useCallback(
        (item: FlatQuestionItem) => {
            const raw = rawInputs[item.qId]
            if (raw === '-' || raw === '.' || raw === '-.') {
                setRawInputs(prev => {
                    const next = { ...prev }
                    delete next[item.qId]
                    return next
                })
            } else if (typeof values[item.qId] === 'number' && Number.isFinite(values[item.qId] as number)) {
                setRawInputs(prev => ({ ...prev, [item.qId]: String(values[item.qId]) }))
            }
        },
        [rawInputs, values]
    )

    const handleInputKeyDown = useCallback(
        (e: React.KeyboardEvent<HTMLInputElement>, item: FlatQuestionItem) => {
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

    const handleToggleNA = useCallback(
        (item: FlatQuestionItem) => {
            const current = values[item.qId]
            if (current === 'NA') {
                setReadingValue(item.qId, item.sectionId, null)
            } else {
                setReadingValue(item.qId, item.sectionId, 'NA')
            }
        },
        [values, setReadingValue]
    )

    const getItemStatus = useCallback(
        (item: FlatQuestionItem): TempReadingStatus => {
            const val = values[item.qId]
            if (!hasCapturedValue(val)) return 'pending'
            if (val === 'NA') return 'na'
            if (item.zone === 'freezer') return val <= 32 ? 'ok' : 'alert'
            if (item.zone === 'cold') return val <= 40 ? 'ok' : 'alert'
            return val >= 140 ? 'ok' : 'alert'
        },
        [values]
    )

    // Live compliance stats
    const stats = useMemo(
        () => computeTemperatureStats(sections, values),
        [sections, values]
    )

    const progressPct = stats.total > 0 ? Math.round((stats.captured / stats.total) * 100) : 0

    // Alert list for completion screen
    const alertItemsSummary = useMemo(() => {
        const list: Array<{ sectionTitle: string; label: string; value: number; rangeLabel: string }> = []
        for (const item of flatQuestions) {
            if (getItemStatus(item) === 'alert' && typeof values[item.qId] === 'number') {
                list.push({
                    sectionTitle: item.sectionTitle,
                    label: item.label,
                    value: values[item.qId] as number,
                    rangeLabel: item.rangeLabel,
                })
            }
        }
        return list
    }, [flatQuestions, getItemStatus, values])

    // Filter equipment sections
    const visibleSections = useMemo(() => {
        return sections.filter(sec => {
            const secItems = flatQuestions.filter(q => q.sectionId === String(sec.id))
            if (zoneFilter === 'all') return true
            if (zoneFilter === 'pending') return secItems.some(i => getItemStatus(i) === 'pending')
            if (zoneFilter === 'alerts') return secItems.some(i => getItemStatus(i) === 'alert')
            if (zoneFilter === 'cold') return secItems.some(i => i.zone === 'cold')
            if (zoneFilter === 'hot') return secItems.some(i => i.zone === 'hot')
            if (zoneFilter === 'freezer') return secItems.some(i => i.zone === 'freezer')
            return true
        })
    }, [sections, flatQuestions, zoneFilter, getItemStatus])

    // Append quick corrective-action chip cleanly into section notes
    const handleAppendChip = useCallback((secId: string, chipText: string) => {
        setEquipmentNotes(prev => {
            const existing = (prev[secId] || '').trim()
            if (!existing) return { ...prev, [secId]: chipText }
            if (existing.toLowerCase().includes(chipText.toLowerCase())) return prev
            return { ...prev, [secId]: `${existing} · ${chipText}` }
        })
    }, [])

    // Optional camera photo upload per equipment card
    const handleSectionPhotoUpload = useCallback(
        async (secId: string, fileList: FileList | null) => {
            if (!fileList || fileList.length === 0) return
            const files = Array.from(fileList)
            setUploadingBySec(prev => ({ ...prev, [secId]: true }))
            setPhotoErrorBySec(prev => {
                const next = { ...prev }
                delete next[secId]
                return next
            })
            try {
                const urls = await uploadPhotos(files, 'checklist-photos', 'temperaturas')
                if (urls.length > 0) {
                    setEquipmentPhotos(prev => ({
                        ...prev,
                        [secId]: [...(prev[secId] || []), ...urls],
                    }))
                }
            } catch (err: any) {
                console.error('[TemperatureLogForm] Photo upload failed:', err)
                setPhotoErrorBySec(prev => ({
                    ...prev,
                    [secId]: err?.message || t('temperatures.photo_error'),
                }))
            } finally {
                setUploadingBySec(prev => ({ ...prev, [secId]: false }))
            }
        },
        [t]
    )

    const handleRemovePhoto = useCallback((secId: string, photoIdx: number) => {
        setEquipmentPhotos(prev => {
            const current = prev[secId] || []
            const updated = current.filter((_, i) => i !== photoIdx)
            const next = { ...prev }
            if (updated.length > 0) next[secId] = updated
            else delete next[secId]
            return next
        })
    }, [])

    const openPhotoViewer = useCallback((urls: string[], index: number) => {
        setViewerImages(urls)
        setViewerIndex(index)
        setViewerOpen(true)
    }, [])

    // Smooth scroll & pulse first missing item/card
    const focusFirstMissing = useCallback(() => {
        const firstMissing = flatQuestions.find(item => getItemStatus(item) === 'pending')
        if (!firstMissing) return

        const isVisibleInCurrentFilter = visibleSections.some(s => String(s.id) === firstMissing.sectionId)
        if (!isVisibleInCurrentFilter) {
            setZoneFilter('all')
        }

        const scrollAndFocus = () => {
            const cardEl = document.getElementById(`temp-section-${firstMissing.sectionId}`)
            if (cardEl) {
                cardEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
            }
            setPulsedSectionId(firstMissing.sectionId)
            if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current)
            pulseTimerRef.current = setTimeout(() => setPulsedSectionId(null), 2400)

            const inputEl = inputRefs.current[firstMissing.qId]
            if (inputEl) {
                inputEl.focus({ preventScroll: true })
            }
        }

        if (!isVisibleInCurrentFilter) {
            setTimeout(() => requestAnimationFrame(scrollAndFocus), 80)
        } else {
            scrollAndFocus()
        }
    }, [flatQuestions, getItemStatus, visibleSections])

    // Submit handler (zero ugly alerts — smooth scroll + inline errors)
    const handleSubmit = async (e?: React.FormEvent) => {
        if (e) e.preventDefault()
        setFormError(null)

        if (!user) {
            setFormError(t('temperatures.save_error').replace('{msg}', 'Sesión expirada'))
            return
        }

        if (!resolvedStoreId) {
            setFormError(t('temperatures.select_store_error'))
            storeSelectRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
            storeSelectRef.current?.focus({ preventScroll: true })
            return
        }

        if (stats.pending > 0) {
            setFormError(t('temperatures.missing_warning').replace('{count}', String(stats.pending)))
            focusFirstMissing()
            return
        }

        const storeNum = parseInt(resolvedStoreId, 10)
        if (!Number.isFinite(storeNum)) {
            setFormError(t('temperatures.select_store_error'))
            return
        }

        setSaving(true)
        try {
            const supabase = await getSupabaseClient()
            const endTimeNow = getLATimeHHMMSS()
            const { answers, stats: finalStats, allPhotos } = buildTemperatureAnswersPayload({
                sections,
                valuesByQuestionId: values,
                checkedAtByQuestionId: checkedAt,
                equipmentNotesBySectionId: equipmentNotes,
                equipmentPhotosBySectionId: equipmentPhotos,
                fallbackCheckedAt: endTimeNow.slice(0, 5),
            })

            const mergedPhotos = Array.from(
                new Set([...unmappedLegacyPhotos, ...allPhotos].filter(Boolean))
            )

            const authorFallback = user.name || user.email || ''
            if (isEdit) {
                const updatePayload = {
                    checklist_type: 'temperaturas',
                    store_id: initialData?.store_id ?? storeNum,
                    user_id: initialData?.user_id ?? user.id,
                    user_name: initialData?.user_name || initialData?.created_by || authorFallback,
                    created_by: initialData?.created_by || initialData?.user_name || authorFallback,
                    checklist_date: checklistDate,
                    shift,
                    answers,
                    score: finalStats.score,
                    comments: comments.trim() || null,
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
                    checklist_type: 'temperaturas',
                    store_id: storeNum,
                    user_id: user.id,
                    user_name: authorFallback,
                    created_by: authorFallback,
                    checklist_date: checklistDate,
                    shift,
                    answers,
                    score: finalStats.score,
                    comments: comments.trim() || null,
                    start_time: startTime,
                    end_time: endTimeNow,
                    photos: mergedPhotos.length > 0 ? mergedPhotos : null,
                    photo_urls: mergedPhotos.length > 0 ? mergedPhotos : null,
                }

                const { error } = await supabase
                    .from('assistant_checklists')
                    .insert([insertPayload])

                if (error) throw error
                setSavedEndTime(endTimeNow)
            }

            if (draftKey && typeof window !== 'undefined') {
                try {
                    localStorage.removeItem(draftKey)
                } catch {
                    // non-fatal
                }
            }

            setDraftRestoredBanner(false)
            setShowSuccess(true)
            if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' })
        } catch (err: any) {
            console.error('[TemperatureLogForm] Save error:', err)
            setFormError(
                t('temperatures.save_error').replace('{msg}', err?.message || 'Error inesperado')
            )
        } finally {
            setSaving(false)
        }
    }

    const selectedStoreObj = useMemo(
        () => availableStores.find(s => String(s.id) === String(resolvedStoreId)),
        [availableStores, resolvedStoreId]
    )
    const selectedStoreLabel = selectedStoreObj
        ? formatStoreDisplayName(selectedStoreObj.name)
        : getInternalStoreNameById(resolvedStoreId) || ''

    const renderZoneIcon = (zone: TemperatureZoneType, size = 16) => {
        if (zone === 'freezer')
            return <ThermometerSnowflake size={size} className="text-sky-600 dark:text-sky-400 shrink-0" />
        if (zone === 'cold')
            return <Snowflake size={size} className="text-blue-600 dark:text-blue-400 shrink-0" />
        return <Flame size={size} className="text-amber-600 dark:text-amber-400 shrink-0" />
    }

    const getZoneBadgeClasses = (zone: TemperatureZoneType) => {
        if (zone === 'freezer')
            return 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-800'
        if (zone === 'cold')
            return 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800'
        return 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800'
    }

    const getActivePresetClasses = (zone: TemperatureZoneType) => {
        if (zone === 'freezer') return 'bg-sky-600 border-sky-600 text-white shadow-xs'
        if (zone === 'cold') return 'bg-blue-600 border-blue-600 text-white shadow-xs'
        return 'bg-amber-600 border-amber-600 text-white shadow-xs'
    }

    // Loading state (official SurpriseLoader)
    if (!user) return null
    if (templateLoading && sections.length === 0) {
        return <SurpriseLoader fullScreen message={t('temperatures.loading_template')} />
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
                        {t('temperatures.load_error')}
                    </h2>
                    <p className="text-sm text-stone-500 dark:text-stone-400">{templateError}</p>
                    <div className="flex items-center justify-center gap-3 pt-2">
                        <button
                            type="button"
                            onClick={() => (onBack ? onBack() : router.back())}
                            className="min-h-[42px] px-4 py-2 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-sm font-bold text-stone-700 dark:text-stone-200 hover:bg-stone-50 cursor-pointer"
                        >
                            {t('temperatures.back')}
                        </button>
                        {handleRetryTemplate && (
                            <button
                                type="button"
                                onClick={() => handleRetryTemplate()}
                                className="min-h-[42px] px-4 py-2 rounded-xl bg-[#B91C1C] hover:bg-[#991B1B] text-white text-sm font-bold flex items-center gap-1.5 cursor-pointer"
                            >
                                <RotateCcw size={15} />
                                <span>{t('temperatures.retry')}</span>
                            </button>
                        )}
                    </div>
                </div>
            </div>
        )
    }

    // Branded Heritage 1992 completion screen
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
                            <span>{t('temperatures.brand_eyebrow')}</span>
                        </div>

                        <div>
                            <h1 className="text-2xl sm:text-3xl font-black tracking-tight text-[#1C1917] dark:text-stone-100">
                                {isEdit ? t('temperatures.success_edit_title') : t('temperatures.success_title')}
                            </h1>
                            <p className="text-sm text-stone-500 dark:text-stone-400 mt-1.5">
                                {t('temperatures.success_subtitle')}
                            </p>
                        </div>

                        <div className="rounded-2xl bg-[#FAF8F4] dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-800 p-3.5 text-xs text-stone-600 dark:text-stone-300 space-y-1">
                            <div className="font-bold text-[#1C1917] dark:text-stone-100 text-sm">
                                {selectedStoreLabel} · {checklistDate} · {shift}
                            </div>
                            <div className="inline-flex items-center gap-1.5 text-stone-500 dark:text-stone-400">
                                <Clock size={12} />
                                <span>
                                    {t('temperatures.success_duration')}: {formatTempTime12h(savedEndTime || liveClock)}
                                </span>
                            </div>
                        </div>

                        {/* KPI Summary Grid */}
                        <div className="grid grid-cols-4 gap-2">
                            <div className="rounded-xl bg-white dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-800 py-2.5 px-1">
                                <div className="text-lg font-black tabular-nums text-[#1C1917] dark:text-stone-100">
                                    {stats.score}%
                                </div>
                                <div className="text-[10px] font-bold uppercase text-stone-500 dark:text-stone-400">
                                    {t('temperatures.score_label')}
                                </div>
                            </div>
                            <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 py-2.5 px-1">
                                <div className="text-lg font-black tabular-nums text-emerald-700 dark:text-emerald-300">
                                    {stats.ok}
                                </div>
                                <div className="text-[10px] font-bold uppercase text-emerald-700/80 dark:text-emerald-400">
                                    {t('temperatures.ok_label')}
                                </div>
                            </div>
                            <div className={`rounded-xl border py-2.5 px-1 ${
                                stats.alert > 0
                                    ? 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-800'
                                    : 'bg-stone-50 dark:bg-stone-950 border-stone-200 dark:border-stone-800'
                            }`}>
                                <div className={`text-lg font-black tabular-nums ${
                                    stats.alert > 0 ? 'text-red-700 dark:text-red-300' : 'text-stone-400 dark:text-stone-500'
                                }`}>
                                    {stats.alert}
                                </div>
                                <div className="text-[10px] font-bold uppercase text-stone-500 dark:text-stone-400">
                                    {t('temperatures.alert_label')}
                                </div>
                            </div>
                            <div className="rounded-xl bg-stone-50 dark:bg-stone-950 border border-stone-200 dark:border-stone-800 py-2.5 px-1">
                                <div className="text-lg font-black tabular-nums text-stone-700 dark:text-stone-300">
                                    {stats.na}
                                </div>
                                <div className="text-[10px] font-bold uppercase text-stone-500 dark:text-stone-400">
                                    {t('temperatures.na_label')}
                                </div>
                            </div>
                        </div>

                        {/* Alert Summary List */}
                        {alertItemsSummary.length > 0 && (
                            <div className="text-left rounded-2xl bg-red-50/70 dark:bg-red-950/30 border border-red-200 dark:border-red-800 p-3.5 space-y-2">
                                <div className="flex items-center gap-1.5 text-xs font-bold text-red-700 dark:text-red-300">
                                    <AlertTriangle size={14} className="shrink-0" />
                                    <span>
                                        {t('temperatures.success_alerts_note').replace('{count}', String(alertItemsSummary.length))}
                                    </span>
                                </div>
                                <ul className="space-y-1 text-xs text-red-800 dark:text-red-200 max-h-40 overflow-y-auto">
                                    {alertItemsSummary.map((a, idx) => (
                                        <li key={idx} className="flex items-center justify-between gap-2">
                                            <span className="truncate">
                                                <strong>{a.sectionTitle}:</strong> {a.label}
                                            </span>
                                            <span className="font-black tabular-nums shrink-0">
                                                {a.value}°F ({a.rangeLabel})
                                            </span>
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}

                        {/* Action Buttons */}
                        <div className="space-y-2.5 pt-1">
                            <button
                                type="button"
                                onClick={() => {
                                    if (onSwitchToWeekly) {
                                        onSwitchToWeekly(checklistDate, resolvedStoreId)
                                    } else {
                                        router.push(`/checklists/crear/temperaturas?view=weekly&store=${encodeURIComponent(resolvedStoreId)}&date=${encodeURIComponent(checklistDate)}`)
                                    }
                                }}
                                className="w-full min-h-[46px] px-4 py-2.5 rounded-xl bg-[#B91C1C] hover:bg-[#991B1B] text-white text-sm font-bold flex items-center justify-center gap-2 shadow-xs transition-colors cursor-pointer"
                            >
                                <Table2 size={16} />
                                <span>{t('temperatures.success_weekly_btn')}</span>
                            </button>
                            <div className="grid grid-cols-2 gap-2.5">
                                <button
                                    type="button"
                                    onClick={() => router.push('/checklists')}
                                    className="min-h-[42px] px-3 py-2 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-stone-700 dark:text-stone-200 hover:bg-stone-50 dark:hover:bg-stone-800 text-xs sm:text-sm font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                                >
                                    <ListChecks size={15} />
                                    <span>{t('temperatures.success_list_btn')}</span>
                                </button>
                                <button
                                    type="button"
                                    onClick={() => router.push('/dashboard')}
                                    className="min-h-[42px] px-3 py-2 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-stone-700 dark:text-stone-200 hover:bg-stone-50 dark:hover:bg-stone-800 text-xs sm:text-sm font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                                >
                                    <Home size={15} />
                                    <span>{t('temperatures.success_home_btn')}</span>
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        )
    }

    const filterButtons: Array<{ id: ZoneFilter; label: string; count?: number; isAlert?: boolean }> = [
        { id: 'all', label: t('temperatures.filter_all'), count: stats.total },
        { id: 'pending', label: t('temperatures.filter_pending'), count: stats.pending },
        { id: 'cold', label: t('temperatures.filter_cold'), count: stats.coldCount },
        { id: 'hot', label: t('temperatures.filter_hot'), count: stats.hotCount },
        ...(stats.freezerCount > 0
            ? [{ id: 'freezer' as ZoneFilter, label: t('temperatures.filter_freezer'), count: stats.freezerCount }]
            : []),
        { id: 'alerts', label: t('temperatures.filter_alerts'), count: stats.alert, isAlert: stats.alert > 0 },
    ]

    const firstMissingItem = flatQuestions.find(item => getItemStatus(item) === 'pending')

    return (
        <div className="max-w-4xl mx-auto pb-48 lg:pb-28 space-y-4">
            {/* HERITAGE 1992 HEADER */}
            <header className="relative overflow-hidden rounded-2xl border border-[#E7E2D8] dark:border-stone-800 bg-white dark:bg-stone-900 shadow-xs">
                <div
                    aria-hidden="true"
                    className="h-1 w-full bg-gradient-to-r from-[#B91C1C] via-[#C98A1A] to-[#B91C1C]"
                />
                <div className="px-3.5 py-3 sm:px-5 sm:py-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                        <button
                            type="button"
                            onClick={() => (onBack ? onBack() : router.back())}
                            aria-label={t('temperatures.back')}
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
                                    {t('temperatures.brand_eyebrow')}
                                </span>
                                {isEdit && (
                                    <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                                        {t('temperatures.edit_badge')}
                                    </span>
                                )}
                                {isCached && (
                                    <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-stone-100 dark:bg-stone-800 text-stone-600 dark:text-stone-300 border border-stone-200 dark:border-stone-700">
                                        {t('temperatures.offline_badge')}
                                    </span>
                                )}
                            </div>
                            <h1 className="text-lg sm:text-xl font-bold tracking-tight text-[#1C1917] dark:text-stone-100 truncate">
                                {t('temperatures.title')}
                            </h1>
                            <p className="text-[11px] sm:text-xs text-stone-500 dark:text-stone-400 truncate">
                                {t('temperatures.subtitle')} · {t('temperatures.weekly_equipment_count').replace('{count}', String(sections.length))}
                            </p>
                        </div>
                    </div>

                    {headerTabs && <div className="shrink-0">{headerTabs}</div>}
                </div>
            </header>

            {/* METADATA CARD: Store / Date / AM-PM 1-tap toggle */}
            <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 p-3.5 sm:p-4 shadow-2xs space-y-3">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    {/* Store */}
                    <div className="space-y-1">
                        <label
                            htmlFor="temp-log-store"
                            className="block text-[10px] font-black uppercase tracking-wider text-stone-500 dark:text-stone-400"
                        >
                            {t('temperatures.store_label')} *
                        </label>
                        {isEdit ? (
                            <div className="min-h-[42px] px-3 py-2 rounded-xl bg-[#FAF8F4] dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-700 text-sm font-bold text-[#1C1917] dark:text-stone-100 flex items-center justify-between">
                                <span className="truncate">{selectedStoreLabel || '—'}</span>
                            </div>
                        ) : (
                            <select
                                ref={storeSelectRef}
                                id="temp-log-store"
                                value={resolvedStoreId}
                                onChange={(e) => handleSelectStore(e.target.value)}
                                disabled={storesLoading && availableStores.length === 0}
                                className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-sm font-bold text-[#1C1917] dark:text-stone-100 outline-none focus:border-[#B91C1C] focus:ring-2 focus:ring-[#B91C1C]/15"
                            >
                                <option value="">{t('temperatures.select_store')}</option>
                                {availableStores.map(s => (
                                    <option key={s.id} value={s.id}>
                                        {formatStoreDisplayName(s.name)}
                                    </option>
                                ))}
                            </select>
                        )}
                    </div>

                    {/* Date */}
                    <div className="space-y-1">
                        <label
                            htmlFor="temp-log-date"
                            className="block text-[10px] font-black uppercase tracking-wider text-stone-500 dark:text-stone-400"
                        >
                            {t('temperatures.date_label')} *
                        </label>
                        <input
                            id="temp-log-date"
                            type="date"
                            value={checklistDate}
                            onChange={(e) => setChecklistDate(e.target.value)}
                            className="w-full min-h-[42px] px-3 py-2 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-sm font-bold text-[#1C1917] dark:text-stone-100 outline-none focus:border-[#B91C1C] focus:ring-2 focus:ring-[#B91C1C]/15"
                        />
                    </div>

                    {/* 1-Tap AM / PM Segmented Toggle */}
                    <div className="space-y-1">
                        <span className="block text-[10px] font-black uppercase tracking-wider text-stone-500 dark:text-stone-400">
                            {t('temperatures.shift_label')} *
                        </span>
                        <div className="grid grid-cols-2 p-1 rounded-xl bg-[#F2EDE4] dark:bg-stone-950 border border-[#E7E2D8] dark:border-stone-800 min-h-[42px]">
                            <button
                                type="button"
                                onClick={() => setShift('AM')}
                                className={`rounded-lg text-xs font-bold transition-all cursor-pointer ${
                                    shift === 'AM'
                                        ? 'bg-[#B91C1C] text-white shadow-xs'
                                        : 'text-stone-600 dark:text-stone-400 hover:text-[#1C1917] dark:hover:text-stone-100'
                                }`}
                            >
                                {t('temperatures.shift_am')}
                            </button>
                            <button
                                type="button"
                                onClick={() => setShift('PM')}
                                className={`rounded-lg text-xs font-bold transition-all cursor-pointer ${
                                    shift === 'PM'
                                        ? 'bg-[#B91C1C] text-white shadow-xs'
                                        : 'text-stone-600 dark:text-stone-400 hover:text-[#1C1917] dark:hover:text-stone-100'
                                }`}
                            >
                                {t('temperatures.shift_pm')}
                            </button>
                        </div>
                    </div>
                </div>

                {/* Author micro-line in edit mode */}
                {isEdit && (initialData?.user_name || initialData?.created_by) && (
                    <div className="pt-2 border-t border-stone-100 dark:border-stone-800 text-[11px] text-stone-500 dark:text-stone-400 flex flex-wrap items-center justify-between gap-2">
                        <span>
                            {t('temperatures.weekly_by')}:{' '}
                            <strong className="text-stone-700 dark:text-stone-200">
                                {initialData.user_name || initialData.created_by}
                            </strong>
                        </span>
                        <span className="tabular-nums">
                            {formatTempTime12h(initialData.end_time || initialData.start_time)}
                        </span>
                    </div>
                )}
            </div>

            {/* DUPLICATE LOG WARNING BANNER (Create Mode) */}
            {!isEdit && duplicateLog && (
                <div className="rounded-2xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/35 px-4 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
                    <div className="flex items-start gap-2.5 min-w-0">
                        <AlertTriangle size={18} className="text-amber-700 dark:text-amber-400 shrink-0 mt-0.5" />
                        <div className="min-w-0">
                            <div className="text-xs sm:text-sm font-bold text-amber-900 dark:text-amber-200">
                                {t('temperatures.duplicate_title').replace('{shift}', shift)}
                            </div>
                            <div className="text-xs text-amber-800 dark:text-amber-300/90 mt-0.5">
                                {t('temperatures.duplicate_desc')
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
                        <span>{t('temperatures.duplicate_view')}</span>
                        <ExternalLink size={13} />
                    </button>
                </div>
            )}

            {/* DRAFT RESTORED BANNER */}
            {draftRestoredBanner && (
                <div className="rounded-2xl border border-[#C98A1A]/40 bg-[#FAF8F4] dark:bg-stone-900 px-4 py-2.5 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 text-xs font-bold text-[#1C1917] dark:text-stone-200">
                        <Save size={14} className="text-[#C98A1A] shrink-0" />
                        <span>{t('temperatures.draft_restored')}</span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                        <button
                            type="button"
                            onClick={handleClearDraft}
                            className="px-2.5 py-1 rounded-lg bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-[11px] font-bold text-stone-700 dark:text-stone-300 hover:bg-red-50 hover:text-red-700 hover:border-red-300 transition-colors cursor-pointer"
                        >
                            {t('temperatures.draft_clear')}
                        </button>
                        <button
                            type="button"
                            onClick={() => setDraftRestoredBanner(false)}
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
                                {stats.captured}/{stats.total}
                            </span>
                            <span className="text-[11px] font-bold uppercase tracking-wide text-stone-500 dark:text-stone-400 truncate">
                                {t('temperatures.captured_label')}
                            </span>
                            <span className={`px-2 py-0.5 rounded-full text-[11px] font-black tabular-nums ${
                                stats.alert > 0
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

                    {/* Progress bar */}
                    <div className="h-2 w-full rounded-full bg-stone-100 dark:bg-stone-800 overflow-hidden">
                        <div
                            className={`h-full rounded-full transition-all duration-300 ${
                                stats.pending === 0 && stats.alert === 0
                                    ? 'bg-emerald-600'
                                    : stats.alert > 0
                                      ? 'bg-[#B91C1C]'
                                      : 'bg-[#C98A1A]'
                            }`}
                            style={{ width: `${progressPct}%` }}
                        />
                    </div>

                    {/* Counters row */}
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-bold">
                        <div className="flex items-center gap-3 tabular-nums">
                            <span className="text-emerald-700 dark:text-emerald-400">
                                {t('temperatures.ok_label')}: {stats.ok}
                            </span>
                            <span className={stats.alert > 0 ? 'text-red-600 dark:text-red-400' : 'text-stone-400 dark:text-stone-500'}>
                                {t('temperatures.alert_label')}: {stats.alert}
                            </span>
                            <span className="text-stone-600 dark:text-stone-300">
                                {t('temperatures.na_label')}: {stats.na}
                            </span>
                            <span className={stats.pending > 0 ? 'text-[#C98A1A] dark:text-amber-400' : 'text-stone-400 dark:text-stone-500'}>
                                {t('temperatures.pending_label')}: {stats.pending}
                            </span>
                        </div>
                    </div>
                </div>

                {/* Horizontal scrollable zone filter pills */}
                <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar">
                    {filterButtons.map(btn => {
                        const isActive = zoneFilter === btn.id
                        return (
                            <button
                                key={btn.id}
                                type="button"
                                onClick={() => setZoneFilter(btn.id)}
                                className={`shrink-0 min-h-[34px] px-3 py-1 rounded-full text-xs font-bold border transition-all inline-flex items-center gap-1.5 cursor-pointer ${
                                    isActive
                                        ? btn.isAlert
                                            ? 'bg-red-700 border-red-700 text-white shadow-xs'
                                            : 'bg-[#B91C1C] border-[#B91C1C] text-white shadow-xs'
                                        : btn.isAlert
                                          ? 'bg-red-50 dark:bg-red-950/40 border-red-300 dark:border-red-700 text-red-700 dark:text-red-300'
                                          : 'bg-white dark:bg-stone-900 border-[#E7E2D8] dark:border-stone-700 text-stone-700 dark:text-stone-300 hover:bg-stone-50 dark:hover:bg-stone-800'
                                }`}
                            >
                                <span>{btn.label}</span>
                                {btn.count !== undefined && (
                                    <span className={`px-1.5 py-0.2 rounded-full text-[10px] tabular-nums ${
                                        isActive
                                            ? 'bg-white/20 text-white'
                                            : 'bg-stone-100 dark:bg-stone-800 text-stone-600 dark:text-stone-300'
                                    }`}>
                                        {btn.count}
                                    </span>
                                )}
                            </button>
                        )
                    })}
                </div>
            </div>

            {/* EQUIPMENT CARDS */}
            <form onSubmit={handleSubmit} className="space-y-4">
                {visibleSections.length === 0 ? (
                    <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 p-8 text-center space-y-3">
                        <CheckCircle2 size={32} className="mx-auto text-emerald-500" />
                        <h3 className="text-sm font-bold text-[#1C1917] dark:text-stone-100">
                            {t('temperatures.empty_filter_title')}
                        </h3>
                        <p className="text-xs text-stone-500 dark:text-stone-400">
                            {t('temperatures.empty_filter_desc')}
                        </p>
                        <button
                            type="button"
                            onClick={() => setZoneFilter('all')}
                            className="min-h-[38px] px-4 py-1.5 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-xs font-bold text-[#1C1917] dark:text-stone-100 hover:bg-stone-50 cursor-pointer"
                        >
                            {t('temperatures.show_all')}
                        </button>
                    </div>
                ) : (
                    visibleSections.map(sec => {
                        const secId = String(sec.id)
                        const secItems = flatQuestions.filter(q => q.sectionId === secId)
                        const primaryZone: TemperatureZoneType = secItems[0]?.zone || 'cold'
                        const primaryRange = secItems[0]?.rangeLabel || (primaryZone === 'hot' ? '≥ 140°F' : primaryZone === 'freezer' ? '≤ 32°F' : '≤ 40°F')

                        let secCaptured = 0
                        let secAlerts = 0
                        let secNA = 0
                        let secHasHotAlert = false
                        for (const item of secItems) {
                            const st = getItemStatus(item)
                            if (st !== 'pending') secCaptured++
                            if (st === 'alert') {
                                secAlerts++
                                if (item.zone === 'hot') secHasHotAlert = true
                            }
                            if (st === 'na') secNA++
                        }

                        const secNotes = equipmentNotes[secId] || ''
                        const secPhotos = equipmentPhotos[secId] || []
                        const isUploading = Boolean(uploadingBySec[secId])
                        const secPhotoError = photoErrorBySec[secId]
                        const shouldAutoExpand =
                            secAlerts > 0 || secNA > 0 || secNotes.trim().length > 0 || secPhotos.length > 0
                        const isNotesOpen =
                            manualNotesOpen[secId] !== undefined ? manualNotesOpen[secId] : shouldAutoExpand
                        const isPulsed = pulsedSectionId === secId

                        const correctiveChips =
                            secAlerts > 0
                                ? secHasHotAlert || primaryZone === 'hot'
                                    ? [
                                          t('temperatures.chip_hot_1'),
                                          t('temperatures.chip_hot_2'),
                                          t('temperatures.chip_hot_3'),
                                          t('temperatures.chip_hot_4'),
                                      ]
                                    : [
                                          t('temperatures.chip_cold_1'),
                                          t('temperatures.chip_cold_2'),
                                          t('temperatures.chip_cold_3'),
                                          t('temperatures.chip_cold_4'),
                                      ]
                                : secNA > 0
                                  ? [
                                        t('temperatures.chip_na_1'),
                                        t('temperatures.chip_na_2'),
                                        t('temperatures.chip_na_3'),
                                    ]
                                  : primaryZone === 'hot'
                                    ? [
                                          t('temperatures.chip_hot_1'),
                                          t('temperatures.chip_hot_2'),
                                          t('temperatures.chip_hot_3'),
                                          t('temperatures.chip_hot_4'),
                                      ]
                                    : [
                                          t('temperatures.chip_cold_1'),
                                          t('temperatures.chip_cold_2'),
                                          t('temperatures.chip_cold_3'),
                                          t('temperatures.chip_cold_4'),
                                      ]

                        return (
                            <section
                                key={secId}
                                id={`temp-section-${secId}`}
                                className={`bg-white dark:bg-stone-900 rounded-2xl border overflow-hidden shadow-2xs transition-all scroll-mt-44 ${
                                    isPulsed
                                        ? 'border-[#B91C1C] ring-2 ring-[#B91C1C]/40 animate-pulse'
                                        : secAlerts > 0
                                          ? 'border-red-300 dark:border-red-800'
                                          : secCaptured === secItems.length && secItems.length > 0
                                            ? 'border-emerald-200 dark:border-emerald-900/70'
                                            : 'border-[#E7E2D8] dark:border-stone-800'
                                }`}
                            >
                                {/* Equipment Card Header */}
                                <div className="px-3.5 py-2.5 sm:px-4 bg-[#FAF8F4] dark:bg-stone-950 border-b border-[#E7E2D8] dark:border-stone-800 flex items-center justify-between gap-2">
                                    <div className="flex items-center gap-2 min-w-0">
                                        <div className={`w-8 h-8 rounded-xl border flex items-center justify-center shrink-0 ${getZoneBadgeClasses(primaryZone)}`}>
                                            {renderZoneIcon(primaryZone, 16)}
                                        </div>
                                        <div className="min-w-0">
                                            <h2 className="text-xs sm:text-sm font-black uppercase tracking-wide text-[#1C1917] dark:text-stone-100 truncate">
                                                {sec.title}
                                            </h2>
                                            <div className="flex items-center gap-1.5 mt-0.5">
                                                <span className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold border ${getZoneBadgeClasses(primaryZone)}`}>
                                                    {primaryRange}
                                                </span>
                                                <span className="text-[10px] font-semibold text-stone-500 dark:text-stone-400">
                                                    {primaryZone === 'freezer'
                                                        ? t('temperatures.zone_freezer')
                                                        : primaryZone === 'cold'
                                                          ? t('temperatures.zone_cold')
                                                          : t('temperatures.zone_hot')}
                                                </span>
                                            </div>
                                        </div>
                                    </div>

                                    <span className={`shrink-0 px-2.5 py-1 rounded-full text-[11px] font-black tabular-nums border ${
                                        secAlerts > 0
                                            ? 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-800'
                                            : secCaptured === secItems.length && secItems.length > 0
                                              ? secNA > 0 && secCaptured === secNA
                                                  ? 'bg-stone-100 text-stone-600 border-stone-300 dark:bg-stone-800 dark:text-stone-300 dark:border-stone-700'
                                                  : 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800'
                                              : 'bg-white text-stone-600 border-[#E7E2D8] dark:bg-stone-900 dark:text-stone-300 dark:border-stone-700'
                                    }`}>
                                        {secCaptured}/{secItems.length}
                                    </span>
                                </div>

                                {/* Equipment Item Rows */}
                                <div className="divide-y divide-stone-100 dark:divide-stone-800/80">
                                    {secItems.map(item => {
                                        const val = values[item.qId]
                                        const status = getItemStatus(item)
                                        const isNA = val === 'NA'
                                        const displayInput = isNA
                                            ? ''
                                            : rawInputs[item.qId] !== undefined
                                              ? rawInputs[item.qId]
                                              : typeof val === 'number' && Number.isFinite(val)
                                                ? String(val)
                                                : ''
                                        const stamp = checkedAt[item.qId]
                                        const sanityWarn = getTempSanityWarning(val, item.zone)

                                        return (
                                            <div
                                                key={item.qId}
                                                data-temp-qid={item.qId}
                                                className={`p-3 sm:p-3.5 space-y-2.5 transition-colors ${
                                                    status === 'ok'
                                                        ? 'bg-emerald-50/35 dark:bg-emerald-950/15'
                                                        : status === 'alert'
                                                          ? 'bg-red-50/45 dark:bg-red-950/20'
                                                          : status === 'na'
                                                            ? 'bg-stone-50/80 dark:bg-stone-950/40'
                                                            : 'bg-white dark:bg-stone-900'
                                                }`}
                                            >
                                                {/* Row Header: label + timestamp + status pill */}
                                                <div className="flex items-start sm:items-center justify-between gap-2">
                                                    <div className="min-w-0 flex-1">
                                                        <div className="text-sm font-bold text-[#1C1917] dark:text-stone-100 leading-snug">
                                                            {item.label}
                                                        </div>
                                                        {stamp && (
                                                            <div className="inline-flex items-center gap-1 text-[10px] font-semibold text-stone-500 dark:text-stone-400 tabular-nums mt-0.5">
                                                                <Clock size={10} />
                                                                <span>{formatTempTime12h(stamp)}</span>
                                                            </div>
                                                        )}
                                                    </div>

                                                    <span className={`shrink-0 px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wide border ${
                                                        status === 'ok'
                                                            ? 'bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800'
                                                            : status === 'alert'
                                                              ? 'bg-red-100 text-red-800 border-red-300 dark:bg-red-950/60 dark:text-red-300 dark:border-red-800'
                                                              : status === 'na'
                                                                ? 'bg-stone-200 text-stone-700 border-stone-300 dark:bg-stone-800 dark:text-stone-300 dark:border-stone-700'
                                                                : 'bg-stone-50 text-stone-400 border-stone-200 dark:bg-stone-900 dark:text-stone-500 dark:border-stone-700'
                                                    }`}>
                                                        {status === 'ok'
                                                            ? t('temperatures.status_ok')
                                                            : status === 'alert'
                                                              ? t('temperatures.status_alert')
                                                              : status === 'na'
                                                                ? t('temperatures.na_short')
                                                                : t('temperatures.status_pending')}
                                                    </span>
                                                </div>

                                                {/* Controls: 4 Quick Presets + Tactile Stepper + N/A Toggle */}
                                                <div className="flex flex-col md:flex-row md:items-center gap-2">
                                                    {/* 4 Quick-Tap Preset Chips */}
                                                    <div className="grid grid-cols-4 gap-1.5 md:w-[252px] shrink-0">
                                                        {item.presets.map(preset => {
                                                            const isPresetActive =
                                                                typeof val === 'number' && val === preset
                                                            return (
                                                                <button
                                                                    key={preset}
                                                                    type="button"
                                                                    onClick={() =>
                                                                        setReadingValue(item.qId, item.sectionId, preset)
                                                                    }
                                                                    className={`min-h-[40px] rounded-xl border text-xs font-black tabular-nums transition-all active:scale-95 cursor-pointer ${
                                                                        isPresetActive
                                                                            ? getActivePresetClasses(item.zone)
                                                                            : 'bg-white dark:bg-stone-950 border-stone-300 dark:border-stone-700 text-stone-700 dark:text-stone-200 hover:bg-stone-100 dark:hover:bg-stone-800'
                                                                    }`}
                                                                >
                                                                    {preset}°
                                                                </button>
                                                            )
                                                        })}
                                                    </div>

                                                    {/* Tactile - / decimal input / + Stepper + N/A toggle */}
                                                    <div className="flex items-center gap-1.5 flex-1">
                                                        <button
                                                            type="button"
                                                            onClick={() => handleStep(item, -1)}
                                                            aria-label={t('temperatures.step_minus_aria')}
                                                            className="min-w-[44px] min-h-[44px] rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 text-stone-800 dark:text-stone-100 flex items-center justify-center active:scale-95 transition-all cursor-pointer"
                                                        >
                                                            <Minus size={18} />
                                                        </button>

                                                        <div className="relative flex-1 min-w-[76px]">
                                                            <input
                                                                ref={(el) => {
                                                                    inputRefs.current[item.qId] = el
                                                                }}
                                                                type="text"
                                                                inputMode="decimal"
                                                                enterKeyHint="next"
                                                                value={displayInput}
                                                                onChange={(e) => handleManualChange(item, e.target.value)}
                                                                onBlur={() => handleManualBlur(item)}
                                                                onKeyDown={(e) => handleInputKeyDown(e, item)}
                                                                placeholder={isNA ? t('temperatures.na_short') : t('temperatures.input_placeholder')}
                                                                aria-label={item.label}
                                                                className={`w-full min-h-[44px] pl-3 pr-7 rounded-xl border text-center text-lg font-black tabular-nums outline-none transition-all ${
                                                                    status === 'ok'
                                                                        ? 'bg-white dark:bg-stone-950 border-emerald-400 dark:border-emerald-700 text-emerald-800 dark:text-emerald-300 focus:ring-2 focus:ring-emerald-200'
                                                                        : status === 'alert'
                                                                          ? 'bg-white dark:bg-stone-950 border-red-400 dark:border-red-700 text-red-700 dark:text-red-300 focus:ring-2 focus:ring-red-200'
                                                                          : status === 'na'
                                                                            ? 'bg-stone-100 dark:bg-stone-800 border-stone-300 dark:border-stone-700 text-stone-500 dark:text-stone-400 italic placeholder:text-stone-500'
                                                                            : 'bg-white dark:bg-stone-950 border-stone-300 dark:border-stone-700 text-[#1C1917] dark:text-stone-100 focus:border-[#B91C1C] focus:ring-2 focus:ring-[#B91C1C]/15'
                                                                }`}
                                                            />
                                                            {!isNA && (
                                                                <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-bold text-stone-400 dark:text-stone-500">
                                                                    °F
                                                                </span>
                                                            )}
                                                        </div>

                                                        <button
                                                            type="button"
                                                            onClick={() => handleStep(item, 1)}
                                                            aria-label={t('temperatures.step_plus_aria')}
                                                            className="min-w-[44px] min-h-[44px] rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 hover:bg-stone-100 dark:hover:bg-stone-800 text-stone-800 dark:text-stone-100 flex items-center justify-center active:scale-95 transition-all cursor-pointer"
                                                        >
                                                            <Plus size={18} />
                                                        </button>

                                                        <button
                                                            type="button"
                                                            onClick={() => handleToggleNA(item)}
                                                            title={t('temperatures.na_hint')}
                                                            aria-pressed={isNA}
                                                            className={`min-w-[56px] min-h-[44px] px-2.5 rounded-xl border text-xs font-black uppercase tracking-wide transition-all active:scale-95 cursor-pointer shrink-0 ${
                                                                isNA
                                                                    ? 'bg-stone-700 dark:bg-stone-200 border-stone-700 dark:border-stone-200 text-white dark:text-stone-900 shadow-xs'
                                                                    : 'bg-white dark:bg-stone-950 border-stone-300 dark:border-stone-700 text-stone-600 dark:text-stone-300 hover:bg-stone-100 dark:hover:bg-stone-800'
                                                            }`}
                                                        >
                                                            {t('temperatures.na_short')}
                                                        </button>
                                                    </div>
                                                </div>

                                                {/* Sanity warning inline hint */}
                                                {sanityWarn && (
                                                    <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-700 text-[11px] font-semibold text-amber-900 dark:text-amber-200">
                                                        <span className="inline-flex items-center gap-1.5">
                                                            <AlertTriangle size={13} className="text-amber-600 dark:text-amber-400 shrink-0" />
                                                            <span>
                                                                {sanityWarn === 'hot_too_low'
                                                                    ? t('temperatures.sanity_hot_low')
                                                                    : t('temperatures.sanity_cold_high')}
                                                            </span>
                                                        </span>
                                                        {sanityWarn === 'hot_too_low' && (
                                                            <button
                                                                type="button"
                                                                onClick={() => setReadingValue(item.qId, item.sectionId, 'NA')}
                                                                className="px-2.5 py-1 rounded-lg bg-white dark:bg-stone-900 border border-amber-400 dark:border-amber-600 text-[10px] font-black uppercase text-amber-900 dark:text-amber-200 hover:bg-amber-100 cursor-pointer shrink-0"
                                                            >
                                                                {t('temperatures.na_short')}
                                                            </button>
                                                        )}
                                                    </div>
                                                )}
                                            </div>
                                        )
                                    })}
                                </div>

                                {/* Per-equipment NOTAS & optional Camera Photo footer */}
                                <div className={`border-t px-3.5 py-2.5 sm:px-4 ${
                                    secAlerts > 0
                                        ? 'border-red-200 dark:border-red-900 bg-red-50/40 dark:bg-red-950/20'
                                        : secNA > 0
                                          ? 'border-amber-200 dark:border-amber-900/60 bg-amber-50/30 dark:bg-amber-950/15'
                                          : 'border-stone-100 dark:border-stone-800 bg-[#FAF8F4]/60 dark:bg-stone-950/40'
                                }`}>
                                    <button
                                        type="button"
                                        onClick={() =>
                                            setManualNotesOpen(prev => ({
                                                ...prev,
                                                [secId]: !isNotesOpen,
                                            }))
                                        }
                                        className="w-full flex items-center justify-between gap-2 text-xs font-bold text-stone-700 dark:text-stone-300 hover:text-[#1C1917] dark:hover:text-white cursor-pointer"
                                    >
                                        <span className="inline-flex items-center gap-1.5">
                                            {secAlerts > 0 && (
                                                <AlertTriangle size={13} className="text-red-600 dark:text-red-400 shrink-0" />
                                            )}
                                            <span className={secAlerts > 0 ? 'text-red-700 dark:text-red-300' : ''}>
                                                {isNotesOpen
                                                    ? t('temperatures.notes_title')
                                                    : t('temperatures.notes_add')}
                                            </span>
                                            {secNotes.trim().length > 0 && !isNotesOpen && (
                                                <span className="w-2 h-2 rounded-full bg-[#C98A1A]" />
                                            )}
                                            {secPhotos.length > 0 && (
                                                <span className="px-1.5 py-0.2 rounded-full bg-stone-200 dark:bg-stone-800 text-[10px] font-black tabular-nums">
                                                    {secPhotos.length}
                                                </span>
                                            )}
                                        </span>
                                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-stone-500 dark:text-stone-400">
                                            {isNotesOpen ? (
                                                <>
                                                    <span className="hidden sm:inline">{t('temperatures.notes_hide')}</span>
                                                    <ChevronUp size={15} />
                                                </>
                                            ) : (
                                                <ChevronDown size={15} />
                                            )}
                                        </span>
                                    </button>

                                    {isNotesOpen && (
                                        <div className="mt-2.5 space-y-2.5">
                                            {secAlerts > 0 && (
                                                <p className="text-[11px] font-bold text-red-700 dark:text-red-300">
                                                    {t('temperatures.notes_alert_prompt')}
                                                </p>
                                            )}
                                            {secAlerts === 0 && secNA > 0 && (
                                                <p className="text-[11px] font-semibold text-amber-800 dark:text-amber-300">
                                                    {t('temperatures.notes_na_prompt')}
                                                </p>
                                            )}

                                            {/* 1-tap corrective action quick chips */}
                                            <div className="flex flex-wrap gap-1.5">
                                                {correctiveChips.map((chip, idx) => (
                                                    <button
                                                        key={idx}
                                                        type="button"
                                                        onClick={() => handleAppendChip(secId, chip)}
                                                        className={`px-2.5 py-1 rounded-full border text-[11px] font-semibold transition-colors cursor-pointer ${
                                                            secAlerts > 0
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
                                                value={secNotes}
                                                onChange={(e) =>
                                                    setEquipmentNotes(prev => ({
                                                        ...prev,
                                                        [secId]: e.target.value,
                                                    }))
                                                }
                                                placeholder={t('temperatures.notes_placeholder')}
                                                className="w-full px-3 py-2 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-xs sm:text-sm text-[#1C1917] dark:text-stone-100 outline-none focus:border-[#B91C1C] focus:ring-2 focus:ring-[#B91C1C]/15 resize-none"
                                            />

                                            {/* Optional Camera Photo Controls + Thumbnails */}
                                            <div className="flex flex-wrap items-center gap-2">
                                                <input
                                                    ref={(el) => {
                                                        fileInputRefs.current[secId] = el
                                                    }}
                                                    type="file"
                                                    accept="image/*"
                                                    capture="environment"
                                                    multiple
                                                    className="hidden"
                                                    onChange={(e) => {
                                                        const files = e.target.files
                                                        handleSectionPhotoUpload(secId, files)
                                                        e.target.value = ''
                                                    }}
                                                />
                                                <button
                                                    type="button"
                                                    disabled={isUploading}
                                                    onClick={() => fileInputRefs.current[secId]?.click()}
                                                    className="min-h-[38px] px-3 py-1.5 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-xs font-bold text-stone-700 dark:text-stone-200 hover:bg-stone-50 dark:hover:bg-stone-800 disabled:opacity-60 inline-flex items-center gap-1.5 cursor-pointer"
                                                >
                                                    {isUploading ? (
                                                        <>
                                                            <Loader2 size={14} className="animate-spin text-[#B91C1C]" />
                                                            <span>{t('temperatures.photo_uploading')}</span>
                                                        </>
                                                    ) : (
                                                        <>
                                                            <Camera size={14} className="text-[#B91C1C]" />
                                                            <span>{t('temperatures.photo_add')}</span>
                                                        </>
                                                    )}
                                                </button>

                                                {secPhotos.map((url, pIdx) => (
                                                    <div key={`${secId}-photo-${pIdx}`} className="relative group">
                                                        <button
                                                            type="button"
                                                            onClick={() => openPhotoViewer(secPhotos, pIdx)}
                                                            className="block w-14 h-14 rounded-xl overflow-hidden border border-stone-300 dark:border-stone-700 bg-stone-100 dark:bg-stone-800 cursor-pointer"
                                                        >
                                                            <img
                                                                src={url}
                                                                alt={`${sec.title} ${pIdx + 1}`}
                                                                className="w-full h-full object-cover"
                                                            />
                                                        </button>
                                                        <button
                                                            type="button"
                                                            aria-label={t('temperatures.photo_remove_aria')}
                                                            onClick={() => handleRemovePhoto(secId, pIdx)}
                                                            className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-red-600 text-white flex items-center justify-center shadow-xs hover:bg-red-700 cursor-pointer"
                                                        >
                                                            <Trash2 size={10} />
                                                        </button>
                                                    </div>
                                                ))}
                                            </div>

                                            {secPhotoError && (
                                                <p className="text-[11px] font-bold text-red-600 dark:text-red-400">
                                                    {secPhotoError}
                                                </p>
                                            )}
                                        </div>
                                    )}
                                </div>
                            </section>
                        )
                    })
                )}

                {/* GENERAL REMARKS */}
                <div className="bg-white dark:bg-stone-900 rounded-2xl border border-[#E7E2D8] dark:border-stone-800 p-4 shadow-2xs space-y-2">
                    <label
                        htmlFor="temp-log-general-notes"
                        className="block text-[10px] font-black uppercase tracking-wider text-stone-500 dark:text-stone-400"
                    >
                        {t('temperatures.general_notes_label')}
                    </label>
                    <textarea
                        id="temp-log-general-notes"
                        rows={3}
                        value={comments}
                        onChange={(e) => setComments(e.target.value)}
                        placeholder={t('temperatures.general_notes_placeholder')}
                        className="w-full px-3.5 py-2.5 rounded-xl bg-white dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-sm text-[#1C1917] dark:text-stone-100 outline-none focus:border-[#B91C1C] focus:ring-2 focus:ring-[#B91C1C]/15 resize-none"
                    />
                </div>
            </form>

            {/* STICKY BOTTOM ACTION BAR (positioned cleanly above BottomTabBar on mobile) */}
            <div className="fixed bottom-[calc(80px+env(safe-area-inset-bottom))] lg:bottom-4 left-0 right-0 z-30 px-3 sm:px-4 pointer-events-none">
                <div className="max-w-4xl mx-auto pointer-events-auto rounded-2xl border border-[#E7E2D8] dark:border-stone-700 bg-white/95 dark:bg-stone-900/95 backdrop-blur-md shadow-lg p-2.5 sm:p-3 flex items-center gap-2">
                    {firstMissingItem && (
                        <button
                            type="button"
                            onClick={focusFirstMissing}
                            className="flex-1 sm:flex-none min-h-[44px] px-3 sm:px-4 py-2 rounded-xl bg-[#FAF8F4] dark:bg-stone-950 border border-stone-300 dark:border-stone-700 text-xs sm:text-sm font-bold text-[#1C1917] dark:text-stone-100 hover:bg-stone-100 dark:hover:bg-stone-800 transition-colors cursor-pointer whitespace-nowrap truncate"
                        >
                            {t('temperatures.next_missing')} ({stats.pending})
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
                                <span>{t('temperatures.saving')}</span>
                            </>
                        ) : (
                            <>
                                <Save size={16} />
                                <span>
                                    {isEdit ? t('temperatures.save_changes') : t('temperatures.save_log')}
                                </span>
                            </>
                        )}
                    </button>
                </div>
            </div>

            {/* FULLSCREEN PHOTO VIEWER */}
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
