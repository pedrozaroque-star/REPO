'use client'

/**
 * @module components/checklists/AnswerDisplay
 * @description Componente de solo lectura para renderizar visualmente respuestas de checklists e inspecciones
 *              de Tacos Gavilan según su tipo de pregunta (`compliance`/`score_100`, `yes_no`, `N/A`, `rating_5`,
 *              `nps_10`, `temperaturas`, `sobrante`, `text`).
 * @businessRules
 * - En preguntas de inspección (`compliance` / `score_100` / `supervisor`), `'NA'` se muestra con un badge neutro limpio sin confundirlo con `NO CUMPLE`.
 * - Respuestas de texto largo se muestran completas (`whitespace-pre-wrap break-words`) sin truncado de 200px.
 * - Temperaturas: Verde dentro de rango normativo (`≤ 40°F` frío, `≤ 32°F` congelador, `≥ 140°F` caliente),
 *   Rojo fuera de rango (`getTempValidation`), chip de umbral compacto (`getTempThresholds`) y badge neutro `N/A` sin penalizar.
 *   Preserva `0°F` y valores negativos como lecturas numéricas válidas.
 * - Sobrante: Alerta visual si excede `2 Lbs`.
 * @dataFlow
 * - Consumido por `components/ChecklistReviewModal.tsx` y vistas de detalle de inspección.
 * @notes
 * - [2026-12-03] Eliminado `max-w-[200px] truncate`, añadido soporte limpio para `'NA'` en `score_100`/`compliance` y bilingüismo completo con `useLanguage()`.
 * - [2026-12-29] Temperaturas v2: soporte explícito de `'NA'`/`'N/A'` antes del bloque `yes_no`, preservación estricta de `0°F`
 *   antes de `score_100`, validación `Number.isFinite` y chip compacto de umbral (`≤ 40°F` / `≤ 32°F` / `≥ 140°F`).
 */

import React from 'react'
import { Star, CheckCircle, AlertCircle } from 'lucide-react'
import { getTempThresholds, getTempValidation } from '@/lib/checklistValidators'
import { useLanguage } from '@/lib/i18n'
import { isAnswerNA } from '@/lib/inspection-helpers'
import { parseSobranteValue } from '@/lib/assistant-checklist-helpers'

interface AnswerDisplayProps {
    question: {
        type?: string
        text?: string
        original_text?: string
        [key: string]: any
    }
    value: any
    type: string
    sectionTitle?: string
}

export function AnswerDisplay({ question, value: rawValue, type, sectionTitle }: AnswerDisplayProps) {
    const { t } = useLanguage()
    let value = rawValue

    // Normalización del objeto valor (compatibilidad con versiones previas de datos)
    if (value && typeof value === 'object') {
        if (value.score !== undefined) value = value.score
        else if (value.value !== undefined) value = value.value
        else if (value.response !== undefined) value = value.response
    }

    const isAnswered = value !== undefined && value !== '' && value !== null
    if (!isAnswered) {
        return (
            <span className="text-slate-400 dark:text-slate-500 text-xs italic">
                {t('inspections.form.dynamic.no_answer')}
            </span>
        )
    }

    const displayValue = String(value)
    const valUpper = displayValue
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase()
        .trim()
    const numValue = Number(value)
    const qType = question?.type || ''

    // TEMPERATURES (evaluado antes de score_100 / yes_no para preservar 0°F, 60°F, 100°F y 'NA' como lecturas térmicas)
    if (type === 'temperaturas') {
        const canonicalQuestionText = question?.original_text || question?.text || ''
        const thresholds = getTempThresholds(canonicalQuestionText, sectionTitle)
        const thresholdLabel =
            thresholds.type === 'freezer'
                ? t('temperatures.range_freezer')
                : thresholds.type === 'cold'
                  ? t('temperatures.range_cold')
                  : t('temperatures.range_hot')
        const thresholdChipClass =
            thresholds.type === 'freezer'
                ? 'bg-cyan-50 dark:bg-cyan-950/30 text-cyan-800 dark:text-cyan-300 border-cyan-200 dark:border-cyan-800'
                : thresholds.type === 'cold'
                  ? 'bg-sky-50 dark:bg-sky-950/30 text-sky-800 dark:text-sky-300 border-sky-200 dark:border-sky-800'
                  : 'bg-orange-50 dark:bg-orange-950/30 text-orange-800 dark:text-orange-300 border-orange-200 dark:border-orange-800'

        if (isAnswerNA(value)) {
            return (
                <div className="inline-flex flex-wrap items-center gap-2">
                    <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700">
                        <span>{t('temperatures.na_short')}</span>
                        <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                            — {t('temperatures.status_na')}
                        </span>
                    </div>
                    <span className={`inline-flex items-center px-2 py-1 rounded-md text-[11px] font-semibold border tabular-nums ${thresholdChipClass}`}>
                        {thresholdLabel}
                    </span>
                </div>
            )
        }

        if (typeof value !== 'boolean' && displayValue.trim() !== '' && Number.isFinite(numValue)) {
            const { isValid } = getTempValidation(canonicalQuestionText, numValue, sectionTitle)
            return (
                <div className="inline-flex flex-wrap items-center gap-2">
                    <div
                        title={isValid ? t('temperatures.status_ok') : t('temperatures.status_alert')}
                        className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border font-bold text-sm tabular-nums ${
                            isValid
                                ? 'bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800'
                                : 'bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300 border-red-300 dark:border-red-800'
                        }`}
                    >
                        <span>{displayValue}°F</span>
                        {isValid ? <CheckCircle size={16} /> : <AlertCircle size={16} />}
                    </div>
                    <span className={`inline-flex items-center px-2 py-1 rounded-md text-[11px] font-semibold border tabular-nums ${thresholdChipClass}`}>
                        {thresholdLabel}
                    </span>
                </div>
            )
        }
    }

    // SOBRANTES (evaluado antes de yes_no para soportar 'NA', '0', decimales y registros v0 '8.10 lb')
    if (type === 'sobrante') {
        const parsedSobrante = parseSobranteValue(value)
        if (parsedSobrante === 'NA') {
            return (
                <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700">
                    <span>{t('assistant_form.na_short')}</span>
                    <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        — {t('assistant_form.na_hint_sobrante')}
                    </span>
                </div>
            )
        }
        if (typeof parsedSobrante === 'number') {
            const isAlarm = parsedSobrante > 2
            return (
                <div className="inline-flex flex-wrap items-center gap-2">
                    <div
                        className={`inline-flex items-baseline gap-1.5 px-4 py-1.5 rounded-xl border font-bold text-base tabular-nums ${
                            isAlarm
                                ? 'border-red-300 bg-red-50 text-red-700 dark:bg-red-950/30 dark:text-red-300 dark:border-red-800'
                                : 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300 dark:border-emerald-800'
                        }`}
                    >
                        <span>{parsedSobrante}</span>
                        <span className="text-xs font-medium opacity-80">{t('assistant_form.lbs_unit')}</span>
                    </div>
                    {isAlarm && (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-bold bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800">
                            {t('assistant_form.over_limit_badge')}
                        </span>
                    )}
                </div>
            )
        }
    }

    // Badge limpio para N/A en inspecciones de cumplimiento (score_100 / compliance / supervisor)
    if (
        (qType === 'score_100' || qType === 'compliance' || type === 'supervisor') &&
        isAnswerNA(value)
    ) {
        return (
            <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700">
                <span>{t('inspections.form.dynamic.na')}</span>
                <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    — {t('inspections.form.dynamic.na_tooltip')}
                </span>
            </div>
        )
    }

    // SCORE 100 (CUMPLE / PARCIAL / NO CUMPLE) — Supervisor, Manager, Assistant
    if (
        (type === 'supervisor' ||
            type === 'manager' ||
            type === 'assistant' ||
            type === 'asistente' ||
            qType === 'score_100' ||
            qType === 'compliance') &&
        (numValue === 100 || numValue === 60 || numValue === 0) &&
        !Number.isNaN(numValue) &&
        typeof value !== 'boolean' &&
        valUpper !== 'SI' &&
        valUpper !== 'NO' &&
        valUpper !== 'NA' &&
        valUpper !== 'N/A'
    ) {
        return (
            <div className="w-full grid grid-cols-3 gap-1.5">
                {[
                    { label: t('inspections.form.dynamic.complies'), val: 100, active: 'bg-emerald-600 text-white border-emerald-600' },
                    { label: t('inspections.form.dynamic.partial'), val: 60, active: 'bg-amber-500 text-white border-amber-500' },
                    { label: t('inspections.form.dynamic.does_not_comply'), val: 0, active: 'bg-red-600 text-white border-red-600' },
                ].map(opt => {
                    const isSelected = numValue === opt.val
                    return (
                        <div
                            key={opt.val}
                            className={`py-2 px-1 rounded-lg flex items-center justify-center text-center text-[11px] sm:text-xs font-bold leading-tight break-words border transition-all ${
                                isSelected
                                    ? `${opt.active} shadow-2xs`
                                    : 'bg-slate-50 dark:bg-slate-800/50 text-slate-400 dark:text-slate-500 border-slate-200 dark:border-slate-700'
                            }`}
                        >
                            {opt.label}
                        </div>
                    )
                })}
            </div>
        )
    }

    // YES/NO/NA TYPE
    if (
        qType === 'yes_no' ||
        valUpper === 'SI' ||
        valUpper === 'YES' ||
        valUpper === 'NO' ||
        valUpper === 'NA' ||
        valUpper === 'N/A'
    ) {
        const target =
            valUpper === 'SI' || valUpper === 'YES'
                ? 'SI'
                : valUpper === 'NO'
                  ? 'NO'
                  : 'NA'

        return (
            <div className="w-full grid grid-cols-3 gap-1.5">
                {(['SI', 'NO', 'NA'] as const).map(opt => {
                    const isActive = target === opt
                    let activeClass = ''
                    if (isActive) {
                        if (opt === 'SI') activeClass = 'bg-emerald-600 border-emerald-600 text-white shadow-2xs'
                        else if (opt === 'NO') activeClass = 'bg-red-600 border-red-600 text-white shadow-2xs'
                        else activeClass = 'bg-slate-600 dark:bg-slate-600 border-slate-600 text-white'
                    } else {
                        activeClass =
                            'bg-slate-50 dark:bg-slate-800/50 border-slate-200 dark:border-slate-700 text-slate-400 dark:text-slate-500'
                    }
                    return (
                        <div
                            key={opt}
                            className={`py-2 px-1.5 rounded-xl font-bold text-[11px] sm:text-xs leading-tight text-center transition-all border ${activeClass}`}
                        >
                            {opt === 'SI'
                                ? t('inspections.form.dynamic.yes')
                                : opt === 'NO'
                                  ? t('inspections.form.dynamic.no')
                                  : t('inspections.form.dynamic.na')}
                        </div>
                    )
                })}
            </div>
        )
    }

    // RATING 5 (Stars)
    if (qType === 'rating_5') {
        return (
            <div className="inline-flex items-center gap-1 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-700 px-2.5 py-1.5">
                {[1, 2, 3, 4, 5].map(val => (
                    <Star
                        key={val}
                        size={16}
                        fill={numValue >= val ? '#facc15' : 'none'}
                        className={numValue >= val ? 'text-yellow-400' : 'text-slate-300 dark:text-slate-600'}
                        strokeWidth={2.5}
                    />
                ))}
            </div>
        )
    }

    // NPS 10 (Circles)
    if (qType === 'nps_10') {
        return (
            <div className="inline-flex items-center gap-1.5">
                <div
                    className={`w-8 h-8 rounded-full flex items-center justify-center font-bold text-xs shadow-2xs border tabular-nums ${
                        numValue >= 9
                            ? 'bg-emerald-600 text-white border-emerald-700'
                            : numValue >= 7
                              ? 'bg-amber-500 text-white border-amber-600'
                              : 'bg-red-600 text-white border-red-700'
                    }`}
                >
                    {numValue}
                </div>
                <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">NPS</span>
            </div>
        )
    }

    // TEXT / DEFAULT — completo sin truncado de 200px
    if (displayValue && displayValue !== 'undefined' && displayValue !== 'null') {
        return (
            <div className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 text-slate-800 dark:text-slate-200 font-medium text-sm border border-slate-200 dark:border-slate-700 whitespace-pre-wrap break-words">
                {displayValue}
            </div>
        )
    }

    return (
        <span className="text-slate-400 dark:text-slate-500 text-xs italic">
            {t('inspections.form.dynamic.no_answer')}
        </span>
    )
}
