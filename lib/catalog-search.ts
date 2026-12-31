/**
 * @module catalog-search
 * @description Motor de búsqueda inteligente 100% en memoria para el Catálogo de Actividades (Paso 1 de /actividades).
 *              Soporta búsqueda multi-palabra en cualquier orden, insensible a acentos/mayúsculas, palabras pegadas o
 *              separadas ("salsabar" ↔ "salsa bar", "drivethru" ↔ "drive-thru"), tolerancia a errores de dedo (Levenshtein),
 *              títulos históricos (`previous_activity_titles`), puestos mapeados, horarios ("todo el día", "8:00 AM", "08:00"),
 *              categorías, turnos y días de la semana.
 * @businessRules
 * - Cero consultas extra a Supabase (opera en <1ms sobre el catálogo cargado en memoria, 100% amigable con `ci_small`).
 * - Prioriza coincidencias exactas/prefijo en el título, luego puesto mapeado, horario, nombre histórico y descripción.
 * - Preserva el orden canónico del día laboral (6:00 AM → 5:59 AM) en empates de relevancia.
 * @dataFlow
 * - Consumido por `components/procedimientos/CatalogSmartSearch.tsx` y `components/procedimientos/ProceduresTimeline.tsx`.
 * @notes
 * - Funciones puras, deterministas y verificables en pruebas unitarias sin DOM.
 */

import { formatSingleTime12h } from '@/components/procedimientos/TimelineProcedureItem';
import {
  WEEKDAYS_MON_FIRST,
  parseFrequencyToDayIndices,
} from '@/lib/catalog-days';

export type SmartMatchField =
  | 'title'
  | 'position'
  | 'time'
  | 'previous_title'
  | 'description'
  | 'meta';

export interface SmartSearchableProcedure {
  id: string;
  activity: string;
  start_time: string | null;
  shift_type: string;
  frequency: string;
  role: string;
  description: string;
  shift?: string;
  store_model?: string;
  overrides?: Record<string, any> | null;
}

export interface SmartCatalogSearchResult<T extends SmartSearchableProcedure> {
  proc: T;
  score: number;
  matchedField: SmartMatchField;
  matchedPreviousTitle?: string;
  positions: string[];
}

export function normalizeSearchStr(input?: string | null): string {
  return String(input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9:\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function compactSearchStr(input?: string | null): string {
  return normalizeSearchStr(input).replace(/[\s:]+/g, '');
}

/**
 * Distancia Damerau-Levenshtein acotada (retorno temprano si excede `maxDist`)
 * para tolerar 1-2 errores de dedo o transposiciones ("freidra" -> "freidora", "salsabr" -> "salsabar").
 */
export function boundedEditDistance(a: string, b: string, maxDist: number): number {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  if (la === 0) return lb;
  if (lb === 0) return la;

  const dp: number[][] = Array.from({ length: la + 1 }, () => new Array(lb + 1).fill(0));
  for (let i = 0; i <= la; i++) dp[i][0] = i;
  for (let j = 0; j <= lb; j++) dp[0][j] = j;

  for (let i = 1; i <= la; i++) {
    let rowMin = maxDist + 1;
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }

  return dp[la][lb];
}

function buildTimeSearchTokens(startTime?: string | null): string {
  if (!startTime) {
    return 'todo el dia all day sin hora flexible durante el turno anytime';
  }
  const parts = String(startTime).trim().split(':');
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (!Number.isFinite(h) || !Number.isFinite(m)) {
    return 'todo el dia all day sin hora flexible';
  }
  const formatted12 = formatSingleTime12h(h, m); // e.g. "8:00 AM"
  const hh = String(h).padStart(2, '0');
  const mm = String(m).padStart(2, '0');
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  const ampm = h >= 12 ? 'pm' : 'am';
  return `${formatted12} ${hh}:${mm} ${hour12}:${mm}${ampm} ${hour12}${ampm}`;
}

function buildMetaSearchTokens(proc: SmartSearchableProcedure): string {
  const shiftType = proc.shift_type || '';
  const shiftTypeAlias =
    shiftType === 'Apertura'
      ? 'apertura opening manana'
      : shiftType === 'Cierre'
        ? 'cierre closing noche'
        : 'regular operativo';

  const model = (proc.store_model || 'AMBOS').toUpperCase();
  const modelAlias =
    model === 'DRIVE_THRU'
      ? 'drive thru dt autoservicio ventana'
      : model === 'REGULAR'
        ? 'regular tienda normal salon'
        : 'ambos todas all';

  const shift = (proc.shift || 'AMBOS').toUpperCase();
  const shiftAlias =
    shift === 'AM'
      ? 'am manana matutino'
      : shift === 'PM'
        ? 'pm tarde noche vespertino'
        : 'ambos am pm';

  const freq = proc.frequency || 'Diario';
  const parsedDayIndices = parseFrequencyToDayIndices(freq);
  const expandedDays =
    parsedDayIndices && parsedDayIndices.length < 7
      ? parsedDayIndices.map((i) => WEEKDAYS_MON_FIRST[i].normName).join(' ')
      : '';
  const freqAlias =
    normalizeSearchStr(freq) === 'diario' ? 'diario daily' : `${freq} ${expandedDays}`;

  return `${shiftTypeAlias} ${modelAlias} ${shiftAlias} ${freqAlias}`;
}

function tokenMatchesField(
  token: string,
  fieldNorm: string,
  fieldCompact: string,
  fieldWords: string[]
): { matched: boolean; exactWord: boolean; prefix: boolean; fuzzy: boolean } {
  if (!fieldNorm) return { matched: false, exactWord: false, prefix: false, fuzzy: false };

  // Para horas exactas tipo "8:00" o "08:00", exigir coincidencia de palabra completa (evita que "8:00" coincida con "18:00")
  if (/^\d{1,2}:\d{2}(am|pm)?$/.test(token)) {
    const exactClock = fieldWords.includes(token);
    return { matched: exactClock, exactWord: exactClock, prefix: exactClock, fuzzy: false };
  }

  if (fieldWords.includes(token)) {
    return { matched: true, exactWord: true, prefix: true, fuzzy: false };
  }
  if (fieldWords.some((w) => w.startsWith(token))) {
    return { matched: true, exactWord: false, prefix: true, fuzzy: false };
  }
  if (fieldNorm.includes(token) || (token.length >= 4 && fieldCompact.includes(token))) {
    return { matched: true, exactWord: false, prefix: false, fuzzy: false };
  }

  // Tolerancia a errores tipográficos para palabras >= 4 letras
  if (token.length >= 4) {
    const maxDist = token.length >= 7 ? 2 : 1;
    for (const w of fieldWords) {
      if (w.length < 3) continue;
      if (boundedEditDistance(token, w, maxDist) <= maxDist) {
        return { matched: true, exactWord: false, prefix: false, fuzzy: true };
      }
      // También tolerar prefijo con 1 error (ej. "freidra" vs "freidoras")
      if (w.length > token.length && boundedEditDistance(token, w.slice(0, token.length), 1) <= 1) {
        return { matched: true, exactWord: false, prefix: false, fuzzy: true };
      }
    }
  }

  return { matched: false, exactWord: false, prefix: false, fuzzy: false };
}

/**
 * Busca y rankea actividades del catálogo con coincidencia inteligente multi-campo.
 */
export function searchCatalogProceduresSmart<T extends SmartSearchableProcedure>(
  procedures: T[],
  rawQuery: string,
  positionsByActivityId: Map<string, string[]>
): SmartCatalogSearchResult<T>[] {
  const queryNorm = normalizeSearchStr(rawQuery);
  if (!queryNorm) return [];

  const queryCompact = compactSearchStr(rawQuery);
  const tokens = queryNorm.split(' ').filter((tok) => tok.length > 0);
  if (tokens.length === 0) return [];

  // Frase dedicada "todo el dia" / "all day" / "sin hora" → filtrar estrictamente actividades sin hora fija (o que lo indiquen en título)
  const isAllDayPhrase =
    queryNorm === 'todo el dia' ||
    queryNorm === 'all day' ||
    queryNorm === 'sin hora' ||
    queryCompact === 'todoeldia' ||
    queryCompact === 'allday';

  const results: SmartCatalogSearchResult<T>[] = [];

  for (const proc of procedures) {
    const positions = positionsByActivityId.get(String(proc.id)) || [];

    const titleNorm = normalizeSearchStr(proc.activity);
    if (isAllDayPhrase) {
      const isNoTime = !proc.start_time || !String(proc.start_time).trim();
      const titleHasAllDay = titleNorm.includes('todo el dia') || titleNorm.includes('all day');
      if (!isNoTime && !titleHasAllDay) continue;
      results.push({
        proc,
        score: titleHasAllDay ? 220 : 140,
        matchedField: titleHasAllDay ? 'title' : 'time',
        positions,
      });
      continue;
    }
    const titleCompact = compactSearchStr(proc.activity);
    const titleWords = titleNorm ? titleNorm.split(' ') : [];

    const posRaw = `${positions.join(' ')} ${proc.role || ''}`;
    const posNorm = normalizeSearchStr(posRaw);
    const posCompact = compactSearchStr(posRaw);
    const posWords = posNorm ? posNorm.split(' ') : [];

    const descNorm = normalizeSearchStr(proc.description);
    const descCompact = compactSearchStr(proc.description);
    const descWords = descNorm ? descNorm.split(' ') : [];

    const timeNorm = normalizeSearchStr(buildTimeSearchTokens(proc.start_time));
    const timeCompact = compactSearchStr(timeNorm);
    const timeWords = timeNorm ? timeNorm.split(' ') : [];

    const metaNorm = normalizeSearchStr(buildMetaSearchTokens(proc));
    const metaCompact = compactSearchStr(metaNorm);
    const metaWords = metaNorm ? metaNorm.split(' ') : [];

    const prevTitlesList: string[] = [];
    if (typeof proc.overrides?.previous_activity_title === 'string') {
      prevTitlesList.push(proc.overrides.previous_activity_title);
    }
    if (Array.isArray(proc.overrides?.previous_activity_titles)) {
      for (const pt of proc.overrides.previous_activity_titles) {
        if (typeof pt === 'string' && !prevTitlesList.includes(pt)) {
          prevTitlesList.push(pt);
        }
      }
    }
    const prevNorm = normalizeSearchStr(prevTitlesList.join(' '));
    const prevCompact = compactSearchStr(prevNorm);
    const prevWords = prevNorm ? prevNorm.split(' ') : [];

    // Combinado para frases multi-palabra pegadas ("salsabar" en "surtir salsa bar")
    let totalScore = 0;
    let allTokensMatched = true;
    let titleHits = 0;
    let posHits = 0;
    let timeHits = 0;
    let prevHits = 0;
    let descHits = 0;

    // Bonus por coincidencia de frase completa
    if (titleNorm === queryNorm) totalScore += 300;
    else if (titleNorm.startsWith(queryNorm)) totalScore += 200;
    else if (titleNorm.includes(queryNorm)) totalScore += 140;
    else if (queryCompact.length >= 4 && titleCompact.includes(queryCompact)) totalScore += 130;

    if (posNorm && (posNorm.includes(queryNorm) || (queryCompact.length >= 4 && posCompact.includes(queryCompact)))) {
      totalScore += 95;
    }
    if (timeNorm && (timeNorm.includes(queryNorm) || (queryCompact.length >= 4 && timeCompact.includes(queryCompact)))) {
      totalScore += 80;
    }
    if (prevNorm && (prevNorm.includes(queryNorm) || (queryCompact.length >= 4 && prevCompact.includes(queryCompact)))) {
      totalScore += 70;
    }

    for (const token of tokens) {
      const mTitle = tokenMatchesField(token, titleNorm, titleCompact, titleWords);
      const mPos = tokenMatchesField(token, posNorm, posCompact, posWords);
      const mTime = tokenMatchesField(token, timeNorm, timeCompact, timeWords);
      const mPrev = tokenMatchesField(token, prevNorm, prevCompact, prevWords);
      const mDesc = tokenMatchesField(token, descNorm, descCompact, descWords);
      const mMeta = tokenMatchesField(token, metaNorm, metaCompact, metaWords);

      if (mTitle.matched) {
        titleHits++;
        totalScore += mTitle.exactWord ? 65 : mTitle.prefix ? 52 : mTitle.fuzzy ? 26 : 42;
      } else if (mPos.matched) {
        posHits++;
        totalScore += mPos.exactWord ? 48 : mPos.prefix ? 38 : mPos.fuzzy ? 18 : 30;
      } else if (mTime.matched) {
        timeHits++;
        totalScore += mTime.exactWord ? 40 : 28;
      } else if (mPrev.matched) {
        prevHits++;
        totalScore += mPrev.fuzzy ? 18 : 34;
      } else if (mDesc.matched) {
        descHits++;
        totalScore += mDesc.fuzzy ? 12 : 24;
      } else if (mMeta.matched) {
        totalScore += mMeta.fuzzy ? 8 : 18;
      } else {
        allTokensMatched = false;
        break;
      }
    }

    if (!allTokensMatched) continue;

    // Determinar campo principal que generó la coincidencia para mostrar badge claro
    let matchedField: SmartMatchField = 'title';
    let matchedPreviousTitle: string | undefined;
    if (titleHits > 0) {
      matchedField = 'title';
    } else if (posHits > 0) {
      matchedField = 'position';
    } else if (timeHits > 0) {
      matchedField = 'time';
    } else if (prevHits > 0) {
      matchedField = 'previous_title';
      matchedPreviousTitle =
        prevTitlesList.find((pt) =>
          tokens.some((tok) => normalizeSearchStr(pt).includes(tok) || compactSearchStr(pt).includes(tok))
        ) || prevTitlesList[0];
    } else if (descHits > 0) {
      matchedField = 'description';
    } else {
      matchedField = 'meta';
    }

    results.push({
      proc,
      score: totalScore,
      matchedField,
      matchedPreviousTitle,
      positions,
    });
  }

  return results.sort((a, b) => b.score - a.score);
}
