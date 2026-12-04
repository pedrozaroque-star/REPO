'use client'

/**
 * @module app/admin/plantillas/page
 * @description Catálogo administrativo de plantillas dinámicas de checklists, inspecciones,
 *              evaluaciones y encuestas para Tacos Gavilan bajo el estándar visual nativo SM TEG.
 * @businessRules
 * - Protegido estrictamente por `ProtectedRoute` (`admin` / `administrador`).
 * - Cumple `.agents/rules/server-db-protection.md`: proyección explícita de columnas escalares.
 * - Muestra métricas reales por plantilla: secciones, preguntas activas/inactivas, distribución de
 *   políticas de foto (`always`, `rotating`, `on_finding`) y preguntas exclusivas de Drive-Thru.
 * @dataFlow
 * - `getSupabaseClient()` (`templates`, `template_sections`, `template_questions` columnas escalares)
 *   -> catálogo filtrable SM TEG -> `/admin/plantillas/[id]`.
 * @notes
 * - [2026-12-03] Modernizado al estándar SM TEG (cabecera blanca + ícono rojo, Dark Mode real, avisos inline
 *   sin diálogos nativos, proyección escalar estricta, botón CTA corporativo rojo y resumen en vivo de la matriz de fotos rotativas).
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import {
  AlertTriangle,
  Camera,
  Car,
  CheckCircle2,
  ClipboardCheck,
  Edit,
  FileText,
  Layers,
  RefreshCw,
  Search,
  Shuffle,
  X,
} from 'lucide-react'
import ProtectedRoute from '@/components/ProtectedRoute'
import SurpriseLoader from '@/components/SurpriseLoader'
import { getSupabaseClient } from '@/lib/supabase'
import { getTranslatedTemplate } from '@/lib/checklist-translations'
import { useLanguage } from '@/lib/i18n'

interface TemplateRow {
  id: number
  code: string
  title: string
  description: string | null
  type: string
  active: boolean
  created_at: string
}

interface TemplateStats {
  sections: number
  activeQuestions: number
  inactiveQuestions: number
  alwaysPhotos: number
  rotatingPhotos: number
  onFindingPhotos: number
  driveThruQuestions: number
}

const ALLOWED_ADMIN_ROLES = ['admin', 'administrador']

function TemplatesCatalogContent() {
  const { t, language } = useLanguage()
  const isEn = language === 'en'
  const tx = useCallback((es: string, en: string) => (isEn ? en : es), [isEn])

  const [templates, setTemplates] = useState<TemplateRow[]>([])
  const [statsByTemplateId, setStatsByTemplateId] = useState<Record<number, TemplateStats>>({})
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [searchTerm, setSearchTerm] = useState('')
  const [typeFilter, setTypeFilter] = useState<string>('all')

  const fetchTemplates = useCallback(
    async (isManualRefresh = false) => {
      if (isManualRefresh) setRefreshing(true)
      else setLoading(true)
      setErrorMsg(null)

      try {
        const supabase = await getSupabaseClient()

        // 1. Templates (explicit scalar projection)
        const { data: tplData, error: tplErr } = await supabase
          .from('templates')
          .select('id, code, title, description, type, active, created_at')
          .order('title', { ascending: true })
          .order('id', { ascending: true })

        if (tplErr) throw tplErr

        const rows: TemplateRow[] = (tplData || []).map((row: any) => ({
          id: Number(row.id),
          code: String(row.code || ''),
          title: String(row.title || ''),
          description: row.description ? String(row.description) : null,
          type: String(row.type || 'standard'),
          active: row.active !== false,
          created_at: String(row.created_at || ''),
        }))
        setTemplates(rows)

        if (rows.length === 0) {
          setStatsByTemplateId({})
          return
        }

        // 2. Sections & Questions counts (explicit scalar columns, bounded)
        const templateIds = rows.map((r) => r.id)
        const { data: secData, error: secErr } = await supabase
          .from('template_sections')
          .select('id, template_id')
          .in('template_id', templateIds)
          .order('id', { ascending: true })

        if (secErr) throw secErr

        const sectionToTemplate = new Map<number, number>()
        const statsMap: Record<number, TemplateStats> = {}
        for (const id of templateIds) {
          statsMap[id] = {
            sections: 0,
            activeQuestions: 0,
            inactiveQuestions: 0,
            alwaysPhotos: 0,
            rotatingPhotos: 0,
            onFindingPhotos: 0,
            driveThruQuestions: 0,
          }
        }

        const sectionIds: number[] = []
        for (const sec of secData || []) {
          const sid = Number(sec.id)
          const tid = Number(sec.template_id)
          sectionToTemplate.set(sid, tid)
          sectionIds.push(sid)
          if (statsMap[tid]) statsMap[tid].sections += 1
        }

        if (sectionIds.length > 0) {
          // Chunk .in() to <= 150 items per server-db-protection.md
          for (let i = 0; i < sectionIds.length; i += 150) {
            const chunk = sectionIds.slice(i, i + 150)
            const { data: qData, error: qErr } = await supabase
              .from('template_questions')
              .select('id, section_id, active, required_photo, photo_policy, applies_only_drivethru')
              .in('section_id', chunk)

            if (qErr) throw qErr

            for (const q of qData || []) {
              const tid = sectionToTemplate.get(Number(q.section_id))
              if (!tid || !statsMap[tid]) continue
              const bucket = statsMap[tid]
              if (q.active === false) {
                bucket.inactiveQuestions += 1
                continue
              }
              bucket.activeQuestions += 1
              const policy = String(q.photo_policy || (q.required_photo ? 'always' : 'optional')).toLowerCase()
              if (policy === 'always') bucket.alwaysPhotos += 1
              else if (policy === 'rotating') bucket.rotatingPhotos += 1
              else if (policy === 'on_finding') bucket.onFindingPhotos += 1
              if (q.applies_only_drivethru) bucket.driveThruQuestions += 1
            }
          }
        }

        setStatsByTemplateId(statsMap)
      } catch (err: any) {
        console.error('Error loading templates:', err)
        setErrorMsg(
          err?.message ||
            tx(
              'No se pudieron cargar las plantillas. Verifica tu conexión e intenta nuevamente.',
              'Could not load templates. Check your connection and try again.'
            )
        )
      } finally {
        setLoading(false)
        setRefreshing(false)
      }
    },
    [tx]
  )

  useEffect(() => {
    fetchTemplates(false)
  }, [fetchTemplates])

  const filteredTemplates = useMemo(() => {
    const q = searchTerm.trim().toLowerCase()
    return templates.filter((tpl) => {
      if (typeFilter !== 'all' && tpl.type !== typeFilter) return false
      if (!q) return true
      const localized = getTranslatedTemplate(tpl.code, tpl.title, isEn ? 'en' : 'es').toLowerCase()
      return (
        tpl.title.toLowerCase().includes(q) ||
        localized.includes(q) ||
        tpl.code.toLowerCase().includes(q) ||
        (tpl.description || '').toLowerCase().includes(q)
      )
    })
  }, [templates, searchTerm, typeFilter, isEn])

  const getTypeBadge = (type: string) => {
    switch (type) {
      case 'inspection':
        return {
          label: tx('Inspección', 'Inspection'),
          cls: 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-900/60',
        }
      case 'standard':
        return {
          label: tx('Operativo', 'Operational'),
          cls: 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-900/60',
        }
      case 'feedback':
        return {
          label: tx('Encuesta', 'Feedback'),
          cls: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900/60',
        }
      case 'evaluation':
        return {
          label: tx('Evaluación', 'Evaluation'),
          cls: 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900/60',
        }
      default:
        return {
          label: type,
          cls: 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
        }
    }
  }

  if (loading) return <SurpriseLoader fullScreen message={tx('Cargando plantillas...', 'Loading templates...')} />

  return (
    <div className="w-full min-w-0 font-sans">
      <div className="max-w-7xl mx-auto px-3 sm:px-4 lg:px-0 py-3 lg:py-0 pb-6 space-y-4 sm:space-y-5">
        {/* Cabecera limpia SM TEG */}
        <header className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3 sm:gap-4 border-b border-slate-200 dark:border-slate-800 pb-4 sm:pb-5">
          <div className="flex items-start gap-3">
            <span className="p-2 sm:p-2.5 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 rounded-xl border border-red-200 dark:border-red-900/60 shadow-2xs shrink-0 mt-0.5">
              <FileText className="w-5 h-5" />
            </span>
            <div className="min-w-0">
              <h1 className="text-lg sm:text-xl md:text-2xl font-bold tracking-tight text-slate-900 dark:text-white leading-tight">
                {tx('Editor de Plantillas y Preguntas', 'Templates & Questions Manager')}
              </h1>
              <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-0.5">
                {tx(
                  'Administra secciones, textos bilingües (ES/EN), políticas de fotos rotativas y reglas de Drive-Thru de Tacos Gavilan.',
                  'Manage sections, bilingual text (ES/EN), rotating photo policies, and Drive-Thru rules for Tacos Gavilan.'
                )}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 w-full lg:w-auto shrink-0">
            <Link
              href="/inspecciones"
              className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs sm:text-sm font-semibold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors"
            >
              <ClipboardCheck className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
              <span className="truncate">{tx('Ver Inspecciones', 'View Inspections')}</span>
            </Link>

            <button
              type="button"
              onClick={() => fetchTemplates(true)}
              disabled={refreshing}
              className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60 text-slate-700 dark:text-slate-200 text-xs sm:text-sm font-semibold border border-slate-300 dark:border-slate-700 shadow-2xs transition-colors cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0 ${refreshing ? 'animate-spin' : ''}`} />
              <span>{t('common.refresh')}</span>
            </button>
          </div>
        </header>

        {/* Error Inline Banner */}
        {errorMsg && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/70 text-red-700 dark:text-red-300 px-4 py-3 rounded-xl text-sm font-semibold">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
            <button
              type="button"
              onClick={() => fetchTemplates(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 text-xs font-bold hover:bg-red-50 dark:hover:bg-red-950/60 transition-colors cursor-pointer self-start sm:self-auto"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>{tx('Reintentar', 'Retry')}</span>
            </button>
          </div>
        )}

        {/* Barra de filtros blanca SM TEG */}
        <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder={tx('Buscar plantilla por nombre o código...', 'Search template by name or code...')}
              className="w-full pl-9 pr-8 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-medium focus:outline-none focus:ring-2 focus:ring-red-500"
            />
            {searchTerm && (
              <button
                type="button"
                onClick={() => setSearchTerm('')}
                aria-label={t('common.clear')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5 sm:flex-wrap">
            {(
              [
                { id: 'all', label: tx('Todas', 'All') },
                { id: 'inspection', label: tx('Inspección', 'Inspection') },
                { id: 'standard', label: tx('Operativos', 'Operational') },
                { id: 'evaluation', label: tx('Evaluación', 'Evaluation') },
                { id: 'feedback', label: tx('Encuesta', 'Feedback') },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setTypeFilter(opt.id)}
                className={`shrink-0 min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors cursor-pointer whitespace-nowrap ${
                  typeFilter === opt.id
                    ? 'bg-red-600 text-white border-red-600 shadow-2xs'
                    : 'bg-white dark:bg-slate-950 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </section>

        {/* Grid de plantillas */}
        {filteredTemplates.length === 0 ? (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 py-14 px-4 text-center space-y-2 shadow-2xs">
            <Search className="w-10 h-10 text-slate-300 dark:text-slate-600 mx-auto" />
            <p className="text-slate-800 dark:text-slate-200 font-bold text-sm">
              {tx('No se encontraron plantillas', 'No templates found')}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {tx('Ajusta la búsqueda o el filtro de tipo.', 'Adjust your search or type filter.')}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {filteredTemplates.map((tpl) => {
              const badge = getTypeBadge(tpl.type)
              const st = statsByTemplateId[tpl.id] || {
                sections: 0,
                activeQuestions: 0,
                inactiveQuestions: 0,
                alwaysPhotos: 0,
                rotatingPhotos: 0,
                onFindingPhotos: 0,
                driveThruQuestions: 0,
              }
              const displayTitle = getTranslatedTemplate(tpl.code, tpl.title, isEn ? 'en' : 'es')
              const isSupervisorTemplate = tpl.code === 'supervisor_inspection_v1'

              return (
                <article
                  key={tpl.id}
                  className={`bg-white dark:bg-slate-900 rounded-2xl border shadow-2xs flex flex-col justify-between transition-all hover:border-slate-300 dark:hover:border-slate-700 ${
                    isSupervisorTemplate
                      ? 'border-slate-200 dark:border-slate-800 border-l-4 border-l-red-600'
                      : 'border-slate-200 dark:border-slate-800'
                  }`}
                >
                  <div className="p-5 space-y-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${badge.cls}`}>
                        {badge.label}
                      </span>

                      {tpl.active ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                          <CheckCircle2 className="w-3 h-3" />
                          {tx('Activa', 'Active')}
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700">
                          {tx('Inactiva', 'Inactive')}
                        </span>
                      )}
                    </div>

                    <div>
                      <h2 className="text-base font-bold text-slate-900 dark:text-white leading-snug">
                        {displayTitle}
                      </h2>
                      <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400 mt-1">
                        {tpl.code}
                      </p>
                      {tpl.description && (
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1.5 line-clamp-2">
                          {tpl.description}
                        </p>
                      )}
                    </div>

                    {/* Métricas de secciones, preguntas y fotos */}
                    <div className="grid grid-cols-2 gap-2 pt-1">
                      <div className="bg-slate-50 dark:bg-slate-800/60 rounded-xl px-3 py-2">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1">
                          <Layers className="w-3 h-3" />
                          {tx('Secciones', 'Sections')}
                        </span>
                        <span className="text-base font-bold text-slate-900 dark:text-white tabular-nums">
                          {st.sections}
                        </span>
                      </div>

                      <div className="bg-slate-50 dark:bg-slate-800/60 rounded-xl px-3 py-2">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1">
                          <ClipboardCheck className="w-3 h-3" />
                          {tx('Preguntas', 'Questions')}
                        </span>
                        <div className="flex items-baseline gap-1.5">
                          <span className="text-base font-bold text-slate-900 dark:text-white tabular-nums">
                            {st.activeQuestions}
                          </span>
                          {st.inactiveQuestions > 0 && (
                            <span className="text-[10px] font-semibold text-slate-400 dark:text-slate-500 tabular-nums">
                              (+{st.inactiveQuestions} {tx('inact.', 'off')})
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Badges de fotos y Drive-Thru */}
                    {(st.alwaysPhotos > 0 ||
                      st.rotatingPhotos > 0 ||
                      st.onFindingPhotos > 0 ||
                      st.driveThruQuestions > 0) && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        {st.alwaysPhotos > 0 && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-900/60 tabular-nums">
                            <Camera className="w-3 h-3" />
                            {st.alwaysPhotos} {tx('Fijas', 'Fixed')}
                          </span>
                        )}
                        {st.rotatingPhotos > 0 && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-900/60 tabular-nums">
                            <Shuffle className="w-3 h-3" />
                            {st.rotatingPhotos} {tx('Rotativas', 'Rotating')}
                          </span>
                        )}
                        {st.onFindingPhotos > 0 && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-900/60 tabular-nums">
                            <AlertTriangle className="w-3 h-3" />
                            {st.onFindingPhotos} {tx('En hallazgo', 'On finding')}
                          </span>
                        )}
                        {st.driveThruQuestions > 0 && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-bold bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-900/60 tabular-nums">
                            <Car className="w-3 h-3" />
                            {st.driveThruQuestions} DT
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="px-5 pb-5 pt-2">
                    <Link
                      href={`/admin/plantillas/${tpl.id}`}
                      className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-bold shadow-2xs transition-colors"
                    >
                      <Edit className="w-4 h-4" />
                      <span>{tx('Editar Preguntas y Fotos', 'Edit Questions & Photos')}</span>
                    </Link>
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

export default function TemplatesPage() {
  return (
    <ProtectedRoute allowedRoles={ALLOWED_ADMIN_ROLES}>
      <TemplatesCatalogContent />
    </ProtectedRoute>
  )
}
