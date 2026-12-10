'use client'

/**
 * @module app/admin/plantillas/[id]/page
 * @description Editor administrativo moderno de secciones, preguntas bilingües (ES/EN),
 *              políticas de fotos rotativas de 3 capas (`always`/`rotating`/`on_finding`/`optional`)
 *              y reglas de Drive-Thru para plantillas de Tacos Gavilan bajo estándar visual nativo SM TEG.
 * @businessRules
 * - Protegido estrictamente por `ProtectedRoute` (`admin` / `administrador`).
 * - Cumple `.agents/rules/server-db-protection.md`: proyección escalar explícita, lotes `<= 150`
 *   y guardado diferencial de orden con límite de concurrencia (`<= 3`).
 * - Al crear preguntas en plantillas de inspección (`type === 'inspection'`), usa `'compliance'` por defecto.
 * - Al seleccionar política de foto `photo_policy`, sincroniza automáticamente `required_photo`:
 *   `always` -> `required_photo = true`; `rotating` / `on_finding` / `optional` -> `required_photo = false`.
 * - Prioriza desactivación no destructiva (`active = false`) con reactivación en 1 clic para preservar historial.
 * - Limpia la caché local de `useDynamicChecklist` al guardar cambios para reflejo inmediato.
 * @dataFlow
 * - `getSupabaseClient()` (`templates`, `template_sections`, `template_questions` columnas explícitas)
 *   -> Drag & Drop (`Reorder`) + edición inline ES/EN + políticas de foto -> Supabase.
 * @notes
 * - [2026-12-03] Rediseño integral Opción B: formularios y confirmaciones inline (sin diálogos nativos ni adornos genéricos),
 *   botón Editar Sección funcional (ES/EN), selector visual de 4 políticas de foto, toggle Drive-Thru
 *   y resumen superior en vivo del balance de la plantilla.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'next/navigation'
import Link from 'next/link'
import { Reorder, useDragControls } from 'framer-motion'
import {
  AlertTriangle,
  ArrowLeft,
  BarChart3,
  Camera,
  Car,
  Check,
  CheckCircle2,
  CheckSquare,
  ClipboardList,
  Edit2,
  Eye,
  EyeOff,
  Globe,
  GripVertical,
  Hash,
  Info,
  MessageSquare,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Shuffle,
  Star,
  Trash2,
  Type,
  X,
  XCircle,
} from 'lucide-react'
import ProtectedRoute from '@/components/ProtectedRoute'
import SurpriseLoader from '@/components/SurpriseLoader'
import { getSupabaseClient } from '@/lib/supabase'
import { useLanguage } from '@/lib/i18n'

type PhotoPolicy = 'always' | 'rotating' | 'on_finding' | 'optional'

interface QuestionRow {
  id: number
  section_id: number
  text: string
  text_en: string | null
  type: string
  order_index: number
  active: boolean
  required: boolean
  required_photo: boolean
  required_comment: boolean
  photo_policy: PhotoPolicy
  applies_only_drivethru: boolean
  created_at?: string | null
}

interface SectionRow {
  id: number
  template_id: number
  title: string
  title_en: string | null
  color_theme: string
  order_index: number
  questions: QuestionRow[]
}

interface TemplateRow {
  id: number
  title: string
  code: string
  description: string | null
  type: string
  active: boolean
}

interface QuestionDraft {
  text: string
  text_en: string
  section_id: number
  type: string
  photo_policy: PhotoPolicy
  required_comment: boolean
  applies_only_drivethru: boolean
}

const ALLOWED_ADMIN_ROLES = ['admin', 'administrador']

const QUESTION_TYPES: ReadonlyArray<{
  value: string
  labelEs: string
  labelEn: string
  icon: React.ComponentType<{ className?: string }>
  warnInInspection?: boolean
}> = [
  {
    value: 'compliance',
    labelEs: 'Cumple / Parcial / No Cumple / N/A (100/60/0)',
    labelEn: 'Complies / Partial / Fail / N/A (100/60/0)',
    icon: ClipboardList,
  },
  {
    value: 'score_100',
    labelEs: 'Puntaje 0–100 (Equivalente a Cumple)',
    labelEn: 'Score 0–100 (Same as Compliance)',
    icon: ClipboardList,
  },
  {
    value: 'yes_no',
    labelEs: 'Sí / No / N/A (100 / 0)',
    labelEn: 'Yes / No / N/A (100 / 0)',
    icon: CheckSquare,
  },
  {
    value: 'text',
    labelEs: 'Texto libre (Informativo)',
    labelEn: 'Free Text (Informational)',
    icon: Type,
  },
  {
    value: 'photo',
    labelEs: 'Solo evidencia fotográfica',
    labelEn: 'Photo Evidence Only',
    icon: Camera,
  },
  {
    value: 'number',
    labelEs: 'Número físico (Temperatura / Peso)',
    labelEn: 'Numeric Value (Temp / Weight)',
    icon: Hash,
    warnInInspection: true,
  },
  {
    value: 'rating_5',
    labelEs: 'Estrellas (1–5)',
    labelEn: 'Star Rating (1–5)',
    icon: Star,
    warnInInspection: true,
  },
  {
    value: 'nps_10',
    labelEs: 'Escala NPS (0–10)',
    labelEn: 'NPS Scale (0–10)',
    icon: BarChart3,
    warnInInspection: true,
  },
]

const PHOTO_POLICIES: ReadonlyArray<{
  value: PhotoPolicy
  labelEs: string
  labelEn: string
  descEs: string
  descEn: string
  badgeCls: string
  activeBorderCls: string
}> = [
  {
    value: 'always',
    labelEs: 'Fija diaria',
    labelEn: 'Fixed Daily',
    descEs: 'Obligatoria en todas las visitas (máx. 4 críticas)',
    descEn: 'Required on every visit (max 4 critical)',
    badgeCls:
      'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-900/60',
    activeBorderCls:
      'border-red-600 bg-red-50/70 dark:bg-red-950/40 text-red-900 dark:text-red-200',
  },
  {
    value: 'rotating',
    labelEs: 'Rotativa (Sorpresa)',
    labelEn: 'Rotating (Surprise)',
    descEs: '4 al azar por tienda y día laboral LA',
    descEn: '4 selected per branch & LA business day',
    badgeCls:
      'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-900/60',
    activeBorderCls:
      'border-blue-600 bg-blue-50/70 dark:bg-blue-950/40 text-blue-900 dark:text-blue-200',
  },
  {
    value: 'on_finding',
    labelEs: 'Solo en hallazgo',
    labelEn: 'On Finding Only',
    descEs: 'Obligatoria al marcar Parcial o No Cumple',
    descEn: 'Required when marked Partial or Fail',
    badgeCls:
      'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900/60',
    activeBorderCls:
      'border-amber-500 bg-amber-50/70 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200',
  },
  {
    value: 'optional',
    labelEs: 'Opcional',
    labelEn: 'Optional',
    descEs: 'Foto opcional; nota obligatoria si falla',
    descEn: 'Photo optional; note required on finding',
    badgeCls:
      'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
    activeBorderCls:
      'border-slate-600 bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white',
  },
]

function normalizePhotoPolicy(raw: unknown, requiredPhoto?: boolean): PhotoPolicy {
  const s = String(raw || '').trim().toLowerCase()
  if (s === 'always' || s === 'rotating' || s === 'on_finding' || s === 'optional') {
    return s
  }
  return requiredPhoto ? 'always' : 'optional'
}

/** Runs async tasks with strict max concurrency (`<= 3`, per server-db-protection.md). */
async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  const cap = Math.max(1, Math.min(3, limit))
  let index = 0
  const runners = Array.from({ length: Math.min(cap, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++]
      await worker(current)
    }
  })
  await Promise.all(runners)
}

function clearTemplateClientCache(templateCode?: string | null) {
  if (typeof window === 'undefined' || !templateCode) return
  try {
    const prefixes = ['checklist_template_v3_', 'checklist_template_v4_', 'checklist_template_v5_', 'checklist_template_v6_', 'checklist_template_v7_']
    const langs = ['es', 'en']
    for (const prefix of prefixes) {
      for (const lang of langs) {
        window.localStorage.removeItem(`${prefix}${templateCode}_${lang}`)
      }
    }
  } catch {
    // ignore storage quota errors
  }
}

function DraggableSectionItem({
  section,
  className,
  children,
}: {
  section: SectionRow
  className: string
  children: (startDrag: (e: React.PointerEvent) => void) => React.ReactNode
}) {
  const dragControls = useDragControls()
  return (
    <Reorder.Item
      value={section}
      dragListener={false}
      dragControls={dragControls}
      className={className}
    >
      {children((e) => dragControls.start(e))}
    </Reorder.Item>
  )
}

function DraggableQuestionItem({
  question,
  className,
  children,
}: {
  question: QuestionRow
  className: string
  children: (startDrag: (e: React.PointerEvent) => void) => React.ReactNode
}) {
  const dragControls = useDragControls()
  return (
    <Reorder.Item
      value={question}
      dragListener={false}
      dragControls={dragControls}
      className={className}
    >
      {children((e) => dragControls.start(e))}
    </Reorder.Item>
  )
}

function TemplateEditorContent() {
  const { t, language } = useLanguage()
  const isEn = language === 'en'
  const tx = useCallback((es: string, en: string) => (isEn ? en : es), [isEn])

  const params = useParams()
  const rawId = Array.isArray(params?.id) ? params.id[0] : params?.id
  const templateId = rawId && /^\d+$/.test(String(rawId)) ? Number(rawId) : null

  const [template, setTemplate] = useState<TemplateRow | null>(null)
  const [sections, setSections] = useState<SectionRow[]>([])
  const [loading, setLoading] = useState(true)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  // Track persisted order_index to write ONLY changed rows when saving order
  const persistedSectionOrderRef = useRef<Map<number, number>>(new Map())
  const persistedQuestionOrderRef = useRef<Map<number, number>>(new Map())
  const [hasUnsavedOrder, setHasUnsavedOrder] = useState(false)
  const [savingOrder, setSavingOrder] = useState(false)

  // Filters / View options
  const [showInactive, setShowInactive] = useState(true)

  // Section create / edit states (inline UI forms)
  const [showNewSectionForm, setShowNewSectionForm] = useState(false)
  const [newSectionEs, setNewSectionEs] = useState('')
  const [newSectionEn, setNewSectionEn] = useState('')
  const [savingSection, setSavingSection] = useState(false)

  const [editingSectionId, setEditingSectionId] = useState<number | null>(null)
  const [editSectionEs, setEditSectionEs] = useState('')
  const [editSectionEn, setEditSectionEn] = useState('')

  // Question create / edit states (inline UI forms and confirmations)
  const [creatingInSectionId, setCreatingInSectionId] = useState<number | null>(null)
  const [createDraft, setCreateDraft] = useState<QuestionDraft>({
    text: '',
    text_en: '',
    section_id: 0,
    type: 'compliance',
    photo_policy: 'on_finding',
    required_comment: false,
    applies_only_drivethru: false,
  })
  const [savingQuestion, setSavingQuestion] = useState(false)

  const [editingQuestionId, setEditingQuestionId] = useState<number | null>(null)
  const [editDraft, setEditDraft] = useState<QuestionDraft | null>(null)

  // Inline confirmation for deactivate/delete
  const [confirmAction, setConfirmAction] = useState<{
    questionId: number
    mode: 'deactivate' | 'delete'
  } | null>(null)

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), 4500)
    return () => clearTimeout(timer)
  }, [notice])

  const isInspectionTemplate = Boolean(
    template && (template.type === 'inspection' || template.code.includes('supervisor'))
  )
  const defaultQuestionType = isInspectionTemplate ? 'compliance' : 'yes_no'

  const fetchTemplateData = useCallback(async () => {
    if (!templateId) {
      setErrorMsg(tx('ID de plantilla inválido.', 'Invalid template ID.'))
      setLoading(false)
      return
    }

    setLoading(true)
    setErrorMsg(null)

    try {
      const supabase = await getSupabaseClient()

      // 1. Template metadata (explicit scalar columns)
      const { data: tplRow, error: tplErr } = await supabase
        .from('templates')
        .select('id, code, title, description, type, active')
        .eq('id', templateId)
        .maybeSingle()

      if (tplErr) throw tplErr
      if (!tplRow) {
        setTemplate(null)
        setErrorMsg(tx('Plantilla no encontrada.', 'Template not found.'))
        return
      }

      const parsedTpl: TemplateRow = {
        id: Number(tplRow.id),
        code: String(tplRow.code || ''),
        title: String(tplRow.title || ''),
        description: tplRow.description ? String(tplRow.description) : null,
        type: String(tplRow.type || 'standard'),
        active: tplRow.active !== false,
      }
      setTemplate(parsedTpl)

      // 2. Sections (explicit columns including title_en)
      const { data: secData, error: secErr } = await supabase
        .from('template_sections')
        .select('id, template_id, title, title_en, color_theme, order_index')
        .eq('template_id', parsedTpl.id)
        .order('order_index', { ascending: true })
        .order('id', { ascending: true })

      if (secErr) throw secErr

      const sectionRows = secData || []
      const sectionIds = sectionRows.map((s: any) => Number(s.id))

      // 3. Questions (explicit scalar columns, chunked <= 150 per server-db-protection.md)
      const allQuestions: QuestionRow[] = []
      if (sectionIds.length > 0) {
        for (let i = 0; i < sectionIds.length; i += 150) {
          const chunk = sectionIds.slice(i, i + 150)
          const { data: qData, error: qErr } = await supabase
            .from('template_questions')
            .select(
              'id, section_id, text, text_en, type, order_index, active, required, required_photo, required_comment, photo_policy, applies_only_drivethru, created_at'
            )
            .in('section_id', chunk)
            .order('order_index', { ascending: true })
            .order('id', { ascending: true })

          if (qErr) throw qErr

          for (const q of qData || []) {
            const policy = normalizePhotoPolicy(q.photo_policy, Boolean(q.required_photo))
            allQuestions.push({
              id: Number(q.id),
              section_id: Number(q.section_id),
              text: String(q.text || ''),
              text_en: q.text_en ? String(q.text_en) : null,
              type: String(q.type || 'compliance'),
              order_index: Number(q.order_index) || 0,
              active: q.active !== false,
              required: q.required !== false,
              required_photo: policy === 'always' || Boolean(q.required_photo),
              required_comment: Boolean(q.required_comment),
              photo_policy: policy,
              applies_only_drivethru: Boolean(q.applies_only_drivethru),
              created_at: q.created_at || null,
            })
          }
        }
      }


      const secOrderMap = new Map<number, number>()
      const qOrderMap = new Map<number, number>()

      const assembled: SectionRow[] = sectionRows.map((sec: any) => {
        const sid = Number(sec.id)
        secOrderMap.set(sid, Number(sec.order_index) || 0)
        const qs = allQuestions
          .filter((q) => q.section_id === sid)
          .sort((a, b) => a.order_index - b.order_index || a.id - b.id)
        for (const q of qs) {
          qOrderMap.set(q.id, q.order_index)
        }
        return {
          id: sid,
          template_id: Number(sec.template_id),
          title: String(sec.title || ''),
          title_en: sec.title_en ? String(sec.title_en) : null,
          color_theme: String(sec.color_theme || 'slate'),
          order_index: Number(sec.order_index) || 0,
          questions: qs,
        }
      })

      persistedSectionOrderRef.current = secOrderMap
      persistedQuestionOrderRef.current = qOrderMap
      setSections(assembled)
      setHasUnsavedOrder(false)
    } catch (err: any) {
      console.error('Error loading template editor:', err)
      setErrorMsg(
        err?.message ||
          tx('Error al cargar los detalles de la plantilla.', 'Failed to load template details.')
      )
    } finally {
      setLoading(false)
    }
  }, [templateId, tx])

  useEffect(() => {
    fetchTemplateData()
  }, [fetchTemplateData])

  // Live template balance metrics
  const balance = useMemo(() => {
    let activeCount = 0
    let inactiveCount = 0
    let alwaysCount = 0
    let rotatingCount = 0
    let onFindingCount = 0
    let optionalCount = 0
    let driveThruCount = 0
    let missingEnCount = 0

    for (const sec of sections) {
      for (const q of sec.questions) {
        if (!q.active) {
          inactiveCount += 1
          continue
        }
        activeCount += 1
        if (q.photo_policy === 'always') alwaysCount += 1
        else if (q.photo_policy === 'rotating') rotatingCount += 1
        else if (q.photo_policy === 'on_finding') onFindingCount += 1
        else optionalCount += 1
        if (q.applies_only_drivethru) driveThruCount += 1
        if (!q.text_en || !q.text_en.trim()) missingEnCount += 1
      }
    }

    return {
      activeCount,
      inactiveCount,
      alwaysCount,
      rotatingCount,
      onFindingCount,
      optionalCount,
      driveThruCount,
      missingEnCount,
    }
  }, [sections])

  // Differential order save with concurrency cap <= 3 (server-db-protection.md)
  const handleSaveOrder = async () => {
    setSavingOrder(true)
    try {
      const supabase = await getSupabaseClient()

      const changedSections: Array<{ id: number; order_index: number }> = []
      sections.forEach((sec, idx) => {
        if (persistedSectionOrderRef.current.get(sec.id) !== idx) {
          changedSections.push({ id: sec.id, order_index: idx })
        }
      })

      const changedQuestions: Array<{ id: number; order_index: number }> = []
      sections.forEach((sec) => {
        sec.questions.forEach((q, idx) => {
          if (persistedQuestionOrderRef.current.get(q.id) !== idx) {
            changedQuestions.push({ id: q.id, order_index: idx })
          }
        })
      })

      if (changedSections.length === 0 && changedQuestions.length === 0) {
        setHasUnsavedOrder(false)
        setNotice({
          type: 'success',
          text: tx('El orden ya está actualizado.', 'Order is already up to date.'),
        })
        return
      }

      await runWithConcurrency(changedSections, 3, async (upd) => {
        const { error } = await supabase
          .from('template_sections')
          .update({ order_index: upd.order_index })
          .eq('id', upd.id)
        if (error) throw error
        persistedSectionOrderRef.current.set(upd.id, upd.order_index)
      })

      await runWithConcurrency(changedQuestions, 3, async (upd) => {
        const { error } = await supabase
          .from('template_questions')
          .update({ order_index: upd.order_index })
          .eq('id', upd.id)
        if (error) throw error
        persistedQuestionOrderRef.current.set(upd.id, upd.order_index)
      })

      // Update in-memory order_index numbers
      setSections((prev) =>
        prev.map((sec, sIdx) => ({
          ...sec,
          order_index: sIdx,
          questions: sec.questions.map((q, qIdx) => ({ ...q, order_index: qIdx })),
        }))
      )
      setHasUnsavedOrder(false)
      clearTemplateClientCache(template?.code)
      setNotice({
        type: 'success',
        text: tx(
          `Orden guardado (${changedSections.length + changedQuestions.length} cambios aplicados).`,
          `Order saved (${changedSections.length + changedQuestions.length} changes applied).`
        ),
      })
    } catch (err: any) {
      console.error('Error saving order:', err)
      setNotice({
        type: 'error',
        text: err?.message || tx('No se pudo guardar el orden.', 'Could not save order.'),
      })
    } finally {
      setSavingOrder(false)
    }
  }

  // Create section (inline form)
  const handleCreateSection = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!template || !newSectionEs.trim()) return

    setSavingSection(true)
    try {
      const supabase = await getSupabaseClient()
      const nextOrder = sections.length
      const { data, error } = await supabase
        .from('template_sections')
        .insert({
          template_id: template.id,
          title: newSectionEs.trim(),
          title_en: newSectionEn.trim() || null,
          order_index: nextOrder,
          color_theme: 'slate',
        })
        .select('id, template_id, title, title_en, color_theme, order_index')
        .single()

      if (error) throw error

      const created: SectionRow = {
        id: Number(data.id),
        template_id: Number(data.template_id),
        title: String(data.title || ''),
        title_en: data.title_en ? String(data.title_en) : null,
        color_theme: String(data.color_theme || 'slate'),
        order_index: Number(data.order_index) || nextOrder,
        questions: [],
      }

      persistedSectionOrderRef.current.set(created.id, created.order_index)
      setSections((prev) => [...prev, created])
      setNewSectionEs('')
      setNewSectionEn('')
      setShowNewSectionForm(false)
      clearTemplateClientCache(template.code)
      setNotice({
        type: 'success',
        text: tx('Sección creada correctamente.', 'Section created successfully.'),
      })
    } catch (err: any) {
      console.error('Error creating section:', err)
      setNotice({
        type: 'error',
        text: err?.message || tx('Error al crear la sección.', 'Failed to create section.'),
      })
    } finally {
      setSavingSection(false)
    }
  }

  // Edit section title (ES + EN)
  const startEditSection = (sec: SectionRow) => {
    setEditingSectionId(sec.id)
    setEditSectionEs(sec.title)
    setEditSectionEn(sec.title_en || '')
  }

  const handleSaveSectionEdit = async (secId: number) => {
    if (!editSectionEs.trim()) return
    setSavingSection(true)
    try {
      const supabase = await getSupabaseClient()
      const updates = {
        title: editSectionEs.trim(),
        title_en: editSectionEn.trim() || null,
      }
      const { error } = await supabase.from('template_sections').update(updates).eq('id', secId)
      if (error) throw error

      setSections((prev) =>
        prev.map((s) => (s.id === secId ? { ...s, title: updates.title, title_en: updates.title_en } : s))
      )
      setEditingSectionId(null)
      clearTemplateClientCache(template?.code)
      setNotice({
        type: 'success',
        text: tx('Sección actualizada correctamente.', 'Section updated successfully.'),
      })
    } catch (err: any) {
      console.error('Error updating section:', err)
      setNotice({
        type: 'error',
        text: err?.message || tx('No se pudo actualizar la sección.', 'Could not update section.'),
      })
    } finally {
      setSavingSection(false)
    }
  }

  // Open inline create question form inside a section
  const openCreateQuestion = (sectionId: number) => {
    setEditingQuestionId(null)
    setEditDraft(null)
    setConfirmAction(null)
    setCreatingInSectionId(sectionId)
    setCreateDraft({
      text: '',
      text_en: '',
      section_id: sectionId,
      type: defaultQuestionType,
      photo_policy: isInspectionTemplate ? 'on_finding' : 'optional',
      required_comment: false,
      applies_only_drivethru: false,
    })
  }

  const handleCreateQuestion = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!creatingInSectionId || !createDraft.text.trim()) return

    setSavingQuestion(true)
    try {
      const supabase = await getSupabaseClient()
      const targetSec = sections.find((s) => s.id === creatingInSectionId)
      const nextOrder = targetSec ? targetSec.questions.length : 0
      const requiredPhoto = createDraft.photo_policy === 'always'

      const { data, error } = await supabase
        .from('template_questions')
        .insert({
          section_id: creatingInSectionId,
          text: createDraft.text.trim(),
          text_en: createDraft.text_en.trim() || null,
          type: createDraft.type,
          order_index: nextOrder,
          active: true,
          required: true,
          required_photo: requiredPhoto,
          required_comment: createDraft.required_comment,
          photo_policy: createDraft.photo_policy,
          applies_only_drivethru: createDraft.applies_only_drivethru,
        })
        .select(
          'id, section_id, text, text_en, type, order_index, active, required, required_photo, required_comment, photo_policy, applies_only_drivethru, created_at'
        )
        .single()

      if (error) throw error

      const created: QuestionRow = {
        id: Number(data.id),
        section_id: Number(data.section_id),
        text: String(data.text || ''),
        text_en: data.text_en ? String(data.text_en) : null,
        type: String(data.type || defaultQuestionType),
        order_index: Number(data.order_index) || nextOrder,
        active: data.active !== false,
        required: data.required !== false,
        required_photo: Boolean(data.required_photo),
        photo_policy: normalizePhotoPolicy(data.photo_policy, Boolean(data.required_photo)),
        applies_only_drivethru: Boolean(data.applies_only_drivethru),
        required_comment: Boolean(data.required_comment),
        created_at: data.created_at || null,
      }

      persistedQuestionOrderRef.current.set(created.id, created.order_index)
      setSections((prev) =>
        prev.map((sec) =>
          sec.id === creatingInSectionId
            ? { ...sec, questions: [...sec.questions, created] }
            : sec
        )
      )
      setCreatingInSectionId(null)
      clearTemplateClientCache(template?.code)
      setNotice({
        type: 'success',
        text: tx('Pregunta agregada correctamente.', 'Question added successfully.'),
      })
    } catch (err: any) {
      console.error('Error creating question:', err)
      setNotice({
        type: 'error',
        text: err?.message || tx('No se pudo crear la pregunta.', 'Could not create question.'),
      })
    } finally {
      setSavingQuestion(false)
    }
  }

  // Open inline edit question form
  const startEditQuestion = (q: QuestionRow) => {
    setCreatingInSectionId(null)
    setConfirmAction(null)
    setEditingQuestionId(q.id)
    setEditDraft({
      text: q.text,
      text_en: q.text_en || '',
      section_id: q.section_id,
      type: q.type,
      photo_policy: q.photo_policy,
      required_comment: q.required_comment,
      applies_only_drivethru: q.applies_only_drivethru,
    })
  }

  const handleSaveQuestionEdit = async (qId: number, originalSectionId: number) => {
    if (!editDraft || !editDraft.text.trim()) return

    setSavingQuestion(true)
    try {
      const supabase = await getSupabaseClient()
      const requiredPhoto = editDraft.photo_policy === 'always'
      const movedAcrossSections = editDraft.section_id !== originalSectionId
      const targetSection = movedAcrossSections
        ? sections.find((s) => s.id === editDraft.section_id)
        : null
      const movedOrderIndex = targetSection ? targetSection.questions.length : undefined

      const updates: {
        text: string
        text_en: string | null
        section_id: number
        type: string
        photo_policy: PhotoPolicy
        required_photo: boolean
        required_comment: boolean
        applies_only_drivethru: boolean
        order_index?: number
      } = {
        text: editDraft.text.trim(),
        text_en: editDraft.text_en.trim() || null,
        section_id: editDraft.section_id,
        type: editDraft.type,
        photo_policy: editDraft.photo_policy,
        required_photo: requiredPhoto,
        required_comment: editDraft.required_comment,
        applies_only_drivethru: editDraft.applies_only_drivethru,
        ...(movedAcrossSections && movedOrderIndex !== undefined
          ? { order_index: movedOrderIndex }
          : {}),
      }

      const { error } = await supabase.from('template_questions').update(updates).eq('id', qId)
      if (error) throw error

      if (movedAcrossSections && movedOrderIndex !== undefined) {
        persistedQuestionOrderRef.current.set(qId, movedOrderIndex)
      }

      setSections((prev) => {
        if (editDraft.section_id === originalSectionId) {
          return prev.map((sec) => ({
            ...sec,
            questions: sec.questions.map((q) => (q.id === qId ? { ...q, ...updates } : q)),
          }))
        }

        let movedQuestion: QuestionRow | null = null
        const withoutOld = prev.map((sec) => {
          const found = sec.questions.find((q) => q.id === qId)
          if (found) {
            movedQuestion = { ...found, ...updates }
            return { ...sec, questions: sec.questions.filter((q) => q.id !== qId) }
          }
          return sec
        })
        if (!movedQuestion) return prev
        return withoutOld.map((sec) =>
          sec.id === editDraft.section_id
            ? { ...sec, questions: [...sec.questions, movedQuestion!] }
            : sec
        )
      })

      setEditingQuestionId(null)
      setEditDraft(null)
      clearTemplateClientCache(template?.code)
      setNotice({
        type: 'success',
        text: tx('Pregunta actualizada correctamente.', 'Question updated successfully.'),
      })
    } catch (err: any) {
      console.error('Error updating question:', err)
      setNotice({
        type: 'error',
        text: err?.message || tx('No se pudo actualizar la pregunta.', 'Could not update question.'),
      })
    } finally {
      setSavingQuestion(false)
    }
  }

  // Non-destructive toggle active (recommended default to protect inspection history)
  const handleToggleQuestionActive = async (q: QuestionRow, nextActive: boolean) => {
    setSavingQuestion(true)
    try {
      const supabase = await getSupabaseClient()
      const updates: Record<string, any> = {
        active: nextActive,
        required: nextActive,
      }
      if (!nextActive) {
        updates.required_photo = false
      } else {
        updates.required_photo = q.photo_policy === 'always'
      }

      const { error } = await supabase.from('template_questions').update(updates).eq('id', q.id)
      if (error) throw error

      setSections((prev) =>
        prev.map((sec) => ({
          ...sec,
          questions: sec.questions.map((item) =>
            item.id === q.id
              ? {
                  ...item,
                  active: nextActive,
                  required: nextActive,
                  required_photo: updates.required_photo,
                }
              : item
          ),
        }))
      )
      setConfirmAction(null)
      clearTemplateClientCache(template?.code)
      setNotice({
        type: 'success',
        text: nextActive
          ? tx('Pregunta reactivada correctamente.', 'Question reactivated successfully.')
          : tx(
              'Pregunta desactivada (historial conservado). Puedes reactivarla cuando quieras.',
              'Question deactivated (history preserved). You can reactivate it anytime.'
            ),
      })
    } catch (err: any) {
      console.error('Error toggling question active:', err)
      setNotice({
        type: 'error',
        text: err?.message || tx('No se pudo cambiar el estado.', 'Could not change status.'),
      })
    } finally {
      setSavingQuestion(false)
    }
  }

  // Permanent delete (only after explicit inline choice)
  const handlePermanentDeleteQuestion = async (qId: number) => {
    setSavingQuestion(true)
    try {
      const supabase = await getSupabaseClient()
      const { error } = await supabase.from('template_questions').delete().eq('id', qId)
      if (error) throw error

      setSections((prev) =>
        prev.map((sec) => ({
          ...sec,
          questions: sec.questions.filter((q) => q.id !== qId),
        }))
      )
      persistedQuestionOrderRef.current.delete(qId)
      setConfirmAction(null)
      clearTemplateClientCache(template?.code)
      setNotice({
        type: 'success',
        text: tx('Pregunta eliminada permanentemente.', 'Question permanently deleted.'),
      })
    } catch (err: any) {
      console.error('Error deleting question:', err)
      setNotice({
        type: 'error',
        text: err?.message || tx('No se pudo eliminar la pregunta.', 'Could not delete question.'),
      })
    } finally {
      setSavingQuestion(false)
    }
  }

  const handleReorderSections = (next: SectionRow[]) => {
    setSections(next)
    setHasUnsavedOrder(true)
  }

  const handleReorderQuestions = (sectionId: number, nextVisibleQs: QuestionRow[]) => {
    setSections((prev) =>
      prev.map((sec) => {
        if (sec.id !== sectionId) return sec
        if (showInactive) {
          return { ...sec, questions: nextVisibleQs }
        }
        const visibleIds = new Set(nextVisibleQs.map((q) => q.id))
        const hiddenQs = sec.questions.filter((q) => !visibleIds.has(q.id))
        return { ...sec, questions: [...nextVisibleQs, ...hiddenQs] }
      })
    )
    setHasUnsavedOrder(true)
  }

  const renderPolicySelector = (
    current: PhotoPolicy,
    onSelect: (policy: PhotoPolicy) => void
  ) => (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
      {PHOTO_POLICIES.map((pol) => {
        const isSelected = current === pol.value
        return (
          <button
            key={pol.value}
            type="button"
            onClick={() => onSelect(pol.value)}
            className={`text-left p-2 sm:p-2.5 rounded-xl border-2 transition-all cursor-pointer ${
              isSelected
                ? pol.activeBorderCls
                : 'bg-white dark:bg-slate-950 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:border-slate-300 dark:hover:border-slate-600'
            }`}
          >
            <div className="flex items-center justify-between gap-1">
              <span className="text-xs font-bold">{isEn ? pol.labelEn : pol.labelEs}</span>
              {isSelected && <Check className="w-3.5 h-3.5 shrink-0" />}
            </div>
            <p className="text-[11px] opacity-80 mt-0.5 leading-snug">
              {isEn ? pol.descEn : pol.descEs}
            </p>
          </button>
        )
      })}
    </div>
  )

  if (loading) return <SurpriseLoader fullScreen message={tx('Cargando plantilla...', 'Loading template...')} />

  if (errorMsg || !template) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4 py-10 bg-slate-50 dark:bg-slate-950">
        <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-sm text-center space-y-4">
          <div className="mx-auto w-12 h-12 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 flex items-center justify-center text-red-600 dark:text-red-400">
            <AlertTriangle className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <h2 className="text-lg font-bold text-slate-900 dark:text-white">
              {tx('Error al cargar plantilla', 'Error loading template')}
            </h2>
            <p className="text-sm text-slate-600 dark:text-slate-400">
              {errorMsg || tx('Plantilla no encontrada.', 'Template not found.')}
            </p>
          </div>
          <div className="flex items-center justify-center gap-2.5 pt-2">
            <button
              type="button"
              onClick={() => fetchTemplateData()}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-bold cursor-pointer"
            >
              <RefreshCw className="w-4 h-4" />
              <span>{tx('Reintentar', 'Retry')}</span>
            </button>
            <Link
              href="/admin/plantillas"
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 text-sm font-semibold"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>{tx('Volver', 'Back')}</span>
            </Link>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="w-full min-w-0 font-sans">
      <div className="max-w-6xl mx-auto px-3 sm:px-4 lg:px-0 py-3 lg:py-0 pb-6 space-y-4 sm:space-y-5">
        {/* 1. CABECERA LIMPIA SM TEG */}
        <header className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3 sm:gap-4 border-b border-slate-200 dark:border-slate-800 pb-4 sm:pb-5">
          <div className="flex items-start gap-3 min-w-0">
            <Link
              href="/admin/plantillas"
              aria-label={tx('Volver a plantillas', 'Back to templates')}
              className="mt-0.5 min-w-[42px] min-h-[42px] flex items-center justify-center rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 shadow-2xs transition-colors shrink-0"
            >
              <ArrowLeft className="w-4 h-4" />
            </Link>
            <div className="min-w-0">
              <h1 className="text-lg sm:text-xl md:text-2xl font-bold tracking-tight text-slate-900 dark:text-white leading-tight break-words">
                {template.title}
              </h1>
              <div className="flex flex-wrap items-center gap-2 mt-1">
                <span className="text-xs font-mono font-semibold text-slate-500 dark:text-slate-400 bg-white dark:bg-slate-900 px-2 py-0.5 rounded-md border border-slate-200 dark:border-slate-800">
                  {template.code}
                </span>
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  {sections.length} {tx('secciones', 'sections')}
                </span>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 w-full lg:w-auto shrink-0">
            <button
              type="button"
              onClick={() => setShowNewSectionForm((v) => !v)}
              className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs sm:text-sm font-semibold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
            >
              <Plus className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
              <span className="truncate">{tx('Nueva Sección', 'New Section')}</span>
            </button>

            <button
              type="button"
              onClick={handleSaveOrder}
              disabled={savingOrder || !hasUnsavedOrder}
              className={`min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl text-xs sm:text-sm font-bold shadow-sm transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                hasUnsavedOrder
                  ? 'bg-red-600 hover:bg-red-700 text-white'
                  : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border border-slate-300 dark:border-slate-700'
              }`}
            >
              <Save className="w-4 h-4" />
              <span>
                {savingOrder
                  ? tx('Guardando...', 'Saving...')
                  : tx('Guardar Orden', 'Save Order')}
              </span>
            </button>
          </div>
        </header>

        {/* Feedback Banner */}
        {notice && (
          <div
            className={`flex items-center justify-between gap-3 px-4 py-3 rounded-xl border text-sm font-semibold ${
              notice.type === 'success'
                ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300'
                : 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-700 dark:text-red-300'
            }`}
          >
            <div className="flex items-center gap-2">
              {notice.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <XCircle className="w-4 h-4 shrink-0" />
              )}
              <span>{notice.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label={t('common.close')}
              className="p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* 2. RESUMEN EN VIVO DEL BALANCE DE LA PLANTILLA */}
        <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-3 sm:p-4 shadow-2xs space-y-2.5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div className="grid grid-cols-3 sm:flex sm:flex-wrap items-center gap-1.5 sm:gap-2 text-[11px] sm:text-xs font-bold tabular-nums">
              <span className="inline-flex items-center justify-center sm:justify-start px-2 sm:px-2.5 py-1.5 sm:py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white border border-slate-200 dark:border-slate-700 truncate">
                {balance.activeCount} {tx('activas', 'active')}
              </span>
              <span className="inline-flex items-center justify-center sm:justify-start gap-1 px-2 sm:px-2.5 py-1.5 sm:py-1 rounded-lg bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-900/60 truncate">
                <Camera className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0" />
                <span>{balance.alwaysCount} {tx('Fijas', 'Fixed')}</span>
              </span>
              <span className="inline-flex items-center justify-center sm:justify-start gap-1 px-2 sm:px-2.5 py-1.5 sm:py-1 rounded-lg bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-900/60 truncate">
                <Shuffle className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0" />
                <span>
                  {balance.rotatingCount} {tx('Rotativas', 'Rotating')}
                  {balance.rotatingCount > 0 && (
                    <span className="hidden sm:inline">
                      {tx(' (4 sorpresa/visita)', ' (4 surprise/visit)')}
                    </span>
                  )}
                </span>
              </span>
              <span className="inline-flex items-center justify-center sm:justify-start gap-1 px-2 sm:px-2.5 py-1.5 sm:py-1 rounded-lg bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-900/60 truncate">
                <AlertTriangle className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0" />
                <span>{balance.onFindingCount} {tx('Hallazgo', 'Finding')}</span>
              </span>
              <span className="inline-flex items-center justify-center sm:justify-start px-2 sm:px-2.5 py-1.5 sm:py-1 rounded-lg bg-slate-50 dark:bg-slate-800/70 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 truncate">
                {balance.optionalCount} {tx('Opc.', 'Opt.')}
              </span>
              {balance.driveThruCount > 0 && (
                <span className="inline-flex items-center justify-center sm:justify-start gap-1 px-2 sm:px-2.5 py-1.5 sm:py-1 rounded-lg bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-900/60 truncate">
                  <Car className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0" />
                  <span>{balance.driveThruCount} DT</span>
                </span>
              )}
              {balance.missingEnCount > 0 && (
                <span className="col-span-3 sm:col-span-1 inline-flex items-center justify-center sm:justify-start gap-1 px-2 sm:px-2.5 py-1.5 sm:py-1 rounded-lg bg-amber-50 dark:bg-amber-950/30 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                  <Globe className="w-3 h-3 sm:w-3.5 sm:h-3.5 shrink-0" />
                  <span>{balance.missingEnCount} {tx('sin texto EN', 'missing EN')}</span>
                </span>
              )}
            </div>

            {balance.inactiveCount > 0 && (
              <button
                type="button"
                onClick={() => setShowInactive((v) => !v)}
                className="min-h-[38px] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-950 text-slate-600 dark:text-slate-300 border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer w-full sm:w-auto shrink-0"
              >
                {showInactive ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                <span>
                  {showInactive
                    ? tx(`Ocultar inactivas (${balance.inactiveCount})`, `Hide inactive (${balance.inactiveCount})`)
                    : tx(`Mostrar inactivas (${balance.inactiveCount})`, `Show inactive (${balance.inactiveCount})`)}
                </span>
              </button>
            )}
          </div>
        </section>

        {/* Formulario inline para Nueva Sección */}
        {showNewSectionForm && (
          <form
            onSubmit={handleCreateSection}
            className="bg-white dark:bg-slate-900 rounded-2xl border-2 border-red-200 dark:border-red-900/60 p-4 sm:p-5 shadow-2xs space-y-3"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                {tx('Agregar Nueva Sección', 'Add New Section')}
              </h2>
              <button
                type="button"
                onClick={() => setShowNewSectionForm(false)}
                className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                  {tx('Título Español *', 'Spanish Title *')}
                </label>
                <input
                  type="text"
                  required
                  value={newSectionEs}
                  onChange={(e) => setNewSectionEs(e.target.value)}
                  placeholder={tx('Ej. Equipo/Estaciones', 'e.g. Equipo/Estaciones')}
                  className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-medium focus:outline-none focus:ring-2 focus:ring-red-500"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                  {tx('Título Inglés (EN)', 'English Title (EN)')}
                </label>
                <input
                  type="text"
                  value={newSectionEn}
                  onChange={(e) => setNewSectionEn(e.target.value)}
                  placeholder="e.g. Equipment/Stations"
                  className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-medium focus:outline-none focus:ring-2 focus:ring-red-500"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowNewSectionForm(false)}
                className="px-4 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold cursor-pointer"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={savingSection || !newSectionEs.trim()}
                className="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
              >
                {savingSection ? tx('Creando...', 'Creating...') : tx('Crear Sección', 'Create Section')}
              </button>
            </div>
          </form>
        )}

        {/* 3. LISTA DE SECCIONES Y PREGUNTAS (DRAG & DROP) */}
        <Reorder.Group axis="y" values={sections} onReorder={handleReorderSections} className="space-y-5">
          {sections.map((section) => {
            const visibleQuestions = showInactive
              ? section.questions
              : section.questions.filter((q) => q.active)
            const activeInSec = section.questions.filter((q) => q.active).length

            return (
              <DraggableSectionItem
                key={section.id}
                section={section}
                className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-hidden"
              >
                {(startSectionDrag) => (
                <>
                {/* Section Header */}
                <div className="px-4 sm:px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-800/60">
                  {editingSectionId === section.id ? (
                    <div className="space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                            {tx('Nombre Sección (ES) *', 'Section Name (ES) *')}
                          </label>
                          <input
                            type="text"
                            autoFocus
                            value={editSectionEs}
                            onChange={(e) => setEditSectionEs(e.target.value)}
                            className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                            {tx('Nombre Sección (EN)', 'Section Name (EN)')}
                          </label>
                          <input
                            type="text"
                            value={editSectionEn}
                            onChange={(e) => setEditSectionEn(e.target.value)}
                            placeholder="English section title..."
                            className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500"
                          />
                        </div>
                      </div>
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setEditingSectionId(null)}
                          className="px-3.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold cursor-pointer"
                        >
                          {t('common.cancel')}
                        </button>
                        <button
                          type="button"
                          disabled={savingSection || !editSectionEs.trim()}
                          onClick={() => handleSaveSectionEdit(section.id)}
                          className="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" />
                          <span>{t('common.save')}</span>
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2 min-w-0">
                        <button
                          type="button"
                          onPointerDown={startSectionDrag}
                          aria-label={tx('Arrastrar para reordenar sección', 'Drag to reorder section')}
                          className="touch-none select-none cursor-grab active:cursor-grabbing min-w-[36px] min-h-[36px] -ml-1.5 flex items-center justify-center rounded-lg text-slate-400 dark:text-slate-500 hover:bg-slate-200/60 dark:hover:bg-slate-700/60 shrink-0"
                        >
                          <GripVertical className="w-5 h-5" />
                        </button>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white line-clamp-2 sm:truncate">
                              {section.title}
                            </h2>
                            <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 tabular-nums">
                              {activeInSec}
                            </span>
                          </div>
                          {section.title_en ? (
                            <p className="text-xs text-slate-500 dark:text-slate-400 truncate mt-0.5">
                              EN: {section.title_en}
                            </p>
                          ) : (
                            <p className="text-[11px] text-amber-600 dark:text-amber-400 mt-0.5">
                              {tx('Sin traducción al inglés (title_en)', 'Missing English title (title_en)')}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => startEditSection(section)}
                          title={tx('Editar título de sección (ES/EN)', 'Edit section title (ES/EN)')}
                          aria-label={tx('Editar sección', 'Edit section')}
                          className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg text-slate-500 dark:text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors cursor-pointer"
                        >
                          <Edit2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Questions List */}
                <Reorder.Group
                  axis="y"
                  values={visibleQuestions}
                  onReorder={(newQs) => handleReorderQuestions(section.id, newQs)}
                  className="divide-y divide-slate-100 dark:divide-slate-800"
                >
                  {visibleQuestions.length === 0 && (
                    <div className="py-8 px-4 text-center text-sm text-slate-400 dark:text-slate-500">
                      {tx('Sin preguntas visibles en esta sección.', 'No visible questions in this section.')}
                    </div>
                  )}

                  {visibleQuestions.map((q, qIdx) => {
                    const isEditingThis = editingQuestionId === q.id && editDraft !== null
                    const policyMeta =
                      PHOTO_POLICIES.find((p) => p.value === q.photo_policy) || PHOTO_POLICIES[3]
                    const typeMeta =
                      QUESTION_TYPES.find((qt) => qt.value === q.type) || QUESTION_TYPES[0]
                    const TypeIcon = typeMeta.icon
                    const showWarnInEdit =
                      isEditingThis &&
                      isInspectionTemplate &&
                      QUESTION_TYPES.find((qt) => qt.value === editDraft.type)?.warnInInspection

                    return (
                      <DraggableQuestionItem
                        key={q.id}
                        question={q}
                        className={`p-3.5 sm:px-5 sm:py-4 transition-colors ${
                          !q.active
                            ? 'bg-slate-50/70 dark:bg-slate-950/50 opacity-75'
                            : 'bg-white dark:bg-slate-900 hover:bg-slate-50/60 dark:hover:bg-slate-800/40'
                        }`}
                      >
                        {(startQuestionDrag) =>
                          isEditingThis && editDraft ? (
                          <div className="space-y-4 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 rounded-xl p-4">
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                              <div>
                                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                                  {tx('Pregunta en Español *', 'Question in Spanish *')}
                                </label>
                                <input
                                  type="text"
                                  autoFocus
                                  value={editDraft.text}
                                  onChange={(e) => setEditDraft({ ...editDraft, text: e.target.value })}
                                  className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-medium focus:outline-none focus:ring-2 focus:ring-red-500"
                                />
                              </div>

                              <div>
                                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                                  {tx('Pregunta en Inglés (EN)', 'Question in English (EN)')}
                                </label>
                                <input
                                  type="text"
                                  value={editDraft.text_en}
                                  onChange={(e) => setEditDraft({ ...editDraft, text_en: e.target.value })}
                                  placeholder="English translation..."
                                  className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-medium focus:outline-none focus:ring-2 focus:ring-red-500"
                                />
                              </div>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <div>
                                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                                  {tx('Sección', 'Section')}
                                </label>
                                <select
                                  value={editDraft.section_id}
                                  onChange={(e) =>
                                    setEditDraft({ ...editDraft, section_id: Number(e.target.value) })
                                  }
                                  className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500 cursor-pointer"
                                >
                                  {sections.map((s) => (
                                    <option key={s.id} value={s.id}>
                                      {s.title}
                                    </option>
                                  ))}
                                </select>
                              </div>

                              <div>
                                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                                  {tx('Tipo de Respuesta', 'Response Type')}
                                </label>
                                <select
                                  value={editDraft.type}
                                  onChange={(e) => setEditDraft({ ...editDraft, type: e.target.value })}
                                  className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500 cursor-pointer"
                                >
                                  {QUESTION_TYPES.map((tq) => (
                                    <option key={tq.value} value={tq.value}>
                                      {isEn ? tq.labelEn : tq.labelEs}
                                    </option>
                                  ))}
                                </select>
                              </div>
                            </div>

                            {showWarnInEdit && (
                              <div className="flex items-start gap-2 px-3 py-2 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200 text-xs">
                                <Info className="w-4 h-4 shrink-0 mt-0.5" />
                                <span>
                                  {tx(
                                    'Aviso: En inspecciones de supervisor se recomienda usar "Cumple / Parcial / No Cumple / N/A". Los tipos numéricos/estrellas/NPS se evalúan por separado o se escalan automáticamente.',
                                    'Note: For supervisor inspections, "Complies / Partial / Fail / N/A" is recommended. Numeric/star/NPS types are scored differently or scaled automatically.'
                                  )}
                                </span>
                              </div>
                            )}

                            {/* Política de foto */}
                            <div className="space-y-1.5">
                              <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                                {tx('Política de Evidencia Fotográfica', 'Photo Evidence Policy')}
                              </label>
                              {renderPolicySelector(editDraft.photo_policy, (pol) =>
                                setEditDraft({ ...editDraft, photo_policy: pol })
                              )}
                            </div>

                            {/* Comentario obligatorio siempre Toggle */}
                            <label className="flex items-center gap-2.5 cursor-pointer select-none pt-1">
                              <input
                                type="checkbox"
                                checked={editDraft.required_comment}
                                onChange={(e) =>
                                  setEditDraft({
                                    ...editDraft,
                                    required_comment: e.target.checked,
                                  })
                                }
                                className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 text-red-600 focus:ring-red-500"
                              />
                              <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                                <MessageSquare className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                                {tx(
                                  'Comentario obligatorio siempre (incluso al marcar Cumple)',
                                  'Comment always required (even when marked Complies)'
                                )}
                              </span>
                            </label>

                            {/* Drive-Thru Toggle */}
                            <label className="flex items-center gap-2.5 cursor-pointer select-none pt-1">
                              <input
                                type="checkbox"
                                checked={editDraft.applies_only_drivethru}
                                onChange={(e) =>
                                  setEditDraft({
                                    ...editDraft,
                                    applies_only_drivethru: e.target.checked,
                                  })
                                }
                                className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 text-red-600 focus:ring-red-500"
                              />
                              <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                                <Car className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                                {tx(
                                  'Solo tiendas con Drive-Thru (se marca N/A automáticamente en las demás tiendas)',
                                  'Drive-Thru stores only (auto-marked N/A in non-Drive-Thru branches)'
                                )}
                              </span>
                            </label>

                            <div className="flex justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-700">
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingQuestionId(null)
                                  setEditDraft(null)
                                }}
                                className="px-4 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold cursor-pointer"
                              >
                                {t('common.cancel')}
                              </button>
                              <button
                                type="button"
                                disabled={savingQuestion || !editDraft.text.trim()}
                                onClick={() => handleSaveQuestionEdit(q.id, q.section_id)}
                                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
                              >
                                <Check className="w-3.5 h-3.5" />
                                <span>{savingQuestion ? tx('Guardando...', 'Saving...') : t('common.save')}</span>
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-2.5">
                            <div className="flex items-start gap-2 sm:gap-3">
                              <button
                                type="button"
                                onPointerDown={startQuestionDrag}
                                aria-label={tx('Arrastrar para reordenar pregunta', 'Drag to reorder question')}
                                className="touch-none select-none cursor-grab active:cursor-grabbing min-w-[36px] min-h-[36px] -ml-1.5 -mt-1 flex items-center justify-center rounded-lg text-slate-400 dark:text-slate-600 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
                              >
                                <GripVertical className="w-4 h-4" />
                              </button>

                              <div className="flex-1 min-w-0 space-y-1.5">
                                <div className="flex items-start justify-between gap-2">
                                  <div className="min-w-0">
                                    <p
                                      onClick={() => startEditQuestion(q)}
                                      className={`text-sm font-bold leading-snug cursor-pointer hover:text-red-600 dark:hover:text-red-400 transition-colors ${
                                        q.active
                                          ? 'text-slate-900 dark:text-white'
                                          : 'text-slate-500 dark:text-slate-400 line-through'
                                      }`}
                                    >
                                      <span className="text-slate-400 dark:text-slate-500 font-mono text-xs mr-1.5 tabular-nums">
                                        #{qIdx + 1}
                                      </span>
                                      {q.text}
                                    </p>
                                    {q.text_en ? (
                                      <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                                        EN: {q.text_en}
                                      </p>
                                    ) : (
                                      <p className="text-[11px] text-amber-600 dark:text-amber-400 mt-0.5">
                                        {tx('Sin texto en inglés', 'Missing English text')}
                                      </p>
                                    )}
                                  </div>

                                  {/* Action buttons (always visible for touch/mobile!) */}
                                  <div className="flex items-center gap-1 shrink-0">
                                    <button
                                      type="button"
                                      onClick={() => startEditQuestion(q)}
                                      title={tx('Editar pregunta', 'Edit question')}
                                      aria-label={tx('Editar pregunta', 'Edit question')}
                                      className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg text-slate-500 dark:text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors cursor-pointer"
                                    >
                                      <Edit2 className="w-4 h-4" />
                                    </button>

                                    {q.active ? (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setConfirmAction({ questionId: q.id, mode: 'deactivate' })
                                        }
                                        title={tx('Desactivar o eliminar', 'Deactivate or delete')}
                                        aria-label={tx('Desactivar pregunta', 'Deactivate question')}
                                        className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg text-slate-400 dark:text-slate-500 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors cursor-pointer"
                                      >
                                        <Trash2 className="w-4 h-4" />
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        disabled={savingQuestion}
                                        onClick={() => handleToggleQuestionActive(q, true)}
                                        title={tx('Reactivar pregunta', 'Reactivate question')}
                                        className="min-h-[40px] inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs font-bold hover:bg-emerald-100 dark:hover:bg-emerald-950/60 transition-colors cursor-pointer"
                                      >
                                        <RotateCcw className="w-3.5 h-3.5" />
                                        <span>{tx('Reactivar', 'Reactivate')}</span>
                                      </button>
                                    )}
                                  </div>
                                </div>

                                {/* Badges */}
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                                    <TypeIcon className="w-3 h-3" />
                                    {q.type}
                                  </span>

                                  <span
                                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold border ${policyMeta.badgeCls}`}
                                  >
                                    {q.photo_policy === 'rotating' ? (
                                      <Shuffle className="w-3 h-3" />
                                    ) : (
                                      <Camera className="w-3 h-3" />
                                    )}
                                    {isEn ? policyMeta.labelEn : policyMeta.labelEs}
                                  </span>

                                  {q.required_comment && (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800/70">
                                      <MessageSquare className="w-3 h-3" />
                                      {tx('Comentario obligatorio', 'Comment required')}
                                    </span>
                                  )}

                                  {q.applies_only_drivethru && (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-900/60">
                                      <Car className="w-3 h-3" />
                                      {tx('Solo Drive-Thru', 'Drive-Thru Only')}
                                    </span>
                                  )}

                                  {!q.active && (
                                    <span className="px-2 py-0.5 rounded-md text-[11px] font-bold bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400">
                                      {tx('Inactiva (historial intacto)', 'Inactive (history preserved)')}
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>

                            {/* Inline confirmation for Deactivate / Permanent Delete */}
                            {confirmAction?.questionId === q.id && (
                              <div className="ml-0 sm:ml-7 p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 space-y-2.5">
                                <p className="text-xs font-semibold text-amber-900 dark:text-amber-200">
                                  {tx(
                                    'Se recomienda desactivar la pregunta para no romper el historial de inspecciones pasadas. ¿Qué deseas hacer?',
                                    'Deactivating is recommended to preserve past inspection history. What would you like to do?'
                                  )}
                                </p>
                                <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2">
                                  <button
                                    type="button"
                                    disabled={savingQuestion}
                                    onClick={() => handleToggleQuestionActive(q, false)}
                                    className="min-h-[40px] px-3 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                                  >
                                    {tx('Desactivar (Recomendado)', 'Deactivate (Recommended)')}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={savingQuestion}
                                    onClick={() => handlePermanentDeleteQuestion(q.id)}
                                    className="min-h-[40px] px-3 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                                  >
                                    {tx('Eliminar permanentemente', 'Delete Permanently')}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmAction(null)}
                                    className="min-h-[40px] px-3 py-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold cursor-pointer"
                                  >
                                    {t('common.cancel')}
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        )
                        }
                      </DraggableQuestionItem>
                    )
                  })}
                </Reorder.Group>

                {/* Inline New Question Form */}
                {creatingInSectionId === section.id ? (
                  <form
                    onSubmit={handleCreateQuestion}
                    className="p-4 sm:p-5 bg-slate-50 dark:bg-slate-800/50 border-t border-slate-200 dark:border-slate-700 space-y-4"
                  >
                    <div className="flex items-center justify-between">
                      <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                        {tx('Nueva Pregunta en', 'New Question in')}: {section.title}
                      </h3>
                      <button
                        type="button"
                        onClick={() => setCreatingInSectionId(null)}
                        className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                          {tx('Pregunta en Español *', 'Question in Spanish *')}
                        </label>
                        <input
                          type="text"
                          required
                          autoFocus
                          value={createDraft.text}
                          onChange={(e) => setCreateDraft({ ...createDraft, text: e.target.value })}
                          placeholder={tx('Escribe el criterio de evaluación...', 'Enter evaluation criterion...')}
                          className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-medium focus:outline-none focus:ring-2 focus:ring-red-500"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                          {tx('Pregunta en Inglés (EN)', 'Question in English (EN)')}
                        </label>
                        <input
                          type="text"
                          value={createDraft.text_en}
                          onChange={(e) => setCreateDraft({ ...createDraft, text_en: e.target.value })}
                          placeholder="English translation..."
                          className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-medium focus:outline-none focus:ring-2 focus:ring-red-500"
                        />
                      </div>
                    </div>

                    <div className="max-w-md">
                      <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                        {tx('Tipo de Respuesta', 'Response Type')}
                      </label>
                      <select
                        value={createDraft.type}
                        onChange={(e) => setCreateDraft({ ...createDraft, type: e.target.value })}
                        className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-red-500 cursor-pointer"
                      >
                        {QUESTION_TYPES.map((tq) => (
                          <option key={tq.value} value={tq.value}>
                            {isEn ? tq.labelEn : tq.labelEs}
                          </option>
                        ))}
                      </select>
                    </div>

                    {isInspectionTemplate &&
                      QUESTION_TYPES.find((qt) => qt.value === createDraft.type)?.warnInInspection && (
                        <div className="flex items-start gap-2 px-3 py-2 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200 text-xs">
                          <Info className="w-4 h-4 shrink-0 mt-0.5" />
                          <span>
                            {tx(
                              'Aviso: Para calificar inspecciones de supervisor se recomienda usar "Cumple / Parcial / No Cumple / N/A".',
                              'Note: For supervisor inspection scoring, "Complies / Partial / Fail / N/A" is recommended.'
                            )}
                          </span>
                        </div>
                      )}

                    <div className="space-y-1.5">
                      <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        {tx('Política de Evidencia Fotográfica', 'Photo Evidence Policy')}
                      </label>
                      {renderPolicySelector(createDraft.photo_policy, (pol) =>
                        setCreateDraft({ ...createDraft, photo_policy: pol })
                      )}
                    </div>

                    <label className="flex items-center gap-2.5 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={createDraft.required_comment}
                        onChange={(e) =>
                          setCreateDraft({
                            ...createDraft,
                            required_comment: e.target.checked,
                          })
                        }
                        className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 text-red-600 focus:ring-red-500"
                      />
                      <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                        <MessageSquare className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                        {tx('Comentario obligatorio siempre', 'Comment always required')}
                      </span>
                    </label>

                    <label className="flex items-center gap-2.5 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={createDraft.applies_only_drivethru}
                        onChange={(e) =>
                          setCreateDraft({
                            ...createDraft,
                            applies_only_drivethru: e.target.checked,
                          })
                        }
                        className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 text-red-600 focus:ring-red-500"
                      />
                      <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                        <Car className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                        {tx('Solo tiendas con Drive-Thru', 'Drive-Thru stores only')}
                      </span>
                    </label>

                    <div className="flex justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-700">
                      <button
                        type="button"
                        onClick={() => setCreatingInSectionId(null)}
                        className="px-4 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold cursor-pointer"
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        type="submit"
                        disabled={savingQuestion || !createDraft.text.trim()}
                        className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>{savingQuestion ? tx('Guardando...', 'Saving...') : tx('Agregar Pregunta', 'Add Question')}</span>
                      </button>
                    </div>
                  </form>
                ) : (
                  <button
                    type="button"
                    onClick={() => openCreateQuestion(section.id)}
                    className="w-full min-h-[44px] py-3.5 px-4 bg-slate-50/70 dark:bg-slate-800/40 hover:bg-red-50/50 dark:hover:bg-red-950/20 text-red-600 dark:text-red-400 font-bold text-xs uppercase tracking-wider flex items-center justify-center gap-1.5 transition-colors border-t border-slate-200 dark:border-slate-800 cursor-pointer"
                  >
                    <Plus className="w-4 h-4" />
                    <span>{tx('Agregar Pregunta', 'Add Question')}</span>
                  </button>
                )}
                </>
                )}
              </DraggableSectionItem>
            )
          })}
        </Reorder.Group>

        {sections.length === 0 && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 py-14 px-4 text-center space-y-3 shadow-2xs">
            <ClipboardList className="w-10 h-10 text-slate-300 dark:text-slate-600 mx-auto" />
            <p className="text-slate-600 dark:text-slate-400 text-sm font-semibold">
              {tx('Esta plantilla aún no tiene secciones.', 'This template has no sections yet.')}
            </p>
            <button
              type="button"
              onClick={() => setShowNewSectionForm(true)}
              className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-bold shadow-sm cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>{tx('Crear primera sección', 'Create first section')}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

export default function TemplateEditorPage() {
  return (
    <ProtectedRoute allowedRoles={ALLOWED_ADMIN_ROLES}>
      <TemplateEditorContent />
    </ProtectedRoute>
  )
}
