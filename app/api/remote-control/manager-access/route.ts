/**
 * @module api/remote-control/manager-access
 * @description Endpoint ultra-ligero para consultar si el usuario autenticado (Admin o Manager con PC
 *              de oficina aún pendiente de instalar) tiene permiso activo sobre `/admin/control-remoto`.
 *
 * @businessRules
 * - Para `admin`: devuelve `{ allowed: true, mode: 'admin' }`.
 * - Para `manager` / `general_manager` / `gerente`: devuelve `{ allowed: true, mode: 'manager_install', device }`
 *   ÚNICAMENTE mientras la `office_speaker_pc` de SU sucursal tenga `last_heartbeat_at IS NULL`.
 * - Apenas la PC reporta su primer heartbeat (`last_heartbeat_at !== null`), devuelve
 *   `{ allowed: false, alreadyInstalled: true, storeName }` y el acceso al módulo queda cerrado automáticamente.
 *
 * @dataFlow
 * - `AppSidebar.tsx` & `ManagerPcInstallView.tsx` -> GET `/api/remote-control/manager-access` -> `resolveRemoteControlAccess()`.
 */

import { NextResponse } from 'next/server'
import { resolveRemoteControlAccess } from '@/lib/remote-control-server'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  const access = await resolveRemoteControlAccess(request)

  if (!access.authorized) {
    if (access.alreadyInstalled) {
      return NextResponse.json({
        allowed: false,
        mode: 'none',
        alreadyInstalled: true,
        storeCode: access.storeCode || null,
        storeName: access.storeName || null,
        lastHeartbeatAt: access.targetDevice?.last_heartbeat_at || null,
      })
    }
    const status = access.response?.status || 403
    if (status === 401) {
      return NextResponse.json({ allowed: false, mode: 'none', alreadyInstalled: false }, { status: 401 })
    }
    return NextResponse.json({
      allowed: false,
      mode: 'none',
      alreadyInstalled: false,
    })
  }

  if (access.mode === 'admin') {
    return NextResponse.json({
      allowed: true,
      mode: 'admin',
      alreadyInstalled: false,
    })
  }

  return NextResponse.json({
    allowed: true,
    mode: 'manager_install',
    alreadyInstalled: false,
    storeId: access.storeId || null,
    storeCode: access.storeCode || null,
    storeName: access.storeName || null,
    device: access.targetDevice
      ? {
          id: access.targetDevice.id,
          store_code: access.targetDevice.store_code,
          display_name: access.targetDevice.display_name,
          device_role: access.targetDevice.device_role,
          device_type: access.targetDevice.device_type,
          enrollment_status: access.targetDevice.enrollment_status,
          last_heartbeat_at: access.targetDevice.last_heartbeat_at,
          photo_url: access.targetDevice.photo_url,
        }
      : null,
  })
}
