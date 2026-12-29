'use client'

/**
 * @module app/checklists/reportes/page
 * @description Página del Reporte Operativo de Supervisión para los 6 checklists de asistente de Tacos Gavilan.
 * @businessRules
 * - Restringe acceso por rol a personal operativo/supervisión/administración (`admin`, `administrador`,
 *   `regional_manager`, `supervisor`, `manager`, `gerente`, `general_manager`, `asistente`, `assistant`).
 * - La autorización y el alcance por sucursal (`store_scope` / `store_id`) también se validan en el servidor
 *   (`GET /api/checklists/supervision-report`).
 * - Usa `<SurpriseLoader fullScreen />` en `<Suspense>` cumpliendo la regla oficial de loaders.
 * @dataFlow
 * - `ProtectedRoute` -> `<Suspense>` -> `<ChecklistsSupervisionReport />`.
 * @notes
 * - [2026-12-29] Creada para auditorías y revisiones de supervisión (independiente del reporte de horas/pendientes).
 */

import React, { Suspense } from 'react'
import ProtectedRoute from '@/components/ProtectedRoute'
import SurpriseLoader from '@/components/SurpriseLoader'
import ChecklistsSupervisionReport from '@/components/checklists/ChecklistsSupervisionReport'

const ALLOWED_ROLES = [
    'admin',
    'administrador',
    'regional_manager',
    'supervisor',
    'manager',
    'gerente',
    'general_manager',
    'asistente',
    'assistant',
]

export default function ChecklistsReportesPage() {
    return (
        <ProtectedRoute allowedRoles={ALLOWED_ROLES}>
            <Suspense fallback={<SurpriseLoader fullScreen />}>
                <div className="min-h-screen bg-[#FAF8F4] dark:bg-[#141210] print:bg-white -mx-4 -my-4 px-3 py-3 sm:mx-0 sm:my-0 sm:px-0 sm:py-0">
                    <ChecklistsSupervisionReport />
                </div>
            </Suspense>
        </ProtectedRoute>
    )
}
