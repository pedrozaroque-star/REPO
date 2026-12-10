/**
 * @module components/gavilan-pos/OfflineModeBanner
 * @description Banner persistente de alerta amarilla estilo Toast POS para Caja Terminal,
 *              KDS Cocina/Drive-Thru y Kiosko cuando la terminal opera sin internet (OFFLINE)
 *              o cuando acaba de recuperar conexión y aún tiene registros pendientes de sincronizar.
 *
 * @businessRules
 * - Modo OFFLINE (`!isOnline`): barra amarilla de alto contraste (`bg-amber-400` / `text-amber-950`)
 *   siempre visible debajo de la cabecera principal, indicando claramente que se está operando
 *   sin internet y que se necesitará internet para sincronizar con el sistema.
 * - Modo SINCRONIZANDO (`isOnline && totalPending > 0`): barra ámbar suave (`bg-amber-100`)
 *   visible hasta que `totalPending === 0` (cola local + Store Edge Hub LAN) para evitar cierres
 *   o desconexiones prematuras mientras se vacían los registros pendientes.
 * - Modo NORMAL (`isOnline && totalPending === 0`): no renderiza nada (`null`, 0px de altura).
 * - Bilingüe 100% vía `useLanguage()` (`gavilan_pos.offline_banner.*`), sin strings hardcodeados.
 * - Diseño nativo Light Mode SM TEG; único spinner `<Loader2 />` compacto exclusivamente dentro
 *   del botón de acción (`Reintentar` / `Sincronizar ahora`).
 *
 * @dataFlow
 * - Consumido por `app/gavilan-pos/terminal/page.tsx`, `app/gavilan-pos/kds/page.tsx` y
 *   `app/gavilan-pos/kiosk/page.tsx`.
 * - Combina `localPendingCount` (outbox en `localStorage`) + `edgeHubPendingCount` (SQLite WAL).
 *
 * @notes
 * - Creado tras el incidente real de caída de Spectrum en `#1 Rialto` (`2026-12-09`) donde
 *   las cajas y KDS requieren visibilidad inmediata e inconfundible cuando están en modo offline.
 */

'use client'

import React from 'react'
import { WifiOff, RefreshCw, Loader2, Server, CloudUpload } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'

export type OfflineBannerSurface = 'terminal' | 'kds' | 'kiosk'

export interface OfflineBannerStateInput {
    isOnline: boolean
    localPendingCount: number
    edgeHubPendingCount?: number
    edgeHubConnected?: boolean
    isSyncing?: boolean
}

export interface ResolvedOfflineBannerState {
    visible: boolean
    mode: 'hidden' | 'offline' | 'syncing' | 'pending_online'
    totalPending: number
    showEdgeHubPill: boolean
}

/**
 * Pure deterministic state resolver for the Toast-style yellow Offline Mode banner.
 * Exported separately so automated runtime simulations can assert every edge case.
 */
export function resolveOfflineBannerState(input: OfflineBannerStateInput): ResolvedOfflineBannerState {
    const safeLocal = Number.isFinite(input.localPendingCount) ? Math.max(0, Math.floor(input.localPendingCount)) : 0
    const safeHub = Number.isFinite(input.edgeHubPendingCount ?? 0)
        ? Math.max(0, Math.floor(input.edgeHubPendingCount ?? 0))
        : 0
    const totalPending = safeLocal + safeHub

    if (!input.isOnline) {
        return {
            visible: true,
            mode: 'offline',
            totalPending,
            showEdgeHubPill: Boolean(input.edgeHubConnected),
        }
    }

    if (totalPending > 0) {
        return {
            visible: true,
            mode: input.isSyncing ? 'syncing' : 'pending_online',
            totalPending,
            showEdgeHubPill: Boolean(input.edgeHubConnected),
        }
    }

    return {
        visible: false,
        mode: 'hidden',
        totalPending: 0,
        showEdgeHubPill: false,
    }
}

export interface OfflineModeBannerProps {
    surface: OfflineBannerSurface
    isOnline: boolean
    localPendingCount?: number
    edgeHubPendingCount?: number
    edgeHubConnected?: boolean
    isSyncing?: boolean
    isRetrying?: boolean
    onRetryConnection?: () => void
    onSyncNow?: () => void
}

export function OfflineModeBanner({
    surface,
    isOnline,
    localPendingCount = 0,
    edgeHubPendingCount = 0,
    edgeHubConnected = false,
    isSyncing = false,
    isRetrying = false,
    onRetryConnection,
    onSyncNow,
}: OfflineModeBannerProps) {
    const { t } = useLanguage()
    const tb = (k: string, params?: Record<string, unknown>) => t(`gavilan_pos.offline_banner.${k}`, params)

    const state = resolveOfflineBannerState({
        isOnline,
        localPendingCount,
        edgeHubPendingCount,
        edgeHubConnected,
        isSyncing,
    })

    if (!state.visible) return null

    const pendingLabel = state.totalPending === 1
        ? tb('pending_sync_one')
        : tb('pending_sync_badge', { count: state.totalPending })

    const surfaceHint = surface === 'terminal'
        ? tb('offline_terminal_hint')
        : surface === 'kds'
            ? tb('offline_kds_hint')
            : tb('offline_kiosk_hint')

    if (state.mode === 'offline') {
        return (
            <div
                role="alert"
                aria-live="assertive"
                data-testid={`gavilan-offline-banner-${surface}`}
                className="shrink-0 bg-amber-400 border-b-2 border-amber-500 text-amber-950 px-3 py-2 flex flex-wrap items-center justify-between gap-2 shadow-2xs"
            >
                <div className="flex items-center gap-2 min-w-0 flex-1">
                    <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-amber-950 text-amber-300 text-[11px] font-black tracking-wide uppercase shrink-0">
                        <WifiOff size={13} className="shrink-0" />
                        <span>{tb('offline_tag')}</span>
                    </span>

                    <span className="text-[12.5px] md:text-[13px] font-extrabold text-amber-950 leading-snug">
                        {tb('offline_title')}
                    </span>

                    <span className="hidden xl:inline-flex items-center px-2 py-0.5 rounded-md bg-amber-300/80 border border-amber-600/40 text-amber-950 text-[11px] font-bold shrink-0">
                        {surfaceHint}
                    </span>

                    {state.showEdgeHubPill && (
                        <span className="hidden lg:inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-100 border border-emerald-500/60 text-emerald-950 text-[11px] font-extrabold shrink-0">
                            <Server size={11} className="text-emerald-700 shrink-0" />
                            <span>{tb('edge_hub_active')}</span>
                        </span>
                    )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                    {state.totalPending > 0 && (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-white/90 border border-amber-600/50 text-amber-950 text-[11.5px] font-black tabular-nums">
                            <CloudUpload size={12} className="text-amber-800 shrink-0" />
                            <span>{pendingLabel}</span>
                        </span>
                    )}

                    {onRetryConnection && (
                        <button
                            type="button"
                            onClick={onRetryConnection}
                            disabled={isRetrying}
                            className="h-7 px-2.5 rounded-md bg-white hover:bg-amber-50 border border-amber-700/50 text-amber-950 text-[11.5px] font-extrabold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60 transition shrink-0"
                        >
                            {isRetrying ? (
                                <Loader2 size={12} className="animate-spin shrink-0" />
                            ) : (
                                <RefreshCw size={12} className="shrink-0" />
                            )}
                            <span>{isRetrying ? tb('checking_btn') : tb('retry_btn')}</span>
                        </button>
                    )}
                </div>
            </div>
        )
    }

    // Reconnected online, but local/Edge Hub records are still syncing or waiting to sync
    return (
        <div
            role="status"
            aria-live="polite"
            data-testid={`gavilan-syncing-banner-${surface}`}
            className="shrink-0 bg-amber-100 border-b-2 border-amber-400 text-amber-950 px-3 py-1.5 flex flex-wrap items-center justify-between gap-2"
        >
            <div className="flex items-center gap-2 min-w-0 flex-1">
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500 text-amber-950 text-[10.5px] font-black tracking-wide uppercase shrink-0">
                    <CloudUpload size={11} className="shrink-0" />
                    <span>{tb('reconnected_tag')}</span>
                </span>
                <span className="text-[12.5px] font-bold text-amber-950 truncate">
                    {state.mode === 'syncing'
                        ? tb('reconnected_title', { count: state.totalPending })
                        : tb('reconnected_pending_title', { count: state.totalPending })}
                </span>
            </div>

            {onSyncNow && (
                <button
                    type="button"
                    onClick={onSyncNow}
                    disabled={isSyncing}
                    className="h-7 px-2.5 rounded-md bg-amber-500 hover:bg-amber-600 text-amber-950 text-[11.5px] font-extrabold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60 transition shrink-0"
                >
                    {isSyncing ? (
                        <Loader2 size={12} className="animate-spin shrink-0" />
                    ) : (
                        <RefreshCw size={12} className="shrink-0" />
                    )}
                    <span>{tb('sync_now_btn')}</span>
                </button>
            )}
        </div>
    )
}
