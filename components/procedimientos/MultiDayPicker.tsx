'use client';

/**
 * @module MultiDayPicker
 * @description Selector interactivo de múltiples días de la semana para actividades del Catálogo (Paso 1).
 *              Permite alternar "Diario" (todos los días) o seleccionar cualquier combinación de días
 *              (Lu, Ma, Mi, Ju, Vi, Sá, Do) con atajos rápidos (Lun–Jue, Lun–Vie, Vie–Dom, Sáb–Dom).
 * @businessRules
 * - Siempre mantiene al menos 1 día seleccionado; activar los 7 días normaliza automáticamente a `'Diario'`.
 * - Persiste en formato canónico en español vía `serializeDayIndicesToFrequency()` (compatible con `isFreqMatch`).
 * @dataFlow
 * - Usado en el formulario Crear/Duplicar (`ProceduresTimeline.tsx`), en edición inline y en el selector
 *   rápido de días directo en cada tarjeta (`TimelineProcedureItem.tsx`).
 * @notes
 * - Totalmente bilingüe (`es`/`en`) y con estética limpia nativa SM TEG (compatible con `dark:*`).
 */

import React, { useMemo } from 'react';
import {
  ALL_WEEKDAY_INDICES,
  DAY_PRESETS,
  WEEKDAYS_MON_FIRST,
  formatFrequencyFull,
  parseFrequencyToDayIndices,
  serializeDayIndicesToFrequency,
} from '@/lib/catalog-days';

interface MultiDayPickerProps {
  value: string | null | undefined;
  onChange: (nextFrequency: string) => void;
  t: (key: string) => string;
  compact?: boolean;
  disabled?: boolean;
}

export default function MultiDayPicker({
  value,
  onChange,
  t,
  compact = false,
  disabled = false,
}: MultiDayPickerProps) {
  const selectedDays = useMemo(() => {
    const parsed = parseFrequencyToDayIndices(value);
    return parsed ?? [...ALL_WEEKDAY_INDICES];
  }, [value]);

  const isDaily = selectedDays.length === 7;

  const toggleDay = (dayIndex: number) => {
    if (disabled) return;
    // Si actualmente está en "Diario" (7 días) y el usuario toca un día específico,
    // cambia a ese día individual (mucho más natural que desmarcar 1 y dejar 6 días!)
    if (isDaily) {
      onChange(serializeDayIndicesToFrequency([dayIndex]));
      return;
    }

    const exists = selectedDays.includes(dayIndex);
    let next: number[];
    if (exists) {
      // Impedir dejar 0 días seleccionados
      if (selectedDays.length <= 1) return;
      next = selectedDays.filter((d) => d !== dayIndex);
    } else {
      next = [...selectedDays, dayIndex].sort((a, b) => a - b);
    }
    onChange(serializeDayIndicesToFrequency(next));
  };

  const handleSelectDaily = () => {
    if (disabled) return;
    onChange('Diario');
  };

  const handleSelectPreset = (days: number[]) => {
    if (disabled) return;
    onChange(serializeDayIndicesToFrequency(days));
  };

  const isPresetActive = (presetDays: number[]) =>
    selectedDays.length === presetDays.length &&
    presetDays.every((d, i) => selectedDays[i] === d);

  return (
    <div
      className={`flex flex-col ${compact ? 'gap-1.5' : 'gap-2'}`}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Fila principal: Diario + 7 días clicables */}
      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          disabled={disabled}
          onClick={handleSelectDaily}
          className={`${
            compact ? 'px-2 py-1 text-[11px]' : 'px-2.5 py-1.5 text-xs'
          } rounded-lg font-bold border transition-all whitespace-nowrap ${
            isDaily
              ? 'bg-[#DA291C] text-white border-[#DA291C] shadow-2xs'
              : 'bg-white dark:bg-slate-950 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:border-[#DA291C] hover:text-[#DA291C]'
          } disabled:opacity-50`}
        >
          {t('procedures.frequency_options.daily')}
        </button>

        <div className="w-px h-5 bg-slate-200 dark:bg-slate-700 mx-0.5 hidden sm:block" />

        {WEEKDAYS_MON_FIRST.map((day) => {
          const active = !isDaily && selectedDays.includes(day.index);
          return (
            <button
              key={day.index}
              type="button"
              disabled={disabled}
              onClick={() => toggleDay(day.index)}
              title={t(day.fullKey)}
              className={`${
                compact ? 'min-w-[28px] px-1.5 py-1 text-[11px]' : 'min-w-[34px] px-2 py-1.5 text-xs'
              } rounded-lg font-bold border transition-all text-center ${
                active
                  ? 'bg-purple-600 text-white border-purple-600 shadow-2xs'
                  : isDaily
                    ? 'bg-slate-50 dark:bg-slate-900 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-700 hover:border-purple-400 hover:text-purple-600'
                    : 'bg-white dark:bg-slate-950 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:border-purple-400 hover:text-purple-600'
              } disabled:opacity-50`}
            >
              {t(day.shortKey)}
            </button>
          );
        })}
      </div>

      {/* Atajos rápidos de grupos de días */}
      <div className="flex flex-wrap items-center gap-1">
        {DAY_PRESETS.map((preset) => {
          const active = isPresetActive(preset.days);
          return (
            <button
              key={preset.id}
              type="button"
              disabled={disabled}
              onClick={() => handleSelectPreset(preset.days)}
              className={`px-2 py-0.5 rounded-md text-[10px] font-semibold border transition-colors whitespace-nowrap ${
                active
                  ? 'bg-purple-100 dark:bg-purple-950/60 text-purple-800 dark:text-purple-200 border-purple-300 dark:border-purple-700'
                  : 'bg-slate-50 dark:bg-slate-900 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-700 hover:border-purple-300 hover:text-purple-700 dark:hover:text-purple-300'
              } disabled:opacity-50`}
            >
              {t(preset.labelKey)}
            </button>
          );
        })}
        {!compact && (
          <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 ml-1 truncate">
            · {formatFrequencyFull(value, t)}
          </span>
        )}
      </div>
    </div>
  );
}
