/**
 * @module catalog-days
 * @description Utilidades puras para parsear, serializar y formatear frecuencias multi-día de actividades
 *              en el módulo `/actividades` (Paso 1, Paso 2, Buscador Inteligente e Impresión PDF).
 * @businessRules
 * - Los valores guardados en PostgreSQL (`operating_procedures.frequency` y `position_activities.frequency`)
 *   conservan los nombres canónicos en español compatibles 100% con `isFreqMatch()`:
 *   * 7 días → `'Diario'`
 *   * 1 día  → `'Lunes'`, `'Martes'`, `'Miércoles'`, `'Jueves'`, `'Viernes'`, `'Sábado'`, `'Domingo'`
 *   * 2 días → `'Jueves y Domingo'`, `'Sábado y Domingo'`, etc.
 *   * 3–6 días → `'Lunes, Martes, Miércoles, Jueves'`, `'Viernes, Sábado, Domingo'`, etc.
 * - Soporta lectura retrocompatible de strings heredados (`'Lunes a Viernes'`, `'Entre semana'`,
 *   `'Fin de semana'`, `'Lunes a Jueves'`, `'Viernes a Domingo'`, sin tildes, mayúsculas/minúsculas).
 * @dataFlow
 * - Consumido por `MultiDayPicker.tsx`, `TimelineProcedureItem.tsx`, `ProceduresTimeline.tsx`,
 *   `ConfigurarPosicionesTab.tsx`, `lib/catalog-search.ts` y `app/procedimientos/imprimir/page.tsx`.
 * @notes
 * - Índices de semana basados en Lunes = 0 .. Domingo = 6 (idéntico a `DAY_NAMES_MONDAY_FIRST_NORM`).
 */

export interface WeekdayMeta {
  index: number; // 0 = Lunes .. 6 = Domingo
  dbName: string; // Con tilde canónica (guardado en DB)
  normName: string; // Sin tilde minúsculas
  fullKey: string; // i18n key nombre completo
  shortKey: string; // i18n key 2 letras (Lu..Do / Mo..Su)
}

export const WEEKDAYS_MON_FIRST: readonly WeekdayMeta[] = [
  { index: 0, dbName: 'Lunes', normName: 'lunes', fullKey: 'procedures.days.monday', shortKey: 'procedures.days.monday_short' },
  { index: 1, dbName: 'Martes', normName: 'martes', fullKey: 'procedures.days.tuesday', shortKey: 'procedures.days.tuesday_short' },
  { index: 2, dbName: 'Miércoles', normName: 'miercoles', fullKey: 'procedures.days.wednesday', shortKey: 'procedures.days.wednesday_short' },
  { index: 3, dbName: 'Jueves', normName: 'jueves', fullKey: 'procedures.days.thursday', shortKey: 'procedures.days.thursday_short' },
  { index: 4, dbName: 'Viernes', normName: 'viernes', fullKey: 'procedures.days.friday', shortKey: 'procedures.days.friday_short' },
  { index: 5, dbName: 'Sábado', normName: 'sabado', fullKey: 'procedures.days.saturday', shortKey: 'procedures.days.saturday_short' },
  { index: 6, dbName: 'Domingo', normName: 'domingo', fullKey: 'procedures.days.sunday', shortKey: 'procedures.days.sunday_short' },
];

export const ALL_WEEKDAY_INDICES: readonly number[] = [0, 1, 2, 3, 4, 5, 6];

export interface DayPreset {
  id: string;
  labelKey: string;
  days: number[];
}

export const DAY_PRESETS: readonly DayPreset[] = [
  { id: 'mon_thu', labelKey: 'procedures.days_picker.preset_mon_thu', days: [0, 1, 2, 3] },
  { id: 'mon_fri', labelKey: 'procedures.days_picker.preset_mon_fri', days: [0, 1, 2, 3, 4] },
  { id: 'fri_sun', labelKey: 'procedures.days_picker.preset_fri_sun', days: [4, 5, 6] },
  { id: 'sat_sun', labelKey: 'procedures.days_picker.preset_sat_sun', days: [5, 6] },
];

function normFreqStr(str?: string | null): string {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parsea un valor de `frequency` de base de datos a un arreglo ordenado único de índices `0..6` (Lun..Dom).
 * Si la frecuencia no corresponde a días de la semana (ej. `"Mensual"` o una fecha específica),
 * retorna `null` para preservarla intacta como frecuencia especial.
 */
export function parseFrequencyToDayIndices(frequency?: string | null): number[] | null {
  const f = normFreqStr(frequency);
  if (!f || f === 'diario' || f === 'todos los dias' || f === 'daily') {
    return [...ALL_WEEKDAY_INDICES];
  }

  if (f.includes('mensual') || f.includes('fin de mes') || f.includes('ultimo dia') || /\d{4}-\d{2}-\d{2}/.test(f)) {
    return null;
  }

  if (f === 'entre semana' || f === 'lunes a viernes' || f === 'weekdays') {
    return [0, 1, 2, 3, 4];
  }
  if (f === 'fin de semana' || f === 'weekend') {
    return [5, 6];
  }

  const found = new Set<number>();

  // Soporte de rangos explícitos "<diaA> a <diaB>" (ej. "lunes a jueves", "viernes a domingo")
  const rangeMatch =
    /\b(lunes|martes|miercoles|jueves|viernes|sabado|domingo)\s+(?:a|al|-|–)\s+(lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b/.exec(
      f
    );
  if (rangeMatch) {
    const startIdx = WEEKDAYS_MON_FIRST.findIndex((d) => d.normName === rangeMatch[1]);
    const endIdx = WEEKDAYS_MON_FIRST.findIndex((d) => d.normName === rangeMatch[2]);
    if (startIdx >= 0 && endIdx >= 0) {
      let cur = startIdx;
      for (let step = 0; step < 7; step++) {
        found.add(cur);
        if (cur === endIdx) break;
        cur = (cur + 1) % 7;
      }
    }
  }

  // Coincidencia de días individuales mencionados en cualquier lista ("Lunes, Martes y Viernes", "Jueves y Domingo")
  for (const d of WEEKDAYS_MON_FIRST) {
    if (f.includes(d.normName)) {
      found.add(d.index);
    }
  }

  if (found.size === 0) return null;
  return Array.from(found).sort((a, b) => a - b);
}

/**
 * Serializa un arreglo de índices `0..6` al formato canónico en español para PostgreSQL.
 * Compatible 100% con `isFreqMatch()` en Paso 1, Paso 2, Tablero, Checklist, Reportes y `.ics`.
 */
export function serializeDayIndicesToFrequency(indices: number[]): string {
  const unique = Array.from(new Set(indices.filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))).sort(
    (a, b) => a - b
  );
  if (unique.length === 0 || unique.length === 7) return 'Diario';
  if (unique.length === 1) return WEEKDAYS_MON_FIRST[unique[0]].dbName;
  if (unique.length === 2) {
    return `${WEEKDAYS_MON_FIRST[unique[0]].dbName} y ${WEEKDAYS_MON_FIRST[unique[1]].dbName}`;
  }
  return unique.map((i) => WEEKDAYS_MON_FIRST[i].dbName).join(', ');
}

/**
 * Determina si la frecuencia corresponde a todos los días (`Diario`).
 */
export function isDailyFrequency(frequency?: string | null): boolean {
  const days = parseFrequencyToDayIndices(frequency);
  return days !== null && days.length === 7;
}

/**
 * Formatea cualquier frecuencia (Diario, 1 día, 2 días o múltiples días) a una etiqueta visual
 * compacta y 100% bilingüe (`es`/`en`) usando `t(...)`.
 */
export function formatFrequencyBadge(
  frequency: string | null | undefined,
  t: (key: string) => string
): string {
  const raw = (frequency || '').trim();
  if (!raw) return t('procedures.frequency_options.daily');

  const days = parseFrequencyToDayIndices(raw);
  if (!days) return raw; // Frecuencia especial (ej. Mensual, fecha exacta)

  if (days.length === 7) {
    return t('procedures.frequency_options.daily');
  }
  if (days.length === 1) {
    return t(WEEKDAYS_MON_FIRST[days[0]].fullKey);
  }
  if (days.length === 2) {
    return `${t(WEEKDAYS_MON_FIRST[days[0]].shortKey)} & ${t(WEEKDAYS_MON_FIRST[days[1]].shortKey)}`;
  }

  // Si son 3+ días consecutivos (ej. Lun-Jue, Lun-Vie, Vie-Dom), mostrar rango compacto "Lu–Ju" / "Mo–Th"
  const isContiguous = days.every((d, idx) => idx === 0 || d === days[idx - 1] + 1);
  if (isContiguous) {
    return `${t(WEEKDAYS_MON_FIRST[days[0]].shortKey)}–${t(WEEKDAYS_MON_FIRST[days[days.length - 1]].shortKey)}`;
  }

  return days.map((d) => t(WEEKDAYS_MON_FIRST[d].shortKey)).join(', ');
}

/**
 * Formatea la frecuencia con nombres completos traducidos (para tooltips y resumen en selector).
 */
export function formatFrequencyFull(
  frequency: string | null | undefined,
  t: (key: string) => string
): string {
  const raw = (frequency || '').trim();
  if (!raw) return t('procedures.frequency_options.daily');
  const days = parseFrequencyToDayIndices(raw);
  if (!days) return raw;
  if (days.length === 7) return t('procedures.frequency_options.daily');
  return days.map((d) => t(WEEKDAYS_MON_FIRST[d].fullKey)).join(', ');
}
