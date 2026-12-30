/**
 * @module components/horarios/ShiftEditModal
 * @description Modal accesible para crear, editar o eliminar un turno o ausencia en `/horarios`.
 *
 * @businessRules
 * - Muestra etiqueta + ícono + horario de cada preset (elimina la colisión visual `Mañana` vs `Visita Sup.`).
 * - Normaliza `HH:mm:ss` a `HH:mm` para marcar correctamente el preset activo al editar.
 * - Valida horas manuales: bloquea `start === end` en turnos operativos y bloquea turnos con solo 1 campo lleno.
 * - Muestra duración calculada y etiqueta `+1 día` en turnos nocturnos (`17:00 → 02:00`).
 * - Advierte claramente cuando el turno editado proviene de `Planificador` o `RONOS`.
 * - Diseño nativo SM TEG (cabecera limpia clara, botones sobrios, rojo corporativo, dark mode completo).
 */

'use client'

import React, { useEffect, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
  X,
  Clock,
  Coffee,
  Sun,
  Sunrise,
  Moon,
  MoonStar,
  User,
  Calendar,
  Save,
  AlertCircle,
  AlertTriangle,
  Palmtree,
  FileText,
  Loader2,
  Ban,
} from 'lucide-react'
import { format } from 'date-fns'
import { es, enUS } from 'date-fns/locale'
import { useLanguage } from '@/lib/i18n'
import {
  ABSENCE_PRESETS,
  REGULAR_PRESETS,
  calculateShiftDurationMinutes,
  crossesMidnight,
  formatTime12h,
  isoToLocalNoonDate,
  isValidDateISO,
  normalizeHHMM,
  type HorariosPreset,
  type ShiftSource,
} from '@/lib/horarios-logic'

export interface EditingShiftState {
  userId: string
  userName: string
  role: string
  date: string
  storeId: string
  start: string
  end: string
  presetId: string
  source?: ShiftSource
}

interface ShiftEditModalProps {
  editingShift: EditingShiftState | null
  saving: boolean
  onChange: (next: EditingShiftState) => void
  onClose: () => void
  onSave: () => void
}

function renderPresetIcon(id: HorariosPreset['id'], className = 'h-4 w-4') {
  switch (id) {
    case 'apertura':
      return <Sunrise className={className} />
    case 'am':
      return <Sun className={className} />
    case 'inter':
      return <Coffee className={className} />
    case 'pm':
      return <Moon className={className} />
    case 'cierre':
      return <MoonStar className={className} />
    case 'cierre_fds':
      return <MoonStar className={className} />
    case 'visita':
      return <User className={className} />
    case 'enfermedad':
      return <AlertCircle className={className} />
    case 'vacaciones':
      return <Palmtree className={className} />
    case 'permiso':
      return <FileText className={className} />
  }
}

export default function ShiftEditModal({
  editingShift,
  saving,
  onChange,
  onClose,
  onSave,
}: ShiftEditModalProps) {
  const { t, language } = useLanguage()
  const locale = language === 'en' ? enUS : es
  const [validationError, setValidationError] = useState<string | null>(null)

  useEffect(() => {
    setValidationError(null)
  }, [editingShift?.userId, editingShift?.date])

  useEffect(() => {
    if (!editingShift) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [editingShift, saving, onClose])

  if (!editingShift) return null

  const isAbsenceSelected =
    editingShift.presetId === 'enfermedad' ||
    editingShift.presetId === 'vacaciones' ||
    editingShift.presetId === 'permiso'
  const isOffSelected = editingShift.presetId === 'off'

  const normStart = normalizeHHMM(editingShift.start)
  const normEnd = normalizeHHMM(editingShift.end)
  const durationMin = !isAbsenceSelected && !isOffSelected ? calculateShiftDurationMinutes(normStart, normEnd) : 0
  const isOvernight = !isAbsenceSelected && !isOffSelected && crossesMidnight(normStart, normEnd)

  const handleSaveClick = () => {
    setValidationError(null)
    if (!isOffSelected && !isAbsenceSelected) {
      const hasStart = Boolean(editingShift.start)
      const hasEnd = Boolean(editingShift.end)
      if (!hasStart && !hasEnd) {
        // Permite guardar como Descanso (borrar turno) si ambos campos están vacíos
        onSave()
        return
      }
      if (!hasStart || !hasEnd) {
        setValidationError(t('schedule.err_invalid_hours'))
        return
      }
      if (!normStart || !normEnd) {
        setValidationError(t('schedule.err_invalid_hours'))
        return
      }
      if (normStart === normEnd) {
        setValidationError(t('schedule.err_same_hours'))
        return
      }
    }
    onSave()
  }

  const formattedDate = isValidDateISO(editingShift.date)
    ? format(isoToLocalNoonDate(editingShift.date), language === 'en' ? 'EEEE, MMMM d' : "EEEE d 'de' MMMM", {
        locale,
      })
    : editingShift.date

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        onClick={() => !saving && onClose()}
        className="fixed inset-0 z-[110] flex items-center justify-center bg-slate-900/50 p-3 backdrop-blur-xs md:p-4"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shift-edit-modal-title"
      >
        <motion.div
          initial={{ opacity: 0, scale: 0.96, y: 12 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.96, y: 12 }}
          transition={{ duration: 0.16 }}
          onClick={e => e.stopPropagation()}
          className="flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900"
        >
          {/* Header limpio SM TEG */}
          <div className="flex items-start justify-between gap-3 border-b border-slate-200 bg-white px-5 py-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex min-w-0 items-center gap-3">
              <div className="shrink-0 rounded-xl border border-red-200 bg-red-50 p-2.5 text-red-600 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-400">
                <Calendar className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <h3
                  id="shift-edit-modal-title"
                  className="truncate text-lg font-bold text-slate-900 dark:text-white"
                >
                  {editingShift.userName || t('schedule.unnamed')}
                </h3>
                <p className="text-xs font-medium capitalize text-slate-500 dark:text-slate-400">
                  {formattedDate}
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              aria-label={t('schedule.close')}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
            >
              <X className="h-5 w-5" />
            </button>
          </div>

          {/* Body */}
          <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
            {/* Aviso si viene sincronizado de Planificador o RONOS */}
            {editingShift.source === 'planner' && (
              <div className="flex items-start gap-2 rounded-xl border border-blue-200 bg-blue-50 p-3 text-xs text-blue-800 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-200">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{t('schedule.overwrite_planner_warn')}</span>
              </div>
            )}
            {editingShift.source === 'ronos' && (
              <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{t('schedule.overwrite_ronos_warn')}</span>
              </div>
            )}

            {/* Turnos Comunes */}
            <div className="space-y-2">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                {t('schedule.common_shifts')}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setValidationError(null)
                    onChange({ ...editingShift, start: '', end: '', presetId: 'off' })
                  }}
                  className={`flex items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-xs font-bold transition-colors ${
                    isOffSelected
                      ? 'border-slate-800 bg-slate-800 text-white dark:border-white dark:bg-white dark:text-slate-900'
                      : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'
                  }`}
                >
                  <Ban className="h-4 w-4 shrink-0" />
                  <span>{t('schedule.off')}</span>
                </button>

                {REGULAR_PRESETS.map(p => {
                  const isSelected = editingShift.presetId === p.id
                  return (
                    <button
                      type="button"
                      key={p.id}
                      onClick={() => {
                        setValidationError(null)
                        onChange({ ...editingShift, start: p.start, end: p.end, presetId: p.id })
                      }}
                      className={`flex flex-col items-center justify-center gap-0.5 rounded-xl border px-2.5 py-2 text-center transition-colors ${
                        isSelected
                          ? 'border-red-600 bg-red-600 text-white'
                          : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'
                      }`}
                    >
                      <span className="flex items-center gap-1.5 text-xs font-bold">
                        {renderPresetIcon(p.id, 'h-3.5 w-3.5 shrink-0')}
                        <span>{t(p.labelKey)}</span>
                      </span>
                      <span className={`text-[10px] font-medium tabular-nums ${isSelected ? 'text-red-100' : 'text-slate-500 dark:text-slate-400'}`}>
                        {formatTime12h(p.start)} – {formatTime12h(p.end)}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>

            {/* Ausencias especiales (responsive en 320px+) */}
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-rose-700 dark:text-rose-300">
                <AlertCircle className="h-3.5 w-3.5" />
                {t('schedule.absence')}
              </div>
              <div className="grid grid-cols-1 gap-2 min-[380px]:grid-cols-3">
                {ABSENCE_PRESETS.map(p => {
                  const isSelected = editingShift.presetId === p.id
                  const selectedCls =
                    p.id === 'enfermedad'
                      ? 'border-rose-600 bg-rose-600 text-white'
                      : p.id === 'vacaciones'
                        ? 'border-sky-600 bg-sky-600 text-white'
                        : 'border-violet-600 bg-violet-600 text-white'
                  const idleCls =
                    p.id === 'enfermedad'
                      ? 'border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300'
                      : p.id === 'vacaciones'
                        ? 'border-sky-200 bg-sky-50 text-sky-700 hover:bg-sky-100 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-300'
                        : 'border-violet-200 bg-violet-50 text-violet-700 hover:bg-violet-100 dark:border-violet-900 dark:bg-violet-950/40 dark:text-violet-300'

                  return (
                    <button
                      type="button"
                      key={p.id}
                      onClick={() => {
                        setValidationError(null)
                        onChange({ ...editingShift, start: '00:00', end: '00:00', presetId: p.id })
                      }}
                      className={`flex items-center justify-center gap-1.5 rounded-xl border px-2.5 py-2.5 text-xs font-bold transition-colors ${
                        isSelected ? selectedCls : idleCls
                      }`}
                    >
                      {renderPresetIcon(p.id, 'h-4 w-4 shrink-0')}
                      <span className="truncate">{t(p.labelKey)}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            {/* Horario manual */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                  {t('schedule.manual_schedule')}
                </span>
                {durationMin > 0 && (
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold tabular-nums text-slate-700 dark:text-slate-200">
                    <Clock className="h-3.5 w-3.5 text-slate-400" />
                    {t('schedule.duration_hours', { h: (durationMin / 60).toFixed(durationMin % 60 === 0 ? 0 : 1) })}
                    {isOvernight && (
                      <span className="rounded-md bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                        {t('schedule.next_day_tag')}
                      </span>
                    )}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3 rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-700 dark:bg-slate-800/60">
                <div>
                  <label
                    htmlFor="shift-start-time"
                    className="mb-1 block text-[11px] font-semibold text-slate-600 dark:text-slate-300"
                  >
                    {t('schedule.start_time')}
                  </label>
                  <input
                    id="shift-start-time"
                    type="time"
                    value={normStart}
                    onChange={e => {
                      setValidationError(null)
                      const nextStart = e.target.value
                      onChange({
                        ...editingShift,
                        start: nextStart,
                        // Si estaba en ausencia/descanso y empieza a capturar hora, limpia end '00:00' fantasma
                        end: isAbsenceSelected && editingShift.end === '00:00' ? '' : editingShift.end,
                        presetId: 'custom',
                      })
                    }}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-center text-sm font-bold tabular-nums text-slate-900 focus:border-red-500 focus:outline-none focus:ring-2 focus:ring-red-500/20 dark:border-slate-600 dark:bg-slate-950 dark:text-white dark:[color-scheme:dark]"
                  />
                </div>
                <div>
                  <label
                    htmlFor="shift-end-time"
                    className="mb-1 block text-[11px] font-semibold text-slate-600 dark:text-slate-300"
                  >
                    {t('schedule.end_time')}
                  </label>
                  <input
                    id="shift-end-time"
                    type="time"
                    value={normEnd}
                    onChange={e => {
                      setValidationError(null)
                      const nextEnd = e.target.value
                      onChange({
                        ...editingShift,
                        end: nextEnd,
                        start: isAbsenceSelected && editingShift.start === '00:00' ? '' : editingShift.start,
                        presetId: 'custom',
                      })
                    }}
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-center text-sm font-bold tabular-nums text-slate-900 focus:border-red-500 focus:outline-none focus:ring-2 focus:ring-red-500/20 dark:border-slate-600 dark:bg-slate-950 dark:text-white dark:[color-scheme:dark]"
                  />
                </div>
              </div>

              {validationError && (
                <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span>{validationError}</span>
                </div>
              )}
            </div>
          </div>

          {/* Footer limpio */}
          <div className="flex items-center justify-end gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3 dark:border-slate-800 dark:bg-slate-900">
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              {t('schedule.cancel')}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={handleSaveClick}
              className="inline-flex items-center gap-2 rounded-xl bg-red-600 px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              {saving ? t('schedule.saving') : t('schedule.save')}
            </button>
          </div>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  )
}
