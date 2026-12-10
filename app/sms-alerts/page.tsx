/**
 * @module app/sms-alerts/page
 * @description Página pública de divulgación, privacidad móvil y consentimiento (Opt-In) del Programa
 *              de Alertas Internas por SMS de Basecamp (Twilio Toll-Free `(888) 775-3129`) para personal
 *              autorizado de Tacos Gavilan (SM TEG).
 *
 * @businessRules
 * - Ruta pública (`HTTP 200` sin login en `middleware.ts`) diseñada para cumplimiento estricto CTIA / Twilio
 *   Toll-Free Verification (incluye propósito transaccional interno, flujo visual de opt-in en SM TEG, muestra
 *   real de mensaje, frecuencia, cláusula explícita de cero compartición con terceros/afiliados para marketing,
 *   y comandos `STOP` / `START` / `HELP`).
 * - 100% bilingüe (ES/EN) vía `useLanguage()` y diseño nativo claro SM TEG (`MobileLegalShell`).
 * - Marca oficial exclusiva: **Tacos Gavilan** (jamás "Tacos El Gavilan").
 *
 * @dataFlow
 * - Enlazada desde Twilio Toll-Free Verification (`PrivacyPolicyUrl` / `OptInWorkflow` / `TermsAndConditionsUrl`),
 *   `/app/privacy`, `/app/terms` y `BasecampSmsSettingsModal.tsx`.
 */

'use client'

import React, { useEffect } from 'react'
import Link from 'next/link'
import {
  MessageSquare,
  CheckSquare,
  ShieldCheck,
  HelpCircle,
  Phone,
  Lock,
  FileText,
} from 'lucide-react'
import MobileLegalShell from '@/components/mobile-legal/MobileLegalShell'
import { useLanguage } from '@/lib/i18n'

export default function InternalSmsAlertsPolicyPage(): React.JSX.Element {
  const { t, setLanguage } = useLanguage()

  useEffect(() => {
    try {
      const sp = new URLSearchParams(window.location.search)
      const qLang = sp.get('lang')?.toLowerCase()
      if (qLang === 'en' || qLang === 'es') {
        setLanguage(qLang)
        return
      }
      if (!localStorage.getItem('teg_language') && navigator.language?.toLowerCase().startsWith('en')) {
        setLanguage('en')
      }
    } catch {}
  }, [setLanguage])

  return (
    <MobileLegalShell
      title={t('sms_alerts.title')}
      subtitle={t('sms_alerts.subtitle')}
    >
      <div className="space-y-6">
        {/* Sender Identity Card */}
        <section className="bg-white rounded-2xl border border-slate-200 border-l-4 border-l-[#DA291C] p-6 shadow-sm">
          <div className="text-[11px] font-black uppercase tracking-wider text-[#DA291C] mb-1">
            {t('sms_alerts.eyebrow')}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <p className="text-xs font-bold text-slate-500">{t('sms_alerts.sender_label')}</p>
              <p className="text-2xl font-black text-slate-900 tracking-tight mt-0.5 flex items-center gap-2">
                <Phone size={20} className="text-[#DA291C]" />
                <span>(888) 775-3129</span>
              </p>
            </div>
            <div className="bg-slate-50 border border-slate-200 rounded-xl px-4 py-2.5 text-xs text-slate-700 font-semibold">
              Tacos Gavilan · 5182 Malabar Street, Vernon, CA 90058
            </div>
          </div>
        </section>

        {/* Purpose */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm space-y-2.5">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg">
            <MessageSquare size={20} />
            <h2>{t('sms_alerts.purpose_title')}</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed">
            {t('sms_alerts.purpose_body')}
          </p>
        </section>

        {/* Visual Employee Opt-In Flow */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm space-y-4">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg">
            <CheckSquare size={20} />
            <h2>{t('sms_alerts.optin_title')}</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed">
            {t('sms_alerts.optin_desc')}
          </p>
          <div className="rounded-xl border border-slate-300 bg-slate-50 p-4 space-y-3">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 w-5 h-5 rounded border-2 border-[#DA291C] bg-[#DA291C] text-white flex items-center justify-center shrink-0 text-xs font-black">
                ✓
              </div>
              <div className="space-y-1">
                <p className="text-sm font-bold text-slate-900">
                  {t('sms_alerts.optin_box_label')}
                </p>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {t('sms_alerts.optin_box_sub')}
                </p>
              </div>
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-1.5">
            <p className="text-[11px] font-black uppercase tracking-wider text-slate-500">
              {t('sms_alerts.sample_title')}
            </p>
            <p className="text-xs font-mono text-slate-800 bg-slate-50 border border-slate-200 rounded-lg p-3 leading-relaxed">
              {t('sms_alerts.sample_body')}
            </p>
          </div>
        </section>

        {/* Strict Mobile Privacy Commitment */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm space-y-2.5">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg">
            <ShieldCheck size={20} />
            <h2>{t('sms_alerts.privacy_title')}</h2>
          </div>
          <p className="text-sm font-bold text-slate-900 bg-red-50/70 border border-red-200 rounded-xl p-4 leading-relaxed">
            {t('sms_alerts.privacy_clause')}
          </p>
        </section>

        {/* STOP / START / HELP Controls */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm space-y-3">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg">
            <HelpCircle size={20} />
            <h2>{t('sms_alerts.controls_title')}</h2>
          </div>
          <ul className="space-y-2 text-sm text-slate-700">
            <li className="bg-slate-50 border border-slate-200 rounded-xl px-4 py-2.5 font-medium">
              {t('sms_alerts.controls_stop')}
            </li>
            <li className="bg-slate-50 border border-slate-200 rounded-xl px-4 py-2.5 font-medium">
              {t('sms_alerts.controls_start')}
            </li>
            <li className="bg-slate-50 border border-slate-200 rounded-xl px-4 py-2.5 font-medium">
              {t('sms_alerts.controls_help')}
            </li>
          </ul>
          <div className="flex flex-wrap gap-3 pt-2">
            <Link
              href="/app/privacy"
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[#DA291C] text-white text-xs font-extrabold hover:bg-red-700 transition-colors"
            >
              <Lock size={14} />
              <span>{t('sms_alerts.link_privacy')}</span>
            </Link>
            <Link
              href="/app/terms"
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white border border-slate-300 text-slate-800 text-xs font-extrabold hover:bg-slate-50 transition-colors"
            >
              <FileText size={14} />
              <span>{t('sms_alerts.link_terms')}</span>
            </Link>
          </div>
        </section>
      </div>
    </MobileLegalShell>
  )
}
