/**
 * @module descansos-page
 * @description Gestor interactivo inteligente de descansos y almuerzos (Breaks de 10 min y Lunches de 30 min) para restaurantes de Tacos Gavilan.
 * @businessRules
 * - Regla de Día Laboral: 6:00 AM a 5:59 AM del siguiente día (24 horas continuas = 1,440 minutos) en zona horaria `America/Los_Angeles`.
 * - Ley Laboral de California: Primer almuerzo obligatorio antes de la 5ª hora de jornada.
 * - Prioridad de Salida Anticipada (Regla Manager Jesús): Empleados con salida más temprana van a comer primero.
 * - Modo Kiosko / Tableta: Visualización de alta legibilidad bloqueada contra arrastres accidentales en iPad/tablets.
 * - Auto-Reconfiguración 24/7 y Modal de Despertar Tableta (3h de inactividad):
 *   A las 6:00 AM (`America/Los_Angeles`) avanza automáticamente al nuevo día de negocio, limpia cachés obsoletas cada 15 min,
 *   retorna automáticamente al día de hoy tras 2 min de inactividad si quedó en otra fecha, y muestra el modal "☀️ Despertar Tableta" tras 3h sin actividad.
 * - Aprendizaje Continuo (AI Learning): Movimientos manuales del mánager se guardan en `break_manual_overrides` y se aplican en futuros cálculos.
 * - Privacidad Operativa en Tableta: Al marcar un empleado como ausente (`is_callback = true`), su fila desaparece completamente del Timeline y de la pantalla de tableta (sin texto rojo ni etiquetas visibles al personal), ofreciendo al mánager un botón neutro discreto ("Ocultos") fuera del Modo Tableta por si desea restaurar el turno.
 * @dataFlow Sincroniza turnos de `shifts`, ponchadas de `punches` (Toast POS), proyección de ventas, y guarda preferencias aprendidas en `break_manual_overrides`.
 * @notes Renderizado progresivo ultrarrápido con caché en DB (<150ms), Motor V31 Universal Multi-Tienda
 *   (memoria por `employee_id`, puesto real del turno `s.job_id`, estaciones reales de `station_assignments`,
 *   auto-sincronización de semanas futuras ante nuevos aprendizajes y supresión de auto-eco Realtime/Polling).
 *   Incluye Escenario 1 (apoyo temporal de puesto `[TEMP_ROLE:...]` en `shifts.notes` con reajuste acotado a puestos afectados)
 *   y Escenario 2 (ausencia de último minuto con acción principal segura "Sin mover descansos de los demás" y opción secundaria
 *   de Reajuste IA estrictamente acotada al mismo puesto, congelando filas con cambios manuales, otros puestos y descansos pasados/<=15m).
 *   Mantiene la pantalla siempre encendida 24/7 (Screen Wake Lock + video silencioso de respaldo, ver `lib/use-wake-lock.ts`).
 *   Optimización 2026-11-19 (Paquete 2B): polling de respaldo bidireccional sobre `shifts` elevado de 10s a 45s con guardia `visibilityState === 'visible'` (mantiene Realtime activo).
 *   [2026-11-20] FIX CRÍTICO: Unificada la huella JSON de polling (`serializeShiftsPollingSnapshot` con `{ id, bs, ic, n }`)
 *   entre `loadDayData`, `syncLocalPollingSnapshot` y el ciclo de 45s, eliminando ~1,920 recargas completas/día por tableta.
 */

'use client'

import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { Calendar, Loader2, Zap, ArrowLeft, History, RefreshCw, Maximize, Minimize, ChevronLeft, ChevronRight, Plus, Trash2, Sun, MoonStar, CheckCircle2, Clock, EyeOff, RotateCcw } from 'lucide-react'
import { useLanguage } from '@/lib/i18n'
import { useWakeLock } from '@/lib/use-wake-lock'
import { purgeTabletStaleCaches } from '@/lib/tablet-cache-cleaner'
import { motion, AnimatePresence } from 'framer-motion'
import { format, addMonths, subMonths, startOfMonth, endOfMonth, startOfWeek, endOfWeek, isSameMonth, isSameDay } from 'date-fns'
import { es } from 'date-fns/locale'
import { getSupabaseClient } from '@/lib/supabase'
import { formatDateISO, formatStoreName, getMonday, addDays, getRoleWeight } from '@/app/planificador/lib/utils'
import { Shift, Employee, Job } from '@/app/planificador/lib/types'
import { useAuth } from '@/components/ProtectedRoute'

import {
    scheduleBreaksWithDemand,
    LearnedPreference,
    TempFloorRole,
    getLocalDayOfWeek,
    getLocalHourMinute,
    getTypeSpecificBreakIndex,
    encodeLearnedSlotMeta,
    encodeLearnedRoleMeta,
    decodeLearnedRoleMeta,
    normalizeRoleString,
    resolveShiftRoleTitle,
    resolveShiftBaseRoleTitle,
    extractTempFloorRole,
    applyTempFloorRoleToNotes,
    resolveShiftIsLeader,
    resolveShiftStationSummary,
    getWallClockDurationHours,
    computeCohortIndexForShift,
    isGeneralManagerRole,
    GAP_MR_MS
} from '@/lib/breaks-engine'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { sortStoresAlphabetically } from '@/lib/store-display'

const START_HOUR = 6 // 6 AM
const END_HOUR = 30  // 6 AM Next Day (cubre turnos hasta 5:59 AM, fin de día laboral)
const TOTAL_HOURS = END_HOUR - START_HOUR

/**
 * Obtiene la fecha de negocio actual (YYYY-MM-DD) en zona horaria de California (`America/Los_Angeles`),
 * aplicando la regla de negocio: el día laboral inicia a las 6:00 AM y termina a las 5:59 AM del día siguiente.
 */
function getCurrentCaliforniaBusinessDateStr(now: Date = new Date()): string {
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Los_Angeles',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            hour12: false,
        }).formatToParts(now)
        const get = (t: string) => parts.find(p => p.type === t)?.value || ''
        let year = Number(get('year'))
        let month = Number(get('month'))
        let day = Number(get('day'))
        const hour = Number(get('hour')) % 24
        if (hour < START_HOUR) {
            const prev = new Date(Date.UTC(year, month - 1, day))
            prev.setUTCDate(prev.getUTCDate() - 1)
            year = prev.getUTCFullYear()
            month = prev.getUTCMonth() + 1
            day = prev.getUTCDate()
        }
        return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    } catch {
        const fallback = new Date(now)
        if (fallback.getHours() < START_HOUR) fallback.setDate(fallback.getDate() - 1)
        return formatDateISO(fallback)
    }
}

export default function DescansosPage() {
    const { user } = useAuth()
    const searchParams = useSearchParams()
    const { t } = useLanguage()

    const [mounted, setMounted] = useState(false)
    useEffect(() => setMounted(true), [])

    const containerRef = useRef<HTMLDivElement>(null)
    const [isFullscreen, setIsFullscreen] = useState(false)
    // 🔆 Tableta 24/7: La pantalla nunca se duerme mientras la página esté abierta (con o sin Modo Pantalla Completa)
    const wakeLock = useWakeLock(true)
    const [calendarOpen, setCalendarOpen] = useState(false)
    const [calendarViewDate, setCalendarViewDate] = useState(new Date())
    const lastLocalMutationAtRef = useRef<number>(0)
    const autoSyncedDaysRef = useRef<Set<string>>(new Set())
    const activeDayContextRef = useRef<string>('')
    const absentEmpIdsRef = useRef<Set<string>>(new Set())

    const resolveActiveStoreGuid = (): string => {
        return (
            storeGuid ||
            stores.find(s => String(s.id) === String(selectedStoreId))?.external_id ||
            searchParams.get('store_guid') ||
            ''
        )
    }

    const serializeShiftsPollingSnapshot = (shiftsArr: any[]): string =>
        JSON.stringify(
            (shiftsArr || [])
                .filter(s => s && s.id != null)
                .slice()
                .sort((a, b) => String(a.id).localeCompare(String(b.id)))
                .map(s => ({
                    id: s.id,
                    bs: (s as any).breaks_schedule ?? null,
                    ic: Boolean((s as any).is_callback),
                    n: String((s as any).notes || '')
                }))
        )

    const syncLocalPollingSnapshot = (shiftsList?: Shift[]) => {
        lastLocalMutationAtRef.current = Date.now()
        const baseDbShifts = lastDataRef.current?.shifts || []
        const overrideMap = new Map<string, Shift>()
        for (const s of shiftsList || []) {
            if (!(s as any)._isAbsent && s.id != null) {
                overrideMap.set(String(s.id), s)
            }
        }
        const merged = (baseDbShifts.length > 0 ? baseDbShifts : (shiftsList || []).filter((s: any) => !(s as any)._isAbsent))
            .filter(s => s.id != null)
            .map(s => overrideMap.get(String(s.id)) || s)
        lastPolledDbRef.current = serializeShiftsPollingSnapshot(merged)
    }

    const shouldSkipPermanentLearning = (
        targetShiftStartMs: number,
        targetShiftEndMs: number,
        targetShift?: any
    ): boolean => {
        if (targetShift && extractTempFloorRole(targetShift.notes)) return true;
        const allRawShifts: Shift[] = lastDataRef.current?.shifts || [];
        return allRawShifts.some((rawS: any) => {
            const os = new Date(rawS.start_time).getTime();
            const oe = new Date(rawS.end_time).getTime();
            if (!(os < targetShiftEndMs && oe > targetShiftStartMs)) return false;
            const isEmpAbsent = rawS.employee_id != null && absentEmpIds.has(String(rawS.employee_id));
            return isEmpAbsent || Boolean(extractTempFloorRole(rawS.notes));
        });
    }

    const computeShiftCohortIndex = (targetShift: Shift): number => {
        const activeList = smartShifts.filter(s => !(s as any)._isAbsent)
        return computeCohortIndexForShift(targetShift, activeList)
    }

    const handleBreakDragEnd = async (e: any, info: any, shift: Shift, breakIdx: number) => {
        const b = shift.breaks_schedule[breakIdx];
        if (!b) return;
        const timelineEl = document.getElementById('timeline-header');
        if (!timelineEl) return;
        const totalPx = timelineEl.getBoundingClientRect().width;
        const pxPerMinute = totalPx / (TOTAL_HOURS * 60);
        
        const rawOffset = Math.round(info.offset.x / pxPerMinute);
        const offsetMins = Math.round(rawOffset / 10) * 10; // Snap a intervalos de 10 min
        if (Math.abs(offsetMins) < 10) return;
        
        const origStart = new Date(b.start_time).getTime();
        const durMs = new Date(b.end_time).getTime() - origStart;
        const newStartMs = origStart + (offsetMins * 60000);
        const newEndMs = newStartMs + durMs;
        
        const shiftStart = new Date(shift.start_time).getTime();
        const shiftEnd = new Date(shift.end_time).getTime();
        
        if (newStartMs < shiftStart || newEndMs > shiftEnd) {
            alert('El descanso no puede quedar fuera del horario del turno.');
            return;
        }

        const isMeal = b.type === 'meal_30';
        const warningMsgs: string[] = [];
        
        if (isMeal) {
            if (newStartMs >= shiftStart + (5 * 3600000)) {
                warningMsgs.push('Meal Penalty Riesgo: El Lunch debe iniciar antes de cumplir la 5ta hora (máx. 4h 59m, Ley de CA).');
            }
        }
        
        const rk = normalizeRoleString((shift as any).job_title || shift.job_id || 'unknown');
        const thisIsLeader = resolveShiftIsLeader(rk);

        // Validar si choca con otro descanso manual del MISMO empleado o si requiere rebalancear un descanso automático del turno
        let needsPersonalAiRebalance = false;
        for (let idx = 0; idx < (shift.breaks_schedule || []).length; idx++) {
            if (idx === breakIdx) continue;
            const ownB = shift.breaks_schedule[idx];
            const os = new Date(ownB.start_time).getTime();
            const oe = new Date(ownB.end_time).getTime();
            if (ownB.is_manual) {
                if (newStartMs < oe + 30 * 60000 && newEndMs > os - 30 * 60000) {
                    warningMsgs.push(`El descanso queda encimado o a menos de 30 min de otro descanso fijo del mismo empleado (${new Date(os).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}).`);
                }
            } else {
                const reqAutoGap = (isMeal || ownB.type === 'meal_30') ? GAP_MR_MS : 65 * 60000;
                if (newStartMs < oe + reqAutoGap && newEndMs > os - reqAutoGap) {
                    needsPersonalAiRebalance = true;
                }
            }
        }

        for (const otherShift of smartShifts) {
            if (otherShift.id === shift.id || (otherShift as any)._isAbsent) continue;
            const otherRk = normalizeRoleString((otherShift as any).job_title || otherShift.job_id || 'unknown');
            const sameRoleOrLeader = rk === otherRk || (thisIsLeader && resolveShiftIsLeader(otherRk));
            if (sameRoleOrLeader) {
                for (const otherB of otherShift.breaks_schedule || []) {
                    const os = new Date(otherB.start_time).getTime();
                    const oe = new Date(otherB.end_time).getTime();
                    const overlapMs = Math.max(0, Math.min(newEndMs, oe) - Math.max(newStartMs, os));
                    if (overlapMs > 0) {
                        warningMsgs.push(`Superposición con ${(otherShift as any).employee_name || 'otro empleado'} (${(otherShift as any).job_title || otherRk}).`);
                    }
                }
            }
        }

        if (warningMsgs.length > 0) {
            const proceed = window.confirm(`ADVERTENCIA:\n\n- ${warningMsgs.join('\n- ')}\n\n¿Estás seguro de que quieres moverlo aquí?`);
            if (!proceed) return;
        }
        
        const updatedRawBreaks = [...shift.breaks_schedule];
        updatedRawBreaks[breakIdx] = {
            ...b,
            start_time: new Date(newStartMs).toISOString(),
            end_time: new Date(newEndMs).toISOString(),
            is_manual: true
        };
        let finalShiftBreaks = [...updatedRawBreaks].sort(
            (a, c) => new Date(a.start_time).getTime() - new Date(c.start_time).getTime()
        );
        
        const nextSmart = smartShifts.map(s => s.id === shift.id ? { ...s, breaks_schedule: finalShiftBreaks } : s);
        setSmartShifts(nextSmart);
        setTodayShifts(prev => prev.map(s => s.id === shift.id ? { ...s, breaks_schedule: finalShiftBreaks } : s));
        if (lastDataRef.current?.shifts) {
            lastDataRef.current.shifts = lastDataRef.current.shifts.map(s => s.id === shift.id ? { ...s, breaks_schedule: finalShiftBreaks } : s);
        }
        syncLocalPollingSnapshot(nextSmart);
        
        try {
            const supabase = await getSupabaseClient();
            const currentStoreGuid = resolveActiveStoreGuid();
            if (!currentStoreGuid) return;

            const shiftDurationMin = Math.round(getWallClockDurationHours(shiftStart, shiftEnd) * 60);
            const dayOfWeek = getLocalDayOfWeek(shiftStart);
            const cohortIdx = computeShiftCohortIndex(shift);
            const slotMeta = encodeLearnedSlotMeta(shiftStart, cohortIdx);
            const encodedEmpRole = encodeLearnedRoleMeta(rk, shift.employee_id);
            const nowIso = new Date().toISOString();

            // Si aplastó un descanso automático del mismo turno, rebalancear PRIMERO el turno antes de guardar preferencias
            if (needsPersonalAiRebalance && shift.id) {
                lastLocalMutationAtRef.current = Date.now();
                await supabase.from('shifts').update({ breaks_schedule: finalShiftBreaks }).eq('id', shift.id);
                await triggerAiRecalculation(absentEmpIds, lastDataRef.current, false, true, false, shift.id);
                const rebalancedShift = lastDataRef.current.shifts.find(s => s.id === shift.id);
                if (rebalancedShift?.breaks_schedule) {
                    finalShiftBreaks = rebalancedShift.breaks_schedule;
                }
            } else {
                lastLocalMutationAtRef.current = Date.now();
                await supabase.from('shifts').update({ breaks_schedule: finalShiftBreaks }).eq('id', shift.id);
            }

            if (shouldSkipPermanentLearning(shiftStart, shiftEnd, shift)) {
                setAiStatus({ message: t('descansos.saved_today_temp_team'), type: 'success' });
                setTimeout(() => setAiStatus(null), 4000);
                return;
            }

            // Guardar la coreografía COMPLETA de la fila del empleado editado en `break_manual_overrides`
            // (los bloques sin arrastrar conservan `is_manual: false` en `shifts` para no pintar pines falsos 📌,
            //  pero quedan guardados como preferencias aprobadas de ese empleado para evitar amnesia parcial).
            const allRowEntries = finalShiftBreaks.map((brk, idx) => ({
                brk,
                typeIdx: getTypeSpecificBreakIndex(finalShiftBreaks, idx)
            }));

            for (const entry of allRowEntries) {
                await supabase.from('break_manual_overrides').delete().match({
                    store_id: currentStoreGuid,
                    role: encodedEmpRole,
                    day_of_week: dayOfWeek,
                    break_type: entry.brk.type,
                    break_index: entry.typeIdx
                });
            }

            const rowsToInsert = allRowEntries.map(entry => ({
                store_id: currentStoreGuid,
                role: encodedEmpRole,
                day_of_week: dayOfWeek,
                break_type: entry.brk.type,
                break_index: entry.typeIdx,
                offset_from_start_min: Math.round((new Date(entry.brk.start_time).getTime() - shiftStart) / 60000),
                shift_duration_min: shiftDurationMin,
                peak_hour: slotMeta
            }));

            if (rowsToInsert.length > 0) {
                await supabase.from('break_manual_overrides').insert(rowsToInsert);
            }
            lastLocalMutationAtRef.current = Date.now();

            const newPrefsForSlot: LearnedPreference[] = rowsToInsert.map(r => ({
                role: r.role,
                day_of_week: r.day_of_week,
                break_type: r.break_type,
                break_index: r.break_index,
                offset_from_start_min: r.offset_from_start_min,
                shift_duration_min: r.shift_duration_min,
                peak_hour: r.peak_hour,
                updated_at: nowIso,
                created_at: nowIso
            }));
            const currentPrefs = lastDataRef.current.learnedPrefs || [];
            const replacedKeys = new Set(rowsToInsert.map(r => `${r.role}|${r.day_of_week}|${r.break_type}|${r.break_index}`));
            lastDataRef.current.learnedPrefs = [
                ...currentPrefs.filter(p => !replacedKeys.has(`${p.role}|${p.day_of_week}|${p.break_type}|${p.break_index}`)),
                ...newPrefsForSlot
            ];

            setAiStatus({ message: `✅ ${b.type === 'meal_30' ? 'Lunch' : 'Break'} movido y guardado — la IA lo respetará`, type: 'success' });
            setTimeout(() => setAiStatus(null), 4000);
        } catch (err) {
            console.error('Failed to save manual break', err);
            setAiStatus({ message: '❌ Error al guardar el descanso', type: 'alert' });
            setTimeout(() => setAiStatus(null), 4000);
        }
    };

    const handleResetBreakToAI = async (shift: Shift, breakIdx: number) => {
        const b = shift.breaks_schedule[breakIdx];
        if (!b) return;

        const shiftStart = new Date(shift.start_time).getTime();
        const shiftEnd = new Date(shift.end_time).getTime();
        const shiftDurHrs = getWallClockDurationHours(shiftStart, shiftEnd);
        if (shiftDurHrs < 6 && b.type === 'meal_30') {
            await handleRemoveBreak(shift, breakIdx);
            return;
        }

        const currentStoreGuid = resolveActiveStoreGuid();
        if (!currentStoreGuid) return;
        const rk = normalizeRoleString((shift as any).job_title || shift.job_id || 'unknown');
        const encodedEmpRole = encodeLearnedRoleMeta(rk, shift.employee_id);
        const dayOfWeek = getLocalDayOfWeek(shiftStart);
        const typeBreakIndex = getTypeSpecificBreakIndex(shift.breaks_schedule, breakIdx);
        const cohortIdx = computeShiftCohortIndex(shift);
        const slotMeta = encodeLearnedSlotMeta(shiftStart, cohortIdx);
        const legacySlotMeta = getLocalHourMinute(shiftStart).hour * 10 + Math.min(9, Math.max(0, cohortIdx));

        const newBreaks = [...shift.breaks_schedule];
        newBreaks[breakIdx] = { ...b, is_manual: false };

        try {
            const supabase = await getSupabaseClient();
            lastLocalMutationAtRef.current = Date.now();
            await supabase.from('shifts').update({ breaks_schedule: newBreaks }).eq('id', shift.id);

            // Eliminar ÚNICAMENTE la preferencia de este empleado y/o su cohorte exacta (NUNCA sin filtro de peak_hour/empleado)
            await Promise.all([
                supabase.from('break_manual_overrides').delete().match({
                    store_id: currentStoreGuid,
                    role: encodedEmpRole,
                    day_of_week: dayOfWeek,
                    break_type: b.type,
                    break_index: typeBreakIndex
                }),
                supabase.from('break_manual_overrides').delete().match({
                    store_id: currentStoreGuid,
                    role: rk,
                    day_of_week: dayOfWeek,
                    break_type: b.type,
                    break_index: typeBreakIndex,
                    peak_hour: slotMeta
                }),
                supabase.from('break_manual_overrides').delete().match({
                    store_id: currentStoreGuid,
                    role: rk,
                    day_of_week: dayOfWeek,
                    break_type: b.type,
                    break_index: typeBreakIndex,
                    peak_hour: legacySlotMeta
                })
            ]);
        } catch (err) {
            console.error('Failed to reset break', err);
            return;
        }

        const currentPrefs = lastDataRef.current.learnedPrefs || [];
        lastDataRef.current.learnedPrefs = currentPrefs.filter(p => {
            if (p.day_of_week !== dayOfWeek || p.break_type !== b.type || p.break_index !== typeBreakIndex) return true;
            if (p.role === encodedEmpRole) return false;
            if (normalizeRoleString(p.role) === rk && (p.peak_hour === slotMeta || p.peak_hour === legacySlotMeta)) return false;
            return true;
        });

        setAiStatus({ message: `🤖 ${b.type === 'meal_30' ? 'Lunch' : 'Break'} restaurado — recalculando con IA...`, type: 'info' });

        const updatedShifts = lastDataRef.current.shifts.map(s =>
            s.id === shift.id ? { ...s, breaks_schedule: newBreaks } : s
        );
        lastDataRef.current = { ...lastDataRef.current, shifts: updatedShifts };
        lastLocalMutationAtRef.current = Date.now();
        setTodayShifts(updatedShifts);
        
        await triggerAiRecalculation(absentEmpIds, lastDataRef.current, false, true, false, shift.id);

        setTimeout(() => setAiStatus(null), 4000);
    };

    const handleAddManualBreak = async (emp: Employee, breakType: 'meal_30' | 'rest_10') => {
        const shift = smartShifts.find(s => String(s.employee_id) === String(emp.id) && !(s as any)._isAbsent);
        if (!shift || !shift.id) return;

        const sMs = new Date(shift.start_time).getTime();
        const eMs = new Date(shift.end_time).getTime();
        const durMins = breakType === 'meal_30' ? 30 : 10;
        const durMs = durMins * 60000;

        // Buscar el hueco libre más amplio dentro del turno para no encimar el nuevo descanso con uno ya existente
        const existingBreaks = (shift.breaks_schedule || [])
            .map((b: any) => ({ ...b }))
            .sort((a: any, c: any) => new Date(a.start_time).getTime() - new Date(c.start_time).getTime());

        const minWindow = Math.min(eMs - durMs, sMs + 40 * 60000);
        const maxWindow = Math.max(minWindow + durMs, breakType === 'meal_30' ? Math.min(eMs - 30 * 60000, sMs + 290 * 60000) : eMs - 20 * 60000);
        const gaps: { s: number; e: number }[] = [];
        let cursor = minWindow;
        for (const eb of existingBreaks) {
            const bs = new Date(eb.start_time).getTime() - 20 * 60000;
            const be = new Date(eb.end_time).getTime() + 20 * 60000;
            if (bs - cursor >= durMs) gaps.push({ s: cursor, e: Math.min(maxWindow, bs) });
            if (be > cursor) cursor = be;
        }
        if (maxWindow - cursor >= durMs) gaps.push({ s: cursor, e: maxWindow });

        let targetStartMs = sMs + Math.min((eMs - sMs) / 2, 2.5 * 3600000);
        if (gaps.length > 0) {
            gaps.sort((a, c) => (c.e - c.s) - (a.e - a.s));
            const bestGap = gaps[0];
            targetStartMs = bestGap.s + (bestGap.e - bestGap.s - durMs) / 2;
        }
        targetStartMs = Math.round(targetStartMs / (10 * 60000)) * (10 * 60000);
        targetStartMs = Math.max(sMs + 10 * 60000, Math.min(eMs - durMs - 10 * 60000, targetStartMs));

        const targetEndMs = targetStartMs + durMs;
        const newBreak = {
            type: breakType,
            start_time: new Date(targetStartMs).toISOString(),
            end_time: new Date(targetEndMs).toISOString(),
            status: 'scheduled' as const,
            is_manual: true
        };

        const updatedBreaks = [...existingBreaks, newBreak].sort(
            (a: any, c: any) => new Date(a.start_time).getTime() - new Date(c.start_time).getTime()
        );

        try {
            const supabase = await getSupabaseClient();
            lastLocalMutationAtRef.current = Date.now();
            await supabase.from('shifts').update({ breaks_schedule: updatedBreaks }).eq('id', shift.id);

            const skipPermanentLearning = shouldSkipPermanentLearning(sMs, eMs, shift);
            const currentStoreGuid = resolveActiveStoreGuid();
            if (currentStoreGuid && !skipPermanentLearning) {
                const rk = normalizeRoleString((shift as any).job_title || shift.job_id || 'unknown');
                const encodedEmpRole = encodeLearnedRoleMeta(rk, shift.employee_id);
                const dayOfWeek = getLocalDayOfWeek(sMs);
                const cohortIdx = computeShiftCohortIndex(shift);
                const slotMeta = encodeLearnedSlotMeta(sMs, cohortIdx);
                const shiftDurationMin = Math.round(getWallClockDurationHours(sMs, eMs) * 60);
                const addedIdx = updatedBreaks.findIndex((x: any) => x.start_time === newBreak.start_time && x.type === newBreak.type);
                const typeIdx = getTypeSpecificBreakIndex(updatedBreaks, Math.max(0, addedIdx));
                const nowIso = new Date().toISOString();

                await supabase.from('break_manual_overrides').delete().match({
                    store_id: currentStoreGuid,
                    role: encodedEmpRole,
                    day_of_week: dayOfWeek,
                    break_type: breakType,
                    break_index: typeIdx
                });
                const row = {
                    store_id: currentStoreGuid,
                    role: encodedEmpRole,
                    day_of_week: dayOfWeek,
                    break_type: breakType,
                    break_index: typeIdx,
                    offset_from_start_min: Math.round((targetStartMs - sMs) / 60000),
                    shift_duration_min: shiftDurationMin,
                    peak_hour: slotMeta
                };
                await supabase.from('break_manual_overrides').insert([row]);
                lastDataRef.current.learnedPrefs = [
                    ...(lastDataRef.current.learnedPrefs || []).filter(
                        p => !(p.role === encodedEmpRole && p.day_of_week === dayOfWeek && p.break_type === breakType && p.break_index === typeIdx)
                    ),
                    { ...row, updated_at: nowIso, created_at: nowIso }
                ];
            }

            const updatedShifts = lastDataRef.current.shifts.map(s =>
                s.id === shift.id ? { ...s, breaks_schedule: updatedBreaks } : s
            );
            lastDataRef.current = { ...lastDataRef.current, shifts: updatedShifts };
            setTodayShifts(prev => prev.map(s => s.id === shift.id ? { ...s, breaks_schedule: updatedBreaks } : s));
            const nextSmart = smartShifts.map(s => s.id === shift.id ? { ...s, breaks_schedule: updatedBreaks } : s);
            setSmartShifts(nextSmart);
            syncLocalPollingSnapshot(nextSmart);

            setAiStatus({
                message: skipPermanentLearning
                    ? t('descansos.saved_today_temp_team')
                    : `✅ ${breakType === 'meal_30' ? 'Lunch (30 min)' : 'Break (10 min)'} agregado a ${emp.first_name}. Puedes arrastrarlo en la barra para ajustar la hora.`,
                type: 'success'
            });
            setTimeout(() => setAiStatus(null), 5000);
            setAbsentModalEmp(null);
        } catch (err) {
            console.error('Error adding manual break:', err);
            setAiStatus({ message: '❌ Error al agregar el descanso', type: 'alert' });
            setTimeout(() => setAiStatus(null), 4000);
        }
    };

    const handleSetTempFloorRole = async (emp: Employee, nextTempRole: TempFloorRole | null) => {
        const baseList: Shift[] = (lastDataRef.current?.shifts && lastDataRef.current.shifts.length > 0)
            ? lastDataRef.current.shifts
            : todayShifts;
        const targetShift = baseList.find((s: Shift) =>
            String(s.employee_id) === String(emp.id) && !absentEmpIds.has(String(s.employee_id))
        ) || smartShifts.find((s: Shift) => String(s.employee_id) === String(emp.id) && !(s as any)._isAbsent);

        if (!targetShift || !targetShift.id) return;
        const currentTemp = extractTempFloorRole(targetShift.notes);
        if (currentTemp === nextTempRole) {
            setAbsentModalEmp(null);
            return;
        }

        const previousRoleTitle = resolveShiftRoleTitle(targetShift, emp, allJobs);
        const nextNotes = applyTempFloorRoleToNotes(targetShift.notes, nextTempRole);
        const nextRoleTitle = nextTempRole || resolveShiftBaseRoleTitle({ ...targetShift, notes: nextNotes, job_title: undefined }, emp, allJobs);
        const affectedRoleKeys = Array.from(new Set([previousRoleTitle, nextRoleTitle].filter(Boolean)));
        try {
            const supabase = await getSupabaseClient();
            lastLocalMutationAtRef.current = Date.now();
            const { error } = await supabase.from('shifts').update({ notes: nextNotes }).eq('id', targetShift.id);
            if (error) throw error;

            if (lastDataRef.current?.shifts) {
                lastDataRef.current.shifts = lastDataRef.current.shifts.map((s: any) =>
                    s.id === targetShift.id ? { ...s, notes: nextNotes, job_title: undefined } : s
                );
            }
            setTodayShifts(prev =>
                prev.map((s: any) => (s.id === targetShift.id ? { ...s, notes: nextNotes, job_title: undefined } : s))
            );

            setAbsentModalEmp(null);
            await triggerAiRecalculation(
                absentEmpIds,
                lastDataRef.current,
                true,
                true,
                false,
                undefined,
                false,
                false,
                {
                    startMs: new Date(targetShift.start_time).getTime(),
                    endMs: new Date(targetShift.end_time).getTime(),
                    affectedRoleKeys,
                    customStatusMsg: t('descansos.temp_role_applied')
                }
            );
        } catch (err) {
            console.error('Error updating temporary floor role:', err);
            setAiStatus({ message: '❌ Error al actualizar rol temporal en piso', type: 'alert' });
            setTimeout(() => setAiStatus(null), 4000);
        }
    };

    const handleRemoveBreak = async (shift: Shift, breakIdx: number) => {
        const b = (shift.breaks_schedule || [])[breakIdx];
        if (!b) return;
        const shiftStart = new Date(shift.start_time).getTime();
        const typeBreakIndex = getTypeSpecificBreakIndex(shift.breaks_schedule || [], breakIdx);
        const cohortIdx = computeShiftCohortIndex(shift);
        const slotMeta = encodeLearnedSlotMeta(shiftStart, cohortIdx);
        const legacySlotMeta = getLocalHourMinute(shiftStart).hour * 10 + Math.min(9, Math.max(0, cohortIdx));
        const updatedBreaks = (shift.breaks_schedule || []).filter((_: any, idx: number) => idx !== breakIdx);

        try {
            const supabase = await getSupabaseClient();
            lastLocalMutationAtRef.current = Date.now();
            await supabase.from('shifts').update({ breaks_schedule: updatedBreaks }).eq('id', shift.id);

            const currentStoreGuid = resolveActiveStoreGuid();
            if (currentStoreGuid) {
                const rk = normalizeRoleString((shift as any).job_title || shift.job_id || 'unknown');
                const encodedEmpRole = encodeLearnedRoleMeta(rk, shift.employee_id);
                const dayOfWeek = getLocalDayOfWeek(shiftStart);

                // Limpiar override tanto si era manual como si venía pre-generado por una preferencia previa ("zombie override"),
                // acotado estrictamente a este empleado y/o su cohorte exacta.
                await Promise.all([
                    supabase.from('break_manual_overrides').delete().match({
                        store_id: currentStoreGuid,
                        role: encodedEmpRole,
                        day_of_week: dayOfWeek,
                        break_type: b.type,
                        break_index: typeBreakIndex
                    }),
                    supabase.from('break_manual_overrides').delete().match({
                        store_id: currentStoreGuid,
                        role: rk,
                        day_of_week: dayOfWeek,
                        break_type: b.type,
                        break_index: typeBreakIndex,
                        peak_hour: slotMeta
                    }),
                    supabase.from('break_manual_overrides').delete().match({
                        store_id: currentStoreGuid,
                        role: rk,
                        day_of_week: dayOfWeek,
                        break_type: b.type,
                        break_index: typeBreakIndex,
                        peak_hour: legacySlotMeta
                    })
                ]);

                const currentPrefs = lastDataRef.current.learnedPrefs || [];
                lastDataRef.current.learnedPrefs = currentPrefs.filter(p => {
                    if (p.day_of_week !== dayOfWeek || p.break_type !== b.type || p.break_index !== typeBreakIndex) return true;
                    if (p.role === encodedEmpRole) return false;
                    if (normalizeRoleString(p.role) === rk && (p.peak_hour === slotMeta || p.peak_hour === legacySlotMeta)) return false;
                    return true;
                });
            }

            const updatedShifts = lastDataRef.current.shifts.map(s =>
                s.id === shift.id ? { ...s, breaks_schedule: updatedBreaks } : s
            );
            lastDataRef.current = { ...lastDataRef.current, shifts: updatedShifts };
            setTodayShifts(prev => prev.map(s => s.id === shift.id ? { ...s, breaks_schedule: updatedBreaks } : s));
            const nextSmart = smartShifts.map(s => s.id === shift.id ? { ...s, breaks_schedule: updatedBreaks } : s);
            setSmartShifts(nextSmart);
            syncLocalPollingSnapshot(nextSmart);

            setAiStatus({ message: '🗑️ Descanso eliminado del turno', type: 'info' });
            setTimeout(() => setAiStatus(null), 4000);
        } catch (err) {
            console.error('Error removing break:', err);
        }
    };

    useEffect(() => {
        const onFullscreenChange = () => {
            const doc = document as any;
            setIsFullscreen(!!(doc.fullscreenElement || doc.webkitFullscreenElement))
        }
        document.addEventListener('fullscreenchange', onFullscreenChange)
        document.addEventListener('webkitfullscreenchange', onFullscreenChange)
        return () => {
            document.removeEventListener('fullscreenchange', onFullscreenChange)
            document.removeEventListener('webkitfullscreenchange', onFullscreenChange)
        }
    }, [])

    const toggleFullscreen = () => {
        const doc = document as any;
        const elem = containerRef.current as any;
        const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

        if (!isFullscreen) {
            setShowHiddenShiftsModal(false);
            // 🔆 Pedir "pantalla siempre encendida" DENTRO del gesto del usuario (requisito de iOS para el video de respaldo)
            wakeLock.requestNow();
            if (isIOS) {
                setIsFullscreen(true); // En iOS/iPadOS forzamos CSS (su API de fullscreen suele fallar o limitar a videos)
            } else if (elem?.requestFullscreen) {
                elem.requestFullscreen().catch(() => setIsFullscreen(true));
            } else if (elem?.webkitRequestFullscreen) {
                elem.webkitRequestFullscreen();
                setTimeout(() => { if (!doc.webkitFullscreenElement) setIsFullscreen(true) }, 200);
            } else {
                setIsFullscreen(true);
            }
        } else {
            if (isIOS) {
                setIsFullscreen(false);
            } else if (doc.exitFullscreen && doc.fullscreenElement) {
                doc.exitFullscreen().catch(() => setIsFullscreen(false));
            } else if (doc.webkitExitFullscreen && doc.webkitFullscreenElement) {
                doc.webkitExitFullscreen();
                setTimeout(() => { if (!doc.webkitFullscreenElement) setIsFullscreen(false) }, 200);
            } else {
                setIsFullscreen(false);
            }
        }
    }

    const [loading, setLoading] = useState(true)
    const [calculating, setCalculating] = useState(false)
    const [stores, setStores] = useState<any[]>([])
    const [selectedStoreId, setSelectedStoreId] = useState<string>('')
    const [currentDate, setCurrentDate] = useState<Date>(() => {
        const paramDate = searchParams?.get('date')
        if (paramDate) {
            // Reconstruct YYYY-MM-DD avoiding TZ shift by appending noon
            const d = new Date(paramDate + 'T12:00:00')
            if (!isNaN(d.getTime())) return d
        }
        return new Date(getCurrentCaliforniaBusinessDateStr() + 'T12:00:00')
    })

    // Estados de Auto-Reconfiguración 24/7 y Modal de 3h de Inactividad
    const [wakingUpTablet, setWakingUpTablet] = useState(false)
    const [tabletWakeSuccess, setTabletWakeSuccess] = useState(false)
    const [showWakeUpModal, setShowWakeUpModal] = useState(false)
    const lastInteractionAtRef = useRef<number>(Date.now())

    // Roster de la semana (Idéntico a Planificador)
    const [rosterEmployees, setRosterEmployees] = useState<Employee[]>([])

    // Turnos específicos del día actual para renderizar
    const [todayShifts, setTodayShifts] = useState<Shift[]>([])
    const [punches, setPunches] = useState<any[]>([])
    const [operatingHours, setOperatingHours] = useState<any[]>([])
    const [smartShifts, setSmartShifts] = useState<Shift[]>([])
    const [allJobs, setAllJobs] = useState<Job[]>([])

    const [showRealPunches, setShowRealPunches] = useState(true)
    const [isRefreshingToast, setIsRefreshingToast] = useState(false)

    const [absentEmpIds, setAbsentEmpIds] = useState<Set<string>>(new Set())
    const [absentModalEmp, setAbsentModalEmp] = useState<Employee | null>(null)
    const [showHiddenShiftsModal, setShowHiddenShiftsModal] = useState(false)
    const [aiStatus, setAiStatus] = useState<{ message: string, type: 'info' | 'success' | 'alert' } | null>(null)
    const lastDataRef = useRef<{ shifts: Shift[], hours: any[], employees: Employee[], jobs: Job[], learnedPrefs?: LearnedPreference[], stationAssignments?: any[] }>({ shifts: [], hours: [], employees: [], jobs: [], learnedPrefs: [], stationAssignments: [] })
    const lastPolledDbRef = useRef<string>('')  // Snapshot serializado de la BD para polling

    const triggerAiRecalculation = async (
        absentSet: Set<string>,
        dataOverride?: any,
        isManualAction: boolean = false,
        forceRecalculate: boolean = false,
        isRealtimeReload: boolean = false,
        targetShiftIdToRecalculate?: string,
        silentBackgroundSync: boolean = false,
        preserveCoworkerBreaks: boolean = false,
        rebalancePendingWindow?: { startMs: number; endMs: number; affectedRoleKeys?: string[]; customStatusMsg?: string }
    ) => {
        if (!silentBackgroundSync) {
            setCalculating(true);
            await new Promise(r => setTimeout(r, 50));
        }

        const { shifts, hours, employees, jobs, learnedPrefs, stationAssignments } = dataOverride || lastDataRef.current;
        const effectiveHours = (hours && hours.length > 0) ? hours : operatingHours;
        if (!shifts || shifts.length === 0) {
            if (!silentBackgroundSync) setCalculating(false);
            return;
        }

        const presentShifts = shifts.filter((s: Shift) => {
            if (s.employee_id === null) return true;
            return !absentSet.has(String(s.employee_id));
        });

        const viewedDateStr = formatDateISO(currentDate);
        const todayBDateStr = getCurrentCaliforniaBusinessDateStr();
        const freezeCutoffMs = !rebalancePendingWindow
            ? 0
            : viewedDateStr === todayBDateStr
              ? Date.now() + 15 * 60_000
              : viewedDateStr < todayBDateStr
                ? Number.POSITIVE_INFINITY
                : Number.NEGATIVE_INFINITY;

        const affectedRolesNormalized = (rebalancePendingWindow?.affectedRoleKeys || [])
            .map(r => normalizeRoleString(r))
            .filter(Boolean);
        const affectedIncludesLeader = affectedRolesNormalized.some(r => resolveShiftIsLeader(r));
        const matchesAffectedRole = (roleTitle: string): boolean => {
            if (affectedRolesNormalized.length === 0) return true;
            const norm = normalizeRoleString(roleTitle);
            if (affectedRolesNormalized.includes(norm)) return true;
            if (affectedIncludesLeader && resolveShiftIsLeader(norm)) return true;
            return false;
        };
        const fullyFrozenShiftIds = new Set<string>();

        const shiftsForAi = presentShifts.map((s: Shift) => {
            const emp = employees.find((e: Employee) => String(e.id) === String(s.employee_id) || (e.toast_guid && e.toast_guid === (s as any).employee_toast_guid));
            let extTitle = resolveShiftRoleTitle(s, emp, jobs);

            // Failsafe estructural para garantizar que breaks-engine identifique el rol
            if (!extTitle && emp) {
                extTitle = 'cook'; // Fallback genérico para BOH en vez de tirar un UUID que rompe el wavePenalty
            }

            const employeeName = emp ? `${emp.first_name || ''} ${emp.last_name || ''}`.replace(/\s+/g, ' ').trim().toLowerCase() : '';
            const isLeader = resolveShiftIsLeader(extTitle);
            const stationName = resolveShiftStationSummary(s, stationAssignments);
            
            // Si solo queremos recalcular un empleado o reajustar descansos futuros del bloque afectado,
            // congelamos temporalmente los breaks protegidos marcándolos en memoria (_tempFrozen).
            let safeBreaks = s.breaks_schedule;
            if (targetShiftIdToRecalculate && s.id !== targetShiftIdToRecalculate) {
                safeBreaks = (s.breaks_schedule || []).map((b: any) => ({ ...b, is_manual: true }));
            } else if (rebalancePendingWindow) {
                const sStart = new Date(s.start_time).getTime();
                const sEnd = new Date(s.end_time).getTime();
                const overlapMs = Math.min(sEnd, rebalancePendingWindow.endMs) - Math.max(sStart, rebalancePendingWindow.startMs);
                const overlapsWindow = overlapMs >= 60 * 60_000;
                const hasManualOnShift = Array.isArray(s.breaks_schedule) && s.breaks_schedule.some((b: any) => b?.is_manual === true);
                const isRoleAffected = matchesAffectedRole(extTitle);

                // Proteger al 100%: turno sin traslape real (>=60m), otros puestos, o CUALQUIER fila que el mánager ya editó manualmente hoy
                if (!overlapsWindow || !isRoleAffected || hasManualOnShift) {
                    if (s.id != null) fullyFrozenShiftIds.add(String(s.id));
                    safeBreaks = (s.breaks_schedule || []).map((b: any) =>
                        b?.is_manual ? b : { ...b, is_manual: true, _tempFrozen: true }
                    );
                } else {
                    safeBreaks = (s.breaks_schedule || [])
                        .filter((b: any) => {
                            if (!b) return false;
                            if (b.is_manual === true) return true;
                            const st = String(b.status || '').toLowerCase();
                            if (
                                st === 'active' ||
                                st === 'completed' ||
                                st === 'taken' ||
                                st === 'waived' ||
                                Boolean(b.actual_start)
                            ) {
                                return true;
                            }
                            const bStartMs = new Date(b.start_time).getTime();
                            const bEndMs = new Date(b.end_time).getTime();
                            if (bStartMs <= freezeCutoffMs) return true;
                            // Congelar también descansos fuera de la ventana del turno ausente (±30m)
                            if (bEndMs <= rebalancePendingWindow.startMs - 30 * 60_000) return true;
                            if (bStartMs >= rebalancePendingWindow.endMs + 30 * 60_000) return true;
                            return false;
                        })
                        .map((b: any) => (b.is_manual === true ? b : { ...b, is_manual: true, _tempFrozen: true }));
                }
            }

            return {
                ...s,
                is_leader: isLeader,
                job_title: extTitle,
                employee_name: employeeName,
                station_name: stationName,
                breaks_schedule: safeBreaks
            };
        });

        // Detectar si algún turno activo (>= 3.5h calendario muro) se quedó sin descansos asignados (ej. turno recién agregado o walk-in)
        const missingBreakIds = new Set<string | number>(
            shiftsForAi
                .filter((s: any) => {
                    const durHrs = getWallClockDurationHours(new Date(s.start_time).getTime(), new Date(s.end_time).getTime());
                    return durHrs >= 3.5 && (!s.breaks_schedule || s.breaks_schedule.length === 0) && s.id != null;
                })
                .map((s: any) => s.id)
        );

        // 🧠 BYPASS / CONGELAMIENTO DE COMPAÑEROS: Si TODOS los turnos presentes >= 3.5h ya tienen breaks
        // (carga inicial o al marcar un ausente con preserveCoworkerBreaks), no mover los breaks de compañeros.
        if (!rebalancePendingWindow && preserveCoworkerBreaks && missingBreakIds.size === 0) {
            const absentShiftsForRender = shifts
                .filter((s: Shift) => s.employee_id !== null && absentSet.has(String(s.employee_id)))
                .map((s: Shift) => {
                    const emp = employees.find((e: Employee) => String(e.id) === String(s.employee_id));
                    const empName = emp ? `${emp.first_name || ''} ${emp.last_name || ''}`.replace(/\s+/g, ' ').trim().toLowerCase() : '';
                    const extTitle = resolveShiftRoleTitle(s, emp, jobs);
                    return { ...s, job_title: extTitle, breaks_schedule: [], _isAbsent: true, employee_name: empName };
                });
            setSmartShifts([...shiftsForAi, ...absentShiftsForRender]);
            const nextRawDbShifts = shifts.map((s: Shift) => ({
                ...s,
                is_callback: (!isRealtimeReload && s.employee_id !== null)
                    ? absentSet.has(String(s.employee_id))
                    : s.is_callback
            }));
            lastDataRef.current = { ...lastDataRef.current, shifts: nextRawDbShifts };
            setTodayShifts(nextRawDbShifts);
            if (!isRealtimeReload && shifts) {
                const supabase = await getSupabaseClient();
                lastLocalMutationAtRef.current = Date.now();
                const changedCallbackShifts = shifts.filter((s: Shift) => {
                    if (s.employee_id === null || s.id == null) return false;
                    const desired = absentSet.has(String(s.employee_id));
                    return desired !== Boolean(s.is_callback);
                });
                let markedNewAbsent = false;
                for (const s of changedCallbackShifts) {
                    const desired = absentSet.has(String(s.employee_id));
                    if (desired) markedNewAbsent = true;
                    await supabase.from('shifts').update({ is_callback: desired }).eq('id', s.id);
                }
                lastLocalMutationAtRef.current = Date.now();
                syncLocalPollingSnapshot(nextRawDbShifts);
                setAiStatus({
                    message: markedNewAbsent
                        ? t('descansos.absent_marked_preserved')
                        : t('descansos.schedule_updated_no_changes'),
                    type: markedNewAbsent ? 'success' : 'info'
                });
                setTimeout(() => setAiStatus(null), 4000);
            }
            if (!silentBackgroundSync) setCalculating(false);
            return;
        }

        if (!rebalancePendingWindow && preserveCoworkerBreaks && missingBreakIds.size > 0) {
            shiftsForAi.forEach((s: any) => {
                if (!missingBreakIds.has(s.id) && s.breaks_schedule && s.breaks_schedule.length > 0) {
                    s.breaks_schedule = s.breaks_schedule.map((b: any) => ({ ...b, is_manual: true }));
                }
            });
        } else if (!rebalancePendingWindow && !isManualAction && !forceRecalculate) {
            const someCalculated = shiftsForAi.some((s: any) => s.breaks_schedule && s.breaks_schedule.length > 0);
            
            if (someCalculated && missingBreakIds.size === 0) {
                console.log("⏭️ Bypass IA: Turnos ya calculados previamente. Cargando caché de BD.");
                const absentShifts = shifts
                    .filter((s: Shift) => s.employee_id !== null && absentSet.has(String(s.employee_id)))
                    .map((s: Shift) => {
                        const emp = employees.find((e: Employee) => String(e.id) === String(s.employee_id));
                        const empName = emp ? `${emp.first_name || ''} ${emp.last_name || ''}`.replace(/\s+/g, ' ').trim().toLowerCase() : '';
                        const extTitle = resolveShiftRoleTitle(s, emp, jobs);
                        return { ...s, job_title: extTitle, breaks_schedule: [], _isAbsent: true, employee_name: empName };
                    });
                setSmartShifts([...shiftsForAi, ...absentShifts]);
                if (!silentBackgroundSync) setCalculating(false);
                return;
            }

            if (someCalculated && missingBreakIds.size > 0) {
                shiftsForAi.forEach((s: any) => {
                    if (!missingBreakIds.has(s.id) && s.breaks_schedule && s.breaks_schedule.length > 0) {
                        s.breaks_schedule = s.breaks_schedule.map((b: any) => ({ ...b, is_manual: true }));
                    }
                });
            }
        }

        try {
            const hasSpecialTeamInWindow = Boolean(
                rebalancePendingWindow &&
                    (shifts.some((rawS: Shift) => {
                        if (rawS.employee_id == null || !absentSet.has(String(rawS.employee_id))) return false;
                        const os = new Date(rawS.start_time).getTime();
                        const oe = new Date(rawS.end_time).getTime();
                        return os < rebalancePendingWindow.endMs && oe > rebalancePendingWindow.startMs;
                    }) ||
                        shiftsForAi.some((s: any) => {
                            const os = new Date(s.start_time).getTime();
                            const oe = new Date(s.end_time).getTime();
                            return (
                                os < rebalancePendingWindow.endMs &&
                                oe > rebalancePendingWindow.startMs &&
                                extractTempFloorRole(s.notes) !== null
                            );
                        }))
            );
            const effectiveLearnedPrefs = hasSpecialTeamInWindow
                ? affectedRolesNormalized.length > 0
                    ? (learnedPrefs || []).filter((p: LearnedPreference) => !matchesAffectedRole(decodeLearnedRoleMeta(p.role).role))
                    : []
                : (learnedPrefs || []);
            const augmented = scheduleBreaksWithDemand(shiftsForAi, effectiveHours, effectiveLearnedPrefs);

            if (rebalancePendingWindow) {
                augmented.forEach((s: any) => {
                    if (s.id != null && fullyFrozenShiftIds.has(String(s.id))) {
                        const original = presentShifts.find((old: Shift) => old.id === s.id);
                        if (original && Array.isArray(original.breaks_schedule)) {
                            s.breaks_schedule = [...original.breaks_schedule];
                            return;
                        }
                    }
                    if (Array.isArray(s.breaks_schedule)) {
                        s.breaks_schedule = s.breaks_schedule.map((b: any) => {
                            if (b && b._tempFrozen) {
                                const { _tempFrozen, ...clean } = b;
                                return { ...clean, is_manual: false };
                            }
                            return b;
                        });
                    }
                });
            }
            
            // Descongelar los breaks de los demás empleados para no guardarlos con 'is_manual: true' falso
            if (targetShiftIdToRecalculate) {
                augmented.forEach((s: any) => {
                    if (s.id !== targetShiftIdToRecalculate) {
                        const original = presentShifts.find((old: Shift) => old.id === s.id);
                        s.breaks_schedule = original ? [...(original.breaks_schedule || [])] : [];
                    }
                });
            } else if ((preserveCoworkerBreaks || (!isManualAction && !forceRecalculate)) && missingBreakIds.size > 0) {
                augmented.forEach((s: any) => {
                    if (!missingBreakIds.has(s.id)) {
                        const original = presentShifts.find((old: Shift) => old.id === s.id);
                        if (original && original.breaks_schedule && original.breaks_schedule.length > 0) {
                            s.breaks_schedule = [...original.breaks_schedule];
                        }
                    }
                });
            }

            // Inyectar turnos de ausentes como fantasmas visuales
            const absentShiftsForRender = shifts
                .filter((s: Shift) => s.employee_id !== null && absentSet.has(String(s.employee_id)))
                .map((s: Shift) => {
                    const emp = employees.find((e: Employee) => String(e.id) === String(s.employee_id));
                    const empName = emp ? `${emp.first_name || ''} ${emp.last_name || ''}`.replace(/\s+/g, ' ').trim().toLowerCase() : '';
                    const extTitle = resolveShiftRoleTitle(s, emp, jobs);
                    return { ...s, job_title: extTitle, breaks_schedule: [], _isAbsent: true, employee_name: empName };
                });

            const supabase = await getSupabaseClient()
            const shiftsToUpdate = augmented.filter((s: any) => {
                const original = shifts.find((old: Shift) => old.id === s.id);
                const stringifyBreak = (b: any) => `${b.type}_${new Date(b.start_time).getTime()}_${new Date(b.end_time).getTime()}_${!!b.is_manual}`;
                const newStr = (s.breaks_schedule || []).map(stringifyBreak).sort().join('|');
                const oldStr = (original?.breaks_schedule || []).map(stringifyBreak).sort().join('|');
                return newStr !== oldStr;
            });

            if (!silentBackgroundSync || shiftsToUpdate.length > 0) {
                setSmartShifts([...(augmented as Shift[]), ...absentShiftsForRender]);
            }

            // Actualizar copia base en memoria (`lastDataRef.current.shifts`) antes de sincronizar snapshot de polling
            const augmentedMap = new Map<string, any>(
                augmented.filter((s: any) => s.id != null).map((s: any) => [String(s.id), s])
            );
            const nextRawDbShifts = shifts.map((s: Shift) => {
                const aug = s.id != null ? augmentedMap.get(String(s.id)) : undefined;
                const nextCallback = (isManualAction && !isRealtimeReload && s.employee_id !== null)
                    ? absentSet.has(String(s.employee_id))
                    : s.is_callback;
                return {
                    ...s,
                    breaks_schedule: aug ? aug.breaks_schedule : s.breaks_schedule,
                    is_callback: nextCallback
                };
            });
            lastDataRef.current = {
                ...lastDataRef.current,
                shifts: nextRawDbShifts
            };
            setTodayShifts(nextRawDbShifts);

            if (shiftsToUpdate.length > 0 && !isRealtimeReload) {
                lastLocalMutationAtRef.current = Date.now();
                for (let i = 0; i < shiftsToUpdate.length; i += 2) {
                    const batch = shiftsToUpdate.slice(i, i + 2);
                    await Promise.all(batch.map(async shift => {
                        if (!shift.id) return;
                        const { error } = await supabase.from('shifts').update({ breaks_schedule: shift.breaks_schedule }).eq('id', shift.id);
                        if (error) console.warn("Supabase DB Warning:", error.message || JSON.stringify(error));
                    }));
                }
                lastLocalMutationAtRef.current = Date.now();
                syncLocalPollingSnapshot(nextRawDbShifts);

                if (rebalancePendingWindow) {
                    setAiStatus({
                        message: rebalancePendingWindow.customStatusMsg || t('descansos.rebalance_pending_done'),
                        type: 'success'
                    });
                } else if (isManualAction) {
                    setAiStatus({ message: t('descansos.schedule_rebalanced'), type: 'success' });
                } else if (!silentBackgroundSync && !targetShiftIdToRecalculate) {
                    setAiStatus({ message: 'Inteligencia Artificial: Horario optimizado para maximizar cobertura en picos de venta', type: 'success' });
                } else if (silentBackgroundSync) {
                    setAiStatus({ message: '🧠 Preferencias aprendidas aplicadas automáticamente a este día', type: 'success' });
                    setTimeout(() => setAiStatus(null), 3500);
                }
            } else if (isManualAction) {
                setAiStatus({ message: t('descansos.schedule_updated_no_changes'), type: 'info' });
            }

            // 🚩 PERSISTENCIA SEGURA: Guardar ÚNICAMENTE cambios reales de is_callback de forma secuencial (sin fan-out)
            if (isManualAction && !isRealtimeReload && shifts) {
                lastLocalMutationAtRef.current = Date.now();
                const changedCallbackShifts = shifts.filter((s: Shift) => {
                    if (s.employee_id === null || s.id == null) return false;
                    const desired = absentSet.has(String(s.employee_id));
                    return desired !== Boolean(s.is_callback);
                });
                for (const s of changedCallbackShifts) {
                    const desired = absentSet.has(String(s.employee_id));
                    await supabase.from('shifts').update({ is_callback: desired }).eq('id', s.id);
                }
                lastLocalMutationAtRef.current = Date.now();
                syncLocalPollingSnapshot(nextRawDbShifts);
            }
        } catch (e) {
            console.error(e);
        }
        if (!silentBackgroundSync) setCalculating(false);
    }

    useEffect(() => {
        async function loadBasics() {
            setLoading(true)
            const supabase = await getSupabaseClient()

            // RBAC
            let userRole = 'staff'
            let userStoreId: any = null

            if (user) {
                const { data: uData } = await supabase.from('users').select('role, store_id').eq('id', user.id).single()
                if (uData) {
                    userRole = uData.role || 'staff'
                    userStoreId = uData.store_id
                }
            }

            let storeQuery = supabase.from('stores').select('*').order('name')
            if (userRole !== 'admin' && userStoreId) {
                storeQuery = storeQuery.eq('id', userStoreId)
            } else if (userRole !== 'admin' && !userStoreId) {
                if (userRole === 'manager' || userRole === 'gerente') {
                    alert('No tienes tienda asignada (Descansos). Contacta a soporte.')
                    storeQuery = storeQuery.eq('id', -1)
                }
            }

            const { data: storesData } = await storeQuery

            if (storesData) {
                setStores(sortStoresAlphabetically(storesData, (s: any) => s.name))
                if (storesData.length > 0) {
                    const storeParam = searchParams?.get('store') || localStorage.getItem('planner_store')
                    const matchedStore = storeParam ? storesData.find((s: any) => String(s.id) === storeParam || String(s.external_id) === storeParam) : null

                    if (storesData.length === 1) {
                        setSelectedStoreId(String(storesData[0].id))
                    } else if (matchedStore) {
                        setSelectedStoreId(String(matchedStore.id))
                    } else {
                        setSelectedStoreId(String(storesData[0].id))
                    }
                }
            }
            setLoading(false)
        }
        if (user) loadBasics()
    }, [user])

    const storeGuid = useMemo(() => {
        return stores.find(s => String(s.id) === String(selectedStoreId))?.external_id
    }, [stores, selectedStoreId])

    const dateStr = formatDateISO(currentDate)
    activeDayContextRef.current = `${storeGuid}|${dateStr}`



    const pullToastPunches = useCallback(async (isManual = false) => {
        if (!storeGuid) return;
        if (isManual) setIsRefreshingToast(true);

        try {
            // Si es manual, forzamos la sincronización directa con los servidores de Toast
            if (isManual) {
                await fetch('/api/sync/sales-live', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ storeId: storeGuid })
                })
            }

            const supabase = await getSupabaseClient()
            const { data: punchData } = await supabase
                .from('punches')
                .select('employee_toast_guid, clock_in, clock_out, breaks')
                .eq('store_id', storeGuid)
                .eq('business_date', dateStr)

            if (punchData) setPunches(punchData)
        } catch (error) {
            console.error("Error pulling Toast punches:", error)
        } finally {
            if (isManual) setIsRefreshingToast(false);
        }
    }, [storeGuid, dateStr]);

    // Polling hook for live Toast updates
    useEffect(() => {
        if (!showRealPunches) return; // Sólo actualizar si la vista está activa
        const intervalId = setInterval(() => {
            pullToastPunches(false);
        }, 5 * 60 * 1000);
        return () => clearInterval(intervalId);
    }, [showRealPunches, pullToastPunches]);

    // --- RELOJ, AUTO-RECONFIGURACIÓN 24/7 (6:00 AM CA) Y MODAL DE 3H DE INACTIVIDAD ---
    const [currentTime, setCurrentTime] = useState<Date>(new Date())
    const lastBusinessDateRef = useRef<string>(getCurrentCaliforniaBusinessDateStr())

    // Rastrear actividad del usuario para auto-retorno a Hoy (2 min) y modal de despertar (3 horas)
    useEffect(() => {
        const markInteraction = () => {
            lastInteractionAtRef.current = Date.now()
        }
        window.addEventListener('pointerdown', markInteraction, { passive: true })
        window.addEventListener('keydown', markInteraction, { passive: true })
        window.addEventListener('touchstart', markInteraction, { passive: true })
        window.addEventListener('wheel', markInteraction, { passive: true })
        return () => {
            window.removeEventListener('pointerdown', markInteraction)
            window.removeEventListener('keydown', markInteraction)
            window.removeEventListener('touchstart', markInteraction)
            window.removeEventListener('wheel', markInteraction)
        }
    }, [])

    // Limpieza automática de cachés obsoletas y renovación de JWT cada 15 minutos
    useEffect(() => {
        void purgeTabletStaleCaches()
        const cacheInterval = setInterval(() => {
            void purgeTabletStaleCaches({ force: true })
        }, 15 * 60 * 1000)
        return () => clearInterval(cacheInterval)
    }, [])

    // Centinela cada 15s: actualiza reloj, detecta cruce de 6:00 AM CA, auto-retorna a Hoy tras 2m inactivo y activa modal 3h
    useEffect(() => {
        setCurrentTime(new Date())
        const INACTIVITY_WAKE_MODAL_MS = 3 * 60 * 60 * 1000 // 3 horas
        const IDLE_RETURN_TODAY_MS = 10 * 60 * 1000 // 10 minutos

        const timer = setInterval(() => {
            const now = new Date()
            setCurrentTime(now)

            const currentBDateStr = getCurrentCaliforniaBusinessDateStr(now)
            const idleMs = Date.now() - lastInteractionAtRef.current

            // Caso 1: El reloj cruzó las 6:00 AM en California (Nuevo Día Laboral)
            if (lastBusinessDateRef.current && lastBusinessDateRef.current !== currentBDateStr) {
                console.log(`[Descansos 24/7] 🌅 Cambio de día laboral detectado: ${lastBusinessDateRef.current} -> ${currentBDateStr}`)
                lastBusinessDateRef.current = currentBDateStr
                lastPolledDbRef.current = ''
                setAbsentModalEmp(null)
                setShowHiddenShiftsModal(false)
                setCalendarOpen(false)
                setCurrentDate(new Date(currentBDateStr + 'T12:00:00'))
                void purgeTabletStaleCaches({ force: true })
            } else {
                lastBusinessDateRef.current = currentBDateStr
                // Caso 2: Si alguien dejó la tableta viendo otro día pasado/futuro, regresar a Hoy tras 2 min sin tocarla
                const viewedDateStr = formatDateISO(currentDate)
                if (viewedDateStr !== currentBDateStr && idleMs >= IDLE_RETURN_TODAY_MS) {
                    console.log(`[Descansos 24/7] 🔄 Retornando automáticamente al día actual (${currentBDateStr}) tras 2 min de inactividad`)
                    lastPolledDbRef.current = ''
                    setCalendarOpen(false)
                    setCurrentDate(new Date(currentBDateStr + 'T12:00:00'))
                }
            }

            // Caso 3: Tras 3 horas de inactividad continua, mostrar modal para despertar tableta
            if (!showWakeUpModal && !wakingUpTablet && idleMs >= INACTIVITY_WAKE_MODAL_MS) {
                setShowWakeUpModal(true)
            }
        }, 15_000)
        return () => clearInterval(timer)
    }, [currentDate, showWakeUpModal, wakingUpTablet])

    const isTodayLineVisible = useMemo(() => {
        if (!mounted) return false
        return formatDateISO(currentDate) === getCurrentCaliforniaBusinessDateStr(currentTime)
    }, [currentDate, currentTime, mounted])

    const currentTimeLeft = useMemo(() => {
        const { hour, minute } = getLocalHourMinute(currentTime.getTime())
        let shiftHour = hour + minute / 60
        if (shiftHour < START_HOUR) shiftHour += 24
        return Math.max(0, Math.min(100, ((shiftHour - START_HOUR) / 24) * 100))
    }, [currentTime])

    const loadDayData = async (isRealtimeReload: boolean = false) => {
        if (!storeGuid) return;
        const loadStartedAt = Date.now();
        const loadContextKey = `${storeGuid}|${dateStr}`;
        setCalculating(true) // Mostramos spinner de "Procesando" brevemente

        // RESET ausentes solo al cambiar de día/tienda (evita parpadeo visual durante recargas Realtime/Polling)
        if (!isRealtimeReload) {
            const emptySet = new Set<string>();
            absentEmpIdsRef.current = emptySet;
            setAbsentEmpIds(emptySet);
            setShowHiddenShiftsModal(false);
            setAiStatus(null);
        }

        const supabase = await getSupabaseClient()

        // 1. Fechas de toda la semana para emular el Roster del Planificador
        const weekStartM = getMonday(currentDate)
        const startStr = formatDateISO(weekStartM)
        const endStr = formatDateISO(addDays(weekStartM, 6))

        // 2a. CARGA EXTREMADAMENTE RÁPIDA EN PARALELO: Empleados, Puestos, Turnos, Estaciones y Memoria Aprendida
        const [empRes, jobsRes, weekShiftsRes, stationRes, prefRes] = await Promise.all([
            supabase.from('toast_employees').select('*').contains('store_ids', JSON.stringify([storeGuid])),
            supabase.from('toast_jobs').select('*'),
            supabase.from('shifts')
                .select('*')
                .eq('store_id', storeGuid)
                .gte('shift_date', startStr)
                .lte('shift_date', endStr),
            supabase.from('station_assignments')
                .select('employee_id, assignment_date, main_station, sub_position, station_group')
                .eq('store_id', storeGuid)
                .eq('assignment_date', dateStr),
            supabase.from('break_manual_overrides')
                .select('*')
                .eq('store_id', storeGuid)
                .order('created_at', { ascending: false })
                .limit(3000)
        ]);

        let allEmpData = (empRes.data as Employee[]) || []
        const jobs = (jobsRes.data as Job[]) || []
        setAllJobs(jobs)
        const weekShifts = (weekShiftsRes.data as Shift[]) || []
        const stationAssignments = stationRes.data || []
        const learnedPrefs = (prefRes.data as LearnedPreference[]) || []

        // 2b. Suplementar empleados prestados de otras tiendas que tengan turno esta semana
        const knownEmpIds = new Set(allEmpData.map(e => String(e.id)))
        const missingShiftEmpIds = Array.from(
            new Set(
                weekShifts
                    .map(s => (s.employee_id != null ? String(s.employee_id) : ''))
                    .filter(id => id !== '' && !knownEmpIds.has(id))
            )
        )
        if (missingShiftEmpIds.length > 0) {
            const { data: borrowedEmps } = await supabase
                .from('toast_employees')
                .select('*')
                .in('id', missingShiftEmpIds)
            if (borrowedEmps && borrowedEmps.length > 0) {
                allEmpData = [...allEmpData, ...(borrowedEmps as Employee[])]
            }
        }

        // 3. Reconstruir la lista exacta de empleados activos que usa el planificador
        const ALLOWED_ROLES = ['manager', 'shift', 'cook', 'cocinero', 'cashier', 'cajero', 'prep', 'taquero', 'assistant', 'asst', 'encargado', 'lider', 'lead'];

        const storeEmployees = allEmpData.filter((e: any) => {
            const hasShiftThisWeek = weekShifts.some(s => String(s.employee_id) === String(e.id))
            if (hasShiftThisWeek) return true

            let empStoreIds: string[] = []
            if (Array.isArray(e.store_ids)) {
                empStoreIds = e.store_ids
            } else if (typeof e.store_ids === 'string') {
                try {
                    const parsed = JSON.parse(e.store_ids)
                    if (Array.isArray(parsed)) empStoreIds = parsed
                } catch {
                    empStoreIds = [e.store_ids]
                }
            }
            return empStoreIds.includes(storeGuid)
        })

        const visibleEmployees = storeEmployees.filter(emp => {
            const hasShiftThisWeek = weekShifts.some(s => String(s.employee_id) === String(emp.id));
            if (hasShiftThisWeek) return true;
            if (emp.deleted) return false;

            const empJobGuids = new Set<string>();
            if (emp.job_references && Array.isArray(emp.job_references)) {
                emp.job_references.forEach((r: any) => empJobGuids.add(r.guid));
            }
            if (emp.wage_data && Array.isArray(emp.wage_data)) {
                emp.wage_data.forEach((w: any) => empJobGuids.add(w.job_guid));
            }

            let hasAllowedRole = false;
            for (const guid of Array.from(empJobGuids)) {
                const job = jobs.find(j => j.guid === guid || String(j.id) === guid);
                if (job && job.title) {
                    const titleLower = normalizeRoleString(job.title);
                    if (ALLOWED_ROLES.some(role => titleLower.includes(role))) {
                        hasAllowedRole = true;
                        break;
                    }
                }
            }
            return hasAllowedRole;
        });

        const sortedVisibleEmployees = visibleEmployees.sort((a, b) => {
            const getTitle = (e: Employee, empShifts: Shift[]) => {
                const todayS = empShifts.find(s => s.shift_date === dateStr)
                if (todayS) {
                    const resolved = resolveShiftRoleTitle(todayS, e, jobs)
                    if (resolved) return resolved
                }
                const ref = e.job_references?.[0];
                if (!ref) return '';
                if ((ref as any).title) return (ref as any).title;
                const j = jobs.find(job => job.guid === ref.guid || String(job.id) === ref.guid);
                return j?.title || '';
            }
            const shiftsA = weekShifts.filter(s => String(s.employee_id) === String(a.id));
            const shiftsB = weekShifts.filter(s => String(s.employee_id) === String(b.id));
            const weightA = getRoleWeight(getTitle(a, shiftsA), shiftsA);
            const weightB = getRoleWeight(getTitle(b, shiftsB), shiftsB);

            if (weightA !== weightB) return weightA - weightB;
            return (a.chosen_name || a.first_name || '').localeCompare(b.chosen_name || b.first_name || '');
        });

        const rosterWithoutManagers = sortedVisibleEmployees.filter(emp => {
            const todayS = weekShifts.find(s => s.shift_date === dateStr && String(s.employee_id) === String(emp.id));
            const titleToCheck = todayS
                ? resolveShiftRoleTitle(todayS, emp, jobs)
                : (() => {
                    const ref = emp.job_references?.[0];
                    if ((ref as any)?.title) return (ref as any).title;
                    const j = jobs.find(job => job.guid === ref?.guid || String(job.id) === ref?.guid);
                    return j?.title || '';
                })();
            return !isGeneralManagerRole(titleToCheck);
        });

        setRosterEmployees(rosterWithoutManagers);

        const todayRawShifts = weekShifts.filter(s => s.shift_date === dateStr);
        setTodayShifts(todayRawShifts);

        // Inicializar snapshot del polling ordenado por ID para evitar falsos positivos por ordenamiento MVCC en Postgres
        lastPolledDbRef.current = serializeShiftsPollingSnapshot(todayRawShifts);

        const dbAbsentees = todayRawShifts
            .filter(s => s.is_callback === true && s.employee_id !== null)
            .map(s => String(s.employee_id));

        const hydratedAbsentSet = new Set(dbAbsentees);
        absentEmpIdsRef.current = hydratedAbsentSet;
        setAbsentEmpIds(hydratedAbsentSet);

        try {
            // --- 🧠 DEEP ARCHITECTURE: RENDERIZADO PROGRESIVO + AUTO-SINCRONIZACIÓN ---
            const alreadyCalculated = todayRawShifts.some((s: any) => s.breaks_schedule && s.breaks_schedule.length > 0);
            const missingBreakCount = todayRawShifts.filter((s: any) => {
                if (s.employee_id !== null && hydratedAbsentSet.has(String(s.employee_id))) return false;
                const durHrs = getWallClockDurationHours(new Date(s.start_time).getTime(), new Date(s.end_time).getTime());
                return durHrs >= 3.5 && (!s.breaks_schedule || s.breaks_schedule.length === 0) && s.id != null;
            }).length;

            // Tarea lenta (Toast API y Projections) que no bloquea la interfaz cuando el día completo ya está en caché
            const fetchSlowData = async () => {
                const authToken = typeof window !== 'undefined' ? (localStorage.getItem('teg_token') || '') : ''
                const [_, projData] = await Promise.all([
                    pullToastPunches(false),
                    fetch('/api/projections/generate', {
                        method: 'POST',
                        headers: { 
                            'Content-Type': 'application/json',
                            'Authorization': `Bearer ${authToken}`
                        },
                        body: JSON.stringify({ storeId: storeGuid, weekStart: dateStr, days: 1 })
                    }).then(r => r.json()).catch(e => { console.error(e); return null; })
                ]);

                let hoursToDraw: any[] = []
                if (projData?.meta?.dailyDetails?.length > 0) {
                    const dayMatch = projData.meta.dailyDetails.find((d: any) => d.date === dateStr)
                    if (dayMatch && dayMatch.hourly_breakdown) {
                        const raw = dayMatch.hourly_breakdown
                        if (Array.isArray(raw)) {
                            hoursToDraw = raw
                        } else if (raw && typeof raw === 'object') {
                            hoursToDraw = Object.entries(raw).map(([h, sales]) => ({
                                hour: Number(h),
                                projected_sales: Number(sales || 0),
                                projected_tickets: 0
                            })).sort((a, b) => a.hour - b.hour)
                        }
                    }
                }
                setOperatingHours(hoursToDraw);
                return hoursToDraw;
            };

            if (alreadyCalculated && missingBreakCount === 0) {
                // RUTA RÁPIDA (Bypass): Quitamos el cuadro de carga instantáneamente (<150ms)
                const data = {
                    shifts: todayRawShifts,
                    hours: [],
                    employees: allEmpData as Employee[],
                    jobs: jobs,
                    learnedPrefs,
                    stationAssignments
                };
                lastDataRef.current = data;
                await triggerAiRecalculation(hydratedAbsentSet, data, false, false, isRealtimeReload);
                setCalculating(false);

                // Cargar Heatmap y Toast en segundo plano; únicamente para días FUTUROS sin ajustes manuales
                // aún pendientes de sincronización (una sola vez por sesión y tienda+fecha)
                fetchSlowData()
                    .then((loadedHours) => {
                        if (activeDayContextRef.current !== loadContextKey) return;
                        if (lastDataRef.current) lastDataRef.current.hours = loadedHours;
                        // Si el mánager ya editó o marcó ausentes mientras cargaban las proyecciones, NO sobrescribir
                        if (lastLocalMutationAtRef.current >= loadStartedAt) return;
                        const liveShifts = lastDataRef.current?.shifts || todayRawShifts;
                        const syncKey = `${storeGuid}|${dateStr}`;
                        const hasAnyManualOnDay = liveShifts.some((s: any) =>
                            Array.isArray(s.breaks_schedule) && s.breaks_schedule.some((b: any) => b?.is_manual)
                        );
                        const hasAnyAbsentOrTemp =
                            absentEmpIdsRef.current.size > 0 ||
                            liveShifts.some((s: any) => s?.is_callback === true || extractTempFloorRole(s?.notes) !== null);
                        if (
                            !isRealtimeReload &&
                            dateStr > getCurrentCaliforniaBusinessDateStr() &&
                            !hasAnyManualOnDay &&
                            !hasAnyAbsentOrTemp &&
                            !autoSyncedDaysRef.current.has(syncKey)
                        ) {
                            const targetDow = getLocalDayOfWeek(new Date(dateStr + 'T12:00:00').getTime());
                            const shiftCreatedMs = liveShifts
                                .map((s: any) => (s.created_at ? new Date(s.created_at).getTime() : 0))
                                .filter((ms: number) => ms > 0);
                            const oldestShiftCreated = shiftCreatedMs.length > 0 ? Math.min(...shiftCreatedMs) : 0;
                            const hasNewerOverrideForDay = oldestShiftCreated > 0 && learnedPrefs.some(p => {
                                if (p.day_of_week !== targetDow) return false;
                                const ts = p.updated_at || p.created_at;
                                return ts ? new Date(ts).getTime() > oldestShiftCreated : false;
                            });
                            if (hasNewerOverrideForDay && lastDataRef.current) {
                                autoSyncedDaysRef.current.add(syncKey);
                                void triggerAiRecalculation(
                                    absentEmpIdsRef.current,
                                    { ...lastDataRef.current, hours: loadedHours },
                                    false,
                                    true,
                                    false,
                                    undefined,
                                    true
                                );
                            }
                        }
                    })
                    .catch(e => console.error("Error en carga de fondo:", e));
            } else {
                // Día nuevo o con turnos walk-in sin descansos: esperar curvas reales de demanda antes de calcular
                const hoursData = await fetchSlowData();
                setOperatingHours(hoursData);
                const fullData = {
                    shifts: todayRawShifts,
                    hours: hoursData,
                    employees: allEmpData as Employee[],
                    jobs: jobs,
                    learnedPrefs,
                    stationAssignments
                };
                lastDataRef.current = fullData;
                await triggerAiRecalculation(hydratedAbsentSet, fullData, false, false, isRealtimeReload);
            }
        } catch (error) {
            console.error("Error en la cadena principal de loadDayData:", error);
        } finally {
            setCalculating(false); // Garantía absoluta de liberar la pantalla
        }
    }

    // --- REALTIME MONITORING (Auditoría Automática) ---
    useEffect(() => {
        if (!storeGuid || !dateStr) return

        let channel: any = null

        let rebalanceTimer: any = null;

        const setupRealtime = async () => {
            const supabase = await getSupabaseClient()
            channel = supabase
                .channel('rebalance-monitor')
                .on('postgres_changes', {
                    event: 'UPDATE',
                    schema: 'public',
                    table: 'shifts',
                    filter: `store_id=eq.${storeGuid}`
                }, (payload: any) => {
                    if (payload.new.shift_date === dateStr) {
                        // Ignorar auto-ecos generados por mutaciones locales recientes (< 4s)
                        if (Date.now() - lastLocalMutationAtRef.current < 4000) return;

                        if (rebalanceTimer) clearTimeout(rebalanceTimer);
                        rebalanceTimer = setTimeout(() => {
                            if (Date.now() - lastLocalMutationAtRef.current < 4000) return;
                            const hasBreaksChange = payload.old?.breaks_schedule !== payload.new?.breaks_schedule;
                            setAiStatus({ 
                                message: hasBreaksChange 
                                    ? '🔄 Descansos actualizados — recargando...' 
                                    : '🔄 Turno actualizado — recargando...', 
                                type: 'info' 
                            });
                            loadDayData(true); // true = isRealtimeReload → evita loops de escritura
                        }, 1500);
                    }
                })
                .subscribe()
        }

        setupRealtime()

        return () => {
            if (channel) {
                const supabaseAsync = getSupabaseClient()
                supabaseAsync.then(s => s.removeChannel(channel))
            }
        }
    }, [storeGuid, dateStr])

    // --- POLLING BIDIRECCIONAL: Cada 45s verifica cambios en Supabase (PC ↔ Tableta) cuando está visible ---
    // Compara snapshot-BD-anterior vs snapshot-BD-actual ordenado por ID
    useEffect(() => {
        if (!storeGuid || !dateStr) return;

        const pollInterval = setInterval(async () => {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
            if (Date.now() - lastLocalMutationAtRef.current < 4000) return;
            try {
                const supabase = await getSupabaseClient();
                const { data: freshShifts } = await supabase
                    .from('shifts')
                    .select('id, breaks_schedule, is_callback, notes')
                    .eq('store_id', storeGuid)
                    .eq('shift_date', dateStr);

                if (!freshShifts || freshShifts.length === 0) return;

                // Serializar el snapshot actual de la BD ordenado por ID (idéntico a loadDayData)
                const freshSnapshot = serializeShiftsPollingSnapshot(freshShifts);

                // Primera vez: guardar snapshot y salir (no hay con qué comparar)
                if (!lastPolledDbRef.current) {
                    lastPolledDbRef.current = freshSnapshot;
                    return;
                }

                // Comparar BD actual vs BD anterior
                if (freshSnapshot !== lastPolledDbRef.current) {
                    lastPolledDbRef.current = freshSnapshot;
                    const source = isFullscreen ? 'PC' : 'Tableta';
                    console.log(`📡 Polling: Cambio detectado en Supabase desde ${source} → recargando...`);
                    setAiStatus({ message: `🔄 Cambio detectado desde ${source} — actualizando...`, type: 'info' });
                    await loadDayData(true);
                    setTimeout(() => setAiStatus(null), 3000);
                }
            } catch (err) {
                console.error('Sync polling error:', err);
            }
        }, 45_000);

        return () => clearInterval(pollInterval);
    }, [storeGuid, dateStr, isFullscreen])

    useEffect(() => {
        loadDayData()
    }, [storeGuid, dateStr])

    /**
     * Despierta y reconfigura completamente la Tableta de Descansos:
     * 1. Reactiva el bloqueo de pantalla encendida (Screen Wake Lock).
     * 2. Limpia cachés obsoletas de navegador / ServiceWorker / localStorage y renueva token JWT (30 días).
     * 3. Alinea la fecha del calendario al Día de Negocio actual en California (corte 6:00 AM).
     * 4. Cierra modales obsoletos y recarga turnos + ponchadas en vivo de Toast POS.
     */
    const handleWakeUpTablet = async () => {
        lastInteractionAtRef.current = Date.now()
        setShowWakeUpModal(false)
        if (wakingUpTablet) return
        setWakingUpTablet(true)
        setTabletWakeSuccess(false)
        try {
            wakeLock.requestNow()
            await purgeTabletStaleCaches({ force: true })

            const now = new Date()
            setCurrentTime(now)
            const currentBDateStr = getCurrentCaliforniaBusinessDateStr(now)
            lastBusinessDateRef.current = currentBDateStr
            lastPolledDbRef.current = ''
            setAbsentModalEmp(null)
            setShowHiddenShiftsModal(false)
            setCalendarOpen(false)

            const todayBDate = new Date(currentBDateStr + 'T12:00:00')
            setCurrentDate(todayBDate)

            await Promise.all([
                loadDayData(false),
                pullToastPunches(true)
            ])

            setTabletWakeSuccess(true)
            setTimeout(() => setTabletWakeSuccess(false), 4000)
        } catch (err) {
            console.error('[Descansos WakeUp] Error reconfigurando tableta:', err)
        } finally {
            setWakingUpTablet(false)
        }
    }

    const getTimelinePosition = (isoTimeString: string) => {
        if (!isoTimeString) return 0
        const { hour: rawH, minute: m } = getLocalHourMinute(new Date(isoTimeString).getTime())
        let h = rawH
        if (h < START_HOUR) h += 24
        const totalMinutes = (h - START_HOUR) * 60 + m
        return Math.max(0, Math.min(100, (totalMinutes / (TOTAL_HOURS * 60)) * 100))
    }

    const getTimelineWidth = (startIso: string, endIso: string) => {
        if (!startIso) return 0
        const sMs = new Date(startIso).getTime()
        const eMs = endIso ? new Date(endIso).getTime() : Date.now()
        const { hour: rawSH, minute: sMin } = getLocalHourMinute(sMs)
        const { hour: rawEH, minute: eMin } = getLocalHourMinute(eMs)
        let sH = rawSH
        if (sH < START_HOUR) sH += 24
        let eH = rawEH
        if (eH < START_HOUR) eH += 24
        if (eH < sH || (eH === sH && eMin < sMin)) eH += 24

        const durationMins = ((eH - sH) * 60) + eMin - sMin
        return Math.max(0, Math.min(100, (durationMins / (TOTAL_HOURS * 60)) * 100))
    }

    const formatHour = (h: number) => {
        const d = new Date()
        const hour = h >= 24 ? h - 24 : h
        d.setHours(hour, 0, 0, 0)
        return d.toLocaleTimeString('en-US', { hour: 'numeric', hour12: true })
    }

    // if (loading) return <div className="p-10 text-white flex items-center gap-2"><Loader2 className="animate-spin text-amber-500" /> Sincronizando con Planificador...</div>

    const activeEmployees = rosterEmployees.filter(emp => {
        if (absentEmpIds.has(String(emp.id))) return false
        const shiftBase = todayShifts.find(s => String(s.employee_id) === String(emp.id))
        const shiftAi = smartShifts.find(s => String(s.employee_id) === String(emp.id) && !(s as any)._isAbsent)
        const empPunch = punches.find(p => p.employee_toast_guid === emp.toast_guid && p.clock_in)
        return Boolean(shiftBase || shiftAi || empPunch)
    });

    const hiddenAbsentEmployees = rosterEmployees.filter(emp => {
        if (!absentEmpIds.has(String(emp.id))) return false
        const shiftBase = todayShifts.find(s => String(s.employee_id) === String(emp.id))
        const shiftAi = smartShifts.find(s => String(s.employee_id) === String(emp.id))
        return Boolean(shiftBase || shiftAi)
    });

    return (
        <div ref={containerRef} className={`font-sans selection:bg-indigo-500/30 transition-all ${isFullscreen ? 'fixed inset-0 z-[9999] bg-slate-50 h-[100vh] w-[100vw] overflow-y-auto' : 'min-h-screen bg-slate-50 text-slate-800'}`}>
            {/* FULL SCREEN PROCESSING MODAL */}
            <AnimatePresence>
                {(loading || calculating) && (
                    <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        className="fixed inset-0 z-[99999] flex flex-col items-center justify-center bg-slate-900/60 backdrop-blur-md"
                    >
                        <motion.div
                            initial={{ scale: 0.9, y: 20 }}
                            animate={{ scale: 1, y: 0 }}
                            exit={{ scale: 0.9, y: 20 }}
                            className="bg-white p-8 rounded-2xl shadow-2xl flex flex-col items-center max-w-sm w-[90%] border-2 border-amber-400"
                        >
                            <div className="w-16 h-16 bg-amber-50 rounded-full flex items-center justify-center mb-6 shadow-inner ring-4 ring-amber-100">
                                <Zap className="text-amber-500 animate-bounce" size={32} />
                            </div>
                            <h2 className="text-xl font-black text-slate-800 mb-2 uppercase tracking-tight text-center">
                                {loading ? t('descansos.loading') : 'AI Processing'}
                            </h2>
                            <p className="text-sm font-medium text-slate-500 text-center mb-6 px-4">
                                {loading
                                    ? 'Loading shifts and configurations from the master Planner.'
                                    : 'Calculating coverage and optimizing breaks in real time.'}
                            </p>
                            <Loader2 className="animate-spin text-amber-500" size={36} />
                        </motion.div>
                    </motion.div>
                )}
            </AnimatePresence>

            <header className={`bg-white border-b border-slate-200 px-6 py-4 flex flex-wrap items-center justify-between shadow-sm sticky ${isFullscreen ? 'top-0 z-[100]' : 'top-16 z-50'} gap-4 transition-all duration-300`}>
                <div className="flex items-center gap-6">
                    <h1 className={`font-black text-slate-800 flex items-center gap-2 ${isFullscreen ? 'text-xl' : 'text-xl md:ml-12'} transition-all`}>
                        <Zap className="text-amber-500" />
                        AI Breaks & Lunches
                    </h1>
                    <select
                        value={selectedStoreId}
                        onChange={(e) => {
                            setSelectedStoreId(e.target.value)
                            try { localStorage.setItem('planner_store', e.target.value) } catch {}
                        }}
                        className="bg-slate-100 border border-slate-200 rounded-lg px-4 py-2 text-sm font-bold text-slate-800 focus:ring-2 focus:ring-amber-500 cursor-pointer min-w-[180px]"
                    >
                        {stores.map((s: any) => (
                            <option key={s.id} value={s.id}>{formatStoreName(s.name)}</option>
                        ))}
                    </select>

                    <div className="flex items-center bg-slate-100 border border-slate-200 rounded-lg p-0.5 shadow-inner">
                        <button
                            onClick={() => {
                                const nd = new Date(currentDate)
                                nd.setDate(nd.getDate() - 1)
                                setCurrentDate(nd)
                            }}
                            className="p-1.5 text-slate-500 hover:text-slate-800 hover:bg-slate-200 rounded-md transition-colors"
                        >
                            <ChevronLeft size={18} />
                        </button>

                        <div className="relative">
                            <div 
                                className={`flex items-center justify-center px-4 min-w-[140px] group cursor-pointer hover:bg-slate-200/50 rounded-md transition-colors py-1.5 ${calendarOpen ? 'bg-slate-200/50' : ''}`}
                                onClick={() => {
                                    setCalendarViewDate(currentDate)
                                    setCalendarOpen(!calendarOpen)
                                }}
                            >
                                <Calendar size={14} className={`mr-2 transition-colors ${calendarOpen ? 'text-amber-600' : 'text-slate-400 group-hover:text-amber-500'}`} />
                                <span className={`text-sm font-black uppercase tracking-tight ${calendarOpen ? 'text-amber-700' : 'text-slate-800'}`}>
                                    {format(currentDate, "EEE, d MMM", { locale: es }).replace('.', '')}
                                </span>
                            </div>

                            {/* CUSTOM PREMIUM CALENDAR DROPDOWN */}
                            <AnimatePresence>
                                {calendarOpen && (
                                    <>
                                        <div className="fixed inset-0 z-40" onClick={() => setCalendarOpen(false)}></div>
                                        <motion.div 
                                            initial={{ opacity: 0, y: 10, scale: 0.95 }}
                                            animate={{ opacity: 1, y: 0, scale: 1 }}
                                            exit={{ opacity: 0, y: 10, scale: 0.95 }}
                                            transition={{ duration: 0.15 }}
                                            className="absolute top-full mt-2 left-1/2 -translate-x-1/2 w-[280px] bg-white border border-slate-200 rounded-2xl shadow-xl z-50 p-4 font-sans select-none"
                                        >
                                            <div className="flex items-center justify-between mb-4">
                                                <button onClick={() => setCalendarViewDate(subMonths(calendarViewDate, 1))} className="p-1.5 hover:bg-slate-100 rounded-lg text-slate-500 transition-colors">
                                                    <ChevronLeft size={16} />
                                                </button>
                                                <span className="text-sm font-black text-slate-800 capitalize">
                                                    {format(calendarViewDate, 'MMMM yyyy', { locale: es })}
                                                </span>
                                                <button onClick={() => setCalendarViewDate(addMonths(calendarViewDate, 1))} className="p-1.5 hover:bg-slate-100 rounded-lg text-slate-500 transition-colors">
                                                    <ChevronRight size={16} />
                                                </button>
                                            </div>
                                            
                                            <div className="grid grid-cols-7 gap-1 mb-2">
                                                {['L','M','X','J','V','S','D'].map(day => (
                                                    <div key={day} className="text-center text-[10px] font-black text-slate-400">{day}</div>
                                                ))}
                                            </div>

                                            <div className="grid grid-cols-7 gap-1">
                                                {(() => {
                                                    const monthStart = startOfMonth(calendarViewDate)
                                                    const monthEnd = endOfMonth(monthStart)
                                                    const startDate = startOfWeek(monthStart, { weekStartsOn: 1 })
                                                    const endDate = endOfWeek(monthEnd, { weekStartsOn: 1 })
                                                    
                                                    const days = []
                                                    let day = startDate
                                                    
                                                    while (day <= endDate) {
                                                        const isSelected = isSameDay(day, currentDate)
                                                        const isCurrentMonth = isSameMonth(day, monthStart)
                                                        const isToday = isSameDay(day, new Date())
                                                        const cloneDay = day

                                                        days.push(
                                                            <button
                                                                key={day.toString()}
                                                                onClick={() => {
                                                                    const nd = new Date(cloneDay)
                                                                    nd.setHours(12,0,0,0)
                                                                    setCurrentDate(nd)
                                                                    setCalendarOpen(false)
                                                                }}
                                                                className={`h-8 w-8 rounded-full flex items-center justify-center text-xs font-bold transition-all mx-auto
                                                                    ${!isCurrentMonth ? 'text-slate-300 pointer-events-none opacity-40' : ''}
                                                                    ${isSelected ? 'bg-amber-500 text-white shadow-md shadow-amber-500/30' : ''}
                                                                    ${!isSelected && isToday ? 'text-amber-600 bg-amber-50' : ''}
                                                                    ${!isSelected && !isToday && isCurrentMonth ? 'text-slate-700 hover:bg-slate-100' : ''}
                                                                `}
                                                            >
                                                                {format(day, 'd')}
                                                            </button>
                                                        )
                                                        day = addDays(day, 1)
                                                    }
                                                    return days
                                                })()}
                                            </div>
                                            
                                            <div className="pt-3 mt-3 border-t border-slate-100 flex justify-center">
                                                <button 
                                                    onClick={() => {
                                                        setCurrentDate(new Date(getCurrentCaliforniaBusinessDateStr() + 'T12:00:00'))
                                                        setCalendarOpen(false)
                                                    }}
                                                    className="text-xs font-bold text-amber-600 hover:text-amber-700 hover:bg-amber-50 px-3 py-1.5 rounded-full transition-colors"
                                                >
                                                    Ir a Hoy
                                                </button>
                                            </div>
                                        </motion.div>
                                    </>
                                )}
                            </AnimatePresence>
                        </div>

                        <button
                            onClick={() => {
                                const nd = new Date(currentDate)
                                nd.setDate(nd.getDate() + 1)
                                setCurrentDate(nd)
                            }}
                            className="p-1.5 text-slate-500 hover:text-slate-800 hover:bg-slate-200 rounded-md transition-colors"
                        >
                            <ChevronRight size={18} />
                        </button>
                    </div>
                </div>

                <div className="flex items-center gap-2 md:gap-3">
                    {!isFullscreen && hiddenAbsentEmployees.length > 0 && (
                        <button
                            type="button"
                            onClick={() => setShowHiddenShiftsModal(true)}
                            title={t('descansos.hidden_shifts_tip')}
                            className="flex items-center gap-1.5 bg-slate-100 hover:bg-slate-200 text-slate-600 px-3 py-2 rounded-lg font-bold text-sm transition-colors border border-slate-200"
                        >
                            <EyeOff size={16} />
                            <span>{t('descansos.hidden_shifts')} ({hiddenAbsentEmployees.length})</span>
                        </button>
                    )}

                    <button
                        onClick={toggleFullscreen}
                        className="flex items-center gap-2 bg-slate-100 hover:bg-slate-200 text-slate-600 px-3 py-2 rounded-lg font-bold text-sm transition-colors border border-slate-200"
                        title="Modo Tableta (Pantalla Completa)"
                    >
                        {isFullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
                        <span className="hidden lg:inline">{isFullscreen ? 'Salir' : 'Tableta'}</span>
                    </button>

                    {/* 🔆 Indicador de pantalla siempre encendida (Screen Wake Lock) — solo en Modo Tableta */}
                    {isFullscreen && (
                        <button
                            type="button"
                            onClick={() => { wakeLock.requestNow() }}
                            title={wakeLock.isActive ? t('descansos.wake_on_tip') : t('descansos.wake_off_tip')}
                            className={`flex items-center gap-1.5 px-3 py-2 rounded-lg font-bold text-xs border transition-colors ${wakeLock.isActive
                                ? 'bg-emerald-50 text-emerald-700 border-emerald-200 cursor-default'
                                : 'bg-amber-50 text-amber-700 border-amber-300 hover:bg-amber-100 animate-pulse'}`}
                        >
                            {wakeLock.isActive ? <Sun size={14} /> : <MoonStar size={14} />}
                            <span className="hidden md:inline">{wakeLock.isActive ? t('descansos.wake_on') : t('descansos.wake_off')}</span>
                        </button>
                    )}

                    {showRealPunches && (
                        <button
                            onClick={() => pullToastPunches(true)}
                            disabled={isRefreshingToast}
                            className="bg-cyan-50 hover:bg-cyan-100 text-cyan-700 border border-cyan-200 px-4 py-2.5 rounded-xl text-base font-black shadow-sm transition-all flex items-center justify-center disabled:opacity-50 min-w-[52px]"
                            title="Recargar datos de Toast manualmente"
                        >
                            <RefreshCw size={20} className={isRefreshingToast ? 'animate-spin' : ''} />
                        </button>
                    )}

                    <button
                        onClick={() => setShowRealPunches(!showRealPunches)}
                        className={`px-6 py-2.5 rounded-xl text-base tracking-wider font-black shadow-md transition-all flex items-center gap-2 border ${showRealPunches ? 'bg-cyan-600 text-white border-cyan-700 hover:bg-cyan-700 ring-2 ring-cyan-600/30 ring-offset-1' : 'bg-slate-100 text-slate-600 hover:bg-slate-200 border-slate-200'}`}
                        title="Comparar vs el histórico real de Toast"
                    >
                        <History size={20} /> AUDITAR
                    </button>
                </div>
            </header>

            <main className={`p-4 md:p-6 mx-auto transition-all ${isFullscreen ? 'w-full max-w-full' : 'max-w-screen-2xl'}`}>
                {!isFullscreen && (
                    <div className="mb-6">
                        <h2 className="text-2xl font-black text-slate-900">
                            {showRealPunches ? "Plan vs Realidad (Toast Punches)" : "Smart Timeline"}
                        </h2>
                        <p className="text-slate-500 text-sm mt-1">
                            {showRealPunches
                                ? "Compara las horas donde la IA programó descansos (línea gruesa) versus a qué hora realmente oprimieron <Break> en el sistema (Líneas Cyan abajo)."
                                : "Asignación automática basada en volumen de ventas respetando las leyes laborales de CA. (Fondo Brillante = Pico, Gris = Valle)."
                            }
                        </p>
                    </div>
                )}

                <div className="bg-white border border-slate-200 rounded-xl shadow-xl relative">

                    {/* Operating Hours Background Chart (HEATMAP) */}
                    {(
                        <div className="absolute top-10 bottom-0 left-64 right-0 z-[5] pointer-events-none overflow-hidden rounded-br-xl">
                            {Array.from({ length: TOTAL_HOURS }).map((_, i) => {
                                const h = START_HOUR + i;
                                const safeOperatingHours = Array.isArray(operatingHours) ? operatingHours : [];
                                const hData = safeOperatingHours.find(o => o.hour === h || o.hour === (h >= 24 ? h - 24 : -1));
                                let sales = hData?.projected_sales || 0;

                                // ── NORMALIZACIÓN PER-TURNO ──
                                // Cada hora se normaliza contra el MAX de su PROPIA ventana (AM o PM),
                                // NO contra el max global del día. Así el rush AM (ej: 12pm=$600)
                                // se ve tan intenso como el rush PM (ej: 7pm=$900) visualmente.
                                // AM window: 6-16, PM window: 17-28
                                const isAmHour = h >= 6 && h < 17;
                                let maxSales = 0;

                                if (safeOperatingHours.length > 0) {
                                    const windowStart = isAmHour ? 6 : 17;
                                    const windowEnd = isAmHour ? 17 : 29;
                                    for (const o of safeOperatingHours) {
                                        const oH = Number(o.hour);
                                        if (oH >= windowStart && oH < windowEnd && (o.projected_sales || 0) > maxSales) {
                                            maxSales = o.projected_sales || 0;
                                        }
                                    }
                                    // Fallback: si la ventana no tiene datos, usar max global
                                    if (maxSales < 10) {
                                        maxSales = Math.max(...safeOperatingHours.map(o => o.projected_sales || 0));
                                    }
                                }

                                // Fallback dinámico si no hay histórico: curva típica de afluencia (Rush de Mediodía y Tarde)
                                if (maxSales < 10) {
                                    const baseMockCurve: Record<number, number> = {
                                        6: 10, 7: 30, 8: 80, 9: 150,
                                        10: 300, 11: 600, 12: 950, 13: 850, 14: 400, 15: 250, 16: 300,
                                        17: 500, 18: 800, 19: 900, 20: 750, 21: 500, 22: 300, 23: 150,
                                        24: 50, 25: 20, 26: 10, 27: 5
                                    };
                                    sales = baseMockCurve[h] || 0;
                                    maxSales = 950;
                                }
                                const intensity = maxSales > 0 ? sales / maxSales : 0;
                                let bgColor = '';
                                let peakLabel = '';
                                let labelColor = '';

                                // Colores alineados con el engine:
                                // Engine: MEAL block >= 0.80, REST block >= 0.65
                                // Visual: solo las horas que el engine BLOQUEA se ven calientes
                                if (intensity >= 0.95) {
                                    bgColor = `rgba(185, 28, 28, 0.40)`;
                                    peakLabel = 'MAX';
                                    labelColor = 'text-red-800';
                                } else if (intensity >= 0.85) {
                                    bgColor = `rgba(220, 38, 38, 0.30)`;
                                } else if (intensity >= 0.80) {
                                    bgColor = `rgba(239, 68, 68, 0.22)`;
                                } else if (intensity >= 0.70) {
                                    bgColor = `rgba(249, 115, 22, 0.16)`;
                                } else if (intensity >= 0.60) {
                                    bgColor = `rgba(251, 146, 60, 0.10)`;
                                } else if (intensity >= 0.45) {
                                    bgColor = `rgba(253, 230, 138, 0.07)`;
                                } else if (intensity > 0.25) {
                                    bgColor = `rgba(254, 243, 199, 0.05)`;
                                }

                                return (
                                    <div
                                        key={i}
                                        className="absolute top-0 bottom-0 border-l border-slate-200/60 transition-colors duration-700"
                                        style={{
                                            left: `${(i / TOTAL_HOURS) * 100}%`,
                                            width: `${(1 / TOTAL_HOURS) * 100}%`,
                                            backgroundColor: bgColor
                                        }}
                                    >
                                        {peakLabel && (
                                            <div className={`absolute top-0 w-full text-center font-extrabold text-[10px] uppercase tracking-widest pt-2.5 drop-shadow-sm/50 ${labelColor}`}>
                                                {peakLabel}
                                            </div>
                                        )}
                                    </div>
                                )
                            })}
                        </div>
                    )}

                    {/* Timeline Headers */}
                    <div className={`flex border-b border-slate-200 bg-slate-50 relative sticky ${isFullscreen ? 'top-[210px] md:top-[80px]' : 'top-[270px] md:top-[144px]'} z-40 shadow-sm rounded-t-xl transition-all duration-300`}>
                        <div className="w-64 shrink-0 border-r border-slate-200 p-3 text-sm font-black text-slate-500 uppercase tracking-wider flex items-center bg-slate-50 rounded-tl-xl">
                            Employee
                        </div>
                        <div id="timeline-header" className="flex-1 relative h-10 bg-slate-50 rounded-tr-xl">
                            {Array.from({ length: TOTAL_HOURS }).map((_, i) => (
                                <div
                                    key={i}
                                    className="absolute top-0 bottom-0 border-l border-slate-200 flex items-center px-1"
                                    style={{ left: `${(i / TOTAL_HOURS) * 100}%` }}
                                >
                                    <span className="text-[13px] text-slate-500 font-bold whitespace-nowrap drop-shadow-sm">
                                        {formatHour(START_HOUR + i)}
                                    </span>
                                </div>
                            ))}
                        </div>
                    </div>

                    {/* Employees Rows */}
                    <div className="divide-y divide-slate-100 relative">
                        {activeEmployees.length === 0 ? (
                            <div className="p-8 text-center text-slate-500">No scheduled shifts or Toast records for this day.</div>
                        ) : activeEmployees.map((emp) => {
                            // Link con los turnos inteligentes activos (excluye turnos ocultos/ausentes)
                            const shift = smartShifts.find(s => String(s.employee_id) === String(emp.id) && !(s as any)._isAbsent)
                            const isOff = !shift

                            const empPunch = punches.find(p => p.employee_toast_guid === emp.toast_guid)

                            return (
                                <div key={emp.id} className="flex hover:bg-slate-50 transition-colors group relative z-10 focus-within:z-50 hover:z-50">
                                    <div
                                        data-touch-tap="true"
                                        onClick={() => setAbsentModalEmp(emp)}
                                        title="Click para editar turno o descansos"
                                        className="w-64 shrink-0 border-r border-slate-100 p-3 flex flex-col justify-center bg-white backdrop-blur cursor-pointer active:bg-indigo-50/70 transition-colors select-none touch-manipulation"
                                    >
                                        <div
                                            className="text-lg leading-tight font-black truncate transition-colors text-slate-800 group-hover:text-indigo-600"
                                        >
                                            {emp.first_name} {emp.last_name}
                                        </div>
                                        {(() => {
                                            // Resolver el título real del puesto asignado al turno de hoy (apoyo temporal o Toast)
                                            const jobTitle = resolveShiftRoleTitle(shift || {}, emp, allJobs) || (shift as any)?.job_title || '';
                                            const activeTempRole = shift ? extractTempFloorRole(shift.notes) : null;
                                            return jobTitle ? (
                                                <div className="text-xs font-bold text-blue-500 truncate mt-0.5 uppercase tracking-wide flex items-center flex-wrap gap-1">
                                                    <span className="truncate">{jobTitle}</span>
                                                    {activeTempRole && (
                                                        <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-black normal-case tracking-normal">
                                                            {t('descansos.temp_role_badge')}
                                                        </span>
                                                    )}
                                                </div>
                                            ) : null;
                                        })()}
                                        {isOff ? (
                                            <div className="text-sm text-slate-400 font-bold mt-0.5">OFF</div>
                                        ) : (
                                            <div className="text-sm text-slate-600 font-bold mt-1">
                                                {new Date(shift.start_time).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit' })} - {new Date(shift.end_time).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit' })}
                                            </div>
                                        )}
                                        {showRealPunches && empPunch && (
                                            <div className="text-xs text-cyan-600 mt-1 uppercase font-bold">
                                                Toast: {new Date(empPunch.clock_in).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit' })}
                                            </div>
                                        )}
                                    </div>

                                    <div className={`flex-1 relative py-2 ${showRealPunches ? 'min-h-[80px]' : 'min-h-[60px]'}`}>

                                        {!isOff && (
                                            <motion.div
                                                initial={{ opacity: 0, scaleX: 0 }}
                                                animate={{ opacity: 1, scaleX: 1 }}
                                                style={{
                                                    left: `${getTimelinePosition(shift.start_time)}%`,
                                                    width: `${getTimelineWidth(shift.start_time, shift.end_time)}%`,
                                                    transformOrigin: 'left'
                                                }}
                                                className={`absolute ${showRealPunches ? 'top-3' : 'top-1/2 -translate-y-1/2'} h-9 bg-indigo-100 border border-indigo-200 rounded-md flex items-center overflow-visible z-[70] shadow-sm`}
                                            >
                                                {/* Scheduled Breaks */}
                                                {shift.breaks_schedule?.map((b: any, idx: number) => {
                                                    const subLeft = getTimelinePosition(b.start_time)
                                                    const posLeft = getTimelinePosition(shift.start_time)
                                                    const wPct = getTimelineWidth(shift.start_time, shift.end_time)
                                                    let relativeLeft = ((subLeft - posLeft) / wPct) * 100
                                                    if (relativeLeft < 0) relativeLeft = 0;
                                                    const bWidth = getTimelineWidth(b.start_time, b.end_time)
                                                    let relativeWidth = (bWidth / wPct) * 100

                                                    const isMeal = b.type === 'meal_30'

                                                    return (
                                                        <DraggableBreakBlock
                                                            key={`plan-${idx}-${b.start_time}`}
                                                            b={b}
                                                            idx={idx}
                                                            shift={shift}
                                                            isMeal={isMeal}
                                                            relativeLeft={relativeLeft}
                                                            relativeWidth={relativeWidth}
                                                            handleBreakDragEnd={handleBreakDragEnd}
                                                            handleResetBreakToAI={handleResetBreakToAI}
                                                            allShifts={smartShifts}
                                                            isTabletMode={isFullscreen}
                                                        />
                                                    )
                                                })}
                                            </motion.div>
                                        )}

                                        {showRealPunches && empPunch && (
                                            <motion.div
                                                initial={{ opacity: 0 }}
                                                animate={{ opacity: 1 }}
                                                style={{
                                                    left: `${getTimelinePosition(empPunch.clock_in)}%`,
                                                    width: `${getTimelineWidth(empPunch.clock_in, empPunch.clock_out)}%`,
                                                }}
                                                className="absolute bottom-3 h-4 bg-cyan-900/50 border-b-2 border-cyan-500/50 rounded-sm flex items-center overflow-visible z-10 hover:z-[80] focus-within:z-[80]"
                                            >
                                                {empPunch.breaks && Array.isArray(empPunch.breaks) && empPunch.breaks.map((rb: any, idx: number) => {
                                                    if (!rb.inDate) return null;
                                                    const rLeft = getTimelinePosition(rb.inDate)
                                                    const pLeft = getTimelinePosition(empPunch.clock_in)
                                                    const pWidth = getTimelineWidth(empPunch.clock_in, empPunch.clock_out)

                                                    const relativeLeft = ((rLeft - pLeft) / pWidth) * 100
                                                    const currentOutDate = rb.outDate || new Date().toISOString()
                                                    const rWidth = getTimelineWidth(rb.inDate, currentOutDate)
                                                    const relativeWidth = (rWidth / pWidth) * 100

                                                    const durationMins = (new Date(currentOutDate).getTime() - new Date(rb.inDate).getTime()) / 60000;
                                                    const isRealMeal = durationMins > 20;

                                                    return (
                                                        <div
                                                            key={`real-${idx}`}
                                                            tabIndex={0}
                                                            className={`absolute top-0 bottom-0 rounded border border-cyan-400 group/rbreak cursor-help focus:outline-none ${isRealMeal ? 'bg-cyan-500' : 'bg-teal-400'}`}
                                                            style={{
                                                                left: `${relativeLeft}%`,
                                                                width: `${relativeWidth}%`,
                                                            }}
                                                        >
                                                            <div className="opacity-0 group-hover/rbreak:opacity-100 group-focus/rbreak:opacity-100 group-active/rbreak:opacity-100 absolute -top-12 left-1/2 -translate-x-1/2 bg-slate-800 text-cyan-300 text-[14px] font-bold px-3 py-1.5 rounded whitespace-nowrap shadow-lg pointer-events-none z-50 transition-opacity">
                                                                {isRealMeal ? 'Lunch Real' : 'Break Real'}: {durationMins.toFixed(0)} min<br />
                                                                {new Date(rb.inDate).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}
                                                            </div>
                                                        </div>
                                                    )
                                                })}
                                            </motion.div>
                                        )}
                                    </div>
                                </div>
                            )
                        })}
                    </div>

                    {/* LINEA MORADA HORA ACTUAL */}
                    {isTodayLineVisible && (
                        <div className="absolute top-0 bottom-0 left-64 right-0 pointer-events-none z-[60] rounded-r-xl overflow-hidden">
                            <div
                                className="absolute top-0 bottom-0 w-[10px] -translate-x-[5px] pointer-events-auto cursor-help group/timeline z-50 flex flex-col items-center"
                                style={{ left: `${currentTimeLeft}%` }}
                            >
                                {/* Línea visible central */}
                                <div className="absolute top-0 left-1/2 -translate-x-1/2 w-[3px] h-full bg-fuchsia-600 shadow-[0_0_12px_rgba(192,38,211,0.8)] group-hover/timeline:w-[5px] transition-all duration-200"></div>

                                {/* Contenedor pegajoso para que el Tooltip baje junto con el scroll del usuario */}
                                <div className="sticky top-[220px] md:top-[160px] self-center flex flex-col items-center mt-20 pointer-events-none">
                                    {/* Punto focal brillante */}
                                    <div className="w-3 h-3 rounded-full bg-fuchsia-400 border-[2px] border-white shadow-[0_0_10px_rgba(192,38,211,1)] opacity-0 group-hover/timeline:opacity-100 transition-opacity mb-2"></div>

                                    {/* Tooltip Globo */}
                                    <div className="opacity-0 group-hover/timeline:opacity-100 bg-slate-900 border border-fuchsia-500/50 text-white text-[13px] font-bold px-4 py-2 rounded-lg shadow-2xl transition-all duration-300 whitespace-nowrap z-[60] translate-y-2 group-hover/timeline:translate-y-0 text-center">
                                        <div className="text-slate-400 text-[10px] uppercase tracking-widest mb-0.5">Real Time</div>
                                        <div className="text-fuchsia-400 text-lg tabular-nums tracking-tight">
                                            {currentTime.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    )}
                </div>

                <div className="mt-6 flex items-center justify-between">
                    <div className="bg-white border border-slate-200 p-4 rounded-xl flex items-center gap-6 shadow-sm">
                        <div className="flex items-center gap-2">
                            <div className="w-4 h-4 bg-amber-500 rounded"></div>
                            <span className="text-xs font-bold text-slate-700">Meal (30 min)</span>
                        </div>
                        <div className="flex items-center gap-2">
                            <div className="w-4 h-4 bg-emerald-500 rounded"></div>
                            <span className="text-xs font-bold text-slate-700">Rest (10 min)</span>
                        </div>
                        {showRealPunches && (
                            <div className="flex items-center gap-2 ml-4 pl-4 border-l border-slate-300">
                                <div className="w-4 h-4 bg-cyan-500 rounded"></div>
                                <span className="text-xs font-bold text-cyan-700">Break Real Toast</span>
                            </div>
                        )}
                    </div>
                </div>
                <AnimatePresence>
                    {aiStatus && (
                        <motion.div
                            initial={{ opacity: 0, y: 50, scale: 0.9 }}
                            animate={{ opacity: 1, y: 0, scale: 1 }}
                            exit={{ opacity: 0, scale: 0.8 }}
                            style={{
                                position: 'fixed',
                                bottom: '24px',
                                left: '50%',
                                transform: 'translateX(-50%)',
                                zIndex: 9999,
                                background: aiStatus.type === 'success' ? '#059669' : '#4f46e5',
                                color: 'white',
                                padding: '12px 24px',
                                borderRadius: '999px',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '12px',
                                boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04)',
                                border: '2px solid rgba(255,255,255,0.2)',
                                fontWeight: '600',
                                fontSize: '14px',
                                cursor: 'pointer'
                            }}
                            onClick={() => setAiStatus(null)}
                            title="Click para cerrar"
                        >
                            <div style={{ background: 'rgba(255,255,255,0.2)', padding: '6px', borderRadius: '50%' }}>
                                <Zap size={18} fill="white" />
                            </div>
                            {aiStatus.message}
                            <div className="ml-2 opacity-50 px-2 py-0.5 rounded-full border border-white/30 text-[10px]">CLOSE</div>
                        </motion.div>
                    )}
                </AnimatePresence>
            </main>

            {/* Absent Modal Wrapper */}
            {absentModalEmp && (
                <div className="fixed inset-0 z-[99999] bg-slate-900/80 flex items-center justify-center p-4 backdrop-blur-md">
                    <div className="bg-white rounded-3xl shadow-2xl p-8 w-full max-w-xl border border-slate-300 max-h-[90vh] overflow-y-auto">
                        <h3 className="text-3xl font-black text-slate-900 mb-1 flex items-center gap-3">
                            <Calendar size={32} className="text-indigo-600" />
                            {t('descansos.modal_title')}
                        </h3>
                        <p className="text-slate-900 text-2xl font-black mb-6 pb-4 border-b border-slate-200">
                            {absentModalEmp.first_name} {absentModalEmp.last_name}
                        </p>

                        {(() => {
                            const shift = smartShifts.find(s => String(s.employee_id) === String(absentModalEmp.id) && !(s as any)._isAbsent);
                            const isEmpAbsent = absentEmpIds.has(String(absentModalEmp.id));
                            if (!shift && !isEmpAbsent) return <div className="text-slate-500 font-bold mb-6">{t('descansos.no_shift_today')}</div>;
                            if (!shift) return null;

                            const shiftStartStr = new Date(shift.start_time).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit' });
                            const shiftEndStr = new Date(shift.end_time).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit' });
                            const shiftDurHrs = getWallClockDurationHours(new Date(shift.start_time).getTime(), new Date(shift.end_time).getTime()).toFixed(1);
                            const baseRole = resolveShiftBaseRoleTitle({ ...shift, job_title: undefined }, absentModalEmp, allJobs) || 'Toast';
                            const currentTempRole = extractTempFloorRole(shift.notes);

                            const tempRoleOptions: { role: TempFloorRole | null; label: string }[] = [
                                { role: null, label: `${t('descansos.temp_role_original')} (${baseRole})` },
                                { role: 'Cook', label: `🔥 ${t('descansos.temp_role_cook')}` },
                                { role: 'Cashier', label: `🧾 ${t('descansos.temp_role_cashier')}` },
                                { role: 'Shift Leader', label: `🛡️ ${t('descansos.temp_role_leader')}` },
                            ];

                            return (
                                <div className="mb-6">
                                    <div className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-2">{t('descansos.assigned_shift')}</div>
                                    <div className="text-lg font-black text-slate-800 bg-slate-100 px-4 py-2.5 rounded-xl flex items-center justify-between mb-5 border border-slate-200">
                                        <span>{shiftStartStr} - {shiftEndStr}</span>
                                        <span className="text-xs bg-indigo-100 text-indigo-700 px-3 py-1 rounded-full font-bold">
                                            {shiftDurHrs} hrs
                                        </span>
                                    </div>

                                    {/* Escenario 1: Apoyo Temporal en Piso Hoy */}
                                    <div className="mb-5 p-3.5 rounded-2xl bg-amber-50/70 border border-amber-200">
                                        <div className="text-xs font-black text-amber-900 uppercase tracking-wider mb-1">
                                            {t('descansos.temp_role_label')}
                                        </div>
                                        <p className="text-xs text-amber-800/90 font-medium mb-3 leading-snug">
                                            {t('descansos.temp_role_hint')}
                                        </p>
                                        <div className="grid grid-cols-2 gap-2">
                                            {tempRoleOptions.map(opt => {
                                                const active = currentTempRole === opt.role;
                                                const activeCls = opt.role === null
                                                    ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm'
                                                    : 'bg-amber-500 text-white border-amber-500 shadow-sm';
                                                return (
                                                    <button
                                                        key={opt.role || 'original'}
                                                        type="button"
                                                        onClick={() => void handleSetTempFloorRole(absentModalEmp, opt.role)}
                                                        className={`px-3 py-2.5 rounded-xl text-xs font-black border transition-all text-left truncate ${active ? activeCls : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'}`}
                                                    >
                                                        {opt.label}
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    </div>

                                    {/* Botones para Agregar Descanso Manual */}
                                    <div className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-2">{t('descansos.add_manual_break_label')}</div>
                                    <div className="grid grid-cols-2 gap-3 mb-6">
                                        <button
                                            onClick={() => handleAddManualBreak(absentModalEmp, 'meal_30')}
                                            className="px-4 py-3.5 bg-amber-500 hover:bg-amber-600 text-white font-black text-sm rounded-xl shadow-md flex items-center justify-center gap-2 transition-transform hover:scale-[1.02] active:scale-[0.98]"
                                        >
                                            {t('descansos.add_lunch_btn')}
                                        </button>
                                        <button
                                            onClick={() => handleAddManualBreak(absentModalEmp, 'rest_10')}
                                            className="px-4 py-3.5 bg-emerald-500 hover:bg-emerald-600 text-white font-black text-sm rounded-xl shadow-md flex items-center justify-center gap-2 transition-transform hover:scale-[1.02] active:scale-[0.98]"
                                        >
                                            {t('descansos.add_break_btn')}
                                        </button>
                                    </div>

                                    {/* Lista de descansos actuales */}
                                    {shift.breaks_schedule && shift.breaks_schedule.length > 0 && (
                                        <div className="mb-4">
                                            <div className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-2">{t('descansos.scheduled_breaks_label')}</div>
                                            <div className="space-y-2">
                                                {shift.breaks_schedule.map((b: any, bIdx: number) => (
                                                    <div key={bIdx} className="flex items-center justify-between bg-slate-50 p-3 rounded-xl border border-slate-200">
                                                        <div className="flex items-center gap-2 font-bold text-slate-800 text-sm">
                                                            <span>{b.type === 'meal_30' ? '🍽️ Lunch 30m' : '☕ Break 10m'}</span>
                                                            <span className="text-slate-500">
                                                                ({new Date(b.start_time).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' })} - {new Date(b.end_time).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' })})
                                                            </span>
                                                            {b.is_manual && <span className="text-xs text-blue-600 font-normal">📌 manual</span>}
                                                        </div>
                                                        <button
                                                            onClick={() => handleRemoveBreak(shift, bIdx)}
                                                            className="text-xs bg-red-100 hover:bg-red-200 text-red-700 px-3 py-1.5 rounded-lg font-bold transition-colors"
                                                        >
                                                            {t('descansos.delete_btn')}
                                                        </button>
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    )}
                                </div>
                            );
                        })()}

                        {(() => {
                            const empIdStr = String(absentModalEmp.id);
                            const isCurrentlyAbsent = absentEmpIds.has(empIdStr);
                            const targetModalShift =
                                smartShifts.find(s => String(s.employee_id) === empIdStr) ||
                                todayShifts.find(s => String(s.employee_id) === empIdStr) ||
                                (lastDataRef.current?.shifts || []).find((s: Shift) => String(s.employee_id) === empIdStr);
                            const targetRoleTitle = targetModalShift
                                ? resolveShiftRoleTitle(targetModalShift, absentModalEmp, allJobs)
                                : undefined;
                            const shiftWindow = targetModalShift
                                ? {
                                      startMs: new Date(targetModalShift.start_time).getTime(),
                                      endMs: new Date(targetModalShift.end_time).getTime(),
                                      affectedRoleKeys: targetRoleTitle ? [targetRoleTitle] : undefined
                                  }
                                : undefined;

                            const handleAbsenceChoice = (withRebalance: boolean) => {
                                const newSet = new Set(absentEmpIds);
                                if (isCurrentlyAbsent) {
                                    newSet.delete(empIdStr);
                                } else {
                                    newSet.add(empIdStr);
                                }
                                absentEmpIdsRef.current = newSet;
                                lastLocalMutationAtRef.current = Date.now();
                                setAbsentEmpIds(newSet);
                                setAbsentModalEmp(null);
                                if (withRebalance && shiftWindow) {
                                    void triggerAiRecalculation(newSet, null, true, true, false, undefined, false, false, shiftWindow);
                                } else {
                                    void triggerAiRecalculation(newSet, null, true, false, false, undefined, false, true);
                                }
                            };

                            return (
                                <div className="flex flex-col gap-2.5 pt-4 border-t border-slate-200">
                                    <div className="text-xs font-bold text-slate-500 uppercase tracking-wider">
                                        {t('descansos.absence_section_label')}
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => handleAbsenceChoice(false)}
                                        className={`px-5 py-3.5 rounded-xl text-base font-black shadow-md flex items-center justify-center gap-2 transition-transform hover:scale-[1.01] active:scale-[0.99] ${isCurrentlyAbsent
                                            ? 'bg-indigo-600 text-white hover:bg-indigo-700'
                                            : 'bg-red-600 text-white hover:bg-red-700'
                                        }`}
                                    >
                                        {isCurrentlyAbsent ? t('descansos.restore_shift_only') : t('descansos.mark_absent_only_hide')}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => handleAbsenceChoice(true)}
                                        className="px-5 py-3 rounded-xl text-sm font-bold border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 flex items-center justify-center gap-2 transition-colors"
                                    >
                                        {isCurrentlyAbsent ? t('descansos.restore_shift_rebalance') : t('descansos.mark_absent_rebalance')}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setAbsentModalEmp(null)}
                                        className="px-6 py-3 rounded-xl text-base font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 transition-colors mt-1"
                                    >
                                        {t('descansos.close_modal')}
                                    </button>
                                </div>
                            );
                        })()}
                    </div>
                </div>
            )}

            {/* Modal Discreto de Mánager para Restaurar Turnos Ocultos */}
            {showHiddenShiftsModal && !isFullscreen && (
                <div
                    onClick={() => setShowHiddenShiftsModal(false)}
                    className="fixed inset-0 z-[99999] bg-slate-900/80 flex items-center justify-center p-4 backdrop-blur-md"
                >
                    <div
                        onClick={(e) => e.stopPropagation()}
                        className="bg-white rounded-3xl shadow-2xl p-7 w-full max-w-lg border border-slate-300 max-h-[85vh] overflow-y-auto"
                    >
                        <h3 className="text-2xl font-black text-slate-900 mb-1 flex items-center gap-2.5">
                            <EyeOff size={26} className="text-slate-600" />
                            {t('descansos.hidden_modal_title')}
                        </h3>
                        <p className="text-slate-500 text-sm font-medium mb-5 pb-4 border-b border-slate-200">
                            {t('descansos.hidden_modal_subtitle')}
                        </p>

                        <div className="space-y-3 mb-6">
                            {hiddenAbsentEmployees.map(emp => {
                                const hiddenShift =
                                    todayShifts.find(s => String(s.employee_id) === String(emp.id)) ||
                                    smartShifts.find(s => String(s.employee_id) === String(emp.id))
                                const jobTitle = resolveShiftRoleTitle(hiddenShift || {}, emp, allJobs)
                                const timeLabel = hiddenShift
                                    ? `${new Date(hiddenShift.start_time).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit' })} - ${new Date(hiddenShift.end_time).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit' })}`
                                    : ''

                                return (
                                    <div
                                        key={emp.id}
                                        className="flex items-center justify-between gap-3 bg-slate-50 border border-slate-200 rounded-2xl p-4"
                                    >
                                        <div className="min-w-0">
                                            <div className="text-base font-black text-slate-800 truncate">
                                                {emp.first_name} {emp.last_name}
                                            </div>
                                            <div className="text-xs font-bold text-slate-500 mt-0.5 flex items-center gap-2 flex-wrap">
                                                {jobTitle && <span className="text-blue-600 uppercase">{jobTitle}</span>}
                                                {timeLabel && <span>{timeLabel}</span>}
                                            </div>
                                        </div>
                                        <div className="shrink-0 flex items-center gap-2">
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    const newSet = new Set(absentEmpIds)
                                                    newSet.delete(String(emp.id))
                                                    absentEmpIdsRef.current = newSet
                                                    lastLocalMutationAtRef.current = Date.now()
                                                    setAbsentEmpIds(newSet)
                                                    if (newSet.size === 0) setShowHiddenShiftsModal(false)
                                                    void triggerAiRecalculation(newSet, null, true, false, false, undefined, false, true)
                                                }}
                                                className="px-3.5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black shadow-sm flex items-center gap-1.5 transition-colors"
                                            >
                                                <RotateCcw size={14} />
                                                <span>{t('descansos.restore_shift_only_short')}</span>
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    const newSet = new Set(absentEmpIds)
                                                    newSet.delete(String(emp.id))
                                                    absentEmpIdsRef.current = newSet
                                                    lastLocalMutationAtRef.current = Date.now()
                                                    setAbsentEmpIds(newSet)
                                                    if (newSet.size === 0) setShowHiddenShiftsModal(false)
                                                    const w = hiddenShift
                                                        ? {
                                                              startMs: new Date(hiddenShift.start_time).getTime(),
                                                              endMs: new Date(hiddenShift.end_time).getTime(),
                                                              affectedRoleKeys: jobTitle ? [jobTitle] : undefined
                                                          }
                                                        : undefined
                                                    if (w) {
                                                        void triggerAiRecalculation(newSet, null, true, true, false, undefined, false, false, w)
                                                    } else {
                                                        void triggerAiRecalculation(newSet, null, true, false, false, undefined, false, true)
                                                    }
                                                }}
                                                className="px-3.5 py-2.5 rounded-xl bg-white border border-slate-300 hover:bg-slate-50 text-slate-700 text-xs font-bold flex items-center gap-1.5 transition-colors"
                                            >
                                                <Zap size={14} />
                                                <span>{t('descansos.restore_shift_rebalance_short')}</span>
                                            </button>
                                        </div>
                                    </div>
                                )
                            })}
                        </div>

                        <button
                            type="button"
                            onClick={() => setShowHiddenShiftsModal(false)}
                            className="w-full px-6 py-3 rounded-xl text-sm font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 transition-colors"
                        >
                            {t('descansos.close_modal')}
                        </button>
                    </div>
                </div>
            )}

            {/* ═══ MODAL AUTOMÁTICO: DESPERTAR TABLETA TRAS 3 HORAS DE INACTIVIDAD ═══ */}
            {showWakeUpModal && (
                <div
                    onClick={handleWakeUpTablet}
                    className="fixed inset-0 z-[100000] bg-slate-950/90 backdrop-blur-md flex items-center justify-center p-6 animate-in fade-in duration-300 cursor-pointer select-none"
                >
                    <div
                        onClick={(e) => {
                            e.stopPropagation()
                            void handleWakeUpTablet()
                        }}
                        className="relative w-full max-w-xl rounded-3xl bg-gradient-to-b from-slate-900 via-slate-900 to-slate-950 border-2 border-amber-500/60 shadow-[0_0_80px_rgba(245,158,11,0.35)] p-8 text-center overflow-hidden"
                    >
                        <div className="mx-auto mb-5 w-20 h-20 rounded-full bg-amber-500/20 border-2 border-amber-400/60 flex items-center justify-center shadow-[0_0_35px_rgba(245,158,11,0.4)]">
                            <RefreshCw className={`w-10 h-10 text-amber-400 ${wakingUpTablet ? 'animate-spin' : ''}`} />
                        </div>

                        <h2 className="text-2xl sm:text-3xl font-black text-white tracking-tight uppercase mb-2">
                            {t('prep.wakeModalTitle')}
                        </h2>
                        <p className="text-sm sm:text-base text-slate-300 font-medium max-w-md mx-auto mb-6">
                            {t('prep.wakeModalSubtitle')}
                        </p>

                        <div className="bg-slate-950/80 border border-slate-800 rounded-2xl p-4 mb-6 text-left space-y-2.5">
                            <div className="flex items-center gap-3 text-xs sm:text-sm font-bold text-emerald-300">
                                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                                <span>{t('prep.wakeModalCheck1')}</span>
                            </div>
                            <div className="flex items-center gap-3 text-xs sm:text-sm font-bold text-amber-300">
                                <Clock className="w-4 h-4 text-amber-400 shrink-0" />
                                <span>{t('prep.wakeModalCheck2')}</span>
                            </div>
                            <div className="flex items-center gap-3 text-xs sm:text-sm font-bold text-cyan-300">
                                <Zap className="w-4 h-4 text-cyan-400 shrink-0" />
                                <span>{t('prep.wakeModalCheck3')}</span>
                            </div>
                        </div>

                        <button
                            type="button"
                            disabled={wakingUpTablet}
                            onClick={(e) => {
                                e.stopPropagation()
                                void handleWakeUpTablet()
                            }}
                            className="w-full py-4 px-6 rounded-2xl bg-gradient-to-r from-amber-500 via-orange-500 to-amber-500 hover:from-amber-400 hover:to-orange-400 text-slate-950 font-black text-lg sm:text-xl uppercase tracking-wider shadow-[0_10px_30px_rgba(245,158,11,0.45)] active:scale-[0.98] transition-all flex items-center justify-center gap-3"
                        >
                            <RefreshCw className={`w-6 h-6 ${wakingUpTablet ? 'animate-spin' : ''}`} />
                            <span>{wakingUpTablet ? t('prep.wakingUpTablet') : t('prep.wakeUpTablet')}</span>
                        </button>

                        <p className="mt-4 text-[11px] font-bold uppercase tracking-widest text-amber-400/80 animate-pulse">
                            {t('prep.wakeModalTapHint')}
                        </p>
                    </div>
                </div>
            )}
        </div>
    )
}


function DraggableBreakBlock({ b, idx, shift, isMeal, relativeLeft, relativeWidth, handleBreakDragEnd, handleResetBreakToAI, allShifts, isTabletMode }: any) {
    const offsetRef = useRef(0);
    const [, forceRender] = useState(0);
    const [isDragging, setIsDragging] = useState(false);
    const isManual = !!b.is_manual;

    const origStart = new Date(b.start_time).getTime();
    const durMs = new Date(b.end_time).getTime() - origStart;
    const displayStartMs = origStart + (offsetRef.current * 60000);
    const displayEndMs = displayStartMs + durMs;
    const displayDate = new Date(displayStartMs);

    // ── Conflict detection en tiempo real ──
    let conflictReasons: string[] = [];
    if (isDragging && allShifts) {
        const shiftStartMs = new Date(shift.start_time).getTime();
        const shiftEndMs = new Date(shift.end_time).getTime();

        if (isMeal && displayStartMs >= shiftStartMs + (5 * 3600000)) {
            conflictReasons.push('⚠️ Meal Penalty (>=5h)');
        }
        if (displayStartMs < shiftStartMs || displayEndMs > shiftEndMs) {
            conflictReasons.push('❌ Fuera del turno');
        }

        const myRole = normalizeRoleString((shift as any).job_title || shift.job_id || '');
        const amLeader = !!(shift as any).is_leader;
        for (const other of allShifts) {
            if (other.id === shift.id || (other as any)._isAbsent) continue;
            const otherRole = normalizeRoleString((other as any).job_title || other.job_id || '');
            const bothLeaders = amLeader && !!(other as any).is_leader;
            if (myRole !== otherRole && !bothLeaders) continue;
            for (const ob of other.breaks_schedule || []) {
                const os = new Date(ob.start_time).getTime();
                const oe = new Date(ob.end_time).getTime();
                if (displayStartMs < oe && displayEndMs > os) {
                    conflictReasons.push(
                        bothLeaders && myRole !== otherRole
                            ? `🔴 ${(other as any).employee_name || 'Líder'} en descanso`
                            : `🔴 ${(other as any).employee_name || 'Otro'} mismo rol`
                    );
                    break;
                }
            }
        }
    }

    const hasConflict = conflictReasons.length > 0;
    const tooltipBg = isDragging && hasConflict ? 'bg-red-600' : 'bg-slate-800';
    let blockBorder = isDragging && hasConflict
        ? 'ring-2 ring-red-500 ring-offset-1'
        : isManual
            ? 'ring-2 ring-blue-400/60'
            : '';
    if (isTabletMode && !isDragging) blockBorder = '';

    return (
        <motion.div
            tabIndex={0}
            onPointerDown={(e) => {
                try { (e.currentTarget as HTMLElement).focus({ preventScroll: true }) } catch {}
            }}
            drag={isTabletMode ? false : "x"}
            dragMomentum={false}
            onDragStart={() => {
                offsetRef.current = 0;
                setIsDragging(true);
            }}
            onDrag={(_e: any, info: any) => {
                const timelineEl = document.getElementById('timeline-header');
                if (!timelineEl) return;
                const pxPerMinute = timelineEl.getBoundingClientRect().width / (TOTAL_HOURS * 60);
                const rawOffset = Math.round(info.offset.x / pxPerMinute);
                const newOffset = Math.round(rawOffset / 10) * 10; // Snap a intervalos de 10 min
                if (newOffset !== offsetRef.current) {
                    offsetRef.current = newOffset;
                    forceRender(n => n + 1);
                }
            }}
            onDragEnd={(e: any, info: any) => {
                offsetRef.current = 0;
                setIsDragging(false);
                handleBreakDragEnd(e, info, shift, idx);
            }}
            onDoubleClick={(e: React.MouseEvent) => {
                e.stopPropagation();
                if (!isTabletMode) {
                    handleResetBreakToAI(shift, idx);
                }
            }}
            className={`absolute -top-1 -bottom-1 rounded border group/break ${isTabletMode ? 'cursor-default' : 'cursor-grab active:cursor-grabbing'} focus:outline-none min-w-[20px] before:absolute before:content-[''] before:-inset-[10px] before:z-[-1] ${isMeal
                ? 'bg-amber-500 border-amber-400 shadow-[0_0_10px_rgba(245,158,11,0.5)]'
                : 'bg-emerald-500 border-emerald-400 shadow-[0_0_10px_rgba(16,185,129,0.5)]'
                } ${isDragging ? 'z-[90] scale-110 opacity-90' : 'hover:scale-110'} ${blockBorder}`}
            style={{
                left: `${relativeLeft}%`,
                width: `max(${relativeWidth}%, 20px)`,
            }}
        >
            {/* Indicador 📌 de break manual — oculto en modo tableta */}
            {isManual && !isDragging && !isTabletMode && (
                <div className="absolute -top-3 -right-1 text-[10px] drop-shadow-md pointer-events-none z-[81]">📌</div>
            )}
            {/* Tooltip dinámico */}
            <div className={`absolute -top-14 left-1/2 -translate-x-1/2 ${tooltipBg} text-white text-[13px] font-bold px-3 py-1.5 rounded-lg whitespace-nowrap shadow-lg pointer-events-none transition-all duration-100 ${isDragging ? 'opacity-100 z-[100] scale-105' : 'opacity-0 z-[80] group-hover/break:opacity-100 group-focus/break:opacity-100 scale-100'}`}>
                {isMeal ? '🍽️ Meal' : '☕ Break'} → {displayDate.toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' })}
                {!isDragging && isManual && !isTabletMode && <span className="text-blue-300 ml-1">(manual)</span>}
                {!isDragging && !isTabletMode && (
                    <>
                        <br />
                        <span className="text-[11px] text-blue-200 font-normal">
                            {isManual ? 'Doble clic para restaurar IA' : 'Doble clic para re-calcular IA'}
                        </span>
                    </>
                )}
                {isDragging && hasConflict && (
                    <>
                        <br />
                        <span className="text-[11px] font-medium text-red-100">{conflictReasons[0]}</span>
                    </>
                )}
            </div>
        </motion.div>
    );
}
