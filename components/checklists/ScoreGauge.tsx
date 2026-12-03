'use client'

/**
 * @module components/checklists/ScoreGauge
 * @description Componente visual de anillo circular animado para mostrar puntajes porcentuales
 *              de inspecciones y checklists de Tacos Gavilan.
 * @businessRules
 * - Semáforo oficial unificado (`lib/inspection-helpers.ts`):
 *   * `>= 87%`: Verde (`#10b981` — Aprobatorio / Estándar cumplido).
 *   * `70% - 86%`: Ámbar (`#f59e0b` — Alerta / Mejorable).
 *   * `< 70%`: Rojo (`#ef4444` — Deficiente / Requiere corrección).
 *   * `null` / `NaN`: Neutro (`N/A` — 100% N/A o sin evaluar).
 * @dataFlow
 * - Props (`score`, `size`) -> `getInspectionScoreStyles` -> SVG animado (`framer-motion`).
 * @notes
 * - [2026-12-03] Alineado a umbrales oficiales `87 / 70`, soporte para `score: null` (`N/A`) y pista SVG con `dark:*`.
 */

import React from 'react'
import { motion } from 'framer-motion'
import { useLanguage } from '@/lib/i18n'
import { getInspectionScoreStyles } from '@/lib/inspection-helpers'

interface ScoreGaugeProps {
    score: number | null | undefined
    size?: number
}

export function ScoreGauge({ score, size = 120 }: ScoreGaugeProps) {
    const { t } = useLanguage()
    const radius = (size - 16) / 2
    const circumference = 2 * Math.PI * radius

    const hasNumericScore = typeof score === 'number' && Number.isFinite(score)
    const clampedScore = hasNumericScore ? Math.min(Math.max(score, 0), 100) : 0
    const offset = hasNumericScore ? circumference - (clampedScore / 100) * circumference : circumference

    const styles = getInspectionScoreStyles(hasNumericScore ? clampedScore : null)

    return (
        <div className="relative inline-flex items-center justify-center" style={{ width: size, height: size }}>
            <svg className="transform -rotate-90" width={size} height={size}>
                <circle
                    cx={size / 2}
                    cy={size / 2}
                    r={radius}
                    fill="none"
                    className="stroke-slate-200 dark:stroke-slate-700"
                    strokeWidth="8"
                />
                <motion.circle
                    cx={size / 2}
                    cy={size / 2}
                    r={radius}
                    fill="none"
                    stroke={styles.strokeColor}
                    strokeWidth="8"
                    strokeLinecap="round"
                    strokeDasharray={circumference}
                    initial={{ strokeDashoffset: circumference }}
                    animate={{ strokeDashoffset: offset }}
                    transition={{ duration: 0.85, ease: 'easeOut' }}
                />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center">
                <motion.span
                    className={`${size <= 84 ? 'text-lg' : 'text-2xl sm:text-3xl'} font-black tabular-nums ${styles.textClass}`}
                    initial={{ scale: 0.7, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    transition={{ delay: 0.2, type: 'spring' }}
                >
                    {hasNumericScore ? `${Math.round(clampedScore)}%` : t('inspections.form.dynamic.na')}
                </motion.span>
                {size >= 96 && (
                    <span className="text-[11px] text-slate-500 dark:text-slate-400 font-semibold">
                        {t('inspections.review.score')}
                    </span>
                )}
            </div>
        </div>
    )
}
