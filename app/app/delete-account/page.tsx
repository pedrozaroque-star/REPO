/**
 * @module app/app/delete-account/page
 * @description Página web pública e interactiva de Eliminación de Cuenta y Datos para
 * Tacos Gavilan App (`/app/delete-account`).
 *
 * @businessRules
 * - Cumple con Apple App Store Review Guideline 5.1.1(v), Google Play Account Deletion Policy y CCPA/CPRA:
 *   1) Documenta los pasos para iniciar y completar la eliminación inmediata dentro de la aplicación (`Account` -> `Delete My Tacos Gavilan Account`).
 *   2) Permite a cualquier usuario (incluso si ya desinstaló la app) elegir Correo Electrónico (OTP) o Teléfono (SMS) con teclado móvil nativo correcto (`type="email"` / `type="tel"`), validar estrictamente el formato (rechazando `%` y correos inválidos) y ejecutar la eliminación real en base de datos (`DELETE /api/mobile/user/delete`).
 *   3) Distingue con transparencia qué registros se eliminan en Tacos Gavilan App (`auth.users`, `app_users`, `app_rewards_balances`, `app_rewards_transactions`, `app_carts`, `app_favorite_orders`, retos OTP y anonimización de `app_orders` y `app_quotes`) y qué recibos fiscales son gestionados por DoorDash Storefront (`order.online`) y Toast POS.
 *
 * @dataFlow
 * - Formulario Web -> `POST /api/mobile/auth/send-otp` -> `POST /api/mobile/auth/verify-otp` -> `DELETE /api/mobile/user/delete`.
 *
 * @notes
 * - Ruta pública accesible con `HTTP 200` sin requerir sesión previa.
 */

'use client'

import React, { useState } from 'react'
import { Trash2, Smartphone, ShieldAlert, CheckCircle2, Phone, Mail } from 'lucide-react'
import MobileLegalShell from '@/components/mobile-legal/MobileLegalShell'
import { useLanguage } from '@/lib/i18n'

type DeleteAuthMethod = 'email' | 'sms'

// Strict RFC-practical email check that explicitly forbids SQL wildcard '%' and whitespace
const STRICT_EMAIL_REGEX =
  /^[a-z0-9.!#$&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i

function normalizePhone10(raw: string): string {
  const digits = raw.replace(/\D/g, '')
  if (digits.length === 11 && digits.startsWith('1')) {
    return digits.slice(1)
  }
  return digits
}

function isValidStrictEmail(raw: string): boolean {
  const clean = raw.trim().toLowerCase()
  if (!clean || clean.length > 160 || clean.includes('%')) return false
  return STRICT_EMAIL_REGEX.test(clean)
}

export default function MobileDeleteAccountPage(): React.JSX.Element {
  const { language, t } = useLanguage()

  const [authMethod, setAuthMethod] = useState<DeleteAuthMethod>('email')
  const [identifierInput, setIdentifierInput] = useState('')
  const [otpCode, setOtpCode] = useState('')
  const [otpSent, setOtpSent] = useState(false)
  const [loading, setLoading] = useState(false)
  const [deletedSuccess, setDeletedSuccess] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const switchAuthMethod = (next: DeleteAuthMethod) => {
    if (otpSent || loading || next === authMethod) return
    setAuthMethod(next)
    setIdentifierInput('')
    setErrorMessage(null)
  }

  const getValidatedPayload = (): { email: string } | { phone: string } | null => {
    if (authMethod === 'email') {
      const cleanEmail = identifierInput.trim().toLowerCase()
      if (!isValidStrictEmail(cleanEmail)) {
        setErrorMessage(t('mobile_legal.delete_err_invalid_email'))
        return null
      }
      return { email: cleanEmail }
    }
    const phone10 = normalizePhone10(identifierInput)
    if (phone10.length !== 10) {
      setErrorMessage(t('mobile_legal.delete_err_invalid_phone'))
      return null
    }
    return { phone: phone10 }
  }

  const handleSendOtp = async (e: React.FormEvent) => {
    e.preventDefault()
    setErrorMessage(null)
    const identityPayload = getValidatedPayload()
    if (!identityPayload) return

    setLoading(true)
    try {
      const res = await fetch('/api/mobile/auth/send-otp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept-Language': language,
        },
        body: JSON.stringify(identityPayload),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        if (data.code === 'SMS_PROVIDER_UNAVAILABLE') {
          throw new Error(t('mobile_legal.delete_err_sms_unavailable'))
        }
        if (res.status === 503) {
          throw new Error(
            authMethod === 'sms'
              ? t('mobile_legal.delete_err_sms_unavailable')
              : t('mobile_legal.delete_err_provider_unavailable')
          )
        }
        throw new Error(data.error || t('mobile_legal.delete_err_send_otp'))
      }
      setOtpSent(true)
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : t('mobile_legal.delete_err_send_otp'))
    } finally {
      setLoading(false)
    }
  }

  const handleVerifyAndDelete = async (e: React.FormEvent) => {
    e.preventDefault()
    setErrorMessage(null)
    const identityPayload = getValidatedPayload()
    if (!identityPayload) return

    const cleanOtp = otpCode.replace(/\D/g, '')
    if (cleanOtp.length !== 6) {
      setErrorMessage(t('mobile_legal.delete_err_invalid_otp'))
      return
    }

    setLoading(true)
    try {
      const verifyRes = await fetch('/api/mobile/auth/verify-otp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept-Language': language,
        },
        body: JSON.stringify({
          ...identityPayload,
          code: cleanOtp,
        }),
      })
      const verifyData = await verifyRes.json().catch(() => ({}))
      const jwtToken =
        verifyData.session?.access_token || verifyData.token || verifyData.sessionToken
      if (!verifyRes.ok || !jwtToken) {
        throw new Error(verifyData.error || t('mobile_legal.delete_err_verify_otp'))
      }

      const deleteRes = await fetch('/api/mobile/user/delete', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${jwtToken}`,
        },
      })
      const deleteData = await deleteRes.json().catch(() => ({}))
      if (!deleteRes.ok || !deleteData.deleted) {
        throw new Error(deleteData.error || t('mobile_legal.delete_err_delete_failed'))
      }

      setDeletedSuccess(true)
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : t('mobile_legal.delete_err_delete_failed')
      )
    } finally {
      setLoading(false)
    }
  }

  return (
    <MobileLegalShell
      title={t('mobile_legal.delete_title')}
      subtitle={t('mobile_legal.delete_subtitle')}
    >
      <div className="space-y-6">
        {/* Option 1: In-App Deletion */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg mb-3">
            <Smartphone size={20} />
            <h2>{t('mobile_legal.delete_in_app_title')}</h2>
          </div>
          <ul className="space-y-2 text-sm text-slate-700 font-medium">
            <li>{t('mobile_legal.delete_in_app_step1')}</li>
            <li>{t('mobile_legal.delete_in_app_step2')}</li>
            <li>{t('mobile_legal.delete_in_app_step3')}</li>
          </ul>
        </section>

        {/* Option 2: Direct Web Deletion (Email OTP or Phone SMS) */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg mb-3">
            <Trash2 size={20} />
            <h2>{t('mobile_legal.delete_web_title')}</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed mb-3">
            {t('mobile_legal.delete_web_desc')}
          </p>
          <div className="mb-5">
            <a
              href="mailto:support@tacosgavilan.com?subject=Account%20Deletion%20Request%20-%20Tacos%20Gavilan%20App"
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-300 text-xs font-extrabold text-[#DA291C] transition-colors"
            >
              <Mail size={14} />
              <span>{t('mobile_legal.delete_email_cta')}</span>
            </a>
          </div>

          {deletedSuccess ? (
            <div className="p-5 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-start gap-3">
              <CheckCircle2 size={22} className="text-emerald-600 shrink-0 mt-0.5" />
              <div>
                <h3 className="font-black text-emerald-950 text-base">
                  {t('mobile_legal.delete_success_title')}
                </h3>
                <p className="text-sm text-emerald-900 mt-1">
                  {t('mobile_legal.delete_success_body')}
                </p>
              </div>
            </div>
          ) : (
            <form
              onSubmit={otpSent ? handleVerifyAndDelete : handleSendOtp}
              className="max-w-md space-y-4 bg-slate-50 border border-slate-200 rounded-2xl p-5"
            >
              {/* Dual Method Selector: Email OTP | Phone SMS */}
              {!otpSent && (
                <div
                  role="tablist"
                  aria-label="Verification method"
                  className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-slate-200/80 border border-slate-300"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={authMethod === 'email'}
                    onClick={() => switchAuthMethod('email')}
                    className={`py-2 px-2.5 rounded-lg text-xs font-black inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                      authMethod === 'email'
                        ? 'bg-[#DA291C] text-white shadow-sm'
                        : 'text-slate-700 hover:text-slate-900'
                    }`}
                  >
                    <Mail size={13} />
                    <span>{t('mobile_legal.delete_method_email')}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={authMethod === 'sms'}
                    onClick={() => switchAuthMethod('sms')}
                    className={`py-2 px-2.5 rounded-lg text-xs font-black inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                      authMethod === 'sms'
                        ? 'bg-[#DA291C] text-white shadow-sm'
                        : 'text-slate-700 hover:text-slate-900'
                    }`}
                  >
                    <Phone size={13} />
                    <span>{t('mobile_legal.delete_method_sms')}</span>
                  </button>
                </div>
              )}

              <div>
                <label
                  htmlFor="delete-account-identifier"
                  className="block text-xs font-extrabold text-slate-700 uppercase tracking-wider mb-1.5"
                >
                  {authMethod === 'email'
                    ? t('mobile_legal.delete_email_label')
                    : t('mobile_legal.delete_phone_label')}
                </label>
                <div className="relative">
                  {authMethod === 'email' ? (
                    <Mail
                      size={15}
                      className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400"
                    />
                  ) : (
                    <Phone
                      size={15}
                      className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400"
                    />
                  )}
                  <input
                    id="delete-account-identifier"
                    type={authMethod === 'email' ? 'email' : 'tel'}
                    inputMode={authMethod === 'email' ? 'email' : 'tel'}
                    autoComplete={authMethod === 'email' ? 'email' : 'tel'}
                    value={identifierInput}
                    onChange={(e) => setIdentifierInput(e.target.value)}
                    disabled={otpSent || loading}
                    placeholder={
                      authMethod === 'email'
                        ? t('mobile_legal.delete_email_placeholder')
                        : t('mobile_legal.delete_phone_placeholder')
                    }
                    className="w-full pl-9 pr-3.5 py-2.5 rounded-xl bg-white border border-slate-300 text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#DA291C]"
                    required
                  />
                </div>
              </div>

              {otpSent && (
                <div>
                  <label
                    htmlFor="delete-account-otp"
                    className="block text-xs font-extrabold text-slate-700 uppercase tracking-wider mb-1.5"
                  >
                    {t('mobile_legal.delete_otp_label')}
                  </label>
                  <input
                    id="delete-account-otp"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    value={otpCode}
                    onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, ''))}
                    disabled={loading}
                    placeholder={t('mobile_legal.delete_otp_placeholder')}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-white border border-slate-300 text-sm font-bold tracking-widest text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#DA291C]"
                    required
                  />
                </div>
              )}

              {errorMessage && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs font-bold text-red-700"
                >
                  {errorMessage}
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-[#DA291C] hover:bg-red-700 disabled:opacity-60 text-white text-xs font-black tracking-wide transition-colors cursor-pointer"
              >
                <Trash2 size={15} />
                <span>
                  {loading
                    ? otpSent
                      ? t('mobile_legal.delete_deleting')
                      : t('mobile_legal.delete_sending_otp')
                    : otpSent
                      ? t('mobile_legal.delete_confirm_btn')
                      : authMethod === 'email'
                        ? t('mobile_legal.delete_send_email_otp_btn')
                        : t('mobile_legal.delete_send_otp_btn')}
                </span>
              </button>

              {otpSent && (
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => {
                    setOtpSent(false)
                    setOtpCode('')
                    setErrorMessage(null)
                  }}
                  className="w-full py-2 text-xs font-bold text-slate-600 hover:text-slate-900 underline transition-colors cursor-pointer"
                >
                  {t('mobile_legal.delete_change_identifier_btn')}
                </button>
              )}
            </form>
          )}
        </section>

        {/* Data retention & scope disclosure */}
        <section className="bg-amber-50 border border-amber-200 rounded-2xl p-6 shadow-sm">
          <div className="flex items-center gap-2.5 text-amber-900 font-black text-lg mb-3">
            <ShieldAlert size={20} />
            <h2>{t('mobile_legal.delete_what_deleted_title')}</h2>
          </div>
          <ul className="space-y-2.5 text-sm text-amber-950 leading-relaxed list-disc pl-5">
            <li>{t('mobile_legal.delete_what_deleted_item1')}</li>
            <li>{t('mobile_legal.delete_what_deleted_item2')}</li>
          </ul>
        </section>
      </div>
    </MobileLegalShell>
  )
}
