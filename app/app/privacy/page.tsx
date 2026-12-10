/**
 * @module app/app/privacy/page
 * @description Política de Privacidad pública oficial de Tacos Gavilan App (`/app/privacy`),
 * en paridad legal 1:1 con el centro nativo `V2LegalSupportModal.tsx` (California CCPA/CPRA,
 * CalOPPA, COPPA, Apple App Store Guideline 5.1.1 y Google Play Data Safety).
 *
 * @businessRules
 * - Describe con exactitud qué datos guarda y procesa Tacos Gavilan App:
 *   1) Preferencias y favoritos locales en el dispositivo (`gavilan_selected_store_id`, modalidad Pickup/Delivery, idioma, `gavilan_v2_favorites_v1` / `gavilan_v2_favorite_dishes`).
 *   2) Cuenta opcional verificada mediante código de 6 dígitos (Correo Electrónico OTP o Teléfono SMS OTP) en Supabase (`auth.users`, `app_users`).
 *   3) Permiso opcional de ubicación en primer plano (`When In Use`) únicamente al tocar "Cerca de mí / Near Me" para calcular distancia Haversine local en millas hacia las 15 sucursales. Nunca se envía ni guarda en servidor.
 *   4) Sin permisos de ubicación en segundo plano, cámara, micrófono ni agenda de contactos.
 *   5) Pedidos en línea y pagos PCI-DSS procesados por DoorDash Storefront (`https://order.online`) en integración con Toast POS; estilo visual seguro sin lectura de formularios ni tarjetas.
 *   6) Derechos completos de California (CCPA/CPRA: Acceso, Eliminación, Corrección, No Venta/No Compartir, No Discriminación, plazo 45 días, Shine the Light `Cal. Civ. Code § 1798.83`), CalOPPA (DNT/GPC), COPPA (<13 y <16), retención y dirección postal corporativa (`5182 Malabar Street, Vernon, CA 90058`).
 *
 * @dataFlow
 * - Enlazada desde App Store Connect, Google Play Console Data Safety, `/ordenar` y Tacos Gavilan App.
 *
 * @notes
 * - Ruta pública accesible con `HTTP 200` sin requerir inicio de sesión administrativo.
 */

'use client'

import React from 'react'
import Link from 'next/link'
import {
  ShieldCheck,
  Lock,
  Smartphone,
  CreditCard,
  Trash2,
  Scale,
  EyeOff,
  Clock,
  Mail,
} from 'lucide-react'
import MobileLegalShell from '@/components/mobile-legal/MobileLegalShell'
import { useLanguage } from '@/lib/i18n'

export default function MobilePrivacyPolicyPage(): React.JSX.Element {
  const { t } = useLanguage()

  return (
    <MobileLegalShell
      title={t('mobile_legal.privacy_title')}
      subtitle={t('mobile_legal.privacy_subtitle')}
    >
      <div className="space-y-6">
        {/* Section 1: Scope & Architecture */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg mb-3">
            <Smartphone size={20} />
            <h2>{t('mobile_legal.privacy_s1_title')}</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed">
            {t('mobile_legal.privacy_s1_body')}
          </p>
        </section>

        {/* Section 2: Categories of Information Collected */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg mb-4">
            <ShieldCheck size={20} />
            <h2>{t('mobile_legal.privacy_s2_title')}</h2>
          </div>
          <div className="space-y-4 text-sm text-slate-700">
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200">
              <div className="font-bold text-slate-900 mb-1">
                {t('mobile_legal.privacy_s2_item1_title')}
              </div>
              <p className="leading-relaxed">{t('mobile_legal.privacy_s2_item1_desc')}</p>
            </div>
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200">
              <div className="font-bold text-slate-900 mb-1">
                {t('mobile_legal.privacy_s2_item2_title')}
              </div>
              <p className="leading-relaxed">{t('mobile_legal.privacy_s2_item2_desc')}</p>
            </div>
            <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200">
              <div className="font-bold text-emerald-950 mb-1">
                {t('mobile_legal.privacy_s2_item3_title')}
              </div>
              <p className="text-emerald-900 leading-relaxed">
                {t('mobile_legal.privacy_s2_item3_desc')}
              </p>
            </div>
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200">
              <div className="font-bold text-slate-900 mb-1">
                {t('mobile_legal.privacy_s2_item4_title')}
              </div>
              <p className="leading-relaxed">{t('mobile_legal.privacy_s2_item4_desc')}</p>
            </div>
          </div>
        </section>

        {/* Section 3: Online Ordering, DoorDash Storefront & Payment Processing */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg mb-3">
            <CreditCard size={20} />
            <h2>{t('mobile_legal.privacy_s3_title')}</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed mb-3">
            {t('mobile_legal.privacy_s3_body1')}
          </p>
          <p className="text-sm text-slate-800 font-semibold leading-relaxed bg-amber-50 border border-amber-200 p-4 rounded-xl">
            {t('mobile_legal.privacy_s3_body2')}
          </p>
        </section>

        {/* Section 4: Navigation Security & Visual-Only Styling Disclosure */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg mb-3">
            <Lock size={20} />
            <h2>{t('mobile_legal.privacy_s4_title')}</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed">
            {t('mobile_legal.privacy_s4_body')}
          </p>
        </section>

        {/* Section 5: California Privacy Rights (CCPA / CPRA & Shine the Light) */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg mb-3">
            <Scale size={20} />
            <h2>{t('mobile_legal.privacy_s5_title')}</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed mb-3">
            {t('mobile_legal.privacy_s5_ccpa_intro')}
          </p>
          <ul className="space-y-2 text-sm text-slate-700 leading-relaxed list-disc pl-5 mb-4">
            <li>{t('mobile_legal.privacy_s5_ccpa_know')}</li>
            <li>{t('mobile_legal.privacy_s5_ccpa_delete')}</li>
            <li>{t('mobile_legal.privacy_s5_ccpa_correct')}</li>
            <li>{t('mobile_legal.privacy_s5_ccpa_optout')}</li>
            <li>{t('mobile_legal.privacy_s5_ccpa_nondiscrim')}</li>
            <li>{t('mobile_legal.privacy_s5_ccpa_shine')}</li>
          </ul>
          <p className="text-xs font-bold text-slate-600 bg-slate-50 border border-slate-200 rounded-xl p-3 mb-4">
            {t('mobile_legal.privacy_s5_ccpa_sla')} {t('mobile_legal.privacy_s5_body')}
          </p>
          <div className="flex flex-wrap gap-3">
            <Link
              href="/app/delete-account"
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[#DA291C] text-white text-xs font-extrabold hover:bg-red-700 transition-colors"
            >
              <Trash2 size={15} />
              <span>{t('mobile_legal.nav_delete')}</span>
            </Link>
            <a
              href="mailto:support@tacosgavilan.com?subject=California%20Privacy%20Rights%20Request%20-%20Tacos%20Gavilan"
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 text-white text-xs font-extrabold hover:bg-slate-800 transition-colors"
            >
              <Mail size={15} />
              <span>{t('mobile_legal.contact_email_value')}</span>
            </a>
            <Link
              href="/app/support"
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-100 border border-slate-300 text-slate-900 text-xs font-extrabold hover:bg-slate-200 transition-colors"
            >
              <span>{t('mobile_legal.nav_support')}</span>
            </Link>
          </div>
        </section>

        {/* Section 6: CalOPPA, DNT & GPC */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg mb-3">
            <EyeOff size={20} />
            <h2>{t('mobile_legal.privacy_s6_caloppa_title')}</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed mb-3">
            {t('mobile_legal.privacy_s6_caloppa_dnt')}
          </p>
          <p className="text-sm text-slate-700 leading-relaxed">
            {t('mobile_legal.privacy_s6_caloppa_changes')}
          </p>
        </section>

        {/* Section 7: Data Retention, COPPA & Corporate Privacy Contact */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg mb-3">
            <Clock size={20} />
            <h2>{t('mobile_legal.privacy_s7_coppa_title')}</h2>
          </div>
          <div className="space-y-3 text-sm text-slate-700 leading-relaxed">
            <p>{t('mobile_legal.privacy_s7_retention_body')}</p>
            <p>{t('mobile_legal.privacy_s7_coppa_body')}</p>
            <p className="font-semibold text-slate-900 bg-slate-50 border border-slate-200 rounded-xl p-3.5">
              {t('mobile_legal.privacy_s7_contact_body')}
            </p>
          </div>
        </section>

        {/* Section 8: Internal Employee Operational SMS Alerts (CTIA / Toll-Free Compliance) */}
        <section id="sms-alerts" className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm space-y-3">
          <div className="flex items-center gap-2.5 text-[#DA291C] font-black text-lg">
            <Smartphone size={20} />
            <h2>{t('mobile_legal.privacy_s8_sms_title')}</h2>
          </div>
          <p className="text-sm text-slate-700 leading-relaxed">
            {t('mobile_legal.privacy_s8_sms_body')}
          </p>
          <div>
            <Link
              href="/sms-alerts"
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-100 border border-slate-300 text-slate-900 text-xs font-extrabold hover:bg-slate-200 transition-colors"
            >
              <span>{t('bc_sms.public_policy_link')}</span>
            </Link>
          </div>
        </section>
      </div>
    </MobileLegalShell>
  )
}
