'use client'

/**
 * @module app/checklists/crear/apertura/page
 * @description Página de captura del Checklist de Apertura Matutina de Tacos Gavilan (Gavilán Heritage 1992).
 * @businessRules
 * - Monta `AssistantChecklistForm` unificado (`mode="create"`, `type="apertura"`, JSONB `v2`, turno default `AM`).
 * - Corrige la notificación a managers buscando `store.code` (string) en `users.store_scope` en lugar de `store_id` numérico.
 * @dataFlow
 * - `ProtectedRoute` -> `<AssistantChecklistForm mode="create" type="apertura" />` -> `assistant_checklists` + `notifications`.
 * @notes
 * - [2026-12-29] Reescrita sin `.checklist-container` ni `alert()`.
 */

import ProtectedRoute from '@/components/ProtectedRoute'
import AssistantChecklistForm from '@/components/checklists/AssistantChecklistForm'

export default function AperturaChecklistPage() {
    return (
        <ProtectedRoute>
            <div className="min-h-screen bg-[#FAF8F4] dark:bg-[#141210] -mx-4 -my-4 px-3 py-3 sm:mx-0 sm:my-0 sm:px-0 sm:py-0">
                <AssistantChecklistForm mode="create" type="apertura" />
            </div>
        </ProtectedRoute>
    )
}
