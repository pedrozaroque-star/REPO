/**
 * @module lib/tab-leader-guard
 * @description Coordinador ligero multi-pestaña (Leader/Follower) para tabletas de cocina y tableros de bocina
 * en Tacos Gavilan (`/inventory/preparador`, `/order-ready-board`, `/tablet/blindaje-delivery`).
 *
 * @businessRules
 * - **Una sola pestaña maestra (*Leader*) por módulo y sucursal dentro del mismo navegador:**
 *   - Si solo hay 1 pestaña abierta, asume liderazgo inmediato (`0 ms`) sin retrasar audio ni sincronización.
 *   - Si se abre por error una 2da o 3ra pestaña de la misma tienda en la misma tableta/PC, la pestaña original
 *     conserva el liderazgo y las duplicadas pasan a modo secundario (`isLeader = false`, `hasDuplicateTab = true`),
 *     evitando eco/doble voz en bocinas, doble timbre y lecturas/telemetría redundantes.
 *   - El usuario puede pulsar "Usar esta pestaña" (`takeOver()`) en cualquier pestaña duplicada para transferir
 *     el liderazgo de forma limpia e instantánea.
 *   - Si la pestaña líder se cierra (`pagehide`/`beforeunload`) o muere por falta de memoria en Android,
 *     otra pestaña abierta promueve automáticamente a líder (instantáneo vía `BroadcastChannel` o tras `6s` TTL).
 * - **Deduplicación acústica inter-pestaña (`claimCrossTabVoiceSlot`):**
 *   - Candado rápido en `localStorage` para impedir doble locución del mismo impulso incluso durante los milisegundos
 *     de una transferencia de liderazgo.
 *
 * @dataFlow
 * - Pestaña A <-> `localStorage` (`teg_tab_lease:<key>`) + `BroadcastChannel` (`teg_tab_guard:<key>`) <-> Pestaña B
 * - `useTabLeaderGuard(channelKey)` -> `{ isLeader, hasDuplicateTab, takeOver }`
 *
 * @notes
 * - Soporta navegadores/WebViews antiguos sin `BroadcastChannel` degradando limpiamente a `localStorage` + evento `storage`.
 * - Acepta adaptadores inyectables (`TabLeaderRuntime`) para pruebas automatizadas deterministas en Node/`tsx`.
 */

import { useCallback, useEffect, useRef, useState } from 'react'

export const TAB_LEASE_TTL_MS = 6_000
export const TAB_HEARTBEAT_MS = 2_000

export interface TabLeasePayload {
  tabId: string
  acquiredAt: number
  heartbeatAt: number
  forceVersion: number
}

export interface TabLeaderState {
  isLeader: boolean
  hasDuplicateTab: boolean
  leaderTabId: string | null
}

export type TabGuardMessage =
  | { type: 'HELLO'; tabId: string; ts: number }
  | { type: 'LEADER_HEARTBEAT'; lease: TabLeasePayload }
  | { type: 'LEADER_TAKEOVER'; lease: TabLeasePayload }
  | { type: 'LEADER_RELEASED'; tabId: string }

export interface TabGuardChannelLike {
  postMessage: (msg: TabGuardMessage) => void
  onMessage: (handler: (msg: TabGuardMessage) => void) => () => void
  close: () => void
}

export interface TabGuardStorageLike {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
  onStorage?: (handler: (key: string | null, newValue: string | null) => void) => () => void
}

export interface TabLeaderRuntime {
  storage?: TabGuardStorageLike | null
  createChannel?: (name: string) => TabGuardChannelLike | null
  now?: () => number
  setInterval?: (fn: () => void, ms: number) => any
  clearInterval?: (id: any) => void
  setTimeout?: (fn: () => void, ms: number) => any
  clearTimeout?: (id: any) => void
  onUnload?: (handler: () => void) => () => void
  leaseTtlMs?: number
  heartbeatMs?: number
  tabId?: string
}

export interface TabLeaderController {
  tabId: string
  getState: () => TabLeaderState
  takeOver: () => void
  destroy: () => void
}

function generateTabId(): string {
  const rand = Math.random().toString(36).slice(2, 10)
  return `tab-${Date.now().toString(36)}-${rand}`
}

function parseLease(raw: string | null): TabLeasePayload | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (
      parsed &&
      typeof parsed.tabId === 'string' &&
      parsed.tabId.length > 0 &&
      Number.isFinite(Number(parsed.acquiredAt)) &&
      Number.isFinite(Number(parsed.heartbeatAt))
    ) {
      return {
        tabId: parsed.tabId,
        acquiredAt: Number(parsed.acquiredAt),
        heartbeatAt: Number(parsed.heartbeatAt),
        forceVersion: Number.isFinite(Number(parsed.forceVersion)) ? Number(parsed.forceVersion) : 0
      }
    }
  } catch {
    // ignore malformed storage entry
  }
  return null
}

function isLeaseAlive(lease: TabLeasePayload | null, nowMs: number, ttlMs: number): lease is TabLeasePayload {
  if (!lease) return false
  return nowMs - lease.heartbeatAt < ttlMs
}

/**
 * Compara dos leases vivos para desempate determinista ante apertura simultánea.
 * Devuelve true si `candidate` vence a `incumbent`.
 */
function doesLeaseBeat(candidate: TabLeasePayload, incumbent: TabLeasePayload): boolean {
  if (candidate.forceVersion !== incumbent.forceVersion) {
    return candidate.forceVersion > incumbent.forceVersion
  }
  if (candidate.acquiredAt !== incumbent.acquiredAt) {
    return candidate.acquiredAt < incumbent.acquiredAt
  }
  return candidate.tabId < incumbent.tabId
}

function createBrowserStorage(): TabGuardStorageLike | null {
  if (typeof window === 'undefined' || !window.localStorage) return null
  return {
    getItem: (key) => {
      try {
        return window.localStorage.getItem(key)
      } catch {
        return null
      }
    },
    setItem: (key, value) => {
      try {
        window.localStorage.setItem(key, value)
      } catch {
        // ignore storage quota / private mode errors
      }
    },
    removeItem: (key) => {
      try {
        window.localStorage.removeItem(key)
      } catch {
        // ignore
      }
    },
    onStorage: (handler) => {
      const listener = (ev: StorageEvent) => {
        handler(ev.key, ev.newValue)
      }
      window.addEventListener('storage', listener)
      return () => window.removeEventListener('storage', listener)
    }
  }
}

function createBrowserChannel(name: string): TabGuardChannelLike | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return null
  try {
    const bc = new BroadcastChannel(name)
    return {
      postMessage: (msg) => {
        try {
          bc.postMessage(msg)
        } catch {
          // ignore closed channel
        }
      },
      onMessage: (handler) => {
        const listener = (ev: MessageEvent) => {
          if (ev?.data && typeof ev.data === 'object') {
            handler(ev.data as TabGuardMessage)
          }
        }
        bc.addEventListener('message', listener)
        return () => bc.removeEventListener('message', listener)
      },
      close: () => {
        try {
          bc.close()
        } catch {
          // ignore
        }
      }
    }
  } catch {
    return null
  }
}

export function createTabLeaderGuard(
  channelKey: string,
  onChange: (state: TabLeaderState) => void,
  runtime: TabLeaderRuntime = {}
): TabLeaderController {
  const cleanKey = String(channelKey || '').trim().toLowerCase()
  const storageKey = `teg_tab_lease:${cleanKey}`
  const bcName = `teg_tab_guard:${cleanKey}`
  const tabId = runtime.tabId || generateTabId()
  const nowFn = runtime.now || (() => Date.now())
  const leaseTtlMs = runtime.leaseTtlMs ?? TAB_LEASE_TTL_MS
  const heartbeatMs = runtime.heartbeatMs ?? TAB_HEARTBEAT_MS
  const setIntervalFn = runtime.setInterval || ((fn, ms) => globalThis.setInterval(fn, ms))
  const clearIntervalFn = runtime.clearInterval || ((id) => globalThis.clearInterval(id))
  const setTimeoutFn = runtime.setTimeout || ((fn, ms) => globalThis.setTimeout(fn, ms))
  const clearTimeoutFn = runtime.clearTimeout || ((id) => globalThis.clearTimeout(id))

  const storage = runtime.storage !== undefined ? runtime.storage : createBrowserStorage()
  const channel = runtime.createChannel ? runtime.createChannel(bcName) : createBrowserChannel(bcName)

  let destroyed = false
  let myLease: TabLeasePayload | null = null
  const seenPeers = new Map<string, number>() // peerTabId -> lastSeenMs
  let currentState: TabLeaderState = { isLeader: true, hasDuplicateTab: false, leaderTabId: tabId }

  const prunePeers = (nowMs: number) => {
    for (const [peerId, seenAt] of seenPeers.entries()) {
      if (nowMs - seenAt > leaseTtlMs * 2) {
        seenPeers.delete(peerId)
      }
    }
  }

  const emitIfChanged = (next: TabLeaderState) => {
    if (destroyed) return
    if (
      currentState.isLeader === next.isLeader &&
      currentState.hasDuplicateTab === next.hasDuplicateTab &&
      currentState.leaderTabId === next.leaderTabId
    ) {
      return
    }
    currentState = next
    onChange(next)
  }

  const readStoredLease = (): TabLeasePayload | null => {
    if (!storage) return null
    return parseLease(storage.getItem(storageKey))
  }

  const writeStoredLease = (lease: TabLeasePayload) => {
    if (!storage) return
    storage.setItem(storageKey, JSON.stringify(lease))
  }

  const syncState = (forcedLeader?: TabLeasePayload | null) => {
    if (destroyed) return
    const nowMs = nowFn()
    prunePeers(nowMs)

    const stored = forcedLeader !== undefined ? forcedLeader : readStoredLease()
    const aliveStored = isLeaseAlive(stored, nowMs, leaseTtlMs) ? stored : null

    if (aliveStored && aliveStored.tabId !== tabId) {
      seenPeers.set(aliveStored.tabId, nowMs)
      if (myLease && doesLeaseBeat(myLease, aliveStored)) {
        // Nuestro lease (ej. forceVersion o acquiredAt anterior) gana el desempate
        myLease = { ...myLease, heartbeatAt: nowMs }
        writeStoredLease(myLease)
        channel?.postMessage({ type: 'LEADER_HEARTBEAT', lease: myLease })
        emitIfChanged({ isLeader: true, hasDuplicateTab: seenPeers.size > 0, leaderTabId: tabId })
        return
      }
      myLease = null
      emitIfChanged({ isLeader: false, hasDuplicateTab: true, leaderTabId: aliveStored.tabId })
      return
    }

    // No existe otro líder vivo -> reclamar / renovar liderazgo
    const baseAcquired = myLease?.acquiredAt ?? aliveStored?.acquiredAt ?? nowMs
    const baseForce = myLease?.forceVersion ?? aliveStored?.forceVersion ?? 0
    myLease = {
      tabId,
      acquiredAt: baseAcquired,
      heartbeatAt: nowMs,
      forceVersion: baseForce
    }
    writeStoredLease(myLease)
    channel?.postMessage({ type: 'LEADER_HEARTBEAT', lease: myLease })
    emitIfChanged({ isLeader: true, hasDuplicateTab: seenPeers.size > 0, leaderTabId: tabId })
  }

  const handleMessage = (msg: TabGuardMessage) => {
    if (destroyed || !msg) return
    const nowMs = nowFn()

    if (msg.type === 'HELLO') {
      if (msg.tabId && msg.tabId !== tabId) {
        seenPeers.set(msg.tabId, nowMs)
        if (myLease) {
          myLease = { ...myLease, heartbeatAt: nowMs }
          writeStoredLease(myLease)
          channel?.postMessage({ type: 'LEADER_HEARTBEAT', lease: myLease })
        }
        emitIfChanged({
          isLeader: Boolean(myLease),
          hasDuplicateTab: true,
          leaderTabId: myLease ? tabId : currentState.leaderTabId
        })
      }
      return
    }

    if (msg.type === 'LEADER_TAKEOVER' && msg.lease?.tabId) {
      if (msg.lease.tabId !== tabId) {
        seenPeers.set(msg.lease.tabId, nowMs)
        myLease = null
        emitIfChanged({ isLeader: false, hasDuplicateTab: true, leaderTabId: msg.lease.tabId })
      }
      return
    }

    if (msg.type === 'LEADER_HEARTBEAT' && msg.lease?.tabId) {
      if (msg.lease.tabId !== tabId) {
        seenPeers.set(msg.lease.tabId, nowMs)
        syncState(msg.lease)
      }
      return
    }

    if (msg.type === 'LEADER_RELEASED' && msg.tabId) {
      if (msg.tabId !== tabId) {
        seenPeers.delete(msg.tabId)
        if (!myLease) {
          syncState(null)
        } else {
          emitIfChanged({ isLeader: true, hasDuplicateTab: seenPeers.size > 0, leaderTabId: tabId })
        }
      }
    }
  }

  const unsubChannel = channel ? channel.onMessage(handleMessage) : null
  const unsubStorage = storage?.onStorage
    ? storage.onStorage((key, newValue) => {
        if (destroyed || key !== storageKey) return
        const parsed = parseLease(newValue)
        if (!parsed) {
          syncState(null)
        } else if (parsed.tabId !== tabId) {
          seenPeers.set(parsed.tabId, nowFn())
          syncState(parsed)
        }
      })
    : null

  // Elección inicial inmediata (0 ms si no hay líder activo)
  syncState()
  channel?.postMessage({ type: 'HELLO', tabId, ts: nowFn() })

  // Verificación breve (120 ms) para resolver aperturas simultáneas al mismo milisegundo
  const settleTimer = setTimeoutFn(() => {
    if (!destroyed) syncState()
  }, 120)

  const hbInterval = setIntervalFn(() => {
    if (!destroyed) syncState()
  }, heartbeatMs)

  const releaseLeadership = () => {
    const wasLeader = Boolean(myLease)
    // Limpiar myLease ANTES de tocar storage/channel para evitar que un evento storage/heartbeat síncrono
    // de la nueva pestaña líder haga que esta pestaña saliente vuelva a ganar el desempate.
    myLease = null
    if (wasLeader) {
      const stored = readStoredLease()
      if (!stored || stored.tabId === tabId) {
        storage?.removeItem(storageKey)
      }
    }
    channel?.postMessage({ type: 'LEADER_RELEASED', tabId })
  }

  let unsubUnload: (() => void) | null = null
  if (runtime.onUnload) {
    unsubUnload = runtime.onUnload(releaseLeadership)
  } else if (typeof window !== 'undefined') {
    const onPageExit = () => releaseLeadership()
    window.addEventListener('pagehide', onPageExit)
    window.addEventListener('beforeunload', onPageExit)
    unsubUnload = () => {
      window.removeEventListener('pagehide', onPageExit)
      window.removeEventListener('beforeunload', onPageExit)
    }
  }

  const takeOver = () => {
    if (destroyed) return
    const nowMs = nowFn()
    const existing = readStoredLease()
    const nextForce = Math.max(nowMs, (existing?.forceVersion ?? 0) + 1)
    myLease = {
      tabId,
      acquiredAt: nowMs,
      heartbeatAt: nowMs,
      forceVersion: nextForce
    }
    writeStoredLease(myLease)
    channel?.postMessage({ type: 'LEADER_TAKEOVER', lease: myLease })
    emitIfChanged({ isLeader: true, hasDuplicateTab: seenPeers.size > 0, leaderTabId: tabId })
  }

  const destroy = () => {
    if (destroyed) return
    destroyed = true
    clearTimeoutFn(settleTimer)
    clearIntervalFn(hbInterval)
    releaseLeadership()
    unsubChannel?.()
    unsubStorage?.()
    unsubUnload?.()
    channel?.close()
  }

  return {
    tabId,
    getState: () => currentState,
    takeOver,
    destroy
  }
}

/**
 * Candado acústico inter-pestaña en `localStorage`: impide que dos pestañas del mismo navegador
 * anuncien por voz el mismo impulso de orden incluso durante una transición de liderazgo.
 */
export function claimCrossTabVoiceSlot(
  slotKey: string,
  eventTimestampMs: number = Date.now(),
  windowMs: number = 3_500,
  storageOverride?: TabGuardStorageLike | null,
  nowMsOverride?: number
): boolean {
  const storage = storageOverride !== undefined ? storageOverride : createBrowserStorage()
  if (!storage) return true

  const fullKey = `teg_voice_slot:${String(slotKey || '').trim().toUpperCase()}`
  const nowMs = nowMsOverride ?? Date.now()
  try {
    const raw = storage.getItem(fullKey)
    if (raw) {
      const parsed = JSON.parse(raw) as { eventMs?: number; claimedAt?: number }
      const prevEventMs = Number(parsed?.eventMs || 0)
      const prevClaimedAt = Number(parsed?.claimedAt || 0)
      const sameEventWithin15s =
        Number.isFinite(prevEventMs) &&
        prevEventMs > 0 &&
        Math.abs(eventTimestampMs - prevEventMs) < 1_600 &&
        Number.isFinite(prevClaimedAt) &&
        nowMs - prevClaimedAt < 15_000
      const withinCooldown = Number.isFinite(prevClaimedAt) && nowMs - prevClaimedAt < windowMs
      if (sameEventWithin15s || withinCooldown) {
        return false
      }
    }
    storage.setItem(fullKey, JSON.stringify({ eventMs: eventTimestampMs, claimedAt: nowMs }))
    return true
  } catch {
    return true
  }
}

/**
 * Hook de React para coordinar liderazgo entre pestañas abiertas del mismo módulo y sucursal.
 */
export function useTabLeaderGuard(channelKey: string | null): {
  isLeader: boolean
  hasDuplicateTab: boolean
  takeOver: () => void
} {
  const [state, setState] = useState<TabLeaderState>({
    isLeader: true,
    hasDuplicateTab: false,
    leaderTabId: null
  })
  const controllerRef = useRef<TabLeaderController | null>(null)

  useEffect(() => {
    if (!channelKey) {
      setState({ isLeader: true, hasDuplicateTab: false, leaderTabId: null })
      return
    }
    const ctrl = createTabLeaderGuard(channelKey, (next) => {
      setState(next)
    })
    controllerRef.current = ctrl
    setState(ctrl.getState())
    return () => {
      ctrl.destroy()
      if (controllerRef.current === ctrl) {
        controllerRef.current = null
      }
    }
  }, [channelKey])

  const takeOver = useCallback(() => {
    controllerRef.current?.takeOver()
  }, [])

  return {
    isLeader: state.isLeader,
    hasDuplicateTab: state.hasDuplicateTab,
    takeOver
  }
}
