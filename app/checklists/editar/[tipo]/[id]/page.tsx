'use client'

/**
 * @module app/checklists/editar/[tipo]/[id]/page
 * @description Pantalla universal para editar checklists operativos existentes de asistentes y gerentes.
 * @businessRules
 * - Valida permisos de edición estrictos según rol y ventana de tiempo mediante `canEditChecklist`.
 * - Respeta la regla de jornada laboral (6:00 AM a 5:59 AM) para edición en el mismo turno o corrección de rechazo.
 * - Los 6 checklists de asistente (`temperaturas`, `daily`, `sobrante`, `recorrido`, `cierre`, `apertura`)
 *   renderizan los nuevos formularios Heritage 1992 (`TemperatureLogForm` / `AssistantChecklistForm`) SIN `.checklist-container`.
 * - `manager` conserva `ChecklistForm` con `.checklist-container` intacto.
 * - Cumple protección DB: proyección explícita de columnas escalares por tabla (cero `SELECT *`).
 * @dataFlow
 * - Supabase (`assistant_checklists` o `manager_checklists`) -> Formulario correspondiente en modo `edit`.
 * @notes
 * - [2026-12-29] Extendido para montar `AssistantChecklistForm mode="edit"` en los 5 checklists restantes sin overrides legacy.
 */

import { useEffect, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'

import ProtectedRoute, { useAuth } from '@/components/ProtectedRoute'
import { canEditChecklist } from '@/lib/checklistPermissions'
import { getSupabaseClient } from '@/lib/supabase'
import ChecklistForm from '@/components/checklists/ChecklistForm'
import TemperatureLogForm from '@/components/checklists/TemperatureLogForm'
import AssistantChecklistForm from '@/components/checklists/AssistantChecklistForm'
import type { AssistantChecklistKind } from '@/lib/assistant-checklist-helpers'
import SurpriseLoader from '@/components/SurpriseLoader'
import '@/app/checklists/checklists.css'

const ASSISTANT_EDIT_COLUMNS =
  'id, checklist_type, store_id, user_id, user_name, created_by, checklist_date, shift, start_time, end_time, answers, score, comments, photos, photo_urls, estatus_manager, estatus_supervisor, estatus_admin, created_at'

const MANAGER_EDIT_COLUMNS =
  'id, store_id, user_id, manager_name, created_by, checklist_date, shift, start_time, end_time, answers, score, comments, photo_urls, estatus_supervisor, estatus_admin, created_at'

const ASSISTANT_KINDS = new Set<AssistantChecklistKind>([
  'daily',
  'sobrante',
  'recorrido',
  'cierre',
  'apertura',
])

function EditChecklistContent() {
  const params = useParams()
  const router = useRouter()
  const { user } = useAuth()
  const [checklist, setChecklist] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const tipo = params?.tipo as string
  const id = params?.id as string

  useEffect(() => {
    if (user && id) fetchChecklist()
  }, [user, id, tipo])

  const fetchChecklist = async () => {
    try {
      if (!user) return
      const supabase = await getSupabaseClient()

      const isManager = tipo === 'manager'
      const { data, error } = isManager
        ? await supabase
            .from('manager_checklists')
            .select(MANAGER_EDIT_COLUMNS)
            .eq('id', id)
            .single()
        : await supabase
            .from('assistant_checklists')
            .select(ASSISTANT_EDIT_COLUMNS)
            .eq('id', id)
            .single()

      if (error || !data) throw new Error('Checklist no encontrado')

      const row = data as Record<string, any>
      const dateToCheck = row.checklist_date || row.created_at
      const statusToCheck = isManager ? row.estatus_supervisor : row.estatus_manager
      const perms = canEditChecklist(dateToCheck, user.role, row.user_id, user.id, statusToCheck)

      if (!perms.canEdit) throw new Error(perms.reason)

      setChecklist(row)
    } catch (e: any) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  if (loading) return <SurpriseLoader fullScreen />

  if (error) return (
    <div className="flex min-h-screen">
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
        <h2 className="text-2xl font-bold text-red-600 mb-2">Acceso Denegado</h2>
        <p className="text-gray-600 mb-4">{error}</p>
        <button onClick={() => router.push('/checklists')} className="text-blue-600 hover:underline">Volver</button>
      </div>
    </div>
  )

  if (tipo === 'temperaturas') {
    return (
      <div className="min-h-screen bg-[#FAF8F4] dark:bg-[#141210] px-3 py-4 sm:px-6 lg:px-8">
        <TemperatureLogForm
          mode="edit"
          initialData={checklist}
          onBack={() => router.back()}
        />
      </div>
    )
  }

  if (ASSISTANT_KINDS.has(tipo as AssistantChecklistKind)) {
    return (
      <div className="min-h-screen bg-[#FAF8F4] dark:bg-[#141210] px-3 py-4 sm:px-6 lg:px-8">
        <AssistantChecklistForm
          mode="edit"
          type={tipo as AssistantChecklistKind}
          initialData={checklist}
          onBack={() => router.back()}
        />
      </div>
    )
  }

  // Manager checklists keep legacy ChecklistForm intact
  return (
    <div className="flex min-h-screen font-sans text-gray-900 checklist-container">
      <div className="flex-1 p-3 sm:p-6 lg:p-8">
        <div className="max-w-4xl mx-auto">
          <button onClick={() => router.back()} className="mb-6 text-sm font-bold text-gray-500 hover:text-gray-900 flex items-center gap-2">
            ← Volver al listado
          </button>

          <ChecklistForm
            user={user}
            initialData={checklist}
            type={tipo}
          />
        </div>
      </div>
    </div>
  )
}

export default function EditChecklistPage() {
  return <ProtectedRoute><EditChecklistContent /></ProtectedRoute>
}
