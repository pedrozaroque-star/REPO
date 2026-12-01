/**
 * @module app/inventory/menu/layout
 * @description Guardián de control de acceso por roles (RBAC) para `/inventory/menu`.
 * @businessRules
 * - Restringe el acceso al módulo de Recetas y Costos exclusivamente a roles directivos/gerenciales
 *   autorizados (`admin`, `supervisor`, `regional_manager`, `manager`, `gerente`, `general_manager`),
 *   alineado con `AppSidebar` y `GET /api/inventory/menu-catalog`.
 * @dataFlow `ProtectedRoute(allowedRoles)` -> render de `/inventory/menu` o redirección a `/inicio`.
 * @notes
 * - [2026-11-30] Creado para cerrar brecha de acceso por URL directa detectada en auditoría de `/inventory/menu`.
 */

'use client'

import React from 'react'
import ProtectedRoute from '@/components/ProtectedRoute'

const MENU_ALLOWED_ROLES = [
    'admin',
    'supervisor',
    'regional_manager',
    'manager',
    'gerente',
    'general_manager',
]

export default function InventoryMenuLayout({ children }: { children: React.ReactNode }) {
    return <ProtectedRoute allowedRoles={MENU_ALLOWED_ROLES}>{children}</ProtectedRoute>
}
