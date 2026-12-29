'use client'

/**
 * @module components/ChecklistReviewModal
 * @description Modal unificado de auditoría, revisión, seguimiento de correcciones de sucursal y comentarios
 *              para inspecciones de supervisor (`/inspecciones`) y checklists de asistentes/managers de Tacos Gavilan.
 * @businessRules
 * - **Inspecciones de Supervisor (`type === 'supervisor'`)**:
 *   * Hidrata el detalle completo bajo demanda vía `GET /api/inspections/[id]` (`answers`, `photos`, `correction_photos`,
 *     `findings`, `comments` y `permissions` reales calculados en servidor), reseteando el estado al cambiar de registro.
 *   * RBAC estricto anti auto-aprobación: un supervisor NUNCA puede aprobar/rechazar su propia inspección y un manager
 *     NUNCA puede aprobar/rechazar la inspección de su supervisor.
 *   * Flujo de Corrección de Tienda (Regla #3): cuando `correction_status === 'action_required'`, el gerente de la sucursal
 *     (o admin/regional_manager) sube notas y fotos de corrección vía `PATCH /api/inspections/[id]` (`action: 'submit_correction'`);
 *     cuando pasa a `'corrected'`, admin/regional_manager/otro supervisor puede `Verificar y Cerrar` o `Rechazar` con motivo inline.
 *   * Comentarios y estatus se persisten mediante `PATCH /api/inspections/[id]` (atribución estricta desde sesión).
 * - **Checklists de Asistentes y Managers (`type !== 'supervisor'`)**:
 *   * Mantiene 100% compatibilidad de lectura, calificación (usando `getRawNumericValue` para temperaturas/sobrantes),
 *     aprobación/rechazo y chat de seguimiento.
 * - Semáforo unificado `87 / 70` (`getInspectionScoreStyles`), fechas/horas `America/Los_Angeles`, 100% bilingüe (`es`/`en`),
 *   estándar visual nativo SM TEG (claro limpio + `dark:*`, sin `bg-slate-900` en modo claro, sin adornos AI ni diálogos bloqueantes).
 * @dataFlow
 * - `app/inspecciones/page.tsx` / `app/checklists/page.tsx` / `app/checklists-manager/page.tsx` -> `ChecklistReviewModal`
 *   -> `GET/PATCH /api/inspections/[id]` (supervisor) o Supabase (`assistant_checklists`/`manager_checklists`) -> `onUpdate`/`onStatusUpdate`.
 * @notes
 * - [2026-12-03] Optimización móvil integral: bloqueo de scroll del `body` + `data-bc-fullscreen-modal`, `h-[100dvh]`
 *   + safe-area top, 3ª pestaña nativa `Chat (N)` en `< sm` (ocultando FAB y drawer flotante en móvil para evitar colisiones
 *   con el footer y el teclado), skeleton de carga en secciones para evitar flash de `N/A`, `grid-cols-2` legible en resumen
 *   de 8 secciones, impresión accesible en móvil, inputs `text-base sm:text-sm` (cero auto-zoom iOS) y botón eliminar foto `w-7 h-7` sin recorte.
 * - [2026-12-29] Temperaturas v2: resolución prioritaria con `resolveTemperatureReading` (cero colisión Refri 4/5 y Vaporera 2/6,
 *   compatibilidad legacy v1 y aliases), `isFinding` estricto solo en `status === 'alert'`, `finalScore` vía `computeTemperatureStats`
 *   excluyendo `N/A`, badges de umbral en encabezados, pill `checked_at` (12h LA), notas (`__equipment_notes`) y fotos (`__question_photos`) por equipo.
 */

import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react'
import Link from 'next/link'
import {
  AlertCircle,
  Award,
  Camera,
  Car,
  Check,
  CheckCircle,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Filter,
  Image as ImageIcon,
  Loader2,
  MessageSquare,
  Moon,
  Printer,
  Send,
  Star,
  Store,
  Sunrise,
  Thermometer,
  Upload,
  User,
  Wrench,
  X,
  XCircle,
} from 'lucide-react'
import { formatTimeLA } from '@/lib/checklistPermissions'
import { getManagerQuestionText, getAssistantQuestionText } from '@/lib/legacyQuestions'
import { getSupabaseClient, formatStoreName } from '@/lib/supabase'
import { useDynamicChecklist } from '@/hooks/useDynamicChecklist'
import { useLanguage } from '@/lib/i18n'
import { calculateInspectionScore, getNumericValue, getRawNumericValue } from '@/lib/scoreCalculator'
import { type TemperatureZoneType } from '@/lib/checklistValidators'
import {
  computeEquipmentTemperatureStats,
  formatTempTime12h,
  resolveEquipmentNotesMap,
  resolveEquipmentPhotosMap,
  resolveEquipmentReading,
  type ResolvedEquipmentReading,
  type TempReadingStatus,
} from '@/lib/temperature-helpers'
import {
  computeAssistantScore,
  resolveAssistantAnswer,
  resolveAssistantItemComments,
  resolveAssistantItemPhotos,
  type AssistantChecklistKind,
} from '@/lib/assistant-checklist-helpers'
import { AnswerDisplay } from '@/components/checklists/AnswerDisplay'
import { ImageViewer } from '@/components/checklists/ImageViewer'
import SurpriseLoader from '@/components/SurpriseLoader'
import { getEmbeddableImageUrl } from '@/lib/imageUtils'
import { uploadPhotos } from '@/lib/uploadPhotos'
import {
  calculateInspectionDuration,
  canApproveSupervisorInspection,
  extractQuestionCommentAndPhotos,
  formatInspectionDate,
  formatInspectionTime12h,
  getInspectionScoreStyles,
  getLABusinessDateISO,
  isAnswerNA,
  normalizeInspectionRole,
  parseRawAnswers,
  resolveSupervisorUnifiedStatus,
} from '@/lib/inspection-helpers'
import '@/app/checklists/checklists.css'

export interface ChecklistReviewModalProps {
  isOpen: boolean
  onClose: () => void
  checklist: any
  currentUser: {
    id: string | number
    role: string
    name?: string
    full_name?: string
    email?: string
    store_id?: string | number | null
    store_scope?: string | string[] | null
  }
  onUpdate?: () => void
  onStatusUpdate?: () => void
  type?: string
}

interface SupervisorPermissions {
  canApproveStatus: boolean
  canSubmitCorrection: boolean
  canDelete: boolean
  canEdit: boolean
}

interface RenderedSectionItem {
  question: any
  qIdx: number
  value: any
  comment: string
  photos: string[]
  isFinding: boolean
  isNA: boolean
  checkedAt?: string | null
  tempStatus?: TempReadingStatus
}

interface RenderedSectionGroup {
  section: any
  items: RenderedSectionItem[]
  sectionAvg: number | null
  findingsInSection: number
  tempZones?: TemperatureZoneType[]
  equipmentNote?: string
  equipmentPhotos?: string[]
  tempReading?: ResolvedEquipmentReading
}

const ASSISTANT_FIVE_TYPES: ReadonlySet<string> = new Set([
  'daily',
  'sobrante',
  'recorrido',
  'cierre',
  'apertura',
])

const TYPE_THEMES: Record<string, { icon: any; labelEs: string; labelEn: string }> = {
  temperaturas: { icon: Thermometer, labelEs: 'Control de Temperaturas', labelEn: 'Temperature Control' },
  daily: { icon: ClipboardCheck, labelEs: 'Checklist Diario', labelEn: 'Daily Checklist' },
  apertura: { icon: Sunrise, labelEs: 'Checklist de Apertura', labelEn: 'Opening Checklist' },
  cierre: { icon: Moon, labelEs: 'Checklist de Cierre', labelEn: 'Closing Checklist' },
  recorrido: { icon: Store, labelEs: 'Recorrido de Tienda', labelEn: 'Store Walkthrough' },
  sobrante: { icon: Award, labelEs: 'Producto Sobrante', labelEn: 'Leftover Product' },
  manager: { icon: User, labelEs: 'Checklist de Manager', labelEn: 'Manager Checklist' },
  supervisor: { icon: Star, labelEs: 'Inspección de Supervisor', labelEn: 'Supervisor Inspection' },
}

const STATUS_BADGES: Record<string, { className: string; icon: any; i18nKey: string }> = {
  pendiente: {
    className:
      'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800',
    icon: Clock,
    i18nKey: 'status.pendiente',
  },
  aprobado: {
    className:
      'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800',
    icon: CheckCircle,
    i18nKey: 'status.aprobado',
  },
  rechazado: {
    className: 'bg-red-50 text-red-800 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-800',
    icon: XCircle,
    i18nKey: 'status.rechazado',
  },
  cerrado: {
    className:
      'bg-slate-100 text-slate-800 border-slate-300 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700',
    icon: ClipboardCheck,
    i18nKey: 'status.closed',
  },
}

function buildAuthHeaders(includeJson = true): Record<string, string> {
  const headers: Record<string, string> = {}
  if (includeJson) headers['Content-Type'] = 'application/json'
  if (typeof window !== 'undefined') {
    const token = window.localStorage.getItem('teg_token')
    if (token) headers['Authorization'] = `Bearer ${token}`
  }
  return headers
}

function isVideoUrl(url: string): boolean {
  const clean = (url || '').split('?')[0].toLowerCase()
  return Boolean(clean.match(/\.(mp4|webm|ogg|mov|quicktime)$/))
}

function isNewQuestion(dateStr?: string): boolean {
  if (!dateStr) return false
  const date = new Date(dateStr)
  if (isNaN(date.getTime())) return false
  const diffDays = Math.ceil(Math.abs(Date.now() - date.getTime()) / (1000 * 60 * 60 * 24))
  return diffDays <= 180
}

function getTemplateCode(checklistType: string): string | null {
  switch (checklistType) {
    case 'daily':
      return 'daily_checklist_v1'
    case 'apertura':
      return 'apertura_v1'
    case 'cierre':
      return 'cierre_v1'
    case 'recorrido':
      return 'recorrido_v1'
    case 'sobrante':
      return 'sobrante_v1'
    case 'temperaturas':
      return 'temperaturas_v1'
    case 'manager':
      return 'manager_checklist_v1'
    case 'supervisor':
      return 'supervisor_inspection_v1'
    default:
      return null
  }
}

export default function ChecklistReviewModal({
  isOpen,
  onClose,
  checklist,
  currentUser,
  onUpdate,
  onStatusUpdate,
  type: propType,
}: ChecklistReviewModalProps) {
  const { t, language } = useLanguage()
  const lang: 'es' | 'en' = language === 'en' ? 'en' : 'es'

  const type = propType || checklist?.checklist_type || (checklist?.inspector_id ? 'supervisor' : 'daily')
  const isSupervisor = type === 'supervisor'
  const theme = TYPE_THEMES[type] || TYPE_THEMES.daily
  const ThemeIcon = theme.icon
  const actorName = currentUser?.name || currentUser?.full_name || currentUser?.email || 'Usuario'

  const notifyParent = useCallback(() => {
    onUpdate?.()
    onStatusUpdate?.()
  }, [onUpdate, onStatusUpdate])

  // Hydrated detail state (for supervisor inspections via GET /api/inspections/[id])
  const [detailInspection, setDetailInspection] = useState<any>(null)
  const [detailPermissions, setDetailPermissions] = useState<SupervisorPermissions | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)

  // Tabs & filters ('chat' tab used natively on mobile < sm to prevent FAB/footer/keyboard collisions)
  const [activeTab, setActiveTab] = useState<'answers' | 'photos' | 'chat'>('answers')
  const [showFindingsOnly, setShowFindingsOnly] = useState(false)

  // Status / Review actions state
  const [saving, setSaving] = useState(false)
  const [showRejectBox, setShowRejectBox] = useState(false)
  const [rejectReason, setRejectReason] = useState('')
  const [feedbackBanner, setFeedbackBanner] = useState<{ kind: 'success' | 'error'; message: string } | null>(null)

  // Store Correction state (supervisor inspections — Regla #3)
  const [correctionNotes, setCorrectionNotes] = useState('')
  const [correctionPhotos, setCorrectionPhotos] = useState<string[]>([])
  const [uploadingCorrection, setUploadingCorrection] = useState(false)
  const [submittingCorrection, setSubmittingCorrection] = useState(false)
  const [correctionError, setCorrectionError] = useState<string | null>(null)
  const [correctionSuccess, setCorrectionSuccess] = useState<string | null>(null)
  const correctionCameraRef = useRef<HTMLInputElement>(null)
  const correctionGalleryRef = useRef<HTMLInputElement>(null)

  // Chat state
  const [comments, setComments] = useState<any[]>([])
  const [newComment, setNewComment] = useState('')
  const [loadingComments, setLoadingComments] = useState(false)
  const [sendingComment, setSendingComment] = useState(false)
  const [chatError, setChatError] = useState<string | null>(null)
  const [chatOpen, setChatOpen] = useState(false)
  const chatContainerRef = useRef<HTMLDivElement>(null)
  const mobileChatContainerRef = useRef<HTMLDivElement>(null)

  // Fullscreen Image Viewer state
  const [viewerOpen, setViewerOpen] = useState(false)
  const [currentImageIndex, setCurrentImageIndex] = useState(0)
  const [galleryImages, setGalleryImages] = useState<string[]>([])

  const activeRecord = useMemo(
    () => (isSupervisor && detailInspection ? { ...checklist, ...detailInspection } : checklist),
    [isSupervisor, detailInspection, checklist]
  )

  // Load dynamic checklist template
  const templateCode = getTemplateCode(type)
  const { data: template, loading: templateLoading } = useDynamicChecklist(templateCode || '')

  // Reset ALL per-record state cleanly whenever modal opens or checklist.id changes
  const recordId = checklist?.id
  useEffect(() => {
    setDetailInspection(null)
    setDetailPermissions(null)
    setDetailError(null)
    setActiveTab('answers')
    setShowFindingsOnly(false)
    setShowRejectBox(false)
    setRejectReason('')
    setFeedbackBanner(null)
    setCorrectionNotes('')
    setCorrectionPhotos([])
    setCorrectionError(null)
    setCorrectionSuccess(null)
    setComments([])
    setNewComment('')
    setChatError(null)
    setChatOpen(false)
    setViewerOpen(false)

    if (!isOpen || !recordId) return

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 30_000)
    let active = true

    if (isSupervisor) {
      const fetchSupervisorDetail = async () => {
        setLoadingDetail(true)
        setLoadingComments(true)
        try {
          const res = await fetch(`/api/inspections/${encodeURIComponent(String(recordId))}`, {
            method: 'GET',
            credentials: 'include',
            headers: buildAuthHeaders(false),
            signal: controller.signal,
          })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) {
            throw new Error(data?.error || t('inspections.alerts.load_error'))
          }
          if (!active) return
          setDetailInspection(data.inspection || null)
          setDetailPermissions(data.permissions || null)
          setComments(Array.isArray(data.comments) ? data.comments : [])
          if (data.inspection) {
            setCorrectionNotes(data.inspection.correction_notes || '')
            setCorrectionPhotos(
              Array.isArray(data.inspection.correction_photos) ? data.inspection.correction_photos : []
            )
          }
        } catch (err: any) {
          if (!active || err?.name === 'AbortError') return
          setDetailError(err?.message || t('inspections.alerts.load_error'))
        } finally {
          clearTimeout(timeoutId)
          if (active) {
            setLoadingDetail(false)
            setLoadingComments(false)
          }
        }
      }
      fetchSupervisorDetail()
    } else {
      const fetchLegacyComments = async () => {
        setLoadingComments(true)
        try {
          const supabase = await getSupabaseClient()
          const { data } = await supabase
            .from('inspection_comments')
            .select('id, inspection_id, user_id, user_name, user_role, content, created_at')
            .eq('inspection_id', recordId)
            .order('created_at', { ascending: true })
          if (active && Array.isArray(data)) setComments(data)
        } catch {
          // ignore
        } finally {
          clearTimeout(timeoutId)
          if (active) setLoadingComments(false)
        }
      }
      fetchLegacyComments()
    }

    return () => {
      active = false
      clearTimeout(timeoutId)
      controller.abort()
    }
  }, [isOpen, recordId, isSupervisor, t])

  // Lock body scroll & signal fullscreen modal so BottomTabBar/background never double-scroll
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return
    const prevOverflow = document.body.style.overflow
    const prevBcModal = document.body.dataset.bcFullscreenModal
    document.body.style.overflow = 'hidden'
    document.body.dataset.bcFullscreenModal = 'true'
    return () => {
      document.body.style.overflow = prevOverflow
      if (prevBcModal === undefined) {
        delete document.body.dataset.bcFullscreenModal
      } else {
        document.body.dataset.bcFullscreenModal = prevBcModal
      }
    }
  }, [isOpen])

  // Escape key closes modal when ImageViewer is closed
  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !viewerOpen) {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isOpen, viewerOpen, onClose])

  // Scroll chat to bottom on new messages (desktop drawer & mobile Chat tab)
  useEffect(() => {
    if (chatOpen && chatContainerRef.current) {
      chatContainerRef.current.scrollTop = chatContainerRef.current.scrollHeight
    }
    if (activeTab === 'chat' && mobileChatContainerRef.current) {
      mobileChatContainerRef.current.scrollTop = mobileChatContainerRef.current.scrollHeight
    }
  }, [comments, chatOpen, activeTab])

  const openViewer = (index: number, images: string[]) => {
    if (!Array.isArray(images) || images.length === 0) return
    setGalleryImages(images)
    setCurrentImageIndex(index)
    setViewerOpen(true)
  }

  const nextImage = () => {
    setCurrentImageIndex(prev => (prev + 1) % Math.max(galleryImages.length, 1))
  }

  const prevImage = () => {
    setCurrentImageIndex(prev => (prev - 1 + Math.max(galleryImages.length, 1)) % Math.max(galleryImages.length, 1))
  }

  // Parse answers safely (try/catch inside parseRawAnswers)
  const answersData = useMemo(() => parseRawAnswers(activeRecord?.answers), [activeRecord?.answers])

  // Aggregate unique inspection photos (including inspector selfie + question photos + top-level photos)
  const allInspectionPhotos = useMemo(() => {
    const photos = new Set<string>()
    const add = (u: unknown) => {
      if (typeof u === 'string' && u.trim().length > 8) photos.add(u.trim())
    }

    if (Array.isArray(activeRecord?.photos)) {
      activeRecord.photos.forEach(add)
    }

    const qMap = answersData['__question_photos'] || answersData['question_photos'] || answersData['photos'] || {}
    if (qMap && typeof qMap === 'object') {
      Object.values(qMap).forEach((val: any) => {
        if (Array.isArray(val)) val.forEach(add)
        else add(val)
      })
    }

    if (answersData['__text_photos'] && typeof answersData['__text_photos'] === 'object') {
      Object.values(answersData['__text_photos']).forEach((val: any) => {
        if (Array.isArray(val)) val.forEach(add)
        else add(val)
      })
    }

    const deepExtract = (obj: any, depth = 0) => {
      if (!obj || typeof obj !== 'object' || depth > 5) return
      if (Array.isArray(obj.photos)) obj.photos.forEach(add)
      if (typeof obj.photo === 'string') add(obj.photo)
      Object.values(obj).forEach(v => deepExtract(v, depth + 1))
    }
    deepExtract(answersData)

    return Array.from(photos)
  }, [activeRecord?.photos, answersData])

  // Resolve non-supervisor legacy flat answer for assistant/manager checklists
  const resolveLegacyAnswerValue = useCallback(
    (q: any): any => {
      if (answersData[q.id] !== undefined && answersData[q.id] !== null) return answersData[q.id]
      if (answersData[q.text] !== undefined) return answersData[q.text]
      if (q.original_text && answersData[q.original_text] !== undefined) return answersData[q.original_text]

      const textToSearch = q.original_text || q.text || ''
      const qWords = textToSearch
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, '')
        .split(/\s+/)
        .filter((w: string) => w.length > 2)

      for (const answerKey of Object.keys(answersData)) {
        if (answerKey.startsWith('__')) continue
        const keyText =
          type === 'manager' ? getManagerQuestionText(answerKey) : getAssistantQuestionText(type, answerKey)
        const keyLower = keyText.toLowerCase().replace(/\(lbs\)/g, '').trim()
        const matchCount = qWords.filter((w: string) => keyLower.includes(w) && w.length > 2).length
        if (matchCount >= 2 || (qWords.length === 1 && matchCount === 1)) {
          return answersData[answerKey]
        }
      }
      return undefined
    },
    [answersData, type]
  )

  // Compute section rows & findings cleanly using extractQuestionCommentAndPhotos (100% bilingual ES<->EN!)
  // For `temperaturas`, resolves 1 reading per EQUIPMENT UNIT via `resolveEquipmentReading` (v3: 13 units, full v0/v1/v2 fallback).
  const renderedSections = useMemo<RenderedSectionGroup[]>(() => {
    if (!template?.sections) return []
    const isTemp = type === 'temperaturas'
    const equipmentNotesMap = isTemp ? resolveEquipmentNotesMap(answersData) : {}
    const equipmentPhotosMap = isTemp ? resolveEquipmentPhotosMap(answersData) : {}

    return template.sections.map((section: any): RenderedSectionGroup => {
      let sSum = 0
      let sCount = 0
      let findingsInSection = 0

      if (isTemp) {
        const secId = String(section.id)
        const equipmentNote = equipmentNotesMap[secId] || ''
        const equipmentPhotos = equipmentPhotosMap[secId] || []
        const reading = resolveEquipmentReading(answersData, section)
        const isFinding = reading.status === 'alert'
        if (reading.status === 'ok') {
          sSum = 100
          sCount = 1
        } else if (reading.status === 'alert') {
          sSum = 0
          sCount = 1
        }
        if (isFinding) findingsInSection = 1

        return {
          section,
          items: [],
          sectionAvg: sCount > 0 ? Math.round(sSum / sCount) : null,
          findingsInSection,
          tempZones: [reading.zone],
          equipmentNote,
          equipmentPhotos,
          tempReading: reading,
        }
      }

      const isAssistantFive = ASSISTANT_FIVE_TYPES.has(type)
      if (isAssistantFive) {
        const aKind = type as AssistantChecklistKind
        const itemCommentsMap = resolveAssistantItemComments(answersData)
        const itemPhotosMap = resolveAssistantItemPhotos(answersData)
        const items: RenderedSectionItem[] = (section.questions || []).map((q: any, qIdx: number): RenderedSectionItem => {
          const qId = String(q.id)
          const resolved = resolveAssistantAnswer(answersData, q, aKind)
          const extracted = extractQuestionCommentAndPhotos(answersData, section, q, qIdx)
          const value = resolved.value !== null ? resolved.value : undefined
          const comment = itemCommentsMap[qId] || extracted.comment
          const photos = Array.from(new Set([...(itemPhotosMap[qId] || []), ...extracted.photos]))
          const isNA = value === 'NA'
          const isFinding =
            aKind === 'sobrante'
              ? typeof value === 'number' && value > 2
              : value === 'NO'

          if (aKind === 'sobrante') {
            if (typeof value === 'number') {
              sSum += value <= 2 ? 100 : 0
              sCount++
            }
          } else {
            if (value === 'SI') {
              sSum += 100
              sCount++
            } else if (value === 'NO') {
              sCount++
            }
          }
          if (isFinding) findingsInSection++

          return {
            question: q,
            qIdx,
            value,
            comment,
            photos,
            isFinding,
            isNA,
            checkedAt: resolved.checkedAt,
          }
        })

        return {
          section,
          items,
          sectionAvg: sCount > 0 ? Math.round(sSum / sCount) : null,
          findingsInSection,
        }
      }

      const items: RenderedSectionItem[] = (section.questions || []).map((q: any, qIdx: number): RenderedSectionItem => {
        const extracted = extractQuestionCommentAndPhotos(answersData, section, q, qIdx)
        let value = extracted.value

        // Fallback for legacy flat manager checklists
        if (!isSupervisor && (value === undefined || value === null)) {
          value = resolveLegacyAnswerValue(q)
        }

        const numVal = isSupervisor ? getNumericValue(value) : getRawNumericValue(value)
        if (isSupervisor && numVal !== null) {
          sSum += numVal
          sCount++
        }

        const isFinding = isSupervisor
          ? (numVal !== null && numVal < 100) || Boolean(extracted.comment.trim())
          : String(value || '').toUpperCase() === 'NO' || numVal === 0 || numVal === 60

        if (isFinding) findingsInSection++

        return {
          question: q,
          qIdx,
          value,
          comment: extracted.comment,
          photos: extracted.photos,
          isFinding,
          isNA: isAnswerNA(value),
        }
      })

      const sectionAvg = sCount > 0 ? Math.round(sSum / sCount) : null
      return {
        section,
        items,
        sectionAvg,
        findingsInSection,
      }
    })
  }, [template, answersData, isSupervisor, resolveLegacyAnswerValue, type])

  const totalFindingsCount = useMemo(
    () => renderedSections.reduce((acc, s) => acc + s.findingsInSection, 0),
    [renderedSections]
  )

  const tempSummary = useMemo(() => {
    if (type !== 'temperaturas' || renderedSections.length === 0) return null
    let ok = 0
    let alert = 0
    let na = 0
    const total = renderedSections.length
    for (const grp of renderedSections) {
      const st = grp.tempReading?.status
      if (st === 'ok') ok++
      else if (st === 'alert') alert++
      else if (st === 'na') na++
    }
    return { ok, alert, na, captured: ok + alert + na, total }
  }, [type, renderedSections])

  // Final Score Calculation (preserves historical score; uses computeEquipmentTemperatureStats over 13 units excluding N/A!)
  const finalScore: number | null = useMemo(() => {
    if (!activeRecord) return null
    if (isSupervisor) {
      if (activeRecord.overall_score !== undefined && activeRecord.overall_score !== null) {
        const n = Number(activeRecord.overall_score)
        if (Number.isFinite(n) && n >= 0) return Math.round(n)
      }
      if (!template) return null
      return calculateInspectionScore(activeRecord, template)
    }

    if (ASSISTANT_FIVE_TYPES.has(type)) {
      if (!template?.sections || template.sections.length === 0) {
        const raw = activeRecord.score ?? activeRecord.overall_score
        return raw !== undefined && raw !== null && Number.isFinite(Number(raw)) ? Math.round(Number(raw)) : 0
      }
      const aKind = type as AssistantChecklistKind
      const valuesByQuestionId: Record<string, any> = {}
      for (const section of template.sections) {
        for (const q of section.questions || []) {
          const resolved = resolveAssistantAnswer(answersData, q, aKind)
          if (resolved.value !== null) {
            valuesByQuestionId[String(q.id)] = resolved.value
          }
        }
      }
      return computeAssistantScore(aKind, template.sections, valuesByQuestionId).score
    }

    if (type !== 'temperaturas') {
      const raw = activeRecord.score ?? activeRecord.overall_score
      return raw !== undefined && raw !== null && Number.isFinite(Number(raw)) ? Math.round(Number(raw)) : 0
    }

    if (!template?.sections || template.sections.length === 0) {
      const raw = activeRecord.score ?? activeRecord.overall_score
      return raw !== undefined && raw !== null && Number.isFinite(Number(raw)) ? Math.round(Number(raw)) : 0
    }

    const valuesBySectionId: Record<string, number | 'NA'> = {}
    for (const section of template.sections) {
      const reading = resolveEquipmentReading(answersData, section)
      if (reading.value !== null) {
        valuesBySectionId[String(section.id)] = reading.value
      }
    }
    return computeEquipmentTemperatureStats(template.sections, valuesBySectionId).score
  }, [activeRecord, isSupervisor, template, type, answersData])

  const scoreStyles = useMemo(() => getInspectionScoreStyles(finalScore), [finalScore])

  // Roles & Permissions
  const normalizedRole = normalizeInspectionRole(currentUser?.role)
  const rawRole = String(currentUser?.role || '').toLowerCase()

  const status = String(
    (isSupervisor
      ? activeRecord?.estatus_admin
      : type === 'manager'
        ? activeRecord?.estatus_admin || activeRecord?.estatus_supervisor
        : activeRecord?.estatus_manager) || 'pendiente'
  )
    .trim()
    .toLowerCase()

  const correctionStatus = String(activeRecord?.correction_status || 'none')
    .trim()
    .toLowerCase()

  const supervisorUnifiedStatus = isSupervisor
    ? resolveSupervisorUnifiedStatus(status, correctionStatus)
    : null

  const statusBadge = supervisorUnifiedStatus
    ? {
        className: supervisorUnifiedStatus.badgeClass,
        icon:
          supervisorUnifiedStatus.key === 'submitted_store_fix'
            ? Wrench
            : supervisorUnifiedStatus.key === 'rejected_store_redo'
              ? XCircle
              : supervisorUnifiedStatus.key === 'completed' || supervisorUnifiedStatus.key === 'verified'
                ? CheckCircle2
                : Clock,
        i18nKey: supervisorUnifiedStatus.i18nKey,
      }
    : STATUS_BADGES[status] || STATUS_BADGES.pendiente
  const StatusIcon = statusBadge.icon

  // Strict Supervisor RBAC (anti self-approval & blocks managers from approving supervisor inspections)
  const canApproveSupervisor = useMemo(() => {
    if (!isSupervisor) return false
    if (detailPermissions) return Boolean(detailPermissions.canApproveStatus)
    return canApproveSupervisorInspection(currentUser, activeRecord)
  }, [isSupervisor, detailPermissions, currentUser, activeRecord])

  const canSubmitStoreCorrection = useMemo(() => {
    if (!isSupervisor) return false
    return Boolean(detailPermissions?.canSubmitCorrection)
  }, [isSupervisor, detailPermissions])

  const isSelfSupervisorOwner =
    isSupervisor &&
    normalizedRole === 'supervisor' &&
    Boolean(activeRecord?.inspector_id) &&
    String(activeRecord.inspector_id) === String(currentUser?.id)

  // Preserved Assistant / Manager Checklist RBAC
  const supervisorStatus = String(activeRecord?.estatus_supervisor || 'pendiente').toLowerCase()
  const isOwnerLegacy = Boolean(activeRecord && currentUser && String(activeRecord.user_id) === String(currentUser.id))
  const canApproveLegacy =
    !isSupervisor &&
    ((type !== 'manager' &&
      ((['manager', 'gerente', 'general_manager', 'admin', 'administrador'].includes(rawRole) &&
        status !== 'aprobado') ||
        (rawRole === 'supervisor' &&
          status === 'aprobado' &&
          (!activeRecord?.estatus_admin || activeRecord.estatus_admin === 'pendiente')))) ||
      (type === 'manager' &&
        ['supervisor', 'admin', 'administrador', 'regional_manager'].includes(rawRole) &&
        supervisorStatus !== 'aprobado'))

  const canRejectLegacy =
    !isSupervisor &&
    ((type !== 'manager' &&
      ((['manager', 'gerente', 'general_manager', 'admin', 'administrador'].includes(rawRole) &&
        status !== 'aprobado' &&
        status !== 'rechazado') ||
        (rawRole === 'supervisor' && status === 'aprobado'))) ||
      (type === 'manager' &&
        ['supervisor', 'admin', 'administrador', 'regional_manager'].includes(rawRole) &&
        supervisorStatus !== 'aprobado' &&
        supervisorStatus !== 'rechazado'))

  const canCloseLegacy = !isSupervisor && rawRole === 'asistente' && isOwnerLegacy && status === 'rechazado'

  // Upload Store Correction Photos (Camera + Gallery, single WebP compression via uploadPhotos)
  const handleCorrectionPhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files?.length || !activeRecord?.id) return
    const files = Array.from(e.target.files)
    setCorrectionError(null)
    setUploadingCorrection(true)

    try {
      const urls = await uploadPhotos(files, 'checklist-photos', `correction-${activeRecord.id}`)
      if (urls.length === 0) {
        setCorrectionError(t('inspections.form.dynamic.upload_error'))
      } else {
        setCorrectionPhotos(prev => Array.from(new Set([...prev, ...urls])))
      }
    } catch (err: any) {
      setCorrectionError(err?.message || t('inspections.form.dynamic.upload_error'))
    } finally {
      setUploadingCorrection(false)
      if (correctionCameraRef.current) correctionCameraRef.current.value = ''
      if (correctionGalleryRef.current) correctionGalleryRef.current.value = ''
    }
  }

  // Submit Store Correction via PATCH /api/inspections/[id] (action: 'submit_correction')
  const handleSubmitCorrection = async () => {
    if (!activeRecord?.id || submittingCorrection) return
    setCorrectionError(null)
    setCorrectionSuccess(null)

    const trimmedNotes = correctionNotes.trim()
    if (!trimmedNotes && correctionPhotos.length === 0) {
      setCorrectionError(t('inspections.correction.require_notes_or_photo'))
      return
    }

    setSubmittingCorrection(true)
    try {
      const res = await fetch(`/api/inspections/${encodeURIComponent(String(activeRecord.id))}`, {
        method: 'PATCH',
        credentials: 'include',
        headers: buildAuthHeaders(true),
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({
          action: 'submit_correction',
          correction_notes: trimmedNotes,
          correction_photos: correctionPhotos,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw new Error(data?.error || t('inspections.alerts.action_error'))
      }

      if (data.inspection) {
        setDetailInspection((prev: any) => ({ ...(prev || activeRecord), ...data.inspection }))
      }
      setCorrectionSuccess(t('inspections.correction.submitted_ok'))
      notifyParent()
    } catch (err: any) {
      setCorrectionError(err?.message || t('inspections.alerts.action_error'))
    } finally {
      setSubmittingCorrection(false)
    }
  }

  // Update Inspection Status (Supervisor via PATCH /api/inspections/[id]; Assistant/Manager via Supabase)
  const handleStatusChange = async (newStatus: 'pendiente' | 'aprobado' | 'rechazado' | 'cerrado', note?: string) => {
    if (!activeRecord?.id || saving) return
    setFeedbackBanner(null)

    const trimmedNote = (note ?? rejectReason).trim()
    if (newStatus === 'rechazado' && !trimmedNote && comments.length === 0 && !newComment.trim()) {
      setShowRejectBox(true)
      setFeedbackBanner({ kind: 'error', message: t('inspections.correction.reject_reason_required') })
      return
    }

    setSaving(true)
    try {
      if (isSupervisor) {
        const res = await fetch(`/api/inspections/${encodeURIComponent(String(activeRecord.id))}`, {
          method: 'PATCH',
          credentials: 'include',
          headers: buildAuthHeaders(true),
          signal: AbortSignal.timeout(30_000),
          body: JSON.stringify({
            action: 'update_status',
            estatus_admin: newStatus,
            ...(trimmedNote ? { review_note: trimmedNote } : {}),
          }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          throw new Error(data?.error || t('inspections.review.status_update_error'))
        }
        if (data.inspection) {
          setDetailInspection((prev: any) => ({ ...(prev || activeRecord), ...data.inspection }))
        }
        setShowRejectBox(false)
        setRejectReason('')
        setFeedbackBanner({ kind: 'success', message: t('inspections.review.status_updated') })
        notifyParent()
      } else {
        // Legacy assistant / manager checklists (preserves existing behavior without window.alert)
        const tableName = type === 'manager' ? 'manager_checklists' : 'assistant_checklists'
        const supabase = await getSupabaseClient()
        const updates: Record<string, any> = {}
        const lastComment =
          trimmedNote || newComment.trim() || (comments.length > 0 ? comments[comments.length - 1].content : '')

        if (tableName === 'assistant_checklists') {
          updates.estatus_manager = newStatus
          if (rawRole === 'manager' || rawRole === 'gerente') {
            updates.reviso_manager = actorName
            updates.fecha_revision_manager = new Date().toISOString()
            updates.comentarios_manager = lastComment
          } else {
            updates.estatus_admin = newStatus
            updates.reviso_admin = actorName
            updates.fecha_revision_admin = new Date().toISOString()
            updates.comentarios_admin = lastComment
          }
          if (rawRole === 'asistente') {
            updates.estatus_manager = 'cerrado'
          }
        } else {
          const suffix = normalizedRole === 'admin' ? 'admin' : 'supervisor'
          updates[`estatus_${suffix}`] = newStatus
          updates[`reviso_${suffix}`] = actorName
          updates[`fecha_revision_${suffix}`] = new Date().toISOString()
          updates[`comentarios_${suffix}`] = lastComment
        }

        const { error } = await supabase.from(tableName).update(updates).eq('id', activeRecord.id)
        if (error) throw error

        if (newStatus === 'rechazado' && tableName === 'manager_checklists' && activeRecord.user_id) {
          await supabase.from('notifications').insert({
            user_id: String(activeRecord.user_id),
            title: 'Checklist de Manager RECHAZADO',
            message: 'Tu checklist ha sido rechazado.',
            link: '/checklists-manager',
            reference_id: String(activeRecord.id),
            reference_type: tableName,
            is_read: false,
            type: 'alert',
          })
        }

        setShowRejectBox(false)
        setRejectReason('')
        setFeedbackBanner({ kind: 'success', message: t('inspections.review.status_updated') })
        notifyParent()
      }
    } catch (err: any) {
      setFeedbackBanner({
        kind: 'error',
        message: err?.message || t('inspections.review.status_update_error'),
      })
    } finally {
      setSaving(false)
    }
  }

  // Send Chat Comment (Supervisor via PATCH /api/inspections/[id]; Assistant/Manager via Supabase)
  const handleSendComment = async () => {
    const text = newComment.trim()
    if (!text || !activeRecord?.id || sendingComment) return
    setChatError(null)
    setSendingComment(true)

    const tempId = `temp_${Date.now()}`
    const optimistic = {
      id: tempId,
      inspection_id: activeRecord.id,
      user_id: String(currentUser?.id || ''),
      user_name: actorName,
      user_role: currentUser?.role || '',
      content: text,
      created_at: new Date().toISOString(),
    }
    setComments(prev => [...prev, optimistic])
    setNewComment('')

    try {
      if (isSupervisor) {
        const res = await fetch(`/api/inspections/${encodeURIComponent(String(activeRecord.id))}`, {
          method: 'PATCH',
          credentials: 'include',
          headers: buildAuthHeaders(true),
          signal: AbortSignal.timeout(30_000),
          body: JSON.stringify({
            action: 'add_comment',
            comment: text,
          }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          throw new Error(data?.error || t('inspections.review.chat_send_error'))
        }
        if (data.comment) {
          setComments(prev => prev.map(c => (c.id === tempId ? data.comment : c)))
        }
        notifyParent()
      } else {
        const supabase = await getSupabaseClient()
        const { data: inserted, error } = await supabase
          .from('inspection_comments')
          .insert({
            inspection_id: activeRecord.id,
            user_id: String(currentUser?.id || ''),
            user_name: actorName,
            user_role: currentUser?.role || '',
            content: text,
          })
          .select('id, inspection_id, user_id, user_name, user_role, content, created_at')
          .single()

        if (error) throw error
        if (inserted) {
          setComments(prev => prev.map(c => (c.id === tempId ? inserted : c)))
        }

        // Notify counterpart for assistant/manager checklists
        try {
          const notifLink =
            type === 'manager' ? `/checklists-manager?id=${activeRecord.id}` : `/checklists?id=${activeRecord.id}`
          const authorId = activeRecord.user_id
          if (authorId && String(authorId) !== String(currentUser?.id)) {
            await supabase.from('notifications').insert({
              user_id: String(authorId),
              title: 'Revisión de Checklist',
              message: `${actorName} comentó en tu checklist de ${formatStoreName(activeRecord.store_name)}`,
              type: 'info',
              link: notifLink,
              is_read: false,
            })
          }
        } catch {
          // non-fatal notification
        }
      }
    } catch (err: any) {
      setComments(prev => prev.filter(c => c.id !== tempId))
      setNewComment(text)
      setChatError(err?.message || t('inspections.review.chat_send_error'))
    } finally {
      setSendingComment(false)
    }
  }

  if (!isOpen || !activeRecord) return null

  const cleanStoreName = formatStoreName(activeRecord.store_name || activeRecord.store_id) || t('inspections.review.store')
  const inspectorDisplay =
    activeRecord.supervisor_display_name || activeRecord.supervisor_name || activeRecord.user_name || '—'
  const dateDisplay = formatInspectionDate(
    activeRecord.checklist_date || activeRecord.inspection_date || activeRecord.created_at,
    lang
  )
  const milesDayDate = (() => {
    const raw = activeRecord.inspection_date || activeRecord.checklist_date || activeRecord.created_at
    if (!raw) return null
    const s = String(raw).trim()
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10)
    return getLABusinessDateISO(s)
  })()
  const canViewMilesLog =
    isSupervisor && ['admin', 'supervisor', 'regional_manager'].includes(normalizedRole) && Boolean(milesDayDate)
  const durationDisplay =
    activeRecord.duration || calculateInspectionDuration(activeRecord.start_time, activeRecord.end_time)

  const correctionPhotosSaved: string[] = Array.isArray(activeRecord.correction_photos)
    ? activeRecord.correction_photos
    : []

  // Chat permissions
  const creatorId = String(activeRecord.user_id || activeRecord.inspector_id || '')
  const isCreator = Boolean(creatorId) && creatorId === String(currentUser?.id || '')
  const isReviewerRole = ['admin', 'supervisor', 'regional_manager', 'manager', 'auditor'].includes(normalizedRole)
  const canWriteChat =
    isSupervisor
      ? isReviewerRole || isCreator
      : (comments.length === 0 && isReviewerRole) ||
        (comments.length > 0 && (isReviewerRole || isCreator)) ||
        (status === 'rechazado' && isCreator)
  const isChatClosed =
    status === 'cerrado' && !['admin', 'regional_manager', 'supervisor', 'auditor'].includes(normalizedRole)
  const isChatDisabled = !canWriteChat || isChatClosed

  const chatPlaceholder = isChatClosed
    ? t('inspections.review.chat_closed')
    : !canWriteChat
      ? comments.length === 0
        ? t('inspections.review.chat_waiting_reviewer')
        : t('inspections.review.chat_read_only')
      : t('inspections.review.chat_placeholder')

  return (
    <>
      <div
        role="dialog"
        aria-modal="true"
        className="fixed inset-0 z-[9999] h-[100dvh] bg-slate-50 dark:bg-slate-950 flex flex-col overflow-hidden text-left"
      >
        {/* CLEAN SM TEG SINGLE HEADER (Safe-Area Top, Accessible Print on Mobile, Score 87/70, Dark Mode) */}
        <header className="shrink-0 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-3 sm:px-6 pt-[max(0.75rem,env(safe-area-inset-top))] pb-2.5 shadow-2xs print:shadow-none">
          <div className="max-w-4xl mx-auto flex items-center justify-between gap-2 sm:gap-3">
            <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
              <div className="hidden sm:flex w-10 h-10 shrink-0 rounded-xl bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/60 items-center justify-center">
                <ThemeIcon size={20} />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                  <h1 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white truncate">
                    {lang === 'en' ? theme.labelEn : theme.labelEs}
                  </h1>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-semibold ${statusBadge.className}`}
                  >
                    <StatusIcon size={12} className="shrink-0" />
                    <span>{t(statusBadge.i18nKey)}</span>
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  <span className="inline-flex items-center gap-1 font-semibold text-slate-700 dark:text-slate-300 truncate">
                    <Store size={12} className="shrink-0 text-red-600 dark:text-red-400" />
                    <span className="truncate">{cleanStoreName}</span>
                  </span>
                  <span className="inline-flex items-center gap-1 truncate">
                    <User size={12} className="shrink-0" />
                    <span className="truncate">{inspectorDisplay}</span>
                  </span>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
              {/* Unified 87/70 Score Pill */}
              <div
                className={`px-2.5 sm:px-3 py-1.5 rounded-xl border font-bold text-xs sm:text-base tabular-nums ${scoreStyles.badgeClass}`}
                title={t('inspections.review.score')}
              >
                {finalScore !== null ? `${finalScore}%` : t('inspections.form.dynamic.na')}
              </div>

              <button
                type="button"
                onClick={() => window.print()}
                title={t('inspections.review.print')}
                aria-label={t('inspections.review.print')}
                className="inline-flex items-center justify-center gap-1.5 min-w-[40px] min-h-[40px] px-2.5 sm:px-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold transition-colors cursor-pointer print:hidden"
              >
                <Printer size={16} />
                <span className="hidden sm:inline">{t('inspections.review.print')}</span>
              </button>

              <button
                type="button"
                onClick={onClose}
                aria-label={t('common.close')}
                className="min-w-[44px] min-h-[44px] rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center transition-colors cursor-pointer print:hidden"
              >
                <X size={18} />
              </button>
            </div>
          </div>

          {/* Tabs + Findings Filter Bar (3rd native Chat tab on < sm mobile!) */}
          <div className="max-w-4xl mx-auto mt-2.5 pt-2 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 print:hidden">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setActiveTab('answers')}
                className={`min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                  activeTab === 'answers'
                    ? 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {t('inspections.review.tab_answers')}
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('photos')}
                className={`min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer tabular-nums ${
                  activeTab === 'photos'
                    ? 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <ImageIcon size={14} className="shrink-0" />
                <span>{t('inspections.review.tab_photos').replace('{n}', String(allInspectionPhotos.length))}</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('chat')}
                className={`sm:hidden min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer tabular-nums ${
                  activeTab === 'chat'
                    ? 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <MessageSquare size={14} className="shrink-0" />
                <span>
                  {t('inspections.review.tab_chat')} ({comments.length})
                </span>
              </button>
            </div>

            {activeTab === 'answers' && totalFindingsCount > 0 && (
              <button
                type="button"
                onClick={() => setShowFindingsOnly(prev => !prev)}
                className={`min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold transition-colors cursor-pointer tabular-nums ${
                  showFindingsOnly
                    ? 'bg-amber-100 dark:bg-amber-950/60 border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200'
                    : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                }`}
              >
                <Filter size={13} className="shrink-0" />
                <span>
                  {showFindingsOnly
                    ? t('inspections.review.show_all_items')
                    : t('inspections.review.findings_only').replace('{n}', String(totalFindingsCount))}
                </span>
              </button>
            )}
          </div>
        </header>

        {/* SCROLLABLE BODY */}
        <main className="flex-1 overflow-y-auto overscroll-contain px-3 sm:px-6 py-4 sm:py-5 pb-8 sm:pb-24">
          <div className="max-w-4xl mx-auto space-y-5">
            {/* Inline Feedback / Error Banners */}
            {detailError && (
              <div className="rounded-2xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 p-3.5 text-xs font-semibold text-red-700 dark:text-red-300 flex items-center gap-2">
                <AlertCircle size={16} className="shrink-0" />
                <span>{detailError}</span>
              </div>
            )}

            {feedbackBanner && (
              <div
                className={`rounded-2xl p-3.5 border text-xs font-semibold flex items-center justify-between gap-2 ${
                  feedbackBanner.kind === 'success'
                    ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300'
                    : 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-800 dark:text-red-300'
                }`}
              >
                <div className="flex items-center gap-2">
                  {feedbackBanner.kind === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
                  <span>{feedbackBanner.message}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setFeedbackBanner(null)}
                  aria-label={t('common.close')}
                  className="p-1 cursor-pointer"
                >
                  <X size={14} />
                </button>
              </div>
            )}

            {/* VISIT METADATA CARD */}
            <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-slate-900 dark:text-white uppercase tracking-wide">
                  {t('inspections.review.details')}
                </h2>
                <div className="flex items-center gap-2">
                  {canViewMilesLog && milesDayDate && (
                    <Link
                      href={`/miles?date=${encodeURIComponent(milesDayDate)}`}
                      onClick={onClose}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold transition-colors print:hidden"
                    >
                      <Car size={13} className="text-red-600 dark:text-red-400 shrink-0" />
                      <span>{t('inspections.miles_view_day_log')}</span>
                    </Link>
                  )}
                  {loadingDetail && (
                    <span className="inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                      <Loader2 size={13} className="animate-spin text-red-600" />
                    </span>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 p-2.5">
                  <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    {t('inspections.review.store')}
                  </div>
                  <div className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white truncate mt-0.5">
                    {cleanStoreName}
                  </div>
                </div>
                <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 p-2.5">
                  <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    {t('inspections.review.shift')}
                  </div>
                  <div className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white mt-0.5">
                    {activeRecord.shift || '—'}
                  </div>
                </div>
                <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 p-2.5">
                  <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    {t('inspections.review.date')}
                  </div>
                  <div className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white mt-0.5 tabular-nums">
                    {dateDisplay}
                  </div>
                </div>
                <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 p-2.5">
                  <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    {t('inspections.review.start_time')}
                  </div>
                  <div className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white mt-0.5 tabular-nums">
                    {formatInspectionTime12h(activeRecord.start_time)}
                  </div>
                </div>
                <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 p-2.5">
                  <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    {t('inspections.review.end_time')}
                  </div>
                  <div className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white mt-0.5 tabular-nums">
                    {formatInspectionTime12h(activeRecord.end_time)}
                  </div>
                </div>
                <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 p-2.5">
                  <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    {t('inspections.review.duration')}
                  </div>
                  <div className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white mt-0.5 tabular-nums">
                    {durationDisplay}
                  </div>
                </div>
              </div>

              {/* Inspector Selfie Evidence + Section Breakdown */}
              {activeRecord.inspector_photo_url && (
                <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center gap-4">
                  <button
                    type="button"
                    onClick={() => openViewer(0, [activeRecord.inspector_photo_url])}
                    aria-label={t('inspections.form.dynamic.preview_media')}
                    className="shrink-0 rounded-2xl overflow-hidden border-2 border-slate-200 dark:border-slate-700 hover:opacity-90 transition-opacity cursor-pointer"
                  >
                    <img
                      src={getEmbeddableImageUrl(activeRecord.inspector_photo_url)}
                      alt={t('inspections.review.inspector_evidence')}
                      className="w-16 h-16 sm:w-20 sm:h-20 object-cover"
                      referrerPolicy="no-referrer"
                    />
                  </button>
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                      <Camera size={14} className="text-red-600 dark:text-red-400" />
                      <span>{t('inspections.review.inspector_evidence')}</span>
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      {t('inspections.review.digital_signature')} · {inspectorDisplay}
                    </p>
                  </div>
                </div>
              )}

              {/* 8-Section Score Breakdown Strip (readable grid-cols-2 on mobile) */}
              {isSupervisor &&
                renderedSections.length > 0 && (
                  <div className="pt-3 border-t border-slate-100 dark:border-slate-800 grid grid-cols-2 sm:flex sm:flex-wrap gap-2">
                    {renderedSections.map(({ section, sectionAvg }) => {
                      const sStyle = getInspectionScoreStyles(sectionAvg)
                      return (
                        <div
                          key={section.id}
                          className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-xs font-semibold tabular-nums ${sStyle.badgeClass}`}
                        >
                          <span className="leading-snug sm:truncate sm:max-w-[180px]">{section.title}</span>
                          <span className="font-bold shrink-0">
                            {sectionAvg !== null ? `${sectionAvg}%` : t('inspections.form.dynamic.na')}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                )}

              {/* Compact Temperature Summary Strip */}
              {type === 'temperaturas' && tempSummary && (
                <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center gap-2 text-xs font-semibold tabular-nums">
                  <span className="px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200">
                    {t('temperatures.captured_label')}: {tempSummary.captured}/{tempSummary.total}
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300">
                    {t('temperatures.ok_label')}: {tempSummary.ok}
                  </span>
                  <span
                    className={`px-2.5 py-1 rounded-lg border ${
                      tempSummary.alert > 0
                        ? 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-700 dark:text-red-300'
                        : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {t('temperatures.alert_label')}: {tempSummary.alert}
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300">
                    {t('temperatures.na_label')}: {tempSummary.na}
                  </span>
                </div>
              )}
            </section>

            {/* INLINE REJECTION REASON BOX (Checklists de Asistentes y Managers únicamente) */}
            {showRejectBox && (
              <section className="bg-white dark:bg-slate-900 rounded-2xl border border-red-300 dark:border-red-800 p-4 shadow-2xs space-y-3 print:hidden">
                <label className="block text-xs font-bold text-red-700 dark:text-red-300 uppercase tracking-wide">
                  {t('inspections.review.reject_needs_fix')}
                </label>
                <textarea
                  rows={2}
                  value={rejectReason}
                  onChange={e => setRejectReason(e.target.value)}
                  placeholder={t('inspections.correction.reject_reason_placeholder')}
                  className="w-full p-3 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm outline-none focus:border-red-500 focus:ring-2 focus:ring-red-500/20"
                />
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setShowRejectBox(false)
                      setRejectReason('')
                    }}
                    className="min-h-[44px] px-4 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => handleStatusChange('rechazado', rejectReason)}
                    className="min-h-[44px] px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                  >
                    {saving ? <Loader2 size={14} className="animate-spin" /> : <XCircle size={14} />}
                    <span>{t('inspections.review.reject')}</span>
                  </button>
                </div>
              </section>
            )}

            {/* TAB 1: ANSWERS & SECTIONS */}
            {activeTab === 'answers' && (
              <>
                {templateLoading || (isSupervisor && loadingDetail && !detailInspection) ? (
                  <SurpriseLoader size="md" />
                ) : (
                  renderedSections.map(({ section, items, sectionAvg, findingsInSection, tempZones, equipmentNote, equipmentPhotos, tempReading }, sIdx) => {
                    const isTempCard = type === 'temperaturas' && Boolean(tempReading)
                    const visibleItems = isTempCard ? [] : showFindingsOnly ? items.filter(i => i.isFinding) : items
                    if (showFindingsOnly && (isTempCard ? findingsInSection === 0 : visibleItems.length === 0)) return null
                    const secStyle = getInspectionScoreStyles(sectionAvg)
                    const hasTempEquipmentExtras =
                      type === 'temperaturas' &&
                      (Boolean(equipmentNote) || (Array.isArray(equipmentPhotos) && equipmentPhotos.length > 0))
                    const unitCheckedAt =
                      isTempCard && tempReading?.checkedAt ? formatTempTime12h(tempReading.checkedAt) : ''
                    const showUnitCheckedAt = Boolean(unitCheckedAt && unitCheckedAt !== '—')

                    return (
                      <section
                        key={section.id || `section-${sIdx}`}
                        className={`bg-white dark:bg-slate-900 rounded-2xl border shadow-2xs overflow-hidden ${
                          isTempCard && tempReading?.status === 'alert'
                            ? 'border-red-300 dark:border-red-800/80'
                            : 'border-slate-200 dark:border-slate-800'
                        }`}
                      >
                        {/* Clean SM TEG Section Header (NEVER bg-slate-900 in light mode!) */}
                        <div className={`px-4 sm:px-5 py-3 border-b flex items-center justify-between gap-3 ${
                          isTempCard && tempReading?.status === 'alert'
                            ? 'bg-red-50/60 dark:bg-red-950/25 border-red-200 dark:border-red-900/60'
                            : 'bg-slate-50 dark:bg-slate-800/70 border-slate-200 dark:border-slate-800'
                        }`}>
                          <div className="flex items-center gap-3 min-w-0">
                            <span className={`shrink-0 w-7 h-7 sm:w-8 sm:h-8 rounded-xl border flex items-center justify-center font-bold text-xs sm:text-sm tabular-nums ${
                              isTempCard && tempReading?.status === 'alert'
                                ? 'bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-300 border-red-300 dark:border-red-800'
                                : isTempCard && tempReading?.status === 'na'
                                  ? 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-slate-700'
                                  : isTempCard && tempReading?.status === 'ok'
                                    ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                                    : 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border-red-200 dark:border-red-900/60'
                            }`}>
                              {sIdx + 1}
                            </span>
                            <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white leading-snug">
                              {section.title}
                            </h3>
                          </div>

                          {isSupervisor && (
                            <span
                              className={`shrink-0 px-2.5 py-0.5 rounded-lg border text-xs font-bold tabular-nums ${secStyle.badgeClass}`}
                            >
                              {sectionAvg !== null ? `${sectionAvg}%` : t('inspections.form.dynamic.na')}
                            </span>
                          )}

                          {type === 'temperaturas' && (
                            <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">
                              {(tempZones || []).map(zone => (
                                <span
                                  key={zone}
                                  className={`px-2 py-0.5 rounded-lg border text-[11px] font-bold tabular-nums ${
                                    zone === 'freezer'
                                      ? 'bg-cyan-50 dark:bg-cyan-950/40 text-cyan-800 dark:text-cyan-300 border-cyan-200 dark:border-cyan-800'
                                      : zone === 'cold'
                                        ? 'bg-sky-50 dark:bg-sky-950/40 text-sky-800 dark:text-sky-300 border-sky-200 dark:border-sky-800'
                                        : 'bg-orange-50 dark:bg-orange-950/40 text-orange-800 dark:text-orange-300 border-orange-200 dark:border-orange-800'
                                  }`}
                                >
                                  {zone === 'freezer'
                                    ? t('temperatures.range_freezer')
                                    : zone === 'cold'
                                      ? t('temperatures.range_cold')
                                      : t('temperatures.range_hot')}
                                </span>
                              ))}
                              {findingsInSection > 0 && (
                                <span className="px-2 py-0.5 rounded-lg border text-[11px] font-bold tabular-nums bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border-red-200 dark:border-red-800">
                                  {t('temperatures.status_alert')}
                                </span>
                              )}
                            </div>
                          )}
                        </div>

                        <div className="p-3 sm:p-4 space-y-3">
                          {isTempCard && tempReading && (
                            <div className="space-y-2.5">
                              {/* Content description pills (informational items inside this single equipment unit) */}
                              {Array.isArray(section.questions) && section.questions.length > 0 && (
                                <div className="flex flex-wrap gap-1.5">
                                  {section.questions.map((q: any) => (
                                    <span
                                      key={q.id}
                                      className="inline-flex items-center px-2 py-0.5 rounded-md bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-[11px] font-medium text-slate-600 dark:text-slate-300"
                                    >
                                      {q.text}
                                    </span>
                                  ))}
                                </div>
                              )}

                              {/* Single unit reading + checked_at time pill */}
                              <div className="flex flex-wrap items-center gap-2">
                                <AnswerDisplay
                                  question={{
                                    text: section.questions?.[0]?.text || section.title,
                                    original_text:
                                      section.questions?.[0]?.original_text ||
                                      section.original_title ||
                                      section.title,
                                  }}
                                  value={tempReading.value !== null ? tempReading.value : undefined}
                                  type="temperaturas"
                                  sectionTitle={section.original_title || section.title}
                                />
                                {showUnitCheckedAt && (
                                  <span
                                    title={t('temperatures.time_taken_label')}
                                    className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] font-semibold text-slate-600 dark:text-slate-300 tabular-nums"
                                  >
                                    <Clock size={12} className="shrink-0 text-slate-400 dark:text-slate-500" />
                                    <span>{unitCheckedAt}</span>
                                  </span>
                                )}
                              </div>

                              {/* Compact legacy breakdown (ONLY when historical v0/v1/v2 log had differing values inside the same unit) */}
                              {tempReading.legacyDetails && tempReading.legacyDetails.length > 0 && (
                                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-[11px] tabular-nums">
                                  {tempReading.legacyDetails.map(d => (
                                    <span
                                      key={d.question_id}
                                      className={`font-semibold ${
                                        d.status === 'alert'
                                          ? 'text-red-700 dark:text-red-300'
                                          : d.status === 'ok'
                                            ? 'text-emerald-700 dark:text-emerald-300'
                                            : 'text-slate-500 dark:text-slate-400'
                                      }`}
                                    >
                                      {d.label}: {d.value === 'NA' ? 'N/A' : `${d.value}°F`}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}

                          {visibleItems.map(({ question: q, qIdx, value, comment, photos: qPhotos, isFinding, isNA, checkedAt, tempStatus }) => {
                            const formattedCheckedAt =
                              (type === 'temperaturas' || ASSISTANT_FIVE_TYPES.has(type)) && checkedAt
                                ? formatTempTime12h(checkedAt)
                                : ''
                            const showCheckedAt = Boolean(formattedCheckedAt && formattedCheckedAt !== '—')

                            return (
                              <div
                                key={`q-${sIdx}-${qIdx}`}
                                className={`rounded-xl p-3.5 sm:p-4 border transition-colors ${
                                  isFinding
                                    ? type === 'temperaturas' || type === 'sobrante'
                                      ? 'bg-red-50/40 dark:bg-red-950/15 border-red-200 dark:border-red-800/70'
                                      : 'bg-amber-50/40 dark:bg-amber-950/15 border-amber-200 dark:border-amber-800/70'
                                    : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800'
                                }`}
                              >
                                <div className="flex gap-3 items-start">
                                  <span
                                    className={`w-6 h-6 sm:w-7 sm:h-7 rounded-full flex items-center justify-center font-bold text-xs shrink-0 mt-0.5 tabular-nums ${
                                      isFinding
                                        ? type === 'temperaturas' || type === 'sobrante'
                                          ? 'bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-300'
                                          : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                                        : (type === 'temperaturas' && tempStatus === 'na') || (ASSISTANT_FIVE_TYPES.has(type) && isNA)
                                          ? 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                                          : value !== undefined
                                            ? 'bg-emerald-100 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
                                            : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
                                    }`}
                                  >
                                    {qIdx + 1}
                                  </span>

                                  <div className="flex-1 min-w-0 space-y-2.5">
                                    <h4 className="text-sm font-semibold text-slate-900 dark:text-white leading-snug">
                                      {q.text}
                                      {isNewQuestion(q.created_at) && (
                                        <span className="inline-flex items-center ml-2 px-1.5 py-0.5 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 text-[10px] font-semibold rounded-full border border-blue-200 dark:border-blue-800 align-middle">
                                          {t('inspections.form.dynamic.new_badge')}
                                        </span>
                                      )}
                                    </h4>

                                    <div className="flex flex-wrap items-center gap-2">
                                      <AnswerDisplay
                                        question={q}
                                        value={value}
                                        type={type}
                                        sectionTitle={section.original_title || section.title}
                                      />
                                      {showCheckedAt && (
                                        <span
                                          title={t('temperatures.time_taken_label')}
                                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] font-semibold text-slate-600 dark:text-slate-300 tabular-nums"
                                        >
                                          <Clock size={12} className="shrink-0 text-slate-400 dark:text-slate-500" />
                                          <span>{formattedCheckedAt}</span>
                                        </span>
                                      )}
                                    </div>

                                  {comment && (
                                    <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 flex items-start gap-2">
                                      <MessageSquare
                                        size={14}
                                        className="shrink-0 mt-0.5 text-slate-400 dark:text-slate-500"
                                      />
                                      <span className="whitespace-pre-wrap break-words italic">
                                        &ldquo;{comment}&rdquo;
                                      </span>
                                    </div>
                                  )}

                                  {qPhotos.length > 0 && (
                                    <div className="flex items-center gap-2 overflow-x-auto pt-1.5 border-t border-slate-100 dark:border-slate-800">
                                      {qPhotos.map((url, pIdx) => {
                                        const finalUrl = getEmbeddableImageUrl(url)
                                        const vid = isVideoUrl(finalUrl)
                                        return (
                                          <button
                                            key={`${q.id}-p-${pIdx}`}
                                            type="button"
                                            onClick={() => openViewer(pIdx, qPhotos)}
                                            aria-label={t('inspections.form.dynamic.preview_media')}
                                            className="shrink-0 rounded-xl overflow-hidden border border-slate-200 dark:border-slate-700 hover:opacity-90 cursor-pointer"
                                          >
                                            {vid ? (
                                              <video
                                                src={finalUrl}
                                                className="w-16 h-16 object-cover bg-black"
                                                muted
                                                playsInline
                                              />
                                            ) : (
                                              <img
                                                src={finalUrl}
                                                alt="Evidence"
                                                className="w-16 h-16 object-cover"
                                                referrerPolicy="no-referrer"
                                              />
                                            )}
                                          </button>
                                        )
                                      })}
                                    </div>
                                  )}
                                </div>
                              </div>
                            </div>
                            )
                          })}

                          {/* Per-equipment NOTAS & Photos for Temperaturas v2 */}
                          {hasTempEquipmentExtras && (
                            <div className="rounded-xl p-3.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-2.5">
                              <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wide text-slate-600 dark:text-slate-300">
                                <MessageSquare size={13} className="shrink-0 text-slate-400 dark:text-slate-500" />
                                <span>{t('temperatures.notes_title')}</span>
                              </div>
                              {equipmentNote && (
                                <p className="text-xs sm:text-sm font-medium text-slate-800 dark:text-slate-200 whitespace-pre-wrap break-words">
                                  {equipmentNote}
                                </p>
                              )}
                              {equipmentPhotos && equipmentPhotos.length > 0 && (
                                <div className="flex items-center gap-2 overflow-x-auto pt-1">
                                  {equipmentPhotos.map((url, pIdx) => {
                                    const finalUrl = getEmbeddableImageUrl(url)
                                    const vid = isVideoUrl(finalUrl)
                                    return (
                                      <button
                                        key={`sec-${section.id}-ep-${pIdx}`}
                                        type="button"
                                        onClick={() => openViewer(pIdx, equipmentPhotos)}
                                        aria-label={t('inspections.form.dynamic.preview_media')}
                                        className="shrink-0 rounded-xl overflow-hidden border border-slate-200 dark:border-slate-700 hover:opacity-90 cursor-pointer"
                                      >
                                        {vid ? (
                                          <video
                                            src={finalUrl}
                                            className="w-16 h-16 object-cover bg-black"
                                            muted
                                            playsInline
                                          />
                                        ) : (
                                          <img
                                            src={finalUrl}
                                            alt={t('temperatures.notes_title')}
                                            className="w-16 h-16 object-cover"
                                            referrerPolicy="no-referrer"
                                          />
                                        )}
                                      </button>
                                    )
                                  })}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      </section>
                    )
                  })
                )}

                {/* FINAL OBSERVATIONS */}
                {(activeRecord.comments || activeRecord.observaciones) && (
                  <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs space-y-2">
                    <h3 className="text-xs font-bold text-slate-600 dark:text-slate-400 uppercase tracking-wide">
                      {t('inspections.review.final_notes')}
                    </h3>
                    <p className="text-sm text-slate-800 dark:text-slate-200 whitespace-pre-wrap">
                      &ldquo;{activeRecord.comments || activeRecord.observaciones}&rdquo;
                    </p>
                  </section>
                )}

                {/* CLOSED NOTICE (Clean SM TEG Light + Dark Mode, NEVER bg-slate-900 in light mode!) */}
                {status === 'cerrado' && (
                  <section className="bg-slate-100 dark:bg-slate-800/80 border border-slate-300 dark:border-slate-700 rounded-2xl p-5 text-center space-y-1.5">
                    <ClipboardCheck size={24} className="mx-auto text-slate-600 dark:text-slate-300" />
                    <h3 className="text-sm font-bold text-slate-900 dark:text-white uppercase">
                      {t('inspections.review.closed_title')}
                    </h3>
                    <p className="text-xs text-slate-600 dark:text-slate-400">
                      {t('inspections.review.closed_subtitle')}
                    </p>
                  </section>
                )}
              </>
            )}

            {/* TAB 3: MOBILE NATIVE CHAT TAB (replaces floating FAB/drawer on < sm so it never collides with footer or keyboard) */}
            {activeTab === 'chat' && (
              <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-hidden flex flex-col min-h-[55dvh]">
                <div className="px-4 py-3 bg-slate-50 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2 text-slate-900 dark:text-white">
                  <MessageSquare size={16} className="text-red-600 dark:text-red-400 shrink-0" />
                  <span className="font-bold text-sm">{t('inspections.review.chat_title')}</span>
                  <span className="text-xs font-semibold text-slate-500 dark:text-slate-400 tabular-nums">
                    ({comments.length})
                  </span>
                </div>

                <div
                  ref={mobileChatContainerRef}
                  className="flex-1 overflow-y-auto p-3.5 space-y-3 bg-slate-50/60 dark:bg-slate-950 max-h-[50dvh]"
                >
                  {loadingComments && comments.length === 0 ? (
                    <SurpriseLoader size="sm" className="min-h-[140px] py-4" />
                  ) : comments.length === 0 ? (
                    <p className="text-xs text-center text-slate-500 dark:text-slate-400 py-8">
                      {t('inspections.review.chat_empty')}
                    </p>
                  ) : (
                    comments.map((comment: any, idx: number) => {
                      const isMe = String(comment.user_id) === String(currentUser?.id)
                      const msgDate = formatInspectionDate(comment.created_at, lang)
                      const msgTime = formatTimeLA(comment.created_at)
                      return (
                        <div
                          key={comment.id || `m-chat-${idx}`}
                          className={`flex flex-col ${isMe ? 'items-end' : 'items-start'}`}
                        >
                          <div
                            className={`max-w-[85%] px-3 py-2 rounded-2xl text-xs leading-relaxed border ${
                              isMe
                                ? 'bg-red-600 text-white border-red-600 rounded-br-sm'
                                : 'bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 border-slate-200 dark:border-slate-700 rounded-bl-sm'
                            }`}
                          >
                            {comment.content}
                          </div>
                          <span className="text-[10px] text-slate-500 dark:text-slate-400 mt-1 px-1 tabular-nums">
                            {isMe ? t('inspections.review.chat_you') : comment.user_name} · {msgDate} {msgTime}
                          </span>
                        </div>
                      )
                    })
                  )}
                </div>

                {chatError && (
                  <div className="px-3 py-1.5 bg-red-50 dark:bg-red-950/40 border-t border-red-200 dark:border-red-800 text-[11px] font-semibold text-red-700 dark:text-red-300">
                    {chatError}
                  </div>
                )}

                <div className="p-2.5 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 flex items-center gap-2">
                  <input
                    type="text"
                    value={newComment}
                    onChange={e => setNewComment(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && !e.shiftKey && !isChatDisabled) {
                        e.preventDefault()
                        handleSendComment()
                      }
                    }}
                    placeholder={chatPlaceholder}
                    disabled={isChatDisabled || sendingComment}
                    className="flex-1 min-h-[44px] px-3 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-base sm:text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 outline-none focus:border-red-500 disabled:opacity-50"
                  />
                  <button
                    type="button"
                    onClick={handleSendComment}
                    disabled={!newComment.trim() || sendingComment || isChatDisabled}
                    aria-label={t('inspections.review.chat_title')}
                    className="min-w-[44px] min-h-[44px] rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white flex items-center justify-center shrink-0 cursor-pointer"
                  >
                    {sendingComment ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
                  </button>
                </div>
              </section>
            )}

            {/* TAB 2: FULL PHOTOS GALLERY */}
            {activeTab === 'photos' && (
              <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs">
                {allInspectionPhotos.length === 0 ? (
                  <div className="py-12 text-center space-y-2">
                    <ImageIcon size={28} className="mx-auto text-slate-400" />
                    <p className="text-sm text-slate-500 dark:text-slate-400">{t('inspections.review.no_photos')}</p>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                    {allInspectionPhotos.map((url, idx) => {
                      const finalUrl = getEmbeddableImageUrl(url)
                      const vid = isVideoUrl(finalUrl)
                      return (
                        <button
                          key={`gal-${idx}`}
                          type="button"
                          onClick={() => openViewer(idx, allInspectionPhotos)}
                          aria-label={t('inspections.form.dynamic.preview_media')}
                          className="aspect-square rounded-xl overflow-hidden border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 hover:opacity-90 transition-opacity cursor-pointer"
                        >
                          {vid ? (
                            <video src={finalUrl} className="w-full h-full object-cover bg-black" muted playsInline />
                          ) : (
                            <img
                              src={finalUrl}
                              alt={`Evidence ${idx + 1}`}
                              className="w-full h-full object-cover"
                              referrerPolicy="no-referrer"
                            />
                          )}
                        </button>
                      )
                    })}
                  </div>
                )}
              </section>
            )}
          </div>
        </main>

        {/* VISIBLE BOTTOM ACTION BAR (Solo checklists de Asistentes y Managers; Supervisor cierra directo con calificación) */}
        {status !== 'cerrado' &&
          !isSupervisor &&
          (canApproveLegacy || canRejectLegacy || canCloseLegacy) && (
            <footer className="shrink-0 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 px-3 sm:px-6 py-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] print:hidden">
              <div className="max-w-4xl mx-auto flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {isSupervisor && canApproveSupervisor && status !== 'pendiente' && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => handleStatusChange('pendiente')}
                      className="min-h-[44px] flex-1 sm:flex-initial px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <Clock size={14} className="shrink-0" />
                      <span>{t('inspections.review.mark_pending')}</span>
                    </button>
                  )}

                  {((isSupervisor && canApproveSupervisor) || canRejectLegacy) && status !== 'rechazado' && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => setShowRejectBox(prev => !prev)}
                      className="min-h-[44px] flex-1 sm:flex-initial px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 border border-red-300 dark:border-red-800 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/30 text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <XCircle size={14} className="shrink-0" />
                      <span>{t('inspections.review.reject_needs_fix')}</span>
                    </button>
                  )}

                  {canCloseLegacy && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => handleStatusChange('cerrado')}
                      className="min-h-[44px] flex-1 sm:flex-initial px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <Send size={14} className="shrink-0" />
                      <span>{t('inspections.review.close_ticket')}</span>
                    </button>
                  )}
                </div>

                {((isSupervisor && canApproveSupervisor) || canApproveLegacy) && status !== 'aprobado' && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => handleStatusChange('aprobado')}
                    className="min-h-[44px] w-full sm:w-auto px-5 py-2 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-xs sm:text-sm font-bold flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    {saving ? <Loader2 size={15} className="animate-spin" /> : <CheckCircle size={15} className="shrink-0" />}
                    <span>
                      {isSupervisor && correctionStatus === 'corrected'
                        ? t('inspections.correction.verify_and_close')
                        : t('inspections.review.approve_and_close')}
                    </span>
                  </button>
                )}
              </div>
            </footer>
          )}
      </div>

      {/* DESKTOP FLOATING COMMENTS DRAWER (hidden on < sm where native Chat tab is used; gated by !viewerOpen) */}
      {chatOpen && !viewerOpen && (
        <div className="hidden sm:flex fixed bottom-20 right-6 z-[10000] w-[360px] max-w-[calc(100vw-3rem)] h-[440px] max-h-[65dvh] bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 flex-col overflow-hidden print:hidden">
          <div className="px-4 py-3 bg-slate-50 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-slate-900 dark:text-white">
              <MessageSquare size={16} className="text-red-600 dark:text-red-400" />
              <span className="font-bold text-sm">{t('inspections.review.chat_title')}</span>
            </div>
            <button
              type="button"
              onClick={() => setChatOpen(false)}
              aria-label={t('common.close')}
              className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-800 dark:hover:text-white cursor-pointer"
            >
              <X size={16} />
            </button>
          </div>

          <div
            ref={chatContainerRef}
            className="flex-1 overflow-y-auto p-3.5 space-y-3 bg-slate-50/60 dark:bg-slate-950"
          >
            {loadingComments && comments.length === 0 ? (
              <SurpriseLoader size="sm" className="min-h-[140px] py-4" />
            ) : comments.length === 0 ? (
              <p className="text-xs text-center text-slate-500 dark:text-slate-400 py-8">
                {t('inspections.review.chat_empty')}
              </p>
            ) : (
              comments.map((comment: any, idx: number) => {
                const isMe = String(comment.user_id) === String(currentUser?.id)
                const msgDate = formatInspectionDate(comment.created_at, lang)
                const msgTime = formatTimeLA(comment.created_at)
                return (
                  <div
                    key={comment.id || `chat-${idx}`}
                    className={`flex flex-col ${isMe ? 'items-end' : 'items-start'}`}
                  >
                    <div
                      className={`max-w-[85%] px-3 py-2 rounded-2xl text-xs leading-relaxed border ${
                        isMe
                          ? 'bg-red-600 text-white border-red-600 rounded-br-sm'
                          : 'bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 border-slate-200 dark:border-slate-700 rounded-bl-sm'
                      }`}
                    >
                      {comment.content}
                    </div>
                    <span className="text-[10px] text-slate-500 dark:text-slate-400 mt-1 px-1 tabular-nums">
                      {isMe ? t('inspections.review.chat_you') : comment.user_name} · {msgDate} {msgTime}
                    </span>
                  </div>
                )
              })
            )}
          </div>

          {chatError && (
            <div className="px-3 py-1.5 bg-red-50 dark:bg-red-950/40 border-t border-red-200 dark:border-red-800 text-[11px] font-semibold text-red-700 dark:text-red-300">
              {chatError}
            </div>
          )}

          <div className="p-2.5 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 flex items-center gap-2">
            <input
              type="text"
              value={newComment}
              onChange={e => setNewComment(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !isChatDisabled) {
                  e.preventDefault()
                  handleSendComment()
                }
              }}
              placeholder={chatPlaceholder}
              disabled={isChatDisabled || sendingComment}
              className="flex-1 min-h-[44px] px-3 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-base sm:text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 outline-none focus:border-red-500 disabled:opacity-50"
            />
            <button
              type="button"
              onClick={handleSendComment}
              disabled={!newComment.trim() || sendingComment || isChatDisabled}
              aria-label={t('inspections.review.chat_title')}
              className="min-w-[44px] min-h-[44px] rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white flex items-center justify-center shrink-0 cursor-pointer"
            >
              {sendingComment ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
            </button>
          </div>
        </div>
      )}

      {/* DESKTOP CHAT TOGGLE FAB (hidden on < sm where native Chat tab is used) */}
      {!viewerOpen && (
        <button
          type="button"
          onClick={() => setChatOpen(prev => !prev)}
          title={t('inspections.review.chat_tooltip')}
          aria-label={t('inspections.review.chat_title')}
          className={`hidden sm:flex fixed bottom-[max(4.75rem,calc(env(safe-area-inset-bottom)+4rem))] right-6 z-[10000] w-12 h-12 rounded-full items-center justify-center shadow-lg border transition-colors cursor-pointer print:hidden ${
            chatOpen
              ? 'bg-white dark:bg-slate-900 text-red-600 border-slate-300 dark:border-slate-700'
              : 'bg-red-600 hover:bg-red-700 text-white border-red-700'
          }`}
        >
          {comments.length > 0 && !chatOpen && (
            <span className="absolute -top-1 -right-1 min-w-[20px] h-5 px-1 rounded-full bg-white dark:bg-slate-800 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 text-[10px] font-bold flex items-center justify-center tabular-nums shadow-2xs">
              {comments.length}
            </span>
          )}
          {chatOpen ? <X size={20} /> : <MessageSquare size={20} />}
        </button>
      )}

      <ImageViewer
        isOpen={viewerOpen}
        onClose={() => setViewerOpen(false)}
        images={galleryImages}
        currentIndex={currentImageIndex}
        onNext={nextImage}
        onPrev={prevImage}
      />
    </>
  )
}
