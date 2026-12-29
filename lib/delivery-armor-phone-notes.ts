/**
 * @module lib/delivery-armor-phone-notes
 * @description Puente en tiempo real entre la Contestadora IA (Kore 3.8 Live / teléfono) y la tableta
 *   de empaque **Delivery Armor** (`BlindajeDeliveryEmpaque`) para órdenes de DoorDash, Uber Eats,
 *   Grubhub y Tacos Gavilan Online (`Toast Online`).
 *
 * @businessRules
 * - Cuando un cliente de DoorDash, Uber Eats, Grubhub o pedido en línea llama para pedir **condimentos gratuitos**
 *   (salsas, chiles, limones, cebollas, servilletas, utensilios) o una **modificación sin costo** a un platillo
 *   ya pedido (ej. *"sin queso en el Taco Plate"*, *"sin cebolla en el burrito"*, *"tortillas de harina"*, *"salsa aparte"*):
 *   1. Identifica en vivo la orden exacta contra `fetchOffPremiseOrders(storeId)` (cubriendo órdenes en cocina `IN_KITCHEN`,
 *      listas para empacar `READY`, ya selladas `PACKED_AND_SEALED` antes de entregar al chofer y ya entregadas `DELIVERED`).
 *   2. Soporta códigos alfanuméricos incluyendo códigos solo-letras de Uber Eats (`ABCDE`), prefijos `DD`/`SF`/`CAV`/`GH`/`#`,
 *      nombres en formato `"Nombre InicialApellido"` (`"Cameron K"`, `"Ernesto L."`), similitud fonética (`areCustomerNamesConfusable`),
 *      filtro de plataforma y desempate por platillos pedidos (`orderedItemsHint`).
 *   3. Si la orden ya fue entregada al repartidor (`DELIVERED`), informa con honestidad que ya salió de la tienda
 *      sin hacer parpadear una orden que ya se fue.
 *   4. Si hay 2 órdenes activas ambiguas (ej. dos clientes llamados `"Maria"` en DoorDash), responde `outcome: 'AMBIGUOUS'`
 *      con pistas seguras sin revelar PII completo para que Kore pida inicial de apellido, código o un platillo.
 *   5. Al crear o fusionar una nota activa en `delivery_armor_phone_notes`, emite un ping ligero vía Supabase Realtime Broadcast
 *      (sin PII en el payload) al canal `blindaje-delivery-phone-notes-${storeId}` para alertar y hacer parpadear la orden
 *      en `< 500 ms` en la tableta Delivery Armor.
 *   6. Al marcar la cajera la nota como `applied` en la tableta, también resuelve automáticamente cualquier recado ligado
 *      en `phone_callback_requests` (`callback_id`) para evitar alertas obsoletas en `/order-ready-board`.
 * - **Aislamiento Operativo**: Las notas con `source = 'simulator'` no se muestran en las tabletas reales de tienda
 *   salvo que se solicite explícitamente `includeSimulator: true`.
 *
 * @dataFlow
 * - `phone-live-bridge` / `lib/phone-live-kore` / `lib/phone-agent` -> `createOrUpdateDeliveryArmorPhoneNote()`
 *   -> `fetchOffPremiseOrders()` -> `public.delivery_armor_phone_notes` (+ `phone_callback_requests`)
 *   -> Supabase Realtime Broadcast -> `/api/delivery-armor/orders` & `/api/delivery-armor/phone-notes` -> Tableta Delivery Armor.
 *
 * @notes
 * - Creado 2026-11-24 tras solicitud de Carlos para conectar llamadas telefónicas de condimentos/ajustes de plataformas
 *   DD/Uber/Grubhub directamente con parpadeo y sonido en la tableta Delivery Armor de empaque.
 * - Actualizado 2026-12-22 (v41 Delivery Self-Service): agrega `extractFreePackingCondimentsFromText`,
 *   `detectPaidDeliverySwapOrAdd` y `analyzeDeliverySelfServiceIntent` (cubriendo swaps contrastivos tipo
 *   "two Asada Burritos, not a torta", lados pagados como arroz/frijoles refritos/horchata, y cancel/reembolso/dirección
 *   exclusivos de plataforma); y en órdenes `READY`/`PACKED_AND_SEALED` convierte automáticamente en 1 solo turno
 *   condimentos gratis pedidos "adentro" (cebolla, cilantro, salsa, jalapeños) en condimentos aparte (`SENT_CONDIMENTS_ONLY_ALREADY_PREPARED`).
 * - Actualizado 2026-12-26 (v43 Forensic Audit Fixes — #148/#149/#150/#151):
 *   1) `matchDeliveryArmorOrderFromList`: descalifica `DELIVERED`/`UNCLAIMED_2H` antes de evaluar `AMBIGUOUS` entre órdenes activas;
 *      solo devuelve `ALREADY_DELIVERED` si no hay activas, si coincide el código exacto de la entregada o si `orderedItemsHint`
 *      coincide claramente mejor con la entregada que con la activa (caso Maya R. `#229` vs `#255`, `e9497da1`).
 *   2) `analyzeDeliverySelfServiceIntent` / `detectPaidDeliverySwapOrAdd`: evalúa `userText + reasonSummary` completo y bloquea
 *      falsos positivos `PAID_ITEM_CHANGE_BLOCKED` en quejas de tienda/baños/higiene/personal/seguridad/cobros/faltantes/no entrega
 *      (`95eb142e`). Las quejas de instalaciones/personal activan `isPostDeliveryDefectOrStoreIssue` y `isNonDeliverySpecialCategory`.
 *   3) `detectPaidDeliverySwapOrAdd`: descarta negaciones explícitas ("not adding items", "no estoy agregando comida") y evita que
 *      `PAID_LIST_SIDE_OR_DRINK_RE` salte a través de descripciones de la orden existente (`for my`/`to my order`/`para mi`),
 *      eliminando falsos positivos al describir platillos ya pedidos junto con condimentos gratis (`f0042b13`).
 *   4) `createOrUpdateDeliveryArmorPhoneNote`: limpia códigos de 3–4 dígitos que coincidan con el final de `callerPhone` cuando
 *      no empatan con ninguna orden real (`b4e09695` `"356"`), y evita asumir `TOAST_ONLINE` desde `"app"` genérico o sin plataforma.
 *   5) Dedupe semántico de condimentos (`Cebollas asadas` + `Cebollas asadas (aparte)` -> conserva `(aparte)`, `bc1b93c0`),
 *      limpieza de ruido `"| Solicita hablar con un representante..."` / `"Wants to speak to a representative..."` en resúmenes y
 *      depuración/truncado de `ordered_items_hint` con charla multi-turno `" | "` (`8049aa42`).
 */

import { supabaseAdmin } from '@/lib/supabase'
import { getCaliforniaBusinessDate } from '@/lib/business-date'
import { canAutoCloseCallbackFromDeliveryArmor } from '@/lib/phone-callback-validation'
import {
  areCustomerNamesConfusable,
  fetchOffPremiseOrders,
  type DeliveryPlatform,
  type OffPremiseOrder
} from '@/lib/delivery-armor'

export type DeliveryArmorNoteRequestType =
  | 'condiments'
  | 'item_modification'
  | 'both'
  | 'pickup_time_change'
  | 'wrong_store_stop'
  | 'wrong_store_prepare'
  | 'fiesta_platter_custom'
export type DeliveryArmorNoteStatus = 'pending' | 'acknowledged' | 'applied' | 'dismissed'
export type DeliveryArmorNoteMatchStatus = 'MATCHED' | 'UNMATCHED' | 'ALREADY_DELIVERED'

export interface FiestaPlatterCustomSpec {
  packageSize: '15-20' | '20-25' | '25-30' | '30-40'
  totalMeatLbs: number
  totalAguaGallons: number
  meats: Array<{ meat: string; lbs: number }>
  aguas: Array<{ flavor: string; gallons: number }>
  tortillas: string | null
  extraNotes: string | null
}

export interface DeliveryArmorPhoneNote {
  id: string
  storeId: number
  originStoreId: number | null
  relatedStoreId: number | null
  relatedNoteId: string | null
  businessDate: string
  source: 'twilio' | 'simulator' | 'manual'
  callId: string | null
  callbackId: string | null
  matchStatus: DeliveryArmorNoteMatchStatus
  toastOrderGuid: string | null
  toastDisplayNumber: string | null
  platform: DeliveryPlatform
  platformOrderKey: string | null
  shortOrderKey: string | null
  orderCustomerName: string | null
  orderStageAtAlert: string | null
  callerName: string
  callerPhone: string | null
  requestType: DeliveryArmorNoteRequestType
  noteSummaryEs: string
  noteSummaryEn: string | null
  requestedCondiments: string[]
  itemModifications: string[]
  orderedItemsHint: string | null
  requestedPickupTime: string | null
  originalPickupTime: string | null
  platterSpec: FiestaPlatterCustomSpec | null
  status: DeliveryArmorNoteStatus
  acknowledgedByName: string | null
  acknowledgedAt: string | null
  appliedByName: string | null
  appliedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface OrderMatchCandidate {
  order: OffPremiseOrder
  score: number
  codeScore: number
  nameScore: number
  itemScore: number
  platformScore: number
  stageScore: number
}

export interface DeliveryArmorOrderMatchResult {
  outcome: 'MATCHED_ACTIVE' | 'MATCHED_PACKED_NOT_HANDED' | 'ALREADY_DELIVERED' | 'AMBIGUOUS' | 'NOT_FOUND'
  matchedOrder: OffPremiseOrder | null
  candidates: Array<{
    orderGuid: string
    displayNumber: string
    platform: DeliveryPlatform
    shortOrderKey: string
    maskedCustomerName: string
    stage: string
    score: number
  }>
  totalActiveScanned: number
}

export interface CreateDeliveryArmorPhoneNoteParams {
  storeId: number
  source?: 'twilio' | 'simulator' | 'manual'
  callSid?: string | null
  callId?: string | null
  callbackId?: string | null
  platform?: string | null
  customerName: string
  orderCode?: string | null
  orderedItemsHint?: string | null
  callerName?: string | null
  callerPhone?: string | null
  requestType?: string | null
  noteSummaryEs: string
  noteSummaryEn?: string | null
  requestedCondiments?: string[] | null
  itemModifications?: string[] | null
  /** Si true, reemplaza la lista previa de condimentos al editar una nota activa en vez de solo anexar. */
  replaceCondiments?: boolean
  confirmSaveUnmatched?: boolean
  /** Opcional: para pruebas unitarias o inyección de órdenes en memoria sin llamar a Toast. */
  ordersOverride?: OffPremiseOrder[]
}

export interface CreateDeliveryArmorPhoneNoteResult {
  ok: boolean
  outcome:
    | 'SENT_TO_TABLET'
    | 'SENT_TO_TABLET_REOPEN_BAG'
    | 'SENT_CONDIMENTS_ONLY_ALREADY_PREPARED'
    | 'SENT_UNMATCHED_BANNER'
    | 'ALREADY_PREPARED_NO_ITEM_MOD'
    | 'PAID_ITEM_CHANGE_BLOCKED'
    | 'ALREADY_DELIVERED'
    | 'AMBIGUOUS'
    | 'NOT_FOUND'
    | 'MISSING_INFO'
  updatedExisting?: boolean
  note?: DeliveryArmorPhoneNote | null
  matchedOrder?: {
    orderGuid: string
    displayNumber: string
    platform: DeliveryPlatform
    platformOrderKey: string
    shortOrderKey: string
    customerName: string
    stage: string
  } | null
  ambiguousCandidates?: Array<{
    platform: DeliveryPlatform
    maskedCustomerName: string
    shortOrderKey: string
    stage: string
  }>
  messageEs: string
  messageEn: string
}

function foldAscii(raw: string | null | undefined): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function normalizeDeliveryPlatformInput(raw: string | null | undefined): DeliveryPlatform | null {
  const s = foldAscii(raw)
  if (!s) return null
  if (/\b(doordash|door\s*dash|doradash|todash|dd|caviar|cav|dortmund|gordas|ordash)\b/i.test(s)) return 'DOORDASH'
  if (/\b(uber|ubereats|uber\s*eats|ue|postmates)\b/i.test(s)) return 'UBER_EATS'
  if (/\b(grubhub|grub\s*hub|gh|seamless)\b/i.test(s)) return 'GRUBHUB'
  if (/\b(toast|tacos\s*gavilan|tacosgavilan|order\s*online|online|web|website|pickup)\b/i.test(s)) return 'TOAST_ONLINE'
  return null
}

export function formatPlatformLabel(platform: DeliveryPlatform): string {
  switch (platform) {
    case 'DOORDASH':
      return 'DoorDash'
    case 'UBER_EATS':
      return 'Uber Eats'
    case 'GRUBHUB':
      return 'Grubhub'
    case 'TOAST_ONLINE':
      return 'Tacos Gavilan Online'
    case 'TAKEOUT':
      return 'Takeout'
    default:
      return 'Delivery'
  }
}

export interface PaidDeliverySwapOrAddResult {
  isPaidDishSwap: boolean
  isPaidUpgradeOrAdd: boolean
  isPaidItemSwapOrAdd: boolean
  isThirdPartyPickupAuth: boolean
}

export interface DeliverySelfServiceIntentAnalysis extends PaidDeliverySwapOrAddResult {
  platform: 'DOORDASH' | 'UBER_EATS' | 'GRUBHUB' | 'TOAST_ONLINE' | null
  isThirdPartyDelivery: boolean
  isPlatformOnlyCancelRefundOrAddress: boolean
  isPostDeliveryDefectOrStoreIssue: boolean
  isFreeCondimentOrNoCostMod: boolean
  isVagueDeliveryRequest: boolean
  isNonDeliverySpecialCategory: boolean
  condiments: string[]
  modifications: string[]
}

function foldAsciiPreserveClauses(raw: string | null | undefined): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Extrae únicamente condimentos genuinos de estación de empaque ($0.00) ignorando negaciones simples o compuestas
 * (ej. "sin cebolla ni cilantro", "no onions or cilantro", "sin salsa").
 */
export function extractFreePackingCondimentsFromText(
  rawText: string,
  options?: { sideSuffix?: boolean }
): string[] {
  const clauseNorm = foldAsciiPreserveClauses(rawText)
  if (!clauseNorm) return []

  const COND_NOUN_GROUP =
    '(?:ceboll(?:a|ita)s?(?:\\s+(?:asad[ao]s?|frit[ao]s?))?|onions?|grilled\\s+onions?|cilantro|salsas?(?:\\s+(?:roja|verde|red|green|picante|hot))?|(?:red|green|hot)\\s+(?:salsa|sauce)s?|chiles?(?:\\s+asad[ao]s?)?|jalapenos?(?:\\s+asad[ao]s?)?|grilled\\s+jalapenos?|limon(?:es)?|limes?|lemons?|rabanos?|radish(?:es)?|frijol(?:es)?(?:\\s+de\\s+la\\s+olla)?|(?:whole\\s+(?:pinto\\s+)?|pot\\s+)?beans)'
  const negatedCondRe = new RegExp(
    `\\b(?:sin|no|without|hold(?:\\s+the)?|skip(?:\\s+the)?|quitar(?:\\s+(?:el|la|los|las))?|remove(?:\\s+the)?)\\s+(?:(?:el|la|los|las|the)\\s+)?${COND_NOUN_GROUP}(?:\\s*(?:,|\\by\\b|\\be\\b|\\bni\\b|\\bor\\b|\\band\\b)\\s*(?:(?:sin|no)\\s+)?${COND_NOUN_GROUP}){0,3}\\b`,
    'gi'
  )
  const positiveProbe = clauseNorm.replace(negatedCondRe, ' ')

  const conds: string[] = []
  const addCond = (label: string, edible = true) => {
    const finalLabel = options?.sideSuffix && edible && !/\(aparte\)/i.test(label) ? `${label} (aparte)` : label
    if (!conds.includes(finalLabel)) conds.push(finalLabel)
  }

  if (/\b(?:frijol(?:es)?\s+de\s+la\s+olla|pot\s+beans|whole\s+(?:pinto\s+)?beans)\b/i.test(positiveProbe)) {
    addCond('Frijoles de la olla')
  }
  const hasGreenAndRedSauce =
    /\b(?:(?:green|verde)\s+(?:and|y|or|o)\s+(?:red|roja)|(?:red|roja)\s+(?:and|y|or|o)\s+(?:green|verde))\s+(?:salsas?|sauces?)\b/i.test(
      positiveProbe
    ) ||
    /\bsalsas?\s+(?:(?:roja\s+(?:y|o)\s+verde)|(?:verde\s+(?:y|o)\s+roja))\b/i.test(positiveProbe)
  if (hasGreenAndRedSauce) {
    addCond('Salsa verde')
    addCond('Salsa roja')
  } else {
    if (/\b(?:salsa\s+verde|green\s+(?:salsa|sauce)s?|verde\s+sauce)\b/i.test(positiveProbe)) addCond('Salsa verde')
    if (/\b(?:salsa\s+roja|red\s+(?:salsa|sauce)s?|hot\s+(?:salsa|sauce)s?)\b/i.test(positiveProbe)) addCond('Salsa roja')
  }
  if (!conds.some((c) => /salsa/i.test(c)) && /\b(?:salsas?|hot\s+sauce)\b/i.test(positiveProbe)) {
    addCond('Salsas')
  }
  if (/\b(?:limon(?:es)?|limes?|lemons?)\b/i.test(positiveProbe)) addCond('Limones')

  const hasGrilledOnions = /\b(?:ceboll(?:a|ita)s?\s+(?:asad[ao]s?|frit[ao]s?)|grilled\s+onions?)\b/i.test(positiveProbe)
  if (hasGrilledOnions) addCond('Cebollas asadas')
  const hasRawOnion = !hasGrilledOnions && /\b(?:cebollas?|onions?)\b/i.test(positiveProbe)
  const hasCilantro = /\bcilantro\b/i.test(positiveProbe)
  if (hasRawOnion && hasCilantro) {
    addCond('Cebolla y cilantro')
  } else {
    if (hasRawOnion) addCond('Cebolla')
    if (hasCilantro) addCond('Cilantro')
  }

  if (/\b(?:chiles?\s+asad[ao]s?|jalapenos?\s+asad[ao]s?|grilled\s+jalapenos?)\b/i.test(positiveProbe)) {
    addCond('Chiles asados')
  } else if (/\b(?:jalapenos?|chiles?)\b/i.test(positiveProbe)) {
    addCond('Jalapeños')
  }
  if (/\b(?:rabanos?|radish(?:es)?)\b/i.test(positiveProbe)) addCond('Rábanos')
  if (/\b(?:servilletas?|napkins?)\b/i.test(positiveProbe)) addCond('Servilletas', false)
  if (/\b(?:cubiertos?|tenedor(?:es)?|cucharas?|utensils?|forks?|spoons?)\b/i.test(positiveProbe)) addCond('Cubiertos', false)
  if (/\b(?:popotes?|straws?)\b/i.test(positiveProbe)) addCond('Popotes', false)

  return conds
}

export function extractNoCostDeliveryModsFromText(rawText: string): string[] {
  const norm = foldAscii(rawText)
  if (!norm) return []
  const mods: string[] = []
  const addMod = (m: string) => {
    if (!mods.includes(m)) mods.push(m)
  }
  const rem =
    '(?:sin|no|without|quitar(?:le|me)?|quita(?:le)?|no\\s+le\\s+pong(?:an|as|a)|remove|take\\s+off|hold|leave\\s+off)\\s+(?:(?:el|la|los|las|the)\\s+)?'
  if (new RegExp(`\\b${rem}(?:cebollas?|onions?)\\b`, 'i').test(norm)) addMod('Sin cebolla')
  if (
    new RegExp(`\\b${rem}cilantro\\b`, 'i').test(norm) ||
    /\b(?:sin|no|without|quitar(?:le|me)?|remove|hold)\s+(?:(?:la|el|the)\s+)?(?:cebollas?|onions?)\s+(?:ni|y|or|and)\s+(?:(?:el|the)\s+)?cilantro\b/i.test(norm)
  ) {
    addMod('Sin cilantro')
  }
  if (new RegExp(`\\b${rem}(?:queso|cheese)\\b`, 'i').test(norm)) addMod('Sin queso')
  if (new RegExp(`\\b${rem}(?:frijol(?:es)?|beans)\\b`, 'i').test(norm)) addMod('Sin frijoles')
  if (new RegExp(`\\b${rem}(?:arroz|rice)\\b`, 'i').test(norm)) addMod('Sin arroz')
  if (new RegExp(`\\b${rem}(?:crema|sour\\s*cream)\\b`, 'i').test(norm)) addMod('Sin crema')
  if (new RegExp(`\\b${rem}(?:guacamole|aguacate|avocado)\\b`, 'i').test(norm)) addMod('Sin guacamole')
  if (new RegExp(`\\b${rem}(?:lechuga|lettuce)\\b`, 'i').test(norm)) addMod('Sin lechuga')
  if (new RegExp(`\\b${rem}(?:tomate|tomato(?:es)?)\\b`, 'i').test(norm)) addMod('Sin tomate')
  if (new RegExp(`\\b${rem}(?:mayonesa|mayo(?:nnaise)?)\\b`, 'i').test(norm)) addMod('Sin mayonesa')
  if (new RegExp(`\\b${rem}(?:hielo|ice)\\b`, 'i').test(norm) || /\b(?:poco\s+hielo|light\s+ice)\b/i.test(norm)) {
    addMod('Sin hielo')
  }
  if (/\b(?:salsa\s+aparte|salsa\s+on\s+the\s+side)\b/i.test(norm)) addMod('Salsa aparte')
  if (/\b(?:tortillas?\s+de\s+harina|flour\s+tortillas?)\b/i.test(norm)) addMod('Tortillas de harina')
  if (/\b(?:tortillas?\s+de\s+maiz|corn\s+tortillas?)\b/i.test(norm)) addMod('Tortillas de maíz')
  if (/\b(?:mitad\s+y\s+mitad|half\s+and\s+half|mitad\s+(?:asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas))\b/i.test(norm)) {
    addMod('Mitad y mitad')
  }
  if (/\b(?:partid[oa]\s+en\s+dos|cut\s+in\s+half)\b/i.test(norm)) addMod('Partido en dos')
  if (/\b(?:bien\s+dorad[oa]|extra\s+crispy|tortilla\s+dorada|carne\s+dorada)\b/i.test(norm)) addMod('Bien dorado')
  if (
    /\b(?:adentro|dentro\s+del?\s+(?:burrito|taco|sope|torta|quesadilla)|inside\s+(?:my|the)\s+(?:burrito|taco|sope|torta|quesadilla))\b/i.test(
      norm
    )
  ) {
    addMod('Verdura/salsa adentro del platillo')
  }
  const MEAT_GROUP = '(asada|al\\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa)'
  const formatMeatLabel = (rawMeat: string) => {
    const m = rawMeat.trim().toLowerCase()
    if (m === 'chicken') return 'Pollo'
    if (m === 'al pastor') return 'Pastor'
    return m.charAt(0).toUpperCase() + m.slice(1)
  }
  const meatSwapDirect = norm.match(
    new RegExp(
      `\\b(?:cambiar(?:le|me)?|cambia|change|switch|swap|hacerl[oa]|make\\s+it)\\s+(?:(?:la|el|mi|the|my)\\s+)?(?:(?:carne|meat|burrito|taco|torta|quesadilla|mulita|sope|plato)\\s+)?(?:(?:regular|super)\\s+)?(?:(?:de|from|of)\\s+${MEAT_GROUP}\\s+)?(?:a|por|para|to|for|into|with)\\s+(?:(?:un|una|uno|a|an|the)\\s+)?(?:(?:burrito|taco|torta|quesadilla|mulita|sope|plato)\\s+)?(?:de\\s+)?${MEAT_GROUP}\\b`,
      'i'
    )
  )
  const meatSwapInstead = !meatSwapDirect
    ? norm.match(
        new RegExp(
          `\\b(?:en\\s+vez\\s+de|en\\s+lugar\\s+de|instead\\s+of)\\s+(?:(?:carne\\s+)?(?:de\\s+)?)?${MEAT_GROUP}\\b[^.?!|;]{0,35}\\b${MEAT_GROUP}\\b`,
          'i'
        )
      )
    : null
  if (meatSwapDirect && meatSwapDirect[2]) {
    addMod(`Cambiar carne a ${formatMeatLabel(meatSwapDirect[2])}`)
  } else if (meatSwapInstead && meatSwapInstead[2]) {
    addMod(`Cambiar carne a ${formatMeatLabel(meatSwapInstead[2])}`)
  } else if (/\b(?:cambiar(?:le|me)?|cambia|change|switch|swap)\s+(?:(?:la|the|de)\s+)?(?:carne|meat)\b/i.test(norm)) {
    addMod('Cambio de carne (mismo platillo)')
  }
  return mods
}

const DISH_SWAP_FAMILIES_GLOBAL_RE =
  /(?:taco\s+plates?|fiesta\s+platters?|burritos?|tacos?|platos?|plates?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|charolas?|aguas?\s+frescas?|horchatas?|jamaicas?|tamarindos?|champurrados?|flan(?:es)?|cheesecakes?|sodas?|bebidas?|drinks?)/g

function normalizeDishSwapFamily(d: string): string {
  if (/taco\s+plate/.test(d)) return 'taco_plate'
  if (/^taco/.test(d)) return 'taco'
  if (/^burrito/.test(d)) return 'burrito'
  if (/^plato|^plate/.test(d)) return 'plate'
  if (/^quesadilla/.test(d)) return 'quesadilla'
  if (/^mulita/.test(d)) return 'mulita'
  if (/^torta/.test(d)) return 'torta'
  if (/^sope/.test(d)) return 'sope'
  if (/^nacho/.test(d)) return 'nachos'
  if (/fiesta|charola/.test(d)) return 'platter'
  if (/agua|horchata|jamaica|tamarindo|champurrado|soda|bebida|drink/.test(d)) return 'drink'
  if (/flan|cheesecake/.test(d)) return 'dessert'
  return d
}

const FACILITY_STAFF_OR_STORE_COMPLAINT_RE =
  /\b(?:restrooms?|bathrooms?|banos?|toilets?|urinals?|inodoros?|sinks?|lavabos?|dirty|suci[oa]s?|filthy|cleanliness|limpieza|unsanitary|unclean|hygiene|higiene|health\s+(?:code|department)|salubridad|rude|groser[oa]s?|disrespectful|irrespetuos[oa]|unprofessional|bad\s+attitude|mala\s+actitud|mal\s+trato|mal\s+servicio|bad\s+service|horrible\s+service|pesimo\s+servicio|yell(?:ed|ing)\s+at|grit(?:o|aron)|harass(?:ed|ment)?|acoso|discriminat(?:ed|ion)|discriminacion|parking|estacionamiento|air\s+condition(?:ing|er)?|aire\s+acondicionado|a\/c|ac|leak(?:ed|ing|s)?|fuga(?:s)?|gotera(?:s)?|wet\s+floor|piso\s+mojado|slippery|resbaloso|water\s+(?:leak(?:ed|ing)?|spill(?:ed|ing)?|on\s+the\s+floor|everywhere|damage|dripping|flood(?:ing)?|pipe|fountain|heater|pressure|is\s+off|was\s+off|out|shut\s*off|dirty|issue|problem)|no\s+water|sin\s+agua|dirty\s+water|agua\s+sucia|fuga\s+de\s+agua|agua\s+(?:en\s+el\s+piso|tirada|regada)|cockroach(?:es)?|cucaracha(?:s)?|rodent(?:s)?|roedor(?:es)?|rat(?:s|a|as|on|ones)?|mice|mouse|pest(?:s)?|plaga(?:s)?|flies|mosca(?:s)?|trash|basura|unsafe|inseguro|spill(?:ed|ing)?|derrame|(?:file|make|leave|submit|poner|hacer|presentar)\s+(?:a\s+|una\s+)?(?:complaint|queja))\b/i

const POST_DELIVERY_DEFECT_OR_MISSING_RE =
  /\b(?:me\s+(?:dieron|entregaron|mandaron|enviaron)|they\s+gave\s+me|gave\s+me\s+(?:a|an|the\s+wrong)|received\s+(?:the\s+wrong|a\s+wrong|incomplete)|got\s+(?:the\s+)?wrong|arrived\s+(?:wrong|cold|missing|incomplete)|llego\s+(?:mal|fria|frio|incomplet[oa]|equivocad[oa]|sin)|no\s+llego|no\s+ha\s+llegado|no\s+se\s+ha\s+entregado|no\s+me\s+(?:la\s+|lo\s+|las\s+|los\s+)?entregaron|no\s+entregaron|no\s+recibi|no\s+hemos\s+recibido|not\s+delivered|wasnt\s+delivered|hasnt\s+been\s+delivered|was\s+not\s+delivered|has\s+not\s+been\s+delivered|never\s+(?:arrived|delivered|received|got)|didnt\s+(?:get|receive|come\s+with|include)|did\s+not\s+(?:get|receive|come\s+with|include)|quiero\s+mi\s+comida|antes\s+de\s+que\s+cierren|driver\s+(?:never|stole|cancelled|left)|repartidor\s+(?:nunca|robo|no\s+llego)|falto|faltaron|incomplet[oa]|items?\s+missing|missing\s+(?:my|the|a|an|two|three|\d+|items?|food|tacos?|burritos?|drinks?|salsas?|horchata|quesadilla|mulita|torta|plate|order)|forgot\s+(?:my|the|to\s+(?:put|give|include))|no\s+(?:venia|venian|vino|vinieron|traia|trajeron|pusieron|me\s+dieron)|cabello|pelo|hair|crudo|raw|quemad[oa]|burned|spoiled|echad[oa]\s+a\s+perder|stale|food\s+poisoning|intoxicacion|cobro\s+doble|double\s+charged|charged\s+twice|me\s+cobraron\s+(?:doble|dos\s+veces|de\s+mas)|overcharged|unauthorized\s+charge|cargo\s+no\s+reconocido|store\s+(?:showing|says)\s+closed|aparece\s+cerrad[oa]|muestra\s+cerrad[oa])\b/i

const PAID_DISAVOWAL_RE =
  /\b(?:(?:im|i\s+am|were|we\s+are)\s+)?(?:not\s+adding\s+(?:any\s+)?(?:items?|food|dishes?|drinks?|sides?|platillos?|comida|nada(?:\s+con\s+costo)?)|no\s+(?:estoy|estamos|quiero|queremos|estaba)\s+(?:agregando|anadiendo|agregar|anadir|sumando|sumar)\s+(?:ningun[ao]?\s+)?(?:comida|platillos?|articulos?|items?|bebidas?|lados?|nada(?:\s+con\s+costo)?)|no\s+(?:extra|paid)\s+(?:items?|food|drinks?|sides?)|sin\s+agregar\s+(?:comida|platillos?|articulos?|bebidas?)|just\s+(?:adding|want(?:ing)?|asking\s+for)\s+(?:some\s+)?(?:free\s+)?condiments?|only\s+(?:adding|want(?:ing)?|asking\s+for)\s+(?:some\s+)?(?:free\s+)?condiments?|solo\s+(?:agreg(?:ar|o)|quiero|pido)\s+(?:unos?\s+)?condimentos?(?:\s+gratis)?)\b/gi

/**
 * Detecta deterministamente si el cliente pide un cambio de platillo con costo (ej. Torta -> Super Burrito,
 * "two Asada Burritos, not a torta"), subir Regular -> Super, o agregar comida/bebidas/lados pagados
 * (arroz, frijoles refritos, guacamole, queso, horchata, tacos/burritos extra), sin disparar falsos positivos
 * por "sin arroz"/"frijoles de la olla", negaciones explícitas ("not adding items"), quejas de tienda/baño/faltantes
 * ni por mencionar sus platillos para identificar la orden o autorizar recolección.
 */
export function detectPaidDeliverySwapOrAdd(rawText: string): PaidDeliverySwapOrAddResult {
  const flat = foldAscii(rawText)
  const clauseRaw = foldAsciiPreserveClauses(rawText)
  if (!flat) {
    return {
      isPaidDishSwap: false,
      isPaidUpgradeOrAdd: false,
      isPaidItemSwapOrAdd: false,
      isThirdPartyPickupAuth: false
    }
  }

  const isThirdPartyPickupAuth =
    /\b(?:va\s+a\s+recoger|pasara\s+a\s+recoger|viene\s+a\s+recoger|recogera|recoge\s+(?:la\s+orden|el\s+pedido|por\s+mi)|autoriz(?:a|o|ado|ada|ando|acion)|recoleccion\s+por\s+(?:tercero|familiar)|tercero\s+autorizado|will\s+pick\s*up|picking\s+up\s+(?:for|my)|authorized\s+to\s+pick\s*up|my\s+(?:son|daughter|husband|wife|brother|sister|friend|partner)\s+(?:is\s+|will\s+)?pick(?:ing)?\s*up|mi\s+(?:hijo|hija|esposo|esposa|hermano|hermana|mama|papa|primo|prima|amigo|amiga|pareja))\b/.test(
      flat
    )

  // v43: Quejas de instalaciones/higiene/personal o un último segmento de faltante/no-entrega NUNCA deben bloquearse como cambio pagado.
  const pipeSegments = clauseRaw
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean)
  const latestSegment = pipeSegments.length > 0 ? pipeSegments[pipeSegments.length - 1] : clauseRaw
  if (
    FACILITY_STAFF_OR_STORE_COMPLAINT_RE.test(clauseRaw) ||
    POST_DELIVERY_DEFECT_OR_MISSING_RE.test(latestSegment)
  ) {
    return {
      isPaidDishSwap: false,
      isPaidUpgradeOrAdd: false,
      isPaidItemSwapOrAdd: false,
      isThirdPartyPickupAuth
    }
  }

  const clauseNoDisavowal = clauseRaw.replace(PAID_DISAVOWAL_RE, ' ').replace(/\s+/g, ' ').trim()
  const flatNoDisavowal = foldAscii(clauseNoDisavowal)
  if (!flatNoDisavowal) {
    return {
      isPaidDishSwap: false,
      isPaidUpgradeOrAdd: false,
      isPaidItemSwapOrAdd: false,
      isThirdPartyPickupAuth
    }
  }

  let isPaidDishSwap = false
  const MEAT_TOKEN_RE = /\b(?:asada|pastor|al\s+pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa|cubana|carne)\b/
  const MEATLESS_CHEAPER_RE = /\b(?:solo\s+queso|de\s+queso|queso|cheese|frijol(?:es)?|beans|bean\s+and\s+cheese|beans\s+cheese)\b/
  const checkDishPair = (leftSeg: string, rightSeg: string, allowRegularToSuperUpgrade: boolean) => {
    const leftMatches = leftSeg.match(DISH_SWAP_FAMILIES_GLOBAL_RE) || []
    const rightMatches = rightSeg.match(DISH_SWAP_FAMILIES_GLOBAL_RE) || []
    const leftDish = leftMatches.length > 0 ? leftMatches[leftMatches.length - 1] : ''
    const rightDish = rightMatches.length > 0 ? rightMatches[0] : ''
    if (!leftDish || !rightDish) return false
    if (normalizeDishSwapFamily(leftDish) !== normalizeDishSwapFamily(rightDish)) return true
    if (allowRegularToSuperUpgrade && !/\bsuper\b/.test(leftSeg) && /\bsuper\b/.test(rightSeg)) return true
    if (
      allowRegularToSuperUpgrade &&
      MEATLESS_CHEAPER_RE.test(leftSeg) &&
      !MEAT_TOKEN_RE.test(leftSeg) &&
      MEAT_TOKEN_RE.test(rightSeg)
    ) {
      return true
    }
    return false
  }

  const explicitSwapRe =
    /\b(?:cambiar|cambia|cambiame|change|swap|switch|replace|convertir|convert)\s+(?:(?:my|the|mi|la)\s+(?:order|orden|item|platillo)\s+)?(?:(?:from|de)\s+)?(?:el\s+|la\s+|los\s+|las\s+|un\s+|una\s+|my\s+|the\s+|one\s+|two\s+|three\s+|\d+\s+|a\s+|an\s+)?([a-z0-9\s]{2,42}?)\s+(?:por|a|para|to|for|into|with)\s+(?:un\s+|una\s+|unos\s+|unas\s+|el\s+|la\s+|a\s+|an\s+|the\s+|one\s+|two\s+|three\s+|\d+\s+)?([a-z0-9\s]{2,42})\b/g
  for (const m of flatNoDisavowal.matchAll(explicitSwapRe)) {
    if (checkDishPair(m[1].trim(), m[2].trim(), true)) {
      isPaidDishSwap = true
      break
    }
  }

  if (!isPaidDishSwap) {
    const insteadSwapRe =
      /\b(?:en\s+vez\s+de|en\s+lugar\s+de|instead\s+of)\s+(?:el\s+|la\s+|un\s+|una\s+|the\s+|a\s+|an\s+|one\s+)?([a-z0-9\s]{2,42}?)\s+(?:quiere|quiero|poner|pon|dar|make\s+it|wants?|give\s+me|send|i\s+want|it\s+should\s+be|supposed\s+to\s+be)?\s*(?:un\s+|una\s+|unos\s+|unas\s+|el\s+|la\s+|a\s+|an\s+|the\s+|one\s+|two\s+|three\s+|\d+\s+)?([a-z0-9\s]{2,42})\b/g
    for (const m of flatNoDisavowal.matchAll(insteadSwapRe)) {
      if (checkDishPair(m[1].trim(), m[2].trim(), true)) {
        isPaidDishSwap = true
        break
      }
    }
  }

  if (!isPaidDishSwap) {
    // Contrastivo sin verbo explícito: "It's supposed to be two Asada Burritos. Not a torta." / "Dos burritos de asada, no una torta."
    const contrastiveSwapRe =
      /\b([a-z0-9\s]{2,44}?)\s+(?:not\s+(?:a|an|the|one|my)|y\s+no\s+(?:un|una|el|la)|no\s+(?:un|una)\s+)\s*([a-z0-9\s]{2,34})\b/g
    for (const m of flatNoDisavowal.matchAll(contrastiveSwapRe)) {
      if (checkDishPair(m[1].trim(), m[2].trim(), false)) {
        isPaidDishSwap = true
        break
      }
    }
  }

  let isPaidUpgradeOrAdd = false
  if (!isThirdPartyPickupAuth) {
    const clauses = clauseNoDisavowal
      .split(/[.?!|;]+/)
      .map((c) => c.trim())
      .filter(Boolean)

    const UPGRADE_SUPER_RE =
      /\b(?:hacerl[oa]\s+super|cambiar(?:l[oa])?\s+a\s+super|subir(?:l[oa])?\s+a\s+super|upgrade\s+(?:to\s+)?(?:a\s+)?super|make\s+(?:it|my\s+\w+|the\s+\w+)\s+(?:a\s+)?super)\b/
    const PAID_EXTRA_DIRECT_RE =
      /\b(?:extra|doble|double|more|mas)\s+(?:carne|meat|asada|pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo|queso|cheese|guacamole|guac|aguacate|avocado|crema|sour\s+cream|arroz|rice|frijol(?:es)?\s+(?:refritos?|molidos?)|refried\s+beans|tortillas?)\b/
    const PAID_ADD_DIRECT_RE =
      /\b(?:agregar(?:le|me)?|anadir(?:le|me)?|sumar(?:le|me)?|incluir(?:le|me)?|poner(?:le|me)?|add|also\s+(?:add|get|want)|throw\s+in|tambien\s+(?:agregar|anadir|poner|quiero))\s+(?:(?:me|us|in|on|to\s+(?:my|the)\s+order)\s+)?(?:un|una|unos|unas|dos|tres|cuatro|\d+|a|an|one|two|three|four|some|another|more|extra|side\s+of|orden\s+de|un\s+lado\s+de|un\s+vaso\s+de)?\s*(?:super\s+|regular\s+|large\s+|medium\s+|grande\s+|median[oa]\s+)?(?:burritos?|tacos?|tortas?|quesadillas?|mulitas?|sopes?|platos?|plates?|nachos?|bebidas?|drinks?|horchatas?|jamaicas?|tamarindos?|aguas?\s+frescas?|sodas?|cokes?|sprites?|champurrados?|cafes?(?:\s+de\s+olla)?|coffees?|flan(?:es)?|cheesecakes?|arroz|rice|guacamole|guac|queso|cheese|crema|sour\s+cream|frijol(?:es)?\s+(?:refritos?|molidos?)|refried\s+beans|tortillas?\s+extra|docena\s+de\s+tortillas?)\b/
    // Lista compuesta bajo "extra / add / agregar" que incluye lados/bebidas pagados; se detiene antes de frases que describen la orden existente ("for my", "to my order", "para mi", "orden de", ":", "(")
    const PAID_LIST_SIDE_OR_DRINK_RE =
      /\b(?:extra|add|agregar(?:le|me)?|anadir(?:le|me)?|incluir(?:le|me)?|also\s+add)\b(?:(?!(?:[.?!|;:()]|\b(?:for|para|sobre)\s+(?:my|the|mi|la|el|our|this|esta|one|two|three|four|five|six|a|an|un|una|\d+)\b|\bto\s+(?:my|the|our|this)\s+(?:\w+\s+)?(?:order|orden|pedido)\b|\bto\s+(?:one|two|three|four|five|six|a|an|un|una|\d+)\b|\b(?:order|orden|pedido)\s+(?:of|de|with|con|has|is|was|tiene)\b)).){0,65}(?:,|(?:\band\b|\by\b))\s*(?:extra\s+|a\s+|an\s+|un\s+|una\s+|some\s+|side\s+of\s+|lado\s+de\s+)?(?:arroz|rice|refried\s+beans|frijol(?:es)?\s+(?:refritos?|molidos?)|guacamole|guac|queso|cheese|sour\s+cream|crema|horchata|jamaica|tamarindo|champurrado|flan|cheesecake|coke|sprite|soda|bebida|drink)\b/
    const EXPLICIT_PAID_SIDE_RE =
      /\b(?:side\s+of\s+(?:rice|beans|refried\s+beans|guacamole|cheese|meat|carne)|(?:un\s+)?lado\s+de\s+(?:arroz|frijol(?:es)?\s+(?:refritos?|molidos?)|guacamole|queso|carne)|orden\s+de\s+(?:arroz|frijol(?:es)?|tortillas?|carne))\b/

    for (const clause of clauses) {
      // Quitar negaciones y remociones activas ("sin arroz", "quitarle el arroz", "remove the rice", "no cheese") antes de evaluar lados pagados
      const clauseNoNeg = clause.replace(
        /\b(?:sin|no|without|quitar(?:le|me)?|quita(?:le)?|no\s+le\s+pong(?:an|as|a)|remove|take\s+off|hold|leave\s+off)\s+(?:(?:el|la|los|las|the)\s+)?(?:arroz|rice|frijol(?:es)?|beans|queso|cheese|guacamole|aguacate|crema|sour\s+cream|tortillas?)\b/g,
        ' '
      )
      const isPureOrderRecap =
        /^\s*(?:(?:i\s+)?(?:already\s+)?(?:just\s+)?ordered|my\s+order\s+(?:is|has|was|includes?)|ordered\s+items?|items?\s+ordered|ya\s+(?:pedi|ordene)|pedi|ordene|(?:mi|la)\s+orden\s+(?:es|tiene|incluye))\b/.test(
          clauseNoNeg
        ) && !/\b(?:add|extra|agregar|anadir|incluir|cambiar|change|swap|upgrade|super)\b/.test(clauseNoNeg)
      if (isPureOrderRecap) continue

      const clauseWithoutPotBeans = clauseNoNeg.replace(
        /\b(?:frijol(?:es)?\s+de\s+la\s+olla|whole\s+(?:pinto\s+)?beans|pot\s+beans)\b/g,
        ' '
      )
      if (
        UPGRADE_SUPER_RE.test(clauseWithoutPotBeans) ||
        PAID_EXTRA_DIRECT_RE.test(clauseWithoutPotBeans) ||
        PAID_ADD_DIRECT_RE.test(clauseWithoutPotBeans) ||
        PAID_LIST_SIDE_OR_DRINK_RE.test(clauseWithoutPotBeans) ||
        EXPLICIT_PAID_SIDE_RE.test(clauseWithoutPotBeans)
      ) {
        isPaidUpgradeOrAdd = true
        break
      }
    }
  }

  const effectivePaidSwap = !isThirdPartyPickupAuth && isPaidDishSwap
  return {
    isPaidDishSwap: effectivePaidSwap,
    isPaidUpgradeOrAdd,
    isPaidItemSwapOrAdd: effectivePaidSwap || isPaidUpgradeOrAdd,
    isThirdPartyPickupAuth
  }
}

export function detectDeliveryPlatformInFreeText(
  rawText: string
): 'DOORDASH' | 'UBER_EATS' | 'GRUBHUB' | 'TOAST_ONLINE' | null {
  const norm = foldAscii(rawText)
  if (!norm) return null
  if (/\b(?:doordash|door\s+dash|doradash|dortmund|todash|ordash|gordas|caviar)\b/i.test(norm)) return 'DOORDASH'
  if (/\b(?:uber\s*eats|uber|postmates)\b/i.test(norm)) return 'UBER_EATS'
  if (/\b(?:grubhub|grub\s+hub|seamless)\b/i.test(norm)) return 'GRUBHUB'
  if (/\b(?:toast|tacos\s*gavilan|tacosgavilan|website|pagina|orden\s+en\s+linea|online\s+order)\b/i.test(norm)) {
    return 'TOAST_ONLINE'
  }
  return null
}

/**
 * Clasificador unificado de intención self-service para llamadas de delivery (DoorDash, Uber Eats, Grubhub, Online).
 * Determina si la solicitud debe resolverse 100% por Kore (vía Delivery Armor para condimentos/ajustes $0.00 o
 * dirigiendo al cliente a Ayuda de su app para cambios pagados/cancelaciones/dirección) sin molestar al gerente en PC.
 */
export function analyzeDeliverySelfServiceIntent(
  userText: string,
  reasonSummary = '',
  reasonCategory = ''
): DeliverySelfServiceIntentAnalysis {
  const combined = `${userText || ''} ${reasonSummary || ''}`.trim()
  const combinedClauseNorm = foldAsciiPreserveClauses(combined)
  const combinedNorm = foldAscii(combined)
  const normCat = String(reasonCategory || '').trim().toLowerCase()

  const platform = detectDeliveryPlatformInFreeText(combined)
  const isThirdPartyDelivery = platform === 'DOORDASH' || platform === 'UBER_EATS' || platform === 'GRUBHUB'

  const condiments = extractFreePackingCondimentsFromText(combined)
  const modifications = extractNoCostDeliveryModsFromText(combined)

  // v43: Evaluar SIEMPRE userText + reasonSummary juntos (y preservando apóstrofes contraídos como "didn't" -> "didnt").
  // Cualquier queja de instalaciones/higiene/baños/personal/seguridad/cobros/faltantes/no-entrega tiene prioridad sobre reglas de delivery.
  const isFacilityStaffOrStoreComplaint = FACILITY_STAFF_OR_STORE_COMPLAINT_RE.test(combinedClauseNorm)
  const isPostDeliveryDefectOrStoreIssue =
    isFacilityStaffOrStoreComplaint || POST_DELIVERY_DEFECT_OR_MISSING_RE.test(combinedClauseNorm)

  const paid = isPostDeliveryDefectOrStoreIssue
    ? {
        isPaidDishSwap: false,
        isPaidUpgradeOrAdd: false,
        isPaidItemSwapOrAdd: false,
        isThirdPartyPickupAuth: false
      }
    : detectPaidDeliverySwapOrAdd([userText || '', reasonSummary || ''].filter(Boolean).join(' | '))

  const isPlatformOnlyCancelRefundOrAddress =
    isThirdPartyDelivery &&
    !isPostDeliveryDefectOrStoreIssue &&
    /\b(?:cancel(?:ar|lar|lation)?\s+(?:my|the|mi|la|el|this|esta|este)?\s*(?:order|orden|pedido|doordash|uber|grubhub|delivery)|quiero\s+cancelar|need\s+to\s+cancel|want\s+to\s+cancel|wrong\s+(?:delivery\s+)?address|change\s+(?:my|the)\s+(?:delivery\s+)?address|cambiar\s+(?:la\s+)?direccion(?:\s+de\s+entrega)?|direccion\s+(?:equivocada|incorrecta|mal)|update\s+(?:my|the)\s+address|quiero\s+(?:un\s+)?reembolso|want\s+a\s+refund|get\s+a\s+refund|request\s+a\s+refund|pedir\s+(?:un\s+)?reembolso)\b/i.test(
      combinedNorm
    )

  const isNonDeliverySpecialCategory =
    isFacilityStaffOrStoreComplaint ||
    [
      'safety_emergency',
      'food_safety',
      'catering_lead',
      'wrong_store_order',
      'lost_item',
      'employee_callout',
      'vendor_arrival',
      'store_complaint',
      'facility_issue'
    ].includes(normCat) ||
    /\b(?:catering|fiesta\s+platter|party\s+tray|charola|wrong\s+store|wrong\s+location|sucursal\s+equivocada|otra\s+sucursal|olvide\s+mi|left\s+my\s+(?:wallet|keys|phone|purse)|soy\s+emplead[oa]|my\s+shift|proveedor|vendor)\b/i.test(
      combinedNorm
    )

  const hasFreePackingCue =
    condiments.length > 0 ||
    modifications.length > 0 ||
    paid.isThirdPartyPickupAuth ||
    /\b(?:condimento|condiment|nota\s+de\s+empaque|cajera\s+de\s+empaque|packing\s+station|frijol(?:es)?\s+de\s+la\s+olla)\b/i.test(
      combinedNorm
    )

  const isFreeCondimentOrNoCostMod =
    Boolean(platform) &&
    !isPostDeliveryDefectOrStoreIssue &&
    !paid.isPaidItemSwapOrAdd &&
    !isPlatformOnlyCancelRefundOrAddress &&
    !isNonDeliverySpecialCategory &&
    hasFreePackingCue

  const hasConcreteNonSelfServiceDeliveryReason =
    isPostDeliveryDefectOrStoreIssue ||
    isNonDeliverySpecialCategory ||
    /\b(?:driver\s+(?:is\s+)?(?:waiting|delayed|late|still\s+hasnt)|repartidor\s+(?:esperando|tardando|no\s+ha\s+llegado)|waiting\s+(?:over|for)\s+(?:30|40|45|50|60|an\s+hour)|lleva\s+(?:mas\s+de\s+)?(?:30|40|45|50|60|una\s+hora)|retraso|delayed\s+order|order\s+is\s+late|picking\s+up\s+(?:later|earlier)|cambiar\s+(?:la\s+)?hora\s+de\s+recoleccion|alergia|allergy|allergic)\b/i.test(
      combinedNorm
    )

  const isVagueDeliveryRequest =
    isThirdPartyDelivery &&
    !isPostDeliveryDefectOrStoreIssue &&
    !paid.isPaidItemSwapOrAdd &&
    !isPlatformOnlyCancelRefundOrAddress &&
    !isFreeCondimentOrNoCostMod &&
    !isNonDeliverySpecialCategory &&
    !hasConcreteNonSelfServiceDeliveryReason

  return {
    platform,
    isThirdPartyDelivery,
    ...paid,
    isPlatformOnlyCancelRefundOrAddress,
    isPostDeliveryDefectOrStoreIssue,
    isFreeCondimentOrNoCostMod,
    isVagueDeliveryRequest,
    isNonDeliverySpecialCategory,
    condiments,
    modifications
  }
}

/**
 * Compuerta dura anti-confusión para alertas `[AUTO-RESCATE]` hacia la tableta Delivery Armor (v42):
 * 1) Bloquea alertas anónimas ("Cliente en línea", "About To Order") sin código de orden.
 * 2) Bloquea alertas cuando el cliente todavía NO ha puesto/enviado su orden ("ahorita lo voy a poner", "quería pedir...").
 * 3) Bloquea alertas sin acción concreta del cliente (ej. "Ajuste: Mitad y mitad" sin carnes concretas ni condimentos).
 */
export function canSafelyPostDeliveryArmorAutoRescue(params: {
  customerName: string | null | undefined
  orderCode?: string | null
  userText: string
  condiments: string[]
  modifications: string[]
}): { allowed: boolean; reason?: string } {
  const normName = foldAscii(params.customerName)
  const isGenericName =
    !normName ||
    normName.length < 2 ||
    /^(?:cliente\s+en\s+linea|cliente|customer|about\s+to\s+order|unknown|anonimo|desconocido|sin\s+nombre|caller|delivery|uber\s*eats|doordash|grubhub)$/i.test(
      normName
    )
  const cleanCode = String(params.orderCode || '').trim()
  const hasOrderCode = cleanCode.length >= 2 && !/^SIN\s*TICKET/i.test(cleanCode)
  if (isGenericName && !hasOrderCode) {
    return { allowed: false, reason: 'missing_customer_name_and_order_code' }
  }

  const normUser = foldAscii(params.userText)
  const saysNotOrderedYet =
    /\b(?:voy\s+a\s+(?:poner|pedir|hacer|ordenar)|ahorita\s+(?:lo|la)\s+(?:voy\s+a\s+)?(?:poner|pongo|hago|pido)|queria\s+(?:pedir|hacer|poner)\s+una\s+orden|todavia\s+no\s+(?:la\s+|lo\s+)?(?:pongo|hago|ordeno|envio|mando)|aun\s+no\s+(?:la\s+|lo\s+)?(?:pongo|hago|ordeno)|no\s+me\s+deja\s+(?:pedir|ordenar|poner)|about\s+to\s+(?:order|place)|haven\s*t\s+(?:ordered|placed)|going\s+to\s+(?:order|place)|before\s+i\s+(?:order|place))\b/.test(
      normUser
    )
  const confirmsAlreadyPlaced =
    /\b(?:ya\s+(?:la\s+|lo\s+)?(?:puse|hice|ordene|envie|mande|compre)|acabo\s+de\s+(?:poner|hacer|ordenar|pedir)|te\s+hice\s+una\s+orden|hice\s+una\s+orden|compre\s+un|compre\s+una|pedi\s+un|pedi\s+una|just\s+(?:ordered|placed|submitted)|already\s+(?:ordered|placed)|i\s+ordered|i\s+placed)\b/.test(
      normUser
    )
  if (saysNotOrderedYet && !confirmsAlreadyPlaced) {
    return { allowed: false, reason: 'order_not_placed_yet' }
  }

  const conds = Array.isArray(params.condiments) ? params.condiments.filter(Boolean) : []
  const mods = Array.isArray(params.modifications) ? params.modifications.filter(Boolean) : []
  const hasNamedMeat = /\b(?:asada|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa)\b/.test(normUser)
  const isVagueHalfHalfOnly =
    conds.length === 0 &&
    mods.length > 0 &&
    mods.every((m) => /^mitad\s+y\s+mitad$/i.test(foldAscii(m))) &&
    !hasNamedMeat
  if (isVagueHalfHalfOnly) {
    return { allowed: false, reason: 'vague_half_and_half_without_meats' }
  }
  const hasExplicitAction =
    conds.length > 0 ||
    mods.length > 0 ||
    /\b(?:familiar|recoger(?:a|\s+por)|picking\s+up\s+for|will\s+pick\s*up)\b/.test(normUser)
  if (!hasExplicitAction) {
    return { allowed: false, reason: 'no_concrete_packing_action' }
  }

  return { allowed: true }
}

/**
 * Normaliza códigos de orden de plataformas eliminando `#`, espacios y prefijos (`DD`, `SF`, `CAV`, `GH`, `UBER`, `UE`, `TOAST`),
 * preservando códigos hexadecimales/alfanuméricos incluso cuando son SOLO LETRAS (ej. Uber Eats `ABCDE` o `FACEB`).
 */
export function normalizePlatformOrderCode(raw: string | null | undefined): string {
  const str = String(raw || '').trim()
  if (!str) return ''
  const upper = str
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/^(?:SIN\s*TICKET|NO\s*TICKET|NONE|N\/A|NA)$/i, '')
    .trim()
  if (!upper) return ''

  // Quitar frases habladas y prefijos de plataforma
  const cleaned = upper
    .replace(/\b(?:ORDEN|ORDER|TICKET|CODIGO|CODE|NUMERO|NUMBER|CHECK|DOORDASH|UBER\s*EATS|UBER|GRUBHUB|TOAST|ONLINE)\b/g, ' ')
    .replace(/^(?:DD|SF|CAV|GH|UE|QR)\s*#?\s*/g, '')
    .replace(/[^A-Z0-9]/g, '')
    .trim()

  if (cleaned.length < 2 || cleaned.length > 24) return ''
  return cleaned
}

function extractOrderNormalizedCodes(order: OffPremiseOrder): {
  exactCodes: string[]
  longCodes: string[]
  displayNum: string
} {
  const rawList = [order.shortOrderKey, order.platformOrderKey, order.displayNumber]
  const exactSet = new Set<string>()
  const longSet = new Set<string>()

  for (const r of rawList) {
    const norm = normalizePlatformOrderCode(r)
    if (!norm) continue
    exactSet.add(norm)
    if (/^\d+$/.test(norm)) {
      const stripped = norm.replace(/^0+(?=\d)/, '')
      if (stripped) exactSet.add(stripped)
    }
    if (norm.length >= 4) {
      longSet.add(norm)
    }
  }
  const displayNum = normalizePlatformOrderCode(order.displayNumber).replace(/^0+(?=\d)/, '')
  return {
    exactCodes: Array.from(exactSet),
    longCodes: Array.from(longSet),
    displayNum
  }
}

function scoreOrderCodeMatch(queryCodeRaw: string | null | undefined, order: OffPremiseOrder): number {
  const q = normalizePlatformOrderCode(queryCodeRaw)
  if (!q) return 0
  const qNoZeros = /^\d+$/.test(q) ? q.replace(/^0+(?=\d)/, '') : q
  const { exactCodes, longCodes, displayNum } = extractOrderNormalizedCodes(order)

  if (exactCodes.includes(q) || (qNoZeros && exactCodes.includes(qNoZeros))) {
    return 125
  }
  if (q.length >= 4) {
    for (const lc of longCodes) {
      if (lc.endsWith(q) || lc.startsWith(q) || lc.includes(q) || q.endsWith(lc)) {
        return 98
      }
    }
  }
  if (q.length === 3 && /^\d{3}$/.test(q)) {
    if (displayNum === q || exactCodes.some((c) => c.endsWith(q))) {
      return 65
    }
  }
  return 0
}

function extractNameParts(raw: string): { first: string; lastInitial: string; full: string } {
  const clean = foldAscii(raw)
    .replace(/\b(cliente|customer|doordash|uber\s*eats|uber|grubhub|pickup|toast|online|delivery)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return { first: '', lastInitial: '', full: '' }
  const parts = clean.split(' ').filter(Boolean)
  const first = parts[0] || ''
  const last = parts.length >= 2 ? parts[parts.length - 1] : ''
  const lastInitial = last ? last[0] : ''
  return { first, lastInitial, full: clean }
}

function scoreCustomerNameMatch(queryNameRaw: string | null | undefined, orderNameRaw: string | null | undefined): number {
  const q = extractNameParts(queryNameRaw || '')
  const o = extractNameParts(orderNameRaw || '')
  if (!q.first || !o.first) return 0

  if (q.full === o.full) return 84

  const firstExact = q.first === o.first
  const firstStarts =
    !firstExact &&
    q.first.length >= 3 &&
    o.first.length >= 3 &&
    (q.first.startsWith(o.first) || o.first.startsWith(q.first))

  if (firstExact || firstStarts) {
    if (q.lastInitial && o.lastInitial) {
      if (q.lastInitial === o.lastInitial) {
        return firstExact ? 80 : 70
      }
      // Mismo primer nombre pero inicial de apellido diferente ("Maria G." vs "Maria R.") -> bloquear falso match
      return -30
    }
    return firstExact ? 58 : 46
  }

  // Coincidencia por segundo nombre / apellido o similitud fonética ("Sara" vs "Sarah", "Cristian" vs "Christian")
  const collision = areCustomerNamesConfusable(q.full, o.full)
  if (collision.confusable) {
    if (q.lastInitial && o.lastInitial && q.lastInitial !== o.lastInitial) {
      return -20
    }
    return collision.reason === 'EXACT_NAME' ? 78 : 44
  }

  // Si el usuario dio "Apellido" y el pedido trae "Nombre Apellido"
  if (q.first.length >= 4 && o.full.split(' ').includes(q.first)) {
    return 40
  }

  return 0
}

const ITEM_SYNONYMS: Readonly<Record<string, string>> = Object.freeze({
  pollo: 'chicken',
  chicken: 'chicken',
  res: 'asada',
  steak: 'asada',
  beef: 'asada',
  asada: 'asada',
  pastor: 'pastor',
  pork: 'pastor',
  alpastor: 'pastor',
  carnitas: 'carnitas',
  cabeza: 'cabeza',
  lengua: 'lengua',
  tongue: 'lengua',
  buche: 'buche',
  chorizo: 'chorizo',
  sausage: 'chorizo',
  taco: 'taco',
  tacos: 'taco',
  burrito: 'burrito',
  burritos: 'burrito',
  mulita: 'mulita',
  mulitas: 'mulita',
  quesadilla: 'quesadilla',
  quesadillas: 'quesadilla',
  torta: 'torta',
  tortas: 'torta',
  cubana: 'cubana',
  milanesa: 'milanesa',
  sope: 'sope',
  sopes: 'sope',
  nacho: 'nachos',
  nachos: 'nachos',
  plato: 'plate',
  platos: 'plate',
  plate: 'plate',
  plates: 'plate',
  horchata: 'horchata',
  jamaica: 'jamaica',
  hibiscus: 'jamaica',
  pina: 'pineapple',
  pineapple: 'pineapple',
  tamarindo: 'tamarind',
  tamarind: 'tamarind',
  champurrado: 'champurrado',
  cafe: 'coffee',
  coffee: 'coffee',
  flan: 'flan',
  cheesecake: 'cheesecake',
  huevo: 'egg',
  huevos: 'egg',
  egg: 'egg',
  eggs: 'egg',
  desayuno: 'breakfast',
  breakfast: 'breakfast',
  frijol: 'beans',
  frijoles: 'beans',
  beans: 'beans',
  arroz: 'rice',
  rice: 'rice',
  queso: 'cheese',
  cheese: 'cheese',
  coca: 'coke',
  coke: 'coke',
  sprite: 'sprite',
  fanta: 'fanta',
  platter: 'platter',
  charola: 'platter',
  tray: 'platter'
})

function extractCanonicalItemTokens(text: string): Set<string> {
  const words = foldAscii(text).split(' ').filter(Boolean)
  const out = new Set<string>()
  for (const w of words) {
    const mapped = ITEM_SYNONYMS[w]
    if (mapped) out.add(mapped)
  }
  return out
}

function scoreOrderedItemsMatch(itemsHintRaw: string | null | undefined, order: OffPremiseOrder): number {
  const qTokens = extractCanonicalItemTokens(itemsHintRaw || '')
  if (qTokens.size === 0 || !Array.isArray(order.items) || order.items.length === 0) return 0

  const orderText = order.items
    .map((it) => `${it.displayName} ${(it.modifiers || []).join(' ')}`)
    .join(' ')
  const oTokens = extractCanonicalItemTokens(orderText)
  if (oTokens.size === 0) return 0

  let hits = 0
  for (const tok of qTokens) {
    if (oTokens.has(tok)) hits++
  }
  if (hits === 0) return -10
  return Math.min(40, hits * 18)
}

function resolveOrderStageLabel(order: OffPremiseOrder): string {
  const st = order.audit?.status
  if (st === 'DELIVERED') return 'DELIVERED'
  if (st === 'UNCLAIMED_2H') return 'UNCLAIMED_2H'
  if (st === 'PACKED_AND_SEALED') return 'PACKED_AND_SEALED'
  return order.kdsStatus === 'READY' ? 'READY' : 'IN_KITCHEN'
}

/**
 * Motor determinista de puntuación y emparejamiento entre una llamada telefónica de DD/Uber/Grubhub/Online
 * y las órdenes vivas de Delivery Armor (`OffPremiseOrder[]`). Función pura exportada para pruebas y runtime.
 */
export function matchDeliveryArmorOrderFromList(params: {
  orders: OffPremiseOrder[]
  platform?: string | null
  customerName?: string | null
  orderCode?: string | null
  orderedItemsHint?: string | null
}): DeliveryArmorOrderMatchResult {
  const requestedPlatform = normalizeDeliveryPlatformInput(params.platform)
  const candidatesPool = (params.orders || []).filter((o) => !o.isVoided)
  const scored: OrderMatchCandidate[] = []

  for (const order of candidatesPool) {
    const codeScore = scoreOrderCodeMatch(params.orderCode, order)
    const nameScore = scoreCustomerNameMatch(params.customerName, order.customerName)
    const itemScore = scoreOrderedItemsMatch(params.orderedItemsHint, order)

    let platformScore = 0
    if (requestedPlatform) {
      if (order.platform === requestedPlatform) {
        platformScore = 28
      } else if (order.platform !== 'OTHER') {
        platformScore = -50
      }
    }

    const stage = resolveOrderStageLabel(order)
    const stageScore =
      stage === 'IN_KITCHEN'
        ? 14
        : stage === 'READY'
          ? 12
          : stage === 'PACKED_AND_SEALED'
            ? 6
            : stage === 'DELIVERED'
              ? -18
              : -25

    // Requerir al menos señal real de código o nombre (no empatar solo por plataforma + "taco")
    if (codeScore <= 0 && nameScore < 40) continue

    const totalScore = codeScore + nameScore + itemScore + platformScore + stageScore
    if (totalScore >= 55) {
      scored.push({
        order,
        score: totalScore,
        codeScore,
        nameScore,
        itemScore,
        platformScore,
        stageScore
      })
    }
  }

  scored.sort((a, b) => b.score - a.score)

  const summarizeCandidate = (c: OrderMatchCandidate) => ({
    orderGuid: c.order.orderGuid,
    displayNumber: c.order.displayNumber,
    platform: c.order.platform,
    shortOrderKey: c.order.shortOrderKey || `#${c.order.displayNumber}`,
    maskedCustomerName: c.order.maskedCustomerName,
    stage: resolveOrderStageLabel(c.order),
    score: c.score
  })

  if (scored.length === 0) {
    return {
      outcome: 'NOT_FOUND',
      matchedOrder: null,
      candidates: [],
      totalActiveScanned: candidatesPool.length
    }
  }

  const top = scored[0]

  // Si hubo conflicto de plataforma sin código exacto, no aceptar match falso
  if (top.platformScore < 0 && top.codeScore < 98) {
    return {
      outcome: 'NOT_FOUND',
      matchedOrder: null,
      candidates: [],
      totalActiveScanned: candidatesPool.length
    }
  }

  // v43: Descalificar DELIVERED / UNCLAIMED_2H antes de evaluar ambigüedad entre órdenes activas.
  const isFinishedStage = (stage: string) => stage === 'DELIVERED' || stage === 'UNCLAIMED_2H'
  const activeScored = scored.filter((c) => !isFinishedStage(resolveOrderStageLabel(c.order)))
  const finishedScored = scored.filter((c) => isFinishedStage(resolveOrderStageLabel(c.order)))

  if (activeScored.length === 0) {
    const deliveredTop = finishedScored[0]
    return {
      outcome: 'ALREADY_DELIVERED',
      matchedOrder: deliveredTop.order,
      candidates: finishedScored.slice(0, 2).map(summarizeCandidate),
      totalActiveScanned: candidatesPool.length
    }
  }

  const bestActive = activeScored[0]
  const bestFinished = finishedScored[0]

  // Si hay tanto orden activa como ya entregada (caso Maya R. #229 DELIVERED burritos vs #255 READY tacos):
  // devolver ALREADY_DELIVERED cuando el código exacto o orderedItemsHint coinciden claramente mejor con la entregada.
  if (bestFinished) {
    const finishedExactCodeWins = bestFinished.codeScore >= 98 && bestActive.codeScore < 98
    const finishedIdentityComparable =
      bestFinished.platformScore >= 0 &&
      bestFinished.nameScore + bestFinished.codeScore >= bestActive.nameScore + bestActive.codeScore - 10
    const finishedItemsClearlyBetter =
      finishedIdentityComparable &&
      bestFinished.itemScore > 0 &&
      bestFinished.itemScore - bestActive.itemScore >= 18

    if (finishedExactCodeWins || finishedItemsClearlyBetter) {
      return {
        outcome: 'ALREADY_DELIVERED',
        matchedOrder: bestFinished.order,
        candidates: [
          summarizeCandidate(bestFinished),
          ...scored.filter((c) => c !== bestFinished).slice(0, 1).map(summarizeCandidate)
        ],
        totalActiveScanned: candidatesPool.length
      }
    }
  }

  // Si hay 2 órdenes ACTIVAS muy cercanas sin código exacto -> pedir aclaración (sin mezclar DELIVERED/UNCLAIMED_2H)
  const activeRunnerUp = activeScored[1]
  if (
    activeRunnerUp &&
    bestActive.codeScore < 98 &&
    activeRunnerUp.score >= 58 &&
    bestActive.score - activeRunnerUp.score < 14
  ) {
    return {
      outcome: 'AMBIGUOUS',
      matchedOrder: null,
      candidates: activeScored.slice(0, 3).map(summarizeCandidate),
      totalActiveScanned: candidatesPool.length
    }
  }

  const bestActiveStage = resolveOrderStageLabel(bestActive.order)
  if (bestActiveStage === 'PACKED_AND_SEALED') {
    return {
      outcome: 'MATCHED_PACKED_NOT_HANDED',
      matchedOrder: bestActive.order,
      candidates: activeScored.slice(0, 2).map(summarizeCandidate),
      totalActiveScanned: candidatesPool.length
    }
  }

  return {
    outcome: 'MATCHED_ACTIVE',
    matchedOrder: bestActive.order,
    candidates: activeScored.slice(0, 2).map(summarizeCandidate),
    totalActiveScanned: candidatesPool.length
  }
}

export function mapDbRowToPhoneNote(row: any): DeliveryArmorPhoneNote {
  return {
    id: String(row.id),
    storeId: Number(row.store_id),
    originStoreId: row.origin_store_id != null && Number.isFinite(Number(row.origin_store_id)) ? Number(row.origin_store_id) : null,
    relatedStoreId: row.related_store_id != null && Number.isFinite(Number(row.related_store_id)) ? Number(row.related_store_id) : null,
    relatedNoteId: row.related_note_id ? String(row.related_note_id) : null,
    businessDate: String(row.business_date || ''),
    source: (row.source === 'simulator' || row.source === 'manual' ? row.source : 'twilio') as DeliveryArmorPhoneNote['source'],
    callId: row.call_id ? String(row.call_id) : null,
    callbackId: row.callback_id ? String(row.callback_id) : null,
    matchStatus: (row.match_status || 'MATCHED') as DeliveryArmorNoteMatchStatus,
    toastOrderGuid: row.toast_order_guid ? String(row.toast_order_guid) : null,
    toastDisplayNumber: row.toast_display_number ? String(row.toast_display_number) : null,
    platform: (row.platform || 'OTHER') as DeliveryPlatform,
    platformOrderKey: row.platform_order_key ? String(row.platform_order_key) : null,
    shortOrderKey: row.short_order_key ? String(row.short_order_key) : null,
    orderCustomerName: row.order_customer_name ? String(row.order_customer_name) : null,
    orderStageAtAlert: row.order_stage_at_alert ? String(row.order_stage_at_alert) : null,
    callerName: String(row.caller_name || ''),
    callerPhone: row.caller_phone ? String(row.caller_phone) : null,
    requestType: (row.request_type || 'condiments') as DeliveryArmorNoteRequestType,
    noteSummaryEs: String(row.note_summary_es || ''),
    noteSummaryEn: row.note_summary_en ? String(row.note_summary_en) : null,
    requestedCondiments: Array.isArray(row.requested_condiments) ? row.requested_condiments.map(String) : [],
    itemModifications: Array.isArray(row.item_modifications) ? row.item_modifications.map(String) : [],
    orderedItemsHint: row.ordered_items_hint ? String(row.ordered_items_hint) : null,
    requestedPickupTime: row.requested_pickup_time ? String(row.requested_pickup_time) : null,
    originalPickupTime: row.original_pickup_time ? String(row.original_pickup_time) : null,
    platterSpec: row.platter_spec && typeof row.platter_spec === 'object' ? (row.platter_spec as FiestaPlatterCustomSpec) : null,
    status: (row.status || 'pending') as DeliveryArmorNoteStatus,
    acknowledgedByName: row.acknowledged_by_name ? String(row.acknowledged_by_name) : null,
    acknowledgedAt: row.acknowledged_at ? String(row.acknowledged_at) : null,
    appliedByName: row.applied_by_name ? String(row.applied_by_name) : null,
    appliedAt: row.applied_at ? String(row.applied_at) : null,
    createdAt: String(row.created_at || new Date().toISOString()),
    updatedAt: String(row.updated_at || new Date().toISOString())
  }
}

function dedupeStringArray(values: Array<string | null | undefined>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const v of values) {
    const clean = String(v || '').replace(/\s+/g, ' ').trim()
    if (!clean) continue
    const key = foldAscii(clean)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(clean.slice(0, 140))
  }
  return out.slice(0, 20)
}

/**
 * Dedupe semántico de condimentos (v43, caso bc1b93c0): trata `"Cebollas asadas"` y `"Cebollas asadas (aparte)"`
 * como el mismo condimento y conserva la forma más específica `(aparte)` / `(on the side)`.
 */
function dedupeCondimentsSemantic(values: Array<string | null | undefined>): string[] {
  const out: string[] = []
  const seen = new Map<string, { index: number; isAside: boolean; hasParenAside: boolean }>()
  for (const v of values) {
    const clean = String(v || '').replace(/\s+/g, ' ').trim()
    if (!clean) continue
    const isAside = /\(\s*(?:aparte|on\s+the\s+side)\s*\)|\b(?:aparte|on\s+the\s+side)\b/i.test(clean)
    const hasParenAside = /\(\s*(?:aparte|on\s+the\s+side)\s*\)/i.test(clean)
    const baseKey = foldAscii(
      clean
        .replace(/\(\s*(?:aparte|on\s+the\s+side)\s*\)/gi, ' ')
        .replace(/\b(?:aparte|on\s+the\s+side)\b/gi, ' ')
    )
    if (!baseKey) continue
    const existing = seen.get(baseKey)
    if (!existing) {
      seen.set(baseKey, { index: out.length, isAside, hasParenAside })
      out.push(clean.slice(0, 140))
    } else if (
      (isAside && !existing.isAside) ||
      (isAside === existing.isAside && hasParenAside && !existing.hasParenAside)
    ) {
      out[existing.index] = clean.slice(0, 140)
      seen.set(baseKey, { index: existing.index, isAside, hasParenAside })
    }
  }
  return out.slice(0, 20)
}

const REPRESENTATIVE_NOISE_SEGMENT_ES_RE =
  /^(?:(?:el\s+|la\s+)?cliente\s+)?(?:solicita|pide|quiere|desea|requiere)\s+(?:(?:hablar|comunicarse)\s+con\s+)?(?:un|una|el|la|al)?\s*(?:representante|gerente|encargad[oa]|manager|supervisor|agente|persona\s+real|humano|atencion\s+al\s+cliente)\b.*$/i
const REPRESENTATIVE_NOISE_SEGMENT_EN_RE =
  /^(?:(?:the\s+)?(?:caller|customer)\s+)?(?:wants?|asks?|asking|requested?|requests?|would\s+like|needs?)\s+(?:to\s+)?(?:speak|talk)\s+(?:to|with)\s+(?:a|an|the)?\s*(?:live\s+)?(?:representative|rep|manager|supervisor|agent|person|human|customer\s+service)\b.*$/i
const REPRESENTATIVE_NOISE_SEGMENT_EN_ALT_RE =
  /^(?:(?:the\s+)?(?:caller|customer)\s+)?(?:asked|asking|requested?|requests?|wants?)\s+for\s+(?:a|an|the)?\s*(?:live\s+)?(?:representative|rep|manager|supervisor|agent|callback|call\s*back)\b.*$/i

function isRepresentativeNoiseText(foldedText: string): boolean {
  if (!foldedText) return false
  return (
    REPRESENTATIVE_NOISE_SEGMENT_ES_RE.test(foldedText) ||
    REPRESENTATIVE_NOISE_SEGMENT_EN_RE.test(foldedText) ||
    REPRESENTATIVE_NOISE_SEGMENT_EN_ALT_RE.test(foldedText)
  )
}

function stripRepresentativeNoiseFromSummary(raw: string | null | undefined): string {
  const src = String(raw || '').replace(/\s+/g, ' ').trim()
  if (!src) return ''
  const parts = src
    .split(/\s*\|\s*/)
    .map((p) => p.trim())
    .filter(Boolean)
  const kept: string[] = []
  for (const part of parts) {
    const f = foldAscii(part)
    if (!f || isRepresentativeNoiseText(f)) continue
    const trimmedPart = part
      .replace(
        /\s*(?:[.;—–-]\s*)(?:(?:el\s+|la\s+)?cliente\s+)?(?:solicita|pide|quiere|desea)\s+(?:hablar|comunicarse)\s+con\s+(?:un|una|el|la)\s+(?:representante|gerente|encargad[oa]|manager|supervisor|persona\s+real|humano)[^|]*$/i,
        ''
      )
      .replace(
        /\s*(?:[.;—–-]\s*)(?:(?:the\s+)?(?:caller|customer)\s+)?(?:wants?|asking|requested?|requests?|would\s+like)\s+(?:to\s+(?:speak|talk)\s+(?:to|with)|for)\s+(?:a|an|the)?\s*(?:live\s+)?(?:representative|rep|manager|supervisor|agent|human|person)[^|]*$/i,
        ''
      )
      .trim()
    if (trimmedPart) kept.push(trimmedPart)
  }
  return kept.join(' | ').trim()
}

const ORDERED_HINT_EXTRA_FOOD_RE =
  /\b(?:water|agua|soda|drink|bebida|sandwich|salad|ensalada|chips|guacamole|guac|crema|sour\s+cream|churro|tamal(?:e|es)?|menudo|pozole|caldo|soup)\b/i

function cleanOrderedItemsHint(raw: string | null | undefined): string | null {
  const src = String(raw || '').replace(/\s+/g, ' ').trim()
  if (!src) return null

  const hasPipeChatter = /\s*\|\s*/.test(src)
  if (!hasPipeChatter) {
    const cleaned = stripRepresentativeNoiseFromSummary(src)
    if (!cleaned) return null
    const folded = foldAscii(cleaned)
    if (/^(?:hi|hello|hola|yes|no|yeah|yep|okay|ok|thanks|thank\s+you|gracias|bye|adios|please|por\s+favor)$/.test(folded)) {
      return null
    }
    const maxLen = cleaned.includes('•') ? 320 : 240
    return cleaned.slice(0, maxLen).trim()
  }

  // Multi-turn transcript chatter (" | "): conservar solo segmentos reales con platillos/bebidas
  const segments = src
    .split(/\s*\|\s*/)
    .map((s) => stripRepresentativeNoiseFromSummary(s))
    .filter(Boolean)
  const foodSegments: string[] = []
  const seenSeg = new Set<string>()
  for (const seg of segments) {
    const folded = foldAscii(seg)
    if (!folded || seenSeg.has(folded)) continue
    if (extractCanonicalItemTokens(seg).size === 0 && !ORDERED_HINT_EXTRA_FOOD_RE.test(folded)) continue
    seenSeg.add(folded)
    foodSegments.push(seg.slice(0, 80).trim())
    if (foodSegments.length >= 3) break
  }
  if (foodSegments.length === 0) return null
  return foodSegments.join(', ').slice(0, 180).trim()
}

function isOrderCodePhoneSuffix(orderCodeRaw: string | null | undefined, callerPhone: string | null | undefined): boolean {
  const normCode = normalizePlatformOrderCode(orderCodeRaw)
  if (!/^\d{3,4}$/.test(normCode)) return false
  const phoneDigits = String(callerPhone || '').replace(/\D/g, '')
  if (phoneDigits.length < 7) return false
  return phoneDigits.endsWith(normCode)
}

function mergeNoteSummary(prev: string | null | undefined, next: string): string {
  const p = stripRepresentativeNoiseFromSummary(prev)
  const n = stripRepresentativeNoiseFromSummary(next)
  if (!p) return n.slice(0, 1000)
  if (!n) return p.slice(0, 1000)
  const fp = foldAscii(p)
  const fn = foldAscii(n)
  if (fn.includes(fp)) return n.slice(0, 1000)
  if (fp.includes(fn)) return p.slice(0, 1000)
  return `${p} | ${n}`.slice(0, 1000)
}

function normalizeRequestType(
  raw: string | null | undefined,
  condiments: string[],
  modifications: string[]
): DeliveryArmorNoteRequestType {
  const r = String(raw || '').trim().toLowerCase()
  if (
    r === 'pickup_time_change' ||
    r === 'wrong_store_stop' ||
    r === 'wrong_store_prepare' ||
    r === 'fiesta_platter_custom'
  ) {
    return r
  }
  if (condiments.length > 0 && modifications.length > 0) return 'both'
  if (r === 'both') return 'both'
  if (r === 'item_modification' || r === 'modification' || modifications.length > 0) return 'item_modification'
  return 'condiments'
}

/**
 * Emite un ping ligero vía Supabase Realtime Broadcast (sin PII) para despertar de inmediato
 * todas las tabletas de Delivery Armor abiertas en la sucursal (`< 500 ms`).
 */
export async function broadcastDeliveryArmorPhoneNotePing(params: {
  storeId: number
  noteId: string
  toastOrderGuid: string | null
  status: DeliveryArmorNoteStatus
}): Promise<void> {
  try {
    const baseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/+$/, '')
    const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()
    if (!baseUrl || !serviceKey) return

    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 1800)
    try {
      await fetch(`${baseUrl}/realtime/v1/api/broadcast`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'Content-Type': 'application/json',
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`
        },
        body: JSON.stringify({
          messages: [
            {
              topic: `blindaje-delivery-phone-notes-${params.storeId}`,
              event: 'phone_note_updated',
              payload: {
                storeId: params.storeId,
                noteId: params.noteId,
                toastOrderGuid: params.toastOrderGuid,
                status: params.status,
                ts: Date.now()
              }
            }
          ]
        })
      })
    } finally {
      clearTimeout(timer)
    }
  } catch {
    // Nunca fallar la operación principal por fallo transitorio de broadcast (polling 8s actúa de respaldo)
  }
}

/**
 * Busca la orden activa en Delivery Armor (`fetchOffPremiseOrders`), valida estatus y crea/fusiona
 * la alerta parpadeante en `delivery_armor_phone_notes` + sincroniza auditoría en `phone_callback_requests`.
 */
export async function createOrUpdateDeliveryArmorPhoneNote(
  params: CreateDeliveryArmorPhoneNoteParams
): Promise<CreateDeliveryArmorPhoneNoteResult> {
  const storeId = Number(params.storeId)
  const customerName = String(params.customerName || params.callerName || '').replace(/\s+/g, ' ').trim()
  const callerName = String(params.callerName || customerName).replace(/\s+/g, ' ').trim()
  const condiments = dedupeCondimentsSemantic(params.requestedCondiments || [])
  const NO_OP_MODIFICATION_RE =
    /^(?:ningun[ao]|none|n\/?a|sin\s+modificaciones?|no\s+modifications?|no\s+changes?|sin\s+cambios?|solo\s+condimentos?|condimentos?\s+solamente)$/i
  const normalizeItemModToSpanish = (entry: string): string => {
    const trimmed = String(entry || '')
      .replace(/\s*:\s*(?:sin\s+modificaciones?|no\s+modifications?|no\s+changes?|sin\s+cambios?|none|n\/?a)\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!trimmed || NO_OP_MODIFICATION_RE.test(foldAscii(trimmed))) return ''
    if (/:\s*(?:sin\s+modificaciones?|no\s+modifications?|none|n\/?a)$/i.test(String(entry || '').trim())) return ''
    return trimmed
      .replace(/\bno\s+beans\b/gi, 'sin frijoles')
      .replace(/\bno\s+rice\b/gi, 'sin arroz')
      .replace(/\bno\s+cheese\b/gi, 'sin queso')
      .replace(/\bno\s+onions?\b/gi, 'sin cebolla')
      .replace(/\bno\s+cilantro\b/gi, 'sin cilantro')
      .replace(/\bno\s+sour\s*cream\b/gi, 'sin crema')
      .replace(/\bno\s+lettuce\b/gi, 'sin lechuga')
      .replace(/\bno\s+tomato(?:es)?\b/gi, 'sin tomate')
      .replace(/\bno\s+ice\b/gi, 'sin hielo')
      .replace(/\bno\s+mayo(?:nnaise)?\b/gi, 'sin mayonesa')
      .replace(/\bno\s+salsa\b/gi, 'sin salsa')
      .replace(/\bno\s+guacamole\b/gi, 'sin guacamole')
      .replace(/\bno\s+avocado\b/gi, 'sin aguacate')
      .replace(/\bon\s+the\s+side\b/gi, 'aparte')
      .replace(/\bflour\s+tortillas?\b/gi, 'tortillas de harina')
      .replace(/\bcorn\s+tortillas?\b/gi, 'tortillas de maíz')
      .replace(/\bhalf\s+and\s+half\b/gi, 'mitad y mitad')
      .replace(/\bcut\s+in\s+half\b/gi, 'partido en dos')
      .replace(/\bextra\s+crispy\b/gi, 'bien dorado')
      .replace(/\s+/g, ' ')
      .trim()
  }
  const rawModifications = dedupeStringArray(
    (params.itemModifications || []).map(normalizeItemModToSpanish).filter(Boolean)
  )
  const rawNoteSummaryEs = String(params.noteSummaryEs || '').replace(/\s+/g, ' ').trim()
  const rawNoteSummaryEn = params.noteSummaryEn ? String(params.noteSummaryEn).replace(/\s+/g, ' ').trim() : null
  const noteSummaryEs = stripRepresentativeNoiseFromSummary(rawNoteSummaryEs)
  const noteSummaryEn = rawNoteSummaryEn ? stripRepresentativeNoiseFromSummary(rawNoteSummaryEn) || null : null
  const cleanedOrderedItemsHint = cleanOrderedItemsHint(params.orderedItemsHint)
  const normalizedReqTypeHint = String(params.requestType || '').trim().toLowerCase()
  const looksLikeModificationSummary =
    Boolean(noteSummaryEs) &&
    (normalizedReqTypeHint === 'item_modification' ||
      /\b(sin\s+(?:hielo|frijol(?:es)?|arroz|queso|cebolla|cilantro|crema|lechuga|tomate|salsa|chile|mayonesa|carne|aguacate|guacamole|picante)|no\s+(?:ice|beans|rice|cheese|onion|cilantro|sour\s*cream|lettuce|tomato|salsa|mayo)|quitar(?:le|me)?|remove|take\s+off|hold\s+the|cambiar(?:le|me)?\s+(?:(?:la|de)\s+)?carne|cambio\s+de\s+carne|change\s+(?:the\s+)?meat|aparte|on\s+the\s+side|tortillas?\s+de\s+(?:harina|maiz)|mitad\s+y\s+mitad|bien\s+dorad[oa]|partid[oa]\s+en\s+dos)\b/i.test(
        foldAscii(noteSummaryEs)
      ))
  // Si la IA marcó `item_modification` (ej. "Horchata sin hielo") o describió un ajuste sin costo en el resumen
  // pero dejó `item_modifications` vacío, rellenarlo automáticamente para mostrar el chip rojo ✏️ en la tableta.
  const modifications =
    rawModifications.length > 0
      ? rawModifications
      : looksLikeModificationSummary && condiments.length === 0
        ? [noteSummaryEs]
        : rawModifications

  if (!Number.isInteger(storeId) || storeId <= 0) {
    return {
      ok: false,
      outcome: 'MISSING_INFO',
      messageEs: 'Sucursal inválida para enviar la nota de Delivery Armor.',
      messageEn: 'Invalid store ID for Delivery Armor note.'
    }
  }
  if (!customerName || customerName.length < 2) {
    return {
      ok: false,
      outcome: 'MISSING_INFO',
      messageEs: 'Pide primero el nombre como aparece en la orden de DoorDash, Uber Eats o Grubhub.',
      messageEn: 'Ask first for the name on the DoorDash, Uber Eats, or Grubhub order.'
    }
  }
  if (!noteSummaryEs && condiments.length === 0 && modifications.length === 0) {
    return {
      ok: false,
      outcome: 'MISSING_INFO',
      messageEs: 'Pregunta primero qué condimentos gratuitos o qué modificación sin costo (y en qué platillo) necesita el cliente.',
      messageEn: 'Ask first which free condiments or no-cost item modification (and on which dish) the customer needs.'
    }
  }

  const finalSummaryEs =
    noteSummaryEs ||
    [
      condiments.length > 0 ? `Condimentos gratis: ${condiments.join(', ')}` : '',
      modifications.length > 0 ? `Modificación: ${modifications.join('; ')}` : ''
    ]
      .filter(Boolean)
      .join(' | ')

  // Blindaje determinista contra cambios de platillo con costo (evaluado sobre texto crudo antes de limpiar ruido de representante)
  const combinedModIntentRaw = [rawNoteSummaryEs, rawNoteSummaryEn || '', ...modifications].join(' | ')
  const paidCheck = detectPaidDeliverySwapOrAdd(combinedModIntentRaw)
  const isThirdPartyPickupAuth = paidCheck.isThirdPartyPickupAuth

  if (paidCheck.isPaidItemSwapOrAdd) {
    return {
      ok: false,
      outcome: 'PAID_ITEM_CHANGE_BLOCKED',
      messageEs:
        'No podemos cambiar un platillo por otro distinto, subir de Regular a Super ni agregar comida, bebidas o lados/extras con costo (como arroz, frijoles refritos, queso extra o guacamole) por teléfono en una orden pagada. Esos cambios deben hacerse directamente en la sección de Ayuda (Help) de tu aplicación de delivery (DoorDash, Uber Eats o Grubhub). NO crees recado al gerente. Por teléfono solo podemos quitar ingredientes sin costo si sigue en preparación o agregar condimentos gratis (salsas, chiles, limones, frijoles de la olla $0, servilletas).',
      messageEn:
        'We cannot swap one dish for a different menu item, upgrade Regular to Super, or add paid food, drinks, or paid sides/extras (such as rice, refried beans, extra cheese, or guacamole) over the phone on an already-paid order. Please make paid item changes or cancellations directly in the Help section of your delivery app (DoorDash, Uber Eats, or Grubhub). Do NOT create a manager callback. By phone we can only remove no-cost ingredients while still in kitchen prep or add free condiments (salsas, jalapeños, limes, complimentary pot beans $0, napkins).'
    }
  }

  const requestType = normalizeRequestType(params.requestType, condiments, modifications)
  const requestedPlatform = normalizeDeliveryPlatformInput(params.platform)
  const source = params.source || 'twilio'
  const businessDate = getCaliforniaBusinessDate()

  // 1. Obtener órdenes vivas de Delivery Armor (Toast 180 min + audits + L2 cache fallback)
  let liveOrders: OffPremiseOrder[] = []
  if (Array.isArray(params.ordersOverride)) {
    liveOrders = params.ordersOverride
  } else {
    try {
      const res = await fetchOffPremiseOrders(storeId)
      liveOrders = res.orders || []
    } catch (err) {
      console.error('[delivery-armor-phone-notes] fetchOffPremiseOrders error:', err)
      liveOrders = []
    }
  }

  // v43: Descartar códigos de 3–4 dígitos que coinciden con el final de callerPhone si no empatan con una orden real (b4e09695 "356")
  const rawOrderCode = params.orderCode ? String(params.orderCode).trim() : ''
  const orderCodeIsPhoneSuffix = isOrderCodePhoneSuffix(rawOrderCode, params.callerPhone)
  const orderCodeMatchesRealOrder = Boolean(
    rawOrderCode && liveOrders.some((o) => !o.isVoided && scoreOrderCodeMatch(rawOrderCode, o) > 0)
  )
  const effectiveOrderCode: string | null =
    rawOrderCode && !(orderCodeIsPhoneSuffix && !orderCodeMatchesRealOrder) ? rawOrderCode : null

  // 2. Emparejar contra órdenes vivas (con rescate multi-plataforma si STT confundió DoorDash/Grubhub/Uber)
  let match = matchDeliveryArmorOrderFromList({
    orders: liveOrders,
    platform: params.platform,
    customerName,
    orderCode: effectiveOrderCode,
    orderedItemsHint: cleanedOrderedItemsHint
  })
  if (
    match.outcome === 'NOT_FOUND' &&
    requestedPlatform &&
    (normalizePlatformOrderCode(effectiveOrderCode).length >= 3 || customerName.length >= 3)
  ) {
    const crossPlatformMatch = matchDeliveryArmorOrderFromList({
      orders: liveOrders,
      platform: null,
      customerName,
      orderCode: effectiveOrderCode,
      orderedItemsHint: cleanedOrderedItemsHint
    })
    const topCand = crossPlatformMatch.candidates[0]
    if (
      (crossPlatformMatch.outcome === 'MATCHED_ACTIVE' ||
        crossPlatformMatch.outcome === 'MATCHED_PACKED_NOT_HANDED' ||
        crossPlatformMatch.outcome === 'ALREADY_DELIVERED') &&
      topCand &&
      topCand.score >= 85
    ) {
      match = crossPlatformMatch
    }
  }

  if (match.outcome === 'AMBIGUOUS') {
    return {
      ok: false,
      outcome: 'AMBIGUOUS',
      ambiguousCandidates: match.candidates.map((c) => ({
        platform: c.platform,
        maskedCustomerName: c.maskedCustomerName,
        shortOrderKey: c.shortOrderKey,
        stage: c.stage
      })),
      messageEs:
        'Hay más de una orden activa parecida en la tableta de empaque. Pídele al cliente la inicial de su apellido, el código de orden de su app o 1 o 2 platillos que pidió para identificar exactamente cuál es la suya.',
      messageEn:
        'There is more than one similar active order on the packing tablet. Ask the caller for their last initial, the order code from their app, or 1–2 items they ordered so we can match the exact order.'
    }
  }

  if (match.outcome === 'ALREADY_DELIVERED' && match.matchedOrder) {
    const platName = formatPlatformLabel(match.matchedOrder.platform)
    return {
      ok: false,
      outcome: 'ALREADY_DELIVERED',
      matchedOrder: {
        orderGuid: match.matchedOrder.orderGuid,
        displayNumber: match.matchedOrder.displayNumber,
        platform: match.matchedOrder.platform,
        platformOrderKey: match.matchedOrder.platformOrderKey,
        shortOrderKey: match.matchedOrder.shortOrderKey,
        customerName: match.matchedOrder.customerName,
        stage: 'DELIVERED'
      },
      messageEs: `Localizamos la orden de ${platName} (${match.matchedOrder.shortOrderKey || `#${match.matchedOrder.displayNumber}`}), pero ya fue entregada al repartidor y salió de la tienda, por lo que ya no es posible agregar condimentos ni modificar platillos.`,
      messageEn: `We located the ${platName} order (${match.matchedOrder.shortOrderKey || `#${match.matchedOrder.displayNumber}`}), however it was already handed off to the driver and has left the store, so we can no longer add condiments or modify items.`
    }
  }

  if (match.outcome === 'NOT_FOUND' && !params.confirmSaveUnmatched) {
    const platHint = requestedPlatform ? formatPlatformLabel(requestedPlatform) : 'delivery'
    return {
      ok: false,
      outcome: 'NOT_FOUND',
      messageEs: `Aún no aparece una orden activa de ${platHint} a nombre de "${customerName}"${effectiveOrderCode ? ` (código ${effectiveOrderCode})` : ''} en la tableta de empaque de esta sucursal. Pídele al cliente verificar: (1) el nombre o código exacto en su app, (2) que sí la haya pedido en ESTA sucursal, o (3) si la acaba de enviar hace segundos, confirma y vuelve a llamar con confirm_save_unmatched=true para dejar el aviso en la barra superior de la tableta.`,
      messageEn: `No active ${platHint} order under "${customerName}"${effectiveOrderCode ? ` (code ${effectiveOrderCode})` : ''} has arrived on this store's packing tablet yet. Ask the customer to verify: (1) the exact name or code on their app, (2) that it was placed at THIS location, or (3) if they literally just submitted it seconds ago, confirm and re-invoke with confirm_save_unmatched=true to post an incoming alert on the tablet.`
    }
  }

  // 3. Resolver call_id si viene callSid
  let resolvedCallId: string | null = params.callId || null
  if (!resolvedCallId && params.callSid) {
    const { data: cRow } = await supabaseAdmin
      .from('phone_calls')
      .select('id')
      .eq('call_sid', params.callSid)
      .maybeSingle()
    if (cRow?.id) resolvedCallId = String(cRow.id)
  }

  const matched = match.matchedOrder
  const finalPlatform: DeliveryPlatform = matched?.platform || requestedPlatform || 'OTHER'
  const finalStage = matched ? resolveOrderStageLabel(matched) : 'UNMATCHED'
  const finalMatchStatus: DeliveryArmorNoteMatchStatus = matched ? 'MATCHED' : 'UNMATCHED'

  // Regla operativa de estatus de preparación (2026-11-24):
  // - En estatus PREPARACIÓN (`IN_KITCHEN`): SÍ se permite quitar/modificar ingredientes sin costo del platillo
  //   (ej. "sin frijol en el burrito", "sin queso", "sin cebolla") Y agregar/editar condimentos gratis.
  // - Cuando la orden YA salió de cocina (`READY` = EMPACANDO o `PACKED_AND_SEALED` = LISTA):
  //   ya NO se pueden quitar ingredientes de un platillo ya cocinado, pero SÍ se pueden agregar/editar condimentos gratis.
  const isPastPreparationStage = Boolean(matched && (finalStage === 'READY' || finalStage === 'PACKED_AND_SEALED'))
  // En READY / PACKED_AND_SEALED: comida y bebidas ya están preparadas/selladas (incluyendo hielo en bebidas ya servidas).
  // NOTA: Frijoles de la olla ($0 vasito cortesía) SÍ quedan permitidos como condimento gratis (confirmado por Carlos 2026-11-30).
  const DISALLOWED_KITCHEN_PREP_AS_CONDIMENT_RE =
    /\b(?:lechuga|lettuce|tomate|tomato(?:es)?|queso|cheese|guacamole|aguacate|avocado|crema|sour\s+cream|arroz|rice|carne|meat|asada|pastor|pollo|chicken|carnitas|cabeza|lengua|buche|chorizo|mayonesa|mayo|tortillas?\s+extra|hielo|ice)\b/
  let effectiveCondiments = isPastPreparationStage
    ? condiments.filter((c) => !DISALLOWED_KITCHEN_PREP_AS_CONDIMENT_RE.test(foldAscii(c)))
    : condiments
  const droppedKitchenIngredientFromCondiments = isPastPreparationStage && effectiveCondiments.length < condiments.length
  const summaryProbe = foldAscii(`${finalSummaryEs} ${noteSummaryEn || ''}`)
  const hasExplicitInternalDishPlacement =
    /\b(?:adentro|dentro\s+de(?:l)?|en\s+el\s+(?:burrito|taco|sope|platillo)|inside\s+(?:my|the|their|his|her)?\s*(?:burrito|taco|quesadilla|mulita|torta|sope|dish|item|food)|(?:put|pack|add)\s+[^.]{0,38}\s+(?:inside|in\s+my|in\s+the|on\s+my|on\s+the)\s+(?:burrito|taco|quesadilla|mulita|torta|sope))\b/.test(
      summaryProbe
    )
  const askedForItemModification =
    !isThirdPartyPickupAuth &&
    (modifications.length > 0 ||
      requestType === 'item_modification' ||
      droppedKitchenIngredientFromCondiments ||
      hasExplicitInternalDishPlacement)
  let droppedItemModsDueToPrepared = false
  let effectiveModifications = modifications
  let effectiveRequestType = requestType
  let effectiveSummaryEs = finalSummaryEs
  let effectiveSummaryEn = noteSummaryEn

  if (isPastPreparationStage && askedForItemModification && matched) {
    const platName = formatPlatformLabel(matched.platform)
    const orderRef = matched.shortOrderKey || `#${matched.displayNumber}`
    const stageLabelEs = finalStage === 'PACKED_AND_SEALED' ? 'ya está empacada y sellada' : 'ya salió de cocina a empaque'
    const stageLabelEn = finalStage === 'PACKED_AND_SEALED' ? 'is already packed and sealed' : 'has already left the kitchen for packing'

    // v41: Si pidió condimentos gratis de empaque "adentro" de un platillo ya READY (ej. "cebolla y cilantro adentro del burrito"),
    // convertirlos automáticamente en condimentos aparte en este MISMO turno sin fallar ni escalar al gerente.
    if (effectiveCondiments.length === 0) {
      const autoSideConds = extractFreePackingCondimentsFromText(
        `${finalSummaryEs} | ${noteSummaryEn || ''} | ${modifications.join(' | ')}`,
        { sideSuffix: true }
      )
      if (autoSideConds.length > 0) {
        effectiveCondiments = autoSideConds
      }
    }

    if (effectiveCondiments.length === 0) {
      return {
        ok: false,
        outcome: 'ALREADY_PREPARED_NO_ITEM_MOD',
        matchedOrder: {
          orderGuid: matched.orderGuid,
          displayNumber: matched.displayNumber,
          platform: matched.platform,
          platformOrderKey: matched.platformOrderKey,
          shortOrderKey: matched.shortOrderKey,
          customerName: matched.customerName,
          stage: finalStage
        },
        messageEs: `Localizamos la orden de ${platName} (${orderRef}, ${matched.customerName}), pero ${stageLabelEs}, por lo que ya no es posible modificar ingredientes de cocina del platillo (como quitar frijol o agregar lechuga, queso o guacamole). NO crees recado al gerente. Si el cliente desea agregar o cambiar condimentos gratis de estación de empaque (salsas roja/verde, cebolla y cilantro aparte, limones, chiles, rábanos, servilletas), envíalos aquí con send_delivery_armor_order_note antes de que salga con el repartidor.`,
        messageEn: `We located the ${platName} order (${orderRef}, ${matched.customerName}), however it ${stageLabelEn}, so we can no longer modify kitchen ingredients (such as removing beans or adding lettuce, cheese, or guacamole). Do NOT create a manager callback. If the customer would like free packing-station condiments on the side (red/green salsa, onions & cilantro, limes, jalapeños, radishes, napkins), send them right here via send_delivery_armor_order_note before driver handoff.`
      }
    }

    // Pidió ingrediente interno +/o condimentos gratis en orden ya READY: enviar SOLO los condimentos gratis aparte e informar con honestidad
    droppedItemModsDueToPrepared = true
    effectiveModifications = []
    effectiveRequestType = 'condiments'
    effectiveSummaryEs = `Condimentos gratis aparte: ${effectiveCondiments.join(', ')}`
    effectiveSummaryEn = `Free condiments on the side: ${effectiveCondiments.join(', ')}`
  }

  const matchedItemsSummary =
    matched && Array.isArray(matched.items) && matched.items.length > 0
      ? (() => {
          const parts = matched.items.slice(0, 8).map((it) => {
            const qty = Number(it.quantity) > 0 ? Number(it.quantity) : 1
            const mods =
              Array.isArray(it.modifiers) && it.modifiers.length > 0
                ? ` (${it.modifiers.slice(0, 3).join(', ')})`
                : ''
            return `${qty}× ${it.displayName}${mods}`
          })
          const extra = matched.items.length > 8 ? ` +${matched.items.length - 8}` : ''
          return `${parts.join(' • ')}${extra}`.slice(0, 320)
        })()
      : null
  const resolvedOrderedItemsHint = matchedItemsSummary || cleanedOrderedItemsHint

  // 4. Deduplicar si ya existe una nota activa de condimentos/modificación en esta misma llamada o para esta misma orden reciente
  // (Nunca sobreescribir alertas especiales de cocina: pickup_time_change, wrong_store_*, fiesta_platter_custom)
  const STANDARD_DELIVERY_NOTE_TYPES = ['condiments', 'item_modification', 'both'] as const
  let existingRow: any = null
  if (resolvedCallId) {
    const { data } = await supabaseAdmin
      .from('delivery_armor_phone_notes')
      .select('*')
      .eq('call_id', resolvedCallId)
      .in('request_type', [...STANDARD_DELIVERY_NOTE_TYPES])
      .in('status', ['pending', 'acknowledged'])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (data) existingRow = data
  }
  if (!existingRow && matched?.orderGuid) {
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    const { data } = await supabaseAdmin
      .from('delivery_armor_phone_notes')
      .select('*')
      .eq('store_id', storeId)
      .eq('toast_order_guid', matched.orderGuid)
      .in('request_type', [...STANDARD_DELIVERY_NOTE_TYPES])
      .in('status', ['pending', 'acknowledged'])
      .gte('created_at', tenMinAgo)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (data) existingRow = data
  }

  let savedRow: any = null
  let updatedExisting = false

  if (existingRow) {
    const existingCondimentsClean = (Array.isArray(existingRow.requested_condiments) ? existingRow.requested_condiments : []).filter(
      (c: any) => !isPastPreparationStage || !DISALLOWED_KITCHEN_PREP_AS_CONDIMENT_RE.test(foldAscii(String(c || '')))
    )
    const existingModsClean = (Array.isArray(existingRow.item_modifications) ? existingRow.item_modifications : [])
      .map((m: any) => normalizeItemModToSpanish(String(m || '')))
      .filter(Boolean)
    const mergedCondiments = params.replaceCondiments
      ? dedupeCondimentsSemantic(effectiveCondiments)
      : dedupeCondimentsSemantic([...existingCondimentsClean, ...effectiveCondiments])
    const mergedMods = droppedItemModsDueToPrepared
      ? existingModsClean
      : dedupeStringArray([...existingModsClean, ...effectiveModifications])
    const rebuiltSummaryEs = [
      mergedCondiments.length > 0 ? `Condimentos gratis: ${mergedCondiments.join(', ')}` : '',
      mergedMods.length > 0 ? `Modificación: ${mergedMods.join('; ')}` : ''
    ]
      .filter(Boolean)
      .join(' | ')
    const rebuiltSummaryEn = [
      mergedCondiments.length > 0 ? `Free condiments: ${mergedCondiments.join(', ')}` : '',
      mergedMods.length > 0 ? `Modification: ${mergedMods.join('; ')}` : ''
    ]
      .filter(Boolean)
      .join(' | ')
    // Si se descartó un cambio de cocina/hielo en READY/PACKED_AND_SEALED, reconstruir el resumen limpio sin arrastrar el texto rechazado
    const shouldRebuildSummaryCleanly = Boolean(params.replaceCondiments || droppedItemModsDueToPrepared)
    const mergedSummaryEs = shouldRebuildSummaryCleanly
      ? rebuiltSummaryEs || effectiveSummaryEs
      : mergeNoteSummary(existingRow.note_summary_es, effectiveSummaryEs)
    const mergedSummaryEn = shouldRebuildSummaryCleanly
      ? rebuiltSummaryEn || effectiveSummaryEn || existingRow.note_summary_en
      : effectiveSummaryEn
        ? mergeNoteSummary(existingRow.note_summary_en, effectiveSummaryEn)
        : existingRow.note_summary_en
    const mergedType = normalizeRequestType(effectiveRequestType, mergedCondiments, mergedMods)

    const patchPayload: Record<string, unknown> = {
      match_status: matched ? 'MATCHED' : existingRow.match_status,
      toast_order_guid: matched?.orderGuid || existingRow.toast_order_guid,
      toast_display_number: matched?.displayNumber || existingRow.toast_display_number,
      platform: matched?.platform || (requestedPlatform || existingRow.platform),
      platform_order_key: matched?.platformOrderKey || existingRow.platform_order_key || effectiveOrderCode || null,
      short_order_key: matched?.shortOrderKey || existingRow.short_order_key || effectiveOrderCode || null,
      order_customer_name: matched?.customerName || existingRow.order_customer_name || customerName,
      order_stage_at_alert: matched ? finalStage : existingRow.order_stage_at_alert,
      caller_name: callerName || existingRow.caller_name,
      caller_phone: params.callerPhone || existingRow.caller_phone,
      request_type: mergedType,
      note_summary_es: mergedSummaryEs,
      note_summary_en: mergedSummaryEn,
      requested_condiments: mergedCondiments,
      item_modifications: mergedMods,
      ordered_items_hint: resolvedOrderedItemsHint || cleanOrderedItemsHint(existingRow.ordered_items_hint),
      callback_id: params.callbackId || existingRow.callback_id,
      status: 'pending', // Re-encender parpadeo si el cliente agregó un dato nuevo
      updated_at: new Date().toISOString()
    }

    const { data: updated, error: updErr } = await supabaseAdmin
      .from('delivery_armor_phone_notes')
      .update(patchPayload)
      .eq('id', existingRow.id)
      .select()
      .single()

    if (updErr) {
      throw new Error(`Error actualizando nota Delivery Armor: ${updErr.message}`)
    }
    savedRow = updated
    updatedExisting = true
  } else {
    const insertPayload = {
      store_id: storeId,
      business_date: businessDate,
      source,
      call_id: resolvedCallId,
      callback_id: params.callbackId || null,
      match_status: finalMatchStatus,
      toast_order_guid: matched?.orderGuid || null,
      toast_display_number: matched?.displayNumber || null,
      platform: finalPlatform,
      platform_order_key: matched?.platformOrderKey || effectiveOrderCode,
      short_order_key: matched?.shortOrderKey || effectiveOrderCode,
      order_customer_name: matched?.customerName || customerName,
      order_stage_at_alert: finalStage,
      caller_name: callerName,
      caller_phone: params.callerPhone || null,
      request_type: effectiveRequestType,
      note_summary_es: effectiveSummaryEs,
      note_summary_en: effectiveSummaryEn,
      requested_condiments: effectiveCondiments,
      item_modifications: effectiveModifications,
      ordered_items_hint: resolvedOrderedItemsHint,
      status: 'pending'
    }

    const { data: inserted, error: insErr } = await supabaseAdmin
      .from('delivery_armor_phone_notes')
      .insert(insertPayload)
      .select()
      .single()

    if (insErr) {
      throw new Error(`Error creando nota Delivery Armor: ${insErr.message}`)
    }
    savedRow = inserted
  }

  const note = mapDbRowToPhoneNote(savedRow)

  // 5. Push instantáneo a la tableta vía Supabase Realtime Broadcast (sin bloquear)
  await broadcastDeliveryArmorPhoneNotePing({
    storeId,
    noteId: note.id,
    toastOrderGuid: note.toastOrderGuid,
    status: note.status
  })

  // 6. Web Push + Campana Global a Manager/Asistentes de la sucursal en creación real (sin duplicar si ya tiene callback_id)
  if (!updatedExisting && source !== 'simulator' && !params.callbackId) {
    import('@/lib/phone-callback-notifications')
      .then((m) => m.notifyDeliveryArmorPhoneNoteCreated({ noteId: note.id, source }))
      .catch(() => {})
  }

  const platLabel = formatPlatformLabel(note.platform)
  const orderRef = note.shortOrderKey || (note.toastDisplayNumber ? `#${note.toastDisplayNumber}` : note.orderCustomerName || customerName)

  if (droppedItemModsDueToPrepared && matched) {
    const stageLabelEs = finalStage === 'PACKED_AND_SEALED' ? 'ya estaba empacada y sellada' : 'ya había salido de cocina a empaque'
    const stageLabelEn = finalStage === 'PACKED_AND_SEALED' ? 'was already packed and sealed' : 'had already left the kitchen for packing'
    return {
      ok: true,
      outcome: 'SENT_CONDIMENTS_ONLY_ALREADY_PREPARED',
      updatedExisting,
      note,
      matchedOrder: {
        orderGuid: matched.orderGuid,
        displayNumber: matched.displayNumber,
        platform: matched.platform,
        platformOrderKey: matched.platformOrderKey,
        shortOrderKey: matched.shortOrderKey,
        customerName: matched.customerName,
        stage: finalStage
      },
      messageEs: `Tu orden de ${platLabel} (${orderRef}, ${matched.customerName}) ${stageLabelEs}, así que ya no fue posible modificar el interior del platillo en cocina; sin embargo, SÍ enviamos de inmediato la alerta parpadeante a empaque para incluir tus condimentos gratis aparte (${effectiveCondiments.join(', ')}) antes de entregarla al repartidor. (Ya quedó resuelto en empaque — NO crees recado al gerente.)`,
      messageEn: `Your ${platLabel} order (${orderRef}, ${matched.customerName}) ${stageLabelEn}, so we could no longer modify kitchen ingredients inside the dish; however, we DID send a flashing alert to packing right now to include your free condiments on the side (${effectiveCondiments.join(', ')}) before driver handoff. (Already handled with packing — do NOT create a manager callback.)`
    }
  }

  if (match.outcome === 'MATCHED_PACKED_NOT_HANDED' && matched) {
    return {
      ok: true,
      outcome: 'SENT_TO_TABLET_REOPEN_BAG',
      updatedExisting,
      note,
      matchedOrder: {
        orderGuid: matched.orderGuid,
        displayNumber: matched.displayNumber,
        platform: matched.platform,
        platformOrderKey: matched.platformOrderKey,
        shortOrderKey: matched.shortOrderKey,
        customerName: matched.customerName,
        stage: 'PACKED_AND_SEALED'
      },
      messageEs: `Orden ${platLabel} (${orderRef}, ${matched.customerName}) localizada ya empacada esperando al repartidor. Enviamos alerta parpadeante de alta prioridad a empaque para que la cajera agregue tus condimentos gratis antes de entregarla si todavía no sale.`,
      messageEn: `Found ${platLabel} order (${orderRef}, ${matched.customerName}) already packed waiting for the driver. Sent a high-priority flashing alert to packing so the cashier can add your free condiments before handoff if it hasn't left yet.`
    }
  }

  if (matched) {
    const prepTargetEs =
      finalStage === 'IN_KITCHEN' && effectiveModifications.length > 0
        ? 'la tableta de cocina (PREPARADOR) y empaque porque tu orden sigue en preparación'
        : 'la tableta de empaque'
    const prepTargetEn =
      finalStage === 'IN_KITCHEN' && effectiveModifications.length > 0
        ? 'the kitchen (PREPARADOR) and packing tablets since your order is still being prepared'
        : 'our packing tablet'
    return {
      ok: true,
      outcome: 'SENT_TO_TABLET',
      updatedExisting,
      note,
      matchedOrder: {
        orderGuid: matched.orderGuid,
        displayNumber: matched.displayNumber,
        platform: matched.platform,
        platformOrderKey: matched.platformOrderKey,
        shortOrderKey: matched.shortOrderKey,
        customerName: matched.customerName,
        stage: finalStage
      },
      messageEs: `¡Orden ${platLabel} (${orderRef}, ${matched.customerName}) localizada en tiempo real! Ya está parpadeando en ${prepTargetEs} con tu solicitud: "${note.noteSummaryEs}".`,
      messageEn: `Found your ${platLabel} order (${orderRef}, ${matched.customerName}) live! It is now flashing on ${prepTargetEn} with your request.`
    }
  }

  return {
    ok: true,
    outcome: 'SENT_UNMATCHED_BANNER',
    updatedExisting,
    note,
    matchedOrder: null,
    messageEs: `Aviso enviado a la barra superior de la tableta de Delivery Armor para la orden de ${platLabel} a nombre de ${customerName}; en cuanto baje a empaque la cajera verá tu solicitud (siempre que aún no haya salido).`,
    messageEn: `Alert posted to the top of our Delivery Armor packing tablet for the ${platLabel} order under ${customerName}; as soon as it reaches packing our cashier will see your request (as long as it hasn't left yet).`
  }
}

/**
 * Consulta las notas telefónicas activas y recientemente aplicadas (últimas 4 horas o del día laboral activo)
 * para mostrarlas y hacer parpadear las órdenes correspondientes en la tableta Delivery Armor.
 */
export async function listDeliveryArmorPhoneNotes(
  storeId: number,
  options?: { businessDate?: string; includeSimulator?: boolean }
): Promise<DeliveryArmorPhoneNote[]> {
  const bDate = options?.businessDate || getCaliforniaBusinessDate()
  const fourHoursAgoIso = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString()

  let query = supabaseAdmin
    .from('delivery_armor_phone_notes')
    .select('*')
    .eq('store_id', storeId)
    .neq('status', 'dismissed')
    .or(`business_date.eq.${bDate},created_at.gte.${fourHoursAgoIso}`)
    .order('created_at', { ascending: false })
    .limit(60)

  if (!options?.includeSimulator) {
    query = query.in('source', ['twilio', 'manual'])
  }

  const { data, error } = await query
  if (error) {
    console.error('[delivery-armor-phone-notes] list error:', error.message)
    return []
  }

  return (data || [])
    .filter((row: any) => {
      if (row.status === 'pending' || row.status === 'acknowledged') return true
      // Conservar notas aplicadas recientes (últimas 3 horas) para mostrar badge verde "✓ Aplicado" en tarjetas activas
      if (row.status === 'applied') {
        const refMs = Date.parse(String(row.applied_at || row.updated_at || row.created_at || ''))
        return Number.isFinite(refMs) && Date.now() - refMs <= 3 * 60 * 60 * 1000
      }
      return false
    })
    .map(mapDbRowToPhoneNote)
}

/**
 * Actualiza el estado de una nota telefónica desde la tableta Delivery Armor (`acknowledge` | `apply` | `dismiss`).
 * Al marcarla como `applied`/`dismissed`, solo resuelve automáticamente el recado ligado en `phone_callback_requests`
 * si es puramente de empaque (`condiments_note` y no `critical`/`urgent`).
 */
export async function updateDeliveryArmorPhoneNoteStatus(params: {
  noteId: string
  storeId: number
  action: 'acknowledge' | 'apply' | 'dismiss'
  actorName: string
  actorPin?: string | null
  actorSourceLabel?: string | null
  matchedOrderGuid?: string | null
  matchedDisplayNumber?: string | null
}): Promise<DeliveryArmorPhoneNote> {
  const nowIso = new Date().toISOString()
  const { data: existing, error: fetchErr } = await supabaseAdmin
    .from('delivery_armor_phone_notes')
    .select('*')
    .eq('id', params.noteId)
    .eq('store_id', params.storeId)
    .maybeSingle()

  if (fetchErr || !existing) {
    throw new Error('No se encontró la nota telefónica para esta sucursal.')
  }

  const patch: Record<string, unknown> = {
    updated_at: nowIso
  }

  if (params.matchedOrderGuid && !existing.toast_order_guid) {
    patch.toast_order_guid = params.matchedOrderGuid
    patch.match_status = 'MATCHED'
    if (params.matchedDisplayNumber) patch.toast_display_number = params.matchedDisplayNumber
  }

  if (params.action === 'acknowledge') {
    patch.status = 'acknowledged'
    patch.acknowledged_by_name = params.actorName
    patch.acknowledged_by_pin = params.actorPin || null
    patch.acknowledged_at = nowIso
  } else if (params.action === 'apply') {
    patch.status = 'applied'
    patch.applied_by_name = params.actorName
    patch.applied_by_pin = params.actorPin || null
    patch.applied_at = nowIso
    if (!existing.acknowledged_at) {
      patch.acknowledged_by_name = params.actorName
      patch.acknowledged_by_pin = params.actorPin || null
      patch.acknowledged_at = nowIso
    }
  } else if (params.action === 'dismiss') {
    patch.status = 'dismissed'
    patch.applied_by_name = params.actorName
    patch.applied_by_pin = params.actorPin || null
    patch.applied_at = nowIso
  }

  const { data: updated, error: updErr } = await supabaseAdmin
    .from('delivery_armor_phone_notes')
    .update(patch)
    .eq('id', params.noteId)
    .eq('store_id', params.storeId)
    .select()
    .single()

  if (updErr || !updated) {
    throw new Error(`No se pudo actualizar la nota telefónica: ${updErr?.message || 'error desconocido'}`)
  }

  // v45: Solo auto-cerrar desde Delivery Armor cuando el recado ligado es puramente de condimentos/empaque
  // (reason_category === 'condiments_note' y NO critical/urgent). Quejas críticas como food_safety (ej. cabello),
  // safety_emergency, billing_refund, missing_or_wrong_item o delivery_issue permanecen pending para llamada del gerente.
  if ((params.action === 'apply' || params.action === 'dismiss') && existing.callback_id) {
    const { data: linkedCb } = await supabaseAdmin
      .from('phone_callback_requests')
      .select('id, status, reason_category, urgency')
      .eq('id', existing.callback_id)
      .maybeSingle()

    if (canAutoCloseCallbackFromDeliveryArmor(linkedCb)) {
      const sourceLabel = (params.actorSourceLabel || 'Delivery Armor').trim()
      await supabaseAdmin
        .from('phone_callback_requests')
        .update({
          status: 'resolved',
          resolved_by: `${params.actorName} (${sourceLabel})`,
          resolved_at: nowIso,
          resolution_notes:
            params.action === 'apply'
              ? `Condimentos / modificación aplicados desde ${sourceLabel}.`
              : `Nota telefónica descartada desde ${sourceLabel}.`
        })
        .eq('id', existing.callback_id)
        .eq('status', 'pending')
        .eq('reason_category', 'condiments_note')
        .not('urgency', 'in', '(critical,urgent)')
    }
  }

  const mapped = mapDbRowToPhoneNote(updated)

  await broadcastDeliveryArmorPhoneNotePing({
    storeId: mapped.storeId,
    noteId: mapped.id,
    toastOrderGuid: mapped.toastOrderGuid,
    status: mapped.status
  })

  return mapped
}
