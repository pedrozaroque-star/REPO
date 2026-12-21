/**
 * @module services/kore-native/engine/order-brain
 * @description Cerebro determinista blindado v1.1 de órdenes Drive-Thru para `TEG-KoreNative`.
 *   Combina **Fast-Path Determinista (`0–2 ms`)** con **LLM estructurado (`gemini-3.5-flash-lite` + `responseSchema`
 *   + `AbortSignal.timeout(12s)`)** ejecutando exclusivamente las herramientas reales de `lib/drive-thru-kore-order.ts`.
 *
 * @businessRules
 * - Cierre inmediato en `"Es todo"` / `"Sería todo"` / `"Solamente"` / `"That's it"` / `"That's all"` -> ventanilla.
 * - Cero confirmaciones fantasma: lee `outcome.result.error_code` real de `applyKoreTool` y bloquea cualquier
 *   confirmación oral falsa cuando un ítem fue rechazado (ej. `Taco Plate` sin 3 carnes, `breakfast_closed`, `tier`).
 * - Guardias `>= 15` y `86'd` aplicadas en `add_item`, `add_items` y `update_item`.
 * - `CANCEL_PHRASE_RE` anclado solo a cancelación total de la orden (jamás borra la orden por `"Never mind the horchata"`).
 * - `pending` con TTL `90 s`, manejo de negaciones (`"No super, regular"`) y delegación al LLM si trae ítems adicionales.
 * - `86'd` con sinónimos bilingües (`pollo`<->`chicken`, `asada`<->`steak/beef`) y exclusión de `"cebolla asada"`.
 * - Guardia fonética `Sopes` vs `sobres` respeta pedidos reales de salsa con color (`salsa verde`/`salsa roja`).
 * - `sanitizeKoreSpokenReply` preserva cláusulas tras comas, limpia `"16 oz."` sin puntos huérfanos y traduce `pesos` según idioma.
 * - Nomenclatura cliente oficial de sucursales LA (`Los Ángeles (Central y Washington)` vía `lib/customer-store-names.ts`).
 *
 * @dataFlow
 * - `KoreNativeTranscriber` -> `KoreOrderBrain.processCustomerTurn()` -> `applyKoreTool` -> `BrainTurnResult`.
 */

import { GoogleGenAI, Type } from '@google/genai'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import {
  applyKoreTool,
  computeKoreTotals,
  createKoreOrderState,
  customerAskedOrderTotal,
  detectKoreSpokenLanguage,
  formatKoreSpokenOrderReadback,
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

/** Anclado estrictamente a cancelación TOTAL de la orden (jamás dispara en "Never mind the horchata, give me jamaica"). */
const CANCEL_WHOLE_ORDER_RE =
  /^(?:(?:no|ah|eh|disculpa|disculpe|sorry|actually|sabes\s+qu[eé]|you\s+know\s+what)\s*,?\s*)*(?:cancela(?:r|me)?\s+(?:toda\s+)?(?:la|mi)\s+orden|cancel\s+(?:the\s+|my\s+)?(?:whole\s+|entire\s+)?order|ya\s+no\s+quiero\s+nada|olv[ií]dalo\s+todo|never\s*mind(?:\s+(?:the\s+order|all\s+of\s+it|everything))?)(?:\s*,?\s*(?:gracias|thanks|por\s+favor|please))*[.!?]*$/i

/** Solo dispara si piden "sobres de salsa/ensalada/asada" SIN especificar color de salsa (verde/roja/picante). */
const SOPES_MISHEAR_RE =
  /\b(un|una|uno|dos|tres|cuatro|cinco|seis|\d+)\s+sobres?\s+de\s+(?:salsa|ensalada|asada)\b/i
const EXPLICIT_SALSA_COLOR_RE = /\b(?:verde|roja|green|red|picante|hot|mild|habanero)\b/i

const HIGH_QTY_DISH_RE = /\b(burrito|torta|quesadilla|mulita|sope|plato|nachos)\b/i

/** Detecta si un turno que aclara un ítem pendiente también agrega otro producto (debe pasar al LLM completo). */
const EXTRA_ITEM_IN_REPLY_RE =
  /\b(?:taco|tacos|burrito|burritos|quesadilla|mulita|sope|sopes|torta|tortas|nacho|nachos|plato|horchata|jamaica|tamarindo|pi[ñn]a|pina|coca|coke|sprite|fanta|lemonade|iced\s+tea|agua|soda|champurrado|caf[eé]|cafe|flan|cheesecake|frijol|arroz|chips|guacamole)\b/i

const PENDING_TTL_MS = 90_000

const SPANISH_ACKS = ['Muy bien', 'Perfecto', 'Claro', 'Listo'] as const
const ENGLISH_ACKS = ['Got it', 'Okay', 'Sounds good'] as const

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
}

/** Sinónimos bilingües por clave canónica de producto/proteína para `86'd` sin falsos positivos ni omisiones. */
const OOS_SYNONYMS: Record<string, readonly string[]> = {
  asada: ['asada', 'carne asada', 'steak', 'beef'],
  pollo: ['pollo', 'chicken'],
  pastor: ['pastor', 'al pastor', 'adobada'],
  carnitas: ['carnitas', 'pork'],
  cabeza: ['cabeza', 'beef head'],
  lengua: ['lengua', 'tongue'],
  buche: ['buche'],
  chorizo: ['chorizo', 'sausage'],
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
 * - Si el cliente NO pidió total, elimina únicamente la cláusula de total (preservando todo lo que sigue tras coma).
 */
export function sanitizeKoreSpokenReply(
  rawText: string,
  lang: KoreLang,
  opts: { customerAskedOunces?: boolean; customerAskedTotal?: boolean; ackIndex?: number } = {}
): string {
  let text = String(rawText || '').trim()
  if (!text) return ''

  text = text.replace(/Tacos\s+El\s+Gavil[aá]n/gi, 'Tacos Gavilan')
  text = sanitizeCustomerStoreReferencesInText(text, lang)
  text = text.replace(/\bpapelitos?\b/gi, lang === 'en' ? 'lettuce' : 'lechuga')
  text = text.replace(/\bautoservicio\b/gi, 'Drive-Thru')
  text = text.replace(/\bpesos\b/gi, lang === 'en' ? 'dollars' : 'dólares')

  // Eliminar onzas en bebidas sin dejar puntos huérfanos ("Un café de 16 oz. y una horchata 32 oz." -> "Un café y una horchata.")
  if (!opts.customerAskedOunces) {
    // 1) Cuando "oz." va seguido de texto en la misma oración (espacio + palabra), quitar también el punto de abreviatura
    text = text
      .replace(/\s+de\s+(?:16|20|22|32)\s*(?:oz\.?|onzas?)(?=\s+[a-záéíóúñA-Z])/gi, '')
      .replace(/\s+(?:16|20|22|32)\s*(?:oz\.?|onzas?)(?=\s+[a-záéíóúñA-Z])/gi, '')
      // 2) Al final de cláusula/oración: quitar "de 16 oz" / "32 oz" conservando un solo punto final si había punto
      .replace(/\s+de\s+(?:16|20|22|32)\s*(?:oz|onzas?)\b/gi, '')
      .replace(/\s*\((?:16|20|22|32)\s*(?:oz\.?|onzas?)\)/gi, '')
      .replace(/\s*(?:16|20|22|32)\s*(?:oz|onzas?)\b/gi, '')
  }

  // En español, prohibido decir Ok/Okay/Okey/Oc al inicio de frase
  if (lang === 'es') {
    const ack = SPANISH_ACKS[(opts.ackIndex ?? 0) % SPANISH_ACKS.length]
    text = text.replace(/^\s*(?:ok|okay|okey|oc)[,!.\s]+/i, `${ack}, `)
  }

  // Si el cliente NO preguntó el total, remover SOLO la cláusula del total (detenerse en coma, punto final no decimal o !/?)
  if (!opts.customerAskedTotal) {
    text = text
      .replace(
        /(?:(?:Su|El)\s+)?total(?:\s+estimado)?(?:\s+con\s+impuesto)?\s+es\s+de\s+(?:\$?\d+(?:,\d{3})*(?:\.\d{1,2})?|\d+\s+d[oó]lares(?:\s+con\s+\d+\s+centavos)?|[^,.;!?]+)\s*(?:[,;]\s*|\.(?!\d)\s*|[!?]\s*|$)/gi,
        ''
      )
      .replace(
        /(?:(?:Your|The)\s+)?(?:estimated\s+)?total(?:\s+with\s+tax)?\s+is\s+(?:\$?\d+(?:,\d{3})*(?:\.\d{1,2})?|[^,.;!?]+)\s*(?:[,;]\s*|\.(?!\d)\s*|[!?]\s*|$)/gi,
        ''
      )
      .trim()

    // Capitalizar la primera letra si quedó minúscula tras quitar la cláusula inicial ("please pull forward!" -> "Please pull forward!")
    if (text.length > 0) {
      text = text[0].toUpperCase() + text.slice(1)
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
              customer_name: { type: Type.STRING },
              order_code: { type: Type.STRING },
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
      onLog?: (msg: string) => void
    }
  ) {
    this.ai = new GoogleGenAI({
      apiKey: params.geminiApiKey,
      httpOptions: { apiVersion: 'v1beta' },
    })
    this.supabase = createClient(params.supabaseUrl, params.supabaseServiceKey, {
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
    const customerDisplayEn = formatCustomerStoreName(
      { id: this.params.storeId, name: this.store?.name },
      'en'
    )
    this.compactCatalog = buildCompactMenuCatalog(customerDisplayEn, this.menu)
    this.modifierRulesText = buildKoreModifierRulesText(this.menu)
    await this.refreshOutOfStock(true)
    this.params.onLog?.(
      `[Brain] Loaded store='${this.store?.name ?? this.params.storeId}' (${customerDisplayEn}) menuItems=${this.menu.length} tax=${this.taxRatePct}% oos=${this.outOfStock.length}`
    )
  }

  public async refreshOutOfStock(force = false): Promise<void> {
    const now = Date.now()
    if (!force && now - this.lastOutOfStockLoadMs < 60_000) return
    this.lastOutOfStockLoadMs = now
    const businessDate = getPacificBusinessDate()
    const { data, error } = await this.supabase
      .from('dt_kore_out_of_stock')
      .select('item_key, label_es, label_en')
      .eq('store_id', this.params.storeId)
      .eq('business_date', businessDate)
      .limit(50)
    if (!error && Array.isArray(data)) {
      this.outOfStock = data.map((r) => ({
        itemKey: String(r.item_key || ''),
        labelEs: String(r.label_es || ''),
        labelEn: String(r.label_en || r.label_es || ''),
      }))
    }
  }

  public resetForNewCar(): void {
    this.order = createKoreOrderState()
    this.lang = 'es'
    this.langLocked = false
    this.pending = null
    this.history = []
    this.ackCounter = 0
  }

  private nextAck(lang: KoreLang): string {
    const idx = this.ackCounter++
    return lang === 'en' ? ENGLISH_ACKS[idx % ENGLISH_ACKS.length] : SPANISH_ACKS[idx % SPANISH_ACKS.length]
  }

  private buildToolOpts(latestCustomerText: string): KoreToolOptions {
    const customerTurns = this.history.filter((h) => h.role === 'customer').map((h) => h.text)
    if (latestCustomerText && customerTurns[customerTurns.length - 1] !== latestCustomerText) {
      customerTurns.push(latestCustomerText)
    }
    return {
      lang: this.lang,
      customerLangLocked: this.langLocked,
      taxRatePct: this.taxRatePct,
      acceptsEbt: this.store?.acceptsEbt,
      sessionCustomerTurns: customerTurns,
      customerAskedTotal: customerAskedOrderTotal(latestCustomerText),
    }
  }

  /**
   * Comprueba si el texto solicita un producto/carne agotado hoy (`86'd`), evitando falsos positivos
   * por modificadores (`"cebolla asada"` != carne asada) y reconociendo sinónimos bilingües (`chicken` <-> `pollo`).
   */
  public checkOutOfStockViolation(text: string): OutOfStockItem | null {
    if (this.outOfStock.length === 0) return null
    // Neutralizar condimentos que contienen la palabra "asada/asado" pero NO son carne asada
    const cleaned = normalizeKoreText(text)
      .replace(/\bcebollas?\s+asadas?\b/g, ' ')
      .replace(/\bcebollitas?\s+asadas?\b/g, ' ')
      .replace(/\bchiles?\s+asados?\b/g, ' ')
      .replace(/\bjalapenos?\s+asados?\b/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()

    if (!cleaned) return null

    const matchesWord = (haystack: string, needle: string): boolean => {
      const n = normalizeKoreText(needle).trim()
      if (!n) return false
      const escaped = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return new RegExp(`(?:^|\\s)${escaped}(?=\\s|$)`).test(haystack)
    }

    for (const oos of this.outOfStock) {
      const keyNorm = normalizeKoreText(oos.itemKey)
      const candidates = new Set<string>()
      if (keyNorm) candidates.add(keyNorm)
      if (oos.labelEs) candidates.add(normalizeKoreText(oos.labelEs))
      if (oos.labelEn) {
        // Separar etiquetas tipo "Chicken (Pollo)" en sus partes individuales
        for (const part of oos.labelEn.split(/[()/,-]+/)) {
          const p = normalizeKoreText(part).trim()
          if (p.length >= 3) candidates.add(p)
        }
      }
      const syns = OOS_SYNONYMS[keyNorm]
      if (syns) {
        for (const s of syns) candidates.add(s)
      }
      for (const cand of candidates) {
        if (matchesWord(cleaned, cand)) {
          return oos
        }
      }
    }
    return null
  }

  public async processCustomerTurn(rawText: string, asrLangHint?: KoreLang | null): Promise<BrainTurnResult> {
    const t0 = Date.now()
    await this.refreshOutOfStock(false)

    // Expirar aclaración pendiente antigua (>90s)
    if (this.pending && Date.now() - this.pending.askedAtMs > PENDING_TTL_MS) {
      this.pending = null
    }

    const customerText = String(rawText || '').trim()
    const customerAskedOunces = /\b(?:oz|onzas?|ounces?|cu[aá]ntas\s+onzas|how\s+many\s+ounces)\b/i.test(customerText)
    const askedTotal = customerAskedOrderTotal(customerText)

    const fallbackLang: KoreLang = this.langLocked ? this.lang : asrLangHint ?? this.lang
    const detected = detectKoreSpokenLanguage(customerText, fallbackLang)
    this.lang = detected
    this.langLocked = true

    this.history.push({
      id: `c-${Date.now()}-${this.history.length}`,
      role: 'customer',
      text: customerText,
      final: true,
      at: new Date().toISOString(),
      lang: this.lang,
    })

    const toolsExecuted: string[] = []
    const norm = normalizeKoreText(customerText)

    // ─── FAST-PATH #0: Cancelación TOTAL explícita (anclada — nunca dispara en "Never mind the horchata") ───
    if (CANCEL_WHOLE_ORDER_RE.test(customerText)) {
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
      const reply =
        this.lang === 'en'
          ? 'Thank you! Please pull forward to the window.'
          : '¡Muchas gracias! Pase a la ventanilla por favor.'
      return this.finishTurn(reply, toolsExecuted, true, 'order_confirmed', true, t0, customerAskedOunces, askedTotal)
    }

    // ─── FAST-PATH #2: Guardia fonética HME "sobres de salsa/ensalada" (SOLO si NO dijo color verde/roja) ───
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

    // ─── FAST-PATH #3: Resolver aclaración pendiente en 0 ms (solo si NO trae otros ítems nuevos en la misma frase) ───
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
    if (DONE_PHRASE_RE.test(customerText) && this.order.lines.length > 0 && !this.pending) {
      const opts = this.buildToolOpts(customerText)
      const conf = applyKoreTool(this.order, this.menu, 'confirm_order', {}, opts)
      this.order = conf.state
      toolsExecuted.push('confirm_order')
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

    // ─── FAST-PATH #5: Bloqueo inmediato de productos/carnes agotados (86'd) sin falsos positivos ───
    const oosHit = this.checkOutOfStockViolation(customerText)
    if (oosHit) {
      const itemLabel = this.lang === 'en' ? oosHit.labelEn : oosHit.labelEs
      const reply =
        this.lang === 'en'
          ? `I'm so sorry, we are currently out of ${itemLabel} today. Would you like a different option instead?`
          : `Disculpe, por el momento se nos agotó ${itemLabel}. ¿Le gustaría cambiarlo por otra opción?`
      return this.finishTurn(reply, toolsExecuted, false, undefined, true, t0, customerAskedOunces, askedTotal)
    }

    // ─── CEREBRO LLM ESTRUCTURADO RÁPIDO (gemini-3.5-flash-lite + responseSchema + timeout 12s) ───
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

    // Si el cliente además de aclarar está agregando otro platillo/bebida en la misma frase ("No super, regular, y dame una horchata grande"),
    // delegar al LLM para procesar AMBOS (resolución + nuevo ítem) sin perder nada!
    if (EXTRA_ITEM_IN_REPLY_RE.test(customerText)) {
      return null
    }

    // A) Confirmación de Sopes ("Sí" / "Sí, por favor")
    if (p.kind === 'sopes_confirm') {
      if (/^(?:si|yes|yeah|yep|correcto|aja|exacto|claro)\b/i.test(norm)) {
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

    // B) Regular vs Super — respetando negaciones ("No super, regular") + sinónimos ("grande"/"large" = Super, "chica"/"small" = Regular)
    if (p.kind === 'tier') {
      const negatedSuper = /\b(?:no|not|sin|ni)\s+(?:super|supreme|supremo|suprema|grande|large)\b/i.test(norm)
      const negatedRegular = /\b(?:no|not|sin|ni)\s+(?:regular|normal|sencill[ao]|chico|chica|small)\b/i.test(norm)
      const cleanedNegs = norm
        .replace(/\b(?:no|not|sin|ni)\s+(?:super|supreme|supremo|suprema|grande|large|regular|normal|sencill[ao]|chico|chica|small)\b/gi, ' ')
        .trim()

      const hasPositiveSuper = !negatedSuper && /\b(?:super|supreme|supremo|suprema|grande|large)\b/i.test(cleanedNegs)
      const hasPositiveRegular = !negatedRegular && /\b(?:regular|normal|sencill[ao]|chico|chica|pequen[ao]|small)\b/i.test(cleanedNegs)

      // Solo resolver en fast-path si hay elección inequívoca (exactamente uno positivo)
      if (hasPositiveSuper !== hasPositiveRegular) {
        const chosenTier: 'super' | 'regular' = hasPositiveSuper ? 'super' : 'regular'
        const targetName =
          chosenTier === 'super'
            ? p.rawDishName.replace(/^(?:super\s+)?/i, 'Super ')
            : p.rawDishName.replace(/^super\s+/i, '')
        const out = applyKoreTool(
          this.order,
          this.menu,
          'add_item',
          {
            item_name: targetName,
            quantity: p.quantity,
            modifiers: p.modifiers || [],
            notes: p.notes || '',
          },
          this.buildToolOpts(`${p.rawDishName} ${chosenTier}`)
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

    // C) Confirmación de cantidad alta (>=15)
    if (p.kind === 'high_qty') {
      const numMatch = /\b(\d+|uno|una|dos|tres|cuatro|cinco|seis|one|two|three|four|five|six)\b/i.exec(norm)
      if (numMatch) {
        const rawN = numMatch[1].toLowerCase()
        const confirmedQty = NUMBER_WORD_MAP[rawN] ?? Number.parseInt(rawN, 10)
        if (confirmedQty > 0 && confirmedQty <= 200) {
          this.pending = null
          const out = applyKoreTool(
            this.order,
            this.menu,
            'add_item',
            { item_name: p.rawDishName, quantity: confirmedQty, modifiers: p.modifiers || [] },
            this.buildToolOpts(`${confirmedQty} ${p.rawDishName}`)
          )
          if (out.result.ok) {
            this.order = out.state
            toolsExecuted.push(`add_item(${confirmedQty}x ${p.rawDishName})`)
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
      }
      return null
    }

    return null
  }

  private guardItemArgs(rawItem: string, qty: number, modifiers: string[]): string | null {
    if (qty >= 15 && HIGH_QTY_DISH_RE.test(rawItem)) {
      this.pending = {
        kind: 'high_qty',
        rawDishName: rawItem,
        quantity: qty,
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

  private buildSafeReplyFromToolError(errCode: string, errMessage: string, rawItem: string, args: Record<string, unknown>): string {
    const lowMsg = `${errCode} ${errMessage}`.toLowerCase()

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

    if (lowMsg.includes('breakfast_closed')) {
      return this.lang === 'en'
        ? 'Sorry, breakfast is served until 2:00 PM. Would you like something from our regular menu instead?'
        : 'Disculpe, los desayunos se sirven hasta las 2 de la tarde. ¿Le gustaría ordenar algo de nuestro menú regular?'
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

    if (lowMsg.includes('salsa')) {
      return this.lang === 'en' ? 'Would you like green or red salsa?' : '¿Con salsa verde o salsa roja?'
    }

    // Fallback seguro: jamás confirmar un ítem que fue rechazado por el motor de órdenes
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
      ? `ACLARACIÓN PENDIENTE QUE EL CLIENTE PUEDE ESTAR RESPONDIENDO AHORA: ${JSON.stringify(this.pending)} — si el cliente responde a esto Y ADEMÁS pide otro producto (ej. "No super, regular, y una horchata grande"), incluye AMBOS en actions[] (add_item para el pendiente resuelto + add_item para el nuevo producto)!`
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
      `HORA ACTUAL EN CALIFORNIA: ${ptClock.localTimeLabel}. DESAYUNOS: ${ptClock.breakfastOpen ? 'DISPONIBLES (hasta las 2:00 PM PT)' : 'CERRADOS por hoy (solo hasta 2:00 PM PT; ofrece menú regular; Café/Champurrado todo el día)'}. ${ebtNote}`,
      'ESQUEMA DE ARGS OBLIGATORIO EN actions[]:',
      '- add_item: {"item_name": "SKU exacto del MENÚ OFICIAL", "quantity": number, "modifiers": string[], "notes": string}',
      '- add_items: {"items": [{"item_name": "...", "quantity": number, "modifiers": string[], "notes": string}]}',
      '- update_item: {"line_id": "L1", "quantity"?: number, "item_name"?: string, "add_modifiers"?: string[], "remove_modifiers"?: string[], "notes"?: string}',
      '- remove_item: {"line_id": "L1"}',
      '- register_driver_pickup: {"platform": "DoorDash|Uber Eats|Grubhub", "customer_name": string, "order_code"?: string}',
      '- confirm_order: {} (SOLO cuando el cliente diga que ya terminó; SIEMPRE incluye confirm_order al cerrar!)',
      '',
      'REGLAS ESTRICTAS:',
      '1. IDIOMA: Mirror exacto del cliente ("es" o "en"). Nombres mexicanos del menú ("mulita de chorizo", "tacos de lengua") en frase en inglés siguen siendo "en".',
      '2. PROHIBIDO INVENTAR CARNE: Si piden Taco/Burrito/Quesadilla/Mulita/Torta/Sope/Plato/Nachos/Taco Plate sin decir carne (salvo Torta Cubana, Quesadilla Queso, Burrito Rice/Beans), NO agregues — pregunta qué carne quieren y llena clarify.kind="meat". En Taco Plate pregunta de qué carne quieren los 3 tacos (y JAMÁS preguntes maíz o harina!).',
      '3. REGULAR vs SUPER: En Burrito, Quesadilla y Mulita sin especificar regular ni super/grande, NO agregues todavía — pregunta "¿Regular o Super?" y llena clarify.kind="tier". Si piden "pura carne" / "solo carne" / "meat only", usa "Meat Only Burrito <Carne>" o "Meat Only Super Burrito <Carne>".',
      '4. MODIFICACIONES/CORRECCIONES: Si dicen "Never mind the horchata, give me jamaica instead", usa remove_item + add_item (JAMÁS cancel_order!).',
      '5. CANTIDAD >= 15 en burrito/torta/quesadilla/mulita/sope: NO agregues sin confirmar primero (clarify.kind="high_qty").',
      '6. CAFÉ: Si piden café sin especificar, pregunta "¿Lo prefiere Regular o de la Olla, y cuántas cremas y sobres de azúcar va a querer?".',
      '7. BEBIDAS: Solo pregunta "Mediana o Grande" / "Medium or Large" — NUNCA menciones 16 oz, 22 oz o 32 oz.',
      '8. SALSA / CEBOLLA / CILANTRO: Ningún platillo los lleva adentro por defecto (van gratis aparte). Si piden "sobres de salsa verde/roja", agrégalos aparte ($0.00). Si piden salsa/cebolla/cilantro sin ubicación, pregunta "¿En su platillo o aparte?" (NUNCA digas "¿Adentro?" ni "puesto"). Chiles jalapeños simples = "Cebolla Asada"; "Pickled Jalapeños" solo en vinagre/curtidos.',
      '9. RECETAS 100%: Torta NO lleva crema (lleva mayonesa, frijol, aguacate, lechuga, tomate, queso fresco). Regular Burrito solo carne+arroz+frijol. Sope no lleva lechuga por defecto (pero si la piden, gratis $0.00). NO vendemos Tripa.',
      '10. ESTILO: En español NUNCA uses "Ok"/"Okay"/"Okey" — usa "Muy bien,", "Perfecto,", "Claro," o "Listo," + platillo + "¿Algo más?". En inglés: "Got it, ... Anything else?". CERO total en dólares salvo que el cliente pregunte cuánto es.',
      '11. CIERRE INMEDIATO: Si el cliente terminó ("es todo", "solamente", "that\'s it"), incluye confirm_order.',
      `12. ${oosText}`,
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

    if (parsed.lang === 'en' || parsed.lang === 'es') {
      this.lang = parsed.lang
    }

    const opts = this.buildToolOpts(customerText)
    let shouldClose = false
    let closeReason: 'order_confirmed' | 'customer_cancelled' | undefined
    let guardOverrideReply: string | null = null
    let confirmedReadbackReply: string | null = null
    let hadSuccessfulMutation = false
    let firstFailedToolReply: string | null = null

    for (const act of parsed.actions || []) {
      if (!act || act.tool === 'none') continue
      const args = (act.args || {}) as Record<string, unknown>

      // Guardias duras en código para add_item, add_items y update_item
      if (act.tool === 'add_item') {
        const rawItem = String(args.item_name || args.name || '')
        const qty = Number(args.quantity ?? 1)
        const mods = Array.isArray(args.modifiers) ? args.modifiers.map(String) : []
        const guardMsg = this.guardItemArgs(rawItem, qty, mods)
        if (guardMsg) {
          guardOverrideReply = guardMsg
          break
        }
      } else if (act.tool === 'add_items' && Array.isArray(args.items)) {
        let blocked = false
        for (const sub of args.items as Record<string, unknown>[]) {
          const rawItem = String(sub?.item_name || sub?.name || '')
          const qty = Number(sub?.quantity ?? 1)
          const mods = Array.isArray(sub?.modifiers) ? sub.modifiers.map(String) : []
          const guardMsg = this.guardItemArgs(rawItem, qty, mods)
          if (guardMsg) {
            guardOverrideReply = guardMsg
            blocked = true
            break
          }
        }
        if (blocked) break
      } else if (act.tool === 'update_item') {
        const rawItem = String(args.item_name || args.replace_item_name || '')
        const qty = Number(args.quantity ?? 1)
        const existingLine = this.order.lines.find((l) => l.lineId === String(args.line_id || ''))
        const targetCheckName = rawItem || existingLine?.name || ''
        const guardMsg = this.guardItemArgs(targetCheckName, qty, [])
        if (guardMsg) {
          guardOverrideReply = guardMsg
          break
        }
      }

      const outcome = applyKoreTool(this.order, this.menu, act.tool, args, opts)
      this.order = outcome.state
      const resObj = outcome.result as Record<string, unknown>
      const errCode = String(resObj.error_code || resObj.error || '')
      const errMsg = String(resObj.message || '')
      toolsExecuted.push(`${act.tool}:${resObj.ok === true ? 'ok' : errCode || 'err'}`)

      if (resObj.ok !== true) {
        const rawItem = String(args.item_name || args.name || '')
        if (!firstFailedToolReply) {
          firstFailedToolReply = this.buildSafeReplyFromToolError(errCode, errMsg, rawItem, args)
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
        this.pending = null
      }
    }

    if (parsed.clarify && parsed.clarify.kind && !this.pending) {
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

    // ANTI-CONFIRMACIÓN FANTASMA: si hubo error de herramienta y ninguna mutación exitosa, NUNCA usar parsed.reply si suena a confirmación!
    let reply = confirmedReadbackReply || guardOverrideReply || ''
    if (!reply) {
      if (firstFailedToolReply && !hadSuccessfulMutation) {
        reply = firstFailedToolReply
      } else {
        reply = String(parsed.reply || '').trim()
        if (firstFailedToolReply && hadSuccessfulMutation && !/\?/.test(reply)) {
          reply = `${reply} ${firstFailedToolReply}`.trim()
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
      ackIndex: this.ackCounter,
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
