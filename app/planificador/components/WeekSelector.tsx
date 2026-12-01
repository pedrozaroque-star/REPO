import { ChevronLeft, ChevronRight } from 'lucide-react'
import { addCalendarDaysISO, formatDateISO, formatDateNice, getBusinessTodayISO, laWallClockToDate } from '../lib/utils'
import { useLanguage } from '@/lib/i18n'

export function WeekSelector({ currentDate, onDateChange, weekStart }: { currentDate: Date, onDateChange: (d: Date) => void, weekStart: Date }) {
    const { t, language } = useLanguage()
    const locale = language === 'en' ? 'en-US' : 'es-ES'
    const weekStartISO = formatDateISO(weekStart)
    const weekEndISO = addCalendarDaysISO(weekStartISO, 6)
    const dateRangeText = `${formatDateNice(weekStartISO, locale)} – ${formatDateNice(weekEndISO, locale)}, ${weekStartISO.slice(0, 4)}`

    return (
        <div className="inline-flex items-center h-9 bg-white dark:bg-slate-900 rounded-lg border border-slate-200 dark:border-slate-700/80 divide-x divide-slate-200 dark:divide-slate-700/80">
            <button
                type="button"
                onClick={() => onDateChange(laWallClockToDate(addCalendarDaysISO(weekStartISO, -7), 12, 0))}
                className="w-8 h-full flex items-center justify-center text-slate-500 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white rounded-l-lg transition-colors cursor-pointer"
                aria-label={t('planner.mobile.previous_week')}
            >
                <ChevronLeft size={16} />
            </button>
            <div className="px-3 text-[13px] font-medium text-slate-800 dark:text-slate-100 tabular-nums whitespace-nowrap select-none">
                {dateRangeText}
            </div>
            <button
                type="button"
                onClick={() => onDateChange(laWallClockToDate(addCalendarDaysISO(weekStartISO, 7), 12, 0))}
                className="w-8 h-full flex items-center justify-center text-slate-500 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
                aria-label={t('planner.mobile.next_week')}
            >
                <ChevronRight size={16} />
            </button>
            <button
                type="button"
                onClick={() => onDateChange(laWallClockToDate(getBusinessTodayISO(), 12, 0))}
                className="px-3 h-full text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white rounded-r-lg transition-colors cursor-pointer"
            >
                {t('planner.mobile.today')}
            </button>
        </div>
    )
}
