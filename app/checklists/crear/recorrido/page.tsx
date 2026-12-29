'use client'

/**
 * @module app/checklists/crear/recorrido/page
 * @description Página de captura del Recorrido Operativo de Tienda de Tacos Gavilan (Gavilán Heritage 1992).
 * @businessRules
 * - Monta `AssistantChecklistForm` unificado (`mode="create"`, `type="recorrido"`, JSONB `v2`).
 * - Elimina el bug de tarjeta `sticky top-0 z-30` encimada en móvil y añade i18n completo ES/EN.
 * @dataFlow
 * - `ProtectedRoute` -> `<AssistantChecklistForm mode="create" type="recorrido" />` -> `assistant_checklists`.
 * @notes
 * - [2026-12-29] Reescrita sin `.checklist-container` ni solapamiento sticky.
 */

import ProtectedRoute from '@/components/ProtectedRoute'
import AssistantChecklistForm from '@/components/checklists/AssistantChecklistForm'

export default function RecorridoChecklistPage() {
    return (
        <ProtectedRoute>
            <div className="min-h-screen bg-[#FAF8F4] dark:bg-[#141210] -mx-4 -my-4 px-3 py-3 sm:mx-0 sm:my-0 sm:px-0 sm:py-0">
                <AssistantChecklistForm mode="create" type="recorrido" />
            </div>
        </ProtectedRoute>
    )
}
