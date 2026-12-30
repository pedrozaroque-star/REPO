/**
 * @module components/horarios/WeekSelector
 * @description Selector de semana y quincena (14 días) para `/horarios`, alineado con la zona horaria
 * `America/Los_Angeles` y la regla laboral de las 6:00 AM. Muestra el rango completo de 14 días,
 * resalta Semana 1 y Semana 2 en el calendario desplegable y soporta cierre con tecla `Escape`.
 *
 * @businessRules
 * - Día laboral `America/Los_Angeles` (corte 6:00 AM).
 * - Diseño nativo SM TEG (claro + dark mode completo, sin transiciones costosas ni `Sparkles`).
 * - 100% bilingüe (ES/EN) vía `useLanguage()`.
 */

'use client'

import React, { useState, useEffect, useMemo } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { ChevronLeft, ChevronRight, Calendar } from 'lucide-react'
import { format } from 'date-fns'
import { es, enUS } from 'date-fns/locale'
import { useLanguage } from '@/lib/i18n'
import {
  addDaysISO,
  getBusinessTodayISO,
  getMondayISO,
  isoToLocalNoonDate,
} from '@/lib/horarios-logic'

interface WeekSelectorProps {
  weekStartISO: string // Lunes YYYY-MM-DD
  onChangeWeekStart: (newMondayISO: string) => void
}

export default function WeekSelector({ weekStartISO, onChangeWeekStart }: WeekSelectorProps) {
  const { t, language } = useLanguage()
  const locale = language === 'en' ? enUS : es
  const [isOpen, setIsOpen] = useState(false)
  const [viewMonthISO, setViewMonthISO] = useState(() => `${weekStartISO.slice(0, 7)}-01`)

  useEffect(() => {
    setViewMonthISO(`${weekStartISO.slice(0, 7)}-01`)
  }, [weekStartISO])

  useEffect(() => {
    if (!isOpen) return
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsOpen(false)
    }
    window.addEventListener('keydown', handleEsc)
    return () => window.removeEventListener('keydown', handleEsc)
  }, [isOpen])

  const weekEndISO = addDaysISO(weekStartISO, 13)
  const week1EndISO = addDaysISO(weekStartISO, 6)
  const todayISO = getBusinessTodayISO()

  const calendarDays = useMemo(() => {
    const [y, m] = viewMonthISO.split('-').map(Number)
    const firstOfMonth = `${y}-${String(m).padStart(2, '0')}-01`
    const firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay()
    const offset = firstDow === 0 ? -6 : 1 - firstDow
    const gridStart = addDaysISO(firstOfMonth, offset)
    const days: Array<{ iso: string; inMonth: boolean }> = []
    for (let i = 0; i < 42; i++) {
      const iso = addDaysISO(gridStart, i)
      days.push({ iso, inMonth: iso.slice(0, 7) === `${y}-${String(m).padStart(2, '0')}` })
    }
    return days
  }, [viewMonthISO])

  const weekdayHeaders = useMemo(() => {
    const baseMonday = '2026-01-05' // Lunes conocido
    return Array.from({ length: 7 }, (_, i) => {
      const d = isoToLocalNoonDate(addDaysISO(baseMonday, i))
      return format(d, 'EEEEEE', { locale }).toUpperCase().replace(/\.$/, '')
    })
  }, [locale])

  const shiftMonth = (delta: number) => {
    const [y, m] = viewMonthISO.split('-').map(Number)
    const next = new Date(Date.UTC(y, m - 1 + delta, 1))
    setViewMonthISO(`${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-01`)
  }

  const labelText = useMemo(() => {
    const s = isoToLocalNoonDate(weekStartISO)
    const e = isoToLocalNoonDate(weekEndISO)
    const sFmt = language === 'en' ? format(s, 'MMM d', { locale }) : format(s, 'd MMM', { locale })
    const eFmt =
      language === 'en' ? format(e, 'MMM d, yyyy', { locale }) : format(e, 'd MMM yyyy', { locale })
    return `${sFmt} – ${eFmt}`
  }, [weekStartISO, weekEndISO, language, locale])

  const viewMonthLabel = format(isoToLocalNoonDate(viewMonthISO), 'MMMM yyyy', { locale })

  return (
    <div className="relative z-40">
      <div className="flex items-center gap-1 rounded-xl border border-slate-300 bg-white p-1 shadow-2xs dark:border-slate-700 dark:bg-slate-900">
        <button
          type="button"
          aria-label={t('schedule.week_1') + ' -7d'}
          onClick={() => onChangeWeekStart(addDaysISO(weekStartISO, -7))}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={() => setIsOpen(prev => !prev)}
          aria-expanded={isOpen}
          className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-slate-50 dark:hover:bg-slate-800"
        >
          <Calendar className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
          <div className="min-w-0 leading-tight">
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              {t('schedule.fortnight_range')}
            </div>
            <div className="whitespace-nowrap text-xs font-bold capitalize tabular-nums text-slate-900 dark:text-white sm:text-sm">
              {labelText}
            </div>
          </div>
        </button>

        <button
          type="button"
          aria-label={t('schedule.week_2') + ' +7d'}
          onClick={() => onChangeWeekStart(addDaysISO(weekStartISO, 7))}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
        >
          <ChevronRight className="h-4 w-4" />
        </button>

        <div className="mx-0.5 hidden h-5 w-px bg-slate-200 dark:bg-slate-700 sm:block" />

        <button
          type="button"
          onClick={() => {
            onChangeWeekStart(getMondayISO(todayISO))
            setIsOpen(false)
          }}
          className="hidden rounded-lg px-2.5 py-1.5 text-xs font-semibold text-red-600 transition-colors hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40 sm:block"
        >
          {t('schedule.today')}
        </button>
      </div>

      <AnimatePresence>
        {isOpen && (
          <>
            <div className="fixed inset-0 z-40" onClick={() => setIsOpen(false)} />
            <motion.div
              initial={{ opacity: 0, y: 8, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 6, scale: 0.97 }}
              transition={{ duration: 0.14 }}
              className="absolute right-0 top-full z-50 mt-2 w-[304px] rounded-2xl border border-slate-200 bg-white p-4 shadow-xl dark:border-slate-700 dark:bg-slate-900"
            >
              <div className="mb-3 flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => shiftMonth(-1)}
                  aria-label="Previous month"
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <span className="text-sm font-bold capitalize text-slate-900 dark:text-white">
                  {viewMonthLabel}
                </span>
                <button
                  type="button"
                  onClick={() => shiftMonth(1)}
                  aria-label="Next month"
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>

              <div className="mb-1 grid grid-cols-7 gap-1 text-center">
                {weekdayHeaders.map((wd, idx) => (
                  <div key={`${wd}-${idx}`} className="py-1 text-[10px] font-bold text-slate-500 dark:text-slate-400">
                    {wd}
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-7 gap-1">
                {calendarDays.map(day => {
                  const inWeek1 = day.iso >= weekStartISO && day.iso <= week1EndISO
                  const inWeek2 = day.iso > week1EndISO && day.iso <= weekEndISO
                  const isToday = day.iso === todayISO
                  const dayNum = Number(day.iso.slice(8, 10))
                  return (
                    <button
                      type="button"
                      key={day.iso}
                      onClick={() => {
                        onChangeWeekStart(getMondayISO(day.iso))
                        setIsOpen(false)
                      }}
                      className={`h-8 rounded-lg text-xs font-semibold tabular-nums transition-colors ${
                        inWeek1
                          ? 'bg-red-600 text-white hover:bg-red-700'
                          : inWeek2
                            ? 'bg-red-100 text-red-900 hover:bg-red-200 dark:bg-red-950/60 dark:text-red-200 dark:hover:bg-red-900/60'
                            : day.inMonth
                              ? 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800'
                              : 'text-slate-300 hover:bg-slate-50 dark:text-slate-600 dark:hover:bg-slate-800/50'
                      } ${isToday && !inWeek1 ? 'ring-2 ring-red-500/60' : ''}`}
                    >
                      {dayNum}
                    </button>
                  )
                })}
              </div>

              <div className="mt-3 flex items-center justify-between border-t border-slate-100 pt-2.5 text-[10px] font-semibold text-slate-500 dark:border-slate-800 dark:text-slate-400">
                <span className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-sm bg-red-600" />
                  {t('schedule.week_1')}
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-sm bg-red-200 dark:bg-red-900/80" />
                  {t('schedule.week_2')}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    onChangeWeekStart(getMondayISO(todayISO))
                    setIsOpen(false)
                  }}
                  className="font-bold text-red-600 hover:underline dark:text-red-400 sm:hidden"
                >
                  {t('schedule.today')}
                </button>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </div>
  )
}
