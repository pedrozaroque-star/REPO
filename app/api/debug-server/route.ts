/**
 * @module api/debug-server
 * @description Endpoint heredado retirado (HTTP 410 Gone) que anteriormente ejecutaba `SELECT *` en bucle
 * sobre `sales_discounts_log` usando un cliente `anon` separado.
 * @businessRules
 * - Exige autenticación administrativa fail-closed (`verifyStaffAuth`, `allowedRoles: ['admin']`, `allowCron: false`).
 * - Cero lecturas a base de datos (cumplimiento estricto de `server-db-protection.md`).
 * - Todo consumo autorizado de auditoría de descuentos debe realizarse en `/api/discounts/audit`.
 * @dataFlow Request -> `verifyStaffAuth` -> HTTP 410 JSON deprecation notice
 * @notes
 * - [2026-12-29] Endurecido para eliminar cliente `createClient()` anónimo, `SELECT *` paginado y falta de `maxDuration`.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'

export const dynamic = 'force-dynamic'
export const maxDuration = 10

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, no-cache, must-revalidate' }

export async function GET(request: NextRequest) {
  const auth = await verifyStaffAuth(request, { allowedRoles: ['admin'], allowCron: false })
  if (!auth.authorized) {
    return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401, headers: NO_STORE_HEADERS })
  }

  return NextResponse.json(
    {
      error: 'Endpoint retirado. Usa /api/discounts/audit para consultar auditoría de descuentos de forma segura y paginada.',
      replacement: '/api/discounts/audit',
    },
    { status: 410, headers: NO_STORE_HEADERS }
  )
}
