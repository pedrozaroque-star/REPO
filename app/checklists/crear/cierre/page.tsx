'use client'

/**
 * @module app/checklists/crear/cierre/page
 * @description Página de captura del Checklist de Cierre Nocturno (`46` tareas) de Tacos Gavilan (Gavilán Heritage 1992).
 * @businessRules
 * - Monta `AssistantChecklistForm` unificado (`mode="create"`, `type="cierre"`, JSONB `v2` por `question.id`).
 * - Elimina la colisión silenciosa de las 2 preguntas duplicadas (`Coladeras` / `Botes de basura`) y preselecciona turno `PM`.
 * @dataFlow
 * - `ProtectedRoute` -> `<AssistantChecklistForm mode="create" type="cierre" />` -> `assistant_checklists`.
 * @notes
 * - [2026-12-29] Reescrita sin `.checklist-container` ni `alert()`.
 */

import ProtectedRoute from '@/components/ProtectedRoute'
import AssistantChecklistForm from '@/components/checklists/AssistantChecklistForm'

export default function CierreChecklistPage() {
    return (
        <ProtectedRoute>
            <div className="min-h-screen bg-[#FAF8F4] dark:bg-[#141210] -mx-4 -my-4 px-3 py-3 sm:mx-0 sm:my-0 sm:px-0 sm:py-0">
                <AssistantChecklistForm mode="create" type="cierre" />
            </div>
        </ProtectedRoute>
    )
}
