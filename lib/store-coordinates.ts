/**
 * @module lib/store-coordinates
 * @description Diccionario canónico centralizado y utilidades de geolocalización para las 16 ubicaciones oficiales
 *              de Tacos Gavilan (15 sucursales activas + Bodega Central) en orden alfabético (A–Z).
 * @businessRules
 * - Las coordenadas están geocodificadas con alta precisión basadas en las direcciones físicas oficiales.
 * - Sirve como fuente de verdad única para MilesIQ, Tiendas, Detección GPS y Navegación Externa.
 * - Integra exactamente 16 ubicaciones oficiales: Bodega Central (5182 Malabar St, Vernon) fijada al inicio,
 *   seguida por las 15 sucursales en estricto orden alfabético (`Azusa` -> `West Covina`), sin números `#`.
 * @dataFlow
 * - Importado por TripModal, QuickDriveModal, RouteMap, /api/miles/*, /api/tiendas/* y chat-tools.
 * @notes
 * - Todas las tiendas pertenecen estrictamente a la marca 'Tacos Gavilan'.
 * - [2026-11-24] Ordenadas las llaves de `CANONICAL_STORE_COORDINATES` alfabéticamente y soporte en `normalizeStoreName` para prefijos `#<num>` vía `formatStoreDisplayName`.
 * - [2026-12-03] Eliminada ubicación no autorizada y alineadas las coordenadas de Slauson a `5833 S. Broadway` (`33.988940, -118.278609`).
 */

import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display'

export interface StoreLocation {
  id?: number
  name: string
  shortName: string
  address: string
  city: string
  state: string
  zip_code: string
  lat: number
  lng: number
  isWarehouse?: boolean
}

export const CANONICAL_STORE_COORDINATES: Record<string, StoreLocation> = {
  'Bodega Central (Warehouse - 5182 Malabar St, Vernon)': {
    id: 99,
    name: 'Bodega Central (Warehouse - 5182 Malabar St, Vernon)',
    shortName: 'Bodega Central',
    address: '5182 Malabar St',
    city: 'Vernon',
    state: 'CA',
    zip_code: '90058',
    lat: 33.995979,
    lng: -118.227535,
    isWarehouse: true
  },
  'Bodega Central': {
    id: 99,
    name: 'Bodega Central',
    shortName: 'Bodega Central',
    address: '5182 Malabar St',
    city: 'Vernon',
    state: 'CA',
    zip_code: '90058',
    lat: 33.995979,
    lng: -118.227535,
    isWarehouse: true
  },
  'Tacos Gavilan Azusa': {
    id: 4,
    name: 'Tacos Gavilan Azusa',
    shortName: 'Azusa',
    address: '887 S. Azusa Ave.',
    city: 'Azusa',
    state: 'CA',
    zip_code: '91702',
    lat: 34.107074,
    lng: -117.908194
  },
  'Tacos Gavilan Bell': {
    id: 13,
    name: 'Tacos Gavilan Bell',
    shortName: 'Bell',
    address: '4406 E. Florence Ave.',
    city: 'Bell',
    state: 'CA',
    zip_code: '90201',
    lat: 33.970395,
    lng: -118.188871
  },
  'Tacos Gavilan Downey': {
    id: 16,
    name: 'Tacos Gavilan Downey',
    shortName: 'Downey',
    address: '7947 E. Florence Ave.',
    city: 'Downey',
    state: 'CA',
    zip_code: '90240',
    lat: 33.953703,
    lng: -118.130299
  },
  'Tacos Gavilan Hollywood': {
    id: 8,
    name: 'Tacos Gavilan Hollywood',
    shortName: 'Hollywood',
    address: '7070 Sunset Blvd.',
    city: 'Los Angeles',
    state: 'CA',
    zip_code: '90028',
    lat: 34.097757,
    lng: -118.343890
  },
  'Tacos Gavilan Huntington Park': {
    id: 11,
    name: 'Tacos Gavilan Huntington Park',
    shortName: 'Huntington Park',
    address: '2425 E. Florence Ave.',
    city: 'Huntington Park',
    state: 'CA',
    zip_code: '90255',
    lat: 33.975055,
    lng: -118.229235
  },
  'Tacos Gavilan LA Broadway': {
    id: 5,
    name: 'Tacos Gavilan LA Broadway',
    shortName: 'LA Broadway',
    address: '4380 S. Broadway',
    city: 'Los Angeles',
    state: 'CA',
    zip_code: '90037',
    lat: 34.004005,
    lng: -118.278106
  },
  'Tacos Gavilan LA Central': {
    id: 6,
    name: 'Tacos Gavilan LA Central',
    shortName: 'LA Central',
    address: '1900 S. Central Ave.',
    city: 'Los Angeles',
    state: 'CA',
    zip_code: '90011',
    lat: 34.023884,
    lng: -118.250561
  },
  'Tacos Gavilan La Puente': {
    id: 10,
    name: 'Tacos Gavilan La Puente',
    shortName: 'La Puente',
    address: '13009 Valley Blvd.',
    city: 'La Puente',
    state: 'CA',
    zip_code: '91746',
    lat: 34.053251,
    lng: -118.001777
  },
  'Tacos Gavilan Lynwood': {
    id: 14,
    name: 'Tacos Gavilan Lynwood',
    shortName: 'Lynwood',
    address: '3220 E. Imperial Hwy.',
    city: 'Lynwood',
    state: 'CA',
    zip_code: '90262',
    lat: 33.930001,
    lng: -118.212320
  },
  'Tacos Gavilan Norwalk': {
    id: 12,
    name: 'Tacos Gavilan Norwalk',
    shortName: 'Norwalk',
    address: '10968 Rosecrans Ave.',
    city: 'Norwalk',
    state: 'CA',
    zip_code: '90650',
    lat: 33.901810,
    lng: -118.100403
  },
  'Tacos Gavilan Rialto': {
    id: 1,
    name: 'Tacos Gavilan Rialto',
    shortName: 'Rialto',
    address: '115 E. Baseline Rd.',
    city: 'Rialto',
    state: 'CA',
    zip_code: '92376',
    lat: 34.121100,
    lng: -117.370048
  },
  'Tacos Gavilan Santa Ana': {
    id: 9,
    name: 'Tacos Gavilan Santa Ana',
    shortName: 'Santa Ana',
    address: '1258 E. 17th St.',
    city: 'Santa Ana',
    state: 'CA',
    zip_code: '92701',
    lat: 33.759621,
    lng: -117.852252
  },
  'Tacos Gavilan Slauson': {
    id: 7,
    name: 'Tacos Gavilan Slauson',
    shortName: 'Slauson',
    address: '5833 S. Broadway',
    city: 'Los Angeles',
    state: 'CA',
    zip_code: '90003',
    lat: 33.988940,
    lng: -118.278609
  },
  'Tacos Gavilan South Gate': {
    id: 15,
    name: 'Tacos Gavilan South Gate',
    shortName: 'South Gate',
    address: '5800 Firestone Blvd.',
    city: 'South Gate',
    state: 'CA',
    zip_code: '90280',
    lat: 33.948795,
    lng: -118.164767
  },
  'Tacos Gavilan West Covina': {
    id: 3,
    name: 'Tacos Gavilan West Covina',
    shortName: 'West Covina',
    address: '101 S. Azusa Ave.',
    city: 'West Covina',
    state: 'CA',
    zip_code: '91791',
    lat: 34.070966,
    lng: -117.908150
  }
}

export const CANONICAL_STORES_SORTED: ReadonlyArray<StoreLocation> = sortStoresAlphabetically(
  Object.entries(CANONICAL_STORE_COORDINATES)
    .filter(([key]) => key !== 'Bodega Central')
    .map(([, loc]) => loc),
  (loc) => loc.shortName
)

/**
 * Valida que una ubicación no corresponda a ubicaciones prohibidas / no autorizadas
 * (ej. "Oficina Corporativa" / "Corporate Office").
 */
export function isOfficialCatalogLocationName(name: string): boolean {
  const clean = String(name || '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
  if (!clean) return false
  return (
    !clean.includes('corporativa') &&
    !clean.includes('corporate office') &&
    !clean.includes('oficina central')
  )
}

/**
 * Calcula la distancia en línea recta en millas (Haversine Formula), blindada contra `NaN`.
 */
export function haversineDistanceMiles(lat1: number, lon1: number, lat2: number, lon2: number): number {
  if (
    !Number.isFinite(lat1) ||
    !Number.isFinite(lon1) ||
    !Number.isFinite(lat2) ||
    !Number.isFinite(lon2)
  ) {
    return 0
  }
  const R = 3958.8 // Radio de la Tierra en millas
  const dLat = ((lat2 - lat1) * Math.PI) / 180
  const dLon = ((lon2 - lon1) * Math.PI) / 180
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) * Math.sin(dLon / 2)
  const clampedA = Math.min(1, Math.max(0, a))
  const c = 2 * Math.atan2(Math.sqrt(clampedA), Math.sqrt(1 - clampedA))
  return R * c
}

/**
 * Encuentra la sucursal más cercana dadas coordenadas GPS del dispositivo
 */
export function findClosestStore(
  latitude: number,
  longitude: number,
  customCoords?: Record<string, { lat: number; lng: number; address?: string }>
): { name: string; distanceMiles: number; fullAddress: string } | null {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null
  const coordsMap = customCoords || CANONICAL_STORE_COORDINATES
  let closestName = ''
  let closestCustomAddress = ''
  let minDistance = Infinity

  for (const [name, loc] of Object.entries(coordsMap)) {
    if (!isOfficialCatalogLocationName(name)) continue
    if (
      loc &&
      Number.isFinite(loc.lat) &&
      Number.isFinite(loc.lng) &&
      (loc.lat !== 0 || loc.lng !== 0)
    ) {
      const dist = haversineDistanceMiles(latitude, longitude, loc.lat, loc.lng)
      if (dist < minDistance) {
        minDistance = dist
        closestName = name
        closestCustomAddress = typeof (loc as any).address === 'string' ? (loc as any).address : ''
      }
    }
  }

  if (!closestName) return null

  const normalizedName = normalizeStoreName(closestName)
  const loc =
    CANONICAL_STORE_COORDINATES[closestName] || CANONICAL_STORE_COORDINATES[normalizedName]
  const canonicalName = loc ? (loc.isWarehouse ? 'Bodega Central (Warehouse - 5182 Malabar St, Vernon)' : loc.name) : closestName
  const fullAddress = loc
    ? `${loc.address}, ${loc.city}, ${loc.state} ${loc.zip_code}`
    : closestCustomAddress || canonicalName

  return {
    name: canonicalName,
    distanceMiles: parseFloat(minDistance.toFixed(2)),
    fullAddress
  }
}

const LEGACY_AND_ALIAS_STORE_MAP: Readonly<Record<string, string>> = {
  // LA Broadway (#5)
  'broadway': 'Tacos Gavilan LA Broadway',
  'la broadway': 'Tacos Gavilan LA Broadway',
  'l a broadway': 'Tacos Gavilan LA Broadway',
  'l.a. broadway': 'Tacos Gavilan LA Broadway',
  'l. a. broadway': 'Tacos Gavilan LA Broadway',
  'vernon y broadway': 'Tacos Gavilan LA Broadway',
  'vernon & broadway': 'Tacos Gavilan LA Broadway',
  'los angeles (vernon y broadway)': 'Tacos Gavilan LA Broadway',
  'los angeles (vernon & broadway)': 'Tacos Gavilan LA Broadway',
  // LA Central (#6)
  'central': 'Tacos Gavilan LA Central',
  'la central': 'Tacos Gavilan LA Central',
  'l a central': 'Tacos Gavilan LA Central',
  'l.a. central': 'Tacos Gavilan LA Central',
  'l. a. central': 'Tacos Gavilan LA Central',
  'central y washington': 'Tacos Gavilan LA Central',
  'central & washington': 'Tacos Gavilan LA Central',
  'los angeles (central y washington)': 'Tacos Gavilan LA Central',
  'los angeles (central & washington)': 'Tacos Gavilan LA Central',
  // Slauson (#7)
  'slauson': 'Tacos Gavilan Slauson',
  'la slauson': 'Tacos Gavilan Slauson',
  'l a slauson': 'Tacos Gavilan Slauson',
  'l.a. slauson': 'Tacos Gavilan Slauson',
  'l. a. slauson': 'Tacos Gavilan Slauson',
  'slauson y broadway': 'Tacos Gavilan Slauson',
  'slauson & broadway': 'Tacos Gavilan Slauson',
  'los angeles (slauson y broadway)': 'Tacos Gavilan Slauson',
  'los angeles (slauson & broadway)': 'Tacos Gavilan Slauson',
  // Multi-word aliases & codes
  'hp': 'Tacos Gavilan Huntington Park',
  'hpark': 'Tacos Gavilan Huntington Park',
  'h. park': 'Tacos Gavilan Huntington Park',
  'huntington park': 'Tacos Gavilan Huntington Park',
  'wcovina': 'Tacos Gavilan West Covina',
  'w covina': 'Tacos Gavilan West Covina',
  'w. covina': 'Tacos Gavilan West Covina',
  'west covina': 'Tacos Gavilan West Covina',
  'southgate': 'Tacos Gavilan South Gate',
  'south gate': 'Tacos Gavilan South Gate',
  'santaana': 'Tacos Gavilan Santa Ana',
  'santa ana': 'Tacos Gavilan Santa Ana',
  'lapuente': 'Tacos Gavilan La Puente',
  'la puente': 'Tacos Gavilan La Puente',
}

/**
 * Normaliza el nombre de una tienda a su versión completa oficial de forma insensible a mayúsculas,
 * acentos, prefijos `#<num>`, sufijos legados `* Gavilan`, abreviaturas `L.A.` y nombres de cara al cliente.
 */
export function normalizeStoreName(name: string): string {
  if (!name) return ''
  const clean = name.trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ')
  const lower = clean.toLowerCase()

  if (!isOfficialCatalogLocationName(clean)) {
    return clean
  }

  if (
    lower.includes('bodega') ||
    lower.includes('warehouse') ||
    lower.includes('malabar')
  ) {
    return 'Bodega Central (Warehouse - 5182 Malabar St, Vernon)'
  }

  // Strip legacy trailing "Gavilan" / "Tacos Gavilan" / "Tacos El Gavilan" (e.g. "Central Gavilan", "L. A. Broadway Gavilan")
  const strippedLegacy = clean
    .replace(/\s+(?:tacos\s+)?(?:el\s+)?gavilan$/i, '')
    .trim()

  const cleanDisplay = formatStoreDisplayName(strippedLegacy || name)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .trim()

  const strippedLower = strippedLegacy.toLowerCase()
  const dottedNormalized = cleanDisplay.replace(/\bl\.\s*a\.?\s+/gi, 'la ').replace(/\s+/g, ' ').trim()

  // Direct alias / customer-facing LA store mapping
  const aliasHit =
    LEGACY_AND_ALIAS_STORE_MAP[lower] ||
    LEGACY_AND_ALIAS_STORE_MAP[strippedLower] ||
    LEGACY_AND_ALIAS_STORE_MAP[cleanDisplay] ||
    LEGACY_AND_ALIAS_STORE_MAP[dottedNormalized]
  if (aliasHit) {
    return aliasHit
  }

  // Match against known canonical stores
  for (const [fullName, loc] of Object.entries(CANONICAL_STORE_COORDINATES)) {
    if (fullName === 'Bodega Central') continue
    const locClean = loc.shortName.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    const fullClean = fullName.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    if (
      lower === locClean ||
      lower === fullClean ||
      lower === `tacos gavilan ${locClean}` ||
      strippedLower === locClean ||
      dottedNormalized === locClean ||
      (cleanDisplay && (cleanDisplay === locClean || `tacos gavilan ${cleanDisplay}` === fullClean))
    ) {
      return fullName
    }
  }

  // Fallback: strip any legacy "Tacos El Gavilan" or "#<num>" prefix and attach official brand prefix
  const withoutPrefix = formatStoreDisplayName(strippedLegacy || clean)
  return withoutPrefix ? `Tacos Gavilan ${withoutPrefix}` : clean
}

/**
 * Verifica si un nombre de ubicación corresponde estrictamente a una de las 16 ubicaciones oficiales
 * de Tacos Gavilan (15 sucursales activas + Bodega Central Vernon).
 */
export function isCanonicalStoreLocation(name: string): boolean {
  if (!isOfficialCatalogLocationName(name)) return false
  const norm = normalizeStoreName(name)
  return Boolean(norm && CANONICAL_STORE_COORDINATES[norm])
}
