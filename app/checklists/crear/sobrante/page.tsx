'use client'

/**
 * @module app/checklists/crear/sobrante/page
 * @description Página de captura del Reporte de Sobrante (`≤ 2 Lbs`) de Tacos Gavilan (Gavilán Heritage 1992).
 * @businessRules
 * - Monta `AssistantChecklistForm` unificado (`mode="create"`, `type="sobrante"`, JSONB `v2`).
 * - Calcula puntaje real consistente (`≤ 2 Lbs` excluyendo `N/A`), elimina el bug de `score: 100` hardcodeado y preserva `0 Lbs`.
 * @dataFlow
 * - `ProtectedRoute` -> `<AssistantChecklistForm mode="create" type="sobrante" />` -> `assistant_checklists`.
 * @notes
 * - [2026-12-29] Reescrita sin `.checklist-container`, con presets rápidos `0 · 0.5 · 1 · 1.5 · 2` y `N/A`.
 */

import ProtectedRoute from '@/components/ProtectedRoute'
import AssistantChecklistForm from '@/components/checklists/AssistantChecklistForm'

export default function SobranteChecklistPage() {
    return (
        <ProtectedRoute>
            <div className="min-h-screen bg-[#FAF8F4] dark:bg-[#141210] -mx-4 -my-4 px-3 py-3 sm:mx-0 sm:my-0 sm:px-0 sm:py-0">
                <AssistantChecklistForm mode="create" type="sobrante" />
            </div>
        </ProtectedRoute>
    )
}
