/**
 * @module app/app/support/page
 * @description Página pública oficial de Soporte al Cliente, Preguntas Frecuentes, Alérgenos/ADA
 * y Directorio de las 15 Sucursales de Tacos Gavilan (`/app/support`).
 *
 * @businessRules
 * - Consume directamente la fuente canónica `V2_STORES` y `getStoreStatusInLA` de
 *   `components/customer-app-v2/data/stores.ts` (cero catálogos duplicados) con estado
 *   ABIERTO/CERRADO y 7 días festivos oficiales en vivo (Hora del Pacífico).
 * - Todos los enlaces "Ordenar en Línea" apuntan al portal verificado de DoorDash Storefront
 *   (`https://order.online/store/.../?hideModal=true&pickup=true`) integrado con Toast POS.
 * - Cumple con nomenclatura canónica de clientes (`formatCustomerStoreName`) para #5, #6 y #7 en Los Ángeles.
 * - Incluye las 6 Preguntas Frecuentes de `V2LegalSupportModal.tsx`, sección anclada `#allergens-accessibility`
 *   (FDA FASTER Act + 2,000 calorías + ADA Título III / California Unruh Act / WCAG 2.1 AA) y dirección
 *   corporativa (`5182 Malabar Street, Vernon, CA 90058`).
 *
 * @dataFlow
 * - Importa `V2_STORES`, `getStoreStatusInLA` (`stores.ts`), `formatCustomerStoreName` (`customer-store-names.ts`) y `useLanguage()`.
 *
 * @notes
 * - Ruta pública accesible con `HTTP 200` sin requerir sesión administrativa.
 */

'use client'

import React, { useEffect, useMemo, useState } from 'react'
import {
  PhoneCall,
  MapPin,
  Clock,
  ExternalLink,
  HelpCircle,
  ChevronDown,
  ChevronUp,
  Search,
  Mail,
  Building2,
  AlertTriangle,
  Accessibility,
} from 'lucide-react'
import MobileLegalShell from '@/components/mobile-legal/MobileLegalShell'
import { useLanguage } from '@/lib/i18n'
import {
  formatCustomerStoreName,
  getCustomerStoreCrossStreets,
} from '@/lib/customer-store-names'
import { sortStoresAlphabetically } from '@/lib/store-display'
import { V2_STORES, getStoreStatusInLA } from '@/components/customer-app-v2/data/stores'

const FAQ_KEYS = [1, 2, 3, 4, 5, 6] as const

function normalizeSearchText(val: string): string {
  return val
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

export default function MobileSupportPage(): React.JSX.Element {
  const { language, t } = useLanguage()
  const custLang: 'es' | 'en' = language === 'en' ? 'en' : 'es'

  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  const [branchSearch, setBranchSearch] = useState('')
  const [expandedFaq, setExpandedFaq] = useState<number | null>(1)

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])

  const nowDate = useMemo(() => new Date(nowMs), [nowMs])

  const filteredBranches = useMemo(() => {
    const sorted = sortStoresAlphabetically(V2_STORES, (b) =>
      formatCustomerStoreName(b.id, custLang)
    )
    const q = normalizeSearchText(branchSearch)
    if (!q) return sorted
    return sorted.filter((b) => {
      const hay = normalizeSearchText(
        [
          formatCustomerStoreName(b.id, custLang),
          getCustomerStoreCrossStreets(b.id, custLang) || b.crossStreets,
          b.address,
          b.cityTitle,
          b.phone,
          b.zipCode,
        ].join(' ')
      )
      return hay.includes(q)
    })
  }, [branchSearch, custLang])

  return (
    <MobileLegalShell
      title={t('mobile_legal.support_title')}
      subtitle={t('mobile_legal.support_subtitle')}
    >
      <div className="space-y-8">
        {/* Help Banner + Corporate Contact */}
        <section className="bg-amber-50 border border-amber-200 rounded-2xl p-6 shadow-sm space-y-3">
          <div className="flex items-center gap-2.5 text-amber-900 font-black text-lg">
            <HelpCircle size={20} />
            <h2>{t('mobile_legal.support_help_card_title')}</h2>
          </div>
          <p className="text-sm text-amber-950 leading-relaxed">
            {t('mobile_legal.support_help_card_body')}
          </p>
          <div className="flex flex-wrap items-center gap-3 pt-1">
            <a
              href="mailto:support@tacosgavilan.com?subject=Customer%20Support%20-%20Tacos%20Gavilan%20App"
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#DA291C] hover:bg-red-700 text-white text-xs font-extrabold transition-colors"
            >
              <Mail size={14} />
              <span>{t('mobile_legal.contact_email_value')}</span>
            </a>
            <span className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white border border-amber-200 text-xs font-bold text-slate-700">
              <Building2 size={14} className="text-amber-700" />
              <span>{t('mobile_legal.corporate_address_value')}</span>
            </span>
          </div>
        </section>

        {/* FAQs Accordion (1:1 parity with Native V2LegalSupportModal) */}
        <section className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm space-y-3">
          <h2 className="text-lg font-black text-slate-900">
            {t('mobile_legal.support_faqs_title')}
          </h2>
          <div className="divide-y divide-slate-200 border border-slate-200 rounded-xl overflow-hidden">
            {FAQ_KEYS.map((idx) => {
              const isOpen = expandedFaq === idx
              return (
                <div key={idx} className="bg-white">
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => setExpandedFaq(isOpen ? null : idx)}
                    className="w-full px-4 py-3.5 text-left flex items-center justify-between gap-3 hover:bg-slate-50 transition-colors cursor-pointer"
                  >
                    <span className="text-sm font-extrabold text-slate-900">
                      {t(`mobile_legal.support_faq_${idx}_q`)}
                    </span>
                    {isOpen ? (
                      <ChevronUp size={16} className="text-[#DA291C] shrink-0" />
                    ) : (
                      <ChevronDown size={16} className="text-slate-500 shrink-0" />
                    )}
                  </button>
                  {isOpen && (
                    <div className="px-4 pb-4 text-sm text-slate-700 leading-relaxed bg-slate-50/70">
                      {t(`mobile_legal.support_faq_${idx}_a`)}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </section>

        {/* Branch Search + 15 Verified Branches Grid */}
        <section className="space-y-4">
          <div className="relative max-w-md">
            <Search
              size={15}
              className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400"
            />
            <input
              type="search"
              value={branchSearch}
              onChange={(e) => setBranchSearch(e.target.value)}
              placeholder={t('mobile_legal.support_search_placeholder')}
              aria-label={t('mobile_legal.support_search_placeholder')}
              className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-white border border-slate-300 text-sm font-semibold text-slate-900 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-[#DA291C]"
            />
          </div>

          {filteredBranches.length === 0 ? (
            <div className="p-6 rounded-2xl bg-white border border-slate-200 text-sm font-semibold text-slate-600 text-center">
              {t('mobile_legal.support_search_empty')}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {filteredBranches.map((branch) => {
                const digits = branch.phone.replace(/\D/g, '')
                const telHref = digits.length === 10 ? `tel:+1${digits}` : `tel:${digits}`
                const displayTitle = formatCustomerStoreName(branch.id, custLang) || branch.cityTitle
                const subCross = ![5, 6, 7].includes(branch.id)
                  ? getCustomerStoreCrossStreets(branch.id, custLang) || branch.crossStreets
                  : null
                const liveStatus = getStoreStatusInLA(branch, custLang, nowDate)
                const verifiedOrderUrl = `${branch.toastOrderingUrl.replace(/\/+$/, '')}/?hideModal=true&pickup=true`

                return (
                  <div
                    key={branch.id}
                    className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm flex flex-col justify-between gap-4"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2 mb-2">
                        <div>
                          <h3 className="text-base font-black text-slate-900 leading-tight">
                            {displayTitle}
                          </h3>
                          {subCross && (
                            <p className="text-xs font-extrabold text-amber-700 font-sans tracking-wide mt-0.5">
                              {subCross}
                            </p>
                          )}
                        </div>
                        <span
                          className={`shrink-0 px-2.5 py-1 rounded-full text-[11px] font-black border ${
                            liveStatus.isOpen
                              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                              : 'bg-amber-50 text-amber-800 border-amber-200'
                          }`}
                        >
                          ● {liveStatus.badgeText}
                        </span>
                      </div>

                      <div className="space-y-1.5 text-xs text-slate-600">
                        <div className="flex items-start gap-2">
                          <MapPin size={14} className="text-[#DA291C] shrink-0 mt-0.5" />
                          <span>{branch.address}</span>
                        </div>
                        <div className="flex items-start gap-2">
                          <Clock size={14} className="text-amber-600 shrink-0 mt-0.5" />
                          <span className="font-semibold text-slate-700">
                            {custLang === 'en' ? branch.hoursEn : branch.hoursEs}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-slate-100">
                      <a
                        href={telHref}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-extrabold transition-colors"
                      >
                        <PhoneCall size={13} />
                        <span>
                          {t('mobile_legal.support_call_btn')} {branch.phone}
                        </span>
                      </a>

                      <a
                        href={verifiedOrderUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#DA291C] hover:bg-red-700 text-white text-xs font-extrabold transition-colors"
                      >
                        <span>{t('mobile_legal.support_order_btn')}</span>
                        <ExternalLink size={13} />
                      </a>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>

        {/* Anchored Allergens (FDA FASTER Act) & Digital Accessibility (ADA / Unruh Act) */}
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
        </section>
      </div>
    </MobileLegalShell>
  )
}
