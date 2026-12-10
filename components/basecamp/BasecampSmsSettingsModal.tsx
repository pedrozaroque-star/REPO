/**
 * @module components/basecamp/BasecampSmsSettingsModal
 * @description Modal nativo SM TEG para administrar las Alertas SMS de Basecamp (Twilio Toll-Free `(888) 775-3129`),
 *              el consentimiento individual (Opt-In / Opt-Out) de cada empleado, el directorio de teléfonos del equipo,
 *              la consulta en vivo del estatus de verificación Toll-Free en Twilio y el historial de SMS enviados.
 *
 * @businessRules
 * - Diseño nativo claro SM TEG (`.agents/rules/ui-design-native-teg.md`): cero encabezados oscuros "tipo IA",
 *   controles blancos 100% legibles y soporte real de Dark Mode solo vía `dark:*`.
 * - Loader oficial obligatorio `<SurpriseLoader size="sm" />` al cargar datos (`Loader2` compacto solo dentro de botones).
 * - 100% bilingüe (ES/EN) mediante `useLanguage()` (`t('bc_sms.*')`).
 * - Todo usuario autenticado puede gestionar su propio consentimiento SMS; solo `admin` ve las reglas globales,
 *   directorio del equipo, SMS de prueba e historial de envíos.
 *
 * @dataFlow
 * - `app/basecamp/page.tsx` -> `<BasecampSmsSettingsModal />` -> `GET/PATCH/POST /api/basecamp/sms-settings`.
 */

'use client'

import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import {
  X,
  Smartphone,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Clock,
  BellRing,
  Send,
  Search,
  Save,
  Loader2,
  ExternalLink,
  ShieldCheck,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'
import {
  disableBrowserWebPush,
  enableBrowserWebPush,
  getBrowserPushState,
  sendTestBrowserWebPush,
  type BrowserPushCapabilities,
} from '@/lib/push-client'

interface BasecampSmsSettingsModalProps {
  isOpen: boolean
  onClose: () => void
}

interface TeamMemberRow {
  id: number
  full_name: string
  email: string
  role: string
  phone: string
  phone_valid: boolean
  sms_enabled: boolean
  sms_opted_out: boolean
}

interface SmsLogRow {
  id: number
  event_type: string
  actor_name: string | null
  recipient_name: string | null
  recipient_phone: string
  body_preview: string | null
  status: string
  error_code: string | null
  error_message: string | null
  created_at: string
}

function formatDisplayPhone(raw: string | null | undefined): string {
  const d = String(raw || '').replace(/\D/g, '')
  const ten = d.length === 11 && d.startsWith('1') ? d.slice(1) : d
  if (ten.length !== 10) return String(raw || '')
  return `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}`
}

export default function BasecampSmsSettingsModal({
  isOpen,
  onClose,
}: BasecampSmsSettingsModalProps) {
  const { t } = useLanguage()
  const [mounted, setMounted] = useState(false)
  const [loading, setLoading] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [toastMsg, setToastMsg] = useState<string | null>(null)

  const [isAdmin, setIsAdmin] = useState(false)
  const [config, setConfig] = useState<any>(null)
  const [myPhone, setMyPhone] = useState('')
  const [myEnabled, setMyEnabled] = useState(true)
  const [myOptedOut, setMyOptedOut] = useState(false)
  const [savingSelf, setSavingSelf] = useState(false)

  // Admin state
  const [savingGlobal, setSavingGlobal] = useState(false)
  const [syncingTwilio, setSyncingTwilio] = useState(false)
  const [team, setTeam] = useState<TeamMemberRow[]>([])
  const [phoneDrafts, setPhoneDrafts] = useState<Record<number, string>>({})
  const [savingMemberId, setSavingMemberId] = useState<number | null>(null)
  const [teamSearch, setTeamSearch] = useState('')
  const [onlyMissingPhone, setOnlyMissingPhone] = useState(false)
  const [logs, setLogs] = useState<SmsLogRow[]>([])
  const [testPhone, setTestPhone] = useState('')
  const [sendingTest, setSendingTest] = useState(false)

  // Web Push (Mobile & PC) state
  const [pushState, setPushState] = useState<BrowserPushCapabilities | null>(null)
  const [myPushDevices, setMyPushDevices] = useState<Array<{ id: number; device_label: string | null }>>([])
  const [pushDevicesByUserId, setPushDevicesByUserId] = useState<Record<number, number>>({})
  const [pushWorking, setPushWorking] = useState(false)
  const [pushTesting, setPushTesting] = useState(false)

  useEffect(() => {
    setMounted(true)
  }, [])

  const fetchSettings = useCallback(async (syncTwilio = false) => {
    if (syncTwilio) setSyncingTwilio(true)
    else setLoading(true)
    setErrorMsg(null)
    try {
      const [res, pushRes, brPush] = await Promise.all([
        fetch(`/api/basecamp/sms-settings${syncTwilio ? '?syncTwilio=1' : ''}`, { cache: 'no-store' }),
        fetch('/api/push/subscribe', { cache: 'no-store' }).catch(() => null),
        getBrowserPushState().catch(() => null),
      ])
      const data = await res.json()
      if (!res.ok) throw new Error(data?.error || 'Error cargando configuración SMS')
      setIsAdmin(Boolean(data.isAdmin))
      setConfig(data.config || null)
      if (brPush) setPushState(brPush)
      if (pushRes && pushRes.ok) {
        const pJson = await pushRes.json().catch(() => null)
        if (Array.isArray(pJson?.subscriptions)) setMyPushDevices(pJson.subscriptions)
        if (pJson?.devicesByUserId && typeof pJson.devicesByUserId === 'object') {
          setPushDevicesByUserId(pJson.devicesByUserId)
        }
      }
      if (data.myPreference) {
        setMyPhone(data.myPreference.phone || '')
        setMyEnabled(Boolean(data.myPreference.sms_enabled))
        setMyOptedOut(Boolean(data.myPreference.sms_opted_out))
        if (!testPhone && data.myPreference.phone) {
          setTestPhone(data.myPreference.phone)
        }
      }
      if (Array.isArray(data.team)) {
        setTeam(data.team)
        const drafts: Record<number, string> = {}
        for (const m of data.team as TeamMemberRow[]) {
          drafts[m.id] = m.phone || ''
        }
        setPhoneDrafts(drafts)
      }
      if (Array.isArray(data.logs)) {
        setLogs(data.logs)
      }
      if (syncTwilio && data.syncInfo) {
        setToastMsg(
          `Twilio: ${data.syncInfo.status}${data.syncInfo.autoEnabledSms ? ' (SMS activado automáticamente)' : ''}`
        )
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Error al cargar ajustes SMS')
    } finally {
      setLoading(false)
      setSyncingTwilio(false)
    }
  }, [testPhone])

  useEffect(() => {
    if (isOpen) {
      setToastMsg(null)
      void fetchSettings(false)
    }
  }, [isOpen, fetchSettings])

  const filteredTeam = useMemo(() => {
    const q = teamSearch.trim().toLowerCase()
    return team.filter((m) => {
      if (onlyMissingPhone && m.phone_valid) return false
      if (!q) return true
      return (
        m.full_name.toLowerCase().includes(q) ||
        m.email.toLowerCase().includes(q) ||
        m.role.toLowerCase().includes(q)
      )
    })
  }, [team, teamSearch, onlyMissingPhone])

  const missingCount = useMemo(
    () => team.filter((m) => !m.phone_valid).length,
    [team]
  )

  const handleSaveSelf = async () => {
    setSavingSelf(true)
    setErrorMsg(null)
    setToastMsg(null)
    try {
      const res = await fetch('/api/basecamp/sms-settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'self',
          phone: myPhone,
          sms_enabled: myEnabled,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data?.error || 'Error guardando preferencia')
      setMyOptedOut(!myEnabled)
      setToastMsg(t('bc_sms.saved_ok'))
    } catch (err: any) {
      setErrorMsg(err?.message || 'Error')
    } finally {
      setSavingSelf(false)
    }
  }

  const handleSaveGlobal = async () => {
    if (!config) return
    setSavingGlobal(true)
    setErrorMsg(null)
    setToastMsg(null)
    try {
      const res = await fetch('/api/basecamp/sms-settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'config',
          sms_enabled: Boolean(config.sms_enabled),
          sms_cooldown_minutes: Number(config.sms_cooldown_minutes ?? 3),
          sms_notify_on_todo_comment: Boolean(config.sms_notify_on_todo_comment),
          sms_notify_on_todo_assigned: Boolean(config.sms_notify_on_todo_assigned),
          sms_notify_on_message_published: Boolean(config.sms_notify_on_message_published),
          sms_notify_on_message_comment: Boolean(config.sms_notify_on_message_comment),
          sms_notify_on_mentions: Boolean(config.sms_notify_on_mentions),
          sms_notify_on_completed: Boolean(config.sms_notify_on_completed),
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data?.error || 'Error guardando reglas')
      if (data.config) setConfig(data.config)
      setToastMsg(t('bc_sms.saved_ok'))
    } catch (err: any) {
      setErrorMsg(err?.message || 'Error')
    } finally {
      setSavingGlobal(false)
    }
  }

  const handleSaveMember = async (member: TeamMemberRow, nextEnabled?: boolean) => {
    setSavingMemberId(member.id)
    setErrorMsg(null)
    setToastMsg(null)
    try {
      const res = await fetch('/api/basecamp/sms-settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'member',
          user_id: member.id,
          phone: phoneDrafts[member.id] ?? member.phone,
          sms_enabled: typeof nextEnabled === 'boolean' ? nextEnabled : member.sms_enabled,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data?.error || 'Error guardando empleado')
      setToastMsg(`${member.full_name}: ${t('bc_sms.saved_ok')}`)
      await fetchSettings(false)
    } catch (err: any) {
      setErrorMsg(err?.message || 'Error')
    } finally {
      setSavingMemberId(null)
    }
  }

  const handleEnablePush = async () => {
    setPushWorking(true)
    setErrorMsg(null)
    setToastMsg(null)
    const res = await enableBrowserWebPush()
    if (res.ok) {
      setToastMsg(t('bc_push.enabled_ok'))
      await fetchSettings(false)
    } else {
      setErrorMsg(res.error || 'Error activando Push')
    }
    setPushWorking(false)
  }

  const handleDisablePush = async () => {
    setPushWorking(true)
    setErrorMsg(null)
    setToastMsg(null)
    const res = await disableBrowserWebPush()
    if (res.ok) {
      setToastMsg(t('bc_push.disabled_ok'))
      await fetchSettings(false)
    } else {
      setErrorMsg(res.error || 'Error desactivando Push')
    }
    setPushWorking(false)
  }

  const handleTestPush = async () => {
    setPushTesting(true)
    setErrorMsg(null)
    setToastMsg(null)
    const res = await sendTestBrowserWebPush()
    if (res.ok) {
      setToastMsg(t('bc_push.test_sent_ok'))
    } else {
      setErrorMsg(res.error || 'Error enviando Push de prueba')
    }
    setPushTesting(false)
  }

  const handleSendTest = async () => {
    setSendingTest(true)
    setErrorMsg(null)
    setToastMsg(null)
    try {
      const res = await fetch('/api/basecamp/sms-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'test_sms', to_phone: testPhone }),
      })
      const data = await res.json()
      if (!res.ok) {
        throw new Error(data?.result?.errorMessage || data?.error || 'No se pudo enviar SMS')
      }
      setToastMsg(`SMS enviado (${data?.result?.sid || 'OK'} — ${data?.result?.status || 'queued'})`)
      await fetchSettings(false)
    } catch (err: any) {
      setErrorMsg(err?.message || 'Error al enviar prueba')
    } finally {
      setSendingTest(false)
    }
  }

  if (!isOpen || !mounted) return null

  const tfStatus = String(config?.sms_tollfree_status || 'NOT_SUBMITTED').toUpperCase()
  const statusBadge =
    tfStatus === 'TWILIO_APPROVED'
      ? {
          cls: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800',
          icon: <CheckCircle2 size={13} />,
          label: t('bc_sms.status_approved'),
        }
      : tfStatus === 'IN_REVIEW' || tfStatus === 'PENDING_REVIEW'
        ? {
            cls: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800',
            icon: <Clock size={13} />,
            label:
              tfStatus === 'IN_REVIEW' ? t('bc_sms.status_in_review') : t('bc_sms.status_pending'),
          }
        : tfStatus === 'TWILIO_REJECTED'
          ? {
              cls: 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-800',
              icon: <AlertTriangle size={13} />,
              label: t('bc_sms.status_rejected'),
            }
          : {
              cls: 'bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
              icon: <Clock size={13} />,
              label: t('bc_sms.status_not_submitted'),
            }

  return createPortal(
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center bg-slate-900/50 backdrop-blur-[2px] p-3 sm:p-5"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl max-h-[90dvh] flex flex-col bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Clean SM TEG Native Light Header */}
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="bg-red-50 dark:bg-red-950/40 text-red-600 border border-red-200 dark:border-red-900/50 rounded-xl p-2.5 shrink-0">
              <Smartphone size={20} />
            </div>
            <div className="min-w-0">
              <h2 className="text-lg font-bold text-slate-900 dark:text-white leading-tight">
                {t('bc_sms.modal_title')}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                {t('bc_sms.modal_subtitle')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('bc_sms.close')}
            className="p-2 rounded-xl text-slate-500 hover:text-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 dark:hover:text-white transition-colors cursor-pointer"
          >
            <X size={18} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5 bg-slate-50/60 dark:bg-slate-950/40">
          {loading ? (
            <SurpriseLoader size="sm" message={t('bc_sms.loading')} />
          ) : (
            <>
              {errorMsg && (
                <div className="rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 px-4 py-3 text-xs font-semibold text-red-700 dark:text-red-300 flex items-center gap-2">
                  <AlertTriangle size={15} className="shrink-0" />
                  <span>{errorMsg}</span>
                </div>
              )}
              {toastMsg && (
                <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 px-4 py-3 text-xs font-semibold text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
                  <CheckCircle2 size={15} className="shrink-0" />
                  <span>{toastMsg}</span>
                </div>
              )}

              {/* Mobile & PC Web Push Card (LIVE TODAY — $0) */}
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 border-l-4 border-l-emerald-600 p-4 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-sm font-bold text-slate-900 dark:text-white">
                      <BellRing size={16} className="text-emerald-600 shrink-0" />
                      <h3>{t('bc_push.card_title')}</h3>
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
                      {t('bc_push.card_subtitle')}
                    </p>
                  </div>
                  <span
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold border shrink-0 ${
                      pushState?.subscribed
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800'
                        : pushState?.needsIosHomeScreenInstall
                          ? 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800'
                          : 'bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
                    }`}
                  >
                    {pushState?.subscribed ? <CheckCircle2 size={13} /> : <Smartphone size={13} />}
                    <span>
                      {pushState?.subscribed
                        ? t('bc_push.status_active')
                        : pushState?.needsIosHomeScreenInstall
                          ? t('bc_push.status_ios_install')
                          : pushState?.permission === 'denied'
                            ? t('bc_push.status_blocked')
                            : t('bc_push.status_inactive')}
                    </span>
                  </span>
                </div>

                {(pushState?.isIos || pushState?.needsIosHomeScreenInstall) && !pushState?.subscribed && (
                  <div className="rounded-xl bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200 leading-relaxed">
                    {t('bc_push.ios_steps')}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div className="text-xs text-slate-600 dark:text-slate-400 font-semibold">
                    {t('bc_push.devices_count')}:{' '}
                    <span className="font-black text-slate-900 dark:text-white">
                      {myPushDevices.length}
                    </span>
                    {myPushDevices.length > 0 && (
                      <span className="ml-1.5 text-[11px] text-slate-500">
                        ({myPushDevices.map((d) => d.device_label || 'Web').join(', ')})
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {!pushState?.subscribed ? (
                      <button
                        type="button"
                        onClick={() => void handleEnablePush()}
                        disabled={pushWorking}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-60"
                      >
                        {pushWorking ? <Loader2 size={14} className="animate-spin" /> : <BellRing size={14} />}
                        <span>{pushWorking ? t('bc_push.enabling') : t('bc_push.btn_enable')}</span>
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => void handleTestPush()}
                          disabled={pushTesting}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-60"
                        >
                          {pushTesting ? <Loader2 size={14} className="animate-spin" /> : <Send size={13} />}
                          <span>{pushTesting ? t('bc_push.testing') : t('bc_push.btn_test')}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDisablePush()}
                          disabled={pushWorking}
                          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-bold cursor-pointer disabled:opacity-60"
                        >
                          <span>{t('bc_push.btn_disable')}</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>

              {/* Sender & Global Bell Status Card */}
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                      {t('bc_sms.sender_title')}
                    </p>
                    <p className="text-xl font-black text-slate-900 dark:text-white mt-0.5">
                      {formatDisplayPhone(config?.sms_from_number || '+18887753129')}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold border ${statusBadge.cls}`}
                    >
                      {statusBadge.icon}
                      <span>{statusBadge.label}</span>
                    </span>
                    {isAdmin && (
                      <button
                        type="button"
                        onClick={() => void fetchSettings(true)}
                        disabled={syncingTwilio}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-60"
                      >
                        <RefreshCw size={13} className={syncingTwilio ? 'animate-spin' : ''} />
                        <span>
                          {syncingTwilio ? t('bc_sms.checking_twilio') : t('bc_sms.btn_check_twilio')}
                        </span>
                      </button>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                    <BellRing size={14} />
                    <span>{t('bc_sms.global_bell_badge')}</span>
                  </span>
                  <Link
                    href="/sms-alerts"
                    target="_blank"
                    className="inline-flex items-center gap-1 text-xs font-bold text-red-600 hover:text-red-700"
                  >
                    <span>{t('bc_sms.public_policy_link')}</span>
                    <ExternalLink size={12} />
                  </Link>
                </div>
              </div>

              {/* Self Opt-In Consent Card (Visible to ALL employees — also used as CTIA Web Form Opt-In) */}
              <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 space-y-3.5">
                <div className="flex items-center gap-2 text-sm font-bold text-slate-900 dark:text-white">
                  <ShieldCheck size={16} className="text-red-600" />
                  <h3>{t('bc_sms.my_section_title')}</h3>
                </div>

                {myOptedOut && (
                  <div className="rounded-xl bg-amber-50 border border-amber-200 px-3.5 py-2.5 text-xs font-semibold text-amber-800">
                    {t('bc_sms.my_opted_out_warn')}
                  </div>
                )}

                <div className="space-y-1.5">
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300">
                    {t('bc_sms.my_phone_label')}
                  </label>
                  <input
                    type="tel"
                    value={myPhone}
                    onChange={(e) => setMyPhone(e.target.value)}
                    placeholder={t('bc_sms.my_phone_placeholder')}
                    className="w-full sm:max-w-xs px-3.5 py-2 rounded-xl text-sm bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-red-500/30 focus:border-red-500"
                  />
                </div>

                <label className="flex items-start gap-3 p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={myEnabled}
                    onChange={(e) => setMyEnabled(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-slate-300 text-red-600 focus:ring-red-500"
                  />
                  <span className="space-y-1">
                    <span className="block text-xs font-bold text-slate-900 dark:text-white">
                      {t('bc_sms.my_consent_checkbox')}
                    </span>
                    <span className="block text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
                      {t('bc_sms.my_consent_disclosure')}
                    </span>
                  </span>
                </label>

                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => void handleSaveSelf()}
                    disabled={savingSelf}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-60"
                  >
                    {savingSelf ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                    <span>{savingSelf ? t('bc_sms.saving') : t('bc_sms.btn_save_my')}</span>
                  </button>
                </div>
              </div>

              {/* Admin Global Controls + Directory + Test + Logs */}
              {isAdmin && config && (
                <>
                  <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 space-y-4">
                    <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                      {t('bc_sms.admin_section_title')}
                    </h3>

                    <label className="flex items-start justify-between gap-4 p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 cursor-pointer">
                      <div>
                        <p className="text-xs font-bold text-slate-900 dark:text-white">
                          {t('bc_sms.master_toggle_label')}
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                          {t('bc_sms.master_toggle_hint')}
                        </p>
                      </div>
                      <input
                        type="checkbox"
                        checked={Boolean(config.sms_enabled)}
                        onChange={(e) =>
                          setConfig((prev: any) => ({ ...prev, sms_enabled: e.target.checked }))
                        }
                        className="mt-0.5 h-5 w-5 rounded border-slate-300 text-red-600 focus:ring-red-500 shrink-0"
                      />
                    </label>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                      {[
                        ['sms_notify_on_todo_comment', t('bc_sms.ev_todo_comment')],
                        ['sms_notify_on_todo_assigned', t('bc_sms.ev_todo_assigned')],
                        ['sms_notify_on_message_published', t('bc_sms.ev_msg_published')],
                        ['sms_notify_on_message_comment', t('bc_sms.ev_msg_comment')],
                        ['sms_notify_on_mentions', t('bc_sms.ev_mentions')],
                        ['sms_notify_on_completed', t('bc_sms.ev_completed')],
                      ].map(([key, label]) => (
                        <label
                          key={key}
                          className="flex items-center gap-2.5 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            checked={Boolean(config[key])}
                            onChange={(e) =>
                              setConfig((prev: any) => ({ ...prev, [key]: e.target.checked }))
                            }
                            className="h-4 w-4 rounded border-slate-300 text-red-600 focus:ring-red-500"
                          />
                          <span className="font-semibold text-slate-800 dark:text-slate-200">
                            {label}
                          </span>
                        </label>
                      ))}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                      <div className="flex items-center gap-2">
                        <label className="text-xs font-bold text-slate-700 dark:text-slate-300">
                          {t('bc_sms.cooldown_label')}
                        </label>
                        <input
                          type="number"
                          min={0}
                          max={60}
                          value={Number(config.sms_cooldown_minutes ?? 3)}
                          onChange={(e) =>
                            setConfig((prev: any) => ({
                              ...prev,
                              sms_cooldown_minutes: Number(e.target.value),
                            }))
                          }
                          className="w-20 px-2.5 py-1.5 rounded-lg text-xs font-bold bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleSaveGlobal()}
                        disabled={savingGlobal}
                        className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold cursor-pointer disabled:opacity-60"
                      >
                        {savingGlobal ? (
                          <Loader2 size={14} className="animate-spin" />
                        ) : (
                          <Save size={14} />
                        )}
                        <span>{savingGlobal ? t('bc_sms.saving') : t('bc_sms.btn_save_global')}</span>
                      </button>
                    </div>
                  </div>

                  {/* Team Phone Directory Quick Editor */}
                  <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                        {t('bc_sms.team_section_title')} ({team.length - missingCount}/{team.length})
                      </h3>
                      <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-600 dark:text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={onlyMissingPhone}
                          onChange={(e) => setOnlyMissingPhone(e.target.checked)}
                          className="h-3.5 w-3.5 rounded border-slate-300 text-red-600"
                        />
                        <span>
                          {t('bc_sms.team_missing_only')} ({missingCount})
                        </span>
                      </label>
                    </div>

                    <div className="relative">
                      <Search
                        size={14}
                        className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"
                      />
                      <input
                        type="text"
                        value={teamSearch}
                        onChange={(e) => setTeamSearch(e.target.value)}
                        placeholder={t('bc_sms.team_search_placeholder')}
                        className="w-full pl-9 pr-3 py-2 rounded-xl text-xs bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100"
                      />
                    </div>

                    <div className="max-h-64 overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-xl divide-y divide-slate-100 dark:divide-slate-800">
                      {filteredTeam.map((m) => (
                        <div
                          key={m.id}
                          className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 px-3 py-2 text-xs bg-white dark:bg-slate-900"
                        >
                          <div className="min-w-0 flex-1">
                            <p className="font-bold text-slate-900 dark:text-white truncate">
                              {m.full_name || m.email}
                              <span className="ml-1.5 text-[10px] font-semibold uppercase text-slate-400">
                                {m.role}
                              </span>
                              {(pushDevicesByUserId[m.id] || 0) > 0 && (
                                <span className="ml-1.5 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold">
                                  🔔 Push ({pushDevicesByUserId[m.id]})
                                </span>
                              )}
                            </p>
                            <p className="text-[11px] text-slate-500 truncate">{m.email}</p>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <input
                              type="tel"
                              value={phoneDrafts[m.id] ?? ''}
                              onChange={(e) =>
                                setPhoneDrafts((prev) => ({ ...prev, [m.id]: e.target.value }))
                              }
                              placeholder="(424) 555-0199"
                              className="w-36 px-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100"
                            />
                            <input
                              type="checkbox"
                              checked={m.sms_enabled && !m.sms_opted_out}
                              title={t('bc_sms.team_col_status')}
                              onChange={(e) => void handleSaveMember(m, e.target.checked)}
                              className="h-4 w-4 rounded border-slate-300 text-red-600 cursor-pointer"
                            />
                            <button
                              type="button"
                              onClick={() => void handleSaveMember(m)}
                              disabled={savingMemberId === m.id}
                              className="px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
                            >
                              {savingMemberId === m.id ? (
                                <Loader2 size={12} className="animate-spin" />
                              ) : (
                                t('bc_sms.team_save_row')
                              )}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Test SMS + Recent Logs */}
                  <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 space-y-3">
                    <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                      {t('bc_sms.test_section_title')}
                    </h3>
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="tel"
                        value={testPhone}
                        onChange={(e) => setTestPhone(e.target.value)}
                        placeholder={t('bc_sms.test_phone_placeholder')}
                        className="flex-1 min-w-[200px] px-3 py-2 rounded-xl text-xs bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100"
                      />
                      <button
                        type="button"
                        onClick={() => void handleSendTest()}
                        disabled={sendingTest || !testPhone.trim()}
                        className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-bold cursor-pointer disabled:opacity-50"
                      >
                        {sendingTest ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : (
                          <Send size={13} />
                        )}
                        <span>{sendingTest ? t('bc_sms.sending_test') : t('bc_sms.btn_send_test')}</span>
                      </button>
                    </div>

                    <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2">
                      <h4 className="text-xs font-bold text-slate-700 dark:text-slate-300">
                        {t('bc_sms.logs_section_title')}
                      </h4>
                      {logs.length === 0 ? (
                        <p className="text-xs text-slate-500">{t('bc_sms.logs_empty')}</p>
                      ) : (
                        <div className="max-h-48 overflow-y-auto space-y-1.5">
                          {logs.map((l) => (
                            <div
                              key={l.id}
                              className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200/80 dark:border-slate-700 text-[11px]"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-bold text-slate-900 dark:text-white">
                                  {l.recipient_name || l.recipient_phone} ({l.event_type})
                                </span>
                                <span
                                  className={`px-2 py-0.5 rounded-full font-bold uppercase text-[10px] ${
                                    l.status === 'delivered' || l.status === 'sent' || l.status === 'queued'
                                      ? 'bg-emerald-100 text-emerald-700'
                                      : 'bg-red-100 text-red-700'
                                  }`}
                                >
                                  {l.status}
                                  {l.error_code ? ` · ${l.error_code}` : ''}
                                </span>
                              </div>
                              {l.body_preview && (
                                <p className="text-slate-600 dark:text-slate-400 mt-1 line-clamp-2">
                                  {l.body_preview}
                                </p>
                              )}
                              {l.error_message && (
                                <p className="text-red-600 mt-0.5">{l.error_message}</p>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}
