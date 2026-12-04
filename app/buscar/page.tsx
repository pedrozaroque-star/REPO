'use client'

/**
 * @module app/buscar/page
 * @description Buscador global unificado de Tacos Gavilan (sucursales, usuarios, inspecciones de supervisor,
 *              feedbacks y checklists operativos) bajo estándar visual nativo SM TEG y soporte bilingüe ES/EN.
 * @businessRules
 * - Protegido por `ProtectedRoute` (acceso exclusivo a personal autenticado).
 * - Filtra realmente todos los orígenes por el término buscado (`safeQ` / `GET /api/inspections?search=...`),
 *   respetando RBAC, alcance territorial y proyección escalar (cero `SELECT *`).
 * - Enlaza cada inspección directamente a `/inspecciones?openId=<id>` y formatea fechas en zona horaria
 *   `America/Los_Angeles` vía `formatInspectionDate()` sin corrimiento UTC `-1 día`.
 * @dataFlow
 * - Query param `?q=` -> `GET /api/inspections?search=...` + `fetchWithAuth` PostgREST (columnas explícitas) -> UI.
 * @notes
 * - [2026-12-03] Corregido bug crítico donde `supervisor_inspections`, `customer_feedback` y `assistant_checklists`
 *   ignoraban el término buscado, usaban `SELECT *` y sufrían bug UTC `-1 día` en `toLocaleDateString()`.
 */

import { Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import {
  CheckSquare,
  ClipboardCheck,
  MessageSquare,
  Search,
  Store,
  Users,
} from 'lucide-react'
import ProtectedRoute from '@/components/ProtectedRoute'
import SurpriseLoader from '@/components/SurpriseLoader'
import { fetchWithAuth, formatStoreName } from '@/lib/supabase'
import { sortStoresAlphabetically } from '@/lib/store-display'
import { formatInspectionDate, getInspectionScoreStyles } from '@/lib/inspection-helpers'
import { useLanguage } from '@/lib/i18n'

interface SearchResultsState {
  stores: any[]
  users: any[]
  inspections: any[]
  feedbacks: any[]
  checklists: any[]
}

function buildApiAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (typeof window !== 'undefined') {
    const token = window.localStorage.getItem('teg_token')
    if (token) headers['Authorization'] = `Bearer ${token}`
  }
  return headers
}

function BuscarContent() {
  const searchParams = useSearchParams()
  const initialQuery = searchParams.get('q') || ''
  const { language } = useLanguage()
  const isEn = language === 'en'

  const [query, setQuery] = useState(initialQuery)
  const [results, setResults] = useState<SearchResultsState>({
    stores: [],
    users: [],
    inspections: [],
    feedbacks: [],
    checklists: [],
  })
  const [loading, setLoading] = useState(false)
  const [searched, setSearched] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  const handleSearch = useCallback(async (overrideQuery?: string) => {
    const rawTerm = (overrideQuery !== undefined ? overrideQuery : query).trim()
    if (!rawTerm) return

    if (abortRef.current) abortRef.current.abort()
    const controller = new AbortController()
    abortRef.current = controller

    setLoading(true)
    setSearched(true)
    setErrorMsg(null)

    try {
      const url = process.env.NEXT_PUBLIC_SUPABASE_URL
      const safeQ = encodeURIComponent(rawTerm.replace(/[(),*]/g, ''))

      // 1. Buscar en tiendas (columnas escalares explícitas, sin SELECT *)
      const storesPromise = fetchWithAuth(
        `${url}/rest/v1/stores?select=id,name,address,city,code&is_active=eq.true&or=(name.ilike.*${safeQ}*,city.ilike.*${safeQ}*,code.ilike.*${safeQ}*)&limit=10`,
        { signal: controller.signal }
      )
        .then((r) => (r.ok ? r.json() : []))
        .catch(() => [])

      // 2. Buscar en usuarios (columnas explícitas seguras)
      const usersPromise = fetchWithAuth(
        `${url}/rest/v1/users?select=id,full_name,email,role,store_id,store_scope,is_active&or=(full_name.ilike.*${safeQ}*,email.ilike.*${safeQ}*)&limit=10`,
        { signal: controller.signal }
      )
        .then((r) => (r.ok ? r.json() : []))
        .catch(() => [])

      // 3. Buscar en inspecciones vía endpoint autenticado (RBAC + alcance + filtro real + sin SELECT *)
      const inspPromise = fetch(
        `/api/inspections?search=${encodeURIComponent(rawTerm)}&scope=all&page=1&pageSize=10`,
        {
          method: 'GET',
          credentials: 'include',
          headers: buildApiAuthHeaders(),
          signal: controller.signal,
        }
      )
        .then((r) => (r.ok ? r.json() : { items: [] }))
        .then((d) => (Array.isArray(d?.items) ? d.items : []))
        .catch(() => [])

      // 4. Buscar en feedbacks (columnas no sensibles + filtro real por cliente/comentarios)
      const feedbacksPromise = fetchWithAuth(
        `${url}/rest/v1/customer_feedback?select=id,store_id,submission_date,customer_name,nps_score,comments,stores(name)&or=(customer_name.ilike.*${safeQ}*,comments.ilike.*${safeQ}*)&order=submission_date.desc&limit=10`,
        { signal: controller.signal }
      )
        .then((r) => (r.ok ? r.json() : []))
        .catch(() => [])

      // 5. Buscar en checklists (columnas escalares explícitas + filtro por tipo/turno)
      const checklistsPromise = fetchWithAuth(
        `${url}/rest/v1/assistant_checklists?select=id,store_id,checklist_type,shift,submission_date,stores(name)&or=(checklist_type.ilike.*${safeQ}*,shift.ilike.*${safeQ}*)&order=submission_date.desc&limit=10`,
        { signal: controller.signal }
      )
        .then((r) => (r.ok ? r.json() : []))
        .catch(() => [])

      const [stores, users, inspections, feedbacks, checklists] = await Promise.all([
        storesPromise,
        usersPromise,
        inspPromise,
        feedbacksPromise,
        checklistsPromise,
      ])

      if (controller.signal.aborted) return

      setResults({
        stores: sortStoresAlphabetically(Array.isArray(stores) ? stores : []),
        users: Array.isArray(users) ? users : [],
        inspections: Array.isArray(inspections) ? inspections : [],
        feedbacks: Array.isArray(feedbacks) ? feedbacks : [],
        checklists: Array.isArray(checklists) ? checklists : [],
      })
    } catch (err: any) {
      if (err?.name === 'AbortError') return
      console.error('Global search error:', err)
      setErrorMsg(
        isEn
          ? 'Could not complete the search. Please try again.'
          : 'No se pudo completar la búsqueda. Intenta nuevamente.'
      )
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false)
      }
    }
  }, [query, isEn])

  useEffect(() => {
    if (initialQuery.trim()) {
      handleSearch(initialQuery)
    }
    return () => {
      if (abortRef.current) abortRef.current.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const totalResults =
    results.stores.length +
    results.users.length +
    results.inspections.length +
    results.feedbacks.length +
    results.checklists.length

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 pb-24 font-sans overflow-x-clip">
      <main className="max-w-5xl mx-auto px-3 sm:px-6 py-6 space-y-6">
        {/* Cabecera limpia SM TEG */}
        <div className="flex items-start gap-3.5 border-b border-slate-200 dark:border-slate-800 pb-5">
          <span className="p-2.5 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 rounded-xl border border-red-200 dark:border-red-900/60 shadow-2xs shrink-0 mt-0.5">
            <Search className="w-5 h-5" />
          </span>
          <div>
            <h1 className="text-xl md:text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
              {isEn ? 'Global Search' : 'Búsqueda Global'}
            </h1>
            <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
              {isEn
                ? 'Search across Tacos Gavilan branches, team members, supervisor inspections, feedback, and checklists.'
                : 'Busca en sucursales, usuarios, inspecciones de supervisores, comentarios y checklists de Tacos Gavilan.'}
            </p>
          </div>
        </div>

        {/* Barra de búsqueda blanca SM TEG */}
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs">
          <div className="flex flex-col sm:flex-row gap-3">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                placeholder={
                  isEn
                    ? 'Branches, users, inspections, notes...'
                    : 'Sucursales, usuarios, inspecciones, notas...'
                }
                className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 text-base sm:text-sm font-medium focus:outline-none focus:ring-2 focus:ring-red-500"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
              />
            </div>
            <button
              type="button"
              onClick={() => handleSearch()}
              disabled={loading || !query.trim()}
              className="inline-flex items-center justify-center gap-2 px-6 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-sm font-bold shadow-sm transition-colors cursor-pointer"
            >
              {loading ? (
                <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
              ) : (
                <>
                  <Search className="w-4 h-4" />
                  <span>{isEn ? 'Search' : 'Buscar'}</span>
                </>
              )}
            </button>
          </div>
        </div>

        {errorMsg && (
          <div className="bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/60 text-red-700 dark:text-red-300 px-4 py-3 rounded-xl text-sm font-semibold">
            {errorMsg}
          </div>
        )}

        {/* Cargando búsqueda */}
        {loading && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs">
            <SurpriseLoader size="md" message={isEn ? 'Searching...' : 'Buscando...'} />
          </div>
        )}

        {/* Resultados */}
        {searched && !loading && (
          <div className="space-y-5">
            {totalResults === 0 ? (
              <div className="text-center py-14 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs px-4">
                <Search className="w-10 h-10 text-slate-300 dark:text-slate-600 mx-auto mb-3" />
                <p className="text-slate-700 dark:text-slate-300 font-semibold text-sm">
                  {isEn
                    ? `No results found for "${query.trim()}"`
                    : `No se encontraron resultados para "${query.trim()}"`}
                </p>
              </div>
            ) : (
              <>
                <div className="bg-white dark:bg-slate-900 rounded-xl px-4 py-3 border border-slate-200 dark:border-slate-800 shadow-2xs">
                  <p className="text-sm text-slate-700 dark:text-slate-300 font-semibold">
                    {isEn ? (
                      <>
                        Found <span className="text-red-600 dark:text-red-400 font-bold">{totalResults}</span> results
                      </>
                    ) : (
                      <>
                        Se encontraron <span className="text-red-600 dark:text-red-400 font-bold">{totalResults}</span> resultados
                      </>
                    )}
                  </p>
                </div>

                {/* Inspecciones */}
                {results.inspections.length > 0 && (
                  <section className="bg-white dark:bg-slate-900 rounded-2xl p-5 border border-slate-200 dark:border-slate-800 shadow-2xs">
                    <h2 className="text-base font-bold text-slate-900 dark:text-white mb-3.5 flex items-center gap-2">
                      <ClipboardCheck className="w-4 h-4 text-red-600 dark:text-red-400" />
                      <span>
                        {isEn ? 'Supervisor Inspections' : 'Inspecciones de Supervisor'} ({results.inspections.length})
                      </span>
                    </h2>
                    <div className="space-y-2.5">
                      {results.inspections.map((insp: any) => {
                        const scoreStyle = getInspectionScoreStyles(insp.overall_score)
                        return (
                          <Link
                            key={insp.id}
                            href={`/inspecciones?openId=${insp.id}`}
                            className="flex items-center justify-between gap-3 p-3.5 bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl border border-slate-200/70 dark:border-slate-700/60 transition-colors group"
                          >
                            <div className="min-w-0">
                              <p className="font-bold text-slate-900 dark:text-white group-hover:text-red-600 dark:group-hover:text-red-400 transition-colors truncate">
                                {formatStoreName(insp.store_name)}
                              </p>
                              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                                {formatInspectionDate(insp.inspection_date, language)}
                                {insp.shift ? ` • ${insp.shift}` : ''}
                                {insp.supervisor_display_name || insp.supervisor_name
                                  ? ` • ${insp.supervisor_display_name || insp.supervisor_name}`
                                  : ''}
                              </p>
                            </div>
                            <span
                              className={`shrink-0 px-2.5 py-1 rounded-lg border text-xs font-bold tabular-nums ${scoreStyle.badgeClass}`}
                            >
                              {insp.overall_score !== null && insp.overall_score !== undefined
                                ? `${insp.overall_score}%`
                                : 'N/A'}
                            </span>
                          </Link>
                        )
                      })}
                    </div>
                  </section>
                )}

                {/* Sucursales */}
                {results.stores.length > 0 && (
                  <section className="bg-white dark:bg-slate-900 rounded-2xl p-5 border border-slate-200 dark:border-slate-800 shadow-2xs">
                    <h2 className="text-base font-bold text-slate-900 dark:text-white mb-3.5 flex items-center gap-2">
                      <Store className="w-4 h-4 text-red-600 dark:text-red-400" />
                      <span>
                        {isEn ? 'Branches' : 'Sucursales'} ({results.stores.length})
                      </span>
                    </h2>
                    <div className="space-y-2.5">
                      {results.stores.map((store: any) => (
                        <Link
                          key={store.id}
                          href="/tiendas"
                          className="block p-3.5 bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl border border-slate-200/70 dark:border-slate-700/60 transition-colors group"
                        >
                          <p className="font-bold text-slate-900 dark:text-white group-hover:text-red-600 dark:group-hover:text-red-400 transition-colors">
                            {formatStoreName(store.name)}
                          </p>
                          {(store.address || store.city) && (
                            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                              {[store.address, store.city].filter(Boolean).join(', ')}
                            </p>
                          )}
                        </Link>
                      ))}
                    </div>
                  </section>
                )}

                {/* Usuarios */}
                {results.users.length > 0 && (
                  <section className="bg-white dark:bg-slate-900 rounded-2xl p-5 border border-slate-200 dark:border-slate-800 shadow-2xs">
                    <h2 className="text-base font-bold text-slate-900 dark:text-white mb-3.5 flex items-center gap-2">
                      <Users className="w-4 h-4 text-red-600 dark:text-red-400" />
                      <span>
                        {isEn ? 'Users' : 'Usuarios'} ({results.users.length})
                      </span>
                    </h2>
                    <div className="space-y-2.5">
                      {results.users.map((u: any) => (
                        <Link
                          key={u.id}
                          href="/usuarios"
                          className="block p-3.5 bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl border border-slate-200/70 dark:border-slate-700/60 transition-colors group"
                        >
                          <p className="font-bold text-slate-900 dark:text-white group-hover:text-red-600 dark:group-hover:text-red-400 transition-colors">
                            {u.full_name}
                          </p>
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            {u.email} • {u.role}
                          </p>
                        </Link>
                      ))}
                    </div>
                  </section>
                )}

                {/* Feedbacks */}
                {results.feedbacks.length > 0 && (
                  <section className="bg-white dark:bg-slate-900 rounded-2xl p-5 border border-slate-200 dark:border-slate-800 shadow-2xs">
                    <h2 className="text-base font-bold text-slate-900 dark:text-white mb-3.5 flex items-center gap-2">
                      <MessageSquare className="w-4 h-4 text-red-600 dark:text-red-400" />
                      <span>
                        {isEn ? 'Customer Feedback' : 'Feedback de Clientes'} ({results.feedbacks.length})
                      </span>
                    </h2>
                    <div className="space-y-2.5">
                      {results.feedbacks.map((fb: any) => (
                        <Link
                          key={fb.id}
                          href="/feedback"
                          className="block p-3.5 bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl border border-slate-200/70 dark:border-slate-700/60 transition-colors group"
                        >
                          <p className="font-bold text-slate-900 dark:text-white group-hover:text-red-600 dark:group-hover:text-red-400 transition-colors">
                            {formatStoreName(fb.stores?.name)} — NPS: {fb.nps_score ?? '—'}
                          </p>
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            {formatInspectionDate(fb.submission_date, language)}
                            {fb.customer_name ? ` • ${fb.customer_name}` : ''}
                          </p>
                        </Link>
                      ))}
                    </div>
                  </section>
                )}

                {/* Checklists */}
                {results.checklists.length > 0 && (
                  <section className="bg-white dark:bg-slate-900 rounded-2xl p-5 border border-slate-200 dark:border-slate-800 shadow-2xs">
                    <h2 className="text-base font-bold text-slate-900 dark:text-white mb-3.5 flex items-center gap-2">
                      <CheckSquare className="w-4 h-4 text-red-600 dark:text-red-400" />
                      <span>Checklists ({results.checklists.length})</span>
                    </h2>
                    <div className="space-y-2.5">
                      {results.checklists.map((check: any) => (
                        <Link
                          key={check.id}
                          href="/checklists"
                          className="block p-3.5 bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl border border-slate-200/70 dark:border-slate-700/60 transition-colors group"
                        >
                          <p className="font-bold text-slate-900 dark:text-white group-hover:text-red-600 dark:group-hover:text-red-400 transition-colors">
                            {formatStoreName(check.stores?.name)} — {check.checklist_type}
                          </p>
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            {formatInspectionDate(check.submission_date, language)}
                            {check.shift ? ` • ${check.shift}` : ''}
                          </p>
                        </Link>
                      ))}
                    </div>
                  </section>
                )}
              </>
            )}
          </div>
        )}

        {!searched && (
          <div className="text-center py-16 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs px-4">
            <Search className="w-10 h-10 text-slate-300 dark:text-slate-600 mx-auto mb-3" />
            <p className="text-slate-500 dark:text-slate-400 font-semibold text-sm">
              {isEn ? 'Type a keyword to start searching.' : 'Escribe un término para comenzar a buscar.'}
            </p>
          </div>
        )}
      </main>
    </div>
  )
}

export default function BuscarPage() {
  return (
    <ProtectedRoute>
      <Suspense fallback={<SurpriseLoader fullScreen />}>
        <BuscarContent />
      </Suspense>
    </ProtectedRoute>
  )
}
