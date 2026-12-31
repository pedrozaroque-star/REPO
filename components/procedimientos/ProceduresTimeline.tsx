'use client';

/**
 * @module ProceduresTimeline
 * @description Renders a dynamic, visual timeline of operating procedures/checklists for restaurant branches (Paso 1 de /actividades).
 * @businessRules
 * - Filters tasks by search text, shift category (Apertura/Regular/Cierre), day of week (Diario/Lunes..Domingo), and store model (REGULAR/DRIVE_THRU).
 * - Roles con permiso de edición/creación/reordenamiento (`canEditCatalog`): `admin`, `supervisor`, `manager`, `gerente`, `general_manager`.
 * - Eliminación (`isAdminForDelete`) restringida estrictamente a `admin`.
 * - `asistente`, `shift_leader` y `employee` ven el catálogo en modo solo lectura (`readOnly=true`).
 * - Enforces business hour constraints (6:00 AM start to 5:59 AM next day).
 * - Reordenamiento 100% persistente sin snap-back: separa vista previa 60fps durante arrastre (`onReorder`) del guardado único en `onDragEnd`
 *   vía `PATCH /api/procedimientos` (`action: 'reorder_batch'`), ajustando `start_time` automáticamente solo cuando se cruza un bloque horario,
 *   soportando flechas ▲/▼, popover de posición exacta/cambio de categoría y botón Deshacer (Undo) en 1 clic.
 * @dataFlow
 * - Reads/writes `operating_procedures` via `/api/procedimientos` (con respaldo de lectura Supabase) y lee `position_activities` vía `/api/roles/activities`.
 * - Subscribes to real-time changes con refresco silencioso (`silent: true`) y ventana de supresión tras mutaciones propias para evitar parpadeos de loader.
 * @notes
 * - Built using framer-motion `Reorder.Group` + `TimelineProcedureItem` (`useDragControls` dedicado por tarjeta).
 * - Integrated `useLanguage` context for full bilingual UI translation (`es`/`en`).
 * - Adheres to native SM TEG clean light surface styling (`.agents/rules/ui-design-native-teg.md`) and `<SurpriseLoader />`.
 */

import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { motion, AnimatePresence, Reorder } from 'framer-motion';
import {
  Calendar,
  Filter,
  Plus,
  Copy,
  X,
  Info,
  Building2,
  Car,
  Printer,
  ClipboardList,
  RotateCcw,
  CheckCircle2,
  AlertCircle,
  Loader2,
  GripVertical,
} from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/components/ProtectedRoute';
import { useLanguage } from '@/lib/i18n';
import SurpriseLoader from '@/components/SurpriseLoader';
import { getTabletNoCacheHeaders } from '@/lib/tablet-cache-cleaner';
import {
  extractCatalogProceduresPayload,
  filterApprovedPositionActivities,
  isFreqMatch,
  sanitizeUnsafeProcedureDescription,
} from '@/lib/actividades-resolution';
import { searchCatalogProceduresSmart } from '@/lib/catalog-search';
import {
  WEEKDAYS_MON_FIRST,
  formatFrequencyFull,
} from '@/lib/catalog-days';
import CatalogSmartSearch from '@/components/procedimientos/CatalogSmartSearch';
import MultiDayPicker from '@/components/procedimientos/MultiDayPicker';
import {
  CATALOG_SHIFT_ORDER,
  CatalogMovePlan,
  CatalogShiftType,
  DEFAULT_SHIFT_START_TIME,
  ReorderBatchItemPayload,
  computeDragReorderPlan,
  sortCatalogProcedures,
} from '@/lib/catalog-reorder';
import TimelineProcedureItem, {
  CatalogProcedure,
  format12HourTo24Hour,
  formatTimeString12h,
  parseTimeTo12Hour,
} from '@/components/procedimientos/TimelineProcedureItem';

const CATALOG_EDIT_ROLES = ['admin', 'supervisor', 'manager', 'gerente', 'general_manager'];

const EMPTY_FORM: Partial<CatalogProcedure> = {
  start_time: '08:00:00',
  duration_minutes: undefined,
  activity: '',
  shift_type: 'Apertura',
  frequency: 'Diario',
  role: '',
  description: '',
  store_model: 'AMBOS',
  shift: 'AMBOS',
};

interface CatalogToast {
  id: number;
  kind: 'success' | 'error';
  message: string;
  subMessage?: string;
  undoItems?: ReorderBatchItemPayload[];
  undoSnapshot?: CatalogProcedure[];
}

export default function ProceduresTimeline({ readOnly = false }: { readOnly?: boolean }) {
  const { user } = useAuth();
  const { t } = useLanguage();

  const userRole = (user?.role || '').toLowerCase();
  const canEditCatalog = !readOnly && CATALOG_EDIT_ROLES.includes(userRole);
  const isAdminForDelete = !readOnly && userRole === 'admin';

  const [procedures, setProcedures] = useState<CatalogProcedure[]>([]);
  const proceduresRef = useRef<CatalogProcedure[]>([]);
  useEffect(() => {
    proceduresRef.current = procedures;
  }, [procedures]);

  const [loading, setLoading] = useState(true);
  const [filterShift, setFilterShift] = useState<string>('Todos');
  const [filterDays, setFilterDays] = useState<string[]>([]);
  const [filterModel, setFilterModel] = useState<string>('Todos');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  // Edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<Partial<CatalogProcedure>>({});
  const [saving, setSaving] = useState(false);

  // Create / Duplicate state
  const [isCreating, setIsCreating] = useState(false);
  const [createForm, setCreateForm] = useState<Partial<CatalogProcedure>>(EMPTY_FORM);
  const [duplicatingFromTitle, setDuplicatingFromTitle] = useState<string | null>(null);

  // Delete confirmation
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Print modal state
  const [isPrintModalOpen, setIsPrintModalOpen] = useState(false);

  // Position activities state
  const [positionActivities, setPositionActivities] = useState<any[]>([]);

  // Reorder / Drag / Move / Quick Days UX state
  const [openMoveId, setOpenMoveId] = useState<string | null>(null);
  const [openDaysId, setOpenDaysId] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [savingOrder, setSavingOrder] = useState(false);
  const [recentlyMovedId, setRecentlyMovedId] = useState<string | null>(null);
  const [dragPreview, setDragPreview] = useState<{
    shiftKey: CatalogShiftType;
    ids: string[];
  } | null>(null);

  const dragPreviewRef = useRef<{ shiftKey: CatalogShiftType; ids: string[] } | null>(null);
  const activeDragRef = useRef<{
    shiftKey: CatalogShiftType;
    draggedId: string;
    initialIds: string[];
  } | null>(null);
  const lastDragEndAtRef = useRef<number>(0);
  const suppressRealtimeUntilRef = useRef<number>(0);
  const editingIdRef = useRef<string | null>(null);
  useEffect(() => {
    editingIdRef.current = editingId;
  }, [editingId]);

  // Toast with optional Undo
  const [toast, setToast] = useState<CatalogToast | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((nextToast: Omit<CatalogToast, 'id'>, durationMs = 8500) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    const id = Date.now();
    setToast({ ...nextToast, id });
    toastTimerRef.current = setTimeout(() => {
      setToast((curr) => (curr?.id === id ? null : curr));
    }, durationMs);
  }, []);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(null);
  }, []);

  const flashMovedCard = useCallback((id: string) => {
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    setRecentlyMovedId(id);
    highlightTimerRef.current = setTimeout(() => {
      setRecentlyMovedId((curr) => (curr === id ? null : curr));
    }, 2000);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    };
  }, []);

  // Close move / quick-days popovers on Escape
  useEffect(() => {
    if (!openMoveId && !openDaysId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMoveId(null);
        setOpenDaysId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [openMoveId, openDaysId]);

  // ═══════════════════════════════════════
  // FETCH (soporta silent=true para cero parpadeos de loader)
  // ═══════════════════════════════════════
  const fetchPositionActivities = useCallback(async () => {
    try {
      const apiRes = await fetch('/api/roles/activities', {
        credentials: 'include',
        cache: 'no-store',
        headers: getTabletNoCacheHeaders(),
      });
      if (apiRes.ok) {
        const rows = await apiRes.json();
        if (Array.isArray(rows)) {
          setPositionActivities(filterApprovedPositionActivities(rows as any));
          return;
        }
      }
    } catch {
      // Fallback a lectura directa de Supabase
    }

    try {
      const { data, error } = await supabase
        .from('position_activities')
        .select('id, position_key, shift, activity_id, frequency, store_model, sort_order');
      if (error) throw error;
      setPositionActivities(filterApprovedPositionActivities((data || []) as any));
    } catch (e) {
      console.error('Error fetching position activities:', e);
    }
  }, []);

  const fetchProcedures = useCallback(async (opts?: { silent?: boolean }) => {
    const silent = Boolean(opts?.silent);
    try {
      if (!silent) setLoading(true);
      try {
        const apiRes = await fetch('/api/procedimientos', {
          credentials: 'include',
          cache: 'no-store',
          headers: getTabletNoCacheHeaders(),
        });
        if (apiRes.ok) {
          const payload = await apiRes.json();
          const extracted = extractCatalogProceduresPayload<CatalogProcedure>(payload);
          if (extracted !== null) {
            const filteredApi = extracted.filter((p) => p.role !== 'ROLES_MODULE');
            setProcedures(sortCatalogProcedures(filteredApi));
            return;
          }
        }
      } catch {
        // Fallback a lectura directa de Supabase
      }

      const { data, error } = await supabase
        .from('operating_procedures')
        .select(
          'id, start_time, duration_minutes, activity, shift_type, frequency, role, description, overrides, store_model, shift, created_by_id, created_by_name, updated_by_id, updated_by_name, created_at, updated_at'
        );
      if (error) throw error;

      const filteredData = ((data || []) as CatalogProcedure[])
        .filter((p) => p.role !== 'ROLES_MODULE')
        .map((p) => ({
          ...p,
          description: sanitizeUnsafeProcedureDescription(p.description),
        }));
      setProcedures(sortCatalogProcedures(filteredData));
    } catch (error) {
      console.error('Error fetching procedures:', error);
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchProcedures({ silent: false });
    fetchPositionActivities();
  }, [fetchProcedures, fetchPositionActivities]);

  // ═══════════════════════════════════════
  // REALTIME: Sincronización silenciosa entre dispositivos
  // ═══════════════════════════════════════
  useEffect(() => {
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let posDebounceTimer: ReturnType<typeof setTimeout> | null = null;

    const channel = supabase
      .channel('procedures-realtime')
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'operating_procedures',
        },
        () => {
          // Nunca interrumpir un arrastre o una edición en curso, ni hacer eco de nuestra propia mutación
          if (
            activeDragRef.current ||
            editingIdRef.current ||
            Date.now() < suppressRealtimeUntilRef.current
          ) {
            return;
          }
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            if (activeDragRef.current || editingIdRef.current) return;
            fetchProcedures({ silent: true });
          }, 900);
        }
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'position_activities',
        },
        () => {
          if (posDebounceTimer) clearTimeout(posDebounceTimer);
          posDebounceTimer = setTimeout(() => {
            fetchPositionActivities();
          }, 800);
        }
      )
      .subscribe();

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      if (posDebounceTimer) clearTimeout(posDebounceTimer);
      supabase.removeChannel(channel);
    };
  }, [fetchProcedures, fetchPositionActivities]);

  // ═══════════════════════════════════════
  // LABELS & FILTRADO
  // ═══════════════════════════════════════
  const shiftColors: Record<string, string> = {
    Apertura: 'from-amber-400 to-orange-500',
    Regular: 'from-blue-500 to-cyan-500',
    Cierre: 'from-indigo-600 to-purple-700',
  };

  const shiftIcons: Record<string, string> = {
    Apertura: '🌅',
    Regular: '☀️',
    Cierre: '🌙',
  };

  const shiftLabels: Record<string, string> = useMemo(
    () => ({
      Apertura: t('procedures.filters.opening'),
      Regular: t('procedures.filters.regular'),
      Cierre: t('procedures.filters.closing'),
    }),
    [t]
  );

  // Mapa rápido de puestos mapeados por actividad (usado por el Buscador Inteligente)
  const positionsByActivityId = useMemo(() => {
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
      const aid = String(pa.activity_id || '');
      if (!aid) continue;
      const label = keyMap[pa.position_key] || pa.position_key || '';
      if (!label) continue;
      const list = map.get(aid) || [];
      if (!list.includes(label)) list.push(label);
      map.set(aid, list);
    }
    return map;
  }, [positionActivities, t]);

  // Resultados inteligentes sobre el catálogo completo (incluye coincidencias fuera de filtros activos)
  const smartSearchResults = useMemo(() => {
    if (!searchQuery.trim()) return [];
    return searchCatalogProceduresSmart(procedures, searchQuery, positionsByActivityId);
  }, [procedures, searchQuery, positionsByActivityId]);

  const smartMatchIdSet = useMemo(
    () => new Set(smartSearchResults.map((r) => r.proc.id)),
    [smartSearchResults]
  );

  const filteredProcedures = useMemo(() => {
    const hasSearch = searchQuery.trim().length > 0;
    return procedures.filter((p) => {
      if (filterShift !== 'Todos' && p.shift_type !== filterShift) return false;

      if (filterModel !== 'Todos') {
        const model = p.store_model || 'AMBOS';
        if (model !== 'AMBOS' && model !== filterModel) return false;
      }

      if (filterDays.length > 0) {
        if (!filterDays.some((d) => isFreqMatch(p.frequency, d))) {
          return false;
        }
      }

      if (hasSearch && !smartMatchIdSet.has(p.id)) {
        return false;
      }

      return true;
    });
  }, [procedures, filterShift, filterModel, filterDays, searchQuery, smartMatchIdSet]);

  const visibleIdSet = useMemo(
    () => new Set(filteredProcedures.map((p) => p.id)),
    [filteredProcedures]
  );

  const handleToggleFilterDay = useCallback((dayDbName: string) => {
    setFilterDays((prev) => {
      const next = prev.includes(dayDbName)
        ? prev.filter((d) => d !== dayDbName)
        : [...prev, dayDbName];
      return next.length >= 7 ? [] : next;
    });
  }, []);

  const handleClearAllFilters = useCallback(() => {
    setFilterShift('Todos');
    setFilterDays([]);
    setFilterModel('Todos');
  }, []);

  const handleJumpToProcedure = useCallback(
    (proc: CatalogProcedure, hiddenByFilter: boolean) => {
      if (hiddenByFilter) {
        setFilterShift('Todos');
        setFilterDays([]);
        setFilterModel('Todos');
      }
      setExpandedId(proc.id);
      flashMovedCard(proc.id);
      // Esperar 2 frames por si los filtros cambiaron y la tarjeta acaba de montarse
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const el = document.querySelector(`[data-procedure-id="${proc.id}"]`);
          if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
      });
    },
    [flashMovedCard]
  );

  const groupedProcedures = useMemo(() => {
    const acc: Record<string, CatalogProcedure[]> = {};
    for (const proc of filteredProcedures) {
      if (!acc[proc.shift_type]) acc[proc.shift_type] = [];
      acc[proc.shift_type].push(proc);
    }
    return acc;
  }, [filteredProcedures]);

  // Mapa de posición real (1-based) dentro de la categoría completa para que el badge #N
  // coincida 1:1 con el popover "Mover actividad" y el toast incluso con filtros o búsqueda activos
  const sectionPositionById = useMemo(() => {
    const map = new Map<string, number>();
    for (const sk of CATALOG_SHIFT_ORDER) {
      const fullInCat = procedures.filter((p) => p.shift_type === sk);
      fullInCat.forEach((p, i) => map.set(p.id, i + 1));
    }
    return map;
  }, [procedures]);

  // Ref con listas visibles actuales para drag/nudge sin closures obsoletos
  const groupedProceduresRef = useRef(groupedProcedures);
  useEffect(() => {
    groupedProceduresRef.current = groupedProcedures;
  }, [groupedProcedures]);

  // ═══════════════════════════════════════
  // PERSISTENCIA ATÓMICA DE REORDENAMIENTO + UNDO
  // ═══════════════════════════════════════
  const commitMovePlan = useCallback(
    async (plan: CatalogMovePlan<CatalogProcedure>) => {
      if (!plan.changed || plan.batchItems.length === 0) return;

      const prevSnapshot = proceduresRef.current;

      // 1. Actualizar estado local inmediatamente (sin snap-back)
      setProcedures(plan.nextProcedures);
      proceduresRef.current = plan.nextProcedures;
      suppressRealtimeUntilRef.current = Date.now() + 3500;
      setSavingOrder(true);
      flashMovedCard(plan.movedId);

      // Si cambió de categoría o quedó fuera de pantalla, enfocar suavemente la tarjeta movida
      if (plan.categoryChanged && filterShift !== 'Todos' && filterShift !== plan.toShiftType) {
        setFilterShift('Todos');
      }
      requestAnimationFrame(() => {
        const el = document.querySelector(`[data-procedure-id="${plan.movedId}"]`);
        if (el) {
          const rect = el.getBoundingClientRect();
          if (rect.top < 110 || rect.bottom > window.innerHeight - 90) {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
        }
      });

      try {
        const res = await fetch('/api/procedimientos', {
          method: 'PATCH',
          credentials: 'include',
          cache: 'no-store',
          headers: {
            'Content-Type': 'application/json',
            ...getTabletNoCacheHeaders(),
          },
          body: JSON.stringify({
            action: 'reorder_batch',
            items: plan.batchItems,
          }),
        });

        if (!res.ok) {
          const errJson = await res.json().catch(() => ({}));
          throw new Error(errJson.error || `HTTP ${res.status}`);
        }

        const targetCatLabel = shiftLabels[plan.toShiftType] || plan.toShiftType;
        const msg = t('procedures.toast.moved')
          .replace('{title}', plan.movedTitle)
          .replace('{pos}', String(plan.targetPosition1Based))
          .replace('{category}', targetCatLabel);

        const subMessage = plan.timeAdjusted
          ? t('procedures.toast.time_adjusted')
              .replace('{from}', formatTimeString12h(plan.previousStartTime, t('procedures.form.all_day')))
              .replace('{to}', formatTimeString12h(plan.newStartTime, t('procedures.form.all_day')))
          : undefined;

        showToast({
          kind: 'success',
          message: msg,
          subMessage,
          undoItems: plan.undoItems,
          undoSnapshot: prevSnapshot,
        });
      } catch (e: any) {
        console.error('Failed to persist catalog move:', e);
        // Rollback inmediato sin perder scroll
        setProcedures(prevSnapshot);
        proceduresRef.current = prevSnapshot;
        showToast(
          {
            kind: 'error',
            message: `${t('procedures.errors.save_error')}${e?.message || 'Error'}`,
          },
          6000
        );
      } finally {
        setSavingOrder(false);
      }
    },
    [filterShift, flashMovedCard, shiftLabels, showToast, t]
  );

  const handleUndoMove = useCallback(async () => {
    if (!toast?.undoItems || !toast.undoSnapshot || savingOrder) return;
    const undoItems = toast.undoItems;
    const undoSnapshot = toast.undoSnapshot;
    const currentSnapshot = proceduresRef.current;

    dismissToast();
    setProcedures(undoSnapshot);
    proceduresRef.current = undoSnapshot;
    suppressRealtimeUntilRef.current = Date.now() + 3500;
    setSavingOrder(true);

    try {
      const res = await fetch('/api/procedimientos', {
        method: 'PATCH',
        credentials: 'include',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          ...getTabletNoCacheHeaders(),
        },
        body: JSON.stringify({
          action: 'reorder_batch',
          items: undoItems,
        }),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || `HTTP ${res.status}`);
      }
      showToast({ kind: 'success', message: t('procedures.toast.undone') }, 4500);
    } catch (e: any) {
      console.error('Undo failed:', e);
      setProcedures(currentSnapshot);
      proceduresRef.current = currentSnapshot;
      showToast(
        {
          kind: 'error',
          message: `${t('procedures.errors.save_error')}${e?.message || 'Error'}`,
        },
        6000
      );
    } finally {
      setSavingOrder(false);
    }
  }, [dismissToast, savingOrder, showToast, t, toast]);

  // ═══════════════════════════════════════
  // DRAG PREVIEW (60fps, cero red) + DROP COMMIT (1 petición)
  // ═══════════════════════════════════════
  const handleDragStartItem = useCallback((shiftKey: CatalogShiftType, id: string) => {
    const visibleList = groupedProceduresRef.current[shiftKey] || [];
    const initialIds = visibleList.map((p) => p.id);
    activeDragRef.current = { shiftKey, draggedId: id, initialIds };
    dragPreviewRef.current = { shiftKey, ids: initialIds };
    setDraggingId(id);
    setDragPreview({ shiftKey, ids: initialIds });
    setOpenMoveId(null);
    setOpenDaysId(null);
  }, []);

  const handleDragPreview = useCallback(
    (shiftKey: CatalogShiftType, newOrder: CatalogProcedure[]) => {
      if (!canEditCatalog || !activeDragRef.current) return;
      const ids = newOrder.map((p) => p.id);
      dragPreviewRef.current = { shiftKey, ids };
      setDragPreview({ shiftKey, ids });
    },
    [canEditCatalog]
  );

  const handleDragEndItem = useCallback(
    (shiftKey: CatalogShiftType, draggedId: string) => {
      lastDragEndAtRef.current = Date.now();
      const active = activeDragRef.current;
      const preview = dragPreviewRef.current;

      activeDragRef.current = null;
      dragPreviewRef.current = null;
      setDraggingId(null);
      setDragPreview(null);

      if (!canEditCatalog || !active || !preview || preview.shiftKey !== shiftKey) {
        return;
      }

      const orderChanged =
        active.initialIds.length === preview.ids.length &&
        active.initialIds.some((id, idx) => preview.ids[idx] !== id);

      if (!orderChanged) return;

      const plan = computeDragReorderPlan(
        proceduresRef.current,
        shiftKey,
        preview.ids,
        draggedId,
        active.initialIds
      );
      void commitMovePlan(plan);
    },
    [canEditCatalog, commitMovePlan]
  );

  // Nudge ▲ / ▼ de 1 posición visible
  const handleNudge = useCallback(
    (shiftKey: CatalogShiftType, procId: string, direction: -1 | 1) => {
      if (!canEditCatalog || savingOrder) return;
      const visibleList = groupedProceduresRef.current[shiftKey] || [];
      const currentIdx = visibleList.findIndex((p) => p.id === procId);
      const targetIdx = currentIdx + direction;
      if (currentIdx < 0 || targetIdx < 0 || targetIdx >= visibleList.length) return;

      const prevVisibleIds = visibleList.map((p) => p.id);
      const newVisibleIds = [...prevVisibleIds];
      const [moved] = newVisibleIds.splice(currentIdx, 1);
      newVisibleIds.splice(targetIdx, 0, moved);

      const plan = computeDragReorderPlan(
        proceduresRef.current,
        shiftKey,
        newVisibleIds,
        procId,
        prevVisibleIds
      );
      void commitMovePlan(plan);
    },
    [canEditCatalog, commitMovePlan, savingOrder]
  );

  const handleToggleExpand = useCallback((id: string) => {
    // Evitar expandir accidentalmente justo al soltar un drag
    if (Date.now() - lastDragEndAtRef.current < 260) return;
    setExpandedId((curr) => (curr === id ? null : id));
  }, []);

  // ═══════════════════════════════════════
  // EDIT
  // ═══════════════════════════════════════
  const handleEditClick = useCallback((proc: CatalogProcedure, e: React.MouseEvent) => {
    e.stopPropagation();
    setOpenMoveId(null);
    setOpenDaysId(null);
    setDeletingId(null);
    setEditingId(proc.id);
    setEditForm(proc);
    setExpandedId(proc.id);
  }, []);

  const handleToggleMovePopover = useCallback((id: string | null) => {
    setOpenDaysId(null);
    setOpenMoveId(id);
  }, []);

  const handleToggleDaysPopover = useCallback((id: string | null) => {
    setOpenMoveId(null);
    setOpenDaysId(id);
  }, []);

  const handleQuickSaveFrequency = useCallback(
    async (procId: string, nextFrequency: string) => {
      try {
        setSaving(true);
        suppressRealtimeUntilRef.current = Date.now() + 3000;
        const res = await fetch('/api/procedimientos', {
          method: 'PATCH',
          credentials: 'include',
          cache: 'no-store',
          headers: {
            'Content-Type': 'application/json',
            ...getTabletNoCacheHeaders(),
          },
          body: JSON.stringify({
            id: procId,
            frequency: nextFrequency,
            user_id: user?.id,
            user_name: user?.name,
          }),
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || 'Error');

        const savedRow = (json.data || {
          frequency: nextFrequency,
          updated_by_name: user?.name,
          updated_at: new Date().toISOString(),
        }) as Partial<CatalogProcedure>;

        setProcedures((prev) =>
          sortCatalogProcedures(
            prev.map((p) => (p.id === procId ? { ...p, ...savedRow } : p))
          )
        );
        setOpenDaysId(null);
        flashMovedCard(procId);
        showToast(
          {
            kind: 'success',
            message: t('procedures.days_picker.saved_toast').replace(
              '{days}',
              formatFrequencyFull(nextFrequency, t)
            ),
          },
          4500
        );
      } catch (err: any) {
        console.error('Error updating days:', err);
        showToast(
          { kind: 'error', message: `${t('procedures.errors.save_error')}${err.message}` },
          6000
        );
      } finally {
        setSaving(false);
      }
    },
    [flashMovedCard, showToast, t, user?.id, user?.name]
  );

  const handleCancelEdit = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingId(null);
    setEditForm({});
  }, []);

  const handleEditFieldChange = useCallback((field: keyof CatalogProcedure, value: any) => {
    setEditForm((prev) => ({ ...prev, [field]: value }));
  }, []);

  const handleSaveEdit = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation();
      if (!editingId) return;
      if (!editForm.activity?.trim()) {
        showToast({ kind: 'error', message: t('procedures.errors.activity_required') }, 5000);
        return;
      }

      try {
        setSaving(true);
        suppressRealtimeUntilRef.current = Date.now() + 3000;
        const res = await fetch('/api/procedimientos', {
          method: 'PATCH',
          credentials: 'include',
          cache: 'no-store',
          headers: {
            'Content-Type': 'application/json',
            ...getTabletNoCacheHeaders(),
          },
          body: JSON.stringify({
            ...editForm,
            id: editingId,
            user_id: user?.id,
            user_name: user?.name,
          }),
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || 'Error');

        const savedRow = (json.data || {
          ...editForm,
          updated_by_name: user?.name,
          updated_at: new Date().toISOString(),
        }) as CatalogProcedure;

        setProcedures((prev) =>
          sortCatalogProcedures(
            prev.map((p) => (p.id === editingId ? { ...p, ...savedRow } : p))
          )
        );
        setEditingId(null);
        setEditForm({});
        showToast({ kind: 'success', message: t('procedures.toast.saved') }, 4000);
      } catch (err: any) {
        console.error('Error:', err);
        showToast(
          { kind: 'error', message: `${t('procedures.errors.save_error')}${err.message}` },
          6000
        );
      } finally {
        setSaving(false);
      }
    },
    [editForm, editingId, showToast, t, user?.id, user?.name]
  );

  // ═══════════════════════════════════════
  // CREATE
  // ═══════════════════════════════════════
  const openCreateForm = useCallback(
    (presetCategory?: CatalogShiftType) => {
      const cat: CatalogShiftType =
        presetCategory ||
        (filterShift !== 'Todos' &&
        CATALOG_SHIFT_ORDER.includes(filterShift as CatalogShiftType)
          ? (filterShift as CatalogShiftType)
          : 'Apertura');
      setCreateForm({
        ...EMPTY_FORM,
        shift_type: cat,
        start_time: DEFAULT_SHIFT_START_TIME[cat],
        store_model: filterModel !== 'Todos' ? filterModel : 'AMBOS',
      });
      setDuplicatingFromTitle(null);
      setIsCreating(true);
      setOpenMoveId(null);
      setOpenDaysId(null);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    },
    [filterModel, filterShift]
  );

  const handleDuplicateClick = useCallback(
    (proc: CatalogProcedure, e: React.MouseEvent) => {
      e.stopPropagation();
      const copySuffix = t('procedures.form.copy_suffix');
      const baseTitle = (proc.activity || '').trim();
      setCreateForm({
        activity: baseTitle ? `${baseTitle} (${copySuffix})` : '',
        start_time: proc.start_time ?? null,
        duration_minutes:
          Number(proc.duration_minutes) > 0 ? Number(proc.duration_minutes) : undefined,
        shift_type: CATALOG_SHIFT_ORDER.includes(proc.shift_type as CatalogShiftType)
          ? proc.shift_type
          : 'Regular',
        frequency: proc.frequency || 'Diario',
        shift: proc.shift || 'AMBOS',
        store_model: proc.store_model || 'AMBOS',
        role: proc.role || '',
        description: sanitizeUnsafeProcedureDescription(proc.description || ''),
      });
      setDuplicatingFromTitle(baseTitle || null);
      setEditingId(null);
      setEditForm({});
      setDeletingId(null);
      setOpenMoveId(null);
      setOpenDaysId(null);
      setIsCreating(true);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    },
    [t]
  );

  const handleCreateChange = (field: keyof CatalogProcedure, value: any) => {
    setCreateForm((prev) => ({ ...prev, [field]: value }));
  };

  const handleCreate = async () => {
    if (!createForm.activity?.trim()) {
      showToast({ kind: 'error', message: t('procedures.errors.activity_required') }, 5000);
      return;
    }

    try {
      setSaving(true);
      suppressRealtimeUntilRef.current = Date.now() + 3000;
      const res = await fetch('/api/procedimientos', {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          ...getTabletNoCacheHeaders(),
        },
        body: JSON.stringify({
          ...createForm,
          user_id: user?.id,
          user_name: user?.name,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Error');

      const created = json.data as CatalogProcedure;
      setProcedures((prev) => sortCatalogProcedures([...prev, created]));
      setIsCreating(false);
      setCreateForm(EMPTY_FORM);
      setDuplicatingFromTitle(null);
      flashMovedCard(created.id);
      showToast({ kind: 'success', message: t('procedures.toast.created') }, 4500);
      requestAnimationFrame(() => {
        const el = document.querySelector(`[data-procedure-id="${created.id}"]`);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    } catch (err: any) {
      console.error('Error:', err);
      showToast(
        { kind: 'error', message: `${t('procedures.errors.create_error')}${err.message}` },
        6000
      );
    } finally {
      setSaving(false);
    }
  };

  // ═══════════════════════════════════════
  // DELETE (SOLO ADMIN)
  // ═══════════════════════════════════════
  const handleToggleDelete = useCallback((id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setOpenMoveId(null);
    setDeletingId((curr) => (curr === id ? null : id));
  }, []);

  const handleCancelDelete = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    setDeletingId(null);
  }, []);

  const handleDelete = useCallback(
    async (id: string, e: React.MouseEvent) => {
      e.stopPropagation();
      if (!isAdminForDelete) {
        showToast({ kind: 'error', message: t('procedures.delete_admin_only') }, 5000);
        setDeletingId(null);
        return;
      }

      try {
        setSaving(true);
        suppressRealtimeUntilRef.current = Date.now() + 3000;
        const res = await fetch('/api/procedimientos', {
          method: 'DELETE',
          credentials: 'include',
          cache: 'no-store',
          headers: {
            'Content-Type': 'application/json',
            ...getTabletNoCacheHeaders(),
          },
          body: JSON.stringify({ id, role: user?.role }),
        });
        const json = await res.json();
        if (!res.ok) {
          if (json.error === 'ADMIN_ONLY') {
            showToast({ kind: 'error', message: t('procedures.delete_admin_only') }, 5000);
            setDeletingId(null);
            return;
          }
          throw new Error(json.error || 'Error');
        }

        setProcedures((prev) => prev.filter((p) => p.id !== id));
        setDeletingId(null);
        setExpandedId((curr) => (curr === id ? null : curr));
        showToast({ kind: 'success', message: t('procedures.toast.deleted') }, 4000);
      } catch (err: any) {
        console.error('Error:', err);
        showToast(
          { kind: 'error', message: `${t('procedures.errors.delete_error')}${err.message}` },
          6000
        );
      } finally {
        setSaving(false);
      }
    },
    [isAdminForDelete, showToast, t, user?.role]
  );

  // ═══════════════════════════════════════
  // RENDER
  // ═══════════════════════════════════════
  if (loading) {
    return <SurpriseLoader size="md" message={t('procedures.loading')} />;
  }

  return (
    <div className="w-full max-w-6xl mx-auto px-3 sm:px-6 pt-4 sm:pt-6 pb-28">
      {/* ══════ Buscador Inteligente Superior (siempre a la mano) ══════ */}
      <CatalogSmartSearch
        query={searchQuery}
        onQueryChange={setSearchQuery}
        smartResults={smartSearchResults}
        visibleIdSet={visibleIdSet}
        sectionPositionById={sectionPositionById}
        shiftLabels={shiftLabels}
        totalProcedures={procedures.length}
        canEditCatalog={canEditCatalog}
        t={t}
        onJumpToProcedure={handleJumpToProcedure}
        onDuplicateProcedure={handleDuplicateClick}
        onEditProcedure={handleEditClick}
        onClearFilters={handleClearAllFilters}
      />

      {/* ══════ Clean Native SM TEG Header & Filters ══════ */}
      <div className="mb-6 p-4 sm:p-6 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xs">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 pb-4 mb-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-start gap-3 min-w-0">
            <div className="bg-red-50 dark:bg-red-950/40 text-[#DA291C] border border-red-200 dark:border-red-900/50 rounded-xl p-2.5 flex-shrink-0">
              <ClipboardList className="w-5 h-5 sm:w-6 sm:h-6" />
            </div>
            <div className="min-w-0">
              <h1 className="text-xl md:text-2xl font-bold text-slate-900 dark:text-white leading-tight">
                {t('procedures.title')}
              </h1>
              <p className="text-slate-500 dark:text-slate-400 mt-1 text-xs sm:text-sm max-w-2xl leading-relaxed">
                {t('procedures.subtitle')}
              </p>
            </div>
          </div>

          {/* Primary & Secondary Actions */}
          <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap flex-shrink-0">
            <a
              href="/reunion"
              target="_blank"
              title={t('procedures.info_tooltip')}
              className="inline-flex items-center justify-center w-9 h-9 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
            >
              <Info className="w-4 h-4" />
            </a>

            <button
              type="button"
              onClick={() => setIsPrintModalOpen(true)}
              title={t('procedures.print_tooltip') || 'Imprimir PDF (Filtros Activos)'}
              className="inline-flex items-center gap-1.5 px-3 h-9 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs sm:text-sm font-semibold transition-colors"
            >
              <Printer className="w-4 h-4" />
              <span className="hidden md:inline">{t('procedures.print_modal.print')}</span>
            </button>

            {canEditCatalog && (
              <button
                type="button"
                onClick={() => openCreateForm()}
                className="inline-flex items-center gap-1.5 px-3.5 sm:px-4 h-9 rounded-xl bg-[#DA291C] hover:bg-[#b82116] text-white text-xs sm:text-sm font-bold shadow-xs transition-all active:scale-[0.98] whitespace-nowrap"
              >
                <Plus className="w-4 h-4" />
                {t('procedures.form.new_activity')}
              </button>
            )}
          </div>
        </div>

        {/* Filter Bars */}
        <div className="flex flex-col gap-3">
          {/* Fila 1: Filtro de Categoría */}
          <div className="flex items-center gap-1.5 bg-slate-50 dark:bg-slate-950/60 rounded-xl p-1 border border-slate-200 dark:border-slate-800 overflow-x-auto scrollbar-hide">
            <Filter className="w-4 h-4 text-slate-400 ml-2 flex-shrink-0" />
            {[
              { value: 'Todos', label: t('procedures.filters.all') },
              { value: 'Apertura', label: t('procedures.filters.opening') },
              { value: 'Regular', label: t('procedures.filters.regular') },
              { value: 'Cierre', label: t('procedures.filters.closing') },
            ].map((shift) => (
              <button
                key={shift.value}
                type="button"
                onClick={() => setFilterShift(shift.value)}
                className={`px-3 py-1.5 rounded-lg text-xs sm:text-sm font-semibold transition-all whitespace-nowrap ${
                  filterShift === shift.value
                    ? 'bg-[#DA291C] text-white shadow-2xs'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-800'
                }`}
              >
                {shift.label}
              </button>
            ))}
          </div>

          {/* Fila 2: Filtro de Día (selección múltiple) */}
          <div className="flex items-center gap-1 bg-slate-50 dark:bg-slate-950/60 rounded-xl p-1 border border-slate-200 dark:border-slate-800 overflow-x-auto scrollbar-hide">
            <Calendar className="w-4 h-4 text-slate-400 ml-2 flex-shrink-0" />
            <button
              type="button"
              onClick={() => setFilterDays([])}
              title={t('procedures.days.all')}
              className={`px-2.5 sm:px-3 py-1.5 rounded-lg text-xs sm:text-sm font-semibold transition-all whitespace-nowrap ${
                filterDays.length === 0
                  ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 shadow-2xs'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-800'
              }`}
            >
              {t('procedures.days.all')}
            </button>
            {WEEKDAYS_MON_FIRST.map((day) => {
              const active = filterDays.includes(day.dbName);
              return (
                <button
                  key={day.dbName}
                  type="button"
                  onClick={() => handleToggleFilterDay(day.dbName)}
                  title={`${t(day.fullKey)} — ${t('procedures.days.multi_hint')}`}
                  className={`px-2.5 sm:px-3 py-1.5 rounded-lg text-xs sm:text-sm font-semibold transition-all whitespace-nowrap ${
                    active
                      ? 'bg-purple-600 text-white shadow-2xs'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-800'
                  }`}
                >
                  <span className="hidden sm:inline">{t(day.fullKey)}</span>
                  <span className="sm:hidden">{t(day.shortKey)}</span>
                </button>
              );
            })}
            {filterDays.length > 0 && (
              <span className="ml-auto hidden md:inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-bold bg-purple-100 dark:bg-purple-950/60 text-purple-800 dark:text-purple-200 whitespace-nowrap mr-1">
                {filterDays.length}
              </span>
            )}
          </div>

          {/* Fila 3: Modelo de Tienda + Contador / Tip de Reordenamiento */}
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-2.5">
            <div className="flex items-center gap-1.5 bg-slate-50 dark:bg-slate-950/60 rounded-xl p-1 border border-slate-200 dark:border-slate-800 overflow-x-auto scrollbar-hide">
              <Building2 className="w-4 h-4 text-slate-400 ml-2 flex-shrink-0" />
              {[
                { value: 'Todos', label: t('procedures.store_model.all'), icon: null },
                {
                  value: 'REGULAR',
                  label: t('procedures.store_model.regular'),
                  icon: <Building2 className="w-3.5 h-3.5" />,
                },
                {
                  value: 'DRIVE_THRU',
                  label: t('procedures.store_model.drive_thru'),
                  icon: <Car className="w-3.5 h-3.5" />,
                },
              ].map((model) => (
                <button
                  key={model.value}
                  type="button"
                  onClick={() => setFilterModel(model.value)}
                  className={`px-3 py-1.5 rounded-lg text-xs sm:text-sm font-semibold transition-all flex items-center gap-1.5 whitespace-nowrap ${
                    filterModel === model.value
                      ? 'bg-emerald-600 text-white shadow-2xs'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-800'
                  }`}
                >
                  {model.icon}
                  {model.label}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 flex-wrap">
              <span className="font-semibold text-slate-700 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 px-2.5 py-1 rounded-lg">
                {t('procedures.showing_count')
                  .replace('{shown}', String(filteredProcedures.length))
                  .replace('{total}', String(procedures.length))}
              </span>
              {savingOrder && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800 font-semibold">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  {t('procedures.saving_order')}
                </span>
              )}
            </div>
          </div>

          {canEditCatalog && (
            <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200/80 dark:border-amber-900/40 text-xs text-amber-900 dark:text-amber-200">
              <GripVertical className="w-4 h-4 text-[#DA291C] flex-shrink-0" />
              <span>{t('procedures.reorder_hint')}</span>
            </div>
          )}
        </div>
      </div>

      {/* ══════ CREATE FORM ══════ */}
      <AnimatePresence>
        {isCreating && canEditCatalog && (
          <motion.div
            initial={{ opacity: 0, y: -16 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -16 }}
            className="mb-6 p-4 sm:p-6 rounded-2xl bg-white dark:bg-slate-900 border-2 border-[#DA291C]/40 border-l-4 border-l-[#DA291C] shadow-md"
          >
            <div className="flex items-center justify-between gap-2 mb-4">
              <div className="min-w-0">
                <h3 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <span
                    className={`w-7 h-7 rounded-lg flex items-center justify-center flex-shrink-0 ${
                      duplicatingFromTitle
                        ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400'
                        : 'bg-red-50 dark:bg-red-950/40 text-[#DA291C]'
                    }`}
                  >
                    {duplicatingFromTitle ? (
                      <Copy className="w-4 h-4" />
                    ) : (
                      <Plus className="w-4 h-4" />
                    )}
                  </span>
                  {duplicatingFromTitle
                    ? t('procedures.form.duplicate_title')
                    : t('procedures.form.new_activity')}
                </h3>
                {duplicatingFromTitle && (
                  <p className="text-xs text-emerald-700 dark:text-emerald-300 font-medium mt-1 pl-9">
                    {t('procedures.form.duplicating_from').replace('{title}', duplicatingFromTitle)}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => {
                  setIsCreating(false);
                  setCreateForm(EMPTY_FORM);
                  setDuplicatingFromTitle(null);
                }}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 mb-4">
              {/* Actividad */}
              <div className="sm:col-span-2 lg:col-span-3">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1">
                  {t('procedures.form.activity_label')}
                </label>
                <input
                  type="text"
                  placeholder={t('procedures.form.activity_placeholder')}
                  className="w-full border border-slate-300 dark:border-slate-700 rounded-xl p-2.5 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-[#DA291C]/25 focus:border-[#DA291C] outline-none"
                  value={createForm.activity || ''}
                  onChange={(e) => handleCreateChange('activity', e.target.value)}
                  autoFocus
                />
              </div>

              {/* Hora de inicio (Horario fijo vs Todo el día) */}
              <div>
                <div className="flex items-center justify-between gap-2 mb-1">
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                    {t('procedures.form.start_time')}
                  </label>
                  <div className="flex bg-slate-100 dark:bg-slate-800 rounded-lg p-0.5 border border-slate-300 dark:border-slate-700">
                    <button
                      type="button"
                      onClick={() => {
                        if (!createForm.start_time) {
                          const cat = (createForm.shift_type || 'Regular') as CatalogShiftType;
                          handleCreateChange(
                            'start_time',
                            DEFAULT_SHIFT_START_TIME[cat] || '08:00:00'
                          );
                        }
                      }}
                      className={`px-2 py-0.5 rounded-md text-[11px] font-bold transition-all ${
                        createForm.start_time
                          ? 'bg-[#DA291C] text-white shadow-2xs'
                          : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700'
                      }`}
                    >
                      {t('procedures.form.fixed_time')}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleCreateChange('start_time', null)}
                      className={`px-2 py-0.5 rounded-md text-[11px] font-bold transition-all ${
                        !createForm.start_time
                          ? 'bg-[#DA291C] text-white shadow-2xs'
                          : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700'
                      }`}
                    >
                      {t('procedures.form.all_day')}
                    </button>
                  </div>
                </div>

                {createForm.start_time ? (
                  <div className="flex gap-1.5 items-center">
                    <select
                      className="w-16 border border-slate-300 dark:border-slate-700 rounded-xl p-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-[#DA291C]/25 focus:border-[#DA291C] outline-none"
                      value={parseTimeTo12Hour(createForm.start_time).hour12}
                      onChange={(e) => {
                        const { minute, ampm } = parseTimeTo12Hour(createForm.start_time);
                        handleCreateChange(
                          'start_time',
                          format12HourTo24Hour(Number(e.target.value), minute, ampm)
                        );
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
                      className="w-16 border border-slate-300 dark:border-slate-700 rounded-xl p-2 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-[#DA291C]/25 focus:border-[#DA291C] outline-none"
                      value={parseTimeTo12Hour(createForm.start_time).minute}
                      onChange={(e) => {
                        const { hour12, ampm } = parseTimeTo12Hour(createForm.start_time);
                        handleCreateChange(
                          'start_time',
                          format12HourTo24Hour(hour12, Number(e.target.value), ampm)
                        );
                      }}
                    >
                      {Array.from({ length: 60 }, (_, i) => i).map((m) => (
                        <option key={m} value={m}>
                          {String(m).padStart(2, '0')}
                        </option>
                      ))}
                    </select>
                    <div className="flex bg-slate-100 dark:bg-slate-800 rounded-xl p-1 border border-slate-300 dark:border-slate-700">
                      {(['AM', 'PM'] as const).map((ap) => {
                        const active = parseTimeTo12Hour(createForm.start_time).ampm === ap;
                        return (
                          <button
                            key={ap}
                            type="button"
                            onClick={() => {
                              const { hour12, minute } = parseTimeTo12Hour(createForm.start_time);
                              handleCreateChange(
                                'start_time',
                                format12HourTo24Hour(hour12, minute, ap)
                              );
                            }}
                            className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all ${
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
                  </div>
                ) : (
                  <div className="w-full rounded-xl px-3 py-2.5 text-xs font-semibold bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                    🔄 {t('procedures.form.all_day_hint')}
                  </div>
                )}
              </div>

              {/* Duración */}
              <div>
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1">
                  {t('procedures.form.duration')}
                </label>
                <input
                  type="number"
                  placeholder={t('procedures.form.duration_placeholder')}
                  className="w-full border border-slate-300 dark:border-slate-700 rounded-xl p-2.5 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-[#DA291C]/25 focus:border-[#DA291C] outline-none"
                  value={createForm.duration_minutes || ''}
                  onChange={(e) => handleCreateChange('duration_minutes', e.target.value)}
                />
              </div>

              {/* Categoría */}
              <div>
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1">
                  {t('procedures.form.category')}
                </label>
                <select
                  className="w-full border border-slate-300 dark:border-slate-700 rounded-xl p-2.5 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-[#DA291C]/25 focus:border-[#DA291C] outline-none"
                  value={createForm.shift_type || 'Apertura'}
                  onChange={(e) => handleCreateChange('shift_type', e.target.value)}
                >
                  <option value="Apertura">{t('procedures.category_options.opening')}</option>
                  <option value="Regular">{t('procedures.category_options.regular')}</option>
                  <option value="Cierre">{t('procedures.category_options.closing')}</option>
                </select>
              </div>

              {/* Frecuencia / Días de la semana (selección múltiple) */}
              <div className="sm:col-span-2 lg:col-span-2">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1.5">
                  {t('procedures.form.frequency')}
                </label>
                <MultiDayPicker
                  value={createForm.frequency || 'Diario'}
                  onChange={(nextFreq) => handleCreateChange('frequency', nextFreq)}
                  t={t}
                  disabled={saving}
                />
              </div>

              {/* Turno AM / PM / Ambos */}
              <div>
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1">
                  {t('procedures.shift.label')}
                </label>
                <select
                  className="w-full border border-slate-300 dark:border-slate-700 rounded-xl p-2.5 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-[#DA291C]/25 focus:border-[#DA291C] outline-none"
                  value={createForm.shift || 'AMBOS'}
                  onChange={(e) => handleCreateChange('shift', e.target.value)}
                >
                  <option value="AMBOS">{t('procedures.shift.both')}</option>
                  <option value="AM">{t('procedures.shift.am')}</option>
                  <option value="PM">{t('procedures.shift.pm')}</option>
                </select>
              </div>

              {/* Modelo de Tienda */}
              <div>
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1">
                  {t('procedures.store_model.label')}
                </label>
                <select
                  className="w-full border border-slate-300 dark:border-slate-700 rounded-xl p-2.5 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-[#DA291C]/25 focus:border-[#DA291C] outline-none"
                  value={createForm.store_model || 'AMBOS'}
                  onChange={(e) => handleCreateChange('store_model', e.target.value)}
                >
                  <option value="AMBOS">{t('procedures.store_model.all')}</option>
                  <option value="REGULAR">{t('procedures.store_model.regular')}</option>
                  <option value="DRIVE_THRU">{t('procedures.store_model.drive_thru')}</option>
                </select>
              </div>

              {/* Responsable */}
              <div className="sm:col-span-2 lg:col-span-3">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1">
                  {t('procedures.form.responsible')}
                </label>
                <input
                  type="text"
                  placeholder={t('procedures.form.responsible_placeholder')}
                  className="w-full border border-slate-300 dark:border-slate-700 rounded-xl p-2.5 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:ring-2 focus:ring-[#DA291C]/25 focus:border-[#DA291C] outline-none"
                  value={createForm.role || ''}
                  onChange={(e) => handleCreateChange('role', e.target.value)}
                />
              </div>

              {/* Descripción */}
              <div className="sm:col-span-2 lg:col-span-3">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1">
                  {t('procedures.form.description')}
                </label>
                <textarea
                  placeholder={t('procedures.form.description_placeholder')}
                  className="w-full border border-slate-300 dark:border-slate-700 rounded-xl p-2.5 text-sm bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 min-h-[72px] focus:ring-2 focus:ring-[#DA291C]/25 focus:border-[#DA291C] outline-none"
                  value={createForm.description || ''}
                  onChange={(e) => handleCreateChange('description', e.target.value)}
                />
              </div>
            </div>

            <div className="flex justify-end gap-2.5">
              <button
                type="button"
                onClick={() => {
                  setIsCreating(false);
                  setCreateForm(EMPTY_FORM);
                  setDuplicatingFromTitle(null);
                }}
                disabled={saving}
                className="px-4 py-2 text-sm font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
              >
                {t('procedures.form.cancel')}
              </button>
              <button
                type="button"
                onClick={handleCreate}
                disabled={saving || !createForm.activity?.trim()}
                className="inline-flex items-center gap-1.5 px-5 py-2 text-sm font-bold text-white bg-[#DA291C] hover:bg-[#b82116] rounded-xl shadow-xs transition-all disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {saving && <Loader2 className="w-4 h-4 animate-spin" />}
                {saving ? t('procedures.form.saving') : t('procedures.form.create')}
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ══════ Timeline Section ══════ */}
      <div className="space-y-10">
        {Object.keys(groupedProcedures).length === 0 ? (
          <div className="text-center py-16 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
            {t('procedures.empty')}
          </div>
        ) : (
          (() => {
            return CATALOG_SHIFT_ORDER.map((shiftKey) => {
              const rawShiftProcedures = groupedProcedures[shiftKey];
              if (!rawShiftProcedures || rawShiftProcedures.length === 0) return null;

              // Durante arrastre activo en esta categoría, proyectar el orden visual en vivo (60fps, cero snap-back)
              let displayedShiftProcedures = rawShiftProcedures;
              if (dragPreview && dragPreview.shiftKey === shiftKey) {
                const byId = new Map(rawShiftProcedures.map((p) => [p.id, p]));
                const ordered = dragPreview.ids
                  .map((id) => byId.get(id))
                  .filter((p): p is CatalogProcedure => Boolean(p));
                const seen = new Set(ordered.map((p) => p.id));
                for (const p of rawShiftProcedures) {
                  if (!seen.has(p.id)) ordered.push(p);
                }
                displayedShiftProcedures = ordered;
              }

              return (
                <section key={shiftKey} className="relative">
                  {/* Sticky Shift Header */}
                  <div className="sticky top-0 z-20 pt-2.5 pb-3 bg-slate-50/95 dark:bg-[#0B1120]/95 backdrop-blur-md mb-4">
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div
                          className={`w-9 h-9 rounded-xl bg-gradient-to-br ${shiftColors[shiftKey]} flex items-center justify-center text-base sm:text-lg shadow-xs flex-shrink-0`}
                        >
                          {shiftIcons[shiftKey]}
                        </div>
                        <h2 className="text-lg sm:text-xl font-bold text-slate-900 dark:text-white truncate">
                          {shiftLabels[shiftKey] || shiftKey}
                        </h2>
                        <span className="text-xs font-bold text-slate-500 dark:text-slate-400 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 px-2 py-0.5 rounded-full">
                          {displayedShiftProcedures.length}
                        </span>
                      </div>

                      <div className="h-px flex-1 bg-gradient-to-r from-slate-200 dark:from-slate-800 to-transparent mx-2 hidden sm:block" />

                      {canEditCatalog && (
                        <button
                          type="button"
                          onClick={() => openCreateForm(shiftKey)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:border-[#DA291C] hover:text-[#DA291C] transition-colors flex-shrink-0"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>{t('procedures.add_to_section')}</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <Reorder.Group
                    axis="y"
                    values={displayedShiftProcedures}
                    onReorder={(newOrder) => handleDragPreview(shiftKey, newOrder)}
                    className="relative pl-3 sm:pl-12 border-l-2 border-slate-200 dark:border-slate-800 space-y-3.5 sm:space-y-4 list-none"
                  >
                    {displayedShiftProcedures.map((proc, idx) => (
                      <TimelineProcedureItem
                        key={proc.id}
                        proc={proc}
                        shiftKey={shiftKey}
                        visibleIndex={idx}
                        visibleCount={displayedShiftProcedures.length}
                        globalDisplayNumber={sectionPositionById.get(proc.id) ?? idx + 1}
                        allProcedures={procedures}
                        positionActivities={positionActivities}
                        shiftLabels={shiftLabels}
                        canEditCatalog={canEditCatalog}
                        isAdminForDelete={isAdminForDelete}
                        isExpanded={expandedId === proc.id}
                        isEditing={editingId === proc.id}
                        isDeleting={deletingId === proc.id}
                        isMoveOpen={openMoveId === proc.id}
                        isDaysOpen={openDaysId === proc.id}
                        isDragging={draggingId === proc.id}
                        isRecentlyMoved={recentlyMovedId === proc.id}
                        saving={saving}
                        savingOrder={savingOrder}
                        editForm={editForm}
                        t={t}
                        onToggleExpand={handleToggleExpand}
                        onEditClick={handleEditClick}
                        onDuplicateClick={handleDuplicateClick}
                        onSaveEdit={handleSaveEdit}
                        onCancelEdit={handleCancelEdit}
                        onEditFieldChange={handleEditFieldChange}
                        onToggleDelete={handleToggleDelete}
                        onConfirmDelete={handleDelete}
                        onCancelDelete={handleCancelDelete}
                        onNudge={handleNudge}
                        onToggleMovePopover={handleToggleMovePopover}
                        onToggleDaysPopover={handleToggleDaysPopover}
                        onQuickSaveFrequency={handleQuickSaveFrequency}
                        onCommitMovePlan={commitMovePlan}
                        onDragStartItem={handleDragStartItem}
                        onDragEndItem={handleDragEndItem}
                      />
                    ))}
                  </Reorder.Group>
                </section>
              );
            });
          })()
        )}
      </div>

      {/* ══════ Floating Non-Blocking Toast + 1-Click Undo ══════ */}
      <AnimatePresence>
        {toast && (
          <motion.div
            key={toast.id}
            initial={{ opacity: 0, y: 24, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 16, scale: 0.96 }}
            className={`fixed bottom-5 left-4 right-4 sm:right-auto sm:max-w-lg z-[90] rounded-2xl border px-4 py-3 shadow-xl backdrop-blur-md flex items-center justify-between gap-3 ${
              toast.kind === 'error'
                ? 'bg-red-50/95 dark:bg-red-950/95 border-red-300 dark:border-red-800 text-red-900 dark:text-red-100'
                : 'bg-white/95 dark:bg-slate-900/95 border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white'
            }`}
          >
            <div className="flex items-start gap-2.5 min-w-0">
              {toast.kind === 'error' ? (
                <AlertCircle className="w-5 h-5 text-red-600 dark:text-red-400 flex-shrink-0 mt-0.5" />
              ) : (
                <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 flex-shrink-0 mt-0.5" />
              )}
              <div className="min-w-0">
                <p className="text-xs sm:text-sm font-bold leading-snug break-words">
                  {toast.message}
                </p>
                {toast.subMessage && (
                  <p className="text-[11px] sm:text-xs text-amber-700 dark:text-amber-300 font-medium mt-0.5">
                    ⏰ {toast.subMessage}
                  </p>
                )}
              </div>
            </div>

            <div className="flex items-center gap-1.5 flex-shrink-0">
              {toast.undoItems && toast.undoSnapshot && (
                <button
                  type="button"
                  onClick={handleUndoMove}
                  disabled={savingOrder}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-bold bg-[#DA291C] hover:bg-[#b82116] text-white shadow-2xs transition-colors disabled:opacity-50"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  {t('procedures.actions.undo')}
                </button>
              )}
              <button
                type="button"
                onClick={dismissToast}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ══════ Vista Previa de Impresión (Modal iframe) ══════ */}
      <AnimatePresence>
        {isPrintModalOpen && (
          <div className="print-modal-overlay fixed inset-0 z-[100] flex items-center justify-center bg-black/80 backdrop-blur-sm p-2 sm:p-6">
            <motion.div
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95 }}
              className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl w-full h-full max-w-5xl flex flex-col overflow-hidden relative border border-slate-200 dark:border-slate-800"
            >
              {/* Header del Modal */}
              <div className="flex justify-between items-center p-3 sm:p-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50">
                <h2 className="text-sm sm:text-lg font-bold flex items-center gap-2 text-slate-800 dark:text-white">
                  <Printer size={20} className="text-[#DA291C]" />
                  {t('procedures.print_modal.title')}
                </h2>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      const iframe = document.getElementById(
                        'procedures-print-frame'
                      ) as HTMLIFrameElement;
                      if (iframe && iframe.contentWindow) {
                        iframe.contentWindow.focus();
                        iframe.contentWindow.print();
                      }
                    }}
                    className="bg-[#DA291C] hover:bg-[#b82116] text-white px-3 sm:px-4 py-2 rounded-xl font-bold text-xs transition-all flex items-center gap-1.5 shadow-xs"
                  >
                    <Printer size={15} /> {t('procedures.print_modal.print')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsPrintModalOpen(false)}
                    className="p-1.5 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-full transition-colors text-slate-500 dark:text-slate-400"
                  >
                    <X size={20} />
                  </button>
                </div>
              </div>

              {/* Contenedor del Iframe */}
              <div className="flex-1 bg-slate-100 dark:bg-slate-950 overflow-hidden relative">
                <iframe
                  id="procedures-print-frame"
                  src={`/procedimientos/imprimir?shift=${encodeURIComponent(filterShift)}&day=${encodeURIComponent(filterDays.length === 0 ? 'Diario' : filterDays.join(','))}&model=${encodeURIComponent(filterModel)}`}
                  className="w-full h-full border-0 block"
                  title="Print Preview"
                />
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <style
        dangerouslySetInnerHTML={{
          __html: `
        @media print {
          body > * {
            display: none !important;
          }
          .print-modal-overlay {
            display: block !important;
            position: absolute !important;
            left: 0 !important;
            top: 0 !important;
            width: 100% !important;
            height: 100% !important;
            background: white !important;
            padding: 0 !important;
            margin: 0 !important;
            z-index: 9999999 !important;
          }
          .print-modal-overlay > div {
            width: 100% !important;
            height: 100% !important;
            max-width: none !important;
            border-radius: 0 !important;
            border: none !important;
            box-shadow: none !important;
            background: white !important;
          }
          .print-modal-overlay > div > div:first-child {
            display: none !important;
          }
          #procedures-print-frame {
            display: block !important;
            width: 100% !important;
            height: 100% !important;
            border: none !important;
          }
        }
      `,
        }}
      />
    </div>
  );
}
