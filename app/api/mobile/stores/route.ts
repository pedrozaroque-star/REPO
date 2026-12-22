/**
 * @module app/api/mobile/stores/route
 * @description Endpoint público de consulta de las 15 sucursales oficiales activas de Tacos Gavilan.
 *
 * @businessRules
 * - Retorna únicamente sucursales activas (`is_active = true`) con coordenadas GPS reales (`latitude`, `longitude`).
 * - Usa exclusivamente la fuente única de verdad `lib/customer-store-names.ts` (regla obligatoria para
 *   sucursales de Los Ángeles #5, #6 y #7 con entrecalles) y `lib/doordash-storefront.ts` para URLs y direcciones.
 * - Respeta la cabecera `Accept-Language` (`es` / `en`) con cabecera `Vary: Accept-Language` en CDN.
 * - No requiere sesión autenticada para permitir que comensales invitados seleccionen sucursal antes de iniciar sesión.
 *
 * @dataFlow
 * - App Móvil/Web GET `/api/mobile/stores` -> Consulta `public.stores` -> Enriquece desde `CANONICAL_CUSTOMER_STORES_BY_ID`
 *   + `DOORDASH_STORES_BY_ID` -> Retorna arreglo ordenado alfabéticamente.
 *
 * @notes
 * - Sincronizado con los 15 identificadores canónicos reales en Supabase (`1, 3..16`).
 * - [2026-11-30] Wave 1A: `dynamic = 'force-dynamic'`, `maxDuration = 30`, eliminación de tabla duplicada `CANONICAL_WEB_STORES`, respeto a `Accept-Language` + `Vary: Accept-Language` y fallback con `formatCustomerStoreName`.
 */

import { type NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { sortStoresAlphabetically } from '@/lib/store-display'
import {
  CANONICAL_CUSTOMER_STORES_BY_ID,
  formatCustomerStoreName,
  type CustomerLang,
} from '@/lib/customer-store-names'
import { DOORDASH_STORES_BY_ID } from '@/lib/doordash-storefront'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import {
  evaluateStoreSleepWakeStatus,
  normalizeStoreWeeklyHours,
  type SpecialHourOverrideRow,
} from '@/lib/store-hours-schedule'
import { corsResponse, jsonOk, jsonError } from '../_helpers'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

/** Columnas escalares públicas seleccionadas de la tabla stores (cero SELECT *) */
const STORE_SELECT_COLUMNS =
  'id, name, address, city, latitude, longitude, phone, opening_time, closing_time, weekly_hours, has_drive_thru' as const

function shiftIsoDate(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** Orden operativo por volumen de tacosgavilan.com/locations/ */
const CANONICAL_ORDER_INDEX_BY_ID: Readonly<Record<number, number>> = {
  6: 1,
  14: 2,
  5: 3,
  12: 4,
  7: 5,
  1: 6,
  3: 7,
  15: 8,
  16: 9,
  8: 10,
  9: 11,
  11: 12,
  10: 13,
  4: 14,
  13: 15,
}

function formatUsPhoneDisplay(e164OrRaw?: string | null): string {
  const digits = String(e164OrRaw || '').replace(/\D/g, '')
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits
  if (ten.length === 10) {
    return `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}`
  }
  return String(e164OrRaw || '')
}

function resolveLang(request: NextRequest): CustomerLang {
  const header = (request.headers.get('Accept-Language') || '').toLowerCase()
  return header.startsWith('es') ? 'es' : 'en'
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const lang = resolveLang(request)

    const todayLA = getCaliforniaBusinessDate()
    const fromDate = shiftIsoDate(todayLA, -1)
    const toDate = shiftIsoDate(todayLA, 14)

    const [{ data, error }, { data: specialHoursRaw }] = await Promise.all([
      supabaseAdmin
        .from('stores')
        .select(STORE_SELECT_COLUMNS)
        .eq('is_active', true)
        .order('name', { ascending: true })
        .limit(50),
      supabaseAdmin
        .from('phone_special_hours')
        .select('store_id, event_date, holiday_name, is_closed, open_time, close_time')
        .gte('event_date', fromDate)
        .lte('event_date', toDate)
        .order('event_date', { ascending: true })
        .limit(80),
    ])

    if (error) {
      console.error('❌ [mobile/stores] Error al consultar tiendas:', error.message)
      return jsonError('Error al obtener las sucursales', 500)
    }

    const specialHours = (specialHoursRaw || []) as SpecialHourOverrideRow[]
    const evalNow = new Date()

    const enrichedStores = sortStoresAlphabetically(
      (data ?? []).map((row) => {
        const numericId = Number(row.id)
        const meta = CANONICAL_CUSTOMER_STORES_BY_ID[numericId]
        const dd = DOORDASH_STORES_BY_ID[numericId]
        const normalizedWeeklyHours = normalizeStoreWeeklyHours(row.weekly_hours)
        const liveSchedule = evaluateStoreSleepWakeStatus({
          storeId: numericId,
          weeklyHours: row.weekly_hours,
          openingTime: row.opening_time,
          closingTime: row.closing_time,
          specialHours,
          now: evalNow,
        })
        const formattedTodayHours = liveSchedule.isClosedAllDayHoliday
          ? lang === 'es'
            ? 'Cerrado todo el día'
            : 'Closed All Day'
          : lang === 'es'
          ? `${liveSchedule.todayOpenFormattedEs} – ${liveSchedule.todayCloseFormattedEs}`
          : `${liveSchedule.todayOpenFormattedEn} – ${liveSchedule.todayCloseFormattedEn}`
        const nextOpenLabel = liveSchedule.isOpenNow
          ? null
          : (lang === 'es'
              ? [liveSchedule.nextOpenDayEs, liveSchedule.nextOpenFormattedEs]
              : [liveSchedule.nextOpenDayEn, liveSchedule.nextOpenFormattedEn]
            )
              .filter(Boolean)
              .join(' ') || null

        const scheduleFields = {
          weekly_hours: row.weekly_hours ?? null,
          weeklyHoursNormalized: normalizedWeeklyHours,
          hasDriveThru: Boolean(row.has_drive_thru),
          isOpenNow: liveSchedule.isOpenNow,
          isHoliday: liveSchedule.isHoliday,
          isClosedAllDayHoliday: liveSchedule.isClosedAllDayHoliday,
          holidayName: lang === 'es' ? liveSchedule.holidayNameEs : liveSchedule.holidayNameEn,
          todayHours: {
            open: liveSchedule.todayOpen,
            close: liveSchedule.todayClose,
            formatted: formattedTodayHours,
          },
          nextOpen: liveSchedule.isOpenNow
            ? null
            : {
                date: liveSchedule.nextOpenDate,
                time: liveSchedule.nextOpenTime,
                label: nextOpenLabel,
              },
        }

        if (!meta) {
          return {
            ...row,
            name: formatCustomerStoreName(row, lang) || row.name,
            orderIndex: 999,
            ...scheduleFields,
          }
        }

        const cityTitle = lang === 'es' ? meta.cityEs : meta.cityEn
        const crossStreets = lang === 'es' ? meta.crossStreetsEs : meta.crossStreetsEn
        const localizedName = meta.isLosAngelesCrossStreetStore
          ? lang === 'es'
            ? meta.displayEs
            : meta.displayEn
          : lang === 'es'
          ? `${meta.cityEs} ${meta.crossStreetsEs}`
          : meta.webTitleEn

        const streetAddress = dd ? dd.street.replace(/\.$/, '') : row.address
        const fullAddress = dd
          ? `${dd.street.replace(/\.$/, '')}, ${dd.city}, ${dd.state} ${dd.zipCode}`
          : row.address
        const formattedPhone = dd ? formatUsPhoneDisplay(dd.phoneE164) : formatUsPhoneDisplay(row.phone)

        return {
          ...row,
          orderIndex: CANONICAL_ORDER_INDEX_BY_ID[numericId] ?? 999,
          cityTitle,
          crossStreets,
          name: localizedName,
          displayNameEs: meta.displayEs,
          displayNameEn: meta.displayEn,
          streetAddress,
          address: fullAddress,
          phone: formattedPhone,
          ...scheduleFields,
          ...(dd ? { toastOrderingUrl: dd.storefrontBaseUrl } : {}),
        }
      }),
      (s) => s.name,
      { pinSpecialFirst: false }
    )

    return jsonOk({ stores: enrichedStores }, 200, {
      'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=120',
      Vary: 'Accept-Language',
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Error desconocido'
    console.error('❌ [mobile/stores] Error inesperado:', message)
    return jsonError('Error interno del servidor', 500)
  }
}

// ============================================================================
// OPTIONS — Preflight CORS
// ============================================================================
export async function OPTIONS(): Promise<NextResponse> {
  return corsResponse()
}
