/**
 * @module components/customer-app-v2/data/stores
 * @description Catálogo autoritativo de las 15 sucursales de Tacos Gavilan en el Sur de California,
 * funciones de horario en vivo en zona horaria America/Los_Angeles (con soporte post-medianoche),
 * saludos dinámicos por hora, distancia Haversine y validador estricto de URLs externas de pedido.
 *
 * @businessRules
 * - Día operativo real en America/Los_Angeles: horas menores a 5:00 AM pertenecen a la ventana del día anterior
 *   y cuando `isOpen` es verdadero bajo esa ventana se muestra el horario de la jornada en curso (`prevWindow`).
 * - Normaliza `hour === 24 -> 0` para relojes Intl en medianoche.
 * - Lista blanca HTTPS estricta (`order.online`, `order.toasttab.com`, `tacosgavilan.com`, `doordash.com`, Google/Apple Maps).
 *
 * @dataFlow
 * - Importado por `useCustomerAppV2`, `StoresTab`, `OrderHubTab` y `StoreAndMapModals`.
 *
 * @notes
 * - Corrige el bug histórico donde entre medianoche y las 4:59 AM se devolvía `todayWindow` en vez de `prevWindow`.
 */

import type {
  DailyScheduleWindow,
  DayOfWeekIndex,
  V2AuthoritativeStore,
} from '../types'
import { formatCustomerStoreName } from '@/lib/customer-store-names'
import { getOfficialStoreHolidaySchedule, type OfficialStoreHolidayRule } from '@/lib/holidays'
import { sortStoresAlphabetically } from '@/lib/store-display'

export function buildSchedule(
  days: Record<DayOfWeekIndex, [number, number, string, string]>
): Record<DayOfWeekIndex, DailyScheduleWindow> {
  const result = {} as Record<DayOfWeekIndex, DailyScheduleWindow>
  for (const key of [0, 1, 2, 3, 4, 5, 6] as DayOfWeekIndex[]) {
    const [openHour, closeHour, labelEn, labelEs] = days[key]
    result[key] = { openHour, closeHour, labelEn, labelEs }
  }
  return result
}

const W_10AM_12AM: [number, number, string, string] = [10, 24, '10:00 AM – 12:00 AM', '10:00 AM – 12:00 AM']
const W_10AM_1AM: [number, number, string, string] = [10, 25, '10:00 AM – 1:00 AM', '10:00 AM – 1:00 AM']
const W_10AM_2AM: [number, number, string, string] = [10, 26, '10:00 AM – 2:00 AM', '10:00 AM – 2:00 AM']
const W_10AM_3AM: [number, number, string, string] = [10, 27, '10:00 AM – 3:00 AM', '10:00 AM – 3:00 AM']
const W_10AM_11PM: [number, number, string, string] = [10, 23, '10:00 AM – 11:00 PM', '10:00 AM – 11:00 PM']
const W_9AM_12AM: [number, number, string, string] = [9, 24, '9:00 AM – 12:00 AM', '9:00 AM – 12:00 AM']
const W_9AM_3AM: [number, number, string, string] = [9, 27, '9:00 AM – 3:00 AM', '9:00 AM – 3:00 AM']
const W_8AM_1AM: [number, number, string, string] = [8, 25, '8:00 AM – 1:00 AM', '8:00 AM – 1:00 AM']
const W_8AM_2AM: [number, number, string, string] = [8, 26, '8:00 AM – 2:00 AM', '8:00 AM – 2:00 AM']
const W_8AM_3AM: [number, number, string, string] = [8, 27, '8:00 AM – 3:00 AM', '8:00 AM – 3:00 AM']
const W_8AM_4AM: [number, number, string, string] = [8, 28, '8:00 AM – 4:00 AM', '8:00 AM – 4:00 AM']

const RAW_V2_STORES: V2AuthoritativeStore[] = [
  {
    id: 6,
    cityTitle: 'Los Angeles',
    crossStreets: 'Central & Washington',
    name: 'Los Angeles Central & Washington',
    streetAddress: '1900 S. Central Ave',
    address: '1900 S. Central Ave, Los Angeles, CA 90011',
    city: 'Los Angeles',
    state: 'CA',
    zipCode: '90011',
    phone: '(213) 742-6677',
    latitude: 34.023884,
    longitude: -118.250561,
    toastOrderingUrl: 'https://order.online/store/tacos-gavilan-los-angeles-260847',
    toastDirectOrderingUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-la-central-1900-s-central-ave',
    hoursEn: 'Sun–Wed: 8:00 AM – 2:00 AM | Thu: 8:00 AM – 3:00 AM | Fri–Sat: 8:00 AM – 4:00 AM (Dining Room closes 1 hr earlier; Drive-Thru open until close)',
    hoursEs: 'Dom–Mié: 8:00 AM – 2:00 AM | Jue: 8:00 AM – 3:00 AM | Vie–Sáb: 8:00 AM – 4:00 AM (Comedor cierra 1 h antes; Drive-Thru abierto hasta el cierre)',
    hasDriveThru: true,
    diningRoomClosesEarlyHours: 1,
    weeklySchedule: buildSchedule({
      0: W_8AM_2AM, 1: W_8AM_2AM, 2: W_8AM_2AM, 3: W_8AM_2AM, 4: W_8AM_3AM, 5: W_8AM_4AM, 6: W_8AM_4AM,
    }),
  },
  {
    id: 14,
    cityTitle: 'Lynwood',
    crossStreets: 'Imperial & Long Beach',
    name: 'Lynwood Imperial & Long Beach',
    streetAddress: '3220 E. Imperial Hwy',
    address: '3220 E. Imperial Hwy, Lynwood, CA 90262',
    city: 'Lynwood',
    state: 'CA',
    zipCode: '90262',
    phone: '(424) 785-5535',
    latitude: 33.930001,
    longitude: -118.21232,
    toastOrderingUrl: 'https://order.online/store/tacos-gavilan-lynwood-727877',
    toastDirectOrderingUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-lynwood-3220-e-imperial-hwy',
    hoursEn: 'Sun–Wed: 10:00 AM – 1:00 AM | Thu: 10:00 AM – 2:00 AM | Fri–Sat: 10:00 AM – 3:00 AM',
    hoursEs: 'Dom–Mié: 10:00 AM – 1:00 AM | Jue: 10:00 AM – 2:00 AM | Vie–Sáb: 10:00 AM – 3:00 AM',
    hasDriveThru: true,
    weeklySchedule: buildSchedule({
      0: W_10AM_1AM, 1: W_10AM_1AM, 2: W_10AM_1AM, 3: W_10AM_1AM, 4: W_10AM_2AM, 5: W_10AM_3AM, 6: W_10AM_3AM,
    }),
  },
  {
    id: 5,
    cityTitle: 'Los Angeles',
    crossStreets: 'Vernon & Broadway',
    name: 'Los Angeles Vernon & Broadway',
    streetAddress: '4380 S. Broadway',
    address: '4380 S. Broadway, Los Angeles, CA 90037',
    city: 'Los Angeles',
    state: 'CA',
    zipCode: '90037',
    phone: '(323) 233-2302',
    latitude: 34.004005,
    longitude: -118.278106,
    toastOrderingUrl: 'https://order.online/store/tacos-gavilan-los-angeles-260769',
    toastDirectOrderingUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-la-broadway-4380-s-broadway-ave',
    hoursEn: 'Mon–Wed: 8:00 AM – 1:00 AM | Thu & Sun: 8:00 AM – 2:00 AM | Fri–Sat: 8:00 AM – 4:00 AM',
    hoursEs: 'Lun–Mié: 8:00 AM – 1:00 AM | Jue y Dom: 8:00 AM – 2:00 AM | Vie–Sáb: 8:00 AM – 4:00 AM',
    hasDriveThru: false,
    weeklySchedule: buildSchedule({
      0: W_8AM_2AM, 1: W_8AM_1AM, 2: W_8AM_1AM, 3: W_8AM_1AM, 4: W_8AM_2AM, 5: W_8AM_4AM, 6: W_8AM_4AM,
    }),
  },
  {
    id: 12,
    cityTitle: 'Norwalk',
    crossStreets: 'Rosecrans & Studebaker',
    name: 'Norwalk Rosecrans & Studebaker',
    streetAddress: '10968 Rosecrans Ave',
    address: '10968 Rosecrans Ave, Norwalk, CA 90650',
    city: 'Norwalk',
    state: 'CA',
    zipCode: '90650',
    phone: '(562) 651-0045',
    latitude: 33.90181,
    longitude: -118.100403,
    toastOrderingUrl: 'https://order.online/store/tacos-gavilan-norwalk-1327857',
    toastDirectOrderingUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-norwalk-10968-rosecrans-ave',
    hoursEn: 'Sun–Thu: 10:00 AM – 1:00 AM | Fri–Sat: 10:00 AM – 3:00 AM',
    hoursEs: 'Dom–Jue: 10:00 AM – 1:00 AM | Vie–Sáb: 10:00 AM – 3:00 AM',
    hasDriveThru: true,
    weeklySchedule: buildSchedule({
      0: W_10AM_1AM, 1: W_10AM_1AM, 2: W_10AM_1AM, 3: W_10AM_1AM, 4: W_10AM_1AM, 5: W_10AM_3AM, 6: W_10AM_3AM,
    }),
  },
  {
    id: 7,
    cityTitle: 'Los Angeles',
    crossStreets: 'Slauson & Broadway',
    name: 'Los Angeles Slauson & Broadway',
    streetAddress: '5833 S. Broadway',
    address: '5833 S. Broadway, Los Angeles, CA 90003',
    city: 'Los Angeles',
    state: 'CA',
    zipCode: '90003',
    phone: '(323) 615-0084',
    latitude: 33.98894,
    longitude: -118.278609,
    toastOrderingUrl: 'https://order.online/store/tacos-gavilan-slauson-broadway-23989119',
    toastDirectOrderingUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-slauson-5833-s-broadway',
    hoursEn: 'Sun–Thu: 10:00 AM – 1:00 AM | Fri–Sat: 10:00 AM – 3:00 AM',
    hoursEs: 'Dom–Jue: 10:00 AM – 1:00 AM | Vie–Sáb: 10:00 AM – 3:00 AM',
    hasDriveThru: false,
    weeklySchedule: buildSchedule({
      0: W_10AM_1AM, 1: W_10AM_1AM, 2: W_10AM_1AM, 3: W_10AM_1AM, 4: W_10AM_1AM, 5: W_10AM_3AM, 6: W_10AM_3AM,
    }),
  },
  {
    id: 1,
    cityTitle: 'Rialto',
    crossStreets: 'Baseline & Riverside',
    name: 'Rialto Baseline & Riverside',
    streetAddress: '115 E. Baseline Rd',
    address: '115 E. Baseline Rd, Rialto, CA 92376',
    city: 'Rialto',
    state: 'CA',
    zipCode: '92376',
    phone: '(909) 562-0430',
    latitude: 34.1211,
    longitude: -117.370048,
    toastOrderingUrl: 'https://order.online/store/tacos-gavilan-rialto-841931',
    toastDirectOrderingUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-rialto-115-e-baseline-road',
    hoursEn: 'Sun–Thu: 10:00 AM – 12:00 AM | Fri–Sat: 10:00 AM – 2:00 AM',
    hoursEs: 'Dom–Jue: 10:00 AM – 12:00 AM | Vie–Sáb: 10:00 AM – 2:00 AM',
    hasDriveThru: false,
    weeklySchedule: buildSchedule({
      0: W_10AM_12AM, 1: W_10AM_12AM, 2: W_10AM_12AM, 3: W_10AM_12AM, 4: W_10AM_12AM, 5: W_10AM_2AM, 6: W_10AM_2AM,
    }),
  },
  {
    id: 3,
    cityTitle: 'West Covina',
    crossStreets: '10 FWY & Azusa',
    name: 'West Covina 10 FWY & Azusa',
    streetAddress: '101 S. Azusa Ave',
    address: '101 S. Azusa Ave, West Covina, CA 91791',
    city: 'West Covina',
    state: 'CA',
    zipCode: '91791',
    phone: '(626) 917-2662',
    latitude: 34.070966,
    longitude: -117.90815,
    toastOrderingUrl: 'https://order.online/store/tacos-gavilan-west-covina-725035',
    toastDirectOrderingUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-west-covina',
    hoursEn: 'Sun–Thu: 10:00 AM – 1:00 AM | Fri–Sat: 10:00 AM – 3:00 AM',
    hoursEs: 'Dom–Jue: 10:00 AM – 1:00 AM | Vie–Sáb: 10:00 AM – 3:00 AM',
    hasDriveThru: true,
    weeklySchedule: buildSchedule({
      0: W_10AM_1AM, 1: W_10AM_1AM, 2: W_10AM_1AM, 3: W_10AM_1AM, 4: W_10AM_1AM, 5: W_10AM_3AM, 6: W_10AM_3AM,
    }),
  },
  {
    id: 15,
    cityTitle: 'South Gate',
    crossStreets: 'Firestone & Garfield',
    name: 'South Gate Firestone & Garfield',
    streetAddress: '5800 Firestone Blvd',
    address: '5800 Firestone Blvd, South Gate, CA 90280',
    city: 'South Gate',
    state: 'CA',
    zipCode: '90280',
    phone: '(562) 806-1200',
    latitude: 33.948795,
    longitude: -118.164767,
    toastOrderingUrl: 'https://order.online/store/tacos-gavilan-south-gate-846517',
    toastDirectOrderingUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-south-gate-5800-firestone-blvd',
    hoursEn: 'Sun–Thu: 10:00 AM – 12:00 AM | Fri–Sat: 10:00 AM – 3:00 AM',
    hoursEs: 'Dom–Jue: 10:00 AM – 12:00 AM | Vie–Sáb: 10:00 AM – 3:00 AM',
    hasDriveThru: true,
    weeklySchedule: buildSchedule({
      0: W_10AM_12AM, 1: W_10AM_12AM, 2: W_10AM_12AM, 3: W_10AM_12AM, 4: W_10AM_12AM, 5: W_10AM_3AM, 6: W_10AM_3AM,
    }),
  },
  {
    id: 16,
    cityTitle: 'Downey',
    crossStreets: 'Florence & Paramount',
    name: 'Downey Florence & Paramount',
    streetAddress: '7947 E. Florence Ave',
    address: '7947 E. Florence Ave, Downey, CA 90240',
    city: 'Downey',
    state: 'CA',
    zipCode: '90240',
    phone: '(562) 927-7486',
    latitude: 33.953703,
    longitude: -118.130299,
    toastOrderingUrl: 'https://order.online/store/tacos-gavilan-downey-302620',
    toastDirectOrderingUrl: 'https://order.toasttab.com/online/tegdowney',
    hoursEn: 'Sun–Wed: 10:00 AM – 12:00 AM | Thu: 10:00 AM – 1:00 AM | Fri–Sat: 10:00 AM – 3:00 AM',
    hoursEs: 'Dom–Mié: 10:00 AM – 12:00 AM | Jue: 10:00 AM – 1:00 AM | Vie–Sáb: 10:00 AM – 3:00 AM',
    hasDriveThru: false,
    weeklySchedule: buildSchedule({
      0: W_10AM_12AM, 1: W_10AM_12AM, 2: W_10AM_12AM, 3: W_10AM_12AM, 4: W_10AM_1AM, 5: W_10AM_3AM, 6: W_10AM_3AM,
    }),
  },
  {
    id: 8,
    cityTitle: 'Hollywood',
    crossStreets: 'Sunset & La Brea',
    name: 'Hollywood Sunset & La Brea',
    streetAddress: '7070 Sunset Blvd',
    address: '7070 Sunset Blvd, Los Angeles, CA 90028',
    city: 'Los Angeles',
    state: 'CA',
    zipCode: '90028',
    phone: '(323) 963-7993',
    latitude: 34.097757,
    longitude: -118.34389,
    toastOrderingUrl: 'https://order.online/store/tacos-gavilan-los-angeles-551916',
    toastDirectOrderingUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-hollywood-7070-sunset-blvd',
    hoursEn: 'Sun–Thu: 9:00 AM – 12:00 AM | Fri–Sat: 9:00 AM – 3:00 AM',
    hoursEs: 'Dom–Jue: 9:00 AM – 12:00 AM | Vie–Sáb: 9:00 AM – 3:00 AM',
    hasDriveThru: false,
    weeklySchedule: buildSchedule({
      0: W_9AM_12AM, 1: W_9AM_12AM, 2: W_9AM_12AM, 3: W_9AM_12AM, 4: W_9AM_12AM, 5: W_9AM_3AM, 6: W_9AM_3AM,
    }),
  },
  {
    id: 9,
    cityTitle: 'Santa Ana',
    crossStreets: '17th & Grand',
    name: 'Santa Ana 17th & Grand',
    streetAddress: '1258 E. 17th St',
    address: '1258 E. 17th St, Santa Ana, CA 92701',
    city: 'Santa Ana',
    state: 'CA',
    zipCode: '92701',
    phone: '(714) 480-0713',
    latitude: 33.759621,
    longitude: -117.852252,
    toastOrderingUrl: 'https://order.online/store/tacos-gavilan-santa-ana-724574',
    toastDirectOrderingUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-santa-ana-1258-e-17th-st',
    hoursEn: 'Sun–Thu: 10:00 AM – 12:00 AM | Fri–Sat: 10:00 AM – 2:00 AM',
    hoursEs: 'Dom–Jue: 10:00 AM – 12:00 AM | Vie–Sáb: 10:00 AM – 2:00 AM',
    hasDriveThru: false,
    weeklySchedule: buildSchedule({
      0: W_10AM_12AM, 1: W_10AM_12AM, 2: W_10AM_12AM, 3: W_10AM_12AM, 4: W_10AM_12AM, 5: W_10AM_2AM, 6: W_10AM_2AM,
    }),
  },
  {
    id: 11,
    cityTitle: 'Huntington Park',
    crossStreets: 'Florence & Santa Fe',
    name: 'Huntington Park Florence & Santa Fe',
    streetAddress: '2425 E. Florence Ave',
    address: '2425 E. Florence Ave, Huntington Park, CA 90255',
    city: 'Huntington Park',
    state: 'CA',
    zipCode: '90255',
    phone: '(323) 581-7309',
    latitude: 33.975055,
    longitude: -118.229235,
    toastOrderingUrl: 'https://order.online/store/tacos-gavilan-huntington-park-260849',
    toastDirectOrderingUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-huntington-park-2425-e-florence',
    hoursEn: 'Sun–Wed: 10:00 AM – 12:00 AM | Thu: 10:00 AM – 1:00 AM | Fri–Sat: 10:00 AM – 3:00 AM',
    hoursEs: 'Dom–Mié: 10:00 AM – 12:00 AM | Jue: 10:00 AM – 1:00 AM | Vie–Sáb: 10:00 AM – 3:00 AM',
    hasDriveThru: false,
    weeklySchedule: buildSchedule({
      0: W_10AM_12AM, 1: W_10AM_12AM, 2: W_10AM_12AM, 3: W_10AM_12AM, 4: W_10AM_1AM, 5: W_10AM_3AM, 6: W_10AM_3AM,
    }),
  },
  {
    id: 10,
    cityTitle: 'La Puente',
    crossStreets: '605 FWY & Valley',
    name: 'La Puente 605 FWY & Valley',
    streetAddress: '13009 Valley Blvd',
    address: '13009 Valley Blvd, La Puente, CA 91746',
    city: 'La Puente',
    state: 'CA',
    zipCode: '91746',
    phone: '(626) 336-3000',
    latitude: 34.053251,
    longitude: -118.001777,
    toastOrderingUrl: 'https://order.online/store/tacos-gavilan-la-puente-963464',
    toastDirectOrderingUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-la-puente-13009-valley-blvd',
    hoursEn: 'Sun–Thu: 10:00 AM – 12:00 AM | Fri–Sat: 10:00 AM – 2:00 AM',
    hoursEs: 'Dom–Jue: 10:00 AM – 12:00 AM | Vie–Sáb: 10:00 AM – 2:00 AM',
    hasDriveThru: true,
    weeklySchedule: buildSchedule({
      0: W_10AM_12AM, 1: W_10AM_12AM, 2: W_10AM_12AM, 3: W_10AM_12AM, 4: W_10AM_12AM, 5: W_10AM_2AM, 6: W_10AM_2AM,
    }),
  },
  {
    id: 4,
    cityTitle: 'Azusa',
    crossStreets: 'Azusa & Arrow',
    name: 'Azusa Azusa & Arrow',
    streetAddress: '887 S. Azusa Ave',
    address: '887 S. Azusa Ave, Azusa, CA 91702',
    city: 'Azusa',
    state: 'CA',
    zipCode: '91702',
    phone: '(626) 969-1011',
    latitude: 34.107074,
    longitude: -117.908194,
    toastOrderingUrl: 'https://order.online/store/tacos-gavilan-azusa-718169',
    toastDirectOrderingUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-azusa-887-s-azusa',
    hoursEn: 'Sun–Thu: 10:00 AM – 11:00 PM | Fri–Sat: 10:00 AM – 12:00 AM',
    hoursEs: 'Dom–Jue: 10:00 AM – 11:00 PM | Vie–Sáb: 10:00 AM – 12:00 AM',
    hasDriveThru: false,
    weeklySchedule: buildSchedule({
      0: W_10AM_11PM, 1: W_10AM_11PM, 2: W_10AM_11PM, 3: W_10AM_11PM, 4: W_10AM_11PM, 5: W_10AM_12AM, 6: W_10AM_12AM,
    }),
  },
  {
    id: 13,
    cityTitle: 'Bell',
    crossStreets: 'Florence & Atlantic',
    name: 'Bell Florence & Atlantic',
    streetAddress: '4406 E Florence Ave',
    address: '4406 E Florence Ave, Bell, CA 90201',
    city: 'Bell',
    state: 'CA',
    zipCode: '90201',
    phone: '(323) 771-1722',
    latitude: 33.970395,
    longitude: -118.188871,
    toastOrderingUrl: 'https://order.online/store/tacos-gavilan-bell-260912',
    toastDirectOrderingUrl: 'https://order.toasttab.com/online/tacos-el-gavilan-bell-4406-e-florence-ave',
    hoursEn: 'Sun–Thu: 10:00 AM – 12:00 AM | Fri–Sat: 10:00 AM – 2:00 AM',
    hoursEs: 'Dom–Jue: 10:00 AM – 12:00 AM | Vie–Sáb: 10:00 AM – 2:00 AM',
    hasDriveThru: false,
    weeklySchedule: buildSchedule({
      0: W_10AM_12AM, 1: W_10AM_12AM, 2: W_10AM_12AM, 3: W_10AM_12AM, 4: W_10AM_12AM, 5: W_10AM_2AM, 6: W_10AM_2AM,
    }),
  },
]

export const V2_STORES: V2AuthoritativeStore[] = sortStoresAlphabetically(
  RAW_V2_STORES,
  (s) => formatCustomerStoreName(s, 'es')
)

const WEEKDAY_SHORT_MAP: Record<string, DayOfWeekIndex> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}


/**
 * Normaliza un número de teléfono estadounidense a 10 dígitos limpios.
 */
export function normalizeUsPhone10(raw: string): string {
  const digits = raw.replace(/\D/g, '')
  if (digits.length === 11 && digits.startsWith('1')) {
    return digits.slice(1)
  }
  return digits.slice(0, 10)
}

/**
 * Formatea un teléfono de EE. UU. mientras el usuario escribe.
 */
export function formatUsPhoneInput(raw: string): string {
  const d = normalizeUsPhone10(raw)
  if (d.length === 0) return ''
  if (d.length <= 3) return `(${d}`
  if (d.length <= 6) return `(${d.slice(0, 3)}) ${d.slice(3)}`
  return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6, 10)}`
}

/**
 * Formatea el teléfono de visualización estándar `(xxx) xxx-xxxx` cuando tiene 10 dígitos.
 */
export function formatUsPhoneDisplay(raw: string): string {
  const d = normalizeUsPhone10(raw)
  if (d.length !== 10) return raw.trim()
  return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6, 10)}`
}

function formatHour12V2(hour24: number): string {
  const h = ((Math.trunc(hour24) % 24) + 24) % 24
  if (h === 0) return '12:00 AM'
  if (h === 12) return '12:00 PM'
  return h < 12 ? `${h}:00 AM` : `${h - 12}:00 PM`
}

function shiftCalendarDateStr(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0)).toISOString().slice(0, 10)
}

export interface EffectiveHolidayDayWindow {
  isClosedAllDay: boolean
  openHour: number
  closeHour: number
  labelEn: string
  labelEs: string
  accordionLabelEn: string
  accordionLabelEs: string
  isEarlyClose: boolean
  isLateOpen: boolean
  rule: OfficialStoreHolidayRule | null
}

/**
 * Elimina paréntesis internos repetidos (ej. "Christmas Day (Dec 25)" -> "Christmas Day")
 * para evitar doble paréntesis como "Closed All Day (Christmas Day (Dec 25))".
 */
export function formatCleanHolidayDisplayName(rawName: string): string {
  return String(rawName || '')
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export function getLaDateContext(now: Date = new Date()): {
  todayDateStr: string
  prevDateStr: string
  dayIndex: DayOfWeekIndex
  prevDayIndex: DayOfWeekIndex
  decimalHour: number
} {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  })
  const parts = formatter.formatToParts(now)
  const yearStr = parts.find((p) => p.type === 'year')?.value ?? '2026'
  const monthStr = parts.find((p) => p.type === 'month')?.value ?? '01'
  const dayStr = parts.find((p) => p.type === 'day')?.value ?? '01'
  const weekdayStr = parts.find((p) => p.type === 'weekday')?.value ?? 'Sun'
  const hourStr = parts.find((p) => p.type === 'hour')?.value ?? '12'
  const minuteStr = parts.find((p) => p.type === 'minute')?.value ?? '0'
  const dayIndex: DayOfWeekIndex = WEEKDAY_SHORT_MAP[weekdayStr] ?? 0
  let hour = parseInt(hourStr, 10)
  if (Number.isNaN(hour) || hour === 24) hour = 0
  const decimalHour = hour + (parseInt(minuteStr, 10) || 0) / 60
  const todayDateStr = `${yearStr}-${monthStr}-${dayStr}`
  const prevDateStr = shiftCalendarDateStr(todayDateStr, -1)
  const prevDayIndex = ((dayIndex + 6) % 7) as DayOfWeekIndex
  return { todayDateStr, prevDateStr, dayIndex, prevDayIndex, decimalHour }
}

export function resolveEffectiveHolidayWindow(
  base: DailyScheduleWindow,
  dateStr: string
): EffectiveHolidayDayWindow {
  const rule = getOfficialStoreHolidaySchedule(dateStr)
  if (!rule) {
    return {
      isClosedAllDay: false,
      openHour: base.openHour,
      closeHour: base.closeHour,
      labelEn: base.labelEn,
      labelEs: base.labelEs,
      accordionLabelEn: base.labelEn,
      accordionLabelEs: base.labelEs,
      isEarlyClose: false,
      isLateOpen: false,
      rule: null,
    }
  }
  const cleanEn = formatCleanHolidayDisplayName(rule.holiday_name_en)
  const cleanEs = formatCleanHolidayDisplayName(rule.holiday_name_es)
  if (rule.is_closed) {
    const labelEn = `Closed All Day (${cleanEn})`
    const labelEs = `Cerrado todo el día (${cleanEs})`
    return {
      isClosedAllDay: true,
      openHour: 0,
      closeHour: 0,
      labelEn,
      labelEs,
      accordionLabelEn: labelEn,
      accordionLabelEs: labelEs,
      isEarlyClose: false,
      isLateOpen: false,
      rule,
    }
  }
  const openHour = rule.open_time ? Number(rule.open_time.split(':')[0]) : base.openHour
  const closeHour = rule.close_time ? Number(rule.close_time.split(':')[0]) : base.closeHour
  const rangeStr = `${formatHour12V2(openHour)} – ${formatHour12V2(closeHour)}`
  return {
    isClosedAllDay: false,
    openHour,
    closeHour,
    labelEn: rangeStr,
    labelEs: rangeStr,
    accordionLabelEn: `${rangeStr} (${cleanEn})`,
    accordionLabelEs: `${rangeStr} (${cleanEs})`,
    isEarlyClose: Boolean(rule.close_time && closeHour < base.closeHour),
    isLateOpen: Boolean(rule.open_time && openHour > base.openHour),
    rule,
  }
}

function buildAtTimeEs(hour24: number): string {
  const formatted = formatHour12V2(hour24)
  return /^1:/i.test(formatted) ? `a la ${formatted}` : `a las ${formatted}`
}

/**
 * Calcula si una sucursal se encuentra abierta en tiempo real en America/Los_Angeles,
 * respetando las 7 fechas festivas oficiales anuales (`lib/holidays.ts`: cierres totales,
 * cierres tempranos a las 4:00 PM, aperturas tarde a las 11:00 AM, cero derrame post-medianoche
 * tras cierres tempranos o días cerrados, y ventana exclusiva Solo Drive-Thru de `#6 LA Central`).
 */
export function getStoreStatusInLA(
  store: V2AuthoritativeStore,
  lang: 'es' | 'en',
  now: Date = new Date()
): {
  isOpen: boolean
  badgeText: string
  todayHours: string
  holidayName?: string | null
  isHolidaySpecial?: boolean
  isDriveThruOnlyNow?: boolean
  serviceNote?: string | null
} {
  const { todayDateStr, prevDateStr, dayIndex, prevDayIndex, decimalHour } = getLaDateContext(now)

  const prevEff = resolveEffectiveHolidayWindow(store.weeklySchedule[prevDayIndex], prevDateStr)
  const todayEff = resolveEffectiveHolidayWindow(store.weeklySchedule[dayIndex], todayDateStr)

  const earlyDiningHours =
    store.hasDriveThru &&
    typeof store.diningRoomClosesEarlyHours === 'number' &&
    store.diningRoomClosesEarlyHours > 0
      ? store.diningRoomClosesEarlyHours
      : 0

  // 1. Verificar turno nocturno previo (00:00–04:59 AM PT): cero derrame tras cierre temprano (4 PM) o día cerrado
  if (decimalHour < 5 && !prevEff.isClosedAllDay && prevEff.closeHour > 24 && decimalHour + 24 < prevEff.closeHour) {
    const currentEffectiveHour = decimalHour + 24
    const diningRoomCloseHour = prevEff.closeHour - earlyDiningHours
    const isDriveThruOnlyNow =
      earlyDiningHours > 0 &&
      !prevEff.isEarlyClose &&
      currentEffectiveHour >= diningRoomCloseHour &&
      currentEffectiveHour < prevEff.closeHour

    return {
      isOpen: true,
      badgeText: isDriveThruOnlyNow
        ? lang === 'en'
          ? 'Drive-Thru Only Now'
          : 'Solo Drive-Thru Ahora'
        : lang === 'en'
        ? 'Open Now'
        : 'Abierto Ahora',
      todayHours: lang === 'en' ? prevEff.labelEn : prevEff.labelEs,
      holidayName: null,
      isHolidaySpecial: false,
      isDriveThruOnlyNow,
      serviceNote: isDriveThruOnlyNow
        ? lang === 'en'
          ? `Dining Room closed at ${formatHour12V2(diningRoomCloseHour)} · Drive-Thru open until ${formatHour12V2(prevEff.closeHour)}`
          : `Comedor cerró ${buildAtTimeEs(diningRoomCloseHour)} · Drive-Thru abierto hasta ${buildAtTimeEs(prevEff.closeHour).replace(/^a /, '')}`
        : null,
    }
  }

  // 2. Día festivo cerrado todo el día (Viernes Santo / Navidad)
  if (todayEff.isClosedAllDay) {
    const cleanHolidayName = todayEff.rule
      ? formatCleanHolidayDisplayName(lang === 'en' ? todayEff.rule.holiday_name_en : todayEff.rule.holiday_name_es)
      : null
    return {
      isOpen: false,
      badgeText: lang === 'en' ? 'Closed for Holiday' : 'Cerrado por Día Festivo',
      todayHours: lang === 'en' ? todayEff.labelEn : todayEff.labelEs,
      holidayName: cleanHolidayName,
      isHolidaySpecial: true,
      isDriveThruOnlyNow: false,
      serviceNote: null,
    }
  }

  const isOpen = decimalHour >= todayEff.openHour && decimalHour < todayEff.closeHour
  const holidayName = todayEff.rule
    ? formatCleanHolidayDisplayName(lang === 'en' ? todayEff.rule.holiday_name_en : todayEff.rule.holiday_name_es)
    : null

  const earlyCloseTogetherNote = (closeStr: string) =>
    store.hasDriveThru
      ? lang === 'en'
        ? `Dining Room & Drive-Thru close together at ${closeStr}`
        : `Comedor y Drive-Thru cierran juntos a las ${closeStr}`
      : null

  if (isOpen) {
    const closeStr = formatHour12V2(todayEff.closeHour)
    const diningRoomCloseHour = todayEff.closeHour - earlyDiningHours
    // En cierres tempranos de 4:00 PM (Thanksgiving, 24 dic, 31 dic), Comedor y Drive-Thru cierran juntos -> NUNCA Drive-Thru Only
    const isDriveThruOnlyNow =
      earlyDiningHours > 0 &&
      !todayEff.isEarlyClose &&
      decimalHour >= diningRoomCloseHour &&
      decimalHour < todayEff.closeHour

    let serviceNote: string | null = null
    if (todayEff.isEarlyClose) {
      serviceNote = earlyCloseTogetherNote(closeStr)
    } else if (isDriveThruOnlyNow) {
      serviceNote =
        lang === 'en'
          ? `Dining Room closed at ${formatHour12V2(diningRoomCloseHour)} · Drive-Thru open until ${closeStr}`
          : `Comedor cerró ${buildAtTimeEs(diningRoomCloseHour)} · Drive-Thru abierto hasta ${buildAtTimeEs(todayEff.closeHour).replace(/^a /, '')}`
    }

    return {
      isOpen: true,
      badgeText: todayEff.isEarlyClose
        ? lang === 'en'
          ? `Closes early ${closeStr}`
          : `Cierre temprano ${closeStr}`
        : isDriveThruOnlyNow
        ? lang === 'en'
          ? 'Drive-Thru Only Now'
          : 'Solo Drive-Thru Ahora'
        : lang === 'en'
        ? 'Open Now'
        : 'Abierto Ahora',
      todayHours: lang === 'en' ? todayEff.labelEn : todayEff.labelEs,
      holidayName,
      isHolidaySpecial: Boolean(todayEff.rule),
      isDriveThruOnlyNow,
      serviceNote,
    }
  }

  // Antes de abrir en día de cierre temprano (ej. 24 dic 8:30 AM en Lynwood)
  if (todayEff.isEarlyClose && decimalHour < todayEff.openHour) {
    const openStr = formatHour12V2(todayEff.openHour)
    const closeStr = formatHour12V2(todayEff.closeHour)
    return {
      isOpen: false,
      badgeText:
        lang === 'en'
          ? `Opens ${openStr} · Closes ${closeStr}`
          : `Abre ${openStr} · Cierra ${closeStr}`,
      todayHours: lang === 'en' ? todayEff.labelEn : todayEff.labelEs,
      holidayName,
      isHolidaySpecial: true,
      isDriveThruOnlyNow: false,
      serviceNote: earlyCloseTogetherNote(closeStr),
    }
  }

  if (todayEff.isEarlyClose && decimalHour >= todayEff.closeHour) {
    const closeStr = formatHour12V2(todayEff.closeHour)
    return {
      isOpen: false,
      badgeText: lang === 'en' ? 'Closed · Holiday' : 'Cerrado por Día Festivo',
      todayHours: lang === 'en' ? todayEff.labelEn : todayEff.labelEs,
      holidayName,
      isHolidaySpecial: true,
      isDriveThruOnlyNow: false,
      serviceNote: earlyCloseTogetherNote(closeStr),
    }
  }

  if (todayEff.isLateOpen && decimalHour < todayEff.openHour) {
    const openStr = formatHour12V2(todayEff.openHour)
    return {
      isOpen: false,
      badgeText: lang === 'en' ? `Opens ${openStr} (Holiday)` : `Abre ${openStr} (Festivo)`,
      todayHours: lang === 'en' ? todayEff.labelEn : todayEff.labelEs,
      holidayName,
      isHolidaySpecial: true,
      isDriveThruOnlyNow: false,
      serviceNote: null,
    }
  }

  return {
    isOpen: false,
    badgeText: lang === 'en' ? 'Closed' : 'Cerrado',
    todayHours: lang === 'en' ? todayEff.labelEn : todayEff.labelEs,
    holidayName,
    isHolidaySpecial: Boolean(todayEff.rule),
    isDriveThruOnlyNow: false,
    serviceNote: null,
  }
}

/**
 * Saludo localizado basado en la hora real de America/Los_Angeles (normalizando medianoche 24 -> 0).
 */
export function getLaTimeGreeting(lang: 'es' | 'en', now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: 'numeric',
    hour12: false,
  }).formatToParts(now)
  let hour = parseInt(parts.find((p) => p.type === 'hour')?.value ?? '12', 10)
  if (Number.isNaN(hour) || hour === 24) hour = 0
  if (hour >= 5 && hour < 12) return lang === 'en' ? 'Good morning' : 'Buenos días'
  if (hour >= 12 && hour < 18) return lang === 'en' ? 'Good afternoon' : 'Buenas tardes'
  return lang === 'en' ? 'Good evening' : 'Buenas noches'
}

/**
 * Reloj compacto de barra de estado en America/Los_Angeles (actualizado por intervalo de 60s).
 */
export function getLaStatusClock(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  })
    .format(now)
    .replace(/\s?(AM|PM)$/i, '')
}

/**
 * Distancia geodésica en millas entre dos coordenadas.
 */
export function calculateDistanceMiles(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 3958.8
  const dLat = ((lat2 - lat1) * Math.PI) / 180
  const dLon = ((lon2 - lon1) * Math.PI) / 180
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2)
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
  return R * c
}

export const TOAST_FIESTA_PLATTERS_GROUP_GUID = '825ea368-39dc-4679-b3d8-dcaa52c6b540'
export const TOAST_FIESTA_PLATTERS_GROUP_HASH = `#menuGroup-${TOAST_FIESTA_PLATTERS_GROUP_GUID}`

export const TOAST_FIESTA_ITEM_PERMALINKS: Record<string, string> = {
  'd9f81551-b3a5-48df-b4ee-3aa9e670bf0e': '/item-15-20-people_d9f81551-b3a5-48df-b4ee-3aa9e670bf0e',
  'ae79ea50-d835-44b3-92a2-4e746e03fb10': '/item-20-25-people_ae79ea50-d835-44b3-92a2-4e746e03fb10',
  'e99e2f29-75d6-46e8-99e0-1cf072b636e5': '/item-25-30-people_e99e2f29-75d6-46e8-99e0-1cf072b636e5',
  '81e1e9f7-de80-4f50-80ef-5e3d76541ef0': '/item-30-40-people_81e1e9f7-de80-4f50-80ef-5e3d76541ef0',
}

export function isFiestaPlatterLiveItem(item: { guid?: string; name?: string } | null | undefined): boolean {
  if (!item) return false
  if (item.guid && Object.prototype.hasOwnProperty.call(TOAST_FIESTA_ITEM_PERMALINKS, item.guid)) {
    return true
  }
  const n = (item.name || '').toLowerCase()
  return /fiesta\s*platter|party\s*tray|\b(?:15\s*-\s*20|20\s*-\s*25|25\s*-\s*30|30\s*-\s*40)\s*people\b/i.test(n)
}

export function buildBranchFiestaPlatterUrl(
  store: Pick<V2AuthoritativeStore, 'toastDirectOrderingUrl'>,
  itemGuid?: string | null
): string {
  const base = store.toastDirectOrderingUrl.replace(/\/+$/, '')
  const itemPath = itemGuid ? TOAST_FIESTA_ITEM_PERMALINKS[itemGuid] : undefined
  const candidate = itemPath ? `${base}${itemPath}` : `${base}${TOAST_FIESTA_PLATTERS_GROUP_HASH}`
  if (isAllowedExternalOrderUrl(candidate)) {
    return candidate
  }
  return `https://order.toasttab.com/online/tacos-el-gavilan-lynwood-3220-e-imperial-hwy${TOAST_FIESTA_PLATTERS_GROUP_HASH}`
}

const ALLOWED_ORDER_HOSTS = [
  'order.online',
  'www.order.online',
  'order.toasttab.com',
  'tacosgavilan.com',
  'www.tacosgavilan.com',
  'doordash.com',
  'www.doordash.com',
  'maps.google.com',
  'www.google.com',
  'maps.apple.com',
]

/**
 * Construye URL de direcciones respetando Apple Maps en dispositivos iOS/Apple
 * y Google Maps en Android/Desktop.
 */
export function buildPlatformDirectionsUrl(address: string): string {
  const isApple =
    typeof navigator !== 'undefined' &&
    /iPhone|iPad|iPod|Macintosh/i.test(navigator.userAgent || '')
  if (isApple) {
    return `https://maps.apple.com/?daddr=${encodeURIComponent(address)}`
  }
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(address)}`
}

/**
 * Política deny-by-default para abrir enlaces externos únicamente en dominios HTTPS verificados.
 */
export function isAllowedExternalOrderUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return ALLOWED_ORDER_HOSTS.some(
      (allowed) => host === allowed || host.endsWith(`.${allowed}`)
    )
  } catch {
    return false
  }
}
