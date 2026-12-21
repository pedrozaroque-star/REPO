/**
 * @module services/kore-native/engine/order-brain
 * @description Cerebro determinista blindado v1.2 de órdenes Drive-Thru para `TEG-KoreNative`.
 *   Combina **Fast-Path Determinista (`0–2 ms`)** con **LLM estructurado (`gemini-3.5-flash-lite` + `responseSchema`
 *   estricto + `AbortSignal.timeout(10s)`)** ejecutando exclusivamente las herramientas reales de `lib/drive-thru-kore-order.ts`.
 *
 * @businessRules
 * - Carga `.env` vía `./env` ANTES de evaluar `lib/drive-thru-kore` / `lib/supabase`.
 * - Cierre inmediato en `"Es todo"` / `"Sería todo"` / `"Solamente"` / `"That's it"` / `"That's all"` -> ventanilla
 *   **validando siempre `conf.result.ok === true`** (soporta también `driver_pickup` hacia Ventana 2).
 * - Cancelación total estrictamente con `isExplicitWholeOrderCancelIntent` (jamás cancela por `"Actually, never mind."` aislado).
 * - Despacho exacto por `switch (errCode)` en `buildSafeReplyFromToolError` antes de heurísticas de texto
 *   (cero confusión entre `breakfast_closed` y `Regular o Super?`).
 * - `register_driver_pickup` tipado exactamente con `orders: [{ customer_name, order_code }]` + normalización defensiva.
 * - `pending` con TTL `90 s`, soporte exacto para `Meat Only Super Burrito` -> `Meat Only Burrito`, delegación al LLM
 *   cuando incluye modificadores (`sin crema`, `con salsa verde`) o ítems extra, `lineId` en `high_qty`, y limpieza al rechazar.
 * - Guardias `>= 15` (incluyendo plurales y `taco plates?`) y `86'd` sin `break` destructivo y con reporte de `failed_items[0]`.
 * - `sanitizeKoreSpokenReply`: jamás devuelve `""` (silencio), cubre `"más impuesto"`/`"plus tax"`, limpia `oz.` sin
 *   puntos huérfanos, traduce `pesos` según idioma y rota `ackCounter` en cada turno.
 *
 * @dataFlow
 * - `KoreNativeTranscriber` -> `KoreOrderBrain.processCustomerTurn()` -> `applyKoreTool` -> `BrainTurnResult`.
 */

import './env'
import { GoogleGenAI, Type } from '@google/genai'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import {
  applyKoreTool,
  computeKoreTotals,
  createKoreOrderState,
  customerAskedOrderTotal,
  detectKoreSpokenLanguage,
  formatKoreSpokenOrderReadback,
  isExplicitWholeOrderCancelIntent,
  normalizeKoreText,
  type KoreMenuItem,
  type KoreOrderState,
  type KoreToolOptions,
} from '../../../lib/drive-thru-kore-order'
import {
  buildCompactMenuCatalog,
  buildKoreModifierRulesText,
  getKoreStoreTaxRate,
  loadKoreMenu,
  loadKoreStore,
  type KoreStoreRow,
} from '../../../lib/drive-thru-kore'
import {
  formatCustomerStoreName,
  sanitizeCustomerStoreReferencesInText,
} from '../../../lib/customer-store-names'
import type {
  BrainTurnResult,
  KoreLang,
  OutOfStockItem,
  PendingClarification,
  TranscriptEntry,
} from './types'

const DONE_PHRASE_RE =
  /^(?:(?:si|sí|no|ah|eh|mm|bueno|okay|ok|okey|yeah|yep|nope|uh)\s*,?\s*)*(?:ya\s+es\s+todo|ya\s+est[aá]\s+todo|es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|va\s+a\s+ser\s+todo|solamente|nada\s+m[aá]s|nom[aá]s|es\s+completo|that'?s\s+(?:it|all)|nothing\s+else|all\s+set|that\s+will\s+be\s+all|that'?ll\s+be\s+all)(?:\s*,?\s*(?:se[ñn]orita|se[ñn]or|amigo|amiga|joven|gracias|muchas\s+gracias|por\s+favor|please|thank\s+you|thanks|¿?cu[aá]nto\s+es(?:\s+mi\s+total)?|¿?cu[aá]l\s+es\s+el\s+total|what'?s\s+my\s+total|how\s+much(?:\s+is\s+(?:it|my\s+order))?))*[.!?]*$/i

const THANKS_ONLY_RE =
  /^(?:(?:si|sí|ok|okay|okey|bueno|perfecto|claro|yeah|yep|awesome|great)\s*,?\s*)*(?:gracias|muchas\s+gracias|mil\s+gracias|thank\s+you|thanks|thank\s+you\s+so\s+much)[.!?]*$/i

/** Cancelación explícita de TODA la orden (jamás dispara en "Actually, never mind." aislado ni "Never mind the horchata"). */
const EXPLICIT_CANCEL_EXTRA_RE =
  /^(?:(?:no|ah|eh|disculpa|disculpe|sorry|actually|sabes\s+qu[eé]|you\s+know\s+what)\s*,?\s*)*(?:cancela(?:r|me)?\s+(?:toda\s+)?(?:la|mi)\s+orden|cancel\s+(?:the\s+|my\s+)?(?:whole\s+|entire\s+)?order|ya\s+no\s+quiero\s+nada|olv[ií]dalo\s+todo|never\s*mind\s+(?:the\s+order|my\s+order|all\s+of\s+it|everything))(?:\s*,?\s*(?:gracias|thanks|por\s+favor|please))*[.!?]*$/i

/** Solo dispara si piden "sobres de salsa/ensalada/asada" SIN especificar color de salsa (verde/roja/picante). */
const SOPES_MISHEAR_RE =
  /\b(un|una|uno|dos|tres|cuatro|cinco|seis|\d+)\s+sobres?\s+de\s+(?:salsa|ensalada|asada)\b/i
const EXPLICIT_SALSA_COLOR_RE = /\b(?:verde|roja|green|red|picante|hot|mild|habanero)\b/i

const HIGH_QTY_DISH_RE = /\b(?:burritos?|tortas?|quesadillas?|mulitas?|sopes?|taco\s+plates?|platos?|nachos?)\b/i

/** Detecta si una respuesta a aclaración trae otros platillos/bebidas (incluyendo plurales ES/EN) -> delegar al LLM. */
const EXTRA_ITEM_IN_REPLY_RE =
  /\b(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|nachos?|platos?|taco\s+plates?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|pinas?|cocas?|cokes?|sprites?|fantas?|lemonades?|iced\s+teas?|teas?|aguas?|waters?|sodas?|drinks?|champurrados?|caf[eé]s?|cafes?|coffees?|flans?|cheesecakes?|frijoles?|frijol|arroz|rice|beans|chips|fries)\b/i

/** Detecta si una respuesta de tier incluye modificadores/exclusiones/salsas/empaque -> delegar al LLM para no perderlos. */
const MODIFIER_IN_REPLY_RE =
  /\b(?:sin|con|without|extra|solo|only|aparte|on\s+the\s+side|side|crema|sour\s+cream|queso|cheese|guacamole|guac|cebolla|onions?|cilantro|salsa|chile|jalape[ñn]os?|lechuga|lettuce|tomate|tomato(?:es)?|mayonesa|mayo|aguacate|avocado|frijol(?:es)?|beans|arroz|rice|harina|flour|ma[ií]z|corn|dorad[ao]|tostad[ao]|aluminio|partid[ao]|mitad|half|separad[ao]s?|no\s+(?:crema|sour\s+cream|queso|cheese|guacamole|guac|cebolla|onion|cilantro|salsa|chile|lechuga|lettuce|tomate|tomato|frijol|beans|arroz|rice|mayo|mayonesa|grasa|hielo|ice))\b/i

const REJECT_PENDING_RE =
  /^(?:(?:no|nope|nah|actually|mejor\s+no|never\s*mind|olv[ií]dalo|ninguno|ninguna|nada|skip\s+it|forget\s+it)\s*,?\s*)+[.!?]*$/i

const CONFIRM_YES_RE = /^(?:si|yes|yeah|yep|yup|correcto|correct|aja|exacto|claro|of\s+course|yes\s+please|si\s+por\s+favor)\b/i

const PENDING_TTL_MS = 90_000

const SPANISH_ACKS = ['Muy bien', 'Perfecto', 'Claro', 'Listo'] as const
const ENGLISH_ACKS = ['Got it', 'Okay', 'Sounds good'] as const

const EXPLICIT_MODIFIER_RULES: ReadonlyArray<{ re: RegExp; mod: string }> = [
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:sour\s*cream|crema)\b/gi, mod: 'No Sour Cream' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:queso|cheese)\b/gi, mod: 'No Cheese' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:guacamole|guac|aguacate|avocado)\b/gi, mod: 'No Guacamole' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:arroz|rice)\b/gi, mod: 'No Rice' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:frijol(?:es)?|beans?)\b/gi, mod: 'No Beans' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:cebollas?|onions?)\b/gi, mod: 'No Onions' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:cilantro)\b/gi, mod: 'No Cilantro' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:tomates?|jitomates?|tomato(?:es)?)\b/gi, mod: 'No Tomato' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:mayonesa|mayo|mayonnaise)\b/gi, mod: 'No Mayo' },
  { re: /\b(?:sin|no|without)\s+(?:nada\s+de\s+)?(?:lechuga|lettuce)\b/gi, mod: 'No Lettuce' },
  { re: /\b(?:(?:con|with)\s+)?(?:salsa\s+verde|green\s+(?:salsa|sauce))\b/gi, mod: 'Salsa Verde' },
  { re: /\b(?:(?:con|with)\s+)?(?:salsa\s+roja|red\s+(?:salsa|sauce))\b/gi, mod: 'Salsa Roja' },
]

/**
 * Extrae modificadores explícitos (exclusiones "sin crema/no sour cream", salsas verde/roja) de texto libre.
 * Devuelve también el residuo no consumido para saber si hubo otros modificadores complejos que ameriten LLM.
 */
function extractExplicitModifiers(text: string): { mods: string[]; remaining: string } {
  const mods: string[] = []
  let work = normalizeKoreText(text)
  // Quitar primero negaciones explícitas de salsa verde/roja para no agregarlas como positivas
  const negGreenSalsa = /\b(?:sin|no|without)\s+(?:salsa\s+verde|green\s+(?:salsa|sauce))\b/i.test(work)
  const negRedSalsa = /\b(?:sin|no|without)\s+(?:salsa\s+roja|red\s+(?:salsa|sauce))\b/i.test(work)

  for (const rule of EXPLICIT_MODIFIER_RULES) {
    if (rule.mod === 'Salsa Verde' && negGreenSalsa) continue
    if (rule.mod === 'Salsa Roja' && negRedSalsa) continue
    rule.re.lastIndex = 0
    if (rule.re.test(work)) {
      if (!mods.includes(rule.mod)) mods.push(rule.mod)
      rule.re.lastIndex = 0
      work = work.replace(rule.re, ' ')
    }
  }

  const remaining = work
    .replace(
      /\b(?:no|not|sin|ni)?\s*(?:super|supreme|supremo|suprema|grande|large|regular|normal|sencill[ao]|chico|chica|pequen[ao]|small)\b/gi,
      ' '
    )
    .replace(/\b(?:y|e|and|con|with|pero|but|el|la|lo|los|las|un|una|por\s+favor|please|gracias|thanks|si|yes|yeah|make\s+it|hazlo|ponlo|ponle|que\s+sea)\b/gi, ' ')
    .replace(/[^a-z0-9]+/gi, ' ')
    .trim()

  return { mods, remaining }
}

function mergeModifiersUnique(existing: unknown, extras: string[]): string[] {
  const out: string[] = Array.isArray(existing) ? existing.map(String).filter((s) => s.trim().length > 0) : []
  const seen = new Set(out.map((s) => normalizeKoreText(s)))
  for (const m of extras) {
    const k = normalizeKoreText(m)
    if (!seen.has(k)) {
      seen.add(k)
      out.push(m)
    }
  }
  return out
}

const NUMBER_WORD_MAP: Record<string, number> = {
  un: 1,
  una: 1,
  uno: 1,
  one: 1,
  dos: 2,
  two: 2,
  tres: 3,
  three: 3,
  cuatro: 4,
  four: 4,
  cinco: 5,
  five: 5,
  seis: 6,
  six: 6,
  siete: 7,
  seven: 7,
  ocho: 8,
  eight: 8,
  nueve: 9,
  nine: 9,
  diez: 10,
  ten: 10,
  quince: 15,
  fifteen: 15,
  veinte: 20,
  twenty: 20,
  veinticinco: 25,
  thirty: 30,
  treinta: 30,
}

/** Sinónimos bilingües por clave canónica de producto/proteína para `86'd` sin colisiones (`beef tongue` != `asada`). */
const OOS_SYNONYMS: Record<string, readonly string[]> = {
  asada: ['asada', 'carne asada', 'steak'],
  pollo: ['pollo', 'chicken'],
  pastor: ['pastor', 'al pastor', 'adobada'],
  carnitas: ['carnitas', 'pork'],
  cabeza: ['cabeza', 'beef head'],
  lengua: ['lengua', 'tongue', 'beef tongue'],
  buche: ['buche'],
  chorizo: ['chorizo', 'mexican sausage'],
  milanesa: ['milanesa', 'breaded beef'],
  champurrado: ['champurrado', 'champurrados'],
  horchata: ['horchata'],
  jamaica: ['jamaica', 'hibiscus'],
  tamarindo: ['tamarindo', 'tamarind'],
  pina: ['pina', 'pineapple'],
  flan: ['flan'],
  cheesecake: ['cheesecake'],
}

export function getPacificBusinessDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const map: Record<string, string> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }
  const hour = Number(map.hour || '0')
  const baseUtc = new Date(Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day)))
  if (hour < 6) baseUtc.setUTCDate(baseUtc.getUTCDate() - 1)
  return baseUtc.toISOString().slice(0, 10)
}

function getPacificTimeContext(now = new Date()): { localTimeLabel: string; breakfastOpen: boolean } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    weekday: 'long',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(now)
  const hour24 = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(now)
  )
  return {
    localTimeLabel: `${parts} PT`,
    breakfastOpen: hour24 >= 6 && hour24 < 14,
  }
}

/**
 * Filtro determinista obligatorio sobre TODA frase hablada por Kora antes de enviarla a TTS:
 * - Marca oficial estricta **Tacos Gavilan** + nombres cliente de sucursales LA (sin fugas internas).
 * - Elimina `"16 oz."`, `"22 oz."`, `"32 oz."`, `"de 16 onzas"` sin dejar puntos huérfanos.
 * - Reemplaza `"pesos"` por `"dollars"` en inglés y `"dólares"` en español.
 * - En español, reemplaza `"Ok,"` / `"Okay,"` / `"Okey,"` / `"Oc,"` iniciales por rotación cálida.
 * - Si el cliente NO pidió total, elimina la cláusula de total (incluyendo `"más impuesto"` / `"plus tax"`)
 *   preservando el resto de la frase y **jamás devolviendo `""` vacío** si toda la frase era el total.
 */
export function sanitizeKoreSpokenReply(
  rawText: string,
  lang: KoreLang,
  opts: { customerAskedOunces?: boolean; customerAskedTotal?: boolean; ackIndex?: number } = {}
): string {
  let text = String(rawText || '').trim()
  if (!text) return ''
  const hadOriginalText = true

  text = text.replace(/Tacos\s+El\s+Gavil[aá]n/gi, 'Tacos Gavilan')
  text = sanitizeCustomerStoreReferencesInText(text, lang)
  text = text.replace(/\bpapelitos?\b/gi, lang === 'en' ? 'lettuce' : 'lechuga')
  text = text.replace(/\bautoservicio\b/gi, 'Drive-Thru')
  text = text.replace(/\bpesos\b/gi, lang === 'en' ? 'dollars' : 'dólares')

  // Eliminar onzas en bebidas sin dejar puntos huérfanos ("Un café de 16 oz. y una horchata 32 oz." -> "Un café y una horchata.")
  if (!opts.customerAskedOunces) {
    text = text
      .replace(/\s+de\s+(?:16|20|22|32)\s*(?:oz\.?|onzas?)(?=\s+[a-záéíóúñA-Z])/gi, '')
      .replace(/\s+(?:16|20|22|32)\s*(?:oz\.?|onzas?)(?=\s+[a-záéíóúñA-Z])/gi, '')
      .replace(/\s+de\s+(?:16|20|22|32)\s*(?:oz|onzas?)\b/gi, '')
      .replace(/\s*\((?:16|20|22|32)\s*(?:oz\.?|onzas?)\)/gi, '')
      .replace(/\s*(?:16|20|22|32)\s*(?:oz|onzas?)\b/gi, '')
  }

  // En español, prohibido decir Ok/Okay/Okey/Oc al inicio de frase
  if (lang === 'es') {
    const ack = SPANISH_ACKS[(opts.ackIndex ?? 0) % SPANISH_ACKS.length]
    text = text.replace(/^\s*(?:ok|okay|okey|oc)[,!.\s]+/i, `${ack}, `)
  }

  // Si el cliente NO preguntó el total, remover SOLO la cláusula del total (incluyendo "más impuesto" / "plus tax")
  if (!opts.customerAskedTotal) {
    const beforeTotalStrip = text
    text = text
      .replace(
        /(?:(?:Su|El)\s+)?total(?:\s+estimado)?(?:\s+con\s+impuestos?)?\s+(?:es(?:\s+de)?|ser[ií]a(?:\s+de)?)\s+(?:\$?\d+(?:,\d{3})*(?:\.\d{1,2})?(?:\s+(?:m[aá]s|con)\s+impuestos?)?|\d+\s+d[oó]lares(?:\s+con\s+\d+\s+centavos)?(?:\s+(?:m[aá]s|con)\s+impuestos?)?|[^,.;!?]+)\s*(?:[,;]\s*|\.(?!\d)\s*|[!?]\s*|$)/gi,
        ''
      )
      .replace(
        /(?:(?:Your|The)\s+)?(?:estimated\s+)?total(?:\s+with\s+tax)?\s+(?:is|comes\s+to|will\s+be)\s+(?:\$?\d+(?:,\d{3})*(?:\.\d{1,2})?(?:\s+(?:plus|with|before)\s+tax)?|[^,.;!?]+)\s*(?:[,;]\s*|\.(?!\d)\s*|[!?]\s*|$)/gi,
        ''
      )
      .trim()

    if (text.length > 0) {
      text = text[0].toUpperCase() + text.slice(1)
    } else if (hadOriginalText && beforeTotalStrip !== text) {
      // Jamás dejar la bocina en silencio si toda la oración era el total no pedido
      text = lang === 'en' ? 'Please pull forward to the window.' : 'Pase a la ventanilla, por favor.'
    }
  }

  return text
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/\.{2,}/g, '.')
    .trim()
}

interface LlmBrainAction {
  tool:
    | 'add_item'
    | 'add_items'
    | 'update_item'
    | 'remove_item'
    | 'confirm_order'
    | 'register_driver_pickup'
    | 'cancel_order'
    | 'none'
  args?: Record<string, unknown>
}

interface LlmBrainJson {
  lang?: 'es' | 'en'
  actions?: LlmBrainAction[]
  reply?: string
  clarify?: {
    kind?: PendingClarification['kind']
    rawDishName?: string
    quantity?: number
    meat?: string
    tier?: 'regular' | 'super'
    modifiers?: string[]
  } | null
}

const LLM_ACTION_ITEM_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    item_name: { type: Type.STRING },
    quantity: { type: Type.NUMBER },
    modifiers: { type: Type.ARRAY, items: { type: Type.STRING } },
    notes: { type: Type.STRING },
  },
  required: ['item_name'],
}

const LLM_DRIVER_ORDER_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    customer_name: { type: Type.STRING },
    order_code: { type: Type.STRING },
  },
  required: ['customer_name'],
}

const LLM_BRAIN_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    lang: { type: Type.STRING, enum: ['es', 'en'] },
    reply: { type: Type.STRING },
    actions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          tool: {
            type: Type.STRING,
            enum: [
              'add_item',
              'add_items',
              'update_item',
              'remove_item',
              'confirm_order',
              'register_driver_pickup',
              'cancel_order',
              'none',
            ],
          },
          args: {
            type: Type.OBJECT,
            properties: {
              item_name: { type: Type.STRING },
              quantity: { type: Type.NUMBER },
              modifiers: { type: Type.ARRAY, items: { type: Type.STRING } },
              notes: { type: Type.STRING },
              items: { type: Type.ARRAY, items: LLM_ACTION_ITEM_SCHEMA },
              line_id: { type: Type.STRING },
              add_modifiers: { type: Type.ARRAY, items: { type: Type.STRING } },
              remove_modifiers: { type: Type.ARRAY, items: { type: Type.STRING } },
              platform: { type: Type.STRING },
              orders: { type: Type.ARRAY, items: LLM_DRIVER_ORDER_SCHEMA },
              replace: { type: Type.BOOLEAN },
              confirm_pickup: { type: Type.BOOLEAN },
              reason: { type: Type.STRING },
            },
          },
        },
        required: ['tool'],
      },
    },
    clarify: {
      type: Type.OBJECT,
      nullable: true,
      properties: {
        kind: { type: Type.STRING },
        rawDishName: { type: Type.STRING },
        quantity: { type: Type.NUMBER },
        meat: { type: Type.STRING },
        tier: { type: Type.STRING },
        modifiers: { type: Type.ARRAY, items: { type: Type.STRING } },
      },
    },
  },
  required: ['lang', 'reply', 'actions'],
}

export class KoreOrderBrain {
  private readonly ai: GoogleGenAI
  private readonly supabase: SupabaseClient
  public store: KoreStoreRow | null = null
  public menu: KoreMenuItem[] = []
  public taxRatePct = 10.25
  public taxIsEstimate = true
  public outOfStock: OutOfStockItem[] = []
  private compactCatalog = ''
  private modifierRulesText = ''
  private lastOutOfStockLoadMs = 0

  public order: KoreOrderState = createKoreOrderState()
  public lang: KoreLang = 'es'
  public langLocked = false
  public pending: PendingClarification | null = null
  public history: TranscriptEntry[] = []
  private ackCounter = 0

  constructor(
    private readonly params: {
      storeId: number
      geminiApiKey: string
      supabaseUrl: string
      supabaseServiceKey: string
      supabaseClient?: SupabaseClient
      onLog?: (msg: string) => void
    }
  ) {
    this.ai = new GoogleGenAI({
      apiKey: params.geminiApiKey,
      httpOptions: { apiVersion: 'v1beta' },
    })
    this.supabase =
      params.supabaseClient ??
      createClient(params.supabaseUrl, params.supabaseServiceKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
  }

  public async init(): Promise<void> {
    this.store = await loadKoreStore(this.params.storeId)
    this.menu = await loadKoreMenu(this.params.storeId)
    if (this.store) {
      const tax = await getKoreStoreTaxRate(this.store)
      this.taxRatePct = tax.taxRatePct
      this.taxIsEstimate = tax.taxIsEstimate
    }
    const custStoreName = formatCustomerStoreName({ id: this.params.storeId, name: this.store?.name }, 'en')
    this.compactCatalog = buildCompactMenuCatalog(custStoreName, this.menu)
    this.modifierRulesText = buildKoreModifierRulesText(this.menu)
    await this.refreshOutOfStockIfNeeded(true)
    this.params.onLog?.(
      `[Brain] Loaded store='${this.store?.name || this.params.storeId}' (${custStoreName}) menuItems=${this.menu.length} tax=${this.taxRatePct}% oos=${this.outOfStock.length}`
    )
  }

  public resetForNewCar(): void {
    this.order = createKoreOrderState()
    this.lang = 'es'
    this.langLocked = false
    this.pending = null
    this.history = []
    this.ackCounter = 0
  }

  public async refreshOutOfStockIfNeeded(force = false): Promise<void> {
    if (!force && Date.now() - this.lastOutOfStockLoadMs < 60_000) return
    this.lastOutOfStockLoadMs = Date.now()
    try {
      const today = getPacificBusinessDate()
      const { data, error } = await this.supabase
        .from('store_out_of_stock_items')
        .select('item_key, label_es, label_en')
        .eq('store_id', this.params.storeId)
        .eq('business_date', today)
        .eq('is_out_of_stock', true)
        .limit(50)
      if (!error && Array.isArray(data)) {
        this.outOfStock = data.map((r) => ({
          itemKey: String(r.item_key || ''),
          labelEs: String(r.label_es || r.item_key || ''),
          labelEn: String(r.label_en || r.item_key || ''),
        }))
      }
    } catch {
      // Mantiene caché previa en memoria si hay microcorte de red
    }
  }

  private nextAck(lang: KoreLang): string {
    const idx = this.ackCounter++
    return lang === 'en'
      ? ENGLISH_ACKS[idx % ENGLISH_ACKS.length]
      : SPANISH_ACKS[idx % SPANISH_ACKS.length]
  }

  private updateLanguageLock(text: string, transcriberLangHint?: KoreLang | null): void {
    const trimmed = text.trim()
    if (!trimmed) return

    if (/\b(?:en\s+espa[ñn]ol|hablas\s+espa[ñn]ol|prefiero\s+espa[ñn]ol)\b/i.test(trimmed)) {
      this.lang = 'es'
      this.langLocked = true
      return
    }
    if (/\b(?:in\s+english|speak\s+english|english\s+please)\b/i.test(trimmed)) {
      this.lang = 'en'
      this.langLocked = true
      return
    }

    const detected = detectKoreSpokenLanguage(trimmed)
    const englishFraming =
      /\b(?:can\s+i|could\s+i|i'?d\s+like|i\s+want|give\s+me|let\s+me\s+get|please|thank\s+you|that'?s\s+(?:it|all)|one|two|three|four|medium|large|with|without|no\s+onions|no\s+cheese|no\s+tomato|chicken|steak|picking\s+up|doordash|uber\s+eats|grubhub|never\s*mind|instead)\b/i.test(
        trimmed
      )
    const spanishFraming =
      /\b(?:quiero|dame|me\s+das?|me\s+puedes|por\s+favor|gracias|es\s+todo|ser[ií]a\s+todo|solamente|mediana|grande|sin\s+cebolla|sin\s+crema|con\s+cebolla|con\s+todo|para\s+llevar|un\s+burrito|una\s+torta|unos\s+tacos|tres\s+tacos|dos\s+tacos|no\s+super)\b/i.test(
        trimmed
      )

    if (!this.langLocked) {
      if (englishFraming && !spanishFraming) {
        this.lang = 'en'
        this.langLocked = true
      } else if (spanishFraming && !englishFraming) {
        this.lang = 'es'
        this.langLocked = true
      } else if (detected === 'en' || detected === 'es') {
        this.lang = detected
        if (trimmed.split(/\s+/).length >= 3) this.langLocked = true
      } else if (transcriberLangHint) {
        this.lang = transcriberLangHint
      }
    }
  }

  private buildToolOpts(latestCustomerText: string): KoreToolOptions {
    const turns = this.history.filter((h) => h.role === 'customer').map((h) => h.text)
    if (latestCustomerText && turns[turns.length - 1] !== latestCustomerText) {
      turns.push(latestCustomerText)
    }
    return {
      lang: this.lang,
      taxRatePct: this.taxRatePct,
      sessionCustomerTurns: turns,
    }
  }

  private checkOutOfStockViolation(rawText: string, opts?: { skipIfNegated?: boolean }): OutOfStockItem | null {
    if (this.outOfStock.length === 0) return null
    // Remover modismos que NO son la proteína principal ("cebolla asada", "chiles asados", "beef tongue", "beef head")
    let cleaned = normalizeKoreText(rawText)
      .replace(/\b(?:cebollas?|cebollitas?|chiles?|jalapenos?)\s+asad[ao]s?\b/g, ' ')
      .replace(/\b(?:no|sin|without)\s+[a-z]+(?:\s+[a-z]+)?\b/g, (m) => (opts?.skipIfNegated ? ' ' : m))
      .replace(/\s+/g, ' ')
      .trim()

    // Si el texto dice "beef head" o "beef tongue" o "breaded beef", evitar que una clave 'beef' dispare asada
    cleaned = cleaned.replace(/\bbeef\s+(?:head|tongue)\b/g, (m) => (m.includes('head') ? 'cabeza' : 'lengua'))

    for (const oos of this.outOfStock) {
      const keyNorm = normalizeKoreText(oos.itemKey)
      const candidates = new Set<string>()
      if (keyNorm.length >= 3) candidates.add(keyNorm)
      const labelEs = normalizeKoreText(oos.labelEs)
      if (labelEs.length >= 3) candidates.add(labelEs)

      for (const part of String(oos.labelEn || '').split(/[()/,]+/)) {
        const pNorm = normalizeKoreText(part)
        if (pNorm.length >= 3) candidates.add(pNorm)
      }
      const syns = OOS_SYNONYMS[keyNorm]
      if (syns) {
        for (const s of syns) candidates.add(normalizeKoreText(s))
      }

      for (const term of candidates) {
        if (!term || term.length < 3) continue
        const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const re = new RegExp(`(?:^|\\s)${escaped}(?:s|es)?(?:$|\\s)`, 'i')
        if (re.test(cleaned)) {
          return oos
        }
      }
    }
    return null
  }

  public async processCustomerTurn(
    rawCustomerText: string,
    transcriberLangHint?: KoreLang | null
  ): Promise<BrainTurnResult> {
    const t0 = Date.now()
    const customerText = rawCustomerText.trim()
    const toolsExecuted: string[] = []
    await this.refreshOutOfStockIfNeeded(false)

    this.updateLanguageLock(customerText, transcriberLangHint)

    this.history.push({
      id: `c-${Date.now()}-${this.history.length}`,
      role: 'customer',
      text: customerText,
      final: true,
      at: new Date().toISOString(),
      lang: this.lang,
    })

    if (this.pending && Date.now() - this.pending.askedAtMs > PENDING_TTL_MS) {
      this.pending = null
    }

    const norm = normalizeKoreText(customerText)
    const customerAskedOunces = /\b(?:oz|onzas?|ounces?|cu[aá]ntas?\s+onzas|how\s+many\s+ounces)\b/i.test(customerText)
    const askedTotal = customerAskedOrderTotal(customerText)

    // ─── FAST-PATH #0: Cancelación explícita de TODA la orden (NUNCA por "Actually, never mind." aislado) ───
    const isExplicitWholeCancel =
      (isExplicitWholeOrderCancelIntent(customerText) && !/^(?:actually,?\s*)?never\s*mind\.?!?\s*$/i.test(customerText)) ||
      EXPLICIT_CANCEL_EXTRA_RE.test(customerText)

    if (isExplicitWholeCancel) {
      const out = applyKoreTool(
        this.order,
        this.menu,
        'cancel_order',
        { reason: 'customer_cancelled' },
        this.buildToolOpts(customerText)
      )
      this.order = out.state
      this.pending = null
      toolsExecuted.push('cancel_order')
      const reply =
        this.lang === 'en'
          ? 'No problem at all, I cancelled your order. Have a great day!'
          : 'Sin problema, cancelé su orden. ¡Que tenga excelente día!'
      return this.finishTurn(reply, toolsExecuted, true, 'customer_cancelled', true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #1: Despedida "Gracias" tras orden YA confirmada (0 ms) ───
    if (this.order.status === 'confirmed' && THANKS_ONLY_RE.test(customerText)) {
      toolsExecuted.push('end_session')
      const isDriver = this.order.sessionKind === 'driver_pickup'
      const reply =
        this.lang === 'en'
          ? isDriver
            ? 'Thank you! Please pull forward to Window 2.'
            : 'Thank you! Please pull forward to the window.'
          : isDriver
            ? '¡Muchas gracias! Pase a la Ventana 2 por favor.'
            : '¡Muchas gracias! Pase a la ventanilla por favor.'
      return this.finishTurn(reply, toolsExecuted, true, 'order_confirmed', true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #2: Guardia fonética HME "sobres de salsa/ensalada" (SOLO sin color verde/roja) ───
    const sopesMishear = SOPES_MISHEAR_RE.exec(customerText)
    if (
      sopesMishear &&
      !EXPLICIT_SALSA_COLOR_RE.test(customerText) &&
      this.order.lines.length === 0 &&
      !this.pending
    ) {
      const qtyRaw = sopesMishear[1].toLowerCase()
      const qty = NUMBER_WORD_MAP[qtyRaw] ?? (Number.parseInt(qtyRaw, 10) || 2)
      this.pending = {
        kind: 'sopes_confirm',
        rawDishName: 'Sope Asada',
        quantity: qty,
        meat: 'Asada',
        askedAtMs: Date.now(),
      }
      const reply =
        this.lang === 'en'
          ? `Just to confirm, did you want ${qty} asada ${qty === 1 ? 'sope' : 'sopes'}?`
          : `Solo para confirmar, ¿se refiere a ${qty === 1 ? 'un sope' : `${qty} sopes`} de asada?`
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #3: Resolver aclaración pendiente en 0 ms (si no trae ítems extra ni modificadores nuevos) ───
    if (this.pending) {
      const resolvedFast = this.tryResolvePendingFast(customerText, norm, toolsExecuted)
      if (resolvedFast) {
        return this.finishTurn(
          resolvedFast.reply,
          toolsExecuted,
          false,
          undefined,
          true,
          t0,
          customerAskedOunces,
          askedTotal,
          resolvedFast.clipKey
        )
      }
    }

    // ─── FAST-PATH #4: CIERRE INMEDIATO EN "ES TODO" / "THAT'S IT" / "SOLAMENTE" -> VENTANILLA (0 ms) ───
    // Valida estrictamente `conf.result.ok === true` (jamás cierra con salsa o ítem pendiente!) y soporta `driver_pickup`.
    const hasConfirmableOrder =
      this.order.lines.length > 0 ||
      (this.order.sessionKind === 'driver_pickup' && (this.order.driverPickup?.orders.length || 0) > 0)

    if (DONE_PHRASE_RE.test(customerText) && hasConfirmableOrder && !this.pending) {
      const opts = this.buildToolOpts(customerText)
      const conf = applyKoreTool(this.order, this.menu, 'confirm_order', {}, opts)
      this.order = conf.state
      const resObj = conf.result as Record<string, unknown>
      const errCode = String(resObj.error_code || resObj.error || '')
      const errMsg = String(resObj.message || '')
      toolsExecuted.push(`confirm_order:${resObj.ok === true ? 'ok' : errCode || 'err'}`)

      if (resObj.ok === true && this.order.status === 'confirmed') {
        const readback = formatKoreSpokenOrderReadback(this.order, {
          lang: this.lang,
          taxRatePct: this.taxRatePct,
          includeTotal: askedTotal,
          fastSendoff: true,
        })
        return this.finishTurn(
          readback.fullConfirmScript,
          toolsExecuted,
          true,
          'order_confirmed',
          true,
          t0,
          customerAskedOunces,
          askedTotal
        )
      }
      // Si confirm_order fue rechazado (ej. salsa verde/roja pendiente en "con todo"), preguntar sin cerrar!
      const clarifyReply = this.buildSafeReplyFromToolError(errCode, errMsg, '', {})
      return this.finishTurn(clarifyReply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #5b: Desayunos cerrados (> 2:00 PM PT) — rechazo determinista sin preguntar Regular o Super ───
    const ptNow = getPacificTimeContext()
    const looksMultiItemTurn = /\b(?:y\s+(?:un|una|dos|tres|cuatro|\d+)|and\s+(?:a|an|one|two|three|four|\d+))\b/i.test(customerText)
    if (
      !ptNow.breakfastOpen &&
      !looksMultiItemTurn &&
      /\b(?:huevos?|eggs?|breakfast|desayuno|chorizo\s+con\s+huevo|jam[oó]n\s+con\s+huevo|machaca|chilaquiles)\b/i.test(customerText)
    ) {
      const reply =
        this.lang === 'en'
          ? 'Sorry, breakfast is served until 2:00 PM. Would you like something from our regular menu instead?'
          : 'Disculpe, los desayunos se sirven hasta las 2 de la tarde. ¿Le gustaría ordenar algo de nuestro menú regular?'
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #5: Bloqueo inmediato de productos/carnes agotados (86'd) en pedidos simples ───
    if (!looksMultiItemTurn) {
      const oosHit = this.checkOutOfStockViolation(customerText, { skipIfNegated: true })
      if (oosHit) {
        const itemLabel = this.lang === 'en' ? oosHit.labelEn : oosHit.labelEs
        const reply =
          this.lang === 'en'
            ? `I'm so sorry, we are currently out of ${itemLabel} today. Would you like a different option instead?`
            : `Disculpe, por el momento se nos agotó ${itemLabel}. ¿Le gustaría cambiarlo por otra opción?`
        return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
      }
    }

    // ─── CEREBRO LLM ESTRUCTURADO RÁPIDO (gemini-3.5-flash-lite + responseSchema + timeout 10s) ───
    const llmResult = await this.runStructuredLlmBrain(customerText, askedTotal, toolsExecuted)
    return this.finishTurn(
      llmResult.reply,
      toolsExecuted,
      llmResult.shouldClose,
      llmResult.closeReason,
      false,
      t0,
      customerAskedOunces,
      askedTotal,
      llmResult.clipKey
    )
  }

  private tryResolvePendingFast(
    customerText: string,
    norm: string,
    toolsExecuted: string[]
  ): { reply: string; clipKey?: string } | null {
    const p = this.pending
    if (!p) return null

    // Si el cliente rechaza explícitamente el ítem pendiente ("No", "Mejor no", "Never mind"), limpiar pending zombi
    if (REJECT_PENDING_RE.test(customerText)) {
      this.pending = null
      const reply =
        this.lang === 'en'
          ? 'No problem at all. Anything else I can get for you?'
          : 'Sin problema. ¿Algo más que le gustaría ordenar?'
      return { reply }
    }

    // Si el cliente además de aclarar agrega otros platillos/bebidas -> delegar al LLM completo
    if (EXTRA_ITEM_IN_REPLY_RE.test(customerText)) {
      return null
    }
    // Para aclaraciones que NO son `tier`, si incluye modificadores complejos delegar al LLM
    if (p.kind !== 'tier' && MODIFIER_IN_REPLY_RE.test(customerText)) {
      return null
    }

    // A) Confirmación de Sopes ("Sí" / "Sí, por favor")
    if (p.kind === 'sopes_confirm') {
      if (CONFIRM_YES_RE.test(norm)) {
        const out = applyKoreTool(
          this.order,
          this.menu,
          'add_item',
          { item_name: p.rawDishName, quantity: p.quantity },
          this.buildToolOpts(customerText)
        )
        this.pending = null
        if (out.result.ok) {
          this.order = out.state
          toolsExecuted.push(`add_item(${p.quantity}x ${p.rawDishName})`)
          const ack = this.nextAck(this.lang)
          const reply =
            this.lang === 'en'
              ? `${ack}, ${p.quantity} asada ${p.quantity === 1 ? 'sope' : 'sopes'}. Anything else?`
              : `${ack}, ${p.quantity === 1 ? 'un sope' : `${p.quantity} sopes`} de asada. ¿Algo más?`
          return { reply }
        }
      }
      return null
    }

    // B) Regular vs Super — negaciones ("No super, regular"), `Meat Only Super Burrito`, y modificadores explícitos ("Super, sin crema y con salsa verde")
    if (p.kind === 'tier') {
      let extraMods: string[] = []
      if (MODIFIER_IN_REPLY_RE.test(customerText)) {
        const extracted = extractExplicitModifiers(customerText)
        // Si hay modificadores complejos no reconocidos (ej. "tortilla dorada", "mitad pastor", "aparte"), delegar al LLM
        if (extracted.mods.length === 0 || extracted.remaining.length > 0) {
          return null
        }
        extraMods = extracted.mods
      }

      const negatedSuper = /\b(?:no|not|sin|ni)\s+(?:super|supreme|supremo|suprema|grande|large)\b/i.test(norm)
      const negatedRegular = /\b(?:no|not|sin|ni)\s+(?:regular|normal|sencill[ao]|chico|chica|small)\b/i.test(norm)
      const cleanedNegs = norm
        .replace(/\b(?:no|not|sin|ni)\s+(?:super|supreme|supremo|suprema|grande|large|regular|normal|sencill[ao]|chico|chica|small)\b/gi, ' ')
        .trim()

      const hasPositiveSuper = !negatedSuper && /\b(?:super|supreme|supremo|suprema|grande|large)\b/i.test(cleanedNegs)
      const hasPositiveRegular = !negatedRegular && /\b(?:regular|normal|sencill[ao]|chico|chica|pequen[ao]|small)\b/i.test(cleanedNegs)

      if (hasPositiveSuper !== hasPositiveRegular) {
        const chosenTier: 'super' | 'regular' = hasPositiveSuper ? 'super' : 'regular'
        let targetName: string
        if (chosenTier === 'regular') {
          // Quitar "Super" en cualquier posición ("Meat Only Super Burrito Asada" -> "Meat Only Burrito Asada")
          targetName = p.rawDishName.replace(/\bsuper\s+/gi, '').replace(/\s{2,}/g, ' ').trim()
        } else {
          if (/\bsuper\b/i.test(p.rawDishName)) {
            targetName = p.rawDishName
          } else if (/^meat\s+only\s+/i.test(p.rawDishName)) {
            targetName = p.rawDishName.replace(/^meat\s+only\s+/i, 'Meat Only Super ')
          } else {
            targetName = `Super ${p.rawDishName}`
          }
        }

        const mergedMods = mergeModifiersUnique(p.modifiers || [], extraMods)
        const out = applyKoreTool(
          this.order,
          this.menu,
          'add_item',
          {
            item_name: targetName,
            quantity: p.quantity,
            modifiers: mergedMods,
            notes: p.notes || '',
          },
          this.buildToolOpts(`${targetName} ${chosenTier} ${customerText}`)
        )
        if (out.result.ok) {
          this.order = out.state
          this.pending = null
          toolsExecuted.push(`add_item(${p.quantity}x ${targetName})`)
          const addedLine = this.order.lines[this.order.lines.length - 1]
          const spoken = formatKoreSpokenOrderReadback(
            { ...this.order, lines: addedLine ? [addedLine] : [] },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const ack = this.nextAck(this.lang)
          return {
            reply: this.lang === 'en' ? `${ack}, ${spoken}. Anything else?` : `${ack}, ${spoken}. ¿Algo más?`,
          }
        }
      }
      return null
    }

    // C) Confirmación de cantidad alta (>=15): soporta "Sí" (confirma p.quantity), dígitos y palabras numéricas, y respeta lineId si vino de update_item
    if (p.kind === 'high_qty') {
      let confirmedQty: number | null = null
      const numMatch =
        /\b(\d+|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|quince|veinte|veinticinco|treinta|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty)\b/i.exec(
          norm
        )
      if (numMatch) {
        const rawN = numMatch[1].toLowerCase()
        confirmedQty = NUMBER_WORD_MAP[rawN] ?? Number.parseInt(rawN, 10)
      } else if (CONFIRM_YES_RE.test(norm)) {
        confirmedQty = p.quantity
      }

      if (confirmedQty && confirmedQty > 0 && confirmedQty <= 200) {
        this.pending = null
        const toolName = p.lineId ? 'update_item' : 'add_item'
        const toolArgs = p.lineId
          ? { line_id: p.lineId, quantity: confirmedQty }
          : { item_name: p.rawDishName, quantity: confirmedQty, modifiers: p.modifiers || [], notes: p.notes || '' }
        const out = applyKoreTool(
          this.order,
          this.menu,
          toolName,
          toolArgs,
          this.buildToolOpts(`${confirmedQty} ${p.rawDishName}`)
        )
        if (out.result.ok) {
          this.order = out.state
          toolsExecuted.push(`${toolName}(${confirmedQty}x ${p.rawDishName})`)
          const targetLine = p.lineId
            ? this.order.lines.find((l) => l.lineId === p.lineId)
            : this.order.lines[this.order.lines.length - 1]
          const spoken = formatKoreSpokenOrderReadback(
            { ...this.order, lines: targetLine ? [targetLine] : [] },
            { lang: this.lang, includeTotal: false }
          ).itemsReadback
          const ack = this.nextAck(this.lang)
          return {
            reply: this.lang === 'en' ? `${ack}, ${spoken}. Anything else?` : `${ack}, ${spoken}. ¿Algo más?`,
          }
        }
      }
      return null
    }

    return null
  }

  private guardItemArgs(rawItem: string, qty: number, modifiers: string[], lineId?: string): string | null {
    if (qty >= 15 && HIGH_QTY_DISH_RE.test(rawItem)) {
      this.pending = {
        kind: 'high_qty',
        rawDishName: rawItem,
        quantity: qty,
        lineId,
        modifiers,
        askedAtMs: Date.now(),
      }
      return this.lang === 'en'
        ? `Just to make sure, did you want ${qty} ${rawItem}?`
        : `Solo para confirmar, ¿dijo ${qty} o eran dos?`
    }
    const oos = this.checkOutOfStockViolation(rawItem)
    if (oos) {
      const lbl = this.lang === 'en' ? oos.labelEn : oos.labelEs
      return this.lang === 'en'
        ? `Sorry, we're out of ${lbl} right now. Would you like another option?`
        : `Disculpe, por el momento se nos agotó ${lbl}. ¿Desea cambiarlo por otra opción?`
    }
    return null
  }

  /**
   * Despacha primero por `errCode` exacto (evita que un texto de `breakfast_closed` mencionando
   * `"Regular/Super burritos"` dispare erróneamente `"¿Lo prefiere Regular o Super?"`),
   * y solo cae a heurísticas de mensaje si el código no es uno de los conocidos.
   */
  private buildSafeReplyFromToolError(
    errCode: string,
    errMessage: string,
    rawItem: string,
    args: Record<string, unknown>
  ): string {
    const code = String(errCode || '').trim().toLowerCase()
    const msgLower = String(errMessage || '').toLowerCase()

    // 1. Despacho EXACTO por error_code (siempre prioritario)
    switch (code) {
      case 'breakfast_closed':
      case 'breakfast_unavailable':
        return this.lang === 'en'
          ? 'Sorry, breakfast is served until 2:00 PM. Would you like something from our regular menu instead?'
          : 'Disculpe, los desayunos se sirven hasta las 2 de la tarde. ¿Le gustaría ordenar algo de nuestro menú regular?'

      case 'clarify_regular_or_super':
      case 'clarify_tier':
        this.pending = {
          kind: 'tier',
          rawDishName: rawItem,
          quantity: Number(args.quantity ?? 1),
          modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : [],
          notes: typeof args.notes === 'string' ? args.notes : '',
          askedAtMs: Date.now(),
        }
        return this.lang === 'en' ? 'Would you like that Regular or Super?' : '¿Lo prefiere Regular o Super?'

      case 'clarify_drink_size':
        this.pending = {
          kind: 'drink_size',
          rawDishName: rawItem,
          quantity: Number(args.quantity ?? 1),
          askedAtMs: Date.now(),
        }
        return this.lang === 'en' ? 'Medium or Large?' : '¿La prefiere mediana o grande?'

      case 'clarify_salsa_color':
      case 'missing_salsa_color':
        return this.lang === 'en' ? 'Would you like green or red salsa?' : '¿Con salsa verde o salsa roja?'

      case 'incomplete_order_items':
        if (msgLower.includes('salsa')) {
          return this.lang === 'en' ? 'Would you like green or red salsa?' : '¿Con salsa verde o salsa roja?'
        }
        if (msgLower.includes('tortilla') || msgLower.includes('corn') || msgLower.includes('flour')) {
          return this.lang === 'en' ? 'Would you like corn or flour tortillas?' : '¿Con tortillas de maíz o de harina?'
        }
        if (msgLower.includes('taco plate') || msgLower.includes('3 tacos')) {
          return this.lang === 'en'
            ? 'Which meats would you like for your 3 tacos on the Taco Plate?'
            : '¿De qué carne le gustaría los 3 tacos de su Taco Plate?'
        }
        break

      case 'missing_driver_orders':
        return this.lang === 'en'
          ? 'Sure! What is the customer name or order code on your delivery app?'
          : 'Claro, ¿cuál es el nombre del cliente o el código de la orden en su aplicación?'

      case 'missing_meat':
      case 'clarify_meat':
        this.pending = {
          kind: 'meat',
          rawDishName: rawItem,
          quantity: Number(args.quantity ?? 1),
          askedAtMs: Date.now(),
        }
        return this.lang === 'en' ? 'Which meat would you like?' : '¿De qué carne le gustaría?'

      case 'missing_tortilla':
      case 'clarify_tortilla':
        this.pending = {
          kind: 'tortilla',
          rawDishName: rawItem,
          quantity: Number(args.quantity ?? 1),
          askedAtMs: Date.now(),
        }
        return this.lang === 'en' ? 'Would you like corn or flour tortillas?' : '¿Con tortillas de maíz o de harina?'
    }

    // 2. Heurísticas secundarias solo cuando el error_code es genérico (ej. modifier_rules)
    const lowMsg = `${code} ${msgLower}`
    if (lowMsg.includes('breakfast') && (lowMsg.includes('2:00') || lowMsg.includes('closed') || lowMsg.includes('ended'))) {
      return this.lang === 'en'
        ? 'Sorry, breakfast is served until 2:00 PM. Would you like something from our regular menu instead?'
        : 'Disculpe, los desayunos se sirven hasta las 2 de la tarde. ¿Le gustaría ordenar algo de nuestro menú regular?'
    }
    if (lowMsg.includes('taco plate') || (lowMsg.includes('3 tacos') && lowMsg.includes('meat')) || lowMsg.includes('taco_plate')) {
      this.pending = {
        kind: 'meat',
        rawDishName: 'Taco Plate',
        quantity: Number(args.quantity ?? 1),
        askedAtMs: Date.now(),
      }
      return this.lang === 'en'
        ? 'The Taco Plate includes 3 tacos with rice and beans. Which meats would you like for your 3 tacos?'
        : 'El Taco Plate incluye 3 tacos con arroz y frijoles. ¿De qué carne le gustaría sus 3 tacos?'
    }
    if (lowMsg.includes('salsa')) {
      return this.lang === 'en' ? 'Would you like green or red salsa?' : '¿Con salsa verde o salsa roja?'
    }
    if (lowMsg.includes('regular') && lowMsg.includes('super')) {
      this.pending = {
        kind: 'tier',
        rawDishName: rawItem,
        quantity: Number(args.quantity ?? 1),
        modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : [],
        notes: typeof args.notes === 'string' ? args.notes : '',
        askedAtMs: Date.now(),
      }
      return this.lang === 'en' ? 'Would you like that Regular or Super?' : '¿Lo prefiere Regular o Super?'
    }
    if (lowMsg.includes('mediana') || lowMsg.includes('medium') || lowMsg.includes('size')) {
      this.pending = {
        kind: 'drink_size',
        rawDishName: rawItem,
        quantity: Number(args.quantity ?? 1),
        askedAtMs: Date.now(),
      }
      return this.lang === 'en' ? 'Medium or Large?' : '¿La prefiere mediana o grande?'
    }
    if (lowMsg.includes('meat') || lowMsg.includes('carne')) {
      this.pending = {
        kind: 'meat',
        rawDishName: rawItem,
        quantity: Number(args.quantity ?? 1),
        askedAtMs: Date.now(),
      }
      return this.lang === 'en' ? 'Which meat would you like?' : '¿De qué carne le gustaría?'
    }
    if (lowMsg.includes('tortilla') || lowMsg.includes('flour') || lowMsg.includes('harina')) {
      this.pending = {
        kind: 'tortilla',
        rawDishName: rawItem,
        quantity: Number(args.quantity ?? 1),
        askedAtMs: Date.now(),
      }
      return this.lang === 'en' ? 'Would you like corn or flour tortillas?' : '¿Con tortillas de maíz o de harina?'
    }

    return this.lang === 'en'
      ? 'Could you clarify which exact item or meat you would like for that?'
      : '¿Me podría aclarar exactamente de qué carne o qué platillo le gustaría?'
  }

  private async runStructuredLlmBrain(
    customerText: string,
    askedTotal: boolean,
    toolsExecuted: string[]
  ): Promise<{ reply: string; shouldClose: boolean; closeReason?: 'order_confirmed' | 'customer_cancelled'; clipKey?: string }> {
    const cartSummary =
      this.order.lines.length > 0
        ? this.order.lines
            .map(
              (l) =>
                `[${l.lineId}] ${l.quantity}x ${l.name}${l.modifiers.length ? ` (${l.modifiers.map((m) => m.name).join(', ')})` : ''}${l.notes ? ` [${l.notes}]` : ''}`
            )
            .join('; ')
        : '(vacío)'

    const oosText = this.outOfStock.length
      ? `AGOTADOS HOY (86'd — PROHIBIDO AGREGAR): ${this.outOfStock.map((o) => `${o.labelEs} / ${o.labelEn}`).join(', ')}`
      : 'Todos los productos disponibles.'

    const recentTurns = this.history
      .slice(-8)
      .map((h) => `${h.role === 'customer' ? 'Cliente' : 'Kora'}: ${h.text}`)
      .join('\n')

    const pendingNote = this.pending
      ? `ACLARACIÓN PENDIENTE ACTIVA: El cliente YA pidió "${this.pending.rawDishName}" (cantidad: ${this.pending.quantity}${this.pending.meat ? `, carne: ${this.pending.meat}` : ''}${this.pending.modifiers?.length ? `, mods previos: ${this.pending.modifiers.join(', ')}` : ''}) y solo le faltaba aclarar "${this.pending.kind}". Si el cliente responde ahora a esa aclaración (ej. "Super, sin crema y con tortilla dorada" o "No super, regular, y una horchata grande"), USA EL PLATILLO Y CARNE YA PEDIDOS ("${this.pending.rawDishName}") sin volver a preguntar la carne, e incluye TODOS los modificadores en modifiers[] y cualquier producto adicional en actions[]!`
      : 'Sin aclaración pendiente.'

    const ptClock = getPacificTimeContext()
    const storeCustomerNameEs = formatCustomerStoreName({ id: this.params.storeId, name: this.store?.name }, 'es')
    const storeCustomerNameEn = formatCustomerStoreName({ id: this.params.storeId, name: this.store?.name }, 'en')
    const ebtNote =
      this.store?.acceptsEbt === false
        ? 'Esta sucursal NO acepta EBT/CalFresh.'
        : 'EBT/CalFresh se acepta ÚNICAMENTE adentro en el mostrador del comedor (NO en la ventanilla del Drive-Thru).'

    const systemPrompt = [
      `Eres el motor JSON determinista de órdenes Drive-Thru para **Tacos Gavilan** en **${storeCustomerNameEs}** / **${storeCustomerNameEn}** (California, precios en USD).`,
      `IDIOMA ACTUAL DEL CLIENTE: "${this.lang}" (${this.lang === 'en' ? 'INGLÉS' : 'ESPAÑOL'})${this.langLocked ? ' — BLOQUEADO, responde SIEMPRE en este idioma salvo que pida explícitamente cambiar.' : ''}`,
      `HORA ACTUAL EN CALIFORNIA: ${ptClock.localTimeLabel}. DESAYUNOS: ${ptClock.breakfastOpen ? 'DISPONIBLES (hasta las 2:00 PM PT)' : 'CERRADOS por hoy (solo hasta 2:00 PM PT; ofrece menú regular; Café/Champurrado todo el día)'}. ${ebtNote}`,
      'ESQUEMA DE ARGS OBLIGATORIO EN actions[]:',
      '- add_item: {"item_name": "SKU exacto del MENÚ OFICIAL", "quantity": number, "modifiers": string[], "notes": string} — OBLIGATORIO: toda exclusión/condimento/extra ("No Sour Cream", "No Cheese", "No Guacamole", "No Rice", "No Beans", "No Onions", "No Cilantro", "Salsa Verde", "Salsa Roja", "Guacamole", "Onions & Cilantro") SIEMPRE va dentro de modifiers[], NUNCA en notes!',
      '- add_items: {"items": [{"item_name": "...", "quantity": number, "modifiers": string[], "notes": string}]}',
      '- update_item: {"line_id": "L1", "quantity"?: number, "item_name"?: string, "add_modifiers"?: string[], "remove_modifiers"?: string[], "notes"?: string}',
      '- remove_item: {"line_id": "L1"}',
      '- register_driver_pickup: {"platform": "DoorDash|Uber Eats|Grubhub|Postmates|Other", "orders": [{"customer_name": string, "order_code"?: string}], "confirm_pickup"?: true} (SIEMPRE pasa `orders` como arreglo de objetos y manda al repartidor a Ventana 2!)',
      '- confirm_order: {} (SOLO cuando el cliente diga que ya terminó; SIEMPRE incluye confirm_order al cerrar!)',
      '',
      'REGLAS ESTRICTAS:',
      '1. IDIOMA: Mirror exacto del cliente ("es" o "en"). Nombres mexicanos del menú ("mulita de chorizo", "tacos de lengua") en frase en inglés siguen siendo "en".',
      '2. PROHIBIDO INVENTAR CARNE: Si piden Taco/Burrito/Quesadilla/Mulita/Torta/Sope/Plato/Nachos/Taco Plate sin decir carne (salvo Torta Cubana, Quesadilla Queso, Burrito Rice/Beans), NO agregues — pregunta qué carne quieren y llena clarify.kind="meat". En Taco Plate pregunta de qué carne quieren los 3 tacos (y JAMÁS preguntes maíz o harina!).',
      '3. REGULAR vs SUPER: En Burrito, Quesadilla y Mulita sin especificar regular ni super/grande, NO agregues todavía — pregunta "¿Regular o Super?" y llena clarify.kind="tier". Si piden "pura carne" / "solo carne" / "meat only", usa "Meat Only Burrito <Carne>" o "Meat Only Super Burrito <Carne>".',
      '4. MODIFICACIONES/CORRECCIONES: Si dicen "Never mind the horchata, give me jamaica instead", usa remove_item + add_item. Si dicen "Actually, never mind." aislado con carrito activo, NO canceles la orden — pregunta amablemente si desea cambiar algo o continuar.',
      '5. CANTIDAD >= 15 en burrito/torta/quesadilla/mulita/sope/taco plate/plato/nachos: NO agregues sin confirmar primero (clarify.kind="high_qty").',
      '6. CAFÉ: Si piden café sin especificar, pregunta "¿Lo prefiere Regular o de la Olla, y cuántas cremas y sobres de azúcar va a querer?".',
      '7. BEBIDAS: Solo pregunta "Mediana o Grande" / "Medium or Large" — NUNCA menciones 16 oz, 22 oz o 32 oz.',
      '8. SALSA / CEBOLLA / CILANTRO: Ningún platillo los lleva adentro por defecto (van gratis aparte). Si piden "sobres de salsa verde/roja", agrégalos aparte ($0.00). Si piden salsa/cebolla/cilantro sin ubicación, pregunta "¿En su platillo o aparte?" (NUNCA digas "¿Adentro?" ni "puesto"). Chiles jalapeños simples = "Cebolla Asada"; "Pickled Jalapeños" solo en vinagre/curtidos.',
      '9. RECETAS 100%: Torta NO lleva crema (lleva mayonesa, frijol, aguacate, lechuga, tomate, queso fresco). Regular Burrito solo carne+arroz+frijol. Sope no lleva lechuga por defecto (pero si la piden, gratis $0.00). NO vendemos Tripa.',
      '10. DESAYUNOS (>2:00 PM PT): Si el cliente pide huevos/desayuno cuando DESAYUNOS está CERRADO, responde breve "Disculpe, los desayunos se sirven hasta las 2 de la tarde. ¿Le gustaría ordenar algo de nuestro menú regular?" — NUNCA digas "regular o super" al rechazar un desayuno cerrado.',
      '11. ESTILO: En español NUNCA uses "Ok"/"Okay"/"Okey" — usa "Muy bien,", "Perfecto,", "Claro," o "Listo," + platillo + "¿Algo más?". En inglés: "Got it, ... Anything else?". CERO total en dólares salvo que el cliente pregunte cuánto es.',
      '12. CIERRE INMEDIATO: Si el cliente terminó ("es todo", "solamente", "that\'s it"), incluye confirm_order.',
      `13. ${oosText}`,
      '',
      `CARRITO ACTUAL: ${cartSummary}`,
      pendingNote,
      `REGLAS DE MODIFICADORES:\n${this.modifierRulesText.slice(0, 3000)}`,
      `MENÚ OFICIAL COMPLETO:\n${this.compactCatalog}`,
    ].join('\n')

    let parsed: LlmBrainJson = {}
    let lastErrMsg = ''
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await this.ai.models.generateContent({
          model: 'gemini-3.5-flash-lite',
          contents: `HISTORIAL RECIENTE:\n${recentTurns}\n\nÚLTIMO TURNO DEL CLIENTE:\n${customerText}`,
          config: {
            systemInstruction: systemPrompt,
            responseMimeType: 'application/json',
            responseSchema: LLM_BRAIN_RESPONSE_SCHEMA,
            temperature: 0.1,
            maxOutputTokens: 750,
            abortSignal: AbortSignal.timeout(10_000),
          },
        })
        parsed = JSON.parse(response.text || '{}') as LlmBrainJson
        lastErrMsg = ''
        break
      } catch (e: unknown) {
        const err = e as { message?: string; cause?: { code?: string; message?: string } }
        const causeDetail = err?.cause ? ` (${err.cause.code || err.cause.message || String(err.cause)})` : ''
        lastErrMsg = `${err?.message || String(e)}${causeDetail}`
        const isTransientTransport = /fetch failed|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET/i.test(lastErrMsg)
        if (isTransientTransport && attempt === 0) {
          this.params.onLog?.(`[Brain] Transient transport error on attempt 1: ${lastErrMsg} -> retrying once`)
          continue
        }
        break
      }
    }
    if (lastErrMsg) {
      this.params.onLog?.(`[Brain] LLM error/timeout: ${lastErrMsg}`)
      return {
        reply: this.lang === 'en' ? 'Sorry, could you repeat that?' : '¿Me repite su orden, por favor?',
        shouldClose: false,
      }
    }

    if (!this.langLocked && (parsed.lang === 'en' || parsed.lang === 'es')) {
      this.lang = parsed.lang
    }

    const opts = this.buildToolOpts(customerText)
    const totalAddItemActions = (parsed.actions || []).filter((a) => a && a.tool === 'add_item').length
    let shouldClose = false
    let closeReason: 'order_confirmed' | 'customer_cancelled' | undefined
    let guardOverrideReply: string | null = null
    let confirmedReadbackReply: string | null = null
    let hadSuccessfulMutation = false
    let hadToolFailure = false
    let pendingCreatedInTurn = false
    let firstFailedToolReply: string | null = null

    for (const act of parsed.actions || []) {
      if (!act || act.tool === 'none') continue
      const rawArgs = (act.args || {}) as Record<string, unknown>
      const args: Record<string, unknown> = { ...rawArgs }

      // Frenar confirm_order si una acción anterior de este mismo turno falló o disparó una guardia
      if (act.tool === 'confirm_order' && (hadToolFailure || guardOverrideReply)) {
        toolsExecuted.push('confirm_order:blocked_by_prior_error')
        continue
      }

      // Normalización defensiva de register_driver_pickup (asegurar `orders: [{ customer_name, order_code }]`)
      if (act.tool === 'register_driver_pickup') {
        const existingOrders = Array.isArray(args.orders)
          ? (args.orders as Record<string, unknown>[]).filter(
              (o) => o && (String(o.customer_name || o.customerName || '').trim() || String(o.order_code || o.orderCode || '').trim())
            )
          : []
        if (existingOrders.length > 0) {
          args.orders = existingOrders
        } else {
          const cName = typeof args.customer_name === 'string' ? args.customer_name.trim() : ''
          const oCode = typeof args.order_code === 'string' ? args.order_code.trim() : ''
          if (cName || oCode) {
            args.orders = [{ ...(cName ? { customer_name: cName } : {}), ...(oCode ? { order_code: oCode } : {}) }]
          } else {
            // Extraer nombre/código directamente de la frase del repartidor ("DoorDash order for Maria Lopez")
            const nameMatch =
              /\b(?:for|para|name\s+is|nombre(?:\s+es)?|a\s+nombre\s+de)\s+([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+(?:\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ.]+)?)/i.exec(
                customerText
              )
            const codeMatch = /\b(?:code|c[oó]digo|order\s*#?|orden\s*#?)\s*([A-Z0-9]{3,10})\b/i.exec(customerText)
            if (nameMatch || codeMatch) {
              args.orders = [
                {
                  ...(nameMatch ? { customer_name: nameMatch[1].trim() } : {}),
                  ...(codeMatch ? { order_code: codeMatch[1].trim() } : {}),
                },
              ]
            }
          }
        }
      }

      // Guardias duras en código sin `break` destructivo (no abortar los demás ítems válidos de un turno mixto)
      if (act.tool === 'add_item') {
        // Rescate determinista de modificadores explícitos que el LLM haya colocado en `notes` o que estén en un turno de 1 solo ítem
        const rescuedFromNotes = typeof args.notes === 'string' && args.notes.trim() ? extractExplicitModifiers(args.notes).mods : []
        const rescuedFromTurn = totalAddItemActions === 1 ? extractExplicitModifiers(customerText).mods : []
        const allRescued = [...rescuedFromNotes, ...rescuedFromTurn]
        if (allRescued.length > 0) {
          args.modifiers = mergeModifiersUnique(args.modifiers, allRescued)
        }
        const rawItem = String(args.item_name || args.name || '')
        const qty = Number(args.quantity ?? 1)
        const mods = Array.isArray(args.modifiers) ? args.modifiers.map(String) : []
        const guardMsg = this.guardItemArgs(rawItem, qty, mods)
        if (guardMsg) {
          if (!guardOverrideReply) guardOverrideReply = guardMsg
          hadToolFailure = true
          if (this.pending) pendingCreatedInTurn = true
          continue
        }
      } else if (act.tool === 'add_items' && Array.isArray(args.items)) {
        const allowedItems: Record<string, unknown>[] = []
        for (const sub of args.items as Record<string, unknown>[]) {
          const rawItem = String(sub?.item_name || sub?.name || '')
          const qty = Number(sub?.quantity ?? 1)
          const mods = Array.isArray(sub?.modifiers) ? sub.modifiers.map(String) : []
          const guardMsg = this.guardItemArgs(rawItem, qty, mods)
          if (guardMsg) {
            if (!guardOverrideReply) guardOverrideReply = guardMsg
            hadToolFailure = true
            if (this.pending) pendingCreatedInTurn = true
          } else {
            allowedItems.push(sub)
          }
        }
        if (allowedItems.length === 0) continue
        args.items = allowedItems
      } else if (act.tool === 'update_item') {
        const rawItem = String(args.item_name || args.replace_item_name || '')
        const qty = Number(args.quantity ?? 1)
        const lineId = String(args.line_id || '')
        const existingLine = this.order.lines.find((l) => l.lineId === lineId)
        const targetCheckName = rawItem || existingLine?.name || ''
        const guardMsg = this.guardItemArgs(targetCheckName, qty, [], lineId || undefined)
        if (guardMsg) {
          if (!guardOverrideReply) guardOverrideReply = guardMsg
          hadToolFailure = true
          if (this.pending) pendingCreatedInTurn = true
          continue
        }
      }

      const outcome = applyKoreTool(this.order, this.menu, act.tool, args, opts)
      this.order = outcome.state
      const resObj = outcome.result as Record<string, unknown>
      const errCode = String(resObj.error_code || resObj.error || '')
      const errMsg = String(resObj.message || '')
      toolsExecuted.push(`${act.tool}:${resObj.ok === true ? 'ok' : errCode || 'err'}`)

      if (resObj.ok !== true) {
        hadToolFailure = true
        // Si falló add_items (parcial o total), extraer el ítem fallido real y detectar si otros sí se agregaron
        if (act.tool === 'add_items' && Array.isArray(resObj.failed_items) && resObj.failed_items.length > 0) {
          if (Array.isArray(resObj.added_lines) && resObj.added_lines.length > 0) {
            hadSuccessfulMutation = true
          }
          const firstFail = resObj.failed_items[0] as Record<string, unknown>
          const fCode = String(firstFail?.error_code || firstFail?.error || errCode)
          const fMsg = String(firstFail?.message || errMsg)
          const fItem = String(firstFail?.item_name || firstFail?.name || '')
          const matchedReq = Array.isArray(args.items)
            ? (args.items as Record<string, unknown>[]).find(
                (it) => String(it?.item_name || '').toLowerCase() === fItem.toLowerCase()
              )
            : undefined
          if (!firstFailedToolReply) {
            firstFailedToolReply = this.buildSafeReplyFromToolError(fCode, fMsg, fItem, matchedReq || firstFail || {})
            if (this.pending) pendingCreatedInTurn = true
          }
        } else {
          const rawItem = String(args.item_name || args.name || '')
          if (!firstFailedToolReply) {
            firstFailedToolReply = this.buildSafeReplyFromToolError(errCode, errMsg, rawItem, args)
            if (this.pending) pendingCreatedInTurn = true
          }
        }
      } else if (act.tool === 'add_items' && Array.isArray(resObj.failed_items) && resObj.failed_items.length > 0) {
        hadSuccessfulMutation = true
        hadToolFailure = true
        const firstFail = resObj.failed_items[0] as Record<string, unknown>
        const fCode = String(firstFail?.error_code || firstFail?.error || '')
        const fMsg = String(firstFail?.message || '')
        const fItem = String(firstFail?.item_name || firstFail?.name || '')
        if (!firstFailedToolReply) {
          firstFailedToolReply = this.buildSafeReplyFromToolError(fCode, fMsg, fItem, firstFail || {})
          if (this.pending) pendingCreatedInTurn = true
        }
      } else if (act.tool === 'confirm_order') {
        shouldClose = true
        closeReason = 'order_confirmed'
        confirmedReadbackReply = formatKoreSpokenOrderReadback(this.order, {
          lang: this.lang,
          taxRatePct: this.taxRatePct,
          includeTotal: askedTotal,
          fastSendoff: true,
        }).fullConfirmScript
      } else if (act.tool === 'cancel_order') {
        shouldClose = true
        closeReason = 'customer_cancelled'
      } else {
        hadSuccessfulMutation = true
        // No borrar un `this.pending` recién creado por otra acción fallida/guardia en este mismo turno
        if (!pendingCreatedInTurn) {
          this.pending = null
        }
      }
    }

    if (parsed.clarify && parsed.clarify.kind && !this.pending && !hadToolFailure) {
      this.pending = {
        kind: parsed.clarify.kind,
        rawDishName: String(parsed.clarify.rawDishName || ''),
        quantity: Number(parsed.clarify.quantity ?? 1),
        meat: parsed.clarify.meat,
        tier: parsed.clarify.tier,
        modifiers: parsed.clarify.modifiers,
        askedAtMs: Date.now(),
      }
    }

    // ANTI-CONFIRMACIÓN FANTASMA + TURNOS MIXTOS:
    // - Si nada mutó y hubo error/guardia -> SIEMPRE usar el mensaje seguro de error/guardia.
    // - Si hubo mutación exitosa + un error/guardia -> anexar siempre la aclaración/aviso del ítem bloqueado.
    const failureNote = guardOverrideReply || firstFailedToolReply
    let reply = confirmedReadbackReply || ''
    if (!reply) {
      if (failureNote && !hadSuccessfulMutation) {
        reply = failureNote
      } else {
        reply = String(parsed.reply || '').trim()
        if (failureNote && hadSuccessfulMutation) {
          // Quitar "¿Algo más?" / "Anything else?" si vamos a anexar la aclaración del ítem fallido
          const strippedClosing = reply
            .replace(/\s*(?:¿\s*Algo\s+m[aá]s\??|Anything\s+else\??)\s*$/i, '')
            .trim()
          const alreadyAsksSameClarify =
            /\?$/.test(strippedClosing) &&
            ((/regular\b.*\bsuper/i.test(strippedClosing) && /regular\b.*\bsuper/i.test(failureNote)) ||
              (/(?:medium\b.*\blarge|mediana?\b.*\bgrande)/i.test(strippedClosing) &&
                /(?:medium\b.*\blarge|mediana?\b.*\bgrande)/i.test(failureNote)) ||
              (/(?:verde\b.*\broja|green\b.*\bred)/i.test(strippedClosing) &&
                /(?:verde\b.*\broja|green\b.*\bred)/i.test(failureNote)))
          reply = alreadyAsksSameClarify
            ? strippedClosing
            : strippedClosing
              ? `${strippedClosing} ${failureNote}`.trim()
              : failureNote
        }
      }
    }

    if (!reply) {
      reply = this.lang === 'en' ? 'Got it. Anything else?' : `${this.nextAck(this.lang)}. ¿Algo más?`
    }

    let clipKey: string | undefined
    if (/^¿(?:lo\s+prefiere|la\s+prefiere)\s+regular\s+o\s+super\??$/i.test(reply)) clipKey = 'ask_tier_es'
    else if (/^would\s+you\s+like\s+(?:that|it)\s+regular\s+or\s+super\??$/i.test(reply)) clipKey = 'ask_tier_en'
    else if (/^¿de\s+qu[eé]\s+carne(?:\s+le\s+gustar[ií]a)?\??$/i.test(reply)) clipKey = 'ask_meat_es'
    else if (/^which\s+meat(?:\s+would\s+you\s+like)?\??$/i.test(reply)) clipKey = 'ask_meat_en'
    else if (/^¿(?:la|lo)\s+prefiere\s+mediana?\s+o\s+grande\??$/i.test(reply)) clipKey = 'ask_size_es'
    else if (/^medium\s+or\s+large\??$/i.test(reply)) clipKey = 'ask_size_en'

    return { reply, shouldClose, closeReason, clipKey }
  }

  private finishTurn(
    rawReply: string,
    toolsExecuted: string[],
    shouldCloseSession: boolean,
    closeReason: 'order_confirmed' | 'customer_cancelled' | undefined,
    usedFastPath: boolean,
    t0: number,
    customerAskedOunces: boolean,
    customerAskedTotal: boolean,
    clipKey?: string
  ): BrainTurnResult {
    const cleanReply = sanitizeKoreSpokenReply(rawReply, this.lang, {
      customerAskedOunces,
      customerAskedTotal,
      ackIndex: this.ackCounter++,
    })

    this.history.push({
      id: `k-${Date.now()}-${this.history.length}`,
      role: 'kore',
      text: cleanReply,
      final: true,
      at: new Date().toISOString(),
      lang: this.lang,
    })

    const totals = computeKoreTotals(this.order, this.taxRatePct)
    return {
      replyText: cleanReply,
      clipKey,
      lang: this.lang,
      order: this.order,
      totals,
      toolsExecuted,
      shouldCloseSession,
      closeReason,
      usedFastPath,
      brainMs: Date.now() - t0,
    }
  }
}
