/**
 * @module app/app/terms/page
 * @description Términos del Servicio públicos oficiales de Tacos Gavilan App (`/app/terms`),
 * en paridad legal 1:1 con el centro nativo `V2LegalSupportModal.tsx` (Apple 3.1.3(e),
 * Google Play Payments Policy, California SB 478, CLRA `Cal. Civ. Code § 1750`,
 * DoorDash Storefront & Toast POS, FDA FASTER Act Alérgenos y ADA / California Unruh Act).
 *
 * @businessRules
 * - Regula el uso de Tacos Gavilan App y pedidos de alimentos y bebidas físicos en USD
 *   (Pickup y Delivery) operados mediante DoorDash Storefront (`order.online`) y Toast POS.
 * - Cumple con Apple App Store Review Guideline 3.1.3(e), Google Play Payments Policy,
 *   transparencia de precios en California (SB 478) y derechos irrenunciables CLRA.
 * - Incluye sección anclada `#allergens-accessibility` con aviso FDA FASTER Act, aviso de
 *   2,000 calorías y compromiso ADA Título III / California Unruh Act (`Cal. Civ. Code § 51`) / WCAG 2.1 AA.
 * - Soporta Inglés y Español mediante `useLanguage()`.
 *
 * @dataFlow
 * - Enlazado desde App Store Connect, Google Play Console, `/ordenar` y Tacos Gavilan App.
 *
 * @notes
 * - Responde `HTTP 200` públicamente sin requerir sesión administrativa.
 */

'use client'

import React from 'react'
import Link from 'next/link'
import {
  FileText,
  ShoppingBag,
  DollarSign,
  Clock,
  Shield,
  Truck,
  Copyright,
  Scale,
  AlertTriangle,
  Accessibility,
} from 'lucide-react'
import MobileLegalShell from '@/components/mobile-legal/MobileLegalShell'
import { useLanguage } from '@/lib/i18n'

export default function MobileTermsOfServicePage(): React.JSX.Element {
  const { t } = useLanguage()

  return (
    <MobileLegalShell
      title={t('mobile_legal.terms_title')}
      subtitle={t('mobile_legal.terms_subtitle')}
    >
      <div className="space-y-6">
        {/* Section 1: Acceptance & Eligibility */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm space-y-3">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg">
            <FileText size={20} />
            <h2>{t('mobile_legal.terms_s1_title')}</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed">
            {t('mobile_legal.terms_s1_body')}
          </p>
          <p className="text-sm text-slate-800 font-semibold leading-relaxed bg-slate-50 border border-slate-200 rounded-xl p-3.5">
            {t('mobile_legal.terms_s1_eligibility')}
          </p>
        </section>

        {/* Section 2: Physical Food & Beverage Goods */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg mb-3">
            <ShoppingBag size={20} />
            <h2>{t('mobile_legal.terms_s2_title')}</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed">
            {t('mobile_legal.terms_s2_body')}
          </p>
        </section>

        {/* Section 3: Pricing (USD), California SB 478, Availability & Refunds */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm space-y-3">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg">
            <DollarSign size={20} />
            <h2>{t('mobile_legal.terms_s3_title')}</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed">
            {t('mobile_legal.terms_s3_body')}
          </p>
          <p className="text-sm text-slate-800 font-semibold leading-relaxed bg-amber-50 border border-amber-200 rounded-xl p-3.5">
            {t('mobile_legal.terms_s3_sb478')}
          </p>
        </section>

        {/* Section 4: Branch Operating Hours & Holidays */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg mb-3">
            <Clock size={20} />
            <h2>{t('mobile_legal.terms_s4_title')}</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed">
            {t('mobile_legal.terms_s4_body')}
          </p>
        </section>

        {/* Section 5: Permitted Use & Security */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg mb-3">
            <Shield size={20} />
            <h2>{t('mobile_legal.terms_s5_title')}</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed">
            {t('mobile_legal.terms_s5_body')}
          </p>
        </section>

        {/* Section 6: Third-Party Ordering & Delivery Facilitation */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg mb-3">
            <Truck size={20} />
            <h2>{t('mobile_legal.terms_s6_title')}</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed">
            {t('mobile_legal.terms_s6_body')}
          </p>
        </section>

        {/* Section 7: Intellectual Property */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg mb-3">
            <Copyright size={20} />
            <h2>{t('mobile_legal.terms_s7_title')}</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed">
            {t('mobile_legal.terms_s7_body')}
          </p>
        </section>

        {/* Section 8: Limitation of Liability, California Governing Law & CLRA */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm space-y-3">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg">
            <Scale size={20} />
            <h2>{t('mobile_legal.terms_s8_title')}</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed">
            {t('mobile_legal.terms_s8_body1')}
          </p>
          <p className="text-sm text-slate-700 leading-relaxed">
            {t('mobile_legal.terms_s8_body2')}
          </p>
          <p className="text-xs font-bold text-slate-800 bg-slate-50 border border-slate-200 rounded-xl p-3.5">
            {t('mobile_legal.terms_s8_contact')}
          </p>
        </section>

        {/* Section 9: FDA Allergens, Nutrition & ADA / California Unruh Accessibility */}
        <section
          id="allergens-accessibility"
          className="bg-white rounded-2xl border border-amber-300 p-6 shadow-sm space-y-4 scroll-mt-32"
        >
          <div className="space-y-2">
            <div className="inline-flex items-center gap-1.5 text-[11px] font-black uppercase tracking-wider text-amber-800">
              <AlertTriangle size={15} className="text-[#DA291C]" />
              <span>{t('mobile_legal.allergens_eyebrow')}</span>
            </div>
            <h2 className="text-lg font-black text-slate-900">
              {t('mobile_legal.allergens_title')}
            </h2>
            <p className="text-sm text-slate-700 leading-relaxed">
              {t('mobile_legal.allergens_body1')}
            </p>
            <p className="text-sm text-amber-950 font-semibold leading-relaxed bg-amber-50 border border-amber-200 rounded-xl p-3.5">
              {t('mobile_legal.allergens_body2')}
            </p>
          </div>

          <div className="pt-3 border-t border-slate-200 space-y-1.5">
            <h3 className="text-sm font-black text-slate-900">
              {t('mobile_legal.nutrition_title')}
            </h3>
            <p className="text-sm text-slate-700 leading-relaxed">
              {t('mobile_legal.nutrition_body')}
            </p>
          </div>

          <div className="pt-3 border-t border-slate-200 space-y-2">
            <div className="inline-flex items-center gap-1.5 text-[11px] font-black uppercase tracking-wider text-[#DA291C]">
              <Accessibility size={15} />
              <span>{t('mobile_legal.ada_eyebrow')}</span>
            </div>
            <h3 className="text-base font-black text-slate-900">{t('mobile_legal.ada_title')}</h3>
            <p className="text-sm text-slate-700 leading-relaxed">{t('mobile_legal.ada_body1')}</p>
            <p className="text-sm text-slate-700 leading-relaxed">{t('mobile_legal.ada_body2')}</p>
          </div>

          <div className="pt-3 border-t border-slate-200 space-y-2">
            <h3 className="text-base font-black text-slate-900">
              {t('mobile_legal.terms_s8_sms_title')}
            </h3>
            <p className="text-sm text-slate-700 leading-relaxed">
              {t('mobile_legal.terms_s8_sms_body')}
            </p>
            <div>
              <Link
                href="/sms-alerts"
                className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-slate-100 border border-slate-300 text-slate-900 text-xs font-extrabold hover:bg-slate-200 transition-colors"
              >
                <span>{t('bc_sms.public_policy_link')}</span>
              </Link>
            </div>
          </div>

          <div className="flex flex-wrap gap-3 pt-2">
            <Link
              href="/app/support"
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[#DA291C] text-white text-xs font-extrabold hover:bg-red-700 transition-colors"
            >
              <span>{t('mobile_legal.nav_support')}</span>
            </Link>
            <Link
              href="/app/privacy"
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 text-white text-xs font-extrabold hover:bg-slate-800 transition-colors"
            >
              <span>{t('mobile_legal.nav_privacy')}</span>
            </Link>
          </div>
        </section>
      </div>
    </MobileLegalShell>
  )
}
