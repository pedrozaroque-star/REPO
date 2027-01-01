/**
 * @module services/kore-native/engine/fast-paths
 * @description Fast-paths deterministas de `0 ms` (consulta de total/precio con impuesto, ítem simple,
 *   reafirmación anti-duplicado `#1165` con `stripSplitTag`, y ajuste de cantidad hacia abajo `#1180`).
 *
 * @businessRules
 * - `stripSplitTag` impide que `[Orden 1]` duplique `2 -> 4 tacos de lengua` (`#1165`).
 * - `hasExplicitNumInBare` impide bajar `3 -> 1` por decir `"tacos"` suelto (`#1180`).
 * - Todos los totales usan `applyTacoTuesday: true` y `now: ctx.getSessionNow()`.
 *
 * @dataFlow
 * - Invocado por `KoreOrderBrain` vía adaptador `FastPathsCtx`.
 *
 * @notes
 * - `v1.6.0`: strip Spanglish `puedo (agarrar|ordenar|llevar|tener|tomar|pedir)` (`#1160`), cero `[Orden N]` en `notes`, aislamiento por `activeSubOrder`, flag `autoDefaultRegular`.
 * - `v1.6.39` (2026-12-27): `P1-1` (`#580`) `trySwapRecentDishFamilyFastImpl` reemplaza en sitio (`0 ms`) el platillo recién agregado ante corrección escueta de familia (`"Pues... ¡Mulitas!"`, `"Mulitas"`, `"No, mulitas"`, `"Super mulitas"`, `"Quesadillas"`, `"Burritos"`, `"Tortas"`, `"Sopes"`) conservando cantidad, tier `Regular`/`Super`, carne y modificadores compatibles sin preguntar `"¿de qué carne?"`; `P1-1` (`#575`) limpia arranques `"we have / we'll take / may i have"` en `tryFastPathSingleItemImpl`.
 * - `v1.6.38` (2026-12-27): `P1-3` soporte `0 ms` para `"a second"` / `"una segunda"` / `"one more"` / `"uno más"` / `"another one"` (`#1388`);
 *   `P1-4` `"una quesadilla regular"` / `"a regular quesadilla"` sin carne -> `Quesadilla Queso` (`$5.49`, `#213` sin heredar carne previa) y bloqueo estricto de preguntas de ingredientes (`#2`).
 * - `v1.7.0` (`§D.2–§D.4`): blindaje `update_item:fast_qty` ante verbos aditivos (`"dame"`, `"can I get"`, `"dos más"`), mención de
 *   `Champurrado To-Go Box (96oz)` (`$27.89`) al pedir tamaño grande, `"Fanta"` sin sabor -> naranja vs fresa, `"una soda mediana"` /
 *   `"tres bebidas"` -> `pending='drink_flavor'`, `Super Nachos No Carne` (`$7.69`), `Torta de Huevo (con queso)` y mezclas 50/50 `"con/with"`.
 */

import {
  applyKoreTool,
  computeKoreTotals,
  findSuperCounterpartInMenu,
  findUnavailableMeatsInText,
  formatKoreSpokenOrderReadback,
  formatKoreSpokenUsdEs,
  formatKoreUsd,
  type KoreMenuItem,
  type KoreOrderState,
  type KoreToolOptions,
  normalizeKoreText,
  toKoreCents,
} from '../../../lib/drive-thru-kore-order'
import {
  ADDITIVE_QTY_CUE_RE,
  ANY_DRINK_LINE_RE,
  CUSTOMER_QUESTION_RE,
  DONE_PHRASE_RE,
  EXTRA_DISH_ONLY_RE,
  hasBulkDrinkContainer,
  MODIFIER_IN_REPLY_RE,
} from './asr-normalizer'
import {
  CANONICAL_MEAT_LABEL,
  extractCanonicalMeats,
  extractExplicitModifiers,
  extractIceNote,
  inferSuperFromExcludedSuperOnlyMod,
  isModifierOnlyTurn,
  normalizeDrinkItemName,
  NUMBER_WORD_MAP,
  stripDrinkSizeWords,
  stripRedundantCheeseModifier,
} from './modifier-extractor'
import {
  formatDrinkSizeQuestion,
  formatRegularOrSuperQuestion,
  isSpanishFeminineDish,
  isSpanishFeminineDrink,
  pickDrinkSizeClipKey,
  pickTierClipKey,
} from './spoken-formatter'
import { stripSplitTag } from './sub-order-state'
import type { KoreLang, PendingClarification } from './types'

export interface FastPathsCtx {
  order: KoreOrderState
  menu: KoreMenuItem[]
  taxRatePct: number
  lang: KoreLang
  pending: PendingClarification | null
  sessionMeatTierByFamily: Map<'burrito' | 'quesadilla' | 'mulita', 'regular' | 'super'>
  lastAddedLineId: string | null
  lastAddedAtMs: number
  lastTurnAddedLineIds: Set<string>
  lastTurnAddedAtMs: number
  lastFailedTurnAtMs: number
  recentPresenceReassuranceAtMs?: number
  activeSplitOrderIndex: 1 | 2 | 3 | 4 | null
  activeSubOrder: 1 | 2 | 3 | 4
  autoDefaultRegular: boolean
  hadCorrectionOrEditInSession: boolean
  offeredChampurradoBoxLineId?: string | null
  getSessionNow(): Date
  findMenuItem(itemName: string): KoreMenuItem | null
  buildToolOpts(latestCustomerText: string): KoreToolOptions
  guardItemArgs(rawItem: string, qty: number, modifiers: string[], lineId?: string): string | null
  itemHasSuperCounterpart(rawName: string): boolean
  recordTierPreferenceIfMeat(itemName: string): void
  nextAck(lang: KoreLang): string
  ackForLines(lines: ReadonlyArray<{ name: string; modifiers: unknown[]; notes?: string }>, lang: KoreLang): string
  nextTailPrompt(): string
}

export function computeProjectedTotalWithExtraItemImpl(ctx: FastPathsCtx, item: KoreMenuItem, quantity: number): number {
    const unitPriceCents = toKoreCents(item.price)
    const qty = Math.max(1, Math.round(quantity || 1))
    const lineTotalCents = unitPriceCents * qty
    const simState: KoreOrderState = {
      ...ctx.order,
      lines: [
        ...ctx.order.lines,
        {
          lineId: 'sim-price',
          itemGuid: item.guid,
          name: item.name,
          category: item.category,
          quantity: qty,
          basePrice: item.price,
          basePriceCents: unitPriceCents,
          unitPrice: item.price,
          unitPriceCents,
          modifiers: [],
          lineTotal: lineTotalCents / 100,
          lineTotalCents,
        },
      ],
    }
    return computeKoreTotals(simState, ctx.taxRatePct, { applyTacoTuesday: true, now: ctx.getSessionNow() }).totalCents
  }

/**
   * Fix Orden #883 (v1.5.5): Responde el total exacto con impuesto (10.25%) en 0 ms ante
   * "¿Cuánto va a ser?" / "¿Cuánto es?" / "¿Cuánto llevo?" / "How much is it?" — tanto con carrito activo
   * como durante aclaraciones pendientes (`drink_size` o `tier`), sin que `clarify_drink_size` borre el precio.
   */
export function tryAnswerTotalOrPendingPriceFastImpl(ctx: FastPathsCtx, customerText: string, norm: string, askedTotal: boolean, toolsExecuted: string[]): { reply: string } | null {
    const askedBarePrice =
      askedTotal || /^(?:(?:y|and|entonces|so)\s*,?\s*)?(?:¿?cu[aá]nto(?:\s+viene\s+siendo)?\??|how\s+much\??)[.!?]*$/i.test(norm)
    if (!askedBarePrice) return null
    if (DONE_PHRASE_RE.test(customerText)) return null
    if (MODIFIER_IN_REPLY_RE.test(customerText)) return null

    const p = ctx.pending
    const pendingDishStripRe =
      p?.rawDishName
        ? new RegExp(
            `\\b${p.rawDishName
              .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
              .replace(/\s+/g, '\\s+')}s?\\b`,
            'gi'
          )
        : null
    const textWithoutPendingDish = pendingDishStripRe
      ? customerText.replace(pendingDishStripRe, ' ')
      : customerText
    if (EXTRA_DISH_ONLY_RE.test(textWithoutPendingDish)) return null

    // Caso 1: Pregunta de total mientras falta definir tamaño de bebida ("una horchata" -> "¿Mediana o grande?" -> "¿Cuánto va a ser?")
    if (p?.kind === 'drink_size') {
      const cleanDrinkBase = stripDrinkSizeWords(p.rawDishName)
      const medSku = ctx.findMenuItem(normalizeDrinkItemName(`Medium ${cleanDrinkBase}`, { allowColaRegular: true }))
      const lrgSku = ctx.findMenuItem(normalizeDrinkItemName(`Large ${cleanDrinkBase}`, { allowColaRegular: true }))
      if (medSku && lrgSku) {
        const qty = p.quantity || 1
        const medCents = computeProjectedTotalWithExtraItemImpl(ctx, medSku, qty)
        const lrgCents = computeProjectedTotalWithExtraItemImpl(ctx, lrgSku, qty)
        const drinkLabel = cleanDrinkBase.toLowerCase()
        ctx.pending = { ...p, askedAtMs: Date.now() }
        toolsExecuted.push(`fast:price_pending_drink_size(${medSku.name}|${lrgSku.name})`)
        const isFemDrink = isSpanishFeminineDrink(cleanDrinkBase)
        const artDrinkEs = isFemDrink ? 'la' : 'el'
        const medDrinkEs = isFemDrink ? 'mediana' : 'mediano'
        const askDrinkEs = formatDrinkSizeQuestion(cleanDrinkBase, qty, 'es')
        if (ctx.order.lines.length > 0) {
          const reply =
            ctx.lang === 'en'
              ? `With the medium ${drinkLabel}, your total with tax is ${formatKoreUsd(medCents)}, and with the large it's ${formatKoreUsd(lrgCents)}. Would you like medium or large?`
              : `Con ${artDrinkEs} ${drinkLabel} ${medDrinkEs} su total con impuesto es de ${formatKoreSpokenUsdEs(medCents)}, y con ${artDrinkEs} grande sería de ${formatKoreSpokenUsdEs(lrgCents)}. ${askDrinkEs}`
          return { reply }
        }
        const reply =
          ctx.lang === 'en'
            ? `With tax, the medium ${drinkLabel} is ${formatKoreUsd(medCents)} and the large is ${formatKoreUsd(lrgCents)}. Which size would you like?`
            : `Con impuesto, ${artDrinkEs} ${drinkLabel} ${medDrinkEs} sale en ${formatKoreSpokenUsdEs(medCents)} y ${artDrinkEs} grande en ${formatKoreSpokenUsdEs(lrgCents)}. ${askDrinkEs}`
        return { reply }
      }
    }

    // Caso 2: Pregunta de total mientras falta definir Regular vs Super
    if (p?.kind === 'tier') {
      const regName = p.rawDishName.replace(/\bsuper\s+/gi, '').replace(/\s{2,}/g, ' ').trim()
      const regSku = ctx.findMenuItem(regName)
      const supSku = regSku ? findSuperCounterpartInMenu(regSku, ctx.menu) : null
      if (regSku && supSku) {
        const qty = p.quantity || 1
        const regCents = computeProjectedTotalWithExtraItemImpl(ctx, regSku, qty)
        const supCents = computeProjectedTotalWithExtraItemImpl(ctx, supSku, qty)
        ctx.pending = { ...p, askedAtMs: Date.now() }
        toolsExecuted.push(`fast:price_pending_tier(${regSku.name}|${supSku.name})`)
        const isFemDish = isSpanishFeminineDish(regName)
        const artDishEs = isFemDish ? 'la' : 'el'
        const askTierEs = formatRegularOrSuperQuestion(regName, qty, 'es')
        if (ctx.order.lines.length > 0) {
          const reply =
            ctx.lang === 'en'
              ? `With the regular, your total with tax is ${formatKoreUsd(regCents)}, and with the super it's ${formatKoreUsd(supCents)}. Would you like Regular or Super?`
              : `Con ${artDishEs} regular su total con impuesto es de ${formatKoreSpokenUsdEs(regCents)}, y con ${artDishEs} super sería de ${formatKoreSpokenUsdEs(supCents)}. ${askTierEs}`
          return { reply }
        }
        const reply =
          ctx.lang === 'en'
            ? `With tax, the regular is ${formatKoreUsd(regCents)} and the super is ${formatKoreUsd(supCents)}. Would you like Regular or Super?`
            : `Con impuesto, ${artDishEs} regular sale en ${formatKoreSpokenUsdEs(regCents)} y ${artDishEs} super en ${formatKoreSpokenUsdEs(supCents)}. ${askTierEs}`
        return { reply }
      }
    }

    // Caso 3: Carrito activo con 1+ líneas — dar el total exacto con impuesto al instante!
    if (ctx.order.lines.length > 0) {
      const totalsNow = computeKoreTotals(ctx.order, ctx.taxRatePct, { applyTacoTuesday: true, now: ctx.getSessionNow() })
      const amtEs = formatKoreSpokenUsdEs(totalsNow.totalCents)
      const amtEn = formatKoreUsd(totalsNow.totalCents)
      toolsExecuted.push(`fast:quote_total(${amtEn})`)
      if (p?.kind === 'salsa_color') {
        ctx.pending = { ...p, askedAtMs: Date.now() }
        return {
          reply:
            ctx.lang === 'en'
              ? `Your total with tax is ${amtEn}. And would you like green or red salsa?`
              : `Su total con impuesto es de ${amtEs}. ¿Y la salsa la prefiere verde o roja?`,
        }
      }
      if (p?.kind === 'tortilla') {
        ctx.pending = { ...p, askedAtMs: Date.now() }
        return {
          reply:
            ctx.lang === 'en'
              ? `Your total with tax is ${amtEn}. And would you like corn or flour tortillas?`
              : `Su total con impuesto es de ${amtEs}. ¿Y sus tortillas de maíz o de harina?`,
        }
      }
      return {
        reply:
          ctx.lang === 'en'
            ? `Your total with tax is ${amtEn}. Would you like anything else, or is that everything?`
            : `Su total con impuesto es de ${amtEs}. ¿Le gustaría agregar algo más o sería todo?`,
      }
    }

    return null
  }

const BARE_DISH_FAMILY_CORRECTION_RE =
  /^[¿¡.,!?\s]*(?:(no(?:\s*,?\s*no)*|pues|perd[oó]n|disculp[ae]|dije|era[n]?|son|quise\s+decir|mejor|sorry|actually|instead|i\s+meant|change(?:\s+(?:it|them))?(?:\s+to)?|make\s+(?:it|them)|not\s+[a-záéíóúñ]+)[\s.,!¡¿…]+)*(?:(un|una|uno|a|an|one|dos|tres|cuatro|cinco|seis|two|three|four|five|six|[1-6])\s+)?(?:(super|supreme|suprem[ao]s?|regular(?:es)?)\s+)?(mulitas?|quesadillas?|burritos?|tortas?|sopes?|tacos?)(?:\s+(super|supreme|suprem[ao]s?|regular(?:es)?))?(?:\s*,?\s*\4)?[?.…,!¡\s]*$/i

/**
 * v1.6.58 (#1049): Corrección determinista inmediata (`0 ms`) de cantidad sobre la línea recién agregada
 * (ej. `1x Taco Buche` -> `"No, van a ser cuatro... cuatro tacos de buche"` o truncado `"No, van a ser cuatro. Por mucho. Cuatro tacos de"`,
 * `"No, eran cuatro"`, `"Son cuatro"`, `"Make it four"`, `"cuatro, cuatro tacos de buche"`), evitando caer al LLM (`~1.3 s`)
 * + TTS frío (`~0.9 s`) ni preguntar erróneamente `"¿De qué carne le gustaría los otros tres tacos?"`.
 */
const EXPLICIT_QTY_CORRECTION_LEAD_RE =
  /^[¿¡.,!?\s]*(?:(?:(?:no(?:\s*,?\s*no)*|perd[oó]n|disculp[ae]|sorry|actually|oh)\s*[,!?.…]*\s*)?(?:(?:van\s+)?a\s+ser|hacer|haz(?:l[ao]s?|me)?|o\s+sea|es\s+decir|que\s+sean|sean|eran|son|dije|quise\s+decir|mejor|solo|solamente|nom[aá]s|no\s+m[aá]s|make\s+(?:it|that|them)|i\s+(?:said|meant)|change\s+(?:it|that|them)\s+to|only|just)\s+(un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|doce|one|two|three|four|five|six|seven|eight|nine|ten|twelve|\d+)\b|(?:no(?:\s*,?\s*no)*|perd[oó]n|disculp[ae]|mejor|sorry|actually)\s*[,!?.…\s]+(?:(?:quiero|dame|deme|me\s+das?|i\s+want)\s+)?(un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|doce|one|two|three|four|five|six|seven|eight|nine|ten|twelve|\d+)\b|(un[ao]?|one|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|doce|two|three|four|five|six|seven|eight|nine|ten|twelve|\d+)\s*[,!?.…\s]+\3\s+(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|champurrados?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|cocas?|cokes?|sprites?|fantas?)\b|(un[ao]?|one|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|doce|two|three|four|five|six|seven|eight|nine|ten|twelve|\d+)\s+(tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|champurrados?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|cocas?|cokes?|sprites?|fantas?)\s*[,!?.…\s]+\4\s+\5\b)/i

export function tryUpdateRecentQuantityFastImpl(
  ctx: FastPathsCtx,
  customerText: string,
  norm: string,
  toolsExecuted: string[]
): { reply: string } | null {
  if (ctx.pending || ctx.order.lines.length < 1 || !norm) return null
  const rawTrimmed = customerText.trim()
  if (CUSTOMER_QUESTION_RE.test(rawTrimmed) || CUSTOMER_QUESTION_RE.test(norm)) return null
  if (
    /^[¿¡.,!?\s]*(?:(?:s[ií]|si|yes|yeah|ok|okay)\s*[,!?.]*\s*)?(?:y|e|and|plus)\b/i.test(rawTrimmed) ||
    /\b(?:otr[oa]s?|m[aá]s|more|also|tambi[eé]n|adem[aá]s|another|second|segund[ao]|agrega|agr[eé]gale|add|otra\s+orden|separate|separad[oa]s?|quita|quitar|remove|borra|elimina|cancel|mitad|half)\b/i.test(
      norm
    ) ||
    /\b(?:y|e|and|plus)\s+(?:un[ao]?|dos|tres|cuatro|cinco|seis|one|two|three|four|five|six|\d+|tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|aguas?|horchatas?|jamaicas?|champurrados?|cocas?|cokes?)\b/i.test(
      norm
    ) ||
    /\b(?:no|not)\s*[.!?]*$/i.test(norm) ||
    ADDITIVE_QTY_CUE_RE.test(norm)
  ) {
    return null
  }
  if (
    /\b(?:sin|without|extra|aparte|on\s+the\s+side|cebollas?|onions?|cilantro|salsas?|crema|sour\s+cream|queso|cheese|aguacate|guacamole|arroz|rice|frijol(?:es)?|beans?|lechuga|lettuce|tomate|tomato|hielo|ice)\b/i.test(
      norm
    )
  ) {
    return null
  }

  const m = EXPLICIT_QTY_CORRECTION_LEAD_RE.exec(rawTrimmed)
  if (!m) return null
  const rawNumToken = (m[1] || m[2] || m[3] || m[4] || '').toLowerCase()
  const nextQty = /^(?:un|una|uno|one|1)$/.test(rawNumToken)
    ? 1
    : NUMBER_WORD_MAP[rawNumToken] ?? Number.parseInt(rawNumToken, 10)
  if (!Number.isFinite(nextQty) || nextQty < 1 || nextQty > 24) return null

  const nowMs = Date.now()
  const activeSub = ctx.activeSubOrder ?? 1
  const prevTurnLines =
    ctx.lastTurnAddedLineIds.size > 0 && nowMs - ctx.lastTurnAddedAtMs <= 35_000
      ? ctx.order.lines.filter((l) => ctx.lastTurnAddedLineIds.has(l.lineId) && (l.subOrder ?? 1) === activeSub)
      : []
  let targetLine = prevTurnLines.length === 1 ? prevTurnLines[0] : null
  if (!targetLine && ctx.lastAddedLineId && nowMs - ctx.lastAddedAtMs <= 35_000) {
    const lastLine = ctx.order.lines[ctx.order.lines.length - 1]
    if (lastLine && lastLine.lineId === ctx.lastAddedLineId && (lastLine.subOrder ?? 1) === activeSub) {
      targetLine = lastLine
    }
  }
  if (!targetLine || targetLine.quantity === nextQty) return null

  // Todos los números explícitos en la frase deben coincidir con nextQty (evita secuestrar "dos de asada y dos de buche")
  const allNumMatches = norm.match(/\b(?:\d+|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|doce|one|two|three|four|five|six|seven|eight|nine|ten|twelve)\b/gi) || []
  for (const tok of allNumMatches) {
    const low = tok.toLowerCase()
    const val = /^(?:un|una|uno|one|1)$/.test(low) ? 1 : NUMBER_WORD_MAP[low] ?? Number.parseInt(low, 10)
    if (Number.isFinite(val) && val !== nextQty) return null
  }

  const targetNorm = normalizeKoreText(targetLine.name)
  const familyTokens: Array<[RegExp, string]> = [
    [/\btacos?\b/i, 'taco'],
    [/\bburritos?\b/i, 'burrito'],
    [/\bquesadillas?\b/i, 'quesadilla'],
    [/\bmulitas?\b/i, 'mulita'],
    [/\btortas?\b/i, 'torta'],
    [/\bsopes?\b/i, 'sope'],
    [/\bnachos?\b/i, 'nacho'],
    [/\bplatos?\b/i, 'plato'],
    [/\bchampurrados?\b/i, 'champurrado'],
    [/\bhorchatas?\b/i, 'horchata'],
    [/\bjamaicas?\b/i, 'jamaica'],
    [/\btamarindos?\b/i, 'tamarindo'],
    [/\bpi[ñn]as?\b/i, 'pina'],
    [/\b(?:cocas?|cokes?)\b/i, 'coke'],
    [/\bsprites?\b/i, 'sprite'],
    [/\bfantas?\b/i, 'fanta'],
    [/\b(?:caf[eé]s?|coffees?)\b/i, 'cafe'],
    [/\bflan(?:es)?\b/i, 'flan'],
    [/\bcheesecakes?\b/i, 'cheesecake'],
  ]
  for (const [re, key] of familyTokens) {
    if (re.test(norm)) {
      const targetHasKey = key === 'cafe' ? /\b(?:coffee|cafe)\b/.test(targetNorm) : targetNorm.includes(key)
      if (!targetHasKey) return null
    }
  }
  if (/\bsupers?\b/i.test(norm) && !/\bsuper\b/.test(targetNorm)) return null
  if (/\bregular(?:es)?\b/i.test(norm) && /\bsuper\b/.test(targetNorm)) return null

  const turnMeats = Object.entries(CANONICAL_MEAT_LABEL)
    .filter(([k]) => new RegExp(`\\b${k.replace(/\s+/g, '\\s+')}\\b`, 'i').test(norm))
    .map(([, v]) => v)
  if (turnMeats.length > 0) {
    for (const mt of turnMeats) {
      if (!targetNorm.includes(normalizeKoreText(mt))) return null
    }
  }

  const out = applyKoreTool(
    ctx.order,
    ctx.menu,
    'update_item',
    { line_id: targetLine.lineId, quantity: nextQty },
    ctx.buildToolOpts(customerText)
  )
  if (!out.result.ok) return null

  ctx.order = out.state
  ctx.hadCorrectionOrEditInSession = true
  ctx.lastAddedLineId = targetLine.lineId
  ctx.lastAddedAtMs = Date.now()
  toolsExecuted.push(`update_item:fast_qty_correction(${targetLine.lineId}:${targetLine.quantity}->${nextQty}x ${targetLine.name})`)
  const updatedLine = ctx.order.lines.find((l) => l.lineId === targetLine.lineId)
  const spoken = formatKoreSpokenOrderReadback(
    { ...ctx.order, lines: updatedLine ? [updatedLine] : [] },
    { lang: ctx.lang, includeTotal: false }
  ).itemsReadback
  const reply =
    ctx.lang === 'en'
      ? `Got it, I updated that to ${spoken}. ${ctx.nextTailPrompt()}`
      : `Muy bien, lo ajusté a ${spoken}. ${ctx.nextTailPrompt()}`
  return { reply }
}

/**
 * v1.6.39 (P1-1 #580): Reemplazo inmediato en sitio (`0 ms`) cuando el turno anterior acaba de agregar 1 platillo con carne
 * (ej. `2x Super Burrito Asada`) y el cliente corrige la familia del platillo (`"Pues... ¡Mulitas!"`, `"Mulitas"`,
 * `"No, mulitas"`, `"Super mulitas"`, `"Quesadillas"`, `"Burritos"`, `"Tortas"`, `"Sopes"`) sin conector aditivo ni otra carne.
 */
export function trySwapRecentDishFamilyFastImpl(
  ctx: FastPathsCtx,
  customerText: string,
  norm: string,
  toolsExecuted: string[]
): { reply: string } | null {
  if (ctx.pending || ctx.order.lines.length < 1 || !norm) return null
  const rawTrimmed = customerText.trim()
  if (
    /^[¿¡.,!?\s]*(?:(?:s[ií]|si|yes|yeah|ok|okay)\s*[,!?.]*\s*)?(?:y|e|and|plus)\b/i.test(rawTrimmed) ||
    /\b(?:y|e|and|plus|otr[oa]s?|m[aá]s|more|also|tambi[eé]n|adem[aá]s|another|second|segund[ao]|agrega|agr[eé]gale|add)\b/i.test(norm) ||
    ADDITIVE_QTY_CUE_RE.test(norm)
  ) {
    return null
  }
  if (
    /\b(?:me\s+(?:da|das|puede|puedes|podr[ií]as?|regala|regalas)|dame|deme|quiero|quisiera|voy\s+a\s+querer|puedo\s+(?:agarrar|ordenar|llevar|tener|tomar|pedir)|can\s+(?:i|we)|could\s+(?:i|we)|may\s+(?:i|we)|let\s+me|i(?:'ll|'d|\s+will)?\s+(?:have|like|take|get|do)|i\s+want|i\s+need|give\s+me|we(?:'ll|\s+will)?\s+(?:have|take|get|want))\b/i.test(
      norm
    )
  ) {
    return null
  }
  const m = BARE_DISH_FAMILY_CORRECTION_RE.exec(rawTrimmed)
  if (!m) return null
  const hasInsistentRepeat = /,\s*(?:mulitas?|quesadillas?|burritos?|tortas?|sopes?|tacos?)[?.…,!¡\s]*$/i.test(rawTrimmed)
  const hasCue = Boolean(m[1]) || hasInsistentRepeat
  const numRaw = (m[2] || '').toLowerCase()
  const tierRaw = (m[3] || m[5] || '').toLowerCase()
  const dishRaw = m[4].toLowerCase()
  const newDishCap = /^mulita/.test(dishRaw)
    ? 'Mulita'
    : /^quesadilla/.test(dishRaw)
      ? 'Quesadilla'
      : /^burrito/.test(dishRaw)
        ? 'Burrito'
        : /^torta/.test(dishRaw)
          ? 'Torta'
          : /^sope/.test(dishRaw)
            ? 'Sope'
            : 'Taco'

  // Proteger #213 ("una quesadilla regular"), #865 ("asada torta" -> "quesadilla" aditivo sin palabra de corrección!)
  // y cualquier sustantivo singular sin cue ni plural (ej. #580 usa "Pues... ¡Mulitas!", plural + cue).
  if (!hasCue && newDishCap === 'Quesadilla' && /^regular/.test(tierRaw)) return null
  if (!hasCue && /^(?:un|una|uno|a|an|one|1)$/.test(numRaw)) return null
  if (!hasCue && newDishCap === 'Taco') return null
  if (!hasCue && !dishRaw.endsWith('s')) return null

  const nowMs = Date.now()
  const activeSub = ctx.activeSubOrder ?? 1
  const prevTurnFoodLines =
    ctx.lastTurnAddedLineIds.size > 0 && nowMs - ctx.lastTurnAddedAtMs <= 25_000
      ? ctx.order.lines.filter(
          (l) => ctx.lastTurnAddedLineIds.has(l.lineId) && (l.subOrder ?? 1) === activeSub && !ANY_DRINK_LINE_RE.test(l.name)
        )
      : []

  let targetLine = prevTurnFoodLines.length === 1 ? prevTurnFoodLines[0] : null
  if (!targetLine && hasCue && ctx.lastAddedLineId && nowMs - ctx.lastAddedAtMs <= 25_000) {
    const lastLine = ctx.order.lines[ctx.order.lines.length - 1]
    if (lastLine && lastLine.lineId === ctx.lastAddedLineId && (lastLine.subOrder ?? 1) === activeSub && !ANY_DRINK_LINE_RE.test(lastLine.name)) {
      targetLine = lastLine
    }
  }
  if (!targetLine) return null

  const lastDishNorm = normalizeKoreText(targetLine.name)
  if (/\b(?:taco\s+plate|plato|nachos?|huevos?|breakfast|chilaquiles|side)\b/.test(lastDishNorm)) return null
  const lastDishFam = /\bburrito\b/.test(lastDishNorm)
    ? 'Burrito'
    : /\bmulita\b/.test(lastDishNorm)
      ? 'Mulita'
      : /\bquesadilla\b/.test(lastDishNorm)
        ? 'Quesadilla'
        : /\btorta\b/.test(lastDishNorm)
          ? 'Torta'
          : /\bsope\b/.test(lastDishNorm)
            ? 'Sope'
            : /\btaco\b/.test(lastDishNorm)
              ? 'Taco'
              : null
  if (!lastDishFam || lastDishFam === newDishCap) return null

  const lastMeats = Array.from(
    new Set(
      Object.entries(CANONICAL_MEAT_LABEL)
        .filter(([k]) => new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(lastDishNorm))
        .map(([, v]) => v)
    )
  )
  if (lastMeats.length !== 1) return null

  const parsedNum = numRaw
    ? numRaw === 'a' || numRaw === 'an'
      ? 1
      : NUMBER_WORD_MAP[numRaw] ?? Number.parseInt(numRaw, 10)
    : null
  if (!hasCue) {
    if (parsedNum !== null && parsedNum !== targetLine.quantity) return null
    if (parsedNum === null && targetLine.quantity >= 2 && !dishRaw.endsWith('s')) return null
  }
  const nextQty = hasCue && parsedNum && Number.isFinite(parsedNum) && parsedNum >= 1 ? parsedNum : targetLine.quantity

  const baseTarget = `${newDishCap} ${lastMeats[0]}`
  const explicitSuper = /^(?:super|supreme|suprem)/.test(tierRaw)
  const explicitRegular = /^regular/.test(tierRaw)
  const wantSuper =
    (explicitSuper || (!explicitRegular && /\bsuper\b/i.test(targetLine.name))) && ctx.itemHasSuperCounterpart(baseTarget)
  const targetSku = wantSuper ? `Super ${baseTarget}` : baseTarget

  const out = applyKoreTool(
    ctx.order,
    ctx.menu,
    'update_item',
    { line_id: targetLine.lineId, item_name: targetSku, quantity: nextQty },
    ctx.buildToolOpts(`${targetSku} ${wantSuper ? 'super' : 'regular'}`)
  )
  if (!out.result.ok) return null

  ctx.order = out.state
  ctx.hadCorrectionOrEditInSession = true
  ctx.lastAddedLineId = targetLine.lineId
  ctx.lastAddedAtMs = Date.now()
  ctx.recordTierPreferenceIfMeat(targetSku)
  toolsExecuted.push(`update_item:dish_family_swap(${targetLine.lineId}:${targetLine.name}->${nextQty}x ${targetSku})`)
  const updatedLine = ctx.order.lines.find((l) => l.lineId === targetLine.lineId)
  const spoken = formatKoreSpokenOrderReadback(
    { ...ctx.order, lines: updatedLine ? [updatedLine] : [] },
    { lang: ctx.lang, includeTotal: false }
  ).itemsReadback
  const reply =
    ctx.lang === 'en'
      ? `Sorry about that, updated to ${spoken}. Anything else?`
      : `Disculpe, corregido: ${spoken}. ¿Algo más?`
  return { reply }
}

/**
   * Fast-Path determinista conservador de 1 solo ítem (`0–2 ms`):
   * Maneja pedidos limpios de una sola cláusula (burritos sin carne, "solo queso", champurrado, bebidas frías
   * con tamaño o "regular" no-cola + notas de hielo, tacos/tortas/sopes/burritos/quesadillas/mulitas de 1 carne),
   * delegando SIEMPRE a `applyKoreTool('add_item')` y cediendo al LLM ante cualquier duda, pregunta, edición o multi-ítem.
   */
export function tryFastPathSingleItemImpl(ctx: FastPathsCtx, customerText: string, norm: string, toolsExecuted: string[], autoResolvedPrefix = ''): { reply: string; clipKey?: string } | null {
    if (!norm || ctx.menu.length === 0) return null

    // Exclusiones estrictas (siempre al LLM / FAQ para cero regresiones — v1.6.38 #2 blindaje doble sobre raw y norm + interrogativos)
    const scrubVeggieDishOrder = (s: string) =>
      /[?¿]|\b(?:qu[eé]|cu[aá]l(?:es)?|tienen?|manejan?|llevan?|son|hay|opciones|options|what|which|do\s+you|are\s+(?:they|your|the)|does\s+it)\b/i.test(s)
        ? s
        : s.replace(/\b(?:(?:tacos?|burritos?)\s+vegetarian[oa]s?|vegetarian\s+(?:tacos?|burritos?))\b/gi, ' veggie ')
    if (
      CUSTOMER_QUESTION_RE.test(scrubVeggieDishOrder(customerText)) ||
      CUSTOMER_QUESTION_RE.test(scrubVeggieDishOrder(norm)) ||
      /^(?:what|which|how|where|when|who|does|do\s+(?:the|your|they)|are\s+(?:the|your|there)|is\s+(?:the|there|that)|qu[eé]\s+(?:lleva|trae|tiene|viene|incluye|contiene|es|son|hay)|cu[aá]l(?:es)?|con\s+qu[eé]|de\s+qu[eé]\s+(?:viene|son|es|estan))\b/i.test(
        norm
      )
    ) {
      return null
    }
    if (isModifierOnlyTurn(customerText)) return null
    // v1.6.57 (a596feb6): jamás interceptar negaciones explícitas ("No, tacos de asada no.", "no los tacos") como fast add/qty-update
    if (
      ctx.order.lines.length > 0 &&
      (/\b(?:no|not)\s*[.!?]*$/i.test(norm) ||
        /^(?:no|nope|nah|not)\s+(?:the\s+|los\s+|las\s+|el\s+|la\s+)?(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|champurrados?|horchatas?|jamaicas?|tamarindos?|cocas?|cokes?|sprites?|fantas?|flan|cheesecake)\b/i.test(
          norm
        ))
    ) {
      return null
    }
    const trimmedLeadConnector = customerText.replace(/^[¿¡.,!?\s]*(?:(?:hola|hi|hello|si|sí|yes|ok|okay)\s*[,!?.]*\s*)?(?:y|and)\s+/i, '')
    const isEggTortaCandidate =
      /\b(?:tortas?\s+(?:de\s+)?huevos?|egg\s+(?:and\s+cheese\s+)?tortas?)\b/i.test(trimmedLeadConnector) &&
      !/\b(?:jam[oó]n|ham|chorizo|salchicha|sausage|tocino|bacon|machaca|mexicana|asada|pastor|pollo|chicken|carnitas|cabeza|lengua|buche)\b/i.test(
        trimmedLeadConnector
      )
    const scrubEggTortaForGate = isEggTortaCandidate
      ? trimmedLeadConnector.replace(/\b(?:huevos?|eggs?)\b/gi, ' ')
      : trimmedLeadConnector
    const hasExplicitSalsaColorWithConTodo =
      /\b(?:con\s+todo|with\s+everything|everything)\b/i.test(scrubEggTortaForGate) &&
      /\b(?:salsa\s+(?:verde|roja)|(?:green|red)\s+(?:salsa|sauce))\b/i.test(scrubEggTortaForGate)
    const isSimpleMeatPlatoCandidate =
      /\b(?:platos?|plates?)\b/i.test(scrubEggTortaForGate) &&
      !/\b(?:taco\s+plates?|platos?\s+de\s+(?:\d+\s+|tres\s+)?tacos?|(?:en\s+)?(?:otro|cada|diferente|separado)\s+plato|separate\s+plate)\b/i.test(
        scrubEggTortaForGate
      )
    let scrubbedGateProbe = hasExplicitSalsaColorWithConTodo
      ? scrubEggTortaForGate.replace(/\b(?:con\s+todo|with\s+everything|everything)\b/gi, ' ')
      : scrubEggTortaForGate
    if (isSimpleMeatPlatoCandidate) {
      scrubbedGateProbe = scrubbedGateProbe.replace(/\b(?:platos?|plates?)\b/gi, ' ')
    }
    if (
      /\b(?:cambia|cambiar|change|quita|quitar|remove|mejor|instead|en\s+vez|dije|no\s+dije|actually|never\s*mind|cancel|borra|elimina|otro\s+igual|same|make\s+that|hazlo|doordash|door\s+dash|uber\s*eats|grubhub|postmates|picking\s+up|recoger|driver|repartidor|delivery|order\s+for|vasos?\s+de\s+agua|cups?\s+of\s+water|water\s+cup|caf[eé]s?|coffees?|crema\s+y\s+az[uú]car|creamers?|sugars?|es\s+todo|ser[ií]a\s+todo|solamente|nada\s+m[aá]s|that'?s\s+(?:it|all)|nothing\s+else|all\s+set|mitad|half|separad[ao]s?|aparte|on\s+the\s+side|bolsa|orden\s+\d+|order\s+\d+|con\s+todo|with\s+everything|everything|dorad[ao]|tostad[ao]|well\s+done|aluminio|partid[ao]|cut\s+in|extra\s+meat|doble\s+carne|meat\s+only|pura\s+carne|puro\s+(?:asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas)|plato|plate|quesabirria|vampiro|alambre|desayuno|huevo|egg|chilaquiles|machaca|party\s+tray|charola|catering|combo|plus|adem[aá]s|y\s+me\s+das?|and\s+give\s+me|y\s+quiero|and\s+i\s+want)\b/i.test(
        scrubbedGateProbe
      )
    ) {
      return null
    }
    if (hasBulkDrinkContainer(customerText)) return null

    const iceNote = extractIceNote(customerText)
    const strippedForSingle = norm
      .replace(/^[¿¡.,!?\s]+/, '')
      .replace(/^(?:(?:hola|hi|hello|buenos\s+dias|buenas\s+tardes|buenas\s+noches|si|yes|yeah|ok|okay|y|and|eh|uh|um|ah|bueno|asi|este|pues|mira|mire|oiga|oye|entonces|well|so|a\s+ver)(?:\s+[,!?¿¡]*|[,!?¿¡]+\s*|$))+/i, '')
      .replace(/\b(?:tambien|also)\b/gi, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .replace(/^(?:(?:me\s+(?:puede|puedes|podria|podrias|da|das|regala|regalas)\s*(?:dar|regalar)?|dame|deme|ponme|pongame|quiero|quisiera|voy\s+a\s+querer|puedo\s+(?:agarrar|ordenar|llevar|tener|tomar|pedir)|(?:no\s*,?\s*)?can\s+it\s+be|(?:can|could|may)\s+(?:i|we)\s+(?:get|have|do)|(?:i\s+)?might\s+(?:get|have|do)|i(?:'d|'ll|\s+will)?\s+(?:like|have|take|get|do)|i\s+want|let\s+me\s+(?:get|have|do)|i\s+need|i\s+would\s+like|give\s+me|we(?:'ll|\s+will)?\s+(?:have|take|get|do)|we\s+want)\s+)+/i, '')
      .replace(/^(?:otros?|otras?)\s+(?=\d+|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)/i, '')
      .replace(/\b(?:por\s+favor|please|gracias|thanks|thank\s+you)\b/gi, '')
      .replace(/\b(?:poco|poquito|poquita|pocos|un\s+poco\s+de|no\s+mucho|menos|light|easy|little|less|sin|no|without|cero|zero|nada\s+de|extra|mucho|mas|more|aparte|on\s+the\s+side|al\s+lado)\s+(?:de\s+)?(?:hielo|ice)\b/gi, ' ')
      .replace(/\b(?:hielo|ice)\s+(?:poco|poquito|light|easy|aparte)\b/gi, ' ')
      .replace(/[.,!?¿¡]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()

    if (!strippedForSingle || strippedForSingle.split(/\s+/).length > 13) return null

    // Extraer cantidad inicial (SIN límite rápido artificial — Orden #627: hasta KORE_MAX_LINE_QUANTITY = 999! + v1.6.38 #1388 "a second / una segunda / one more")
    let qty = 1
    let body = strippedForSingle
    const qtyLead =
      /^(a\s+second|un[ao]?\s+segund[ao]|one\s+more|un[ao]?\s+mas|another\s+one|\d+|un|una|uno|unos|unas|otro|otra|otros|otras|another|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|veinte|veinticinco|treinta|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|a|an)\s+(.+)$/i.exec(
        body
      )
    if (qtyLead) {
      const rawQ = qtyLead[1].toLowerCase().replace(/\s+/g, ' ')
      const parsedQ =
        rawQ === 'a' ||
        rawQ === 'an' ||
        rawQ === 'unos' ||
        rawQ === 'unas' ||
        rawQ === 'otro' ||
        rawQ === 'otra' ||
        rawQ === 'otros' ||
        rawQ === 'otras' ||
        rawQ === 'another' ||
        rawQ === 'another one' ||
        rawQ === 'a second' ||
        rawQ === 'one more' ||
        /^un[ao]?\s+(?:segund[ao]|mas)$/.test(rawQ)
          ? 1
          : NUMBER_WORD_MAP[rawQ] ?? Number.parseInt(rawQ, 10)
      if (!Number.isFinite(parsedQ) || parsedQ <= 0 || parsedQ > 999) return null
      qty = parsedQ
      body = qtyLead[2].trim()
      // v1.7.6 (11:21 AM 2ab352c4): autocorrección inmediata de cantidad ("¿Me da dos un burrito?" -> qty=1, body="burrito")
      const innerSelfCorrectedQty =
        /^(un|una|uno|dos|tres|cuatro|cinco|seis|one|two|three|four|five|six)\s+((?:super\s+)?(?:tacos?|burritos?|burros?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|plates?|champurrados?|horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|cocas?|cokes?|sprites?|fantas?)\b.*)$/i.exec(
          body
        )
      if (innerSelfCorrectedQty) {
        const innerTok = innerSelfCorrectedQty[1].toLowerCase()
        const innerQ = /^(?:un|una|uno|one)$/.test(innerTok) ? 1 : NUMBER_WORD_MAP[innerTok]
        if (typeof innerQ === 'number' && innerQ >= 1 && innerQ !== qty) {
          qty = innerQ
          body = innerSelfCorrectedQty[2].trim()
        }
      }
    }
    // v1.7.0 (§D.2): soportar "<N> más <platillo>" / "<N> <platillo> más" / "<N> more <dish>" como estrictamente aditivos
    const ADDITIVE_MORE_BODY_RE =
      /(?<!\bno\s+)\b(?:mas|more)\b(?!\s+(?:de\s+)?(?:queso|cheese|crema|sour\s+cream|guacamole|guac|aguacate|avocado|carne|meat|salsas?|sauces?|arroz|rice|frijol(?:es)?|beans?|cebollas?|onions?|cilantro))/gi
    const hasAdditiveMoreBody = ADDITIVE_MORE_BODY_RE.test(body)
    if (hasAdditiveMoreBody) {
      ADDITIVE_MORE_BODY_RE.lastIndex = 0
      body = body.replace(ADDITIVE_MORE_BODY_RE, ' ').replace(/\s{2,}/g, ' ').trim()
    }

    const prefixSpoken = (
      spokenItem: string,
      addedLine?: { name: string; modifiers: unknown[]; notes?: string }
    ): string => {
      const ack = !autoResolvedPrefix && addedLine ? ctx.ackForLines([addedLine], ctx.lang) : ctx.nextAck(ctx.lang)
      const combined = autoResolvedPrefix ? `${autoResolvedPrefix} ${ctx.lang === 'en' ? 'and' : 'y'} ${spokenItem}` : spokenItem
      return `${ack}, ${combined}. ${ctx.nextTailPrompt()}`
    }

    const tryCommitFastItem = (
      itemName: string,
      modifiers: string[],
      notes: string,
      optsText: string,
      recordTier = false
    ): { reply: string } | null => {
      const menuItem = ctx.findMenuItem(itemName)
      const cleanMods = stripRedundantCheeseModifier(itemName, modifiers, customerText, menuItem)
      if (ctx.guardItemArgs(itemName, qty, cleanMods)) return null
      // Corrección inmediata (arriba o abajo, #27/#1401/#816) o reafirmación de cantidad sobre línea recién agregada en la MISMA sub-orden sin conector aditivo
      const activeSub = ctx.activeSubOrder ?? 1
      const prevLastLine = ctx.order.lines.length > 0 ? ctx.order.lines[ctx.order.lines.length - 1] : null
      const recentSameNameLine =
        ctx.lastTurnAddedLineIds.size > 0 && Date.now() - ctx.lastTurnAddedAtMs <= 30_000
          ? [...ctx.order.lines]
              .reverse()
              .find(
                (l) =>
                  ctx.lastTurnAddedLineIds.has(l.lineId) &&
                  (l.subOrder ?? 1) === activeSub &&
                  normalizeKoreText(l.name) === normalizeKoreText(itemName)
              )
          : null
      const candidatePrevLine =
        recentSameNameLine ||
        (prevLastLine &&
        prevLastLine.lineId === ctx.lastAddedLineId &&
        (prevLastLine.subOrder ?? 1) === activeSub &&
        Date.now() - ctx.lastAddedAtMs <= 30_000 &&
        normalizeKoreText(prevLastLine.name) === normalizeKoreText(itemName)
          ? prevLastLine
          : null)
      const isAdditiveCue =
        hasAdditiveMoreBody ||
        /^(?:y|and|plus)\s+/i.test(norm) ||
        /\b(?:tambien|also|a\s+second|un[ao]?\s+segund[ao]|another(?:\s+one)?|one\s+more|un[ao]?\s+mas|otr[ao]s?)\b/i.test(norm) ||
        ADDITIVE_QTY_CUE_RE.test(norm)
      const hasOrderingVerb =
        /\b(?:dame|deme|ponme|pongame|quiero|quisiera|me\s+(?:da|das|puede|puedes|podria|podrias|regala|regalas)|voy\s+a\s+querer|puedo\s+(?:agarrar|ordenar|llevar|tener|tomar|pedir)|(?:can|could|may)\s+(?:i|we)\s+(?:get|have|do)|let\s+me\s+(?:get|have|do)|give\s+me|i(?:'ll|'d|\s+will|\s+would)?\s+(?:like|have|take|get|want)|we(?:'ll|\s+will)?\s+(?:have|take|get|want))\b/i.test(
          norm
        )
      const hasExplicitCorrectionOrCapCue =
        /\b(?:no|solo|solamente|nomas|no\s+mas|mejor|en\s+total|eran|son|dije|quise\s+decir|corrige|ajust[ae]|actualiz[ae]|only|just|make\s+(?:it|that|them)|instead|actually|i\s+(?:said|meant)|total)\b/i.test(
          norm
        )
      const blocksOverwriteByAdditiveVerb = hasOrderingVerb && !hasExplicitCorrectionOrCapCue
      const recentReassurance =
        Boolean(ctx.recentPresenceReassuranceAtMs && Date.now() - ctx.recentPresenceReassuranceAtMs <= 45_000)
      if (recentReassurance && !isAdditiveCue) {
        const cleanNotesNorm = stripSplitTag(notes).trim().toLowerCase()
        const matchingExisting = ctx.order.lines.find(
          (l) =>
            (l.subOrder ?? 1) === activeSub &&
            normalizeKoreText(l.name) === normalizeKoreText(itemName) &&
            stripSplitTag(l.notes || '').trim().toLowerCase() === cleanNotesNorm
        )
        if (matchingExisting) {
          toolsExecuted.push(`add_item:blocked_reassurance_repeat(${matchingExisting.lineId}:${matchingExisting.name})`)
          const spoken = formatKoreSpokenOrderReadback(
            { ...ctx.order, lines: [matchingExisting] },
            { lang: ctx.lang, includeTotal: false }
          ).itemsReadback
          return {
            reply:
              ctx.lang === 'en'
                ? `I already have ${spoken} on your order — did you want another one, or is that the same one?`
                : `Ya tengo anotado ${spoken} — ¿desea agregar otro igual o era el mismo?`,
          }
        }
      }
      if (
        candidatePrevLine &&
        cleanMods.length === 0 &&
        candidatePrevLine.modifiers.length === 0 &&
        !stripSplitTag(notes) &&
        !stripSplitTag(candidatePrevLine.notes || '') &&
        !isAdditiveCue &&
        !blocksOverwriteByAdditiveVerb
      ) {
        const hasExplicitQtyInTurn =
          /\b(?:\d+|un[ao]?|one|dos|two|tres|three|cuatro|four|cinco|five|seis|six|siete|seven|ocho|eight|nueve|nine|diez|ten|once|eleven|doce|twelve|a\s+single|only\s+one|just\s+one|solo\s+un[ao]?)\b/i.test(
            norm
          )
        // v1.6.54 (#12 10:21 AM): "los tacos de pollo" plural sin número explícito tras 1x Taco Pollo NO debe reafirmar "ya tenemos 1 taco" — delegar al LLM/aclarar!
        const isUnnumberedPluralMismatch = qty === 1 && !hasExplicitQtyInTurn && /\b(?:los|las|unos|unas|the|tacos|burritos|sopes|mulitas|tortas|quesadillas)\b/i.test(norm) && /\b(?:tacos|burritos|sopes|mulitas|tortas|quesadillas)\b/i.test(norm)
        if (qty === candidatePrevLine.quantity && !isUnnumberedPluralMismatch) {
          ctx.lastAddedAtMs = Date.now()
          toolsExecuted.push(`add_item:fast_reaffirm_same_qty(${candidatePrevLine.lineId}:${qty}x ${itemName})`)
          const spoken = formatKoreSpokenOrderReadback(
            { ...ctx.order, lines: [candidatePrevLine] },
            { lang: ctx.lang, includeTotal: false }
          ).itemsReadback
          const reply =
            ctx.lang === 'en'
              ? `Yes, we already have ${spoken} on your order. ${ctx.nextTailPrompt()}`
              : `Sí, ya tenemos anotado ${spoken}. ${ctx.nextTailPrompt()}`
          return { reply }
        }
        // v1.6.48 (150155 / a526c20d): JAMÁS bajar cantidad (ej. 4 -> 1 taco) cuando el cliente repitió solo el nombre
        // del platillo sin decir un número explícito ("Asada tacos?").
        if (qty < candidatePrevLine.quantity && !hasExplicitQtyInTurn) {
          ctx.lastAddedAtMs = Date.now()
          toolsExecuted.push(`guard:blocked_implicit_qty_downgrade(${candidatePrevLine.lineId}:${candidatePrevLine.quantity}->${qty})`)
          const spokenKeep = formatKoreSpokenOrderReadback(
            { ...ctx.order, lines: [candidatePrevLine] },
            { lang: ctx.lang, includeTotal: false }
          ).itemsReadback
          const reply =
            ctx.lang === 'en'
              ? `Yes, I still have ${spokenKeep} on your order. ${ctx.nextTailPrompt()}`
              : `Sí, todavía tenemos ${spokenKeep} en su orden. ${ctx.nextTailPrompt()}`
          return { reply }
        }
        const updOut = applyKoreTool(
          ctx.order,
          ctx.menu,
          'update_item',
          { line_id: candidatePrevLine.lineId, quantity: qty },
          ctx.buildToolOpts(optsText)
        )
        if (updOut.result.ok) {
          ctx.order = updOut.state
          ctx.hadCorrectionOrEditInSession = true
          ctx.lastAddedAtMs = Date.now()
          toolsExecuted.push(`update_item:fast_qty(${candidatePrevLine.lineId}:${candidatePrevLine.quantity}->${qty}x ${itemName})`)
          const updLine = ctx.order.lines.find((l) => l.lineId === candidatePrevLine.lineId)
          const spoken = formatKoreSpokenOrderReadback(
            { ...ctx.order, lines: updLine ? [updLine] : [] },
            { lang: ctx.lang, includeTotal: false }
          ).itemsReadback
          const reply =
            qty < candidatePrevLine.quantity
              ? ctx.lang === 'en'
                ? `Sorry about that, I updated it to ${spoken}. ${ctx.nextTailPrompt()}`
                : `Disculpe, lo ajusté a ${spoken}. ${ctx.nextTailPrompt()}`
              : ctx.lang === 'en'
                ? `${ctx.nextAck(ctx.lang)}, updated to ${spoken}. ${ctx.nextTailPrompt()}`
                : `${ctx.nextAck(ctx.lang)}, actualizamos a ${spoken}. ${ctx.nextTailPrompt()}`
          return { reply }
        }
      }

      // v1.6.0: JAMÁS ensuciar line.notes con [Orden 1/2/N]; toolAddItem estampa line.subOrder desde state.activeSubOrder.
      const out = applyKoreTool(
        ctx.order,
        ctx.menu,
        'add_item',
        { item_name: itemName, quantity: qty, modifiers: cleanMods, notes },
        ctx.buildToolOpts(optsText)
      )
      if (!out.result.ok) return null
      ctx.order = out.state
      if (recordTier) ctx.recordTierPreferenceIfMeat(itemName)
      toolsExecuted.push(`add_item:fast(${qty}x ${itemName})`)
      const addedLine = ctx.order.lines[ctx.order.lines.length - 1]
      if (addedLine) {
        ctx.lastAddedLineId = addedLine.lineId
        ctx.lastAddedAtMs = Date.now()
      }
      const spoken = formatKoreSpokenOrderReadback(
        { ...ctx.order, lines: addedLine ? [addedLine] : [] },
        { lang: ctx.lang, includeTotal: false }
      ).itemsReadback
      return { reply: prefixSpoken(spoken, addedLine) }
    }

    // 1) Champurrado sencillo (tamaño único — absorbe "champurrado mediano/grande/larger" y ofrece la caja de 96 oz $27.89! v1.7.0 §D.4)
    if (
      /^(?:(?:mediano|mediana|medium|med|grande|large|larger|bigger|lg|chico|chica|small|smaller|regular|normal)\s+)?champurrados?(?:\s+(?:mediano|mediana|medium|med|grande|large|larger|bigger|lg|chico|chica|small|smaller|regular|normal))?$/i.test(
        body
      )
    ) {
      const askedExplicitSize = /\b(?:mediano|mediana|medium|med|grande|large|larger|bigger|lg|chico|chica|small|smaller)\b/i.test(body)
      const askedLargerSize = /\b(?:grande|large|larger|bigger|lg)\b/i.test(body)
      const res = tryCommitFastItem('Champurrado', [], '', customerText)
      if (res && askedExplicitSize) {
        if (askedLargerSize) {
          const champLine = [...ctx.order.lines].reverse().find((l) => /^champurrado$/i.test(l.name))
          ctx.offeredChampurradoBoxLineId = champLine?.lineId ?? ctx.lastAddedLineId ?? null
        }
        const singleSizeNote =
          ctx.lang === 'en'
            ? askedLargerSize
              ? 'Our Champurrado comes in one standard size, though we also offer a 96-ounce to-go box with six cups for $27.89.'
              : 'Our Champurrado comes in one standard size.'
            : askedLargerSize
              ? 'El champurrado individual viene en un solo tamaño, aunque también manejamos la caja para llevar de 96 onzas con seis vasos por 27 dólares con 89 centavos.'
              : 'El champurrado viene en un solo tamaño.'
        return { reply: `${singleSizeNote} ${res.reply}` }
      }
      return res
    }

    // 2) Bebida fría de 1 solo sabor (con tamaño, "regular" no-cola, Fanta sin sabor -> naranja/fresa, o bebida genérica -> sabor!)
    const drinkPatterns: ReadonlyArray<{ re: RegExp; canonical: string; isCola?: boolean }> = [
      { re: /\bhorchatas?\b/i, canonical: 'Horchata' },
      { re: /\bjamaicas?\b/i, canonical: 'Jamaica' },
      { re: /\btamarindos?\b/i, canonical: 'Tamarindo' },
      { re: /\b(?:pinas?|pineapple)\b/i, canonical: 'Piña' },
      { re: /\b(?:coca\s*zero|coke\s*zero)\b/i, canonical: 'Coke Zero', isCola: true },
      { re: /\b(?:diet\s*coke|coca\s+(?:de\s+)?dieta|coca\s+light)\b/i, canonical: 'Diet Coke', isCola: true },
      { re: /\b(?:coca(?:\s*cola)?s?|cokes?)\b/i, canonical: 'Coke', isCola: true },
      { re: /\bsprites?\b/i, canonical: 'Sprite' },
      { re: /\b(?:lemonades?|limonadas?)\b/i, canonical: 'Lemonade' },
      { re: /\b(?:iced\s*teas?|te\s+helado)\b/i, canonical: 'Iced Tea' },
      { re: /\b(?:strawberry\s*fanta|fanta\s+(?:de\s+)?(?:fresa|roja)|fanta\s+strawberry)\b/i, canonical: 'Strawberry Fanta' },
      { re: /\b(?:orange\s*fanta|fanta\s+(?:de\s+)?naranja|fanta\s+orange)\b/i, canonical: 'Orange Fanta' },
    ]
    const matchedDrinks = drinkPatterns.filter((d) => d.re.test(body))
    const hasFoodWord = /\b(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|nachos?|platos?|flan|cheesecake|arroz|frijol|rice|beans|chips)\b/i.test(body)
    // 2a) v1.7.0 (§D.2): "Fanta" sin especificar naranja vs fresa -> preguntar sabor preservando tamaño y cantidad!
    if (
      matchedDrinks.length === 0 &&
      !hasFoodWord &&
      /\bfantas?\b/i.test(body) &&
      !/\b(?:orange|naranja|strawberry|fresa|roja)\b/i.test(body)
    ) {
      const fantaResidue = body
        .replace(/\bfantas?\b/gi, ' ')
        .replace(/\b(?:soda|drink|bebida|refresco|mediana?s?|medium|med|grandes?|large|lg|chica?s?|pequen[ao]s?|small|regular|normal|de|of|a|an|un|una)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (!fantaResidue) {
        const wantsLgFanta = /\b(?:grandes?|large|lg|32\s*oz)\b/i.test(body)
        const wantsMedFanta = /\b(?:mediana?s?|medium|med|22\s*oz|chica?s?|pequen[ao]s?|small|regular|normal)\b/i.test(body)
        const fantaSize: 'large' | 'medium' | undefined =
          wantsLgFanta !== wantsMedFanta ? (wantsLgFanta ? 'large' : 'medium') : undefined
        ctx.pending = {
          kind: 'drink_flavor',
          rawDishName: 'Fanta',
          quantity: qty,
          ...(fantaSize ? { drinkSize: fantaSize } : {}),
          notes: iceNote || '',
          askedAtMs: Date.now(),
        }
        toolsExecuted.push(`clarify:fanta_flavor(${qty}x${fantaSize ? `:${fantaSize}` : ''})`)
        return {
          reply:
            ctx.lang === 'en'
              ? 'Sure! Would you like Orange Fanta or Strawberry Fanta?'
              : '¡Claro! ¿La Fanta la prefiere de naranja o de fresa?',
        }
      }
    }
    // 2b) v1.7.0 (§D.2, #148 #29): "una soda mediana" / "deme tres bebidas" / "two large drinks" / "dos aguas frescas" -> pending='drink_flavor'
    if (
      matchedDrinks.length === 0 &&
      !hasFoodWord &&
      !/\b(?:mexican|mexicana|vidrio|botella|jarritos?|agua\s+embotellada|bottled|vasos?\s+de\s+agua|water)\b/i.test(body) &&
      /\b(?:sodas?|refrescos?|bebidas?|drinks?|aguas?\s+frescas?)\b/i.test(body)
    ) {
      const genericDrinkResidue = body
        .replace(/\b(?:aguas?\s+frescas?|fountain\s+drinks?|soft\s+drinks?|sodas?|refrescos?|bebidas?|drinks?)\b/gi, ' ')
        .replace(/\b(?:mediana?s?|medium|med|22\s*oz|grandes?|large|lg|32\s*oz|chica?s?|pequen[ao]s?|small|regular(?:es)?|normal(?:es)?|fria?s?|cold|de|of|a|an|un|una|unos|unas)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (!genericDrinkResidue) {
        const isAguaFrescaGeneric = /\baguas?\s+frescas?\b/i.test(body)
        const wantsLgGen = /\b(?:grandes?|large|lg|32\s*oz)\b/i.test(body)
        const wantsMedGen = /\b(?:mediana?s?|medium|med|22\s*oz|chica?s?|pequen[ao]s?|small)\b/i.test(body) ||
          (isAguaFrescaGeneric && /\b(?:regular(?:es)?|normal(?:es)?)\b/i.test(body))
        const genSize: 'large' | 'medium' | undefined =
          wantsLgGen !== wantsMedGen ? (wantsLgGen ? 'large' : 'medium') : undefined
        ctx.pending = {
          kind: 'drink_flavor',
          rawDishName: isAguaFrescaGeneric ? 'Agua Fresca' : 'Drink',
          quantity: qty,
          ...(genSize ? { drinkSize: genSize } : {}),
          notes: iceNote || '',
          askedAtMs: Date.now(),
        }
        toolsExecuted.push(`clarify:generic_drink_flavor(${qty}x${genSize ? `:${genSize}` : ''})`)
        return {
          reply: isAguaFrescaGeneric
            ? ctx.lang === 'en'
              ? 'Sure! For agua fresca we have horchata, jamaica, pineapple, and tamarind — which flavor would you like?'
              : '¡Claro! De aguas frescas tenemos horchata, jamaica, piña y tamarindo — ¿de qué sabor le gustaría?'
            : ctx.lang === 'en'
              ? 'Sure! Which drink would you like? We have Coke, Diet Coke, Coke Zero, Sprite, Orange or Strawberry Fanta, Lemonade, Iced Tea, and aguas frescas.'
              : '¡Claro! ¿Qué bebida le gustaría? Manejamos Coca-Cola, Diet Coke, Coke Zero, Sprite, Fanta de naranja o fresa, limonada, té helado y aguas frescas.',
        }
      }
    }
    if (matchedDrinks.length === 1 && !hasFoodWord && !/\b(?:mexican|mexicana|vidrio|botella|jarritos?|agua\s+embotellada)\b/i.test(body)) {
      const drink = matchedDrinks[0]
      const residue = body
        .replace(drink.re, ' ')
        .replace(/\b(?:agua|aguas|de|of|soda|drink|bebida|mediana?s?|medium|med|grandes?|large|lg|regular|normal|con|with)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      // Fix #863: detectar repetición consecutiva de la misma bebida (ej. "una horchata" 5 s después de "2x Large Horchata"
      // cuando se recortó "No, no," al inicio) y también frases con "solo una" / "just one" en la misma línea.
      const SINGLE_CAP_DRINK_RE =
        /\b(?:(?:pero\s+)?un[ao]?\s+sol[ao]|sol[ao]\s+un[ao]?|solamente\s+un[ao]?|nom[aá]s\s+un[ao]?|no\s+m[aá]s\s+un[ao]?|en\s+total\s+un[ao]?|just\s+(?:one|1)|only\s+(?:one|1)|one\s+only|1\s+only|make\s+it\s+(?:one|1))\b/i
      const EXPLICIT_ANOTHER_DRINK_RE =
        /\b(?:otr[ao]s?|m[aá]s|extra|tambi[eé]n|adem[aá]s|agrega(?:r|me)?|a[ñn]ade|segund[ao]|tercer[ao]|2nd|3rd|another|more|also|plus|add|second|third)\b/i
      const residueNoSingle = residue
        .replace(SINGLE_CAP_DRINK_RE, ' ')
        .replace(/\b(?:pero|but|no)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      const hasSingleCapInTurn = SINGLE_CAP_DRINK_RE.test(body)
      if (!residue || (hasSingleCapInTurn && !residueNoSingle)) {
        const normalizedDrink = normalizeDrinkItemName(body.replace(SINGLE_CAP_DRINK_RE, ' '), { allowColaRegular: false })
        const hasExplicitSize = /^(?:Medium|Large)\s+/i.test(normalizedDrink)
        const drinkBaseNorm = normalizeKoreText(drink.canonical)
        const lastLine = ctx.lastAddedLineId ? ctx.order.lines.find((l) => l.lineId === ctx.lastAddedLineId) : undefined
        const isRecentSameDrink = Boolean(
          lastLine &&
            Date.now() - ctx.lastAddedAtMs <= 30_000 &&
            normalizeKoreText(stripDrinkSizeWords(lastLine.name)) === drinkBaseNorm
        )
        const sameSizeOrUnspecified =
          !lastLine || !hasExplicitSize || /^Large\s+/i.test(normalizedDrink) === /^Large\s+/i.test(lastLine.name)
        if (hasSingleCapInTurn && isRecentSameDrink && lastLine && qty === 1 && !EXPLICIT_ANOTHER_DRINK_RE.test(strippedForSingle)) {
          const targetSizeEn = hasExplicitSize
            ? /^Large\s+/i.test(normalizedDrink)
              ? 'Large'
              : 'Medium'
            : /^Large\s+/i.test(lastLine.name)
              ? 'Large'
              : 'Medium'
          const targetName = normalizeDrinkItemName(`${targetSizeEn} ${drink.canonical}`, { allowColaRegular: true })
          const updOut = applyKoreTool(
            ctx.order,
            ctx.menu,
            'update_item',
            { line_id: lastLine.lineId, item_name: targetName, quantity: 1, notes: iceNote || lastLine.notes || '' },
            ctx.buildToolOpts(`${targetName} ${targetSizeEn === 'Large' ? 'grande' : 'mediana'}`)
          )
          if (updOut.result.ok) {
            ctx.order = updOut.state
            ctx.pending = null
            ctx.hadCorrectionOrEditInSession = true
            toolsExecuted.push(`update_item(${lastLine.lineId}->1x ${targetName})`)
            toolsExecuted.push('guard:fast_path_drink_single_total_replace')
            const updatedLine = ctx.order.lines.find((l) => l.lineId === lastLine.lineId)
            const spoken = formatKoreSpokenOrderReadback(
              { ...ctx.order, lines: updatedLine ? [updatedLine] : [] },
              { lang: ctx.lang, includeTotal: false }
            ).itemsReadback
            const ack = ctx.nextAck(ctx.lang)
            return {
              reply:
                ctx.lang === 'en'
                  ? `${ack}, I updated that to ${spoken} total. ${ctx.nextTailPrompt()}`
                  : `${ack}, lo dejamos en ${spoken} en total. ${ctx.nextTailPrompt()}`,
            }
          }
        }
        if (
          isRecentSameDrink &&
          lastLine &&
          qty === 1 &&
          sameSizeOrUnspecified &&
          !EXPLICIT_ANOTHER_DRINK_RE.test(strippedForSingle) &&
          !hasSingleCapInTurn
        ) {
          ctx.pending = {
            kind: 'drink_size',
            rawDishName: drink.canonical,
            quantity: 1,
            lineId: lastLine.lineId,
            notes: iceNote || '',
            askedAtMs: Date.now(),
          }
          toolsExecuted.push(`clarify:repeat_recent_drink(${lastLine.lineId})`)
          const existingSpoken = formatKoreSpokenOrderReadback(
            { ...ctx.order, lines: [lastLine] },
            { lang: ctx.lang, includeTotal: false }
          ).itemsReadback
          const isFemDrink = isSpanishFeminineDrink(drink.canonical)
          const anotherEs = isFemDrink ? 'otra' : 'otro'
          const singleEs = isFemDrink ? 'una sola' : 'uno solo'
          return {
            reply:
              ctx.lang === 'en'
                ? lastLine.quantity >= 2
                  ? `You already have ${existingSpoken}. Would you like to add another one, or change it to just one?`
                  : `You already have ${existingSpoken}. Would you like to add another one, or keep it as just one?`
                : lastLine.quantity >= 2
                  ? `Ya lleva ${existingSpoken}. ¿Quiere agregar ${anotherEs} aparte o dejarlo en ${singleEs}?`
                  : `Ya lleva ${existingSpoken}. ¿Quiere agregar ${anotherEs} aparte o dejarlo así?`,
          }
        }
        if (hasExplicitSize) {
          const isLg = /^Large\s+/i.test(normalizedDrink)
          return tryCommitFastItem(
            normalizedDrink,
            [],
            iceNote || '',
            `${customerText} ${isLg ? 'grande' : 'mediana'}`
          )
        }
        // Bebida fría sin tamaño (o "Coca regular" en Turno 1) -> preguntar tamaño en 0 ms preservando iceNote!
        ctx.pending = {
          kind: 'drink_size',
          rawDishName: drink.canonical,
          quantity: qty,
          notes: iceNote || '',
          askedAtMs: Date.now(),
        }
        return {
          reply: formatDrinkSizeQuestion(drink.canonical, qty, ctx.lang),
          clipKey: pickDrinkSizeClipKey(drink.canonical, qty, ctx.lang),
        }
      }
    }

    // 3) Burritos / Super Nachos sin carne & Quesadilla/Mulita de "solo queso" (Órdenes #719, #724, v1.7.0 §D.4 — 0 preguntas!)
    const matchedMeats = findUnavailableMeatsInText(body).length === 0 ? extractCanonicalMeats(body) : []
    const hasSuperWord = /\b(?:supers?|supreme|suprem[ao]s?)\b/i.test(body)
    const hasRegularWord = /\b(?:regular(?:es)?|normal(?:es)?|sencill[ao]s?)\b/i.test(body)
    const hasGuacWord = /\b(?:guacamole|guac|aguacate|avocado)\b/i.test(body) && !/\b(?:sin|no|without)\s+(?:guacamole|guac|aguacate|avocado)\b/i.test(body)
    const hasCreamWord = /\b(?:crema|sour\s*cream)\b/i.test(body) && !/\b(?:sin|no|without)\s+(?:crema|sour\s*cream)\b/i.test(body)
    const hasCheeseWord = /\b(?:queso|cheese)\b/i.test(body) && !/\b(?:sin|no|without)\s+(?:queso|cheese)\b/i.test(body)
    const hasRiceWord = /\b(?:arroz|rice)\b/i.test(body) && !/\b(?:sin|no|without)\s+(?:arroz|rice)\b/i.test(body)
    const hasBeansWord = /\b(?:frijol(?:es)?|beans?)\b/i.test(body) && !/\b(?:sin|no|without)\s+(?:frijol(?:es)?|beans?)\b/i.test(body)

    const hasNoMeatCue = /\b(?:no\s+meat|without\s+meat|sin\s+carne|nada\s+de\s+carne|meatless)\b/i.test(body)
    const bodyWithoutNoMeat = body.replace(/\b(?:no\s+meat|without\s+meat|sin\s+carne|nada\s+de\s+carne|meatless)\b/gi, ' ')
    const hasNonMeatlessProteinOrSpecial =
      /\b(?:jamon|ham|salchicha|sausage|wiener|milanesa|tocino|bacon|carne|meat|vegetariano|veggie|papa|potato|chicharron|camaron|shrimp|pescado|fish|chile\s+relleno)\b/i.test(
        bodyWithoutNoMeat
      )
    if (matchedMeats.length === 0 && hasNoMeatCue && !hasNonMeatlessProteinOrSpecial && /\bnachos?\b/i.test(bodyWithoutNoMeat)) {
      const { mods: explicitNoMeatMods, remaining: noMeatRem } = extractExplicitModifiers(bodyWithoutNoMeat)
      const cleanNoMeatRem = noMeatRem
        .replace(/\b(?:super|supreme|suprem[ao]s?|regular|regulares|normal|normales|sencill[ao]s?|nachos?|a|an|un|una|unos|unas|de|of|with|con)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (!cleanNoMeatRem) {
        const nachoMods = explicitNoMeatMods.some((m) => /queso\s+on\s+the\s+(?:chips|side)/i.test(m))
          ? explicitNoMeatMods
          : [...explicitNoMeatMods, 'Queso on the chips']
        const res = tryCommitFastItem('Super Nachos No Carne', nachoMods, '', customerText)
        if (res) return res
      }
    }
    if (matchedMeats.length === 0 && hasNoMeatCue && !hasNonMeatlessProteinOrSpecial && /\bburritos?\b/i.test(bodyWithoutNoMeat)) {
      const { mods: explicitNoMeatMods, remaining: noMeatRem } = extractExplicitModifiers(bodyWithoutNoMeat)
      const cleanNoMeatRem = noMeatRem
        .replace(/\b(?:super|supreme|suprem[ao]s?|regular|regulares|normal|normales|sencill[ao]s?|burritos?|a|an|un|una|de|of|with|con)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (!cleanNoMeatRem) {
        const superBrcSku = ctx.findMenuItem('Super Burrito Beans/Rice/Cheese')
          ? 'Super Burrito Beans/Rice/Cheese'
          : 'Super Burrito Vegetariano'
        const targetNoMeatSku = hasSuperWord ? superBrcSku : 'Burrito Beans/Cheese/Rice'
        const res = tryCommitFastItem(targetNoMeatSku, explicitNoMeatMods, '', `${customerText} ${hasSuperWord ? 'super' : 'regular'}`)
        if (res) return res
      }
    }
    if (matchedMeats.length === 0 && !hasSuperWord && !hasGuacWord && !hasNonMeatlessProteinOrSpecial) {
      const { mods: explicitMods, remaining: modRemaining } = extractExplicitModifiers(body)
      const meatlessResidue = modRemaining
        .replace(
          /\b(?:burritos?|quesadillas?|mulitas?|arroz|rice|frijol(?:es)?|beans?|queso|cheese|crema|sour\s*cream|solo|solamente|puro|pura|just|only|plain|regular|regulares|normal|normales|sencill[ao]s?|a|an|un|una|de|of|with|con|y|e|and)\b/gi,
          ' '
        )
        .replace(/\s+/g, ' ')
        .trim()
      if (!meatlessResidue && /\bburritos?\b/i.test(body) && (hasBeansWord || hasRiceWord)) {
        const extraMods = [...explicitMods]
        let targetSku: string | null = null
        if (hasBeansWord && hasRiceWord && hasCheeseWord) {
          targetSku = 'Burrito Beans/Cheese/Rice'
          if (hasCreamWord && !extraMods.includes('Sour Cream')) extraMods.push('Sour Cream')
        } else if (hasBeansWord && hasRiceWord && !hasCreamWord) {
          targetSku = 'Burrito Rice/Beans'
        } else if (hasBeansWord && hasCheeseWord && !hasCreamWord) {
          targetSku = 'Burrito Beans/Cheese'
        } else if (hasBeansWord && !hasRiceWord && !hasCheeseWord && !hasCreamWord) {
          targetSku = 'Burrito Rice/Beans'
          if (!extraMods.includes('No Rice')) extraMods.push('No Rice')
        }
        if (targetSku) {
          const res = tryCommitFastItem(targetSku, extraMods, '', `${customerText} regular`)
          if (res) return res
        }
      }
      // v1.6.38 (P1-4 #213): "una quesadilla regular" / "a regular quesadilla" / "quesadilla sencilla" sin carne -> Quesadilla Queso ($5.49, jamás heredar carne del platillo previo!)
      const hasPlainRegularQuesadillaCue = /\b(?:regular|regulares|normal|normales|sencill[ao]s?|plain)\b/i.test(body)
      const isAdditiveQuesadilla =
        /^(?:y|and|plus)\s+/i.test(norm) || /\b(?:tambien|also)\b/i.test(norm) || ADDITIVE_QTY_CUE_RE.test(norm)
      const isDownwardFixOnRecentMeatQuesadilla =
        !isAdditiveQuesadilla &&
        !hasCheeseWord &&
        ctx.order.lines.some((l) => {
          const isRecent =
            (ctx.lastTurnAddedLineIds.size > 0 &&
              Date.now() - ctx.lastTurnAddedAtMs <= 30_000 &&
              ctx.lastTurnAddedLineIds.has(l.lineId)) ||
            (l.lineId === ctx.lastAddedLineId && Date.now() - ctx.lastAddedAtMs <= 30_000)
          return (
            isRecent &&
            (l.subOrder ?? 1) === (ctx.activeSubOrder ?? 1) &&
            /\bquesadillas?\b/i.test(l.name) &&
            !/\bqueso\b/i.test(l.name) &&
            l.quantity > qty
          )
        })
      if (
        !meatlessResidue &&
        /\bquesadillas?\b/i.test(body) &&
        (hasCheeseWord || (hasPlainRegularQuesadillaCue && !isDownwardFixOnRecentMeatQuesadilla)) &&
        !hasCreamWord &&
        !hasBeansWord &&
        !hasRiceWord
      ) {
        const res = tryCommitFastItem('Quesadilla Queso', explicitMods, '', `${customerText} regular`)
        if (res) return res
      }
      if (!meatlessResidue && /\bmulitas?\b/i.test(body) && hasCheeseWord && !hasCreamWord && !hasBeansWord && !hasRiceWord) {
        const res = tryCommitFastItem('Mulita Queso', explicitMods, '', `${customerText} regular`)
        if (res) return res
      }
    }

    // 4) Torta Cubana y Torta Milanesa simples (ES/EN: "torta cubana", "cubana torta", "torta de milanesa", "milanesa torta" — Fix v1.6.33 #1001)
    if (/(?:\btortas?\s+(?:de\s+)?cubanas?|\bcubanas?\s+tortas?)\b/i.test(body) && matchedMeats.length === 0) {
      const { mods, remaining } = extractExplicitModifiers(
        body.replace(/(?:\btortas?\s+(?:de\s+)?cubanas?|\bcubanas?\s+tortas?)\b/i, ' ')
      )
      if (!remaining) {
        const res = tryCommitFastItem('Torta Cubana', mods, '', customerText)
        if (res) return res
      }
    }
    if (/(?:\btortas?\s+(?:de\s+)?milanesas?|\bmilanesas?\s+tortas?)\b/i.test(body) && matchedMeats.length === 0) {
      const { mods, remaining } = extractExplicitModifiers(
        body.replace(/(?:\btortas?\s+(?:de\s+)?milanesas?|\bmilanesas?\s+tortas?)\b/i, ' ')
      )
      if (!remaining) {
        const res = tryCommitFastItem('Torta Milanesa', mods, '', customerText)
        if (res) return res
      }
    }
    // 4a2) v1.7.0 (§D.4, #163 #30): "torta de huevo (con queso)" / "egg and cheese torta" -> Torta de Huevo (+ Jack Cheese +$1.99 si pidió queso; jamás res!)
    if (/\b(?:tortas?\s+(?:de\s+)?huevos?|egg\s+(?:and\s+cheese\s+)?tortas?)\b/i.test(body) && matchedMeats.length === 0) {
      const wantsEggTortaCheese =
        /\b(?:(?:con|with|y|and|add|extra)\s+(?:jack\s+)?(?:queso|cheese)|egg\s+and\s+cheese)\b/i.test(body) &&
        !/\b(?:sin|no|without)\s+(?:jack\s+)?(?:queso|cheese)\b/i.test(body)
      const { mods, remaining } = extractExplicitModifiers(
        body
          .replace(/\b(?:tortas?\s+(?:de\s+)?huevos?|egg\s+(?:and\s+cheese\s+)?tortas?)\b/gi, ' ')
          .replace(/\b(?:(?:con|with|y|and|add)\s+)?(?:jack\s+)?(?:queso|cheese)\b/gi, ' ')
      )
      if (!remaining) {
        const eggTortaMods = wantsEggTortaCheese && !mods.includes('Jack Cheese') ? [...mods, 'Jack Cheese'] : mods
        const res = tryCommitFastItem(
          'Torta de Huevo',
          eggTortaMods,
          '',
          wantsEggTortaCheese ? `${customerText} extra jack cheese` : customerText
        )
        if (res) return res
      }
    }
    // 4a3) v1.7.0 (§D.2, #153 #6): Fast-path 0 ms para "una orden de arroz" ($2.49) / "dos órdenes (chicas) de frijoles" ($2.49)
    if (
      matchedMeats.length === 0 &&
      /\b(?:[oó]rden(?:es)?|orders?|sides?|porci[oó]n(?:es)?)\b/i.test(body) &&
      (hasRiceWord !== hasBeansWord) &&
      !hasCheeseWord &&
      !hasGuacWord &&
      !hasCreamWord &&
      !/\b(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|plates?|pan|tortillas?)\b/i.test(body)
    ) {
      const sideRbResidue = body
        .replace(
          /\b(?:[oó]rden(?:es)?|orders?|sides?|porci[oó]n(?:es)?|chica?s?|pequen[ao]s?|regular(?:es)?|normal(?:es)?|grandes?|small|medium|large|de|of|arroz|rice|frijol(?:es)?|beans?|refrit[oa]s?|refried|un|una|unos|unas|a|an)\b/gi,
          ' '
        )
        .replace(/\s+/g, ' ')
        .trim()
      if (!sideRbResidue) {
        const sideSku = hasRiceWord ? 'Rice' : 'Beans'
        const res = tryCommitFastItem(sideSku, [], '', customerText)
        if (res) return res
      }
    }

    // 4b) Platillo simple que requiere carne sin carne especificada ("dos mulitas", "four super burritos", "un taco") -> 0 ms!
    if (
      matchedMeats.length === 0 &&
      !hasNonMeatlessProteinOrSpecial &&
      !hasCheeseWord &&
      !hasBeansWord &&
      !hasRiceWord &&
      !hasGuacWord &&
      !hasCreamWord &&
      findUnavailableMeatsInText(body).length === 0
    ) {
      const bareDishMap: ReadonlyArray<{ re: RegExp; canonical: string; supportsSuper?: boolean }> = [
        { re: /\btacos?\b/i, canonical: 'Taco' },
        { re: /\btortas?\b/i, canonical: 'Torta' },
        { re: /\bsopes?\b/i, canonical: 'Sope' },
        { re: /\bburritos?\b/i, canonical: 'Burrito', supportsSuper: true },
        { re: /\bquesadillas?\b/i, canonical: 'Quesadilla', supportsSuper: true },
        { re: /\bmulitas?\b/i, canonical: 'Mulita', supportsSuper: true },
        { re: /\bnachos?\b/i, canonical: 'Super Nachos' },
      ]
      const bareHits = bareDishMap.filter((d) => d.re.test(body))
      if (bareHits.length === 1) {
        const bareDish = bareHits[0]
        const residue = body
          .replace(bareDish.re, ' ')
          .replace(/\b(?:super|supreme|suprem[ao]|regular|normal|sencill[ao]|de|of|a|an|un|una|unos|unas)\b/gi, ' ')
          .replace(/\s+/g, ' ')
          .trim()
        if (!residue) {
          // Fix Orden #816 (v1.5.5) + Orden #679 (v1.6.8): si recientemente se agregó este mismo platillo y el cliente
          // corrige cantidad sin conector aditivo ("una mulita" 2->1, o "cinco tacos" tras fallo "dos cinco" 4->5),
          // ajustar la línea existente preservando carne y notas en vez de abrir otra línea y sumar 4+5=9!
          const isAdditiveBareDish =
            /^(?:y|and|plus)\s+/i.test(norm) || /\b(?:tambien|also)\b/i.test(norm) || ADDITIVE_QTY_CUE_RE.test(norm)
          const hasExplicitNumInBare = /\b(?:\d+|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)\b/i.test(norm)
          const nowMs = Date.now()
          const hasRecentTurnLines = ctx.lastTurnAddedLineIds.size > 0 && nowMs - ctx.lastTurnAddedAtMs <= 30_000
          const hasRecentFallbackLine = Boolean(ctx.lastAddedLineId && nowMs - ctx.lastAddedAtMs <= 30_000)
          const recentFailedTurn = ctx.lastFailedTurnAtMs > 0 && nowMs - ctx.lastFailedTurnAtMs <= 15_000
          const explicitQtyCorrectionCue =
            /\b(?:no|mejor|son|nomas|no\s+mas|solo|solamente|only|actually|make\s+it|cambiar)\b/i.test(norm)
          if (!isAdditiveBareDish && hasExplicitNumInBare && (hasRecentTurnLines || hasRecentFallbackLine)) {
            const matchingRecentDishLines = ctx.order.lines.filter((l) => {
              const isRecentLine = hasRecentTurnLines
                ? ctx.lastTurnAddedLineIds.has(l.lineId)
                : l.lineId === ctx.lastAddedLineId
              const qtyMatch =
                l.quantity > qty ||
                (qty > l.quantity && qty <= l.quantity + 3 && (recentFailedTurn || explicitQtyCorrectionCue))
              return (
                isRecentLine &&
                (l.subOrder ?? 1) === (ctx.activeSubOrder ?? 1) &&
                bareDish.re.test(l.name) &&
                qtyMatch
              )
            })
            if (matchingRecentDishLines.length === 1) {
              const fixLine = matchingRecentDishLines[0]
              const updOut = applyKoreTool(
                ctx.order,
                ctx.menu,
                'update_item',
                { line_id: fixLine.lineId, quantity: qty },
                ctx.buildToolOpts(customerText)
              )
              if (updOut.result.ok) {
                ctx.order = updOut.state
                ctx.hadCorrectionOrEditInSession = true
                ctx.lastAddedAtMs = Date.now()
                toolsExecuted.push(`update_item:fast_qty_fix(${fixLine.lineId}:${fixLine.quantity}->${qty}x ${fixLine.name})`)
                const updLine = ctx.order.lines.find((l) => l.lineId === fixLine.lineId)
                const spoken = formatKoreSpokenOrderReadback(
                  { ...ctx.order, lines: updLine ? [updLine] : [] },
                  { lang: ctx.lang, includeTotal: false }
                ).itemsReadback
                const reply =
                  ctx.lang === 'en'
                    ? `Got it, I updated that to ${spoken}. ${ctx.nextTailPrompt()}`
                    : `Muy bien, lo ajusté a ${spoken}. ${ctx.nextTailPrompt()}`
                return { reply }
              }
            }
            // v1.6.37 (SH-7): si el turno previo agregó N piezas combinadas de esa familia (ej. 1x Taco Lengua + 1x Taco Cabeza = 2)
            // y el cliente confirma "dos tacos", reafirmar en 0 ms sin abrir pending='meat' para otros 2 tacos.
            const recentSameFamilyAll = ctx.order.lines.filter((l) => {
              const isRecentLine = hasRecentTurnLines
                ? ctx.lastTurnAddedLineIds.has(l.lineId)
                : l.lineId === ctx.lastAddedLineId
              return isRecentLine && (l.subOrder ?? 1) === (ctx.activeSubOrder ?? 1) && bareDish.re.test(l.name)
            })
            const recentCombinedQty = recentSameFamilyAll.reduce((s, l) => s + l.quantity, 0)
            if (recentSameFamilyAll.length >= 2 && recentCombinedQty === qty) {
              toolsExecuted.push(`reaffirm:multi_meat_same_qty(${qty}x ${bareDish.canonical})`)
              const spoken = formatKoreSpokenOrderReadback(
                { ...ctx.order, lines: recentSameFamilyAll },
                { lang: ctx.lang, includeTotal: false }
              ).itemsReadback
              return { reply: `${ctx.ackForLines(recentSameFamilyAll, ctx.lang)}, ${spoken}. ${ctx.nextTailPrompt()}` }
            }
          }
          // v1.6.39 (P1-1 #580): antes de abrir pending='meat' para un 2.º platillo, verificar si es corrección de familia ("Pues... ¡Mulitas!", "Mulitas") sobre el platillo recién agregado!
          const swappedFamily = trySwapRecentDishFamilyFastImpl(ctx, customerText, norm, toolsExecuted)
          if (swappedFamily) return swappedFamily
          const rawDishName =
            hasSuperWord && bareDish.supportsSuper ? `Super ${bareDish.canonical}` : bareDish.canonical
          ctx.pending = {
            kind: 'meat',
            rawDishName,
            quantity: qty,
            ...(hasRegularWord && bareDish.supportsSuper ? { tier: 'regular' } : hasSuperWord && bareDish.supportsSuper ? { tier: 'super' } : {}),
            askedAtMs: Date.now(),
          }
          return {
            reply: ctx.lang === 'en' ? 'Sure, which meat would you like?' : 'Claro, ¿de qué carne le gustaría?',
            clipKey: ctx.lang === 'en' ? 'ask_meat_en' : 'ask_meat_es',
          }
        }
      }
    }

    // 5) 1 platillo simple con 1 sola carne explícita (Taco / Torta / Sope / Burrito / Quesadilla / Mulita)
    if (matchedMeats.length === 1) {
      const meatLabel = matchedMeats[0]
      const dishMap: ReadonlyArray<{ re: RegExp; canonical: string; family?: 'burrito' | 'quesadilla' | 'mulita' }> = [
        { re: /\btacos?\b/i, canonical: 'Taco' },
        { re: /\btortas?\b/i, canonical: 'Torta' },
        { re: /\bsopes?\b/i, canonical: 'Sope' },
        { re: /\bburritos?\b/i, canonical: 'Burrito', family: 'burrito' },
        { re: /\bquesadillas?\b/i, canonical: 'Quesadilla', family: 'quesadilla' },
        { re: /\bmulitas?\b/i, canonical: 'Mulita', family: 'mulita' },
        { re: /\bnachos?\b/i, canonical: 'Super Nachos' },
        { re: /\b(?:platos?|plates?)\b/i, canonical: 'Plato' },
      ]
      const matchedDishes = dishMap.filter((d) => d.re.test(body))
      if (matchedDishes.length === 1) {
        const dish = matchedDishes[0]
        const inlineCornTortRe = /\b(?:(?:en|con|in|on|with)\s+)?(?:(?:a|an|una)\s+)?(?:tortillas?\s+de\s+maiz|corn\s+tortillas?|(?:en|de)\s+maiz)\b/gi
        const inlineFlourTortRe = /\b(?:(?:en|con|in|on|with)\s+)?(?:(?:a|an|una)\s+)?(?:tortillas?\s+de\s+harina|flour\s+tortillas?|(?:en|de)\s+harina)\b/gi
        const inlineNoTortRe = /\b(?:sin|no|without)\s+tortillas?\b/gi
        const wantsInlineCorn = inlineCornTortRe.test(body)
        const wantsInlineFlour = inlineFlourTortRe.test(body)
        const wantsInlineNoTort = inlineNoTortRe.test(body)
        const hasConTodoWithSalsa =
          /\b(?:con\s+todo|with\s+everything|everything)\b/i.test(body) &&
          /\b(?:salsa\s+(?:verde|roja)|(?:green|red)\s+(?:salsa|sauce))\b/i.test(body)
        const bodyWithoutDishAndMeat = body
          .replace(dish.re, ' ')
          .replace(/\b(?:carne\s+asada|carne\s+de\s+res|de\s+res|al\s+pastor|adobada|asada|pastor|pollo|chicken|beef\s+head|cabeza|beef\s+tongue|tongue|lengua|buche|chorizo|carnitas|steak|res)\b/gi, ' ')
          .replace(inlineNoTortRe, ' ')
          .replace(inlineCornTortRe, ' ')
          .replace(inlineFlourTortRe, ' ')
          .replace(hasConTodoWithSalsa ? /\b(?:con\s+todo|with\s+everything|everything)\b/gi : /$^/, ' ')
          .replace(/\b(?:supers?|supreme|suprem[ao]s?|regular(?:es)?|normal(?:es)?|sencill[ao]s?|plain|de|of|with|con|beef|pork)\b/gi, ' ')
        const { mods: rawExtractedMods, remaining } = extractExplicitModifiers(bodyWithoutDishAndMeat)
        if (!remaining) {
          const baseName = `${dish.canonical} ${meatLabel}`
          let mods = [...rawExtractedMods]
          let itemNotes = ''
          if (mods.includes('Light Jack Cheese')) {
            mods = mods.filter((m) => m !== 'Light Jack Cheese')
            if (!mods.includes('Jack Cheese')) mods.push('Jack Cheese')
            itemNotes = ctx.lang === 'en' ? 'Light cheese' : 'Poco queso'
          }
          if (hasConTodoWithSalsa && !mods.includes('Onions & Cilantro')) {
            mods.unshift('Onions & Cilantro')
          }
          if (dish.canonical === 'Plato') {
            const tortMod = wantsInlineNoTort
              ? 'No Tortillas'
              : wantsInlineCorn && wantsInlineFlour
                ? 'Half Flour/Corn'
                : wantsInlineCorn
                  ? 'Corn Tortilla'
                  : wantsInlineFlour
                    ? 'Flour Tortilla'
                    : null
            if (!tortMod) {
              ctx.pending = {
                kind: 'tortilla',
                rawDishName: baseName,
                quantity: qty,
                modifiers: mods,
                notes: itemNotes,
                askedAtMs: Date.now(),
              }
              return {
                reply:
                  ctx.lang === 'en'
                    ? 'Would you like corn or flour tortillas with your plate?'
                    : '¿Su plato lo prefiere con tortillas de maíz o de harina?',
              }
            }
            mods.push(tortMod)
          } else if (dish.canonical === 'Quesadilla' && wantsInlineCorn && !wantsInlineFlour) {
            itemNotes = [itemNotes, ctx.lang === 'en' ? 'Corn tortilla' : 'Tortilla de maíz'].filter(Boolean).join(' — ')
          } else if ((wantsInlineCorn || wantsInlineFlour || wantsInlineNoTort) && dish.canonical !== 'Burrito') {
            return null
          }
          if (!dish.family) {
            const finalDishMods =
              dish.canonical === 'Super Nachos' && !mods.some((m) => /queso\s+on\s+the\s+(?:chips|side)/i.test(m))
                ? [...mods, 'Queso on the chips']
                : mods
            return tryCommitFastItem(baseName, finalDishMods, itemNotes, customerText)
          }
          // Familia Burrito / Quesadilla / Mulita CON CARNE -> Opción 2 híbrida + v1.6.56 Opción A ("sin crema/aguacate/queso" -> Super)!
          const inheritedTier = ctx.sessionMeatTierByFamily.get(dish.family)
          const inferredSuperFromExcl =
            !hasSuperWord && !hasRegularWord && inferSuperFromExcludedSuperOnlyMod(baseName, mods, customerText)
          const chosenTier: 'super' | 'regular' | null = hasSuperWord
            ? 'super'
            : hasRegularWord
              ? 'regular'
              : inferredSuperFromExcl
                ? 'super'
                : inheritedTier ?? null
          if (!chosenTier && !ctx.autoDefaultRegular && ctx.itemHasSuperCounterpart(baseName)) {
            ctx.pending = {
              kind: 'tier',
              rawDishName: baseName,
              quantity: qty,
              meat: meatLabel,
              modifiers: mods,
              notes: itemNotes,
              tierAskCount: 1,
              askedAtMs: Date.now(),
            }
            return {
              reply: formatRegularOrSuperQuestion(baseName, qty, ctx.lang),
              clipKey: pickTierClipKey(baseName, qty, ctx.lang),
            }
          }
          const finalTier = chosenTier || 'regular'
          const targetName = finalTier === 'super' ? `Super ${baseName}` : baseName
          return tryCommitFastItem(targetName, mods, itemNotes, `${customerText} ${finalTier}`, true)
        }
      }
    }

    // 6) v1.6.14 (#1215): fast-path 0 ms para "pan con frijoles" -> Pan Tostado con Fri/Que ($3.39)
    if (
      /\bpan(?:\s+tostado)?\b/i.test(body) &&
      /\b(?:frijol(?:es)?|beans?|queso|cheese)\b/i.test(body) &&
      matchedMeats.length === 0 &&
      !/\b(?:torta|burrito|quesadilla|mulita|taco|sope|nacho|huevo|egg|arroz|rice|y\s+un|and\s+a)\b/i.test(body)
    ) {
      const panResidue = body
        .replace(
          /\b(?:pan|tostado|con|with|frijol(?:es)?|beans?|queso|cheese|y|and|un|una|a|an|por\s+favor|please)\b/gi,
          ' '
        )
        .replace(/\s+/g, ' ')
        .trim()
      if (!panResidue) {
        const res = tryCommitFastItem('Pan Tostado con Fri/Que', [], '', customerText)
        if (res) return res
      }
    }

    // 7) v1.6.14 (#1215): fast-path 0 ms para "side/size/orden de <carne>" -> Side Order Carne con carne en notes ($5.59)
    if (
      matchedMeats.length === 1 &&
      /\b(?:side|size|orden|porcion)\b/i.test(body) &&
      !/\b(?:taco|burrito|quesadilla|mulita|torta|sope|nacho|plato|plate|arroz|rice|frijol|bean|queso|cheese|guac|crema|cream|y\s+un|and\s+a)\b/i.test(
        body
      )
    ) {
      const sideMeatResidue = body
        .replace(
          /\b(?:es|is|it'?s|un|una|el|la|a|an|side|size|orden|porcion|carne|de|of|with|con|carne\s+asada|al\s+pastor|asada|pastor|adobada|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|steak|por\s+favor|please)\b/gi,
          ' '
        )
        .replace(/\s+/g, ' ')
        .trim()
      if (!sideMeatResidue) {
        const res = tryCommitFastItem('Side Order Carne', [], matchedMeats[0], customerText)
        if (res) return res
      }
    }

    // 8) v1.6.37 (SH-9): Fast-Path data-driven 0 ms para SKUs autónomos dados de alta en Toast POS
    // (ej. nuevos postres o artículos de tamaño único sin grupos requeridos ni contraparte Super).
    if (matchedMeats.length === 0 && !hasSuperWord && !hasRegularWord) {
      const cleanBody = body
        .replace(/\b(?:un|una|unos|unas|el|la|los|las|a|an|some|de|of|por\s+favor|please)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (cleanBody.length >= 3) {
        const cleanStem = cleanBody.replace(/(?:es|s)$/i, '')
        const candidates = ctx.menu.filter((it) => {
          if (ANY_DRINK_LINE_RE.test(it.name) || ctx.itemHasSuperCounterpart(it.name)) return false
          if (it.modifierGroups.some((g) => g.required)) return false
          const itNorm = normalizeKoreText(it.name)
          if (!itNorm || /\(cortesia\)|separator|side\s+order/i.test(itNorm)) return false
          const itStem = itNorm.replace(/(?:es|s)$/i, '')
          return itNorm === cleanBody || (cleanStem.length >= 3 && itStem === cleanStem)
        })
        if (candidates.length === 1) {
          const res = tryCommitFastItem(candidates[0].name, [], '', customerText)
          if (res) return res
        }
      }
    }

    return null
  }

const MIX_FLAVOR_MATCHERS: ReadonlyArray<{ sku: string; labelEs: string; labelEn: string; re: RegExp; isCola?: boolean }> = [
  { sku: 'Coke Zero', labelEs: 'Coke Zero', labelEn: 'Coke Zero', re: /\b(?:coke\s+zero|coca\s+zero|zero\s+coke)\b/i, isCola: true },
  { sku: 'Diet Coke', labelEs: 'Diet Coke', labelEn: 'Diet Coke', re: /\b(?:diet\s+cokes?|coca\s+de\s+dieta|coca\s+light)\b/i, isCola: true },
  { sku: 'Horchata', labelEs: 'Horchata', labelEn: 'horchata', re: /\bhorchatas?\b/i },
  { sku: 'Jamaica', labelEs: 'Jamaica', labelEn: 'jamaica', re: /\b(?:jamaicas?|hibiscus)\b/i },
  { sku: 'Piña', labelEs: 'Piña', labelEn: 'pineapple', re: /\b(?:pi[ñn]as?|pina|pineapples?)\b/i },
  { sku: 'Tamarindo', labelEs: 'Tamarindo', labelEn: 'tamarind', re: /\b(?:tamarindos?|tamarinds?)\b/i },
  { sku: 'Iced Tea', labelEs: 'Iced Tea', labelEn: 'iced tea', re: /\b(?:iced\s+teas?|te\s+helados?|t[eé]|tea)\b/i },
  { sku: 'Lemonade', labelEs: 'Limonada', labelEn: 'lemonade', re: /\b(?:lemonades?|limonadas?)\b/i },
  { sku: 'Coke', labelEs: 'Coca-Cola', labelEn: 'Coke', re: /\b(?:cocas?(?:\s*colas?)?|cokes?)\b/i, isCola: true },
  { sku: 'Sprite', labelEs: 'Sprite', labelEn: 'Sprite', re: /\bsprites?\b/i },
  { sku: 'Strawberry Fanta', labelEs: 'Fanta de fresa', labelEn: 'Strawberry Fanta', re: /\b(?:strawberry\s*fanta|fanta\s+(?:de\s+)?(?:fresa|roja))\b/i },
  { sku: 'Orange Fanta', labelEs: 'Fanta de naranja', labelEn: 'Orange Fanta', re: /\b(?:orange\s*fanta|fanta\s+(?:de\s+)?naranja|fantas?)\b/i },
]

/**
 * Fast-Path determinista v1.6.56 (#865 6:41 PM PT): Bebidas mixtas / mitad y mitad ($0.00 extra)
 * Ej.: "half piña and half jamaica large", "mitad horchata y mitad jamaica grande", "medium Arnold Palmer".
 */
export function tryMixedDrinkFastImpl(
  ctx: FastPathsCtx,
  customerText: string,
  norm: string,
  toolsExecuted: string[]
): { reply: string } | null {
  if (!norm || ctx.menu.length === 0) return null
  if (hasBulkDrinkContainer(customerText)) return null
  // Ceder al LLM si hay comida, preguntas de precio/ingredientes, o edición/reemplazo
  if (
    /\b(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|plates?|huevos?|eggs?|flan|cheesecakes?|frijol(?:es)?|beans?|arroz|rice|cafe|coffee|champurrado|cuanto|how\s+much|extra\s+charge|cobran|ingredients?|que\s+lleva|cambia|cambiar|change|quita|quitar|remove|instead|en\s+vez)\b/i.test(
      norm
    )
  ) {
    return null
  }
  const hasArnoldPalmer = /\barnold\s+palmer\b/i.test(norm)
  const hasConFlavorPair =
    /\b(?:horchatas?|jamaicas?|hibiscus|pi[ñn]as?|pina|pineapples?|tamarindos?|tamarinds?|iced\s+teas?|te\s+helados?|lemonades?|limonadas?)\b(?:\s+(?:mediana?s?|medium|med|grandes?|large|lg|regular|normal))?\s+(?:con|with)\s+(?!un[ao]?\b|a\b|an\b|dos\b|two\b|otr[ao]\b|another\b)(?:agua\s+de\s+)?(?:horchatas?|jamaicas?|hibiscus|pi[ñn]as?|pina|pineapples?|tamarindos?|tamarinds?|iced\s+teas?|te\s+helados?|lemonades?|limonadas?)\b/i.test(
      norm
    )
  const hasMixCue =
    hasArnoldPalmer ||
    hasConFlavorPair ||
    /\b(?:mitad|half|50\s*\/?\s*50|mezcl\w*|mix(?:ed)?|combinad[oa])\b/i.test(norm)
  if (!hasMixCue) return null

  let f1: (typeof MIX_FLAVOR_MATCHERS)[number] | null = null
  let f2: (typeof MIX_FLAVOR_MATCHERS)[number] | null = null
  if (hasArnoldPalmer) {
    f1 = MIX_FLAVOR_MATCHERS.find((m) => m.sku === 'Iced Tea')!
    f2 = MIX_FLAVOR_MATCHERS.find((m) => m.sku === 'Lemonade')!
  } else {
    let masked = norm
    const found: Array<{ idx: number; item: (typeof MIX_FLAVOR_MATCHERS)[number] }> = []
    for (const matcher of MIX_FLAVOR_MATCHERS) {
      const m = matcher.re.exec(masked)
      if (m) {
        found.push({ idx: m.index, item: matcher })
        masked = masked.slice(0, m.index) + ' '.repeat(m[0].length) + masked.slice(m.index + m[0].length)
      }
    }
    found.sort((a, b) => a.idx - b.idx)
    if (found.length !== 2 || found[0].item.sku === found[1].item.sku) return null
    f1 = found[0].item
    f2 = found[1].item
  }

  const wantsLarge = /\b(?:grandes?|large|lg|32\s*oz)\b/i.test(norm)
  const hasStrictMed = /\b(?:mediana?s?|medium|med|22\s*oz|chica?s?|pequen[ao]s?|small)\b/i.test(norm)
  const hasNonColaRegular =
    !f1.isCola && !f2.isCola && /\b(?:regular|normal)\b/i.test(norm)
  const wantsMedium = hasStrictMed || hasNonColaRegular
  // Si menciona AMBOS tamaños ("a medium X and a large half Y half Z"), ceder al LLM para no fusionar 2 bebidas distintas.
  if (wantsLarge && wantsMedium) return null

  const qtyHit = /(?:^|\s)(\d{1,2}|dos|tres|cuatro|cinco|two|three|four|five)\s+(?:large|medium|grande|mediana|drink|bebida|agua|arnold|half|mitad)/i.exec(norm)
  const qty = qtyHit ? NUMBER_WORD_MAP[qtyHit[1].toLowerCase()] ?? (Number.parseInt(qtyHit[1], 10) || 1) : 1
  const iceNote = extractIceNote(customerText)
  const mixNote = `Mitad ${f1.sku} / Mitad ${f2.sku}`
  const fullNotes = [mixNote, iceNote].filter(Boolean).join(' — ')

  if (!wantsLarge && !wantsMedium) {
    ctx.pending = {
      kind: 'drink_size',
      rawDishName: f1.sku,
      quantity: qty,
      modifiers: [],
      notes: fullNotes,
      askedAtMs: Date.now(),
    }
    toolsExecuted.push(`clarify:mixed_drink_size(${f1.sku}/${f2.sku})`)
    const reply =
      ctx.lang === 'en'
        ? `Sure, we can make that half ${f1.labelEn} and half ${f2.labelEn}. Medium or Large?`
        : `¡Claro! Se la preparamos mitad ${f1.labelEs} y mitad ${f2.labelEs}. ¿La prefiere mediana o grande?`
    return { reply }
  }

  const sizeEn = wantsLarge ? 'Large' : 'Medium'
  const candidates = [f1, f2]
  for (const primary of candidates) {
    const skuName = normalizeDrinkItemName(`${sizeEn} ${primary.sku}`, { allowColaRegular: true })
    const out = applyKoreTool(
      ctx.order,
      ctx.menu,
      'add_item',
      { item_name: skuName, quantity: qty, modifiers: [], notes: fullNotes },
      ctx.buildToolOpts(`${customerText} ${skuName}`)
    )
    if (out.result.ok) {
      ctx.order = out.state
      const addedLine = ctx.order.lines[ctx.order.lines.length - 1]
      if (addedLine) {
        ctx.lastAddedLineId = addedLine.lineId
        ctx.lastAddedAtMs = Date.now()
      }
      toolsExecuted.push(`add_item:mixed_drink(${qty}x ${skuName} [${mixNote}])`)
      const spoken = formatKoreSpokenOrderReadback(
        { ...ctx.order, lines: addedLine ? [addedLine] : [] },
        { lang: ctx.lang, includeTotal: false }
      ).itemsReadback
      const reply = `${ctx.nextAck(ctx.lang)}, ${spoken}. ${ctx.nextTailPrompt()}`
      return { reply }
    }
  }
  return null
}
