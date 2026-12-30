/**
 * @module components/descuentos/CoreGuideDrawer
 * @description Panel lateral bajo demanda con la guía forense C.O.R.E. de Auditoría de Descuentos para Tacos Gavilan.
 *              Diseño claro nativo SM TEG (sin cabecera oscura `from-slate-900` ni auto-apertura al cargar).
 *
 * @businessRules
 * - Nunca se abre automáticamente al cargar `/admin/auditoria-descuentos`; únicamente bajo clic explícito del usuario.
 * - Marca comercial oficial estrictamente **Tacos Gavilan** (100% bilingüe ES/EN vía `useLanguage()`).
 * - Recuerda a gerencia verificar recibo POS y cámaras (CCTV) antes de tomar cualquier acción administrativa.
 *
 * @dataFlow
 * - Componente presentacional controlado por props `open` y `onClose` desde `app/admin/auditoria-descuentos/page.tsx`.
 *
 * @notes
 * - Incluye `role="dialog"`, `aria-modal="true"`, cierre con tecla `Escape` y bloqueo de scroll del fondo mientras está abierto.
 */

'use client'

import React, { useEffect } from 'react'
import {
    Banknote,
    BookOpen,
    Camera,
    HeartHandshake,
    Info,
    Layers,
    UserCheck,
    X,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'

export interface CoreGuideDrawerProps {
    open: boolean
    onClose: () => void
}

export function CoreGuideDrawer({ open, onClose }: CoreGuideDrawerProps) {
    const { t } = useLanguage()

    useEffect(() => {
        if (!open) return
        const prevOverflow = document.body.style.overflow
        document.body.style.overflow = 'hidden'
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') onClose()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => {
            document.body.style.overflow = prevOverflow
            window.removeEventListener('keydown', onKeyDown)
        }
    }, [open, onClose])

    if (!open) return null

    const cards = [
        {
            key: 'pocket',
            Icon: Banknote,
            title: t('descuentos.guide_pocket_title'),
            desc: t('descuentos.guide_pocket_desc'),
        },
        {
            key: 'sweetheart',
            Icon: HeartHandshake,
            title: t('descuentos.guide_sweetheart_title'),
            desc: t('descuentos.guide_sweetheart_desc'),
        },
        {
            key: 'senior',
            Icon: UserCheck,
            title: t('descuentos.guide_senior_title'),
            desc: t('descuentos.guide_senior_desc'),
        },
        {
            key: 'stack',
            Icon: Layers,
            title: t('descuentos.guide_stack_title'),
            desc: t('descuentos.guide_stack_desc'),
        },
        {
            key: 'cctv',
            Icon: Camera,
            title: t('descuentos.guide_cctv_title'),
            desc: t('descuentos.guide_cctv_desc'),
        },
    ]

    return (
        <div
            className="fixed inset-0 z-[105] flex justify-end print:hidden"
            role="dialog"
            aria-modal="true"
            aria-labelledby="core-guide-drawer-title"
        >
            {/* Backdrop */}
            <div
                className="absolute inset-0 bg-slate-900/40 dark:bg-slate-950/70 backdrop-blur-[2px]"
                onClick={onClose}
                aria-hidden="true"
            />

            {/* Slide-over Panel */}
            <aside className="relative z-10 w-full max-w-lg h-full bg-white dark:bg-slate-900 border-l border-slate-200 dark:border-slate-800 shadow-2xl flex flex-col">
                {/* Light-native header (NO dark AI hero banner) */}
                <div className="px-5 py-4 bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-700 flex items-start justify-between gap-3 shrink-0">
                    <div className="flex items-start gap-3 min-w-0">
                        <div className="p-2.5 rounded-xl bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/60 shrink-0">
                            <BookOpen className="w-5 h-5" />
                        </div>
                        <div className="min-w-0">
                            <h2
                                id="core-guide-drawer-title"
                                className="text-base sm:text-lg font-bold text-slate-900 dark:text-white leading-snug"
                            >
                                {t('descuentos.guide_title')}
                            </h2>
                            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                                {t('descuentos.guide_subtitle')}
                            </p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label={t('descuentos.guide_close')}
                        className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white hover:bg-slate-200/70 dark:hover:bg-slate-700/70 transition-colors cursor-pointer shrink-0"
                    >
                        <X className="w-5 h-5" />
                    </button>
                </div>

                {/* Body */}
                <div className="flex-1 overflow-y-auto p-5 space-y-3.5">
                    {cards.map(({ key, Icon, title, desc }) => (
                        <div
                            key={key}
                            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600 rounded-xl p-4 shadow-2xs flex items-start gap-3"
                        >
                            <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800 text-red-600 dark:text-red-400 border border-slate-200 dark:border-slate-700 shrink-0">
                                <Icon className="w-4 h-4" />
                            </div>
                            <div className="min-w-0">
                                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                                    {title}
                                </h3>
                                <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-300 mt-1 leading-relaxed">
                                    {desc}
                                </p>
                            </div>
                        </div>
                    ))}

                    <div className="rounded-xl border border-amber-200 dark:border-amber-800/60 bg-amber-50 dark:bg-amber-950/35 px-4 py-3 flex items-start gap-2.5 text-xs text-amber-900 dark:text-amber-200">
                        <Info className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                        <p className="leading-relaxed">{t('descuentos.guide_disclaimer')}</p>
                    </div>
                </div>

                {/* Footer */}
                <div className="px-5 py-3.5 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-700 flex flex-wrap items-center justify-between gap-3 shrink-0">
                    <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        {t('descuentos.guide_brand_footer')}
                    </span>
                    <button
                        type="button"
                        onClick={onClose}
                        className="px-4 py-2 rounded-xl text-xs sm:text-sm font-semibold bg-red-600 hover:bg-red-700 text-white transition-colors cursor-pointer"
                    >
                        {t('descuentos.guide_close')}
                    </button>
                </div>
            </aside>
        </div>
    )
}
