/**
 * @module EventStatistics
 * @description Funciones puras para atenuar, deduplicar y combinar el impacto de eventos sobre ventas.
 * @businessRules Eventos nacionales sin venue conservan su factor; eventos geográficos decaen continuamente con distancia; el resultado queda entre 0.70 y 1.30.
 * @dataFlow Multiplicadores y distancias validadas -> factor estable -> Event Intelligence.
 * @notes La combinación es conmutativa para que el orden de filas de la base de datos no altere el pronóstico.
 *   [2026-12-23] V3.2: `combineEventMultipliers` excluye factores exactamente neutros (`1.0`) del divisor `sqrt(N)` para evitar dilución artificial por feriados neutralizados o eventos sin ubicación verificada; se agrega `canonicalEventKey` para deduplicar variantes de título en `sync-events`.
 */

export function clampEventMultiplier(value: number): number {
    return Number.isFinite(value) ? Math.min(Math.max(value, 0.70), 1.30) : 1
}

export function distanceMiles(lat1: number, lng1: number, lat2: number, lng2: number): number {
    const R = 3958.8
    const dLat = (lat2 - lat1) * Math.PI / 180
    const dLng = (lng2 - lng1) * Math.PI / 180
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

export function getDistanceAdjustedMultiplier(baseMultiplier: number, distance: number, eventScope: string, hasVenue = false): number {
    if (eventScope === 'national' && !hasVenue) return clampEventMultiplier(baseMultiplier)
    if (!Number.isFinite(distance) || distance < 0) return 1
    const deviation = clampEventMultiplier(baseMultiplier) - 1
    // Radio de decaimiento por distancia (en millas):
    // Para recintos físicos en Los Ángeles, el radio de influencia para comida rápida / tacos es hiperlocal:
    // - scope 'local': 2.5 millas (teatros, clubes, foros pequeños)
    // - scope 'regional' / 'national' con venue: 3.5 millas (estadios como Dodger Stadium, SoFi, BMO, Hollywood Bowl)
    const decayRadius = eventScope === 'local' ? 2.5 : 3.5
    return 1 + deviation * Math.exp(-distance / decayRadius)
}

export function combineEventMultipliers(multipliers: number[]): number {
    const valid = multipliers.map(clampEventMultiplier)
    if (valid.length === 0) return 1
    // Exclude neutralized / no-effect entries (1.0) so baked-in holidays or unverifiable events
    // do not dilute real nearby event signals via sqrt(N).
    const active = valid.filter(m => Math.abs(m - 1) > 1e-6)
    if (active.length === 0) return 1
    const totalDeviation = active.reduce((sum, multiplier) => sum + (multiplier - 1), 0)
    return clampEventMultiplier(1 + totalDeviation / Math.sqrt(active.length))
}

/**
 * Generates a canonical deduplication key for an event name + optional venue so minor phrasing
 * variations from LLM Search Grounding (e.g. "NHL: LA Kings vs. Sharks" vs "San Jose Sharks vs Los Angeles Kings",
 * "Brent Faiyaz Live" vs "Brent Faiyaz Live in Concert") collapse to a single event per day.
 */
export function canonicalEventKey(name: string, venueName?: string | null): string {
    const normalize = (value: string) =>
        value
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/\b(nhl|nba|nfl|mlb|mls|ufc|concierto|concert|live|in concert|tour|noche\s*\d+|segunda fecha|primera fecha|presenta|presents)\b/g, ' ')
            .replace(/\bl\.?a\.?\b/g, 'los angeles')
            .replace(/[^a-z0-9\s]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()

    const cleanName = normalize(name || '')
    // Matchup ordering invariance: "A vs B" === "B vs A"
    const vsParts = cleanName.split(/\s+vs\s+|\s+at\s+/).map(p => p.trim()).filter(Boolean)
    const coreName = vsParts.length === 2 ? vsParts.sort().join(' vs ') : cleanName
    const tokens = Array.from(new Set(coreName.split(' ').filter(t => t.length >= 3 && t !== 'los' && t !== 'angeles' && t !== 'the'))).sort()
    const cleanVenue = normalize(venueName || '').split(' ').filter(t => t.length >= 3).slice(0, 2).join(' ')
    return `${tokens.slice(0, 4).join('-')}${cleanVenue ? `@${cleanVenue}` : ''}`
}

/**
 * Returns true when two event names on the same date likely refer to the exact same event.
 */
export function isDuplicateEventName(nameA: string, nameB: string, venueA?: string | null, venueB?: string | null): boolean {
    const keyA = canonicalEventKey(nameA, venueA)
    const keyB = canonicalEventKey(nameB, venueB)
    const coreA = keyA.split('@')[0]
    const coreB = keyB.split('@')[0]
    if (coreA && coreB && coreA === coreB) return true
    const tokA = new Set(coreA.split('-').filter(Boolean))
    const tokB = new Set(coreB.split('-').filter(Boolean))
    if (tokA.size === 0 || tokB.size === 0) return false
    let overlap = 0
    for (const t of tokA) if (tokB.has(t)) overlap++
    const minSize = Math.min(tokA.size, tokB.size)
    return overlap >= 2 && overlap / minSize >= 0.70
}
