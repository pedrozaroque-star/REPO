/**
 * @module components/ProtectedRoute
 * @description Guardián de autenticación y autorización por roles en el cliente para rutas protegidas de Tacos Gavilan.
 *
 * @businessRules
 * - Verifica existencia y vigencia de `teg_token` y `teg_user` en `localStorage`.
 * - Sincroniza cookie `teg_token` para soporte SSR/API.
 * - Aísla usuarios de módulo único (`planificador` -> `/planificador`, `basecamp` -> `/basecamp`, `employee` -> `/mis-horarios`).
 * - Si un usuario autenticado intenta acceder a una ruta fuera de `allowedRoles`, redirige a `/inicio`.
 *
 * @dataFlow
 * - `localStorage` (`teg_token`, `teg_user`) -> validación JWT -> render de `children` o redirección.
 *
 * @notes
 * - Mientras se valida la sesión/autenticación, muestra siempre `<SurpriseLoader fullScreen />`
 *   (animación oficial GPU 60fps Logo Tacos Gavilan ↔ "¡Ya está!") conforme a `.agents/rules/mandatory-surprise-loader.md`.
 */

'use client'

import { useEffect, useState } from 'react'
import { useRouter, usePathname } from 'next/navigation'
import SurpriseLoader from '@/components/SurpriseLoader'
import {
  clearClientAuthSession,
  ensureFreshTabletAuth,
  FORCED_LOGOUT_STORAGE_EVENT_KEY,
} from '@/lib/tablet-cache-cleaner'

interface AuthUser {
  id: number | string
  email: string
  name: string
  role: string
  user_type?: 'admin' | 'employee'
  store_scope?: string[] | null
  store_id?: string | null
  store_ids?: string[]
}

interface ProtectedRouteProps {
  children: React.ReactNode
  allowedRoles?: string[]
  allowEmployee?: boolean  // New: explicitly allow employees
}

// Helper to check if JWT is expired
function isTokenExpired(token: string): boolean {
  try {
    const payload = JSON.parse(atob(token.split('.')[1]))
    const exp = payload.exp * 1000 // Convert to milliseconds
    return Date.now() >= exp
  } catch {
    return true // If we can't parse, assume expired
  }
}

export default function ProtectedRoute({ children, allowedRoles, allowEmployee = false }: ProtectedRouteProps) {
  const router = useRouter()
  const pathname = usePathname()
  const [loading, setLoading] = useState(true)
  const [user, setUser] = useState<AuthUser | null>(null)

  useEffect(() => {
    checkAuth()
  }, [pathname])

  // Sincronización multi-pestaña: si otra pestaña ejecuta logout normal o force logout / bloqueo,
  // expulsar de inmediato esta pestaña protegida sin dejar datos internos visibles en pantalla.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const is24x7KioskSurface = Boolean(
      pathname === '/inventory/preparador' ||
      pathname?.startsWith('/inventory/preparador/') ||
      pathname === '/order-ready-board' ||
      pathname?.startsWith('/order-ready-board/') ||
      pathname === '/actividades' ||
      pathname?.startsWith('/actividades/') ||
      pathname === '/admin/blindaje-delivery/empaque' ||
      pathname?.startsWith('/admin/blindaje-delivery/empaque/') ||
      pathname === '/tablet/blindaje-delivery' ||
      pathname?.startsWith('/tablet/blindaje-delivery/')
    )

    const handleStorageLogout = (event: StorageEvent) => {
      if (event.key === FORCED_LOGOUT_STORAGE_EVENT_KEY && event.newValue) {
        let reason = 'logout'
        try {
          const parsed = JSON.parse(event.newValue) as { reason?: string }
          if (parsed?.reason) reason = String(parsed.reason)
        } catch {
          // ignore
        }
        clearClientAuthSession({ reason: 'logout', broadcast: false })
        setUser(null)
        if (reason === 'device_blocked' || reason === 'session_revoked') {
          window.location.replace(`/login?reason=${encodeURIComponent(reason)}`)
        } else {
          window.location.replace('/login')
        }
        return
      }

      if ((event.key === 'teg_token' || event.key === 'teg_user') && !event.newValue) {
        if (is24x7KioskSurface) {
          // En pantallas 24/7 conservar sesión si existe respaldo staff propio de la pestaña
          // (protege contra empleados cerrando sesión en /mis-horarios en otra pestaña).
          const tabTok = sessionStorage.getItem('teg_tab_staff_token')
          const tabUser = sessionStorage.getItem('teg_tab_staff_user')
          if (tabTok && tabUser) return
        }
        setUser(null)
        window.location.replace('/login')
      }
    }

    window.addEventListener('storage', handleStorageLogout)
    return () => window.removeEventListener('storage', handleStorageLogout)
  }, [pathname])

  const checkAuth = () => {
    try {
      const is24x7KioskSurface = Boolean(
        pathname === '/inventory/preparador' ||
        pathname?.startsWith('/inventory/preparador/') ||
        pathname === '/order-ready-board' ||
        pathname?.startsWith('/order-ready-board/') ||
        pathname === '/actividades' ||
        pathname?.startsWith('/actividades/') ||
        pathname === '/admin/blindaje-delivery/empaque' ||
        pathname?.startsWith('/admin/blindaje-delivery/empaque/') ||
        pathname === '/tablet/blindaje-delivery' ||
        pathname?.startsWith('/tablet/blindaje-delivery/')
      )

      let token = localStorage.getItem('teg_token')
      let userStr = localStorage.getItem('teg_user')

      // En pantallas operativas 24/7, respaldar sesión Staff en sessionStorage y recuperarla si otra pestaña (ej. /mis-horarios) sobrescribió o limpió localStorage
      if (is24x7KioskSurface) {
        const parsedCurrent = userStr ? (JSON.parse(userStr) as AuthUser) : null
        if (token && parsedCurrent && parsedCurrent.user_type !== 'employee' && parsedCurrent.role?.toLowerCase() !== 'employee') {
          try {
            sessionStorage.setItem('teg_tab_staff_token', token)
            sessionStorage.setItem('teg_tab_staff_user', userStr!)
          } catch {}
        } else {
          const tabStaffToken = sessionStorage.getItem('teg_tab_staff_token')
          const tabStaffUser = sessionStorage.getItem('teg_tab_staff_user')
          if (tabStaffToken && tabStaffUser) {
            token = tabStaffToken
            userStr = tabStaffUser
          }
        }
      }

      if (!token || !userStr) {
        router.replace('/login')
        return
      }

      const userData = JSON.parse(userStr) as AuthUser

      if (!userData.id || !userData.email || !userData.role) {
        clearClientAuthSession({ reason: 'logout', broadcast: false })
        router.replace('/login')
        return
      }

      // Check token expiration
      if (isTokenExpired(token)) {
        if (userData.user_type === 'employee') {
          console.log('Employee token expired, redirecting to login')
          clearClientAuthSession({ reason: 'logout', broadcast: false })
          router.replace('/login')
          return
        }
        // Para managers/admins/tabletas 24/7: renovar silenciosamente vía /api/auth/refresh
        ensureFreshTabletAuth(true).then((ok) => {
          if (!ok) {
            console.log('Token expired and renewal rejected, redirecting to login')
            clearClientAuthSession({ reason: 'session_revoked', broadcast: true })
            router.replace('/login')
          }
        })
      } else if (userData.user_type !== 'employee') {
        ensureFreshTabletAuth(false)
          .then((ok) => {
            if (!ok) {
              clearClientAuthSession({ reason: 'session_revoked', broadcast: true })
              router.replace('/login')
            }
          })
          .catch(() => {})
      }

      // Sincronizar la cookie 'teg_token' desde localStorage si no existe
      const hasCookie = document.cookie.split('; ').some(row => row.trim().startsWith('teg_token='))
      if (!hasCookie) {
        const maxAge = userData.user_type === 'employee' ? 15 * 60 : 365 * 24 * 60 * 60
        document.cookie = `teg_token=${token}; path=/; max-age=${maxAge}; SameSite=Lax${window.location.protocol === 'https:' ? '; Secure' : ''}`
        console.log('✅ [ProtectedRoute] Cookie teg_token sincronizada desde localStorage')
      }

      // Handle EMPLOYEE user type - can only access /mis-horarios
      if (userData.user_type === 'employee') {
        // If this route allows employees, proceed
        if (allowEmployee || pathname === '/mis-horarios') {
          setUser(userData)
          setLoading(false)
          return
        }
        // Otherwise redirect employee to their only allowed page
        router.push('/mis-horarios')
        return
      }

      // Handle PLANIFICADOR / external user restriction - can only access /planificador
      const userEmailNorm = (userData.email || '').trim().toLowerCase()
      const isPlanificadorOnly = userEmailNorm === 'stephany@cingularhr.com' || userData.role?.toLowerCase() === 'planificador'

      if (isPlanificadorOnly) {
        if (pathname.startsWith('/planificador')) {
          setUser(userData)
          setLoading(false)
          return
        }
        router.push('/planificador')
        return
      }

      // Handle BASECAMP-only user restriction - can only access /basecamp
      const isBasecampOnly = userData.role?.toLowerCase() === 'basecamp'

      if (isBasecampOnly) {
        if (pathname.startsWith('/basecamp')) {
          setUser(userData)
          setLoading(false)
          return
        }
        router.replace('/basecamp')
        return
      }

      // Handle ADMIN/MANAGER users with role-based access
      if (allowedRoles && allowedRoles.length > 0) {
        const userRole = userData.role.toLowerCase()
        const allowed = allowedRoles.map(r => r.toLowerCase())

        if (!allowed.includes(userRole)) {
          router.push('/inicio')
          return
        }
      }

      setUser(userData)
      setLoading(false)
    } catch (err) {
      console.error('Error verificando autenticación:', err)
      clearClientAuthSession({ reason: 'logout', broadcast: false })
      router.replace('/login')
    }
  }

  if (loading || !user) {
    return <SurpriseLoader fullScreen />
  }

  return <>{children}</>
}

export function useAuth() {
  const [user, setUser] = useState<AuthUser | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    loadUser()
  }, [])

  const loadUser = () => {
    try {
      let token = localStorage.getItem('teg_token')
      let userStr = localStorage.getItem('teg_user')

      if (typeof window !== 'undefined') {
        const curPath = window.location.pathname || ''
        const is24x7Surface =
          curPath === '/inventory/preparador' ||
          curPath.startsWith('/inventory/preparador/') ||
          curPath === '/order-ready-board' ||
          curPath.startsWith('/order-ready-board/') ||
          curPath === '/actividades' ||
          curPath.startsWith('/actividades/') ||
          curPath === '/admin/blindaje-delivery/empaque' ||
          curPath.startsWith('/admin/blindaje-delivery/empaque/') ||
          curPath === '/tablet/blindaje-delivery' ||
          curPath.startsWith('/tablet/blindaje-delivery/')
        if (is24x7Surface) {
          const parsedCur = userStr ? (JSON.parse(userStr) as AuthUser) : null
          if (token && parsedCur && parsedCur.user_type !== 'employee' && parsedCur.role?.toLowerCase() !== 'employee') {
            try {
              sessionStorage.setItem('teg_tab_staff_token', token)
              sessionStorage.setItem('teg_tab_staff_user', userStr!)
            } catch {}
          } else {
            const tabStaffToken = sessionStorage.getItem('teg_tab_staff_token')
            const tabStaffUser = sessionStorage.getItem('teg_tab_staff_user')
            if (tabStaffToken && tabStaffUser) {
              token = tabStaffToken
              userStr = tabStaffUser
            }
          }
        }
      }

      if (userStr) {
        const userData = JSON.parse(userStr)

        // Check token expiration
        if (token && isTokenExpired(token)) {
          if (userData.user_type === 'employee') {
            console.log('Employee token expired in useAuth')
            localStorage.removeItem('teg_token')
            localStorage.removeItem('teg_user')
            setLoading(false)
            return
          }
          // Para tabletas de cocina (/inventory/preparador) y usuarios 24/7:
          // NO borrar teg_user ni teg_token; mantener sesión y renovar silenciosamente
          setUser(userData)
          ensureFreshTabletAuth(true).catch(() => {})
          setLoading(false)
          return
        }

        setUser(userData)

        if (token && userData.user_type !== 'employee') {
          ensureFreshTabletAuth(false).catch(() => {})
        }

        // Sincronizar la cookie 'teg_token' desde localStorage si no existe
        if (token) {
          const hasCookie = document.cookie.split('; ').some(row => row.trim().startsWith('teg_token='))
          if (!hasCookie) {
            const maxAge = userData.user_type === 'employee' ? 15 * 60 : 30 * 24 * 60 * 60
            document.cookie = `teg_token=${token}; path=/; max-age=${maxAge}; SameSite=Lax${window.location.protocol === 'https:' ? '; Secure' : ''}`
            console.log('✅ [useAuth] Cookie ' + 'teg_token' + ' sincronizada desde localStorage')
          }
        }
      }
      setLoading(false)
    } catch (err) {
      console.error('Error obteniendo usuario:', err)
      setLoading(false)
    }
  }

  const logout = () => {
    clearClientAuthSession({ reason: 'logout', broadcast: true })
    window.location.href = '/login'
  }

  return { user, logout, loading }
}