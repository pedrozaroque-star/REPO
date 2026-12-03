'use client'

/**
 * @module app/inspecciones/editar/[id]/page
 * @description Edición segura de inspecciones de supervisor existentes para Tacos Gavilan con validación
 *              RBAC del servidor y regla de ventana de jornada laboral (`America/Los_Angeles`, 6:00 AM).
 * @businessRules
 * - Acceso exclusivo para `admin`, `supervisor` y `regional_manager` vía `ProtectedRoute`.
 * - `admin` puede editar cualquier inspección incluso rechazada o de fechas pasadas (sin exigir GPS físico).
 * - `supervisor` únicamente puede editar sus propias inspecciones dentro de la jornada laboral vigente
 *   o cuando la inspección fue marcada `'rechazado'`.
 * - Carga el detalle desde `GET /api/inspections/[id]` (con headers autenticados) y el catálogo de
 *   15 sucursales activas sin `SELECT *`.
 * @dataFlow
 * - `GET /api/inspections/[id]` + Supabase (`stores` escalares activas) -> `canEditChecklist()` -> `InspectionForm`.
 * @notes
 * - Estándar visual SM TEG limpio con soporte completo Dark Mode (`dark:*`) y manejo de errores con Reintentar.
 */

import { useCallback, useEffect, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { ArrowLeft, RefreshCw, ShieldAlert } from 'lucide-react'
import ProtectedRoute, { useAuth } from '@/components/ProtectedRoute'
import InspectionForm from '@/components/inspections/InspectionForm'
import { getSupabaseClient } from '@/lib/supabase'
import { sortStoresAlphabetically } from '@/lib/store-display'
import { canEditChecklist } from '@/lib/checklistPermissions'
import { getInspectionRoleCapabilities } from '@/lib/inspection-helpers'
import SurpriseLoader from '@/components/SurpriseLoader'
import { useLanguage } from '@/lib/i18n'

interface ActiveStoreRow {
  id: string
  name: string
  code?: string
  latitude?: number
  longitude?: number
  supervisor_id?: number | null
  has_drive_thru?: boolean | null
}

const ALLOWED_EDIT_ROLES = ['admin', 'administrador', 'supervisor', 'regional_manager']

function buildAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (typeof window !== 'undefined') {
    const token = window.localStorage.getItem('teg_token')
    if (token) headers['Authorization'] = `Bearer ${token}`
  }
  return headers
}

function EditarInspeccionContent() {
  const params = useParams()
  const id = Array.isArray(params?.id) ? params.id[0] : params?.id
  const router = useRouter()
  const { t } = useLanguage()
  const { user } = useAuth()

  const [inspection, setInspection] = useState<any>(null)
  const [stores, setStores] = useState<ActiveStoreRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [canRetry, setCanRetry] = useState(false)

  const fetchData = useCallback(async () => {
    if (!user || !id) return
    setLoading(true)
    setError('')
    setCanRetry(false)

    try {
      const supabase = await getSupabaseClient()
      const [storesRes, detailRes] = await Promise.all([
        supabase
          .from('stores')
          .select('id, name, code, latitude, longitude, supervisor_id, is_active, has_drive_thru')
          .eq('is_active', true)
          .neq('id', 99)
          .order('name', { ascending: true }),
        fetch(`/api/inspections/${encodeURIComponent(String(id))}`, {
          method: 'GET',
          credentials: 'include',
          headers: buildAuthHeaders(),
          signal: AbortSignal.timeout(20_000),
        }),
      ])

      if (storesRes.error) {
        throw new Error(storesRes.error.message || t('inspections.alerts.load_error'))
      }

      const normalizedStores: ActiveStoreRow[] = (storesRes.data || [])
        .filter((s: any) => Number(s.id) !== 99 && !/bodega/i.test(String(s.name || '')))
        .map((s: any) => ({
          id: String(s.id),
          name: String(s.name || ''),
          code: s.code || undefined,
          latitude: typeof s.latitude === 'number' ? s.latitude : s.latitude != null ? Number(s.latitude) : undefined,
          longitude: typeof s.longitude === 'number' ? s.longitude : s.longitude != null ? Number(s.longitude) : undefined,
          supervisor_id: s.supervisor_id != null ? Number(s.supervisor_id) : null,
          has_drive_thru:
            typeof s.has_drive_thru === 'boolean'
              ? s.has_drive_thru
              : s.has_drive_thru != null
                ? Boolean(s.has_drive_thru)
                : null,
        }))

      setStores(sortStoresAlphabetically(normalizedStores, (s) => s.name))

      const payload = await detailRes.json().catch(() => ({}))
      if (!detailRes.ok) {
        if (detailRes.status === 404) {
          throw new Error(t('inspections.not_found'))
        }
        if (detailRes.status === 403) {
          throw new Error(payload?.error || t('inspections.alerts.no_permission'))
        }
        setCanRetry(true)
        throw new Error(payload?.error || t('inspections.alerts.load_error'))
      }

      const item = payload?.inspection
      if (!item) {
        throw new Error(t('inspections.not_found'))
      }

      const caps = getInspectionRoleCapabilities(user)
      // Admin siempre puede editar (incluyendo rechazadas o fechas pasadas)
      if (caps.normalizedRole !== 'admin') {
        const apiCanEdit = payload?.permissions?.canEdit !== false
        const dateToCheck = item.inspection_date || item.created_at
        const permissions = canEditChecklist(
          dateToCheck,
          user.role,
          item.inspector_id,
          user.id,
          item.estatus_admin
        )
        if (!apiCanEdit || !permissions.canEdit) {
          throw new Error(permissions.reason || t('inspections.alerts.no_permission'))
        }
      }

      setInspection(item)
    } catch (err: any) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        setCanRetry(true)
        setError(t('inspections.timeout_error'))
      } else {
        setError(err?.message || t('inspections.alerts.load_error'))
      }
    } finally {
      setLoading(false)
    }
  }, [user, id, t])

  useEffect(() => {
    if (user && id) fetchData()
  }, [user, id, fetchData])

  if (loading) return <SurpriseLoader />

  if (error) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4 py-10 bg-slate-50 dark:bg-slate-950">
        <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 sm:p-8 shadow-sm text-center space-y-4">
          <div className="mx-auto w-14 h-14 rounded-2xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 flex items-center justify-center text-red-600 dark:text-red-400">
            <ShieldAlert className="w-7 h-7" />
          </div>
          <div className="space-y-1.5">
            <h2 className="text-xl font-bold text-slate-900 dark:text-white">
              {t('inspections.edit.error_title')}
            </h2>
            <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">{error}</p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2.5 pt-2">
            {canRetry && (
              <button
                type="button"
                onClick={() => fetchData()}
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-bold shadow-sm transition-colors cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
                <span>{t('inspections.filters.refresh')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => router.push('/inspecciones')}
              className={`inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-sm font-bold transition-colors cursor-pointer ${
                canRetry
                  ? 'bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700'
                  : 'bg-red-600 hover:bg-red-700 text-white shadow-sm'
              }`}
            >
              <ArrowLeft className="w-4 h-4" />
              <span>{t('inspections.edit.error_back')}</span>
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-h-screen bg-slate-50 dark:bg-slate-950">
      <div className="flex-1 p-0 lg:p-6 overflow-x-clip">
        <InspectionForm user={user} initialData={inspection} stores={stores} />
      </div>
    </div>
  )
}

export default function EditarInspeccionPage() {
  return (
    <ProtectedRoute allowedRoles={ALLOWED_EDIT_ROLES}>
      <EditarInspeccionContent />
    </ProtectedRoute>
  )
}
