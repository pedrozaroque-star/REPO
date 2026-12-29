'use client';

/**
 * @module app/procedimientos/imprimir/page.tsx
 * @description Vista de impresión física y exportación a PDF del Manual de Operaciones / Catálogo de Procedimientos de Tacos Gavilan.
 * @businessRules
 *   - Respeta estrictamente el nombre oficial de la marca: "Tacos Gavilan" (sin "El").
 *   - Soporta selector de sucursal con cálculo en vivo de desfases horarios (`calculateStoreOffsetsForDate` + `applyTimeOffset`)
 *     y overrides específicos por tienda (`overrides.stores[storeId]` sin doble desplazamiento).
 *   - Aplica `sanitizeUnsafeProcedureDescription` sobre cada descripción antes de imprimir.
 *   - Filtra actividades por Turno (Apertura, Regular, Cierre), Modelo de Tienda (Regular, Drive-Thru, Ambos) y Día de la semana.
 *   - 100% bilingüe ES/EN vía `useLanguage()`.
 * @dataFlow
 *   - Consulta `stores` activas y `operating_procedures` excluyendo `role === 'ROLES_MODULE'`.
 *   - Recibe filtros vía URL query parameters (`shift`, `day`, `model`, `store_id`).
 * @notes
 *   - Diseñado con estilos `@media print` para salto de página limpio y contraste óptimo en papel.
 */

import { useEffect, useState, useMemo, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { supabase } from '@/lib/supabase';
import { useLanguage } from '@/lib/i18n';
import { Printer, ArrowLeft, Building2 } from 'lucide-react';
import SurpriseLoader from '@/components/SurpriseLoader';
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display';
import {
  applyTimeOffset,
  calculateStoreOffsetsForDate,
  parseTimeToMinutesStrict,
  type StoreDayHours,
} from '@/lib/store-time-offset';
import { getTabletNoCacheHeaders } from '@/lib/tablet-cache-cleaner';
import {
  extractCatalogProceduresPayload,
  filterApprovedPositionActivities,
  getBusinessDateLA,
  getStoreOverrideForProcedure,
  isFreqMatch,
  isStoreModelMatch,
  normalizeText,
  sanitizeUnsafeProcedureDescription,
} from '@/lib/actividades-resolution';

interface PositionActivityRow {
  id: string;
  position_key: string;
  shift: string;
  activity_id: string;
  frequency: string;
  store_model: string;
  sort_order?: number;
}

interface Procedure {
  id: string;
  start_time: string | null;
  duration_minutes: number | null;
  activity: string;
  shift_type: string;
  frequency: string;
  role: string | null;
  description: string | null;
  overrides?: any;
  store_model?: string | null;
  shift?: string | null;
}

interface StoreRow {
  id: number;
  name: string;
  external_id: string;
  opening_time?: string | null;
  closing_time?: string | null;
  weekly_hours?: StoreDayHours[] | string | null;
  has_drive_thru?: boolean | null;
}

function getReferenceDateForDayFilter(dayFilter: string): string {
  const baseDateStr = getBusinessDateLA();
  if (!dayFilter || dayFilter.toLowerCase() === 'diario') return baseDateStr;
  const norm = dayFilter.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const targetDowMap: Record<string, number> = {
    domingo: 0,
    lunes: 1,
    martes: 2,
    miercoles: 3,
    jueves: 4,
    viernes: 5,
    sabado: 6,
  };
  const targetDow = targetDowMap[norm];
  if (targetDow === undefined) return baseDateStr;
  const d = new Date(`${baseDateStr}T12:00:00Z`);
  const diff = (targetDow - d.getUTCDay() + 7) % 7;
  d.setUTCDate(d.getUTCDate() + diff);
  return d.toISOString().slice(0, 10);
}

function normalizeExplicitHHMMSS(raw: string): string {
  const parts = raw.trim().split(':');
  const hh = String(parseInt(parts[0] || '0', 10)).padStart(2, '0');
  const mm = String(parseInt(parts[1] || '0', 10)).padStart(2, '0');
  const ss = parts[2] !== undefined ? String(parseInt(parts[2] || '0', 10)).padStart(2, '0') : '00';
  return `${hh}:${mm}:${ss}`;
}

function PrintProceduresContent() {
  const { t, language } = useLanguage();
  const searchParams = useSearchParams();

  // Load filter parameters
  const filterShift = searchParams.get('shift') || 'Todos';
  const filterDay = searchParams.get('day') || 'Diario';
  const filterModel = searchParams.get('model') || 'Todos';
  const initialStoreParam = searchParams.get('store_id') || 'ALL';

  const [procedures, setProcedures] = useState<Procedure[]>([]);
  const [positionActivities, setPositionActivities] = useState<PositionActivityRow[]>([]);
  const [stores, setStores] = useState<StoreRow[]>([]);
  const [selectedStoreId, setSelectedStoreId] = useState<string>(initialStoreParam);
  const [loading, setLoading] = useState(true);

  const getSortValue = (timeStr?: string | null) => {
    if (!timeStr) return 9999;
    const [h, m] = timeStr.split(':').map(Number);
    if (Number.isNaN(h) || Number.isNaN(m)) return 9999;
    const effectiveHour = h >= 6 ? h : h + 24;
    return effectiveHour * 60 + m;
  };

  useEffect(() => {
    async function load() {
      try {
        setLoading(true);
        const reqInit: RequestInit = {
          credentials: 'include',
          cache: 'no-store',
          headers: getTabletNoCacheHeaders(),
        };

        const fetchCatalogProcs = async (): Promise<Procedure[]> => {
          try {
            const apiRes = await fetch('/api/procedimientos', reqInit);
            if (apiRes.ok) {
              const payload = await apiRes.json();
              const extracted = extractCatalogProceduresPayload<Procedure>(payload);
              if (extracted !== null) {
                return extracted.filter((p) => p.role !== 'ROLES_MODULE');
              }
            }
          } catch {
            // Fallback controlado a lectura directa de Supabase
          }
          const { data, error } = await supabase
            .from('operating_procedures')
            .select('id, start_time, duration_minutes, activity, shift_type, frequency, role, description, overrides, store_model, shift');
          if (error) throw error;
          return ((data || []) as Procedure[])
            .filter((p) => p.role !== 'ROLES_MODULE')
            .map((p) => ({
              ...p,
              description: sanitizeUnsafeProcedureDescription(p.description),
            }));
        };

        const fetchMappings = async (): Promise<PositionActivityRow[]> => {
          try {
            const apiRes = await fetch('/api/roles/activities', reqInit);
            if (apiRes.ok) {
              const rows = await apiRes.json();
              if (Array.isArray(rows)) {
                return filterApprovedPositionActivities(rows as PositionActivityRow[]);
              }
            }
          } catch {
            // Fallback controlado a lectura directa de Supabase
          }
          const { data } = await supabase
            .from('position_activities')
            .select('id, position_key, shift, activity_id, frequency, store_model, sort_order');
          return filterApprovedPositionActivities((data || []) as PositionActivityRow[]);
        };

        const [loadedProcs, loadedMappings, storesRes] = await Promise.all([
          fetchCatalogProcs(),
          fetchMappings(),
          supabase
            .from('stores')
            .select('id, name, external_id, opening_time, closing_time, weekly_hours, has_drive_thru')
            .eq('is_active', true)
            .order('name'),
        ]);

        setProcedures(loadedProcs);
        setPositionActivities(loadedMappings);

        if (storesRes.data) {
          const sortedStores = sortStoresAlphabetically(
            (storesRes.data as StoreRow[]).map((s) => ({
              ...s,
              name: formatStoreDisplayName(s.name),
            })),
            (s) => s.name
          );
          setStores(sortedStores);
          if (initialStoreParam && initialStoreParam !== 'ALL') {
            const matched = sortedStores.find(
              (s) => String(s.id) === initialStoreParam || s.external_id === initialStoreParam
            );
            if (matched) setSelectedStoreId(String(matched.id));
          }
        }
      } catch (error) {
        console.error('Error loading procedures:', error);
      } finally {
        setLoading(false);
      }
    }
    load();
  }, [initialStoreParam]);

  const selectedStore = useMemo(() => {
    if (!selectedStoreId || selectedStoreId === 'ALL') return null;
    return stores.find((s) => String(s.id) === selectedStoreId || s.external_id === selectedStoreId) || null;
  }, [stores, selectedStoreId]);

  const referenceDateStr = useMemo(() => getReferenceDateForDayFilter(filterDay), [filterDay]);

  const storeOffsets = useMemo(() => {
    if (!selectedStore) return null;
    return calculateStoreOffsetsForDate(selectedStore, referenceDateStr);
  }, [selectedStore, referenceDateStr]);

  // Apply store overrides, live per-store time offsets, safety description sanitization, and filters
  const filteredProcedures = useMemo(() => {
    const resolved: Procedure[] = [];

    for (const p of procedures) {
      const storeOv = selectedStore ? getStoreOverrideForProcedure(p as any, selectedStore) : undefined;
      if (storeOv?.disabled === true || storeOv?.enabled === false) continue;

      const effectiveCategory = (storeOv?.shift_type || p.shift_type || 'Regular').trim();
      const effectiveFreq = (storeOv?.frequency || p.frequency || 'Diario').trim();
      const effectiveModel =
        storeOv?.store_model && String(storeOv.store_model).trim()
          ? String(storeOv.store_model).trim()
          : p.store_model || 'AMBOS';

      // 1. Shift Category filter
      if (filterShift !== 'Todos' && effectiveCategory !== filterShift) continue;

      // 2. Store Model filter (when a specific store is selected, its real model takes precedence over URL model param)
      if (selectedStore) {
        if (!isStoreModelMatch(effectiveModel, Boolean(selectedStore.has_drive_thru))) continue;
      } else if (filterModel !== 'Todos') {
        if (effectiveModel !== 'AMBOS' && effectiveModel !== filterModel) continue;
      }

      // 3. Day filter (usa isFreqMatch unificado para soportar rangos, Diario, Todos los días y acentos)
      if (filterDay !== 'Diario') {
        if (!isFreqMatch(effectiveFreq, filterDay, referenceDateStr)) continue;
      }

      const effectiveTitle = (storeOv?.activity || p.activity || '').trim();
      const rawDesc = storeOv?.description ?? p.description ?? '';
      const safeDesc = sanitizeUnsafeProcedureDescription(rawDesc);

      const hasExplicitStoreTime =
        storeOv?.start_time !== undefined &&
        storeOv?.start_time !== null &&
        parseTimeToMinutesStrict(storeOv.start_time) !== null;

      let effectiveStartTime = p.start_time || null;
      if (hasExplicitStoreTime) {
        effectiveStartTime = normalizeExplicitHHMMSS(storeOv!.start_time!);
      } else if (selectedStore && storeOffsets && p.start_time) {
        effectiveStartTime =
          applyTimeOffset(p.start_time, effectiveCategory, storeOffsets, {
            activityId: p.id,
            activityTitle: effectiveTitle,
            overrides: p.overrides,
          }) || p.start_time;
      }

      const rawDur = storeOv?.duration_minutes ?? p.duration_minutes;
      const effectiveDuration =
        rawDur !== null && rawDur !== undefined && Number.isFinite(Number(rawDur))
          ? Number(rawDur)
          : null;

      resolved.push({
        ...p,
        activity: effectiveTitle || p.activity,
        description: safeDesc,
        shift_type: effectiveCategory,
        frequency: effectiveFreq,
        store_model: effectiveModel,
        start_time: effectiveStartTime,
        duration_minutes: effectiveDuration,
      });
    }

    return resolved.sort((a, b) => {
      const timeDiff = getSortValue(a.start_time) - getSortValue(b.start_time);
      if (timeDiff !== 0) return timeDiff;
      const aOrder = a.overrides?.order_index ?? 9999;
      const bOrder = b.overrides?.order_index ?? 9999;
      if (aOrder !== bOrder) return aOrder - bOrder;
      return String(a.id).localeCompare(String(b.id));
    });
  }, [procedures, selectedStore, storeOffsets, filterShift, filterDay, filterModel, referenceDateStr]);

  // Mapa de puestos reales de Paso 2 (`position_activities`) por actividad para la columna Responsable
  const responsiblePositionsByActivityId = useMemo(() => {
    const keyMap: Record<string, string> = {
      MANAGER: t('roles_hub.manager'),
      ASSISTANT: t('roles_hub.assistant'),
      SHIFT_LEADER_MALE: t('roles_hub.shift_leader_male'),
      SHIFT_LEADER_FEMALE: t('roles_hub.shift_leader_female'),
      COOK_MALE: t('roles_hub.cook_male'),
      CASHIER: t('roles_hub.cashier'),
    };
    const map = new Map<string, string[]>();
    for (const pa of positionActivities) {
      if (selectedStore) {
        if (!isStoreModelMatch(pa.store_model, Boolean(selectedStore.has_drive_thru))) continue;
      } else if (filterModel !== 'Todos') {
        const m = String(pa.store_model || 'AMBOS').toUpperCase();
        if (m !== 'AMBOS' && m !== filterModel) continue;
      }
      const aid = String(pa.activity_id || '');
      if (!aid) continue;
      const label = keyMap[pa.position_key] || pa.position_key;
      const list = map.get(aid) || [];
      if (label && !list.includes(label)) {
        list.push(label);
        map.set(aid, list);
      }
    }
    return map;
  }, [positionActivities, selectedStore, filterModel, t]);

  const groupedProcedures = useMemo(() => {
    return filteredProcedures.reduce((acc, proc) => {
      if (!acc[proc.shift_type]) acc[proc.shift_type] = [];
      acc[proc.shift_type].push(proc);
      return acc;
    }, {} as Record<string, Procedure[]>);
  }, [filteredProcedures]);

  const formatSingleTime = (hours: number, mins: number) => {
    const ampm = (hours % 24) >= 12 ? 'PM' : 'AM';
    let displayHour = hours % 12;
    displayHour = displayHour ? displayHour : 12;
    const displayMin = mins.toString().padStart(2, '0');
    return `${displayHour}:${displayMin} ${ampm}`;
  };

  const getTimeData = (timeStr?: string | null, durationMin?: number | null) => {
    if (!timeStr) return { start: '', end: '' };
    const [h, m] = timeStr.split(':').map(Number);
    if (Number.isNaN(h) || Number.isNaN(m)) return { start: '', end: '' };
    const start = formatSingleTime(h, m);
    const roundedDur = Math.round(Number(durationMin));
    if (!Number.isFinite(roundedDur) || roundedDur <= 0) return { start, end: '' };
    let endM = m + roundedDur;
    const endH = h + Math.floor(endM / 60);
    endM = endM % 60;
    return { start, end: formatSingleTime(endH, endM) };
  };

  const shiftLabels: Record<string, string> = {
    Apertura: `🌅 ${t('procedures.filters.opening')}`,
    Regular: `☀️ ${t('procedures.filters.regular')}`,
    Cierre: `🌙 ${t('procedures.filters.closing')}`,
  };

  const translateCategoryUpper = (cat: string) => {
    if (cat === 'Todos') return t('procedures.print_page.all_upper');
    const map: Record<string, string> = {
      Apertura: t('procedures.filters.opening'),
      Regular: t('procedures.filters.regular'),
      Cierre: t('procedures.filters.closing'),
    };
    return (map[cat] || cat).toUpperCase();
  };

  const translateDayUpper = (day: string) => {
    const norm = normalizeText(day);
    if (!norm || norm === 'diario') return t('procedures.print_page.daily_upper');
    const map: Record<string, string> = {
      lunes: t('procedures.days.monday'),
      martes: t('procedures.days.tuesday'),
      miercoles: t('procedures.days.wednesday'),
      jueves: t('procedures.days.thursday'),
      viernes: t('procedures.days.friday'),
      sabado: t('procedures.days.saturday'),
      domingo: t('procedures.days.sunday'),
    };
    return (map[norm] || day).toUpperCase();
  };

  const translateFrequencyLabel = (freq: string) => {
    const norm = normalizeText(freq);
    const map: Record<string, string> = {
      diario: t('procedures.frequency_options.daily'),
      lunes: t('procedures.frequency_options.monday'),
      martes: t('procedures.frequency_options.tuesday'),
      miercoles: t('procedures.frequency_options.wednesday'),
      jueves: t('procedures.frequency_options.thursday'),
      viernes: t('procedures.frequency_options.friday'),
      sabado: t('procedures.frequency_options.saturday'),
      domingo: t('procedures.frequency_options.sunday'),
      juevesydomingo: t('procedures.frequency_options.thu_and_sun'),
    };
    return map[norm] || freq;
  };

  const formattedDateLocale = language === 'en' ? 'en-US' : 'es-US';
  const displayStoreHeader = selectedStore
    ? `Tacos Gavilan — ${selectedStore.name}`
    : `Tacos Gavilan — ${t('procedures.print_page.all_stores_label')}`;

  if (loading) {
    return <SurpriseLoader fullScreen message={t('procedures.print_page.loading')} />;
  }

  return (
    <div className="min-h-screen bg-white text-black p-6 print:p-0 font-sans">
      {/* ══════ Actions Bar (Hidden on Print) ══════ */}
      <div className="print:hidden flex flex-wrap justify-between items-center gap-3 mb-6 pb-4 border-b border-slate-200">
        <button
          type="button"
          onClick={() => {
            if (window.opener || window.history.length <= 1) {
              window.close();
            } else {
              window.history.back();
            }
          }}
          className="flex items-center gap-2 px-4 py-2 border border-slate-300 rounded-xl text-xs font-bold text-slate-600 hover:bg-slate-50 transition-colors shadow-sm"
        >
          <ArrowLeft size={14} /> {t('procedures.print_page.back_close')}
        </button>

        {/* Per-Store Schedule Selector */}
        <div className="flex items-center gap-2 bg-white border border-slate-300 rounded-xl px-3 py-1.5 shadow-sm">
          <Building2 size={14} className="text-slate-500 shrink-0" />
          <label htmlFor="print-store-select" className="text-xs font-bold text-slate-600 whitespace-nowrap">
            {t('procedures.print_page.store_selector_label')}:
          </label>
          <select
            id="print-store-select"
            value={selectedStoreId}
            onChange={(e) => setSelectedStoreId(e.target.value)}
            className="text-xs font-bold text-slate-900 bg-white outline-none cursor-pointer pr-1"
          >
            <option value="ALL">{t('procedures.print_page.all_stores_label')}</option>
            {stores.map((store) => (
              <option key={store.id} value={String(store.id)}>
                {store.name}
              </option>
            ))}
          </select>
        </div>

        <button
          type="button"
          onClick={() => window.print()}
          className="flex items-center gap-2 px-5 py-2.5 bg-red-600 text-white hover:bg-red-700 rounded-xl text-xs font-bold transition-all shadow-md"
        >
          <Printer size={15} /> {t('procedures.print_page.print_now')}
        </button>
      </div>

      {/* ══════ Print Header ══════ */}
      <div className="border-b-4 border-black pb-4 mb-6">
        <div className="flex justify-between items-start gap-4">
          <div>
            <h1 className="text-2xl font-black uppercase tracking-tight">
              Tacos Gavilan
            </h1>
            <p className="text-md font-bold text-slate-700 uppercase tracking-widest mt-0.5">
              {t('procedures.print_page.manual_subtitle')}
            </p>
          </div>
          <div className="text-right text-xs text-slate-600 font-medium">
            <div>
              {t('procedures.print_page.date_label')}:{' '}
              {new Date().toLocaleDateString(formattedDateLocale, {
                dateStyle: 'long',
                timeZone: 'America/Los_Angeles',
              })}
            </div>
            <div className="font-bold text-slate-900">{displayStoreHeader}</div>
          </div>
        </div>

        {/* Filter status badges in Print View */}
        <div className="mt-4 flex flex-wrap gap-2 text-xs font-bold uppercase text-slate-600 print:text-black">
          <span className="bg-slate-100 px-3 py-1 rounded border border-slate-200">
            {t('procedures.print_page.category_label')}:{' '}
            {translateCategoryUpper(filterShift)}
          </span>
          <span className="bg-slate-100 px-3 py-1 rounded border border-slate-200">
            {t('procedures.print_page.day_label')}:{' '}
            {translateDayUpper(filterDay)}
          </span>
          <span className="bg-slate-100 px-3 py-1 rounded border border-slate-200">
            {t('procedures.print_page.model_label')}:{' '}
            {selectedStore
              ? selectedStore.has_drive_thru
                ? 'DRIVE-THRU'
                : 'REGULAR'
              : filterModel === 'Todos'
                ? t('procedures.print_page.all_models_upper')
                : filterModel === 'DRIVE_THRU'
                  ? 'DRIVE-THRU'
                  : filterModel}
          </span>
        </div>
      </div>

      {/* ══════ Print Empty State ══════ */}
      {filteredProcedures.length === 0 ? (
        <div className="text-center py-20 text-slate-500 font-medium border border-dashed border-slate-300 rounded-2xl">
          {t('procedures.print_page.empty_state')}
        </div>
      ) : (
        <div className="space-y-8">
          {['Apertura', 'Regular', 'Cierre'].map((shiftKey) => {
            const shiftProcedures = groupedProcedures[shiftKey];
            if (!shiftProcedures || shiftProcedures.length === 0) return null;

            return (
              <div key={shiftKey} className="mb-8">
                <h2 className="text-lg font-black uppercase tracking-wide border-b-2 border-black pb-1 mb-3">
                  {shiftLabels[shiftKey] || shiftKey} ({shiftProcedures.length})
                </h2>

                <table className="w-full text-xs border-collapse border border-slate-400">
                  <thead>
                    <tr className="bg-slate-100 text-black font-extrabold border-b border-slate-400">
                      <th className="py-2 px-2 text-left border-r border-slate-300 w-[15%]">
                        {t('procedures.print_page.col_time')}
                      </th>
                      <th className="py-2 px-2 text-left border-r border-slate-300 w-[50%]">
                        {t('procedures.print_page.col_activity_desc')}
                      </th>
                      <th className="py-2 px-2 text-left border-r border-slate-300 w-[15%]">
                        {t('procedures.print_page.col_responsible')}
                      </th>
                      <th className="py-2 px-2 text-center border-r border-slate-300 w-[10%]">
                        {t('procedures.print_page.col_shift')}
                      </th>
                      <th className="py-2 px-2 text-center w-[10%]">
                        {t('procedures.print_page.col_frequency')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {shiftProcedures.map((proc, idx) => {
                      const timeData = getTimeData(proc.start_time, proc.duration_minutes);
                      const timeStr = timeData.end ? `${timeData.start} - ${timeData.end}` : timeData.start;

                      return (
                        <tr
                          key={proc.id}
                          className={`border-b border-slate-300 align-top break-inside-avoid ${idx % 2 === 0 ? 'bg-white' : 'bg-slate-50/50'}`}
                        >
                          <td className="py-2 px-2 font-bold border-r border-slate-300 text-slate-900">
                            {timeStr || t('procedures.print_page.flexible_time')}
                            {proc.duration_minutes ? (
                              <div className="text-[10px] font-medium text-slate-500">
                                ({proc.duration_minutes} min)
                              </div>
                            ) : null}
                          </td>

                          <td className="py-2 px-2 border-r border-slate-300">
                            <div className="font-extrabold text-[12px] text-black">
                              {proc.activity}
                            </div>
                            {proc.description && (
                              <div className="text-[10px] text-slate-600 font-medium leading-tight mt-1 whitespace-pre-wrap">
                                {proc.description}
                              </div>
                            )}
                          </td>

                          <td className="py-2 px-2 border-r border-slate-300 font-bold text-slate-800">
                            {(() => {
                              const mapped = responsiblePositionsByActivityId.get(String(proc.id));
                              if (mapped && mapped.length > 0) return mapped.join(', ');
                              return proc.role || t('procedures.print_page.all_team');
                            })()}
                          </td>

                          <td className="py-2 px-2 text-center border-r border-slate-300 font-semibold text-slate-800">
                            {proc.shift === 'AM'
                              ? '🌅 AM'
                              : proc.shift === 'PM'
                                ? '🌙 PM'
                                : `🔄 ${t('procedures.print_page.shift_both')}`}
                          </td>

                          <td className="py-2 px-2 text-center font-semibold text-slate-800">
                            {translateFrequencyLabel(proc.frequency)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            );
          })}
        </div>
      )}

      {/* ══════ Print Styling ══════ */}
      <style jsx global>{`
        @media print {
          @page { size: portrait; margin: 0.4in; }
          body { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; background: white !important; color: black !important; }
          .break-inside-avoid { break-inside: avoid; page-break-inside: avoid; }
          nav, header, .no-print { display: none !important; }
        }
      `}</style>
    </div>
  );
}

function PrintProceduresSuspenseFallback() {
  const { t } = useLanguage();
  return <SurpriseLoader fullScreen message={t('procedures.print_page.suspense_loading')} />;
}

export default function PrintProceduresPage() {
  return (
    <Suspense fallback={<PrintProceduresSuspenseFallback />}>
      <PrintProceduresContent />
    </Suspense>
  );
}
