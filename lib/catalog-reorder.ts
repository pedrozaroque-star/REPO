/**
 * @module catalog-reorder
 * @description Motor puro y determinista de ordenamiento y reubicación de actividades en Paso 1
 *              (Catálogo de Procedimientos `operating_procedures`) para Tacos Gavilan.
 * @businessRules
 * - El día laboral corre de 6:00 AM (`360`) a 5:59 AM del día siguiente (`1799`); horas sin definir van al final (`9999`).
 * - Todo el sistema (`ProceduresTimeline`, `ChecklistMode`, `/procedimientos/imprimir`, `resolveStationActivities`) ordena por
 *   `(businessMinutes(start_time), overrides.order_index)`.
 * - Al mover una actividad a una nueva posición (por arrastre, flechas ▲/▼ o selector de posición/categoría):
 *   1. Si su `start_time` ya queda dentro del rango de sus nuevos vecinos (`prevTime <= time <= nextTime`), conserva su hora intacta.
 *   2. Si cruzó un bloque horario (`time < prevTime` o `time > nextTime`), ajusta su `start_time` al vecino más cercano con el
 *      cambio mínimo posible (`prev.start_time` al bajar, `next.start_time` al subir) para que NUNCA regrese a su lugar anterior ("snap-back").
 *   3. Cuando hay filtros o búsqueda activos, inserta la actividad junto a su nuevo vecino visible dentro de la sección completa,
 *      preservando intacto el orden relativo y las horas de las actividades ocultas por el filtro.
 *   4. Genera el diff mínimo (`batchItems`) y una fotografía exacta de reversión (`undoItems`) para Deshacer en 1 clic.
 * @dataFlow
 * - Consumido por `components/procedimientos/ProceduresTimeline.tsx` y validado por pruebas unitarias/runtime.
 * @notes
 * - Totalmente libre de efectos secundarios (pure functions), seguro en cliente y servidor.
 */

export type CatalogShiftType = 'Apertura' | 'Regular' | 'Cierre';

export const CATALOG_SHIFT_ORDER: CatalogShiftType[] = ['Apertura', 'Regular', 'Cierre'];

export const DEFAULT_SHIFT_START_TIME: Record<CatalogShiftType, string> = {
  Apertura: '06:00:00',
  Regular: '11:00:00',
  Cierre: '22:00:00',
};

export interface CatalogProcedureLike {
  id: string;
  start_time: string | null;
  shift_type: string;
  activity: string;
  overrides?: Record<string, any> | null;
}

export interface ReorderBatchItemPayload {
  id: string;
  order_index: number;
  start_time?: string | null;
  shift_type?: CatalogShiftType;
}

export interface CatalogMovePlan<T extends CatalogProcedureLike> {
  nextProcedures: T[];
  batchItems: ReorderBatchItemPayload[];
  undoItems: ReorderBatchItemPayload[];
  movedId: string;
  movedTitle: string;
  fromShiftType: string;
  toShiftType: CatalogShiftType;
  targetPosition1Based: number;
  previousStartTime: string | null;
  newStartTime: string | null;
  timeAdjusted: boolean;
  categoryChanged: boolean;
  changed: boolean;
}

/**
 * Convierte un `HH:MM` o `HH:MM:SS` a minutos del día laboral Tacos Gavilan (6:00 AM = 360 .. 5:59 AM = 1799).
 * Valores vacíos o inválidos retornan `9999` para ordenarse al final de su categoría.
 */
export function getCatalogBusinessSortMinutes(timeStr?: string | null): number {
  if (!timeStr) return 9999;
  const parts = String(timeStr).trim().split(':');
  if (parts.length < 2) return 9999;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (!Number.isFinite(h) || !Number.isFinite(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return 9999;
  }
  const effectiveHour = h >= 6 ? h : h + 24;
  return effectiveHour * 60 + m;
}

/**
 * Lee `overrides.order_index` de manera segura. Si no está definido, usa `9999` para desempatar
 * detrás de elementos ya secuenciados sin romper estabilidad.
 */
export function getProcedureOrderIndex(proc: CatalogProcedureLike): number {
  const raw = proc.overrides?.order_index;
  if (raw === null || raw === undefined || raw === '') return 9999;
  const num = Number(raw);
  return Number.isFinite(num) ? num : 9999;
}

/**
 * Ordenamiento determinista canónico del catálogo:
 * 1) Hora del día laboral (6:00 AM → 5:59 AM)
 * 2) `overrides.order_index`
 * 3) `id` (desempate determinista para cero saltos en React/Framer Motion)
 */
export function sortCatalogProcedures<T extends CatalogProcedureLike>(data: T[]): T[] {
  return [...data].sort((a, b) => {
    const timeDiff =
      getCatalogBusinessSortMinutes(a.start_time) -
      getCatalogBusinessSortMinutes(b.start_time);
    if (timeDiff !== 0) return timeDiff;

    const orderDiff = getProcedureOrderIndex(a) - getProcedureOrderIndex(b);
    if (orderDiff !== 0) return orderDiff;

    return String(a.id).localeCompare(String(b.id));
  });
}

function normalizeTimeValue(timeStr?: string | null): string | null {
  if (!timeStr || !String(timeStr).trim()) return null;
  const trimmed = String(timeStr).trim();
  if (/^\d{2}:\d{2}$/.test(trimmed)) return `${trimmed}:00`;
  return trimmed;
}

/**
 * Calcula la hora de inicio necesaria para que la tarjeta movida quede firmemente en
 * `[prevItem, movedItem, nextItem]` sin hacer snap-back al ordenar por `(start_time, order_index)`.
 *
 * Propiedad matemática:
 * Como `prevMin <= nextMin` en la lista ordenada previa,
 * - Si `movedMin < prevMin` (bajó después de un horario posterior) → adopta `prev.start_time` (ajuste mínimo hacia adelante).
 * - Si `movedMin > nextMin` (subió antes de un horario anterior) → adopta `next.start_time` (ajuste mínimo hacia atrás).
 * - Si `prevMin <= movedMin <= nextMin` → conserva su hora intacta.
 */
export function resolveClampedStartTime(
  currentStartTime: string | null,
  prevItem: CatalogProcedureLike | undefined,
  nextItem: CatalogProcedureLike | undefined,
  targetShiftType: CatalogShiftType
): string | null {
  const normCurrent = normalizeTimeValue(currentStartTime);
  const movedMin = getCatalogBusinessSortMinutes(normCurrent);

  const prevTime = prevItem ? normalizeTimeValue(prevItem.start_time) : null;
  const nextTime = nextItem ? normalizeTimeValue(nextItem.start_time) : null;
  const prevMin = prevItem ? getCatalogBusinessSortMinutes(prevTime) : -Infinity;
  const nextMin = nextItem ? getCatalogBusinessSortMinutes(nextTime) : Infinity;

  if (!prevItem && !nextItem) {
    return normCurrent ?? DEFAULT_SHIFT_START_TIME[targetShiftType];
  }

  if (movedMin > nextMin && nextTime !== null) {
    return nextTime;
  }

  if (movedMin < prevMin && prevTime !== null) {
    return prevTime;
  }

  // Caso especial: `prevItem` tiene hora nula (9999) y movemos un ítem con hora detrás de él
  if (movedMin < prevMin && prevTime === null) {
    return null;
  }

  return normCurrent;
}

/**
 * Calcula el plan completo para mover `movedId` a `(targetShiftType, targetIndexInFullSection)`
 * donde `targetIndexInFullSection` es la posición 0-based deseada en la sección destino
 * (excluyendo temporalmente `movedId` si ya pertenecía a esa misma sección).
 */
export function computeMoveProcedurePlan<T extends CatalogProcedureLike>(
  allProcedures: T[],
  movedId: string,
  targetShiftType: CatalogShiftType,
  targetIndexInFullSection: number
): CatalogMovePlan<T> {
  const sortedAll = sortCatalogProcedures(allProcedures);
  const movedOriginal = sortedAll.find((p) => p.id === movedId);

  if (!movedOriginal) {
    return {
      nextProcedures: sortedAll,
      batchItems: [],
      undoItems: [],
      movedId,
      movedTitle: '',
      fromShiftType: targetShiftType,
      toShiftType: targetShiftType,
      targetPosition1Based: 1,
      previousStartTime: null,
      newStartTime: null,
      timeAdjusted: false,
      categoryChanged: false,
      changed: false,
    };
  }

  const fromShiftType = movedOriginal.shift_type as CatalogShiftType;
  const categoryChanged = fromShiftType !== targetShiftType;

  // Secciones completas ordenadas SIN el elemento movido
  const sourceWithoutMoved = sortedAll.filter(
    (p) => p.shift_type === fromShiftType && p.id !== movedId
  );
  const targetWithoutMoved = categoryChanged
    ? sortedAll.filter((p) => p.shift_type === targetShiftType && p.id !== movedId)
    : sourceWithoutMoved;

  const clampedIndex = Math.max(
    0,
    Math.min(targetIndexInFullSection, targetWithoutMoved.length)
  );

  const prevItem = clampedIndex > 0 ? targetWithoutMoved[clampedIndex - 1] : undefined;
  const nextItem =
    clampedIndex < targetWithoutMoved.length
      ? targetWithoutMoved[clampedIndex]
      : undefined;

  const previousStartTime = normalizeTimeValue(movedOriginal.start_time);
  const newStartTime = resolveClampedStartTime(
    previousStartTime,
    prevItem,
    nextItem,
    targetShiftType
  );
  const timeAdjusted = previousStartTime !== newStartTime;

  const updatedMoved: T = {
    ...movedOriginal,
    shift_type: targetShiftType,
    start_time: newStartTime,
  };

  const nextTargetSection: T[] = [
    ...targetWithoutMoved.slice(0, clampedIndex),
    updatedMoved,
    ...targetWithoutMoved.slice(clampedIndex),
  ].map((item, idx) => ({
    ...item,
    overrides: { ...(item.overrides || {}), order_index: idx },
  }));

  const nextSourceSection: T[] = categoryChanged
    ? sourceWithoutMoved.map((item, idx) => ({
        ...item,
        overrides: { ...(item.overrides || {}), order_index: idx },
      }))
    : [];

  const updatedMap = new Map<string, T>();
  for (const item of nextTargetSection) updatedMap.set(item.id, item);
  for (const item of nextSourceSection) updatedMap.set(item.id, item);

  // Construir diff mínimo (solo filas cuya order_index, start_time o shift_type cambió)
  // y snapshot exacto de Undo para restaurar 100% el estado anterior en 1 clic
  const originalById = new Map(sortedAll.map((p) => [p.id, p]));
  const batchItems: ReorderBatchItemPayload[] = [];
  const undoItems: ReorderBatchItemPayload[] = [];

  for (const [id, nextItemObj] of updatedMap.entries()) {
    const orig = originalById.get(id);
    if (!orig) continue;

    const origOrderRaw = orig.overrides?.order_index;
    const origOrderNum =
      origOrderRaw !== null && origOrderRaw !== undefined && Number.isFinite(Number(origOrderRaw))
        ? Number(origOrderRaw)
        : null;
    const nextOrderNum = Number(nextItemObj.overrides?.order_index ?? 0);

    const origTime = normalizeTimeValue(orig.start_time);
    const nextTime = normalizeTimeValue(nextItemObj.start_time);

    const orderChanged = origOrderNum !== nextOrderNum;
    const itemTimeChanged = origTime !== nextTime;
    const itemShiftChanged = orig.shift_type !== nextItemObj.shift_type;

    if (orderChanged || itemTimeChanged || itemShiftChanged) {
      const payload: ReorderBatchItemPayload = {
        id,
        order_index: nextOrderNum,
      };
      if (itemTimeChanged) payload.start_time = nextTime;
      if (itemShiftChanged) payload.shift_type = nextItemObj.shift_type as CatalogShiftType;
      batchItems.push(payload);

      // Para Undo: si orig no tenía order_index explícito, usar su índice posicional original en su sección
      const origSection = sortedAll.filter((p) => p.shift_type === orig.shift_type);
      const fallbackOrigIdx = Math.max(
        0,
        origSection.findIndex((p) => p.id === id)
      );
      const undoPayload: ReorderBatchItemPayload = {
        id,
        order_index: origOrderNum !== null ? origOrderNum : fallbackOrigIdx,
      };
      if (itemTimeChanged) undoPayload.start_time = origTime;
      if (itemShiftChanged) undoPayload.shift_type = orig.shift_type as CatalogShiftType;
      undoItems.push(undoPayload);
    }
  }

  const nextProcedures = sortCatalogProcedures(
    sortedAll.map((p) => updatedMap.get(p.id) || p)
  );

  // Verificar si realmente cambió el orden visual o los metadatos de la sección
  const originalTargetIds = sortedAll
    .filter((p) => p.shift_type === targetShiftType)
    .map((p) => p.id);
  const finalTargetIds = nextProcedures
    .filter((p) => p.shift_type === targetShiftType)
    .map((p) => p.id);
  const orderActuallyChanged =
    categoryChanged ||
    timeAdjusted ||
    originalTargetIds.length !== finalTargetIds.length ||
    originalTargetIds.some((id, i) => finalTargetIds[i] !== id);

  return {
    nextProcedures,
    batchItems: orderActuallyChanged ? batchItems : [],
    undoItems: orderActuallyChanged ? undoItems : [],
    movedId,
    movedTitle: movedOriginal.activity,
    fromShiftType,
    toShiftType: targetShiftType,
    targetPosition1Based: clampedIndex + 1,
    previousStartTime,
    newStartTime,
    timeAdjusted,
    categoryChanged,
    changed: orderActuallyChanged && batchItems.length > 0,
  };
}

/**
 * Traduce un reordenamiento visual (incluso con filtros o búsqueda activos) al índice exacto
 * dentro de la sección completa `shiftType`, colocando `draggedId` inmediatamente antes/después
 * de su nuevo vecino visible sin alterar ni sobrescribir las actividades ocultas.
 *
 * Dirección con filtros activos:
 * - Si el elemento se movió hacia ARRIBA (o quedó en posición 0 visible), se ancla justo ANTES
 *   de `nextVisibleId` para evitar saltar por encima de elementos ocultos y alterar innecesariamente su hora.
 * - Si se movió hacia ABAJO, se ancla justo DESPUÉS de `prevVisibleId`.
 */
export function computeDragReorderPlan<T extends CatalogProcedureLike>(
  allProcedures: T[],
  shiftType: CatalogShiftType,
  newVisibleIds: string[],
  draggedId: string,
  previousVisibleIds?: string[]
): CatalogMovePlan<T> {
  const sortedAll = sortCatalogProcedures(allProcedures);
  const fullSection = sortedAll.filter((p) => p.shift_type === shiftType);
  const fullSectionWithoutDragged = fullSection.filter((p) => p.id !== draggedId);

  const visibleIdx = newVisibleIds.indexOf(draggedId);
  if (visibleIdx === -1) {
    return computeMoveProcedurePlan(sortedAll, draggedId, shiftType, 0);
  }

  const nextVisibleId = newVisibleIds[visibleIdx + 1];
  const prevVisibleId = visibleIdx > 0 ? newVisibleIds[visibleIdx - 1] : undefined;

  let movedUp = visibleIdx === 0;
  if (!movedUp && nextVisibleId) {
    if (Array.isArray(previousVisibleIds) && previousVisibleIds.length > 0) {
      const prevVisibleIdx = previousVisibleIds.indexOf(draggedId);
      if (prevVisibleIdx !== -1 && visibleIdx < prevVisibleIdx) {
        movedUp = true;
      }
    } else {
      const oldFullIdx = fullSection.findIndex((p) => p.id === draggedId);
      const nextOldFullIdx = fullSection.findIndex((p) => p.id === nextVisibleId);
      if (oldFullIdx !== -1 && nextOldFullIdx !== -1 && nextOldFullIdx < oldFullIdx) {
        movedUp = true;
      }
    }
  }

  let targetFullIndex: number;
  if (movedUp && nextVisibleId) {
    // Movido hacia arriba (o al tope visible): insertar justo ANTES del siguiente elemento visible
    const nextIdx = fullSectionWithoutDragged.findIndex((p) => p.id === nextVisibleId);
    targetFullIndex = nextIdx >= 0 ? nextIdx : 0;
  } else if (visibleIdx === 0) {
    targetFullIndex = 0;
  } else if (prevVisibleId) {
    // Movido hacia abajo: insertar justo DESPUÉS del elemento visible anterior
    const prevIdx = fullSectionWithoutDragged.findIndex((p) => p.id === prevVisibleId);
    targetFullIndex = prevIdx >= 0 ? prevIdx + 1 : fullSectionWithoutDragged.length;
  } else {
    targetFullIndex = 0;
  }

  return computeMoveProcedurePlan(sortedAll, draggedId, shiftType, targetFullIndex);
}
