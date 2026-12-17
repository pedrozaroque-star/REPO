'use client';

/**
 * @module ProceduresTimeline
 * @description Renders a dynamic, visual timeline of operating procedures/checklists for restaurant branches.
 * @businessRules
 * - Filters tasks by frequency (Diario/Daily), shift type, and store models.
 * - Restricts actions based on roles (hide certain options from non-managers).
 * - Enforces business hour constraints (6:00 AM start to 5:59 AM next day).
 * @dataFlow
 * - Reads and writes operating procedures to `operating_procedures` table in Supabase.
 * - Subscribes to real-time changes to keep timelines updated across active views.
 * @notes
 * - Built using framer-motion for drag-and-drop reordering.
 * - Integrated useLanguage context for full bilingual UI translation.
 */

import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence, Reorder } from 'framer-motion';
import { Clock, Users, Calendar, Filter, ChevronDown, ChevronRight, PlayCircle, Edit2, Save, X, Plus, Trash2, GripVertical, Info, Building2, Car, Printer } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/components/ProtectedRoute';
import { useLanguage } from '@/lib/i18n';
import SurpriseLoader from '@/components/SurpriseLoader';
import { getTabletNoCacheHeaders } from '@/lib/tablet-cache-cleaner';
import {
  evaluateProcedureSafetyReview,
  extractCatalogProceduresPayload,
  sanitizeUnsafeProcedureDescription,
  filterApprovedPositionActivities,
} from '@/lib/actividades-resolution';

interface Procedure {
  id: string;
  start_time: string;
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

const EMPTY_FORM: Partial<Procedure> = {
  start_time: '08:00:00',
  duration_minutes: undefined,
  activity: '',
  shift_type: 'Apertura',
  frequency: 'Diario',
  role: '',
  description: '',
  store_model: 'AMBOS',
  shift: 'AMBOS'
};

const parseTimeTo12Hour = (timeStr: string) => {
  if (!timeStr) return { hour12: 8, minute: 0, ampm: 'AM' as const };
  const [h, m] = timeStr.split(':').map(Number);
  const ampm: 'AM' | 'PM' = h >= 12 ? 'PM' : 'AM';
  let hour12 = h % 12;
  hour12 = hour12 === 0 ? 12 : hour12;
  return { hour12, minute: m || 0, ampm };
};

const format12HourTo24Hour = (hour12: number, minute: number, ampm: 'AM' | 'PM') => {
  let h = hour12 % 12;
  if (ampm === 'PM') h += 12;
  const hh = String(h).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  return `${hh}:${mm}:00`;
};

export default function ProceduresTimeline({ readOnly = false }: { readOnly?: boolean }) {
  const { user } = useAuth();
  const { t } = useLanguage();
  // Si readOnly === true (Manager viendo Catálogo), se deshabilitan todos los controles de edición
  // If readOnly === true (Manager viewing Catalog), all edit controls are disabled
  const isAdmin = !readOnly && ['admin', 'supervisor'].includes(user?.role?.toLowerCase() || '');

  const [procedures, setProcedures] = useState<Procedure[]>([]);
  const [loading, setLoading] = useState(true);
  const [filterShift, setFilterShift] = useState<string>('Todos');
  const [filterDay, setFilterDay] = useState<string>('Diario');
  const [filterModel, setFilterModel] = useState<string>('Todos');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  // Edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<Partial<Procedure>>({});
  const [saving, setSaving] = useState(false);

  // Create state
  const [isCreating, setIsCreating] = useState(false);
  const [createForm, setCreateForm] = useState<Partial<Procedure>>(EMPTY_FORM);

  // Delete confirmation
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Print modal state
  const [isPrintModalOpen, setIsPrintModalOpen] = useState(false);

  // Position activities state
  const [positionActivities, setPositionActivities] = useState<any[]>([]);

  const fetchPositionActivities = async () => {
    try {
      const { data, error } = await supabase
        .from('position_activities')
        .select('*');
      if (error) throw error;
      setPositionActivities(filterApprovedPositionActivities((data || []) as any));
    } catch (e) {
      console.error('Error fetching position activities:', e);
    }
  };

  useEffect(() => {
    fetchProcedures();
    fetchPositionActivities();
  }, []);

  // ═══════════════════════════════════════
  // REALTIME: Sincronización instantánea entre dispositivos
  // ═══════════════════════════════════════
  useEffect(() => {
    let debounceTimer: NodeJS.Timeout | null = null;

    const channel = supabase
      .channel('procedures-realtime')
      .on('postgres_changes', {
        event: '*',  // INSERT, UPDATE, DELETE
        schema: 'public',
        table: 'operating_procedures',
      }, () => {
        // Debounce: si llegan varios cambios seguidos, solo recargamos una vez
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          fetchProcedures();
        }, 800);
      })
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'position_activities',
      }, () => {
        fetchPositionActivities();
      })
      .subscribe();

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      supabase.removeChannel(channel);
    };
  }, []);

  // ═══════════════════════════════════════
  // Sorting: día laboral 6 AM → 5:59 AM
  // ═══════════════════════════════════════
  const getSortValue = (timeStr: string) => {
    if (!timeStr) return 9999;
    const [h, m] = timeStr.split(':').map(Number);
    const effectiveHour = h >= 6 ? h : h + 24;
    return effectiveHour * 60 + m;
  };

  const sortProcedures = (data: Procedure[]) => {
    return [...data].sort((a, b) => {
      const timeDiff = getSortValue(a.start_time) - getSortValue(b.start_time);
      if (timeDiff !== 0) return timeDiff;
      // If times are equal, sort by order_index
      const aOrder = a.overrides?.order_index || 0;
      const bOrder = b.overrides?.order_index || 0;
      return aOrder - bOrder;
    });
  };

  const handleReorder = async (shiftType: string, newOrder: Procedure[]) => {
    // 1. Update local state immediately for snappy UI
    setProcedures(prev => {
      const otherShifts = prev.filter(p => p.shift_type !== shiftType);
      
      // Update the overrides.order_index of the newOrder
      const updatedOrder = newOrder.map((proc, index) => ({
        ...proc,
        overrides: { ...(proc.overrides || {}), order_index: index }
      }));
      
      const updatedById = new Map(updatedOrder.map(p => [p.id, p]));
      return sortProcedures(prev.map(p => updatedById.get(p.id) || p));
    });

    // 2. Persist changes to backend in 1 single batch request (`ci_small` Law 2)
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
          items: newOrder.map((proc, index) => ({
            id: proc.id,
            order_index: index,
          })),
        }),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        await fetchProcedures();
        alert(t('procedures.errors.save_error') + (errJson.error || `HTTP ${res.status}`));
      }
    } catch (e: any) {
      console.error('Failed to save order_index', e);
      await fetchProcedures();
      alert(t('procedures.errors.save_error') + (e?.message || 'Error'));
    }
  };

  // ═══════════════════════════════════════
  // FETCH
  // ═══════════════════════════════════════
  const fetchProcedures = async () => {
    try {
      setLoading(true);
      try {
        const apiRes = await fetch('/api/procedimientos', {
          credentials: 'include',
          cache: 'no-store',
          headers: getTabletNoCacheHeaders(),
        });
        if (apiRes.ok) {
          const payload = await apiRes.json();
          const extracted = extractCatalogProceduresPayload<Procedure>(payload);
          if (extracted && extracted.length > 0) {
            const filteredApi = extracted.filter(p => p.role !== 'ROLES_MODULE');
            setProcedures(sortProcedures(filteredApi));
            return;
          }
        }
      } catch {
        // Fallback a lectura directa de Supabase
      }

      const { data, error } = await supabase
        .from('operating_procedures')
        .select('*');

      if (error) throw error;
      
      const filteredData = (data || []).filter(p => p.role !== 'ROLES_MODULE');
      setProcedures(sortProcedures(filteredData));
    } catch (error) {
      console.error('Error fetching procedures:', error);
    } finally {
      setLoading(false);
    }
  };

  // ═══════════════════════════════════════
  // EDIT
  // ═══════════════════════════════════════
  const handleEditClick = (proc: Procedure, e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingId(proc.id);
    setEditForm(proc);
    if (expandedId !== proc.id) setExpandedId(proc.id);
  };

  const handleCancelEdit = (e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingId(null);
    setEditForm({});
  };

  const handleSaveEdit = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!editingId) return;

    try {
      setSaving(true);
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
        })
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Error');

      // Actualizar y re-ordenar automáticamente
      const updatedProc = { ...editForm, updated_by_name: user?.name, updated_at: new Date().toISOString() };
      setProcedures(prev => sortProcedures(
        prev.map(p => p.id === editingId ? { ...p, ...updatedProc } as Procedure : p)
      ));
      setEditingId(null);
      setEditForm({});
    } catch (err: any) {
      console.error('Error:', err);
      alert(t('procedures.errors.save_error') + err.message);
    } finally {
      setSaving(false);
    }
  };

  // ═══════════════════════════════════════
  // CREATE
  // ═══════════════════════════════════════
  const handleCreate = async () => {
    if (!createForm.activity?.trim()) {
      alert(t('procedures.errors.activity_required'));
      return;
    }

    try {
      setSaving(true);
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
        })
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Error');

      // Agregar y re-ordenar automáticamente
      setProcedures(prev => sortProcedures([...prev, json.data as Procedure]));
      setIsCreating(false);
      setCreateForm(EMPTY_FORM);
    } catch (err: any) {
      console.error('Error:', err);
      alert(t('procedures.errors.create_error') + err.message);
    } finally {
      setSaving(false);
    }
  };

  // ═══════════════════════════════════════
  // DELETE
  // ═══════════════════════════════════════
  const isAdminForDelete = !readOnly && user?.role?.toLowerCase() === 'admin';

  const handleDelete = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();

    // Solo admin puede eliminar
    if (!isAdminForDelete) {
      alert(t('procedures.delete_admin_only'));
      setDeletingId(null);
      return;
    }

    try {
      setSaving(true);
      const res = await fetch('/api/procedimientos', {
        method: 'DELETE',
        credentials: 'include',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          ...getTabletNoCacheHeaders(),
        },
        body: JSON.stringify({ id, role: user?.role })
      });
      const json = await res.json();
      if (!res.ok) {
        if (json.error === 'ADMIN_ONLY') {
          alert(t('procedures.delete_admin_only'));
          setDeletingId(null);
          return;
        }
        throw new Error(json.error || 'Error');
      }

      setProcedures(prev => prev.filter(p => p.id !== id));
      setDeletingId(null);
      if (expandedId === id) setExpandedId(null);
    } catch (err: any) {
      console.error('Error:', err);
      alert(t('procedures.errors.delete_error') + err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleChange = (field: keyof Procedure, value: any) => {
    setEditForm(prev => ({ ...prev, [field]: value }));
  };

  const handleCreateChange = (field: keyof Procedure, value: any) => {
    setCreateForm(prev => ({ ...prev, [field]: value }));
  };

  // ═══════════════════════════════════════
  // Colores y configuración visual
  // ═══════════════════════════════════════
  const shiftColors: Record<string, string> = {
    'Apertura': 'from-amber-400 to-orange-500',
    'Regular': 'from-blue-400 to-cyan-500',
    'Cierre': 'from-indigo-600 to-purple-800'
  };
  
  const shiftIcons: Record<string, string> = {
    'Apertura': '🌅',
    'Regular': '☀️',
    'Cierre': '🌙'
  };

  // Translated shift labels for display (values stay as DB values)
  const shiftLabels: Record<string, string> = {
    'Apertura': t('procedures.filters.opening'),
    'Regular': t('procedures.filters.regular'),
    'Cierre': t('procedures.filters.closing'),
  };

  const filteredProcedures = procedures.filter(p => {
    // Filtro de turno (Apertura/Regular/Cierre)
    if (filterShift !== 'Todos' && p.shift_type !== filterShift) return false;
    
    // Filtro de modelo de tienda (Regular/Drive-Thru)
    if (filterModel !== 'Todos') {
      const model = p.store_model || 'AMBOS';
      if (model !== 'AMBOS' && model !== filterModel) return false;
    }
    
    // Filtro de día
    // 'Diario' = Todos → muestra TODAS las actividades sin importar frecuencia
    if (filterDay === 'Diario') return true;
    
    // Día específico → muestra las de frecuencia 'Diario' + las de ese día (insensible a acentos)
    const normalize = (str: string) => str.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
    const freqNorm = normalize(p.frequency || '');
    if (freqNorm === 'DIARIO') return true;
    return freqNorm.includes(normalize(filterDay));
  });

  const groupedProcedures = filteredProcedures.reduce((acc, proc) => {
    if (!acc[proc.shift_type]) acc[proc.shift_type] = [];
    acc[proc.shift_type].push(proc);
    return acc;
  }, {} as Record<string, Procedure[]>);

  // ═══════════════════════════════════════
  // Formateo de tiempo
  // ═══════════════════════════════════════
  const formatSingleTime = (hours: number, mins: number) => {
    const ampm = (hours % 24) >= 12 ? 'PM' : 'AM';
    let displayHour = hours % 12;
    displayHour = displayHour ? displayHour : 12; 
    const displayMin = mins.toString().padStart(2, '0');
    return `${displayHour}:${displayMin} ${ampm}`;
  };

  const getTimeData = (timeStr: string, durationMin?: number) => {
    if (!timeStr) return { start: '', end: '' };
    const [h, m] = timeStr.split(':').map(Number);
    const start = formatSingleTime(h, m);
    if (!durationMin) return { start, end: '' };
    let endM = m + durationMin;
    let endH = h + Math.floor(endM / 60);
    endM = endM % 60;
    return { start, end: formatSingleTime(endH, endM) };
  };

  const getShortTime = (timeStr: string) => {
    if (!timeStr) return '';
    const parts = timeStr.split(':');
    return `${parts[0]}:${parts[1]}`;
  };

  // ═══════════════════════════════════════
  // RENDER
  // ═══════════════════════════════════════
  if (loading) {
    return <SurpriseLoader size="md" />;
  }

  return (
    <div className="w-full max-w-6xl mx-auto px-3 sm:p-6 pb-24">
      
      {/* ══════ Header Section ══════ */}
      <div className="mb-6 sm:mb-8 p-4 sm:p-6 rounded-2xl sm:rounded-3xl bg-white/40 dark:bg-slate-900/40 backdrop-blur-xl border border-white/20 dark:border-slate-800/50 shadow-xl overflow-hidden relative">
        <div className="absolute top-0 right-0 w-64 h-64 bg-orange-500/20 rounded-full blur-3xl -translate-y-1/2 translate-x-1/3"></div>
        <div className="absolute bottom-0 left-0 w-64 h-64 bg-blue-500/20 rounded-full blur-3xl translate-y-1/2 -translate-x-1/3"></div>
        
        <div className="relative z-10">
          <div className="mb-2 flex items-center gap-2 sm:gap-3">
            <h1 className="text-xl sm:text-3xl font-extrabold bg-gradient-to-r from-orange-600 to-red-600 dark:from-orange-400 dark:to-red-400 bg-clip-text text-transparent">
              {t('procedures.title')}
            </h1>
            <a
              href="/reunion"
              target="_blank"
              title={t('procedures.info_tooltip')}
              className="flex items-center justify-center w-8 h-8 rounded-full bg-blue-100 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 hover:bg-blue-200 dark:hover:bg-blue-800/40 transition-all hover:scale-110 border border-blue-200 dark:border-blue-700/50"
            >
              <Info className="w-4 h-4" />
            </a>

            <button
              onClick={() => setIsPrintModalOpen(true)}
              title={t('procedures.print_tooltip') || 'Imprimir PDF (Filtros Activos)'}
              className="flex items-center justify-center w-8 h-8 rounded-full bg-slate-100 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 transition-all hover:scale-110 border border-slate-200 dark:border-slate-700/50"
            >
              <Printer className="w-4 h-4" />
            </button>
          </div>
          <p className="text-slate-600 dark:text-slate-400 mb-4 sm:mb-6 max-w-2xl text-xs sm:text-base leading-relaxed">
            {t('procedures.subtitle')}
          </p>

          <div className="flex flex-col gap-3">
            {/* Fila 1: Filtro de Turno */}
            <div className="flex items-center gap-1.5 sm:gap-2 bg-white/60 dark:bg-slate-800/60 rounded-2xl p-1 sm:p-1.5 shadow-inner border border-slate-200/50 dark:border-slate-700/50 overflow-x-auto scrollbar-hide">
              <Filter className="w-4 h-4 text-slate-500 ml-1.5 sm:ml-2 flex-shrink-0" />
              {[
                { value: 'Todos', label: t('procedures.filters.all') },
                { value: 'Apertura', label: t('procedures.filters.opening') },
                { value: 'Regular', label: t('procedures.filters.regular') },
                { value: 'Cierre', label: t('procedures.filters.closing') },
              ].map(shift => (
                <button
                  key={shift.value}
                  onClick={() => setFilterShift(shift.value)}
                  className={`px-2.5 sm:px-4 py-1.5 sm:py-2 rounded-xl text-xs sm:text-sm font-semibold transition-all duration-300 whitespace-nowrap ${
                    filterShift === shift.value 
                      ? 'bg-gradient-to-r from-orange-500 to-red-500 text-white shadow-md' 
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700/50'
                  }`}
                >
                  {shift.label}
                </button>
              ))}
            </div>

            {/* Fila 2: Filtro de Día */}
            <div className="flex items-center gap-1 sm:gap-2 bg-white/60 dark:bg-slate-800/60 rounded-2xl p-1 sm:p-1.5 shadow-inner border border-slate-200/50 dark:border-slate-700/50 overflow-x-auto scrollbar-hide">
              <Calendar className="w-4 h-4 text-slate-500 ml-1.5 sm:ml-2 flex-shrink-0" />
              {[
                { value: 'Diario', label: t('procedures.days.all'), short: t('procedures.days.all') },
                { value: 'Lunes', label: t('procedures.days.monday'), short: t('procedures.days.monday_short') },
                { value: 'Martes', label: t('procedures.days.tuesday'), short: t('procedures.days.tuesday_short') },
                { value: 'Miercoles', label: t('procedures.days.wednesday'), short: t('procedures.days.wednesday_short') },
                { value: 'Jueves', label: t('procedures.days.thursday'), short: t('procedures.days.thursday_short') },
                { value: 'Viernes', label: t('procedures.days.friday'), short: t('procedures.days.friday_short') },
                { value: 'Sabado', label: t('procedures.days.saturday'), short: t('procedures.days.saturday_short') },
                { value: 'Domingo', label: t('procedures.days.sunday'), short: t('procedures.days.sunday_short') },
              ].map(day => (
                <button
                  key={day.value}
                  onClick={() => setFilterDay(day.value)}
                  title={day.label}
                  className={`px-2 sm:px-4 py-1.5 sm:py-2 rounded-xl text-xs sm:text-sm font-semibold transition-all duration-300 whitespace-nowrap ${
                    filterDay === day.value
                      ? 'bg-gradient-to-r from-blue-500 to-cyan-500 text-white shadow-md'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700/50'
                  }`}
                >
                  <span className="hidden sm:inline">{day.label}</span>
                  <span className="sm:hidden">{day.short}</span>
                </button>
              ))}
            </div>

            {/* Fila 3: Filtro de Modelo de Tienda */}
            <div className="flex items-center gap-1.5 sm:gap-2 bg-white/60 dark:bg-slate-800/60 rounded-2xl p-1 sm:p-1.5 shadow-inner border border-slate-200/50 dark:border-slate-700/50 overflow-x-auto scrollbar-hide">
              <Building2 className="w-4 h-4 text-slate-500 ml-1.5 sm:ml-2 flex-shrink-0" />
              {[
                { value: 'Todos', label: t('procedures.store_model.all'), icon: null },
                { value: 'REGULAR', label: t('procedures.store_model.regular'), icon: <Building2 className="w-3.5 h-3.5" /> },
                { value: 'DRIVE_THRU', label: t('procedures.store_model.drive_thru'), icon: <Car className="w-3.5 h-3.5" /> },
              ].map(model => (
                <button
                  key={model.value}
                  onClick={() => setFilterModel(model.value)}
                  className={`px-2.5 sm:px-4 py-1.5 sm:py-2 rounded-xl text-xs sm:text-sm font-semibold transition-all duration-300 flex items-center gap-1 sm:gap-1.5 whitespace-nowrap ${
                    filterModel === model.value
                      ? 'bg-gradient-to-r from-emerald-500 to-teal-500 text-white shadow-md'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700/50'
                  }`}
                >
                  {model.icon}
                  {model.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* ══════ CREATE FORM (Modal-like card at top) ══════ */}
      <AnimatePresence>
        {isCreating && (
          <motion.div
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="mb-6 sm:mb-8 p-4 sm:p-6 rounded-2xl bg-green-50 dark:bg-green-900/20 border-2 border-green-300 dark:border-green-700 shadow-lg"
          >
            <h3 className="text-lg font-bold text-green-800 dark:text-green-300 mb-4 flex items-center gap-2">
              <Plus className="w-5 h-5" />
              {t('procedures.form.new_activity')}
            </h3>
            
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 mb-4">
              {/* Actividad */}
              <div className="sm:col-span-2 lg:col-span-3">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1">{t('procedures.form.activity_label')}</label>
                <input
                  type="text"
                  placeholder={t('procedures.form.activity_placeholder')}
                  className="w-full border border-slate-300 dark:border-slate-600 rounded-xl p-2.5 text-sm dark:bg-slate-800 text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-green-500 outline-none"
                  value={createForm.activity || ''}
                  onChange={(e) => handleCreateChange('activity', e.target.value)}
                  autoFocus
                />
              </div>
              
              {/* Hora de inicio */}
              <div>
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1">{t('procedures.form.start_time')}</label>
                <div className="flex gap-1.5 items-center">
                  {/* Horas */}
                  <select
                    className="w-16 border border-slate-300 dark:border-slate-600 rounded-xl p-2 text-sm dark:bg-slate-800 text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-green-500 outline-none"
                    value={parseTimeTo12Hour(createForm.start_time || '08:00:00').hour12}
                    onChange={(e) => {
                      const { minute, ampm } = parseTimeTo12Hour(createForm.start_time || '08:00:00');
                      const newTime = format12HourTo24Hour(Number(e.target.value), minute, ampm);
                      handleCreateChange('start_time', newTime);
                    }}
                  >
                    {Array.from({ length: 12 }, (_, i) => i + 1).map(h => (
                      <option key={h} value={h}>{h}</option>
                    ))}
                  </select>
                  <span className="text-slate-400 font-bold">:</span>
                  {/* Minutos */}
                  <select
                    className="w-16 border border-slate-300 dark:border-slate-600 rounded-xl p-2 text-sm dark:bg-slate-800 text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-green-500 outline-none"
                    value={parseTimeTo12Hour(createForm.start_time || '08:00:00').minute}
                    onChange={(e) => {
                      const { hour12, ampm } = parseTimeTo12Hour(createForm.start_time || '08:00:00');
                      const newTime = format12HourTo24Hour(hour12, Number(e.target.value), ampm);
                      handleCreateChange('start_time', newTime);
                    }}
                  >
                    {Array.from({ length: 60 }, (_, i) => i).map(m => (
                      <option key={m} value={m}>{String(m).padStart(2, '0')}</option>
                    ))}
                  </select>
                  {/* AM/PM */}
                  <div className="flex bg-slate-100 dark:bg-slate-700/50 rounded-xl p-1 border border-slate-300/50 dark:border-slate-600/50">
                    {(['AM', 'PM'] as const).map(ap => {
                      const currentAmpm = parseTimeTo12Hour(createForm.start_time || '08:00:00').ampm;
                      const active = currentAmpm === ap;
                      return (
                        <button
                          key={ap}
                          type="button"
                          onClick={() => {
                            const { hour12, minute } = parseTimeTo12Hour(createForm.start_time || '08:00:00');
                            const newTime = format12HourTo24Hour(hour12, minute, ap);
                            handleCreateChange('start_time', newTime);
                          }}
                          className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all ${
                            active
                              ? 'bg-gradient-to-r from-orange-500 to-red-500 text-white shadow-sm'
                              : 'text-slate-500 hover:bg-slate-200/50 dark:hover:bg-slate-600/30'
                          }`}
                        >
                          {ap}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Duración */}
              <div>
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1">{t('procedures.form.duration')}</label>
                <input
                  type="number"
                  placeholder={t('procedures.form.duration_placeholder')}
                  className="w-full border border-slate-300 dark:border-slate-600 rounded-xl p-2.5 text-sm dark:bg-slate-800 text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-green-500 outline-none"
                  value={createForm.duration_minutes || ''}
                  onChange={(e) => handleCreateChange('duration_minutes', e.target.value)}
                />
              </div>

              {/* Categoría */}
              <div>
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1">{t('procedures.form.category')}</label>
                <select
                  className="w-full border border-slate-300 dark:border-slate-600 rounded-xl p-2.5 text-sm dark:bg-slate-800 text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-green-500 outline-none"
                  value={createForm.shift_type || 'Apertura'}
                  onChange={(e) => handleCreateChange('shift_type', e.target.value)}
                >
                  <option value="Apertura">{t('procedures.category_options.opening')}</option>
                  <option value="Regular">{t('procedures.category_options.regular')}</option>
                  <option value="Cierre">{t('procedures.category_options.closing')}</option>
                </select>
              </div>

              {/* Frecuencia */}
              <div>
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1">{t('procedures.form.frequency')}</label>
                <select
                  className="w-full border border-slate-300 dark:border-slate-600 rounded-xl p-2.5 text-sm dark:bg-slate-800 text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-green-500 outline-none"
                  value={createForm.frequency || 'Diario'}
                  onChange={(e) => handleCreateChange('frequency', e.target.value)}
                >
                  <option value="Diario">{t('procedures.frequency_options.daily')}</option>
                  <option value="Lunes">{t('procedures.frequency_options.monday')}</option>
                  <option value="Martes">{t('procedures.frequency_options.tuesday')}</option>
                  <option value="Miércoles">{t('procedures.frequency_options.wednesday')}</option>
                  <option value="Jueves">{t('procedures.frequency_options.thursday')}</option>
                  <option value="Viernes">{t('procedures.frequency_options.friday')}</option>
                  <option value="Sábado">{t('procedures.frequency_options.saturday')}</option>
                  <option value="Domingo">{t('procedures.frequency_options.sunday')}</option>
                  <option value="Jueves y Domingo">{t('procedures.frequency_options.thu_and_sun')}</option>
                </select>
              </div>

              {/* Responsable */}
              <div>
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1">{t('procedures.form.responsible')}</label>
                <input
                  type="text"
                  placeholder={t('procedures.form.responsible_placeholder')}
                  className="w-full border border-slate-300 dark:border-slate-600 rounded-xl p-2.5 text-sm dark:bg-slate-800 text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-green-500 outline-none"
                  value={createForm.role || ''}
                  onChange={(e) => handleCreateChange('role', e.target.value)}
                />
              </div>

              {/* Modelo de Tienda */}
              <div>
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1">{t('procedures.store_model.label')}</label>
                <select
                  className="w-full border border-slate-300 dark:border-slate-600 rounded-xl p-2.5 text-sm dark:bg-slate-800 text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-green-500 outline-none"
                  value={createForm.store_model || 'AMBOS'}
                  onChange={(e) => handleCreateChange('store_model', e.target.value)}
                >
                  <option value="AMBOS">{t('procedures.store_model.all')}</option>
                  <option value="REGULAR">{t('procedures.store_model.regular')}</option>
                  <option value="DRIVE_THRU">{t('procedures.store_model.drive_thru')}</option>
                </select>
              </div>

              {/* Descripción */}
              <div className="sm:col-span-2 lg:col-span-3">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 mb-1">{t('procedures.form.description')}</label>
                <textarea
                  placeholder={t('procedures.form.description_placeholder')}
                  className="w-full border border-slate-300 dark:border-slate-600 rounded-xl p-2.5 text-sm dark:bg-slate-800 text-slate-800 dark:text-slate-100 min-h-[60px] focus:ring-2 focus:ring-green-500 outline-none"
                  value={createForm.description || ''}
                  onChange={(e) => handleCreateChange('description', e.target.value)}
                />
              </div>
            </div>

            <div className="flex justify-end gap-3">
              <button
                onClick={() => { setIsCreating(false); setCreateForm(EMPTY_FORM); }}
                disabled={saving}
                className="px-5 py-2.5 text-sm font-semibold text-slate-600 dark:text-slate-300 bg-slate-200 dark:bg-slate-700 rounded-xl hover:bg-slate-300 dark:hover:bg-slate-600 transition-colors"
              >
                {t('procedures.form.cancel')}
              </button>
              <button
                onClick={handleCreate}
                disabled={saving || !createForm.activity?.trim()}
                className="px-5 py-2.5 text-sm font-semibold text-white bg-gradient-to-r from-green-500 to-emerald-600 rounded-xl shadow-md hover:shadow-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {saving ? t('procedures.form.saving') : t('procedures.form.create')}
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ══════ Timeline Section ══════ */}
      <div className="space-y-12">
        {Object.keys(groupedProcedures).length === 0 ? (
          <div className="text-center py-20 text-slate-500">
            {t('procedures.empty')}
          </div>
        ) : (
          (() => {
            // Compute global numbering offset per shift
            const shiftOrder = ['Apertura', 'Regular', 'Cierre'];
            const offsets: Record<string, number> = {};
            let runningTotal = 0;
            for (const sk of shiftOrder) {
              offsets[sk] = runningTotal;
              runningTotal += (groupedProcedures[sk]?.length || 0);
            }
            return shiftOrder.map(shiftKey => {
            const shiftProcedures = groupedProcedures[shiftKey];
            const globalOffset = offsets[shiftKey] || 0;
            if (!shiftProcedures || shiftProcedures.length === 0) return null;

            return (
              <motion.div 
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                key={shiftKey} 
                className="relative"
              >
                {/* Shift Header */}
                <div className="sticky top-0 z-20 pt-3 sm:pt-4 pb-3 sm:pb-4 bg-slate-50/90 dark:bg-[#0B1120]/90 backdrop-blur-xl mb-4 sm:mb-6">
                  <div className="flex items-center gap-2 sm:gap-3">
                    <div className={`w-8 h-8 sm:w-10 sm:h-10 rounded-xl sm:rounded-2xl bg-gradient-to-br ${shiftColors[shiftKey]} flex items-center justify-center text-lg sm:text-xl shadow-lg`}>
                      {shiftIcons[shiftKey]}
                    </div>
                    <h2 className="text-lg sm:text-2xl font-bold text-slate-800 dark:text-slate-100">{shiftLabels[shiftKey] || shiftKey}</h2>
                    <span className="text-sm text-slate-400 font-medium">({shiftProcedures.length})</span>
                    <div className="h-px flex-1 bg-gradient-to-r from-slate-200 dark:from-slate-700 to-transparent ml-4"></div>
                  </div>
                </div>

                <Reorder.Group 
                  axis="y" 
                  values={shiftProcedures} 
                  onReorder={(newOrder) => !readOnly && handleReorder(shiftKey, newOrder)}
                  className="relative pl-3 sm:pl-12 border-l-2 border-slate-200/60 dark:border-slate-700/60 space-y-4 sm:space-y-6 list-none"
                >
                  {shiftProcedures.map((proc, idx) => {
                    const isEditing = editingId === proc.id;
                    const isDeleting = deletingId === proc.id;
                    const timeData = getTimeData(proc.start_time, proc.duration_minutes);
                    const isSpecialDay = proc.frequency && proc.frequency !== 'Diario';

                    return (
                      <Reorder.Item
                        value={proc}
                        initial={{ opacity: 0, x: -20 }}
                        animate={{ opacity: 1, x: 0 }}
                        transition={{ delay: idx * 0.02 }}
                        key={proc.id}
                        className="relative"
                      >
                        <div className={`absolute -left-[17px] sm:-left-[53px] w-3 h-3 sm:w-4 sm:h-4 rounded-full border-3 sm:border-4 border-white dark:border-[#0B1120] bg-gradient-to-br ${isSpecialDay ? 'from-purple-500 to-fuchsia-500 ring-2 ring-purple-300/50 dark:ring-purple-500/30' : shiftColors[proc.shift_type]} shadow-sm z-10 top-5 sm:top-6`} />
                        
                        <div 
                          className={`rounded-2xl border transition-all duration-300 overflow-hidden ${!isEditing ? 'cursor-pointer' : ''} ${
                            isSpecialDay && !isEditing && !isDeleting && expandedId !== proc.id
                              ? 'bg-gradient-to-r from-purple-50 via-white to-white dark:from-purple-900/20 dark:via-slate-800/80 dark:to-slate-800/80 border-l-4 border-l-purple-500 border-t-purple-200/50 border-r-purple-200/50 border-b-purple-200/50 dark:border-t-purple-700/30 dark:border-r-purple-700/30 dark:border-b-purple-700/30 shadow-sm hover:shadow-lg hover:shadow-purple-100/50 dark:hover:shadow-purple-900/20'
                              : expandedId === proc.id || isEditing
                                ? 'bg-white dark:bg-slate-800/80 border-orange-500/50 shadow-[0_8px_30px_rgb(249,115,22,0.12)] dark:shadow-[0_8px_30px_rgb(249,115,22,0.05)]' 
                                : isDeleting
                                  ? 'bg-white dark:bg-slate-800/80 border-red-400 shadow-[0_8px_30px_rgb(239,68,68,0.15)]'
                                  : 'bg-white dark:bg-slate-800/80 border-slate-100 dark:border-slate-700/50 shadow-sm hover:shadow-md hover:border-slate-200 dark:hover:border-slate-600'
                          }`}
                          onClick={() => {
                            if (!isEditing && !isDeleting) {
                              setExpandedId(expandedId === proc.id ? null : proc.id);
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
                                className="bg-red-50 dark:bg-red-900/30 border-b border-red-200 dark:border-red-800 px-3 sm:px-4 py-2.5 sm:py-3 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 sm:gap-4"
                              >
                                <span className="text-sm font-medium text-red-700 dark:text-red-300">
                                  {t('procedures.delete_confirm')}
                                </span>
                                <div className="flex gap-2">
                                  <button
                                    onClick={(e) => handleDelete(proc.id, e)}
                                    disabled={saving}
                                    className="px-3 py-1.5 text-xs font-bold text-white bg-red-500 rounded-lg hover:bg-red-600 transition-colors"
                                  >
                                    {saving ? '...' : t('procedures.delete_yes')}
                                  </button>
                                  <button
                                    onClick={(e) => { e.stopPropagation(); setDeletingId(null); }}
                                    className="px-3 py-1.5 text-xs font-bold text-slate-600 dark:text-slate-300 bg-slate-200 dark:bg-slate-700 rounded-lg hover:bg-slate-300 transition-colors"
                                  >
                                    {t('procedures.delete_no')}
                                  </button>
                                </div>
                              </motion.div>
                            )}
                          </AnimatePresence>

                          <div className="p-3 sm:p-5 flex flex-col sm:flex-row gap-3 sm:gap-4">
                            {/* Time Column */}
                            <div className="flex-shrink-0 sm:w-32 flex flex-row sm:flex-col items-center sm:items-start gap-2 sm:gap-0.5">
                              {isEditing ? (
                                <>
                                  <div className="flex flex-col gap-1 w-full">
                                    <div className="flex gap-1 items-center justify-start">
                                      {/* Horas */}
                                      <select
                                        className="w-11 border border-slate-300 dark:border-slate-600 rounded p-1 text-xs dark:bg-slate-700 text-slate-800 dark:text-slate-100 outline-none"
                                        value={parseTimeTo12Hour(editForm.start_time || '08:00:00').hour12}
                                        onChange={(e) => {
                                          const { minute, ampm } = parseTimeTo12Hour(editForm.start_time || '08:00:00');
                                          const newTime = format12HourTo24Hour(Number(e.target.value), minute, ampm);
                                          handleChange('start_time', newTime);
                                        }}
                                      >
                                        {Array.from({ length: 12 }, (_, i) => i + 1).map(h => (
                                          <option key={h} value={h}>{h}</option>
                                        ))}
                                      </select>
                                      <span className="text-slate-400 font-bold">:</span>
                                      {/* Minutos */}
                                      <select
                                        className="w-11 border border-slate-300 dark:border-slate-600 rounded p-1 text-xs dark:bg-slate-700 text-slate-800 dark:text-slate-100 outline-none"
                                        value={parseTimeTo12Hour(editForm.start_time || '08:00:00').minute}
                                        onChange={(e) => {
                                          const { hour12, ampm } = parseTimeTo12Hour(editForm.start_time || '08:00:00');
                                          const newTime = format12HourTo24Hour(hour12, Number(e.target.value), ampm);
                                          handleChange('start_time', newTime);
                                        }}
                                      >
                                        {Array.from({ length: 60 }, (_, i) => i).map(m => (
                                          <option key={m} value={m}>{String(m).padStart(2, '0')}</option>
                                        ))}
                                      </select>
                                    </div>
                                    
                                    {/* AM/PM Selector */}
                                    <div className="flex bg-slate-100 dark:bg-slate-700/50 rounded p-0.5 border border-slate-300/50 dark:border-slate-600/50 w-[78px]">
                                      {(['AM', 'PM'] as const).map(ap => {
                                        const currentAmpm = parseTimeTo12Hour(editForm.start_time || '08:00:00').ampm;
                                        const active = currentAmpm === ap;
                                        return (
                                          <button
                                            key={ap}
                                            type="button"
                                            onClick={() => {
                                              const { hour12, minute } = parseTimeTo12Hour(editForm.start_time || '08:00:00');
                                              const newTime = format12HourTo24Hour(hour12, minute, ap);
                                              handleChange('start_time', newTime);
                                            }}
                                            className={`px-1.5 py-0.5 rounded text-[10px] font-bold transition-all w-1/2 text-center ${
                                              active
                                                ? 'bg-gradient-to-r from-orange-500 to-red-500 text-white shadow-sm'
                                                : 'text-slate-500 hover:bg-slate-200/50 dark:hover:bg-slate-600/30'
                                            }`}
                                          >
                                            {ap}
                                          </button>
                                        );
                                      })}
                                    </div>
                                  </div>
                                  <div className="flex items-center mt-1 gap-1">
                                    <input 
                                      type="number" 
                                      placeholder="Min"
                                      className="w-16 text-xs border border-slate-300 dark:border-slate-600 rounded p-1 dark:bg-slate-700 text-slate-800 dark:text-slate-100"
                                      value={editForm.duration_minutes || ''}
                                      onChange={(e) => handleChange('duration_minutes', e.target.value)}
                                    />
                                    <span className="text-xs text-slate-400">min</span>
                                  </div>
                                </>
                              ) : (
                                <>
                                  <div className="flex items-center gap-1.5 text-orange-600 dark:text-orange-400 font-bold text-base">
                                    <Clock className="w-4 h-4 flex-shrink-0" />
                                    {timeData.start}
                                  </div>
                                  {timeData.end && (
                                    <div className="flex items-center gap-1 text-xs text-slate-500 dark:text-slate-400">
                                      <ChevronRight className="w-3 h-3" />
                                      {timeData.end}
                                    </div>
                                  )}
                                  {proc.duration_minutes && (
                                    <div className="text-[10px] font-medium text-slate-400 bg-slate-100 dark:bg-slate-700/50 px-2 py-0.5 rounded-full whitespace-nowrap mt-1">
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
                                    className="w-full font-bold text-base border border-slate-300 dark:border-slate-600 rounded p-1.5 dark:bg-slate-700 text-slate-800 dark:text-slate-100"
                                    value={editForm.activity || ''}
                                    onChange={(e) => handleChange('activity', e.target.value)}
                                    autoFocus
                                  />
                                ) : (
                                  <h3 className="text-sm sm:text-lg font-bold text-slate-800 dark:text-slate-100 leading-tight">
                                    <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-slate-100 dark:bg-slate-700 text-xs font-bold text-slate-500 dark:text-slate-400 mr-2 flex-shrink-0">{globalOffset + idx + 1}</span>
                                    {proc.activity}
                                    {(() => {
                                      const sr = evaluateProcedureSafetyReview(proc);
                                      if (!sr.requiresSafetyReview && !sr.needsReview) return null;
                                      return (
                                        <span className="ml-2 inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-700 align-middle">
                                          {sr.requiresSafetyReview ? t('actividades.checklist.safety_review_badge') : t('actividades.checklist.pending_review_badge')}
                                        </span>
                                      );
                                    })()}
                                    {proc.description && expandedId !== proc.id && (
                                      <span className="block text-xs text-slate-500 dark:text-slate-400 line-clamp-1 mt-1 pl-8 font-normal">
                                        {sanitizeUnsafeProcedureDescription(proc.description)}
                                      </span>
                                    )}
                                  </h3>
                                )}
                                
                                <div className="flex items-center gap-1 flex-shrink-0">
                                  {!isEditing && !readOnly && (
                                    <div className="cursor-grab active:cursor-grabbing text-slate-300 hover:text-slate-500 mr-2" title={t('procedures.actions.drag_reorder')}>
                                      <GripVertical className="w-5 h-5" />
                                    </div>
                                  )}
                                  {isAdmin && !isEditing && (
                                    <button 
                                      onClick={(e) => handleEditClick(proc, e)}
                                      className="text-slate-400 hover:text-blue-500 transition-colors p-1"
                                      title={t('procedures.actions.edit')}
                                    >
                                      <Edit2 className="w-4 h-4" />
                                    </button>
                                  )}
                                  {isAdminForDelete && !isEditing && (
                                    <button 
                                      onClick={(e) => { e.stopPropagation(); setDeletingId(isDeleting ? null : proc.id); }}
                                      className="text-slate-400 hover:text-red-500 transition-colors p-1"
                                      title={t('procedures.actions.delete')}
                                    >
                                      <Trash2 className="w-4 h-4" />
                                    </button>
                                  )}
                                  {isEditing && (
                                    <div className="flex gap-1">
                                      <button 
                                        onClick={handleSaveEdit}
                                        disabled={saving}
                                        className="text-green-500 hover:bg-green-50 dark:hover:bg-green-900/20 p-1.5 rounded transition-colors"
                                        title={t('procedures.form.save')}
                                      >
                                        <Save className="w-4 h-4" />
                                      </button>
                                      <button 
                                        onClick={handleCancelEdit}
                                        disabled={saving}
                                        className="text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 p-1.5 rounded transition-colors"
                                        title={t('procedures.form.cancel')}
                                      >
                                        <X className="w-4 h-4" />
                                      </button>
                                    </div>
                                  )}
                                  {!isEditing && (
                                    <ChevronDown className={`w-5 h-5 text-slate-400 transition-transform duration-300 flex-shrink-0 ${expandedId === proc.id ? 'rotate-180 text-orange-500' : ''}`} />
                                  )}
                                </div>
                              </div>
                              
                              <div className="flex flex-wrap gap-2 sm:gap-3 mt-2 sm:mt-3 items-center">
                                {isEditing && (
                                  <select
                                    className="text-xs border border-slate-300 dark:border-slate-600 rounded p-1 w-24 dark:bg-slate-700 text-slate-800 dark:text-slate-100"
                                    value={editForm.shift_type || ''}
                                    onChange={(e) => handleChange('shift_type', e.target.value)}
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
                                     className="text-xs border border-slate-300 dark:border-slate-600 rounded p-1 w-32 dark:bg-slate-700 text-slate-800 dark:text-slate-100"
                                     value={editForm.role || ''}
                                     onChange={(e) => handleChange('role', e.target.value)}
                                   />
                                 ) : (
                                   (() => {
                                     const hasPositionMappings = positionActivities.some((pa: any) => String(pa.activity_id) === String(proc.id));
                                     return (
                                       <>
                                         {proc.role && !hasPositionMappings && (
                                           <div className="flex items-center gap-1 text-xs font-medium text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/20 px-2.5 py-1 rounded-full border border-blue-100 dark:border-blue-800/30">
                                             <Users className="w-3 h-3" />
                                             {proc.role}
                                           </div>
                                         )}
                                         {positionActivities.filter((pa: any) => String(pa.activity_id) === String(proc.id)).map((pa: any) => {
                                           const keyMap: Record<string, string> = {
                                             'MANAGER': t('roles_hub.manager'),
                                             'ASSISTANT': t('roles_hub.assistant'),
                                             'SHIFT_LEADER_MALE': t('roles_hub.shift_leader_male'),
                                             'SHIFT_LEADER_FEMALE': t('roles_hub.shift_leader_female'),
                                             'COOK_MALE': t('roles_hub.cook_male'),
                                             'CASHIER': t('roles_hub.cashier')
                                           };
                                           const posName = keyMap[pa.position_key] || pa.position_key;
                                           const shiftSuffix = pa.shift === 'AMBOS' ? '' : ` (${pa.shift})`;
                                           const storeModelSuffix = pa.store_model === 'AMBOS' ? '' : ` [${pa.store_model === 'DRIVE_THRU' ? 'DT' : 'Reg'}]`;
                                           return (
                                             <div 
                                               key={pa.id} 
                                               className="flex items-center gap-1 text-xs font-semibold text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-900/20 px-2.5 py-1 rounded-full border border-indigo-100 dark:border-indigo-800/30 shadow-sm"
                                             >
                                               <Building2 className="w-3 h-3 text-indigo-500" />
                                               {posName}{shiftSuffix}{storeModelSuffix}
                                             </div>
                                           );
                                         })}
                                       </>
                                     );
                                   })()
                                 )}

                                {isEditing ? (
                                  <input 
                                    type="text"
                                    placeholder={t('procedures.edit_frequency_placeholder')}
                                    className="text-xs border border-slate-300 dark:border-slate-600 rounded p-1 w-32 dark:bg-slate-700 text-slate-800 dark:text-slate-100"
                                    value={editForm.frequency || ''}
                                    onChange={(e) => handleChange('frequency', e.target.value)}
                                  />
                                ) : (
                                  proc.frequency !== 'Diario' && (
                                    <div className="flex items-center gap-1 text-xs font-medium text-purple-600 dark:text-purple-400 bg-purple-50 dark:bg-purple-900/20 px-2.5 py-1 rounded-full border border-purple-100 dark:border-purple-800/30">
                                      <Calendar className="w-3 h-3" />
                                      {proc.frequency}
                                    </div>
                                  )
                                )}
                                {isEditing ? (
                                  <select
                                    className="text-xs border border-slate-300 dark:border-slate-600 rounded p-1 w-28 dark:bg-slate-700 text-slate-800 dark:text-slate-100"
                                    value={editForm.store_model || 'AMBOS'}
                                    onChange={(e) => handleChange('store_model', e.target.value)}
                                  >
                                    <option value="AMBOS">{t('procedures.store_model.all')}</option>
                                    <option value="REGULAR">{t('procedures.store_model.regular')}</option>
                                    <option value="DRIVE_THRU">{t('procedures.store_model.drive_thru')}</option>
                                  </select>
                                ) : (
                                  proc.store_model && proc.store_model !== 'AMBOS' && (
                                    <div className="flex items-center gap-1 text-xs font-medium text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-900/20 px-2.5 py-1 rounded-full border border-emerald-100 dark:border-emerald-800/30">
                                      {proc.store_model === 'DRIVE_THRU' ? <Car className="w-3 h-3" /> : <Building2 className="w-3 h-3" />}
                                      {proc.store_model === 'DRIVE_THRU' ? 'Drive-Thru' : 'Regular'}
                                    </div>
                                  )
                                )}
                                {isEditing ? (
                                  <select
                                    className="text-xs border border-slate-300 dark:border-slate-600 rounded p-1 w-28 dark:bg-slate-700 text-slate-800 dark:text-slate-100"
                                    value={editForm.shift || 'AMBOS'}
                                    onChange={(e) => handleChange('shift', e.target.value)}
                                  >
                                    <option value="AMBOS">{t('procedures.shift.both')}</option>
                                    <option value="AM">{t('procedures.shift.am')}</option>
                                    <option value="PM">{t('procedures.shift.pm')}</option>
                                  </select>
                                ) : (
                                  proc.shift && proc.shift !== 'AMBOS' ? (
                                    <div className={`flex items-center gap-1 text-xs font-medium px-2.5 py-1 rounded-full border ${
                                      proc.shift === 'AM'
                                        ? 'text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/20 border-amber-100 dark:border-amber-800/30'
                                        : 'text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-900/20 border-indigo-100 dark:border-indigo-800/30'
                                    }`}>
                                      {proc.shift === 'AM' ? '🌅 AM' : '🌙 PM'}
                                    </div>
                                  ) : (
                                    <div className="flex items-center gap-1 text-xs font-medium text-slate-600 dark:text-slate-400 bg-slate-50 dark:bg-slate-900/20 px-2.5 py-1 rounded-full border border-slate-100 dark:border-slate-800/30">
                                      🔄 {t('procedures.shift.both')}
                                    </div>
                                  )
                                )}
                              </div>
                            </div>
                          </div>

                          {/* Audit Info */}
                          {(proc.updated_by_name || proc.created_by_name) && !isEditing && (
                            <div className="px-3 sm:px-5 pb-1.5 pt-0">
                              <p className="text-[10px] text-slate-400 dark:text-slate-500 italic">
                                {proc.updated_by_name && proc.updated_at && proc.updated_at !== proc.created_at
                                  ? `✏️ ${t('procedures.audit.updated_by')} ${proc.updated_by_name} · ${new Date(proc.updated_at).toLocaleDateString()}`
                                  : proc.created_by_name
                                    ? `📝 ${t('procedures.audit.created_by')} ${proc.created_by_name} · ${proc.created_at ? new Date(proc.created_at).toLocaleDateString() : ''}`
                                    : ''
                                }
                              </p>
                            </div>
                          )}

                          {/* Expandable Details */}
                          <AnimatePresence>
                            {(expandedId === proc.id || isEditing) && (
                              <motion.div
                                initial={{ height: 0, opacity: 0 }}
                                animate={{ height: 'auto', opacity: 1 }}
                                exit={{ height: 0, opacity: 0 }}
                                transition={{ duration: 0.2 }}
                              >
                                <div className="px-3 sm:px-5 pb-4 sm:pb-5 pt-0">
                                  <div className="h-px w-full bg-slate-100 dark:bg-slate-700/50 mb-3 sm:mb-4"></div>
                                  <div className="bg-orange-50/50 dark:bg-orange-900/10 rounded-xl p-3 sm:p-4 border border-orange-100/50 dark:border-orange-500/10">
                                    <h4 className="text-xs font-bold uppercase tracking-wider text-orange-600/80 dark:text-orange-500/80 mb-2 flex items-center gap-1.5">
                                      <PlayCircle className="w-3.5 h-3.5" />
                                      {t('procedures.details_title')}
                                    </h4>
                                    
                                    {isEditing ? (
                                      <textarea 
                                        className="w-full text-sm border border-slate-300 dark:border-slate-600 rounded p-2 dark:bg-slate-700 text-slate-800 dark:text-slate-100 min-h-[80px]"
                                        placeholder={t('procedures.edit_description_placeholder')}
                                        value={editForm.description || ''}
                                        onChange={(e) => handleChange('description', e.target.value)}
                                      />
                                    ) : (
                                      <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                                        {sanitizeUnsafeProcedureDescription(proc.description) || t('procedures.no_description')}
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
                  })}
                </Reorder.Group>
              </motion.div>
            );
          })
          })()
        )}
      </div>

      {/* ══════ Floating Action Button ══════ */}
      {isAdmin && !isCreating && (
        <button
          onClick={() => { 
            setIsCreating(true); 
            // Heredar el modelo de tienda del filtro activo
            setCreateForm(prev => ({ ...EMPTY_FORM, store_model: filterModel !== 'Todos' ? filterModel : 'AMBOS' }));
            window.scrollTo({ top: 0, behavior: 'smooth' }); 
          }}
          className="fixed bottom-36 sm:bottom-24 right-4 sm:right-6 z-50 flex items-center gap-2 px-4 sm:px-5 py-3 sm:py-3.5 bg-gradient-to-r from-green-500 to-emerald-600 text-white rounded-2xl text-xs sm:text-sm font-bold shadow-[0_8px_30px_rgb(34,197,94,0.35)] hover:shadow-[0_8px_40px_rgb(34,197,94,0.5)] transition-all hover:scale-105 active:scale-95"
        >
          <Plus className="w-5 h-5" />
          {t('procedures.form.new_activity')}
        </button>
      )}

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
                  <Printer size={20} className="text-orange-500" />
                  {t('procedures.print_modal.title')}
                </h2>
                <div className="flex gap-2">
                  <button
                    onClick={() => {
                      const iframe = document.getElementById('procedures-print-frame') as HTMLIFrameElement;
                      if (iframe && iframe.contentWindow) {
                        iframe.contentWindow.focus();
                        iframe.contentWindow.print();
                      }
                    }}
                    className="bg-gradient-to-r from-orange-500 to-red-500 hover:from-orange-600 hover:to-red-600 text-white px-3 sm:px-4 py-2 rounded-xl font-bold text-xs transition-all flex items-center gap-1.5 shadow-md shadow-orange-500/20"
                  >
                    <Printer size={15} /> {t('procedures.print_modal.print')}
                  </button>
                  <button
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
                  src={`/procedimientos/imprimir?shift=${encodeURIComponent(filterShift)}&day=${encodeURIComponent(filterDay)}&model=${encodeURIComponent(filterModel)}`}
                  className="w-full h-full border-0 block"
                  title="Print Preview"
                />
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <style dangerouslySetInnerHTML={{ __html: `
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
      `}} />
    </div>
  );
}
