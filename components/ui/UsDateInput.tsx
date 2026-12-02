'use client'

/**
 * @module components/ui/UsDateInput
 * @description Campo de fecha reutilizable en formato estricto de EE. UU. (`MM/DD/YYYY`) con mini-calendario
 *   desplegable bilingüe (`ES`/`EN`), completamente inmune al formato `DD/MM/YYYY` que `<input type="date">`
 *   impone cuando el navegador o Windows está en español.
 *
 * @businessRules
 *   - Muestra y acepta siempre `MM/DD/YYYY` (ej. `12/02/2026`).
 *   - Comunica internamente con estado padre en formato ISO canónico (`YYYY-MM-DD`).
 *   - Respeta `maxDate` y `minDate` tanto al teclear como al seleccionar en el calendario visual.
 *   - Tipografía `text-base sm:text-xs` (personalizable vía `inputClassName`) para evitar auto-zoom en iOS Safari.
 *
 * @dataFlow
 *   Props (`value` ISO, `onChange(iso)`, `maxDate`, `minDate`) -> input `MM/DD/YYYY` + popover calendario `date-fns`.
 */

import React, { useEffect, useRef, useState } from 'react'
import {
  addDays,
  addMonths,
  eachDayOfInterval,
  endOfMonth,
  endOfWeek,
  format,
  isSameDay,
  isSameMonth,
  startOfMonth,
  startOfWeek,
  subMonths,
} from 'date-fns'
import { es, enUS } from 'date-fns/locale'
import { Calendar as CalendarIcon, ChevronLeft, ChevronRight } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import {
  formatIsoToUsDate,
  formatUsDateTypingMask,
  parseUsDateToIso,
  parseUsDateToLocalDate,
} from '@/lib/us-date-format'

interface UsDateInputProps {
  value: string // Canonical ISO YYYY-MM-DD or ''
  onChange: (isoDate: string) => void
  maxDate?: string // Canonical ISO YYYY-MM-DD
  minDate?: string // Canonical ISO YYYY-MM-DD
  required?: boolean
  disabled?: boolean
  placeholder?: string
  ariaLabel?: string
  inputClassName?: string
  popoverAlign?: 'left' | 'right'
}

function formatLocalDateToIso(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export default function UsDateInput({
  value,
  onChange,
  maxDate,
  minDate,
  required = false,
  disabled = false,
  placeholder = 'MM/DD/YYYY',
  ariaLabel,
  inputClassName = 'w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 pl-3 pr-9 py-2.5 sm:py-2 text-base sm:text-xs font-semibold text-slate-800 dark:text-slate-100',
  popoverAlign = 'left',
}: UsDateInputProps) {
  const { language } = useLanguage()
  const localeObj = language === 'es' ? es : enUS

  const selectedDate = parseUsDateToLocalDate(value)
  const maxDateObj = maxDate ? parseUsDateToLocalDate(maxDate) : null
  const minDateObj = minDate ? parseUsDateToLocalDate(minDate) : null

  const [text, setText] = useState<string>(() => formatIsoToUsDate(value))
  const [open, setOpen] = useState<boolean>(false)
  const [viewMonth, setViewMonth] = useState<Date>(() => selectedDate || maxDateObj || new Date())
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setText(formatIsoToUsDate(value))
    const parsed = parseUsDateToLocalDate(value)
    if (parsed) setViewMonth(parsed)
  }, [value])

  useEffect(() => {
    if (!open) return
    const handleOutside = (ev: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    return () => document.removeEventListener('mousedown', handleOutside)
  }, [open])

  const clampIso = (iso: string): string => {
    let out = iso
    if (maxDate && out > maxDate) out = maxDate
    if (minDate && out < minDate) out = minDate
    return out
  }

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const masked = formatUsDateTypingMask(e.target.value)
    setText(masked)

    if (!masked.trim()) {
      if (!required) onChange('')
      return
    }

    if (masked.length === 10) {
      const parsedIso = parseUsDateToIso(masked)
      if (parsedIso) {
        const clamped = clampIso(parsedIso)
        onChange(clamped)
        setText(formatIsoToUsDate(clamped))
        const dt = parseUsDateToLocalDate(clamped)
        if (dt) setViewMonth(dt)
      }
    }
  }

  const handleBlur = () => {
    if (!text.trim()) {
      if (required && value) {
        setText(formatIsoToUsDate(value))
      }
      return
    }
    const parsedIso = parseUsDateToIso(text)
    if (parsedIso) {
      const clamped = clampIso(parsedIso)
      onChange(clamped)
      setText(formatIsoToUsDate(clamped))
      const dt = parseUsDateToLocalDate(clamped)
      if (dt) setViewMonth(dt)
    } else {
      setText(formatIsoToUsDate(value))
    }
  }

  const handleDaySelect = (day: Date) => {
    const iso = clampIso(formatLocalDateToIso(day))
    onChange(iso)
    setText(formatIsoToUsDate(iso))
    setOpen(false)
  }

  const weekDays = Array.from({ length: 7 }).map((_, i) => {
    const d = addDays(startOfWeek(new Date(2026, 0, 4), { weekStartsOn: 0 }), i)
    return format(d, 'cccccc', { locale: localeObj })
  })

  const monthStart = startOfMonth(viewMonth)
  const monthEnd = endOfMonth(monthStart)
  const days = eachDayOfInterval({
    start: startOfWeek(monthStart, { weekStartsOn: 0 }),
    end: endOfWeek(monthEnd, { weekStartsOn: 0 }),
  })

  return (
    <div className="relative w-full" ref={wrapRef}>
      <input
        type="text"
        inputMode="numeric"
        maxLength={10}
        required={required}
        disabled={disabled}
        value={text}
        onChange={handleInputChange}
        onBlur={handleBlur}
        placeholder={placeholder}
        aria-label={ariaLabel}
        className={`${inputClassName} tabular-nums`}
      />
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          if (disabled) return
          const base = parseUsDateToLocalDate(value) || maxDateObj || new Date()
          setViewMonth(base)
          setOpen((prev) => !prev)
        }}
        aria-label={ariaLabel || placeholder}
        className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
      >
        <CalendarIcon className="w-4 h-4" />
      </button>

      {open && (
        <div
          className={`absolute top-full ${
            popoverAlign === 'right' ? 'right-0' : 'left-0'
          } mt-1.5 z-[9995] w-[264px] max-w-[calc(100vw-2rem)] rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl p-3`}
        >
          <div className="flex items-center justify-between mb-2">
            <button
              type="button"
              onClick={() => setViewMonth((prev) => subMonths(prev, 1))}
              className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 cursor-pointer"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="text-xs font-extrabold capitalize text-slate-900 dark:text-white">
              {format(viewMonth, 'MMMM yyyy', { locale: localeObj })}
            </span>
            <button
              type="button"
              onClick={() => setViewMonth((prev) => addMonths(prev, 1))}
              className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 cursor-pointer"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-7 mb-1 text-center text-[10px] font-bold uppercase text-slate-400">
            {weekDays.map((w, idx) => (
              <div key={idx} className="capitalize">
                {w}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-7 gap-0.5">
            {days.map((day, idx) => {
              const inMonth = isSameMonth(day, viewMonth)
              const tooLate = Boolean(maxDateObj && day.getTime() > maxDateObj.getTime())
              const tooEarly = Boolean(minDateObj && day.getTime() < minDateObj.getTime())
              const isDisabled = !inMonth || tooLate || tooEarly
              const isSelected = Boolean(selectedDate && isSameDay(day, selectedDate))
              return (
                <button
                  key={idx}
                  type="button"
                  disabled={isDisabled}
                  onClick={() => handleDaySelect(day)}
                  className={`h-8 w-full rounded-lg text-xs font-bold flex items-center justify-center transition-colors ${
                    isDisabled
                      ? 'opacity-25 text-slate-400 pointer-events-none'
                      : 'cursor-pointer'
                  } ${
                    isSelected
                      ? 'bg-red-600 text-white shadow-xs'
                      : 'text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  {format(day, 'd')}
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
