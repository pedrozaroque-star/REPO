'use client'

/**
 * @module app/inspecciones/page
 * @description Panel de historial, filtrado, estadísticas y revisión de inspecciones de supervisores para Tacos Gavilan.
 * @businessRules
 * - Muestra métricas totales, promedio de score y conteos por estatus según rol del usuario.
 * - En móvil (< lg) renderiza tarjetas con detalle de supervisor, turno inferido (6:00 AM–4:59 PM AM, 5:00 PM+ PM), duración y acceso a edición.
 * @dataFlow
 * - Supabase (supervisor_inspections, stores, users) -> ChecklistReviewModal / edición.
 * @notes
 * - Agrega alerta visible de error en móvil, paginación internacionalizada y selects de >=16px para evitar zoom automático en iOS Safari.
 */

import { useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import ProtectedRoute, { useAuth } from '@/components/ProtectedRoute'
import ChecklistReviewModal from '@/components/ChecklistReviewModal'
import { getSupabaseClient, formatStoreName } from '@/lib/supabase'
import { clearClientAuthSession } from '@/lib/tablet-cache-cleaner'
import { getEmbeddableImageUrl } from '@/lib/imageUtils'
import SurpriseLoader from '@/components/SurpriseLoader'
import { getStatusColor, canEditChecklist } from '@/lib/checklistPermissions'
import { MessageCircleMore, Edit } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { sortStoresAlphabetically } from '@/lib/store-display'
import { format } from 'date-fns'
import { es, enUS } from 'date-fns/locale'


function InspeccionesContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const openId = searchParams.get('openId') || searchParams.get('id')
  const storeParam = searchParams.get('store') || searchParams.get('storeId')
  const inspectorIdParam = searchParams.get('inspector_id')
  const userParam = searchParams.get('user')
  const startDateParam = searchParams.get('startDate')
  const endDateParam = searchParams.get('endDate')
  const { t, language } = useLanguage()
  const localeObj = language === 'es' ? es : enUS
  const { user } = useAuth()
  const [inspections, setInspections] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [storeFilter, setStoreFilter] = useState(() => storeParam || 'all')
  const [statusFilter, setStatusFilter] = useState('all')
  const [supervisorFilter, setSupervisorFilter] = useState(() => inspectorIdParam || 'all')
  const [startDateFilter, setStartDateFilter] = useState(() => startDateParam || '')
  const [endDateFilter, setEndDateFilter] = useState(() => endDateParam || '')
  const [stores, setStores] = useState<any[]>([])
  const [users, setUsers] = useState<any[]>([])

  // Paginación
  const [currentPage, setCurrentPage] = useState(0)
  const [pageSize, setPageSize] = useState(20)
  const [totalCount, setTotalCount] = useState(0)
  const [stats, setStats] = useState({ total: 0, avgScore: 0, pending: 0, approved: 0 })

  // Modal State
  const [selectedInspection, setSelectedInspection] = useState<any>(null)
  const [isModalOpen, setIsModalOpen] = useState(false)

  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  // Sync URL params if changed dynamically
  useEffect(() => {
    if (storeParam && storeParam !== 'all') setStoreFilter(storeParam)
    if (inspectorIdParam && inspectorIdParam !== 'all') setSupervisorFilter(inspectorIdParam)
    if (startDateParam) setStartDateFilter(startDateParam)
    if (endDateParam) setEndDateFilter(endDateParam)
  }, [storeParam, inspectorIdParam, startDateParam, endDateParam])

  useEffect(() => {
    setCurrentPage(0) // Reset page on filter change
  }, [storeFilter, statusFilter, supervisorFilter, startDateFilter, endDateFilter])

  useEffect(() => {
    if (user) fetchData()
  }, [storeFilter, statusFilter, supervisorFilter, startDateFilter, endDateFilter, user, currentPage])

  const fetchData = async () => {
    try {
      setLoading(true)
      setErrorMsg(null)

      const supabase = await getSupabaseClient()

      const roleLower = user?.role?.toLowerCase()
      const isSingleStoreManager = (roleLower === 'manager' || roleLower === 'gerente') && Boolean(user?.store_id)

      // 1. Obtener tiendas y usuarios para mapeo manual
      const { data: storesList, error: storesListError } = await supabase.from('stores').select('*').order('name', { ascending: true })
      if (storesListError) console.error('❌ Error fetching stores list:', storesListError);

      const { data: usersList, error: usersListError } = await supabase.from('users').select('id, full_name, role')
      if (usersListError) console.error('❌ Error fetching users list:', usersListError);

      const sortedStoresList = sortStoresAlphabetically(storesList || [], (s: any) => s.name)
      setStores(
        isSingleStoreManager
          ? sortedStoresList.filter(s => String(s.id) === String(user?.store_id))
          : sortedStoresList
      )
      setUsers(usersList || [])

      // Resolver storeFilter si viene por nombre en lugar de ID
      let effectiveStoreFilter = storeFilter
      if (effectiveStoreFilter !== 'all' && storesList && storesList.length > 0) {
        const byId = storesList.find(s => String(s.id) === String(effectiveStoreFilter))
        if (!byId) {
          const cleanTarget = formatStoreName(String(effectiveStoreFilter)).toLowerCase().trim()
          const byName = storesList.find(s =>
            s.name?.toLowerCase().trim() === String(effectiveStoreFilter).toLowerCase().trim() ||
            formatStoreName(s.name).toLowerCase().trim() === cleanTarget
          )
          if (byName) {
            effectiveStoreFilter = String(byName.id)
            if (storeFilter !== effectiveStoreFilter) setStoreFilter(effectiveStoreFilter)
          }
        }
      }

      // Resolver supervisorFilter si viene por nombre (?user=...) o ID (?inspector_id=...)
      let effectiveSupervisorFilter = supervisorFilter
      if (effectiveSupervisorFilter === 'all' && userParam && usersList && usersList.length > 0) {
        const cleanUser = userParam.toLowerCase().trim()
        const matchedUser = usersList.find(u =>
          String(u.id) === cleanUser ||
          (u.full_name || '').toLowerCase().trim() === cleanUser ||
          (u.full_name || '').toLowerCase().includes(cleanUser)
        )
        if (matchedUser) {
          effectiveSupervisorFilter = String(matchedUser.id)
          setSupervisorFilter(effectiveSupervisorFilter)
        }
      }

      // 2. Obtener inspecciones básicas (Con Paginación y Filtros en Servidor)
      let query = supabase
        .from('supervisor_inspections')
        .select('*', { count: 'exact' })

      // Restringir rol manager a su propia tienda ANTES de evaluar ?store= / effectiveStoreFilter
      if (isSingleStoreManager) {
        query = query.eq('store_id', user!.store_id)
      } else if (effectiveStoreFilter !== 'all') {
        query = query.eq('store_id', effectiveStoreFilter)
      }

      if (effectiveSupervisorFilter !== 'all') {
        query = query.eq('inspector_id', effectiveSupervisorFilter)
      }

      if (startDateFilter) {
        query = query.gte('inspection_date', startDateFilter)
      }
      if (endDateFilter) {
        query = query.lte('inspection_date', endDateFilter)
      }

      if (statusFilter !== 'all') {
        if (statusFilter === 'aprobado') {
          query = query.in('estatus_admin', ['aprobado', 'cerrado'])
        } else {
          query = query.eq('estatus_admin', statusFilter)
        }
      }

      // Orden y Rango
      const from = currentPage * pageSize
      const to = from + pageSize - 1

      const { data: rawData, error: rawError, count } = await query
        .order('inspection_date', { ascending: false })
        .order('created_at', { ascending: false })
        .range(from, to)

      if (rawError) throw rawError
      setTotalCount(count || 0)

      // 2.5 Obtener Stats Globales (para las tarjetas de arriba)
      let statsQuery = supabase.from('supervisor_inspections').select('overall_score, estatus_admin')
      if (isSingleStoreManager) statsQuery = statsQuery.eq('store_id', user!.store_id)
      else if (effectiveStoreFilter !== 'all') statsQuery = statsQuery.eq('store_id', effectiveStoreFilter)
      if (effectiveSupervisorFilter !== 'all') statsQuery = statsQuery.eq('inspector_id', effectiveSupervisorFilter)
      if (startDateFilter) statsQuery = statsQuery.gte('inspection_date', startDateFilter)
      if (endDateFilter) statsQuery = statsQuery.lte('inspection_date', endDateFilter)

      const { data: statsData } = await statsQuery
      if (statsData) {
        const total = statsData.length
        const avg = total > 0 ? Math.round(statsData.reduce((acc, curr) => acc + (curr.overall_score || 0), 0) / total) : 0
        const pending = statsData.filter(i => (i.estatus_admin || 'pendiente').toLowerCase().trim() === 'pendiente').length
        const approved = statsData.filter(i => {
          const s = (i.estatus_admin || '').toLowerCase().trim()
          return s === 'aprobado' || s === 'cerrado'
        }).length
        setStats({ total, avgScore: avg, pending, approved })
      }

      // 2.6 Verificar comentarios (Chat)
      const inspectionIds = (rawData || []).map(i => i.id)
      let commentCounts: Record<string, number> = {}

      if (inspectionIds.length > 0) {
        const { data: commentsData } = await supabase
          .from('inspection_comments')
          .select('inspection_id')
          .in('inspection_id', inspectionIds)

        if (commentsData) {
          commentsData.forEach((c: any) => {
            commentCounts[c.inspection_id] = (commentCounts[c.inspection_id] || 0) + 1
          })
        }
      }

      // 3. Mapeo manual de datos
      const mapInspectionItem = (item: any) => {
        const store = (storesList || []).find(s => s.id === item.store_id)
        const usr = (usersList || []).find(u => u.id === item.inspector_id)

        return {
          ...item,
          store_name: formatStoreName(store?.name) || 'N/A',
          supervisor_name: usr?.full_name || item.supervisor_name || 'Desconocido',
          checklist_type: 'supervisor',
          checklist_date: item.inspection_date || item.created_at,
          score: item.overall_score,
          photo_urls: item.photos || [],
          has_comments: commentCounts[item.id] > 0
        }
      }

      const mappedData = (rawData || []).map(mapInspectionItem)
      setInspections(mappedData)

      // 4. Auto-abrir modal si existe openId en URL (incluso si no está en la primera página de 20 filas)
      if (openId && !isModalOpen) {
        const targetInPage = mappedData.find(i => String(i.id) === String(openId))
        if (targetInPage) {
          handleRowClick(targetInPage)
        } else {
          let singleInspQuery = supabase
            .from('supervisor_inspections')
            .select('*')
            .eq('id', openId)
          if (isSingleStoreManager) {
            singleInspQuery = singleInspQuery.eq('store_id', user!.store_id)
          }
          const { data: singleInsp } = await singleInspQuery.maybeSingle()
          if (singleInsp) {
            handleRowClick(mapInspectionItem(singleInsp))
          }
        }
      }
    } catch (error: any) {
      console.error('Error fetching data:', error)

      // Manejo específico de error de sesión (JWT Inválido)
      if (error?.code === 'PGRST301' || error?.message?.includes('JWT')) {
        setErrorMsg('Tu sesión ha expirado. Redirigiendo al login...')
        setTimeout(() => {
          clearClientAuthSession({ reason: 'logout', broadcast: false })
          window.location.href = '/login'
        }, 2000)
        return
      }

      setErrorMsg(error.message || t('inspections.alerts.load_error'))
    } finally {
      setLoading(false)
    }
  }

  const handleRowClick = (inspection: any) => {
    setSelectedInspection(inspection)
    setIsModalOpen(true)
  }

  const handleEdit = (item: any, e: any) => {
    e.stopPropagation()
    // Validar permiso usando la helper centralizada
    // Nota: item.inspector_id es el creador de la inspección
    const permission = canEditChecklist(
      item.checklist_date || item.created_at,
      user?.role || '',
      item.inspector_id,
      user?.id || '',
      item.estatus_admin
    )

    if (!permission.canEdit) {
      alert(permission.reason || t('inspections.alerts.no_permission'))
      return
    }

    router.push(`/inspecciones/editar/${item.id}`)
  }

  // Robust date parser to match legacy behavior (avoid Timezone shifts for simple dates)
  const parseChecklistDate = (dateStr: any) => {
    if (!dateStr) return new Date()
    // If YYYY-MM-DD, treat as local noon to avoid timezone shift
    if (typeof dateStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      const [y, m, d] = dateStr.split('-').map(Number)
      return new Date(y, m - 1, d, 12, 0, 0)
    }
    return new Date(dateStr)
  }

  // --- RENDER ---
  if (loading) return <SurpriseLoader />

  return (
    <div className="flex bg-transparent dark:bg-neutral-900 font-sans w-full animate-in fade-in duration-500 relative overflow-hidden min-h-screen">
      <div className="absolute inset-0 opacity-10 dark:opacity-40 pointer-events-none bg-[url('https://www.transparenttextures.com/patterns/cubes.png')]"></div>
      <div className="flex-1 flex flex-col h-full w-full relative">

        {/* 1. STICKY HEADER (Matches Reportes Design) */}
        <div className="bg-white dark:bg-slate-900 border-b border-gray-200 dark:border-slate-800 px-4 md:px-8 py-4 flex flex-col md:flex-row justify-between items-center gap-4 shadow-sm shrink-0">
          <div className="w-full md:w-auto">
            <h1 className="text-xl md:text-2xl font-black text-gray-900 dark:text-white leading-none">{t('inspections.title')}</h1>
            <p className="text-xs font-bold text-gray-400 dark:text-gray-500 mt-1 uppercase tracking-wide">{t('inspections.subtitle')}</p>
          </div>

          <div className="flex items-center gap-3 w-full md:w-auto">
            {/* Maintenance Button - Hidden unless needed */}


            <button
              onClick={() => router.push('/inspecciones/nueva')}
              className="bg-gray-900 dark:bg-red-600 hover:bg-black dark:hover:bg-red-700 text-white px-5 py-2.5 rounded-lg font-bold shadow-lg transition-all flex items-center justify-center gap-2 w-full md:w-auto text-sm"
            >
              <span>+</span> {t('inspections.new_inspection')}
            </button>
          </div>
        </div>

        {/* 2. SCROLLABLE CONTENT (Stats + Filters + List) */}
        <div className="flex-1 overflow-y-auto p-3 md:p-4 space-y-6">

          {errorMsg && (
            <div className="lg:hidden bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/60 text-red-700 dark:text-red-300 px-4 py-3 rounded-xl text-sm font-bold shadow-sm">
              {errorMsg}
            </div>
          )}

          {/* STATS CARDS */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white/90 dark:bg-slate-900/90 backdrop-blur-sm rounded-xl shadow-sm p-4 border border-indigo-100 dark:border-slate-800 border-l-4 border-l-indigo-500 transition-all">
              <p className="text-[10px] font-bold text-gray-400 dark:text-slate-500 uppercase tracking-wider">{t('inspections.stats.total')}</p>
              <p className="text-2xl font-black text-gray-900 dark:text-white mt-0.5">{stats.total}</p>
            </div>
            <div className="bg-white/90 dark:bg-slate-900/90 backdrop-blur-sm rounded-xl shadow-sm p-4 border border-green-100 dark:border-slate-800 border-l-4 border-l-green-500 transition-all">
              <p className="text-[10px] font-bold text-gray-400 dark:text-slate-500 uppercase tracking-wider">{t('inspections.stats.average')}</p>
              <p className="text-2xl font-black text-gray-900 dark:text-white mt-0.5">
                {stats.total > 0 ? `${stats.avgScore}%` : 'N/A'}
              </p>
            </div>
            <div className="bg-white/90 dark:bg-slate-900/90 backdrop-blur-sm rounded-xl shadow-sm p-4 border border-yellow-100 dark:border-slate-800 border-l-4 border-l-yellow-500 transition-all">
              <p className="text-[10px] font-bold text-gray-400 dark:text-slate-500 uppercase tracking-wider">{t('inspections.stats.pending')}</p>
              <p className="text-2xl font-black text-gray-900 dark:text-white mt-0.5">
                {stats.pending}
              </p>
            </div>
            <div className="bg-white/90 dark:bg-slate-900/90 backdrop-blur-sm rounded-xl shadow-sm p-4 border border-blue-100 dark:border-slate-800 border-l-4 border-l-blue-500 transition-all">
              <p className="text-[10px] font-bold text-gray-400 dark:text-slate-500 uppercase tracking-wider">{t('inspections.stats.approved')}</p>
              <p className="text-2xl font-black text-gray-900 dark:text-white mt-0.5">
                {stats.approved}
              </p>
            </div>
          </div>

          {/* FILTERS */}
          <div className="flex flex-col md:flex-row gap-4 justify-between">
            {/* Supervisor & Store Filters (Admin/Auditor only) */}
            {(user?.role === 'admin' || user?.role === 'auditor') && (
              <div className="flex flex-col md:flex-row gap-4">
                <div className="relative group">
                  <select
                    value={storeFilter}
                    onChange={(e) => setStoreFilter(e.target.value)}
                    className="appearance-none bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 text-gray-700 dark:text-slate-300 py-2.5 lg:py-2 pl-4 pr-10 rounded-lg font-bold text-base lg:text-xs min-h-[42px] lg:min-h-0 focus:outline-none focus:ring-2 focus:ring-blue-500 shadow-sm transition-all w-full md:w-56 cursor-pointer"
                  >
                    <option value="all">{t('inspections.filters.all_stores')}</option>
                    {stores.map(s => (
                      <option key={s.id} value={s.id}>{formatStoreName(s.name)}</option>
                    ))}
                  </select>
                  <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center px-2 text-gray-500">
                    <svg className="fill-current h-4 w-4" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path d="M9.293 12.95l.707.707L15.657 8l-1.414-1.414L10 10.828 5.757 6.586 4.343 8z" /></svg>
                  </div>
                </div>

                <div className="relative group">
                  <select
                    value={supervisorFilter}
                    onChange={(e) => setSupervisorFilter(e.target.value)}
                    className="appearance-none bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 text-gray-700 dark:text-slate-300 py-2.5 lg:py-2 pl-4 pr-10 rounded-lg font-bold text-base lg:text-xs min-h-[42px] lg:min-h-0 focus:outline-none focus:ring-2 focus:ring-blue-500 shadow-sm transition-all w-full md:w-56 cursor-pointer"
                  >
                    <option value="all">{t('inspections.filters.all_supervisors')}</option>
                    {users
                      .filter(u => ['supervisor', 'admin', 'auditor'].includes(u.role))
                      .map(u => (
                        <option key={u.id} value={u.id}>{u.full_name}</option>
                      ))
                    }
                  </select>
                  <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center px-2 text-gray-500">
                    <svg className="fill-current h-4 w-4" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path d="M9.293 12.95l.707.707L15.657 8l-1.414-1.414L10 10.828 5.757 6.586 4.343 8z" /></svg>
                  </div>
                </div>

                {(startDateFilter || endDateFilter) && (
                  <div className="flex items-center justify-between gap-2 bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800/60 text-indigo-700 dark:text-indigo-300 px-3 py-1.5 rounded-lg text-xs font-bold">
                    <span>📅 {startDateFilter || '...'} → {endDateFilter || '...'}</span>
                    <button
                      onClick={() => { setStartDateFilter(''); setEndDateFilter('') }}
                      className="ml-1 px-2 py-1 text-indigo-500 hover:text-indigo-800 dark:hover:text-white font-black rounded-md"
                      title={t('common.clear') || 'Clear'}
                    >
                      ✕
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => setStatusFilter('all')}
                className={`px-3.5 py-2 text-xs font-bold rounded-lg transition-all uppercase tracking-wide ${statusFilter === 'all' ? 'bg-gray-800 dark:bg-slate-100 text-white dark:text-slate-900 shadow-md ring-2 ring-gray-800/20 dark:ring-white/30' : 'bg-white dark:bg-slate-800 text-gray-500 dark:text-slate-400 border border-gray-200 dark:border-slate-700 hover:bg-gray-50 dark:hover:bg-slate-700'}`}
              >
                {t('inspections.filters.all')}
              </button>
              <button
                onClick={() => setStatusFilter('pendiente')}
                className={`px-3.5 py-2 text-xs font-bold rounded-lg transition-all uppercase tracking-wide ${statusFilter === 'pendiente' ? 'bg-yellow-400 text-yellow-900 shadow-md ring-2 ring-yellow-500/40' : 'bg-white dark:bg-slate-800 text-gray-500 dark:text-slate-400 border border-gray-200 dark:border-slate-700 hover:bg-yellow-50 dark:hover:bg-yellow-900/30 hover:text-yellow-600 dark:hover:text-yellow-400'}`}
              >
                {t('inspections.filters.pending')}
              </button>
              <button
                onClick={() => setStatusFilter('aprobado')}
                className={`px-3.5 py-2 text-xs font-bold rounded-lg transition-all uppercase tracking-wide ${statusFilter === 'aprobado' ? 'bg-green-500 text-white shadow-md ring-2 ring-green-500/40' : 'bg-white dark:bg-slate-800 text-gray-500 dark:text-slate-400 border border-gray-200 dark:border-slate-700 hover:bg-green-50 dark:hover:bg-green-900/30 hover:text-green-600 dark:hover:text-green-400'}`}
              >
                {t('inspections.filters.approved')}
              </button>
              <button
                onClick={() => setStatusFilter('rechazado')}
                className={`px-3.5 py-2 text-xs font-bold rounded-lg transition-all uppercase tracking-wide ${statusFilter === 'rechazado' ? 'bg-red-500 text-white shadow-md ring-2 ring-red-500/40' : 'bg-white dark:bg-slate-800 text-gray-500 dark:text-slate-400 border border-gray-200 dark:border-slate-700 hover:bg-red-50 dark:hover:bg-red-900/30 hover:text-red-600 dark:hover:text-red-400'}`}
              >
                {t('inspections.filters.rejected')}
              </button>
            </div>
          </div>


          {/* DESKTOP TABLE VIEW (HIDDEN ON MOBILE) */}
          <div className="hidden lg:flex bg-white/90 dark:bg-slate-900/90 backdrop-blur-sm rounded-xl shadow-sm border border-gray-200 dark:border-slate-800 flex-col overflow-hidden transition-all">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse relative">
                <thead className="bg-gray-50 dark:bg-slate-800/50 border-b border-gray-200 dark:border-slate-800 text-base uppercase text-gray-500 dark:text-slate-300 font-bold tracking-wide">
                  <tr>
                    <th className="p-4 pl-6">{t('inspections.table.store')}</th>
                    <th className="p-4">{t('inspections.table.supervisor')}</th>
                    <th className="p-4 text-center">{t('inspections.table.date')}</th>
                    <th className="p-4 text-center">{t('inspections.table.shift')}</th>
                    <th className="p-4 text-center">{t('inspections.table.duration')}</th>
                    <th className="p-4 text-center">{t('inspections.table.score')}</th>
                    <th className="p-4 text-left">{t('inspections.table.status')}</th>
                    <th className="p-4 text-left">{t('inspections.table.reviewed_by')}</th>
                    <th className="p-4 text-center">{t('inspections.table.evidence')}</th>
                    <th className="p-4 text-center">{t('inspections.table.actions')}</th>
                  </tr>
                </thead>
                <tbody className="text-base divide-y divide-gray-100 dark:divide-slate-800">
                  {errorMsg ? (
                    <tr>
                      <td colSpan={9} className="p-8 text-center text-red-500 font-bold">
                        {errorMsg}
                      </td>
                    </tr>
                  ) : inspections.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="p-8 text-center text-gray-400 italic">{t('inspections.list.empty_search')}</td>
                    </tr>
                  ) : (
                    inspections.map((item) => {
                      // Calculate Duration
                      let duration = item.duration || 'N/A'

                      // Si no viene la duración explícita pero hay tiempos, calcularla
                      if (duration === 'N/A' && item.start_time && item.end_time) {
                        try {
                          const startParts = item.start_time.split(':').map(Number)
                          const endParts = item.end_time.split(':').map(Number)
                          if (startParts.length >= 2 && endParts.length >= 2) {
                            const startMinutes = startParts[0] * 60 + startParts[1]
                            const endMinutes = endParts[0] * 60 + endParts[1]
                            let diff = endMinutes - startMinutes
                            if (diff < 0) diff += 24 * 60
                            const hours = Math.floor(diff / 60)
                            const mins = diff % 60
                            duration = hours > 0 ? `${hours}h ${mins}m` : `${mins} min`
                          }
                        } catch (e) { }
                      }

                      // [FIX] Infer shift if missing
                      let displayShift = item.shift
                      if (!displayShift && (item.start_time || item.inspection_time)) {
                        try {
                          const timeStr = item.start_time || item.inspection_time
                          const hour = parseInt(timeStr.split(':')[0], 10)
                          // Logic: Custom Business Hours
                          // AM = 6:00 to 16:59 (5 PM starts PM)
                          displayShift = (hour >= 6 && hour < 17) ? 'AM' : 'PM'
                        } catch (e) { }
                      }

                      return (
                        <tr
                          key={item.id}
                          onClick={() => handleRowClick(item)}
                          className="hover:bg-blue-50/50 dark:hover:bg-slate-800/50 cursor-pointer transition-colors group border-b border-gray-50/50 dark:border-slate-800/50"
                        >
                          <td className="p-4 pl-6 font-black text-gray-900 dark:text-white text-lg">{item.store_name}</td>
                          <td className="p-4 text-gray-600 dark:text-slate-200 text-base font-semibold">{item.supervisor_name}</td>
                          <td className="p-4 text-center text-gray-500 dark:text-slate-400 text-base font-semibold">{format(parseChecklistDate(item.checklist_date), 'dd MMM yyyy', { locale: localeObj })}</td>
                          <td className="p-4 text-center">
                            {displayShift ? (
                              <span className={`px-2.5 py-1 rounded text-base font-black uppercase ${displayShift === 'AM' ? 'bg-yellow-100 dark:bg-yellow-900/30 text-yellow-700 dark:text-yellow-400' : 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400'}`}>
                                {displayShift}
                              </span>
                            ) : (
                              <span className="text-gray-300 dark:text-slate-600 font-bold text-base">-</span>
                            )}
                          </td>
                          <td className="p-4 text-center">
                            <span className="text-sm font-bold text-gray-500 dark:text-slate-300 bg-gray-100 dark:bg-slate-800 px-2 py-1 rounded-full">{duration}</span>
                          </td>
                          <td className="p-4 text-center">
                            <span className={`text-xl font-black ${item.overall_score >= 87 ? 'text-green-600 dark:text-green-400' : 'text-red-500 dark:text-red-400'}`}>
                              {item.overall_score}%
                            </span>
                          </td>
                          <td className="p-4 text-left">
                            <div className="flex items-center justify-start gap-2">
                              <span className={`px-3 py-1 rounded-full text-xs font-black uppercase border tracking-wide ${getStatusColor(item.estatus_admin || 'pendiente')}`}>
                                {t(`status.${(item.estatus_admin || 'pendiente').toLowerCase()}`)}
                              </span>
                              {item.has_comments && (
                                <div className="p-1 text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/20 rounded-full border border-blue-100 dark:border-blue-900/30" title="Hay comentarios">
                                  <MessageCircleMore size={16} strokeWidth={2.5} />
                                </div>
                              )}
                            </div>
                          </td>
                          <td className="p-4 text-left text-sm text-gray-600 dark:text-slate-400">
                            {item.reviso_admin || '-'}
                          </td>
                          <td className="p-4 text-center">
                            {(item.photos && item.photos.length > 0) ? (
                              <div className="flex items-center justify-center">
                                <span className="text-sm font-bold text-gray-600 dark:text-gray-400 bg-gray-100 dark:bg-slate-800 px-3 py-1 rounded-full border border-gray-200 dark:border-slate-700">
                                  {item.photos.length} {t('inspections.table.photos_count')}
                                </span>
                              </div>
                            ) : (
                              <span className="text-gray-300 text-xs font-medium">-</span>
                            )}
                          </td>

                          <td className="p-4 text-center">
                            <button
                              onClick={(e) => handleEdit(item, e)}
                              className="p-2 text-gray-400 dark:text-slate-500 hover:text-indigo-600 dark:hover:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-900/20 rounded-lg transition-colors"
                              title={t('inspections.actions.edit') || "Editar Inspección"}
                            >
                              <Edit size={18} />
                            </button>
                          </td>
                        </tr>
                      )
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* MOBILE CARDS VIEW (VISIBLE ONLY ON MOBILE) */}
          <div className="lg:hidden space-y-4">
            {inspections.map((item) => {
              let mobileDuration = item.duration || ''
              if (!mobileDuration && item.start_time && item.end_time) {
                try {
                  const startParts = item.start_time.split(':').map(Number)
                  const endParts = item.end_time.split(':').map(Number)
                  if (startParts.length >= 2 && endParts.length >= 2) {
                    const startMinutes = startParts[0] * 60 + startParts[1]
                    const endMinutes = endParts[0] * 60 + endParts[1]
                    let diff = endMinutes - startMinutes
                    if (diff < 0) diff += 24 * 60
                    const hours = Math.floor(diff / 60)
                    const mins = diff % 60
                    mobileDuration = hours > 0 ? `${hours}h ${mins}m` : `${mins} min`
                  }
                } catch { }
              }

              let displayShift = item.shift
              if (!displayShift && (item.start_time || item.inspection_time)) {
                try {
                  const timeStr = item.start_time || item.inspection_time
                  const hour = parseInt(timeStr.split(':')[0], 10)
                  displayShift = (hour >= 6 && hour < 17) ? 'AM' : 'PM'
                } catch { }
              }

              return (
                <div
                  key={item.id}
                  onClick={() => handleRowClick(item)}
                  className="bg-white/90 dark:bg-slate-900/90 backdrop-blur-sm rounded-2xl p-4 sm:p-5 shadow-sm border border-gray-200 dark:border-slate-800 active:scale-[0.98] transition-transform cursor-pointer"
                >
                  <div className="flex justify-between items-start gap-3 mb-2">
                    <div className="flex flex-col min-w-0">
                      <h3 className="text-lg font-black text-gray-900 dark:text-white leading-tight truncate">{item.store_name}</h3>
                      {item.supervisor_name && (
                        <span className="text-xs font-bold text-gray-600 dark:text-slate-300 mt-1 truncate">
                          {item.supervisor_name}
                        </span>
                      )}
                      <span className="text-xs sm:text-sm font-bold text-gray-500 dark:text-slate-400 mt-0.5">
                        {format(parseChecklistDate(item.checklist_date), 'dd MMM yyyy', { locale: localeObj })}
                        {mobileDuration ? ` • ${mobileDuration}` : ''}
                      </span>
                    </div>
                    <span className={`text-2xl font-black shrink-0 ${item.overall_score >= 87 ? 'text-green-600 dark:text-green-400' : 'text-red-500 dark:text-red-400'}`}>
                      {item.overall_score}%
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 mt-3 pt-3 border-t border-gray-100 dark:border-slate-800">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`px-3 py-1 rounded-md text-xs font-black uppercase tracking-wide border ${getStatusColor(item.estatus_admin || 'pendiente')}`}>
                        {t(`status.${(item.estatus_admin || 'pendiente').toLowerCase()}`)}
                      </span>
                      {item.has_comments && (
                        <div className="p-1 text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/20 rounded-full border border-blue-100 dark:border-blue-900/30">
                          <MessageCircleMore size={16} strokeWidth={2.5} />
                        </div>
                      )}
                      {displayShift && (
                        <span className={`px-2.5 py-0.5 rounded text-xs font-bold uppercase ${displayShift === 'AM' ? 'bg-yellow-50 dark:bg-yellow-900/30 text-yellow-700 dark:text-yellow-400' : 'bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400'}`}>
                          {displayShift}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2 ml-auto">
                      {item.photos && item.photos.length > 0 && (
                        <div className="flex items-center gap-1">
                          {item.photos.slice(0, 2).map((url: string, idx: number) => (
                            <img
                              key={idx}
                              src={getEmbeddableImageUrl(url)}
                              alt={`Evidence ${idx + 1}`}
                              className="w-8 h-8 object-cover rounded-md border border-gray-200 shadow-sm"
                              referrerPolicy="no-referrer"
                              onError={(e) => { (e.target as HTMLImageElement).style.display = 'none' }}
                            />
                          ))}
                          {item.photos.length > 2 && (
                            <span className="w-8 h-8 rounded-md bg-blue-50 text-blue-600 text-[10px] font-bold flex items-center justify-center border border-blue-100">
                              +{item.photos.length - 2}
                            </span>
                          )}
                        </div>
                      )}

                      <button
                        onClick={(e) => handleEdit(item, e)}
                        aria-label={t('inspections.actions.edit') || 'Editar'}
                        className="min-w-[40px] min-h-[40px] flex items-center justify-center -mr-1 text-gray-500 hover:text-indigo-600 active:bg-indigo-50 dark:active:bg-slate-800 rounded-full transition-colors"
                      >
                        <Edit size={20} />
                      </button>
                    </div>
                  </div>
                </div>
              )
            })}
            {inspections.length === 0 && !loading && !errorMsg && (
              <div className="text-center text-gray-400 py-10 font-bold">{t('inspections.list.empty')}</div>
            )}
          </div>

          {/* PAGINATION CONTROLS */}
          {totalCount > pageSize && (
            <div className="flex flex-col md:flex-row items-center justify-between gap-4 py-5 px-4 bg-white/50 dark:bg-slate-900/50 backdrop-blur-sm rounded-xl border border-gray-200 dark:border-slate-800">
              <div className="text-xs sm:text-sm text-gray-500 dark:text-slate-400 font-medium text-center md:text-left">
                {t('inspections.showing_range')} <span className="font-bold text-gray-900 dark:text-white">{currentPage * pageSize + 1}</span> {t('inspections.range_to')} <span className="font-bold text-gray-900 dark:text-white">{Math.min((currentPage + 1) * pageSize, totalCount)}</span> {t('inspections.range_of')} <span className="font-bold text-gray-900 dark:text-white">{totalCount}</span> {t('inspections.records_label')}
              </div>
              <div className="flex flex-wrap items-center justify-center gap-1.5 sm:gap-2">
                <button
                  onClick={() => setCurrentPage(prev => Math.max(0, prev - 1))}
                  disabled={currentPage === 0}
                  className="px-3 py-2 text-xs sm:text-sm font-bold bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-lg hover:bg-gray-50 dark:hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed transition-all shadow-sm"
                >
                  {t('common.previous') || 'Anterior'}
                </button>
                <div className="flex items-center gap-1">
                  {[...Array(Math.min(5, Math.ceil(totalCount / pageSize)))].map((_, i) => {
                    const totalPages = Math.ceil(totalCount / pageSize)
                    let pageNum = i
                    if (totalPages > 5) {
                      if (currentPage > 2) pageNum = currentPage - 2 + i
                      if (pageNum >= totalPages) pageNum = totalPages - 5 + i
                    }
                    if (pageNum < 0) return null

                    return (
                      <button
                        key={pageNum}
                        onClick={() => setCurrentPage(pageNum)}
                        className={`w-9 h-9 sm:w-10 sm:h-10 flex items-center justify-center rounded-lg text-xs sm:text-sm font-bold transition-all ${currentPage === pageNum ? 'bg-indigo-600 text-white shadow-lg ring-2 ring-indigo-500/30' : 'bg-white dark:bg-slate-800 text-gray-600 dark:text-slate-400 border border-gray-200 dark:border-slate-700 hover:bg-gray-50 dark:hover:bg-slate-700'}`}
                      >
                        {pageNum + 1}
                      </button>
                    )
                  })}
                </div>
                <button
                  onClick={() => setCurrentPage(prev => Math.min(Math.ceil(totalCount / pageSize) - 1, prev + 1))}
                  disabled={currentPage >= Math.ceil(totalCount / pageSize) - 1}
                  className="px-3 py-2 text-xs sm:text-sm font-bold bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-lg hover:bg-gray-50 dark:hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed transition-all shadow-sm"
                >
                  {t('common.next') || 'Siguiente'}
                </button>
              </div>
            </div>
          )}

          <div className="h-20 lg:h-16"></div> {/* Bottom Spacer */}
        </div>

      </div>

      {/* Review Modal */}
      {
        selectedInspection && user && (
          <ChecklistReviewModal
            isOpen={isModalOpen}
            onClose={() => setIsModalOpen(false)}
            checklist={selectedInspection}
            currentUser={{
              id: user?.id || 0,
              name: user?.name || user?.email || 'Usuario',
              email: user?.email || '',
              role: user?.role || 'viewer'
            }}
            onUpdate={fetchData}
          />
        )
      }
    </div >
  )
}

export default function InspeccionesPage() {
  return (
    <ProtectedRoute allowedRoles={['supervisor', 'admin', 'manager', 'auditor']}>
      <InspeccionesContent />
    </ProtectedRoute>
  )
}