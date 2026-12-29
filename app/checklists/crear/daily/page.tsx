'use client'

/**
 * @module app/checklists/crear/daily/page
 * @description Página de captura del Daily Checklist operativo de Tacos Gavilan (Gavilán Heritage 1992).
 * @businessRules
 * - Monta `AssistantChecklistForm` unificado (`mode="create"`, `type="daily"`, JSONB `v2`).
 * - Auto-detecta sucursal, fecha laboral (`06:00 AM LA`), turno (`AM`/`PM` corte `05:00 PM LA`), hora y usuario.
 * @dataFlow
 * - `ProtectedRoute` -> `<AssistantChecklistForm mode="create" type="daily" />` -> `assistant_checklists`.
 * @notes
 * - [2026-12-29] Reescrita sin `.checklist-container` ni `alert()`.
 */

import ProtectedRoute from '@/components/ProtectedRoute'
import AssistantChecklistForm from '@/components/checklists/AssistantChecklistForm'

export default function DailyChecklistPage() {
    return (
        <ProtectedRoute>
            <div className="min-h-screen bg-[#FAF8F4] dark:bg-[#141210] -mx-4 -my-4 px-3 py-3 sm:mx-0 sm:my-0 sm:px-0 sm:py-0">
                <AssistantChecklistForm mode="create" type="daily" />
            </div>
        </ProtectedRoute>
    )
}
