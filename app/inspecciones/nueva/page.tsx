'use client'

/**
 * @module app/inspecciones/nueva/page
 * @description Página de creación de una nueva inspección de supervisor para sucursales activas de Tacos Gavilan.
 * @businessRules
 * - Acceso exclusivo para `admin`, `supervisor` y `regional_manager` vía `ProtectedRoute`.
 * - Carga únicamente las 15 sucursales activas (`is_active = true`, excluyendo Bodega Central `id = 99`),
 *   ordenadas alfabéticamente (A–Z) con nombres limpios sin `#`.
 * - Soporta pre-selección de sucursal mediante query param `?storeId=<id>` (ej. desde Cobertura de Ruta o `SupervisorAutoTracker`).
 * @dataFlow
 * - Supabase (`stores` columnas escalares explícitas) + `?storeId` -> `InspectionForm` (`POST /api/inspections/submit`).
 * @notes
 * - Cero `SELECT *`; incluye manejo de errores de red con botón Reintentar y compatibilidad completa Dark Mode (`dark:*`).
 */

import { Suspense, useCallback, useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { AlertTriangle, ArrowLeft, RefreshCw } from 'lucide-react'
import ProtectedRoute, { useAuth } from '@/components/ProtectedRoute'
import InspectionForm from '@/components/inspections/InspectionForm'
import { getSupabaseClient } from '@/lib/supabase'
import { sortStoresAlphabetically } from '@/lib/store-display'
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

const ALLOWED_CREATE_ROLES = ['admin', 'administrador', 'supervisor', 'regional_manager']

function NuevaInspeccionContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { user } = useAuth()
  const { t } = useLanguage()

  const rawStoreId = searchParams.get('storeId') || searchParams.get('store') || ''
  const initialStoreId = /^\d+$/.test(rawStoreId.trim()) ? rawStoreId.trim() : undefined

  const [stores, setStores] = useState<ActiveStoreRow[]>([])
  const [loading, setLoading] = useState(true)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const fetchStores = useCallback(async () => {
    setLoading(true)
    setErrorMsg(null)
    try {
      const supabase = await getSupabaseClient()
      const { data, error } = await supabase
        .from('stores')
        .select('id, name, code, latitude, longitude, supervisor_id, is_active, has_drive_thru')
        .eq('is_active', true)
        .neq('id', 99)
        .order('name', { ascending: true })

      if (error) throw error

      const normalized: ActiveStoreRow[] = (data || [])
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

      setStores(sortStoresAlphabetically(normalized, (s) => s.name))
    } catch (err: any) {
      console.error('Error loading active stores for new inspection:', err)
      setErrorMsg(err?.message || t('inspections.alerts.network_error'))
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    fetchStores()
  }, [fetchStores])

  if (loading) return <SurpriseLoader />

  if (errorMsg) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4 py-10 bg-slate-50 dark:bg-slate-950">
        <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-sm text-center space-y-4">
          <div className="mx-auto w-12 h-12 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 flex items-center justify-center text-red-600 dark:text-red-400">
            <AlertTriangle className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <h2 className="text-lg font-bold text-slate-900 dark:text-white">
              {t('inspections.alerts.load_error')}
            </h2>
            <p className="text-sm text-slate-600 dark:text-slate-400">{errorMsg}</p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2.5 pt-2">
            <button
              type="button"
              onClick={() => fetchStores()}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-bold shadow-sm transition-colors cursor-pointer"
            >
              <RefreshCw className="w-4 h-4" />
              <span>{t('inspections.filters.refresh')}</span>
            </button>
            <button
              type="button"
              onClick={() => router.push('/inspecciones')}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-sm font-semibold border border-slate-300 dark:border-slate-700 transition-colors cursor-pointer"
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
      <div className="flex-1 overflow-x-clip">
        <InspectionForm user={user} stores={stores} initialStoreId={initialStoreId} />
      </div>
    </div>
  )
}

export default function NuevaInspeccionPage() {
  return (
    <ProtectedRoute allowedRoles={ALLOWED_CREATE_ROLES}>
      <Suspense fallback={<SurpriseLoader />}>
        <NuevaInspeccionContent />
      </Suspense>
    </ProtectedRoute>
  )
}
