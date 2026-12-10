/**
 * @module components/gavilan-pos/TimeClockModal
 * @description Pantalla Toast-Style de Bloqueo por PIN y Reloj Checador de Empleados ("Toast ON STEROIDS")
 *              para terminales Gavilan POS: Entradas, Salidas, Breaks Pagados (10 min), Lunches CA §512
 *              (30 min No Pagados con candado mínimo y override de PIN de gerente), 2.º Lunch >10h,
 *              Meal Waiver digital 5–6h, Declaración de Propinas en Efectivo (>= $0.00), Desglose de
 *              5 Reglas de Horas Extra de California, Ticket Térmico 80mm ESC/POS y Tablero de Personal en Turno.
 *
 * @businessRules
 * - Diseño 100% Light Mode SM TEG (sin fondos negros tipo IA, sin selectores oscuros, cero emojis, bilingüe ES/EN).
 * - Paridad con auditoría en vivo de ToastWeb (#5 LA Broadway): `maskPasscode: true`, `No auto clock-outs`,
 *   ventana de horario `±15 min`, 5 reglas de Overtime California (`>40h sem 1.5x`, `>8h día 1.5x`, `>12h día 2.0x`,
 *   `7.º día ≤8h 1.5x`, `7.º día >8h 2.0x`), y propinas negativas prohibidas (`>= $0.00`).
 * - Superioridad legal California §512/§226.7: bloquea regreso anticipado de Lunch <30 min salvo PIN de gerente
 *   verificado en `/api/gavilan-pos/manager-approval`; bloquea `CLOCK_OUT` mientras exista un Break o Lunch abierto;
 *   exige atestación CA (`SÍ`/`NO`) al salir; nunca persiste el PIN en texto plano.
 *
 * @dataFlow
 * - `POST /api/gavilan-pos/overview` (`PUNCH_TIMECLOCK`) -> persiste en `gavilan_pos_timeclock_entries` y sincroniza RONOS.
 * - `POST /api/gavilan-pos/manager-approval` (`VERIFY`) -> autoriza regreso anticipado `<30m` en Lunch.
 * - `dispatchTimeSlipHardwarePrint()` (`lib/gavilan-pos/escpos-builder.ts`) -> imprime Ticket Térmico 80mm ESC/POS.
 *
 * @notes
 * - Soporta apertura directa vía `?openModal=timeclock` o `?openModal=lock` desde `app/gavilan-pos/terminal/page.tsx`.
 */

'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
    AlertTriangle,
    Banknote,
    CheckCircle2,
    Clock,
    Coffee,
    Delete,
    FileSignature,
    KeyRound,
    Loader2,
    Lock,
    LogIn,
    LogOut,
    Printer,
    RefreshCw,
    ShieldAlert,
    ShieldCheck,
    Unlock,
    UserCheck,
    Users,
    Utensils,
    X,
} from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import {
    GAVILAN_POS_TIPS_ENABLED,
    CA_LUNCH_MIN_MINUTES,
    CA_REST_BREAK_MIN_MINUTES,
    SCHEDULE_ENFORCEMENT_WINDOW_MINUTES,
    computeCaliforniaOvertimeBreakdown,
    deriveEmployeeShiftSummary,
    groupTimeclockEntriesByEmployee,
    normalizeEmployeeNameKey,
    type EmployeeShiftSummary,
    type PosJobCode,
    type TimeclockEntryRecord,
    type TimeclockPunchType,
} from '@/lib/gavilan-pos/pos-engine'
import {
    dispatchTimeSlipHardwarePrint,
    type EscPosTimeSlipPayload,
    type TerminalConfig,
} from '@/lib/gavilan-pos/escpos-builder'
import {
    playPosErrorTone,
    playPosKeyClear,
    playPosKeyTap,
    playPosSuccessChime,
} from '@/lib/gavilan-pos/pos-audio'
import {
    matchOfflinePinRecord,
    saveOfflinePinRecord,
} from '@/lib/gavilan-pos/pin-hash'

const OFFLINE_PUNCHES_STORAGE_KEY = 'gavilan_pos_offline_punches_v1'

interface QueuedOfflinePunch {
    id: string
    action: 'PUNCH_TIMECLOCK'
    payload: Record<string, any>
    queuedAt: string
}

function readOfflinePunchesFromStorage(): QueuedOfflinePunch[] {
    if (typeof window === 'undefined') return []
    try {
        const raw = window.localStorage.getItem(OFFLINE_PUNCHES_STORAGE_KEY)
        if (!raw) return []
        const parsed = JSON.parse(raw)
        return Array.isArray(parsed) ? parsed : []
    } catch {
        return []
    }
}

function writeOfflinePunchesToStorage(queue: QueuedOfflinePunch[]): void {
    if (typeof window === 'undefined') return
    try {
        window.localStorage.setItem(OFFLINE_PUNCHES_STORAGE_KEY, JSON.stringify(queue))
    } catch {
        // ignore storage quota errors
    }
}

type PinResolveResult =
    | { ok: true; employeeName: string; jobCode: PosJobCode; isManager: boolean; offlineVerified: boolean }
    | { ok: false; reason: 'SERVER_REJECTED' | 'OFFLINE_MISS' }

export type TimeClockModalInitialMode = 'PASSCODE_LOCK' | 'TIMECLOCK' | 'ACTIVE_STAFF'

export interface TimeClockModalProps {
    open: boolean
    initialMode?: TimeClockModalInitialMode
    lockReason?: 'MANUAL' | 'IDLE_TIMEOUT' | null
    onClose: () => void
    storeNumber: number
    storeName: string
    terminalLabel: string
    businessDate: string
    timeclockEntries: TimeclockEntryRecord[]
    terminalConfig: TerminalConfig
    authHeaders: Record<string, string>
    activeCashierName?: string
    activeCashierJob?: PosJobCode
    isOnline?: boolean
    onNetworkStatusChange?: (online: boolean) => void
    onUnlockRegister: (employeeName: string, job: PosJobCode) => void
    onPunchSuccess: (entry: TimeclockEntryRecord) => void
    onRefreshTimeclock?: () => Promise<void>
}

interface RoleOption {
    jobCode: PosJobCode
    toastLabel: string
    i18nKey: string
}

const JOB_ROLE_OPTIONS: RoleOption[] = [
    { jobCode: 'CASHIER', toastLabel: 'Cashier', i18nKey: 'role_cashier' },
    { jobCode: 'COOK', toastLabel: 'Cook', i18nKey: 'role_cook' },
    { jobCode: 'SHIFT_LEADER', toastLabel: 'Shift Leader', i18nKey: 'role_shift_leader' },
    { jobCode: 'ASST_MANAGER', toastLabel: 'Asst Manager', i18nKey: 'role_asst_manager' },
    { jobCode: 'MANAGER', toastLabel: 'Manager', i18nKey: 'role_manager' },
]

function formatCaliforniaClock(date: Date): { timeText: string; dateText: string } {
    try {
        const timeText = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Los_Angeles',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: true,
        }).format(date)
        const dateText = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Los_Angeles',
            weekday: 'short',
            month: 'short',
            day: 'numeric',
            year: 'numeric',
        }).format(date)
        return { timeText: `${timeText} PT`, dateText }
    } catch {
        return { timeText: date.toLocaleTimeString(), dateText: date.toLocaleDateString() }
    }
}

function formatShortPtTime(iso: string | null): string {
    if (!iso) return '--:--'
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return '--:--'
    try {
        return new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Los_Angeles',
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
        }).format(d)
    } catch {
        return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    }
}

function formatDurationHm(totalMinutes: number): string {
    const mins = Math.max(0, Math.floor(totalMinutes))
    const h = Math.floor(mins / 60)
    const m = mins % 60
    return `${h}h ${String(m).padStart(2, '0')}m`
}

function formatTimerMmSs(totalSeconds: number): string {
    const sec = Math.max(0, Math.floor(totalSeconds))
    const m = Math.floor(sec / 60)
    const s = sec % 60
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function roleLabelToJobCode(roleStr: string): PosJobCode {
    const n = String(roleStr || '').toLowerCase()
    if (n.includes('asst') || n.includes('asistente')) return 'ASST_MANAGER'
    if (n.includes('manager') || n.includes('gerente')) return 'MANAGER'
    if (n.includes('leader') || n.includes('lider') || n.includes('líder')) return 'SHIFT_LEADER'
    if (n.includes('cook') || n.includes('taquero') || n.includes('cocinero') || n.includes('parrilla')) return 'COOK'
    return 'CASHIER'
}

export default function TimeClockModal(props: TimeClockModalProps) {
    const {
        open,
        initialMode = 'TIMECLOCK',
        lockReason = null,
        onClose,
        storeNumber,
        storeName,
        terminalLabel,
        businessDate,
        timeclockEntries,
        terminalConfig,
        authHeaders,
        activeCashierName,
        activeCashierJob = 'CASHIER',
        isOnline = true,
        onNetworkStatusChange,
        onUnlockRegister,
        onPunchSuccess,
        onRefreshTimeclock,
    } = props

    const { t, language, setLanguage } = useLanguage()
    const isEs = language === 'es'
    const tc = useCallback(
        (key: string, vars?: Record<string, string | number>) => {
            let s = t(`gavilan_pos.timeclock.${key}`)
            if (vars) {
                for (const [k, v] of Object.entries(vars)) {
                    s = s.replace(`{${k}}`, String(v))
                }
            }
            return s
        },
        [t]
    )

    const [activeTab, setActiveTab] = useState<'punch' | 'staff'>('punch')
    const [lockScreenShowsTimeclock, setLockScreenShowsTimeclock] = useState(false)
    const [verifiedLockUser, setVerifiedLockUser] = useState<{ employeeName: string; jobCode: PosJobCode; pin: string; offlineVerified?: boolean } | null>(null)
    const [pendingOfflinePunchesCount, setPendingOfflinePunchesCount] = useState<number>(() => readOfflinePunchesFromStorage().length)
    const flushingOfflinePunchesRef = useRef<boolean>(false)
    const [nowMs, setNowMs] = useState<number>(() => Date.now())
    const [pinInput, setPinInput] = useState('')
    const [selectedEmployeeName, setSelectedEmployeeName] = useState(activeCashierName || '')
    const [selectedJob, setSelectedJob] = useState<PosJobCode>(activeCashierJob)
    const [punchPanelFocused, setPunchPanelFocused] = useState(true)

    // Clock-out shift review step
    const [clockOutReviewOpen, setClockOutReviewOpen] = useState(false)
    const [attestationAnswer, setAttestationAnswer] = useState<'YES' | 'NO' | null>(null)
    const [cashTipsText, setCashTipsText] = useState('0.00')
    const [isSeventhDay, setIsSeventhDay] = useState(false)

    // Manager PIN override for early lunch return (< 30m CA §512)
    const [overrideOpen, setOverrideOpen] = useState(false)
    const [overridePin, setOverridePin] = useState('')
    const [overrideBusy, setOverrideBusy] = useState(false)
    const [overrideError, setOverrideError] = useState('')

    // Feedback & async states
    const [busyPunch, setBusyPunch] = useState(false)
    const [printBusy, setPrintBusy] = useState(false)
    const [refreshing, setRefreshing] = useState(false)
    const [feedback, setFeedback] = useState<{ tone: 'ok' | 'warn' | 'err'; text: string } | null>(null)
    const [lastSlip, setLastSlip] = useState<EscPosTimeSlipPayload | null>(null)
    const [pressedKey, setPressedKey] = useState<string | null>(null)
    const pressedKeyTimerRef = useRef<number | null>(null)

    const punchSectionRef = useRef<HTMLDivElement | null>(null)

    const flashPressedKey = useCallback((keyId: string) => {
        setPressedKey(keyId)
        if (pressedKeyTimerRef.current) window.clearTimeout(pressedKeyTimerRef.current)
        pressedKeyTimerRef.current = window.setTimeout(() => setPressedKey(null), 95)
    }, [])

    useEffect(() => {
        return () => {
            if (pressedKeyTimerRef.current) window.clearTimeout(pressedKeyTimerRef.current)
        }
    }, [])

    // Auto-flush queued offline TimeClock punches once server connectivity returns
    const flushOfflinePunches = useCallback(async () => {
        if (flushingOfflinePunchesRef.current) return
        const queued = readOfflinePunchesFromStorage()
        setPendingOfflinePunchesCount(queued.length)
        if (queued.length === 0) return
        if (typeof navigator !== 'undefined' && !navigator.onLine) return
        flushingOfflinePunchesRef.current = true
        try {
            const res = await fetch('/api/gavilan-pos/overview', {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json', ...authHeaders },
                signal: AbortSignal.timeout(12_000),
                body: JSON.stringify({
                    action: 'SYNC_OFFLINE_OUTBOX',
                    events: queued,
                }),
            })
            if (!res.ok) return
            onNetworkStatusChange?.(true)
            const data = await res.json().catch(() => ({}))
            const failedIds = new Set(
                (Array.isArray(data?.results) ? data.results : [])
                    .filter((r: any) => !r.ok)
                    .map((r: any) => String(r.id))
            )
            const remaining = queued.filter(ev => failedIds.has(ev.id))
            writeOfflinePunchesToStorage(remaining)
            setPendingOfflinePunchesCount(remaining.length)
            const syncedCount = queued.length - remaining.length
            if (syncedCount > 0) {
                setFeedback({
                    tone: 'ok',
                    text: tc('offline_punches_synced_ok', { count: syncedCount }),
                })
                await onRefreshTimeclock?.()
            }
        } catch {
            // remain queued until connectivity returns
        } finally {
            flushingOfflinePunchesRef.current = false
        }
    }, [authHeaders, onNetworkStatusChange, onRefreshTimeclock, tc])

    useEffect(() => {
        if (isOnline && pendingOfflinePunchesCount > 0) {
            void flushOfflinePunches()
        }
    }, [isOnline, pendingOfflinePunchesCount, flushOfflinePunches])

    useEffect(() => {
        const onWindowOnline = () => {
            void flushOfflinePunches()
        }
        window.addEventListener('online', onWindowOnline)
        return () => window.removeEventListener('online', onWindowOnline)
    }, [flushOfflinePunches])

    // Sync initial mode on open
    useEffect(() => {
        if (!open) return
        setNowMs(Date.now())
        setPinInput('')
        setFeedback(null)
        setClockOutReviewOpen(false)
        setOverrideOpen(false)
        setOverridePin('')
        setOverrideError('')
        setLockScreenShowsTimeclock(false)
        setVerifiedLockUser(null)
        if (initialMode === 'PASSCODE_LOCK') {
            setSelectedEmployeeName('')
        }
        if (initialMode === 'ACTIVE_STAFF') {
            setActiveTab('staff')
        } else {
            setActiveTab('punch')
            setPunchPanelFocused(initialMode === 'TIMECLOCK')
        }
        if (activeCashierName && !selectedEmployeeName) {
            setSelectedEmployeeName(activeCashierName)
        }
        setSelectedJob(activeCashierJob)
    }, [open, initialMode, activeCashierName, activeCashierJob])

    // Escape closes TimeClock/Active Staff modal, but NEVER bypasses strict PASSCODE_LOCK fullscreen sign-in
    useEffect(() => {
        if (!open) return
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !busyPunch && initialMode !== 'PASSCODE_LOCK') {
                onClose()
                return
            }
            if (initialMode === 'PASSCODE_LOCK' && !lockScreenShowsTimeclock && !busyPunch) {
                if (/^[0-9]$/.test(e.key)) {
                    setPinInput(prev => (prev.length < 6 ? prev + e.key : prev))
                } else if (e.key === 'Backspace') {
                    setPinInput(prev => prev.slice(0, -1))
                }
            }
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [open, busyPunch, onClose, initialMode, lockScreenShowsTimeclock])

    // Live 1s clock (pauses when tab is hidden or modal closed per server/frontend hygiene)
    useEffect(() => {
        if (!open) return
        const id = window.setInterval(() => {
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
            setNowMs(Date.now())
        }, 1000)
        return () => window.clearInterval(id)
    }, [open])

    // Scope strictly to active business date & store so prior-day entries never inflate today's shift/OT math
    const scopedEntries = useMemo(
        () =>
            (timeclockEntries || []).filter(
                e =>
                    (!e.business_date || e.business_date === businessDate) &&
                    (!e.store_number || Number(e.store_number) === storeNumber)
            ),
        [timeclockEntries, businessDate, storeNumber]
    )

    // Group entries by employee for Mode 2 & live shift state machine
    const staffSummaries = useMemo(
        () => groupTimeclockEntriesByEmployee(scopedEntries, nowMs),
        [scopedEntries, nowMs]
    )

    // Default employee selection to first clocked-in staff member if none entered yet
    useEffect(() => {
        if (!open) return
        if (!selectedEmployeeName.trim() && staffSummaries.length > 0) {
            setSelectedEmployeeName(staffSummaries[0].employeeName)
            setSelectedJob(roleLabelToJobCode(staffSummaries[0].employeeRole))
        }
    }, [open, staffSummaries, selectedEmployeeName])

    const selectedEmpKey = useMemo(() => normalizeEmployeeNameKey(selectedEmployeeName), [selectedEmployeeName])

    const matchedStaffSelectValue = useMemo(() => {
        if (!selectedEmpKey) return ''
        return staffSummaries.find(s => normalizeEmployeeNameKey(s.employeeName) === selectedEmpKey)?.employeeName || ''
    }, [staffSummaries, selectedEmpKey])

    const selectedEmpSummary: EmployeeShiftSummary | null = useMemo(() => {
        if (!selectedEmpKey) return null
        const empEntries = scopedEntries.filter(
            e => normalizeEmployeeNameKey(e.employee_name) === selectedEmpKey
        )
        if (empEntries.length === 0) return null
        return deriveEmployeeShiftSummary(empEntries, nowMs, {
            isSeventhConsecutiveDay: isSeventhDay,
        })
    }, [selectedEmpKey, scopedEntries, nowMs, isSeventhDay])

    const clockDisplay = useMemo(() => formatCaliforniaClock(new Date(nowMs)), [nowMs])

    const kpiStats = useMemo(() => {
        const activeCount = staffSummaries.filter(
            s => s.status === 'CLOCKED_IN' || s.status === 'ON_BREAK_10' || s.status === 'ON_LUNCH_30'
        ).length
        const onBreakCount = staffSummaries.filter(
            s => s.status === 'ON_BREAK_10' || s.status === 'ON_LUNCH_30'
        ).length
        const caAlertCount = staffSummaries.filter(s =>
            s.anomalies.some(a =>
                a === 'APPROACHING_5TH_HR' ||
                a === 'MEAL_PENALTY_5TH_HR' ||
                a === 'SECOND_MEAL_DUE_10H' ||
                a === 'SHORT_LUNCH_UNDER_30M'
            )
        ).length
        const totalPayableHrs = staffSummaries.reduce((sum, s) => sum + s.overtime.payableHours, 0)
        return { activeCount, onBreakCount, caAlertCount, totalPayableHrs }
    }, [staffSummaries])

    const activeJobLabel = useMemo(() => {
        const found = JOB_ROLE_OPTIONS.find(r => r.jobCode === selectedJob)
        return found ? found.toastLabel : 'Cashier'
    }, [selectedJob])

    const handleKeypadDigit = (digit: string) => {
        playPosKeyTap()
        flashPressedKey(digit)
        setPinInput(prev => (prev.length >= 6 ? prev : prev + digit))
    }

    const handleKeypadClear = () => {
        playPosKeyClear()
        flashPressedKey('CLEAR')
        setPinInput('')
        setFeedback(null)
    }

    const handleKeypadBackspace = () => {
        playPosKeyClear()
        flashPressedKey('DEL')
        setPinInput(prev => prev.slice(0, -1))
    }

    const resolveEmployeeByPin = useCallback(async (pin: string): Promise<PinResolveResult> => {
        try {
            const res = await fetch('/api/gavilan-pos/manager-approval', {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json', ...authHeaders },
                signal: AbortSignal.timeout(6_000),
                body: JSON.stringify({
                    action: 'RESOLVE_PIN',
                    pin,
                    storeNumber,
                }),
            })
            onNetworkStatusChange?.(true)
            const data = await res.json().catch(() => ({}))
            if (res.ok && data?.ok && data?.employeeName) {
                const employeeName = String(data.employeeName)
                const jobCode = (data.jobCode || 'CASHIER') as PosJobCode
                const isManager = Boolean(data.isManager)
                saveOfflinePinRecord({
                    storeNumber,
                    pin,
                    employeeName,
                    jobCode,
                    isManager,
                })
                return {
                    ok: true,
                    employeeName,
                    jobCode,
                    isManager,
                    offlineVerified: false,
                }
            }
            // Live server explicitly rejected the PIN (HTTP 400/401/403/429) — NEVER fallback to offline cache
            return { ok: false, reason: 'SERVER_REJECTED' }
        } catch {
            // True network error / timeout — fallback strictly to salted SHA-256 offline PIN cache (30d TTL)
            onNetworkStatusChange?.(false)
            const cached = matchOfflinePinRecord(storeNumber, pin)
            if (cached) {
                return {
                    ok: true,
                    employeeName: cached.employeeName,
                    jobCode: cached.jobCode,
                    isManager: cached.isManager,
                    offlineVerified: true,
                }
            }
            return { ok: false, reason: 'OFFLINE_MISS' }
        }
    }, [authHeaders, storeNumber, onNetworkStatusChange])

    const handleUnlockRegisterClick = async () => {
        if (pinInput.length < 4) {
            setFeedback({ tone: 'err', text: tc('pin_required_err') })
            return
        }
        setBusyPunch(true)
        setFeedback(null)
        try {
            // Toast-style PIN-First lookup: resolve real employee name & role automatically from RONOS / Manager PIN (or salted SHA-256 offline cache on network outage)
            const resolved = await resolveEmployeeByPin(pinInput)
            if (resolved.ok) {
                playPosSuccessChime()
                setSelectedEmployeeName(resolved.employeeName)
                setSelectedJob(resolved.jobCode)
                if (initialMode === 'PASSCODE_LOCK' && !lockScreenShowsTimeclock) {
                    setVerifiedLockUser({
                        employeeName: resolved.employeeName,
                        jobCode: resolved.jobCode,
                        pin: pinInput,
                        offlineVerified: resolved.offlineVerified,
                    })
                    setPinInput('')
                    return
                }
                setPinInput('')
                onUnlockRegister(resolved.employeeName, resolved.jobCode)
                return
            }

            // In strict fullscreen lock mode, NEVER unlock without a verified RONOS / Manager PIN (or salted SHA-256 offline match during outage)
            if (initialMode === 'PASSCODE_LOCK') {
                playPosErrorTone()
                setPinInput('')
                setFeedback({
                    tone: 'err',
                    text: resolved.reason === 'OFFLINE_MISS' ? tc('pin_offline_cache_miss_err') : tc('pin_not_found_ronos_err'),
                })
                return
            }

            // Fallback if manual name selected in standard TimeClock modal
            const cleanName = selectedEmployeeName.trim()
            if (!cleanName) {
                setPinInput('')
                setFeedback({
                    tone: 'err',
                    text: resolved.reason === 'OFFLINE_MISS' ? tc('pin_offline_cache_miss_err') : tc('pin_not_found_ronos_err'),
                })
                return
            }
            const isElevatedJob = selectedJob !== 'CASHIER' && selectedJob !== 'COOK'
            if (isElevatedJob) {
                const res = await fetch('/api/gavilan-pos/manager-approval', {
                    method: 'POST',
                    credentials: 'include',
                    headers: { 'Content-Type': 'application/json', ...authHeaders },
                    signal: AbortSignal.timeout(12_000),
                    body: JSON.stringify({
                        action: 'VERIFY',
                        pin: pinInput,
                        approvalType: 'TERMINAL_UNLOCK',
                        storeNumber,
                        note: `Passcode Lock Unlock as ${selectedJob} (${cleanName})`,
                    }),
                })
                const data = await res.json().catch(() => ({}))
                if (!res.ok || !data?.ok) {
                    setFeedback({
                        tone: 'err',
                        text: String(data?.error || tc('elevated_pin_invalid')),
                    })
                    return
                }
            }
            setPinInput('')
            onUnlockRegister(cleanName, selectedJob)
        } catch (err: any) {
            setFeedback({ tone: 'err', text: err?.message || tc('pin_verify_err') })
        } finally {
            setBusyPunch(false)
        }
    }

    const buildSlipPayloadFromSummary = useCallback(
        (summary: EmployeeShiftSummary | null, punchType: TimeclockPunchType, opts?: { cashTipsUsd?: number; attestationSigned?: boolean; empName?: string; empRole?: string }): EscPosTimeSlipPayload => {
            const labelMap: Record<TimeclockPunchType, string> = {
                CLOCK_IN: isEs ? 'ENTRADA (CLOCK IN)' : 'CLOCK IN',
                START_REST_BREAK_10: isEs ? 'INICIO BREAK 10m (PAGADO)' : 'START 10m BREAK (PAID)',
                END_REST_BREAK_10: isEs ? 'FIN BREAK 10m' : 'END 10m BREAK',
                START_MEAL_BREAK_30: isEs ? 'INICIO LUNCH 30m (CA §512)' : 'START 30m LUNCH (CA §512)',
                END_MEAL_BREAK_30: isEs ? 'FIN LUNCH 30m' : 'END 30m LUNCH',
                MEAL_WAIVER_5_6H: isEs ? 'RENUNCIA COMIDA 5-6H' : '5-6H MEAL WAIVER',
                CLOCK_OUT: isEs ? 'SALIDA (CLOCK OUT)' : 'CLOCK OUT',
            }
            const ot = summary?.overtime || computeCaliforniaOvertimeBreakdown({
                grossShiftMinutes: 0,
                unpaidMealMinutes: 0,
                paidRestMinutes: 0,
                isSeventhConsecutiveDay: isSeventhDay,
            })
            return {
                storeNumber,
                storeName,
                businessDate,
                terminalLabel,
                employeeName: opts?.empName || summary?.employeeName || selectedEmployeeName.trim() || 'Employee',
                employeeRole: opts?.empRole || summary?.employeeRole || activeJobLabel,
                punchType,
                punchLabel: labelMap[punchType] || punchType,
                punchTimeLabel: formatCaliforniaClock(new Date()).timeText,
                clockInLabel: summary?.clockInAt ? formatShortPtTime(summary.clockInAt) : undefined,
                clockOutLabel: punchType === 'CLOCK_OUT' ? formatShortPtTime(new Date().toISOString()) : (summary?.clockOutAt ? formatShortPtTime(summary.clockOutAt) : undefined),
                totalHours: ot.totalShiftHours,
                unpaidMealMinutes: ot.unpaidMealMinutes,
                paidRestMinutes: ot.paidRestMinutes,
                payableHours: ot.payableHours,
                regularHours: ot.regularHours,
                overtime15Hours: ot.overtime15Hours,
                doubleTime20Hours: ot.doubleTime20Hours,
                cashTipsDeclaredUsd: opts?.cashTipsUsd,
                californiaAttestationSigned: opts?.attestationSigned ?? (summary?.californiaAttestationSigned ?? true),
                mealWaiverSigned: summary?.mealWaiverSigned || punchType === 'MEAL_WAIVER_5_6H',
                mealPenaltyWarning: summary?.mealPenaltyWarning ?? false,
                ronosSynced: true,
            }
        },
        [isEs, isSeventhDay, storeNumber, storeName, businessDate, terminalLabel, selectedEmployeeName, activeJobLabel]
    )

    const submitTimeclockPunch = async (
        punchType: TimeclockPunchType,
        extra?: {
            attestationSigned?: boolean
            cashTipsUsd?: number
            mealPenaltyFlag?: boolean
            managerPin?: string
        }
    ) => {
        let cleanName = selectedEmployeeName.trim()
        let effectiveJobLabel = activeJobLabel
        if (!cleanName && pinInput.length >= 4) {
            setBusyPunch(true)
            const resolved = await resolveEmployeeByPin(pinInput)
            setBusyPunch(false)
            if (resolved.ok) {
                cleanName = resolved.employeeName
                setSelectedEmployeeName(resolved.employeeName)
                setSelectedJob(resolved.jobCode)
                const roleOpt = JOB_ROLE_OPTIONS.find(r => r.jobCode === resolved.jobCode)
                if (roleOpt) effectiveJobLabel = roleOpt.toastLabel
            }
        }
        if (!cleanName) {
            setFeedback({ tone: 'err', text: tc('name_required_err') })
            return
        }
        // UI Guard: strictly block CLOCK_OUT if currently on active break or lunch
        if (punchType === 'CLOCK_OUT' && selectedEmpSummary?.status === 'ON_BREAK_10') {
            setFeedback({ tone: 'err', text: tc('clockout_blocked_break') })
            return
        }
        if (punchType === 'CLOCK_OUT' && selectedEmpSummary?.status === 'ON_LUNCH_30') {
            setFeedback({ tone: 'err', text: tc('clockout_blocked_lunch') })
            return
        }

        setBusyPunch(true)
        setFeedback(null)
        const punchPayload: Record<string, any> = {
            storeNumber,
            businessDate,
            employeeName: cleanName,
            employeeRole: effectiveJobLabel,
            passcode: '****',
            punchType,
            shiftElapsedMinutes: selectedEmpSummary?.grossShiftMinutes ?? 0,
            mealPenaltyWarning: Boolean(extra?.mealPenaltyFlag || selectedEmpSummary?.mealPenaltyWarning),
            californiaAttestationSigned: extra?.attestationSigned ?? true,
            ...(typeof extra?.cashTipsUsd === 'number' ? { cashTipsDeclaredUsd: extra.cashTipsUsd } : {}),
        }
        try {
            const res = await fetch('/api/gavilan-pos/overview', {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json', ...authHeaders },
                signal: AbortSignal.timeout(6_000),
                body: JSON.stringify({
                    action: 'PUNCH_TIMECLOCK',
                    ...punchPayload,
                    ...(extra?.managerPin ? { managerPin: extra.managerPin } : {}),
                }),
            })
            onNetworkStatusChange?.(true)
            const data = await res.json().catch(() => ({}))
            if (!res.ok || !data?.ok || !data?.timeclockEntry) {
                setFeedback({ tone: 'err', text: String(data?.error || tc('punch_server_err')) })
                return
            }

            const saved: TimeclockEntryRecord = data.timeclockEntry
            onPunchSuccess(saved)

            const updatedEntries = [...scopedEntries.filter(e => e.id !== saved.id), saved].filter(
                e => normalizeEmployeeNameKey(e.employee_name) === normalizeEmployeeNameKey(cleanName)
            )
            const refreshedSummary = deriveEmployeeShiftSummary(updatedEntries, Date.now(), {
                isSeventhConsecutiveDay: isSeventhDay,
            })
            const slipPayload = buildSlipPayloadFromSummary(refreshedSummary, punchType, {
                cashTipsUsd: extra?.cashTipsUsd,
                attestationSigned: extra?.attestationSigned ?? true,
                empName: cleanName,
                empRole: activeJobLabel,
            })
            setLastSlip(slipPayload)
            setClockOutReviewOpen(false)
            setOverrideOpen(false)
            setOverridePin('')
            setPinInput('')
            setFeedback({
                tone: 'ok',
                text: tc('punch_saved_ok', { action: slipPayload.punchLabel }),
            })
        } catch {
            // True network failure / timeout: queue punch locally (zero plaintext PIN) while keeping CA §512 state live
            onNetworkStatusChange?.(false)
            const nowIso = new Date().toISOString()
            const localId = `OFFLINE-PUNCH-${storeNumber}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
            const queuedItem: QueuedOfflinePunch = {
                id: localId,
                action: 'PUNCH_TIMECLOCK',
                payload: punchPayload,
                queuedAt: nowIso,
            }
            const nextQueue = [...readOfflinePunchesFromStorage(), queuedItem]
            writeOfflinePunchesToStorage(nextQueue)
            setPendingOfflinePunchesCount(nextQueue.length)

            const localEntry: TimeclockEntryRecord = {
                id: localId,
                store_number: storeNumber,
                business_date: businessDate,
                employee_name: cleanName,
                employee_role: effectiveJobLabel,
                punch_type: punchType,
                shift_elapsed_minutes: selectedEmpSummary?.grossShiftMinutes ?? 0,
                meal_penalty_warning: Boolean(extra?.mealPenaltyFlag || selectedEmpSummary?.mealPenaltyWarning),
                california_attestation_signed: extra?.attestationSigned ?? true,
                ronos_synced: false,
                created_at: nowIso,
            }
            onPunchSuccess(localEntry)

            const updatedEntries = [...scopedEntries.filter(e => e.id !== localEntry.id), localEntry].filter(
                e => normalizeEmployeeNameKey(e.employee_name) === normalizeEmployeeNameKey(cleanName)
            )
            const refreshedSummary = deriveEmployeeShiftSummary(updatedEntries, Date.now(), {
                isSeventhConsecutiveDay: isSeventhDay,
            })
            const slipPayload = {
                ...buildSlipPayloadFromSummary(refreshedSummary, punchType, {
                    cashTipsUsd: extra?.cashTipsUsd,
                    attestationSigned: extra?.attestationSigned ?? true,
                    empName: cleanName,
                    empRole: activeJobLabel,
                }),
                ronosSynced: false,
            }
            setLastSlip(slipPayload)
            setClockOutReviewOpen(false)
            setOverrideOpen(false)
            setOverridePin('')
            setPinInput('')
            setFeedback({
                tone: 'warn',
                text: tc('punch_queued_offline_ok', { action: slipPayload.punchLabel }),
            })
        } finally {
            setBusyPunch(false)
        }
    }

    const handleConfirmClockOut = async () => {
        if (!attestationAnswer) {
            setFeedback({ tone: 'err', text: tc('attestation_required_err') })
            return
        }
        const parsedTips = Number(cashTipsText.trim() === '' ? '0' : cashTipsText)
        if (!Number.isFinite(parsedTips) || parsedTips < 0) {
            setFeedback({ tone: 'err', text: tc('cash_tips_negative_err') })
            return
        }
        await submitTimeclockPunch('CLOCK_OUT', {
            attestationSigned: attestationAnswer === 'YES',
            cashTipsUsd: Number(parsedTips.toFixed(2)),
            mealPenaltyFlag: attestationAnswer === 'NO',
        })
    }

    const handleManagerOverrideEarlyLunch = async () => {
        if (!/^\d{4,8}$/.test(overridePin)) {
            setOverrideError(tc('override_pin_format_err'))
            return
        }
        setOverrideBusy(true)
        setOverrideError('')
        try {
            const res = await fetch('/api/gavilan-pos/manager-approval', {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json', ...authHeaders },
                signal: AbortSignal.timeout(12_000),
                body: JSON.stringify({
                    action: 'VERIFY',
                    pin: overridePin,
                    approvalType: 'EARLY_LUNCH_OVERRIDE',
                    storeNumber,
                    note: `CA §512 Early Lunch Return (<30m) for ${selectedEmployeeName.trim()}`,
                }),
            })
            const data = await res.json().catch(() => ({}))
            if (!res.ok || !data?.ok) {
                setOverrideError(String(data?.error || tc('override_pin_invalid_err')))
                return
            }
            await submitTimeclockPunch('END_MEAL_BREAK_30', { mealPenaltyFlag: true, managerPin: overridePin })
        } catch (err: any) {
            setOverrideError(err?.message || tc('pin_verify_err'))
        } finally {
            setOverrideBusy(false)
        }
    }

    const handlePrintTimeSlip = async (slipToPrint?: EscPosTimeSlipPayload) => {
        const payload = slipToPrint || lastSlip || buildSlipPayloadFromSummary(
            selectedEmpSummary,
            selectedEmpSummary?.lastPunchType || 'CLOCK_IN'
        )
        setPrintBusy(true)
        try {
            const pr = await dispatchTimeSlipHardwarePrint({
                config: terminalConfig,
                slip: payload,
                authHeaders,
            })
            setFeedback({
                tone: pr.ok ? 'ok' : 'warn',
                text: pr.message,
            })
        } finally {
            setPrintBusy(false)
        }
    }

    const handleRefreshClick = async () => {
        if (!onRefreshTimeclock) return
        setRefreshing(true)
        try {
            await onRefreshTimeclock()
        } finally {
            setRefreshing(false)
        }
    }

    if (!open) return null

    const empStatus = selectedEmpSummary?.status || 'NOT_CLOCKED_IN'
    const isOnBreak = empStatus === 'ON_BREAK_10'
    const isOnLunch = empStatus === 'ON_LUNCH_30'
    const isClockedIn = empStatus === 'CLOCKED_IN'
    const lunchLocked = isOnLunch && selectedEmpSummary ? !selectedEmpSummary.breakEval.canReturnFromBreak : false
    const lunchRemainingSec = selectedEmpSummary?.breakEval.activeBreakRemainingSec ?? 0
    const breakElapsedSec = selectedEmpSummary?.activeBreakElapsedSec ?? 0
    const breakTargetSec = isOnLunch ? CA_LUNCH_MIN_MINUTES * 60 : CA_REST_BREAK_MIN_MINUTES * 60
    const breakPct = Math.min(100, Math.round((breakElapsedSec / Math.max(1, breakTargetSec)) * 100))

    const statusBadgeMeta = (st: EmployeeShiftSummary['status']) => {
        if (st === 'CLOCKED_IN') return { cls: 'bg-emerald-50 border-emerald-300 text-emerald-800', label: tc('status_clocked_in') }
        if (st === 'ON_BREAK_10') return { cls: 'bg-blue-50 border-blue-300 text-blue-800', label: tc('status_on_break') }
        if (st === 'ON_LUNCH_30') return { cls: 'bg-amber-50 border-amber-300 text-amber-900', label: tc('status_on_lunch') }
        if (st === 'CLOCKED_OUT') return { cls: 'bg-slate-100 border-slate-300 text-slate-700', label: tc('status_clocked_out') }
        return { cls: 'bg-slate-50 border-slate-200 text-slate-600', label: tc('status_not_clocked_in') }
    }

    const currentBadge = statusBadgeMeta(empStatus)
    const previewOvertime = selectedEmpSummary?.overtime || computeCaliforniaOvertimeBreakdown({
        grossShiftMinutes: 0,
        unpaidMealMinutes: 0,
        paidRestMinutes: 0,
        isSeventhConsecutiveDay: isSeventhDay,
    })

    const nextRestBreakNum = (selectedEmpSummary?.restBreaksCount || 0) + 1
    const workedMinutes = selectedEmpSummary?.overtime.payableMinutes ?? 0
    const eligibleSecondLunch = isClockedIn && (selectedEmpSummary?.mealBreaksCount || 0) >= 1 && workedMinutes >= 540
    const eligibleMealWaiver = isClockedIn && (selectedEmpSummary?.mealBreaksCount || 0) === 0 && !selectedEmpSummary?.mealWaiverSigned && workedMinutes <= 360
    const isStrictLockScreen = initialMode === 'PASSCODE_LOCK'

    // ===== 100% FULLSCREEN SIGN-IN LOCK SCREEN (Auto-lock 5 min idle or Manual Lock) =====
    if (isStrictLockScreen && !lockScreenShowsTimeclock) {
        return (
            <div
                className="fixed inset-0 z-[95] bg-slate-50 text-slate-900 flex flex-col overflow-hidden select-none touch-manipulation"
                role="dialog"
                aria-modal="true"
                aria-label={tc('fullscreen_signin_title')}
            >
                {/* Clean Fullscreen Top Bar */}
                <header className="h-14 shrink-0 bg-white border-b border-slate-200 px-5 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                        <span className="h-9 w-9 rounded-xl bg-white border border-slate-200 p-0.5 flex items-center justify-center shrink-0 overflow-hidden">
                            <img src="/logo-icon.png" alt="Tacos Gavilan" width={32} height={32} className="h-8 w-8 object-contain" draggable={false} />
                        </span>
                        <span className="px-2.5 py-0.5 rounded-md bg-slate-100 text-slate-800 text-[12px] font-bold">
                            {terminalLabel}
                        </span>
                        <span className="text-[14px] font-bold text-slate-900 truncate">
                            Tacos Gavilan · {storeName}
                        </span>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                        <button
                            type="button"
                            onClick={() => setLockScreenShowsTimeclock(true)}
                            className="h-10 px-3.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-[13px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                        >
                            <Clock size={15} className="text-slate-500" />
                            <span>{tc('open_timeclock_from_lock')}</span>
                        </button>
                        <button
                            type="button"
                            onClick={() => setLanguage(isEs ? 'en' : 'es')}
                            className="h-10 px-3 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 text-[12.5px] font-bold cursor-pointer"
                        >
                            {isEs ? 'ES' : 'EN'}
                        </button>
                    </div>
                </header>

                {/* Centered Spacious 2-Column Sign-In Body */}
                <div className="flex-1 min-h-0 flex items-center justify-center p-6 overflow-y-auto">
                    <div className="w-full max-w-4xl grid grid-cols-1 md:grid-cols-[1fr_420px] gap-8 items-center">
                        {/* Left Brand & Live California Clock Panel */}
                        <div className="flex flex-col items-center text-center space-y-4">
                            <img
                                src="/logo.png"
                                alt="Tacos Gavilan"
                                className="h-52 w-52 lg:h-60 lg:w-60 object-contain drop-shadow-xs"
                                draggable={false}
                            />
                            <div className="space-y-1">
                                <div className="text-[48px] lg:text-[56px] font-extrabold tabular-nums tracking-tight text-slate-950 leading-none">
                                    {clockDisplay.timeText}
                                </div>
                                <p className="text-[16px] font-semibold text-slate-500">
                                    {clockDisplay.dateText}
                                </p>
                            </div>

                            {lockReason === 'IDLE_TIMEOUT' ? (
                                <div className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-red-50 border border-red-200 text-red-800 text-[13px] font-bold">
                                    <Lock size={15} className="text-red-600 shrink-0" />
                                    <span>{tc('idle_lock_badge')}</span>
                                </div>
                            ) : (
                                <div className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-white border border-slate-200 text-slate-700 text-[13px] font-semibold">
                                    <Lock size={15} className="text-slate-500 shrink-0" />
                                    <span>{tc('locked_banner_badge')}</span>
                                </div>
                            )}
                        </div>

                        {/* Right Card: Either PIN Keypad OR Post-PIN Choice (Iniciar Caja vs Usar Checador) */}
                        <div className="bg-white rounded-3xl border border-slate-200 shadow-sm p-6 space-y-4">
                            {verifiedLockUser ? (
                                <div className="space-y-5 py-2">
                                    <div className="text-center space-y-1.5">
                                        <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-100 text-slate-700 text-[12px] font-bold">
                                            <UserCheck size={13} className="text-slate-500" />
                                            <span>{tc(`role_${verifiedLockUser.jobCode.toLowerCase()}`)}</span>
                                        </span>
                                        <h2 className="text-[24px] font-extrabold text-slate-950 leading-tight">
                                            {tc('signin_welcome_title', { name: verifiedLockUser.employeeName })}
                                        </h2>
                                        <p className="text-[14px] font-medium text-slate-500">
                                            {tc('signin_choose_action')}
                                        </p>
                                        {verifiedLockUser.offlineVerified && (
                                            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-100 border border-amber-300 text-amber-950 text-[11.5px] font-bold">
                                                <AlertTriangle size={12} className="text-amber-700" />
                                                <span>{tc('pin_offline_verified_badge')}</span>
                                            </span>
                                        )}
                                    </div>

                                    <div className="space-y-3">
                                        <button
                                            type="button"
                                            onClick={() => {
                                                const u = verifiedLockUser
                                                setVerifiedLockUser(null)
                                                onUnlockRegister(u.employeeName, u.jobCode)
                                            }}
                                            className="w-full min-h-[78px] px-5 py-4 rounded-2xl bg-[#DC2626] hover:bg-red-700 active:scale-[0.99] text-white text-left flex items-center gap-4 shadow-xs cursor-pointer transition"
                                        >
                                            <span className="h-12 w-12 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
                                                <Unlock size={24} />
                                            </span>
                                            <div className="min-w-0">
                                                <div className="text-[18px] font-extrabold leading-tight">
                                                    {tc('action_open_register')}
                                                </div>
                                                <div className="text-[12.5px] font-medium text-red-100 mt-0.5">
                                                    {tc('action_open_register_sub')}
                                                </div>
                                            </div>
                                        </button>

                                        <button
                                            type="button"
                                            onClick={() => {
                                                setSelectedEmployeeName(verifiedLockUser.employeeName)
                                                setSelectedJob(verifiedLockUser.jobCode)
                                                setPinInput(verifiedLockUser.pin)
                                                setActiveTab('punch')
                                                setLockScreenShowsTimeclock(true)
                                            }}
                                            className="w-full min-h-[78px] px-5 py-4 rounded-2xl border-2 border-slate-200 bg-white hover:bg-slate-50 active:scale-[0.99] text-slate-900 text-left flex items-center gap-4 cursor-pointer transition"
                                        >
                                            <span className="h-12 w-12 rounded-xl bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
                                                <Clock size={24} />
                                            </span>
                                            <div className="min-w-0">
                                                <div className="text-[18px] font-extrabold leading-tight text-slate-950">
                                                    {tc('action_open_timeclock')}
                                                </div>
                                                <div className="text-[12.5px] font-medium text-slate-500 mt-0.5">
                                                    {tc('action_open_timeclock_sub')}
                                                </div>
                                            </div>
                                        </button>
                                    </div>

                                    <button
                                        type="button"
                                        onClick={() => {
                                            setVerifiedLockUser(null)
                                            setPinInput('')
                                            setFeedback(null)
                                        }}
                                        className="w-full min-h-[44px] rounded-xl text-[13px] font-semibold text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition cursor-pointer"
                                    >
                                        {tc('switch_user_btn')}
                                    </button>
                                </div>
                            ) : (
                                <>
                                    <div className="text-center space-y-1">
                                        <h2 className="text-[20px] font-extrabold text-slate-950">
                                            {tc('fullscreen_signin_title')}
                                        </h2>
                                        <p className="text-[13px] font-medium text-slate-500">
                                            {tc('fullscreen_signin_subtitle')}
                                        </p>
                                    </div>

                                    {/* Masked PIN Dots */}
                                    <div className="h-14 rounded-2xl border-2 border-slate-200 bg-slate-50 flex items-center justify-center gap-4 px-4">
                                        {Array.from({ length: Math.max(4, pinInput.length) }).map((_, idx) => (
                                            <span
                                                key={idx}
                                                className={`h-4 w-4 rounded-full transition ${
                                                    idx < pinInput.length ? 'bg-red-600 scale-110' : 'bg-slate-300'
                                                }`}
                                            />
                                        ))}
                                    </div>

                                    {feedback && (
                                        <div
                                            role="alert"
                                            className={`px-3.5 py-2.5 rounded-xl border text-[13px] font-semibold text-center ${
                                                feedback.tone === 'err'
                                                    ? 'bg-red-50 border-red-200 text-red-800'
                                                    : 'bg-emerald-50 border-emerald-200 text-emerald-900'
                                            }`}
                                        >
                                            {feedback.text}
                                        </div>
                                    )}

                                    {/* Large Tactile 0–9 Keypad (instant onPointerDown for feather-light capacitive touch) */}
                                    <div className="grid grid-cols-3 gap-2.5 touch-none select-none">
                                        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(d => (
                                            <button
                                                key={d}
                                                type="button"
                                                disabled={busyPunch}
                                                onPointerDown={e => {
                                                    e.preventDefault()
                                                    if (!busyPunch) handleKeypadDigit(d)
                                                }}
                                                onKeyDown={e => {
                                                    if (e.key === 'Enter' || e.key === ' ') {
                                                        e.preventDefault()
                                                        if (!busyPunch) handleKeypadDigit(d)
                                                    }
                                                }}
                                                className={`min-h-[64px] rounded-2xl border text-[25px] font-bold tabular-nums cursor-pointer touch-none select-none transition-transform duration-75 ${
                                                    pressedKey === d
                                                        ? 'border-red-400 bg-red-50 text-red-700 scale-95'
                                                        : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-900'
                                                }`}
                                            >
                                                {d}
                                            </button>
                                        ))}
                                        <button
                                            type="button"
                                            disabled={busyPunch}
                                            onPointerDown={e => {
                                                e.preventDefault()
                                                if (!busyPunch) handleKeypadClear()
                                            }}
                                            onKeyDown={e => {
                                                if (e.key === 'Enter' || e.key === ' ') {
                                                    e.preventDefault()
                                                    if (!busyPunch) handleKeypadClear()
                                                }
                                            }}
                                            className={`min-h-[64px] rounded-2xl border text-[13.5px] font-bold cursor-pointer touch-none select-none transition-transform duration-75 ${
                                                pressedKey === 'CLEAR'
                                                    ? 'border-slate-400 bg-slate-200 text-slate-900 scale-95'
                                                    : 'border-slate-200 bg-slate-100 hover:bg-slate-200 text-slate-700'
                                            }`}
                                        >
                                            {tc('clear')}
                                        </button>
                                        <button
                                            type="button"
                                            disabled={busyPunch}
                                            onPointerDown={e => {
                                                e.preventDefault()
                                                if (!busyPunch) handleKeypadDigit('0')
                                            }}
                                            onKeyDown={e => {
                                                if (e.key === 'Enter' || e.key === ' ') {
                                                    e.preventDefault()
                                                    if (!busyPunch) handleKeypadDigit('0')
                                                }
                                            }}
                                            className={`min-h-[64px] rounded-2xl border text-[25px] font-bold tabular-nums cursor-pointer touch-none select-none transition-transform duration-75 ${
                                                pressedKey === '0'
                                                    ? 'border-red-400 bg-red-50 text-red-700 scale-95'
                                                    : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-900'
                                            }`}
                                        >
                                            0
                                        </button>
                                        <button
                                            type="button"
                                            disabled={busyPunch}
                                            onPointerDown={e => {
                                                e.preventDefault()
                                                if (!busyPunch) handleKeypadBackspace()
                                            }}
                                            onKeyDown={e => {
                                                if (e.key === 'Enter' || e.key === ' ') {
                                                    e.preventDefault()
                                                    if (!busyPunch) handleKeypadBackspace()
                                                }
                                            }}
                                            className={`min-h-[64px] rounded-2xl border text-[13.5px] font-bold flex items-center justify-center gap-1 cursor-pointer touch-none select-none transition-transform duration-75 ${
                                                pressedKey === 'DEL'
                                                    ? 'border-slate-400 bg-slate-200 text-slate-900 scale-95'
                                                    : 'border-slate-200 bg-slate-100 hover:bg-slate-200 text-slate-700'
                                            }`}
                                        >
                                            <Delete size={19} />
                                        </button>
                                    </div>

                                    {/* Primary Full-Width Sign-In Button */}
                                    <button
                                        type="button"
                                        disabled={busyPunch || pinInput.length < 4}
                                        onPointerDown={e => {
                                            if (busyPunch || pinInput.length < 4) return
                                            e.preventDefault()
                                            playPosKeyTap()
                                            void handleUnlockRegisterClick()
                                        }}
                                        onKeyDown={e => {
                                            if ((e.key === 'Enter' || e.key === ' ') && !busyPunch && pinInput.length >= 4) {
                                                e.preventDefault()
                                                playPosKeyTap()
                                                void handleUnlockRegisterClick()
                                            }
                                        }}
                                        className="w-full min-h-[58px] rounded-2xl bg-[#DC2626] hover:bg-red-700 active:scale-[0.98] disabled:bg-slate-300 text-white text-[16px] font-extrabold flex items-center justify-center gap-2 shadow-xs cursor-pointer touch-none select-none transition"
                                    >
                                        {busyPunch ? <Loader2 size={18} className="animate-spin" /> : <Unlock size={18} />}
                                        <span>{tc('signin_unlock_btn')}</span>
                                    </button>
                                </>
                            )}
                        </div>
                    </div>
                </div>
            </div>
        )
    }

    return (
        <div
            className={`fixed inset-0 z-[95] select-none flex items-center justify-center ${
                isStrictLockScreen ? 'bg-slate-50 p-0' : 'bg-slate-900/45 backdrop-blur-[2px] p-2 sm:p-4'
            }`}
            role="dialog"
            aria-modal="true"
            aria-label={tc('title')}
            onClick={e => {
                if (e.target === e.currentTarget && !busyPunch && !isStrictLockScreen) {
                    onClose()
                }
            }}
        >
            <div className={`w-full bg-white flex flex-col overflow-hidden ${
                isStrictLockScreen
                    ? 'h-full rounded-none border-0 shadow-none'
                    : 'max-w-[1220px] max-h-[94vh] rounded-2xl border border-slate-200 shadow-2xl'
            }`}>
                {/* ===== CLEAN LIGHT MODE SM TEG SINGLE-ROW HEADER ===== */}
                <div className="px-4 py-2 bg-white border-b border-slate-200 flex items-center justify-between gap-3 shrink-0">
                    <div className="flex items-center gap-2.5 min-w-0 flex-1">
                        <div className="h-9 w-9 rounded-xl bg-white border border-slate-200 p-0.5 flex items-center justify-center shrink-0 overflow-hidden">
                            <img src="/logo-icon.png" alt="Tacos Gavilan" width={32} height={32} className="h-8 w-8 object-contain" draggable={false} />
                        </div>
                        <div className="min-w-0">
                            <div className="flex items-center gap-2">
                                <h2 className="text-[15.5px] font-bold text-slate-900 truncate">
                                    {tc('title')}
                                </h2>
                                <span className="px-2 py-0.5 rounded-md bg-red-50 border border-red-200 text-red-700 text-[11px] font-bold shrink-0">
                                    {terminalLabel} · #{storeNumber} {storeName}
                                </span>
                                {isStrictLockScreen && (
                                    <span className="hidden xl:inline-flex px-2 py-0.5 rounded-md bg-amber-50 border border-amber-300 text-amber-900 text-[10.5px] font-bold items-center gap-1 shrink-0">
                                        <Lock size={11} />
                                        {isEs ? 'Bloqueada' : 'Locked'}
                                    </span>
                                )}
                                {pendingOfflinePunchesCount > 0 && (
                                    <button
                                        type="button"
                                        onClick={() => void flushOfflinePunches()}
                                        className="inline-flex px-2 py-0.5 rounded-md bg-amber-100 border border-amber-400 text-amber-950 text-[10.5px] font-extrabold items-center gap-1 shrink-0 cursor-pointer hover:bg-amber-200 transition"
                                    >
                                        <AlertTriangle size={11} className="text-amber-800" />
                                        <span>{tc('offline_punches_pending_badge', { count: pendingOfflinePunchesCount })}</span>
                                    </button>
                                )}
                            </div>
                            <p className="text-[11.5px] text-slate-500 truncate">{tc('subtitle')}</p>
                        </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                        {/* Seamless Mode Switcher */}
                        <div className="inline-flex rounded-xl border border-slate-200 bg-slate-100 p-1 gap-1">
                            <button
                                type="button"
                                onClick={() => setActiveTab('punch')}
                                className={`min-h-[36px] px-3 rounded-lg text-[12.5px] font-semibold flex items-center gap-1.5 transition cursor-pointer ${
                                    activeTab === 'punch'
                                        ? 'bg-red-600 text-white shadow-2xs'
                                        : 'text-slate-700 hover:bg-white'
                                }`}
                            >
                                <KeyRound size={14} />
                                <span>{tc('tab_punch')}</span>
                            </button>
                            <button
                                type="button"
                                onClick={() => setActiveTab('staff')}
                                className={`min-h-[36px] px-3 rounded-lg text-[12.5px] font-semibold flex items-center gap-1.5 transition cursor-pointer ${
                                    activeTab === 'staff'
                                        ? 'bg-red-600 text-white shadow-2xs'
                                        : 'text-slate-700 hover:bg-white'
                                }`}
                            >
                                <Users size={14} />
                                <span>{tc('tab_staff', { count: kpiStats.activeCount })}</span>
                                {kpiStats.caAlertCount > 0 && (
                                    <span className="px-1.5 py-0.5 rounded-full bg-amber-500 text-white text-[10px] font-bold">
                                        {kpiStats.caAlertCount}
                                    </span>
                                )}
                            </button>
                        </div>

                        {onRefreshTimeclock && (
                            <button
                                type="button"
                                onClick={() => void handleRefreshClick()}
                                disabled={refreshing}
                                className="h-9 w-9 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 flex items-center justify-center cursor-pointer"
                                title={tc('refresh_btn')}
                                aria-label={tc('refresh_btn')}
                            >
                                <RefreshCw size={15} className={refreshing ? 'animate-spin' : ''} />
                            </button>
                        )}
                        {isStrictLockScreen ? (
                            <button
                                type="button"
                                onClick={() => {
                                    setVerifiedLockUser(null)
                                    setPinInput('')
                                    setLockScreenShowsTimeclock(false)
                                }}
                                disabled={busyPunch}
                                className="h-10 px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-[13px] font-bold flex items-center gap-1.5 cursor-pointer"
                            >
                                <Lock size={15} />
                                <span>{tc('back_to_signin_btn')}</span>
                            </button>
                        ) : (
                            <button
                                type="button"
                                onClick={onClose}
                                disabled={busyPunch}
                                aria-label={tc('close')}
                                className="h-10 px-3.5 rounded-xl border-2 border-slate-300 bg-white hover:bg-slate-100 active:bg-slate-200 text-slate-900 text-[13px] font-bold flex items-center gap-1.5 cursor-pointer"
                            >
                                <X size={16} />
                                <span>{tc('close')}</span>
                            </button>
                        )}
                    </div>
                </div>

                {/* Transient Feedback Strip */}
                {feedback && (
                    <div
                        role="status"
                        className={`px-4 py-2 text-[12.5px] font-semibold border-b flex items-center justify-between gap-2 shrink-0 ${
                            feedback.tone === 'ok'
                                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                                : feedback.tone === 'warn'
                                    ? 'bg-amber-50 border-amber-200 text-amber-950'
                                    : 'bg-rose-50 border-rose-200 text-rose-900'
                        }`}
                    >
                        <span className="flex items-center gap-1.5">
                            {feedback.tone === 'ok' ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
                            {feedback.text}
                        </span>
                        <div className="flex items-center gap-2 shrink-0">
                            {lastSlip && feedback.tone === 'ok' && (
                                <button
                                    type="button"
                                    disabled={printBusy}
                                    onClick={() => void handlePrintTimeSlip(lastSlip)}
                                    className="px-2.5 py-1 rounded-lg bg-white border border-emerald-300 hover:bg-emerald-100 text-emerald-900 text-[11.5px] font-bold inline-flex items-center gap-1 cursor-pointer"
                                >
                                    <Printer size={13} />
                                    {printBusy ? tc('printing_slip') : tc('print_slip_btn')}
                                </button>
                            )}
                            <button type="button" onClick={() => setFeedback(null)} className="p-0.5 rounded hover:bg-black/5 cursor-pointer">
                                <X size={14} />
                            </button>
                        </div>
                    </div>
                )}

                {/* ===== BODY (100% Zero-Scroll Fit at 220 dpi / 785px height) ===== */}
                <div className="flex-1 min-h-0 overflow-y-auto bg-slate-50 p-3">
                    {activeTab === 'punch' ? (
                        <div className="grid grid-cols-1 lg:grid-cols-[380px_1fr] gap-3 items-start">
                            {/* ---- LEFT COLUMN: COMPACT PIN & EMPLOYEE IDENTITY (fits 100% in ~550px) ---- */}
                            <div className="bg-white rounded-2xl border border-slate-200 p-3.5 shadow-2xs space-y-2.5">
                                {/* Compact Single-Row Live Clock */}
                                <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2 flex items-center justify-between gap-2">
                                    <span className="text-[22px] font-extrabold tabular-nums tracking-tight text-slate-900 leading-none">
                                        {clockDisplay.timeText}
                                    </span>
                                    <span className="text-[11.5px] font-semibold text-slate-500 text-right">
                                        {clockDisplay.dateText}
                                    </span>
                                </div>

                                {/* Side-by-Side Employee Name + Job Role (single-line aligned labels) */}
                                <div className="grid grid-cols-[1fr_132px] gap-2">
                                    <div className="min-w-0">
                                        <label className="block text-[10.5px] font-bold uppercase tracking-wide text-slate-500 mb-0.5 truncate">
                                            {tc('employee_name_label')}
                                        </label>
                                        <input
                                            type="text"
                                            value={selectedEmployeeName}
                                            onChange={e => setSelectedEmployeeName(e.target.value.slice(0, 60))}
                                            placeholder={tc('employee_name_placeholder')}
                                            className="w-full h-9 px-2.5 rounded-lg border border-slate-300 bg-white text-[13px] font-semibold text-slate-900 placeholder:text-slate-400 outline-none focus:border-red-500"
                                        />
                                    </div>
                                    <div className="min-w-0">
                                        <label className="block text-[10.5px] font-bold uppercase tracking-wide text-slate-500 mb-0.5 truncate">
                                            {tc('job_role_label')}
                                        </label>
                                        <select
                                            aria-label={tc('job_role_label')}
                                            value={selectedJob}
                                            onChange={e => setSelectedJob(e.target.value as PosJobCode)}
                                            className="w-full h-9 px-2 rounded-lg border border-slate-300 bg-white text-[12px] font-semibold text-slate-900 outline-none cursor-pointer focus:border-red-500"
                                        >
                                            {JOB_ROLE_OPTIONS.map(r => (
                                                <option key={r.jobCode} value={r.jobCode}>
                                                    {tc(r.i18nKey)}
                                                </option>
                                            ))}
                                        </select>
                                    </div>
                                </div>

                                {staffSummaries.length > 0 && (
                                    <select
                                        aria-label={tc('today_list_placeholder')}
                                        value={matchedStaffSelectValue}
                                        onChange={e => {
                                            const name = e.target.value
                                            if (!name) return
                                            setSelectedEmployeeName(name)
                                            const match = staffSummaries.find(s => s.employeeName === name)
                                            if (match) setSelectedJob(roleLabelToJobCode(match.employeeRole))
                                        }}
                                        className="w-full h-9 px-2.5 rounded-lg border border-slate-200 bg-slate-50 text-[12px] font-semibold text-slate-700 outline-none cursor-pointer"
                                    >
                                        <option value="">{tc('today_list_placeholder')}</option>
                                        {staffSummaries.map(s => (
                                            <option key={s.employeeName} value={s.employeeName}>
                                                {s.employeeName}
                                            </option>
                                        ))}
                                    </select>
                                )}

                                {/* Compact Masked Passcode Display */}
                                <div className="h-10 rounded-xl border border-slate-300 bg-slate-50 flex items-center justify-between px-3">
                                    <span className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
                                        PIN
                                    </span>
                                    <div className="flex items-center gap-2.5">
                                        {Array.from({ length: Math.max(4, pinInput.length) }).map((_, idx) => (
                                            <span
                                                key={idx}
                                                className={`h-3 w-3 rounded-full transition ${
                                                    idx < pinInput.length ? 'bg-red-600 scale-110' : 'bg-slate-300'
                                                }`}
                                            />
                                        ))}
                                    </div>
                                    <span className="text-[11px] font-medium text-slate-400 tabular-nums">
                                        {pinInput.length}/6
                                    </span>
                                </div>

                                {/* Compact Tactile 0–9 Keypad (instant onPointerDown + audio) */}
                                <div className="grid grid-cols-3 gap-1.5 touch-none select-none">
                                    {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(d => (
                                        <button
                                            key={d}
                                            type="button"
                                            onPointerDown={e => {
                                                e.preventDefault()
                                                handleKeypadDigit(d)
                                            }}
                                            onKeyDown={e => {
                                                if (e.key === 'Enter' || e.key === ' ') {
                                                    e.preventDefault()
                                                    handleKeypadDigit(d)
                                                }
                                            }}
                                            className={`min-h-[46px] rounded-xl border text-[19px] font-bold tabular-nums cursor-pointer touch-none select-none transition-transform duration-75 ${
                                                pressedKey === d
                                                    ? 'border-red-400 bg-red-50 text-red-700 scale-95'
                                                    : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-900'
                                            }`}
                                        >
                                            {d}
                                        </button>
                                    ))}
                                    <button
                                        type="button"
                                        onPointerDown={e => {
                                            e.preventDefault()
                                            handleKeypadClear()
                                        }}
                                        className={`min-h-[46px] rounded-xl border text-[12px] font-bold cursor-pointer touch-none select-none transition-transform duration-75 ${
                                            pressedKey === 'CLEAR'
                                                ? 'border-slate-400 bg-slate-200 text-slate-900 scale-95'
                                                : 'border-slate-200 bg-slate-100 hover:bg-slate-200 text-slate-700'
                                        }`}
                                    >
                                        {tc('clear')}
                                    </button>
                                    <button
                                        type="button"
                                        onPointerDown={e => {
                                            e.preventDefault()
                                            handleKeypadDigit('0')
                                        }}
                                        onKeyDown={e => {
                                            if (e.key === 'Enter' || e.key === ' ') {
                                                e.preventDefault()
                                                handleKeypadDigit('0')
                                            }
                                        }}
                                        className={`min-h-[46px] rounded-xl border text-[19px] font-bold tabular-nums cursor-pointer touch-none select-none transition-transform duration-75 ${
                                            pressedKey === '0'
                                                ? 'border-red-400 bg-red-50 text-red-700 scale-95'
                                                : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-900'
                                        }`}
                                    >
                                        0
                                    </button>
                                    <button
                                        type="button"
                                        onPointerDown={e => {
                                            e.preventDefault()
                                            handleKeypadBackspace()
                                        }}
                                        className={`min-h-[46px] rounded-xl border text-[12px] font-bold flex items-center justify-center cursor-pointer touch-none select-none transition-transform duration-75 ${
                                            pressedKey === 'DEL'
                                                ? 'border-slate-400 bg-slate-200 text-slate-900 scale-95'
                                                : 'border-slate-200 bg-slate-100 hover:bg-slate-200 text-slate-700'
                                        }`}
                                    >
                                        <Delete size={16} />
                                    </button>
                                </div>

                                {/* Single Clean Unlock Register CTA */}
                                <button
                                    type="button"
                                    disabled={busyPunch || pinInput.length < 4}
                                    onClick={() => void handleUnlockRegisterClick()}
                                    className="w-full min-h-[46px] rounded-xl bg-red-600 hover:bg-red-700 disabled:bg-slate-300 text-white text-[14px] font-bold flex items-center justify-center gap-2 shadow-2xs cursor-pointer"
                                >
                                    <Unlock size={16} />
                                    <span>{tc('unlock_register_btn')}</span>
                                </button>
                            </div>

                            {/* ---- RIGHT COLUMN: LIVE SHIFT STATE MACHINE + CA §512/§226.7 SHIELD ---- */}
                            <div
                                ref={punchSectionRef}
                                className="bg-white rounded-2xl border border-slate-200 p-3.5 shadow-2xs space-y-3"
                            >
                                {/* Employee Current Status Card */}
                                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 flex flex-wrap items-center justify-between gap-3">
                                    <div className="space-y-1 min-w-0">
                                        <div className="flex items-center gap-2 flex-wrap">
                                            <span className="text-[17px] font-bold text-slate-900 truncate">
                                                {selectedEmployeeName.trim() || tc('select_employee_hint')}
                                            </span>
                                            <span className={`px-2.5 py-0.5 rounded-full border text-[11px] font-bold ${currentBadge.cls}`}>
                                                {currentBadge.label}
                                            </span>
                                            <span className="px-2 py-0.5 rounded-md bg-white border border-slate-200 text-slate-700 text-[11px] font-semibold">
                                                {activeJobLabel}
                                            </span>
                                        </div>
                                        <div className="flex flex-wrap items-center gap-3 text-[12px] text-slate-600 tabular-nums">
                                            <span>
                                                {tc('col_time_in')}: <strong className="text-slate-900">{formatShortPtTime(selectedEmpSummary?.clockInAt || null)}</strong>
                                            </span>
                                            <span>
                                                {tc('elapsed_label')}: <strong className="text-slate-900">{formatDurationHm(selectedEmpSummary?.grossShiftMinutes || 0)}</strong>
                                            </span>
                                            <span>
                                                {tc('col_break_10')}: <strong className="text-slate-900">{selectedEmpSummary?.restBreaksCount || 0} ({selectedEmpSummary?.paidRestMinutes || 0}m)</strong>
                                            </span>
                                            <span>
                                                {tc('col_lunch_30')}: <strong className="text-slate-900">{selectedEmpSummary?.mealBreaksCount || 0} ({selectedEmpSummary?.unpaidMealMinutes || 0}m)</strong>
                                            </span>
                                        </div>
                                    </div>

                                    {/* 5th-Hour Countdown Pill */}
                                    {selectedEmpSummary && selectedEmpSummary.status !== 'NOT_CLOCKED_IN' && selectedEmpSummary.status !== 'CLOCKED_OUT' && (
                                        <div className={`px-3 py-2 rounded-xl border text-right shrink-0 ${
                                            selectedEmpSummary.mealBreaksCount > 0 || selectedEmpSummary.mealWaiverSigned
                                                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                                                : selectedEmpSummary.breakEval.minutesUntil5thHour <= 30
                                                    ? 'bg-rose-50 border-rose-300 text-rose-900'
                                                    : 'bg-amber-50 border-amber-200 text-amber-950'
                                        }`}>
                                            <p className="text-[10.5px] font-bold uppercase tracking-wide">{tc('time_to_5th_hr')}</p>
                                            <p className="text-[16px] font-extrabold tabular-nums">
                                                {selectedEmpSummary.mealBreaksCount > 0
                                                    ? tc('lunch_completed_badge')
                                                    : selectedEmpSummary.mealWaiverSigned
                                                        ? tc('waiver_short_badge')
                                                        : `${selectedEmpSummary.breakEval.minutesUntil5thHour} min`}
                                            </p>
                                        </div>
                                    )}
                                </div>

                                {/* Live Countdown Banner if currently on Break or Lunch */}
                                {(isOnBreak || isOnLunch) && (
                                    <div className={`rounded-xl border-2 p-3.5 space-y-2.5 ${
                                        isOnLunch ? 'bg-amber-50 border-amber-300 text-amber-950' : 'bg-blue-50 border-blue-300 text-blue-950'
                                    }`}>
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <div className="flex items-center gap-2">
                                                {isOnLunch ? <Utensils size={18} className="text-amber-700" /> : <Coffee size={18} className="text-blue-700" />}
                                                <div>
                                                    <p className="text-[13.5px] font-bold">
                                                        {isOnLunch ? tc('lunch_lock_title') : tc('status_on_break')}
                                                    </p>
                                                    {isOnLunch && lunchLocked && (
                                                        <p className="text-[12px] text-amber-900">
                                                            {tc('lunch_lock_desc', { remaining: formatTimerMmSs(lunchRemainingSec) })}
                                                        </p>
                                                    )}
                                                </div>
                                            </div>
                                            <div className="text-right tabular-nums">
                                                <span className="text-[22px] font-extrabold">
                                                    {formatTimerMmSs(breakElapsedSec)}
                                                </span>
                                                <span className="text-[13px] font-semibold opacity-75">
                                                    {' '}/ {isOnLunch ? '30:00' : '10:00'}
                                                </span>
                                            </div>
                                        </div>
                                        <div className="h-2.5 w-full rounded-full bg-white/80 overflow-hidden border border-black/10">
                                            <div
                                                className={`h-full transition-all ${isOnLunch ? 'bg-amber-500' : 'bg-blue-600'}`}
                                                style={{ width: `${breakPct}%` }}
                                            />
                                        </div>

                                        {/* Manager PIN Override for early return from 30m Lunch */}
                                        {isOnLunch && lunchLocked && (
                                            <div className="pt-1">
                                                {!overrideOpen ? (
                                                    <button
                                                        type="button"
                                                        onClick={() => { setOverrideOpen(true); setOverrideError('') }}
                                                        className="px-3 py-1.5 rounded-lg border border-amber-400 bg-white hover:bg-amber-100 text-amber-950 text-[12px] font-bold inline-flex items-center gap-1.5 cursor-pointer"
                                                    >
                                                        <ShieldAlert size={14} className="text-red-600" />
                                                        <span>{tc('manager_override_btn')}</span>
                                                    </button>
                                                ) : (
                                                    <div className="rounded-xl bg-white border border-amber-300 p-3 space-y-2">
                                                        <label className="block text-[11.5px] font-bold text-slate-800">
                                                            {tc('manager_override_pin_label')}
                                                        </label>
                                                        <div className="flex flex-wrap gap-2">
                                                            <input
                                                                type="password"
                                                                inputMode="numeric"
                                                                value={overridePin}
                                                                onChange={e => setOverridePin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                                                                placeholder="••••"
                                                                className="w-36 h-10 px-3 rounded-lg border border-slate-300 bg-white text-center text-[15px] font-bold tracking-widest text-slate-900"
                                                            />
                                                            <button
                                                                type="button"
                                                                disabled={overrideBusy || busyPunch}
                                                                onClick={() => void handleManagerOverrideEarlyLunch()}
                                                                className="h-10 px-3.5 rounded-lg bg-red-600 hover:bg-red-700 disabled:bg-slate-300 text-white text-[12px] font-bold inline-flex items-center gap-1.5 cursor-pointer"
                                                            >
                                                                {overrideBusy && <Loader2 size={13} className="animate-spin" />}
                                                                <span>{tc('manager_override_confirm')}</span>
                                                            </button>
                                                            <button
                                                                type="button"
                                                                onClick={() => { setOverrideOpen(false); setOverridePin(''); setOverrideError('') }}
                                                                className="h-10 px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-[12px] font-semibold cursor-pointer"
                                                            >
                                                                {tc('cancel')}
                                                            </button>
                                                        </div>
                                                        {overrideError && (
                                                            <p className="text-[11.5px] font-semibold text-rose-700">{overrideError}</p>
                                                        )}
                                                    </div>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                )}

                                {/* Main 4-Button Punch Action Grid */}
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                                    {/* 1. CLOCK IN (Emerald) */}
                                    <button
                                        type="button"
                                        disabled={busyPunch || isClockedIn || isOnBreak || isOnLunch}
                                        onClick={() => void submitTimeclockPunch('CLOCK_IN')}
                                        className="min-h-[64px] px-4 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-200 disabled:text-slate-500 text-white text-[13.5px] font-bold flex items-center justify-center gap-2 shadow-xs cursor-pointer transition"
                                    >
                                        {busyPunch ? <Loader2 size={16} className="animate-spin" /> : <LogIn size={18} />}
                                        <span>{tc('clock_in_btn')}</span>
                                    </button>

                                    {/* 2. REST BREAK 10 MIN PAID (Blue) */}
                                    {isOnBreak ? (
                                        <button
                                            type="button"
                                            disabled={busyPunch}
                                            onClick={() => void submitTimeclockPunch('END_REST_BREAK_10')}
                                            className="min-h-[64px] px-4 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:bg-slate-200 text-white text-[13.5px] font-bold flex items-center justify-center gap-2 shadow-xs cursor-pointer transition"
                                        >
                                            <Coffee size={18} />
                                            <span>{tc('end_break_btn')} ({formatTimerMmSs(breakElapsedSec)})</span>
                                        </button>
                                    ) : (
                                        <button
                                            type="button"
                                            disabled={busyPunch || !isClockedIn}
                                            onClick={() => void submitTimeclockPunch('START_REST_BREAK_10')}
                                            className="min-h-[64px] px-4 py-3 rounded-xl border-2 border-blue-600 bg-blue-50 hover:bg-blue-100 disabled:border-slate-200 disabled:bg-slate-100 disabled:text-slate-400 text-blue-900 text-[13px] font-bold flex items-center justify-center gap-2 cursor-pointer transition"
                                        >
                                            <Coffee size={18} className="text-blue-600" />
                                            <span>
                                                {nextRestBreakNum > 1
                                                    ? tc('start_break_n_btn', { n: nextRestBreakNum })
                                                    : tc('start_break_btn')}
                                            </span>
                                        </button>
                                    )}

                                    {/* 3. MEAL BREAK 30 MIN UNPAID CA §512 (Amber) */}
                                    {isOnLunch ? (
                                        <button
                                            type="button"
                                            disabled={busyPunch || lunchLocked}
                                            onClick={() => void submitTimeclockPunch('END_MEAL_BREAK_30')}
                                            className="min-h-[64px] px-4 py-3 rounded-xl bg-amber-600 hover:bg-amber-700 disabled:bg-amber-100 disabled:text-amber-800 disabled:border disabled:border-amber-300 text-white text-[13px] font-bold flex items-center justify-center gap-2 shadow-xs cursor-pointer transition"
                                        >
                                            {lunchLocked ? <Lock size={16} /> : <Utensils size={18} />}
                                            <span>
                                                {lunchLocked
                                                    ? `${tc('end_lunch_btn')} (${formatTimerMmSs(lunchRemainingSec)})`
                                                    : tc('end_lunch_btn')}
                                            </span>
                                        </button>
                                    ) : (
                                        <button
                                            type="button"
                                            disabled={busyPunch || !isClockedIn}
                                            onClick={() => void submitTimeclockPunch('START_MEAL_BREAK_30')}
                                            className="min-h-[64px] px-4 py-3 rounded-xl border-2 border-amber-500 bg-amber-50 hover:bg-amber-100 disabled:border-slate-200 disabled:bg-slate-100 disabled:text-slate-400 text-amber-950 text-[13px] font-bold flex items-center justify-center gap-2 cursor-pointer transition"
                                        >
                                            <Utensils size={18} className="text-amber-700" />
                                            <span>
                                                {eligibleSecondLunch ? tc('start_second_lunch_btn') : tc('start_lunch_btn')}
                                            </span>
                                        </button>
                                    )}

                                    {/* 4. CLOCK OUT (Red — strictly blocked if on active break/lunch) */}
                                    <button
                                        type="button"
                                        disabled={busyPunch || !isClockedIn}
                                        onClick={() => {
                                            if (isOnBreak) {
                                                setFeedback({ tone: 'err', text: tc('clockout_blocked_break') })
                                                return
                                            }
                                            if (isOnLunch) {
                                                setFeedback({ tone: 'err', text: tc('clockout_blocked_lunch') })
                                                return
                                            }
                                            setAttestationAnswer(null)
                                            setCashTipsText('0.00')
                                            setClockOutReviewOpen(true)
                                        }}
                                        className="min-h-[64px] px-4 py-3 rounded-xl bg-red-600 hover:bg-red-700 disabled:bg-slate-200 disabled:text-slate-500 text-white text-[13.5px] font-bold flex items-center justify-center gap-2 shadow-xs cursor-pointer transition"
                                    >
                                        <LogOut size={18} />
                                        <span>{tc('clock_out_btn')}</span>
                                    </button>
                                </div>

                                {/* Notice when Clock Out is blocked due to active Break or Lunch */}
                                {(isOnBreak || isOnLunch) && (
                                    <div className="px-3 py-2 rounded-xl border border-rose-200 bg-rose-50 text-rose-900 text-[12px] font-semibold flex items-center gap-2">
                                        <ShieldAlert size={15} className="text-rose-600 shrink-0" />
                                        <span>{isOnBreak ? tc('clockout_blocked_break') : tc('clockout_blocked_lunch')}</span>
                                    </div>
                                )}

                                {/* Optional Digital Meal Waiver 5-6h + Thermal Time Slip Bar */}
                                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-200">
                                    {selectedEmpSummary?.mealWaiverSigned ? (
                                        <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-[12px] font-bold">
                                            <FileSignature size={14} />
                                            {tc('meal_waiver_signed')}
                                        </span>
                                    ) : eligibleMealWaiver ? (
                                        <button
                                            type="button"
                                            disabled={busyPunch}
                                            onClick={() => void submitTimeclockPunch('MEAL_WAIVER_5_6H')}
                                            className="px-3 py-1.5 rounded-xl border border-indigo-300 bg-indigo-50 hover:bg-indigo-100 text-indigo-900 text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                                        >
                                            <FileSignature size={14} />
                                            <span>{tc('meal_waiver_btn')}</span>
                                        </button>
                                    ) : (
                                        <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-emerald-700">
                                            <ShieldCheck size={14} />
                                            {tc('ronos_synced_badge')}
                                        </span>
                                    )}

                                    <button
                                        type="button"
                                        disabled={printBusy || !selectedEmployeeName.trim()}
                                        onClick={() => void handlePrintTimeSlip()}
                                        className="px-3 py-1.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-40 text-slate-800 text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                                    >
                                        <Printer size={14} className="text-red-600" />
                                        <span>{printBusy ? tc('printing_slip') : tc('print_slip_btn')}</span>
                                    </button>
                                </div>

                                {/* ===== INLINE CLOCK-OUT SHIFT REVIEW (ATTESTATION + CASH TIPS + 5-RULE CA OT) ===== */}
                                {clockOutReviewOpen && (
                                    <div className="rounded-2xl border-2 border-red-300 bg-red-50/40 p-4 space-y-3.5">
                                        <div className="flex items-center justify-between gap-2 border-b border-red-200 pb-2">
                                            <h3 className="text-[14px] font-bold text-slate-900 flex items-center gap-1.5">
                                                <ShieldCheck size={16} className="text-red-600" />
                                                <span>{tc('clockout_review_title')}</span>
                                            </h3>
                                            <button
                                                type="button"
                                                onClick={() => setClockOutReviewOpen(false)}
                                                className="h-7 w-7 rounded-lg border border-slate-300 bg-white flex items-center justify-center text-slate-600 cursor-pointer"
                                            >
                                                <X size={14} />
                                            </button>
                                        </div>

                                        {/* Step 1: California Meal & Rest Break Attestation */}
                                        <div className="space-y-2">
                                            <p className="text-[12.5px] font-semibold text-slate-800">
                                                {tc('attestation_question')}
                                            </p>
                                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                                <button
                                                    type="button"
                                                    aria-pressed={attestationAnswer === 'YES'}
                                                    onClick={() => setAttestationAnswer('YES')}
                                                    className={`min-h-[44px] px-3 rounded-xl border-2 text-[12.5px] font-bold flex items-center justify-center gap-1.5 cursor-pointer transition ${
                                                        attestationAnswer === 'YES'
                                                            ? 'bg-emerald-600 border-emerald-700 text-white'
                                                            : 'bg-white border-slate-300 text-slate-800 hover:bg-emerald-50'
                                                    }`}
                                                >
                                                    <CheckCircle2 size={15} />
                                                    <span>{tc('attestation_yes')}</span>
                                                </button>
                                                <button
                                                    type="button"
                                                    aria-pressed={attestationAnswer === 'NO'}
                                                    onClick={() => setAttestationAnswer('NO')}
                                                    className={`min-h-[44px] px-3 rounded-xl border-2 text-[12.5px] font-bold flex items-center justify-center gap-1.5 cursor-pointer transition ${
                                                        attestationAnswer === 'NO'
                                                            ? 'bg-rose-600 border-rose-700 text-white'
                                                            : 'bg-white border-slate-300 text-slate-800 hover:bg-rose-50'
                                                    }`}
                                                >
                                                    <AlertTriangle size={15} />
                                                    <span>{tc('attestation_no')}</span>
                                                </button>
                                            </div>
                                        </div>

                                        {/* Step 2: Cash Tips Declared (hidden while GAVILAN_POS_TIPS_ENABLED=false) + 7th Day toggle */}
                                        <div className={`grid grid-cols-1 ${GAVILAN_POS_TIPS_ENABLED ? 'sm:grid-cols-2' : ''} gap-3 items-end`}>
                                            {GAVILAN_POS_TIPS_ENABLED && (
                                            <div>
                                                <label className="block text-[11.5px] font-bold text-slate-700 mb-1">
                                                    {tc('cash_tips_label')}
                                                </label>
                                                <div className="relative">
                                                    <Banknote size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-emerald-700" />
                                                    <input
                                                        type="number"
                                                        min="0"
                                                        step="0.01"
                                                        value={cashTipsText}
                                                        onChange={e => setCashTipsText(e.target.value)}
                                                        className="w-full h-10 pl-9 pr-3 rounded-xl border border-slate-300 bg-white text-[14px] font-bold tabular-nums text-slate-900 outline-none focus:border-red-500"
                                                    />
                                                </div>
                                            </div>
                                            )}
                                            <label className="flex items-center gap-2 p-2.5 rounded-xl border border-slate-200 bg-white cursor-pointer">
                                                <input
                                                    type="checkbox"
                                                    checked={isSeventhDay}
                                                    onChange={e => setIsSeventhDay(e.target.checked)}
                                                    className="h-4 w-4 accent-red-600"
                                                />
                                                <span className="text-[11.5px] font-semibold text-slate-700 leading-tight">
                                                    {tc('seventh_day_toggle')}
                                                </span>
                                            </label>
                                        </div>

                                        {/* Step 3: Live California 5-Rule Overtime Breakdown */}
                                        <div className="rounded-xl border border-slate-200 bg-white p-3 space-y-2">
                                            <p className="text-[11.5px] font-bold uppercase tracking-wide text-slate-600">
                                                {tc('overtime_title')}
                                            </p>
                                            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-[12px]">
                                                <div className="p-2 rounded-lg bg-slate-50 border border-slate-200">
                                                    <span className="block text-[10.5px] text-slate-500">{tc('ot_regular')}</span>
                                                    <strong className="text-[14px] tabular-nums text-slate-900">{previewOvertime.regularHours.toFixed(2)}h</strong>
                                                </div>
                                                <div className="p-2 rounded-lg bg-amber-50 border border-amber-200">
                                                    <span className="block text-[10.5px] text-amber-800">{tc('ot_15')}</span>
                                                    <strong className="text-[14px] tabular-nums text-amber-950">{previewOvertime.overtime15Hours.toFixed(2)}h</strong>
                                                </div>
                                                <div className="p-2 rounded-lg bg-rose-50 border border-rose-200">
                                                    <span className="block text-[10.5px] text-rose-800">{tc('ot_20')}</span>
                                                    <strong className="text-[14px] tabular-nums text-rose-950">{previewOvertime.doubleTime20Hours.toFixed(2)}h</strong>
                                                </div>
                                                <div className="p-2 rounded-lg bg-slate-50 border border-slate-200">
                                                    <span className="block text-[10.5px] text-slate-500">{tc('ot_unpaid_lunch')}</span>
                                                    <strong className="text-[13.5px] tabular-nums text-slate-900">{previewOvertime.unpaidMealMinutes} min</strong>
                                                </div>
                                                <div className="p-2 rounded-lg bg-blue-50 border border-blue-200">
                                                    <span className="block text-[10.5px] text-blue-700">{tc('ot_paid_breaks')}</span>
                                                    <strong className="text-[13.5px] tabular-nums text-blue-950">{previewOvertime.paidRestMinutes} min</strong>
                                                </div>
                                                <div className="p-2 rounded-lg bg-emerald-50 border border-emerald-300">
                                                    <span className="block text-[10.5px] font-bold text-emerald-800">{tc('ot_payable_hours')}</span>
                                                    <strong className="text-[15px] tabular-nums text-emerald-950">{previewOvertime.payableHours.toFixed(2)}h</strong>
                                                </div>
                                            </div>
                                        </div>

                                        <div className="flex flex-wrap gap-2">
                                            <button
                                                type="button"
                                                onClick={() => setClockOutReviewOpen(false)}
                                                className="h-11 px-4 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-[12.5px] font-semibold cursor-pointer"
                                            >
                                                {tc('cancel')}
                                            </button>
                                            <button
                                                type="button"
                                                disabled={busyPunch}
                                                onClick={() => void handleConfirmClockOut()}
                                                className="flex-1 h-11 px-4 rounded-xl bg-red-600 hover:bg-red-700 disabled:bg-slate-300 text-white text-[13px] font-bold flex items-center justify-center gap-2 cursor-pointer"
                                            >
                                                {busyPunch ? <Loader2 size={15} className="animate-spin" /> : <LogOut size={15} />}
                                                <span>{tc('confirm_clockout_btn')}</span>
                                            </button>
                                        </div>
                                    </div>
                                )}

                                {/* Compact Live California 5-Rule Summary when not in clock-out review */}
                                {!clockOutReviewOpen && (
                                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                                        <div className="flex items-center justify-between mb-2">
                                            <span className="text-[11px] font-bold uppercase tracking-wide text-slate-600">
                                                {tc('overtime_title')}
                                            </span>
                                            <span className="text-[11.5px] font-bold text-emerald-800 tabular-nums">
                                                {tc('ot_payable_hours')}: {previewOvertime.payableHours.toFixed(2)}h
                                            </span>
                                        </div>
                                        <div className="grid grid-cols-3 sm:grid-cols-5 gap-1.5 text-center text-[11.5px] tabular-nums">
                                            <div className="p-1.5 rounded-lg bg-white border border-slate-200">
                                                <span className="block text-[10px] text-slate-500">{tc('ot_short_reg')}</span>
                                                <strong className="text-slate-900">{previewOvertime.regularHours.toFixed(2)}h</strong>
                                            </div>
                                            <div className="p-1.5 rounded-lg bg-white border border-slate-200">
                                                <span className="block text-[10px] text-slate-500">{tc('ot_short_15')}</span>
                                                <strong className="text-amber-800">{previewOvertime.overtime15Hours.toFixed(2)}h</strong>
                                            </div>
                                            <div className="p-1.5 rounded-lg bg-white border border-slate-200">
                                                <span className="block text-[10px] text-slate-500">{tc('ot_short_20')}</span>
                                                <strong className="text-rose-700">{previewOvertime.doubleTime20Hours.toFixed(2)}h</strong>
                                            </div>
                                            <div className="p-1.5 rounded-lg bg-white border border-slate-200">
                                                <span className="block text-[10px] text-slate-500">{tc('ot_short_lunch')}</span>
                                                <strong className="text-slate-800">{previewOvertime.unpaidMealMinutes}m</strong>
                                            </div>
                                            <div className="p-1.5 rounded-lg bg-white border border-slate-200">
                                                <span className="block text-[10px] text-slate-500">{tc('ot_short_break')}</span>
                                                <strong className="text-blue-800">{previewOvertime.paidRestMinutes}m</strong>
                                            </div>
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>
                    ) : (
                        /* ===== MODE 2: PERSONAL EN TURNO (LIVE ACTIVE STAFF & TIME ENTRIES BOARD) ===== */
                        <div className="space-y-4">
                            {/* KPI Cards Strip */}
                            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                                <div className="bg-white rounded-2xl border border-slate-200 border-l-4 border-l-emerald-600 p-3.5 shadow-2xs">
                                    <p className="text-[11.5px] font-semibold text-slate-500">{tc('kpi_active_staff')}</p>
                                    <p className="text-[24px] font-bold tabular-nums text-slate-900 mt-0.5">{kpiStats.activeCount}</p>
                                </div>
                                <div className="bg-white rounded-2xl border border-slate-200 border-l-4 border-l-blue-600 p-3.5 shadow-2xs">
                                    <p className="text-[11.5px] font-semibold text-slate-500">{tc('kpi_on_break_lunch')}</p>
                                    <p className="text-[24px] font-bold tabular-nums text-slate-900 mt-0.5">{kpiStats.onBreakCount}</p>
                                </div>
                                <div className="bg-white rounded-2xl border border-slate-200 border-l-4 border-l-amber-500 p-3.5 shadow-2xs">
                                    <p className="text-[11.5px] font-semibold text-slate-500">{tc('kpi_ca_alerts')}</p>
                                    <p className={`text-[24px] font-bold tabular-nums mt-0.5 ${kpiStats.caAlertCount > 0 ? 'text-rose-600' : 'text-emerald-700'}`}>
                                        {kpiStats.caAlertCount}
                                    </p>
                                </div>
                                <div className="bg-white rounded-2xl border border-slate-200 border-l-4 border-l-red-600 p-3.5 shadow-2xs">
                                    <p className="text-[11.5px] font-semibold text-slate-500">{tc('kpi_payable_hours')}</p>
                                    <p className="text-[24px] font-bold tabular-nums text-slate-900 mt-0.5">
                                        {kpiStats.totalPayableHrs.toFixed(2)}h
                                    </p>
                                </div>
                            </div>

                            {/* ToastWeb-Style Live Time Entries Table */}
                            <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden shadow-2xs">
                                <div className="overflow-x-auto">
                                    <table className="w-full text-left border-collapse">
                                        <thead>
                                            <tr className="bg-slate-100 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wide text-slate-600">
                                                <th className="py-2.5 px-3">{tc('col_employee')}</th>
                                                <th className="py-2.5 px-3">{tc('col_role')}</th>
                                                <th className="py-2.5 px-3">{tc('col_status')}</th>
                                                <th className="py-2.5 px-3">{tc('col_time_in')}</th>
                                                <th className="py-2.5 px-3">{tc('col_shift_time')}</th>
                                                <th className="py-2.5 px-3">{tc('col_break_10')}</th>
                                                <th className="py-2.5 px-3">{tc('col_lunch_30')}</th>
                                                <th className="py-2.5 px-3">{tc('col_payable')}</th>
                                                <th className="py-2.5 px-3">{tc('col_anomalies')}</th>
                                                <th className="py-2.5 px-3 text-right">{tc('col_action')}</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-slate-200 text-[12.5px]">
                                            {staffSummaries.length === 0 ? (
                                                <tr>
                                                    <td colSpan={10} className="py-10 text-center text-slate-500 font-medium">
                                                        {tc('no_staff_today')}
                                                    </td>
                                                </tr>
                                            ) : (
                                                staffSummaries.map(row => {
                                                    const badge = statusBadgeMeta(row.status)
                                                    return (
                                                        <tr key={row.employeeName} className="hover:bg-slate-50">
                                                            <td className="py-2.5 px-3 font-bold text-slate-900">
                                                                {row.employeeName}
                                                            </td>
                                                            <td className="py-2.5 px-3 text-slate-600 font-medium">
                                                                {row.employeeRole}
                                                            </td>
                                                            <td className="py-2.5 px-3">
                                                                <span className={`inline-flex px-2 py-0.5 rounded-full border text-[11px] font-bold ${badge.cls}`}>
                                                                    {badge.label}
                                                                </span>
                                                            </td>
                                                            <td className="py-2.5 px-3 tabular-nums text-slate-700 font-medium">
                                                                {formatShortPtTime(row.clockInAt)}
                                                            </td>
                                                            <td className="py-2.5 px-3 tabular-nums font-bold text-slate-900">
                                                                {formatDurationHm(row.grossShiftMinutes)}
                                                            </td>
                                                            <td className="py-2.5 px-3 tabular-nums text-slate-700">
                                                                {row.restBreaksCount} ({row.paidRestMinutes}m)
                                                            </td>
                                                            <td className="py-2.5 px-3 tabular-nums text-slate-700">
                                                                {row.mealBreaksCount} ({row.unpaidMealMinutes}m)
                                                            </td>
                                                            <td className="py-2.5 px-3 tabular-nums font-bold text-emerald-800">
                                                                {row.overtime.payableHours.toFixed(2)}h
                                                            </td>
                                                            <td className="py-2.5 px-3">
                                                                {row.anomalies.length === 0 ? (
                                                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-800 text-[11px] font-semibold">
                                                                        <CheckCircle2 size={12} />
                                                                        {tc('anomaly_ok')}
                                                                    </span>
                                                                ) : (
                                                                    <div className="flex flex-wrap gap-1">
                                                                        {row.anomalies.map(an => {
                                                                            const isCritical = an === 'MEAL_PENALTY_5TH_HR' || an === 'SHORT_LUNCH_UNDER_30M' || an === 'SECOND_MEAL_DUE_10H'
                                                                            const label =
                                                                                an === 'MEAL_PENALTY_5TH_HR' ? tc('anomaly_penalty')
                                                                                : an === 'APPROACHING_5TH_HR' ? tc('anomaly_approaching', { mins: row.breakEval.minutesUntil5thHour })
                                                                                : an === 'SECOND_MEAL_DUE_10H' ? tc('anomaly_second_meal')
                                                                                : an === 'SHORT_LUNCH_UNDER_30M' ? tc('anomaly_short_lunch')
                                                                                : an === 'ON_BREAK_LOCKED' ? tc('anomaly_on_break')
                                                                                : tc('anomaly_rest_due')
                                                                            return (
                                                                                <span
                                                                                    key={an}
                                                                                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-bold ${
                                                                                        isCritical
                                                                                            ? 'bg-rose-50 border-rose-300 text-rose-800'
                                                                                            : 'bg-amber-50 border-amber-300 text-amber-900'
                                                                                    }`}
                                                                                >
                                                                                    <AlertTriangle size={11} />
                                                                                    {label}
                                                                                </span>
                                                                            )
                                                                        })}
                                                                    </div>
                                                                )}
                                                            </td>
                                                            <td className="py-2.5 px-3 text-right">
                                                                <div className="inline-flex items-center gap-1.5">
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => {
                                                                            setSelectedEmployeeName(row.employeeName)
                                                                            setSelectedJob(roleLabelToJobCode(row.employeeRole))
                                                                            setActiveTab('punch')
                                                                        }}
                                                                        className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white text-[11.5px] font-bold inline-flex items-center gap-1 cursor-pointer"
                                                                    >
                                                                        <UserCheck size={12} />
                                                                        <span>{tc('manage_emp_btn')}</span>
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        disabled={printBusy}
                                                                        onClick={() => void handlePrintTimeSlip(buildSlipPayloadFromSummary(row, row.lastPunchType || 'CLOCK_IN'))}
                                                                        title={tc('print_slip_btn')}
                                                                        className="p-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 cursor-pointer"
                                                                    >
                                                                        <Printer size={13} />
                                                                    </button>
                                                                </div>
                                                            </td>
                                                        </tr>
                                                    )
                                                })
                                            )}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        </div>
                    )}
                </div>
            </div>
        </div>
    )
}
