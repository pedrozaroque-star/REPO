/**
 * @module lib/checklistPermissions
 * @description Utilidades de permisos, cálculo de jornada laboral y formateo de fechas para checklists
 *              e inspecciones de Tacos Gavilan.
 * @businessRules
 * - La jornada laboral inicia a las 6:00 AM y finaliza a las 5:59 AM del día siguiente (`America/Los_Angeles`).
 * - El turno PM comprende desde las 5:00 PM (17:00) hasta las 5:59 AM.
 * - El turno AM comprende desde las 6:00 AM hasta las 4:59 PM (16:59).
 * - Registros realizados antes de las 6:00 AM (tanto actuales como timestamps ISO `created_at`) corresponden a la jornada del día anterior.
 * - `admin` siempre puede editar registros (incluyendo `'rechazado'`); roles no autorizados (`cajero`, `employee`, `basecamp`, etc.) quedan bloqueados en `canChangeStatus`.
 * @dataFlow
 * - Consumido por `app/checklists/*`, `app/checklists-manager/*`, `app/inspecciones/*`, `components/ChecklistReviewModal.tsx` y `components/checklists/ChecklistForm.tsx`.
 * @notes
 * - [2026-12-03] Reemplazado `new Date(toLocaleString(...))` por `Intl.DateTimeFormat.formatToParts` (DST/Safari-safe),
 *   aplicado corte `< 6:00 AM LA` a timestamps ISO en `getSafeLADateISO`, corregido orden `admin` antes de `'rechazado'`
 *   en `canEditChecklist`, y blindado RBAC explícito en `canChangeStatus`.
 */

import { getLABusinessDateISO, getLAShift } from './inspection-helpers'

// --- 1. CONFIGURACIÓN ---
const TIMEZONE = 'America/Los_Angeles';

// --- 2. HELPERS SEGUROS ---
const isValidDate = (d: any): d is Date => {
  return d instanceof Date && !isNaN(d.getTime());
};

/**
 * Devuelve la fecha natural de calendario (`YYYY-MM-DD`) en `America/Los_Angeles` usando `Intl.DateTimeFormat`
 * (sin aplicar el corte de las 6:00 AM). Uso interno para margen de madrugada en edición.
 */
const getLACalendarDateISO = (date: Date): string => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  return `${map.year}-${map.month}-${map.day}`;
};

/**
 * Devuelve la fecha de jornada laboral (`YYYY-MM-DD`) en `America/Los_Angeles`,
 * aplicando el corte `< 6:00 AM` tanto para "hoy" (`null`/`undefined`) como para timestamps ISO (`created_at`).
 * Si recibe una fecha plana `YYYY-MM-DD`, la devuelve intacta sin desplazarla.
 */
export const getSafeLADateISO = (dateInput: any): string => {
  try {
    if (!dateInput) {
      return getLABusinessDateISO(new Date());
    }

    if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim())) {
      return dateInput.trim();
    }

    const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
    if (!isValidDate(date)) return 'Invalid Date';

    return getLABusinessDateISO(date);
  } catch (e) {
    console.error('Error calculando fecha:', e);
    return 'Error';
  }
};

/**
 * Devuelve la fecha de la jornada laboral en formato ISO (`YYYY-MM-DD`) respetando `America/Los_Angeles`
 * y el corte de las 6:00 AM.
 */
export const getBusinessDateISO = (dateInput?: any): string => {
  return getSafeLADateISO(dateInput || null);
};

/**
 * Devuelve el turno actual (`'AM'` o `'PM'`) según la hora en `America/Los_Angeles` (DST/Safari-safe).
 * PM = 5:00 PM (17:00) a 5:59 AM
 * AM = 6:00 AM a 4:59 PM (16:59)
 */
export const getCurrentShift = (dateInput?: any): 'AM' | 'PM' => {
  try {
    return getLAShift(dateInput || new Date());
  } catch {
    return 'AM';
  }
};

// --- 3. FORMATO Y ESTILOS UI ---
export const formatDateLA = (dateString: any) => {
  if (!dateString) return 'N/A';
  try {
    if (typeof dateString === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateString.trim())) {
      const [y, m, d] = dateString.trim().split('-');
      const utcNoon = new Date(Date.UTC(parseInt(y, 10), parseInt(m, 10) - 1, parseInt(d, 10), 12, 0, 0));
      const mName = new Intl.DateTimeFormat('es-MX', { timeZone: 'UTC', month: 'short' })
        .format(utcNoon)
        .replace('.', '')
        .toLowerCase();
      return `${mName}-${d}-${y}`;
    }

    const date = dateString instanceof Date ? dateString : new Date(dateString);
    if (!isValidDate(date)) return 'Fecha Inválida';

    const fmt = (opts: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat('es-MX', { timeZone: TIMEZONE, ...opts }).format(date);

    const m = fmt({ month: 'short' }).replace('.', '').toLowerCase();
    const d = fmt({ day: '2-digit' });
    const y = fmt({ year: 'numeric' });

    return `${m}-${d}-${y}`;
  } catch {
    return 'Error Fecha';
  }
};

export const formatTimeLA = (dateString: any) => {
  if (!dateString) return '--:--';
  try {
    const date = dateString instanceof Date ? dateString : new Date(dateString);
    if (!isValidDate(date)) return '--:--';
    return new Intl.DateTimeFormat('es-MX', {
      timeZone: TIMEZONE,
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(date);
  } catch {
    return '--:--';
  }
};

export const getStatusColor = (status: string) => {
  switch (status?.toLowerCase().trim()) {
    case 'completado':
    case 'aprobado':
    case 'verified':
    case 'auto_approved':
      return 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800';
    case 'revisado':
    case 'corrected':
      return 'bg-blue-50 text-blue-800 border-blue-200 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-800';
    case 'pendiente':
    case 'action_required':
      return 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800';
    case 'rechazado':
    case 'corregir':
      return 'bg-red-50 text-red-800 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-800';
    case 'cerrado':
    case 'closed':
      return 'bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
    default:
      return 'bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
  }
};

export const getStatusLabel = (status: string) => {
  if (!status) return 'Pendiente';
  return status.charAt(0).toUpperCase() + status.slice(1);
};

// --- 4. PERMISOS DE EDICIÓN (CON REGLA LABORAL 6:00 AM LA) ---
export const canEditChecklist = (
  checklistDateInput: any,
  userRole: string,
  ownerId: string | number,
  currentUserId: string | number,
  checklistStatus?: string
) => {
  try {
    const role = (userRole || '').toLowerCase().trim();
    const status = (checklistStatus || '').toLowerCase().trim();

    // 1. ADMIN: SIEMPRE puede editar (incluso si el estatus es 'rechazado')
    if (role === 'admin' || role === 'administrador') {
      return { canEdit: true };
    }

    // 2. RECHAZADO: Excepción de fecha para que el dueño pueda corregir
    if (status === 'rechazado') {
      if (String(ownerId) !== String(currentUserId)) {
        return { canEdit: false, reason: 'Solo el dueño puede corregir su rechazo' };
      }
      return { canEdit: true };
    }

    // 3. MANAGER, SUPERVISOR, REGIONAL MANAGER y ASISTENTE: Solo dueño y dentro de la jornada actual
    if (
      [
        'manager',
        'gerente',
        'general_manager',
        'supervisor',
        'regional_manager',
        'asistente',
        'assistant',
      ].includes(role)
    ) {
      if (String(ownerId) !== String(currentUserId)) {
        return { canEdit: false, reason: 'Solo puedes editar tus propios registros' };
      }

      const todayLaboral = getSafeLADateISO(null);
      const todayCalendar = getLACalendarDateISO(new Date());
      const checkDate = getSafeLADateISO(checklistDateInput);

      if (checkDate === 'Error' || checkDate === 'Invalid Date') {
        return { canEdit: false, reason: 'Error de fecha' };
      }

      if (checkDate !== todayLaboral && checkDate !== todayCalendar) {
        return { canEdit: false, reason: `Cerrado. Solo editable durante la jornada del ${todayLaboral}` };
      }

      return { canEdit: true };
    }

    return { canEdit: false, reason: 'Sin permisos' };
  } catch (error) {
    console.error('Error permisos:', error);
    return { canEdit: false, reason: 'Error interno' };
  }
};

// --- 5. PERMISOS DE REVISIÓN ---
export const canReviewChecklist = (
  checklistType: string,
  userRole: string,
  _currentStatus?: string
) => {
  const role = (userRole || '').toLowerCase().trim();

  if (role === 'admin' || role === 'administrador' || role === 'regional_manager') {
    return { canReview: true, reviewLevel: 'admin' };
  }
  if (role === 'supervisor' && checklistType === 'manager') {
    return { canReview: true, reviewLevel: 'supervisor' };
  }
  return { canReview: false };
};

const ALLOWED_STATUS_CHANGER_ROLES = new Set([
  'admin',
  'administrador',
  'regional_manager',
  'supervisor',
  'manager',
  'gerente',
  'general_manager',
]);

export const canChangeStatus = (
  fromStatus: string,
  toStatus: string,
  userRole: string
) => {
  const role = (userRole || '').toLowerCase().trim();
  const from = (fromStatus || '').toLowerCase().trim();
  const to = (toStatus || '').toLowerCase().trim();

  if (role === 'admin' || role === 'administrador') {
    return { canChange: true };
  }

  // Asistentes solo pueden cerrar un checklist propio que fue rechazado (nunca aprobar ni rechazar)
  if (role === 'asistente' || role === 'assistant') {
    if (from === 'rechazado' && to === 'cerrado') {
      return { canChange: true };
    }
    return { canChange: false, reason: 'Sin permisos para cambiar estatus' };
  }

  // Bloquear explícitamente cualquier rol no autorizado (cajero, employee, basecamp, auditor, etc.)
  if (!ALLOWED_STATUS_CHANGER_ROLES.has(role)) {
    return { canChange: false, reason: 'Sin permisos para cambiar estatus' };
  }

  if (from === 'cerrado' || from === 'closed') {
    return { canChange: false, reason: 'Ya está cerrado' };
  }

  return { canChange: true };
};

export const isOverdue = (dateString: string, status: string) => {
  if (!dateString) return false;
  if (
    ['aprobado', 'cerrado', 'closed', 'revisado', 'verified', 'auto_approved'].includes(
      (status || '').toLowerCase().trim()
    )
  ) {
    return false;
  }

  const created = new Date(dateString);
  if (!isValidDate(created)) return false;
  const now = new Date();

  const diffTime = Math.abs(now.getTime() - created.getTime());
  const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

  return diffDays > 2;
};
