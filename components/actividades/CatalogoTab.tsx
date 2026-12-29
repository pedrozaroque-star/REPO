'use client'

/**
 * @module CatalogoTab
 * @description Wrapper that renders the ProceduresTimeline component inside Paso 1 of the Actividades module.
 * @businessRules
 * - Reuses ProceduresTimeline directly (handles CRUD for operating_procedures, realtime sync, filtering, reordering, and i18n).
 * - The Checklist action lives exclusively in the sticky top header of `app/actividades/page.tsx` (desktop & mobile) to avoid duplicate floating buttons and overlaps with SupportChatWidget / Undo toasts.
 * @dataFlow
 * - ProceduresTimeline reads/writes operating_procedures via /api/procedimientos and reads position_activities via /api/roles/activities.
 * @notes
 * - Excludes procedures where role === 'ROLES_MODULE'.
 */

import ProceduresTimeline from '@/components/procedimientos/ProceduresTimeline'

export default function CatalogoTab({ readOnly = false }: { readOnly?: boolean }) {
  return (
    <div className="pb-24">
      <ProceduresTimeline readOnly={readOnly} />
    </div>
  )
}
