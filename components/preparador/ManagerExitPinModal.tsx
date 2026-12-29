/**
 * @module components/preparador/ManagerExitPinModal
 * @description Modal táctil (diseño nativo SM TEG claro/oscuro) de teclado numérico para:
 *   1) `mode="unlock"`: Solicitar el PIN de un Manager, Asistente, Shift Leader, Supervisor o Admin
 *      antes de salir de Pantalla Completa / Modo Tableta en `/inventory/preparador`.
 *   2) `mode="setup"`: Permitir que un gerente/supervisor/admin autenticado configure o cambie su
 *      PIN personal dedicado (`scrypt` hash en `gavilan_pos_manager_pins`) desde `⚙ Gerente`.
 *
 * @businessRules
 * - Soporta PINs de 4 a 8 dígitos (PIN de 4 dígitos de RONOS de managers/supervisores + PIN dedicado 4–8 dígitos).
 * - Rechaza PINs de personal no gerencial (cocineros/cajeros) con mensaje claro y limpia los dígitos al fallar.
 * - Protegido con `data-fullscreen-pin-modal="true"`, `data-no-proximity="true"` y `data-no-touch-booster="true"`
 *   para evitar dobles toques con guantes o interferencia con la autorreparación de Fullscreen.
 * - Reutiliza `ensureFreshTabletAuth` y `getTabletNoCacheHeaders` para tabletas 24/7 con auto-refresco ante 401.
 * - 100% bilingüe ES/EN vía `useLanguage()`.
 *
 * @dataFlow
 * - `ManagerExitPinModal` -> `POST /api/preparador/verify-manager-pin` (`VERIFY_EXIT` / `SET_PIN`)
 *   -> `onUnlocked` -> `unlockAndExitFullscreen()` en `app/inventory/preparador/page.tsx`.
 */

'use client'

import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  Delete,
  KeyRound,
  Loader2,
  Lock,
  ShieldCheck,
  Unlock,
  X,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { ensureFreshTabletAuth, getTabletNoCacheHeaders } from '@/lib/tablet-cache-cleaner'

export interface ManagerPinUnlockInfo {
  approverName: string
  approverRole: string
  source?: string
}

export interface ManagerExitPinModalProps {
  open: boolean
  mode: 'unlock' | 'setup'
  isDark: boolean
  storeId: number | null
  storeName?: string
  allowShiftLeader?: boolean
  onClose: () => void
  onUnlocked?: (info: ManagerPinUnlockInfo) => void
  onPinSaved?: (approverName: string) => void
}

const MIN_PIN_LEN = 4
const MAX_PIN_LEN = 8
const KEYPAD_ROWS: Array<Array<string>> = [
  ['1', '2', '3'],
  ['4', '5', '6'],
  ['7', '8', '9'],
  ['CLEAR', '0', 'BACKSPACE'],
]

export default function ManagerExitPinModal({
  open,
  mode,
  isDark,
  storeId,
  storeName,
  allowShiftLeader = true,
  onClose,
  onUnlocked,
  onPinSaved,
}: ManagerExitPinModalProps) {
  const { t } = useLanguage()

  const [pin, setPin] = useState('')
  const [setupFirstPin, setSetupFirstPin] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [successInfo, setSuccessInfo] = useState<{ title: string; subtitle?: string } | null>(null)

  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const submittingRef = useRef(false)

  // Resetear estado cada vez que el modal se abre o cambia de modo
  useEffect(() => {
    if (!open) {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current)
        closeTimerRef.current = null
      }
      return
    }
    setPin('')
    setSetupFirstPin(null)
    setSubmitting(false)
    submittingRef.current = false
    setErrorMsg(null)
    setSuccessInfo(null)
  }, [open, mode])

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
    }
  }, [])

  const fetchWithTabletAuth = useCallback(async (bodyPayload: Record<string, unknown>) => {
    const run = () =>
      fetch('/api/preparador/verify-manager-pin', {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        signal: AbortSignal.timeout(12_000),
        headers: {
          'Content-Type': 'application/json',
          ...getTabletNoCacheHeaders(),
        },
        body: JSON.stringify(bodyPayload),
      })

    let res = await run()
    if (res.status === 401) {
      // Solo refrescar sesión JWT si el 401 proviene de sesión expirada (no de PIN incorrecto)
      const cloneText = await res
        .clone()
        .text()
        .catch(() => '')
      const isPinRejection =
        cloneText.includes('INVALID_PIN') || cloneText.includes('PIN incorrecto')
      if (!isPinRejection) {
        const refreshed = await ensureFreshTabletAuth(true).catch(() => null)
        if (refreshed) res = await run()
      }
    }
    return res
  }, [])

  const handleSubmit = useCallback(async () => {
    if (submittingRef.current || successInfo) return
    if (pin.length < MIN_PIN_LEN || pin.length > MAX_PIN_LEN) {
      setErrorMsg(t('prep.pinLock.errorLength'))
      return
    }

    // Flujo de configuración en 2 pasos (nuevo PIN -> confirmar nuevo PIN)
    if (mode === 'setup') {
      if (setupFirstPin === null) {
        setSetupFirstPin(pin)
        setPin('')
        setErrorMsg(null)
        return
      }
      if (pin !== setupFirstPin) {
        setSetupFirstPin(null)
        setPin('')
        setErrorMsg(t('prep.pinLock.errorMismatch'))
        return
      }
    }

    submittingRef.current = true
    setSubmitting(true)
    setErrorMsg(null)

    try {
      const payload =
        mode === 'setup'
          ? { action: 'SET_PIN', pin }
          : {
              action: 'VERIFY_EXIT',
              pin,
              storeId: storeId || undefined,
              ...(allowShiftLeader === false ? { allowShiftLeader: false } : {}),
            }

      const res = await fetchWithTabletAuth(payload)
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        code?: string
        error?: string
        approverName?: string
        approverRole?: string
        source?: string
      }

      if (!res.ok || !data?.ok) {
        if (mode === 'setup') {
          setSetupFirstPin(null)
        }
        setPin('')
        if (res.status === 429 || data?.code === 'RATE_LIMITED') {
          setErrorMsg(t('prep.pinLock.errorRateLimited'))
        } else if (data?.code === 'NOT_MANAGER') {
          setErrorMsg(data.error || t('prep.pinLock.errorNotManager'))
        } else {
          setErrorMsg(data?.error || t('prep.pinLock.errorInvalid'))
        }
        return
      }

      const approverName = data.approverName || 'Manager'
      const approverRole = data.approverRole || 'Manager'

      if (mode === 'setup') {
        setSuccessInfo({
          title: t('prep.pinLock.setupSavedTitle'),
          subtitle: approverName,
        })
        closeTimerRef.current = setTimeout(() => {
          onPinSaved?.(approverName)
          onClose()
        }, 700)
      } else {
        setSuccessInfo({
          title: t('prep.pinLock.unlockedTitle'),
          subtitle: `${approverName} · ${approverRole}`,
        })
        closeTimerRef.current = setTimeout(() => {
          onUnlocked?.({ approverName, approverRole, source: data.source })
          onClose()
        }, 420)
      }
    } catch {
      setPin('')
      if (mode === 'setup') setSetupFirstPin(null)
      setErrorMsg(t('prep.pinLock.errorNetwork'))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }, [
    allowShiftLeader,
    fetchWithTabletAuth,
    mode,
    onClose,
    onPinSaved,
    onUnlocked,
    pin,
    setupFirstPin,
    storeId,
    successInfo,
    t,
  ])

  const appendDigit = useCallback(
    (digit: string) => {
      if (submitting || successInfo) return
      setErrorMsg(null)
      setPin((prev) => (prev.length >= MAX_PIN_LEN ? prev : `${prev}${digit}`))
    },
    [submitting, successInfo]
  )

  const handleBackspace = useCallback(() => {
    if (submitting || successInfo) return
    setErrorMsg(null)
    setPin((prev) => prev.slice(0, -1))
  }, [submitting, successInfo])

  const handleClear = useCallback(() => {
    if (submitting || successInfo) return
    setErrorMsg(null)
    setPin('')
  }, [submitting, successInfo])

  // Soporte completo de teclado físico (0-9, Backspace, Enter, Escape)
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        if (!submitting) onClose()
        return
      }
      if (submitting || successInfo) return
      if (/^\d$/.test(e.key)) {
        e.preventDefault()
        appendDigit(e.key)
      } else if (e.key === 'Backspace') {
        e.preventDefault()
        handleBackspace()
      } else if (e.key === 'Enter' && pin.length >= MIN_PIN_LEN) {
        e.preventDefault()
        void handleSubmit()
      }
    }
    window.addEventListener('keydown', onKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true })
  }, [open, submitting, successInfo, pin.length, appendDigit, handleBackspace, handleSubmit, onClose])

  if (!open) return null

  const cardSurface = isDark
    ? 'bg-[#181A1F] border border-[#2C3038] text-[#F5F2EB]'
    : 'bg-white border border-[#D8D0C2] text-[#171614]'

  const subtleSurface = isDark
    ? 'bg-[#111214] border border-[#2C3038]'
    : 'bg-[#F8F5EF] border border-[#E2DACB]'

  const keyBtnClass = isDark
    ? 'bg-[#23272F] hover:bg-[#2E3440] active:bg-[#384050] text-[#F5F2EB] border border-[#343944] border-b-[3px] border-b-[#090A0C]'
    : 'bg-white hover:bg-[#F8F5EF] active:bg-[#EFEAE0] text-[#171614] border border-[#D8D0C2] border-b-[3px] border-b-[#BFB5A3]'

  const mutedText = isDark ? 'text-[#9CA3AF]' : 'text-[#5C574F]'

  const isConfirmStep = mode === 'setup' && setupFirstPin !== null
  const headerTitle =
    mode === 'setup'
      ? isConfirmStep
        ? t('prep.pinLock.setupConfirmTitle')
        : t('prep.pinLock.setupTitle')
      : t('prep.pinLock.unlockTitle')

  const headerSubtitle =
    mode === 'setup'
      ? isConfirmStep
        ? t('prep.pinLock.setupConfirmSubtitle')
        : t('prep.pinLock.setupSubtitle')
      : t('prep.pinLock.unlockSubtitle')

  const submitLabel =
    mode === 'setup'
      ? isConfirmStep
        ? t('prep.pinLock.savePinBtn')
        : t('prep.pinLock.continueBtn')
      : t('prep.pinLock.unlockBtn')

  return (
    <div
      data-fullscreen-pin-modal="true"
      data-no-proximity="true"
      data-no-touch-booster="true"
      role="dialog"
      aria-modal="true"
      aria-label={headerTitle}
      className="fixed inset-0 z-[100050] bg-black/60 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-4 select-none"
      onClick={() => {
        if (!submitting && !successInfo) onClose()
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div
        data-fullscreen-pin-modal="true"
        data-no-proximity="true"
        data-no-touch-booster="true"
        onClick={(e) => e.stopPropagation()}
        className={`w-full max-w-[400px] rounded-2xl shadow-2xl overflow-hidden ${cardSurface}`}
      >
        {/* Cabecera limpia estilo SM TEG */}
        <div
          className={`px-5 py-4 border-b flex items-start justify-between gap-3 ${
            isDark ? 'border-[#2C3038]' : 'border-[#E5DED0]'
          }`}
        >
          <div className="flex items-start gap-3 min-w-0">
            <div
              className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border ${
                isDark
                  ? 'bg-[#2C1612] border-[#6E281C] text-[#FCA5A5]'
                  : 'bg-red-50 border-red-200 text-[#C8371A]'
              }`}
            >
              {mode === 'setup' ? <KeyRound className="w-5 h-5" /> : <Lock className="w-5 h-5" />}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base font-black tracking-tight leading-tight">
                  {headerTitle}
                </h2>
                {storeName && mode === 'unlock' && (
                  <span
                    className={`px-2 py-0.5 rounded-md text-[11px] font-extrabold ${
                      isDark
                        ? 'bg-[#23272F] text-[#D1D5DB] border border-[#343944]'
                        : 'bg-[#F3EFE7] text-[#3F3B35] border border-[#D8D0C2]'
                    }`}
                  >
                    {storeName}
                  </span>
                )}
              </div>
              <p className={`text-xs mt-1 leading-snug ${mutedText}`}>{headerSubtitle}</p>
            </div>
          </div>

          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label={t('prep.cerrar')}
            className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 cursor-pointer active:scale-95 touch-manipulation disabled:opacity-50 ${
              isDark
                ? 'bg-[#23272F] hover:bg-[#2E3440] text-[#D1D5DB] border border-[#343944]'
                : 'bg-[#F8F5EF] hover:bg-[#EFEAE0] text-[#3F3B35] border border-[#D8D0C2]'
            }`}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Cuerpo */}
        <div className="p-5 space-y-4">
          {successInfo ? (
            <div
              className={`rounded-xl p-6 text-center space-y-2 border ${
                isDark
                  ? 'bg-[#0F291A] border-[#1E5233] text-[#86EFAC]'
                  : 'bg-[#ECFDF5] border-[#A7F3D0] text-[#065F46]'
              }`}
            >
              <CheckCircle2 className="w-11 h-11 mx-auto" />
              <div className="text-lg font-black">{successInfo.title}</div>
              {successInfo.subtitle && (
                <div className="text-sm font-bold opacity-90">{successInfo.subtitle}</div>
              )}
            </div>
          ) : (
            <>
              {/* Indicador de dígitos ingresados (enmascarado, 4–8 dígitos) */}
              <div className={`rounded-xl px-4 py-3.5 text-center ${subtleSurface}`}>
                <div className="flex items-center justify-center gap-2.5 min-h-[28px]">
                  {Array.from({ length: Math.max(4, Math.min(MAX_PIN_LEN, pin.length || 4)) }).map(
                    (_, idx) => {
                      const filled = idx < pin.length
                      return (
                        <span
                          key={idx}
                          className={`w-4 h-4 rounded-full transition-transform ${
                            filled
                              ? 'bg-[#C8371A] scale-110'
                              : isDark
                                ? 'bg-[#2C3038] border border-[#454B57]'
                                : 'bg-[#E5DED0] border border-[#C8BFB0]'
                          }`}
                        />
                      )
                    }
                  )}
                </div>
                <div className={`text-[11px] font-bold mt-2 ${mutedText}`}>
                  {mode === 'unlock'
                    ? t('prep.pinLock.pinHint')
                    : t('prep.pinLock.setupDigitsHint')}
                </div>
              </div>

              {/* Mensaje de error claro */}
              {errorMsg && (
                <div
                  role="alert"
                  className={`rounded-xl px-3.5 py-2.5 text-xs font-bold flex items-start gap-2 border ${
                    isDark
                      ? 'bg-[#2E1311] border-[#7F1D1D] text-[#FCA5A5]'
                      : 'bg-red-50 border-red-200 text-red-800'
                  }`}
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span className="leading-snug">{errorMsg}</span>
                </div>
              )}

              {/* Teclado numérico táctil optimizado para guantes de cocina */}
              <div className="grid grid-cols-3 gap-2.5">
                {KEYPAD_ROWS.flat().map((key) => {
                  if (key === 'CLEAR') {
                    return (
                      <button
                        key={key}
                        type="button"
                        disabled={submitting || pin.length === 0}
                        onClick={handleClear}
                        className={`h-14 rounded-xl text-xs font-black uppercase tracking-wide flex items-center justify-center cursor-pointer active:scale-95 touch-manipulation disabled:opacity-45 ${keyBtnClass}`}
                      >
                        {t('prep.pinLock.clearBtn')}
                      </button>
                    )
                  }
                  if (key === 'BACKSPACE') {
                    return (
                      <button
                        key={key}
                        type="button"
                        disabled={submitting || pin.length === 0}
                        onClick={handleBackspace}
                        aria-label={t('prep.pinLock.deleteBtn')}
                        className={`h-14 rounded-xl flex items-center justify-center cursor-pointer active:scale-95 touch-manipulation disabled:opacity-45 ${keyBtnClass}`}
                      >
                        <Delete className="w-5 h-5" />
                      </button>
                    )
                  }
                  return (
                    <button
                      key={key}
                      type="button"
                      disabled={submitting || pin.length >= MAX_PIN_LEN}
                      onClick={() => appendDigit(key)}
                      className={`h-14 rounded-xl text-2xl font-black tabular-nums flex items-center justify-center cursor-pointer active:scale-95 touch-manipulation disabled:opacity-50 ${keyBtnClass}`}
                    >
                      {key}
                    </button>
                  )
                })}
              </div>

              {/* Botones Cancelar y Desbloquear / Guardar */}
              <div className="grid grid-cols-2 gap-2.5 pt-1">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={onClose}
                  className={`h-12 rounded-xl text-sm font-black cursor-pointer active:scale-[0.98] touch-manipulation disabled:opacity-50 ${
                    isDark
                      ? 'bg-[#23272F] hover:bg-[#2E3440] text-[#E5E7EB] border border-[#343944]'
                      : 'bg-white hover:bg-[#F3EFE7] text-[#3F3B35] border border-[#D8D0C2]'
                  }`}
                >
                  {t('prep.cancelar')}
                </button>

                <button
                  type="button"
                  disabled={submitting || pin.length < MIN_PIN_LEN}
                  onClick={() => void handleSubmit()}
                  className="h-12 rounded-xl text-sm font-black uppercase tracking-wide bg-[#C8371A] hover:bg-[#A82D15] text-white border border-[#9A2711] border-b-[3px] border-b-[#7F1D1D] flex items-center justify-center gap-2 cursor-pointer active:scale-[0.98] touch-manipulation disabled:opacity-45"
                >
                  {submitting ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : mode === 'setup' ? (
                    <ShieldCheck className="w-4 h-4" />
                  ) : (
                    <Unlock className="w-4 h-4" />
                  )}
                  <span>{submitting ? t('prep.pinLock.verifying') : submitLabel}</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
