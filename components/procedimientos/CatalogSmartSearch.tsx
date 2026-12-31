'use client';

/**
 * @module CatalogSmartSearch
 * @description Buscador inteligente superior (sticky en desktop) para el Catálogo de Actividades (Paso 1 de /actividades).
 *              Ofrece resultados instantáneos rankeados al escribir (multi-palabra, sin acentos, tolerante a errores de dedo,
 *              por nombre, nombre anterior, puesto, hora o "Todo el día"), navegación por teclado (`/` o `Ctrl+K`, `↑/↓`, `Enter`, `Esc`),
 *              salto directo con resaltado a la actividad (limpiando filtros conflictivos si es necesario), y accesos directos
 *              para Duplicar o Editar al instante.
 * @businessRules
 * - Búsqueda 100% en memoria sobre el catálogo ya cargado (0 consultas a Supabase / protección `ci_small`).
 * - Respeta `canEditCatalog`: los accesos rápidos Duplicar y Editar solo se muestran a Admin, Supervisor y Manager.
 * - Estética limpia nativa SM TEG (superficie blanca, acentos Rojo Gavilán `#DA291C`, soporte `dark:*`).
 * @dataFlow
 * - Recibe `procedures`, `positionsByActivityId`, `visibleIdSet`, `sectionPositionById` y callbacks desde `ProceduresTimeline`.
 * @notes
 * - Totalmente bilingüe vía `t('procedures.smart_search.*')`.
 */

import React, { useState, useRef, useEffect, useMemo } from 'react';
import {
  Search,
  X,
  Clock,
  Building2,
  CornerDownLeft,
  Copy,
  Edit2,
  Filter,
} from 'lucide-react';
import {
  CatalogProcedure,
  formatTimeString12h,
} from '@/components/procedimientos/TimelineProcedureItem';
import {
  SmartCatalogSearchResult,
  normalizeSearchStr,
} from '@/lib/catalog-search';

const SHIFT_ICONS: Record<string, string> = {
  Apertura: '🌅',
  Regular: '☀️',
  Cierre: '🌙',
};

const QUICK_CHIPS = [
  'Todo el día',
  'Salsa Bar',
  'Ventana 1',
  'Plancha',
  'Baños',
  'Caja',
  'Cierre',
];

interface CatalogSmartSearchProps {
  query: string;
  onQueryChange: (next: string) => void;
  smartResults: SmartCatalogSearchResult<CatalogProcedure>[];
  visibleIdSet: Set<string>;
  sectionPositionById: Map<string, number>;
  shiftLabels: Record<string, string>;
  totalProcedures: number;
  canEditCatalog: boolean;
  t: (key: string) => string;
  onJumpToProcedure: (proc: CatalogProcedure, hiddenByFilter: boolean) => void;
  onDuplicateProcedure: (proc: CatalogProcedure, e: React.MouseEvent) => void;
  onEditProcedure: (proc: CatalogProcedure, e: React.MouseEvent) => void;
  onClearFilters: () => void;
}

/**
 * Resalta suavemente los tokens buscados dentro de un texto sin usar `dangerouslySetInnerHTML`.
 */
function HighlightedTitle({ text, query }: { text: string; query: string }) {
  const tokens = useMemo(
    () =>
      normalizeSearchStr(query)
        .split(' ')
        .filter((tok) => tok.length >= 2),
    [query]
  );

  if (!text || tokens.length === 0) return <>{text}</>;

  // Encontrar rangos de coincidencia insensibles a acentos
  const normChars: { origIdx: number; normChar: string }[] = [];
  for (let i = 0; i < text.length; i++) {
    const stripped = text[i]
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    for (const ch of stripped) {
      normChars.push({ origIdx: i, normChar: ch });
    }
  }
  const normStr = normChars.map((c) => c.normChar).join('');
  const mask = new Array<boolean>(text.length).fill(false);

  for (const tok of tokens) {
    let start = 0;
    while (start < normStr.length) {
      const idx = normStr.indexOf(tok, start);
      if (idx === -1) break;
      for (let k = idx; k < idx + tok.length && k < normChars.length; k++) {
        mask[normChars[k].origIdx] = true;
      }
      start = idx + tok.length;
    }
  }

  const segments: { str: string; hi: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const hi = mask[i];
    const last = segments[segments.length - 1];
    if (last && last.hi === hi) {
      last.str += text[i];
    } else {
      segments.push({ str: text[i], hi });
    }
  }

  return (
    <>
      {segments.map((seg, i) =>
        seg.hi ? (
          <mark
            key={i}
            className="bg-amber-200/80 dark:bg-amber-500/30 text-slate-950 dark:text-amber-100 rounded px-0.5 font-extrabold"
          >
            {seg.str}
          </mark>
        ) : (
          <React.Fragment key={i}>{seg.str}</React.Fragment>
        )
      )}
    </>
  );
}

export default function CatalogSmartSearch({
  query,
  onQueryChange,
  smartResults,
  visibleIdSet,
  sectionPositionById,
  shiftLabels,
  totalProcedures,
  canEditCatalog,
  t,
  onJumpToProcedure,
  onDuplicateProcedure,
  onEditProcedure,
  onClearFilters,
}: CatalogSmartSearchProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const hasQuery = query.trim().length > 0;
  const topResults = useMemo(() => smartResults.slice(0, 10), [smartResults]);

  const hiddenMatchCount = useMemo(() => {
    if (!hasQuery) return 0;
    return smartResults.filter((r) => !visibleIdSet.has(r.proc.id)).length;
  }, [hasQuery, smartResults, visibleIdSet]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  // Cerrar dropdown al hacer clic fuera
  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, []);

  // Atajo global `/` o `Ctrl+K` / `⌘K` para ir de inmediato al buscador superior
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTypingInField =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
        setIsOpen(true);
        return;
      }

      if (e.key === '/' && !isTypingInField) {
        e.preventDefault();
        inputRef.current?.focus();
        setIsOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleSelectResult = (item: SmartCatalogSearchResult<CatalogProcedure>) => {
    const hidden = !visibleIdSet.has(item.proc.id);
    setIsOpen(false);
    onJumpToProcedure(item.proc, hidden);
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      setIsOpen(false);
      inputRef.current?.blur();
      return;
    }
    if (!hasQuery || topResults.length === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setIsOpen(true);
      setActiveIndex((prev) => (prev + 1) % topResults.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setIsOpen(true);
      setActiveIndex((prev) => (prev - 1 + topResults.length) % topResults.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = topResults[activeIndex] || topResults[0];
      if (target) handleSelectResult(target);
    }
  };

  return (
    <div
      ref={containerRef}
      className="relative lg:sticky lg:top-[114px] z-30 mb-4 sm:mb-5"
    >
      {/* Barra principal del buscador inteligente */}
      <div className="rounded-2xl bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border-2 border-slate-200 dark:border-slate-700 focus-within:border-[#DA291C] dark:focus-within:border-[#DA291C] shadow-sm transition-all">
        <div className="flex items-center gap-2.5 px-3 sm:px-4 py-2.5 sm:py-3">
          <div className="w-8 h-8 rounded-xl bg-red-50 dark:bg-red-950/40 text-[#DA291C] border border-red-200/80 dark:border-red-900/50 flex items-center justify-center flex-shrink-0">
            <Search className="w-4 h-4" />
          </div>

          <input
            ref={inputRef}
            type="text"
            value={query}
            onFocus={() => setIsOpen(true)}
            onChange={(e) => {
              onQueryChange(e.target.value);
              setIsOpen(true);
            }}
            onKeyDown={handleInputKeyDown}
            placeholder={t('procedures.smart_search.placeholder')}
            className="flex-1 min-w-0 bg-transparent text-sm sm:text-base font-medium text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 outline-none"
          />

          {hasQuery ? (
            <div className="flex items-center gap-1.5 flex-shrink-0">
              <span className="hidden sm:inline-flex items-center px-2.5 py-1 rounded-lg text-xs font-bold bg-red-50 dark:bg-red-950/40 text-[#DA291C] dark:text-red-300 border border-red-200/70 dark:border-red-900/50">
                {t('procedures.smart_search.results_count').replace(
                  '{count}',
                  String(smartResults.length)
                )}
              </span>
              <button
                type="button"
                onClick={() => {
                  onQueryChange('');
                  inputRef.current?.focus();
                }}
                title={t('procedures.clear_search')}
                className="p-1.5 rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          ) : (
            <div className="hidden md:flex items-center gap-1.5 flex-shrink-0 text-[11px] font-semibold text-slate-400 dark:text-slate-500">
              <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
                {totalProcedures}
              </span>
              <kbd className="px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 font-mono text-[10px]">
                /
              </kbd>
            </div>
          )}
        </div>

        {/* Chips rápidos cuando no hay texto escrito */}
        {!hasQuery && (
          <div className="px-3 sm:px-4 pb-2.5 pt-0 flex items-center gap-1.5 overflow-x-auto scrollbar-hide">
            <span className="text-[11px] font-semibold text-slate-400 dark:text-slate-500 whitespace-nowrap mr-0.5">
              {t('procedures.smart_search.quick_label')}
            </span>
            {QUICK_CHIPS.map((chip) => (
              <button
                key={chip}
                type="button"
                onClick={() => {
                  onQueryChange(chip);
                  setIsOpen(true);
                  inputRef.current?.focus();
                }}
                className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-red-50 hover:text-[#DA291C] dark:hover:bg-red-950/40 dark:hover:text-red-300 border border-slate-200/80 dark:border-slate-700/70 transition-colors whitespace-nowrap"
              >
                {chip}
              </button>
            ))}
          </div>
        )}

        {/* Aviso si los filtros activos están ocultando coincidencias */}
        {hasQuery && hiddenMatchCount > 0 && (
          <div className="px-3 sm:px-4 py-2 border-t border-amber-200/80 dark:border-amber-900/50 bg-amber-50/80 dark:bg-amber-950/30 rounded-b-2xl flex items-center justify-between gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-amber-900 dark:text-amber-200">
              <Filter className="w-3.5 h-3.5 text-amber-600 flex-shrink-0" />
              {t('procedures.smart_search.hidden_by_filters_hint').replace(
                '{count}',
                String(hiddenMatchCount)
              )}
            </span>
            <button
              type="button"
              onClick={onClearFilters}
              className="px-2.5 py-1 rounded-lg font-bold bg-[#DA291C] hover:bg-[#b82116] text-white transition-colors whitespace-nowrap"
            >
              {t('procedures.smart_search.show_all_matches')}
            </button>
          </div>
        )}
      </div>

      {/* Dropdown instantáneo de resultados */}
      {isOpen && hasQuery && (
        <div className="absolute left-0 right-0 mt-2 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl overflow-hidden z-40">
          {topResults.length === 0 ? (
            <div className="px-4 py-8 text-center text-sm text-slate-500 dark:text-slate-400">
              {t('procedures.smart_search.no_results').replace('{query}', query.trim())}
            </div>
          ) : (
            <>
              <div className="max-h-[380px] overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
                {topResults.map((item, idx) => {
                  const { proc, matchedField, matchedPreviousTitle, positions } = item;
                  const isSelected = idx === activeIndex;
                  const isHidden = !visibleIdSet.has(proc.id);
                  const secPos = sectionPositionById.get(proc.id);
                  const timeLabel = proc.start_time
                    ? formatTimeString12h(proc.start_time)
                    : t('procedures.form.all_day');

                  return (
                    <div
                      key={proc.id}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => handleSelectResult(item)}
                      className={`px-3 sm:px-4 py-2.5 sm:py-3 cursor-pointer transition-colors flex items-start justify-between gap-3 ${
                        isSelected
                          ? 'bg-red-50/70 dark:bg-red-950/30'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-800/60'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm leading-none flex-shrink-0">
                            {SHIFT_ICONS[proc.shift_type] || '📋'}
                          </span>
                          {secPos && (
                            <span className="text-[11px] font-extrabold px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                              #{secPos}
                            </span>
                          )}
                          <span className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white leading-snug">
                            <HighlightedTitle text={proc.activity} query={query} />
                          </span>
                          {isHidden && (
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
                              {t('procedures.smart_search.in_other_filter')}
                            </span>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                          <span
                            className={`inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-md ${
                              proc.start_time
                                ? 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                                : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200/70 dark:border-amber-800/50'
                            }`}
                          >
                            <Clock className="w-3 h-3" />
                            {timeLabel}
                          </span>

                          <span className="text-[11px] font-semibold px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                            {shiftLabels[proc.shift_type] || proc.shift_type}
                          </span>

                          {positions.slice(0, 3).map((pos) => (
                            <span
                              key={pos}
                              className="inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-md bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200/60 dark:border-indigo-800/50"
                            >
                              <Building2 className="w-2.5 h-2.5" />
                              {pos}
                            </span>
                          ))}
                          {positions.length > 3 && (
                            <span className="text-[10px] font-bold text-indigo-600 dark:text-indigo-400">
                              +{positions.length - 3}
                            </span>
                          )}

                          {matchedField === 'previous_title' && matchedPreviousTitle && (
                            <span className="text-[10px] font-medium text-slate-500 dark:text-slate-400 italic truncate max-w-[260px]">
                              {t('procedures.smart_search.matched_previous')}: &ldquo;{matchedPreviousTitle}&rdquo;
                            </span>
                          )}
                          {matchedField === 'description' && proc.description && (
                            <span className="text-[10px] font-medium text-slate-500 dark:text-slate-400 truncate max-w-[260px]">
                              {t('procedures.smart_search.matched_description')}: {proc.description}
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Acciones rápidas directas desde el dropdown */}
                      <div
                        className="flex items-center gap-1 flex-shrink-0 pt-0.5"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {canEditCatalog && (
                          <>
                            <button
                              type="button"
                              onClick={(e) => {
                                setIsOpen(false);
                                onDuplicateProcedure(proc, e);
                              }}
                              title={t('procedures.actions.duplicate')}
                              className="p-1.5 rounded-lg text-slate-400 hover:text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 transition-colors"
                            >
                              <Copy className="w-4 h-4" />
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                setIsOpen(false);
                                onJumpToProcedure(proc, isHidden);
                                onEditProcedure(proc, e);
                              }}
                              title={t('procedures.actions.edit')}
                              className="p-1.5 rounded-lg text-slate-400 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950/40 transition-colors"
                            >
                              <Edit2 className="w-4 h-4" />
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          onClick={() => handleSelectResult(item)}
                          title={t('procedures.smart_search.jump_to')}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-[#DA291C] hover:bg-red-50 dark:hover:bg-red-950/40 transition-colors"
                        >
                          <CornerDownLeft className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="px-3 sm:px-4 py-2 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-200/80 dark:border-slate-800 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                <span className="font-semibold">
                  {t('procedures.smart_search.results_count').replace(
                    '{count}',
                    String(smartResults.length)
                  )}
                </span>
                <span>↑↓ · Enter · {t('procedures.smart_search.shortcut_hint')}</span>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
