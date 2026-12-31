'use client';

/**
 * @module TimelineProcedureItem
 * @description Tarjeta individual reordenable del Catálogo de Procedimientos (Paso 1 de /actividades).
 *              Encapsula su propio `useDragControls()` de Framer Motion para que el arrastre solo se active
 *              desde el asa dedicada (`⋮⋮`), evitando arrastres accidentales al hacer scroll, expandir o editar.
 *              Integra botones rápidos ▲/▼ y popover interactivo "Mover actividad" (posición exacta y cambio de categoría).
 * @businessRules
 * - Solo usuarios con `canEditCatalog` (Admin, Supervisor, Manager/Gerente/General Manager) ven controles de edición y movimiento.
 * - Solo `isAdminForDelete` (Admin) puede ver y accionar el botón Eliminar.
 * - Si `isEditing`, `isDeleting`, `isMoveOpen` o `savingOrder` están activos, el arrastre queda deshabilitado.
 * - Al seleccionar destino en el popover, previsualiza el ajuste automático de `start_time` si cruza bloques horarios.
 * @dataFlow
 * - Recibe props puras de `ProceduresTimeline` y emite eventos de drag preview/drop, nudge ▲/▼, move popover, edit y delete.
 * @notes
 * - Memoizado con `React.memo` y sin `transition={{ delay: idx * 0.02 }}` para 60fps constantes incluso en listas de 140 ítems.
 */

import React, { useMemo, useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence, Reorder, useDragControls } from 'framer-motion';
import {
  Clock,
  Users,
  Calendar,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  PlayCircle,
  Edit2,
  Copy,
  Save,
  X,
  Trash2,
  GripVertical,
  Building2,
  Car,
  ArrowUpDown,
  Check,
  Loader2,
} from 'lucide-react';
import {
  evaluateProcedureSafetyReview,
  normalizeText,
  sanitizeUnsafeProcedureDescription,
} from '@/lib/actividades-resolution';
import {
  CATALOG_SHIFT_ORDER,
  CatalogMovePlan,
  CatalogShiftType,
  computeMoveProcedurePlan,
  sortCatalogProcedures,
} from '@/lib/catalog-reorder';
import {
  formatFrequencyBadge,
  formatFrequencyFull,
  isDailyFrequency,
} from '@/lib/catalog-days';
import MultiDayPicker from '@/components/procedimientos/MultiDayPicker';

export interface CatalogProcedure {
  id: string;
  start_time: string | null;
  duration_minutes: number;
  activity: string;
  shift_type: string;
  frequency: string;
  role: string;
  description: string;
  overrides?: any;
  store_model?: string;
  shift?: string;
  created_by_id?: string;
  created_by_name?: string;
  updated_by_id?: string;
  updated_by_name?: string;
  created_at?: string;
  updated_at?: string;
}

export const parseTimeTo12Hour = (timeStr?: string | null) => {
  if (!timeStr) return { hour12: 8, minute: 0, ampm: 'AM' as const };
  const [h, m] = timeStr.split(':').map(Number);
  const ampm: 'AM' | 'PM' = h >= 12 ? 'PM' : 'AM';
  let hour12 = h % 12;
  hour12 = hour12 === 0 ? 12 : hour12;
  return { hour12, minute: m || 0, ampm };
};

export const format12HourTo24Hour = (hour12: number, minute: number, ampm: 'AM' | 'PM') => {
  let h = hour12 % 12;
  if (ampm === 'PM') h += 12;
  const hh = String(h).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  return `${hh}:${mm}:00`;
};

export const formatSingleTime12h = (hours: number, mins: number) => {
  const ampm = hours % 24 >= 12 ? 'PM' : 'AM';
  let displayHour = hours % 12;
  displayHour = displayHour ? displayHour : 12;
  const displayMin = mins.toString().padStart(2, '0');
  return `${displayHour}:${displayMin} ${ampm}`;
};

export const formatTimeString12h = (timeStr?: string | null, emptyLabel = '—') => {
  if (!timeStr) return emptyLabel;
  const [h, m] = String(timeStr).split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return emptyLabel;
  return formatSingleTime12h(h, m);
};

const getTimeData = (timeStr?: string | null, durationMin?: number) => {
  if (!timeStr) return { start: '', end: '' };
  const [h, m] = timeStr.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return { start: '', end: '' };
  const start = formatSingleTime12h(h, m);
  const roundedDuration = Math.round(Number(durationMin));
  if (!Number.isFinite(roundedDuration) || roundedDuration <= 0) return { start, end: '' };
  let endM = m + roundedDuration;
  const endH = h + Math.floor(endM / 60);
  endM = endM % 60;
  return { start, end: formatSingleTime12h(endH, endM) };
};

const formatAuditDateLA = (iso?: string) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { timeZone: 'America/Los_Angeles' });
};

const SHIFT_COLORS: Record<string, string> = {
  Apertura: 'from-amber-400 to-orange-500',
  Regular: 'from-blue-500 to-cyan-500',
  Cierre: 'from-indigo-600 to-purple-700',
};

const SHIFT_ICONS: Record<string, string> = {
  Apertura: '🌅',
  Regular: '☀️',
  Cierre: '🌙',
};

interface TimelineProcedureItemProps {
  proc: CatalogProcedure;
  shiftKey: CatalogShiftType;
  visibleIndex: number;
  visibleCount: number;
  globalDisplayNumber: number;
  allProcedures: CatalogProcedure[];
  positionActivities: any[];
  shiftLabels: Record<string, string>;
  canEditCatalog: boolean;
  isAdminForDelete: boolean;
  isExpanded: boolean;
  isEditing: boolean;
  isDeleting: boolean;
  isMoveOpen: boolean;
  isDaysOpen: boolean;
  isDragging: boolean;
  isRecentlyMoved: boolean;
  saving: boolean;
  savingOrder: boolean;
  editForm: Partial<CatalogProcedure>;
  t: (key: string) => string;
  onToggleExpand: (id: string) => void;
  onEditClick: (proc: CatalogProcedure, e: React.MouseEvent) => void;
  onDuplicateClick: (proc: CatalogProcedure, e: React.MouseEvent) => void;
  onSaveEdit: (e: React.MouseEvent) => void;
  onCancelEdit: (e: React.MouseEvent) => void;
  onEditFieldChange: (field: keyof CatalogProcedure, value: any) => void;
  onToggleDelete: (id: string, e: React.MouseEvent) => void;
  onConfirmDelete: (id: string, e: React.MouseEvent) => void;
  onCancelDelete: (e: React.MouseEvent) => void;
  onNudge: (shiftKey: CatalogShiftType, procId: string, direction: -1 | 1) => void;
  onToggleMovePopover: (id: string | null) => void;
  onToggleDaysPopover: (id: string | null) => void;
  onQuickSaveFrequency: (procId: string, nextFrequency: string) => Promise<void>;
  onCommitMovePlan: (plan: CatalogMovePlan<CatalogProcedure>) => void;
  onDragStartItem: (shiftKey: CatalogShiftType, id: string) => void;
  onDragEndItem: (shiftKey: CatalogShiftType, id: string) => void;
}

const TimelineProcedureItem = React.memo(function TimelineProcedureItem({
  proc,
  shiftKey,
  visibleIndex,
  visibleCount,
  globalDisplayNumber,
  allProcedures,
  positionActivities,
  shiftLabels,
  canEditCatalog,
  isAdminForDelete,
  isExpanded,
  isEditing,
  isDeleting,
  isMoveOpen,
  isDaysOpen,
  isDragging,
  isRecentlyMoved,
  saving,
  savingOrder,
  editForm,
  t,
  onToggleExpand,
  onEditClick,
  onDuplicateClick,
  onSaveEdit,
  onCancelEdit,
  onEditFieldChange,
  onToggleDelete,
  onConfirmDelete,
  onCancelDelete,
  onNudge,
  onToggleMovePopover,
  onToggleDaysPopover,
  onQuickSaveFrequency,
  onCommitMovePlan,
  onDragStartItem,
  onDragEndItem,
}: TimelineProcedureItemProps) {
  const dragControls = useDragControls();
  const canDrag = canEditCatalog && !isEditing && !isDeleting && !isMoveOpen && !isDaysOpen && !savingOrder;
  const timeData = getTimeData(proc.start_time, proc.duration_minutes);
  const isSpecialDay = Boolean(proc.frequency && !isDailyFrequency(proc.frequency));

  // Estado local del selector rápido de días en cada tarjeta
  const [daysDraft, setDaysDraft] = useState<string>(proc.frequency || 'Diario');
  const prevDaysOpenRef = useRef<boolean>(false);
  useEffect(() => {
    const justOpened = isDaysOpen && !prevDaysOpenRef.current;
    prevDaysOpenRef.current = isDaysOpen;
    if (!justOpened) return;
    setDaysDraft(proc.frequency || 'Diario');
  }, [isDaysOpen, proc.frequency]);

  // Estado local del popover "Mover actividad"
  const [targetCategory, setTargetCategory] = useState<CatalogShiftType>(shiftKey);
  const [targetIdx, setTargetIdx] = useState<number>(0);
  const prevMoveOpenRef = useRef<boolean>(false);

  // Sincronizar categoría/posición inicial solo al abrir el popover (evita reiniciar selección ante refresco Realtime)
  useEffect(() => {
    const justOpened = isMoveOpen && !prevMoveOpenRef.current;
    prevMoveOpenRef.current = isMoveOpen;
    if (!justOpened) return;
    const cat = (CATALOG_SHIFT_ORDER.includes(proc.shift_type as CatalogShiftType)
      ? proc.shift_type
      : 'Regular') as CatalogShiftType;
    setTargetCategory(cat);
    const fullInCat = sortCatalogProcedures(
      allProcedures.filter((p) => p.shift_type === cat)
    );
    const myIdx = fullInCat.findIndex((p) => p.id === proc.id);
    setTargetIdx(myIdx >= 0 ? myIdx : 0);
  }, [isMoveOpen, proc.id, proc.shift_type, allProcedures]);

  // Lista de elementos de la categoría destino excluyendo el propio ítem (para construir las opciones #1..#N)
  const targetSiblings = useMemo(() => {
    if (!isMoveOpen) return [];
    return sortCatalogProcedures(
      allProcedures.filter((p) => p.shift_type === targetCategory && p.id !== proc.id)
    );
  }, [isMoveOpen, allProcedures, targetCategory, proc.id]);

  // Previsualización exacta en vivo del plan de movimiento
  const movePreviewPlan = useMemo(() => {
    if (!isMoveOpen) return null;
    const clamped = Math.max(0, Math.min(targetIdx, targetSiblings.length));
    return computeMoveProcedurePlan(allProcedures, proc.id, targetCategory, clamped);
  }, [isMoveOpen, allProcedures, proc.id, targetCategory, targetIdx, targetSiblings.length]);

  const handleCategoryPick = (cat: CatalogShiftType) => {
    setTargetCategory(cat);
    if (cat === proc.shift_type) {
      const fullInCat = sortCatalogProcedures(
        allProcedures.filter((p) => p.shift_type === cat)
      );
      const myIdx = fullInCat.findIndex((p) => p.id === proc.id);
      setTargetIdx(myIdx >= 0 ? myIdx : 0);
    } else {
      const countInCat = allProcedures.filter(
        (p) => p.shift_type === cat && p.id !== proc.id
      ).length;
      setTargetIdx(countInCat); // Al final de la nueva categoría por defecto
    }
  };

  const mappedPositions = useMemo(
    () => positionActivities.filter((pa: any) => String(pa.activity_id) === String(proc.id)),
    [positionActivities, proc.id]
  );

  const safetyReview = useMemo(() => evaluateProcedureSafetyReview(proc), [proc]);

  const positionKeyMap: Record<string, string> = {
    MANAGER: t('roles_hub.manager'),
    ASSISTANT: t('roles_hub.assistant'),
    SHIFT_LEADER_MALE: t('roles_hub.shift_leader_male'),
    SHIFT_LEADER_FEMALE: t('roles_hub.shift_leader_female'),
    COOK_MALE: t('roles_hub.cook_male'),
    CASHIER: t('roles_hub.cashier'),
  };

  return (
    <Reorder.Item
      value={proc}
      dragListener={false}
      dragControls={dragControls}
      drag={canDrag ? 'y' : false}
      onDragStart={() => onDragStartItem(shiftKey, proc.id)}
      onDragEnd={() => onDragEndItem(shiftKey, proc.id)}
      transition={{ type: 'spring', stiffness: 520, damping: 38, mass: 0.6 }}
      whileDrag={{
        scale: 1.015,
        zIndex: 50,
        boxShadow: '0 20px 42px -12px rgba(218, 41, 28, 0.28)',
      }}
      style={{
        position: 'relative',
        zIndex: isDragging ? 50 : isMoveOpen || isDaysOpen ? 40 : 1,
      }}
      className="relative"
      data-procedure-id={proc.id}
    >
      {/* Timeline dot */}
      <div
        className={`absolute -left-[17px] sm:-left-[53px] w-3 h-3 sm:w-4 sm:h-4 rounded-full border-3 sm:border-4 border-white dark:border-[#0B1120] bg-gradient-to-br ${
          isDragging
            ? 'from-[#DA291C] to-[#FFC72C] scale-125 ring-4 ring-red-200 dark:ring-red-900/50'
            : isSpecialDay
              ? 'from-purple-500 to-fuchsia-500 ring-2 ring-purple-300/50 dark:ring-purple-500/30'
              : SHIFT_COLORS[proc.shift_type] || 'from-slate-400 to-slate-500'
        } shadow-sm z-10 top-5 sm:top-6 transition-transform`}
      />

      <div
        className={`rounded-2xl border transition-all duration-200 ${!isEditing ? 'cursor-pointer' : ''} ${
          isDragging
            ? 'bg-white dark:bg-slate-800 border-[#DA291C] ring-2 ring-[#DA291C]/25 shadow-2xl'
            : isRecentlyMoved
              ? 'bg-amber-50/70 dark:bg-amber-950/20 border-amber-400 dark:border-amber-500 ring-2 ring-amber-300/60 dark:ring-amber-600/30 shadow-md'
              : isDeleting
                ? 'bg-white dark:bg-slate-800/90 border-red-400 shadow-md'
                : isEditing || isExpanded || isMoveOpen || isDaysOpen
                  ? 'bg-white dark:bg-slate-800/90 border-[#DA291C]/50 shadow-md'
                  : isSpecialDay
                    ? 'bg-gradient-to-r from-purple-50/80 via-white to-white dark:from-purple-900/20 dark:via-slate-800/80 dark:to-slate-800/80 border-l-4 border-l-purple-500 border-t-purple-200/60 border-r-purple-200/60 border-b-purple-200/60 dark:border-t-purple-700/30 dark:border-r-purple-700/30 dark:border-b-purple-700/30 shadow-2xs hover:shadow-md'
                    : 'bg-white dark:bg-slate-800/80 border-slate-200/80 dark:border-slate-700/60 shadow-2xs hover:shadow-md hover:border-slate-300 dark:hover:border-slate-600'
        }`}
        onClick={() => {
          if (!isEditing && !isDeleting && !isMoveOpen && !isDaysOpen) {
            onToggleExpand(proc.id);
          }
        }}
      >
        {/* Delete confirmation bar */}
        <AnimatePresence>
          {isDeleting && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              className="overflow-hidden rounded-t-2xl bg-red-50 dark:bg-red-900/30 border-b border-red-200 dark:border-red-800 px-3 sm:px-4 py-2.5 sm:py-3 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 sm:gap-4"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="text-sm font-medium text-red-700 dark:text-red-300">
                {t('procedures.delete_confirm')}
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={(e) => onConfirmDelete(proc.id, e)}
                  disabled={saving}
                  className="px-3 py-1.5 text-xs font-bold text-white bg-red-600 rounded-lg hover:bg-red-700 transition-colors"
                >
                  {saving ? '...' : t('procedures.delete_yes')}
                </button>
                <button
                  type="button"
                  onClick={onCancelDelete}
                  className="px-3 py-1.5 text-xs font-bold text-slate-600 dark:text-slate-300 bg-slate-200 dark:bg-slate-700 rounded-lg hover:bg-slate-300 transition-colors"
                >
                  {t('procedures.delete_no')}
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Inline Quick Multi-Day Picker Panel */}
        <AnimatePresence>
          {isDaysOpen && canEditCatalog && !isEditing && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              className="overflow-hidden rounded-t-2xl bg-purple-50/70 dark:bg-slate-900/95 border-b border-purple-200 dark:border-slate-700 px-3 sm:px-5 py-3.5"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between gap-2 mb-2.5">
                <div className="flex items-center gap-2 text-xs sm:text-sm font-bold text-slate-900 dark:text-white">
                  <span className="w-6 h-6 rounded-lg bg-purple-100 dark:bg-purple-950/60 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-800 flex items-center justify-center">
                    <Calendar className="w-3.5 h-3.5" />
                  </span>
                  <span>{t('procedures.days_picker.title')}</span>
                </div>
                <button
                  type="button"
                  onClick={() => onToggleDaysPopover(null)}
                  className="p-1 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-slate-800 transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <MultiDayPicker
                value={daysDraft}
                onChange={setDaysDraft}
                t={t}
                disabled={saving}
              />

              <div className="mt-3 pt-2.5 border-t border-purple-200/70 dark:border-slate-800 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => onToggleDaysPopover(null)}
                  className="px-3.5 py-1.5 rounded-xl text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                >
                  {t('procedures.form.cancel')}
                </button>
                <button
                  type="button"
                  disabled={saving || daysDraft === (proc.frequency || 'Diario')}
                  onClick={() => void onQuickSaveFrequency(proc.id, daysDraft)}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-xl text-xs font-bold bg-[#DA291C] hover:bg-[#b82116] text-white shadow-xs transition-all disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  {saving ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Check className="w-3.5 h-3.5" />
                  )}
                  {t('procedures.days_picker.save_days')}
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Inline Precision Move Panel */}
        <AnimatePresence>
          {isMoveOpen && canEditCatalog && !isEditing && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              className="overflow-hidden rounded-t-2xl bg-slate-50 dark:bg-slate-900/90 border-b border-slate-200 dark:border-slate-700 px-3 sm:px-5 py-3.5"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between gap-2 mb-3">
                <div className="flex items-center gap-2 text-xs sm:text-sm font-bold text-slate-900 dark:text-white">
                  <span className="w-6 h-6 rounded-lg bg-red-50 dark:bg-red-950/40 text-[#DA291C] border border-red-200 dark:border-red-900/50 flex items-center justify-center">
                    <ArrowUpDown className="w-3.5 h-3.5" />
                  </span>
                  <span>{t('procedures.move_popover.title')}</span>
                </div>
                <button
                  type="button"
                  onClick={() => onToggleMovePopover(null)}
                  className="p-1 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-slate-800 transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
                {/* Category picker */}
                <div className="md:col-span-5">
                  <label className="block text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 mb-1.5">
                    {t('procedures.move_popover.category_label')}
                  </label>
                  <div className="grid grid-cols-3 gap-1.5">
                    {CATALOG_SHIFT_ORDER.map((cat) => {
                      const active = targetCategory === cat;
                      return (
                        <button
                          key={cat}
                          type="button"
                          onClick={() => handleCategoryPick(cat)}
                          className={`px-2 py-2 rounded-xl text-xs font-bold border transition-all flex items-center justify-center gap-1 ${
                            active
                              ? 'bg-[#DA291C] text-white border-[#DA291C] shadow-xs'
                              : 'bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                          }`}
                        >
                          <span>{SHIFT_ICONS[cat]}</span>
                          <span className="truncate">{shiftLabels[cat] || cat}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Exact slot picker */}
                <div className="md:col-span-7">
                  <div className="flex items-center justify-between gap-2 mb-1.5">
                    <label className="text-[11px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                      {t('procedures.move_popover.position_label')}
                    </label>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setTargetIdx(0)}
                        className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:border-[#DA291C] hover:text-[#DA291C] transition-colors"
                      >
                        ↑ {t('procedures.move_popover.to_top')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setTargetIdx(targetSiblings.length)}
                        className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:border-[#DA291C] hover:text-[#DA291C] transition-colors"
                      >
                        ↓ {t('procedures.move_popover.to_bottom')} (#{targetSiblings.length + 1})
                      </button>
                    </div>
                  </div>
                  <select
                    value={Math.min(targetIdx, targetSiblings.length)}
                    onChange={(e) => setTargetIdx(Number(e.target.value))}
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 px-3 py-2 text-xs sm:text-sm font-medium focus:ring-2 focus:ring-[#DA291C]/30 focus:border-[#DA291C] outline-none"
                  >
                    {targetSiblings.map((sib, sIdx) => (
                      <option key={sib.id} value={sIdx}>
                        {t('procedures.move_popover.before_item')
                          .replace('{pos}', String(sIdx + 1))
                          .replace('{time}', formatTimeString12h(sib.start_time, t('procedures.form.all_day')))
                          .replace(
                            '{title}',
                            sib.activity.length > 48
                              ? `${sib.activity.slice(0, 48)}…`
                              : sib.activity
                          )}
                      </option>
                    ))}
                    <option value={targetSiblings.length}>
                      {t('procedures.move_popover.at_end_option')
                        .replace('{pos}', String(targetSiblings.length + 1))
                        .replace('{category}', shiftLabels[targetCategory] || targetCategory)}
                    </option>
                  </select>
                </div>
              </div>

              {/* Preview banner + confirm row */}
              <div className="mt-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pt-2.5 border-t border-slate-200/80 dark:border-slate-800">
                <div className="text-xs">
                  {movePreviewPlan && !movePreviewPlan.changed ? (
                    <span className="text-slate-500 dark:text-slate-400">
                      {t('procedures.move_popover.same_position_hint')}
                    </span>
                  ) : movePreviewPlan?.timeAdjusted ? (
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800 font-medium">
                      <Clock className="w-3.5 h-3.5 flex-shrink-0" />
                      {t('procedures.move_popover.time_adjust_preview')
                        .replace('{from}', formatTimeString12h(movePreviewPlan.previousStartTime, t('procedures.form.all_day')))
                        .replace('{to}', formatTimeString12h(movePreviewPlan.newStartTime, t('procedures.form.all_day')))}
                    </span>
                  ) : (
                    <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                      ✓ #{movePreviewPlan?.targetPosition1Based} · {shiftLabels[targetCategory] || targetCategory}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 justify-end">
                  <button
                    type="button"
                    onClick={() => onToggleMovePopover(null)}
                    className="px-3.5 py-1.5 rounded-xl text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                  >
                    {t('procedures.form.cancel')}
                  </button>
                  <button
                    type="button"
                    disabled={!movePreviewPlan?.changed || savingOrder}
                    onClick={() => {
                      if (movePreviewPlan?.changed) {
                        onToggleMovePopover(null);
                        onCommitMovePlan(movePreviewPlan);
                      }
                    }}
                    className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-xl text-xs font-bold bg-[#DA291C] hover:bg-[#b82116] text-white shadow-xs transition-all disabled:opacity-45 disabled:cursor-not-allowed"
                  >
                    {savingOrder ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Check className="w-3.5 h-3.5" />
                    )}
                    {t('procedures.move_popover.confirm')}
                  </button>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Main Row */}
        <div className="p-3 sm:p-5 flex flex-col sm:flex-row gap-3 sm:gap-4">
          {/* Time Column */}
          <div className="flex-shrink-0 sm:w-36 flex flex-row sm:flex-col items-center sm:items-start gap-2 sm:gap-1">
            {isEditing ? (
              <div onClick={(e) => e.stopPropagation()} className="flex flex-col gap-1.5 w-full">
                {/* Toggle Horario fijo vs Todo el día */}
                <div className="flex bg-slate-100 dark:bg-slate-800 rounded-lg p-0.5 border border-slate-300 dark:border-slate-700 w-full max-w-[140px]">
                  <button
                    type="button"
                    onClick={() => {
                      if (!editForm.start_time) {
                        onEditFieldChange('start_time', '08:00:00');
                      }
                    }}
                    className={`flex-1 px-1.5 py-1 rounded-md text-[10px] font-bold transition-all text-center whitespace-nowrap ${
                      editForm.start_time
                        ? 'bg-[#DA291C] text-white shadow-2xs'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700'
                    }`}
                  >
                    {t('procedures.form.fixed_time')}
                  </button>
                  <button
                    type="button"
                    onClick={() => onEditFieldChange('start_time', null)}
                    className={`flex-1 px-1.5 py-1 rounded-md text-[10px] font-bold transition-all text-center whitespace-nowrap ${
                      !editForm.start_time
                        ? 'bg-[#DA291C] text-white shadow-2xs'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700'
                    }`}
                  >
                    {t('procedures.form.all_day')}
                  </button>
                </div>

                {editForm.start_time ? (
                  <>
                    <div className="flex gap-1 items-center justify-start">
                      <select
                        className="w-12 border border-slate-300 dark:border-slate-600 rounded-lg p-1 text-xs bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 outline-none"
                        value={parseTimeTo12Hour(editForm.start_time).hour12}
                        onChange={(e) => {
                          const { minute, ampm } = parseTimeTo12Hour(editForm.start_time);
                          const newTime = format12HourTo24Hour(Number(e.target.value), minute, ampm);
                          onEditFieldChange('start_time', newTime);
                        }}
                      >
                        {Array.from({ length: 12 }, (_, i) => i + 1).map((h) => (
                          <option key={h} value={h}>
                            {h}
                          </option>
                        ))}
                      </select>
                      <span className="text-slate-400 font-bold">:</span>
                      <select
                        className="w-12 border border-slate-300 dark:border-slate-600 rounded-lg p-1 text-xs bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 outline-none"
                        value={parseTimeTo12Hour(editForm.start_time).minute}
                        onChange={(e) => {
                          const { hour12, ampm } = parseTimeTo12Hour(editForm.start_time);
                          const newTime = format12HourTo24Hour(hour12, Number(e.target.value), ampm);
                          onEditFieldChange('start_time', newTime);
                        }}
                      >
                        {Array.from({ length: 60 }, (_, i) => i).map((m) => (
                          <option key={m} value={m}>
                            {String(m).padStart(2, '0')}
                          </option>
                        ))}
                      </select>
                    </div>

                    {/* AM/PM Selector */}
                    <div className="flex bg-slate-100 dark:bg-slate-800 rounded-lg p-0.5 border border-slate-300 dark:border-slate-700 w-[86px]">
                      {(['AM', 'PM'] as const).map((ap) => {
                        const currentAmpm = parseTimeTo12Hour(editForm.start_time).ampm;
                        const active = currentAmpm === ap;
                        return (
                          <button
                            key={ap}
                            type="button"
                            onClick={() => {
                              const { hour12, minute } = parseTimeTo12Hour(editForm.start_time);
                              const newTime = format12HourTo24Hour(hour12, minute, ap);
                              onEditFieldChange('start_time', newTime);
                            }}
                            className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold transition-all w-1/2 text-center ${
                              active
                                ? 'bg-[#DA291C] text-white shadow-2xs'
                                : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700'
                            }`}
                          >
                            {ap}
                          </button>
                        );
                      })}
                    </div>
                  </>
                ) : (
                  <div className="text-[11px] font-semibold text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 rounded-lg px-2 py-1 leading-tight">
                    🔄 {t('procedures.form.all_day')}
                  </div>
                )}

                <div className="flex items-center mt-0.5 gap-1">
                  <input
                    type="number"
                    placeholder="Min"
                    className="w-16 text-xs border border-slate-300 dark:border-slate-600 rounded-lg p-1 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    value={editForm.duration_minutes || ''}
                    onChange={(e) => onEditFieldChange('duration_minutes', e.target.value)}
                  />
                  <span className="text-xs text-slate-400">min</span>
                </div>
              </div>
            ) : (
              <>
                {timeData.start ? (
                  <div className="flex items-center gap-1.5 text-[#DA291C] dark:text-orange-400 font-bold text-sm sm:text-base whitespace-nowrap">
                    <Clock className="w-4 h-4 flex-shrink-0" />
                    {timeData.start}
                  </div>
                ) : (
                  <div className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800 font-bold text-xs whitespace-nowrap">
                    <Clock className="w-3.5 h-3.5 flex-shrink-0" />
                    {t('procedures.form.all_day')}
                  </div>
                )}
                {timeData.end && (
                  <div className="flex items-center gap-1 text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
                    <ChevronRight className="w-3 h-3" />
                    {timeData.end}
                  </div>
                )}
                {Number(proc.duration_minutes) > 0 && (
                  <div className="text-[10px] font-medium text-slate-500 dark:text-slate-400 bg-slate-100 dark:bg-slate-700/60 px-2 py-0.5 rounded-full whitespace-nowrap mt-0.5">
                    {proc.duration_minutes} min
                  </div>
                )}
              </>
            )}
          </div>

          {/* Content Column */}
          <div className="flex-1 min-w-0">
            <div className="flex justify-between items-start gap-2">
              {isEditing ? (
                <input
                  type="text"
                  onClick={(e) => e.stopPropagation()}
                  className="w-full font-bold text-base border border-slate-300 dark:border-slate-600 rounded-xl px-2.5 py-1.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-[#DA291C]/30 focus:border-[#DA291C] outline-none"
                  value={editForm.activity || ''}
                  onChange={(e) => onEditFieldChange('activity', e.target.value)}
                  autoFocus
                />
              ) : (
                <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-slate-100 leading-snug flex-1 min-w-0">
                  {canEditCatalog ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleMovePopover(isMoveOpen ? null : proc.id);
                      }}
                      title={t('procedures.actions.move_to')}
                      className={`inline-flex items-center justify-center min-w-[26px] h-6 px-1.5 rounded-full text-xs font-extrabold mr-2 align-middle border transition-all ${
                        isMoveOpen
                          ? 'bg-[#DA291C] text-white border-[#DA291C] shadow-xs'
                          : 'bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-200 border-slate-200 dark:border-slate-600 hover:bg-red-50 hover:text-[#DA291C] hover:border-red-300 dark:hover:bg-red-950/40'
                      }`}
                    >
                      #{globalDisplayNumber}
                    </button>
                  ) : (
                    <span className="inline-flex items-center justify-center min-w-[24px] h-6 px-1.5 rounded-full bg-slate-100 dark:bg-slate-700 text-xs font-bold text-slate-500 dark:text-slate-400 mr-2 align-middle">
                      {globalDisplayNumber}
                    </span>
                  )}
                  <span>{proc.activity}</span>
                  {(safetyReview.requiresSafetyReview || safetyReview.needsReview) && (
                    <span className="ml-2 inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-700 align-middle">
                      {safetyReview.requiresSafetyReview
                        ? t('actividades.checklist.safety_review_badge')
                        : t('actividades.checklist.pending_review_badge')}
                    </span>
                  )}
                  {proc.description && !isExpanded && (
                    <span className="block text-xs text-slate-500 dark:text-slate-400 line-clamp-1 mt-1 pl-8 font-normal">
                      {sanitizeUnsafeProcedureDescription(proc.description)}
                    </span>
                  )}
                </h3>
              )}

              {/* Action Controls */}
              <div
                className="flex items-center gap-1 flex-shrink-0"
                onClick={(e) => e.stopPropagation()}
              >
                {canEditCatalog && !isEditing && (
                  <>
                    {/* Quick Up / Down nudge buttons */}
                    <div className="flex items-center bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 rounded-xl p-0.5">
                      <button
                        type="button"
                        disabled={visibleIndex === 0 || savingOrder}
                        onClick={() => onNudge(shiftKey, proc.id, -1)}
                        title={t('procedures.actions.move_up')}
                        className="p-1.5 rounded-lg text-slate-500 hover:text-[#DA291C] hover:bg-white dark:hover:bg-slate-800 transition-colors disabled:opacity-30 disabled:pointer-events-none"
                      >
                        <ChevronUp className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        disabled={visibleIndex >= visibleCount - 1 || savingOrder}
                        onClick={() => onNudge(shiftKey, proc.id, 1)}
                        title={t('procedures.actions.move_down')}
                        className="p-1.5 rounded-lg text-slate-500 hover:text-[#DA291C] hover:bg-white dark:hover:bg-slate-800 transition-colors disabled:opacity-30 disabled:pointer-events-none"
                      >
                        <ChevronDown className="w-4 h-4" />
                      </button>
                    </div>

                    {/* Move to position / category button */}
                    <button
                      type="button"
                      disabled={savingOrder}
                      onClick={() => onToggleMovePopover(isMoveOpen ? null : proc.id)}
                      title={t('procedures.actions.move_to')}
                      className={`p-1.5 rounded-xl border transition-colors ${
                        isMoveOpen
                          ? 'bg-red-50 dark:bg-red-950/40 text-[#DA291C] border-red-300 dark:border-red-800'
                          : 'border-transparent text-slate-400 hover:text-[#DA291C] hover:bg-red-50/70 dark:hover:bg-red-950/30'
                      }`}
                    >
                      <ArrowUpDown className="w-4 h-4" />
                    </button>

                    {/* Dedicated Drag Handle (ONLY this triggers Framer Motion drag) */}
                    <button
                      type="button"
                      disabled={!canDrag}
                      onPointerDown={(e) => {
                        if (!canDrag) return;
                        e.stopPropagation();
                        dragControls.start(e);
                      }}
                      title={t('procedures.actions.drag_reorder')}
                      style={{ touchAction: 'none' }}
                      className={`p-1.5 rounded-xl border transition-colors select-none touch-none ${
                        isDragging
                          ? 'cursor-grabbing bg-[#DA291C] text-white border-[#DA291C] shadow-sm'
                          : canDrag
                            ? 'cursor-grab active:cursor-grabbing bg-slate-50 dark:bg-slate-900/70 border-slate-200 dark:border-slate-700 text-slate-400 hover:text-[#DA291C] hover:border-red-300 hover:bg-red-50/60 dark:hover:bg-red-950/30'
                            : 'opacity-30 cursor-not-allowed border-transparent text-slate-300'
                      }`}
                    >
                      <GripVertical className="w-4 h-4" />
                    </button>

                    {/* Duplicate button */}
                    <button
                      type="button"
                      onClick={(e) => onDuplicateClick(proc, e)}
                      className="p-1.5 rounded-xl text-slate-400 hover:text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 transition-colors"
                      title={t('procedures.actions.duplicate')}
                    >
                      <Copy className="w-4 h-4" />
                    </button>

                    {/* Edit button */}
                    <button
                      type="button"
                      onClick={(e) => onEditClick(proc, e)}
                      className="p-1.5 rounded-xl text-slate-400 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950/30 transition-colors"
                      title={t('procedures.actions.edit')}
                    >
                      <Edit2 className="w-4 h-4" />
                    </button>
                  </>
                )}

                {isAdminForDelete && !isEditing && (
                  <button
                    type="button"
                    onClick={(e) => onToggleDelete(proc.id, e)}
                    className="p-1.5 rounded-xl text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors"
                    title={t('procedures.actions.delete')}
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}

                {isEditing && (
                  <div className="flex gap-1">
                    <button
                      type="button"
                      onClick={onSaveEdit}
                      disabled={saving}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white transition-colors disabled:opacity-50"
                      title={t('procedures.form.save')}
                    >
                      {saving ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Save className="w-3.5 h-3.5" />
                      )}
                      <span className="hidden sm:inline">{t('procedures.form.save')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={onCancelEdit}
                      disabled={saving}
                      className="p-1.5 rounded-xl text-slate-500 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors"
                      title={t('procedures.form.cancel')}
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                )}

                {!isEditing && (
                  <button
                    type="button"
                    onClick={() => onToggleExpand(proc.id)}
                    className="p-1 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 transition-colors"
                    aria-label="Toggle details"
                  >
                    <ChevronDown
                      className={`w-4 h-4 transition-transform duration-200 ${
                        isExpanded ? 'rotate-180 text-[#DA291C]' : ''
                      }`}
                    />
                  </button>
                )}
              </div>
            </div>

            {/* Metadata Pills / Inline Edit Controls */}
            <div
              className="flex flex-wrap gap-1.5 sm:gap-2 mt-2.5 items-center"
              onClick={isEditing ? (e) => e.stopPropagation() : undefined}
            >
              {isEditing && (
                <select
                  className="text-xs border border-slate-300 dark:border-slate-600 rounded-lg px-2 py-1 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  value={editForm.shift_type || ''}
                  onChange={(e) => onEditFieldChange('shift_type', e.target.value)}
                >
                  <option value="Apertura">{shiftLabels['Apertura']}</option>
                  <option value="Regular">{shiftLabels['Regular']}</option>
                  <option value="Cierre">{shiftLabels['Cierre']}</option>
                </select>
              )}

              {isEditing ? (
                <input
                  type="text"
                  placeholder={t('procedures.edit_role_placeholder')}
                  className="text-xs border border-slate-300 dark:border-slate-600 rounded-lg px-2 py-1 w-32 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  value={editForm.role || ''}
                  onChange={(e) => onEditFieldChange('role', e.target.value)}
                />
              ) : (
                <>
                  {proc.role && mappedPositions.length === 0 && (
                    <div className="flex items-center gap-1 text-xs font-medium text-blue-700 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/20 px-2.5 py-0.5 rounded-full border border-blue-200/70 dark:border-blue-800/40">
                      <Users className="w-3 h-3" />
                      {proc.role}
                    </div>
                  )}
                  {mappedPositions.map((pa: any) => {
                    const posName = positionKeyMap[pa.position_key] || pa.position_key;
                    const shiftSuffix = pa.shift === 'AMBOS' ? '' : ` (${pa.shift})`;
                    const storeModelSuffix =
                      pa.store_model === 'AMBOS'
                        ? ''
                        : ` [${pa.store_model === 'DRIVE_THRU' ? 'DT' : 'Reg'}]`;
                    return (
                      <div
                        key={pa.id}
                        className="flex items-center gap-1 text-xs font-semibold text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-900/20 px-2.5 py-0.5 rounded-full border border-indigo-200/70 dark:border-indigo-800/40"
                      >
                        <Building2 className="w-3 h-3 text-indigo-500" />
                        {posName}
                        {shiftSuffix}
                        {storeModelSuffix}
                      </div>
                    );
                  })}
                </>
              )}

              {isEditing ? (
                <div className="w-full basis-full pt-1">
                  <MultiDayPicker
                    compact
                    value={editForm.frequency || 'Diario'}
                    onChange={(nextFreq) => onEditFieldChange('frequency', nextFreq)}
                    t={t}
                    disabled={saving}
                  />
                </div>
              ) : canEditCatalog ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleDaysPopover(isDaysOpen ? null : proc.id);
                  }}
                  title={`${formatFrequencyFull(proc.frequency, t)} — ${t('procedures.days_picker.edit_tooltip')}`}
                  className={`flex items-center gap-1 text-xs font-semibold px-2.5 py-0.5 rounded-full border transition-all ${
                    isDaysOpen
                      ? 'bg-purple-600 text-white border-purple-600 shadow-2xs'
                      : isSpecialDay
                        ? 'text-purple-700 dark:text-purple-300 bg-purple-50 dark:bg-purple-900/25 border-purple-200 dark:border-purple-800/50 hover:border-purple-400'
                        : 'text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-900/40 border-slate-200 dark:border-slate-700 hover:border-purple-400 hover:text-purple-700 dark:hover:text-purple-300'
                  }`}
                >
                  <Calendar className="w-3 h-3" />
                  <span>{formatFrequencyBadge(proc.frequency, t)}</span>
                </button>
              ) : (
                isSpecialDay && (
                  <div
                    title={formatFrequencyFull(proc.frequency, t)}
                    className="flex items-center gap-1 text-xs font-medium text-purple-700 dark:text-purple-300 bg-purple-50 dark:bg-purple-900/20 px-2.5 py-0.5 rounded-full border border-purple-200/70 dark:border-purple-800/40"
                  >
                    <Calendar className="w-3 h-3" />
                    {formatFrequencyBadge(proc.frequency, t)}
                  </div>
                )
              )}

              {isEditing ? (
                <select
                  className="text-xs border border-slate-300 dark:border-slate-600 rounded-lg px-2 py-1 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  value={editForm.store_model || 'AMBOS'}
                  onChange={(e) => onEditFieldChange('store_model', e.target.value)}
                >
                  <option value="AMBOS">{t('procedures.store_model.all')}</option>
                  <option value="REGULAR">{t('procedures.store_model.regular')}</option>
                  <option value="DRIVE_THRU">{t('procedures.store_model.drive_thru')}</option>
                </select>
              ) : (
                proc.store_model &&
                proc.store_model !== 'AMBOS' && (
                  <div className="flex items-center gap-1 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-900/20 px-2.5 py-0.5 rounded-full border border-emerald-200/70 dark:border-emerald-800/40">
                    {proc.store_model === 'DRIVE_THRU' ? (
                      <Car className="w-3 h-3" />
                    ) : (
                      <Building2 className="w-3 h-3" />
                    )}
                    {proc.store_model === 'DRIVE_THRU' ? 'Drive-Thru' : 'Regular'}
                  </div>
                )
              )}

              {isEditing ? (
                <select
                  className="text-xs border border-slate-300 dark:border-slate-600 rounded-lg px-2 py-1 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  value={editForm.shift || 'AMBOS'}
                  onChange={(e) => onEditFieldChange('shift', e.target.value)}
                >
                  <option value="AMBOS">{t('procedures.shift.both')}</option>
                  <option value="AM">{t('procedures.shift.am')}</option>
                  <option value="PM">{t('procedures.shift.pm')}</option>
                </select>
              ) : proc.shift && proc.shift !== 'AMBOS' ? (
                <div
                  className={`flex items-center gap-1 text-xs font-medium px-2.5 py-0.5 rounded-full border ${
                    proc.shift === 'AM'
                      ? 'text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 border-amber-200/70 dark:border-amber-800/40'
                      : 'text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-900/20 border-indigo-200/70 dark:border-indigo-800/40'
                  }`}
                >
                  {proc.shift === 'AM' ? '🌅 AM' : '🌙 PM'}
                </div>
              ) : (
                <div className="flex items-center gap-1 text-xs font-medium text-slate-600 dark:text-slate-400 bg-slate-50 dark:bg-slate-900/40 px-2.5 py-0.5 rounded-full border border-slate-200/70 dark:border-slate-800">
                  🔄 {t('procedures.shift.both')}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Audit Info */}
        {(proc.updated_by_name || proc.created_by_name) && !isEditing && (
          <div className="px-3 sm:px-5 pb-2 pt-0">
            <p className="text-[10px] text-slate-400 dark:text-slate-500 italic">
              {proc.updated_by_name && proc.updated_at && proc.updated_at !== proc.created_at
                ? `✏️ ${t('procedures.audit.updated_by')} ${proc.updated_by_name} · ${formatAuditDateLA(proc.updated_at)}`
                : proc.created_by_name
                  ? `📝 ${t('procedures.audit.created_by')} ${proc.created_by_name} · ${formatAuditDateLA(proc.created_at)}`
                  : ''}
            </p>
          </div>
        )}

        {/* Expandable Details */}
        <AnimatePresence>
          {(isExpanded || isEditing) && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.18 }}
              className="overflow-hidden"
            >
              <div
                className="px-3 sm:px-5 pb-4 sm:pb-5 pt-0"
                onClick={isEditing ? (e) => e.stopPropagation() : undefined}
              >
                <div className="h-px w-full bg-slate-100 dark:bg-slate-700/50 mb-3" />
                <div className="bg-slate-50 dark:bg-slate-900/50 rounded-xl p-3 sm:p-4 border border-slate-200/80 dark:border-slate-700/60">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-[#DA291C] dark:text-orange-400 mb-2 flex items-center gap-1.5">
                    <PlayCircle className="w-3.5 h-3.5" />
                    {t('procedures.details_title')}
                  </h4>

                  {isEditing ? (
                    <textarea
                      className="w-full text-sm border border-slate-300 dark:border-slate-600 rounded-xl p-2.5 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 min-h-[84px] focus:ring-2 focus:ring-[#DA291C]/30 focus:border-[#DA291C] outline-none"
                      placeholder={t('procedures.edit_description_placeholder')}
                      value={editForm.description || ''}
                      onChange={(e) => onEditFieldChange('description', e.target.value)}
                    />
                  ) : (
                    <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed whitespace-pre-line">
                      {sanitizeUnsafeProcedureDescription(proc.description) ||
                        t('procedures.no_description')}
                    </p>
                  )}
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </Reorder.Item>
  );
});

export default TimelineProcedureItem;
