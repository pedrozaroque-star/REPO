/**
 * @module services/kore-native/engine/menu-disk-cache
 * @description Respaldo persistente local en SSD (`menu-recipes-cache.json`) del catálogo completo,
 *   `modifierGroups`, `recipeMeta`, impuesto, reglas aprendidas, base de conocimiento y horarios especiales
 *   para `TEG-KoreNative` (Tacos Gavilan).
 *
 * @businessRules
 * - Escritura atómica (`tmp` + `renameSync`) para jamás dejar un JSON corrupto ante corte de energía.
 * - Solo persiste instantáneas válidas (`menu.length > 0`, `schemaVersion === 1`, `storeId` exacto).
 * - El motor sigue usando 100% RAM durante cada turno (`0` lecturas de disco ni Supabase por auto);
 *   este archivo sirve únicamente como respaldo *offline* si la Mini PC reinicia durante un corte de internet o Supabase.
 *
 * @dataFlow
 * - `KoreOrderBrain.init()` y `refreshKnowledgeAndRulesIfNeeded()` -> `saveMenuDiskSnapshot()`.
 * - Fallback en `KoreOrderBrain.init()` si Supabase falla al arrancar -> `loadMenuDiskSnapshot()`.
 *
 * @notes
 * - Creado en `TEG-KoreNative v1.6.14` tras sugerencia operativa del dueño (orden `#1215`).
 */

import fs from 'node:fs'
import path from 'node:path'
import type { KoreKnowledgeEntry, KoreStoreRow } from '../../../lib/drive-thru-kore'
import type { ActiveKoreLearnedRule } from '../../../lib/drive-thru-kore-learning'
import type { KoreMenuItem } from '../../../lib/drive-thru-kore-order'

export interface KoreSpecialHourRow {
  store_id: number | null
  event_date: string
  holiday_name: string
  is_closed: boolean
  open_time: string | null
  close_time: string | null
  notes_es: string | null
  notes_en: string | null
}

export interface KoreMenuDiskSnapshot {
  schemaVersion: 1
  savedAtIso: string
  storeId: number
  store: KoreStoreRow | null
  menu: KoreMenuItem[]
  taxRatePct: number
  taxIsEstimate: boolean
  learnedRules: ActiveKoreLearnedRule[]
  knowledgeEntries: KoreKnowledgeEntry[]
  specialHoursRows: KoreSpecialHourRow[]
}

export function resolveDefaultMenuCachePath(clipsCacheDir: string): string {
  const override = (process.env.KORE_MENU_CACHE_PATH || '').trim()
  if (override) return override
  return path.join(path.dirname(clipsCacheDir), 'menu-recipes-cache.json')
}

export function saveMenuDiskSnapshot(cachePath: string, snapshot: KoreMenuDiskSnapshot): boolean {
  try {
    if (!cachePath || !Array.isArray(snapshot.menu) || snapshot.menu.length === 0) return false
    const dir = path.dirname(cachePath)
    fs.mkdirSync(dir, { recursive: true })
    const tmpPath = `${cachePath}.tmp.${process.pid}.${Date.now()}`
    fs.writeFileSync(tmpPath, JSON.stringify(snapshot), 'utf8')
    fs.renameSync(tmpPath, cachePath)
    return true
  } catch {
    return false
  }
}

export function loadMenuDiskSnapshot(cachePath: string, expectedStoreId: number): KoreMenuDiskSnapshot | null {
  try {
    if (!cachePath || !fs.existsSync(cachePath)) return null
    const raw = fs.readFileSync(cachePath, 'utf8')
    if (!raw || raw.trim().length < 2) return null
    const parsed = JSON.parse(raw) as Partial<KoreMenuDiskSnapshot>
    if (
      parsed.schemaVersion !== 1 ||
      Number(parsed.storeId) !== Number(expectedStoreId) ||
      !Array.isArray(parsed.menu) ||
      parsed.menu.length === 0
    ) {
      return null
    }
    return {
      schemaVersion: 1,
      savedAtIso: typeof parsed.savedAtIso === 'string' ? parsed.savedAtIso : '',
      storeId: Number(parsed.storeId),
      store: parsed.store ?? null,
      menu: parsed.menu,
      taxRatePct: typeof parsed.taxRatePct === 'number' && Number.isFinite(parsed.taxRatePct) ? parsed.taxRatePct : 10.25,
      taxIsEstimate: typeof parsed.taxIsEstimate === 'boolean' ? parsed.taxIsEstimate : true,
      learnedRules: Array.isArray(parsed.learnedRules) ? parsed.learnedRules : [],
      knowledgeEntries: Array.isArray(parsed.knowledgeEntries) ? parsed.knowledgeEntries : [],
      specialHoursRows: Array.isArray(parsed.specialHoursRows) ? parsed.specialHoursRows : [],
    }
  } catch {
    return null
  }
}
