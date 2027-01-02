/**
 * @module lib/actividades-daily-copy
 * @description Helpers puros y deterministas para copiar asignaciones diarias (día anterior o mismo día
 *   de la semana anterior) como borrador editable en Paso 3 (`/actividades` → Asignación Diaria),
 *   clasificando al personal copiado contra los turnos programados del día destino.
 *
 * @businessRules
 * - El cálculo de fecha origen (`daysBack = 1` ayer o `daysBack = 7` semana pasada) se realiza en
 *   aritmética pura de calendario UTC (`YYYY-MM-DD`) para ser 100% inmune a cambios de horario de
 *   verano (*DST*) y cruces de semana, mes o año bisiesto.
 * - Solo se copian asignaciones del turno activo (`AM` o `PM`) con `employee_id` válido; nunca se
 *   sobrescribe el turno opuesto ni otros días de la semana al fusionar en el borrador local.
 * - Cada colaborador copiado se cruza contra la disponibilidad real del día destino (`scheduledActiveIds`
 *   y `otherShiftIds`) para alertar al manager qué personas hoy están en otro turno o descansan.
 *
 * @dataFlow
 * - `GET /api/roles?store_id=...&start_date=src&end_date=src` -> `buildCopiedShiftAssignments`
 *   -> `mergeShiftDraftIntoAssignments` -> estado local borrador (`assignments`, `isDirty = true`).
 *
 * @notes
 * - Creado el 2027-01-01 para habilitar "Copiar Día Anterior (ayer → hoy)" sin autoguardar en DB,
 *   permitiendo al manager ajustar estaciones y confirmar con "Guardar Cambios".
 */

import { normalizeAssignmentSubPosition } from '@/lib/actividades-resolution';

export interface CopyableSourceAssignment {
  store_id?: string;
  employee_id?: string | number | null;
  assignment_date?: string;
  main_station?: string | null;
  sub_position?: string | null;
  station_group?: string | null;
  tasks?: string[] | null;
}

export interface CopiedShiftAssignment {
  store_id: string;
  employee_id: string;
  assignment_date: string;
  main_station: string;
  sub_position: string;
  station_group: string;
  tasks: string[];
}

export interface EmployeeDirectoryEntry {
  id: string | number;
  first_name?: string | null;
  last_name?: string | null;
  deleted?: boolean | null;
}

export interface BuildCopiedShiftResult {
  assignments: CopiedShiftAssignment[];
  totalStationsCopied: number;
  uniqueEmployeesCopied: number;
  scheduledInShiftCount: number;
  otherShiftNames: string[];
  offDutyNames: string[];
  inactiveNames: string[];
}

/**
 * Resta `daysBack` días de calendario a una fecha ISO `YYYY-MM-DD` sin depender de zona horaria ni DST.
 */
export function computeSourceCopyDateISO(targetDateISO: string, daysBack: 1 | 7): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(targetDateISO || '').trim());
  if (!match) {
    throw new Error(`Invalid ISO date for copy calculation: "${targetDateISO}"`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utcDate = new Date(Date.UTC(year, month - 1, day - daysBack));
  const y = utcDate.getUTCFullYear();
  const m = String(utcDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(utcDate.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatCompactEmployeeName(emp: EmployeeDirectoryEntry | undefined, fallbackId: string): string {
  if (!emp) return `#${fallbackId.slice(0, 6)}`;
  const first = String(emp.first_name || '').trim();
  const last = String(emp.last_name || '').trim();
  if (first && last) {
    return `${first} ${last.charAt(0).toUpperCase()}.`;
  }
  return first || last || `#${fallbackId.slice(0, 6)}`;
}

/**
 * Filtra y normaliza las asignaciones del día origen para el turno destino (`AM` o `PM`),
 * deduplica por `sub_position` y clasifica la disponibilidad de cada empleado en el día destino.
 */
export function buildCopiedShiftAssignments(params: {
  sourceRows: CopyableSourceAssignment[];
  storeGuid: string;
  targetDateISO: string;
  activeShift: 'AM' | 'PM';
  resolveSection: (stationKey: string) => string;
  scheduledActiveIds: Set<string>;
  otherShiftIds: Set<string>;
  employeesById: Map<string, EmployeeDirectoryEntry>;
}): BuildCopiedShiftResult {
  const {
    sourceRows,
    storeGuid,
    targetDateISO,
    activeShift,
    resolveSection,
    scheduledActiveIds,
    otherShiftIds,
    employeesById,
  } = params;

  const shiftSuffix = `_${activeShift}`;
  const dedupedBySubPosition = new Map<string, CopiedShiftAssignment>();

  for (const raw of sourceRows) {
    const empId = raw?.employee_id !== null && raw?.employee_id !== undefined ? String(raw.employee_id).trim() : '';
    if (!empId) continue;

    const mainStation = String(raw.main_station || '').trim();
    const normalizedSub = normalizeAssignmentSubPosition(mainStation, raw.sub_position || '', 'AM');
    if (!normalizedSub.endsWith(shiftSuffix)) continue;

    const targetSub = normalizeAssignmentSubPosition(mainStation, normalizedSub, activeShift);
    const resolvedStation = mainStation || targetSub.replace(/_(AM|PM)$/i, '');
    const resolvedGroup = resolveSection(resolvedStation) || String(raw.station_group || '').trim() || 'SALON';

    dedupedBySubPosition.set(targetSub, {
      store_id: storeGuid,
      employee_id: empId,
      assignment_date: targetDateISO,
      main_station: resolvedStation,
      sub_position: targetSub,
      station_group: resolvedGroup,
      tasks: Array.isArray(raw.tasks) ? [...raw.tasks] : [],
    });
  }

  const assignments = Array.from(dedupedBySubPosition.values());
  const seenEmpIds = new Set<string>();
  let scheduledInShiftCount = 0;
  const otherShiftNames: string[] = [];
  const offDutyNames: string[] = [];
  const inactiveNames: string[] = [];

  for (const row of assignments) {
    if (seenEmpIds.has(row.employee_id)) continue;
    seenEmpIds.add(row.employee_id);

    const emp = employeesById.get(row.employee_id);
    const label = formatCompactEmployeeName(emp, row.employee_id);

    if (emp?.deleted) {
      inactiveNames.push(label);
    } else if (scheduledActiveIds.has(row.employee_id)) {
      scheduledInShiftCount++;
    } else if (otherShiftIds.has(row.employee_id)) {
      otherShiftNames.push(label);
    } else {
      offDutyNames.push(label);
    }
  }

  return {
    assignments,
    totalStationsCopied: assignments.length,
    uniqueEmployeesCopied: seenEmpIds.size,
    scheduledInShiftCount,
    otherShiftNames,
    offDutyNames,
    inactiveNames,
  };
}

/**
 * Fusiona un borrador copiado para `(targetDateISO, activeShift)` dentro del arreglo de asignaciones,
 * preservando intactos el turno opuesto del mismo día y todos los demás días de la semana.
 */
export function mergeShiftDraftIntoAssignments<
  T extends { assignment_date: string; main_station: string; sub_position: string }
>(
  prevAssignments: T[],
  targetDateISO: string,
  activeShift: 'AM' | 'PM',
  copiedShiftAssignments: T[]
): T[] {
  const shiftSuffix = `_${activeShift}`;
  const preserved = prevAssignments.filter((a) => {
    if (a.assignment_date !== targetDateISO) return true;
    const normalizedSub = normalizeAssignmentSubPosition(a.main_station, a.sub_position, 'AM');
    return !normalizedSub.endsWith(shiftSuffix);
  });
  return [...preserved, ...copiedShiftAssignments];
}
