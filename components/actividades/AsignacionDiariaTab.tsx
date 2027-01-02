'use client';

/**
 * @module AsignacionDiariaTab
 * @description Tab de asignación diaria de empleados a estaciones/posiciones operativas.
 *   Permite a los managers asignar personal a cada estación de trabajo por día y turno,
 *   visualizando un mapa de estaciones con actividades (checklist) provenientes de position_activities.
 * @businessRules
 *   - El día laboral inicia a las 6:00 AM y finaliza a las 5:59 AM del día siguiente (`America/Los_Angeles`).
 *   - El turno PM inicia a las 5:00 PM (`America/Los_Angeles`).
 *   - Auto-Reconfiguración 24/7 y Modal de Despertar Tableta (3h de inactividad):
 *     A las 6:00 AM cambia automáticamente al nuevo día de negocio y turno AM; a las 5:00 PM cambia automáticamente al turno PM;
 *     limpia cachés obsoletas cada 15 min; retorna automáticamente al día/turno actual tras 2 min de inactividad;
 *     y muestra el modal "☀️ Despertar Tableta" tras 3h sin actividad.
 *   - Los empleados se filtran por store_id (Toast GUID) y se cruzan con shifts del día seleccionado.
 *   - Estaciones vacantes se muestran pulsando en rojo para llamar la atención.
 *   - Las actividades de cada estación se resuelven dinámicamente desde position_activities.
 * @dataFlow
 *   - stores → Supabase table `stores` → resolución a external_id (Toast GUID)
 *   - shifts → Supabase table `shifts` WHERE store_id=guid AND shift_date=selectedDate
 *   - assignments → GET /api/roles?store_id=guid&start_date=date&end_date=date
 *   - position_activities → GET /api/roles/activities
 *   - save → POST /api/roles { assignments[], store_id, start_date, end_date, active_shift }
 * @notes
 *   - Usa `supabase` importado directamente de @/lib/supabase para queries client-side.
 *   - El componente exporta default y no recibe props.
 *   - i18n keys bajo namespace `actividades.daily.*` y `prep.*` para controles de despertar tableta.
 *   - Fix: Motor unificado `resolveStationActivities` compartido con Correo, Calendario y Checklist.
 *   - Fix: El Tablero Visual (`showVisualBoard`) conserva el mapa físico de estaciones (Salón, Cocina y, en tiendas con Drive-Thru, Drive-Thru en la parte inferior con ajuste proporcional de tarjetas sin scroll). Liderazgo y Actividades Extra se gestionan en la vista de lista de Asignación Diaria, Checklist, Correo y Calendario.
 *   - Fix: Restricción de edición de asignaciones (`canEditAssignments`) para que `shift_leader` consulte el tablero sin permisos de escritura sobre asignaciones.
 *   - Fix: La clonación de semana completa compara `expected_revision` del destino dentro de la RPC; cambios concurrentes se rechazan sin reemplazar asignaciones recientes.
 *   - Fix: Al abrir una estación en el Tablero Operativo (`selectedSlotForCard`), el panel de actividades soporta Zoom táctil con 2 dedos (`pinch-to-zoom`), controles `- / 100% / +` (hasta 250% con reacomodo automático de columnas y tipografía fluida) y vista ampliada de tarjeta individual al tocar cualquier actividad (con navegación `< Anterior / Siguiente >`).
 *   - Fix [2026-11-25]: Hidratación unificada de nómina + turnos vía servidor autenticado (`GET /api/roles/employees?...&include_shifts=1` con `getTabletNoCacheHeaders`, auto-refresh 401 + reintento), partición completa de selectores en 3 grupos (`scheduledActiveEmployees`, `otherShiftEmployees`, `offDutyEmployees`) + fallback para asignados archivados, rastreo `isDirty` multi-turno (`AM`+`PM`) con guardado secuencial serializado (`savingLockRef`), blindaje contra trampa de medianoche (`00:00–05:59 AM`: auto-avance restringido a `showVisualBoard` + banner ámbar en fechas pasadas) y franja compacta interactiva de Liderazgo y Actividades Extra en `showVisualBoard`.
 *   - Brand [2026-12-15]: Identidad visual oficial Tacos Gavilan en el Tablero de Posiciones (`BoardSlot`, `showVisualBoard`, franja Liderazgo/Extras, `selectedSlotForCard`, lightbox ampliado, panel `isReassigning` y barra de entrada): Pantone 485 C Rojo Gavilán (`#DA291C` / hover `#B01F15`), Pantone 123 C Oro Sombrero (`#FFC72C` / borde `#D99B00` / crema `#FFF7D6`), Pantone 021 C Naranja (`#FE5000`), Crema Cálida (`#FFFAF5`), Carbón (`#171614`), cinta dual oficial y logo `/logo.png`, replicando `app/descansos/page.tsx` y cumpliendo `ui-design-native-teg.md` con soporte `dark:*`.
 *   - Upgrade [2027-01-01]: (1) Copiar Día Anterior (ayer → hoy) en Paso 3 vía botón dividido `Copiar Día Anterior | ▾` (`lib/actividades-daily-copy.ts`), cargando borrador editable local con aviso inteligente de personal en otro turno o descanso hoy; (2) Blindaje integral de Pantalla Completa del Tablero: auto-activación de Candado Kiosco en tabletas táctiles al abrir el Tablero, llamada síncrona de Fullscreen + WakeLock, franja ámbar de recuperación de 1 toque (`needsFullscreenRetry`) y confirmación inline sin `window.confirm()` al marcar ausente.
 */

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import SurpriseLoader from '@/components/SurpriseLoader';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Building2,
  ChevronLeft,
  ChevronRight,
  Save,
  Search,
  Users,
  ChefHat,
  Monitor,
  Crown,
  Car,
  Clock,
  Loader2,
  Sun,
  Moon,
  CheckCircle2,
  ChevronDown,
  UserCheck,
  AlertCircle,
  LayoutTemplate,
  X,
  Phone,
  UserMinus,
  RefreshCw,
  Copy,
  ClipboardList,
  Calendar,
  Zap,
  Eye,
  Mail,
  ZoomIn,
  ZoomOut,
  Maximize2,
  Lock,
  Unlock,
} from 'lucide-react';
import { useLanguage } from '@/lib/i18n';
import { useAuth } from '@/components/ProtectedRoute';
import { useWakeLock } from '@/lib/use-wake-lock';
import { isTouchTabletDevice, useTabletFullscreen } from '@/lib/tablet-fullscreen';
import {
  buildCopiedShiftAssignments,
  computeSourceCopyDateISO,
  mergeShiftDraftIntoAssignments,
} from '@/lib/actividades-daily-copy';
import ManagerExitPinModal from '@/components/preparador/ManagerExitPinModal';
import {
  clearClientAuthSession,
  ensureFreshTabletAuth,
  getTabletNoCacheHeaders,
  purgeTabletStaleCaches,
} from '@/lib/tablet-cache-cleaner';
import { supabase } from '@/lib/supabase';
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display';
import {
  calculateStoreOffsetsForDate,
  applyTimeOffset,
  type StoreOffsets,
  type StoreDayHours,
} from '@/lib/store-time-offset';
import {
  type ClearedStationAssignmentScope,
  doesShiftOverlapPeriod,
  extractCatalogProceduresPayload,
  extractLiteralShiftSuffix,
  getStationConfigStatus,
  getStoreOverrideForProcedure,
  getBusinessDaySortMinutes,
  isConfirmedStoreDriveThru,
  normalizeAssignmentSubPosition,
  normalizeText,
  isStorePilotActiveForActivitiesEmail,
  resolveStationActivities,
  filterApprovedPositionActivities,
  sanitizeUnsafeProcedureDescription,
} from '@/lib/actividades-resolution';
import {
  startOfWeek,
  addDays,
  subDays,
  format,
  isSameDay,
  subWeeks,
  addWeeks,
} from 'date-fns';
import { es, enUS } from 'date-fns/locale';

// ════════════════════════════════════════════════════════════════════
// TYPES
// ════════════════════════════════════════════════════════════════════

interface Store {
  id: number;
  name: string;
  external_id: string;
  opening_time?: string | null;
  closing_time?: string | null;
  weekly_hours?: StoreDayHours[] | string | null;
  has_drive_thru?: boolean | null;
}

interface ShiftRecord {
  id: string;
  employee_id: string;
  store_id: string;
  shift_date: string;
  start_time: string;
  end_time: string;
  is_callback: boolean;
}

interface Employee {
  id: string;
  first_name: string;
  last_name: string;
  chosen_name?: string;
  email?: string;
  deleted: boolean;
  store_ids: string[] | string;
  job_references?: Array<{ guid: string; title: string }>;
}

interface Assignment {
  store_id: string;
  employee_id: string;
  assignment_date: string;
  main_station: string;
  sub_position: string;
  station_group: string;
  is_closing?: boolean;
  tasks: string[];
}

interface PositionActivity {
  id: string;
  position_key: string;
  shift: string;
  activity_id: string;
  frequency: string;
  store_model: string;
  sort_order: number;
  operating_procedures?: {
    id: string;
    activity: string;
    start_time: string;
    duration_minutes: number;
    shift_type: string;
    shift?: string;
    frequency: string;
    role: string;
    store_model?: string;
    description: string;
    overrides?: Record<string, any> | null;
  };
}

// ════════════════════════════════════════════════════════════════════
// CONSTANTS
// ════════════════════════════════════════════════════════════════════

const SECTIONS = [
  {
    id: 'front',
    titleKey: 'actividades.daily.section_salon',
    color: 'blue',
    Icon: Monitor,
    stations: [
      'Caja 1 / Salón',
      'Caja 2',
      'Caja 3',
      'Uber + Salsas',
      'ENTREGA',
      'LIMPIEZA',
      'CUBRIR DESCANSOS (SALÓN)',
    ],
  },
  {
    id: 'kitchen',
    titleKey: 'actividades.daily.section_kitchen',
    color: 'amber',
    Icon: ChefHat,
    stations: [
      'TACOS',
      'CARNES',
      'BURRITOS',
      'TORTILLAS',
      'TORTAS/QUESADILLAS',
      'TORTAS/MULITAS',
      'CUBRIR DESCANSOS (COCINA)',
      'PREPARACION',
      'ACTIVIDADES EXTRA 1',
      'ACTIVIDADES EXTRA 2',
      'ACTIVIDADES EXTRA 3',
      'ACTIVIDADES EXTRA 4',
      'ACTIVIDADES EXTRA 5',
      'ACTIVIDADES EXTRA 6',
    ],
  },
  {
    id: 'leadership',
    titleKey: 'actividades.daily.section_leadership',
    color: 'purple',
    Icon: Crown,
    stations: [
      'MANAGER',
      'ASSISTANT',
      'SHIFT_LEADER_MALE',
      'SHIFT_LEADER_FEMALE',
    ],
  },
  {
    id: 'drive-thru',
    titleKey: 'actividades.daily.section_drivethru',
    color: 'emerald',
    Icon: Car,
    stations: ['Ventana 1', 'Ventana 2', 'Ventana 2 (B)', 'TORTAS/QUESADILLAS (DT)', 'TACOS/BURRITOS (DT)', 'CUBRIR DESCANSOS (DT)'],
    collapsible: true,
  },
];

const SECTION_COLORS: Record<string, { bg: string; border: string; badge: string; text: string; gradient: string }> = {
  blue: {
    bg: 'bg-blue-50 dark:bg-blue-950/30',
    border: 'border-blue-200 dark:border-blue-800/50',
    badge: 'bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300',
    text: 'text-blue-700 dark:text-blue-300',
    gradient: 'from-blue-500 to-cyan-500',
  },
  amber: {
    bg: 'bg-amber-50 dark:bg-amber-950/30',
    border: 'border-amber-200 dark:border-amber-800/50',
    badge: 'bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300',
    text: 'text-amber-700 dark:text-amber-300',
    gradient: 'from-amber-500 to-orange-500',
  },
  purple: {
    bg: 'bg-purple-50 dark:bg-purple-950/30',
    border: 'border-purple-200 dark:border-purple-800/50',
    badge: 'bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300',
    text: 'text-purple-700 dark:text-purple-300',
    gradient: 'from-purple-500 to-fuchsia-500',
  },
  emerald: {
    bg: 'bg-emerald-50 dark:bg-emerald-950/30',
    border: 'border-emerald-200 dark:border-emerald-800/50',
    badge: 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300',
    text: 'text-emerald-700 dark:text-emerald-300',
    gradient: 'from-emerald-500 to-teal-500',
  },
};

const DAY_LABELS_KEYS = [
  'actividades.daily.day_mon',
  'actividades.daily.day_tue',
  'actividades.daily.day_wed',
  'actividades.daily.day_thu',
  'actividades.daily.day_fri',
  'actividades.daily.day_sat',
  'actividades.daily.day_sun',
];

const STORE_BOUND_ROLES = [
  'manager',
  'gerente',
  'general_manager',
  'asistente',
  'assistant',
  'shift_leader',
  'shift leader',
  'shiftleader',
  'employee',
];

const KIOSK_BOARD_STORAGE_KEY = 'actividades_kiosk_board';
const KIOSK_LOCK_STORAGE_KEY = 'actividades_kiosk_lock';

const BOARD_LEADERSHIP_AND_EXTRA_SLOTS: Array<{
  stationKey: string;
  labelKey: string;
  group: string;
  isLeadership: boolean;
}> = [
  { stationKey: 'MANAGER', labelKey: 'actividades.daily.board_slot_manager', group: 'leadership', isLeadership: true },
  { stationKey: 'ASSISTANT', labelKey: 'actividades.daily.board_slot_assistant', group: 'leadership', isLeadership: true },
  { stationKey: 'SHIFT_LEADER_MALE', labelKey: 'actividades.daily.board_slot_sl_male', group: 'leadership', isLeadership: true },
  { stationKey: 'SHIFT_LEADER_FEMALE', labelKey: 'actividades.daily.board_slot_sl_female', group: 'leadership', isLeadership: true },
  { stationKey: 'ACTIVIDADES EXTRA 1', labelKey: 'actividades.daily.board_slot_extra_1', group: 'kitchen', isLeadership: false },
  { stationKey: 'ACTIVIDADES EXTRA 2', labelKey: 'actividades.daily.board_slot_extra_2', group: 'kitchen', isLeadership: false },
  { stationKey: 'ACTIVIDADES EXTRA 3', labelKey: 'actividades.daily.board_slot_extra_3', group: 'kitchen', isLeadership: false },
  { stationKey: 'ACTIVIDADES EXTRA 4', labelKey: 'actividades.daily.board_slot_extra_4', group: 'kitchen', isLeadership: false },
  { stationKey: 'ACTIVIDADES EXTRA 5', labelKey: 'actividades.daily.board_slot_extra_5', group: 'kitchen', isLeadership: false },
  { stationKey: 'ACTIVIDADES EXTRA 6', labelKey: 'actividades.daily.board_slot_extra_6', group: 'kitchen', isLeadership: false },
];

// ════════════════════════════════════════════════════════════════════
// HELPERS
// ════════════════════════════════════════════════════════════════════

/** Get the Los Angeles time right now */
const getLATime = (): Date => {
  return new Date(
    new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' })
  );
};

/** Determine business-day-adjusted "today" (business day starts at 6AM) */
const getBusinessToday = (): Date => {
  const la = getLATime();
  if (la.getHours() < 6) {
    la.setDate(la.getDate() - 1);
  }
  return new Date(la.getFullYear(), la.getMonth(), la.getDate());
};

/** Determine current operational shift in California (AM: 6:00 AM - 4:59 PM, PM: 5:00 PM - 5:59 AM) */
const getCurrentShiftLA = (): 'AM' | 'PM' => {
  const la = getLATime();
  const h = la.getHours();
  return h >= 17 || h < 6 ? 'PM' : 'AM';
};

/** Format date as YYYY-MM-DD */
const formatDateISO = (d: Date): string => {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

/** Pure UTC-noon calendar date arithmetic (immune to DST & device TZ drift) */
const addDaysISO = (isoDate: string, days: number): string => {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** Dead hours in America/Los_Angeles (04:15–06:59 AM) for ci_small polling backoff */
const isDeadHoursLA = (): boolean => {
  const la = getLATime();
  const h = la.getHours();
  const m = la.getMinutes();
  return (h === 4 && m >= 15) || h === 5 || h === 6;
};

/** Format a Date strictly in America/Los_Angeles 12-hour clock (e.g. "5:30 PM") */
const formatClock12hLA = (date: Date): string => {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(date);
  } catch {
    return format(date, 'h:mm a');
  }
};
/** Get hour in LA timezone safely */
const getHourLA = (timeStr: string): number => {
  if (!timeStr) return -1;
  // Si es formato HH:MM:SS simple (no ISO), parsear directamente
  if (timeStr.includes(':') && !timeStr.includes('T')) {
    return parseInt(timeStr.split(':')[0], 10);
  }
  // Si es formato ISO, convertir a hora de Los Ángeles
  try {
    const d = new Date(timeStr);
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles', hour: 'numeric', hour12: false
    }).formatToParts(d);
    const hourPart = parts.find(p => p.type === 'hour');
    return hourPart ? parseInt(hourPart.value, 10) % 24 : d.getHours();
  } catch { return -1; }
};

/** Detect shift from ISO start_time */
const getShiftFromTime = (startTimeStr: string): 'AM' | 'PM' => {
  const hour = getHourLA(startTimeStr);
  if (hour === -1) return 'AM';
  return hour >= 17 || hour < 6 ? 'PM' : 'AM';
};

/** Format ISO timestamp or plain HH:MM[:SS] strictly in America/Los_Angeles 12h style */
const formatTimeTo12h = (isoTime: string): string => {
  if (!isoTime) return '';
  try {
    const trimmed = String(isoTime).trim();
    if (!trimmed) return '';
    if (/^\d{1,2}:\d{2}\s*(AM|PM)$/i.test(trimmed)) {
      return trimmed.toUpperCase();
    }
    if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(trimmed)) {
      const parts = trimmed.split(':');
      let h = parseInt(parts[0], 10);
      const m = parts[1] || '00';
      const ampm = h >= 12 ? 'PM' : 'AM';
      h = h % 12 || 12;
      return `${h}:${m.padStart(2, '0')} ${ampm}`;
    }
    const d = new Date(trimmed);
    if (isNaN(d.getTime())) return trimmed;
    
    // Parse in LA timezone
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true
    }).formatToParts(d);
    
    const h = parts.find(p => p.type === 'hour')?.value;
    const m = parts.find(p => p.type === 'minute')?.value;
    const ampm = parts.find(p => p.type === 'dayPeriod')?.value;
    
    if (h && m && ampm) return `${h}:${m} ${ampm.toUpperCase()}`;
    
    return isoTime;
  } catch {
    return isoTime;
  }
};

/** Get a deterministic gradient from an employee name for the initials circle */
const getInitialsGradient = (name: string): string => {
  const gradients = [
    'from-blue-500 to-cyan-400',
    'from-purple-500 to-pink-400',
    'from-orange-500 to-red-400',
    'from-emerald-500 to-teal-400',
    'from-indigo-500 to-purple-400',
    'from-rose-500 to-orange-400',
    'from-fuchsia-500 to-purple-400',
    'from-amber-500 to-yellow-400',
  ];
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash);
  }
  return gradients[Math.abs(hash) % gradients.length];
};

/** Get initials from first+last name */
const getInitials = (emp: Employee): string => {
  const first = emp.chosen_name || emp.first_name || '';
  const last = emp.last_name || '';
  return `${first.charAt(0)}${last.charAt(0)}`.toUpperCase();
};

/** Get display name */
const getDisplayName = (emp: Employee): string => {
  const first = emp.chosen_name || emp.first_name || '';
  const last = emp.last_name || '';
  return `${first} ${last}`.trim();
};

/** Format store name (strip "Tacos Gavilan" prefix) */
const formatStoreName = (name: string | null | undefined): string => {
  return formatStoreDisplayName(name);
};

/** Resolve section group from station name */
const getSectionForStation = (stationName: string): string => {
  for (const section of SECTIONS) {
    if (section.stations.includes(stationName)) return section.id;
  }
  return 'front';
};

// ════════════════════════════════════════════════════════════════════
// SUB-COMPONENTE PARA EL TABLERO VISUAL
// ════════════════════════════════════════════════════════════════════
interface BoardSlotProps {
  label: string;
  stationKey: string;
  group: string;
  assignee: any;
  employees: Employee[];
  className?: string;
  onClick: (stationKey: string, label: string, group: string, emp: any, assignee: any) => void;
  hasDriveThru?: boolean;
}

const BoardSlot: React.FC<BoardSlotProps> = ({
  label,
  stationKey,
  group,
  assignee,
  employees,
  className = '',
  onClick,
  hasDriveThru = true,
}) => {
  const { t } = useLanguage();
  const emp = assignee
    ? employees.find((e) => String(e.id) === String(assignee.employee_id)) || (assignee as any).toast_employees
    : null;

  const sUpper = stationKey?.toUpperCase();
  // Estaciones focales de piso resaltadas con los 2 colores emblemáticos del Brand Tacos Gavilan:
  // Pantone 485 C Rojo Gavilán (#DA291C) y Pantone 123 C Oro Sombrero (#FFC72C).
  const isBrandRedGroup = sUpper === 'ENTREGA' || sUpper === 'TORTILLAS';
  const isBrandGoldGroup =
    sUpper === 'CAJA 2' ||
    sUpper === 'VENTANA 2' ||
    sUpper === 'VENTANILLA 2' ||
    sUpper === 'VENTANA 2 (B)';

  const displayFirstName = emp ? (emp.chosen_name || emp.first_name || '').trim() : '';
  const isLongFirstName = displayFirstName.length > 10;

  const paddingClass = hasDriveThru
    ? 'py-[0.45vh] px-[0.75vh]'
    : 'py-[0.7vh] px-[1vh]';
  const labelSizeClass = hasDriveThru
    ? 'text-[1.1vh] sm:text-[1.3vh] leading-none'
    : 'text-[1.45vh] sm:text-[1.65vh] leading-none';
  const nameSizeClass = hasDriveThru
    ? isLongFirstName
      ? 'text-[1.3vh] sm:text-[1.55vh] leading-[1.05]'
      : 'text-[1.65vh] sm:text-[2.05vh] leading-[1.05]'
    : isLongFirstName
    ? 'text-[1.7vh] sm:text-[2.05vh] leading-[1.05]'
    : 'text-[2.2vh] sm:text-[2.75vh] leading-[1.05]';
  const lastNameSizeClass = hasDriveThru
    ? 'text-[1.05vh] sm:text-[1.2vh] leading-none'
    : 'text-[1.2vh] sm:text-[1.4vh] leading-none';

  return (
    <div
      data-touch-tap="true"
      data-testid="visual-board-slot"
      data-station-key={stationKey}
      data-station-group={group}
      onClick={() => onClick(stationKey, label, group, emp, assignee)}
      className={`p-[0.15vh] flex flex-col h-full cursor-pointer group active:scale-95 transition-all select-none touch-manipulation ${className}`}
    >
      <div
        className={`w-full h-full ${paddingClass} rounded-[1.2vh] sm:rounded-[1.6vh] transition-all duration-300 overflow-hidden relative flex flex-col items-center justify-center border-[0.25vh] ${
          emp
            ? isBrandRedGroup
              ? 'bg-[#DA291C] border-[#B01F15] hover:bg-[#C42317] dark:bg-[#DA291C] dark:border-[#FF5A4E]/60 shadow-md text-white'
              : isBrandGoldGroup
              ? 'bg-[#FFC72C] border-[#D99B00] hover:bg-[#FFD14F] dark:bg-[#F5BD1F] dark:border-[#FFC72C] shadow-md text-[#171614]'
              : 'bg-white border-[#E5DDD0] dark:bg-[#1E1B18] dark:border-[#3A342F] shadow-sm hover:border-[#DA291C]/65 dark:hover:border-[#FFC72C]/65 hover:shadow-md'
            : isBrandRedGroup
            ? 'bg-[#FEF2F2]/90 border-dashed border-[#DA291C]/45 dark:bg-[#DA291C]/12 dark:border-[#DA291C]/50 hover:border-[#DA291C]/80'
            : isBrandGoldGroup
            ? 'bg-[#FFF7D6]/90 border-dashed border-[#D99B00]/55 dark:bg-[#FFC72C]/10 dark:border-[#FFC72C]/45 hover:border-[#D99B00]'
            : 'bg-[#FAF3E8]/80 border-dashed border-[#D8D0C2] dark:bg-[#181513]/85 dark:border-[#3A342F] shadow-2xs hover:border-[#DA291C]/50 dark:hover:border-[#FFC72C]/50'
        }`}
      >
        {emp && !isBrandRedGroup && !isBrandGoldGroup && (
          <span
            className="pointer-events-none absolute top-0 inset-x-0 h-[0.35vh] min-h-[2px] bg-[#DA291C]"
            aria-hidden="true"
          />
        )}
        <span
          className={`font-black uppercase tracking-wider mb-[0.25vh] text-center truncate max-w-full transition-colors ${labelSizeClass} ${
            isBrandRedGroup
              ? emp
                ? 'text-[#FFFBEB]'
                : 'text-[#B01F15] dark:text-[#FF8A80]'
              : isBrandGoldGroup
              ? emp
                ? 'text-[#6B4400]'
                : 'text-[#8A5300] dark:text-[#FFC72C]/85'
              : emp
              ? 'text-[#DA291C] dark:text-[#FF786E]'
              : 'text-[#78716C] dark:text-[#A89F96]'
          }`}
        >
          {label}
        </span>
        <span
          className={`font-black uppercase tracking-tight text-center max-w-full line-clamp-2 break-words transition-all ${nameSizeClass} ${
            emp
              ? isBrandRedGroup
                ? 'text-white'
                : isBrandGoldGroup
                ? 'text-[#171614]'
                : 'text-[#171614] dark:text-[#FFFAF5]'
              : isBrandRedGroup
              ? 'text-[#DA291C]/55 dark:text-[#FF8A80]/55'
              : isBrandGoldGroup
              ? 'text-[#92400E]/45 dark:text-[#FFC72C]/45'
              : 'text-[#A89F96] dark:text-[#6B635B]'
          }`}
        >
          {emp ? displayFirstName : t('actividades.daily.vacant')}
        </span>
        {emp && (
          <p
            className={`font-bold uppercase tracking-wider truncate w-full text-center mt-[0.25vh] ${lastNameSizeClass} ${
              isBrandRedGroup
                ? 'text-white'
                : isBrandGoldGroup
                ? 'text-[#3D2700]'
                : 'text-[#57534E] dark:text-[#B8AFA6]'
            }`}
          >
            {emp.last_name}
          </p>
        )}
      </div>
    </div>
  );
};

// ════════════════════════════════════════════════════════════════════
// MAIN COMPONENT
// ════════════════════════════════════════════════════════════════════

export default function AsignacionDiariaTab() {
  const { t, language } = useLanguage();
  const locale = language === 'es' ? es : enUS;
  const { user, loading: authLoading } = useAuth();

  // Auto-detectar tienda del usuario logueado (Auto-detect logged-in user's store)
  // Admin y Supervisor pueden cambiar a cualquier tienda; roles de tienda solo su sucursal
  const userRole = (user?.role || '').trim().toLowerCase();
  const canChangeStore = ['admin', 'supervisor'].includes(userRole);
  const canEditAssignments = [
    'admin',
    'supervisor',
    'manager',
    'gerente',
    'general_manager',
    'asistente',
    'assistant',
  ].includes(userRole);

  // ── State ──
  const [stores, setStores] = useState<Store[]>([]);
  const [selectedStoreId, setSelectedStoreId] = useState<string>('');
  const [currentWeekStart, setCurrentWeekStart] = useState<Date>(() =>
    startOfWeek(getBusinessToday(), { weekStartsOn: 1 })
  );
  const [selectedDay, setSelectedDay] = useState<Date>(() => getBusinessToday());
  const [activeShift, setActiveShift] = useState<'AM' | 'PM'>(() => getCurrentShiftLA());
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [copyingMode, setCopyingMode] = useState<null | 'prev_day' | 'prev_week'>(null);
  const [copyingAll, setCopyingAll] = useState(false);
  const [copyMenuOpen, setCopyMenuOpen] = useState(false);
  const copyMenuRef = useRef<HTMLDivElement | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<{
    tone: 'success' | 'info' | 'error';
    title: string;
    subtitle?: string;
    otherShiftNames?: string[];
    offDutyNames?: string[];
    inactiveNames?: string[];
  } | null>(null);
  const [confirmingAbsentEmpId, setConfirmingAbsentEmpId] = useState<string | null>(null);

  const [employees, setEmployees] = useState<Employee[]>([]);
  const [shifts, setShifts] = useState<ShiftRecord[]>([]);
  const [assignments, setAssignments] = useState<Assignment[]>([]);
  const [persistedAssignments, setPersistedAssignments] = useState<Assignment[]>([]);
  const [assignmentsRevision, setAssignmentsRevision] = useState<string | null>(null);
  const assignmentsRevisionsByShiftRef = useRef<{ ALL: string | null; AM: string | null; PM: string | null }>({
    ALL: null,
    AM: null,
    PM: null,
  });
  const [remoteUpdatePending, setRemoteUpdatePending] = useState(false);
  const [weekShiftEmpIds, setWeekShiftEmpIds] = useState<Set<string>>(new Set());
  const [positionActivities, setPositionActivities] = useState<PositionActivity[]>([]);
  const [allProcedures, setAllProcedures] = useState<Array<NonNullable<PositionActivity['operating_procedures']>>>([]);
  const [driveThruCollapsed, setDriveThruCollapsed] = useState(false);

  // ── Vista Previa de Correo / Publicación (Fase 5) ──
  const [showPublishPreviewModal, setShowPublishPreviewModal] = useState(false);
  const [publishPreviewLoading, setPublishPreviewLoading] = useState(false);
  const [publishPreviewData, setPublishPreviewData] = useState<any | null>(null);

  // ── Secuencias y candados para descartar respuestas obsoletas y serializar guardados (A15) ──
  const assignmentsReqSeqRef = useRef(0);
  const employeesReqSeqRef = useRef(0);
  const isDirtyRef = useRef(false);
  const persistedAssignmentsRef = useRef<Assignment[]>([]);
  const latestAssignmentsRef = useRef<Assignment[]>([]);
  const savingLockRef = useRef<Promise<void>>(Promise.resolve());
  const lastSelfSaveAtRef = useRef<number>(0);
  const [authExpiredBanner, setAuthExpiredBanner] = useState(false);

  // Hydrate selectedStoreId strictly AFTER auth + active stores resolve (never flash hardcoded Slauson '7' for other stores)
  useEffect(() => {
    if (authLoading || stores.length === 0) return;

    const findMatchingStore = (candidate: string | number | null | undefined): Store | undefined => {
      if (candidate === null || candidate === undefined) return undefined;
      const needle = String(candidate).trim();
      if (!needle) return undefined;
      return stores.find((s) => String(s.id) === needle || String(s.external_id) === needle);
    };

    if (STORE_BOUND_ROLES.includes(userRole)) {
      const userOwnMatch =
        findMatchingStore(user?.store_id) ||
        (Array.isArray(user?.store_ids)
          ? user!.store_ids.map((id) => findMatchingStore(id)).find(Boolean)
          : undefined);
      if (userOwnMatch && String(userOwnMatch.id) !== selectedStoreId) {
        setSelectedStoreId(String(userOwnMatch.id));
      } else if (!userOwnMatch) {
        setLoading(false);
      }
      return;
    }

    // Global roles (admin, supervisor): respect valid current selection, URL ?store_id= bookmark, saved localStorage, user.store_id, or first active store
    if (selectedStoreId && findMatchingStore(selectedStoreId)) return;

    let urlStoreId: string | null = null;
    let savedId: string | null = null;
    if (typeof window !== 'undefined') {
      try {
        urlStoreId = new URLSearchParams(window.location.search).get('store_id');
        savedId = localStorage.getItem('actividades_store_id');
      } catch {}
    }
    const resolved =
      findMatchingStore(urlStoreId) ||
      findMatchingStore(savedId) ||
      findMatchingStore(user?.store_id) ||
      stores[0];
    if (resolved) {
      setSelectedStoreId(String(resolved.id));
    }
  }, [authLoading, stores, user?.store_id, user?.store_ids, userRole, selectedStoreId]);

  // ── Visual Board & 24/7 Kiosk States ──
  const [showVisualBoard, setShowVisualBoard] = useState(false);
  const [isKioskLocked, setIsKioskLocked] = useState(false);
  const [kioskHydrated, setKioskHydrated] = useState(false);
  const [pinModalOpen, setPinModalOpen] = useState(false);
  const pendingPinActionRef = useRef<
    | { type: 'exit_board' }
    | { type: 'unlock_kiosk' }
    | { type: 'change_person' }
    | { type: 'remove_single'; targetKey: string; group: string }
    | { type: 'mark_absent_all'; employeeId: string }
    | null
  >(null);
  const boardPortalRef = useRef<HTMLDivElement | null>(null);
  const [selectedSlotForCard, setSelectedSlotForCard] = useState<{ label: string; assignee: any; stationKey?: string } | null>(null);
  const [selectedEmployeeCard, setSelectedEmployeeCard] = useState<Employee | null>(null);
  const [isReassigning, setIsReassigning] = useState(false);
  const [boardAutoSaveError, setBoardAutoSaveError] = useState<string | null>(null);
  const boardAutoSaveErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showBoardAutoSaveError = useCallback((msg: string) => {
    setBoardAutoSaveError(msg);
    if (boardAutoSaveErrorTimerRef.current) {
      clearTimeout(boardAutoSaveErrorTimerRef.current);
    }
    boardAutoSaveErrorTimerRef.current = setTimeout(() => {
      setBoardAutoSaveError(null);
      boardAutoSaveErrorTimerRef.current = null;
    }, 6500);
  }, []);

  useEffect(() => {
    return () => {
      if (boardAutoSaveErrorTimerRef.current) {
        clearTimeout(boardAutoSaveErrorTimerRef.current);
      }
    };
  }, []);
  const activitiesScrollRef = useRef<HTMLDivElement | null>(null);
  const [canScrollDownActivities, setCanScrollDownActivities] = useState(false);
  const [boardActivitiesZoom, setBoardActivitiesZoom] = useState<number>(1);
  const [expandedBoardActivityIndex, setExpandedBoardActivityIndex] = useState<number | null>(null);
  const pinchStartDistRef = useRef<number | null>(null);
  const pinchStartZoomRef = useRef<number>(1);

  useEffect(() => {
    setBoardActivitiesZoom(1);
    setExpandedBoardActivityIndex(null);
    setConfirmingAbsentEmpId(null);
    pinchStartDistRef.current = null;
  }, [selectedSlotForCard?.stationKey, selectedSlotForCard?.label]);

  useEffect(() => {
    if (!confirmingAbsentEmpId) return;
    const t = window.setTimeout(() => setConfirmingAbsentEmpId(null), 5000);
    return () => window.clearTimeout(t);
  }, [confirmingAbsentEmpId]);

  useEffect(() => {
    if (!copyMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (copyMenuRef.current && !copyMenuRef.current.contains(e.target as Node)) {
        setCopyMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCopyMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [copyMenuOpen]);

  const handleActivitiesTouchStart = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      if (e.touches.length === 2) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        pinchStartDistRef.current = Math.hypot(dx, dy);
        pinchStartZoomRef.current = boardActivitiesZoom;
      }
    },
    [boardActivitiesZoom]
  );

  const handleActivitiesTouchMove = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 2 && pinchStartDistRef.current && pinchStartDistRef.current > 10) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.hypot(dx, dy);
      const scaleRatio = dist / pinchStartDistRef.current;
      const nextZoom = Math.min(2.5, Math.max(1, Number((pinchStartZoomRef.current * scaleRatio).toFixed(2))));
      setBoardActivitiesZoom(nextZoom);
    }
  }, []);

  const handleActivitiesTouchEnd = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length < 2) {
      pinchStartDistRef.current = null;
    }
  }, []);

  const handleActivitiesWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.15 : -0.15;
      setBoardActivitiesZoom((prev) => Math.min(2.5, Math.max(1, Number((prev + delta).toFixed(2)))));
    }
  }, []);

  const checkActivitiesScroll = useCallback(() => {
    const el = activitiesScrollRef.current;
    if (!el) {
      setCanScrollDownActivities(false);
      return;
    }
    setCanScrollDownActivities(el.scrollHeight - el.scrollTop - el.clientHeight > 12);
  }, []);

  useEffect(() => {
    if (!selectedSlotForCard || isReassigning) {
      setCanScrollDownActivities(false);
      return;
    }
    const t1 = window.setTimeout(checkActivitiesScroll, 50);
    const t2 = window.setTimeout(checkActivitiesScroll, 220);
    window.addEventListener('resize', checkActivitiesScroll);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && activitiesScrollRef.current) {
      ro = new ResizeObserver(() => checkActivitiesScroll());
      ro.observe(activitiesScrollRef.current);
      if (activitiesScrollRef.current.firstElementChild) {
        ro.observe(activitiesScrollRef.current.firstElementChild);
      }
    }
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.removeEventListener('resize', checkActivitiesScroll);
      if (ro) ro.disconnect();
    };
  }, [selectedSlotForCard, isReassigning, activeShift, selectedDay, positionActivities, assignments, boardActivitiesZoom, checkActivitiesScroll]);

  // ── Auto-Reconfiguración 24/7 + Resync Silencioso (sin modal bloqueante) ──
  const [liveNow, setLiveNow] = useState<Date>(() => new Date());
  const [lastLiveSyncAt, setLastLiveSyncAt] = useState<Date | null>(null);
  const [realtimeConnected, setRealtimeConnected] = useState(false);
  const realtimeSubscribedRef = useRef(false);
  const silentResyncRunningRef = useRef(false);
  const silentResyncHandlerRef = useRef<(() => Promise<void>) | null>(null);
  const lastInteractionAtRef = useRef<number>(Date.now());
  const lastBusinessDateRef = useRef<string>(formatDateISO(getBusinessToday()));
  const lastAutoShiftRef = useRef<'AM' | 'PM'>(getCurrentShiftLA());

  // ── Fullscreen Nativo Unificado (lib/tablet-fullscreen.ts — siempre sobre documentElement para que los Portales de PIN/detalle nunca queden ocultos) ──
  const tabletFullscreen = useTabletFullscreen({
    autoEnterOnStandalone: false,
    autoLockOnTouchTablet: false,
    requirePinToExit: showVisualBoard && isKioskLocked,
    onExitAttempt: () => {
      pendingPinActionRef.current = { type: 'exit_board' };
      setPinModalOpen(true);
    },
  });
  const retryNativeFullscreenRef = useRef(tabletFullscreen.retryNativeFullscreen);
  useEffect(() => {
    retryNativeFullscreenRef.current = tabletFullscreen.retryNativeFullscreen;
  }, [tabletFullscreen.retryNativeFullscreen]);

  // Persist & restore showVisualBoard / kiosk lock across Vercel auto-reloads (SystemUpdateDetector.tsx)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const urlKiosk = params.get('kiosk') === '1';
    const urlBoard = params.get('board') === '1' || params.get('fullscreen') === '1';
    let savedBoard = false;
    let rawSavedLock: string | null = null;
    try {
      savedBoard =
        localStorage.getItem(KIOSK_BOARD_STORAGE_KEY) === '1' ||
        sessionStorage.getItem(KIOSK_BOARD_STORAGE_KEY) === '1';
      rawSavedLock =
        localStorage.getItem(KIOSK_LOCK_STORAGE_KEY) ??
        sessionStorage.getItem(KIOSK_LOCK_STORAGE_KEY);
    } catch {}

    if (urlKiosk) {
      setShowVisualBoard(true);
      setIsKioskLocked(true);
      // Arm tabletFullscreen immediately so Escape / Android Back popstate lock and first-tap auto-heal are active right after boot/auto-reload
      retryNativeFullscreenRef.current(true);
    } else if (urlBoard || savedBoard) {
      setShowVisualBoard(true);
      // En tabletas táctiles blindar automáticamente con Candado Kiosco (anti-gesto Atrás Android),
      // respetando únicamente un desbloqueo manual reciente con PIN ('0') mientras el tablero sigue abierto.
      if (rawSavedLock === '1' || (rawSavedLock !== '0' && isTouchTabletDevice())) {
        setIsKioskLocked(true);
      }
      retryNativeFullscreenRef.current(true);
    }
    setKioskHydrated(true);
  }, []);

  useEffect(() => {
    if (!kioskHydrated || typeof window === 'undefined') return;
    try {
      if (showVisualBoard) {
        localStorage.setItem(KIOSK_BOARD_STORAGE_KEY, '1');
        sessionStorage.setItem(KIOSK_BOARD_STORAGE_KEY, '1');
        const lockVal = isKioskLocked ? '1' : '0';
        localStorage.setItem(KIOSK_LOCK_STORAGE_KEY, lockVal);
        sessionStorage.setItem(KIOSK_LOCK_STORAGE_KEY, lockVal);
      } else {
        localStorage.removeItem(KIOSK_BOARD_STORAGE_KEY);
        sessionStorage.removeItem(KIOSK_BOARD_STORAGE_KEY);
        localStorage.removeItem(KIOSK_LOCK_STORAGE_KEY);
        sessionStorage.removeItem(KIOSK_LOCK_STORAGE_KEY);
      }
    } catch {}

    try {
      const url = new URL(window.location.href);
      if (showVisualBoard) {
        if (isKioskLocked) {
          url.searchParams.set('kiosk', '1');
          url.searchParams.delete('board');
        } else {
          url.searchParams.set('board', '1');
          url.searchParams.delete('kiosk');
        }
      } else {
        url.searchParams.delete('board');
        url.searchParams.delete('kiosk');
        url.searchParams.delete('fullscreen');
      }
      if (url.toString() !== window.location.href) {
        window.history.replaceState(window.history.state, '', url.toString());
        window.dispatchEvent(new Event('teg-fullscreen-change'));
      }
    } catch {}
  }, [kioskHydrated, showVisualBoard, isKioskLocked]);

  // On desktop PC (non-locked), pressing ESC exits native fullscreen and closes showVisualBoard cleanly
  const prevTabletFsRef = useRef(false);
  useEffect(() => {
    if (prevTabletFsRef.current && !tabletFullscreen.isFullscreen && showVisualBoard && !isKioskLocked) {
      setShowVisualBoard(false);
      setSelectedSlotForCard(null);
      setSelectedEmployeeCard(null);
      setIsReassigning(false);
    }
    prevTabletFsRef.current = tabletFullscreen.isFullscreen;
  }, [tabletFullscreen.isFullscreen, showVisualBoard, isKioskLocked]);

  // ── Wake Lock 24/7: Prevenir que la tableta se duerma (con respaldo de video silencioso) ──
  const wakeLock = useWakeLock(true);
  const isScreenAwake = wakeLock.isActive;

  // Rastrear actividad del usuario para auto-retorno a Hoy/Turno (10 min) y resync silencioso (3 horas)
  useEffect(() => {
    const markInteraction = () => {
      lastInteractionAtRef.current = Date.now();
    };
    window.addEventListener('pointerdown', markInteraction, { passive: true });
    window.addEventListener('keydown', markInteraction, { passive: true });
    window.addEventListener('touchstart', markInteraction, { passive: true });
    window.addEventListener('wheel', markInteraction, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', markInteraction);
      window.removeEventListener('keydown', markInteraction);
      window.removeEventListener('touchstart', markInteraction);
      window.removeEventListener('wheel', markInteraction);
    };
  }, []);

  // Limpieza automática de cachés obsoletas cada 15 min SIN forzar token_refresh en DB (force: false)
  useEffect(() => {
    void purgeTabletStaleCaches({ force: false });
    const cacheInterval = setInterval(() => {
      void purgeTabletStaleCaches({ force: false });
    }, 15 * 60 * 1000);
    return () => clearInterval(cacheInterval);
  }, []);

  // Centinela cada 15s: reloj en vivo; auto-avance de fecha/turno y auto-retorno EXCLUSIVOS del modo Tablero Kiosco (showVisualBoard)
  useEffect(() => {
    const SILENT_RESYNC_IDLE_MS = 3 * 60 * 60 * 1000; // 3 horas -> resync silencioso sin modal bloqueante
    const IDLE_RETURN_BOARD_MS = 10 * 60 * 1000; // 10 minutos SOLO en modo Tablero Kiosco

    const timer = setInterval(() => {
      setLiveNow(new Date());
      const todayBDate = getBusinessToday();
      const todayBDateStr = formatDateISO(todayBDate);
      const currentShiftNow = getCurrentShiftLA();
      const idleMs = Date.now() - lastInteractionAtRef.current;

      if (!showVisualBoard) {
        lastBusinessDateRef.current = todayBDateStr;
        lastAutoShiftRef.current = currentShiftNow;
        return;
      }

      // Caso 1: Cruce de 6:00 AM en California (Nuevo Día Laboral)
      if (lastBusinessDateRef.current && lastBusinessDateRef.current !== todayBDateStr) {
        if (!isDirtyRef.current) {
          lastBusinessDateRef.current = todayBDateStr;
          lastAutoShiftRef.current = currentShiftNow;
          setCurrentWeekStart(startOfWeek(todayBDate, { weekStartsOn: 1 }));
          setSelectedDay(todayBDate);
          setActiveShift(currentShiftNow);
          setSelectedSlotForCard(null);
          setSelectedEmployeeCard(null);
          setIsReassigning(false);
          void purgeTabletStaleCaches({ force: false });
        }
      } else if (lastAutoShiftRef.current !== currentShiftNow) {
        // Caso 2: Cruce automático de turno (5:00 PM -> AM a PM)
        lastAutoShiftRef.current = currentShiftNow;
        if (!isDirtyRef.current) {
          setActiveShift(currentShiftNow);
          setSelectedSlotForCard(null);
          setSelectedEmployeeCard(null);
          setIsReassigning(false);
        }
      } else {
        lastBusinessDateRef.current = todayBDateStr;
        // Caso 3: Retorno automático tras 10 min de inactividad en modo Tablero Kiosco
        const viewedDateStr = formatDateISO(selectedDay);
        if (
          !isDirtyRef.current &&
          (viewedDateStr !== todayBDateStr || activeShift !== currentShiftNow) &&
          idleMs >= IDLE_RETURN_BOARD_MS
        ) {
          setCurrentWeekStart(startOfWeek(todayBDate, { weekStartsOn: 1 }));
          setSelectedDay(todayBDate);
          setActiveShift(currentShiftNow);
          setSelectedSlotForCard(null);
          setSelectedEmployeeCard(null);
          setIsReassigning(false);
        }
      }

      // Caso 4: Tras 3 horas sin toques en Tablero, ejecutar resync silencioso en segundo plano (sin tapar la pantalla)
      if (idleMs >= SILENT_RESYNC_IDLE_MS && !silentResyncRunningRef.current) {
        lastInteractionAtRef.current = Date.now();
        void silentResyncHandlerRef.current?.();
      }
    }, 15_000);

    return () => clearInterval(timer);
  }, [selectedDay, activeShift, showVisualBoard]);

  // ── Derived ──
  const selectedStore = useMemo(() => {
    return stores.find(
      (s) => String(s.id) === String(selectedStoreId) || String(s.external_id) === String(selectedStoreId)
    );
  }, [stores, selectedStoreId]);

  const selectedStoreGuid = useMemo(() => {
    return selectedStore?.external_id || '';
  }, [selectedStore]);

  const selectedDateStr = useMemo(() => formatDateISO(selectedDay), [selectedDay]);
  const todayBusinessDateStr = useMemo(() => formatDateISO(getBusinessToday()), [liveNow]);
  const isViewingPastDate = selectedDateStr < todayBusinessDateStr;

  useEffect(() => {
    persistedAssignmentsRef.current = persistedAssignments;
  }, [persistedAssignments]);

  useEffect(() => {
    latestAssignmentsRef.current = assignments;
  }, [assignments]);

  // Calcular desfases horarios por tienda y día de la semana (A01, A02, A03)
  const storeOffsets: StoreOffsets = useMemo(() => {
    if (!selectedStore) return { openingOffsetMinutes: 0, closingOffsetMinutes: 0, isValidConfig: false };
    return calculateStoreOffsetsForDate(selectedStore, selectedDateStr);
  }, [selectedStore, selectedDateStr]);

  const serializeShiftSlice = useCallback(
    (list: Assignment[], dateStr: string, shift: 'AM' | 'PM') =>
      list
        .map((a) => ({
          ...a,
          sub_position: normalizeAssignmentSubPosition(a.main_station, a.sub_position, 'AM'),
        }))
        .filter(
          (a) =>
            a.assignment_date === dateStr &&
            a.sub_position?.endsWith(`_${shift}`) &&
            Boolean(a.employee_id)
        )
        .map((a) => `${a.sub_position}:${a.employee_id}:${a.main_station || ''}:${(a.tasks || []).join(',')}`)
        .sort()
        .join('|'),
    []
  );

  // Detectar si existen cambios locales sin guardar en AM o PM del día seleccionado (evitando perder AM al cambiar a PM)
  const isAmDirty = useMemo(
    () =>
      serializeShiftSlice(assignments, selectedDateStr, 'AM') !==
      serializeShiftSlice(persistedAssignments, selectedDateStr, 'AM'),
    [assignments, persistedAssignments, selectedDateStr, serializeShiftSlice]
  );

  const isPmDirty = useMemo(
    () =>
      serializeShiftSlice(assignments, selectedDateStr, 'PM') !==
      serializeShiftSlice(persistedAssignments, selectedDateStr, 'PM'),
    [assignments, persistedAssignments, selectedDateStr, serializeShiftSlice]
  );

  const isDirty = isAmDirty || isPmDirty;

  useEffect(() => {
    isDirtyRef.current = isDirty;
  }, [isDirty]);

  // Advertir antes de cerrar la pestaña del navegador si hay cambios sin guardar
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (isDirtyRef.current) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  // has_drive_thru siempre deriva en modo solo lectura desde stores.has_drive_thru (fuente única de verdad)
  const hasDriveThru = useMemo(() => isConfirmedStoreDriveThru(selectedStore), [selectedStore]);

  const weekDays = useMemo(() => {
    return Array.from({ length: 7 }, (_, i) => addDays(currentWeekStart, i));
  }, [currentWeekStart]);

  const weekRangeLabel = useMemo(() => {
    const start = currentWeekStart;
    const end = addDays(start, 6);
    return `${format(start, 'MMM d', { locale })} - ${format(end, 'MMM d, yyyy', { locale })}`;
  }, [currentWeekStart, locale]);

  const dayAllShifts = useMemo(() => {
    return shifts.filter((s) => s.shift_date === selectedDateStr);
  }, [shifts, selectedDateStr]);

  // Filtrar turnos por traslape real de intervalo con el periodo AM o PM (A06)
  // AM window: 06:00 - 16:59 | PM window: 17:00 - 05:59 (día siguiente)
  const todayShifts = useMemo(() => {
    return dayAllShifts.filter((s) => doesShiftOverlapPeriod(s.start_time, s.end_time, activeShift));
  }, [dayAllShifts, activeShift]);

  // Build roster of employees for the active shift
  const roster = useMemo(() => {
    return todayShifts.map((s) => {
      const emp = employees.find((e) => String(e.id) === String(s.employee_id));
      const isAssigned = assignments.some(
        (a) =>
          a.assignment_date === selectedDateStr &&
          String(a.employee_id) === String(s.employee_id) &&
          a.sub_position?.endsWith(`_${activeShift}`)
      );
      return {
        shift: s,
        employee: emp,
        isAbsent: s.is_callback === true,
        isAssigned,
      };
    });
  }, [todayShifts, employees, assignments, selectedDateStr, activeShift]);

  // Unique employees scheduled in the active shift today (unfiltered by sidebar searchQuery so station <select> options never vanish)
  const scheduledActiveEmployees = useMemo(() => {
    const seen = new Set<string>();
    const list: Employee[] = [];
    for (const r of roster) {
      if (r.isAbsent || !r.employee) continue;
      const idStr = String(r.employee.id);
      if (seen.has(idStr)) continue;
      seen.add(idStr);
      list.push(r.employee);
    }
    return list;
  }, [roster]);

  const availableIdsSet = useMemo(() => {
    return new Set(scheduledActiveEmployees.map((e) => String(e.id)));
  }, [scheduledActiveEmployees]);

  // Split roster for left sidebar: available (not callback) vs absent (callback)
  const availableRoster = useMemo(() => {
    let list = roster.filter((r) => !r.isAbsent && r.employee);
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      list = list.filter((r) => {
        const name = getDisplayName(r.employee!).toLowerCase();
        return name.includes(q);
      });
    }
    return list;
  }, [roster, searchQuery]);

  const absentRoster = useMemo(() => {
    return roster.filter((r) => r.isAbsent && r.employee);
  }, [roster]);

  // Employees with a shift TODAY in the opposite shift (PM when viewing AM, AM when viewing PM, or callback today)
  const otherShiftEmployees = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ employee: Employee; shift: ShiftRecord; isCallback: boolean }> = [];
    for (const s of dayAllShifts) {
      const empId = String(s.employee_id);
      if (availableIdsSet.has(empId) || seen.has(empId)) continue;
      const emp = employees.find((e) => String(e.id) === empId);
      if (!emp || emp.deleted) continue;
      seen.add(empId);
      list.push({
        employee: emp,
        shift: s,
        isCallback: s.is_callback === true,
      });
    }
    return list.sort((a, b) => getDisplayName(a.employee).localeCompare(getDisplayName(b.employee)));
  }, [dayAllShifts, availableIdsSet, employees]);

  // All remaining active store employees (!e.deleted) not in availableIdsSet nor otherShiftEmployees (no weekShiftEmpIds truncation gate)
  const offDutyEmployees = useMemo(() => {
    const otherIds = new Set(otherShiftEmployees.map((item) => String(item.employee.id)));
    return employees
      .filter(
        (e) =>
          !e.deleted &&
          !availableIdsSet.has(String(e.id)) &&
          !otherIds.has(String(e.id))
      )
      .sort((a, b) => getDisplayName(a).localeCompare(getDisplayName(b)));
  }, [employees, availableIdsSet, otherShiftEmployees]);

  const allSelectableOptionIds = useMemo(() => {
    const ids = new Set<string>(availableIdsSet);
    for (const item of otherShiftEmployees) ids.add(String(item.employee.id));
    for (const emp of offDutyEmployees) ids.add(String(emp.id));
    return ids;
  }, [availableIdsSet, otherShiftEmployees, offDutyEmployees]);

  // Build assignment map: sub_position -> Assignment
  const assignmentMap = useMemo(() => {
    const map: Record<string, Assignment> = {};
    assignments
      .filter(
        (a) =>
          a.assignment_date === selectedDateStr &&
          a.sub_position?.endsWith(`_${activeShift}`)
      )
      .forEach((a) => {
        map[a.sub_position] = a;
      });
    return map;
  }, [assignments, selectedDateStr, activeShift]);

  // Helper para obtener la hora efectiva ya resuelta por `resolveStationActivities` (sin doble offset)
  const getAdjustedProcTime = useCallback(
    (proc?: PositionActivity['operating_procedures'] | null): string => {
      if (!proc) return '';
      return String(proc.start_time || '').trim();
    },
    []
  );

  const approvedPositionActivities = useMemo(() => {
    return filterApprovedPositionActivities(positionActivities);
  }, [positionActivities]);

  // Activity map: station -> activities[] resueltas con el motor compartido `resolveStationActivities` (Hallazgo 6)
  const activityMap = useMemo(() => {
    const map: Record<string, PositionActivity[]> = {};
    const allSectionStations = SECTIONS.flatMap((s) => s.stations);
    const storeContext = selectedStore
      ? { ...selectedStore, has_drive_thru: hasDriveThru }
      : { has_drive_thru: hasDriveThru };

    const procById = new Map<string, NonNullable<PositionActivity['operating_procedures']>>();
    for (const proc of allProcedures) {
      if (proc?.id) {
        procById.set(proc.id, proc);
      }
    }
    for (const pa of approvedPositionActivities) {
      if (pa.operating_procedures?.id && !procById.has(pa.operating_procedures.id)) {
        procById.set(pa.operating_procedures.id, pa.operating_procedures);
      }
    }
    const catalogProcs = Array.from(procById.values());

    for (const stationName of allSectionStations) {
      const subPos = `${stationName}_${activeShift}`;
      const assigned = assignmentMap[subPos];
      const empShift = assigned?.employee_id
        ? todayShifts.find(
            (s) =>
              String(s.employee_id) === String(assigned.employee_id) &&
              !s.is_callback
          )
        : undefined;

      // En las tarjetas por estación de un turno (AM o PM), SIEMPRE se deben mostrar
      // todas las actividades configuradas para esa estación en ese turno (`enforceShiftWindow: false`),
      // igual que en `/api/notifications/publish-schedule` y `/api/schedule/calendar`.
      const resolvedItems = resolveStationActivities({
        mainStation: stationName,
        subPosition: subPos,
        shift: activeShift,
        businessDateStr: selectedDateStr,
        store: storeContext,
        procedures: catalogProcs as any,
        positionActivities: approvedPositionActivities as any,
        legacyTasks: assigned?.tasks || null,
        storeOffsets,
        shiftStartTime: empShift?.start_time || null,
        shiftEndTime: empShift?.end_time || null,
        enforceShiftWindow: false,
      });

      map[stationName] = resolvedItems.map((item) => {
        const rawProc = item.activity_id ? procById.get(item.activity_id) : undefined;
        return {
          id: item.occurrence_key,
          position_key: stationName,
          shift: item.shift,
          activity_id: item.activity_id || item.occurrence_key,
          frequency: item.frequency,
          store_model: item.store_model,
          sort_order: item.order_index ?? 9999,
          operating_procedures: {
            id: item.activity_id || item.occurrence_key,
            activity: item.title,
            start_time: item.effective_start_time || '',
            duration_minutes: item.duration_minutes ?? rawProc?.duration_minutes ?? 15,
            shift_type: item.category,
            shift: item.shift,
            frequency: item.frequency,
            role: rawProc?.role || 'STAFF',
            store_model: item.store_model,
            description: sanitizeUnsafeProcedureDescription(item.description),
            overrides: rawProc?.overrides || null,
          },
        };
      });
    }

    return map;
  }, [
    allProcedures,
    approvedPositionActivities,
    activeShift,
    selectedDateStr,
    hasDriveThru,
    selectedStore,
    storeOffsets,
    assignmentMap,
    todayShifts,
  ]);

  // ── Data Fetching con protección contra condiciones de carrera (A15) ──
  const fetchStores = useCallback(async () => {
    try {
      const { data, error } = await supabase
        .from('stores')
        .select('id, name, external_id, opening_time, closing_time, weekly_hours, has_drive_thru')
        .eq('is_active', true)
        .order('name');
      if (error) {
        console.error('[fetchStores] Error loading active stores:', error);
        setLoading(false);
        return;
      }
      if (Array.isArray(data) && data.length > 0) {
        setStores(sortStoresAlphabetically(data as Store[], (s) => s.name));
      } else {
        setLoading(false);
      }
    } catch (err) {
      console.error('[fetchStores] Unexpected error loading stores:', err);
      setLoading(false);
    }
  }, []);

  const fetchWithTabletAuth = useCallback(
    async (url: string, init?: RequestInit): Promise<Response> => {
      const buildInit = (): RequestInit => ({
        ...init,
        cache: 'no-store',
        credentials: 'include',
        headers: {
          ...getTabletNoCacheHeaders(),
          ...(init?.headers || {}),
        },
      });
      let res = await fetch(url, buildInit());
      if (res.status === 401) {
        const refreshed = await ensureFreshTabletAuth(true).catch(() => null);
        if (refreshed) {
          res = await fetch(url, buildInit());
        }
        if (res.status === 401) {
          // Only hard-logout if server explicitly signals a revoked/blocked device;
          // on transient 401/522 hiccups keep the 24/7 kitchen display intact with banner.
          const errBody = await res.clone().json().catch(() => null);
          setAuthExpiredBanner(true);
          if (errBody?.revoked && typeof window !== 'undefined') {
            clearClientAuthSession({ reason: 'session_revoked', broadcast: false });
            window.location.replace('/login');
          }
        } else if (res.ok) {
          setAuthExpiredBanner(false);
        }
      } else if (res.ok) {
        setAuthExpiredBanner(false);
      }
      return res;
    },
    []
  );

  // Hidrata nómina completa + turnos del día + week_shift_employee_ids desde el servidor autenticado (cero supabase.from('shifts') cliente)
  const fetchEmployees = useCallback(
    async (overrideDateStr?: string, overrideStoreGuid?: string, signal?: AbortSignal) => {
      const targetStoreGuid = overrideStoreGuid || selectedStoreGuid;
      const targetDateStr = overrideDateStr || selectedDateStr;
      if (!targetStoreGuid || !targetDateStr) return;
      const seq = ++employeesReqSeqRef.current;
      try {
        const res = await fetchWithTabletAuth(
          `/api/roles/employees?store_id=${encodeURIComponent(targetStoreGuid)}&date=${encodeURIComponent(targetDateStr)}&reference_date=${encodeURIComponent(targetDateStr)}&include_shifts=1`,
          signal ? { signal } : undefined
        );
        if (!res.ok) {
          console.error(`[fetchEmployees] HTTP ${res.status}:`, await res.text());
          return;
        }
        const data = await res.json();
        if (seq !== employeesReqSeqRef.current) return;
        if (Array.isArray(data)) {
          setEmployees(data as Employee[]);
          setLastLiveSyncAt(new Date());
          return;
        }
        if (data && typeof data === 'object') {
          if (Array.isArray(data.employees)) {
            setEmployees(data.employees as Employee[]);
          }
          if (Array.isArray(data.shifts)) {
            setShifts(data.shifts as ShiftRecord[]);
          }
          if (Array.isArray(data.week_shift_employee_ids)) {
            setWeekShiftEmpIds(
              new Set(data.week_shift_employee_ids.map((id: unknown) => String(id)))
            );
          }
          setLastLiveSyncAt(new Date());
        }
      } catch (err: any) {
        if (err?.name === 'AbortError') return;
        console.error('[fetchEmployees] Error fetching scoped store employees & shifts:', err);
      }
    },
    [selectedStoreGuid, selectedDateStr, fetchWithTabletAuth]
  );

  const fetchAssignments = useCallback(
    async (options?: {
      forceOverwrite?: boolean;
      overrideDateStr?: string;
      overrideStoreGuid?: string;
      fromBackgroundSync?: boolean;
      signal?: AbortSignal;
    }) => {
      const targetStoreGuid = options?.overrideStoreGuid || selectedStoreGuid;
      const targetDateStr = options?.overrideDateStr || selectedDateStr;
      if (!targetStoreGuid || !targetDateStr) return;
      const seq = ++assignmentsReqSeqRef.current;
      try {
        const res = await fetchWithTabletAuth(
          `/api/roles?store_id=${encodeURIComponent(targetStoreGuid)}&start_date=${encodeURIComponent(targetDateStr)}&end_date=${encodeURIComponent(targetDateStr)}&include_meta=1`,
          options?.signal ? { signal: options.signal } : undefined
        );
        if (!res.ok) {
          console.error(`[fetchAssignments] HTTP ${res.status}:`, await res.text());
          return;
        }
        const data = await res.json();
        if (seq !== assignmentsReqSeqRef.current) return;

        const rawFetchedList: Assignment[] = Array.isArray(data)
          ? data
          : Array.isArray(data?.assignments)
          ? data.assignments
          : Array.isArray(data?.data)
          ? data.data
          : [];
        const fetchedList: Assignment[] = rawFetchedList.map((a) => ({
          ...a,
          sub_position: normalizeAssignmentSubPosition(a.main_station, a.sub_position, 'AM'),
        }));
        const fetchedRev: string | null =
          !Array.isArray(data) && typeof data?.revision === 'string' ? data.revision : null;

        persistedAssignmentsRef.current = fetchedList;
        setPersistedAssignments(fetchedList);
        if (fetchedRev) {
          setAssignmentsRevision(fetchedRev);
          assignmentsRevisionsByShiftRef.current = {
            ALL: fetchedRev,
            AM: typeof data?.revisions?.AM === 'string' ? data.revisions.AM : fetchedRev,
            PM: typeof data?.revisions?.PM === 'string' ? data.revisions.PM : fetchedRev,
          };
        }
        setLastLiveSyncAt(new Date());

        // Si el manager tiene cambios locales sin guardar y es un refresco de fondo (Realtime/heartbeat),
        // NO sobrescribir su borrador local (A14). Ignorar eco inmediato de nuestro propio guardado.
        if (!options?.forceOverwrite && isDirtyRef.current) {
          if (options?.fromBackgroundSync && Date.now() - lastSelfSaveAtRef.current < 3000) {
            return;
          }
          setRemoteUpdatePending(true);
          return;
        }

        latestAssignmentsRef.current = fetchedList;
        setAssignments(fetchedList);
        setRemoteUpdatePending(false);
      } catch (err: any) {
        if (err?.name === 'AbortError') return;
        console.error('Error fetching assignments:', err);
      }
    },
    [selectedStoreGuid, selectedDateStr, fetchWithTabletAuth]
  );

  const fetchPositionActivities = useCallback(async () => {
    try {
      const [paRes, procRes] = await Promise.all([
        fetchWithTabletAuth('/api/roles/activities'),
        fetchWithTabletAuth('/api/procedimientos'),
      ]);
      if (paRes.ok) {
        const data = await paRes.json();
        if (Array.isArray(data)) {
          setPositionActivities(data as PositionActivity[]);
        }
      } else {
        console.error(`[fetchPositionActivities] HTTP ${paRes.status}:`, await paRes.text());
      }
      if (procRes.ok) {
        const procJson = await procRes.json();
        const procList = extractCatalogProceduresPayload<NonNullable<PositionActivity['operating_procedures']>>(procJson);
        if (procList !== null) {
          setAllProcedures(procList);
        }
      } else {
        console.error(`[fetchPositionActivities] /api/procedimientos HTTP ${procRes.status}`);
      }
    } catch (err) {
      console.error('Error fetching position activities:', err);
    }
  }, [fetchWithTabletAuth]);

  // ── Initial load ──
  useEffect(() => {
    fetchStores();
    fetchPositionActivities();
  }, [fetchStores, fetchPositionActivities]);

  // Stable refs so day navigation never tears down/recreates the store Realtime WebSocket channel
  const fetchAssignmentsRef = useRef(fetchAssignments);
  const fetchEmployeesRef = useRef(fetchEmployees);
  const fetchPositionActivitiesRef = useRef(fetchPositionActivities);
  useEffect(() => {
    fetchAssignmentsRef.current = fetchAssignments;
    fetchEmployeesRef.current = fetchEmployees;
    fetchPositionActivitiesRef.current = fetchPositionActivities;
  }, [fetchAssignments, fetchEmployees, fetchPositionActivities]);

  // ── Supabase Realtime Subscription (Store-Filtered, Decoupled per Table & ci_small-Safe Backoff) ──
  useEffect(() => {
    if (!selectedStoreGuid) return;

    let assignmentsTimer: ReturnType<typeof setTimeout> | null = null;
    let shiftsTimer: ReturnType<typeof setTimeout> | null = null;
    let catalogTimer: ReturnType<typeof setTimeout> | null = null;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let pollAbort: AbortController | null = null;
    let disposed = false;
    let pollCycleCount = 0;

    const jitterMs = (minMs: number, maxMs: number) =>
      minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs));

    const scheduleAssignmentsOnly = () => {
      if (assignmentsTimer) clearTimeout(assignmentsTimer);
      assignmentsTimer = setTimeout(() => {
        if (!disposed) {
          void fetchAssignmentsRef.current({ forceOverwrite: false, fromBackgroundSync: true });
        }
      }, jitterMs(1000, 3500));
    };

    const scheduleEmployeesOnly = () => {
      if (shiftsTimer) clearTimeout(shiftsTimer);
      shiftsTimer = setTimeout(() => {
        if (!disposed) {
          void fetchEmployeesRef.current();
        }
      }, jitterMs(1200, 4000));
    };

    const scheduleCatalogOnly = () => {
      if (catalogTimer) clearTimeout(catalogTimer);
      catalogTimer = setTimeout(() => {
        if (!disposed) {
          void fetchPositionActivitiesRef.current();
        }
      }, jitterMs(1800, 4500));
    };

    const channel = supabase
      .channel(`actividades-tablero-realtime-${selectedStoreGuid}`)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'station_assignments',
        filter: `store_id=eq.${selectedStoreGuid}`,
      }, scheduleAssignmentsOnly)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'shifts',
        filter: `store_id=eq.${selectedStoreGuid}`,
      }, scheduleEmployeesOnly)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'position_activities',
      }, scheduleCatalogOnly)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'operating_procedures',
      }, scheduleCatalogOnly)
      .subscribe((status) => {
        const isSub = status === 'SUBSCRIBED';
        realtimeSubscribedRef.current = isSub;
        if (!disposed) setRealtimeConnected(isSub);
      });

    const runBackgroundPoll = async (includeEmployeesAndCatalog: boolean) => {
      if (disposed) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      pollAbort?.abort();
      pollAbort = new AbortController();
      const { signal } = pollAbort;
      await fetchAssignmentsRef.current({ forceOverwrite: false, fromBackgroundSync: true, signal });
      if (includeEmployeesAndCatalog && !disposed && !signal.aborted) {
        await fetchEmployeesRef.current(undefined, undefined, signal);
        if (!disposed && !signal.aborted) {
          await fetchPositionActivitiesRef.current();
        }
      }
    };

    const scheduleNextPoll = () => {
      if (disposed) return;
      // Dead hours (04:15–06:59 AM LA): >= 5 min; Realtime SUBSCRIBED: 5 min; Disconnected fallback: 60–90s
      const delayMs = isDeadHoursLA()
        ? jitterMs(5 * 60_000, 6 * 60_000)
        : realtimeSubscribedRef.current
          ? jitterMs(5 * 60_000, 5 * 60_000 + 25_000)
          : jitterMs(60_000, 90_000);

      pollTimer = setTimeout(async () => {
        if (disposed) return;
        pollCycleCount += 1;
        // Refresh employees & catalog alongside assignments on 5-min cycles or every 3rd fallback cycle
        const shouldRefreshExtras = realtimeSubscribedRef.current || pollCycleCount % 3 === 0;
        await runBackgroundPoll(shouldRefreshExtras);
        scheduleNextPoll();
      }, delayMs);
    };

    scheduleNextPoll();

    const handleVisibilityOrOnline = () => {
      if (disposed) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      void runBackgroundPoll(true);
    };

    document.addEventListener('visibilitychange', handleVisibilityOrOnline);
    window.addEventListener('online', handleVisibilityOrOnline);

    return () => {
      disposed = true;
      realtimeSubscribedRef.current = false;
      if (assignmentsTimer) clearTimeout(assignmentsTimer);
      if (shiftsTimer) clearTimeout(shiftsTimer);
      if (catalogTimer) clearTimeout(catalogTimer);
      if (pollTimer) clearTimeout(pollTimer);
      pollAbort?.abort();
      document.removeEventListener('visibilitychange', handleVisibilityOrOnline);
      window.removeEventListener('online', handleVisibilityOrOnline);
      supabase.removeChannel(channel);
    };
  }, [selectedStoreGuid]);

  // ── When store or date changes ──
  useEffect(() => {
    if (!selectedStoreGuid) return;
    let cancelled = false;
    const loadData = async () => {
      setLoading(true);
      await Promise.all([
        fetchAssignments({ forceOverwrite: true }),
        fetchEmployees(),
      ]);
      if (!cancelled) setLoading(false);
    };
    loadData();
    return () => {
      cancelled = true;
    };
  }, [selectedStoreGuid, selectedDateStr, fetchAssignments, fetchEmployees]);

  // ── Actions ──
  const getAssignee = useCallback((date: Date, station: string) => {
    const dateStr = formatDateISO(date);
    return assignments.find((a) => a.assignment_date === dateStr && a.sub_position === station);
  }, [assignments]);

  const handleSave = async (
    forceWithoutRevision = false,
    overrideAssignments?: Assignment[],
    options?: { silentAlert?: boolean }
  ): Promise<boolean> => {
    if (!canEditAssignments || !selectedStoreGuid) return false;
    const targetStoreGuid = selectedStoreGuid;
    const targetDateStr = selectedDateStr;
    const silentAlert = Boolean(options?.silentAlert);

    let saveSucceeded = false;

    const runSaveJob = async () => {
      setSaving(true);
      setSaveSuccess(false);

      const sourceAssignments = overrideAssignments ?? latestAssignmentsRef.current;
      const dirtyShifts = (['AM', 'PM'] as const).filter(
        (sh) =>
          serializeShiftSlice(sourceAssignments, targetDateStr, sh) !==
          serializeShiftSlice(persistedAssignmentsRef.current, targetDateStr, sh)
      );
      const shiftsToPersist: Array<'AM' | 'PM'> =
        dirtyShifts.length > 0 ? dirtyShifts : [activeShift];

      try {
        let allSucceeded = true;

        for (const shiftToSave of shiftsToPersist) {
          const currentSlice = sourceAssignments
            .map((a) => ({
              ...a,
              sub_position: normalizeAssignmentSubPosition(a.main_station, a.sub_position, 'AM'),
            }))
            .filter(
              (a) =>
                a.assignment_date === targetDateStr &&
                a.sub_position?.endsWith(`_${shiftToSave}`) &&
                Boolean(a.employee_id)
            );

          const activeScopedKeysInSlice = new Set(
            currentSlice.map(
              (a) =>
                `${normalizeText(targetStoreGuid)}|${a.assignment_date}|${normalizeText(a.sub_position || '')}`
            )
          );
          const clearedAssignments: ClearedStationAssignmentScope[] = persistedAssignmentsRef.current
            .map((a) => ({
              ...a,
              sub_position: normalizeAssignmentSubPosition(a.main_station, a.sub_position, 'AM'),
            }))
            .filter(
              (a) =>
                normalizeText(String(a.store_id || targetStoreGuid)) === normalizeText(targetStoreGuid) &&
                a.assignment_date === targetDateStr &&
                a.sub_position?.endsWith(`_${shiftToSave}`) &&
                Boolean(a.employee_id) &&
                !activeScopedKeysInSlice.has(
                  `${normalizeText(targetStoreGuid)}|${a.assignment_date}|${normalizeText(a.sub_position || '')}`
                )
            )
            .map((a) => ({
              store_id: targetStoreGuid,
              assignment_date: a.assignment_date,
              main_station: a.main_station,
              sub_position: a.sub_position,
            }));

          const payload: Record<string, any> = {
            assignments: currentSlice,
            cleared_assignments: clearedAssignments,
            store_id: targetStoreGuid,
            start_date: targetDateStr,
            end_date: targetDateStr,
            active_shift: shiftToSave,
          };

          const expectedRevForShift =
            assignmentsRevisionsByShiftRef.current[shiftToSave] ||
            assignmentsRevisionsByShiftRef.current.ALL ||
            assignmentsRevision;
          if (!forceWithoutRevision && expectedRevForShift) {
            payload.expected_revision = expectedRevForShift;
          }

          const res = await fetchWithTabletAuth('/api/roles', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({}));

          if (res.status === 409) {
            allSucceeded = false;
            if (!silentAlert) {
              // Preservar la revisión original mientras el gerente NO confirme recargar,
              // evitando que un segundo click en Guardar pise cambios concurrentes.
              const shouldReload = confirm(
                `${t('actividades.daily.conflict_reload_error')}\n\n${t('actividades.daily.conflict_reload_prompt')}`
              );
              if (shouldReload) {
                if (data?.revisions && typeof data.revisions === 'object') {
                  assignmentsRevisionsByShiftRef.current = {
                    ALL:
                      typeof data.revisions.ALL === 'string'
                        ? data.revisions.ALL
                        : assignmentsRevisionsByShiftRef.current.ALL,
                    AM:
                      typeof data.revisions.AM === 'string'
                        ? data.revisions.AM
                        : assignmentsRevisionsByShiftRef.current.AM,
                    PM:
                      typeof data.revisions.PM === 'string'
                        ? data.revisions.PM
                        : assignmentsRevisionsByShiftRef.current.PM,
                  };
                  if (typeof data.revisions.ALL === 'string') {
                    setAssignmentsRevision(data.revisions.ALL);
                  }
                }
                if (typeof data?.current_revision === 'string' && data.current_revision) {
                  assignmentsRevisionsByShiftRef.current[shiftToSave] = data.current_revision;
                }
                await fetchAssignments({ forceOverwrite: true });
              }
            }
            break;
          }

          if (res.ok && data.success) {
            lastSelfSaveAtRef.current = Date.now();
            if (typeof data.revision === 'string' && data.revision) {
              assignmentsRevisionsByShiftRef.current[shiftToSave] = data.revision;
            }
            if (data?.revisions && typeof data.revisions === 'object') {
              if (typeof data.revisions.ALL === 'string' && data.revisions.ALL) {
                assignmentsRevisionsByShiftRef.current.ALL = data.revisions.ALL;
                setAssignmentsRevision(data.revisions.ALL);
              }
              if (typeof data.revisions.AM === 'string' && data.revisions.AM) {
                assignmentsRevisionsByShiftRef.current.AM = data.revisions.AM;
              }
              if (typeof data.revisions.PM === 'string' && data.revisions.PM) {
                assignmentsRevisionsByShiftRef.current.PM = data.revisions.PM;
              }
            }
            const nextPersisted = [
              ...persistedAssignmentsRef.current.filter(
                (a) =>
                  !(
                    a.assignment_date === targetDateStr &&
                    normalizeAssignmentSubPosition(a.main_station, a.sub_position, 'AM').endsWith(
                      `_${shiftToSave}`
                    )
                  )
              ),
              ...currentSlice,
            ];
            persistedAssignmentsRef.current = nextPersisted;
            setPersistedAssignments(nextPersisted);
          } else {
            allSucceeded = false;
            if (!silentAlert) {
              alert(data.error || t('actividades.daily.save_error'));
            }
            break;
          }
        }

        if (allSucceeded) {
          saveSucceeded = true;
          setBoardAutoSaveError(null);
          setRemoteUpdatePending(false);
          setCopyFeedback(null);
          setSaveSuccess(true);
          setTimeout(() => setSaveSuccess(false), 3000);
        }
      } catch {
        saveSucceeded = false;
        if (!silentAlert) {
          alert(t('actividades.daily.save_error'));
        }
      } finally {
        setSaving(false);
      }
    };

    const nextLock = savingLockRef.current.then(runSaveJob, runSaveJob);
    savingLockRef.current = nextLock;
    await nextLock;
    return saveSucceeded;
  };

  const restoreSnapshotAfterBoardSaveFailure = useCallback(
    (previousSnapshot: Assignment[], dateStr: string) => {
      latestAssignmentsRef.current = previousSnapshot;
      setAssignments(previousSnapshot);
      const prevAmDirty =
        serializeShiftSlice(previousSnapshot, dateStr, 'AM') !==
        serializeShiftSlice(persistedAssignmentsRef.current, dateStr, 'AM');
      const prevPmDirty =
        serializeShiftSlice(previousSnapshot, dateStr, 'PM') !==
        serializeShiftSlice(persistedAssignmentsRef.current, dateStr, 'PM');
      isDirtyRef.current = prevAmDirty || prevPmDirty;
      showBoardAutoSaveError(t('actividades.board.autosave_error'));
      if (!prevAmDirty && !prevPmDirty) {
        void fetchAssignmentsRef.current({ forceOverwrite: true });
      }
    },
    [serializeShiftSlice, showBoardAutoSaveError, t]
  );

  const updateAssignment = useCallback(
    (
      dateStr: string,
      station: string,
      employeeId: string,
      group: string,
      options?: { autoSave?: boolean; rollbackOnFail?: boolean }
    ) => {
      if (!canEditAssignments) return;
      const subPos = `${station}_${activeShift}`;
      const canonicalGroup = getSectionForStation(station) || group;
      const stationActivitiesList = activityMap[station] || [];
      const defaultTasks = stationActivitiesList
        .map((pa) => pa.operating_procedures?.activity)
        .filter(Boolean) as string[];

      const currentSource = latestAssignmentsRef.current;
      const previousSnapshot = currentSource;
      const existingForStation = currentSource.find(
        (a) => a.assignment_date === dateStr && a.sub_position === subPos
      );
      const mergedTasks = Array.from(
        new Set([
          ...(Array.isArray(existingForStation?.tasks)
            ? existingForStation.tasks.filter(Boolean)
            : []),
          ...defaultTasks,
        ])
      );

      const filtered = currentSource.filter(
        (a) => !(a.assignment_date === dateStr && a.sub_position === subPos)
      );
      const nextAssignments: Assignment[] = !employeeId
        ? filtered
        : [
            ...filtered,
            {
              store_id: selectedStoreGuid,
              employee_id: employeeId,
              assignment_date: dateStr,
              main_station: station,
              sub_position: subPos,
              station_group: canonicalGroup,
              is_closing: Boolean(existingForStation?.is_closing),
              tasks: mergedTasks,
            },
          ];

      latestAssignmentsRef.current = nextAssignments;
      setAssignments(nextAssignments);
      if (options?.autoSave) {
        const shouldRollback = Boolean(options.rollbackOnFail);
        void handleSave(false, nextAssignments, { silentAlert: shouldRollback }).then((ok) => {
          if (!ok && shouldRollback) {
            restoreSnapshotAfterBoardSaveFailure(previousSnapshot, dateStr);
          }
        });
      }
    },
    [canEditAssignments, selectedStoreGuid, activeShift, activityMap, handleSave, restoreSnapshotAfterBoardSaveFailure]
  );

  const clearEmployeeFromAllShiftStations = useCallback(
    (dateStr: string, employeeId: string, options?: { autoSave?: boolean; rollbackOnFail?: boolean }) => {
      if (!canEditAssignments || !employeeId) return;
      const shiftSuffix = `_${activeShift}`;
      const currentSource = latestAssignmentsRef.current;
      const previousSnapshot = currentSource;
      const nextAssignments = currentSource.filter(
        (a) =>
          !(
            a.assignment_date === dateStr &&
            normalizeAssignmentSubPosition(a.main_station, a.sub_position, 'AM').endsWith(shiftSuffix) &&
            String(a.employee_id) === String(employeeId)
          )
      );
      latestAssignmentsRef.current = nextAssignments;
      setAssignments(nextAssignments);
      if (options?.autoSave) {
        const shouldRollback = Boolean(options.rollbackOnFail);
        void handleSave(false, nextAssignments, { silentAlert: shouldRollback }).then((ok) => {
          if (!ok && shouldRollback) {
            restoreSnapshotAfterBoardSaveFailure(previousSnapshot, dateStr);
          }
        });
      }
    },
    [canEditAssignments, activeShift, handleSave, restoreSnapshotAfterBoardSaveFailure]
  );

  const executeProtectedBoardAction = useCallback(
    (
      action:
        | { type: 'exit_board' }
        | { type: 'unlock_kiosk' }
        | { type: 'change_person' }
        | { type: 'remove_single'; targetKey: string; group: string }
        | { type: 'mark_absent_all'; employeeId: string }
    ) => {
      if (action.type === 'exit_board') {
        setIsKioskLocked(false);
        setShowVisualBoard(false);
        setSelectedSlotForCard(null);
        setSelectedEmployeeCard(null);
        setIsReassigning(false);
        tabletFullscreen.unlockAndExitFullscreen();
      } else if (action.type === 'unlock_kiosk') {
        setIsKioskLocked(false);
      } else if (action.type === 'change_person') {
        setIsReassigning(true);
      } else if (action.type === 'remove_single') {
        updateAssignment(
          formatDateISO(selectedDay),
          action.targetKey,
          '',
          action.group,
          { autoSave: true, rollbackOnFail: true }
        );
        setSelectedSlotForCard(null);
      } else if (action.type === 'mark_absent_all') {
        clearEmployeeFromAllShiftStations(
          formatDateISO(selectedDay),
          action.employeeId,
          { autoSave: true, rollbackOnFail: true }
        );
        setSelectedSlotForCard(null);
      }
    },
    [tabletFullscreen, updateAssignment, clearEmployeeFromAllShiftStations, selectedDay]
  );

  const requestOrExecuteBoardAction = useCallback(
    (
      action:
        | { type: 'exit_board' }
        | { type: 'unlock_kiosk' }
        | { type: 'change_person' }
        | { type: 'remove_single'; targetKey: string; group: string }
        | { type: 'mark_absent_all'; employeeId: string }
    ) => {
      if (isKioskLocked) {
        pendingPinActionRef.current = action;
        setPinModalOpen(true);
        return;
      }
      executeProtectedBoardAction(action);
    },
    [isKioskLocked, executeProtectedBoardAction]
  );

  const handleSlotClick = useCallback((stationKey: string, label: string, group: string, emp: any, assignee: any) => {
    const canonicalGroup = getSectionForStation(stationKey) || group;
    setSelectedSlotForCard({ 
      stationKey, 
      label, 
      assignee: assignee ? { ...assignee, station_group: canonicalGroup } : null
    });
    setSelectedEmployeeCard(emp);
    setIsReassigning(false);
  }, []);

  const handleAssignEmployee = (stationName: string, employeeId: string) => {
    if (!canEditAssignments) return;
    const group = getSectionForStation(stationName);
    updateAssignment(selectedDateStr, stationName, employeeId, group);
  };

  const handleDiscardChanges = useCallback(() => {
    latestAssignmentsRef.current = persistedAssignmentsRef.current;
    setAssignments(persistedAssignmentsRef.current);
    isDirtyRef.current = false;
    setRemoteUpdatePending(false);
    setCopyFeedback(null);
  }, []);

  useEffect(() => {
    setCopyFeedback(null);
  }, [selectedStoreId, selectedDateStr, activeShift]);

  const handleOpenPublishPreview = useCallback(async () => {
    if (!selectedStoreGuid) return;
    setShowPublishPreviewModal(true);
    setPublishPreviewLoading(true);
    setPublishPreviewData(null);
    try {
      const weekStartStr = formatDateISO(currentWeekStart);
      const weekEndStr = formatDateISO(addDays(currentWeekStart, 6));
      const res = await fetchWithTabletAuth('/api/notifications/publish-schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          store_id: selectedStoreGuid,
          start_date: weekStartStr,
          end_date: weekEndStr,
          preview_only: true,
        }),
      });
      const data = await res.json();
      setPublishPreviewData(data);
    } catch (err: any) {
      setPublishPreviewData({ error: err.message || 'Error al generar vista previa' });
    } finally {
      setPublishPreviewLoading(false);
    }
  }, [selectedStoreGuid, currentWeekStart, fetchWithTabletAuth]);

  const handleCopyFromPreviousDate = useCallback(
    async (daysBack: 1 | 7) => {
      if (!selectedStoreGuid || !canEditAssignments) return;
      const mode: 'prev_day' | 'prev_week' = daysBack === 1 ? 'prev_day' : 'prev_week';
      setCopyMenuOpen(false);
      setCopyingMode(mode);
      setCopyFeedback(null);
      try {
        const sourceDateStr = computeSourceCopyDateISO(selectedDateStr, daysBack);
        const sourceDateObj = subDays(selectedDay, daysBack);
        const sourceDateLabel = format(sourceDateObj, 'EEE dd MMM', { locale });

        const res = await fetchWithTabletAuth(
          `/api/roles?store_id=${encodeURIComponent(selectedStoreGuid)}&start_date=${encodeURIComponent(sourceDateStr)}&end_date=${encodeURIComponent(sourceDateStr)}`
        );
        if (!res.ok) throw new Error('Failed to fetch source assignments');

        const data = await res.json();
        if (!Array.isArray(data) || data.length === 0) {
          setCopyFeedback({
            tone: 'info',
            title:
              daysBack === 1
                ? t('actividades.daily.copy_prev_day_empty')
                : t('actividades.daily.copy_prev_week_empty'),
            subtitle: sourceDateLabel,
          });
          return;
        }

        const employeesById = new Map<
          string,
          { id: string; first_name?: string | null; last_name?: string | null; deleted?: boolean | null }
        >();
        for (const emp of employees) {
          employeesById.set(String(emp.id), emp);
        }
        for (const row of data) {
          const empId = row?.employee_id ? String(row.employee_id) : '';
          if (empId && !employeesById.has(empId) && row?.toast_employees) {
            employeesById.set(empId, {
              id: empId,
              first_name: row.toast_employees.first_name,
              last_name: row.toast_employees.last_name,
              deleted: row.toast_employees.deleted,
            });
          }
        }

        const otherShiftIds = new Set(otherShiftEmployees.map((item) => String(item.employee.id)));
        const built = buildCopiedShiftAssignments({
          sourceRows: data,
          storeGuid: selectedStoreGuid,
          targetDateISO: selectedDateStr,
          activeShift,
          resolveSection: getSectionForStation,
          scheduledActiveIds: availableIdsSet,
          otherShiftIds,
          employeesById,
        });

        if (built.totalStationsCopied === 0) {
          const emptyKey =
            daysBack === 1
              ? t('actividades.daily.copy_prev_day_shift_empty')
              : t('actividades.daily.copy_prev_week_shift_empty');
          setCopyFeedback({
            tone: 'info',
            title: emptyKey.replace('{shift}', activeShift),
            subtitle: sourceDateLabel,
          });
          return;
        }

        setAssignments((prev) => {
          const next = mergeShiftDraftIntoAssignments(
            prev,
            selectedDateStr,
            activeShift,
            built.assignments
          );
          latestAssignmentsRef.current = next;
          return next;
        });

        setSaveSuccess(false);
        setCopyFeedback({
          tone: 'success',
          title: t('actividades.daily.copy_draft_banner_title')
            .replace('{source}', sourceDateLabel)
            .replace('{count}', String(built.totalStationsCopied))
            .replace('{shift}', activeShift),
          subtitle: t('actividades.daily.copy_draft_banner_hint'),
          otherShiftNames: built.otherShiftNames,
          offDutyNames: built.offDutyNames,
          inactiveNames: built.inactiveNames,
        });
      } catch (err) {
        console.error('Error copying assignments from previous date:', err);
        setCopyFeedback({
          tone: 'error',
          title: t('actividades.daily.copy_error'),
        });
      } finally {
        setCopyingMode(null);
      }
    },
    [
      selectedStoreGuid,
      canEditAssignments,
      selectedDateStr,
      selectedDay,
      activeShift,
      locale,
      t,
      employees,
      otherShiftEmployees,
      availableIdsSet,
      fetchWithTabletAuth,
    ]
  );

  const handleCopyPreviousWeekAll = useCallback(async () => {
    if (!canEditAssignments || !selectedStoreGuid) return;
    if (!confirm(t('actividades.daily.clone_all_confirm'))) return;
    
    setCopyingAll(true);
    try {
      const prevWeekStart = subDays(currentWeekStart, 7);
      const prevWeekEnd = subDays(currentWeekStart, 1);
      const prevWeekStartStr = formatDateISO(prevWeekStart);
      const prevWeekEndStr = formatDateISO(prevWeekEnd);

      const currentWeekEnd = addDays(currentWeekStart, 6);
      const currentWeekStartStr = formatDateISO(currentWeekStart);
      const currentWeekEndStr = formatDateISO(currentWeekEnd);

      const res = await fetchWithTabletAuth(
        `/api/roles?store_id=${encodeURIComponent(selectedStoreGuid)}&start_date=${prevWeekStartStr}&end_date=${prevWeekEndStr}&include_meta=1`
      );
      if (!res.ok) throw new Error('Failed to fetch previous week assignments');

      const sourceSnapshot = await res.json();
      const data = Array.isArray(sourceSnapshot?.assignments) ? sourceSnapshot.assignments : [];
      if (typeof sourceSnapshot?.revision !== 'string' || !sourceSnapshot.revision) {
        throw new Error('Previous week assignments did not include a stable revision');
      }
      if (!Array.isArray(data) || data.length === 0) {
        alert(language === 'es' ? 'No se encontraron asignaciones en la semana anterior para copiar.' : 'No assignments found in the previous week.');
        setCopyingAll(false);
        return;
      }

      const clonedAssignments = data
        .filter((a: any) => a.employee_id)
        .map((a: any) => {
          const nextAssignDateStr = addDaysISO(String(a.assignment_date), 7);

          const rowShift =
            (extractLiteralShiftSuffix(a.sub_position) || extractLiteralShiftSuffix(a.main_station)) === 'PM'
              ? 'PM'
              : 'AM';

          return {
            store_id: selectedStoreGuid,
            employee_id: a.employee_id,
            assignment_date: nextAssignDateStr,
            main_station: a.main_station,
            sub_position: normalizeAssignmentSubPosition(a.main_station, a.sub_position, rowShift),
            station_group: getSectionForStation(a.main_station) || a.station_group,
            tasks: Array.isArray(a.tasks) ? a.tasks : [],
          };
        });

      if (clonedAssignments.length === 0) {
        alert(language === 'es' ? 'No se encontraron asignaciones válidas con empleado en la semana anterior para copiar.' : 'No valid employee assignments found in the previous week.');
        setCopyingAll(false);
        return;
      }

      // Capturar justo antes del reemplazo la revisión de toda la semana destino.
      const targetSnapshotRes = await fetchWithTabletAuth(
        `/api/roles?store_id=${encodeURIComponent(selectedStoreGuid)}&start_date=${currentWeekStartStr}&end_date=${currentWeekEndStr}&revision_only=1`
      );
      if (!targetSnapshotRes.ok) throw new Error('Failed to read current target-week revision');
      const targetSnapshot = await targetSnapshotRes.json();
      if (typeof targetSnapshot?.revision !== 'string' || !targetSnapshot.revision) {
        throw new Error('Target week assignments did not include a stable revision');
      }

      const saveRes = await fetchWithTabletAuth('/api/roles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assignments: clonedAssignments,
          replace_all_shifts_confirmed: true,
          expected_revision: targetSnapshot.revision,
          store_id: selectedStoreGuid,
          start_date: currentWeekStartStr,
          end_date: currentWeekEndStr,
        }),
      });

      const saveResult = await saveRes.json();
      if (saveResult.success) {
        lastSelfSaveAtRef.current = Date.now();
        await Promise.all([fetchEmployees(), fetchAssignments({ forceOverwrite: true })]);
        setSaveSuccess(true);
        setTimeout(() => setSaveSuccess(false), 3000);
        alert(t('actividades.daily.clone_all_success'));
      } else if (saveResult.code === 'CONFLICT_REVISION_MISMATCH') {
        alert(t('actividades.daily.clone_all_conflict'));
      } else {
        alert(saveResult.error || t('actividades.daily.save_error'));
      }
    } catch (err: any) {
      console.error('Error cloning entire week:', err);
      alert(err?.message || t('actividades.daily.save_error'));
    } finally {
      setCopyingAll(false);
    }
  }, [canEditAssignments, selectedStoreGuid, currentWeekStart, language, t, fetchWithTabletAuth, fetchEmployees, fetchAssignments]);

  // ── Resync Silencioso 24/7 tras 3h de inactividad en Tablero (sin modal oscuro bloqueante) ──
  const performSilentBoardResync = useCallback(async () => {
    if (silentResyncRunningRef.current) return;
    silentResyncRunningRef.current = true;
    try {
      wakeLock.requestNow();
      await purgeTabletStaleCaches({ force: false });

      setLiveNow(new Date());
      const todayBDate = getBusinessToday();
      const todayBDateStr = formatDateISO(todayBDate);
      const currentShiftNow = getCurrentShiftLA();

      lastBusinessDateRef.current = todayBDateStr;
      lastAutoShiftRef.current = currentShiftNow;

      const targetDateForRefresh = !isDirtyRef.current ? todayBDateStr : selectedDateStr;
      if (!isDirtyRef.current) {
        setCurrentWeekStart(startOfWeek(todayBDate, { weekStartsOn: 1 }));
        setSelectedDay(todayBDate);
        setActiveShift(currentShiftNow);
        setSelectedSlotForCard(null);
        setSelectedEmployeeCard(null);
        setIsReassigning(false);
      }

      if (selectedStoreGuid) {
        await fetchAssignments({
          forceOverwrite: !isDirtyRef.current,
          overrideDateStr: targetDateForRefresh,
          overrideStoreGuid: selectedStoreGuid,
          fromBackgroundSync: true,
        });
        await fetchEmployees(targetDateForRefresh, selectedStoreGuid);
      }
      await fetchPositionActivities();
      setLastLiveSyncAt(new Date());
    } catch (err) {
      console.error('[Actividades SilentResync] Error resincronizando tableta:', err);
    } finally {
      silentResyncRunningRef.current = false;
    }
  }, [wakeLock, selectedDateStr, selectedStoreGuid, fetchEmployees, fetchAssignments, fetchPositionActivities]);

  useEffect(() => {
    silentResyncHandlerRef.current = performSilentBoardResync;
  }, [performSilentBoardResync]);

  // ── Navigation con confirmación si hay borrador sin guardar (A14) ──
  const confirmNavigateIfDirty = (): boolean => {
    if (!isDirtyRef.current) return true;
    const discardConfirmed = confirm(t('actividades.daily.discard_unsaved_prompt'));
    if (discardConfirmed) {
      latestAssignmentsRef.current = persistedAssignmentsRef.current;
      setAssignments(persistedAssignmentsRef.current);
      isDirtyRef.current = false;
      setRemoteUpdatePending(false);
    }
    return discardConfirmed;
  };

  const goToPrevWeek = () => {
    if (!confirmNavigateIfDirty()) return;
    const newStart = subWeeks(currentWeekStart, 1);
    setCurrentWeekStart(newStart);
    setSelectedDay(newStart);
  };
  const goToNextWeek = () => {
    if (!confirmNavigateIfDirty()) return;
    const newStart = addWeeks(currentWeekStart, 1);
    setCurrentWeekStart(newStart);
    setSelectedDay(newStart);
  };

  // ── Format time for activity badge ──
  const formatActivityTime = (timeStr: string): string => {
    if (!timeStr) return '';
    const parts = timeStr.split(':');
    if (parts.length < 2) return timeStr;
    let h = parseInt(parts[0], 10);
    const m = parts[1];
    const ampm = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    return `${h}:${m} ${ampm}`;
  };

  // ════════════════════════════════════════════════════════════════
  // RENDER
  // ════════════════════════════════════════════════════════════════

  return (
    <div className="w-full max-w-[1600px] mx-auto px-3 sm:px-6 pb-24">
      {/* ═══════════════ HEADER ═══════════════ */}
      <motion.div
        initial={{ opacity: 0, y: -20 }}
        animate={{ opacity: 1, y: 0 }}
        className="mb-6 p-4 sm:p-6 rounded-2xl sm:rounded-3xl bg-white dark:bg-slate-900 border border-[#E8DFD3] dark:border-slate-800 shadow-sm relative overflow-hidden"
      >
        {/* Cinta superior oficial Brand Tacos Gavilan */}
        <div className="absolute top-0 inset-x-0 h-1 flex" aria-hidden="true">
          <div className="w-1/2 bg-[#DA291C]" />
          <div className="w-1/2 bg-[#FFC72C]" />
        </div>

        <div className="relative z-10 space-y-4">
          {/* Row 1: Title + Store Selector + Save */}
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
            <div>
              <h1 className="text-xl sm:text-2xl font-black text-[#171614] dark:text-white tracking-tight">
                {t('actividades.daily.title')}
              </h1>
              <p className="text-xs sm:text-sm text-[#57534E] dark:text-slate-400 mt-0.5">
                {t('actividades.daily.subtitle')}
              </p>
            </div>

            <div className="flex items-center gap-3 flex-wrap">
              {/* Store selector */}
              <div className="flex items-center gap-2 bg-white/60 dark:bg-slate-800/60 rounded-xl px-3 py-2 border border-slate-200/50 dark:border-slate-700/50">
                <Building2 className="w-4 h-4 text-slate-500 flex-shrink-0" />
                <select
                  data-testid="store-selector"
                  value={selectedStoreId}
                  onChange={(e) => {
                    if (e.target.value !== selectedStoreId && !confirmNavigateIfDirty()) return;
                    setSelectedStoreId(e.target.value);
                    try { localStorage.setItem('actividades_store_id', e.target.value); } catch {}
                  }}
                  disabled={!canChangeStore}
                  className={`text-sm font-semibold bg-transparent outline-none text-slate-800 dark:text-slate-200 ${canChangeStore ? 'cursor-pointer' : 'cursor-default opacity-80'}`}
                >
                  {stores.map((store) => (
                    <option key={store.id} value={String(store.id)}>
                      {formatStoreName(store.name)}
                    </option>
                  ))}
                </select>
              </div>

              {/* Read-only Store Model Badge derived strictly from stores.has_drive_thru */}
              <div
                data-testid="store-model-badge"
                className={`flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-bold whitespace-nowrap ${
                  hasDriveThru
                    ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800/60 text-emerald-700 dark:text-emerald-300'
                    : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700/60 text-slate-600 dark:text-slate-300'
                }`}
              >
                {hasDriveThru ? <Car className="w-3.5 h-3.5 shrink-0" /> : <Building2 className="w-3.5 h-3.5 shrink-0" />}
                <span>
                  {hasDriveThru
                    ? t('actividades.daily.store_model_drive_thru')
                    : t('actividades.daily.store_model_regular')}
                </span>
              </div>

              {/* Botón dividido: Copiar Día Anterior (1 clic) + Menú Copiar Semana */}
              {canEditAssignments && (
                <div ref={copyMenuRef} className="relative inline-flex rounded-xl shadow-2xs">
                  <button
                    type="button"
                    data-testid="copy-prev-day-btn"
                    onClick={() => void handleCopyFromPreviousDate(1)}
                    disabled={copyingMode !== null || copyingAll}
                    className="px-3.5 py-2.5 rounded-l-xl text-sm font-bold bg-white dark:bg-slate-800 text-[#171614] dark:text-slate-200 border border-[#D8D0C2] dark:border-slate-700 hover:bg-[#FFF7D6]/70 hover:border-[#FFC72C] dark:hover:bg-slate-700/60 transition-all flex items-center gap-2 disabled:opacity-60 active:scale-[0.98]"
                  >
                    {copyingMode === 'prev_day' ? (
                      <Loader2 className="w-4 h-4 animate-spin text-[#DA291C]" />
                    ) : (
                      <Copy className="w-4 h-4 text-[#DA291C]" />
                    )}
                    <span>
                      {copyingMode === 'prev_day'
                        ? t('actividades.daily.copying_prev_day')
                        : copyingMode === 'prev_week'
                          ? t('actividades.daily.copying_prev_week')
                          : copyingAll
                            ? t('actividades.daily.copying_prev_week_all')
                            : t('actividades.daily.copy_prev_day')}
                    </span>
                  </button>
                  <button
                    type="button"
                    data-testid="copy-options-menu-btn"
                    aria-haspopup="menu"
                    aria-expanded={copyMenuOpen}
                    disabled={copyingMode !== null || copyingAll}
                    onClick={() => setCopyMenuOpen((v) => !v)}
                    title={t('actividades.daily.copy_menu_btn')}
                    className="px-2.5 py-2.5 rounded-r-xl bg-white dark:bg-slate-800 text-[#57534E] dark:text-slate-300 border border-l-0 border-[#D8D0C2] dark:border-slate-700 hover:bg-[#FFFAF5] dark:hover:bg-slate-700/60 transition-all flex items-center justify-center disabled:opacity-60"
                  >
                    <ChevronDown
                      className={`w-4 h-4 transition-transform ${copyMenuOpen ? 'rotate-180' : ''}`}
                    />
                  </button>

                  {copyMenuOpen && (
                    <div
                      role="menu"
                      data-testid="copy-options-popover"
                      className="absolute right-0 top-full mt-2 w-72 sm:w-80 rounded-2xl bg-white dark:bg-slate-900 border border-[#D8D0C2] dark:border-slate-700 shadow-xl p-1.5 z-50"
                    >
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => void handleCopyFromPreviousDate(1)}
                        className="w-full text-left px-3 py-2.5 rounded-xl hover:bg-[#FFF7D6]/70 dark:hover:bg-slate-800 transition-colors flex items-start gap-2.5"
                      >
                        <Copy className="w-4 h-4 text-[#DA291C] mt-0.5 shrink-0" />
                        <div className="min-w-0">
                          <div className="text-xs sm:text-sm font-bold text-[#171614] dark:text-white">
                            {t('actividades.daily.copy_prev_day')}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            {t('actividades.daily.copy_prev_day_desc')}
                          </div>
                        </div>
                      </button>

                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => void handleCopyFromPreviousDate(7)}
                        className="w-full text-left px-3 py-2.5 rounded-xl hover:bg-[#FFFAF5] dark:hover:bg-slate-800 transition-colors flex items-start gap-2.5"
                      >
                        <Copy className="w-4 h-4 text-amber-600 dark:text-amber-400 mt-0.5 shrink-0" />
                        <div className="min-w-0">
                          <div className="text-xs sm:text-sm font-bold text-[#171614] dark:text-white">
                            {t('actividades.daily.copy_prev_week')}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            {t('actividades.daily.copy_prev_week_desc')}
                          </div>
                        </div>
                      </button>

                      <div className="my-1 border-t border-slate-100 dark:border-slate-800" />

                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setCopyMenuOpen(false);
                          void handleCopyPreviousWeekAll();
                        }}
                        className="w-full text-left px-3 py-2.5 rounded-xl hover:bg-[#FFFAF5] dark:hover:bg-slate-800 transition-colors flex items-start gap-2.5"
                      >
                        <Calendar className="w-4 h-4 text-slate-600 dark:text-slate-300 mt-0.5 shrink-0" />
                        <div className="min-w-0">
                          <div className="text-xs sm:text-sm font-bold text-[#171614] dark:text-white">
                            {t('actividades.daily.copy_prev_week_all')}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            {t('actividades.daily.copy_prev_week_all_desc')}
                          </div>
                        </div>
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Vista Previa Correo / Publicación */}
              {canEditAssignments && (
                <motion.button
                  whileHover={{ scale: 1.02 }}
                  whileTap={{ scale: 0.98 }}
                  type="button"
                  onClick={handleOpenPublishPreview}
                  className="px-4 py-2.5 rounded-xl text-sm font-bold bg-white dark:bg-slate-800 text-[#171614] dark:text-slate-200 border border-[#D8D0C2] dark:border-slate-700 hover:bg-[#FFF7D6]/60 hover:border-[#FFC72C] dark:hover:bg-slate-700/60 shadow-2xs transition-all flex items-center gap-2"
                >
                  <Eye className="w-4 h-4 text-[#DA291C]" />
                  <span>{t('actividades.daily.preview_publish_btn')}</span>
                </motion.button>
              )}

              {/* Tablero */}
              <motion.button
                type="button"
                data-testid="open-visual-board-btn"
                data-no-touch-booster="true"
                whileHover={{ scale: 1.02 }}
                whileTap={{ scale: 0.98 }}
                onClick={() => {
                  // Ejecutar Fullscreen + WakeLock SINCRÓNICAMENTE primero dentro del click confiable
                  tabletFullscreen.retryNativeFullscreen();
                  void wakeLock.requestNow();
                  if (isTouchTabletDevice()) {
                    setIsKioskLocked(true);
                  }
                  setShowVisualBoard(true);
                }}
                className="px-5 py-2.5 rounded-xl text-sm font-black bg-[#DA291C] hover:bg-[#B01F15] text-white border border-[#B01F15] shadow-md shadow-[#DA291C]/20 transition-all flex items-center gap-2"
              >
                <LayoutTemplate className="w-4 h-4 text-[#FFC72C]" />
                {t('actividades.daily.tablero')}
              </motion.button>

              {/* Descartar cambios (solo cuando hay borrador local) */}
              {canEditAssignments && isDirty && (
                <motion.button
                  whileHover={{ scale: 1.02 }}
                  whileTap={{ scale: 0.98 }}
                  type="button"
                  onClick={handleDiscardChanges}
                  className="px-3.5 py-2.5 rounded-xl text-xs font-bold bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-300 border border-rose-200 dark:border-rose-800/60 hover:bg-rose-100 transition-all"
                >
                  {t('actividades.daily.discard_changes')}
                </motion.button>
              )}

              {/* Save */}
              {canEditAssignments && (
                <motion.button
                  whileHover={{ scale: 1.02 }}
                  whileTap={{ scale: 0.98 }}
                  onClick={() => handleSave(false)}
                  disabled={saving}
                  className={`px-5 py-2.5 rounded-xl text-sm font-bold text-white shadow-lg transition-all flex items-center gap-2 ${
                    saveSuccess
                      ? 'bg-gradient-to-r from-green-500 to-emerald-600'
                      : isDirty
                        ? 'bg-gradient-to-r from-amber-500 to-orange-600 hover:shadow-xl ring-2 ring-amber-400/50'
                        : 'bg-gradient-to-r from-green-500 to-emerald-600 hover:shadow-xl'
                  } disabled:opacity-60`}
                >
                  {saving ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : saveSuccess ? (
                    <CheckCircle2 className="w-4 h-4" />
                  ) : (
                    <Save className="w-4 h-4" />
                  )}
                  {saving
                    ? t('actividades.daily.saving')
                    : saveSuccess
                    ? t('actividades.daily.saved')
                    : t('actividades.daily.save')}
                </motion.button>
              )}
            </div>
          </div>

          {/* Row 2: Week Nav + Day Selector */}
          <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3">
            {/* Week navigation */}
            <div className="flex items-center gap-2 bg-white/60 dark:bg-slate-800/60 rounded-xl px-2 py-1.5 border border-slate-200/50 dark:border-slate-700/50">
              <button
                onClick={goToPrevWeek}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700/50 transition-colors"
              >
                <ChevronLeft className="w-4 h-4 text-slate-600 dark:text-slate-300" />
              </button>
              <span className="text-sm font-semibold text-slate-700 dark:text-slate-200 whitespace-nowrap px-2">
                {weekRangeLabel}
              </span>
              <button
                onClick={goToNextWeek}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700/50 transition-colors"
              >
                <ChevronRight className="w-4 h-4 text-slate-600 dark:text-slate-300" />
              </button>
            </div>

            {/* Day buttons */}
            <div className="flex items-center gap-1 w-full sm:w-auto overflow-x-auto no-scrollbar bg-white/60 dark:bg-slate-800/60 rounded-xl p-1 border border-slate-200/50 dark:border-slate-700/50">
              {weekDays.map((day, idx) => {
                const isSelected = isSameDay(day, selectedDay);
                const isToday = isSameDay(day, getBusinessToday());
                return (
                  <button
                    key={idx}
                    onClick={() => {
                      if (!isSelected && !confirmNavigateIfDirty()) return;
                      setSelectedDay(day);
                    }}
                    className={`relative shrink-0 whitespace-nowrap px-2 sm:px-2.5 py-1.5 rounded-lg text-xs sm:text-sm font-bold transition-all duration-200 ${
                      isSelected
                        ? 'bg-[#DA291C] text-white shadow-sm'
                        : isToday
                        ? 'bg-[#FFF7D6] dark:bg-[#FFC72C]/20 text-[#8A5300] dark:text-[#FFC72C]'
                        : 'text-[#57534E] dark:text-slate-300 hover:bg-[#F3ECE0] dark:hover:bg-slate-700/50'
                    }`}
                  >
                    {t(DAY_LABELS_KEYS[idx])}
                    {isToday && !isSelected && (
                      <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 bg-[#DA291C] rounded-full" />
                    )}
                  </button>
                );
              })}
            </div>

            {/* Shift toggle (cambiar AM <-> PM en el mismo día conserva el borrador de ambos turnos) */}
            <div className="flex items-center bg-[#F3ECE0]/70 dark:bg-slate-800/60 rounded-xl p-1 border border-[#E5DDD0] dark:border-slate-700/50">
              {(['AM', 'PM'] as const).map((shift) => {
                const shiftHasDraft = shift === 'AM' ? isAmDirty : isPmDirty;
                return (
                  <button
                    key={shift}
                    onClick={() => {
                      setActiveShift(shift);
                    }}
                    className={`relative flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-black transition-all duration-200 ${
                      activeShift === shift
                        ? shift === 'AM'
                          ? 'bg-[#FFC72C] text-[#171614] shadow-xs'
                          : 'bg-[#171614] dark:bg-[#DA291C] text-[#FFC72C] dark:text-white shadow-xs'
                        : 'text-[#57534E] dark:text-slate-300 hover:bg-white/70 dark:hover:bg-slate-700/50'
                    }`}
                  >
                    {shift === 'AM' ? (
                      <Sun className="w-3.5 h-3.5" />
                    ) : (
                      <Moon className="w-3.5 h-3.5" />
                    )}
                    {shift === 'AM'
                      ? t('actividades.daily.shift_am')
                      : t('actividades.daily.shift_pm')}
                    {shiftHasDraft && (
                      <span className="w-2 h-2 rounded-full bg-amber-300 ring-2 ring-white dark:ring-slate-900" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Date subtitle & Draft / Remote update indicators */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-slate-400 dark:text-slate-500">
              {format(selectedDay, "EEEE, MMMM d, yyyy", { locale })}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {isDirty && (
                <span className="inline-flex items-center gap-1.5 text-xs font-bold px-2.5 py-1 rounded-lg bg-amber-100 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border border-amber-300/60 dark:border-amber-700/50">
                  <AlertCircle className="w-3.5 h-3.5" />
                  {t('actividades.daily.unsaved_changes_warning')}
                  {isAmDirty && isPmDirty ? ' (AM + PM)' : isAmDirty ? ' (AM)' : ' (PM)'}
                </span>
              )}
              {remoteUpdatePending && (
                <button
                  type="button"
                  onClick={() => {
                    if (!confirmNavigateIfDirty()) return;
                    void fetchAssignments({ forceOverwrite: true });
                  }}
                  className="inline-flex items-center gap-1.5 text-xs font-bold px-2.5 py-1 rounded-lg bg-blue-100 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border border-blue-300/60 dark:border-blue-700/50 hover:bg-blue-200 transition-colors"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  {t('actividades.daily.remote_changes_reload')}
                </button>
              )}
            </div>
          </div>

          {/* Banner de Sesión Expirada (401) */}
          {authExpiredBanner && (
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-2xl bg-rose-100/90 dark:bg-rose-950/60 border border-rose-300 dark:border-rose-800 text-rose-800 dark:text-rose-200">
              <div className="flex items-center gap-2.5 text-xs sm:text-sm font-bold">
                <AlertCircle className="w-4 h-4 flex-shrink-0 text-rose-600 dark:text-rose-400" />
                <span>{t('actividades.daily.session_expired_banner')}</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  window.location.href = '/login';
                }}
                className="px-3.5 py-1.5 rounded-xl text-xs font-black uppercase tracking-wider bg-rose-600 hover:bg-rose-700 text-white shadow-sm transition-all"
              >
                {t('actividades.daily.relogin_btn')}
              </button>
            </div>
          )}

          {/* Banner Ámbar de Fecha Pasada (Blindaje Trampa de Medianoche 00:00–05:59 AM) */}
          {isViewingPastDate && (
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-2xl bg-amber-100/95 dark:bg-amber-950/60 border-2 border-amber-400/80 dark:border-amber-700 text-amber-950 dark:text-amber-200 shadow-sm">
              <div className="flex items-start sm:items-center gap-2.5 text-xs sm:text-sm">
                <AlertCircle className="w-5 h-5 flex-shrink-0 text-amber-600 dark:text-amber-400 mt-0.5 sm:mt-0" />
                <div>
                  <p className="font-extrabold">
                    {t('actividades.daily.past_date_warning_title')} ({format(selectedDay, 'EEEE, MMM d, yyyy', { locale })})
                  </p>
                  <p className="text-[11px] sm:text-xs font-medium opacity-90">
                    {t('actividades.daily.past_date_warning_desc')}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (!confirmNavigateIfDirty()) return;
                  const todayBDate = getBusinessToday();
                  setCurrentWeekStart(startOfWeek(todayBDate, { weekStartsOn: 1 }));
                  setSelectedDay(todayBDate);
                  setActiveShift(getCurrentShiftLA());
                }}
                className="px-3.5 py-1.5 rounded-xl text-xs font-black uppercase tracking-wider bg-amber-600 hover:bg-amber-700 text-white shadow-sm transition-all shrink-0"
              >
                {t('actividades.daily.go_to_today_btn')}
              </button>
            </div>
          )}

          {/* Banner Inteligente de Borrador Copiado (Día Anterior / Semana Pasada) */}
          {copyFeedback && (
            <div
              role="status"
              data-testid="copy-draft-feedback-banner"
              className={`flex items-start justify-between gap-3 px-4 py-3 rounded-2xl border shadow-2xs ${
                copyFeedback.tone === 'success'
                  ? 'bg-emerald-50/90 dark:bg-emerald-950/40 border-emerald-300 dark:border-emerald-800 text-emerald-950 dark:text-emerald-100'
                  : copyFeedback.tone === 'error'
                    ? 'bg-rose-50/90 dark:bg-rose-950/40 border-rose-300 dark:border-rose-800 text-rose-950 dark:text-rose-100'
                    : 'bg-slate-50 dark:bg-slate-800/70 border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100'
              }`}
            >
              <div className="flex items-start gap-2.5 text-xs sm:text-sm min-w-0">
                {copyFeedback.tone === 'success' ? (
                  <CheckCircle2 className="w-5 h-5 shrink-0 text-emerald-600 dark:text-emerald-400 mt-0.5" />
                ) : (
                  <AlertCircle
                    className={`w-5 h-5 shrink-0 mt-0.5 ${
                      copyFeedback.tone === 'error'
                        ? 'text-rose-600 dark:text-rose-400'
                        : 'text-slate-500 dark:text-slate-400'
                    }`}
                  />
                )}
                <div className="space-y-1.5 min-w-0">
                  <p className="font-extrabold leading-snug">{copyFeedback.title}</p>
                  {copyFeedback.subtitle && (
                    <p className="text-[11px] sm:text-xs font-medium opacity-85">{copyFeedback.subtitle}</p>
                  )}
                  {((copyFeedback.otherShiftNames?.length || 0) > 0 ||
                    (copyFeedback.offDutyNames?.length || 0) > 0 ||
                    (copyFeedback.inactiveNames?.length || 0) > 0) && (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {(copyFeedback.otherShiftNames?.length || 0) > 0 && (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-100 dark:bg-amber-950/70 text-amber-900 dark:text-amber-200 border border-amber-300/80 dark:border-amber-700/70">
                          {t('actividades.daily.copy_draft_other_shift_warn')}{' '}
                          {copyFeedback.otherShiftNames!.join(', ')}
                        </span>
                      )}
                      {(copyFeedback.offDutyNames?.length || 0) > 0 && (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-bold bg-orange-100 dark:bg-orange-950/70 text-orange-900 dark:text-orange-200 border border-orange-300/80 dark:border-orange-700/70">
                          {t('actividades.daily.copy_draft_off_duty_warn')}{' '}
                          {copyFeedback.offDutyNames!.join(', ')}
                        </span>
                      )}
                      {(copyFeedback.inactiveNames?.length || 0) > 0 && (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-bold bg-rose-100 dark:bg-rose-950/70 text-rose-900 dark:text-rose-200 border border-rose-300/80 dark:border-rose-700/70">
                          {t('actividades.daily.copy_draft_inactive_warn')}{' '}
                          {copyFeedback.inactiveNames!.join(', ')}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setCopyFeedback(null)}
                aria-label="Cerrar"
                className="p-1 rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition-colors shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>
      </motion.div>

      {/* ═══════════════ MAIN CONTENT: 2-column ═══════════════ */}
      {loading ? (
        <SurpriseLoader size="md" message={t('actividades.daily.loading')} />
      ) : (
        <div className="flex flex-col lg:flex-row gap-5">
          {/* ─── LEFT COLUMN: Disponibles Hoy ─── */}
          <motion.div
            initial={{ opacity: 0, x: -20 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ delay: 0.1 }}
            className="w-full lg:w-[280px] flex-shrink-0"
          >
            <div className="sticky top-4 space-y-4">
              {/* Available employees card */}
              <div className="rounded-2xl bg-white/60 dark:bg-slate-900/60 backdrop-blur-xl border border-white/20 dark:border-slate-800/50 shadow-lg overflow-hidden">
                {/* Header */}
                <div className="px-4 py-3 bg-[#FFFAF5] dark:bg-slate-800/60 border-b border-[#E8DFD3] dark:border-slate-700/50">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-bold text-[#171614] dark:text-slate-200 flex items-center gap-2">
                      <Users className="w-4 h-4 text-[#DA291C]" />
                      {t('actividades.daily.available_today')}
                    </h3>
                    <span className="text-xs font-black bg-[#FEF2F2] dark:bg-[#DA291C]/20 text-[#DA291C] dark:text-[#FF8A80] border border-[#DA291C]/20 dark:border-[#DA291C]/40 px-2 py-0.5 rounded-full">
                      {availableRoster.length}
                    </span>
                  </div>
                  {/* Search */}
                  <div className="mt-2 relative">
                    <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-[#78716C]" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder={t('actividades.daily.search_placeholder')}
                      className="w-full pl-8 pr-3 py-1.5 text-xs rounded-lg bg-white dark:bg-slate-800/80 border border-[#D8D0C2] dark:border-slate-700/60 outline-none focus:ring-2 focus:ring-[#DA291C]/30 text-[#171614] dark:text-slate-200 placeholder:text-[#78716C]"
                    />
                  </div>
                </div>

                {/* Employee list */}
                <div className="max-h-[calc(100vh-420px)] overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800/50">
                  {availableRoster.length === 0 ? (
                    <div className="p-4 text-center text-xs text-slate-400">
                      {t('actividades.daily.no_employees')}
                    </div>
                  ) : (
                    availableRoster.map((r) => {
                      const emp = r.employee!;
                      const displayName = getDisplayName(emp);
                      const initials = getInitials(emp);
                      const gradient = getInitialsGradient(displayName);
                      const shiftTime = `${formatTimeTo12h(r.shift.start_time)} - ${formatTimeTo12h(r.shift.end_time)}`;

                      return (
                        <motion.div
                          key={r.shift.id || emp.id}
                          initial={{ opacity: 0 }}
                          animate={{ opacity: 1 }}
                          className={`px-3 py-2.5 flex items-center gap-2.5 hover:bg-slate-50/80 dark:hover:bg-slate-800/50 transition-colors ${
                            r.isAssigned ? 'opacity-60' : ''
                          }`}
                        >
                          {/* Initials circle */}
                          <div
                            className={`w-8 h-8 rounded-full bg-gradient-to-br ${gradient} flex items-center justify-center text-white text-xs font-bold flex-shrink-0 shadow-sm`}
                          >
                            {initials}
                          </div>
                          {/* Info */}
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-1.5">
                              <p className="text-xs font-semibold text-slate-800 dark:text-slate-200 truncate">
                                {displayName}
                              </p>
                              {r.isAssigned && (
                                <UserCheck className="w-3 h-3 text-green-500 flex-shrink-0" />
                              )}
                            </div>
                            <p className="text-[10px] text-slate-400 dark:text-slate-500 flex items-center gap-1">
                              <Clock className="w-2.5 h-2.5" />
                              {shiftTime}
                            </p>
                          </div>
                        </motion.div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Absent section */}
              {absentRoster.length > 0 && (
                <div className="rounded-2xl bg-red-50/60 dark:bg-red-950/20 backdrop-blur-xl border border-red-200/30 dark:border-red-800/30 shadow-lg overflow-hidden">
                  <div className="px-4 py-2.5 border-b border-red-200/30 dark:border-red-800/30">
                    <h3 className="text-xs font-bold text-red-600 dark:text-red-400 flex items-center gap-1.5">
                      <AlertCircle className="w-3.5 h-3.5" />
                      {t('actividades.daily.absent_section')}
                      <span className="ml-auto text-[10px] bg-red-100 dark:bg-red-900/40 px-1.5 py-0.5 rounded-full">
                        {absentRoster.length}
                      </span>
                    </h3>
                  </div>
                  <div className="divide-y divide-red-100 dark:divide-red-900/30">
                    {absentRoster.map((r) => {
                      const emp = r.employee!;
                      return (
                        <div
                          key={r.shift.id || emp.id}
                          className="px-3 py-2 flex items-center gap-2"
                        >
                          <div className="w-6 h-6 rounded-full bg-red-200 dark:bg-red-900/40 flex items-center justify-center text-red-600 text-[9px] font-bold flex-shrink-0">
                            {getInitials(emp)}
                          </div>
                          <p className="text-xs text-red-400 line-through truncate">
                            {getDisplayName(emp)}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </motion.div>

          {/* ─── RIGHT COLUMN: Station Map ─── */}
          <motion.div
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ delay: 0.2 }}
            className="flex-1 space-y-6"
          >
            {SECTIONS.map((section) => {
              if (section.id === 'drive-thru' && !hasDriveThru) return null;
              const sColor = SECTION_COLORS[section.color];
              const SectionIcon = section.Icon;
              const isCollapsible = section.collapsible || false;
              const isCollapsed = isCollapsible && driveThruCollapsed;

              return (
                <div key={section.id}>
                  {/* Section header */}
                  <div
                    className={`flex items-center gap-2 mb-3 ${
                      isCollapsible ? 'cursor-pointer' : ''
                    }`}
                    onClick={() => {
                      if (isCollapsible) setDriveThruCollapsed(!driveThruCollapsed);
                    }}
                  >
                    <div
                      className={`w-8 h-8 rounded-xl bg-gradient-to-br ${sColor.gradient} flex items-center justify-center shadow-md`}
                    >
                      <SectionIcon className="w-4 h-4 text-white" />
                    </div>
                    <h2 className={`text-sm sm:text-base font-bold ${sColor.text}`}>
                      {t(section.titleKey)}
                    </h2>
                    <span className="text-xs text-slate-400 font-medium">
                      ({section.stations.length})
                    </span>
                    <div className="h-px flex-1 bg-gradient-to-r from-slate-200 dark:from-slate-700 to-transparent" />
                    {isCollapsible && (
                      <ChevronDown
                        className={`w-4 h-4 text-slate-400 transition-transform ${
                          isCollapsed ? '' : 'rotate-180'
                        }`}
                      />
                    )}
                  </div>

                  {/* Station cards */}
                  <AnimatePresence>
                    {!isCollapsed && (
                      <motion.div
                        initial={isCollapsible ? { height: 0, opacity: 0 } : undefined}
                        animate={{ height: 'auto', opacity: 1 }}
                        exit={isCollapsible ? { height: 0, opacity: 0 } : undefined}
                        className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3"
                      >
                        {section.stations.map((stationName) => {
                          const subPos = `${stationName}_${activeShift}`;
                          const assignment = assignmentMap[subPos];
                          const assignedEmp = assignment
                            ? employees.find(
                                (e) => String(e.id) === String(assignment.employee_id)
                              ) || (assignment as any).toast_employees
                            : null;
                          const stationActivities = activityMap[stationName] || [];
                          const isVacant = !assignedEmp;

                          return (
                            <motion.div
                              key={stationName}
                              initial={{ opacity: 0, y: 10 }}
                              animate={{ opacity: 1, y: 0 }}
                              className={`rounded-2xl border backdrop-blur-xl shadow-sm transition-all hover:shadow-md overflow-hidden ${
                                isVacant
                                  ? `${sColor.bg} ${sColor.border} ring-1 ring-red-300/40 dark:ring-red-500/20`
                                  : `bg-white/70 dark:bg-slate-800/70 border-slate-200/50 dark:border-slate-700/50`
                              }`}
                            >
                              {/* Vacant pulse indicator */}
                              {isVacant && (
                                <div className="absolute inset-0 rounded-2xl animate-pulse bg-red-500/[0.03] pointer-events-none" />
                              )}

                              {/* Station name + dropdown */}
                              <div className="p-3 relative">
                                <div className="flex items-center justify-between mb-2 gap-1.5">
                                  <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                                    <h3 className="text-xs font-bold text-slate-800 dark:text-slate-200 uppercase tracking-wide">
                                      {stationName}
                                    </h3>
                                    {stationActivities.length === 0 &&
                                      !getStationConfigStatus(stationName, approvedPositionActivities).hasDirectMappings && (
                                        <span
                                          title={t('actividades.daily.station_without_catalog_hint')}
                                          className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-amber-100/90 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-300/60 dark:border-amber-700/50 whitespace-nowrap"
                                        >
                                          {t('actividades.daily.station_without_catalog_badge')}
                                        </span>
                                      )}
                                  </div>
                                  {assignedEmp && (
                                    <div
                                      className={`w-6 h-6 rounded-full bg-gradient-to-br ${getInitialsGradient(
                                        getDisplayName(assignedEmp)
                                      )} flex items-center justify-center text-white text-[9px] font-bold shadow-sm flex-shrink-0`}
                                    >
                                      {getInitials(assignedEmp)}
                                    </div>
                                  )}
                                </div>

                                {/* Employee selector */}
                                <select
                                  disabled={!canEditAssignments}
                                  value={assignment?.employee_id || ''}
                                  onChange={(e) =>
                                    handleAssignEmployee(stationName, e.target.value)
                                  }
                                  className={`w-full text-xs font-semibold rounded-lg px-2.5 py-2 outline-none transition-all border ${
                                    isVacant
                                      ? 'bg-red-50 dark:bg-red-950/30 border-red-300 dark:border-red-700/50 text-red-600 dark:text-red-400'
                                      : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200'
                                  } focus:ring-2 focus:ring-[#DA291C]/30 ${canEditAssignments ? 'cursor-pointer' : 'cursor-not-allowed opacity-75'}`}
                                >
                                  <option value="">
                                    {isVacant
                                      ? `⚠ ${t('actividades.daily.vacant')}`
                                      : `— ${t('actividades.daily.unassign')} —`}
                                  </option>
                                  {scheduledActiveEmployees.map((emp) => (
                                    <option key={emp.id} value={String(emp.id)}>
                                      {getDisplayName(emp)}
                                    </option>
                                  ))}
                                  {otherShiftEmployees.length > 0 && (
                                    <optgroup label={`── ⏱ ${t('actividades.daily.other_shift_today')} ──`}>
                                      {otherShiftEmployees.map((item) => (
                                        <option key={`other-${item.employee.id}`} value={String(item.employee.id)}>
                                          {getDisplayName(item.employee)} ⏱
                                        </option>
                                      ))}
                                    </optgroup>
                                  )}
                                  {offDutyEmployees.length > 0 && (
                                    <optgroup label={`── 🌙 ${t('actividades.daily.off_duty')} ──`}>
                                      {offDutyEmployees.map((emp) => (
                                        <option key={`off-${emp.id}`} value={String(emp.id)}>
                                          {getDisplayName(emp)} 🌙
                                        </option>
                                      ))}
                                    </optgroup>
                                  )}
                                  {(() => {
                                    const rawAssignedId = assignment?.employee_id ? String(assignment.employee_id) : '';
                                    if (!rawAssignedId || allSelectableOptionIds.has(rawAssignedId)) return null;
                                    const fallbackName = assignedEmp
                                      ? getDisplayName(assignedEmp)
                                      : `ID ${rawAssignedId.slice(0, 8)}`;
                                    return (
                                      <optgroup label={`── ${t('actividades.daily.archived_assigned_group')} ──`}>
                                        <option value={rawAssignedId}>{fallbackName}</option>
                                      </optgroup>
                                    );
                                  })()}
                                </select>

                                {/* Activity checklist */}
                                {stationActivities.length > 0 && (
                                  <div className="mt-2.5 space-y-1">
                                    <p className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-wider mb-1">
                                      {t('actividades.daily.activities_label')}
                                    </p>
                                    {stationActivities.slice(0, 5).map((pa) => {
                                      const proc = pa.operating_procedures;
                                      if (!proc) return null;
                                      const adjTime = getAdjustedProcTime(proc);
                                      return (
                                        <div
                                          key={pa.id}
                                          className="flex items-start gap-1.5"
                                        >
                                          <span className="text-[8px] mt-1 text-slate-400">
                                            •
                                          </span>
                                          <span className="text-[10px] text-slate-600 dark:text-slate-400 leading-tight flex-1 truncate">
                                            {proc.activity}
                                          </span>
                                          {adjTime && (
                                            <span
                                              className={`text-[9px] font-medium ${sColor.badge} px-1.5 py-0.5 rounded-md whitespace-nowrap`}
                                            >
                                              {formatActivityTime(adjTime)}
                                            </span>
                                          )}
                                        </div>
                                      );
                                    })}
                                    {stationActivities.length > 5 && (
                                      <p className="text-[9px] text-slate-400 italic">
                                        +{stationActivities.length - 5}{' '}
                                        {t('actividades.daily.more_activities')}
                                      </p>
                                    )}
                                  </div>
                                )}
                              </div>
                            </motion.div>
                          );
                        })}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              );
            })}
          </motion.div>
        </div>
      )}

      {/* ═══════════════ VISUAL BOARD PORTAL ═══════════════ */}
      {typeof document !== 'undefined' && createPortal(
        <AnimatePresence>
          {showVisualBoard && (() => {
            const boardHasDriveThru = isConfirmedStoreDriveThru(selectedStore) && hasDriveThru;
            const activeExtraBoardItems = BOARD_LEADERSHIP_AND_EXTRA_SLOTS.map((slot) => {
              const assignee = getAssignee(selectedDay, `${slot.stationKey}_${activeShift}`) || null;
              const hasAssignedEmp = Boolean(assignee?.employee_id);
              const hasConfiguredActivities = (activityMap[slot.stationKey]?.length || 0) > 0;
              if (!slot.isLeadership && !hasAssignedEmp && !hasConfiguredActivities) return null;
              const emp = hasAssignedEmp
                ? employees.find((e) => String(e.id) === String(assignee!.employee_id)) ||
                  (assignee as any).toast_employees ||
                  null
                : null;
              const localizedLabel = t(slot.labelKey);
              return { ...slot, label: localizedLabel, assignee, emp, isVacant: !hasAssignedEmp };
            }).filter((x): x is NonNullable<typeof x> => Boolean(x));
            const hasExtraStrip = activeExtraBoardItems.length > 0;

            const cardHeightClass = boardHasDriveThru
              ? hasExtraStrip
                ? 'h-[8.6vh] sm:h-[9.2vh]'
                : 'h-[9.5vh] sm:h-[10.2vh]'
              : hasExtraStrip
              ? 'h-[12.2vh] sm:h-[13.8vh]'
              : 'h-[14vh] sm:h-[16vh]';
            const containerGapClass = boardHasDriveThru
              ? hasExtraStrip
                ? 'gap-[0.5vh] sm:gap-[0.8vh]'
                : 'gap-[0.8vh] sm:gap-[1.2vh]'
              : hasExtraStrip
              ? 'gap-[1.2vh] sm:gap-[2vh]'
              : 'gap-[2.5vh] sm:gap-[4vh]';
            const containerPaddingClass = boardHasDriveThru
              ? 'pt-[0.6vh] pb-[0.8vh] px-[1.5vw]'
              : hasExtraStrip
              ? 'pt-[1vh] pb-[1.5vh] px-[1.5vw]'
              : 'pt-[2vh] pb-[3vh] px-[1.5vw]';

            return (
              <motion.div
                ref={boardPortalRef}
                data-testid="visual-board-portal"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="fixed inset-0 z-[9999] w-screen h-[100dvh] bg-[#FFFAF5] dark:bg-[#12100E] flex flex-col overflow-hidden text-[#171614] dark:text-[#FFFAF5] selection:bg-[#FFC72C]/40"
              >
                {/* Cinta superior oficial Brand Tacos Gavilan (Pantone 485 C Rojo + Pantone 123 C Oro) */}
                <div className="h-1 w-full flex flex-shrink-0" aria-hidden="true">
                  <div className="w-1/2 bg-[#DA291C]" />
                  <div className="w-1/2 bg-[#FFC72C]" />
                </div>

                {/* Header — 1 sola fila limpia (~56px) a 1280×800 */}
                <div className="bg-white dark:bg-[#1A1816] border-b border-[#E8DFD3] dark:border-[#332E2A] px-3 sm:px-5 py-2 flex items-center justify-between gap-2 sm:gap-3 flex-nowrap flex-shrink-0 shadow-2xs">
                  <div className="flex items-center gap-2.5 min-w-0 shrink">
                    <img
                      src="/logo.png"
                      alt="Tacos Gavilan"
                      className="w-8 h-8 sm:w-9 sm:h-9 object-contain shrink-0 select-none"
                    />
                    <div className="min-w-0">
                      <h1 className="text-sm lg:text-base xl:text-lg font-black tracking-wide uppercase text-[#171614] dark:text-[#FFFAF5] flex items-center flex-nowrap gap-1.5 leading-none whitespace-nowrap">
                        <span className="shrink-0">{t('actividades.daily.tablero_title')}</span>
                        {selectedStore && (
                          <span className="hidden md:inline text-[#DA291C] dark:text-[#FF786E] font-black truncate max-w-[140px] xl:max-w-[200px]">
                            · {formatStoreName(selectedStore.name)}
                          </span>
                        )}
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] sm:text-xs font-black tracking-wider border shrink-0 ${
                            activeShift === 'AM'
                              ? 'bg-[#FFF7D6] text-[#8A5300] border-[#FFC72C] dark:bg-[#FFC72C]/20 dark:text-[#FFC72C] dark:border-[#FFC72C]/50'
                              : 'bg-[#171614] text-[#FFC72C] border-[#171614] dark:bg-[#DA291C] dark:text-white dark:border-[#DA291C]'
                          }`}
                        >
                          {activeShift}
                        </span>
                      </h1>
                    </div>

                    {/* Wake Lock Active Indicator */}
                    {isScreenAwake && (
                      <div
                        className="hidden lg:flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#ECFDF5] dark:bg-emerald-950/40 border border-[#BBF7D0] dark:border-emerald-800/60 text-[#15803D] dark:text-emerald-300 text-[11px] font-bold shadow-2xs shrink-0 whitespace-nowrap"
                        title={t('actividades.daily.screen_awake')}
                      >
                        <span className="relative flex h-2 w-2 shrink-0">
                          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#15803D] opacity-65"></span>
                          <span className="relative inline-flex rounded-full h-2 w-2 bg-[#15803D]"></span>
                        </span>
                        <span>{t('actividades.daily.screen_awake')}</span>
                      </div>
                    )}
                  </div>

                  {/* Date & Shift Selectors — Strictly single row (flex-nowrap) */}
                  <div className="flex items-center flex-nowrap gap-2 bg-[#FFFAF5] dark:bg-[#231F1C] p-1 rounded-2xl border border-[#E5DDD0] dark:border-[#3A342F] shadow-2xs shrink-0">
                    <div className="flex flex-nowrap gap-1 bg-[#F3ECE0] dark:bg-[#171614] p-0.5 rounded-xl shrink-0">
                      {(['AM', 'PM'] as const).map((sh) => (
                        <button
                          key={sh}
                          onClick={() => {
                            setActiveShift(sh);
                          }}
                          className={`px-3 py-1.5 rounded-lg text-xs font-black transition-all uppercase tracking-wider whitespace-nowrap ${
                            activeShift === sh
                              ? 'bg-[#DA291C] text-white shadow-xs'
                              : 'text-[#57534E] dark:text-[#B8AFA6] hover:text-[#171614] dark:hover:text-white hover:bg-white/70 dark:hover:bg-[#2E2925]'
                          }`}
                        >
                          {sh === 'AM' ? t('actividades.daily.shift_am') : t('actividades.daily.shift_pm')}
                        </button>
                      ))}
                    </div>
                    <div className="w-px h-5 bg-[#E5DDD0] dark:bg-[#3A342F] shrink-0" />
                    <div className="flex items-center flex-nowrap gap-1.5 px-1 text-[#171614] dark:text-[#FFFAF5] font-black uppercase text-xs sm:text-[13px] tracking-tight shrink-0">
                      <button
                        onClick={() => {
                          if (!confirmNavigateIfDirty()) return;
                          const prevD = subDays(selectedDay, 1);
                          setSelectedDay(prevD);
                          setCurrentWeekStart(startOfWeek(prevD, { weekStartsOn: 1 }));
                        }}
                        className="w-7 h-7 bg-white dark:bg-[#1A1816] border border-[#D8D0C2] dark:border-[#3A342F] rounded-lg flex items-center justify-center text-[#57534E] dark:text-[#D6CEC5] hover:bg-[#FEF2F2] dark:hover:bg-[#DA291C]/20 hover:border-[#DA291C]/50 hover:text-[#DA291C] dark:hover:text-[#FFC72C] transition-colors shadow-2xs shrink-0"
                      >
                        <ChevronLeft size={16} />
                      </button>
                      <span className="min-w-[100px] text-center font-black whitespace-nowrap">
                        {format(selectedDay, 'EEEE dd', { locale })}
                      </span>
                      <button
                        onClick={() => {
                          if (!confirmNavigateIfDirty()) return;
                          const nextD = addDays(selectedDay, 1);
                          setSelectedDay(nextD);
                          setCurrentWeekStart(startOfWeek(nextD, { weekStartsOn: 1 }));
                        }}
                        className="w-7 h-7 bg-white dark:bg-[#1A1816] border border-[#D8D0C2] dark:border-[#3A342F] rounded-lg flex items-center justify-center text-[#57534E] dark:text-[#D6CEC5] hover:bg-[#FEF2F2] dark:hover:bg-[#DA291C]/20 hover:border-[#DA291C]/50 hover:text-[#DA291C] dark:hover:text-[#FFC72C] transition-colors shadow-2xs shrink-0"
                      >
                        <ChevronRight size={16} />
                      </button>
                    </div>
                  </div>

                  {/* Kiosk Fullscreen Retry + Kiosk PIN Lock + Close */}
                  <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                    {!tabletFullscreen.isNativeFullscreen && !tabletFullscreen.isStandalone && !tabletFullscreen.isNativeUnsupported && (
                      <button
                        type="button"
                        data-fullscreen-retry="true"
                        data-no-touch-booster="true"
                        onClick={() => tabletFullscreen.retryNativeFullscreen()}
                        title={t('actividades.daily.kiosk_fullscreen_retry')}
                        className="inline-flex items-center gap-1 px-2.5 sm:px-3 py-1.5 rounded-full font-black text-[10px] sm:text-[11px] uppercase tracking-wider bg-[#FFF7D6] text-[#8A5300] border border-[#FFC72C] hover:bg-[#FEF0B3] dark:bg-[#FFC72C]/20 dark:text-[#FFC72C] dark:border-[#FFC72C]/50 whitespace-nowrap transition-all active:scale-95 shadow-2xs"
                      >
                        <Maximize2 className="w-3.5 h-3.5 shrink-0" />
                        <span className="hidden xl:inline">{t('actividades.daily.kiosk_fullscreen_retry')}</span>
                      </button>
                    )}

                    <button
                      type="button"
                      data-testid="kiosk-lock-toggle-btn"
                      data-fullscreen-exit={isKioskLocked ? 'true' : undefined}
                      data-no-touch-booster="true"
                      onClick={() => {
                        if (isKioskLocked) {
                          requestOrExecuteBoardAction({ type: 'unlock_kiosk' });
                        } else {
                          setIsKioskLocked(true);
                          tabletFullscreen.retryNativeFullscreen();
                        }
                      }}
                      className={`inline-flex items-center gap-1 px-2.5 sm:px-3 py-1.5 rounded-full font-black text-[10px] sm:text-[11px] uppercase tracking-wider border whitespace-nowrap transition-all active:scale-95 shadow-2xs ${
                        isKioskLocked
                          ? 'bg-[#FEF2F2] text-[#B01F15] border-[#DA291C]/40 dark:bg-[#DA291C]/20 dark:text-[#FF8A80] dark:border-[#DA291C]/60'
                          : 'bg-white text-[#57534E] border-[#D8D0C2] hover:bg-[#F3ECE0] dark:bg-[#231F1C] dark:text-[#D6CEC5] dark:border-[#3A342F]'
                      }`}
                    >
                      {isKioskLocked ? (
                        <Lock className="w-3.5 h-3.5 shrink-0" />
                      ) : (
                        <Unlock className="w-3.5 h-3.5 shrink-0" />
                      )}
                      <span className="hidden md:inline">
                        {isKioskLocked
                          ? t('actividades.daily.kiosk_locked_badge')
                          : t('actividades.daily.kiosk_lock_btn')}
                      </span>
                    </button>

                    <button
                      type="button"
                      data-testid="close-visual-board-btn"
                      data-fullscreen-exit="true"
                      data-no-touch-booster="true"
                      onClick={() => requestOrExecuteBoardAction({ type: 'exit_board' })}
                      className="bg-[#171614] hover:bg-[#2E2C28] text-white border border-[#171614] dark:bg-[#FFFAF5] dark:text-[#171614] dark:border-[#FFFAF5] dark:hover:bg-[#F3ECE0] px-4 sm:px-5 py-1.5 rounded-full font-black text-[11px] sm:text-xs uppercase tracking-widest whitespace-nowrap transition-all active:scale-95 shadow-2xs inline-flex items-center gap-1.5"
                    >
                      {isKioskLocked && <Lock className="w-3 h-3 shrink-0" />}
                      <span>{t('actividades.daily.close_board')}</span>
                    </button>
                  </div>
                </div>

                {/* Franja 1-Toque para restaurar Pantalla Completa Nativa (0px cuando está en Fullscreen o PWA) */}
                {tabletFullscreen.needsFullscreenRetry && !tabletFullscreen.isNativeUnsupported && (
                  <button
                    type="button"
                    data-testid="visual-board-fullscreen-strip"
                    data-fullscreen-retry="true"
                    data-no-touch-booster="true"
                    onClick={() => {
                      tabletFullscreen.retryNativeFullscreen();
                      void wakeLock.requestNow();
                    }}
                    className="w-full px-3 py-2 flex items-center justify-center gap-2 text-xs sm:text-sm font-black uppercase tracking-wide shrink-0 cursor-pointer touch-manipulation select-none bg-[#FEF3C7] hover:bg-[#FDE68A] text-[#92400E] border-b border-[#D97706] dark:bg-[#B45309] dark:hover:bg-[#D97706] dark:text-white dark:border-[#F59E0B] transition-colors"
                  >
                    <Maximize2 className="w-4 h-4 shrink-0" />
                    <span>{t('actividades.daily.kiosk_fullscreen_strip')}</span>
                  </button>
                )}

                {/* Auth Expired Warning in Visual Board */}
                {authExpiredBanner && (
                  <div className="bg-[#DA291C] text-white px-[2vw] py-[0.8vh] flex items-center justify-between gap-3 flex-shrink-0">
                    <div className="flex items-center gap-2 text-xs sm:text-sm font-black uppercase tracking-wider">
                      <AlertCircle size={18} />
                      <span>{t('actividades.daily.session_expired_banner')}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        window.location.href = '/login';
                      }}
                      className="px-4 py-1 rounded-full bg-white text-[#DA291C] hover:bg-[#FFF7D6] text-xs font-black uppercase tracking-widest shadow-sm transition-colors"
                    >
                      {t('actividades.daily.relogin_btn')}
                    </button>
                  </div>
                )}

                {/* Non-blocking AutoSave Rollback Toast in Visual Board */}
                {boardAutoSaveError && (
                  <div
                    role="alert"
                    data-testid="visual-board-autosave-error"
                    className="bg-[#DA291C] text-white px-[2vw] py-[0.85vh] flex items-center justify-between gap-3 flex-shrink-0 border-b border-[#FFC72C]/70 shadow-sm"
                  >
                    <div className="flex items-center gap-2 text-xs sm:text-sm font-black tracking-wide">
                      <AlertCircle size={18} className="shrink-0 text-[#FFC72C]" />
                      <span>{boardAutoSaveError}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setBoardAutoSaveError(null)}
                      aria-label={t('actividades.daily.close_board')}
                      className="p-1 rounded-lg bg-white/15 hover:bg-white/25 text-white transition-colors shrink-0"
                    >
                      <X size={16} />
                    </button>
                  </div>
                )}

                {/* Franja Compacta Interactiva: Liderazgo y Actividades Extra del turno (asignadas y vacantes con actividades) */}
                {hasExtraStrip && (
                  <div
                    data-testid="visual-board-leadership-extras-strip"
                    className="w-full bg-[#F6F1E9] dark:bg-[#1E1B18] border-b border-[#E5DDD0] dark:border-[#332E2A] px-[1.5vw] py-[0.55vh] flex items-center gap-[0.6vw] overflow-x-auto no-scrollbar flex-shrink-0"
                  >
                    <span className="text-[1.1vh] sm:text-[1.25vh] font-black uppercase tracking-widest text-[#B01F15] dark:text-[#FFC72C] whitespace-nowrap flex items-center gap-1 pr-1">
                      <Crown className="w-[1.5vh] h-[1.5vh] min-w-[12px] min-h-[12px] text-[#DA291C] dark:text-[#FFC72C]" />
                      {t('actividades.daily.board_leadership_extras')}:
                    </span>
                    <div className="flex items-center gap-[0.45vw] flex-wrap">
                      {activeExtraBoardItems.map((item) => {
                        const firstName = item.emp
                          ? item.emp.chosen_name || item.emp.first_name || ''
                          : '';
                        const lastName = item.emp?.last_name || '';
                        const shortName = item.isVacant
                          ? t('actividades.board.vacant_label')
                          : item.emp
                          ? `${firstName} ${lastName ? lastName.charAt(0) + '.' : ''}`.trim()
                          : `ID ${String(item.assignee?.employee_id || '').slice(0, 6)}`;
                        return (
                          <button
                            key={item.stationKey}
                            type="button"
                            data-touch-tap="true"
                            data-testid="visual-board-extra-slot"
                            data-station-key={item.stationKey}
                            data-vacant={item.isVacant ? 'true' : 'false'}
                            onClick={() =>
                              handleSlotClick(
                                item.stationKey,
                                item.label,
                                item.group,
                                item.emp,
                                item.assignee
                              )
                            }
                            className={`px-[0.75vw] py-[0.35vh] rounded-lg border text-left flex items-center gap-1.5 transition-all active:scale-95 cursor-pointer shadow-2xs ${
                              item.isVacant
                                ? item.isLeadership
                                  ? 'bg-white/80 dark:bg-[#1A1816]/80 border-dashed border-[#DA291C]/40 dark:border-[#DA291C]/50 text-[#78716C] dark:text-[#A89F96] hover:border-[#DA291C] hover:text-[#8F160E] dark:hover:text-[#FFD6D2]'
                                  : 'bg-white/80 dark:bg-[#1A1816]/80 border-dashed border-[#D99B00]/45 dark:border-[#FFC72C]/45 text-[#78716C] dark:text-[#A89F96] hover:border-[#D99B00] hover:text-[#6B4400] dark:hover:text-[#FFE38A]'
                                : item.isLeadership
                                ? 'bg-[#FEF2F2] dark:bg-[#DA291C]/20 border-[#DA291C]/35 dark:border-[#DA291C]/60 text-[#8F160E] dark:text-[#FFD6D2] hover:border-[#DA291C] hover:bg-[#FEE2E2]/80'
                                : 'bg-[#FFF7D6] dark:bg-[#FFC72C]/15 border-[#D99B00]/50 dark:border-[#FFC72C]/50 text-[#6B4400] dark:text-[#FFE38A] hover:border-[#D99B00] hover:bg-[#FEF0B3]'
                            }`}
                          >
                            <span className="text-[1vh] sm:text-[1.15vh] font-extrabold uppercase opacity-75 whitespace-nowrap">
                              {item.label}:
                            </span>
                            <span className={`text-[1.15vh] sm:text-[1.35vh] uppercase tracking-tight whitespace-nowrap ${item.isVacant ? 'font-bold italic opacity-75' : 'font-black'}`}>
                              {shortName}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Layout Content — Physical Workstation Floor Map (Salón, Cocina, Drive-Thru) */}
                <div
                  data-testid="visual-board-map"
                  className={`flex-1 min-h-0 flex flex-col justify-center items-center bg-[#FFFAF5] dark:bg-[#12100E] overflow-y-auto select-none relative w-full ${containerGapClass} ${containerPaddingClass}`}
                >
                  {/* Dining Area section — Pantone 123 C Oro Sombrero */}
                  <div className="flex flex-col gap-[0.3vh] relative z-10 w-full max-w-[98vw] mx-auto">
                    <div className="flex items-center justify-center gap-[1.2vh] mb-[0.35vh] w-full">
                      <div className="h-px flex-1 max-w-[14vw] bg-[#D99B00]/35 dark:bg-[#FFC72C]/30" />
                      <h2 className="inline-flex items-center gap-[0.65vh] px-[1.3vh] py-[0.25vh] rounded-full bg-[#FFF7D6] dark:bg-[#FFC72C]/15 border border-[#FFC72C]/85 dark:border-[#FFC72C]/40 text-[1.45vh] sm:text-[1.7vh] font-black text-[#8A5300] dark:text-[#FFC72C] uppercase tracking-[0.28em] leading-none">
                        <Users className="w-[1.5vh] h-[1.5vh] min-w-[12px] min-h-[12px] text-[#B45309] dark:text-[#FFC72C]" />
                        <span>{t('actividades.daily.section_salon')}</span>
                      </h2>
                      <div className="h-px flex-1 max-w-[14vw] bg-[#D99B00]/35 dark:bg-[#FFC72C]/30" />
                    </div>
                    <div className="flex flex-col items-center gap-[0.2vh] w-full">
                      <div className="grid grid-cols-2 gap-[0.5vh] w-full max-w-4xl mx-auto">
                        <BoardSlot
                          label={t('actividades.daily.board_slot_cleaning')}
                          stationKey="LIMPIEZA"
                          group="Salón"
                          assignee={getAssignee(selectedDay, `LIMPIEZA_${activeShift}`)}
                          employees={employees}
                          className={cardHeightClass}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                        <BoardSlot
                          label={t('actividades.daily.board_slot_breaks')}
                          stationKey="CUBRIR DESCANSOS (SALÓN)"
                          group="Salón"
                          assignee={getAssignee(selectedDay, `CUBRIR DESCANSOS (SALÓN)_${activeShift}`)}
                          employees={employees}
                          className={cardHeightClass}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Kitchen section — Pantone 485 C Rojo Gavilán */}
                  <div className="flex flex-col gap-[0.3vh] relative z-10 w-full max-w-[98vw] mx-auto">
                    <div className="flex items-center justify-center gap-[1.2vh] mb-[0.35vh] w-full">
                      <div className="h-px flex-1 max-w-[14vw] bg-[#DA291C]/30 dark:bg-[#DA291C]/45" />
                      <h2 className="inline-flex items-center gap-[0.65vh] px-[1.3vh] py-[0.25vh] rounded-full bg-[#FEF2F2] dark:bg-[#DA291C]/20 border border-[#DA291C]/35 dark:border-[#DA291C]/55 text-[1.45vh] sm:text-[1.7vh] font-black text-[#DA291C] dark:text-[#FF786E] uppercase tracking-[0.28em] leading-none text-center">
                        <ChefHat className="w-[1.5vh] h-[1.5vh] min-w-[12px] min-h-[12px] text-[#DA291C] dark:text-[#FF786E]" />
                        <span>{t('actividades.daily.section_kitchen')}</span>
                      </h2>
                      <div className="h-px flex-1 max-w-[14vw] bg-[#DA291C]/30 dark:bg-[#DA291C]/45" />
                    </div>
                    <div className="w-full flex flex-col items-center gap-[0.3vh]">
                      {/* Counter Line */}
                      <div className="w-full grid grid-cols-2 sm:grid-cols-7 gap-[0.3vh]">
                        <BoardSlot
                          label={t('actividades.daily.board_slot_delivery')}
                          stationKey="Uber + Salsas"
                          group="Salón"
                          assignee={getAssignee(selectedDay, `Uber + Salsas_${activeShift}`)}
                          employees={employees}
                          className={cardHeightClass}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                        <BoardSlot
                          label={t('actividades.daily.board_slot_expo')}
                          stationKey="ENTREGA"
                          group="Salón"
                          assignee={getAssignee(selectedDay, `ENTREGA_${activeShift}`)}
                          employees={employees}
                          className={cardHeightClass}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                        <BoardSlot
                          label={t('actividades.daily.board_slot_tacos')}
                          stationKey="TACOS"
                          group="Salón"
                          assignee={getAssignee(selectedDay, `TACOS_${activeShift}`)}
                          employees={employees}
                          className={cardHeightClass}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                        <BoardSlot
                          label={t('actividades.daily.board_slot_burritos')}
                          stationKey="BURRITOS"
                          group="Salón"
                          assignee={getAssignee(selectedDay, `BURRITOS_${activeShift}`)}
                          employees={employees}
                          className={cardHeightClass}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                        <BoardSlot
                          label={t('actividades.daily.board_slot_register_3')}
                          stationKey="Caja 3"
                          group="Salón"
                          assignee={getAssignee(selectedDay, `Caja 3_${activeShift}`)}
                          employees={employees}
                          className={cardHeightClass}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                        <BoardSlot
                          label={t('actividades.daily.board_slot_register_2')}
                          stationKey="Caja 2"
                          group="Salón"
                          assignee={getAssignee(selectedDay, `Caja 2_${activeShift}`)}
                          employees={employees}
                          className={cardHeightClass}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                        <BoardSlot
                          label={t('actividades.daily.board_slot_register_1')}
                          stationKey="Caja 1 / Salón"
                          group="Salón"
                          assignee={getAssignee(selectedDay, `Caja 1 / Salón_${activeShift}`)}
                          employees={employees}
                          className={cardHeightClass}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                      </div>

                      {/* Back Kitchen Line */}
                      <div className="w-full grid grid-cols-2 sm:grid-cols-4 gap-[0.3vh] mt-[0.2vh]">
                        <BoardSlot
                          label={t('actividades.daily.board_slot_meats')}
                          stationKey="CARNES"
                          group="Cocina"
                          assignee={getAssignee(selectedDay, `CARNES_${activeShift}`)}
                          employees={employees}
                          className={cardHeightClass}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                        <BoardSlot
                          label={t('actividades.daily.board_slot_tortillas')}
                          stationKey="TORTILLAS"
                          group="Cocina"
                          assignee={getAssignee(selectedDay, `TORTILLAS_${activeShift}`)}
                          employees={employees}
                          className={cardHeightClass}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                        <BoardSlot
                          label={t('actividades.daily.board_slot_tortas_mulitas')}
                          stationKey="TORTAS/MULITAS"
                          group="Cocina"
                          assignee={getAssignee(selectedDay, `TORTAS/MULITAS_${activeShift}`)}
                          employees={employees}
                          className={cardHeightClass}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                        <BoardSlot
                          label={t('actividades.daily.board_slot_tortas_quesadillas')}
                          stationKey="TORTAS/QUESADILLAS"
                          group="Cocina"
                          assignee={getAssignee(selectedDay, `TORTAS/QUESADILLAS_${activeShift}`)}
                          employees={employees}
                          className={cardHeightClass}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                      </div>

                      {/* Kitchen Bottom Line */}
                      <div className="w-full grid grid-cols-1 sm:grid-cols-3 gap-[0.3vh]">
                        <BoardSlot
                          label={t('actividades.daily.board_slot_prep')}
                          stationKey="PREPARACION"
                          group="Cocina"
                          assignee={getAssignee(selectedDay, `PREPARACION_${activeShift}`)}
                          employees={employees}
                          className={`${cardHeightClass} sm:col-span-2`}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                        <BoardSlot
                          label={t('actividades.daily.board_slot_breaks')}
                          stationKey="CUBRIR DESCANSOS (COCINA)"
                          group="Cocina"
                          assignee={getAssignee(selectedDay, `CUBRIR DESCANSOS (COCINA)_${activeShift}`)}
                          employees={employees}
                          className={cardHeightClass}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Drive Thru section */}
                  {boardHasDriveThru && (
                    <div
                      data-testid="visual-board-drive-thru-section"
                      className="flex flex-col gap-[0.3vh] relative z-10 w-full max-w-[98vw] mx-auto"
                    >
                      <div className="flex items-center justify-center gap-[1.2vh] mb-[0.35vh] w-full">
                        <div className="h-px flex-1 max-w-[14vw] bg-[#FE5000]/30 dark:bg-[#FE5000]/45" />
                        <h2 className="inline-flex items-center gap-[0.65vh] px-[1.3vh] py-[0.25vh] rounded-full bg-[#FFF4ED] dark:bg-[#FE5000]/20 border border-[#FE5000]/35 dark:border-[#FE5000]/55 text-[1.45vh] sm:text-[1.7vh] font-black text-[#C2410C] dark:text-[#FF925C] uppercase tracking-[0.28em] leading-none">
                          <Car className="w-[1.5vh] h-[1.5vh] min-w-[12px] min-h-[12px] text-[#FE5000] dark:text-[#FF925C]" />
                          <span>{t('actividades.daily.section_drive_thru')}</span>
                        </h2>
                        <div className="h-px flex-1 max-w-[14vw] bg-[#FE5000]/30 dark:bg-[#FE5000]/45" />
                      </div>
                      <div className="w-full grid grid-cols-2 sm:grid-cols-7 gap-[0.3vh] items-stretch">
                        <BoardSlot
                          label={t('actividades.daily.board_slot_window_1')}
                          stationKey="Ventana 1"
                          group="Drive-Thru"
                          assignee={getAssignee(selectedDay, `Ventana 1_${activeShift}`)}
                          employees={employees}
                          className="col-span-2 sm:col-span-1 sm:row-span-2 h-[9.5vh] sm:h-auto w-full"
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                        <BoardSlot
                          label={t('actividades.daily.board_slot_tortas_quesadillas_dt')}
                          stationKey="TORTAS/QUESADILLAS (DT)"
                          group="Drive-Thru"
                          assignee={getAssignee(selectedDay, `TORTAS/QUESADILLAS (DT)_${activeShift}`)}
                          employees={employees}
                          className={`col-span-1 sm:col-span-3 ${cardHeightClass} w-full`}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                        <BoardSlot
                          label={t('actividades.daily.board_slot_breaks')}
                          stationKey="CUBRIR DESCANSOS (DT)"
                          group="Drive-Thru"
                          assignee={getAssignee(selectedDay, `CUBRIR DESCANSOS (DT)_${activeShift}`)}
                          employees={employees}
                          className={`col-span-1 sm:col-span-3 ${cardHeightClass} w-full`}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                        <BoardSlot
                          label={t('actividades.daily.board_slot_tacos_burritos_dt')}
                          stationKey="TACOS/BURRITOS (DT)"
                          group="Drive-Thru"
                          assignee={getAssignee(selectedDay, `TACOS/BURRITOS (DT)_${activeShift}`)}
                          employees={employees}
                          className={`col-span-1 sm:col-span-2 ${cardHeightClass} w-full`}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                        <BoardSlot
                          label={t('actividades.daily.board_slot_window_2')}
                          stationKey="Ventana 2"
                          group="Drive-Thru"
                          assignee={getAssignee(selectedDay, `Ventana 2_${activeShift}`)}
                          employees={employees}
                          className={`col-span-1 sm:col-span-2 ${cardHeightClass} w-full`}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                        <BoardSlot
                          label={t('actividades.daily.board_slot_window_2b')}
                          stationKey="Ventana 2 (B)"
                          group="Drive-Thru"
                          assignee={getAssignee(selectedDay, `Ventana 2 (B)_${activeShift}`)}
                          employees={employees}
                          className={`col-span-2 sm:col-span-2 ${cardHeightClass} w-full`}
                          hasDriveThru={boardHasDriveThru}
                          onClick={handleSlotClick}
                        />
                      </div>
                    </div>
                  )}
                </div>
                {/* Subtle Live Indicator & America/Los_Angeles 12h Clock */}
                <div className="absolute bottom-2 right-4 flex items-center gap-2.5 opacity-75 pointer-events-none transform scale-75 origin-bottom-right">
                  <div className="text-right flex items-center gap-1.5">
                    <span
                      className={`w-2 h-2 rounded-full ${
                        authExpiredBanner
                          ? 'bg-[#DA291C]'
                          : realtimeConnected
                            ? 'bg-[#15803D]'
                            : 'bg-[#D99B00]'
                      }`}
                    />
                    <p
                      className={`text-[10px] font-black uppercase tracking-[0.08em] font-mono ${
                        authExpiredBanner ? 'text-[#DA291C]' : 'text-[#57534E] dark:text-[#A89F96]'
                      }`}
                    >
                      {authExpiredBanner
                        ? t('actividades.daily.live_sync_auth_required')
                        : `${t('actividades.daily.live_sync_status')}${lastLiveSyncAt ? ` · ${formatClock12hLA(lastLiveSyncAt)}` : ''}`}
                    </p>
                  </div>
                  <div className="w-px h-6 bg-[#D8D0C2] dark:bg-[#3A342F]" />
                  <div className="flex flex-col">
                    <span className="text-xl font-black text-[#171614] dark:text-[#FFFAF5] tracking-tight leading-none tabular-nums whitespace-nowrap">
                      {formatClock12hLA(liveNow)}
                    </span>
                  </div>
                </div>
            </motion.div>
          );
        })()}
        </AnimatePresence>,
        document.body
      )}

      {/* ═══════════════ SELECTED SLOT DETAILS CARD PORTAL ═══════════════ */}
      {typeof document !== 'undefined' && createPortal(
        <AnimatePresence>
          {selectedSlotForCard && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 z-[10000] w-screen h-[100dvh] bg-[#FFFAF5] dark:bg-[#12100E] flex flex-col overflow-hidden text-[#171614] dark:text-[#FFFAF5] cursor-default selection:bg-[#FFC72C]/40"
            >
              {/* Header — Brand Rojo Gavilán (#DA291C) + línea Oro Sombrero (#FFC72C) */}
              <div className="bg-[#DA291C] border-b-[3px] border-[#FFC72C] px-[2vw] py-[1.3vh] text-white relative flex-shrink-0 shadow-md">
                <button
                  onClick={() => setSelectedSlotForCard(null)}
                  className="absolute top-1/2 -translate-y-1/2 right-[2vw] p-[1vh] bg-white/15 hover:bg-white/25 border border-white/25 text-white rounded-xl transition-all z-30 active:scale-95"
                >
                  <X className="w-[2.4vh] h-[2.4vh] min-w-[20px] min-h-[20px]" />
                </button>
                <div className="w-full max-w-none pr-14 flex items-center gap-3">
                  <img
                    src="/logo.png"
                    alt="Tacos Gavilan"
                    className="w-[4.2vh] h-[4.2vh] min-w-[30px] min-h-[30px] max-w-[46px] max-h-[46px] object-contain shrink-0 select-none drop-shadow-sm"
                  />
                  <h3
                    className="font-black uppercase tracking-tight leading-none truncate"
                    style={{ fontSize: 'clamp(22px, 3.6vh, 48px)' }}
                  >
                    {selectedSlotForCard.label}
                  </h3>
                  <span className="hidden sm:inline-flex items-center px-3 py-1 rounded-full text-xs font-black tracking-widest uppercase bg-[#171614]/30 border border-[#FFC72C]/60 text-[#FFC72C] shrink-0">
                    {activeShift}
                  </span>
                </div>
              </div>

              {boardAutoSaveError && (
                <div
                  role="alert"
                  className="bg-[#991B1B] text-white px-[2vw] py-[0.85vh] flex items-center justify-between gap-3 flex-shrink-0 border-b border-[#FFC72C]/70"
                >
                  <div className="flex items-center gap-2 text-xs sm:text-sm font-black tracking-wide">
                    <AlertCircle size={18} className="shrink-0 text-[#FFC72C]" />
                    <span>{boardAutoSaveError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setBoardAutoSaveError(null)}
                    aria-label={t('actividades.daily.close_board')}
                    className="p-1 rounded-lg bg-white/15 hover:bg-white/25 text-white transition-colors shrink-0"
                  >
                    <X size={16} />
                  </button>
                </div>
              )}

              {/* Content — 100% Viewport-Coupled (Adapts dynamically to screen height & width) */}
              <div className="flex-1 overflow-y-auto md:overflow-hidden custom-scrollbar px-[1.5vw] py-[1.5vh] flex flex-col min-h-0 w-full max-w-none">
                <div className="w-full max-w-none flex-1 flex flex-col min-h-0">
                  {(() => {
                    const shiftStationKey = `${selectedSlotForCard.stationKey}_${activeShift}`;
                    const currentAssignee = getAssignee(selectedDay, shiftStationKey);
                    const currentEmp = currentAssignee
                      ? employees.find((e) => String(e.id) === String(currentAssignee.employee_id)) || (currentAssignee as any).toast_employees
                      : null;

                    if (!isReassigning || !canEditAssignments) {
                      // Display Employee Profile (or Station Header if vacant & read-only) + Activities
                      // Collect activities from ALL stations this employee is assigned to (not just the clicked one)
                      const empAssignments = currentEmp
                        ? assignments.filter(a => 
                            a.assignment_date === selectedDateStr && 
                            String(a.employee_id) === String(currentEmp.id) &&
                            a.sub_position?.endsWith(`_${activeShift}`)
                          )
                        : [];
                      const empStationKeys = empAssignments.map(a => a.main_station).filter(Boolean);
                      // Ensure current station is included
                      const clickedStation = selectedSlotForCard.stationKey || selectedSlotForCard.label;
                      if (!empStationKeys.includes(clickedStation)) {
                        empStationKeys.push(clickedStation);
                      }
                      // Merge activities from all assigned stations, deduplicated by occurrence_key (a.id)
                      // preserving all source stations so legitimate multi-time occurrences are never collapsed.
                      const byOccurrence = new Map<string, PositionActivity & { sourceStations: string[] }>();
                      empStationKeys.forEach((sk) => {
                        const acts: PositionActivity[] = activityMap[sk] || [];
                        acts.forEach((a) => {
                          const key =
                            a.id ||
                            `${a.activity_id || normalizeText(a.operating_procedures?.activity || '')}::${a.operating_procedures?.start_time || 'NO_TIME'}::${a.shift}`;
                          const existing = byOccurrence.get(key);
                          if (!existing) {
                            byOccurrence.set(key, { ...a, sourceStations: [sk] });
                          } else if (!existing.sourceStations.includes(sk)) {
                            existing.sourceStations.push(sk);
                          }
                        });
                      });
                      const stationActivitiesList = Array.from(byOccurrence.values());
                      const hasMultipleStations = empStationKeys.length > 1;

                      // Sort activities identically to Paso 1, Paso 3 & ChecklistMode:
                      // (business-day effective time 6:00 AM–5:59 AM, order_index/sort_order, activity_id)
                      const sortedActivities = [...stationActivitiesList].sort((a, b) => {
                        const procA = a.operating_procedures;
                        const procB = b.operating_procedures;
                        const minA = getBusinessDaySortMinutes(getAdjustedProcTime(procA));
                        const minB = getBusinessDaySortMinutes(getAdjustedProcTime(procB));
                        if (minA !== minB) return minA - minB;
                        const ordA = Number.isFinite(Number(a.sort_order)) ? Number(a.sort_order) : 9999;
                        const ordB = Number.isFinite(Number(b.sort_order)) ? Number(b.sort_order) : 9999;
                        if (ordA !== ordB) return ordA - ordB;
                        const idA = String(procA?.id || a.activity_id || a.id || '');
                        const idB = String(procB?.id || b.activity_id || b.id || '');
                        if (idA !== idB) return idA.localeCompare(idB);
                        return (procA?.activity || '').localeCompare(procB?.activity || '');
                      });

                      const totalActivities = sortedActivities.length;
                      
                      // Dynamic grid columns & rows coupled to activity count + screen aspect ratio + pinch/button zoom
                      const baseCols =
                        totalActivities <= 2
                          ? Math.max(1, totalActivities)
                          : totalActivities <= 4
                          ? 2
                          : totalActivities <= 9
                          ? 3
                          : totalActivities <= 16
                          ? 4
                          : 5;
                      const numCols =
                        boardActivitiesZoom >= 2.1
                          ? 1
                          : boardActivitiesZoom >= 1.7
                          ? Math.min(2, baseCols)
                          : boardActivitiesZoom >= 1.4
                          ? Math.min(3, baseCols)
                          : boardActivitiesZoom >= 1.15
                          ? Math.min(4, baseCols)
                          : baseCols;
                      const baseRows = Math.max(1, Math.ceil(totalActivities / baseCols));
                      const numRows = Math.max(1, Math.ceil(totalActivities / numCols));
                      const isZoomedActivities = boardActivitiesZoom > 1.02;

                      // Fluid viewport-coupled typography (`clamp(min, vh/vw, max)`) scaled by baseRows and boardActivitiesZoom
                      const baseTitleClamp =
                        baseRows <= 2
                          ? 'clamp(16px, 2.3vh, 28px)'
                          : baseRows === 3
                          ? 'clamp(14px, 1.95vh, 23px)'
                          : baseRows === 4
                          ? 'clamp(13px, 1.65vh, 19px)'
                          : 'clamp(12px, 1.4vh, 17px)';
                      const titleFontStyle = isZoomedActivities
                        ? `calc(${baseTitleClamp} * ${boardActivitiesZoom})`
                        : baseTitleClamp;

                      const baseDescClamp =
                        baseRows <= 2
                          ? 'clamp(13px, 1.8vh, 22px)'
                          : baseRows === 3
                          ? 'clamp(12px, 1.5vh, 18px)'
                          : baseRows === 4
                          ? 'clamp(11px, 1.3vh, 15.5px)'
                          : 'clamp(10.5px, 1.15vh, 14px)';
                      const descFontStyle = isZoomedActivities
                        ? `calc(${baseDescClamp} * ${boardActivitiesZoom})`
                        : baseDescClamp;

                      const baseBadgeClamp =
                        baseRows <= 2
                          ? 'clamp(10px, 1.2vh, 15px)'
                          : baseRows === 3
                          ? 'clamp(9.5px, 1.05vh, 13px)'
                          : 'clamp(9px, 0.95vh, 12px)';
                      const badgeFontStyle = isZoomedActivities
                        ? `calc(${baseBadgeClamp} * ${Math.min(1.8, boardActivitiesZoom)})`
                        : baseBadgeClamp;

                      const baseClockClamp =
                        baseRows <= 2
                          ? 'clamp(12px, 1.5vh, 19px)'
                          : baseRows === 3
                          ? 'clamp(11px, 1.3vh, 16px)'
                          : 'clamp(10px, 1.15vh, 14px)';
                      const clockFontStyle = isZoomedActivities
                        ? `calc(${baseClockClamp} * ${Math.min(1.9, boardActivitiesZoom)})`
                        : baseClockClamp;

                      const baseCardPaddingClamp =
                        baseRows <= 2
                          ? 'clamp(12px, 1.8vh, 24px)'
                          : baseRows === 3
                          ? 'clamp(10px, 1.4vh, 18px)'
                          : 'clamp(8px, 1.1vh, 14px)';
                      const cardPaddingStyle = isZoomedActivities
                        ? `calc(${baseCardPaddingClamp} * ${Math.min(1.6, boardActivitiesZoom)})`
                        : baseCardPaddingClamp;

                      const gridGapStyle =
                        baseRows <= 2
                          ? 'clamp(10px, 1.5vh, 20px)'
                          : baseRows === 3
                          ? 'clamp(8px, 1.2vh, 16px)'
                          : 'clamp(6px, 0.9vh, 12px)';

                      return (
                        <div className="flex flex-col md:flex-row gap-[1.5vw] flex-1 min-h-0 h-full w-full">
                          {/* Profile Info & Actions Column — Viewport-coupled width (18vw, clamped 210px..290px) */}
                          <div
                            className="w-full md:w-[18vw] md:min-w-[210px] md:max-w-[290px] flex flex-col h-auto md:h-full flex-shrink-0"
                          >
                            <div className="bg-white dark:bg-[#1E1B18] p-[2vh] rounded-[2vh] shadow-sm border border-[#E8DFD3] dark:border-[#332E2A] flex flex-col justify-between h-full">
                              {/* Profile section */}
                              <div className="flex flex-col items-center text-center my-auto py-[1.5vh]">
                                <div
                                  className={`${currentEmp ? 'bg-[#DA291C] text-white ring-4 ring-[#FFC72C]/45' : 'bg-[#E5DDD0] dark:bg-[#2E2925] text-[#78716C] dark:text-[#A89F96]'} rounded-[2vh] flex items-center justify-center font-black shadow-md mb-[1.5vh]`}
                                  style={{
                                    width: 'clamp(56px, 8.5vh, 100px)',
                                    height: 'clamp(56px, 8.5vh, 100px)',
                                    fontSize: 'clamp(24px, 4vh, 48px)',
                                  }}
                                >
                                  {currentEmp ? (currentEmp.chosen_name || currentEmp.first_name)?.[0]?.toUpperCase() : '—'}
                                </div>
                                <h4
                                  className="font-black text-[#171614] dark:text-[#FFFAF5] uppercase leading-tight mb-[0.4vh] break-words w-full"
                                  style={{ fontSize: 'clamp(18px, 2.5vh, 30px)' }}
                                >
                                  {currentEmp ? (currentEmp.chosen_name || currentEmp.first_name) : t('actividades.daily.vacant')}
                                </h4>
                                <p
                                  className="font-bold text-[#78716C] dark:text-[#A89F96] uppercase tracking-widest truncate w-full"
                                  style={{ fontSize: 'clamp(11px, 1.35vh, 16px)' }}
                                >
                                  {currentEmp ? currentEmp.last_name : selectedSlotForCard.label}
                                </p>
                              </div>

                              {/* Action Buttons section (PIN-protected when Kiosk Lock is active) */}
                              {canEditAssignments && (
                                <div className="flex flex-col gap-[1vh] mt-[1.5vh]">
                                  {currentEmp && empAssignments.length > 1 && (
                                    <button
                                      type="button"
                                      data-no-touch-booster="true"
                                      onClick={() => {
                                        const targetKey = selectedSlotForCard.stationKey || selectedSlotForCard.label;
                                        requestOrExecuteBoardAction({
                                          type: 'remove_single',
                                          targetKey,
                                          group: currentAssignee?.station_group || getSectionForStation(targetKey),
                                        });
                                      }}
                                      className="w-full flex items-center justify-center gap-2 py-[1.1vh] px-3 bg-[#FFFAF5] hover:bg-[#F3ECE0] text-[#57534E] border border-[#D8D0C2] dark:bg-[#292420] dark:hover:bg-[#3A342F] dark:text-[#D6CEC5] dark:border-[#3A342F] rounded-[1.2vh] font-extrabold uppercase tracking-wider transition-all shadow-2xs active:scale-95"
                                      style={{ fontSize: 'clamp(10px, 1.2vh, 14px)' }}
                                    >
                                      <X className="w-[1.6vh] h-[1.6vh] min-w-[14px] min-h-[14px] flex-shrink-0" />
                                      <span>{t('actividades.daily.remove_from_station')}</span>
                                    </button>
                                  )}
                                  {currentEmp && (
                                    !isKioskLocked && confirmingAbsentEmpId === String(currentEmp.id) ? (
                                      <div className="w-full flex items-center gap-1.5">
                                        <button
                                          type="button"
                                          data-no-touch-booster="true"
                                          onClick={() => {
                                            setConfirmingAbsentEmpId(null);
                                            requestOrExecuteBoardAction({
                                              type: 'mark_absent_all',
                                              employeeId: String(currentEmp.id),
                                            });
                                          }}
                                          className="flex-1 flex items-center justify-center gap-1.5 py-[1.3vh] px-2.5 bg-[#DA291C] hover:bg-[#B01F15] text-white rounded-[1.2vh] font-black uppercase tracking-wider transition-all shadow-sm active:scale-95"
                                          style={{ fontSize: 'clamp(10px, 1.2vh, 14px)' }}
                                        >
                                          <UserMinus className="w-[1.6vh] h-[1.6vh] min-w-[14px] min-h-[14px] shrink-0" />
                                          <span>{t('actividades.daily.board_confirm_absent_inline')}</span>
                                        </button>
                                        <button
                                          type="button"
                                          data-no-touch-booster="true"
                                          onClick={() => setConfirmingAbsentEmpId(null)}
                                          className="py-[1.3vh] px-3 bg-white dark:bg-[#292420] text-[#57534E] dark:text-[#D6CEC5] border border-[#D8D0C2] dark:border-[#3A342F] rounded-[1.2vh] font-extrabold uppercase tracking-wider transition-all active:scale-95"
                                          style={{ fontSize: 'clamp(10px, 1.2vh, 14px)' }}
                                        >
                                          {t('actividades.daily.board_cancel_inline')}
                                        </button>
                                      </div>
                                    ) : (
                                      <button
                                        type="button"
                                        data-no-touch-booster="true"
                                        onClick={() => {
                                          if (isKioskLocked) {
                                            requestOrExecuteBoardAction({
                                              type: 'mark_absent_all',
                                              employeeId: String(currentEmp.id),
                                            });
                                            return;
                                          }
                                          setConfirmingAbsentEmpId(String(currentEmp.id));
                                        }}
                                        className="w-full flex items-center justify-center gap-2 py-[1.3vh] px-3 bg-[#FEF2F2] hover:bg-[#FEE2E2] text-[#B01F15] border-2 border-[#DA291C]/35 dark:bg-[#DA291C]/15 dark:hover:bg-[#DA291C]/25 dark:text-[#FF8A80] dark:border-[#DA291C]/50 rounded-[1.2vh] font-black uppercase tracking-wider transition-all shadow-2xs active:scale-95"
                                        style={{ fontSize: 'clamp(11px, 1.3vh, 15px)' }}
                                      >
                                        <UserMinus className="w-[1.8vh] h-[1.8vh] min-w-[15px] min-h-[15px] flex-shrink-0" />
                                        <span>
                                          {empAssignments.length > 1
                                            ? `${t('actividades.daily.mark_absent_all_stations')} (${empAssignments.length})`
                                            : t('actividades.daily.mark_absent')}
                                        </span>
                                      </button>
                                    )
                                  )}
                                  <button
                                    type="button"
                                    data-no-touch-booster="true"
                                    onClick={() => requestOrExecuteBoardAction({ type: 'change_person' })}
                                    className="w-full flex items-center justify-center gap-2 py-[1.3vh] px-3 bg-[#DA291C] hover:bg-[#B01F15] text-white rounded-[1.2vh] font-black uppercase tracking-wider transition-all shadow-sm active:scale-95"
                                    style={{ fontSize: 'clamp(11px, 1.3vh, 15px)' }}
                                  >
                                    <RefreshCw className="w-[1.8vh] h-[1.8vh] min-w-[15px] min-h-[15px] flex-shrink-0" />
                                    {t('actividades.daily.change_person')}
                                  </button>
                                </div>
                              )}
                            </div>
                          </div>

                          {/* Activities checklist — Auto-fits 100% of remaining viewport width & height */}
                          <div className="flex-1 min-w-0 flex flex-col min-h-0 h-full">
                            <div className="relative overflow-hidden bg-white dark:bg-[#1E1B18] p-[1.8vh] sm:p-[2.2vh] rounded-[2vh] shadow-sm border border-[#E8DFD3] dark:border-[#332E2A] h-full flex flex-col min-h-0">
                              <div className="flex flex-wrap items-center justify-between gap-2 mb-[1.2vh] pb-[1vh] border-b border-[#EFE8DC] dark:border-[#332E2A] flex-shrink-0">
                                <div className="flex items-center gap-[1vh]">
                                  <div className="p-[0.8vh] bg-[#DA291C] text-white rounded-[0.9vh] shadow-sm">
                                    <ClipboardList className="w-[2vh] h-[2vh] min-w-[18px] min-h-[18px]" />
                                  </div>
                                  <h5
                                    className="font-black text-[#171614] dark:text-[#FFFAF5] uppercase tracking-tight"
                                    style={{ fontSize: 'clamp(16px, 2.2vh, 26px)' }}
                                  >
                                    {t('actividades.daily.activities_label')}
                                  </h5>
                                  <span className="hidden lg:inline-block text-[11px] font-bold text-[#78716C] dark:text-[#A89F96] ml-2">
                                    ({t('actividades.daily.pinch_or_tap_hint')})
                                  </span>
                                </div>
                                <div className="flex items-center gap-2 sm:gap-3">
                                  {/* Zoom Controls (− / 100% / +) */}
                                  <div className="flex items-center bg-[#F6F1E9] dark:bg-[#292420] rounded-full p-1 border border-[#E5DDD0] dark:border-[#3A342F] shadow-inner">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setBoardActivitiesZoom((prev) =>
                                          Math.max(1, Number((prev - 0.25).toFixed(2)))
                                        )
                                      }
                                      disabled={boardActivitiesZoom <= 1}
                                      title={t('actividades.daily.zoom_out')}
                                      className="p-1.5 sm:px-2.5 sm:py-1 rounded-full text-[#171614] dark:text-[#FFFAF5] hover:bg-white dark:hover:bg-[#3A342F] disabled:opacity-35 disabled:pointer-events-none transition-all active:scale-95 flex items-center gap-1 font-black text-xs"
                                    >
                                      <ZoomOut className="w-4 h-4 sm:w-[18px] sm:h-[18px]" />
                                      <span className="hidden sm:inline">{t('actividades.daily.zoom_out')}</span>
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setBoardActivitiesZoom(1)}
                                      title={t('actividades.daily.zoom_reset')}
                                      className={`px-2.5 py-1 rounded-full font-black text-xs tracking-wider transition-all ${
                                        boardActivitiesZoom > 1.02
                                          ? 'bg-[#DA291C] text-white shadow-sm'
                                          : 'text-[#57534E] dark:text-[#D6CEC5] hover:bg-white/80 dark:hover:bg-[#3A342F]'
                                      }`}
                                    >
                                      {Math.round(boardActivitiesZoom * 100)}%
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setBoardActivitiesZoom((prev) =>
                                          Math.min(2.5, Number((prev + 0.25).toFixed(2)))
                                        )
                                      }
                                      disabled={boardActivitiesZoom >= 2.5}
                                      title={t('actividades.daily.zoom_in')}
                                      className="p-1.5 sm:px-2.5 sm:py-1 rounded-full text-[#171614] dark:text-[#FFFAF5] hover:bg-white dark:hover:bg-[#3A342F] disabled:opacity-35 disabled:pointer-events-none transition-all active:scale-95 flex items-center gap-1 font-black text-xs"
                                    >
                                      <ZoomIn className="w-4 h-4 sm:w-[18px] sm:h-[18px]" />
                                      <span className="hidden sm:inline">{t('actividades.daily.zoom_in')}</span>
                                    </button>
                                  </div>
                                  <span
                                    className="bg-[#FFF7D6] dark:bg-[#FFC72C]/15 text-[#8A5300] dark:text-[#FFC72C] border border-[#FFC72C]/75 dark:border-[#FFC72C]/40 py-[0.45vh] px-[1.4vh] rounded-full font-black uppercase tracking-widest"
                                    style={{ fontSize: 'clamp(10px, 1.25vh, 15px)' }}
                                  >
                                    {format(selectedDay, 'EEEE dd', { locale })}
                                  </span>
                                </div>
                              </div>
                              <div
                                ref={activitiesScrollRef}
                                onScroll={checkActivitiesScroll}
                                onTouchStart={handleActivitiesTouchStart}
                                onTouchMove={handleActivitiesTouchMove}
                                onTouchEnd={handleActivitiesTouchEnd}
                                onTouchCancel={handleActivitiesTouchEnd}
                                onWheel={handleActivitiesWheel}
                                style={{ touchAction: 'pan-y' }}
                                className="flex-1 overflow-y-auto custom-scrollbar pr-0.5 min-h-0 pb-2"
                              >
                                {sortedActivities.length > 0 ? (
                                  <div 
                                    className={`grid ${isZoomedActivities ? 'h-auto' : 'h-full min-h-full'}`}
                                    style={{
                                      gap: gridGapStyle,
                                      gridTemplateColumns: `repeat(${numCols}, minmax(0, 1fr))`,
                                      gridTemplateRows: isZoomedActivities
                                        ? 'auto'
                                        : `repeat(${numRows}, minmax(max-content, 1fr))`
                                    }}
                                  >
                                    {sortedActivities.map((pa, i) => {
                                      const proc = pa.operating_procedures;
                                      if (!proc) return null;
                                      const adjTime = getAdjustedProcTime(proc);
                                      
                                      const category = (proc.shift_type || 'REGULAR').toUpperCase();
                                      const isApertura = category.includes('APE') || category.includes('OPEN');
                                      const isCierre = category.includes('CIE') || category.includes('CLOSE');
                                      
                                      const badgeColor = isApertura
                                        ? 'bg-[#FFF7D6] dark:bg-[#FFC72C]/20 text-[#8A5300] dark:text-[#FFC72C] border-[#FFC72C]/80 dark:border-[#FFC72C]/45'
                                        : isCierre
                                        ? 'bg-[#171614] dark:bg-[#3A342F] text-[#FFC72C] dark:text-[#FFE38A] border-[#171614] dark:border-[#57534E]'
                                        : 'bg-[#FEF2F2] dark:bg-[#DA291C]/20 text-[#B01F15] dark:text-[#FF8A80] border-[#DA291C]/35 dark:border-[#DA291C]/50';

                                      return (
                                        <div
                                          key={i}
                                          role="button"
                                          tabIndex={0}
                                          onClick={() => setExpandedBoardActivityIndex(i)}
                                          onKeyDown={(e) => {
                                            if (e.key === 'Enter' || e.key === ' ') {
                                              e.preventDefault();
                                              setExpandedBoardActivityIndex(i);
                                            }
                                          }}
                                          title={t('actividades.daily.expand_activity')}
                                          style={{ padding: cardPaddingStyle }}
                                          className="group cursor-pointer flex flex-col justify-between bg-[#FFFAF5] dark:bg-[#171513] border border-[#E8DFD3] dark:border-[#332E2A] rounded-[1.4vh] hover:bg-[#FFF7D6]/45 dark:hover:bg-[#DA291C]/15 hover:border-[#DA291C]/55 dark:hover:border-[#FFC72C]/60 active:scale-[0.99] transition-all shadow-2xs h-full min-h-0 text-left"
                                        >
                                          <div className="mb-[0.6vh]">
                                            <div className="flex items-center justify-between gap-2 mb-[0.5vh]">
                                              <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                                                <span
                                                  style={{ fontSize: badgeFontStyle }}
                                                  className={`inline-block px-[0.8vh] py-[0.2vh] font-extrabold rounded border uppercase tracking-wider ${badgeColor}`}
                                                >
                                                  {proc.shift_type || 'REGULAR'}
                                                </span>
                                                {hasMultipleStations && pa.sourceStations.length > 0 && (
                                                  <span
                                                    style={{ fontSize: badgeFontStyle }}
                                                    className="inline-block px-[0.7vh] py-[0.2vh] font-extrabold rounded border uppercase tracking-wider bg-slate-100 dark:bg-[#292420] text-[#57534E] dark:text-[#D6CEC5] border-[#D8D0C2] dark:border-[#3A342F] truncate max-w-[180px]"
                                                  >
                                                    {pa.sourceStations.join(' · ')}
                                                  </span>
                                                )}
                                              </div>
                                              <Maximize2 className="w-3.5 h-3.5 text-[#A89F96] dark:text-[#6B635B] group-hover:text-[#DA291C] dark:group-hover:text-[#FFC72C] transition-colors flex-shrink-0" />
                                            </div>
                                            <span
                                              style={{ fontSize: titleFontStyle }}
                                              className="block font-black text-[#171614] dark:text-[#FFFAF5] tracking-tight leading-snug"
                                            >
                                              {proc.activity}
                                            </span>
                                            {proc.description && (
                                              <span
                                                style={{ fontSize: descFontStyle }}
                                                className="block font-medium text-[#57534E] dark:text-[#D6CEC5] leading-snug mt-[0.5vh]"
                                              >
                                                {sanitizeUnsafeProcedureDescription(proc.description)}
                                              </span>
                                            )}
                                          </div>
                                          <div className="flex items-center justify-between mt-[0.6vh] pt-[0.6vh] border-t border-[#E8DFD3]/80 dark:border-[#332E2A] flex-shrink-0">
                                            {adjTime ? (
                                              <div className="flex items-center gap-[0.6vh]">
                                                <Clock className="w-[1.6vh] h-[1.6vh] min-w-[13px] min-h-[13px] text-[#FE5000] dark:text-[#FFC72C] flex-shrink-0" />
                                                <span
                                                  style={{ fontSize: clockFontStyle }}
                                                  className="font-extrabold text-[#B45309] dark:text-[#FFC72C] uppercase tracking-wider"
                                                >
                                                  {formatActivityTime(adjTime)}
                                                </span>
                                              </div>
                                            ) : (
                                              <div className="inline-flex items-center gap-[0.5vh] px-[0.8vh] py-[0.2vh] rounded-md bg-[#FFF7D6] dark:bg-[#FFC72C]/15 border border-[#FFC72C]/70 dark:border-[#FFC72C]/35">
                                                <Clock className="w-[1.4vh] h-[1.4vh] min-w-[12px] min-h-[12px] text-[#B45309] dark:text-[#FFC72C] flex-shrink-0" />
                                                <span
                                                  style={{ fontSize: clockFontStyle }}
                                                  className="font-extrabold text-[#8A5300] dark:text-[#FFC72C] uppercase tracking-wider"
                                                >
                                                  {t('procedures.form.all_day')}
                                                </span>
                                              </div>
                                            )}
                                            <CheckCircle2 className="w-[2vh] h-[2vh] min-w-[16px] min-h-[16px] text-[#DA291C]/50 dark:text-[#FFC72C]/60 group-hover:text-[#DA291C] dark:group-hover:text-[#FFC72C] transition-colors flex-shrink-0" />
                                          </div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                ) : (
                                  <div className="py-16 flex flex-col items-center justify-center opacity-40 h-full text-[#78716C] dark:text-[#A89F96]">
                                    <ClipboardList size={48} className="mb-3" />
                                    <p className="text-sm font-black uppercase tracking-widest">
                                      {t('actividades.daily.no_activities_assigned')}
                                    </p>
                                  </div>
                                )}
                              </div>

                              {/* Expanded Single Activity Lightbox Overlay (Tap any card to read in giant font) */}
                              <AnimatePresence>
                                {expandedBoardActivityIndex !== null && sortedActivities[expandedBoardActivityIndex] && (() => {
                                  const expPa = sortedActivities[expandedBoardActivityIndex];
                                  const expProc = expPa?.operating_procedures;
                                  if (!expProc) return null;
                                  const expTime = getAdjustedProcTime(expProc);
                                  const expCategory = (expProc.shift_type || 'REGULAR').toUpperCase();
                                  const expApertura = expCategory.includes('APE') || expCategory.includes('OPEN');
                                  const expCierre = expCategory.includes('CIE') || expCategory.includes('CLOSE');
                                  const expBadgeColor = expApertura
                                    ? 'bg-[#FFF7D6] dark:bg-[#FFC72C]/20 text-[#8A5300] dark:text-[#FFC72C] border-[#FFC72C]/80 dark:border-[#FFC72C]/45'
                                    : expCierre
                                    ? 'bg-[#171614] dark:bg-[#3A342F] text-[#FFC72C] dark:text-[#FFE38A] border-[#171614] dark:border-[#57534E]'
                                    : 'bg-[#FEF2F2] dark:bg-[#DA291C]/20 text-[#B01F15] dark:text-[#FF8A80] border-[#DA291C]/35 dark:border-[#DA291C]/50';

                                  return (
                                    <motion.div
                                      initial={{ opacity: 0, scale: 0.96 }}
                                      animate={{ opacity: 1, scale: 1 }}
                                      exit={{ opacity: 0, scale: 0.96 }}
                                      onClick={() => setExpandedBoardActivityIndex(null)}
                                      className="absolute inset-0 z-30 bg-[#171614]/75 backdrop-blur-sm p-3 sm:p-6 flex items-center justify-center"
                                    >
                                      <div
                                        onClick={(e) => e.stopPropagation()}
                                        className="w-full max-w-4xl max-h-full bg-white dark:bg-[#1E1B18] border-2 border-[#DA291C]/45 dark:border-[#FFC72C]/50 rounded-3xl shadow-2xl p-5 sm:p-8 flex flex-col justify-between overflow-y-auto"
                                      >
                                        <div>
                                          <div className="flex flex-wrap items-center justify-between gap-3 pb-4 mb-5 border-b border-[#E8DFD3] dark:border-[#332E2A]">
                                            <div className="flex items-center gap-3 flex-wrap">
                                              <span className={`px-3.5 py-1.5 text-sm sm:text-base font-black rounded-xl border uppercase tracking-wider ${expBadgeColor}`}>
                                                {expProc.shift_type || 'REGULAR'}
                                              </span>
                                              {hasMultipleStations && expPa.sourceStations.length > 0 && (
                                                <span className="px-3 py-1.5 text-xs sm:text-sm font-black rounded-xl border uppercase tracking-wider bg-slate-100 dark:bg-[#292420] text-[#57534E] dark:text-[#D6CEC5] border-[#D8D0C2] dark:border-[#3A342F]">
                                                  {expPa.sourceStations.join(' · ')}
                                                </span>
                                              )}
                                              <span className="text-sm sm:text-base font-black text-[#78716C] dark:text-[#A89F96] uppercase tracking-widest">
                                                {expandedBoardActivityIndex + 1} / {sortedActivities.length}
                                              </span>
                                            </div>
                                            <div className="flex items-center gap-3">
                                              {expTime ? (
                                                <div className="flex items-center gap-2 bg-[#FFF7D6] dark:bg-[#FFC72C]/15 border border-[#FFC72C] dark:border-[#FFC72C]/40 px-3.5 py-1.5 rounded-xl">
                                                  <Clock className="w-5 h-5 text-[#FE5000] dark:text-[#FFC72C]" />
                                                  <span className="text-base sm:text-lg font-black text-[#8A5300] dark:text-[#FFC72C] uppercase tracking-wider">
                                                    {formatActivityTime(expTime)}
                                                  </span>
                                                </div>
                                              ) : (
                                                <div className="flex items-center gap-2 bg-[#FFF7D6] dark:bg-[#FFC72C]/15 border border-[#FFC72C] dark:border-[#FFC72C]/40 px-3.5 py-1.5 rounded-xl">
                                                  <Clock className="w-5 h-5 text-[#FE5000] dark:text-[#FFC72C]" />
                                                  <span className="text-base sm:text-lg font-black text-[#8A5300] dark:text-[#FFC72C] uppercase tracking-wider">
                                                    {t('procedures.form.all_day')}
                                                  </span>
                                                </div>
                                              )}
                                              <button
                                                type="button"
                                                onClick={() => setExpandedBoardActivityIndex(null)}
                                                className="p-2.5 rounded-xl bg-[#F6F1E9] hover:bg-[#EDE4D6] dark:bg-[#292420] dark:hover:bg-[#3A342F] text-[#171614] dark:text-[#FFFAF5] transition-all active:scale-95"
                                                title={t('actividades.daily.close_expanded')}
                                              >
                                                <X className="w-6 h-6" />
                                              </button>
                                            </div>
                                          </div>

                                          <h3
                                            className="font-black text-[#171614] dark:text-[#FFFAF5] tracking-tight leading-tight mb-4"
                                            style={{ fontSize: 'clamp(22px, 3.8vh, 42px)' }}
                                          >
                                            {expProc.activity}
                                          </h3>

                                          {expProc.description && (
                                            <p
                                              className="font-semibold text-[#3F3B37] dark:text-[#E5DDD0] leading-relaxed whitespace-pre-line"
                                              style={{ fontSize: 'clamp(17px, 2.7vh, 30px)' }}
                                            >
                                              {sanitizeUnsafeProcedureDescription(expProc.description)}
                                            </p>
                                          )}
                                        </div>

                                        <div className="flex items-center justify-between gap-3 pt-5 mt-6 border-t border-[#E8DFD3] dark:border-[#332E2A]">
                                          <button
                                            type="button"
                                            disabled={expandedBoardActivityIndex <= 0}
                                            onClick={() =>
                                              setExpandedBoardActivityIndex((prev) =>
                                                prev !== null && prev > 0 ? prev - 1 : prev
                                              )
                                            }
                                            className="flex items-center gap-2 px-5 py-3 rounded-2xl bg-[#F6F1E9] hover:bg-[#EDE4D6] dark:bg-[#292420] dark:hover:bg-[#3A342F] text-[#171614] dark:text-[#FFFAF5] border border-[#E5DDD0] dark:border-[#3A342F] font-black uppercase tracking-wider text-sm sm:text-base disabled:opacity-35 disabled:pointer-events-none transition-all active:scale-95"
                                          >
                                            <ChevronLeft className="w-5 h-5" />
                                            <span>{t('actividades.daily.prev_activity')}</span>
                                          </button>

                                          <button
                                            type="button"
                                            onClick={() => setExpandedBoardActivityIndex(null)}
                                            className="px-6 py-3 rounded-2xl bg-[#DA291C] hover:bg-[#B01F15] text-white font-black uppercase tracking-wider text-sm sm:text-base shadow-md transition-all active:scale-95"
                                          >
                                            {t('actividades.daily.close_expanded')}
                                          </button>

                                          <button
                                            type="button"
                                            disabled={expandedBoardActivityIndex >= sortedActivities.length - 1}
                                            onClick={() =>
                                              setExpandedBoardActivityIndex((prev) =>
                                                prev !== null && prev < sortedActivities.length - 1 ? prev + 1 : prev
                                              )
                                            }
                                            className="flex items-center gap-2 px-5 py-3 rounded-2xl bg-[#F6F1E9] hover:bg-[#EDE4D6] dark:bg-[#292420] dark:hover:bg-[#3A342F] text-[#171614] dark:text-[#FFFAF5] border border-[#E5DDD0] dark:border-[#3A342F] font-black uppercase tracking-wider text-sm sm:text-base disabled:opacity-35 disabled:pointer-events-none transition-all active:scale-95"
                                          >
                                            <span>{t('actividades.daily.next_activity')}</span>
                                            <ChevronRight className="w-5 h-5" />
                                          </button>
                                        </div>
                                      </div>
                                    </motion.div>
                                  );
                                })()}
                              </AnimatePresence>

                              {/* Animated Downward Scroll Indicator when there are more activities below */}
                              <AnimatePresence>
                                {canScrollDownActivities && (
                                  <>
                                    <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-white via-white/85 to-transparent dark:from-[#1E1B18] dark:via-[#1E1B18]/85 z-10" />
                                    <motion.button
                                      type="button"
                                      initial={{ opacity: 0, y: 12 }}
                                      animate={{ opacity: 1, y: 0 }}
                                      exit={{ opacity: 0, y: 12 }}
                                      onClick={() => {
                                        const el = activitiesScrollRef.current;
                                        if (el) {
                                          el.scrollBy({
                                            top: Math.max(240, el.clientHeight * 0.72),
                                            behavior: 'smooth',
                                          });
                                        }
                                      }}
                                      className="absolute bottom-3 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 px-5 py-2.5 rounded-full bg-[#DA291C] hover:bg-[#B01F15] text-white font-black text-xs sm:text-sm uppercase tracking-wider shadow-[0_8px_25px_rgba(218,41,28,0.42)] border-2 border-[#FFC72C]/85 dark:border-[#FFC72C]/70 cursor-pointer active:scale-95 transition-all"
                                    >
                                      <ChevronDown className="w-5 h-5 animate-bounce stroke-[3]" />
                                      <span>{t('actividades.daily.scroll_more_activities')}</span>
                                      <ChevronDown className="w-5 h-5 animate-bounce stroke-[3]" />
                                    </motion.button>
                                  </>
                                )}
                              </AnimatePresence>
                            </div>
                          </div>
                        </div>
                      );
                    }

                    // Reassignment select panel — Full screen responsive grid
                    return (
                      <div className="space-y-5 w-full max-w-none flex-1 flex flex-col min-h-0">
                        <div className="flex items-center justify-between flex-shrink-0">
                          <h4 className="text-xl sm:text-2xl font-black text-[#57534E] dark:text-[#B8AFA6] uppercase tracking-widest">
                            {t('actividades.daily.reassign_position')}
                          </h4>
                          <button
                            onClick={() => setIsReassigning(false)}
                            className="text-sm font-black text-[#DA291C] dark:text-[#FFC72C] bg-white dark:bg-[#1E1B18] hover:bg-[#FEF2F2] dark:hover:bg-[#DA291C]/20 px-4 py-2 rounded-xl transition-all border border-[#DA291C]/35 dark:border-[#FFC72C]/40 shadow-2xs active:scale-95"
                          >
                            {t('actividades.daily.back_to_profile')}
                          </button>
                        </div>
                        <div className="flex-1 overflow-y-auto space-y-4 pr-2 custom-scrollbar min-h-0">
                          <button
                            onClick={() => {
                              const targetKey = selectedSlotForCard.stationKey || selectedSlotForCard.label;
                              updateAssignment(
                                formatDateISO(selectedDay),
                                targetKey,
                                '',
                                currentAssignee?.station_group || getSectionForStation(targetKey),
                                { autoSave: true, rollbackOnFail: true }
                              );
                              setSelectedEmployeeCard(null);
                              setIsReassigning(false);
                            }}
                            className="w-full p-4 rounded-2xl border border-dashed border-[#D8D0C2] dark:border-[#3A342F] text-[#78716C] dark:text-[#B8AFA6] hover:text-[#DA291C] dark:hover:text-[#FF8A80] hover:border-[#DA291C]/50 font-black uppercase tracking-widest text-sm sm:text-base hover:bg-[#FEF2F2]/60 dark:hover:bg-[#DA291C]/10 transition-all text-left flex items-center gap-4"
                          >
                            <X size={20} />
                            <span>{t('actividades.daily.leave_vacant')}</span>
                          </button>
                          {(() => {
                            const rosterEmployees = scheduledActiveEmployees;

                            const shiftSuffix = `_${activeShift}`;
                            const targetStationKey = selectedSlotForCard.stationKey || selectedSlotForCard.label;

                            const scheduledButtons = rosterEmployees.map((e) => {
                              const coveredStations = assignments
                                .filter(
                                  (a) =>
                                    a.assignment_date === formatDateISO(selectedDay) &&
                                    a.sub_position?.endsWith(shiftSuffix) &&
                                    String(a.employee_id) === String(e.id) &&
                                    a.main_station !== targetStationKey
                                )
                                .map((a) => a.main_station)
                                .filter(Boolean);

                              return (
                                <button
                                  key={e.id}
                                  onClick={() => {
                                    updateAssignment(
                                      formatDateISO(selectedDay),
                                      targetStationKey,
                                      String(e.id),
                                      currentAssignee?.station_group || getSectionForStation(targetStationKey),
                                      { autoSave: true, rollbackOnFail: true }
                                    );
                                    setSelectedEmployeeCard(e);
                                    setIsReassigning(false);
                                  }}
                                  className="w-full p-4 rounded-2xl bg-white dark:bg-[#1E1B18] border border-[#E5DDD0] dark:border-[#332E2A] shadow-2xs hover:border-[#DA291C] dark:hover:border-[#FFC72C] hover:bg-[#FEF2F2]/35 dark:hover:bg-[#DA291C]/10 transition-all text-left flex items-center gap-4 group"
                                >
                                  <div className="w-12 h-12 bg-[#F6F1E9] dark:bg-[#292420] rounded-xl flex items-center justify-center text-lg font-black text-[#57534E] dark:text-[#D6CEC5] group-hover:bg-[#DA291C] group-hover:text-white transition-colors shadow-inner flex-shrink-0">
                                    {(e.chosen_name || e.first_name)?.[0]?.toUpperCase()}
                                  </div>
                                  <div className="flex-1 min-w-0">
                                    <p className="text-base sm:text-lg font-black text-[#171614] dark:text-[#FFFAF5] uppercase leading-tight mb-0.5 truncate">
                                      {e.chosen_name || e.first_name}
                                    </p>
                                    <p className="text-xs font-bold text-[#78716C] dark:text-[#A89F96] uppercase tracking-widest truncate">
                                      {e.last_name}
                                    </p>
                                  </div>
                                  {coveredStations.length > 0 && (
                                    <span className="text-[11px] font-bold text-[#B01F15] dark:text-[#FF9E96] bg-[#FEF2F2] dark:bg-[#DA291C]/20 border border-[#DA291C]/30 dark:border-[#DA291C]/50 px-2.5 py-1 rounded-lg uppercase">
                                      {t('actividades.daily.already_covers')} {coveredStations.join(', ')}
                                    </span>
                                  )}
                                </button>
                              );
                            });

                            // Employees scheduled in the opposite shift today (AM vs PM) — Pantone 021 C Naranja suave
                            const otherShiftButtons = otherShiftEmployees.length > 0 ? (
                              <>
                                <div className="col-span-full w-full flex items-center gap-3 py-2 mt-2">
                                  <div className="flex-1 border-t border-dashed border-[#FE5000]/35 dark:border-[#FE5000]/45" />
                                  <span className="text-xs font-bold text-[#C2410C] dark:text-[#FF925C] uppercase tracking-widest whitespace-nowrap">
                                    ⏱ {t('actividades.daily.other_shift_today')}
                                  </span>
                                  <div className="flex-1 border-t border-dashed border-[#FE5000]/35 dark:border-[#FE5000]/45" />
                                </div>
                                {otherShiftEmployees.map((item) => {
                                  const e = item.employee;
                                  const coveredStations = assignments
                                    .filter(
                                      (a) =>
                                        a.assignment_date === formatDateISO(selectedDay) &&
                                        a.sub_position?.endsWith(shiftSuffix) &&
                                        String(a.employee_id) === String(e.id) &&
                                        a.main_station !== targetStationKey
                                    )
                                    .map((a) => a.main_station)
                                    .filter(Boolean);

                                  return (
                                    <button
                                      key={`other-${e.id}`}
                                      onClick={() => {
                                        updateAssignment(
                                          formatDateISO(selectedDay),
                                          targetStationKey,
                                          String(e.id),
                                          currentAssignee?.station_group || getSectionForStation(targetStationKey),
                                          { autoSave: true, rollbackOnFail: true }
                                        );
                                        setSelectedEmployeeCard(e);
                                        setIsReassigning(false);
                                      }}
                                      className="w-full p-4 rounded-2xl bg-[#FFF4ED]/70 dark:bg-[#FE5000]/10 border border-dashed border-[#FE5000]/35 dark:border-[#FE5000]/45 shadow-2xs hover:border-[#DA291C] dark:hover:border-[#FFC72C] hover:bg-[#FEF2F2]/40 dark:hover:bg-[#DA291C]/15 transition-all text-left flex items-center gap-4 group"
                                    >
                                      <div className="w-12 h-12 bg-[#FFEDD5] dark:bg-[#FE5000]/20 rounded-xl flex items-center justify-center text-lg font-black text-[#C2410C] dark:text-[#FF925C] group-hover:bg-[#DA291C] group-hover:text-white transition-colors shadow-inner flex-shrink-0">
                                        {(e.chosen_name || e.first_name)?.[0]?.toUpperCase()}
                                      </div>
                                      <div className="flex-1 min-w-0">
                                        <p className="text-base sm:text-lg font-black text-[#171614] dark:text-[#FFFAF5] uppercase leading-tight mb-0.5 truncate">
                                          {e.chosen_name || e.first_name}
                                        </p>
                                        <p className="text-xs font-bold text-[#78716C] dark:text-[#A89F96] uppercase tracking-widest truncate">
                                          {e.last_name}
                                        </p>
                                      </div>
                                      {coveredStations.length > 0 && (
                                        <span className="text-[11px] font-bold text-[#B01F15] dark:text-[#FF9E96] bg-[#FEF2F2] dark:bg-[#DA291C]/20 border border-[#DA291C]/30 dark:border-[#DA291C]/50 px-2.5 py-1 rounded-lg uppercase">
                                          {t('actividades.daily.already_covers')} {coveredStations.join(', ')}
                                        </span>
                                      )}
                                      <span className="text-[10px] font-bold text-[#C2410C] dark:text-[#FF925C] bg-[#FFEDD5] dark:bg-[#FE5000]/25 border border-[#FE5000]/25 px-2.5 py-1 rounded-lg uppercase">
                                        {t('actividades.daily.other_shift_badge')}
                                      </span>
                                    </button>
                                  );
                                })}
                              </>
                            ) : null;

                            // Off-duty employees (day off / vacation) — Pantone 123 C Oro Sombrero suave
                            const offDutyButtons = offDutyEmployees.length > 0 ? (
                              <>
                                <div className="col-span-full w-full flex items-center gap-3 py-2 mt-2">
                                  <div className="flex-1 border-t border-dashed border-[#D8D0C2] dark:border-[#3A342F]" />
                                  <span className="text-xs font-bold text-[#78716C] dark:text-[#A89F96] uppercase tracking-widest whitespace-nowrap">
                                    🌙 {t('actividades.daily.off_duty')}
                                  </span>
                                  <div className="flex-1 border-t border-dashed border-[#D8D0C2] dark:border-[#3A342F]" />
                                </div>
                                {offDutyEmployees.map((e) => {
                                  const coveredStations = assignments
                                    .filter(
                                      (a) =>
                                        a.assignment_date === formatDateISO(selectedDay) &&
                                        a.sub_position?.endsWith(shiftSuffix) &&
                                        String(a.employee_id) === String(e.id) &&
                                        a.main_station !== targetStationKey
                                    )
                                    .map((a) => a.main_station)
                                    .filter(Boolean);

                                  return (
                                    <button
                                      key={`off-${e.id}`}
                                      onClick={() => {
                                        updateAssignment(
                                          formatDateISO(selectedDay),
                                          targetStationKey,
                                          String(e.id),
                                          currentAssignee?.station_group || getSectionForStation(targetStationKey),
                                          { autoSave: true, rollbackOnFail: true }
                                        );
                                        setSelectedEmployeeCard(e);
                                        setIsReassigning(false);
                                      }}
                                      className="w-full p-4 rounded-2xl bg-[#FFF7D6]/55 dark:bg-[#FFC72C]/10 border border-dashed border-[#D99B00]/40 dark:border-[#FFC72C]/35 shadow-2xs hover:border-[#DA291C] dark:hover:border-[#FFC72C] hover:bg-[#FEF2F2]/40 dark:hover:bg-[#DA291C]/15 transition-all text-left flex items-center gap-4 group"
                                    >
                                      <div className="w-12 h-12 bg-[#FFF7D6] dark:bg-[#FFC72C]/20 rounded-xl flex items-center justify-center text-lg font-black text-[#8A5300] dark:text-[#FFC72C] group-hover:bg-[#DA291C] group-hover:text-white transition-colors shadow-inner flex-shrink-0">
                                        {(e.chosen_name || e.first_name)?.[0]?.toUpperCase()}
                                      </div>
                                      <div className="flex-1 min-w-0">
                                        <p className="text-base sm:text-lg font-black text-[#171614] dark:text-[#FFFAF5] uppercase leading-tight mb-0.5 truncate">
                                          {e.chosen_name || e.first_name}
                                        </p>
                                        <p className="text-xs font-bold text-[#78716C] dark:text-[#A89F96] uppercase tracking-widest truncate">
                                          {e.last_name}
                                        </p>
                                      </div>
                                      {coveredStations.length > 0 && (
                                        <span className="text-[11px] font-bold text-[#B01F15] dark:text-[#FF9E96] bg-[#FEF2F2] dark:bg-[#DA291C]/20 border border-[#DA291C]/30 dark:border-[#DA291C]/50 px-2.5 py-1 rounded-lg uppercase">
                                          {t('actividades.daily.already_covers')} {coveredStations.join(', ')}
                                        </span>
                                      )}
                                      <span className="text-[10px] font-bold text-[#8A5300] dark:text-[#FFC72C] bg-[#FFF7D6] dark:bg-[#FFC72C]/20 border border-[#FFC72C]/70 dark:border-[#FFC72C]/35 px-2.5 py-1 rounded-lg uppercase">
                                        {t('actividades.daily.day_off_badge')}
                                      </span>
                                    </button>
                                  );
                                })}
                              </>
                            ) : null;

                            return (
                              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                                {scheduledButtons}
                                {otherShiftButtons}
                                {offDutyButtons}
                              </div>
                            );
                          })()}
                        </div>
                      </div>
                    );
                  })()}
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )}

      {/* ═══════════════ MODAL VISTA PREVIA DE PUBLICACIÓN / CORREOS (PORTAL) ═══════════════ */}
      {typeof document !== 'undefined' && showPublishPreviewModal && createPortal(
        <div
          onClick={() => setShowPublishPreviewModal(false)}
          className="fixed inset-0 z-[10001] bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-4 sm:p-6"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-4xl max-h-[88vh] rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl flex flex-col overflow-hidden"
          >
            {/* Header */}
            <div className="px-6 py-4 bg-[#DA291C] border-b-2 border-[#FFC72C] text-white flex items-center justify-between">
              <div className="flex items-center gap-3">
                <Mail className="w-5 h-5 text-[#FFC72C]" />
                <div>
                  <h3 className="text-base sm:text-lg font-extrabold">
                    {t('actividades.daily.preview_publish_title')}
                  </h3>
                  <p className="text-xs text-[#FFF3C4]">
                    {selectedStore ? formatStoreName(selectedStore.name) : ''} • {weekRangeLabel}
                  </p>
                </div>
              </div>
              <button
                onClick={() => setShowPublishPreviewModal(false)}
                className="p-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-white transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Body */}
            <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-4 custom-scrollbar">
              {/* Pilot Banner (reads authoritative server summary.pilotActive when preview payload arrives) */}
              {(() => {
                const resolvedPilotActive =
                  typeof publishPreviewData?.summary?.pilotActive === 'boolean'
                    ? publishPreviewData.summary.pilotActive
                    : typeof publishPreviewData?.store?.pilot_active === 'boolean'
                      ? publishPreviewData.store.pilot_active
                      : isStorePilotActiveForActivitiesEmail(selectedStore);
                return (
                  <div
                    className={`p-3.5 rounded-2xl border flex items-center justify-between gap-3 ${
                      resolvedPilotActive
                        ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/50 text-emerald-800 dark:text-emerald-300'
                        : 'bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-800/50 text-amber-800 dark:text-amber-300'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 text-xs sm:text-sm font-bold">
                      <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
                      <span>
                        {resolvedPilotActive
                          ? t('actividades.daily.pilot_active_badge')
                          : t('actividades.daily.pilot_inactive_badge')}
                      </span>
                    </div>
                    <span className="text-[11px] font-semibold opacity-80">
                      {t('actividades.daily.preview_publish_subtitle')}
                    </span>
                  </div>
                );
              })()}

              {publishPreviewLoading ? (
                <SurpriseLoader size="sm" message={t('actividades.daily.loading')} />
              ) : publishPreviewData?.error ? (
                <div className="p-4 rounded-2xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm font-semibold">
                  {publishPreviewData.error}
                </div>
              ) : (
                <>
                  {/* Summary counters (matches publish-schedule API contract: withEmailCount, withoutEmailCount, shiftsCount) */}
                  {publishPreviewData?.summary && (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                      <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/60 dark:border-slate-700/60">
                        <p className="text-[10px] font-bold uppercase text-slate-400">
                          {t('actividades.daily.preview_scheduled_staff')}
                        </p>
                        <p className="text-lg font-black text-slate-800 dark:text-white">
                          {publishPreviewData.summary.employeesCount ?? 0}
                        </p>
                      </div>
                      <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/60 dark:border-slate-700/60">
                        <p className="text-[10px] font-bold uppercase text-slate-400">
                          {t('actividades.daily.preview_valid_emails')}
                        </p>
                        <p className="text-lg font-black text-emerald-600 dark:text-emerald-400">
                          {publishPreviewData.summary.withEmailCount ?? publishPreviewData.summary.validEmailsCount ?? 0}
                        </p>
                      </div>
                      <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/60 dark:border-slate-700/60">
                        <p className="text-[10px] font-bold uppercase text-slate-400">
                          {t('actividades.daily.preview_missing_email')}
                        </p>
                        <p className="text-lg font-black text-amber-600 dark:text-amber-400">
                          {publishPreviewData.summary.withoutEmailCount ?? publishPreviewData.summary.missingEmailsCount ?? 0}
                        </p>
                      </div>
                      <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/60 dark:border-slate-700/60">
                        <p className="text-[10px] font-bold uppercase text-slate-400">
                          {t('actividades.daily.preview_total_shifts')}
                        </p>
                        <p className="text-lg font-black text-[#DA291C] dark:text-[#FF786E]">
                          {publishPreviewData.summary.shiftsCount ?? publishPreviewData.summary.totalShifts ?? 0}
                        </p>
                      </div>
                    </div>
                  )}

                  {/* Per-employee preview list */}
                  <div className="space-y-3">
                    {(publishPreviewData?.previews || []).map((empPrev: any) => (
                      <div
                        key={empPrev.employeeId}
                        className="p-4 rounded-2xl bg-slate-50/80 dark:bg-slate-800/50 border border-slate-200/70 dark:border-slate-700/60 space-y-2.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <h4 className="text-sm font-black text-slate-900 dark:text-white">
                              {empPrev.employeeName}
                            </h4>
                            <p className="text-xs text-slate-500 dark:text-slate-400">
                              {empPrev.email || (
                                <span className="text-rose-500 font-bold">
                                  ⚠ {t('actividades.daily.preview_no_email_warning')}
                                </span>
                              )}
                            </p>
                          </div>
                          <span className="text-[11px] font-bold px-2.5 py-1 rounded-full bg-[#FEF2F2] dark:bg-[#DA291C]/20 text-[#B01F15] dark:text-[#FF8A80] border border-[#DA291C]/25 dark:border-[#DA291C]/45">
                            {(empPrev.shifts || []).length} {t('actividades.daily.preview_shifts_unit')}
                          </span>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                          {(empPrev.shifts || []).map((sh: any, sIdx: number) => (
                            <div
                              key={sIdx}
                              className="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200/60 dark:border-slate-800 text-xs space-y-1"
                            >
                              <div className="flex items-center justify-between font-bold text-slate-800 dark:text-slate-200">
                                <span>{sh.date}</span>
                                <span>{formatTimeTo12h(sh.startTime)} - {formatTimeTo12h(sh.endTime)}</span>
                              </div>
                              <div className="text-[11px] font-semibold text-[#DA291C] dark:text-[#FF786E]">
                                {sh.stations?.length > 0
                                  ? sh.stations.join(' + ')
                                  : sh.position || '—'}
                              </div>
                              {Array.isArray(sh.activities) && sh.activities.length > 0 && (
                                <div className="pt-1 border-t border-slate-100 dark:border-slate-800 text-[10px] text-slate-500 dark:text-slate-400">
                                  {sh.activities.slice(0, 4).map((act: any, aIdx: number) => {
                                    const cleanTime = act.effective_start_time
                                      ? (act.formatted_time || act.adjustedTime || formatTimeTo12h(act.effective_start_time))
                                      : act.adjustedTime && act.adjustedTime !== 'Sin hora'
                                        ? act.adjustedTime
                                        : t('actividades.checklist.no_time');
                                    return (
                                      <div key={aIdx} className="truncate">
                                        • {act.activity || act.title} {cleanTime ? `(${cleanTime})` : ''}
                                      </div>
                                    );
                                  })}
                                  {sh.activities.length > 4 && (
                                    <div className="italic text-slate-400">
                                      +{sh.activities.length - 4} {t('actividades.daily.more_activities')}
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* ═══ MODAL PIN GERENCIAL PARA SALIR O EDITAR EN MODO KIOSCO (PORTAL) ═══ */}
      {typeof document !== 'undefined' && pinModalOpen && createPortal(
        <ManagerExitPinModal
          open={pinModalOpen}
          mode="unlock"
          allowShiftLeader={false}
          isDark={document.documentElement.classList.contains('dark')}
          storeId={selectedStore?.id ?? null}
          storeName={selectedStore ? formatStoreName(selectedStore.name) : undefined}
          onClose={() => {
            setPinModalOpen(false);
            pendingPinActionRef.current = null;
          }}
          onUnlocked={() => {
            const action = pendingPinActionRef.current;
            pendingPinActionRef.current = null;
            if (action) {
              executeProtectedBoardAction(action);
            }
          }}
        />,
        document.body
      )}

      {/* Webkit scrollbar styling */}
      <style dangerouslySetInnerHTML={{__html: `
        .custom-scrollbar::-webkit-scrollbar { height: 8px; width: 6px; }
        .custom-scrollbar::-webkit-scrollbar-track { background: transparent; }
        .custom-scrollbar::-webkit-scrollbar-thumb { background: #D8D0C2; border-radius: 10px; }
        .custom-scrollbar::-webkit-scrollbar-thumb:hover { background: #B8AEA0; }
      `}} />
    </div>
  );
}
