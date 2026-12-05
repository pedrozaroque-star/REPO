/**
 * @module components/gavilan-pos/Stock86QuickModal
 * @description Panel rápido 86 / Agotado para bloquear o reactivar platillos al instante en las cajas
 *              de Tacos Gavilan (`gavilan_pos_menu_items.is_86ed`).
 *
 * @businessRules
 * - **Diseño 100% Light Mode SM TEG (Cero emojis)**: Búsqueda instantánea, filtro Solo Agotados y
 *   botón 1 toque `Marcar 86` / `Reactivar`.
 * - **Sincronización Inmediata**: Persiste vía `POST /api/gavilan-pos/overview` (`TOGGLE_86`) y actualiza
 *   inmediatamente el estado `inStock` en `CashierRegister`.
 *
 * @dataFlow
 * - `terminal/page.tsx` -> `Stock86QuickModal` -> `POST /api/gavilan-pos/overview` (`TOGGLE_86`).
 */

'use client'

import React, { useMemo, useState } from 'react'
import { X, Search, Ban, CheckCircle2, AlertTriangle, Lock } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import type { RegisterCatalogItem } from '@/lib/gavilan-pos/register-layout'

interface Stock86QuickModalProps {
    open: boolean
    onClose: () => void
    items: RegisterCatalogItem[]
    stockOverrides: Record<string, boolean>
    authHeaders: (withJson?: boolean) => Record<string, string>
    onStockChanged: (guid: string, nextInStock: boolean) => void
}

export default function Stock86QuickModal({
    open,
    onClose,
    items,
    stockOverrides,
    authHeaders,
    onStockChanged,
}: Stock86QuickModalProps) {
    const { t } = useLanguage()
    const tt = (k: string, o?: Record<string, unknown>) => t(`gavilan_pos.terminal.${k}`, o)

    const [query, setQuery] = useState('')
    const [onlyOut, setOnlyOut] = useState(false)
    const [busyGuid, setBusyGuid] = useState<string | null>(null)
    const [managerPin, setManagerPin] = useState('')
    const [pinRequired, setPinRequired] = useState(false)
    const [errorText, setErrorText] = useState<string | null>(null)

    const resolvedItems = useMemo(
        () =>
            items.map(it => ({
                ...it,
                effectiveInStock: stockOverrides[it.guid] !== undefined ? stockOverrides[it.guid] : it.inStock,
            })),
        [items, stockOverrides]
    )

    const outCount = useMemo(
        () => resolvedItems.filter(it => !it.effectiveInStock).length,
        [resolvedItems]
    )

    const filtered = useMemo(() => {
        const q = query
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .trim()
            .toLowerCase()
        return resolvedItems
            .filter(it => {
                if (onlyOut && it.effectiveInStock) return false
                if (!q) return true
                const hay = `${it.name} ${it.family}`
                    .normalize('NFD')
                    .replace(/[\u0300-\u036f]/g, '')
                    .toLowerCase()
                return hay.includes(q)
            })
            .slice(0, 80)
    }, [resolvedItems, query, onlyOut])

    if (!open) return null

    const handleToggle = async (item: RegisterCatalogItem & { effectiveInStock: boolean }) => {
        if (busyGuid) return
        const nextInStock = !item.effectiveInStock
        setBusyGuid(item.guid)
        setErrorText(null)
        onStockChanged(item.guid, nextInStock)

        try {
            const res = await fetch('/api/gavilan-pos/overview', {
                method: 'POST',
                credentials: 'include',
                headers: authHeaders(true),
                signal: AbortSignal.timeout(15_000),
                body: JSON.stringify({
                    action: 'TOGGLE_86',
                    guid: item.guid,
                    inStock: nextInStock,
                    name: item.name,
                    category: item.family,
                    price: item.price,
                    prepStation: item.prepStation,
                    ...(managerPin.trim().length >= 4 ? { managerPin: managerPin.trim() } : {}),
                }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok || !data?.ok) {
                onStockChanged(item.guid, item.effectiveInStock)
                if (res.status === 403) setPinRequired(true)
                setErrorText(data?.error || 'No se pudo actualizar el estado 86.')
            }
        } catch {
            onStockChanged(item.guid, item.effectiveInStock)
            setErrorText('Error de red actualizando estado 86.')
        } finally {
            setBusyGuid(null)
        }
    }

    return (
        <div
            className="fixed inset-0 z-[85] bg-slate-900/45 flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
        >
            <div className="w-full max-w-2xl max-h-[86vh] bg-white rounded-2xl border border-slate-200 shadow-2xl flex flex-col overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                        <div className="h-10 w-10 rounded-xl bg-red-50 border border-red-200 text-red-600 flex items-center justify-center shrink-0">
                            <Ban size={20} />
                        </div>
                        <div className="min-w-0">
                            <h2 className="text-base font-bold text-slate-900 truncate">{tt('stock86_title')}</h2>
                            <p className="text-xs text-slate-500 truncate">{tt('stock86_subtitle')}</p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="h-9 w-9 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 flex items-center justify-center cursor-pointer"
                    >
                        <X size={16} />
                    </button>
                </div>

                {/* Search + Filter */}
                <div className="px-5 py-3 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center gap-2">
                    <div className="relative flex-1 min-w-[200px]">
                        <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                        <input
                            type="text"
                            value={query}
                            onChange={e => setQuery(e.target.value)}
                            placeholder={tt('stock86_search')}
                            className="w-full h-10 pl-9 pr-3 rounded-xl border border-slate-300 bg-white text-slate-900 text-xs font-medium outline-none focus:border-red-500"
                        />
                    </div>
                    <button
                        type="button"
                        onClick={() => setOnlyOut(false)}
                        className={`h-10 px-3 rounded-xl border text-xs font-semibold cursor-pointer ${
                            !onlyOut
                                ? 'bg-red-600 border-red-600 text-white'
                                : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                        }`}
                    >
                        {tt('stock86_all_items', { count: resolvedItems.length })}
                    </button>
                    <button
                        type="button"
                        onClick={() => setOnlyOut(true)}
                        className={`h-10 px-3 rounded-xl border text-xs font-semibold cursor-pointer ${
                            onlyOut
                                ? 'bg-red-600 border-red-600 text-white'
                                : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                        }`}
                    >
                        {tt('stock86_only_out', { count: outCount })}
                    </button>
                </div>

                {pinRequired && (
                    <div className="px-5 py-2.5 bg-amber-50 border-b border-amber-200 flex items-center gap-3 text-xs">
                        <Lock size={14} className="text-red-600 shrink-0" />
                        <span className="font-semibold text-amber-950 shrink-0">{tt('shift_pin_label')}:</span>
                        <input
                            type="password"
                            inputMode="numeric"
                            value={managerPin}
                            onChange={e => setManagerPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                            placeholder={tt('shift_pin_placeholder')}
                            className="h-9 px-3 rounded-lg border border-amber-300 bg-white text-slate-900 font-mono tracking-widest flex-1 max-w-[200px]"
                        />
                    </div>
                )}

                {errorText && (
                    <div className="px-5 py-2 bg-red-50 border-b border-red-200 text-red-900 text-xs font-semibold flex items-center gap-2">
                        <AlertTriangle size={14} />
                        <span>{errorText}</span>
                    </div>
                )}

                <div className="flex-1 overflow-y-auto p-4 space-y-1.5">
                    {filtered.map(item => {
                        const isOut = !item.effectiveInStock
                        const isBusy = busyGuid === item.guid
                        return (
                            <div
                                key={item.guid}
                                className={`px-3.5 py-2.5 rounded-xl border flex items-center justify-between gap-3 ${
                                    isOut ? 'bg-red-50/70 border-red-200' : 'bg-white border-slate-200'
                                }`}
                            >
                                <div className="min-w-0">
                                    <div className="flex items-center gap-2">
                                        <span className={`text-xs font-bold truncate ${isOut ? 'line-through text-red-900' : 'text-slate-900'}`}>
                                            {item.name}
                                        </span>
                                        <span
                                            className={`px-2 py-0.5 rounded text-[10px] font-bold shrink-0 ${
                                                isOut
                                                    ? 'bg-red-600 text-white'
                                                    : 'bg-emerald-50 border border-emerald-200 text-emerald-800'
                                            }`}
                                        >
                                            {isOut ? tt('stock86_out') : tt('stock86_available')}
                                        </span>
                                    </div>
                                    <p className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                                        {item.family} · ${item.price.toFixed(2)} · {item.prepStation}
                                    </p>
                                </div>

                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void handleToggle(item)}
                                    className={`h-9 px-3 rounded-xl border text-xs font-bold shrink-0 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 ${
                                        isOut
                                            ? 'bg-emerald-600 hover:bg-emerald-700 border-emerald-600 text-white'
                                            : 'bg-white hover:bg-red-50 border-red-300 text-red-700'
                                    }`}
                                >
                                    {isOut ? <CheckCircle2 size={13} /> : <Ban size={13} />}
                                    <span>{isBusy ? '...' : isOut ? tt('stock86_restore') : tt('stock86_mark_out')}</span>
                                </button>
                            </div>
                        )
                    })}
                </div>
            </div>
        </div>
    )
}
