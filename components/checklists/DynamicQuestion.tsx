'use client'

/**
 * @module components/checklists/DynamicQuestion
 * @description Componente dinámico interactivo para responder preguntas individuales de inspecciones y checklists
 *              de Tacos Gavilan (`compliance`/`score_100` con soporte opcional `N/A`, `yes_no`, `rating_5`, `nps_10`,
 *              `number`, `text`, `photo`, evidencias de cámara/video y notas multilínea).
 * @businessRules
 * - Mantiene captura nativa `<input capture="environment">` para foto y video (regla histórica iOS PWA `999157e1` — NO `getUserMedia`).
 * - Delega compresión única WebP y tope de video (`25 MB`) a `lib/uploadPhotos.ts` (elimina doble compresión).
 * - Cuando `allowNA={true}` en preguntas `compliance`/`score_100`, ofrece el botón `N/A` (valor `'NA'`, excluido del puntaje).
 * - Al seleccionar `PARCIAL (60)`, `NO CUMPLE (0)` o `NO`, sugiere amablemente agregar foto o nota y expande el campo multilínea.
 * - En `'sobrante'`, valores numéricos `> 2 Lbs` muestran alerta visual; preserva `0` frente a coerción falsy.
 * - Todos los botones usan explícitamente `type="button"` para impedir envíos accidentales de formulario.
 * @dataFlow
 * - `ChecklistForm` / `InspectionForm` -> `DynamicQuestion` -> `uploadPhotos()` / `ImageViewer` -> estado padre.
 * @notes
 * - [2026-12-03] Corregido bug crítico de botón eliminar foto sin `type="button"`, eliminada doble compresión,
 *   añadido `allowNA`, ergonomía móvil (`min-h-[44px]`/`h-12`, `text-xs font-semibold`), error inline sin `alert()`,
 *   visor fullscreen `ImageViewer` al tocar miniatura, diseño nativo SM TEG (sin íconos Sparkles ni `'es-MX'` fijo),
 *   y soporte completo para política híbrida de fotos en 3 capas (`photoReason`, `isSurprisePhoto`, `isAutoNA`,
 *   `commentRequired`) + tipo `boolean`.
 */

import React, { useState, useRef, useEffect } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
    Camera,
    Star,
    X,
    Check,
    Image as ImageIcon,
    Video,
    MessageSquare,
    AlertCircle,
    Loader2,
    Shuffle,
    Car,
} from 'lucide-react'
import { uploadPhotos, MAX_VIDEO_SIZE_BYTES } from '@/lib/uploadPhotos'
import { useLanguage } from '@/lib/i18n'
import { ImageViewer } from '@/components/checklists/ImageViewer'
import type { PhotoPolicy } from '@/lib/inspection-photo-rotation'

export interface DynamicQuestionProps {
    question: {
        id: string
        text: string
        type: string
        required_photo?: boolean
        required_comment?: boolean
        photo_policy?: PhotoPolicy
        applies_only_drivethru?: boolean
        created_at?: string
    }
    index: number
    value: any
    photos: string[]
    onChange: (val: any) => void
    onPhotosChange: (urls: string[]) => void
    comment?: string
    onCommentChange?: (val: string) => void
    checklistType?: string
    /** Habilita el botón `N/A` (valor `'NA'`, sin castigar el puntaje) en preguntas `compliance` / `score_100`. */
    allowNA?: boolean
    /** Política efectiva de foto para esta pregunta en la visita actual. */
    photoReason?: PhotoPolicy
    /** Indica si esta pregunta fue sorteada hoy como foto sorpresa rotativa. */
    isSurprisePhoto?: boolean
    /** Indica si la pregunta se marcó automáticamente `N/A` porque la sucursal no tiene Drive-Thru. */
    isAutoNA?: boolean
    /** Indica si la pregunta exige comentario obligatorio al marcar un hallazgo. */
    commentRequired?: boolean
}

const isNew = (dateStr?: string) => {
    if (!dateStr) return false
    const date = new Date(dateStr)
    if (isNaN(date.getTime())) return false
    const now = new Date()
    const diffTime = Math.abs(now.getTime() - date.getTime())
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24))
    return diffDays <= 180
}

const isVideo = (url: string) => {
    const clean = (url || '').split('?')[0].toLowerCase()
    return Boolean(clean.match(/\.(mp4|mov|webm|ogg|quicktime)$/))
}

export default function DynamicQuestion({
    question,
    index,
    value,
    photos,
    onChange,
    onPhotosChange,
    checklistType,
    comment,
    onCommentChange,
    allowNA = false,
    photoReason,
    isSurprisePhoto = false,
    isAutoNA = false,
    commentRequired = false,
}: DynamicQuestionProps) {
    const { t, language } = useLanguage()
    const [uploading, setUploading] = useState(false)
    const [uploadError, setUploadError] = useState<string | null>(null)
    const [viewerOpen, setViewerOpen] = useState(false)
    const [viewerIndex, setViewerIndex] = useState(0)
    const [evidenceExpanded, setEvidenceExpanded] = useState(false)
    const [noteExpanded, setNoteExpanded] = useState(false)

    // Separate refs for distinct Android/iOS native camera intents (regla histórica 999157e1)
    const photoInputRef = useRef<HTMLInputElement>(null)
    const videoInputRef = useRef<HTMLInputElement>(null)
    const textareaRef = useRef<HTMLTextAreaElement>(null)

    const isFinding =
        ((question.type === 'compliance' || question.type === 'score_100') && (value === 0 || value === 60)) ||
        (question.type === 'yes_no' && value === 'NO') ||
        (question.type === 'boolean' && value === false)

    const effectiveReason: PhotoPolicy | undefined =
        photoReason !== undefined ? photoReason : question.required_photo ? 'always' : undefined

    const isValueNA = value === 'NA' || value === 'N/A'
    const isPhotoCurrentlyRequired =
        !isAutoNA &&
        !isValueNA &&
        (isSurprisePhoto ||
            effectiveReason === 'always' ||
            effectiveReason === 'rotating' ||
            (effectiveReason === 'on_finding' && isFinding) ||
            question.type === 'photo')
    const isMissingRequiredPhoto = isPhotoCurrentlyRequired && photos.length === 0
    const isMissingRequiredComment = Boolean(commentRequired) && (!comment || comment.trim().length === 0)
    const showEvidenceSection =
        isPhotoCurrentlyRequired ||
        isFinding ||
        photos.length > 0 ||
        uploading ||
        Boolean(uploadError) ||
        evidenceExpanded
    const showCommentSection =
        Boolean(onCommentChange) &&
        (isFinding || Boolean(commentRequired) || Boolean(comment && comment.trim().length > 0) || noteExpanded)

    // Auto-expandir textarea multilínea según contenido
    useEffect(() => {
        const el = textareaRef.current
        if (!el) return
        el.style.height = 'auto'
        el.style.height = `${Math.max(el.scrollHeight, isFinding ? 72 : 44)}px`
    }, [comment, isFinding])

    const handlePhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
        if (!e.target.files?.length) return
        const selectedFiles = Array.from(e.target.files)

        // Validar límite de 25 MB para videos antes de subir
        const oversizedVideo = selectedFiles.find(
            f => f.type.startsWith('video/') && f.size > MAX_VIDEO_SIZE_BYTES
        )
        if (oversizedVideo) {
            setUploadError(t('inspections.form.dynamic.video_too_large'))
            if (photoInputRef.current) photoInputRef.current.value = ''
            if (videoInputRef.current) videoInputRef.current.value = ''
            return
        }

        setUploadError(null)
        setUploading(true)
        try {
            // Compresión única WebP delegada a lib/uploadPhotos.ts (sin doble compresión)
            const urls = await uploadPhotos(selectedFiles, 'checklist-photos', `question-${question.id}`)
            if (urls.length === 0) {
                setUploadError(t('inspections.form.dynamic.upload_error'))
            } else {
                onPhotosChange([...photos, ...urls])
            }
        } catch (err: any) {
            console.error('[DynamicQuestion] Upload failed:', err)
            setUploadError(err?.message || t('inspections.form.dynamic.upload_error'))
        } finally {
            setUploading(false)
            if (photoInputRef.current) photoInputRef.current.value = ''
            if (videoInputRef.current) videoInputRef.current.value = ''
        }
    }

    const removePhoto = (url: string) => {
        onPhotosChange(photos.filter(p => p !== url))
    }

    const openPreview = (idx: number) => {
        setViewerIndex(idx)
        setViewerOpen(true)
    }

    const renderInput = () => {
        switch (question.type) {
            case 'boolean':
                return (
                    <div className="grid grid-cols-2 gap-2">
                        {([true, false] as const).map(opt => {
                            const isSelected = value === opt
                            const selectedClasses = opt
                                ? 'bg-emerald-600 border-emerald-600 text-white shadow-xs'
                                : 'bg-red-600 border-red-600 text-white shadow-xs'
                            return (
                                <button
                                    key={String(opt)}
                                    type="button"
                                    onClick={() => onChange(opt)}
                                    className={`min-h-[48px] h-auto py-2 px-2 rounded-xl font-semibold text-xs leading-tight transition-all border cursor-pointer ${
                                        isSelected
                                            ? selectedClasses
                                            : 'bg-white dark:bg-slate-950 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                                    }`}
                                >
                                    {opt ? t('inspections.form.dynamic.yes') : t('inspections.form.dynamic.no')}
                                </button>
                            )
                        })}
                    </div>
                )

            case 'yes_no':
                return (
                    <div className="grid grid-cols-3 gap-2">
                        {(['SI', 'NO', 'NA'] as const).map(opt => {
                            const isSelected = value === opt
                            const selectedClasses =
                                opt === 'SI'
                                    ? 'bg-emerald-600 border-emerald-600 text-white shadow-xs'
                                    : opt === 'NO'
                                      ? 'bg-red-600 border-red-600 text-white shadow-xs'
                                      : 'bg-slate-600 border-slate-600 text-white shadow-xs'
                            return (
                                <button
                                    key={opt}
                                    type="button"
                                    onClick={() => onChange(opt)}
                                    className={`min-h-[48px] h-auto py-2 px-2 rounded-xl font-semibold text-xs leading-tight transition-all border cursor-pointer ${
                                        isSelected
                                            ? selectedClasses
                                            : 'bg-white dark:bg-slate-950 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                                    }`}
                                >
                                    {opt === 'SI'
                                        ? t('inspections.form.dynamic.yes')
                                        : opt === 'NO'
                                          ? t('inspections.form.dynamic.no')
                                          : t('inspections.form.dynamic.na')}
                                </button>
                            )
                        })}
                    </div>
                )

            case 'rating_5':
                return (
                    <div className="flex justify-between items-center py-2 px-3 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-700">
                        {[1, 2, 3, 4, 5].map(val => (
                            <button
                                key={val}
                                type="button"
                                onClick={() => onChange(val)}
                                className={`min-w-[44px] min-h-[44px] flex items-center justify-center transition-transform active:scale-90 cursor-pointer ${
                                    value >= val ? 'text-yellow-400 scale-110' : 'text-slate-300 dark:text-slate-600'
                                }`}
                            >
                                <Star size={28} fill={value >= val ? 'currentColor' : 'none'} strokeWidth={2.5} />
                            </button>
                        ))}
                    </div>
                )

            case 'nps_10':
                return (
                    <div className="flex flex-wrap gap-2 justify-center bg-slate-50 dark:bg-slate-800/60 p-3 rounded-xl border border-slate-200 dark:border-slate-700">
                        {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(val => (
                            <button
                                key={val}
                                type="button"
                                onClick={() => onChange(val)}
                                className={`min-w-[44px] min-h-[44px] rounded-full flex items-center justify-center font-bold text-xs transition-all cursor-pointer tabular-nums ${
                                    value === val
                                        ? val >= 9
                                            ? 'bg-emerald-600 text-white shadow-sm scale-105'
                                            : val >= 7
                                              ? 'bg-amber-500 text-white shadow-sm scale-105'
                                              : 'bg-red-600 text-white shadow-sm scale-105'
                                        : 'bg-white dark:bg-slate-950 text-slate-600 dark:text-slate-300 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                                }`}
                            >
                                {val}
                            </button>
                        ))}
                    </div>
                )

            case 'text':
                return (
                    <textarea
                        value={value || ''}
                        onChange={e => onChange(e.target.value)}
                        placeholder={t('inspections.form.dynamic.placeholder_text')}
                        className="w-full p-3.5 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 focus:border-red-500 focus:ring-2 focus:ring-red-500/20 rounded-xl outline-none text-slate-900 dark:text-slate-100 font-medium placeholder:text-slate-400 dark:placeholder:text-slate-500 transition-all min-h-[96px] resize-y text-base sm:text-sm"
                    />
                )

            case 'number': {
                const numVal = Number(value)
                const isOverLimit =
                    checklistType === 'sobrante' &&
                    value !== '' &&
                    value !== null &&
                    value !== undefined &&
                    !Number.isNaN(numVal) &&
                    numVal > 2
                return (
                    <div className="relative">
                        <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 dark:text-slate-500 font-bold">
                            #
                        </span>
                        <input
                            type="number"
                            inputMode="decimal"
                            value={value ?? ''}
                            onChange={e => onChange(e.target.value)}
                            placeholder="0"
                            className={`w-full pl-8 ${isOverLimit ? 'pr-24' : 'pr-4'} py-3 bg-white dark:bg-slate-950 border rounded-xl outline-none text-slate-900 dark:text-slate-100 font-bold text-base sm:text-sm tabular-nums transition-all placeholder:text-slate-400 dark:placeholder:text-slate-600 ${
                                isOverLimit
                                    ? 'border-red-500 bg-red-50/70 dark:bg-red-950/30 focus:ring-2 focus:ring-red-500/20'
                                    : 'border-slate-300 dark:border-slate-700 focus:border-red-500 focus:ring-2 focus:ring-red-500/20'
                            }`}
                        />
                        {isOverLimit && (
                            <div className="absolute right-3 top-1/2 -translate-y-1/2 flex items-center gap-1 text-red-600 dark:text-red-400 font-bold text-xs">
                                <AlertCircle size={14} />
                                <span>{t('inspections.form.dynamic.over_limit')}</span>
                            </div>
                        )}
                    </div>
                )
            }

            case 'photo':
                return (
                    <div className="text-center py-5 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-dashed border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300">
                        <div className="w-10 h-10 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-full flex items-center justify-center mx-auto mb-2 shadow-2xs">
                            <ImageIcon size={18} />
                        </div>
                        <p className="text-xs font-semibold uppercase tracking-wide">
                            {t('inspections.form.dynamic.photo_required')}
                        </p>
                    </div>
                )

            case 'compliance':
            case 'score_100': {
                const options: Array<{
                    label: string
                    val: number | 'NA'
                    activeClass: string
                    inactiveClass: string
                    title?: string
                }> = [
                    {
                        label: t('inspections.form.dynamic.complies'),
                        val: 100,
                        activeClass: 'bg-emerald-600 border-emerald-600 text-white shadow-xs',
                        inactiveClass:
                            'bg-white dark:bg-slate-950 border-emerald-200 dark:border-emerald-900/50 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/30',
                    },
                    {
                        label: t('inspections.form.dynamic.partial'),
                        val: 60,
                        activeClass: 'bg-amber-500 border-amber-500 text-white shadow-xs',
                        inactiveClass:
                            'bg-white dark:bg-slate-950 border-amber-200 dark:border-amber-900/50 text-amber-700 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/30',
                    },
                    {
                        label: t('inspections.form.dynamic.does_not_comply'),
                        val: 0,
                        activeClass: 'bg-red-600 border-red-600 text-white shadow-xs',
                        inactiveClass:
                            'bg-white dark:bg-slate-950 border-red-200 dark:border-red-900/50 text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30',
                    },
                ]

                if (allowNA) {
                    options.push({
                        label: t('inspections.form.dynamic.na'),
                        val: 'NA',
                        activeClass: 'bg-slate-600 dark:bg-slate-500 border-slate-600 dark:border-slate-500 text-white shadow-xs',
                        inactiveClass:
                            'bg-white dark:bg-slate-950 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800',
                        title: t('inspections.form.dynamic.na_tooltip'),
                    })
                }

                return (
                    <div className={`grid gap-2 w-full ${allowNA ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-3'}`}>
                        {options.map(opt => {
                            const isSelected =
                                opt.val === 'NA'
                                    ? value === 'NA' || value === 'N/A'
                                    : value === opt.val
                            return (
                                <button
                                    key={String(opt.val)}
                                    type="button"
                                    title={opt.title}
                                    onClick={() => onChange(opt.val)}
                                    className={`min-h-[48px] h-auto py-2 px-2 rounded-xl flex items-center justify-center gap-1.5 transition-all border-2 cursor-pointer active:scale-[0.98] ${
                                        isSelected ? opt.activeClass : opt.inactiveClass
                                    }`}
                                >
                                    {isSelected && <Check size={14} strokeWidth={3} className="shrink-0" />}
                                    <span className="text-xs font-semibold tracking-tight leading-tight text-center break-words">
                                        {opt.label}
                                    </span>
                                </button>
                            )
                        })}
                    </div>
                )
            }

            default:
                return (
                    <div className="p-3.5 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 font-semibold rounded-xl text-xs">
                        {t('inspections.form.dynamic.unsupported_type')}: {question.type}
                    </div>
                )
        }
    }

    const isAnswered = value !== undefined && value !== '' && value !== null
    const dateLocale = language === 'en' ? 'en-US' : 'es-MX'

    return (
        <>
            <div
                className={`relative rounded-2xl p-3.5 sm:p-5 transition-colors border shadow-2xs ${
                    isFinding
                        ? 'bg-white dark:bg-slate-900 border-amber-300 dark:border-amber-800/80'
                        : isAnswered
                          ? 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800'
                          : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700'
                }`}
            >
                <div className="flex flex-col gap-3">
                    {/* Header: Number (inline on mobile to recover 40px, circle column on sm+) and Question Text */}
                    <div className="flex sm:gap-3 items-start">
                        <div
                            className={`hidden sm:flex w-8 h-8 rounded-full items-center justify-center font-bold text-xs shrink-0 transition-colors mt-0.5 tabular-nums ${
                                isFinding
                                    ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800'
                                    : isAnswered
                                      ? 'bg-emerald-100 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                                      : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700'
                            }`}
                        >
                            {isAnswered && !isFinding ? <Check size={14} strokeWidth={3} /> : index + 1}
                        </div>

                        <div className="flex-1 min-w-0">
                            <h4 className="font-semibold text-sm sm:text-base leading-snug text-slate-900 dark:text-white">
                                <span
                                    className={`inline-flex sm:hidden w-6 h-6 rounded-full items-center justify-center font-bold text-[11px] mr-1.5 align-text-bottom tabular-nums border ${
                                        isFinding
                                            ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-800'
                                            : isAnswered
                                              ? 'bg-emerald-100 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                                              : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                                    }`}
                                >
                                    {isAnswered && !isFinding ? <Check size={12} strokeWidth={3} /> : index + 1}
                                </span>
                                {question.text}
                                {isNew(question.created_at) && (
                                    <span className="inline-flex items-center gap-1 ml-2 px-2 py-0.5 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 text-[11px] font-semibold rounded-full border border-blue-200 dark:border-blue-800 align-middle">
                                        {t('inspections.form.dynamic.new_badge')}
                                        <span className="text-blue-600/80 dark:text-blue-400 font-normal">
                                            (
                                            {new Date(question.created_at!).toLocaleDateString(dateLocale, {
                                                day: '2-digit',
                                                month: 'short',
                                                year: '2-digit',
                                            })}
                                            )
                                        </span>
                                    </span>
                                )}
                            </h4>

                            {(isAutoNA ||
                                (!isValueNA &&
                                    (Boolean(question.required_comment) ||
                                        isSurprisePhoto ||
                                        effectiveReason === 'rotating' ||
                                        effectiveReason === 'always' ||
                                        (effectiveReason === 'on_finding' && isFinding)))) && (
                                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                    {isAutoNA ? (
                                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-xs font-semibold border border-slate-200 dark:border-slate-700">
                                            <Car size={12} strokeWidth={2.25} />
                                            <span>{t('inspections.photo_policy.auto_na_no_drivethru')}</span>
                                        </span>
                                    ) : (
                                        <>
                                            {Boolean(question.required_comment) && (
                                                <span
                                                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-semibold border ${
                                                        comment && comment.trim().length > 0
                                                            ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                                                            : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-800'
                                                    }`}
                                                >
                                                    <MessageSquare size={12} strokeWidth={2.5} />
                                                    <span>{t('inspections.photo_policy.comment_always_badge')}</span>
                                                    {comment && comment.trim().length > 0 && <Check size={12} strokeWidth={3} />}
                                                </span>
                                            )}
                                            {(isSurprisePhoto || effectiveReason === 'rotating') && (
                                                <span
                                                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-semibold border ${
                                                        photos.length > 0
                                                            ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                                                            : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-800'
                                                    }`}
                                                >
                                                    <Shuffle size={12} strokeWidth={2.5} />
                                                    <span>{t('inspections.photo_policy.surprise_today')}</span>
                                                    {photos.length > 0 && <Check size={12} strokeWidth={3} />}
                                                </span>
                                            )}

                                            {!isSurprisePhoto && effectiveReason === 'always' && (
                                                <span
                                                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-semibold border ${
                                                        photos.length > 0
                                                            ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                                                            : 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border-red-200 dark:border-red-900/60'
                                                    }`}
                                                >
                                                    <Camera size={12} strokeWidth={2.5} />
                                                    <span>
                                                        {photoReason !== undefined
                                                            ? t('inspections.photo_policy.always')
                                                            : t('inspections.form.dynamic.photo_required')}
                                                    </span>
                                                    {photos.length > 0 && <Check size={12} strokeWidth={3} />}
                                                </span>
                                            )}

                                            {!isSurprisePhoto && effectiveReason === 'on_finding' && isFinding && (
                                                <span
                                                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-semibold border ${
                                                        photos.length > 0
                                                            ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                                                            : 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border-red-200 dark:border-red-900/60'
                                                    }`}
                                                >
                                                    <Camera size={12} strokeWidth={2.5} />
                                                    <span>{t('inspections.photo_policy.on_finding')}</span>
                                                    {photos.length > 0 && <Check size={12} strokeWidth={3} />}
                                                </span>
                                            )}
                                        </>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>

                    {/* Input Area */}
                    <div className="w-full">{renderInput()}</div>

                    {/* Finding / required comment notice */}
                    {isMissingRequiredComment ? (
                        <div className="flex items-start gap-2 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800/80 px-3 py-2 text-xs font-medium text-amber-900 dark:text-amber-200">
                            <AlertCircle size={15} className="shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                            <span>
                                {question.required_comment && !isFinding
                                    ? t('inspections.photo_policy.comment_always_badge')
                                    : t('inspections.photo_policy.comment_required')}
                            </span>
                        </div>
                    ) : isFinding ? (
                        <div className="flex items-start gap-2 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
                            <AlertCircle size={15} className="shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                            <span>{t('inspections.form.dynamic.finding_prompt')}</span>
                        </div>
                    ) : null}

                    {/* Inline Upload Error Banner */}
                    {uploadError && (
                        <div className="flex items-center justify-between gap-2 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 px-3 py-2 text-xs font-semibold text-red-700 dark:text-red-300">
                            <div className="flex items-center gap-2 min-w-0">
                                <AlertCircle size={15} className="shrink-0" />
                                <span className="break-words">{uploadError}</span>
                            </div>
                            <button
                                type="button"
                                onClick={() => setUploadError(null)}
                                className="p-1 rounded-md hover:bg-red-100 dark:hover:bg-red-900/40 shrink-0 cursor-pointer"
                                aria-label={t('common.close')}
                            >
                                <X size={14} />
                            </button>
                        </div>
                    )}

                    {/* Hidden native capture inputs (always mounted so compact +Foto expands cleanly) */}
                    <input
                        type="file"
                        ref={photoInputRef}
                        onChange={handlePhotoUpload}
                        className="hidden"
                        accept="image/*"
                        capture="environment"
                        multiple
                    />
                    <input
                        type="file"
                        ref={videoInputRef}
                        onChange={handlePhotoUpload}
                        className="hidden"
                        accept="video/*"
                        capture="environment"
                        multiple
                    />

                    {/* Smart Compact Micro-Bar when optional photo/note are not yet expanded */}
                    {(!showEvidenceSection || (Boolean(onCommentChange) && !showCommentSection)) && (
                        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                            {!showEvidenceSection && (
                                <button
                                    type="button"
                                    onClick={() => setEvidenceExpanded(true)}
                                    className="min-h-[38px] px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                                >
                                    <Camera size={14} className="text-red-600 dark:text-red-400" />
                                    <span>+ {t('inspections.form.dynamic.add_photo_btn')}</span>
                                </button>
                            )}
                            {onCommentChange && !showCommentSection && (
                                <button
                                    type="button"
                                    onClick={() => {
                                        setNoteExpanded(true)
                                        setTimeout(() => textareaRef.current?.focus(), 40)
                                    }}
                                    className="min-h-[38px] px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                                >
                                    <MessageSquare size={14} className="text-slate-500 dark:text-slate-400" />
                                    <span>+ {t('inspections.form.dynamic.add_note_btn')}</span>
                                </button>
                            )}
                        </div>
                    )}

                    {/* Photos / Video Section (expanded when required, finding, has media, or user tapped +Foto) */}
                    {showEvidenceSection && (
                        <div className="flex items-center gap-3 overflow-x-auto pb-1.5 pt-3 pr-3 border-t border-slate-100 dark:border-slate-800">
                            <AnimatePresence>
                                {photos.map((url, pIdx) => (
                                    <motion.div
                                        key={url}
                                        initial={{ scale: 0.85, opacity: 0 }}
                                        animate={{ scale: 1, opacity: 1 }}
                                        exit={{ scale: 0.85, opacity: 0 }}
                                        className="relative shrink-0"
                                    >
                                        <button
                                            type="button"
                                            onClick={() => openPreview(pIdx)}
                                            aria-label={t('inspections.form.dynamic.preview_media')}
                                            className="block rounded-xl overflow-hidden border border-slate-200 dark:border-slate-700 shadow-2xs hover:opacity-90 transition-opacity cursor-pointer"
                                        >
                                            {isVideo(url) ? (
                                                <video
                                                    src={url}
                                                    className="w-16 h-16 object-cover bg-black"
                                                    muted
                                                    playsInline
                                                />
                                            ) : (
                                                <img
                                                    src={url}
                                                    className="w-16 h-16 object-cover"
                                                    alt="Evidence"
                                                    referrerPolicy="no-referrer"
                                                />
                                            )}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={e => {
                                                e.stopPropagation()
                                                removePhoto(url)
                                            }}
                                            aria-label={t('inspections.form.dynamic.remove_media')}
                                            className="absolute -top-2.5 -right-2.5 w-7 h-7 bg-red-600 hover:bg-red-700 text-white rounded-full flex items-center justify-center shadow-sm border-2 border-white dark:border-slate-900 z-10 cursor-pointer"
                                        >
                                            <X size={13} strokeWidth={3} />
                                        </button>
                                    </motion.div>
                                ))}
                            </AnimatePresence>

                            {/* BUTTON 1: NATIVE CAMERA PHOTO */}
                            <button
                                type="button"
                                onClick={() => photoInputRef.current?.click()}
                                disabled={uploading}
                                className={`h-16 min-w-[68px] px-2.5 rounded-xl border border-dashed disabled:opacity-60 flex flex-col items-center justify-center gap-1 shrink-0 transition-colors cursor-pointer ${
                                    isMissingRequiredPhoto
                                        ? 'border-red-400 dark:border-red-700 bg-red-50/50 dark:bg-red-950/25 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40'
                                        : 'border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                                }`}
                            >
                                {uploading ? (
                                    <Loader2 size={18} className="animate-spin text-red-600 dark:text-red-400" />
                                ) : (
                                    <Camera size={18} className="text-red-600 dark:text-red-400" />
                                )}
                                <span className="text-xs font-semibold leading-none">
                                    {uploading
                                        ? t('inspections.form.dynamic.uploading')
                                        : t('inspections.form.dynamic.photo_label')}
                                </span>
                            </button>

                            {/* BUTTON 2: NATIVE CAMERA VIDEO */}
                            <button
                                type="button"
                                onClick={() => videoInputRef.current?.click()}
                                disabled={uploading}
                                className="h-16 min-w-[68px] px-2.5 rounded-xl border border-dashed border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-60 flex flex-col items-center justify-center gap-1 shrink-0 transition-colors cursor-pointer"
                            >
                                {uploading ? (
                                    <Loader2 size={18} className="animate-spin text-slate-500" />
                                ) : (
                                    <Video size={18} className="text-slate-600 dark:text-slate-300" />
                                )}
                                <span className="text-xs font-semibold leading-none">
                                    {t('inspections.form.dynamic.video_label')}
                                </span>
                            </button>
                        </div>
                    )}

                    {/* Auto-expanding Multiline Comment Input */}
                    {onCommentChange && showCommentSection && (
                        <div className="relative">
                            <div className="absolute left-3 top-3 text-slate-400 dark:text-slate-500 pointer-events-none">
                                <MessageSquare size={15} />
                            </div>
                            <textarea
                                ref={textareaRef}
                                rows={isFinding || question.required_comment ? 2 : 1}
                                value={comment || ''}
                                onChange={e => onCommentChange(e.target.value)}
                                placeholder={
                                    question.required_comment && !isFinding
                                        ? t('inspections.photo_policy.comment_always_placeholder')
                                        : isFinding
                                          ? t('inspections.form.dynamic.comment_placeholder_finding')
                                          : t('inspections.form.dynamic.add_comment')
                                }
                                className={`w-full pl-9 pr-3 py-2.5 rounded-xl text-base sm:text-sm font-medium text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border outline-none transition-colors resize-none overflow-hidden ${
                                    isFinding || isMissingRequiredComment
                                        ? 'bg-amber-50/40 dark:bg-amber-950/20 border-amber-300 dark:border-amber-800 focus:border-amber-500 focus:ring-2 focus:ring-amber-500/20'
                                        : 'bg-white dark:bg-slate-950 border-slate-200 dark:border-slate-700 focus:border-red-500 focus:ring-2 focus:ring-red-500/20'
                                }`}
                            />
                        </div>
                    )}
                </div>
            </div>

            <ImageViewer
                isOpen={viewerOpen}
                onClose={() => setViewerOpen(false)}
                images={photos}
                currentIndex={viewerIndex}
                onNext={() => setViewerIndex(prev => (prev + 1) % Math.max(photos.length, 1))}
                onPrev={() => setViewerIndex(prev => (prev - 1 + Math.max(photos.length, 1)) % Math.max(photos.length, 1))}
            />
        </>
    )
}
