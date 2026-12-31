/**
 * @module services/kore-native/engine/pending-resolver
 * @description Resolución determinista (`0 ms`) de aclaraciones pendientes (`drink_size`, `drink_flavor`,
 *   `meat`, `dish_for_meat`, `tortilla`, `salsa_color`, `tier`, `high_qty`, `sopes_confirm`, `burrito_confirm`,
 *   `coffee_type`, `coffee_condiments`) para `TEG-KoreNative` (Tacos Gavilan).
 *
 * @businessRules
 * - `P5` (`v1.5.9`): `"No."` aislado en `pending='tier'` aclara Regular vs quitar sin descartar el platillo.
 * - `M9/M10` (`#1191 v1.5.9`): cantidad en respuesta de carne admite `1..999` (incluye `uno`/`one`/`1` y `>50`).
 * - Totales de cierre anclados a `ctx.getSessionNow()` y `applyTacoTuesday: true`.
 *
 * @dataFlow
 * - Invocado por `KoreOrderBrain.tryResolvePendingFast` con un contexto tipado `PendingResolverCtx`.
 *
 * @notes
 * - `v1.6.0`: cero `[Orden N]` en `notes`, soporte `advanceSubOrderAndReply` en `alsoDone` y flag `autoDefaultRegular`.
 * - `v1.6.39`: `P1-1` (`#567`) recorta sufijos de chequeo de audio (`"Beef. Hello?"` -> `"Beef"`) vía `stripPendingTrailingAudioCheck`
 *   antes de evaluar `CUSTOMER_QUESTION_RE` y resuelve sinónimos en inglés (`"Beef"` -> `Asada`, `"Beef head"` -> `Cabeza`,
 *   `"Beef tongue"` -> `Lengua`) en `< 10 ms` fast-path preservando intacto `"Hello?"` aislado.
 * - `v1.6.38`: `P0-3` re-pregunta determinista en `salsa_color` cuando no indican color (`"extra"`, `"salsa"`, `"on the side"`, `#85`);
 *   `P1-3` blindaje `drink_size` contra palabras de carne (`"asada"`, `#1509`); `P1-4` soporte `"no meat"` / `"sin carne"` en `meat`
 *   (`Super Burrito Beans/Rice/Cheese` `$9.49`, `#146`), preservación de `p.quantity` en `dish_for_meat` (`6 -> 6x Taco Asada`, `#156`)
 *   y extracción de `"Poco arroz"` / `"Light rice"` limpiando `[No Rice]` contradictorio (`#243`).
 */

import {
  applyKoreTool,
  computeKoreTotals,
  findUnavailableMeatsInText,
  formatKoreSpokenOrderReadback,
  formatKoreSpokenUsdEs,
  formatKoreUsd,
  type KoreMenuItem,
  type KoreOrderState,
  type KoreToolOptions,
  normalizeKoreText,
} from '../../../lib/drive-thru-kore-order'
import {
  ANY_DRINK_LINE_RE,
  CONFIRM_YES_RE,
  CUSTOMER_QUESTION_RE,
  EXTRA_DISH_ONLY_RE,
  EXTRA_ITEM_IN_REPLY_RE,
  formatUnavailableMeatLabel,
  MODIFIER_IN_REPLY_RE,
  REJECT_PENDING_RE,
  stripPendingTrailingAudioCheck,
} from './asr-normalizer'
import {
  appendNoteUnique,
  CANONICAL_MEAT_LABEL,
  extractCanonicalMeats,
  extractExplicitModifiers,
  extractExplicitQuantityNearDish,
  extractIceNote,
  extractTurnExplicitModifiersForItem,
  getTierFamily,
  inferSuperFromExcludedSuperOnlyMod,
  mergeModifiersUnique,
  normalizeDrinkItemName,
  NUMBER_WORD_MAP,
  stripDrinkSizeWords,
} from './modifier-extractor'
import {
  formatDrinkSizeQuestion,
  formatRegularOrSuperQuestion,
  isSpanishFeminineDish,
  isSpanishFeminineDrink,
  pickDrinkSizeClipKey,
  pickTierClipKey,
} from './spoken-formatter'
import type { KoreLang, PendingClarification } from './types'

export interface PendingResolverCtx {
  order: KoreOrderState
  menu: KoreMenuItem[]
  taxRatePct: number
  lang: KoreLang
  pending: PendingClarification | null
  sessionMeatTierByFamily: Map<'burrito' | 'quesadilla' | 'mulita', 'regular' | 'super'>
  lastAddedLineId: string | null
  lastAddedAtMs: number
  activeSplitOrderIndex: 1 | 2 | 3 | 4 | null
  activeSubOrder?: 1 | 2 | 3 | 4
  autoDefaultRegular: boolean
  hadCorrectionOrEditInSession?: boolean
  offeredClosingUpsell?: boolean
  canAdvanceSubOrder(): boolean
  advanceSubOrderAndReply(askedTotal: boolean, toolsExecuted: string[]): { reply: string }
  getSessionNow(): Date
  buildToolOpts(latestCustomerText: string): KoreToolOptions
  guardItemArgs(rawItem: string, qty: number, modifiers: string[], lineId?: string): string | null
  itemHasSuperCounterpart(rawName: string): boolean
  itemHasTortillaChoiceGroup(itemName: string): boolean
  recordTierPreferenceIfMeat(itemName: string): void
  buildConsolidatedConfirmScript(askedTotal: boolean): string
  getMissingClosingDrinkDessertOffer?(customerText: string): { reply: string; clipKey?: string } | null
  nextAck(lang: KoreLang): string
  ackForLines(lines: ReadonlyArray<{ name: string; modifiers: unknown[]; notes?: string }>, lang: KoreLang): string
  nextTailPrompt(): string
}

export function tryResolvePendingFastImpl(ctx: PendingResolverCtx, customerText: string, norm: string, toolsExecuted: string[], askedTotal = false): {
    reply: string
    clipKey?: string
    shouldCloseSession?: boolean
    closeReason?: 'order_confirmed' | 'customer_cancelled'
  } | null {
    const p = ctx.pending
    if (!p) return null

    // v1.6.39 (P1-1 #567): limpiar sufijos de chequeo de audio ("Beef. Hello?", "Mediana. ¿Me escuchas?") preservando "Hello?" aislado.
    const strippedAudioCheck = stripPendingTrailingAudioCheck(customerText)
    if (strippedAudioCheck !== customerText.trim()) {
      customerText = strippedAudioCheck
      norm = normalizeKoreText(customerText)
      askedTotal = askedTotal && /\b(?:total|cu[aá]nto|how\s+much)\b/i.test(customerText)
    }

    // Orden #757 ("El super, ¿qué es lo que le ponen?"): JAMÁS auto-agregar en 0 ms si el cliente hizo una pregunta de ingredientes/precio — delegar al LLM para responderla primero!
    // Excepción Orden #883: si el cliente eligió tamaño/tier Y preguntó el total en la misma frase ("Mediana, ¿cuánto va a ser?"),
    // dejar pasar para agregar el platillo y dar el total exacto con impuesto en 0 ms (sin preguntas de ingredientes).
    const asksIngredientsOrDifference =
      /\b(?:qu[eé]\s+(?:lleva|llevan|trae|traen|tiene|tienen|hay|incluye|contiene|es)|qu[eé]\s+(?:es\s+lo\s+que\s+)?(?:le\s+)?(?:ponen|echan)|what'?s\s+(?:in|on)|what\s+(?:is|comes|goes|do\s+you\s+put)\s+(?:in|on)|comes?\s+with|includes?|diferencia|difference)\b/i.test(
        customerText
      )
    if (CUSTOMER_QUESTION_RE.test(customerText) && (!askedTotal || asksIngredientsOrDifference)) return null

    // Fix v1.5.9 (P5): un "No." aislado en pending='tier' es ambiguo ("¿no Super/solo Regular?" vs "quitar platillo"); aclarar en vez de borrar!
    if (p.kind === 'tier' && /^(?:no|nope|nah)[.!?]*$/i.test(customerText.trim())) {
      ctx.pending = { ...p, askedAtMs: Date.now() }
      toolsExecuted.push('clarify:tier_bare_no')
      const dishLabel = p.rawDishName.trim()
      const isFemDish = isSpanishFeminineDish(dishLabel)
      const isPluralDish = (p.quantity || 1) > 1
      const removePron = isPluralDish ? (isFemDish ? 'las' : 'los') : isFemDish ? 'la' : 'lo'
      const reply =
        ctx.lang === 'en'
          ? `Sorry, would you like the regular ${dishLabel}, or should we leave ${isPluralDish ? 'them' : 'it'} off your order?`
          : `Disculpe, ¿prefiere ${dishLabel} regular o mejor ${removePron} quitamos de su orden?`
      return { reply }
    }

    // Si el cliente rechaza explícitamente el ítem pendiente ("Mejor no", "Never mind", "No, gracias"), limpiar pending zombi
    if (REJECT_PENDING_RE.test(customerText)) {
      ctx.pending = null
      toolsExecuted.push(`pending:rejected(${p.kind})`)
      if (ctx.offeredClosingUpsell && ctx.order.lines.length > 0 && !ctx.canAdvanceSubOrder()) {
        const conf = applyKoreTool(
          ctx.order,
          ctx.menu,
          'confirm_order',
          {},
          ctx.buildToolOpts(`${customerText} ${ctx.lang === 'en' ? "that's all" : 'es todo'}`)
        )
        if ((conf.result as Record<string, unknown>).ok === true && conf.state.status === 'confirmed') {
          ctx.order = conf.state
          toolsExecuted.push('confirm_order:after_rejected_closing_upsell')
          return {
            reply: ctx.buildConsolidatedConfirmScript(askedTotal),
            shouldCloseSession: true,
            closeReason: 'order_confirmed',
          }
        }
      }
      const reply =
        ctx.lang === 'en'
          ? 'No problem at all. Anything else I can get for you?'
          : 'Sin problema. ¿Algo más que le gustaría ordenar?'
      return { reply }
    }

    // 0) Respuesta de tamaño de bebida ("mediana", "grande", "regular", "chica", opcionalmente con "poco hielo" / "sin hielo") -> 0 ms!
    if (p.kind === 'drink_size') {
      const pendingDrinkRe = p.rawDishName
        ? new RegExp(`\\b${p.rawDishName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}s?\\b`, 'gi')
        : null
      if (EXTRA_DISH_ONLY_RE.test(pendingDrinkRe ? customerText.replace(pendingDrinkRe, ' ') : customerText)) return null
      const iceNote = extractIceNote(customerText)
      const cleanedNoIce = norm
        .replace(/\b(?:poco|poquito|poquita|pocos|un\s+poco\s+de|no\s+mucho|menos|light|easy|little|less|sin|no|without|cero|zero|nada\s+de|extra|mucho|mas|more|aparte|on\s+the\s+side|al\s+lado)\s+(?:de\s+)?(?:hielo|ice)\b/gi, ' ')
        .replace(/\b(?:hielo|ice)\s+(?:poco|poquito|light|easy|aparte)\b/gi, ' ')
        .trim()
      const cleanedNoIceResidual = cleanedNoIce
        .replace(/\b(?:y|and|por\s+favor|please|gracias|thanks|con|with|en\s+la\s+bebida|for\s+the\s+drink|la|el|the)\b/gi, ' ')
        .replace(/[^a-z0-9]+/gi, ' ')
        .trim()
      if (iceNote && !cleanedNoIceResidual) {
        const nextDrinkNotes = appendNoteUnique(p.notes, iceNote)
        ctx.pending = { ...p, notes: nextDrinkNotes, askedAtMs: Date.now() }
        toolsExecuted.push(`pending:drink_size_saved_ice_note(${iceNote})`)
        const iceSpoken =
          ctx.lang === 'en'
            ? iceNote === 'Sin hielo'
              ? 'no ice'
              : iceNote === 'Poco hielo'
                ? 'light ice'
                : iceNote === 'Extra hielo'
                  ? 'extra ice'
                  : 'ice on the side'
            : iceNote.toLowerCase()
        const ack = ctx.nextAck(ctx.lang)
        const reask = formatDrinkSizeQuestion(stripDrinkSizeWords(p.rawDishName), p.quantity || 1, ctx.lang)
        return { reply: `${ack}, ${iceSpoken}. ${reask}` }
      }
      if (MODIFIER_IN_REPLY_RE.test(cleanedNoIce) && !/\b(?:regular|normal|mediana?s?|indiana|medium|med|grande|large|chica?s?|pequen[ao]s?|small)\b/i.test(cleanedNoIce)) {
        return null
      }
      const compoundMedAndSmall =
        /\b(?:un[ao]?|1|one)\s+(?:mediana?s?|medium|med)\s+(?:y|and)\s+(?:un[ao]?|1|one)\s+(?:(?:small|chica?|pequen[ao]?)\s*){1,2}\b/i.test(cleanedNoIce) ||
        /\b(?:un[ao]?|1|one)\s+(?:(?:small|chica?|pequen[ao]?)\s*){1,2}\s+(?:y|and)\s+(?:un[ao]?|1|one)\s+(?:mediana?s?|medium|med)\b/i.test(cleanedNoIce)
      if (compoundMedAndSmall) {
        const cleanDrinkBase = stripDrinkSizeWords(p.rawDishName || '') || (ctx.lang === 'en' ? 'drink' : 'bebida')
        ctx.pending = { ...p, quantity: 2, askedAtMs: Date.now() }
        toolsExecuted.push('clarify:drink_med_and_small_no_small')
        const medAdjPlural = isSpanishFeminineDrink(cleanDrinkBase) ? 'medianas' : 'medianos'
        return {
          reply:
            ctx.lang === 'en'
              ? `Our smallest size is medium — would you like two medium ${cleanDrinkBase}?`
              : `La más chica que manejamos es mediana — ¿le gustaría dos ${cleanDrinkBase} ${medAdjPlural}?`,
        }
      }
      const hasPureMeatNoSize =
        /\b(?:carne\s+asada|asada|steak|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/i.test(cleanedNoIce) &&
        !/\b(?:grandes?|large|lg|32\s*oz|mediana?s?|medium|med|22\s*oz|regular|normal|chica?s?|pequen[ao]s?|small)\b/i.test(cleanedNoIce)
      if (hasPureMeatNoSize) return null
      const cleanDrinkBase = stripDrinkSizeWords(p.rawDishName)
      const baseDrinkNorm = normalizeKoreText(cleanDrinkBase)
      const activeSub = ctx.activeSubOrder ?? 1
      const sameFlavorLines = baseDrinkNorm
        ? ctx.order.lines.filter(
            (l) => (l.subOrder ?? 1) === activeSub && normalizeKoreText(stripDrinkSizeWords(l.name)) === baseDrinkNorm
          )
        : []
      const mentionsFoodWordInDrink =
        /\b(?:tacos?|burritos?|quesadillas?|mulitas?|sopes?|tortas?|nachos?|platos?|tortillas?)\b/i.test(cleanedNoIce)
      const SINGLE_TOTAL_DRINK_RE =
        /\b(?:(?:pero\s+)?un[ao]?\s+sol[ao]|sol[ao]\s+un[ao]?|solamente\s+un[ao]?|nom[aá]s\s+un[ao]?|no\s+m[aá]s\s+un[ao]?|en\s+total\s+un[ao]?|dej[ae](?:lo|la|me)?\s+en\s+un[ao]?|cambiar(?:l[ao])?\s+a\s+un[ao]?|just\s+(?:one|1)|only\s+(?:one|1)|one\s+only|1\s+only|make\s+it\s+(?:one|1)|just\s+a\s+single|only\s+a\s+single|change\s+it\s+to\s+(?:one|1))\b/i
      const EXPLICIT_REPLACE_DRINK_RE =
        /\b(?:cambiar(?:l[ao]s?)?|c[aá]mbia(?:l[ao]s?)?|dejar(?:l[ao]s?)?|en\s+vez|instead|change\s+it|keep\s+only|just\s+keep)\b/i
      const EXPLICIT_ANOTHER_DRINK_RE =
        /\b(?:otr[ao]s?|m[aá]s|extra|aparte|agrega(?:r|me)?|a[ñn]ade|segund[ao]|tercer[ao]|2nd|3rd|another(?:\s+one)?|one\s+more|more|second|third)\b/i
      const LEAVE_AS_IS_DRINK_RE =
        /\b(?:as[ií]\s+est[aá]\s+bien|d[eé]jal[ao]\s+as[ií]|as[ií]\s+d[eé]jal[ao]|leave\s+it|keep\s+it(?:\s+as\s+is)?|that'?s\s+fine|est[aá]\s+bien)\b/i
      const wantsSingleCap =
        !mentionsFoodWordInDrink &&
        (SINGLE_TOTAL_DRINK_RE.test(cleanedNoIce) ||
          (Boolean(p.lineId) && EXPLICIT_REPLACE_DRINK_RE.test(cleanedNoIce))) &&
        !EXPLICIT_ANOTHER_DRINK_RE.test(cleanedNoIce)
      const wantsLg = /\b(?:grandes?|large|lg|32\s*oz)\b/i.test(cleanedNoIce)
      const wantsMed = /\b(?:mediana?s?|indiana|medium|med|22\s*oz|regular|normal|chica?s?|pequen[ao]s?|small)\b/i.test(cleanedNoIce)
      const alsoDone =
        /\b(?:ya\s+es\s+todo|es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|solamente(?:\s+eso)?|nada\s+m[aá]s|that'?s\s+(?:it|all|everything)|nothing\s+else)\b/i.test(
          customerText
        )
      const finishDrinkTurn = (prefix: string) => {
        if (alsoDone) {
          if (ctx.canAdvanceSubOrder()) {
            return ctx.advanceSubOrderAndReply(askedTotal, toolsExecuted)
          }
          const closingOffer = ctx.getMissingClosingDrinkDessertOffer?.(customerText)
          if (closingOffer) {
            toolsExecuted.push('closing:offer_drink_or_dessert')
            return { reply: closingOffer.reply, clipKey: closingOffer.clipKey }
          }
          const conf = applyKoreTool(ctx.order, ctx.menu, 'confirm_order', {}, ctx.buildToolOpts(customerText))
          if ((conf.result as Record<string, unknown>).ok === true && conf.state.status === 'confirmed') {
            ctx.order = conf.state
            toolsExecuted.push('confirm_order:ok')
            return {
              reply: ctx.buildConsolidatedConfirmScript(askedTotal),
              shouldCloseSession: true,
              closeReason: 'order_confirmed' as const,
            }
          }
        }
        if (askedTotal) {
          const totalsNow = computeKoreTotals(ctx.order, ctx.taxRatePct, { applyTacoTuesday: true, now: ctx.getSessionNow() })
          const totalClause =
            ctx.lang === 'en'
              ? `Your total with tax is ${formatKoreUsd(totalsNow.totalCents)}. Would you like anything else, or is that everything?`
              : `Su total con impuesto es de ${formatKoreSpokenUsdEs(totalsNow.totalCents)}. ¿Le gustaría agregar algo más o sería todo?`
          return { reply: `${prefix}. ${totalClause}` }
        }
        return { reply: `${prefix}. ${ctx.nextTailPrompt()}` }
      }

      // Fix #863: si dice "grande pero un solo" / "solo una" / "just one" / "cambiarla" cuando ya existe esa bebida en el carrito,
      // ACTUALIZAR la línea existente a quantity=1 en vez de sumar otra (2 + 1 = 3!).
      if (wantsSingleCap && sameFlavorLines.length > 0) {
        const targetLine =
          (p.lineId ? sameFlavorLines.find((l) => l.lineId === p.lineId) : undefined) || sameFlavorLines[0]
        const sizeEn =
          wantsLg !== wantsMed
            ? wantsLg
              ? 'Large'
              : 'Medium'
            : /^large\b/i.test(targetLine.name)
              ? 'Large'
              : 'Medium'
        const sizeCue = sizeEn === 'Large' ? 'grande' : 'mediana'
        const targetName = normalizeDrinkItemName(`${sizeEn} ${cleanDrinkBase}`, { allowColaRegular: true })
        const notes = appendNoteUnique(targetLine.notes || p.notes, iceNote)
        const updOut = applyKoreTool(
          ctx.order,
          ctx.menu,
          'update_item',
          { line_id: targetLine.lineId, item_name: targetName, quantity: 1, notes },
          ctx.buildToolOpts(`${targetName} ${sizeCue}`)
        )
        if (updOut.result.ok) {
          ctx.order = updOut.state
          for (const extraLine of sameFlavorLines) {
            if (extraLine.lineId !== targetLine.lineId) {
              const rmOut = applyKoreTool(ctx.order, ctx.menu, 'remove_item', { line_id: extraLine.lineId }, ctx.buildToolOpts(customerText))
              if (rmOut.result.ok) {
                ctx.order = rmOut.state
                toolsExecuted.push(`remove_item(${extraLine.lineId}:dedupe_single_drink)`)
              }
            }
          }
          ctx.pending = null
          ctx.hadCorrectionOrEditInSession = true
          toolsExecuted.push(`update_item(${targetLine.lineId}->1x ${targetName})`)
          toolsExecuted.push('guard:drink_size_single_total_replace')
          const updatedLine = ctx.order.lines.find((l) => l.lineId === targetLine.lineId)
          const spoken = formatKoreSpokenOrderReadback(
            { ...ctx.order, lines: updatedLine ? [updatedLine] : [] },
            { lang: ctx.lang, includeTotal: false }
          ).itemsReadback
          const ack = ctx.nextAck(ctx.lang)
          const prefix =
            ctx.lang === 'en'
              ? `${ack}, I updated that to ${spoken} total`
              : `${ack}, lo dejamos en ${spoken} en total`
          return finishDrinkTurn(prefix)
        }
      }

      // Fix #863: respuestas "otra" / "déjalo así" a la pregunta de bebida repetida consecutiva (p.lineId presente)
      if (p.lineId && !mentionsFoodWordInDrink && sameFlavorLines.length > 0) {
        const refLine = sameFlavorLines.find((l) => l.lineId === p.lineId) || sameFlavorLines[0]
        if (EXPLICIT_ANOTHER_DRINK_RE.test(cleanedNoIce)) {
          const sizeEn =
            wantsLg !== wantsMed
              ? wantsLg
                ? 'Large'
                : 'Medium'
              : /^large\b/i.test(refLine.name)
                ? 'Large'
                : 'Medium'
          const sizeCue = sizeEn === 'Large' ? 'grande' : 'mediana'
          const targetName = normalizeDrinkItemName(`${sizeEn} ${cleanDrinkBase}`, { allowColaRegular: true })
          const notes = appendNoteUnique(p.notes, iceNote)
          const out = applyKoreTool(
            ctx.order,
            ctx.menu,
            'add_item',
            { item_name: targetName, quantity: 1, modifiers: p.modifiers || [], notes },
            ctx.buildToolOpts(`${targetName} ${sizeCue}`)
          )
          if (out.result.ok) {
            ctx.order = out.state
            ctx.pending = null
            toolsExecuted.push(`add_item(1x ${targetName}:confirmed_repeat)`)
            const addedLine = ctx.order.lines[ctx.order.lines.length - 1]
            const spoken = formatKoreSpokenOrderReadback(
              { ...ctx.order, lines: addedLine ? [addedLine] : [] },
              { lang: ctx.lang, includeTotal: false }
            ).itemsReadback
            return finishDrinkTurn(`${ctx.nextAck(ctx.lang)}, ${spoken}`)
          }
        }
        if (LEAVE_AS_IS_DRINK_RE.test(cleanedNoIce) && wantsLg === wantsMed) {
          ctx.pending = null
          toolsExecuted.push(`clarify:keep_existing_drink(${refLine.lineId})`)
          const prefix =
            ctx.lang === 'en'
              ? `Sounds good, I'll leave it as is`
              : `Perfecto, lo dejamos así`
          return finishDrinkTurn(prefix)
        }
      }

      if (wantsLg !== wantsMed) {
        const sizeEn = wantsLg ? 'Large' : 'Medium'
        const sizeCue = wantsLg ? 'grande' : 'mediana'
        const targetName = normalizeDrinkItemName(`${sizeEn} ${cleanDrinkBase}`, { allowColaRegular: true })
        const notes = appendNoteUnique(p.notes, iceNote)
        const effectiveQty = wantsSingleCap ? 1 : p.quantity || 1
        const out = applyKoreTool(
          ctx.order,
          ctx.menu,
          'add_item',
          { item_name: targetName, quantity: effectiveQty, modifiers: p.modifiers || [], notes },
          ctx.buildToolOpts(`${targetName} ${sizeCue}`)
        )
        if (out.result.ok) {
          ctx.order = out.state
          ctx.pending = null
          toolsExecuted.push(`add_item(${effectiveQty}x ${targetName})`)
          const addedLine = ctx.order.lines[ctx.order.lines.length - 1]
          const spoken = formatKoreSpokenOrderReadback(
            { ...ctx.order, lines: addedLine ? [addedLine] : [] },
            { lang: ctx.lang, includeTotal: false }
          ).itemsReadback
          const ack = ctx.nextAck(ctx.lang)
          return finishDrinkTurn(`${ack}, ${spoken}`)
        }
      }
      return null
    }

    // 0b) Respuesta de sabor de bebida fría / Agua Fresca ("horchata", "jamaica", "coca", "sprite", etc.) -> 0 ms!
    if (p.kind === 'drink_flavor') {
      if (
        EXTRA_DISH_ONLY_RE.test(
          customerText.replace(
            /\b(?:horchatas?|jamaicas?|tamarindos?|pi[ñn]as?|pinas?|aguas?\s+frescas?|coca(?:\s*cola)?s?|cokes?|diet\s*coke|coca\s+zero|sprites?|lemonades?|limonadas?|iced\s*teas?|fantas?)\b/gi,
            ''
          )
        )
      ) {
        return null
      }
      const flavorHit =
        /\bhorchatas?\b/i.test(norm)
          ? 'Horchata'
          : /\bjamaicas?\b/i.test(norm)
            ? 'Jamaica'
            : /\btamarindos?\b/i.test(norm)
              ? 'Tamarindo'
              : /\b(?:pinas?|pineapple)\b/i.test(norm)
                ? 'Piña'
                : /\b(?:coca\s*zero|coke\s*zero)\b/i.test(norm)
                  ? 'Coke Zero'
                  : /\b(?:diet\s*coke|coca\s+(?:de\s+)?dieta|coca\s+light)\b/i.test(norm)
                    ? 'Diet Coke'
                    : /\b(?:coca(?:\s*cola)?s?|cokes?)\b/i.test(norm)
                      ? 'Coke'
                      : /\bsprites?\b/i.test(norm)
                        ? 'Sprite'
                        : /\b(?:lemonades?|limonadas?)\b/i.test(norm)
                          ? 'Lemonade'
                          : /\b(?:iced\s*teas?|te\s+helado)\b/i.test(norm)
                            ? 'Iced Tea'
                            : /\b(?:strawberry\s*fanta|fanta\s+(?:de\s+)?fresa)\b/i.test(norm)
                              ? 'Strawberry Fanta'
                              : /\b(?:orange\s*fanta|fanta\s+(?:de\s+)?naranja|fantas?)\b/i.test(norm)
                                ? 'Orange Fanta'
                                : null
      if (flavorHit) {
        const iceNote = appendNoteUnique(p.notes, extractIceNote(customerText))
        const wantsLg = /\b(?:grandes?|large|lg|32\s*oz)\b/i.test(norm)
        const wantsMed = /\b(?:mediana?s?|medium|med|22\s*oz|regular|normal)\b/i.test(norm)
        const resolvedDrinkSize: 'large' | 'medium' | null =
          wantsLg !== wantsMed ? (wantsLg ? 'large' : 'medium') : (p.drinkSize ?? null)
        if (resolvedDrinkSize) {
          const isLg = resolvedDrinkSize === 'large'
          const targetName = `${isLg ? 'Large' : 'Medium'} ${flavorHit}`
          const out = applyKoreTool(
            ctx.order,
            ctx.menu,
            'add_item',
            { item_name: targetName, quantity: p.quantity || 1, notes: iceNote },
            ctx.buildToolOpts(`${targetName} ${isLg ? 'grande' : 'mediana'}`)
          )
          if (out.result.ok) {
            ctx.order = out.state
            ctx.pending = null
            toolsExecuted.push(`add_item(${p.quantity || 1}x ${targetName})`)
            const addedLine = ctx.order.lines[ctx.order.lines.length - 1]
            const spoken = formatKoreSpokenOrderReadback(
              { ...ctx.order, lines: addedLine ? [addedLine] : [] },
              { lang: ctx.lang, includeTotal: false }
            ).itemsReadback
            return { reply: `${ctx.nextAck(ctx.lang)}, ${spoken}. ${ctx.nextTailPrompt()}` }
          }
        } else {
          ctx.pending = {
            kind: 'drink_size',
            rawDishName: flavorHit,
            quantity: p.quantity || 1,
            notes: iceNote,
            askedAtMs: Date.now(),
          }
          return {
            reply: formatDrinkSizeQuestion(flavorHit, p.quantity || 1, ctx.lang),
            clipKey: pickDrinkSizeClipKey(flavorHit, p.quantity || 1, ctx.lang),
          }
        }
      }
      return null
    }

    // 0c) Respuesta de carne o relleno sin carne ("de asada", "no, solo arroz y frijoles", "solo queso") -> 0 ms!
    if (p.kind === 'meat' || p.kind === 'meat_and_tier') {
      // v1.6.18 (#687d44cc): en pregunta de carne para Torta, "vana"/"ubana"/"cuban" es recorte ASR de "cubana".
      if (/\btortas?\b/i.test(p.rawDishName || '') && /^\s*(?:dije\s+)?(?:vana|ubana|cuban)[.!?]*\s*$/i.test(norm)) {
        const out = applyKoreTool(
          ctx.order,
          ctx.menu,
          'add_item',
          { item_name: 'Torta Cubana', quantity: p.quantity || 1, modifiers: p.modifiers || [], notes: p.notes || '' },
          ctx.buildToolOpts('torta cubana')
        )
        if (out.result.ok) {
          ctx.order = out.state
          ctx.pending = null
          toolsExecuted.push(`add_item(${p.quantity || 1}x Torta Cubana)`)
          const addedLine = ctx.order.lines[ctx.order.lines.length - 1]
          const spoken = formatKoreSpokenOrderReadback(
            { ...ctx.order, lines: addedLine ? [addedLine] : [] },
            { lang: ctx.lang, includeTotal: false }
          ).itemsReadback
          return { reply: `${ctx.nextAck(ctx.lang)}, ${spoken}. ${ctx.nextTailPrompt()}` }
        }
      }
      // Fix #763 (a2fd9ff1): si el cliente cambia explícitamente de platillo pendiente sin mencionar carne
      // ("¿será que lo puedo cambiar por una quesadilla?"), actualizar `pending.rawDishName` en 0 ms en vez de cobrar Burrito!
      if (
        p.kind === 'meat' &&
        !/\b(?:take\s+off|remove|cancel|delete|drop|without|no\s+more|quita\w*|saca\w*|borra\w*|cancela\w*|elimina\w*)\b/i.test(customerText) &&
        /\b(?:c[aá]mbi\w*|mejor|en\s+vez|en\s+lugar|instead|change|switch|make\s+it|actually|por\s+un[ao]?)\b/i.test(customerText) &&
        !CUSTOMER_QUESTION_RE.test(customerText.replace(/(?:¿?\s*ser[aá]\s+que\s+lo\s+puedo\s+cambiar\s+por|can\s+i\s+(?:change|switch)\s+it\s+to)\b/gi, ' '))
      ) {
        const swapMeats = Object.entries(CANONICAL_MEAT_LABEL).filter(([k]) =>
          new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(norm)
        )
        const hasEnglishBeefSwap =
          findUnavailableMeatsInText(customerText).length === 0 &&
          /\b(?:beef|tongue)\b/i.test(norm) &&
          !/\b(?:ground|roast|corned)\s+beef\b/i.test(norm)
        const swapDishDefs: ReadonlyArray<{ re: RegExp; es: string; en: string; raw: string; supportsSuper: boolean }> = [
          { re: /\btaco\s+plates?\b/i, es: 'taco plate', en: 'taco plate', raw: 'Taco Plate', supportsSuper: false },
          { re: /\bquesadillas?\b/i, es: 'quesadilla', en: 'quesadilla', raw: 'Quesadilla', supportsSuper: true },
          { re: /\bmulitas?\b/i, es: 'mulita', en: 'mulita', raw: 'Mulita', supportsSuper: true },
          { re: /\bburritos?\b/i, es: 'burrito', en: 'burrito', raw: 'Burrito', supportsSuper: true },
          { re: /\btortas?\b/i, es: 'torta', en: 'torta', raw: 'Torta', supportsSuper: false },
          { re: /\bsopes?\b/i, es: 'sope', en: 'sope', raw: 'Sope', supportsSuper: false },
          { re: /\bnachos?\b/i, es: 'nachos', en: 'nachos', raw: 'Super Nachos', supportsSuper: false },
          { re: /\btacos?\b/i, es: 'taco', en: 'taco', raw: 'Taco', supportsSuper: false },
        ]
        const normNoTp = norm.replace(/\btaco\s+plates?\b/gi, ' __TP__ ')
        const matchedDishes = swapDishDefs.filter((d) =>
          d.raw === 'Taco Plate' ? normNoTp.includes('__TP__') : d.re.test(normNoTp)
        )
        if (swapMeats.length === 0 && !hasEnglishBeefSwap && matchedDishes.length === 1 && !ANY_DRINK_LINE_RE.test(norm)) {
          const targetDish = matchedDishes[0]
          const wantsSuperSwap = targetDish.supportsSuper && /\bsuper\b/i.test(norm)
          const newRaw = wantsSuperSwap ? `Super ${targetDish.raw}` : targetDish.raw
          const newLabelEs = wantsSuperSwap ? `super ${targetDish.es}` : targetDish.es
          const newLabelEn = wantsSuperSwap ? `super ${targetDish.en}` : targetDish.en
          if (normalizeKoreText(newRaw) !== normalizeKoreText(p.rawDishName || '')) {
            const swapQty = extractExplicitQuantityNearDish(customerText, targetDish.en)
            ctx.pending = {
              kind: 'meat',
              rawDishName: newRaw,
              quantity: swapQty > 1 ? swapQty : p.quantity || 1,
              tier: wantsSuperSwap ? 'super' : undefined,
              modifiers: [],
              notes: '',
              askedAtMs: Date.now(),
            }
            toolsExecuted.push(`pending:dish_swap(${p.rawDishName}->${newRaw})`)
            const reply =
              ctx.lang === 'en'
                ? `Sure, which meat would you like for your ${newLabelEn}?`
                : `Claro, ¿de qué carne le gustaría su ${newLabelEs}?`
            return { reply }
          }
        }
      }
      if (!EXTRA_DISH_ONLY_RE.test(customerText)) {
        const baseDishNorm = normalizeKoreText(p.rawDishName)
        const isBurritoBase = /\bburrito\b/i.test(baseDishNorm)
        const isQuesadillaBase = /\bquesadilla\b/i.test(baseDishNorm)
        const isMulitaBase = /\bmulita\b/i.test(baseDishNorm)
        const isSopeBase = /\bsope\b/i.test(baseDishNorm)
        const isTacoPlateBase = /\btaco\s+plate\b/i.test(baseDishNorm)

        // Rellenos sin carne (Orden #719 "No, solo arroz y frijoles" y #724 "solo queso") -> 0 preguntas extra!
        const matchedMeats = Object.entries(CANONICAL_MEAT_LABEL).filter(([k]) =>
          new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(norm)
        )
        const uniqueMeatLabels = Array.from(new Set(matchedMeats.map(([, v]) => v)))
        if (findUnavailableMeatsInText(customerText).length === 0) {
          if (/\bbeef\s+head\b/i.test(norm) && !uniqueMeatLabels.includes('Cabeza')) uniqueMeatLabels.push('Cabeza')
          if (/\b(?:beef\s+)?tongue\b/i.test(norm) && !uniqueMeatLabels.includes('Lengua')) uniqueMeatLabels.push('Lengua')
          const scrubbedBeef = norm.replace(/\bbeef\s+(?:head|tongue|tripe)\b/gi, ' ')
          if (
            /\bbeef\b/i.test(scrubbedBeef) &&
            !/\b(?:ground|roast|corned)\s+beef\b/i.test(scrubbedBeef) &&
            !uniqueMeatLabels.includes('Asada')
          ) {
            uniqueMeatLabels.push('Asada')
          }
        }

        if (uniqueMeatLabels.length === 0) {
          // Carnes no manejadas (#1362: "tripa", "suadero", "birria", etc.) -> informar amablemente manteniendo `this.pending` activo!
          const unavailInMeatReply = findUnavailableMeatsInText(customerText)
          if (unavailInMeatReply.length > 0) {
            ctx.pending = { ...p, askedAtMs: Date.now() }
            const unavailLabel = formatUnavailableMeatLabel(unavailInMeatReply[0])
            const reply =
              ctx.lang === 'en'
                ? `Sorry, we don't carry ${unavailLabel}. Which other meat would you like?`
                : `Disculpe, no manejamos ${unavailLabel}. ¿De qué otra carne le gustaría?`
            return { reply }
          }

          const isSuperBase =
            /\bsuper\b/i.test(p.rawDishName || '') ||
            p.tier === 'super' ||
            /\b(?:super|supreme|suprem[ao])\b/i.test(norm)
          const isTacoBase = /\btacos?\b/i.test(baseDishNorm) && !isTacoPlateBase
          const hasNoMeatCue = /\b(?:no\s+meat|without\s+meat|sin\s+carne|nada\s+de\s+carne|meatless)\b/i.test(norm)
          const hasRice = /\b(?:arroz|rice)\b/i.test(norm) && !/\b(?:sin|no|without|nada\s+de|none\s+of(?:\s+that)?)\s+(?:arroz|rice)\b/i.test(norm)
          const hasBeans = /\b(?:frijol(?:es)?|beans?)\b/i.test(norm) && !/\b(?:sin|no|without|nada\s+de|none\s+of(?:\s+that)?)\s+(?:frijol(?:es)?|beans?)\b/i.test(norm)
          const hasCheese = /\b(?:queso|cheese)\b/i.test(norm) && !/\b(?:sin|no|without|nada\s+de|none\s+of(?:\s+that)?)\s+(?:queso|cheese)\b/i.test(norm)
          const hasCream = /\b(?:crema|sour\s*cream)\b/i.test(norm) && !/\b(?:sin|no|without|nada\s+de|none\s+of(?:\s+that)?)\s+(?:crema|sour\s*cream)\b/i.test(norm)
          const hasVeggie = /\b(?:vegetariano|veggie|verdura)\b/i.test(norm) && !/\b(?:sin|no|without|nada\s+de|none\s+of(?:\s+that)?)\s+(?:vegetariano|veggie|verdura)\b/i.test(norm)

          const hasSuperBrcInMenu = ctx.menu.some(
            (m) => /^super\s+burrito\s+beans\s+rice\s+cheese$/i.test(normalizeKoreText(m.name))
          )
          const superBrcSku = hasSuperBrcInMenu ? 'Super Burrito Beans/Rice/Cheese' : 'Super Burrito Vegetariano'

          let meatlessTarget: string | null = null
          const meatlessMods = [...(p.modifiers || [])]
          if (isBurritoBase) {
            if (hasVeggie) {
              meatlessTarget = isSuperBase ? 'Super Burrito Vegetariano' : 'Burrito Vegetariano'
            } else if ((hasBeans && hasRice && hasCheese) || (isSuperBase && hasNoMeatCue)) {
              meatlessTarget = isSuperBase ? superBrcSku : 'Burrito Beans/Cheese/Rice'
              if (!isSuperBase && hasCream && !meatlessMods.includes('Sour Cream')) meatlessMods.push('Sour Cream')
            } else if (hasBeans && hasRice) {
              meatlessTarget = isSuperBase ? superBrcSku : 'Burrito Rice/Beans'
            } else if (hasBeans && hasCheese) {
              meatlessTarget = isSuperBase ? superBrcSku : 'Burrito Beans/Cheese'
            } else if (hasBeans && !hasRice && !hasCheese) {
              meatlessTarget = 'Burrito Rice/Beans'
              if (!meatlessMods.includes('No Rice')) meatlessMods.push('No Rice')
            } else if (hasNoMeatCue) {
              meatlessTarget = 'Burrito Beans/Cheese/Rice'
            }
          } else if (isQuesadillaBase && (hasCheese || hasNoMeatCue || hasVeggie)) {
            meatlessTarget = isSuperBase ? 'Super Quesadilla Queso' : 'Quesadilla Queso'
          } else if (isMulitaBase && (hasCheese || hasNoMeatCue || hasVeggie)) {
            meatlessTarget = isSuperBase ? 'Super Mulita Queso' : 'Mulita Queso'
          } else if (isSopeBase && (hasCheese || hasBeans || hasNoMeatCue || hasVeggie)) {
            meatlessTarget = hasCheese && !hasBeans ? 'Sope Queso' : 'Sope Frijol'
          } else if (isTacoBase && (hasVeggie || hasNoMeatCue)) {
            meatlessTarget = 'Taco Vegetariano'
          } else if (isTacoPlateBase && (hasVeggie || hasNoMeatCue)) {
            meatlessTarget = 'Taco Plate'
            if (!meatlessMods.some((m) => /taco/i.test(m))) meatlessMods.push('3x Taco Vegetariano')
          }

          if (meatlessTarget) {
            const tierOptHint = /^super\s+/i.test(meatlessTarget) ? 'super' : 'regular'
            const out = applyKoreTool(
              ctx.order,
              ctx.menu,
              'add_item',
              { item_name: meatlessTarget, quantity: p.quantity || 1, modifiers: meatlessMods, notes: p.notes || '' },
              ctx.buildToolOpts(`${meatlessTarget} ${tierOptHint}`)
            )
            if (out.result.ok) {
              ctx.order = out.state
              ctx.pending = null
              toolsExecuted.push(`add_item(${p.quantity || 1}x ${meatlessTarget})`)
              const addedLine = ctx.order.lines[ctx.order.lines.length - 1]
              const spoken = formatKoreSpokenOrderReadback(
                { ...ctx.order, lines: addedLine ? [addedLine] : [] },
                { lang: ctx.lang, includeTotal: false }
              ).itemsReadback
              return { reply: `${ctx.nextAck(ctx.lang)}, ${spoken}. ${ctx.nextTailPrompt()}` }
            }
          }
        }

        // Fix v1.6.11 (d5166671): split directo en 1 turno cuando qty >= 2 ("one no meat and the other one asada", "una de queso y una de asada", "one asada and one pastor")
        if (
          !isTacoPlateBase &&
          (p.quantity || 1) >= 2 &&
          !MODIFIER_IN_REPLY_RE.test(customerText) &&
          !ANY_DRINK_LINE_RE.test(norm)
        ) {
          const cheeseSkuForBase = isMulitaBase
            ? 'Mulita Queso'
            : isQuesadillaBase
              ? 'Quesadilla Queso'
              : isSopeBase
                ? 'Sope Queso'
                : null
          const splitRawParts = customerText
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[.!?¿¡]+/g, ' ')
            .split(/\b(?:y|e|and|then)\b|[,;]+/i)
            .map((seg) => normalizeKoreText(seg))
            .filter(Boolean)
          if (splitRawParts.length >= 2) {
            const splitEntries: Array<{ meat: string; qty: number; explicitSku?: string }> = []
            let splitValid = true
            for (const seg of splitRawParts) {
              const segMeats = Array.from(
                new Set(
                  Object.entries(CANONICAL_MEAT_LABEL)
                    .filter(([k]) => new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(seg))
                    .map(([, v]) => v)
                )
              )
              const segWantsNoMeatOrCheese =
                segMeats.length === 0 &&
                /\b(?:no\s+meat|without\s+meat|sin\s+carne|meatless|solo\s+queso|puro\s+queso|plain\s+cheese|only\s+cheese|just\s+cheese|cheese\s+only|queso|cheese)\b/i.test(
                  seg
                )
              const segQtyMatch =
                /\b(\d+|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)\b/i.exec(
                  seg
                )
              const segQtyRaw = segQtyMatch ? segQtyMatch[1].toLowerCase() : ''
              const segQty = segQtyRaw ? NUMBER_WORD_MAP[segQtyRaw] ?? Number.parseInt(segQtyRaw, 10) : 1
              if (!Number.isFinite(segQty) || segQty < 1 || segQty > 99) {
                splitValid = false
                break
              }
              if (segWantsNoMeatOrCheese && cheeseSkuForBase) {
                splitEntries.push({ meat: 'Queso', qty: segQty, explicitSku: cheeseSkuForBase })
              } else if (segMeats.length === 1) {
                splitEntries.push({ meat: segMeats[0], qty: segQty })
              } else {
                splitValid = false
                break
              }
            }
            const distinctKeys = new Set(splitEntries.map((e) => e.explicitSku || e.meat))
            const sumSplitQty = splitEntries.reduce((acc, e) => acc + e.qty, 0)
            if (splitValid && splitEntries.length >= 2 && distinctKeys.size >= 2 && sumSplitQty >= 2) {
              // Validar agotados / no disponibles antes de aceptar el split
              for (const entry of splitEntries) {
                if (!entry.explicitSku) {
                  const oosMsg = ctx.guardItemArgs(entry.meat, entry.qty, [])
                  if (oosMsg) {
                    ctx.pending = null
                    return { reply: oosMsg }
                  }
                }
              }
              const mergedByKey = new Map<string, { meat: string; qty: number; explicitSku?: string }>()
              for (const entry of splitEntries) {
                const k = entry.explicitSku || entry.meat
                const cur = mergedByKey.get(k)
                if (cur) cur.qty += entry.qty
                else mergedByKey.set(k, { ...entry })
              }
              const combinedMeats = Array.from(mergedByKey.values())
              const cleanBase = p.rawDishName.replace(/\bsuper\s+/gi, '').trim()
              const sampleMeatEntry = combinedMeats.find((e) => !e.explicitSku) || combinedMeats[0]
              const sampleWithMeat = sampleMeatEntry.explicitSku || `${cleanBase} ${sampleMeatEntry.meat}`
              const fam = getTierFamily(sampleWithMeat)
              const wantsSuper = /\b(?:super|supreme|suprem[ao])\b/i.test(norm) || /\bsuper\b/i.test(p.rawDishName) || p.tier === 'super'
              const wantsReg = /\b(?:regular(?:es)?|normal(?:es)?|sencill[ao]s?)\b/i.test(norm) || p.tier === 'regular'
              const inheritedTier = fam ? ctx.sessionMeatTierByFamily.get(fam) : undefined
              const chosenTier: 'super' | 'regular' | null = wantsSuper ? 'super' : wantsReg ? 'regular' : inheritedTier ?? null
              if (fam && !chosenTier && !ctx.autoDefaultRegular && ctx.itemHasSuperCounterpart(sampleWithMeat)) {
                ctx.pending = {
                  kind: 'tier',
                  rawDishName: cleanBase,
                  quantity: sumSplitQty,
                  partialSelectedMeats: combinedMeats,
                  modifiers: p.modifiers || [],
                  notes: p.notes || '',
                  tierAskCount: 1,
                  askedAtMs: Date.now(),
                }
                return {
                  reply: formatRegularOrSuperQuestion(cleanBase, sumSplitQty, ctx.lang),
                  clipKey: pickTierClipKey(cleanBase, sumSplitQty, ctx.lang),
                }
              }
              const orderBeforeSplit = ctx.order
              const addedLines = []
              let allOk = true
              for (const entry of combinedMeats) {
                const targetName = entry.explicitSku
                  ? chosenTier === 'super' && ctx.itemHasSuperCounterpart(entry.explicitSku)
                    ? `Super ${entry.explicitSku}`
                    : entry.explicitSku
                  : chosenTier === 'super'
                    ? `Super ${cleanBase} ${entry.meat}`
                    : `${cleanBase} ${entry.meat}`
                const out = applyKoreTool(
                  ctx.order,
                  ctx.menu,
                  'add_item',
                  { item_name: targetName, quantity: entry.qty, modifiers: p.modifiers || [], notes: p.notes || '' },
                  ctx.buildToolOpts(`${targetName} ${chosenTier || ''}`.trim())
                )
                if (out.result.ok) {
                  ctx.order = out.state
                  if (chosenTier && !entry.explicitSku) ctx.recordTierPreferenceIfMeat(targetName)
                  toolsExecuted.push(`add_item:split_meat(${entry.qty}x ${targetName})`)
                  const last = ctx.order.lines[ctx.order.lines.length - 1]
                  if (last) addedLines.push(last)
                } else {
                  allOk = false
                  break
                }
              }
              if (allOk && addedLines.length > 0) {
                ctx.pending = null
                const spoken = formatKoreSpokenOrderReadback(
                  { ...ctx.order, lines: addedLines },
                  { lang: ctx.lang, includeTotal: false }
                ).itemsReadback
                return { reply: `${ctx.nextAck(ctx.lang)}, ${spoken}. ${ctx.nextTailPrompt()}` }
              }
              ctx.order = orderBeforeSplit
            }
          }
        }

        // v1.6.56 (#2 21:04:50Z): "with Asada? And can you put the guacamole on the side?" en pending=meat de Super Nachos
        // jamás debe caer al LLM (donde "{On the side}" aterrizó en L3 Super Burrito Carnitas!).
        if (
          uniqueMeatLabels.length === 1 &&
          /nacho/i.test(baseDishNorm) &&
          MODIFIER_IN_REPLY_RE.test(customerText) &&
          !/\b(?:burrito|taco|torta|quesadilla|mulita|sope|plato|drink|horchata|jamaica|coke|sprite|fanta)\b/i.test(norm)
        ) {
          const nMeat = uniqueMeatLabels[0]
          const oosMsg = ctx.guardItemArgs(nMeat, p.quantity || 1, [])
          if (oosMsg) {
            ctx.pending = null
            return { reply: oosMsg }
          }
          const wantsAllSide = /\b(?:everything|all|todo)\s+(?:on\s+the\s+side|aparte)\b/i.test(norm)
          const wantsGuacSide = /\b(?:guacamole|guac|aguacate|avocado)\b[^.,;]{0,20}\b(?:on\s+the\s+side|aparte)\b/i.test(norm)
          const wantsCreamSide = /\b(?:sour\s*cream|crema)\b[^.,;]{0,20}\b(?:on\s+the\s+side|aparte)\b/i.test(norm)
          const wantsCheeseSide = /\b(?:cheese|queso)\b[^.,;]{0,20}\b(?:on\s+the\s+side|aparte)\b/i.test(norm)
          const sideParts: string[] = []
          if (wantsAllSide || wantsCreamSide) sideParts.push('Crema aparte')
          if (wantsAllSide || wantsGuacSide) sideParts.push('Guacamole aparte')
          if (wantsAllSide || wantsCheeseSide) sideParts.push('Queso aparte')
          const nachoMods = mergeModifiersUnique(
            p.modifiers || [],
            wantsAllSide || wantsCheeseSide ? ['Queso on the side'] : ['Queso on the chips']
          )
          const nachoNotes = sideParts.length > 0 ? appendNoteUnique(p.notes, sideParts.join(' — ')) : p.notes || ''
          const outNacho = applyKoreTool(
            ctx.order,
            ctx.menu,
            'add_item',
            { item_name: `Super Nachos ${nMeat}`, quantity: p.quantity || 1, modifiers: nachoMods, notes: nachoNotes },
            ctx.buildToolOpts(customerText)
          )
          if (outNacho.result.ok) {
            ctx.order = outNacho.state
            ctx.pending = null
            toolsExecuted.push(`add_item:nachos_meat_with_side(${p.quantity || 1}x Super Nachos ${nMeat})`)
            const addedLine = ctx.order.lines[ctx.order.lines.length - 1]
            const spoken = formatKoreSpokenOrderReadback(
              { ...ctx.order, lines: addedLine ? [addedLine] : [] },
              { lang: ctx.lang, includeTotal: false }
            ).itemsReadback
            return { reply: `${ctx.nextAck(ctx.lang)}, ${spoken}. ${ctx.nextTailPrompt()}` }
          }
        }

        // Respuesta limpia de 1 sola carne (sin modificadores complejos)
        if (uniqueMeatLabels.length === 1 && !MODIFIER_IN_REPLY_RE.test(customerText)) {
          const meatLabel = uniqueMeatLabels[0]
          const oosMsg = ctx.guardItemArgs(meatLabel, p.quantity || 1, [])
          if (oosMsg) {
            ctx.pending = null
            return { reply: oosMsg }
          }
          // Fix Orden #201 (split parcial de varias carnes): si ya teníamos 1 carne guardada ("una al pastor") y ahora dicen la 2.ª ("asada"), combinar ambas!
          if (!isTacoPlateBase && p.partialSelectedMeats && p.partialSelectedMeats.length > 0) {
            const cleanBase = p.rawDishName.replace(/\bsuper\s+/gi, '').trim()
            const usedQty = p.partialSelectedMeats.reduce((acc, item) => acc + item.qty, 0)
            const remQty = Math.max(1, (p.quantity || 2) - usedQty)
            const combinedMeats = [...p.partialSelectedMeats, { meat: meatLabel, qty: remQty }]
            const sampleWithMeat = `${cleanBase} ${meatLabel}`
            const fam = getTierFamily(sampleWithMeat)
            const wantsSuper = /\b(?:super|supreme|suprem[ao])\b/i.test(norm) || /\bsuper\b/i.test(p.rawDishName) || p.tier === 'super'
            const wantsReg = /\b(?:regular|normal|sencill[ao])\b/i.test(norm) || p.tier === 'regular'
            const inheritedTier = fam ? ctx.sessionMeatTierByFamily.get(fam) : undefined
            const chosenTier: 'super' | 'regular' | null = wantsSuper ? 'super' : wantsReg ? 'regular' : inheritedTier ?? null
            if (fam && !chosenTier && !ctx.autoDefaultRegular && ctx.itemHasSuperCounterpart(sampleWithMeat)) {
              ctx.pending = {
                kind: 'tier',
                rawDishName: cleanBase,
                quantity: p.quantity || 2,
                partialSelectedMeats: combinedMeats,
                modifiers: p.modifiers || [],
                notes: p.notes || '',
                tierAskCount: 1,
                askedAtMs: Date.now(),
              }
              return {
                reply: formatRegularOrSuperQuestion(cleanBase, p.quantity || 2, ctx.lang),
                clipKey: pickTierClipKey(cleanBase, p.quantity || 2, ctx.lang),
              }
            }
            const addedLines = []
            let allOk = true
            for (const entry of combinedMeats) {
              const targetName = entry.explicitSku
                ? chosenTier === 'super' && ctx.itemHasSuperCounterpart(entry.explicitSku)
                  ? `Super ${entry.explicitSku}`
                  : entry.explicitSku
                : chosenTier === 'super'
                  ? `Super ${cleanBase} ${entry.meat}`
                  : `${cleanBase} ${entry.meat}`
              const out = applyKoreTool(
                ctx.order,
                ctx.menu,
                'add_item',
                { item_name: targetName, quantity: entry.qty, modifiers: p.modifiers || [], notes: p.notes || '' },
                ctx.buildToolOpts(`${targetName} ${chosenTier || ''}`.trim())
              )
              if (out.result.ok) {
                ctx.order = out.state
                if (chosenTier) ctx.recordTierPreferenceIfMeat(targetName)
                toolsExecuted.push(`add_item(${entry.qty}x ${targetName})`)
                const last = ctx.order.lines[ctx.order.lines.length - 1]
                if (last) addedLines.push(last)
              } else {
                allOk = false
              }
            }
            if (allOk && addedLines.length > 0) {
              ctx.pending = null
              const spoken = formatKoreSpokenOrderReadback(
                { ...ctx.order, lines: addedLines },
                { lang: ctx.lang, includeTotal: false }
              ).itemsReadback
              return { reply: `${ctx.nextAck(ctx.lang)}, ${spoken}. ${ctx.nextTailPrompt()}` }
            }
          }
          // Fix Orden #201: si pidió qty >= 2 ("dos mulitas") y responde split incompleto ("de una de pastor y una de"), NO asignar las 2 a pastor!
          const isPartialSplitTurn =
            !isTacoPlateBase &&
            (p.quantity || 1) >= 2 &&
            /\b(?:(?:un[ao]?|1|one)\s+(?:de\s+)?(?:carne\s+asada|asada|steak|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas).*\b(?:y|e|and)\s+(?:un[ao]?|1|one|otr[ao]?|another)|(?:y|e|and)\s+(?:un[ao]?|otr[ao]?|one|a|an|another)\s*(?:de|of)?\s*$)/i.test(
              norm
            )
          if (isPartialSplitTurn) {
            // Fix v1.5.7 (#1110): respetar la cantidad hablada ("dos de asada y uno" -> qty=2, jamás bajar a "una"!)
            const qtyNearMeatMatch =
              /\b(\d+|un[ao]?|dos|tres|cuatro|cinco|one|two|three|four|five)\s+(?:de\s+)?(?:carne\s+asada|asada|steak|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\b/i.exec(norm)
            const rawMQty = qtyNearMeatMatch ? qtyNearMeatMatch[1].toLowerCase() : ''
            const parsedMQty = rawMQty ? NUMBER_WORD_MAP[rawMQty] ?? Number.parseInt(rawMQty, 10) : 1
            const keptMeatQty = Number.isFinite(parsedMQty) && parsedMQty >= 1 ? parsedMQty : 1
            const pendingQtyTotal = Math.max(p.quantity || 2, keptMeatQty)
            ctx.pending = {
              ...p,
              quantity: pendingQtyTotal,
              partialSelectedMeats: [{ meat: meatLabel, qty: keptMeatQty }],
              askedAtMs: Date.now(),
            }
            toolsExecuted.push(`clarify:partial_meat_split(${keptMeatQty}x ${meatLabel})`)
            const meatSpokenEs = meatLabel === 'Pastor' ? 'al pastor' : `de ${meatLabel.toLowerCase()}`
            const remaining = pendingQtyTotal - keptMeatQty
            const qtyLabelEn = keptMeatQty === 1 ? 'one' : String(keptMeatQty)
            const qtyLabelEs = keptMeatQty === 1 ? 'una' : String(keptMeatQty)
            const reply =
              ctx.lang === 'en'
                ? remaining === 1
                  ? `Got it, ${qtyLabelEn} ${meatLabel.toLowerCase()} — and which meat for the other one?`
                  : remaining <= 0
                    ? `Got it, ${qtyLabelEn} ${meatLabel.toLowerCase()} — what else would you like to add?`
                    : `Got it, ${qtyLabelEn} ${meatLabel.toLowerCase()} — and which meats for the rest?`
                : remaining === 1
                  ? `Anotado, ${qtyLabelEs} ${meatSpokenEs} — ¿y de qué carne la otra?`
                  : remaining <= 0
                    ? `Anotado, ${qtyLabelEs} ${meatSpokenEs} — ¿qué más le gustaría agregar?`
                    : `Anotado, ${qtyLabelEs} ${meatSpokenEs} — ¿y de qué carne las otras?`
            return { reply }
          }
          if (isTacoPlateBase) {
            const out = applyKoreTool(
              ctx.order,
              ctx.menu,
              'add_item',
              { item_name: 'Taco Plate', quantity: p.quantity || 1, modifiers: [`3x Taco ${meatLabel}`], notes: p.notes || '' },
              ctx.buildToolOpts(`Taco Plate ${meatLabel}`)
            )
            if (out.result.ok) {
              ctx.order = out.state
              ctx.pending = null
              toolsExecuted.push(`add_item(${p.quantity || 1}x Taco Plate ${meatLabel})`)
              const addedLine = ctx.order.lines[ctx.order.lines.length - 1]
              const spoken = formatKoreSpokenOrderReadback(
                { ...ctx.order, lines: addedLine ? [addedLine] : [] },
                { lang: ctx.lang, includeTotal: false }
              ).itemsReadback
              return { reply: `${ctx.nextAck(ctx.lang)}, ${spoken}. ${ctx.nextTailPrompt()}` }
            }
          } else {
            // Fix v1.5.9 (M9/M10, #1191): respetar cantidad explícita 1..999 (incluye "uno"/"one"/"1" y >50 según Regla #5 sin límites)
            const meatReplyQtyMatch =
              /^(?:(?:de|al|of|the|y|and|por\s+favor|please)\s+)*(\d+|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)(?:\s+(?:de|al|of))?(?:\s+(?:carne\s+asada|asada|steak|beef|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas))(?:\s+(?:por\s+favor|please))?$/i.exec(
                norm
              ) ||
              /^(?:(?:de|al|of|the)\s+)*(?:carne\s+asada|asada|steak|beef|al\s+pastor|pastor|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas)\s+(\d+|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|one|two|three|four|five|six|seven|eight|nine|ten)(?:\s+(?:por\s+favor|please))?$/i.exec(
                norm
              )
            const rawMeatQtyTok = meatReplyQtyMatch ? meatReplyQtyMatch[1].toLowerCase() : ''
            const parsedMeatQty = rawMeatQtyTok
              ? NUMBER_WORD_MAP[rawMeatQtyTok] ?? Number.parseInt(rawMeatQtyTok, 10)
              : NaN
            const effectiveQty =
              Number.isFinite(parsedMeatQty) && parsedMeatQty >= 1 && parsedMeatQty <= 999
                ? parsedMeatQty
                : p.quantity || 1
            const cleanBase = p.rawDishName.replace(/\bsuper\s+/gi, '').trim()
            const baseWithMeat = /\b(?:asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas)\b/i.test(cleanBase)
              ? cleanBase
              : `${cleanBase} ${meatLabel}`
            const fam = getTierFamily(baseWithMeat)
            // v1.6.56 (#11 21:38:15Z): "Actually, can I get a regular one and can I get carne asada?"
            // La elección explícita del turno actual SIEMPRE prevalece sobre p.rawDishName ("Super Quesadilla") / p.tier!
            const turnWantsSuper = /\b(?:super|supreme|suprem[ao]s?)\b/i.test(norm)
            const turnWantsReg = /\b(?:regular(?:es)?|normal(?:es)?|sencill[ao]s?)\b/i.test(norm)
            const pendingWantsSuper = /\bsuper\b/i.test(p.rawDishName) || p.tier === 'super'
            const pendingWantsReg = p.tier === 'regular'
            const excludedSuperOnlyMod =
              !turnWantsSuper &&
              !turnWantsReg &&
              !pendingWantsSuper &&
              !pendingWantsReg &&
              inferSuperFromExcludedSuperOnlyMod(baseWithMeat, p.modifiers || [], customerText)
            const inheritedTier = fam ? ctx.sessionMeatTierByFamily.get(fam) : undefined
            const chosenTier: 'super' | 'regular' | null = turnWantsReg && !turnWantsSuper
              ? 'regular'
              : turnWantsSuper
                ? 'super'
                : excludedSuperOnlyMod
                  ? 'super'
                  : pendingWantsSuper
                    ? 'super'
                    : pendingWantsReg
                      ? 'regular'
                      : inheritedTier ?? null

            if (fam && !chosenTier && !ctx.autoDefaultRegular && ctx.itemHasSuperCounterpart(baseWithMeat)) {
              ctx.pending = {
                kind: 'tier',
                rawDishName: baseWithMeat,
                quantity: effectiveQty,
                meat: meatLabel,
                modifiers: p.modifiers || [],
                notes: p.notes || '',
                tierAskCount: 1,
                askedAtMs: Date.now(),
              }
              return {
                reply: formatRegularOrSuperQuestion(baseWithMeat, effectiveQty, ctx.lang),
                clipKey: pickTierClipKey(baseWithMeat, effectiveQty, ctx.lang),
              }
            }
            const targetName = chosenTier === 'super' ? `Super ${baseWithMeat}` : baseWithMeat
            const out = applyKoreTool(
              ctx.order,
              ctx.menu,
              'add_item',
              { item_name: targetName, quantity: effectiveQty, modifiers: p.modifiers || [], notes: p.notes || '' },
              ctx.buildToolOpts(`${targetName} ${chosenTier || ''}`.trim())
            )
            if (out.result.ok) {
              ctx.order = out.state
              ctx.pending = null
              if (chosenTier) ctx.recordTierPreferenceIfMeat(targetName)
              toolsExecuted.push(`add_item(${effectiveQty}x ${targetName})`)
              const addedLine = ctx.order.lines[ctx.order.lines.length - 1]
              const spoken = formatKoreSpokenOrderReadback(
                { ...ctx.order, lines: addedLine ? [addedLine] : [] },
                { lang: ctx.lang, includeTotal: false }
              ).itemsReadback
              return { reply: `${ctx.nextAck(ctx.lang)}, ${spoken}. ${ctx.nextTailPrompt()}` }
            }
          }
        }
      }
      return null
    }

    // 0c2) Respuesta de proteína (o combinación half-and-half / pollo / huevo aparte) para Breakfast Burrito genérico -> 0 ms!
    if (p.kind === 'breakfast_burrito' && !EXTRA_ITEM_IN_REPLY_RE.test(customerText)) {
      const bMap: ReadonlyArray<{ re: RegExp; sku: string; label: string }> = [
        { re: /\b(?:chorizos?|mexican\s+sausage)\b/i, sku: 'Burrito Huevos con Chorizo', label: 'Chorizo' },
        { re: /\b(?:jamon|ham)\b/i, sku: 'Burrito Huevos con Jamon', label: 'Jamon' },
        { re: /\b(?:asada|carne\s+asada|steak)\b/i, sku: 'Burrito Huevos con Asada', label: 'Asada' },
        { re: /\b(?:salchicha|(?<!mexican\s)sausage|wiener|weenie)\b/i, sku: 'Burrito Huevos con Salchicha', label: 'Salchicha' },
        { re: /\b(?:pollo|chicken)\b/i, sku: 'Burrito Huevos con Pollo', label: 'Pollo' },
        { re: /\b(?:pastor|al\s+pastor)\b/i, sku: 'Burrito Huevos con Pastor', label: 'Pastor' },
        { re: /\bcabeza\b/i, sku: 'Burrito Huevos con Cabeza', label: 'Cabeza' },
        { re: /\blengua\b/i, sku: 'Burrito Huevos con Lengua', label: 'Lengua' },
        { re: /\bbuche\b/i, sku: 'Burrito Huevos con Buche', label: 'Buche' },
        { re: /\bcarnitas?\b/i, sku: 'Burrito Huevos con Carnitas', label: 'Carnitas' },
        { re: /\bmexicana\b/i, sku: 'Burrito Huevos Mexicana', label: 'Mexicana' },
        { re: /\b(?:queso|cheese)\b/i, sku: 'Burrito Huevos con Queso', label: 'Queso' },
      ]
      const bMatches = bMap.filter((b) => b.re.test(norm))
      const meatMatches = bMatches.filter((b) => b.label !== 'Mexicana' && b.label !== 'Queso')
      let targetSku: string | null = null
      let targetMods: string[] = [...(p.modifiers || [])]
      let targetNotes = p.notes || ''
      if (meatMatches.length >= 2) {
        targetSku = `Burrito Huevos con ${meatMatches[0].label} y ${meatMatches[1].label}`
      } else if (bMatches.length === 1) {
        targetSku = bMatches[0].sku
      }
      if (targetSku) {
        const targetMenuItem = ctx.menu.find((m) => normalizeKoreText(m.name) === normalizeKoreText(targetSku)) || null
        const extraEggMods = extractTurnExplicitModifiersForItem(customerText, targetSku, targetMenuItem)
        for (const em of extraEggMods) {
          if (!targetMods.includes(em)) targetMods.push(em)
        }
        const replaceLine = p.lineId ? ctx.order.lines.find((l) => l.lineId === p.lineId) : undefined
        const out = replaceLine
          ? applyKoreTool(
              ctx.order,
              ctx.menu,
              'update_item',
              { line_id: replaceLine.lineId, item_name: targetSku, quantity: p.quantity || 1, modifiers: targetMods, notes: targetNotes },
              ctx.buildToolOpts(`${targetSku} regular`)
            )
          : applyKoreTool(
              ctx.order,
              ctx.menu,
              'add_item',
              { item_name: targetSku, quantity: p.quantity || 1, modifiers: targetMods, notes: targetNotes },
              ctx.buildToolOpts(`${targetSku} regular`)
            )
        if (out.result.ok) {
          ctx.order = out.state
          ctx.pending = null
          toolsExecuted.push(
            replaceLine
              ? `update_item:replace_breakfast_burrito(${replaceLine.lineId}->${targetSku})`
              : `add_item(${p.quantity || 1}x ${targetSku})`
          )
          const addedLine = replaceLine
            ? ctx.order.lines.find((l) => l.lineId === replaceLine.lineId)
            : ctx.order.lines[ctx.order.lines.length - 1]
          if (addedLine) {
            ctx.lastAddedLineId = addedLine.lineId
            ctx.lastAddedAtMs = Date.now()
          }
          const spoken = formatKoreSpokenOrderReadback(
            { ...ctx.order, lines: addedLine ? [addedLine] : [] },
            { lang: ctx.lang, includeTotal: false }
          ).itemsReadback
          const ack = ctx.nextAck(ctx.lang)
          return { reply: `${ack}, ${spoken}. ${ctx.nextTailPrompt()}` }
        }
      }
      return null
    }

    // 0c3) Respuesta de platillo tras carne(s) suelta(s) ("carnitas" o "uno de lengua y uno de cabeza" -> "¿Qué platillo?" -> "dos tacos", fix #222 + v1.6.37 #1a6412f3) -> 0 ms!
    if ((p.kind === 'dish_for_meat' || p.kind === 'dish') && (p.meat || (p.partialSelectedMeats && p.partialSelectedMeats.length > 0) || extractCanonicalMeats(p.rawDishName).length > 0) && !/\b(?:change|instead|actually|en\s+vez|cambia|cambiar|mejor)\b/i.test(norm)) {
      const dfmDishes: ReadonlyArray<{ re: RegExp; canonical: string; family?: 'burrito' | 'quesadilla' | 'mulita' }> = [
        { re: /\btacos?\b/i, canonical: 'Taco' },
        { re: /\bsopes?\b/i, canonical: 'Sope' },
        { re: /\btortas?\b/i, canonical: 'Torta' },
        { re: /\bnachos?\b/i, canonical: 'Super Nachos' },
        { re: /\bburr(?:it)?os?\b/i, canonical: 'Burrito', family: 'burrito' },
        { re: /\bquesadillas?\b/i, canonical: 'Quesadilla', family: 'quesadilla' },
        { re: /\bmulitas?\b/i, canonical: 'Mulita', family: 'mulita' },
      ]
      const hits = dfmDishes.filter((d) => d.re.test(norm))
      if (hits.length === 1) {
        const d = hits[0]
        const hasSuper = /\b(?:super|supreme|suprem[ao])\b/i.test(norm)
        const hasReg = /\b(?:regular|normal|sencill[ao])\b/i.test(norm)
        const multiMeatsFromPending =
          p.partialSelectedMeats && p.partialSelectedMeats.length >= 2
            ? p.partialSelectedMeats
            : extractCanonicalMeats(p.rawDishName).length >= 2
              ? extractCanonicalMeats(p.rawDishName).map((mt) => ({ meat: mt, qty: 1 }))
              : null
        if (multiMeatsFromPending && extractCanonicalMeats(customerText).length === 0) {
          const sampleBase = `${d.canonical} ${multiMeatsFromPending[0].meat}`
          const inheritedTier = d.family ? ctx.sessionMeatTierByFamily.get(d.family) : undefined
          if (d.family && !hasSuper && !hasReg && !inheritedTier && !ctx.autoDefaultRegular && ctx.itemHasSuperCounterpart(sampleBase)) {
            const totalMultiQty = multiMeatsFromPending.reduce((s, e) => s + e.qty, 0)
            ctx.pending = {
              kind: 'tier',
              rawDishName: d.canonical,
              quantity: totalMultiQty,
              partialSelectedMeats: multiMeatsFromPending,
              tierAskCount: 1,
              askedAtMs: Date.now(),
            }
            return {
              reply: formatRegularOrSuperQuestion(d.canonical, totalMultiQty, ctx.lang),
              clipKey: pickTierClipKey(d.canonical, totalMultiQty, ctx.lang),
            }
          }
          const chosenMultiTier = d.family ? (hasSuper ? 'super' : inheritedTier || 'regular') : null
          let nextOrder = ctx.order
          const addedMultiLines = []
          let allMultiOk = true
          for (const entry of multiMeatsFromPending) {
            const baseSku = `${d.canonical} ${entry.meat}`
            const finalSku =
              chosenMultiTier === 'super' && ctx.itemHasSuperCounterpart(baseSku) ? `Super ${baseSku}` : baseSku
            const mods = d.canonical === 'Super Nachos' ? ['Queso on the chips'] : []
            const outM = applyKoreTool(
              nextOrder,
              ctx.menu,
              'add_item',
              { item_name: finalSku, quantity: entry.qty, modifiers: mods, notes: '' },
              ctx.buildToolOpts(`${finalSku} ${chosenMultiTier || ''}`.trim())
            )
            if (outM.result.ok) {
              nextOrder = outM.state
              toolsExecuted.push(`add_item:dish_for_multi_meat(${entry.qty}x ${finalSku})`)
              const lastAdded = nextOrder.lines[nextOrder.lines.length - 1]
              if (lastAdded) addedMultiLines.push(lastAdded)
            } else {
              allMultiOk = false
              break
            }
          }
          if (allMultiOk && addedMultiLines.length > 0) {
            ctx.order = nextOrder
            ctx.pending = null
            if (d.family) ctx.recordTierPreferenceIfMeat(addedMultiLines[0].name)
            ctx.lastAddedLineId = addedMultiLines[addedMultiLines.length - 1].lineId
            ctx.lastAddedAtMs = Date.now()
            const spoken = formatKoreSpokenOrderReadback(
              { ...ctx.order, lines: addedMultiLines },
              { lang: ctx.lang, includeTotal: false }
            ).itemsReadback
            return { reply: `${ctx.ackForLines(addedMultiLines, ctx.lang)}, ${spoken}. ${ctx.nextTailPrompt()}` }
          }
        }
        const turnHasExplicitDishQty =
          /\b(?:\d+|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|veinte|treinta|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|a\s+couple|par\s+de)\b/i.test(
            norm
          ) || ((p.quantity || 1) <= 1 && /\b(?:un|una|a|an)\s+(?:tacos?|sopes?|tortas?|burritos?|quesadillas?|mulitas?)\b/i.test(norm))
        const extractedNearDish = turnHasExplicitDishQty
          ? extractExplicitQuantityNearDish(customerText, d.canonical)
          : 1
        const turnExplicitlySingular =
          /\b(?:un|una|uno|one|a|an|solo\s+un[ao]?|just\s+one|only\s+one)\b/i.test(norm) || /\b1\b/.test(norm)
        const q =
          extractedNearDish >= 2
            ? extractedNearDish
            : turnExplicitlySingular
              ? 1
              : Math.max(1, p.quantity || 1)
        const explicitTurnMeats = extractCanonicalMeats(customerText)
        const pendingFallbackMeat = extractCanonicalMeats(p.rawDishName)[0]
        const resolvedMeat = explicitTurnMeats.length === 1 ? explicitTurnMeats[0] : (p.meat || pendingFallbackMeat)
        if (!resolvedMeat) return null
        const baseName = `${d.canonical} ${resolvedMeat}`
        if (d.family && !hasSuper && !hasReg && !ctx.autoDefaultRegular && ctx.itemHasSuperCounterpart(baseName)) {
          const inherited = ctx.sessionMeatTierByFamily.get(d.family)
          if (!inherited) {
            ctx.pending = {
              kind: 'tier',
              rawDishName: baseName,
              quantity: q,
              meat: resolvedMeat,
              tierAskCount: 1,
              askedAtMs: Date.now(),
            }
            return {
              reply: formatRegularOrSuperQuestion(baseName, q, ctx.lang),
              clipKey: pickTierClipKey(baseName, q, ctx.lang),
            }
          }
        }
        const finalName =
          d.family && hasSuper && ctx.itemHasSuperCounterpart(baseName) ? `Super ${baseName}` : baseName
        const mods = d.canonical === 'Super Nachos' ? ['Queso on the chips'] : []
        const tierHint = d.family ? (hasSuper ? 'super' : 'regular') : ''
        const out = applyKoreTool(
          ctx.order,
          ctx.menu,
          'add_item',
          { item_name: finalName, quantity: q, modifiers: mods, notes: '' },
          ctx.buildToolOpts(`${finalName} ${tierHint}`.trim())
        )
        if (out.result.ok) {
          ctx.order = out.state
          ctx.pending = null
          if (d.family) ctx.recordTierPreferenceIfMeat(finalName)
          toolsExecuted.push(`add_item:dish_for_meat(${q}x ${finalName})`)
          const addedLine = ctx.order.lines[ctx.order.lines.length - 1]
          if (addedLine) {
            ctx.lastAddedLineId = addedLine.lineId
            ctx.lastAddedAtMs = Date.now()
          }
          const spoken = formatKoreSpokenOrderReadback(
            { ...ctx.order, lines: addedLine ? [addedLine] : [] },
            { lang: ctx.lang, includeTotal: false }
          ).itemsReadback
          const ack = addedLine ? ctx.ackForLines([addedLine], ctx.lang) : ctx.nextAck(ctx.lang)
          return { reply: `${ack}, ${spoken}. ${ctx.nextTailPrompt()}` }
        }
      }
      return null
    }

    // 0d) Respuesta de tortilla ("maíz"/"corn"/"horn", "harina"/"flour"/"flower", "mitad y mitad"/"both", "sin tortillas") -> 0 ms!
    if (p.kind === 'tortilla' && !EXTRA_ITEM_IN_REPLY_RE.test(customerText)) {
      const wantsHalf = /\b(?:mitad\s+y\s+mitad|half\s+and\s+half|las\s+dos|los\s+dos|ambas|both|half\s+flour|half\s+corn)\b/i.test(norm)
      const wantsNone = /\b(?:sin\s+tortillas?|no\s+tortillas?|ninguna|none)\b/i.test(norm)
      const wantsCorn = /\b(?:maiz|mais|corn|horn|born)\b/i.test(norm)
      const wantsFlour = /\b(?:harina|flour|flower)\b/i.test(norm)
      const mod = wantsNone
        ? 'No Tortillas'
        : wantsHalf || (wantsCorn && wantsFlour)
          ? 'Half Flour/Corn'
          : wantsCorn
            ? 'Corn Tortilla'
            : wantsFlour
              ? 'Flour Tortilla'
              : null
      if (mod) {
        // v1.6.42 (#816): resolver Orden de Tortillas ($1.59 — jamás Dz $4.49)
        if (/^orden\s+de\s+tortillas$/i.test(normalizeKoreText(p.rawDishName || ''))) {
          if (mod === 'No Tortillas') {
            ctx.pending = null
            toolsExecuted.push('cancel_pending:orden_tortillas')
            const reply =
              ctx.lang === 'en'
                ? `No problem, I won't add the tortillas. ${ctx.nextTailPrompt()}`
                : `Sin problema, no agrego las tortillas. ${ctx.nextTailPrompt()}`
            return { reply }
          }
          const qTort = Math.max(1, p.quantity || 1)
          const tortSku = mod === 'Flour Tortilla' ? 'Orden Harina' : 'Tortilla de Maiz'
          const outT = applyKoreTool(
            ctx.order,
            ctx.menu,
            'add_item',
            { item_name: tortSku, quantity: qTort, modifiers: [], notes: '' },
            ctx.buildToolOpts(tortSku)
          )
          if (outT.result.ok) {
            ctx.order = outT.state
            ctx.pending = null
            toolsExecuted.push(`add_item:orden_tortillas(${qTort}x ${tortSku})`)
            const addedLine = ctx.order.lines[ctx.order.lines.length - 1]
            if (addedLine) {
              ctx.lastAddedLineId = addedLine.lineId
              ctx.lastAddedAtMs = Date.now()
            }
            const labelEs =
              tortSku === 'Orden Harina'
                ? qTort > 1 ? `${qTort} órdenes de tortillas de harina` : '1 orden de tortillas de harina'
                : qTort > 1 ? `${qTort} órdenes de tortillas de maíz` : '1 orden de tortillas de maíz'
            const labelEn =
              tortSku === 'Orden Harina'
                ? qTort > 1 ? `${qTort} orders of flour tortillas` : '1 order of flour tortillas'
                : qTort > 1 ? `${qTort} orders of corn tortillas` : '1 order of corn tortillas'
            const reply =
              ctx.lang === 'en'
                ? `${ctx.nextAck(ctx.lang)}, ${labelEn}. ${ctx.nextTailPrompt()}`
                : `${ctx.nextAck(ctx.lang)}, ${labelEs}. ${ctx.nextTailPrompt()}`
            return { reply }
          }
        }
        // Fix v1.6.1 (514af61e): defensa adicional si un pending='tortilla' heredado apuntaba a un Burrito/Taco/Sope sin grupo Tortillas
        const targetDishName = p.lineId
          ? ctx.order.lines.find((l) => l.lineId === p.lineId)?.name || p.rawDishName
          : p.rawDishName
        if (!ctx.itemHasTortillaChoiceGroup(targetDishName)) {
          ctx.pending = null
          const isBurrito = /\bburrito\b/i.test(targetDishName)
          const isSope = /\bsope\b/i.test(targetDishName)
          const isTaco = /^taco\b/i.test(targetDishName.trim()) && !/^taco\s+plate\b/i.test(targetDishName.trim())
          if (isBurrito) {
            toolsExecuted.push('guard:tortilla_pending_on_burrito')
            return {
              reply: wantsCorn && !wantsFlour
                ? ctx.lang === 'en'
                  ? 'Sorry, our burritos only come in a flour tortilla. Anything else?'
                  : 'Disculpe, nuestros burritos solo se preparan en tortilla de harina. ¿Algo más?'
                : ctx.lang === 'en'
                  ? 'Yes, our burritos already come in a flour tortilla. Anything else?'
                  : 'Sí, los burritos ya van en tortilla de harina. ¿Algo más?',
            }
          }
          if (isTaco || isSope) {
            toolsExecuted.push('guard:tortilla_pending_on_corn_only')
            const itemEs = isSope ? 'sopes' : 'tacos'
            const itemEn = isSope ? 'sopes' : 'tacos'
            return {
              reply: wantsFlour && !wantsCorn
                ? ctx.lang === 'en'
                  ? `Sorry, our ${itemEn} only come on corn ${isSope ? 'masa' : 'tortillas'}. Anything else?`
                  : `Disculpe, nuestros ${itemEs} solo van en ${isSope ? 'masa de maíz' : 'tortilla de maíz'}. ¿Algo más?`
                : ctx.lang === 'en'
                  ? `Yes, our ${itemEn} already come on corn ${isSope ? 'masa' : 'tortillas'}. Anything else?`
                  : `Sí, los ${itemEs} ya van en ${isSope ? 'masa de maíz' : 'tortilla de maíz'}. ¿Algo más?`,
            }
          }
          return {
            reply: ctx.lang === 'en'
              ? 'Which item did you mean for the tortillas?'
              : '¿Para qué platillo me indicaba las tortillas?',
          }
        }
        const out = p.lineId
          ? applyKoreTool(
              ctx.order,
              ctx.menu,
              'update_item',
              { line_id: p.lineId, add_modifiers: [mod] },
              ctx.buildToolOpts(customerText)
            )
          : applyKoreTool(
              ctx.order,
              ctx.menu,
              'add_item',
              {
                item_name: p.rawDishName,
                quantity: p.quantity || 1,
                modifiers: mergeModifiersUnique(p.modifiers, [mod]),
                notes: p.notes || '',
              },
              ctx.buildToolOpts(`${p.rawDishName} ${mod}`)
            )
        if (out.result.ok) {
          ctx.order = out.state
          ctx.pending = null
          toolsExecuted.push(`${p.lineId ? 'update_item' : 'add_item'}(${mod})`)
          const ack = ctx.nextAck(ctx.lang)
          const targetLine = p.lineId
            ? ctx.order.lines.find((l) => l.lineId === p.lineId)
            : ctx.order.lines[ctx.order.lines.length - 1]
          if (targetLine) {
            const spoken = formatKoreSpokenOrderReadback(
              { ...ctx.order, lines: [targetLine] },
              { lang: ctx.lang, includeTotal: false }
            ).itemsReadback
            return { reply: `${ack}, ${spoken}. ${ctx.nextTailPrompt()}` }
          }
          const label =
            mod === 'No Tortillas'
              ? ctx.lang === 'en'
                ? 'no tortillas'
                : 'sin tortillas'
              : mod === 'Half Flour/Corn'
                ? ctx.lang === 'en'
                  ? 'half flour and half corn tortillas'
                  : 'mitad tortillas de harina y mitad de maíz'
                : mod === 'Corn Tortilla'
                  ? ctx.lang === 'en'
                    ? 'corn tortillas'
                    : 'tortillas de maíz'
                  : ctx.lang === 'en'
                    ? 'flour tortillas'
                    : 'tortillas de harina'
          const prepWord = mod === 'No Tortillas' ? '' : ctx.lang === 'en' ? 'with ' : 'con '
          return { reply: `${ack}, ${prepWord}${label}. ${ctx.nextTailPrompt()}` }
        }
        const failMsgLow = String((out.result as Record<string, unknown>).message || '').toLowerCase()
        if (!p.lineId && failMsgLow.includes('huevos modifiers')) {
          const carriedMods = mergeModifiersUnique(p.modifiers, [mod])
          ctx.pending = {
            kind: 'egg_style',
            rawDishName: p.rawDishName,
            quantity: p.quantity || 1,
            modifiers: carriedMods,
            notes: p.notes || '',
            askedAtMs: Date.now(),
          }
          toolsExecuted.push(`clarify:egg_style_after_tortilla(${p.rawDishName})`)
          return {
            reply:
              ctx.lang === 'en'
                ? 'How would you like your eggs: scrambled, over easy, medium well, well done, or no yolk?'
                : '¿Cómo prefiere sus huevos: revueltos, over easy, término medio, bien cocidos o sin yema?',
          }
        }
      }
      return null
    }

    // 0d2) Estilo de cocción de huevo para Huevos Rancheros / desayunos (v1.6.22, #382e37e8) -> 0 ms!
    if (p.kind === 'egg_style') {
      const eggNorm = norm
      const eggMod =
        /\b(?:sin\s+yemas?|no\s+yolks?|solo\s+claras?|puras?\s+claras?|egg\s+whites?)\b/i.test(eggNorm)
          ? 'No Yolk'
          : /\b(?:over\s+easy|tiernit[oa]s?|tiern[oa]s?|yema\s+suave|bland[oa]s?)\b/i.test(eggNorm)
            ? 'Over Easy'
            : /\b(?:revuelt[oa]s?|scrambled)\b/i.test(eggNorm)
              ? 'Scrambled'
              : /\b(?:sunny\s+side\s+up|estrellad[oa]s?|sin\s+voltear)\b/i.test(eggNorm)
                ? 'Sunny Side Up'
                : /\b(?:medium\s+well|t[eé]rmino\s+medio|medio\s+cocid[oa]s?)\b/i.test(eggNorm)
                  ? 'Medium Well'
                  : /\b(?:well\s+done|over\s+hard|bien\s+cocid[oa]s?|bien\s+cocinad[oa]s?|bien\s+hech[oa]s?|hard)\b/i.test(eggNorm)
                    ? 'Well Done'
                    : null
      if (eggMod) {
        const nextMods = mergeModifiersUnique(p.modifiers, [eggMod])
        const out = applyKoreTool(
          ctx.order,
          ctx.menu,
          'add_item',
          { item_name: p.rawDishName, quantity: p.quantity || 1, modifiers: nextMods, notes: p.notes || '' },
          ctx.buildToolOpts(`${p.rawDishName} ${eggMod}`)
        )
        if (out.result.ok) {
          ctx.order = out.state
          ctx.pending = null
          toolsExecuted.push(`add_item:egg_style(${p.quantity || 1}x ${p.rawDishName}[${eggMod}])`)
          const addedLine = ctx.order.lines[ctx.order.lines.length - 1]
          const spoken = formatKoreSpokenOrderReadback(
            { ...ctx.order, lines: addedLine ? [addedLine] : [] },
            { lang: ctx.lang, includeTotal: false }
          ).itemsReadback
          return { reply: `${ctx.nextAck(ctx.lang)}, ${spoken}. ${ctx.nextTailPrompt()}` }
        }
        const failMsgLow = String((out.result as Record<string, unknown>).message || '').toLowerCase()
        if (failMsgLow.includes('tortilla')) {
          ctx.pending = {
            kind: 'tortilla',
            rawDishName: p.rawDishName,
            quantity: p.quantity || 1,
            modifiers: nextMods,
            notes: p.notes || '',
            askedAtMs: Date.now(),
          }
          toolsExecuted.push(`clarify:tortilla_after_egg_style(${p.rawDishName})`)
          return {
            reply: ctx.lang === 'en' ? 'Corn or flour tortillas?' : '¿Con tortillas de maíz o de harina?',
          }
        }
      }
      return null
    }

    // 0e) Respuesta de color de salsa ("verde"/"green", "roja"/"red", "las dos"/"los dos"/"both", "sin salsa") -> aplica a TODAS las líneas pendientes y auto-confirma si venía de "Es todo" (fix 01:49 AM)!
    // Fix #782: si además trae otra cláusula/modificador ("Sin salsa pero con queso"), NO usar Fast-Path para no perder el segundo cambio!
    // Fix v1.6.38 (P0-3, #85): limpiar calificadores inocuos ("extra", "aparte", "on the side", "salsa") para que "verde extra" resuelva en 0 ms
    // y un "extra" / "salsa" / "on the side" sin color re-pregunte determinísticamente "¿La prefiere salsa verde o salsa roja?" sin que el LLM invente Salsa Roja.
    const normNoSalsaClause = norm
      .replace(/\b(?:sin|no|without|ninguna|none|no\s+quiero)\s+(?:la\s+|any\s+)?salsas?\b/gi, ' ')
      .replace(/\b(?:con|with)?\s*(?:salsa\s+)?(?:verde|roja|green|red)(?:\s+salsa|\s+sauce)?\b/gi, ' ')
      .replace(/\b(?:de\s+)?(?:las\s+dos|los\s+dos|ambas|both)\b/gi, ' ')
      .replace(/\b(?:salsas?|sauces?|extra|aparte|on\s+the\s+side|al\s+lado|a\s+un\s+lado|por\s+favor|please|gracias|thanks|si|s[ií]|yes|yeah|un\s+poco|poquit[ao]s?|mas|m[aá]s|more)\b/gi, ' ')
      .trim()
    const salsaReplyHasExtraMod =
      MODIFIER_IN_REPLY_RE.test(normNoSalsaClause) ||
      /\b(?:pero|but|queso|cheese|crema|guac\w*|aguacate|cebolla|cilantro|frijol\w*|arroz|tomate|lechuga|mayo|doble|double)\b/i.test(
        normNoSalsaClause
      )
    if (p.kind === 'salsa_color' && !EXTRA_ITEM_IN_REPLY_RE.test(customerText) && !salsaReplyHasExtraMod) {
      const wantsNone = /\b(?:sin\s+salsa|no\s+salsa|ninguna|neither|none|no\s+quiero\s+salsa)\b/i.test(norm)
      const wantsGreen = !wantsNone && /\b(?:verde|green)\b/i.test(norm)
      const wantsRed = !wantsNone && /\b(?:roja|red)\b/i.test(norm)
      const wantsBoth = !wantsNone && /\b(?:las\s+dos|los\s+dos|de\s+las\s+dos|ambas|both|dos)\b/i.test(norm)
      const salsaMods = wantsNone
        ? ['Sin Salsa']
        : wantsBoth || (wantsGreen && wantsRed)
          ? ['Salsa Verde', 'Salsa Roja']
          : wantsGreen
            ? ['Salsa Verde']
            : wantsRed
              ? ['Salsa Roja']
              : []
      if (salsaMods.length === 0) {
        ctx.pending = { ...p, askedAtMs: Date.now() }
        toolsExecuted.push('clarify:salsa_color_reask')
        return {
          reply:
            ctx.lang === 'en'
              ? 'Would you like green salsa or red salsa?'
              : '¿La prefiere salsa verde o salsa roja?',
        }
      }
      if (salsaMods.length > 0) {
        const linesNeedingSalsa = ctx.order.lines.filter((l) => l.needsSalsaChoice)
        const fallbackLine =
          (p.lineId ? ctx.order.lines.find((l) => l.lineId === p.lineId) : undefined) ||
          [...ctx.order.lines].reverse().find((l) => !ANY_DRINK_LINE_RE.test(l.name)) ||
          ctx.order.lines[ctx.order.lines.length - 1]
        const targetLines = linesNeedingSalsa.length > 0 ? linesNeedingSalsa : fallbackLine ? [fallbackLine] : []
        let updatedCount = 0
        for (const tLine of targetLines) {
          const out = applyKoreTool(
            ctx.order,
            ctx.menu,
            'update_item',
            { line_id: tLine.lineId, add_modifiers: salsaMods },
            ctx.buildToolOpts(customerText)
          )
          if (out.result.ok) {
            ctx.order = out.state
            updatedCount++
            toolsExecuted.push(`update_item(${tLine.lineId}:${salsaMods.join('+')})`)
          }
        }
        if (updatedCount > 0) {
          const shouldAutoConfirm = Boolean(p.confirmAfterResolve)
          ctx.pending = null
          if (shouldAutoConfirm && ctx.order.lines.every((l) => !l.needsSalsaChoice)) {
            if (ctx.canAdvanceSubOrder()) {
              return ctx.advanceSubOrderAndReply(askedTotal, toolsExecuted)
            }
            const conf = applyKoreTool(ctx.order, ctx.menu, 'confirm_order', {}, ctx.buildToolOpts(customerText))
            ctx.order = conf.state
            const cRes = conf.result as Record<string, unknown>
            toolsExecuted.push(`confirm_order:${cRes.ok === true ? 'ok' : String(cRes.error_code || 'err')}`)
            if (cRes.ok === true && ctx.order.status === 'confirmed') {
              return {
                reply: ctx.buildConsolidatedConfirmScript(false),
                shouldCloseSession: true,
                closeReason: 'order_confirmed',
              }
            }
          }
          const ack = ctx.nextAck(ctx.lang)
          const salsaLabel = wantsNone
            ? ctx.lang === 'en'
              ? 'no salsa'
              : 'sin salsa'
            : salsaMods.length === 2
              ? ctx.lang === 'en'
                ? 'green and red salsa'
                : 'salsa verde y roja'
              : salsaMods[0] === 'Salsa Verde'
                ? ctx.lang === 'en'
                  ? 'green salsa'
                  : 'salsa verde'
                : ctx.lang === 'en'
                  ? 'red salsa'
                  : 'salsa roja'
          return { reply: `${ack}, ${salsaLabel}. ${ctx.nextTailPrompt()}` }
        }
      }
      return null
    }

    // Si el cliente además de aclarar agrega otros platillos/bebidas -> delegar al LLM completo
    // v1.6.44 (ff580c36): en `coffee_type`, repetir "large coffee pero de olla" NO es un platillo extra.
    const hasNonCoffeeItemInCoffeeReply =
      p.kind === 'coffee_type' &&
      !/\b(?:tacos?|burritos?|tortas?|quesadillas?|mulitas?|sopes?|nachos?|platos?|horchatas?|jamaicas?|tamarindos?|champurrados?|cocas?|cokes?|sprites?|fantas?|flan|cheesecake|huevos?|eggs?|chilaquiles|tamal|frijol|beans?|arroz|rice|guac|y\s+(?:un|una|dos|tres|\d+)|and\s+(?:a|an|two|three|\d+))\b/i.test(
        norm
      )
    if (EXTRA_ITEM_IN_REPLY_RE.test(customerText) && !hasNonCoffeeItemInCoffeeReply) {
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
          ctx.order,
          ctx.menu,
          'add_item',
          { item_name: p.rawDishName, quantity: p.quantity },
          ctx.buildToolOpts(customerText)
        )
        ctx.pending = null
        if (out.result.ok) {
          ctx.order = out.state
          toolsExecuted.push(`add_item(${p.quantity}x ${p.rawDishName})`)
          const ack = ctx.nextAck(ctx.lang)
          const reply =
            ctx.lang === 'en'
              ? `${ack}, ${p.quantity} asada ${p.quantity === 1 ? 'sope' : 'sopes'}. Anything else?`
              : `${ack}, ${p.quantity === 1 ? 'un sope' : `${p.quantity} sopes`} de asada. ¿Algo más?`
          return { reply }
        }
      }
      return null
    }

    // A2) Confirmación fonética de Burrito ("un poquito de cabeza" -> "Sí, regular" / "Super" / "Sí")
    if (p.kind === 'burrito_confirm') {
      const wantsSuper = /\b(?:super|supreme|grande|large)\b/i.test(norm)
      const wantsRegular = /\b(?:regular|normal|sencillo|chico|small)\b/i.test(norm) || CONFIRM_YES_RE.test(norm)
      if (wantsSuper || wantsRegular) {
        const chosenTier: 'super' | 'regular' = wantsSuper ? 'super' : 'regular'
        const targetName = chosenTier === 'super' ? `Super ${p.rawDishName}` : p.rawDishName
        const out = applyKoreTool(
          ctx.order,
          ctx.menu,
          'add_item',
          { item_name: targetName, quantity: p.quantity },
          ctx.buildToolOpts(`${targetName} ${chosenTier}`)
        )
        ctx.pending = null
        if (out.result.ok) {
          ctx.order = out.state
          ctx.recordTierPreferenceIfMeat(targetName)
          toolsExecuted.push(`add_item(${p.quantity}x ${targetName})`)
          const addedLine = ctx.order.lines[ctx.order.lines.length - 1]
          const spoken = formatKoreSpokenOrderReadback(
            { ...ctx.order, lines: addedLine ? [addedLine] : [] },
            { lang: ctx.lang, includeTotal: false }
          ).itemsReadback
          const ack = ctx.nextAck(ctx.lang)
          const alsoDone =
            /\b(?:ya\s+es\s+todo|es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|solamente(?:\s+eso)?|nada\s+m[aá]s|that'?s\s+(?:it|all|everything)|nothing\s+else)\b/i.test(
              customerText
            )
          if (alsoDone) {
            if (ctx.canAdvanceSubOrder()) {
              return ctx.advanceSubOrderAndReply(askedTotal, toolsExecuted)
            }
            const closingOffer = ctx.getMissingClosingDrinkDessertOffer?.(customerText)
            if (closingOffer) {
              toolsExecuted.push('closing:offer_drink_or_dessert')
              return { reply: closingOffer.reply, clipKey: closingOffer.clipKey }
            }
            const conf = applyKoreTool(ctx.order, ctx.menu, 'confirm_order', {}, ctx.buildToolOpts(customerText))
            if ((conf.result as Record<string, unknown>).ok === true && conf.state.status === 'confirmed') {
              ctx.order = conf.state
              toolsExecuted.push('confirm_order:ok')
              return {
                reply: ctx.buildConsolidatedConfirmScript(askedTotal),
                shouldCloseSession: true,
                closeReason: 'order_confirmed',
              }
            }
          }
          if (askedTotal) {
            const totalsNow = computeKoreTotals(ctx.order, ctx.taxRatePct, { applyTacoTuesday: true, now: ctx.getSessionNow() })
            const totalClause =
              ctx.lang === 'en'
                ? `Your total with tax is ${formatKoreUsd(totalsNow.totalCents)}. Would you like anything else, or is that everything?`
                : `Su total con impuesto es de ${formatKoreSpokenUsdEs(totalsNow.totalCents)}. ¿Le gustaría agregar algo más o sería todo?`
            return { reply: `${ack}, ${spoken}. ${totalClause}` }
          }
          return {
            reply: `${ack}, ${spoken}. ${ctx.nextTailPrompt()}`,
          }
        }
      }
      return null
    }

    // A3) Confirmación de tipo de café pendiente ("regular" / "de la olla") -> agrega el café en 0 ms para que el siguiente turno ("cuatro y cuatro") lo actualice!
    if (p.kind === 'coffee_type' || p.kind === 'coffee_type_and_condiments') {
      const wantsOlla = /\b(?:de\s+(?:la\s+)?olla|olla|cinnamon|canela)\b/i.test(norm)
      const wantsReg = /\b(?:regular|normal|americano|black|negro)\b/i.test(norm)
      const askedExplicitSize = /\b(?:large|larger|bigger|medium|med|small|smaller|grande|mediano|mediana|chico|chica)\b/i.test(norm)
      if (wantsOlla !== wantsReg) {
        const targetCoffee = wantsOlla ? 'Café de olla' : 'Coffee'
        const out = applyKoreTool(
          ctx.order,
          ctx.menu,
          'add_item',
          { item_name: targetCoffee, quantity: p.quantity || 1 },
          ctx.buildToolOpts(`${targetCoffee} ${customerText}`)
        )
        if (out.result.ok) {
          ctx.order = out.state
          const addedLine = ctx.order.lines[ctx.order.lines.length - 1]
          ctx.pending = {
            kind: 'coffee_condiments',
            rawDishName: targetCoffee,
            quantity: p.quantity || 1,
            lineId: addedLine?.lineId,
            askedAtMs: Date.now(),
          }
          toolsExecuted.push(`add_item(${p.quantity || 1}x ${targetCoffee})`)
          const ack = ctx.nextAck(ctx.lang)
          const oneSizeNote = askedExplicitSize
            ? ctx.lang === 'en'
              ? 'our coffee comes in one size only — '
              : 'nuestro café viene en un solo tamaño — '
            : ''
          const reply =
            ctx.lang === 'en'
              ? `${ack}, ${oneSizeNote}${wantsOlla ? 'Café de Olla' : 'regular coffee'}. How many creamers and sugars would you like?`
              : `${ack}, ${oneSizeNote}${wantsOlla ? 'café de la olla' : 'café regular'}. ¿Cuántas cremas y sobres de azúcar va a querer?`
          return { reply }
        }
      }
      return null
    }

    // A4) Café negro / sin extras / "ya trae azúcar, está bien así" / "okay, está bien" tras preguntar cremas y azúcar (#1401 + 785bee61 + v1.6.44 ff580c36) -> 0 ms!
    if (p.kind === 'coffee_condiments') {
      const hasAddedCondimentCount =
        /\b(?:\d+|un[ao]?|dos|tres|cuatro|cinco|one|two|three|four|five)\s+(?:cremas?|creamers?|creams?|az[uú]car(?:es)?|sugars?|sobres?|packets?)\b/i.test(
          norm
        )
      const wantsBlackExact =
        /^(?:(?:no|nada|solo|just|only|por\s+favor|please|gracias|thanks)\s*,?\s*)*(?:negro|black|plain|sin\s+nada|nada|sin\s+crema(?:\s+(?:ni|y)\s+az[uú]car)?|no\s+cream(?:\s+(?:or|and)\s+sugar)?|as[ií]\s+solo|as[ií]\s+est[aá]\s+bien|(?:(?:el|un|the)\s+)?(?:pur[oa]\s+)?(?:caf[eé](?:\s+de\s+(?:la\s+)?olla)?|coffee)(?:\s+only)?|solo\s+(?:el\s+)?(?:pur[oa]\s+)?caf[eé]|nom[aá]s\s+(?:el\s+)?caf[eé]|nada\s+m[aá]s\s+(?:el\s+)?caf[eé])(?:\s*,?\s*(?:solo|only|plain|negro|black|gracias|thanks|por\s+favor|please))*[.!?]*$/i.test(
          norm
        )
      const wantsAsIsOrAlreadySweet =
        !hasAddedCondimentCount &&
        (/\b(?:ya\s+(?:trae|lleva|tiene)\s+az[uú]car|already\s+(?:has|comes?\s+with)\s+sugar|as[ií]\s+est[aá]\s+bien|est[aá]\s+bien\s+as[ií]|as[ií]\s+sin\s+(?:nada|extras?)|sin\s+extras?|no\s+extras?|that'?s\s+fine(?:\s+as\s+is|\s+like\s+that)?|it'?s\s+fine(?:\s+as\s+is|\s+like\s+that)?|leave\s+it\s+as\s+is|just\s+as\s+is)\b/i.test(
          norm
        ) ||
          /^(?:(?:ok|okay|okey|si|s[ií]|yes|yeah|ya|bueno|ah|oh)\s*,?\s*)*(?:est[aá]\s+bien|that'?s\s+fine|it'?s\s+fine|all\s+good|sounds\s+good)(?:\s*,?\s*(?:gracias|thanks|thank\s+you))?[.!?]*$/i.test(
            norm
          ))
      if (wantsBlackExact || wantsAsIsOrAlreadySweet) {
        ctx.pending = null
        const isOllaCoffee = /\bolla\b/i.test(p.rawDishName || '') || /\b(?:az[uú]car|sugar)\b/i.test(norm)
        const reply = isOllaCoffee
          ? ctx.lang === 'en'
            ? `${ctx.nextAck('en')}, just as it comes. ${ctx.nextTailPrompt()}`
            : `${ctx.nextAck('es')}, así sin extras. ${ctx.nextTailPrompt()}`
          : ctx.lang === 'en'
            ? `${ctx.nextAck('en')}, black coffee. ${ctx.nextTailPrompt()}`
            : `${ctx.nextAck('es')}, café negro. ${ctx.nextTailPrompt()}`
        return { reply }
      }
      return null
    }

    // B) Regular vs Super — negaciones ("No super, regular"), `Meat Only Super Burrito`, y modificadores explícitos ("Super, sin crema y con salsa verde")
    if (p.kind === 'tier') {
      const wantsLightRiceTier =
        /\b(?:poco|poquito|menos|light|easy|less)\s+(?:de\s+)?(?:arroz|rice)\b/i.test(customerText) &&
        !/\b(?:sin|no|without|nada\s+de)\s+(?:arroz|rice)\b/i.test(customerText)
      const wantsLightBeansTier =
        /\b(?:pocos?|poquitos?|menos|light|easy|less)\s+(?:de\s+)?(?:frijol(?:es)?|beans?)\b/i.test(customerText) &&
        !/\b(?:sin|no|without|nada\s+de)\s+(?:frijol(?:es)?|beans?)\b/i.test(customerText)
      const tierTextForModCheck = customerText
        .replace(/\b(?:con\s+|with\s+)?(?:poco|poquito|menos|light|easy|less)\s+(?:de\s+)?(?:arroz|rice)\b/gi, ' ')
        .replace(/\b(?:con\s+|with\s+)?(?:pocos?|poquitos?|menos|light|easy|less)\s+(?:de\s+)?(?:frijol(?:es)?|beans?)\b/gi, ' ')
        .trim()
      let extraMods: string[] = []
      if (MODIFIER_IN_REPLY_RE.test(tierTextForModCheck)) {
        const extracted = extractExplicitModifiers(tierTextForModCheck)
        // v1.6.54 (08:41 AM): si el cliente dio modificadores ("con queso adentro y cilantro y cebolla") sin decir Regular/Super,
        // guardar los modificadores en ctx.pending para no perderlos aunque se delegue al LLM o se vuelva a preguntar!
        const inlineCheese =
          /\b(?:con|with)\s+(?:jack\s+)?(?:queso|cheese)\b|\b(?:queso|cheese)\s+(?:adentro|inside)\b/i.test(tierTextForModCheck) &&
          !/\b(?:sin|no|without)\s+(?:jack\s+)?(?:queso|cheese)\b/i.test(tierTextForModCheck)
        const partialMods = inlineCheese && !extracted.mods.includes('Jack Cheese') ? [...extracted.mods, 'Jack Cheese'] : extracted.mods
        if (partialMods.length > 0 && !/\b(?:supers?|supreme|suprem[ao]s?|regular(?:es)?|normal(?:es)?|sencill[ao]s?|chicos?|chicas?|small|grandes?|large)\b/i.test(norm)) {
          ctx.pending = {
            ...p,
            modifiers: mergeModifiersUnique(p.modifiers || [], partialMods),
            askedAtMs: Date.now(),
          }
        }
        // Si hay modificadores complejos no reconocidos (ej. "tortilla dorada", "mitad pastor", "aparte"), delegar al LLM
        if (extracted.mods.length === 0 || extracted.remaining.length > 0) {
          return null
        }
        extraMods = partialMods
      }
      let resolvedTierNotes = p.notes || ''
      if (wantsLightRiceTier) resolvedTierNotes = appendNoteUnique(resolvedTierNotes, 'Poco arroz')
      if (wantsLightBeansTier) resolvedTierNotes = appendNoteUnique(resolvedTierNotes, 'Pocos frijoles')
      const cleanTierMods = (mods: string[]) =>
        mods.filter((m) => {
          const mn = normalizeKoreText(m)
          if ((wantsLightRiceTier || /\bpoco\s+arroz\b/i.test(resolvedTierNotes)) && /^no\s+rice$/i.test(mn)) return false
          if ((wantsLightBeansTier || /\bpocos?\s+frijol(?:es)?\b/i.test(resolvedTierNotes)) && /^no\s+beans?$/i.test(mn)) return false
          return true
        })

      // v1.6.55 (#7): aceptar plurales españoles ("regulares", "normales", "sencillas", "grandes", "supremas", "supers")!
      const negatedSuper = /\b(?:no|not|sin|ni)\s+(?:supers?|supreme|suprem[ao]s?|grandes?|large)\b/i.test(norm)
      const negatedRegular = /\b(?:no|not|sin|ni)\s+(?:regular(?:es)?|normal(?:es)?|sencill[ao]s?|chicos?|chicas?|small)\b/i.test(norm)
      const cleanedNegs = norm
        .replace(/\b(?:no|not|sin|ni)\s+(?:supers?|supreme|suprem[ao]s?|grandes?|large|regular(?:es)?|normal(?:es)?|sencill[ao]s?|chicos?|chicas?|small)\b/gi, ' ')
        .trim()

      const hasPositiveSuper = !negatedSuper && /\b(?:supers?|supreme|suprem[ao]s?|grandes?|large)\b/i.test(cleanedNegs)
      const hasPositiveRegular = !negatedRegular && /\b(?:regular(?:es)?|normal(?:es)?|sencill[ao]s?|chicos?|chicas?|pequen[ao]s?|small)\b/i.test(cleanedNegs)

      // Fix 5:35 PM ("Super Regular."): si el cliente dijo ambas palabras sin negar ninguna, confirmar en 0 ms sin adivinar Super!
      if (hasPositiveSuper && hasPositiveRegular) {
        ctx.pending = { ...p, askedAtMs: Date.now() }
        return {
          reply:
            ctx.lang === 'en'
              ? (p.quantity || 1) > 1
                ? 'Sorry, did you want those Regular or Super?'
                : 'Sorry, did you want that Regular or Super?'
              : `Disculpe, ¿entonces ${formatRegularOrSuperQuestion(p.rawDishName, p.quantity || 1, 'es').replace(/^¿/, '')}`,
        }
      }

      if (hasPositiveSuper !== hasPositiveRegular) {
        const chosenTier: 'super' | 'regular' = hasPositiveSuper ? 'super' : 'regular'
        if (p.partialSelectedMeats && p.partialSelectedMeats.length >= 2) {
          const cleanBase = p.rawDishName.replace(/\bsuper\s+/gi, '').replace(/\s{2,}/g, ' ').trim()
          const mergedMods = cleanTierMods(mergeModifiersUnique(p.modifiers || [], extraMods))
          const addedLines = []
          let allOk = true
          for (const entry of p.partialSelectedMeats) {
            const targetName = entry.explicitSku
              ? chosenTier === 'super' && ctx.itemHasSuperCounterpart(entry.explicitSku)
                ? `Super ${entry.explicitSku}`
                : entry.explicitSku
              : chosenTier === 'super'
                ? `Super ${cleanBase} ${entry.meat}`
                : `${cleanBase} ${entry.meat}`
            const out = applyKoreTool(
              ctx.order,
              ctx.menu,
              'add_item',
              { item_name: targetName, quantity: entry.qty, modifiers: mergedMods, notes: resolvedTierNotes },
              ctx.buildToolOpts(`${targetName} ${chosenTier} ${customerText}`)
            )
            if (out.result.ok) {
              ctx.order = out.state
              ctx.recordTierPreferenceIfMeat(targetName)
              toolsExecuted.push(`add_item(${entry.qty}x ${targetName})`)
              const last = ctx.order.lines[ctx.order.lines.length - 1]
              if (last) addedLines.push(last)
            } else {
              allOk = false
            }
          }
          if (allOk && addedLines.length > 0) {
            ctx.pending = null
            const spoken = formatKoreSpokenOrderReadback(
              { ...ctx.order, lines: addedLines },
              { lang: ctx.lang, includeTotal: false }
            ).itemsReadback
            return { reply: `${ctx.nextAck(ctx.lang)}, ${spoken}. ${ctx.nextTailPrompt()}` }
          }
        }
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

        const mergedMods = cleanTierMods(mergeModifiersUnique(p.modifiers || [], extraMods))
        const out = applyKoreTool(
          ctx.order,
          ctx.menu,
          'add_item',
          {
            item_name: targetName,
            quantity: p.quantity,
            modifiers: mergedMods,
            notes: resolvedTierNotes,
          },
          ctx.buildToolOpts(`${targetName} ${chosenTier} ${customerText}`)
        )
        if (out.result.ok) {
          ctx.order = out.state
          ctx.pending = null
          ctx.recordTierPreferenceIfMeat(targetName)
          toolsExecuted.push(`add_item(${p.quantity}x ${targetName})`)
          const addedLine = ctx.order.lines[ctx.order.lines.length - 1]
          const spoken = formatKoreSpokenOrderReadback(
            { ...ctx.order, lines: addedLine ? [addedLine] : [] },
            { lang: ctx.lang, includeTotal: false }
          ).itemsReadback
          const ack = ctx.nextAck(ctx.lang)
          const alsoDone =
            /\b(?:ya\s+es\s+todo|es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|solamente(?:\s+eso)?|nada\s+m[aá]s|that'?s\s+(?:it|all|everything)|nothing\s+else)\b/i.test(
              customerText
            )
          if (alsoDone) {
            if (ctx.canAdvanceSubOrder()) {
              return ctx.advanceSubOrderAndReply(askedTotal, toolsExecuted)
            }
            const closingOffer = ctx.getMissingClosingDrinkDessertOffer?.(customerText)
            if (closingOffer) {
              toolsExecuted.push('closing:offer_drink_or_dessert')
              return { reply: closingOffer.reply, clipKey: closingOffer.clipKey }
            }
            const conf = applyKoreTool(ctx.order, ctx.menu, 'confirm_order', {}, ctx.buildToolOpts(customerText))
            if ((conf.result as Record<string, unknown>).ok === true && conf.state.status === 'confirmed') {
              ctx.order = conf.state
              toolsExecuted.push('confirm_order:ok')
              return {
                reply: ctx.buildConsolidatedConfirmScript(askedTotal),
                shouldCloseSession: true,
                closeReason: 'order_confirmed',
              }
            }
          }
          if (askedTotal) {
            const totalsNow = computeKoreTotals(ctx.order, ctx.taxRatePct, { applyTacoTuesday: true, now: ctx.getSessionNow() })
            const totalClause =
              ctx.lang === 'en'
                ? `Your total with tax is ${formatKoreUsd(totalsNow.totalCents)}. Would you like anything else, or is that everything?`
                : `Su total con impuesto es de ${formatKoreSpokenUsdEs(totalsNow.totalCents)}. ¿Le gustaría agregar algo más o sería todo?`
            return { reply: `${ack}, ${spoken}. ${totalClause}` }
          }
          return {
            reply: `${ack}, ${spoken}. ${ctx.nextTailPrompt()}`,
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
        ctx.pending = null
        const toolName = p.lineId ? 'update_item' : 'add_item'
        const toolArgs = p.lineId
          ? { line_id: p.lineId, quantity: confirmedQty }
          : { item_name: p.rawDishName, quantity: confirmedQty, modifiers: p.modifiers || [], notes: p.notes || '' }
        const out = applyKoreTool(
          ctx.order,
          ctx.menu,
          toolName,
          toolArgs,
          ctx.buildToolOpts(`${confirmedQty} ${p.rawDishName}`)
        )
        if (out.result.ok) {
          ctx.order = out.state
          toolsExecuted.push(`${toolName}(${confirmedQty}x ${p.rawDishName})`)
          const targetLine = p.lineId
            ? ctx.order.lines.find((l) => l.lineId === p.lineId)
            : ctx.order.lines[ctx.order.lines.length - 1]
          const spoken = formatKoreSpokenOrderReadback(
            { ...ctx.order, lines: targetLine ? [targetLine] : [] },
            { lang: ctx.lang, includeTotal: false }
          ).itemsReadback
          const ack = ctx.nextAck(ctx.lang)
          return {
            reply: ctx.lang === 'en' ? `${ack}, ${spoken}. Anything else?` : `${ack}, ${spoken}. ¿Algo más?`,
          }
        }
      }
      return null
    }

    return null
  }
