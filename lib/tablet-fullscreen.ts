/**
 * @module lib/tablet-fullscreen
 * @description Motor unificado y blindado de Pantalla Completa Nativa (Fullscreen API) para todas las tabletas
 *   operativas de Tacos Gavilan (Preparador `/inventory/preparador`, Cocina Trasera `/inventory/preparador/bodega`,
 *   Descansos `/descansos`, Tablero de Órdenes `/order-ready-board`, Drive-Thru `/drive-thru` y Blindaje Delivery).
 *
 * @businessRules
 * - Causa raíz corregida (2026-12-01): En Chrome Android (Samsung Galaxy Tab S10 FE 10.9" y MESWAO 15.6"),
 *   llamar `requestFullscreen()` desde `onPointerDown` / `onTouchStart` (como hacía `bindInstantTap`) o desde
 *   un `.click()` sintético diferido con `setTimeout` (`TabletTouchBooster`) falla intermitentemente porque
 *   `touchstart`/`pointerdown` NO otorga activación transitoria de usuario (*transient user activation*); solo
 *   funcionaba "a veces" cuando el usuario había tocado otro botón `< 5s` antes.
 * - `requestNativeFullscreen()` debe ejecutarse **sincrónicamente** dentro de un `onClick` nativo confiable
 *   (`isTrusted === true`), priorizando `document.documentElement.requestFullscreen({ navigationUI: 'hide' })`
 *   (oculta barra de direcciones, pestañas y barra de navegación Android, nunca se desmonta en re-renders y
 *   mantiene visibles todos los modales/banners/toasts).
 * - Separa el estado real `isNativeFullscreen` (si la barra del navegador está realmente oculta o corre en PWA
 *   `standalone`) del estado `isFullscreen` (Modo Tableta activo): si el navegador rechaza fullscreen o lo
 *   suelta al dormir/volver de segundo plano, activa autorreparación en el siguiente toque confiable (`click`)
 *   y expone `needsFullscreenRetry = true` para mostrar un botón de recuperación de 1 toque sin salir de Modo Tableta.
 *
 * @dataFlow
 * - Botón nativo (`onClick`, `data-no-touch-booster="true"`) -> `useTabletFullscreen` -> `requestNativeFullscreen`
 *   -> eventos `fullscreenchange` + `visibilitychange` + auto-heal en siguiente `click` confiable.
 *
 * @notes
 * - En iOS/iPadOS Safari en pestaña normal, Apple no habilita Fullscreen API sobre `<html>`/`<div>`; el hook
 *   detecta `isNativeUnsupported` y `isStandalone` para mostrar la guía de "Agregar a pantalla de inicio" (PWA).
 * - Upgrade 2026-12-04 (Anti-salida por roce de borde Android + PWA Auto-Kiosco — LA Central):
 *   1) En tabletas táctiles (`isTouchTabletDevice`), si Android suelta `fullscreenElement` por un roce de borde
 *      o popup del sistema sin presionar `SALIR`, conserva Modo Tableta activo (`shouldKeepTabletModeOnFullscreenDrop`)
 *      y re-engancha fullscreen nativo en el siguiente toque confiable (`click` o `touchend` en fase de captura).
 * - Upgrade 2026-12-08 (Auto-Fullscreen + Bloqueo con PIN de Manager en Preparador):
 *   1) `autoLockOnTouchTablet`: al abrir en tableta táctil (o `?kiosk=1`), activa Modo Tableta bloqueado
 *      desde el montaje e intenta enganchar fullscreen nativo de inmediato (y en el primer toque confiable).
 *   2) `requirePinToExit` + `onExitAttempt` + `unlockAndExitFullscreen`: impide salir al tocar `SALIR`,
 *      presionar `ESC` o deslizar gesto Atrás de Android (`popstate` guard) sin validar antes el PIN del Manager.
 */

'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type React from 'react'

export interface FullscreenDocumentLike {
  fullscreenElement?: Element | null
  webkitFullscreenElement?: Element | null
  mozFullScreenElement?: Element | null
  msFullscreenElement?: Element | null
  fullscreenEnabled?: boolean
  webkitFullscreenEnabled?: boolean
  mozFullScreenEnabled?: boolean
  msFullscreenEnabled?: boolean
  documentElement?: FullscreenElementLike | null
  exitFullscreen?: () => Promise<void> | void
  webkitExitFullscreen?: () => Promise<void> | void
  mozCancelFullScreen?: () => Promise<void> | void
  msExitFullscreen?: () => Promise<void> | void
}

export interface FullscreenElementLike {
  isConnected?: boolean
  requestFullscreen?: (options?: FullscreenOptions) => Promise<void> | void
  webkitRequestFullscreen?: () => Promise<void> | void
  mozRequestFullScreen?: () => Promise<void> | void
  msRequestFullscreen?: () => Promise<void> | void
}

export interface FullscreenAttemptResult {
  enteredNative: boolean
  alreadyStandalone: boolean
  unsupported: boolean
  errorName?: string
  errorMessage?: string
}

export interface UseTabletFullscreenOptions {
  /** Contenedor principal de respaldo en caso de que `documentElement` no acepte fullscreen */
  containerRef?: React.RefObject<HTMLElement | null>
  /** Si la app corre como PWA instalada (`display-mode: fullscreen` / `standalone`), iniciar automáticamente en Modo Tableta (default: true) */
  autoEnterOnStandalone?: boolean
  /** Activar Modo Tableta automáticamente al abrir en cualquier tableta táctil o con `?kiosk=1` (default: false) */
  autoLockOnTouchTablet?: boolean
  /** Exigir autorización externa (PIN de Manager) para salir de Modo Tableta (`SALIR`, `ESC` y gesto Atrás bloqueados) */
  requirePinToExit?: boolean
  /** Callback disparado cuando el usuario intenta salir estando bloqueado (`requirePinToExit = true`) */
  onExitAttempt?: () => void
  /** Callback ejecutado inmediatamente al iniciar Modo Tableta (sin retrasar el gesto síncrono) */
  onBeforeEnter?: () => void
  /** Callback ejecutado cuando cambia el estado nativo del navegador (`fullscreenchange`) */
  onNativeChange?: (isNativeActive: boolean) => void
}

export interface UseTabletFullscreenResult {
  /** True cuando el Modo Tableta (layout kiosco) está activo */
  isFullscreen: boolean
  /** True únicamente cuando el navegador está realmente en Fullscreen nativo o PWA standalone */
  isNativeFullscreen: boolean
  /** True si la app corre instalada en pantalla de inicio (PWA standalone/fullscreen) */
  isStandalone: boolean
  /** True cuando Modo Tableta está activo pero la barra del navegador sigue visible */
  needsFullscreenRetry: boolean
  /** True en navegadores que bloquean Fullscreen API (ej. Safari iOS/iPadOS fuera de PWA) */
  isNativeUnsupported: boolean
  /** True cuando salir de Modo Tableta está protegido con PIN de Manager */
  isExitLocked: boolean
  /** Alternar Modo Tableta (si `requirePinToExit` está activo y ya está en Fullscreen, invoca `onExitAttempt`) */
  toggleFullscreen: () => void
  /** Reintentar entrar a Fullscreen nativo sin salir de Modo Tableta */
  retryNativeFullscreen: (silent?: unknown) => void
  /** Salir explícitamente de Modo Tableta y Fullscreen nativo (uso interno/sin candado) */
  exitFullscreenMode: () => void
  /** Desbloquear y salir de Modo Tableta/Fullscreen tras verificar el PIN del Manager */
  unlockAndExitFullscreen: () => void
  /** Permite sincronizar manualmente el estado si un componente externo controla el layout */
  setIsFullscreen: React.Dispatch<React.SetStateAction<boolean>>
}

const TOGGLE_DEBOUNCE_MS = 450
const AUTO_HEAL_COOLDOWN_MS = 650
const HIDDEN_DROP_GRACE_MS = 6000
const LEGACY_VERIFY_DELAY_MS = 260

/** Devuelve el elemento actualmente en pantalla completa nativa (estándar + prefijos). */
export function getFullscreenElement(doc?: FullscreenDocumentLike | null): Element | null {
  const targetDoc =
    doc ?? (typeof document !== 'undefined' ? (document as unknown as FullscreenDocumentLike) : null)
  if (!targetDoc) return null
  return (
    targetDoc.fullscreenElement ||
    targetDoc.webkitFullscreenElement ||
    targetDoc.mozFullScreenElement ||
    targetDoc.msFullscreenElement ||
    null
  )
}

/** Detecta si la app corre como PWA instalada (`standalone` o `fullscreen`), donde el navegador ya no muestra barra URL. */
export function isStandaloneDisplayMode(
  win?: Pick<Window, 'matchMedia'> | null,
  nav?: { standalone?: boolean } | null
): boolean {
  const w = win ?? (typeof window !== 'undefined' ? window : null)
  const n = nav ?? (typeof navigator !== 'undefined' ? (navigator as unknown as { standalone?: boolean }) : null)
  if (n?.standalone === true) return true
  if (w && typeof w.matchMedia === 'function') {
    try {
      if (
        w.matchMedia('(display-mode: standalone)').matches ||
        w.matchMedia('(display-mode: fullscreen)').matches
      ) {
        return true
      }
    } catch {
      // Ignore matchMedia errors in restricted contexts
    }
  }
  return false
}

/** Detecta Safari/WebKit en iPhone o iPad (incluyendo iPadOS que se identifica como `MacIntel` táctil). */
export function isAppleMobileBrowser(
  nav?: { userAgent?: string; platform?: string; maxTouchPoints?: number } | null
): boolean {
  const n = nav ?? (typeof navigator !== 'undefined' ? navigator : null)
  if (!n) return false
  const ua = n.userAgent || ''
  if (/iPad|iPhone|iPod/i.test(ua)) return true
  if (n.platform === 'MacIntel' && (n.maxTouchPoints ?? 0) > 1) return true
  return false
}

/**
 * Detecta tabletas/dispositivos táctiles (Android, Samsung Tab incluso con "Desktop site" activo, iPad/iOS).
 * En PC de escritorio con mouse (`pointer: fine` y UA Windows/macOS) devuelve `false` para que `ESC` salga normal.
 */
export function isTouchTabletDevice(
  win?: Pick<Window, 'matchMedia'> | null,
  nav?: { userAgent?: string; platform?: string; maxTouchPoints?: number } | null
): boolean {
  const w = win ?? (typeof window !== 'undefined' ? window : null)
  const n = nav ?? (typeof navigator !== 'undefined' ? navigator : null)
  const ua = n?.userAgent || ''
  if (/Android|iPad|iPhone|iPod|Mobile|Tablet/i.test(ua)) return true
  if (n?.platform === 'MacIntel' && (n.maxTouchPoints ?? 0) > 1) return true
  if (w && typeof w.matchMedia === 'function') {
    try {
      if (w.matchMedia('(pointer: coarse)').matches) return true
      // Detecta tablets Android con "Desktop site" (`X11; Linux x86_64`) incluso con hub USB conectado,
      // sin afectar laptops Windows/macOS con pantalla táctil y mouse (`hover: hover`).
      if (
        !/Windows|Macintosh/i.test(ua) &&
        (n?.maxTouchPoints ?? 0) > 0 &&
        w.matchMedia('(hover: none)').matches
      ) {
        return true
      }
    } catch {
      // Ignore matchMedia errors
    }
  }
  return false
}

export interface AutoLockMountInput {
  autoLockOnTouchTablet: boolean
  autoEnterOnStandalone: boolean
  isStandalone: boolean
  isTouchDevice: boolean
  search?: string
}

/** Determina si la pantalla debe iniciar automáticamente bloqueada en Modo Tableta al montar. */
export function shouldAutoLockTabletOnMount(input: AutoLockMountInput): boolean {
  if (input.isStandalone && input.autoEnterOnStandalone) return true
  if (!input.autoLockOnTouchTablet) return false
  if (input.isTouchDevice) return true
  return /(?:^|[?&])(kiosk|tablet)=(1|true)(?:&|$)/i.test(input.search || '')
}

export interface AutoReloadRouteInput {
  pathname: string | null | undefined
  isStandalone: boolean
  hasVisualBoardPortal: boolean
}

/**
 * Decide si `SystemUpdateDetector` debe ejecutar `window.location.reload()` automático en reposo
 * cuando Vercel publica una nueva versión.
 * - En `/inventory/preparador`: permitido (los cocineros tocan la pantalla constantemente y re-enganchan Fullscreen).
 * - En `/actividades` (Tablero en pared): SOLO recargar automáticamente si corre como PWA instalada
 *   (`isStandalone = true`, donde `display: fullscreen` nunca muestra barra de Chrome tras recargar).
 *   En pestaña normal de navegador (`browser_tab`), NO auto-recargar porque `location.reload()` expulsa
 *   el Fullscreen nativo de Chrome Android sin gesto humano y el Tablero ya recibe datos en vivo vía Realtime.
 */
export function shouldAutoReloadRouteOnUpdate(input: AutoReloadRouteInput): boolean {
  const path = input.pathname || ''
  if (path === '/inventory/preparador' || path.startsWith('/inventory/preparador/')) {
    return true
  }
  if (path === '/actividades' || path.startsWith('/actividades/')) {
    return Boolean(input.hasVisualBoardPortal && input.isStandalone)
  }
  return false
}

export interface FullscreenDropDecisionInput {
  exitingIntent: boolean
  wantsNative: boolean
  droppedAfterHidden: boolean
  isTouchDevice: boolean
  wasNativeConfirmed: boolean
  requirePinToExit?: boolean
}

/**
 * Determina si Modo Tableta (`isFullscreen`) debe mantenerse activo cuando el navegador suelta `fullscreenElement`.
 * - Si el usuario/gerente autorizó explícitamente la salida (`exitingIntent = true`) -> salir (`false`).
 * - Si `requirePinToExit = true` y no hubo autorización -> SIEMPRE conservar Modo Tableta (`true`) y re-enganchar.
 * - En tabletas táctiles (`isTouchDevice = true`) o tras dormir/cambiar de app (`droppedAfterHidden = true`),
 *   un roce de borde Android o notificación JAMÁS debe sacar la pantalla a modo barra lateral (`true`).
 * - En PC (`!isTouchDevice` y sin `requirePinToExit`), presionar `ESC` estando visible sale limpiamente (`false`).
 */
export function shouldKeepTabletModeOnFullscreenDrop(input: FullscreenDropDecisionInput): boolean {
  if (input.exitingIntent) return false
  if (input.requirePinToExit && input.wantsNative) return true
  if (input.wantsNative && (input.isTouchDevice || input.droppedAfterHidden)) return true
  if (input.wasNativeConfirmed) return false
  return input.wantsNative
}

function hasAnyRequestMethod(el?: FullscreenElementLike | null): boolean {
  if (!el) return false
  return Boolean(
    typeof el.requestFullscreen === 'function' ||
      typeof el.webkitRequestFullscreen === 'function' ||
      typeof el.mozRequestFullScreen === 'function' ||
      typeof el.msRequestFullscreen === 'function'
  )
}

/** Verifica si el navegador soporta y permite Fullscreen nativo en elementos HTML. */
export function isNativeFullscreenSupported(
  doc?: FullscreenDocumentLike | null,
  preferredEl?: FullscreenElementLike | null
): boolean {
  const targetDoc =
    doc ?? (typeof document !== 'undefined' ? (document as unknown as FullscreenDocumentLike) : null)
  if (!targetDoc) return false
  const explicitlyDisabled =
    targetDoc.fullscreenEnabled === false &&
    targetDoc.webkitFullscreenEnabled !== true &&
    targetDoc.mozFullScreenEnabled !== true &&
    targetDoc.msFullscreenEnabled !== true
  if (explicitlyDisabled) return false
  return hasAnyRequestMethod(targetDoc.documentElement) || hasAnyRequestMethod(preferredEl)
}

function isPromiseLike(val: unknown): val is Promise<unknown> {
  return Boolean(val && typeof (val as Promise<unknown>).then === 'function')
}

async function trySingleElementFullscreen(
  el: FullscreenElementLike,
  doc: FullscreenDocumentLike
): Promise<{ ok: boolean; errorName?: string; errorMessage?: string }> {
  // 1. Estándar W3C con `{ navigationUI: 'hide' }` (oculta barra Android + Chrome URL bar)
  if (typeof el.requestFullscreen === 'function') {
    let firstPromise: Promise<unknown> | void = undefined
    let syncErr: unknown = null
    try {
      firstPromise = el.requestFullscreen({ navigationUI: 'hide' })
    } catch (err) {
      syncErr = err
    }

    if (!syncErr) {
      if (isPromiseLike(firstPromise)) {
        try {
          await firstPromise
          return { ok: true }
        } catch (err) {
          const e = err as { name?: string; message?: string } | null
          // Si el navegador rechazó el objeto de opciones o falló el primer intento, reintentar sin argumentos
          try {
            const fallbackPromise = el.requestFullscreen()
            if (isPromiseLike(fallbackPromise)) {
              await fallbackPromise
              return { ok: true }
            }
            if (getFullscreenElement(doc)) return { ok: true }
          } catch (fallbackErr) {
            const fe = fallbackErr as { name?: string; message?: string } | null
            return {
              ok: false,
              errorName: fe?.name || e?.name || 'FullscreenError',
              errorMessage: fe?.message || e?.message || 'requestFullscreen rejected',
            }
          }
          return {
            ok: false,
            errorName: e?.name || 'FullscreenError',
            errorMessage: e?.message || 'requestFullscreen rejected',
          }
        }
      } else {
        // Implementación no-Promise rara
        await new Promise((r) => setTimeout(r, LEGACY_VERIFY_DELAY_MS))
        return { ok: Boolean(getFullscreenElement(doc)) }
      }
    } else {
      // Falló sincrónicamente al pasar `{ navigationUI: 'hide' }` -> reintentar sin argumentos en el mismo tick
      try {
        const fallbackRes = el.requestFullscreen()
        if (isPromiseLike(fallbackRes)) {
          await fallbackRes
          return { ok: true }
        }
        await new Promise((r) => setTimeout(r, LEGACY_VERIFY_DELAY_MS))
        return { ok: Boolean(getFullscreenElement(doc)) }
      } catch (fallbackErr) {
        const fe = fallbackErr as { name?: string; message?: string } | null
        return {
          ok: false,
          errorName: fe?.name || 'FullscreenError',
          errorMessage: fe?.message || 'requestFullscreen threw',
        }
      }
    }
  }

  // 2. Prefijos legacy (WebKit / Gecko / MS)
  const legacyFn =
    el.webkitRequestFullscreen || el.mozRequestFullScreen || el.msRequestFullscreen
  if (typeof legacyFn === 'function') {
    try {
      const res = legacyFn.call(el)
      if (isPromiseLike(res)) {
        await res
        return { ok: true }
      }
      if (getFullscreenElement(doc)) return { ok: true }
      await new Promise((r) => setTimeout(r, LEGACY_VERIFY_DELAY_MS))
      return { ok: Boolean(getFullscreenElement(doc)) }
    } catch (err) {
      const e = err as { name?: string; message?: string } | null
      return {
        ok: false,
        errorName: e?.name || 'FullscreenLegacyError',
        errorMessage: e?.message || 'legacy requestFullscreen failed',
      }
    }
  }

  return { ok: false, errorName: 'UnsupportedError', errorMessage: 'No requestFullscreen method' }
}

/**
 * Solicita Pantalla Completa nativa SINCRÓNICAMENTE antes de cualquier `await`,
 * priorizando `document.documentElement` con `{ navigationUI: 'hide' }` para ocultar
 * barra de direcciones Chrome y barra de navegación Android.
 */
export function requestNativeFullscreen(
  preferredEl?: FullscreenElementLike | null,
  doc?: FullscreenDocumentLike | null,
  win?: Pick<Window, 'matchMedia'> | null,
  nav?: { standalone?: boolean; userAgent?: string; platform?: string; maxTouchPoints?: number } | null
): Promise<FullscreenAttemptResult> {
  const targetDoc =
    doc ?? (typeof document !== 'undefined' ? (document as unknown as FullscreenDocumentLike) : null)

  if (isStandaloneDisplayMode(win, nav)) {
    return Promise.resolve({
      enteredNative: true,
      alreadyStandalone: true,
      unsupported: false,
    })
  }

  if (!targetDoc) {
    return Promise.resolve({
      enteredNative: false,
      alreadyStandalone: false,
      unsupported: true,
    })
  }

  if (getFullscreenElement(targetDoc)) {
    return Promise.resolve({
      enteredNative: true,
      alreadyStandalone: false,
      unsupported: false,
    })
  }

  if (!isNativeFullscreenSupported(targetDoc, preferredEl)) {
    return Promise.resolve({
      enteredNative: false,
      alreadyStandalone: false,
      unsupported: true,
      errorName: 'NotSupportedError',
    })
  }

  const candidates: FullscreenElementLike[] = []
  if (targetDoc.documentElement && hasAnyRequestMethod(targetDoc.documentElement)) {
    candidates.push(targetDoc.documentElement)
  }
  if (
    preferredEl &&
    preferredEl !== targetDoc.documentElement &&
    preferredEl.isConnected !== false &&
    hasAnyRequestMethod(preferredEl)
  ) {
    candidates.push(preferredEl)
  }

  if (candidates.length === 0) {
    return Promise.resolve({
      enteredNative: false,
      alreadyStandalone: false,
      unsupported: true,
      errorName: 'NotSupportedError',
    })
  }

  // IMPORTANTE: Iniciar el primer intento SINCRÓNICAMENTE (sin `async` wrapper previo)
  // para garantizar que el browser reciba `requestFullscreen()` en el mismo stack del `click`.
  const primaryAttempt = trySingleElementFullscreen(candidates[0], targetDoc)

  return primaryAttempt.then(async (firstResult) => {
    if (firstResult.ok) {
      return {
        enteredNative: true,
        alreadyStandalone: false,
        unsupported: false,
      }
    }

    // Reintentar con el elemento contenedor de respaldo si difiere de `documentElement`
    if (candidates.length > 1) {
      const fallbackResult = await trySingleElementFullscreen(candidates[1], targetDoc)
      if (fallbackResult.ok) {
        return {
          enteredNative: true,
          alreadyStandalone: false,
          unsupported: false,
        }
      }
      return {
        enteredNative: false,
        alreadyStandalone: false,
        unsupported: false,
        errorName: fallbackResult.errorName || firstResult.errorName,
        errorMessage: fallbackResult.errorMessage || firstResult.errorMessage,
      }
    }

    return {
      enteredNative: false,
      alreadyStandalone: false,
      unsupported: false,
      errorName: firstResult.errorName,
      errorMessage: firstResult.errorMessage,
    }
  })
}

/** Sale limpiamente de Pantalla Completa nativa (estándar + prefijos). */
export async function exitNativeFullscreen(doc?: FullscreenDocumentLike | null): Promise<boolean> {
  const targetDoc =
    doc ?? (typeof document !== 'undefined' ? (document as unknown as FullscreenDocumentLike) : null)
  if (!targetDoc || !getFullscreenElement(targetDoc)) return false

  try {
    if (typeof targetDoc.exitFullscreen === 'function') {
      const res = targetDoc.exitFullscreen()
      if (isPromiseLike(res)) await res
      return true
    }
    const legacyExit =
      targetDoc.webkitExitFullscreen ||
      targetDoc.mozCancelFullScreen ||
      targetDoc.msExitFullscreen
    if (typeof legacyExit === 'function') {
      const res = legacyExit.call(targetDoc)
      if (isPromiseLike(res)) await res
      return true
    }
  } catch {
    // Ignore exit errors if document already left fullscreen
  }
  return false
}

/**
 * Hook unificado de Modo Tableta + Pantalla Completa Nativa con autorreparación.
 * Vincula el botón `"Tableta"` estrictamente con `onClick={toggleFullscreen}` y `data-no-touch-booster="true"`.
 */
export function useTabletFullscreen(
  options: UseTabletFullscreenOptions = {}
): UseTabletFullscreenResult {
  const {
    containerRef,
    autoEnterOnStandalone = true,
    autoLockOnTouchTablet = false,
    requirePinToExit = false,
    onExitAttempt,
    onBeforeEnter,
    onNativeChange,
  } = options

  const [isFullscreen, setIsFullscreen] = useState(false)
  const [isNativeFullscreen, setIsNativeFullscreen] = useState(false)
  const [isStandalone, setIsStandalone] = useState(false)
  const [isNativeUnsupported, setIsNativeUnsupported] = useState(false)
  const [isAttemptingNative, setIsAttemptingNative] = useState(false)

  const wantsNativeRef = useRef(false)
  const wasNativeConfirmedRef = useRef(false)
  const exitingIntentRef = useRef(false)
  const inFlightRef = useRef(false)
  const lastToggleAtRef = useRef(0)
  const lastAutoHealAtRef = useRef(0)
  const lastHiddenAtRef = useRef(0)
  const hasHistorySentinelRef = useRef(false)

  const onBeforeEnterRef = useRef(onBeforeEnter)
  const onNativeChangeRef = useRef(onNativeChange)
  const onExitAttemptRef = useRef(onExitAttempt)
  const requirePinToExitRef = useRef(requirePinToExit)
  const isFullscreenRef = useRef(isFullscreen)

  // Mantener refs sincronizados fuera del render (compatible 100% con React Compiler / react-hooks/refs)
  useEffect(() => {
    onBeforeEnterRef.current = onBeforeEnter
    onNativeChangeRef.current = onNativeChange
    onExitAttemptRef.current = onExitAttempt
    requirePinToExitRef.current = requirePinToExit
    isFullscreenRef.current = isFullscreen
  }, [onBeforeEnter, onNativeChange, onExitAttempt, requirePinToExit, isFullscreen])

  const attemptEnterNative = useCallback(
    (silent = false) => {
      if (inFlightRef.current) return
      inFlightRef.current = true
      const req = requestNativeFullscreen(containerRef?.current ?? null)
      setIsAttemptingNative(true)
      req
        .then((res) => {
          if (res.enteredNative || res.alreadyStandalone) {
            setIsNativeFullscreen(true)
            if (res.alreadyStandalone) setIsStandalone(true)
            wasNativeConfirmedRef.current = true
          } else {
            setIsNativeFullscreen(false)
            if (res.unsupported) setIsNativeUnsupported(true)
            if (res.errorName && !silent) {
              console.warn(
                `[TabletFullscreen] Fullscreen nativo no activado (${res.errorName}): ${res.errorMessage || ''}`
              )
            }
          }
        })
        .finally(() => {
          inFlightRef.current = false
          setIsAttemptingNative(false)
        })
    },
    [containerRef]
  )

  // Detectar estado inicial (PWA standalone, auto-lock en tableta táctil, soporte nativo y cambios de fullscreen)
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return

    const initFrame = window.requestAnimationFrame(() => {
      const standaloneNow = isStandaloneDisplayMode()
      setIsStandalone(standaloneNow)
      const unsupportedNow =
        !standaloneNow &&
        (isAppleMobileBrowser() ||
          !isNativeFullscreenSupported(document as unknown as FullscreenDocumentLike))
      setIsNativeUnsupported(unsupportedNow)

      const nativeElNow = Boolean(getFullscreenElement())
      const initialNative = nativeElNow || standaloneNow
      const shouldAutoLock = shouldAutoLockTabletOnMount({
        autoLockOnTouchTablet,
        autoEnterOnStandalone,
        isStandalone: standaloneNow,
        isTouchDevice: isTouchTabletDevice(),
        search: window.location?.search || '',
      })

      if (initialNative) {
        setIsNativeFullscreen(true)
      }

      if (nativeElNow || shouldAutoLock) {
        isFullscreenRef.current = true
        wantsNativeRef.current = true
        if (initialNative) wasNativeConfirmedRef.current = true
        setIsFullscreen(true)
        onBeforeEnterRef.current?.()
        if (!initialNative && !unsupportedNow) {
          // Intentar entrar directo (funciona en PWA/kiosco/Guardian); si Chrome exige 1 toque,
          // queda armado el listener de captura para engancharlo al instante en el primer toque.
          attemptEnterNative(true)
        }
      }
    })

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        lastHiddenAtRef.current = Date.now()
      }
    }

    const onFullscreenChange = () => {
      const nativeNow = Boolean(getFullscreenElement()) || isStandaloneDisplayMode()
      setIsNativeFullscreen(nativeNow)

      if (nativeNow) {
        exitingIntentRef.current = false
        wasNativeConfirmedRef.current = true
        isFullscreenRef.current = true
        setIsFullscreen(true)
      } else {
        const droppedAfterHidden =
          Date.now() - lastHiddenAtRef.current < HIDDEN_DROP_GRACE_MS
        const keepTabletMode = shouldKeepTabletModeOnFullscreenDrop({
          exitingIntent: exitingIntentRef.current,
          wantsNative: wantsNativeRef.current,
          droppedAfterHidden,
          isTouchDevice: isTouchTabletDevice(),
          wasNativeConfirmed: wasNativeConfirmedRef.current,
          requirePinToExit: requirePinToExitRef.current,
        })

        exitingIntentRef.current = false
        wasNativeConfirmedRef.current = false

        if (keepTabletMode) {
          // Tableta táctil / modo protegido por PIN: jamás salir al menú lateral por roce de borde,
          // notificación o tecla ESC — conservar Modo Tableta y re-enganchar en el siguiente toque.
          isFullscreenRef.current = true
          setIsFullscreen(true)
        } else {
          wantsNativeRef.current = false
          isFullscreenRef.current = false
          setIsFullscreen(false)
        }
      }

      onNativeChangeRef.current?.(nativeNow)
    }

    document.addEventListener('visibilitychange', onVisibilityChange)
    document.addEventListener('fullscreenchange', onFullscreenChange)
    document.addEventListener('webkitfullscreenchange', onFullscreenChange)
    document.addEventListener('mozfullscreenchange', onFullscreenChange)
    document.addEventListener('MSFullscreenChange', onFullscreenChange)

    return () => {
      window.cancelAnimationFrame(initFrame)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      document.removeEventListener('fullscreenchange', onFullscreenChange)
      document.removeEventListener('webkitfullscreenchange', onFullscreenChange)
      document.removeEventListener('mozfullscreenchange', onFullscreenChange)
      document.removeEventListener('MSFullscreenChange', onFullscreenChange)
    }
  }, [autoEnterOnStandalone, autoLockOnTouchTablet, attemptEnterNative])

  const exitFullscreenMode = useCallback(() => {
    const now = Date.now()
    lastToggleAtRef.current = now
    wantsNativeRef.current = false
    wasNativeConfirmedRef.current = false
    exitingIntentRef.current = true
    isFullscreenRef.current = false
    setIsFullscreen(false)
    if (typeof window !== 'undefined' && hasHistorySentinelRef.current) {
      hasHistorySentinelRef.current = false
      try {
        if (window.history.state && (window.history.state as { tegTabletKioskLock?: boolean }).tegTabletKioskLock) {
          window.history.replaceState(null, '', window.location.href)
        }
      } catch {
        // Ignore restricted history API errors
      }
    }
    if (getFullscreenElement()) {
      void exitNativeFullscreen().finally(() => {
        exitingIntentRef.current = false
        setIsNativeFullscreen(isStandaloneDisplayMode())
      })
    } else {
      exitingIntentRef.current = false
      setIsNativeFullscreen(isStandaloneDisplayMode())
    }
  }, [])

  const unlockAndExitFullscreen = useCallback(() => {
    exitFullscreenMode()
  }, [exitFullscreenMode])

  const toggleFullscreen = useCallback(() => {
    const now = Date.now()
    if (now - lastToggleAtRef.current < TOGGLE_DEBOUNCE_MS) return
    lastToggleAtRef.current = now

    if (!isFullscreenRef.current) {
      wantsNativeRef.current = true
      exitingIntentRef.current = false
      isFullscreenRef.current = true
      // 1) Llamar requestFullscreen SINCRÓNICAMENTE antes de cualquier otra operación o estado
      attemptEnterNative()
      // 2) Acciones auxiliares (ej. wakeLock, cerrar modales) y activar layout tableta inmediato
      onBeforeEnterRef.current?.()
      setIsFullscreen(true)
    } else if (requirePinToExitRef.current) {
      // Bloqueado con PIN de Manager: jamás salir sin autorización, abrir modal de PIN
      onExitAttemptRef.current?.()
    } else {
      exitFullscreenMode()
    }
  }, [attemptEnterNative, exitFullscreenMode])

  const retryNativeFullscreen = useCallback((silent?: unknown) => {
    wantsNativeRef.current = true
    exitingIntentRef.current = false
    isFullscreenRef.current = true
    setIsFullscreen(true)
    attemptEnterNative(silent === true)
  }, [attemptEnterNative])

  const needsFullscreenRetry =
    isFullscreen && !isNativeFullscreen && !isStandalone && !isAttemptingNative

  const isExitLocked = Boolean(isFullscreen && requirePinToExit)

  // Candado anti-gesto Atrás de Android (`popstate`) + bloqueo de tecla `ESC` mientras el modo PIN esté activo
  useEffect(() => {
    if (!isExitLocked) return
    if (typeof window === 'undefined') return

    try {
      if (!hasHistorySentinelRef.current) {
        window.history.pushState({ tegTabletKioskLock: true }, '', window.location.href)
        hasHistorySentinelRef.current = true
      }
    } catch {
      // Ignore restricted history contexts
    }

    const onPopState = () => {
      if (!isFullscreenRef.current || !requirePinToExitRef.current || exitingIntentRef.current) {
        return
      }
      try {
        window.history.pushState({ tegTabletKioskLock: true }, '', window.location.href)
      } catch {
        // Ignore restricted history contexts
      }
      if (!getFullscreenElement() && !isStandaloneDisplayMode()) {
        attemptEnterNative(true)
      }
    }

    const onLockedEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (!isFullscreenRef.current || !requirePinToExitRef.current) return
      // Si el modal de PIN ya está abierto, dejar que el modal cierre sin salir de fullscreen
      if (document.querySelector('[data-fullscreen-pin-modal="true"]')) return
      e.preventDefault()
      onExitAttemptRef.current?.()
    }

    window.addEventListener('popstate', onPopState)
    window.addEventListener('keydown', onLockedEscape)
    return () => {
      window.removeEventListener('popstate', onPopState)
      window.removeEventListener('keydown', onLockedEscape)
    }
  }, [isExitLocked, attemptEnterNative])

  // Autorreparación invisible: si Modo Tableta está activo pero la barra del navegador sigue visible
  // (ej. primer toque al abrir en Chrome o tras roce de borde Android), aprovechar el siguiente toque
  // confiable en fase de captura para ocultar el navegador al instante sin perder Modo Tableta.
  useEffect(() => {
    if (!needsFullscreenRetry || isNativeUnsupported) return
    if (typeof window === 'undefined') return

    const onTrustedGestureHeal = (e: Event) => {
      if (!e.isTrusted) return
      if (!wantsNativeRef.current || !isFullscreenRef.current) return
      if (getFullscreenElement() || isStandaloneDisplayMode()) {
        setIsNativeFullscreen(true)
        return
      }
      const target = e.target as HTMLElement | null
      if (
        target?.closest?.(
          '[data-fullscreen-exit="true"], [data-fullscreen-retry="true"], [data-fullscreen-pin-modal="true"]'
        )
      ) {
        return
      }
      const now = Date.now()
      if (now - lastAutoHealAtRef.current < AUTO_HEAL_COOLDOWN_MS) return
      lastAutoHealAtRef.current = now
      attemptEnterNative()
    }

    const onEscExitFallback = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isFullscreenRef.current && !getFullscreenElement()) {
        if (requirePinToExitRef.current) {
          if (!document.querySelector('[data-fullscreen-pin-modal="true"]')) {
            onExitAttemptRef.current?.()
          }
        } else {
          exitFullscreenMode()
        }
      }
    }

    window.addEventListener('click', onTrustedGestureHeal, { capture: true })
    window.addEventListener('touchend', onTrustedGestureHeal, { capture: true, passive: true })
    window.addEventListener('pointerup', onTrustedGestureHeal, { capture: true, passive: true })
    window.addEventListener('keydown', onEscExitFallback)
    return () => {
      window.removeEventListener('click', onTrustedGestureHeal, { capture: true })
      window.removeEventListener('touchend', onTrustedGestureHeal, { capture: true })
      window.removeEventListener('pointerup', onTrustedGestureHeal, { capture: true })
      window.removeEventListener('keydown', onEscExitFallback)
    }
  }, [needsFullscreenRetry, isNativeUnsupported, attemptEnterNative, exitFullscreenMode])

  return {
    isFullscreen,
    isNativeFullscreen,
    isStandalone,
    needsFullscreenRetry,
    isNativeUnsupported,
    isExitLocked,
    toggleFullscreen,
    retryNativeFullscreen,
    exitFullscreenMode,
    unlockAndExitFullscreen,
    setIsFullscreen,
  }
}
