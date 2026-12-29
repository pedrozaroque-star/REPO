/**
 * @module lib/kore-shared-speech
 * @description Módulo PURO e ISOMÓRFICO (navegador + servidor) de normalización fonética Speech-to-Text (STT),
 * detección de colisiones ambiguas de carne (`"dos nada"` <-> `"de asada"`) y filtrado de monólogos de TV/radio/YouTube
 * de fondo compartido entre la Contestadora Telefónica IA (`lib/phone-agent.ts`) y Kore Drive-Thru (`lib/drive-thru-kore-order.ts`).
 *
 * @businessRules
 * - **100% Puro e Isomórfico**: CERO imports de `node:*`, `supabase` o módulos de servidor, ya que se ejecuta tanto
 *   en el navegador del simulador/altavoz Drive-Thru como en webhooks de Twilio y API routes de servidor.
 * - **Unificación Bidireccional de STT Real**:
 *   * Platillos y carnes: `"torta corona"` -> `"torta cubana"`, `"salad burrito"` -> `"asada burrito"`,
 *     `"sasada"` -> `"asada"`, `"adobada"` -> `"pastor"`, `"lingua"` -> `"lengua"`, `"puche"`/`"guche"` -> `"buche"`
 *     (respetando apellidos/nombres propios), `"muleta(s)"` -> `"mulita(s)"` (respetando objetos olvidados/muletas médicas).
 *   * Equivalencia `Supreme` = `Super`: `"supreme"` / `"supremo"` / `"suprema"` junto a `burrito`, `quesadilla`,
 *     `mulita` o `nachos` se normaliza a `"Super"`.
 *   * Combos y charolas: `"Taco Play"` -> `"taco plate"`, `"party Play"` / `"party plate"` / `"pari play"` -> `"party tray"`,
 *     `"fiesta playa"` -> `"fiesta platter"`.
 *   * Bebidas, postres, pagos y servicio: `"champorado"`/`"chapurrado"` -> `"champurrado"`, `"orchata"` -> `"horchata"`,
 *     `"un plan"`/`"el plan"` (en contexto comida/postre/orden/precio) -> `"flan"`, `"dritro"`/`"Drive Truck"` -> `"drive-thru"`,
 *     `"tarjetas abc"` -> `"ebt"`, `"cal fresh"` -> `"calfresh"`.
 * - **Colisión Fonética `"nada"` vs `"de asada"`**:
 *   * En `mode === 'phone'` (cotización telefónica sin carrito activo), `"tacos/burritos/... de nada"` y `"quiero dos nada"`
 *     se resuelven directamente a `"de asada"`.
 *   * En Drive-Thru (`detectAmbiguousMeatNadaCollision`), `"Quiero dos nada"`, `"tres nada"`, `"dame dos de nada"` o
 *     `"de nada"` disparan confirmación breve (`"¿Dos de asada?"`) antes de agregar al carrito.
 * - **Filtro de Audio de Fondo e Intención Directa en Turnos Mixtos (`isLikelyBackgroundMediaSpeech` + `extractDirectCustomerIntentFromNoisyTurn`)**:
 *   * `hasDirectCustomerAudioCheck` detecta interpelaciones directas de verificación de audio (`"¿me escuchas?"`, `"¿sí me escuchas o no?"`,
 *     `"can you hear me"`, `"are you there"`, `"¿estás ahí?"`).
 *   * `isLikelyBackgroundMediaSpeech` devuelve `false` siempre que el turno contenga cualquier interpelación directa o término claro de orden/restaurante
 *     de Tacos Gavilan (jamás descarta turnos mixtos TV + cliente), y devuelve `true` tanto en monólogos puros de TV/YouTube/radio (`>= 12` palabras sin
 *     dominio de restaurante/teléfono/audio-check) como en frases cortas con marcadores explícitos de YouTube/streaming/videojuegos (`"dejen su like"`,
 *     `"GTA 6"`, `"DLSS"`, `"neural rendering"`, `"Xbox"`, `"modders"`, etc.) sin intención del cliente.
 *   * `extractDirectCustomerIntentFromNoisyTurn` separa cláusulas ajenas de TV/YouTube (ej. GTA VI / Xbox / modders) del segmento real hablado por el cliente.
 * - **Ventana Oficial de Desayunos (`isKoreBreakfastOpen`, 15 Sucursales)**:
 *   * En las 15 sucursales de Tacos Gavilan los desayunos (`Breakfast`: burritos de huevo, platos de huevos y tortas de huevo)
 *     están disponibles desde la apertura (`>= 06:00 AM` día laboral) hasta antes de las `2:00 PM` (`14:00` en `America/Los_Angeles`).
 *   * Bebidas como `Coffee` y `Champurrado` (`Misc. Drinks`) NO son exclusivas de desayuno y continúan después de las `2:00 PM`.
 *
 * @dataFlow
 * - Entrada cruda de usuario/herramienta -> `normalizeKoreCustomerSpeech` / `detectAmbiguousMeatNadaCollision` /
 *   `hasDirectCustomerAudioCheck` / `extractDirectCustomerIntentFromNoisyTurn` / `isLikelyBackgroundMediaSpeech` ->
 *   `lib/drive-thru-kore-order.ts`, `lib/drive-thru-kore-learning.ts` y `lib/phone-agent.ts`.
 *
 * @notes
 * - Creado en sincronización bidireccional 2026-11-19 a partir de hallazgos forenses reales en `phone_calls` (146 llamadas)
 *   y `dt_kore_sim_sessions` (colisión `"Quiero dos nada"` y captura de YouTube/TV Fórmula 1 Checo Pérez).
 * - Calibrado 2026-11-21 con sesión forense `9026505b-9896-4635-82d0-45a580ac88e8` (`#14 Lynwood`, YouTube GTA VI/Xbox de fondo +
 *   cliente preguntando `"¿Sí me escuchas o no?"` y ordenando `"Quiero un burrito y cinco tacos de asada"`).
 * - Calibrado Fase 21 (`2026-11-21`, sesión forense `99d29f93-7ad2-478d-99f7-015f9c7f2c82` en `#14 Lynwood`):
 *   marcadores de capturadoras/30 FPS (`30 fps`, `capado a`, `capturadora`, `me patrocinó`), verbos copulativos colgantes (`es|son|sea`)
 *   y candado determinista `isExplicitWholeOrderCancelIntent` / `shouldBlockUnconfirmedCancelOrder` contra `cancel_order` ante `"Olvídalo entonces."`.
 * - Calibrado Fase 22 (`2026-11-21`, Soporte Multilingüe Universal): detector determinista `detectKoreThirdLanguage`
 *   (`ko`, `zh`, `ja`, `pt`, `fr`, `tl`, `vi`, `ar`, `ru`, `hi`, `hy`, `de`, `it`) sin falsos positivos en español/inglés,
 *   discriminación `hasMeaningfulNonLatinCustomerSpeech` vs `isNonLatinNoiseTranscript` (preservando bloqueo de `"जी के"`, `"だいたい"`,
 *   `"担当者の責任"`, `"ㅋㅋ"`, `"अ"`, `"嗯"`), y soporte multilingüe en audio-check, espera `45 s` y cancelación explícita.
 * - Calibrado v9 (`2026-11-21`, auditoría forense `CAb2088ea5`): guardias compartidos `shouldAllowPhoneEndCall` (bloquea cierre prematuro
 *   ante acuses `"Okay, gracias"` sin despedida explícita) y `normalizePhoneCallbackReasonToSpanish`.
 * - Calibrado v10 (`2026-11-21`, auditoría integral de 60 llamadas): añade guardias puros `hasDisallowedForeignScript`,
 *   `isPhoneTicketNotFoundAdmission` (`SIN TICKET`) y `isShortEnglishExclamationOnly` (evita saltos ES->EN por `"no my god"`).
 * - Calibrado v11 (`2026-12-14`): `hasUnresolvedCompoundOrderItems` soporta `addedItemsCount === 0` para guardias `clarify_*`,
 *   separa `hot_drinks` vs `cold_drinks`, divide `con un/una/dos...`, cubre `iced tea`, `jarritos`, `chilaquiles`, `pan tostado`,
 *   `libras`, `docena/orden de tortillas`, `charolas/trays`, `20 oz salsa` y solicitudes fuera de menú (`Pepsi`, `Dr Pepper`, `tripa`,
 *   `birria`, `papas/fries`, `churros`, `takis`, etc.); `Taco Plate` satisface `taco_plate` + `tacos`; y `shouldBlockUnconfirmedCancelOrder`
 *   bloquea colisiones acústicas como `"quita todo"` / `"quita eso"` en 1 paso salvo confirmación previa de Kore.
 * - Calibrado v12 (`2026-12-15`, Auditoría Forense 58 Sims): `findUnfulfilledSessionOrderCategories` cubre las 6 familias
 *   de cancelación/reemplazo/post-nominales/pivotes/exclusividad y preserva `lastNonEmptyTurnCats` tras turnos de aclaración;
 *   `normalizeKoreCustomerSpeech` cubre singular `de hadas?`, `sepergurito`/`super gurito`, `san purrados`, vetos
 *   `What's the plan?`, `media <fría/dulce/...>` y `voy a / ir a Taco Bell`; `KORE_SELF_ECHO_SIGNATURE_RE` filtra `segunda ventana/ventanilla` y `Window 2`.
 * - Calibrado v13 (`2026-12-17`, campo real `#6 LA Central` Torre 1 — sesiones `83741ab6` y `b93930b5`): elimina `olá` aislado
 *   del disparador de Portugués en `detectKoreThirdLanguage` (evita falsos cambios a Portugués cuando `"Hola"` frente a motor
 *   se transcribe `"Olá."`, conservando Portugués real ante frases/palabras inequívocas como `olá, tudo bem` / `eu quero` / `obrigado` / `bom dia`).
 */

export type KoreSpeechChannelMode = 'phone' | 'drive_thru'

export type KoreThirdLanguageCode =
  | 'ko'
  | 'zh'
  | 'ja'
  | 'pt'
  | 'fr'
  | 'tl'
  | 'vi'
  | 'ar'
  | 'ru'
  | 'hi'
  | 'hy'
  | 'de'
  | 'it'

export interface KoreThirdLanguageMatch {
  code: KoreThirdLanguageCode
  nameEn: string
  nameEs: string
}

export const KORE_THIRD_LANGUAGES: Readonly<Record<KoreThirdLanguageCode, KoreThirdLanguageMatch>> = Object.freeze({
  ko: { code: 'ko', nameEn: 'Korean', nameEs: 'Coreano' },
  zh: { code: 'zh', nameEn: 'Chinese', nameEs: 'Chino' },
  ja: { code: 'ja', nameEn: 'Japanese', nameEs: 'Japonés' },
  pt: { code: 'pt', nameEn: 'Portuguese', nameEs: 'Portugués' },
  fr: { code: 'fr', nameEn: 'French', nameEs: 'Francés' },
  tl: { code: 'tl', nameEn: 'Tagalog', nameEs: 'Tagalo' },
  vi: { code: 'vi', nameEn: 'Vietnamese', nameEs: 'Vietnamita' },
  ar: { code: 'ar', nameEn: 'Arabic', nameEs: 'Árabe' },
  ru: { code: 'ru', nameEn: 'Russian', nameEs: 'Ruso' },
  hi: { code: 'hi', nameEn: 'Hindi', nameEs: 'Hindi' },
  hy: { code: 'hy', nameEn: 'Armenian', nameEs: 'Armenio' },
  de: { code: 'de', nameEn: 'German', nameEs: 'Alemán' },
  it: { code: 'it', nameEn: 'Italian', nameEs: 'Italiano' }
})

export interface NormalizeKoreSpeechOptions {
  mode?: KoreSpeechChannelMode
}

export interface AmbiguousMeatNadaCollision {
  matched: boolean
  quantity: number | null
}

const SPANISH_ENGLISH_QTY_WORDS: Readonly<Record<string, number>> = Object.freeze({
  un: 1,
  uno: 1,
  una: 1,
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
  once: 11,
  eleven: 11,
  doce: 12,
  twelve: 12
})

function stripDiacriticsLower(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(
      /[^\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\p{Script=Devanagari}\p{Script=Arabic}\p{Script=Cyrillic}]+/gu,
      (seg) => seg.normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC')
    )
    .toLowerCase()
    .replace(/đ/g, 'd')
}

function parseQtyToken(rawToken: string | undefined): number | null {
  if (!rawToken) return null
  const clean = stripDiacriticsLower(rawToken.trim())
  if (!clean) return null
  if (/^\d{1,2}$/.test(clean)) {
    const n = Number(clean)
    return n >= 1 && n <= 50 ? n : null
  }
  return SPANISH_ENGLISH_QTY_WORDS[clean] ?? null
}

/**
 * Unifica todas las correcciones fonéticas reales de Speech-to-Text (STT) observadas en
 * llamadas telefónicas (`phone_calls`) y sesiones de altavoz (`dt_kore_sim_sessions`).
 */
export function normalizeKoreCustomerSpeech(rawText: string, opts?: NormalizeKoreSpeechOptions): string {
  const input = String(rawText ?? '')
  if (!input) return ''
  const mode: KoreSpeechChannelMode = opts?.mode === 'phone' ? 'phone' : 'drive_thru'

  // Guardas sobre texto sin diacríticos para evitar el bug Unicode de JS donde \b falla tras á/é/í/ó/ú/ñ
  const inputFold = stripDiacriticsLower(input)

  const hasDeliveryDriverContext =
    /\b(uber(?:\s*eats)?|doordash|door\s*dash|dortmund|grubhub|postmates|caviar|repartidor(?:es)?|chofer(?:es)?|asignad[oa]s?|entreg[ao]|delivery\s+driver)\b/i.test(
      inputFold
    )

  const hasMedicalOrLostCrutchesContext =
    /\b(deje|olvide|perdi|extravie|buscando|caminar|fractur\w*|yeso|hospital|silla\s+de\s+ruedas|bano|enferm[oa]|estomago)\b/i.test(
      inputFold
    ) || /\bmis\s+muletas\b/i.test(inputFold)

  const hasProperNamePucheContext =
    /\b(?:soy|me\s+llamo|mi\s+nombre\s+es|habla|apellido|senor|sr\.?|sra\.?)\s+(?:[a-z]+\s+){0,2}(?:puche|guche)\b/i.test(
      inputFold
    )

  let out = input
    // Marca y platillos con colisión STT
    .replace(/\btacos?\s+(?:galivan|gabil[aá]n)\b/gi, 'Tacos Gavilan')
    .replace(/\btorta(?:s)?\s+coronas?\b/gi, (m) => (/^tortas/i.test(m) ? 'tortas cubanas' : 'torta cubana'))
    .replace(
      /\bcrotas?\b(?=\s+(?:cubanas?|de\b|asada|pastor|adobada|milanesa|jam[oó]n|pollo|carnitas|chorizo|cabeza|lengua|buche))/gi,
      (m) => (/s$/i.test(m) ? 'tortas' : 'torta')
    )
    .replace(
      /\b(cubanas?|asada|steak|beef|pastor|adobada|chicken|pollo|milanesas?|ham|jam[oó]n|carnitas|chorizo|cabeza|lengua|buche|veggie|vegetarian)\s+crota(s?)\b/gi,
      (_m, meat, pl) => `${meat} torta${pl ? 's' : ''}`
    )
    // Colisiones fonéticas de platillos en inglés/español ("case a dia", "moo lita" / "malita" en contexto comida, "so pay" / "soapy" / "soap")
    .replace(/\b(?:case\s+(?:a|of)\s+dia|kay\s*sa\s*dilla|queso\s*dilla)(s?)\b/gi, 'quesadilla$1')
    .replace(/\b(?:moo\s*lita|mullita)(s?)\b/gi, 'mulita$1')
    .replace(
      /(?<!\b(?:est[aá](?:ba|ban|n)?|muy|bien|medio|poquito|poco|algo|siente|siento|puso)\s+)\b((?:un[ao]s?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|\d{1,2}|s[uú]per|regular|la|las|otra|otras|dame|deme|quiero|me\s+das?)\s+)malita(s?)\b/gi,
      '$1mulita$2'
    )
    .replace(
      /(?<!\b(?:est[aá](?:ba|ban|n)?|muy|bien|medio|poquito|poco|algo|siente|siento|puso)\s+)\bmalita(s?)(?=\s+(?:de\s+(?:asada|pastor|adobada|pollo|cabeza|lengua|buche|chorizo|carnitas|queso|carne)|regular|s[uú]per|con\s+todo|sin\s+(?:cebolla|cilantro|crema|guacamole|queso)))/gi,
      'mulita$1'
    )
    .replace(
      /\b((?:one|two|three|four|five|six|seven|eight|nine|ten|\d+|a|an|un|una|dos|tres|cuatro|asada|steak|beef|pastor|adobada|chicken|pollo|carnitas|chorizo|cabeza|lengua|buche|cheese|queso|veggie|vegetarian)\s+)(?:so\s+pay|soapy|soap)(s?)\b/gi,
      (_m, pre, pl) => `${pre}sope${pl ? 's' : ''}`
    )
    .replace(
      /\b(?:so\s+pay|soapy|soap)(s?)(?=\s+(?:de|of|with)\s+(?:asada|steak|beef|pastor|adobada|chicken|pollo|carnitas|chorizo|cabeza|lengua|buche|cheese|queso|frijol))/gi,
      (_m, pl) => `sope${pl ? 's' : ''}`
    )
    .replace(/\ba\s+salad\s+(burritos?|tacos?|mulitas?|quesadillas?)\b/gi, 'asada $1')
    .replace(/(?<!\b(?:side|small|green|house|caesar|chicken)\s+)\bsalad\s+(burritos?|tacos?|mulitas?|quesadillas?)\b/gi, 'asada $1')
    .replace(/\bfiesta\s+(?:playas?|platers?|platos?|plaza|planes|plays?)\b/gi, 'fiesta platter')
    .replace(/\b(?:party|pari)\s+(?:play|plays|plate|plates|trey|treys)\b/gi, 'party tray')
    .replace(/\btacos?\s+plays\b/gi, 'taco plates')
    .replace(/\btacos?\s+play\b/gi, 'taco plate')
    .replace(/\b((?:un[ao]s?|dos|tres|cuatro|\d{1,2}|dame\s+una|quiero\s+una|me\s+das?\s+una)\s+)crota(s?)\b/gi, '$1torta$2')
    // Colisión STT Orden 1257: "un trato de cabeza" -> "un plato de cabeza" (jamás existe "trato de carne" en el menú)
    .replace(/\btrato(s?)\s+de\s+(asada|pastor|adobada|pollo|cabeza|lengua|buche|chorizo|carnitas|milanesa|tacos?)\b/gi, 'plato$1 de $2')
    .replace(
      /(?<!\b(?:lado\s+de|enfrente\s+del?|cerca\s+del?|next\s+to|across\s+from|voy\s+a|vas\s+a|va\s+a|vamos\s+a|van\s+a|ir\s+a|fui\s+a|fuimos\s+a|vengo\s+de|viene\s+de|como\s+en|igual\s+que|mejor\s+que|peor\s+que|go\s+to|going\s+to|went\s+to|at|from|like|than|is|was|era|es|son|en|de|que|o|or|vs|versus)\s+)\btaco\s+bell\b/gi,
      'Taco Plate'
    )
    .replace(/(?<!\b(?:sin|no|without)\s+)\bfrijol(?:es)?\s+enteros?\b/gi, 'frijoles de la olla')
    .replace(/\b(?:whole\s+pinto\s+beans?|pot\s+beans?)\b/gi, 'whole beans')
    // 14 variantes STT / Spanglish reales verificadas en 1,324 carros de #6 LA Central
    .replace(/\bfrijol(?:es)?\s+(?:suplementarios?|de\s+cortes[ií]a|gratis)\b/gi, 'frijoles de la olla')
    .replace(/\bvasitos?\s+de\s+frijol(?:es)?\b/gi, 'frijoles de la olla')
    .replace(/\bceboll(?:a|ita)s?\s+doradas?\b/gi, 'cebolla asada')
    .replace(/\btaquito(s?)\b/gi, 'taco$1')
    .replace(/\bplatillo(s?)\b/gi, 'plato$1')
    .replace(/\blemons?\b/gi, 'limes')
    .replace(/\bsize\s+de\s+(arroz|frijol(?:es)?|carne|guacamole|crema|queso|rice|beans?|meat)\b/gi, 'side de $1')
    .replace(/\bs[uú]per\s+mex\s+burrito(s?)\b/gi, 'super burrito$1')
    .replace(/\bminute\s+maid\s+lemonade(s?)\b/gi, 'lemonade$1')
    .replace(/\b(?:rice|oat)\s+waters?\b/gi, 'horchata')
    .replace(/\b(?:hamica|hamaica)(s?)\b/gi, 'jamaica$1')
    .replace(
      /\b(horchata|jamaica|tamarindo|pi[ñn]a|limonada|lemonade|coca|coke|sprite|fanta|iced\s+tea|soda|refresco|agua(?:\s+de\s+\w+)?)\s+media\b(?!\s+(?:fr[ií][oa]s?|tibi[oa]s?|calientes?|dulces?|amarg[oa]s?|simples?|aguad[oa]s?|espes[oa]s?|desabrid[oa]s?|rebajad[oa]s?|llen[oa]s?|vac[ií][oa]s?|horas?|docenas?|libras?|jarras?|tazas?|botellas?|cajas?|ollas?)\b)/gi,
      '$1 mediana'
    )
    .replace(/^\s*(?:una\s+)?media(?=\s*(?:por\s+favor|gracias|please)?\s*[.!?]*$)/i, 'mediana')
    .replace(
      /\bpuedo\s+ver\s+(un[ao]s?\s+(?:torta|quesadilla|burrito|mulita|sope|taco|plato|orden|horchata|jamaica|champurrado|flan|cheesecake))\b/gi,
      'puedo pedir $1'
    )
    .replace(/\b(de\s+tomar|para\s+tomar)([^.!?]{0,25})\bchurros?\b/gi, '$1$2champurrado')
    .replace(/\bchurros?\s+(?:de|para)\s+tomar\b/gi, 'champurrado')
    // Carnes y sinónimos regionales / fonéticos
    .replace(/\b(?:sasadas?|sazadas?|zazadas?)\b/gi, 'asada')
    // "pasada" -> "asada" en contexto de comida/carne (sin tocar "semana/vez/llamada/noche/hora/orden pasada", "voy de pasada por", ni "De pasada, ¿a qué hora cierran?")
    .replace(/\b(tacos?|burritos?|mulitas?|quesadillas?|tortas?|sopes?|platos?|nachos?|carne)(\s+de)?\s+pasada\b/gi, '$1$2 asada')
    .replace(
      /(?<!\b(?:voy|vas|va|vamos|van|iba|iban|estoy|est[aá]s?|estamos|ando|andas|anda|ir|pasar|paso)\s+)\b(orden|pedido|un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|\d{1,2})\s+de\s+pasada\b(?!\s+por\b)/gi,
      '$1 de asada'
    )
    .replace(/\bpura\s+pasada\b/gi, 'pura asada')
    .replace(/^\s*(de\s+)?pasada\s*(por\s+favor|please|gracias)?\s*[.!?]*$/i, (_m, dePrefix: string | undefined, tail: string | undefined) =>
      `${dePrefix || ''}asada${tail ? ` ${tail}` : ''}`
    )
    // "pasada" / "a sada" / "ah sah dah" / "carne sada" en orden de palabras en inglés ("pasada tacos" -> "asada tacos")
    .replace(/\bpasada\s+(tacos?|burritos?|mulitas?|quesadillas?|tortas?|sopes?|plates?|nachos?|meat)\b/gi, 'asada $1')
    .replace(/\bcarne\s+(?:a\s+)?sada\b/gi, 'carne asada')
    .replace(/\bah\s+sah\s+dah\b/gi, 'asada')
    .replace(/\ba\s+sada\b/gi, 'asada')
    // "las hadas" / "de hada(s)" / "hada(s) tacos" / "how do you make hadas" -> "asada" (excluyendo "cuento(s) de hadas" / "hadas madrinas")
    .replace(/(?<!\bcuentos?\s+|\bmadrinas?\s+)\bde\s+(?:las\s+)?hadas?\b/gi, 'de asada')
    .replace(/\blas\s+hadas\b/gi, 'la asada')
    .replace(/\bhadas?\s+(tacos?|burritos?|mulitas?|quesadillas?|tortas?|sopes?|plates?|nachos?|meat)\b/gi, 'asada $1')
    .replace(/\b(how\s+(?:do\s+you|is|are)\s+(?:make|made|prepare|season|cook)(?:\s+the)?)\s+hadas?\b/gi, '$1 asada')
    // "al pasture" / "pasture tacos/burrito/..." -> "pastor"
    .replace(/\bal\s+pasture\b/gi, 'al pastor')
    .replace(/\bpasture\s+(tacos?|burritos?|mulitas?|quesadillas?|tortas?|sopes?|plates?|nachos?|meat)\b/gi, 'pastor $1')
    // Auditoría v25: "super nachos pasta" / "tacos de pasta" -> pastor, "una cheta" -> horchata, "Taco's Galley" -> Tacos Gavilan
    .replace(/\b(super\s+nachos|nachos|tacos?|burritos?|mulitas?|quesadillas?|tortas?|sopes?|platos?)(\s+de)?\s+pasta\b/gi, '$1$2 pastor')
    .replace(/\b((?:una|un|falt[oó]\s+una|mi|la|con|agua\s+de)\s+)cheta(s?)\b/gi, '$1horchata$2')
    .replace(/\b(?:san\s+purrado|porrado)(s?)\b/gi, 'champurrado$1')
    .replace(/\btaco['’]?s\s+galley\b/gi, 'Tacos Gavilan')
    .replace(/\badobadas?\b/gi, 'pastor')
    .replace(/\badobados?\b/gi, 'pastor')
    .replace(/\blinguas?\b/gi, (m) => (/s$/i.test(m) ? 'lenguas' : 'lengua'))
    // Plataformas de delivery con colisión STT ("Dortmund" / "Door Dash" / "Todash" -> "DoorDash")
    .replace(/\b(?:dortmund|door\s+dash|dordash|ordash|todash)\b/gi, 'DoorDash')
    // Variantes STT reales auditadas en 1,324 sesiones Drive-Thru de #6 LA Central
    .replace(/\brice\s+milks?\b/gi, 'horchata')
    .replace(/\bpeanut\s+apples?\b/gi, 'piña')
    .replace(/\b(?:chaporrado|chapparado|enchamparrado|champurrao)(s?)\b/gi, 'champurrado$1')
    .replace(
      /\b((?:un|uno|una|el|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|\d{1,2}|s[uú]per|regular|mejor\s+el|otro)\s+)burro(s?)\b/gi,
      '$1burrito$2'
    )
    .replace(
      /\bburro(s?)(?=\s+(?:de\s+(?:asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas|frijol|frijoles|huevo|carne)|vegetarian[oa]s?|veggie|regular|s[uú]per|normal|con\s+todo|sin\s+(?:cebolla|cilantro|arroz|frijol|frijoles|crema|queso)))/gi,
      'burrito$1'
    )
    // Variantes STT reales auditadas (molita, molida en contexto comida, multa, fiesta plarer, super boleto, Centralia Washington)
    .replace(/\bmolita(s?)\b/gi, 'mulita$1')
    .replace(
      /(?<!\bcarne\s+)\b((?:s[uú]per|regular|una|unas|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|\d{1,2}|dame\s+una|quiero\s+una)\s+)molida(s?)\b/gi,
      '$1mulita$2'
    )
    .replace(
      /(?<!\bcarne\s+)\bmolida(s?)(?=\s+(?:de\s+(?:asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas|queso|carne)|regular|s[uú]per|con\s+todo))/gi,
      'mulita$1'
    )
    .replace(
      /\b((?:s[uú]per|regular|una|unas|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|\d{1,2}|falt[oó]\s+una)\s+)multa(s?)(?=\s+(?:de\s+(?:asada|pastor|pollo|cabeza|lengua|buche|chorizo|carnitas|queso|carne)|regular|s[uú]per|con\s+todo|sin\s+(?:cebolla|cilantro|guacamole|crema|queso)))/gi,
      '$1mulita$2'
    )
    .replace(/\b(s[uú]per|regular)\s+multa(s?)\b/gi, '$1 mulita$2')
    .replace(/\b((?:quiero|quisiera|dame|deme|me\s+das?)\s+(?:un[ao]s?|dos|tres|cuatro|\d{1,2})\s+)multa(s?)\b(?!\s+de\s+(?:tr[aá]nsito|tr[aá]fico|estacionamiento|polic[ií]a))/gi, '$1mulita$2')
    .replace(/\bfiesta\s+plarer(s?)\b/gi, 'fiesta platter$1')
    .replace(/\bparty\s+packet(s?)\b/gi, 'party tray$1')
    .replace(/\bs[uú]per\s+boleto(s?)\b/gi, 'super burrito$1')
    .replace(/\b(?:sepergurito|supergurito|s[uú]per\s+gurito)(s?)\b/gi, 'super burrito$1')
    .replace(/\b((?:un|uno|dos|tres|cuatro|\d{1,2}|regular)\s+)gurito(s?)\b/gi, '$1burrito$2')
    .replace(/\bcentralia,?\s+washington\b/gi, 'Central y Washington')
    // Equivalencia Supreme / Supremo / Suprema -> Super DESPUÉS de normalizar sasada/burro/molita/adobada (soporta "al pastor" y "carne asada")
    .replace(
      /\b(?:supreme|supremos?|supremas?)\b(?=\s+(?:(?:de|con|of|with|al|carne|regular|meat|only|all|a|an|el|la|los|las|asada|pastor|pollo|chicken|steak|cabeza|lengua|buche|chorizo|carnitas|vegetariano|vegetariana|veggie)\s+){0,4}(?:burritos?|quesadillas?|mulitas?|nachos?)\b)/gi,
      'Super'
    )
    .replace(
      /\b(burritos?|quesadillas?|mulitas?|nachos?)(\s+(?:(?:de|con|of|with|al)\s+)?(?:carne\s+asada|asada|pastor|pollo|chicken|steak|cabeza|lengua|buche|chorizo|carnitas|vegetariano|vegetariana|veggie))?\s+(?:supreme|supremos?|supremas?)\b/gi,
      'Super $1$2'
    )
    // Bebidas ("whore chata", "or chata", "hor chatta", "orchata", "una chata" / "agua de chata", "fe de la hoya" -> "café de olla")
    .replace(/\bcaf[eé]\s+de\s+(?:la\s+)?hoya(s?)\b/gi, 'café de olla$1')
    .replace(/(?<!\bsanta\s+)\bfe\s+de\s+(?:la\s+)?(?:hoya|olla)(s?)\b/gi, 'café de olla$1')
    .replace(/\bolla\s+coffee(s?)\b/gi, 'café de olla$1')
    .replace(/\bch[ao]mpur{1,2}ado(s?)\b/gi, 'champurrado$1')
    .replace(/\b(?:chapurrado|champorado)(s?)\b/gi, 'champurrado$1')
    .replace(/\b(?:whore\s*chata|or\s+chata|hor\s*chat{1,2}a|orchata)(s?)\b/gi, 'horchata$1')
    .replace(/\b(un[ao]s?\s+|dos\s+|tres\s+|agua(?:s)?\s+(?:fresca(?:s)?\s+)?de\s+|gal[oó]n(?:es)?\s+de\s+|mediana\s+de\s+|grande\s+de\s+)chata(s?)\b/gi, '$1horchata$2')
    .replace(/\bchata(s?)(\s+(?:mediana|mediano|grande|medium|large|gal[oó]n|gallon))\b/gi, 'horchata$1$2')
    // Festivos, urgencias, pagos y servicio Drive-Thru
    .replace(/\b(?:thansgiving|thanks\s+giving)\b/gi, 'thanksgiving')
    .replace(/\bes\s+insurgente\b/gi, 'es urgente')
    .replace(
      /\b(drive\s*tru|drive\s*true|drive\s*through|drive\s*truck|dritro|dritru|drai\s*tru|draiv\s*tru|dray\s*tru|dry\s*thru|ray\s*tru|raid\s*(?:tru|true|thru|through|threw))\b/gi,
      'drive-thru'
    )
    .replace(
      /\b(tienen?|hay|cuentan?\s+con|con|por\s+el|en\s+el|al|del)\s+(?:raid|ride|drai|dray|dry|drive)\b(?!\s*(?:thru|through|tru|true|-|to\b|in\b|from\b|home\b|away\b|back\b))/gi,
      '$1 drive-thru'
    )
    .replace(
      /\b(through\s+the|at\s+the|in\s+the|have\s+a|got\s+a|use\s+the)\s+drive\b(?!\s*(?:thru|through|tru|true|-|to\b|in\b|from\b|home\b|away\b|back\b|by\b))/gi,
      '$1 drive-thru'
    )
    .replace(/\b(?:tiquet|tique|tiket|tiquete)(s?)\b/gi, 'ticket$1')
    .replace(/\b(?:cal|call|car)\s+fresh\b/gi, 'calfresh')
    .replace(/\b(?:e[\s.-]*b[\s.-]*t\.?|i[\s.-]*b[\s.-]*t\.?|e[\s.-]*v[\s.-]*t\.?|i[\s.-]*v[\s.-]*t\.?|t[\s.-]*v[\s.-]*t\.?|t[\s.-]*b[\s.-]*t\.?|i\s*biti|e\s*biti|ibiti|ebiti)\b/gi, 'EBT')
    .replace(/\b(?:tarjetas?\s+(?:abc|ibt|evt|ivit|tvt|tbt)|(?:abc|ibt|evt|ivit|tvt|tbt)\s+(?:cards?|tarjetas?))\b/gi, 'EBT')

  if (!hasMedicalOrLostCrutchesContext) {
    out = out
      .replace(/(?<!\b(?:dej[eé]|olvid[eé]|perd[ií]|mis?)\s+)\bmuletas\b/gi, 'mulitas')
      .replace(/(?<!\b(?:dej[eé]|olvid[eé]|perd[ií]|mi)\s+)\bmuleta\b/gi, 'mulita')
  }

  if (!hasProperNamePucheContext) {
    out = out.replace(/\b(?:puche|guche)\b/gi, 'buche')
  }

  if (!hasDeliveryDriverContext) {
    out = out
      .replace(
        /\b(tienen?|con|hay|por\s+el|en\s+el|al|del)\s+drivers?\b(?!\s+(?:de|for|from|assigned|is|was|never|has|did))/gi,
        '$1 drive-thru'
      )
      .replace(
        /\b(have|has|got)\s+(a\s+)?driver\b(?!\s+(?:for|from|assigned|is|was|never|has|did|license|pick))/gi,
        (_m, verb: string, art: string | undefined) => `${verb} ${art || ''}drive-thru`
      )
  }

  // "un plan" / "el plan" / "a plan" / "sell plans" -> "flan" en contexto de comida/postre/orden (excluyendo planes telefónicos/comerciales y "plan para/to")
  const outFold = stripDiacriticsLower(out)
  const hasTelecomOrBusinessPlanContext =
    /\b(datos|celular|telefonico|movil|internet|pago\s+mensual|negocio|marketing|seguro|data\s+plan|phone\s+plan|cell\s+plan|mobile\s+plan|payment\s+plan|business\s+plan|insurance\s+plan|health\s+plan|floor\s+plan|meal\s+plan|game\s+plan|backup\s+plan|action\s+plan|master\s+plan)\b/i.test(
      outFold
    )
  const hasFoodDessertOrOrderContext =
    /\b(?:cheesecakes?|postres?|desserts?|dulces?|falto|faltaron|pusieron|pedi|cuanto|cuesta|cuestan|precio|precios|how\s+much|prices?|costs?|venden|sell|have|quiero|dame|deme|me\s+da(?:s)?|agrega(?:le|me)?|pon(?:le|me)?|orden(?:ar)?|orders?|want|would\s+like|give\s+me|tacos?|burritos?|tortas?|quesadillas?|mulitas?|sopes?|platos?|plates?|nachos?|horchatas?|jamaicas?|aguas?|waters?|drinks?|champurrados?|cafes?|coffees?|sodas?|refrescos?|para\s+llevar|for\s+dessert|to\s+go)\b/i.test(
      outFold
    ) ||
    (mode === 'drive_thru' &&
      /^\s*(?:un|el|otro|a|one|another)\s+plan(?:\s*,?\s*(?:please|por\s+favor))?\s*[.!?]*\s*$/i.test(outFold))

  if (!hasTelecomOrBusinessPlanContext && hasFoodDessertOrOrderContext) {
    out = out
      .replace(
        /(?<!\b(?:what(?:'s|’s|\s+is|\s+was)|that(?:'s|’s|\s+is)|whats|thats|cual\s+es|ese\s+es|este\s+es|stick\s+to|part\s+of|change\s+of|according\s+to|cambio\s+d|segun)\s+)\b(un|el|mi|del|otro|a|one|another|the|my)\s+plan\b(?!\s*(?:\?|(?:para|de|to|for|is|was|es|era)\b))/gi,
        (_m, det, offset, fullStr) => {
          const before = fullStr.slice(Math.max(0, offset - 28), offset)
          if (/\b(?:what(?:'s|’s|\s+is|\s+was)|that(?:'s|’s|\s+is)|cual\s+es|ese\s+es|segun)\s*$/i.test(before)) {
            return `${det} plan`
          }
          return `${det} flan`
        }
      )
      .replace(/\b(sell|have|venden|tienen|hay)\s+(?:plans|planes)\b/gi, '$1 flan')
  }

  // En modo teléfono: cierre fonético "costado" -> "es todo" + "tacos/burritos/... de nada" -> "de asada"
  if (mode === 'phone') {
    out = out
      .replace(/(^|\b(?:no|ya|pues|bueno)[,\s]+)\bcostado(?=\s*(?:[,.;!?]|gracias|muchas\s+gracias|adi[oó]s|bye|$))/gi, '$1es todo')
      .replace(
        /\b(tacos?|burritos?|tortas?|mulitas?|quesadillas?|sopes?|platos?)\s+(?:de\s+)?nada\b(?!\s+(?:m[aá]s|de)\b)/gi,
        '$1 de asada'
      )
      .replace(
        /(?<!\b(?:no|ni|sin)\s+)\b((?:quiero|quisiera|dame|deme|me\s+das?|cu[aá]nto\s+(?:es|ser[ií]a|ser[ií]an|cuesta|cuestan|sale|salen|vale|valen)(?:\s+por)?|y)\s+)?(un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|\d{1,2})\s+(?:de\s+)?nada\b(?!\s+(?:m[aá]s|de)\b)/gi,
        (_m, prefix: string | undefined, qtyWord: string) => `${prefix || ''}${qtyWord} de asada`
      )
  }

  return out
}

/**
 * Detecta la colisión fonética real de Drive-Thru donde el cliente pide carne asada (`"dos de asada"`, `"de asada"`)
 * y el motor de transcripción escucha `"Quiero dos nada"`, `"tres nada"`, `"dame dos de nada"` o `"de nada"`.
 * Excluye frases legítimas de cierre o negación (`"nada"`, `"nada más"`, `"no quiero nada"`, `"sin nada"`, `"nada de salsa"`).
 */
export function detectAmbiguousMeatNadaCollision(rawText: string): AmbiguousMeatNadaCollision {
  const raw = String(rawText ?? '').trim()
  if (!raw) return { matched: false, quantity: null }

  const norm = stripDiacriticsLower(raw)
    .replace(/[¿¡"“”'’()[\]]+/g, ' ')
    .replace(/[,;.!?]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!norm || norm === 'nada') return { matched: false, quantity: null }
  if (/\b(?:gracias|thank\s+you|thanks)\b/.test(norm) && /\bde\s+nada\b/.test(norm)) {
    return { matched: false, quantity: null }
  }
  if (/\b(?:no|ya\s+no|tampoco)\s+(?:quiero|queria|pedi|ocupo|necesito)\s+nada\b/.test(norm)) {
    return { matched: false, quantity: null }
  }
  if (/\bsin\s+nada\b|\bnada\s+(?:mas|de\b|adicional|extra)\b/.test(norm)) {
    return { matched: false, quantity: null }
  }

  // 1) "<cantidad> [platillo] [de] nada" (ej. "quiero dos nada", "tres nada", "dame dos de nada", "2 burritos de nada")
  const qtyNadaRe =
    /(?<!\b(?:no|sin)\s+)\b(un|uno|una|one|dos|two|tres|three|cuatro|four|cinco|five|seis|six|siete|seven|ocho|eight|nueve|nine|diez|ten|once|eleven|doce|twelve|\d{1,2})\s+(?:(?:tacos?|burritos?|tortas?|mulitas?|quesadillas?|sopes?|platos?|ordenes?|orden)\s+)?(?:de\s+)?nada\b(?!\s+(?:mas|de\b))/i
  const qtyMatch = norm.match(qtyNadaRe)
  if (qtyMatch) {
    return { matched: true, quantity: parseQtyToken(qtyMatch[1]) }
  }

  // 2) "<platillo> [de] nada" sin número inicial (ej. "tacos de nada", "burrito de nada", "burrito nada")
  const dishNadaRe =
    /(?<!\b(?:no|sin)\s+)\b(?:tacos?|burritos?|tortas?|mulitas?|quesadillas?|sopes?|platos?)\s+(?:de\s+)?nada\b(?!\s+(?:mas|de\b))/i
  if (dishNadaRe.test(norm)) {
    return { matched: true, quantity: null }
  }

  // 3) Verbo de pedido + "de nada" o respuesta corta exacta "de nada" tras pregunta "¿De qué carne?"
  if (
    /(?<!\b(?:no|sin)\s+)\b(?:quiero|quisiera|dame|deme|me\s+das?|ponme|ponle|agrega(?:le|me)?|serian?|son)\s+de\s+nada\b(?!\s+(?:mas|de\b))/i.test(
      norm
    ) ||
    /^de\s+nada$/.test(norm)
  ) {
    return { matched: true, quantity: null }
  }

  return { matched: false, quantity: null }
}

/**
 * Vocabulario amplio de dominio de restaurante, menú, orden, sucursal, horarios, pagos, delivery,
 * recursos humanos, saludo telefónico y atención post-orden. Si un monólogo largo (`>= 18` palabras)
 * carece por completo de cualquier término de este dominio, es audio de TV/YouTube/radio/conversación ajena.
 */
const RESTAURANT_OR_CALL_DOMAIN_RE =
  /\b(tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|plates?|combos?|flan(?:es)?|cheesecakes?|postres?|desserts?|pastel(?:es)?|cakes?|churros?|charolas?|platters?|trays?|catering|taquizas?|desayunos?|breakfasts?|huevos?|eggs?|rancheros?|menudo|birria|pozole|suadero|tripas?|asada|pastor|adobada|pollo|chicken|steak|beef|cabeza|lengua|tongue|buche|chorizo|carnitas|milanesa|cuban[oa]s?|vegetarian[oa]s?|veggie|carne|meat|frijol(?:es)?|beans?|arroz|rice|queso|cheese|crema|guacamole|aguacate|avocado|cebollas?|onions?|cilantro|salsas?|limon(?:es)?|limes?|jalapenos?|tomates?|tomatoes?|lechugas?|lettuce|mayonesa|mayo|splenda|sugar|azucar|leche|milk|creamer|hielo|ice|tortillas?|maiz|corn|harina|flour|chips|totopos|horchatas?|jamaicas?|tamarindos?|pinas?|pineapples?|limonadas?|lemonades?|champurrados?|cafes?|coffees?|cocas?|cokes?|sprites?|fantas?|sodas?|refrescos?|aguas?|waters?|bebidas?|drinks?|galon(?:es)?|gallons?|onzas?|mediana|mediano|grande|medium|large|aparte|on\s+the\s+side|orden(?:es)?|ordenar|orders?|ordering|pedidos?|pedir|precios?|prices?|cuanto|cuesta|cuestan|costs?|subtotal|cobran|cobro|cobraron|pagar|pago|efectivo|cash|tarjetas?|cards?|ebt|calfresh|reembolsos?|refunds?|tickets?|recibos?|receipts?|menu|comida|food|comer|cenar|desayunar|almorzar|llevar|takeout|pickup|recoger|ventanilla|drive|thru|bocina|altavoz|speaker|comedor|restaurantes?|taquerias?|mostrador|caja|gavilan|sucursal(?:es)?|tiendas?|stores?|locations?|abiert[oa]s?|abren|cerrad[oa]s?|cierran|open|closed|close|horarios?|hours?|direccion(?:es)?|domicilio|ubicad[oa]s?|ubicacion|address|estacionamiento|parking|banos?|restrooms?|lynwood|downey|south\s+gate|norwalk|huntington|slauson|broadway|vernon|central|washington|hollywood|covina|azusa|la\s+puente|santa\s+ana|rialto|hola|buenos\s+dias|buenas\s+tardes|buenas\s+noches|disculp[ae]|senorita|oiga|hello|good\s+morning|good\s+afternoon|good\s+evening|excuse\s+me|por\s+favor|please|gracias|thank\s+you|thanks|llamad[oa]s?|llamar|llamando|llame|telefonos?|celulares?|phones?|calling|callback|recados?|mensajes?|messages?|gerentes?|managers?|supervisor(?:es)?|encargad[oa]s?|emplead[oa]s?|employees?|turnos?|shifts?|empleo|vacantes?|contratando|hiring|solicitud|repartidor(?:es)?|doordash|uber|grubhub|postmates|caviar|quejas?|complaints?|equivocad[oa]s?|incomplet[oa]s?|falto|faltaron|missing|olvide|perdi|deje\s+mi|cartera|wallet|bolsa|llaves|keys|proveedor(?:es)?|vendors?|tecnicos?|technicians?|mantenimiento|google\s+listing|seo|paneles\s+solares|solar\s+panels|prestamo\s+comercial|merchant\s+cash)\b/i

/** Frases reales de pedido/ajuste/espera en Drive-Thru sin sustantivo de comida (cierra 15/15 FP del corpus real en isLikelyBackgroundMediaSpeech). */
const DRIVE_THRU_ORDER_PHRASE_RE =
  /\b(?:make\s+it\s+(?:one|two|three|four|five|six|seven|eight|nine|ten|\d+|large|medium|regular|super)|give\s+me(?:\s+a\s+(?:second|minute|moment))?|can\s+i\s+(?:get|have)|let\s+me\s+(?:get|have|see)|i\s*m\s+gonna\s+(?:do|get|have)|need\s+a\s+(?:minute|second|moment)|me\s+(?:da|das|pone|pones|regala|regalas)|de\s+tomar|para\s+tomar|that\s*s\s+it|thats\s+it|all\s+set|nothing\s+else|permitame|un\s+minuto|un\s+momento|barato|cheaper)\b/i

/**
 * Interpelación directa del cliente para confirmar si la asistente/bocina lo escucha
 * (ej. `"¿Me escuchas?"`, `"¿Sí me escuchas o no?"`, `"Can you hear me?"`, `"Are you there?"`).
 */
const DIRECT_CUSTOMER_AUDIO_CHECK_RE =
  /\b(?:(?:si\s+)?me\s+(?:escuchas?|oyes?|estan?\s+escuchando|entiendes?)|me\s+(?:puedes?|pueden)\s+(?:escuchar|oir)|(?:por\s*que\s+)?no\s+me\s+contestas?|me\s+contestas?|(?:por\s*que\s+)?me\s+(?:cortas?|callas?|interrumpes?|apresuras?)|te\s+estoy\s+hablando|estaba\s+hablando|tengo\s+un\s+video\s+en\s+mi\s+carro|(?:estas?|sigues?|sigue|estan)\s+ahi|hay\s+alguien(?:\s+ahi)?|(?:can|do|could)\s+you\s+hear\s+me|you\s+hear\s+me(?:\s+or\s+not)?|why\s+(?:aren\s*t|are\s+not|don\s*t|do\s+not)\s+you\s+answering|why\s+(?:do|did)\s+you\s+cut\s+me\s+off|are\s+you\s+(?:still\s+)?there|still\s+there|anyone\s+there|anybody\s+there|is\s+this\s+thing\s+on|vous\s+m\s*entendez|tu\s+m\s*entends|esta\s+me\s+ouvindo|consegue\s+me\s+ouvir)\b/i

const MULTILINGUAL_AUDIO_CHECK_NFC_RE =
  /(?:들려요|제\s*말\s*들려요|听得到吗?|听得见吗?|聞こえますか?|تسمعني|هل\s+تسمعني|слышите(?:\s+меня)?|меня\s+слышно|सुनाई\s*दे|सुनाई)/iu

/**
 * Respuestas o cierres directos típicos de orden en Drive-Thru que no deben descartarse cuando se mezclan con ruido.
 */
const DIRECT_ORDER_PROGRESSION_RE =
  /\b(?:ya\s+es\s+todo|eso\s+(?:es|seria)\s+todo|es\s+todo|nada\s+mas|seria\s+todo|asi\s+esta\s+bien|correcto|that\s*s\s+all|thats\s+all|(?:lo\s+quiero|la\s+quiero|lo\s+queria|la\s+queria|hazlo|hazla|ponlo|ponla|el\s+burrito|la\s+quesadilla|la\s+mulita)\s+(?:regular|super)|regular\s+o\s+super|regular\s+or\s+super)\b/i

/**
 * Marcadores inequívocos de videos de YouTube, reseñas tecnológicas/cámaras, streaming o videojuegos
 * (permite bloquear también fragmentos cortos como `"dejen su like y"` o `"es esta cámara"` cuando NO contienen
 * ninguna palabra de comida, orden ni interpelación del cliente).
 */
export const EXPLICIT_BACKGROUND_MEDIA_MARKER_RE =
  /\b(?:dejen\s+(?:su\s+)?like|dale\s+like|denle\s+like|suscrib(?:anse|ete|irse)|activar?\s+la\s+campanita|en\s+este\s+video|ver\s+todo\s+el\s+video|imaginate\s+que|es\s+esta\s+camara|el\s+sensor|camara\s+de|gta\s*(?:v|vi|5|6|cinco|seis)|grand\s+theft\s+auto|dlss|neural\s+rendering|ray\s+tracing|pc\s+gamers?|pc\s+master\s+race|computadora\s+gamers?|playstation|xbox|modders?|portear|porteo|(?:30|60|120)\s*fps|fps|capad[oa]\s+a|capturadoras?|me\s+patrocin[oó]|patrocinad[oa]\s+por|streamers?|youtubers?|videojuegos?)\b/i

export const KORE_BG_MEDIA_MIN_WORDS = 12

/**
 * Marcadores INEQUÍVOCOS de gramática/saludo/cortesía/orden nativa en escrituras no latinas.
 * CRÍTICO (Incidente Orden 1239, 2026-12-14): JAMÁS incluir préstamos fonéticos puros de comida mexicana
 * (`タコス`, `アサダ`, `ブリトー`, `타코`, `아사다`, `тако`, `تاكو`, `ताको`, `տակո`, etc.) como disparador
 * independiente de 3.er idioma, porque cuando un cliente hispanohablante habla bajito ("Me da dos tacos de asada"),
 * el ASR de Gemini Live puede transcribirlo en katakana/hangul fonético ("メダルのタコスアサダ") y secuestrar toda
 * la sesión a japonés sin que exista una sola palabra real de gramática japonesa!
 */
const NON_LATIN_KO_MEANINGFUL_RE =
  /(?:안녕|저기요|실례|주세요|할게요|로\s*할게|주문|소고기|돼지고기|닭고기|음료|밥|콩|세트|메뉴|포함|뭐가|전부|계산|얼마|가격|감사|고마워|아니요|잠시만|잠깐만|기다려|매니저|취소|다예요|들려요|됐어요|괜찮아요|^(?:네|예|끝)[.!?~\s]*$)/u

const NON_LATIN_JA_MEANINGFUL_RE =
  /(?:こんにちは|こんばんは|おはようございます|すみません|ください|お願いします|お願い|注文|牛肉|豚肉|鶏肉|ご飯|豆|メニュー|にします|にして|選べ|選び|ついて|付い|会計|全部|飲み物|いくら|ありがとう|はい|いいえ|ちょっと待って|待って|マネージャー|キャンセル|以上です|以上|聞こえます|やっぱりいい|大丈夫)/u

const NON_LATIN_ZH_MEANINGFUL_RE =
  /(?:你好|您好|请问|不好意思|我要|我想|给我|来一|来两|来二|来三|点单|点餐|订单|一个|两个|二个|三个|一份|两份|一杯|两杯|玉米饼|卷饼|牛肉|猪肉|鸡肉|米饭|套餐|菜单|有什么|包括|结账|买单|牛油果|酸奶油|饮料|米浆|多少钱|价格|一共|谢谢|可以|好的|不要|不加|等一下|稍等|经理|取消|听得到|听得见|算了|不用了)/u

const NON_LATIN_AR_MEANINGFUL_RE =
  /(?:مرحبا|أهلا|اهلا|السلام|لو\s+سمحت|من\s+فضلك|أريد|اريد|ابغى|أبغى|عطني|أعطني|اعطني|طلب|طلبي|لحم|دجاج|جبن|أرز|ارز|فاصوليا|ماذا|معه|حساب|بكم|كم\s+السعر|شكرا|نعم|لحظة|انتظر|مدير|إلغاء|الغاء|ألغ|الغ|تسمعني)/u

const NON_LATIN_RU_MEANINGFUL_RE =
  /(?:здравствуйте|привет|добрый|можно|хочу|дайте|пожалуйста|заказ|говядин|свинин|куриц|сыр|рис|фасоль|меню|что\s+входит|счет|счёт|сколько|спасибо|подождите|секунду|менеджер|отмен|слышно|слышите)/iu

const NON_LATIN_HI_MEANINGFUL_RE =
  /(?:नमस्ते|हेलो|कृपया|मुझे|चाहिए|ऑर्डर|चिकन|पनीर|चावल|राजमा|मेनू|क्या\s+मिलता|बिल|कितना|कीमत|धन्यवाद|शुक्रिया|रुकिए|एक\s+मिनट|मैनेजर|कैंसिल|सुनाई)/u

const NON_LATIN_HY_MEANINGFUL_RE =
  /(?:բարև|խնդրում|ուզում|միս|հավ|պանիր|բրինձ|լոբի|մենյու|հաշիվ|ինչ\s+արժե|շնորհակալություն|սպասեք|չեղարկ)/iu

/**
 * Verifica si `rawText` contiene al menos 2 caracteres en el sistema de escritura propio de un 3.er idioma no latino
 * (`ja` -> Hiragana/Katakana/Han, `zh` -> Han, `ko` -> Hangul, `ar` -> Arabic, `ru` -> Cyrillic, `hi` -> Devanagari, `hy` -> Armenian).
 */
export function matchesThirdLanguageScript(rawText: string, code: KoreThirdLanguageCode): boolean {
  const nfc = String(rawText ?? '').normalize('NFC')
  if (!nfc) return false
  switch (code) {
    case 'ja':
      return (nfc.match(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/gu) || []).length >= 2
    case 'zh':
      return (nfc.match(/\p{Script=Han}/gu) || []).length >= 2
    case 'ko':
      return (nfc.match(/\p{Script=Hangul}/gu) || []).length >= 2
    case 'ar':
      return (nfc.match(/\p{Script=Arabic}/gu) || []).length >= 2
    case 'ru':
      return (nfc.match(/\p{Script=Cyrillic}/gu) || []).length >= 2
    case 'hi':
      return (nfc.match(/\p{Script=Devanagari}/gu) || []).length >= 2
    case 'hy':
      return (nfc.match(/\p{Script=Armenian}/gu) || []).length >= 2
    default:
      return false
  }
}

/**
 * Retorna `true` cuando un texto en escritura no latina contiene vocabulario conversacional real de cliente
 * (saludo, cortesía, comida/bebida, cantidad, precio, espera, audio-check, confirmación o cancelación)
 * en Coreano (`ko`), Chino (`zh`), Japonés (`ja`), Árabe (`ar`), Ruso (`ru`), Hindi (`hi`) o Armenio (`hy`).
 */
export function hasMeaningfulNonLatinCustomerSpeech(rawText: string): boolean {
  const nfc = String(rawText ?? '').normalize('NFC').trim()
  if (!nfc) return false
  if (/\p{Script=Hangul}/u.test(nfc) && NON_LATIN_KO_MEANINGFUL_RE.test(nfc)) return true
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(nfc) && NON_LATIN_JA_MEANINGFUL_RE.test(nfc)) return true
  if (/\p{Script=Han}/u.test(nfc) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(nfc) && NON_LATIN_ZH_MEANINGFUL_RE.test(nfc)) {
    return true
  }
  if (/\p{Script=Arabic}/u.test(nfc) && NON_LATIN_AR_MEANINGFUL_RE.test(nfc.toLowerCase())) return true
  if (/\p{Script=Cyrillic}/u.test(nfc) && NON_LATIN_RU_MEANINGFUL_RE.test(nfc.toLowerCase())) return true
  if (/\p{Script=Devanagari}/u.test(nfc) && NON_LATIN_HI_MEANINGFUL_RE.test(nfc)) return true
  if (/\p{Script=Armenian}/u.test(nfc) && NON_LATIN_HY_MEANINGFUL_RE.test(nfc.toLowerCase())) return true
  return false
}


/**
 * Retorna `true` cuando el texto tiene escritura no latina y **NO** contiene habla real de cliente/restaurante,
 * bloqueando alucinaciones STT o TV ajena (`"जी के"`, `"だいたい"`, `"担当者の責任"`, `"ㅋㅋ"`, `"अ"`, `"嗯"` cuando `activeThirdLangCode` es `null`).
 * Si la sesión ya fijó un 3.er idioma no latino (`activeThirdLangCode`) y el texto coincide con su escritura (`>= 2` caracteres),
 * retorna `false` para jamás silenciar respuestas de seguimiento del cliente (ej. `"朝田にします。あとそれには何がついていますか?"`).
 */
export function isNonLatinNoiseTranscript(
  rawText: string,
  activeThirdLangCode?: KoreThirdLanguageCode | null
): boolean {
  const raw = String(rawText ?? '').trim()
  if (!raw) return false
  if (/[\p{Script=Latin}0-9]/u.test(raw)) return false
  if (activeThirdLangCode && matchesThirdLanguageScript(raw, activeThirdLangCode)) return false
  if (hasMeaningfulNonLatinCustomerSpeech(raw)) return false
  return /\p{L}|\p{Script=Devanagari}|\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}|\p{Script=Arabic}|\p{Script=Cyrillic}|\p{Script=Armenian}|\p{Script=Thai}/u.test(
    raw
  )
}

const EXPLICIT_SWITCH_TO_ES_RE =
  /(?:^\s*(?:en\s+)?espanol(?:\s+por\s+favor)?\s*$|^\s*(?:in\s+)?spanish(?:\s+please)?\s*$|\b(?:(?:en|al|a|mejor\s+en)\s+espanol|espanol\s+por\s+favor|(?:habla(?:me|nos|r|s)?|hable(?:me|nos)?|hablemos|puedes?\s+hablar|podemos\s+hablar|cambia(?:me|r)?|cambie(?:me|mos)?|pasemos|hagamoslo\s+en)\s+(?:en\s+|a\s+|al\s+)?espanol|(?:in|to|back\s+to)\s+spanish|spanish\s+please|(?:speak|talk|switch|go\s+back|let\s*s\s+do)\s+(?:in\s+|to\s+)?spanish|(?:can|could|do)\s+(?:we|you)\s+(?:speak|do|switch\s+to)\s+(?:in\s+)?spanish|solo\s+hablo\s+espanol|no\s+me\s+habl(?:es|as|e)\s+en\s+(?:ingles|japones|chino|mandarin|coreano|frances|portugues|aleman|italiano|ruso|arabe|tagalo|vietnamita|armenio|hindi))\b)/i

const EXPLICIT_SWITCH_TO_EN_RE =
  /(?:^\s*(?:in\s+)?english(?:\s+please)?\s*$|^\s*(?:en\s+)?ingles(?:\s+por\s+favor)?\s*$|\b(?:(?:in|to|back\s+to)\s+english|english\s+please|(?:speak|talk|switch|go\s+back|let\s*s\s+do)\s+(?:in\s+|to\s+)?english|(?:can|could|do)\s+(?:we|you)\s+(?:speak|do|switch\s+to)\s+(?:in\s+)?english|only\s+speak\s+english|(?:en|al|a|mejor\s+en)\s+ingles|ingles\s+por\s+favor|(?:habla(?:me|nos|r|s)?|hable(?:me|nos)?|hablemos|puedes?\s+hablar|podemos\s+hablar|cambia(?:me|r)?|cambie(?:me|mos)?|pasemos|hagamoslo\s+en)\s+(?:en\s+|a\s+|al\s+)?ingles|(?:don\s*t|do\s+not)\s+speak\s+(?:spanish|japanese|chinese|korean|french|portuguese|german|italian|russian|arabic|tagalog|vietnamese|armenian|hindi))\b)/i

/**
 * Retorna `'es'` o `'en'` ÚNICAMENTE cuando el cliente pide de forma explícita cambiar el idioma de atención a español o inglés
 * (`"en español por favor"`, `"habla en español"`, `"in English please"`, `"speak English"`).
 * Retorna `null` ante comentarios de terceros o frases sin comando de cambio de idioma (ej. `"Las dos se quedaron calladas."`).
 */
export function isExplicitBaseLanguageSwitchRequest(rawText: string): 'es' | 'en' | null {
  const raw = String(rawText ?? '').trim()
  if (!raw) return null
  const norm = stripDiacriticsLower(raw)
    .replace(/['’`]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!norm) return null
  // Cuidado: "no me hablas en inglés" / "no me hables en inglés" pide español, no inglés!
  if (/\bno\s+me\s+habl(?:es|as|e)\s+en\s+ingles\b/i.test(norm)) return 'es'
  if (/\b(?:no\s+hablo|don\s*t\s+speak|do\s+not\s+speak|can\s*t\s+speak|cannot\s+speak)\s+espanol\b|\b(?:don\s*t|do\s+not|can\s*t|cannot)\s+speak\s+spanish\b/i.test(norm)) {
    return 'en'
  }
  if (/\bno\s+hablo\s+ingles\b/i.test(norm)) return 'es'
  if (EXPLICIT_SWITCH_TO_ES_RE.test(norm)) return 'es'
  if (EXPLICIT_SWITCH_TO_EN_RE.test(norm)) return 'en'
  return null
}

const EXPLICIT_THIRD_LANG_REQUEST_MAP: ReadonlyArray<readonly [RegExp, KoreThirdLanguageCode]> = [
  [/(?:\b(?:korean|coreano)\b|한국어)/i, 'ko'],
  [/(?:\b(?:chinese|mandarin|cantonese|chino|mandar[ií]n|canton[eé]s)\b|中文|普通话|广东话)/i, 'zh'],
  [/(?:\b(?:japanese|japon[eé]s)\b|日本語)/i, 'ja'],
  [/\b(?:portuguese|portugu[eé]s)\b/i, 'pt'],
  [/\b(?:french|franc[eé]s|français)\b/i, 'fr'],
  [/\b(?:tagalog|filipino|tagalo)\b/i, 'tl'],
  [/\b(?:vietnamese|vietnamita|tiếng\s+việt|tieng\s+viet)\b/i, 'vi'],
  [/\b(?:arabic|[aá]rabe)\b/i, 'ar'],
  [/\b(?:russian|ruso)\b/i, 'ru'],
  [/\b(?:hindi)\b/i, 'hi'],
  [/\b(?:armenian|armenio)\b/i, 'hy'],
  [/\b(?:german|alem[aá]n|deutsch)\b/i, 'de'],
  [/\b(?:italian|italiano)\b/i, 'it']
]

/**
 * Detecta si el cliente está hablando en un 3.er idioma distinto de Español e Inglés (`ko`, `zh`, `ja`, `pt`, `fr`,
 * `tl`, `vi`, `ar`, `ru`, `hi`, `hy`, `de`, `it`), exigiendo marcadores exclusivos que JAMÁS colisionen con palabras
 * compartidas de Español, Inglés o nombres del menú mexicano.
 */
export function detectKoreThirdLanguage(rawText: string): KoreThirdLanguageMatch | null {
  const raw = String(rawText ?? '').trim()
  if (!raw || isNonLatinNoiseTranscript(raw)) return null
  const nfc = raw.normalize('NFC')
  const nfcLower = nfc.toLowerCase()

  // 1) Escrituras no latinas con habla real de cliente verificada
  if (/\p{Script=Hangul}/u.test(nfc) && NON_LATIN_KO_MEANINGFUL_RE.test(nfc)) return KORE_THIRD_LANGUAGES.ko
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(nfc) && NON_LATIN_JA_MEANINGFUL_RE.test(nfc)) {
    return KORE_THIRD_LANGUAGES.ja
  }
  if (/\p{Script=Han}/u.test(nfc) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(nfc) && NON_LATIN_ZH_MEANINGFUL_RE.test(nfc)) {
    return KORE_THIRD_LANGUAGES.zh
  }
  if (/\p{Script=Arabic}/u.test(nfc) && NON_LATIN_AR_MEANINGFUL_RE.test(nfcLower)) return KORE_THIRD_LANGUAGES.ar
  if (/\p{Script=Cyrillic}/u.test(nfc) && NON_LATIN_RU_MEANINGFUL_RE.test(nfcLower)) return KORE_THIRD_LANGUAGES.ru
  if (/\p{Script=Devanagari}/u.test(nfc) && NON_LATIN_HI_MEANINGFUL_RE.test(nfc)) return KORE_THIRD_LANGUAGES.hi
  if (/\p{Script=Armenian}/u.test(nfc) && NON_LATIN_HY_MEANINGFUL_RE.test(nfcLower)) return KORE_THIRD_LANGUAGES.hy

  const asciiNorm = stripDiacriticsLower(nfc)
    .replace(/['’`]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!asciiNorm) return null

  // 2) Solicitud explícita de 3.er idioma en ES/EN/nativo (sin negación tipo "no hablo...", "I don't speak...", "I can't speak...")
  if (
    !/\b(?:no\s+(?:hablo|hablas?|se\s+hablar|entiendo)|don\s*t\s+speak|do\s+not\s+speak|can\s*t\s+speak|cannot\s+speak|only\s+speak\s+(?:english|spanish)|solo\s+hablo\s+(?:espanol|ingles))\b/i.test(
      asciiNorm
    ) &&
    /\b(?:do\s+you\s+speak|can\s+(?:you|we)\s+speak|speak(?:\s+in)?|hablas?|hablan|puedes?\s+hablar|fala(?:m)?|parlez(?:\s+vous)?|sprechen\s+sie|parla(?:te)?|marunong\s+ka)\b/i.test(
      asciiNorm
    )
  ) {
    for (const [langRe, code] of EXPLICIT_THIRD_LANG_REQUEST_MAP) {
      if (langRe.test(nfc) || langRe.test(asciiNorm)) {
        return KORE_THIRD_LANGUAGES[code]
      }
    }
  }

  // 3) Idiomas en alfabeto latino (exclusivamente marcadores inequívocos ausentes en Español e Inglés)
  if (
    /\b(?:xin\s+chao|cam\s+on|cho\s+toi|bao\s+nhieu|tieng\s+viet|huy\s+don\s+hang|cho\s+mot\s+chut|banh\s+mi)\b/i.test(
      asciiNorm
    ) ||
    (/[ăắằẳẵặấầẩẫậđếềểễệốồổỗộơớờởỡợưứừửữự]/iu.test(nfcLower) && /\b(?:toi|cho|hai|mot|cam|huy|don|xin)\b/i.test(asciiNorm))
  ) {
    return KORE_THIRD_LANGUAGES.vi
  }

  if (
    /\b(?:kumusta|gusto\s+ko(?:\s+ng)?|dalawa(?:ng)?|tatlo(?:ng)?|salamat|magkano|sandali\s+lang|ikansela\s+ang|kanselahin\s+ang|pakisuyo)\b/i.test(
      asciiNorm
    )
  ) {
    return KORE_THIRD_LANGUAGES.tl
  }

  if (
    /(?:^|[^\p{L}])(?:não|você|vocês|pão|feijão|então)(?![\p{L}])/iu.test(nfcLower) ||
    /\b(?:ola\s+(?:tudo\s+bem|bom\s+dia|boa\s+tarde|boa\s+noite|eu\s+quero|gostaria)|tudo\s+bem|obrigad[oa]s?|eu\s+(?:quero|gostaria|vou\s+querer)|gostaria\s+de|voce|voces|frango|queijo|abacate|esta\s+me\s+ouvindo|espera\s+um\s+pouco|so\s+um\s+minuto|deixa\s+pra\s+la|cancela(?:r)?\s+(?:o\s+)?meu\s+pedido|cancelar\s+o\s+pedido\s+todo|bom\s+dia|boa\s+tarde|boa\s+noite|por\s+gentileza)\b/i.test(
      asciiNorm
    )
  ) {
    return KORE_THIRD_LANGUAGES.pt
  }

  if (
    /\b(?:bonjour|bonsoir|je\s+(?:voudrais|veux|prends|vais\s+prendre)|s\s+il\s+vous\s+plait|sil\s+vous\s+plait|s\s+il\s+te\s+plait|merci(?:\s+beaucoup)?|combien(?:\s+ca\s+coute)?|deux\s+tacos?|trois\s+tacos?|avec\s+du|sans\s+creme|vous\s+m\s*entendez|attendez(?:\s+un\s+instant)?|un\s+instant|laisse(?:z)?\s+tomber|annule(?:r|z)?\s+(?:ma|la|toute\s+la)\s+commande)\b/i.test(
      asciiNorm
    )
  ) {
    return KORE_THIRD_LANGUAGES.fr
  }

  if (
    /\b(?:guten\s+(?:tag|morgen|abend)|ich\s+(?:mochte|will|hatte\s+gern|nehme)|zwei\s+tacos?|drei\s+tacos?|bitte(?:\s+schon)?|danke(?:\s+schon)?|wie\s+viel\s+kostet|entschuldigung|einen\s+moment(?:\s+bitte)?|meine\s+bestellung\s+stornieren|bestellung\s+stornieren)\b/i.test(
      asciiNorm
    )
  ) {
    return KORE_THIRD_LANGUAGES.de
  }

  if (
    /\b(?:buongiorno|buonasera|vorrei|per\s+favore|grazie(?:\s+mille)?|quanto\s+costa(?:no)?|due\s+tacos?|tre\s+tacos?|formaggio|senza\s+panna|un\s+attimo|aspetta\s+un\s+attimo|annulla(?:re)?\s+(?:il\s+mio\s+|tutto\s+l\s*|l\s*)ordine)\b/i.test(
      asciiNorm
    )
  ) {
    return KORE_THIRD_LANGUAGES.it
  }

  return null
}

export interface NoisyTurnCustomerIntent {
  isPureBackgroundMedia: boolean
  hasAudioCheck: boolean
  hasOrderOrDomainIntent: boolean
  hasMixedBackgroundNoise: boolean
  extractedCustomerSegment: string | null
}

/**
 * Devuelve `true` si el texto contiene una pregunta/verificación directa de audio hacia Kore o la línea
 * (`"¿me escuchas?"`, `"¿sí me escuchas o no?"`, `"can you hear me?"`, `"are you there?"`).
 */
export function hasDirectCustomerAudioCheck(rawText: string): boolean {
  const raw = String(rawText ?? '').trim()
  if (!raw) return false
  if (MULTILINGUAL_AUDIO_CHECK_NFC_RE.test(raw.normalize('NFC'))) return true
  const norm = stripDiacriticsLower(raw)
    .replace(/['’`]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return Boolean(norm && DIRECT_CUSTOMER_AUDIO_CHECK_RE.test(norm))
}

/**
 * Devuelve `true` si el texto contiene marcadores explícitos de YouTube, streaming o videojuegos.
 */
export function hasExplicitBackgroundMediaMarkers(rawText: string): boolean {
  const raw = String(rawText ?? '').trim()
  if (!raw) return false
  const norm = stripDiacriticsLower(raw)
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return Boolean(norm && EXPLICIT_BACKGROUND_MEDIA_MARKER_RE.test(norm))
}

/**
 * Detecta si un texto transcrito corresponde probablemente a un monólogo o fragmento 100% ajeno de TV, YouTube,
 * videojuegos, radio o narración deportiva captado por el micrófono:
 * - Devuelve `false` si dicta teléfono (7+ dígitos) o contiene CUALQUIER interpelación directa (`"¿me escuchas?"`,
 *   `"can you hear me?"`) o término de comida, bebida, menú, orden, sucursal, horario, saludo, llamada o recado.
 * - Devuelve `true` si tiene `>= 12` palabras sin dominio de restaurante/audio-check, O si contiene marcadores
 *   inequívocos de YouTube/streaming/videojuegos (`"dejen su like"`, `"GTA 6"`, `"DLSS"`, `"Xbox"`, `"modders"`, etc.).
 * Nunca descarta turnos mixtos donde la TV suena de fondo pero el cliente también habló o preguntó.
 */
export function isLikelyBackgroundMediaSpeech(
  rawText: string,
  activeThirdLangCode?: KoreThirdLanguageCode | null
): boolean {
  const raw = String(rawText ?? '').trim()
  if (!raw) return false
  if (isNonLatinNoiseTranscript(raw, activeThirdLangCode)) return true

  const norm = stripDiacriticsLower(
    normalizeKoreCustomerSpeech(raw, { mode: 'drive_thru' })
  )
    .replace(/[^\p{L}\p{N}\s-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!norm) return false

  // Si dicta un número telefónico de 7-10 dígitos, nunca clasificar como TV/radio
  const digitsOnly = raw.replace(/\D/g, '')
  if (digitsOnly.length >= 7) return false

  if (
    hasDirectCustomerAudioCheck(raw) ||
    RESTAURANT_OR_CALL_DOMAIN_RE.test(norm) ||
    DRIVE_THRU_ORDER_PHRASE_RE.test(norm) ||
    DIRECT_ORDER_PROGRESSION_RE.test(norm) ||
    ((detectKoreThirdLanguage(raw) !== null ||
      Boolean(activeThirdLangCode && matchesThirdLanguageScript(raw, activeThirdLangCode))) &&
      !EXPLICIT_BACKGROUND_MEDIA_MARKER_RE.test(norm))
  ) {
    return false
  }

  if (EXPLICIT_BACKGROUND_MEDIA_MARKER_RE.test(norm)) {
    return true
  }

  const words = norm.split(' ').filter((w) => w.length > 0)
  return words.length >= KORE_BG_MEDIA_MIN_WORDS
}

/**
 * Analiza un turno ruidoso o mezclado (ej. YouTube/TV de fondo + voz cercana del cliente) y extrae
 * el segmento real dirigido a Kore (pedido, respuesta o `"¿Sí me escuchas o no?"`), distinguiéndolo
 * de un monólogo 100% ajeno de TV/radio.
 */
export function extractDirectCustomerIntentFromNoisyTurn(rawText: string): NoisyTurnCustomerIntent {
  const raw = String(rawText ?? '').trim()
  if (!raw) {
    return {
      isPureBackgroundMedia: false,
      hasAudioCheck: false,
      hasOrderOrDomainIntent: false,
      hasMixedBackgroundNoise: false,
      extractedCustomerSegment: null
    }
  }

  const normalized = normalizeKoreCustomerSpeech(raw, { mode: 'drive_thru' })
  const norm = stripDiacriticsLower(normalized)
    .replace(/[^\p{L}\p{N}\s-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  const hasAudioCheck = hasDirectCustomerAudioCheck(raw)
  const hasOrderOrDomainIntent =
    RESTAURANT_OR_CALL_DOMAIN_RE.test(norm) ||
    DIRECT_ORDER_PROGRESSION_RE.test(norm) ||
    detectKoreThirdLanguage(raw) !== null ||
    /^(?:regular|super|si|no|ok|okay)$/i.test(norm)

  if (isLikelyBackgroundMediaSpeech(raw)) {
    return {
      isPureBackgroundMedia: true,
      hasAudioCheck: false,
      hasOrderOrDomainIntent: false,
      hasMixedBackgroundNoise: false,
      extractedCustomerSegment: null
    }
  }

  if (!hasAudioCheck && !hasOrderOrDomainIntent) {
    return {
      isPureBackgroundMedia: false,
      hasAudioCheck: false,
      hasOrderOrDomainIntent: false,
      hasMixedBackgroundNoise: false,
      extractedCustomerSegment: null
    }
  }

  // Segmentar por puntuación o por anclas claras de inicio de habla del cliente a mitad de un monólogo de TV
  const withMidTurnDelims = raw
    .replace(/([.!?]+)\s+/g, '$1\n')
    .replace(/\s+(?=[¿¡])/g, '\n')
    .replace(
      /\s+(?=(?:hola|buenos\s+d[ií]as|buenas\s+(?:tardes|noches)|disculp[ae]|quiero|quisiera|dame|deme|me\s+das?|ponme|agr[eé]game|(?:s[ií]\s+)?me\s+(?:escuchas?|oyes?)|est[aá]s?\s+ah[ií]|sigues?\s+ah[ií]|ya\s+es\s+todo|es\s+todo|hi|hello|excuse\s+me|i\s+want|i'?d\s+like|can\s+i\s+(?:get|have)|(?:can|do|could)\s+you\s+hear\s+me|are\s+you\s+(?:still\s+)?there)\b)/gi,
      '\n'
    )

  const rawClauses = withMidTurnDelims
    .split('\n')
    .map((c) => c.trim())
    .filter(Boolean)

  const customerClauses: string[] = []
  let noiseWordCount = 0

  for (const clause of rawClauses) {
    const cNorm = stripDiacriticsLower(normalizeKoreCustomerSpeech(clause, { mode: 'drive_thru' }))
      .replace(/[^\p{L}\p{N}\s-]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!cNorm) continue
    const isCustClause =
      DIRECT_CUSTOMER_AUDIO_CHECK_RE.test(cNorm) ||
      RESTAURANT_OR_CALL_DOMAIN_RE.test(cNorm) ||
      DIRECT_ORDER_PROGRESSION_RE.test(cNorm) ||
      /^(?:regular|super|si|no|ok|okay)$/i.test(cNorm)
    if (isCustClause) {
      customerClauses.push(clause)
    } else {
      noiseWordCount += cNorm.split(' ').filter(Boolean).length
    }
  }

  return {
    isPureBackgroundMedia: false,
    hasAudioCheck,
    hasOrderOrDomainIntent,
    hasMixedBackgroundNoise: noiseWordCount >= 4 && customerClauses.length > 0,
    extractedCustomerSegment: customerClauses.length > 0 ? customerClauses.join(' ').trim() : raw
  }
}

/**
 * Vocabulario que JAMÁS puede ser un fragmento colgante truncado (respuestas válidas de 1–3 palabras:
 * sí/no, carnes, sabores, tamaños, variantes Regular/Super, números cardinales completos como `"uno"`/`"dos"`,
 * platillos, bebidas, cierres, saludos o formas de pago).
 */
const VALID_STANDALONE_ANSWER_VETO_RE =
  /\b(?:si|yes|yep|yeah|no|nope|asi|ok|okay|sale|va|claro|correcto|exacto|perfecto|listo|gracias|thanks|thank|hola|hello|hi|bueno|adelante|regular|super|supreme|supremo|suprema|mediana|mediano|medianas|medianos|grande|grandes|medium|large|galon|gallon|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d+|todo|todos|nada|mas|all|mejor|cambio|cambiar|quitar|quita|cancelar|efectivo|cash|tarjeta|card|ebt|calfresh|doordash|uber|grubhub|maiz|corn|harina|flour|roja|verde)\b/i

/**
 * Arranques truncados a mitad de oración cuando el cliente hace una pausa pensando qué pedir
 * (ej. `"Quiero"`, `"Quiero una"`, `"Dame un"`, `"Me das"`, `"Este"`, `"Eh"`, `"Un"`, `"Una"`, `"I want"`, `"Can I get"`).
 */
const DANGLING_INCOMPLETE_ORDER_FRAGMENT_RE =
  /^(?:(?:y|o|pero|pues|este|eh+|em+|um+|uh+|ah+|mm+|hmm+|entonces|tambien|ademas|oye|oiga)\s+)*(?:(?:yo\s+)?(?:quiero|quisiera|querria|estoy\s+queriendo|dame|deme|me\s+(?:das?|da|pones?|pone|traes?|regalas?|agregas?)|ponme|ponle|agregame|agrega|seria|serian)(?:\s+(?:un|una|unos|unas|el|la|los|las|otro|otra|otros|otras))?|(?:un|una|unos|unas)|(?:este|eh+|em+|um+|uh+|ah+|mm+|hmm+)|(?:(?:and|also|um+|uh+|well)\s+)*(?:i\s+(?:want|would\s+like)|id\s+like|(?:can|could|may)\s+i(?:\s+(?:get|have))?|give\s+me|lemme\s+get|let\s+me\s+(?:get|have))(?:\s+(?:a|an|the|another|some))?|(?:a|an))$/i

/**
 * Retorna `true` únicamente cuando todo el texto del turno es un arranque truncado sin platillo,
 * carne, sabor, tamaño, cantidad completa (`"uno"`/`"dos"`) ni respuesta válida (`"Sí"`, `"No"`, `"Jamaica"`, `"carnitas"`, `"regular"`).
 */
export function isDanglingIncompleteOrderFragment(rawText: string): boolean {
  const raw = String(rawText ?? '').trim()
  if (!raw) return false

  const norm = stripDiacriticsLower(raw)
    .replace(/['’`]+/g, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!norm) return false

  const words = norm.split(' ').filter(Boolean)
  if (words.length === 0 || words.length > 4) return false

  if (
    VALID_STANDALONE_ANSWER_VETO_RE.test(norm) ||
    RESTAURANT_OR_CALL_DOMAIN_RE.test(norm) ||
    DIRECT_CUSTOMER_AUDIO_CHECK_RE.test(norm) ||
    DIRECT_ORDER_PROGRESSION_RE.test(norm)
  ) {
    return false
  }

  return DANGLING_INCOMPLETE_ORDER_FRAGMENT_RE.test(norm)
}

const COMPOUND_ITEM_HEAD_FAMILY_MAP: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b__item_taco_plate__\b/, 'taco_plate'],
  [/\b__item_brc_burrito__\b/, 'burrito'],
  [/\b__item_breakfast_egg__\b/, 'breakfast_eggs'],
  [/\b__item_chilaquiles__\b/, 'chilaquiles'],
  [/\b__item_pan_tostado__\b/, 'pan_tostado'],
  [/\b__item_meat_pound__\b/, 'meat_by_pound'],
  [/\b__item_tortillas_pack__\b/, 'tortillas'],
  [/\b__item_catering_tray__\b/, 'trays'],
  [/\b__item_salsa_20oz__\b/, 'salsa_20oz'],
  [/\b__item_nachos__\b/, 'nachos'],
  [/\b__item_courtesy_beans__\b/, 'courtesy_beans'],
  [/\b__item_courtesy_onions__\b/, 'courtesy_onions'],
  [/\b__item_side_dish__\b/, 'side'],
  [/\btacos?\b/, 'taco'],
  [/\bburritos?\b/, 'burrito'],
  [/\bquesadillas?\b/, 'quesadilla'],
  [/\bmulitas?\b/, 'mulita'],
  [/\btortas?\b/, 'torta'],
  [/\bsopes?\b/, 'sope'],
  [/\bnachos?\b/, 'nachos'],
  [/\b(?:platos?|plates?)\b/, 'plato'],
  [/\bhuevos?\b/, 'breakfast_eggs'],
  [/\bchilaquiles?\b/, 'chilaquiles'],
  [/\b(?:champurrados?|cafes?|coffees?|cafecitos?)\b/, 'hot_drinks'],
  [
    /\b(?:horchatas?|jamaicas?|tamarindos?|pinas?|limonadas?|lemonades?|iced\s+teas?|ice\s+teas?|tes?\s+(?:helados?|frios?)|jarritos?|sidral(?:es)?|sangrias?|boings?|cocas?|cokes?|sprites?|fantas?|sodas?|refrescos?|aguas?|waters?)\b/,
    'cold_drinks'
  ],
  [/\b(?:flan(?:es)?|cheesecakes?|postres?|desserts?)\b/, 'dessert'],
  [/\b(?:chips|totopos)\b/, 'side'],
  // Solicitudes comunes fuera de menú para que turnos compuestos ("Tres tacos de asada y una Pepsi", "Tres de pastor y uno de tripa")
  // cuenten la 2.ª cláusula y supriman el Fast Clip (SILENT), dejando a Kore avisar amablemente qué sí manejamos:
  [
    /\b(?:pepsis?|dr\.?\s*peppers?|doctor\s+peppers?|mountain\s+dews?|mtn\s+dews?|squirts?|seven\s*ups?|7\s*ups?|root\s+beers?|sierra\s+mist|starry|atoles?)\b/,
    'out_of_menu_drink'
  ],
  [/\b(?:tripas?|tripes?|tripitas?|birrias?|quesabirrias?|suaderos?)\b/, 'out_of_menu_meat'],
  [
    /\b(?:papas?(?:\s+fritas?)?|french\s+fries|fries|churros?|pastel(?:es)?|cakes?|helados?|nieves?|ice\s+creams?|takis?|tamal(?:es)?)\b/,
    'out_of_menu_food'
  ]
]

/**
 * Retorna `true` cuando el turno del cliente pidió más artículos/familias distintas de comida o bebida
 * de los que se agregaron realmente en esa llamada a herramienta (ej. `"Quiero un taco de asada y dos burritos."`
 * con `addedItemsCount === 1`, o `"Quiero un burrito de asada y una Sprite mediana"` con `addedItemsCount === 0`
 * al fallar con `clarify_regular_or_super`), evitando que un fast-clip parcial o de aclaración silencie los demás ítems.
 */
export function hasUnresolvedCompoundOrderItems(customerTurnText: string, addedItemsCount: number): boolean {
  const safeAdded = Number.isFinite(addedItemsCount) ? Math.max(0, Math.trunc(addedItemsCount)) : 0
  const baselineThreshold = Math.max(1, safeAdded)
  const raw = String(customerTurnText ?? '').trim()
  if (!raw) return false

  const noisy = extractDirectCustomerIntentFromNoisyTurn(raw)
  const targetText = noisy.extractedCustomerSegment || raw

  let norm = stripDiacriticsLower(normalizeKoreCustomerSpeech(targetText, { mode: 'drive_thru' }))
    .replace(/[^\p{L}\p{N}\s,;/-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!norm) return false

  // Proteger "torta ... con (el) pan tostado" (= Pan Dorado en la torta, JAMÁS el desayuno Pan Tostado aparte)
  if (/\btortas?\b/i.test(norm)) {
    norm = norm.replace(/\b(?:con\s+(?:el\s+)?)?(?:pan\s+(?:bien\s+)?tostado|toasted\s+bread)\b/gi, '')
  }

  // Colapsar platillos compuestos de 1 solo SKU antes de limpiar reemplazos o contar cláusulas
  norm = norm
    .replace(/\b(?:taco\s+plates?|platos?\s+de\s+(?:tres|3)\s+tacos?|combos?\s+de\s+(?:tres|3)\s+tacos?)\b/g, ' __item_taco_plate__ ')
    .replace(
      /\b__item_taco_plate__\s+(?:con|de|with|of)\s+(?:(?:\d+|un|uno|una|dos|tres|one|two|three)\s+(?:tacos?\s+)?(?:de\s+|of\s+)?(?:asada|pastor|pollo|chicken|steak|cabeza|lengua|buche|chorizo|carnitas)(?:\s*(?:,|y|and)\s*)?)+/g,
      ' __item_taco_plate__ '
    )
    .replace(
      /\b(?:(?:platos?|burritos?|tortas?)\s+(?:de\s+)?huevos?(?:\s+(?:rancheros?|a\s+la\s+mexicana|mexicana|con\s+(?:asada|chorizo|jamon|salchicha|queso)))?|breakfast\s+(?:burritos?|tortas?|plates?)(?:\s+(?:de\s+|with\s+)?(?:asada|chorizo|ham|jamon|sausage|salchicha|bacon|cheese|queso))?)\b/g,
      ' __item_breakfast_egg__ '
    )
    .replace(/\bchilaquiles?\b/g, ' __item_chilaquiles__ ')
    .replace(/\b(?:pan(?:es)?\s+tostados?|toasted\s+breads?)(?:\s+con\s+frijol(?:es)?(?:\s+y\s+queso)?)?\b/g, ' __item_pan_tostado__ ')
    .replace(/\b(?:1|una?|one)\s*(?:lbs?|libras?|pounds?)\s+(?:de\s+|of\s+)?guac(?:amole)?\b/g, ' __item_side_dish__ ')
    .replace(
      /\b(?:\d{1,2}|una?|dos|tres|cuatro|cinco|seis|ocho|diez|doce|one|two|three|four|six|twelve)\s*(?:lbs?|libras?|pounds?)(?:\s+(?:de\s+|of\s+)?(?:carne|meat|asada|pastor|pollo|chicken|steak|cabeza|lengua|buche|chorizo|carnitas))?\b/g,
      ' __item_meat_pound__ '
    )
    .replace(
      /\b(?:docenas?|dozens?|dz|orden(?:es)?|orders?|paquetes?|packs?)\s+(?:de\s+|of\s+)?tortillas?(?:\s+(?:de\s+)?(?:maiz|harina|corn|flour))?\b/g,
      ' __item_tortillas_pack__ '
    )
    .replace(
      /\b(?:(?:media|half|full|completa|1\s*\/\s*2)\s+)?(?:charolas?|trays?|party\s+trays?|fiesta\s+platters?)(?:\s+(?:de\s+|of\s+)?(?:arroz|rice|frijol(?:es)?|beans?))?\b/g,
      ' __item_catering_tray__ '
    )
    .replace(
      /\b(?:20\s*(?:oz|onzas?)\s+(?:de\s+|of\s+)?salsas?(?:\s+(?:verde|roja|green|red))?|salsas?\s+(?:(?:verde|roja|green|red)\s+)?(?:de\s+)?20\s*(?:oz|onzas?))\b/g,
      ' __item_salsa_20oz__ '
    )
    .replace(/\b(?:super\s+)?burritos?\s+(?:de\s+)?(?:frijol(?:es)?|arroz|queso)(?:[\s,y/]+(?:frijol(?:es)?|arroz|queso))*\b/g, ' __item_brc_burrito__ ')
    .replace(/\b(?:beans?|rice|cheese)(?:[\s,/]+(?:and\s+)?(?:beans?|rice|cheese))+\s+burritos?\b/g, ' __item_brc_burrito__ ')
    .replace(/\bsuper\s+nachos?\b/g, ' __item_nachos__ ')
    .replace(/\b(?:con|with)\s+(?:cebollas?\s+asadas?|cebollitas?(?:\s+asadas?)?|frijol(?:es)?\s+de\s+la\s+olla)\b/g, ' ')
    .replace(/\bfrijol(?:es)?\s+de\s+la\s+olla\b/g, ' __item_courtesy_beans__ ')
    .replace(/\b(?:cebollas?\s+asadas?|cebollitas?(?:\s+asadas?)?)\b/g, ' __item_courtesy_onions__ ')
    .replace(
      /\b(?:(?:una?\s+|unos?\s+|dos\s+|tres\s+|\d+\s+)?(?:orden(?:es)?\s+de\s+|sides?\s+(?:of\s+|de\s+)?|unos\s+)(?:arroz|rice|frijol(?:es)?|beans?|guacamole|crema|queso|chips|totopos)|chips\s+(?:con|and|&)\s+(?:guacamole|queso|salsa))\b/g,
      ' __item_side_dish__ '
    )
    .replace(/\b(?:sin|without|no)\s+[a-z]+(?:\s+(?:y|ni|and|or)\s+[a-z]+)?\b/g, ' ')

  // Retirar únicamente el platillo origen X en reemplazos ("cambiar X por Y", "en vez de X") sin abortar turnos con 2+ cláusulas ("cambia X por Y y dame una horchata")
  norm = norm
    .replace(
      /\b(?:cambiar|cambia|cambial[oa]s?|cambiame|reemplaza(?:r)?|change|swap|switch|replace)\s+[^,;]+?\s+(?:por|a|to|for|with)\b/g,
      ' '
    )
    .replace(
      /\b(?:en\s+vez\s+de(?:l)?|en\s+lugar\s+de(?:l)?|instead\s+of)\s+(?:el\s+|la\s+|los\s+|las\s+|mi\s+|mis\s+|un\s+|una\s+|unos\s+|unas\s+|the\s+|my\s+|our\s+|a\s+|an\s+)?(?:__item_[a-z0-9_]+__|[a-z0-9]+(?:\s+(?:regular|super|grande|mediana|medium|large))?(?:\s+(?:de|of)\s+[a-z0-9]+)?)\b/g,
      ' '
    )

  const clauses = norm
    .split(
      /\s+(?:y|e|tambien|ademas|mas|and|plus|also)\s+|[,;]+|\s+con\s+(?=(?:un|uno|una|unos|unas|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|\d{1,2})\b(?:\s+(?!poquit[oa]|poco|pizca|chorrito)))|\s+with\s+(?=(?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\b(?:\s+(?!little|bit)))/
    )
    .map((c) => c.trim())
    .filter(Boolean)

  let specificItemClauses = 0
  let genericUmbrellaDrinkClauses = 0
  const distinctFamilies = new Set<string>()
  const optionalOrderVerbPrefix =
    '(?:(?:por\\s+favor\\s+)?(?:me\\s+(?:das?|da|pones?|pone|agregas?|traes?|sirves?|puedes?\\s+dar)|dame|deme|ponme|ponle|agrega(?:me|le)?|quiero|quisiera|llevo|voy\\s+a\\s+(?:querer|llevar|pedir)|(?:i|we)\\s+(?:ll|will)\\s+(?:take|have|get)|let\\s+me\\s+(?:get|have)|can\\s+(?:i|we)\\s+(?:get|have)|give\\s+me)\\s+)?'
  const followUpMeatClauseRe = new RegExp(
    '^\\s*' +
      optionalOrderVerbPrefix +
      '(?:un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|one|two|three|four|five|six|seven|eight|nine|ten|\\d{1,2}|otro|otra|otros|otras)\\s+(?:de\\s+)?(?:asada|pastor|pollo|chicken|steak|cabeza|lengua|buche|chorizo|carnitas|milanesa|cuban[oa]|vegetarian[oa]|veggie|queso|frijol)\\b'
  )
  const initialExplicitDeMeatClauseRe = new RegExp(
    '^\\s*' +
      optionalOrderVerbPrefix +
      '(?:un|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|one|two|three|four|five|six|seven|eight|nine|ten|\\d{1,2})\\s+(?:de|of)\\s+(?:asada|pastor|pollo|chicken|steak|cabeza|lengua|buche|chorizo|carnitas|milanesa|cuban[oa]|vegetarian[oa]|veggie)\\b'
  )

  for (let idx = 0; idx < clauses.length; idx++) {
    const clause = clauses[idx]
    let matchedSpecificInClause = false
    for (const [re, fam] of COMPOUND_ITEM_HEAD_FAMILY_MAP) {
      if (re.test(clause)) {
        matchedSpecificInClause = true
        distinctFamilies.add(fam)
      }
    }
    if (!matchedSpecificInClause) {
      if (specificItemClauses > 0 && followUpMeatClauseRe.test(clause)) {
        matchedSpecificInClause = true
      } else if (clauses.length >= 2 && initialExplicitDeMeatClauseRe.test(clause)) {
        matchedSpecificInClause = true
        distinctFamilies.add('meat_qty_clause')
      }
    }
    if (matchedSpecificInClause) {
      specificItemClauses++
    } else if (/\b(?:bebidas?|drinks?)\b/.test(clause)) {
      genericUmbrellaDrinkClauses++
    }
  }

  const totalMentionedItems =
    specificItemClauses > 0
      ? Math.max(specificItemClauses, distinctFamilies.size)
      : genericUmbrellaDrinkClauses

  return totalMentionedItems > baselineThreshold
}

const CUSTOMER_HOLD_REQUEST_RE =
  /\b(?:espera(?:me|te)?|espere(?:me)?|estoy\s+(?:pensando|mirando\s+el\s+menu|viendo\s+el\s+menu|checando\s+el\s+menu)|deja(?:me)?\s+(?:pensar|ver|checar)|(?:deme|me\s+(?:da|das|puede\s+dar|puedes\s+dar))\s+un\s+(?:momento|momentito|segundo|segundito|minuto|minutito)|dame\s+(?:un\s+(?:momento|momentito|segundo|segundito|minuto|minutito)|tantito|chance)|(?:un|uno)\s+(?:momento|momentito|segundo|segundito|minuto|minutito)|aguanta(?:me)?|permit[ae](?:me)?|no\s+me\s+apresures?|ahi\s+voy|hold\s+(?:on|up)|wait(?:\s+a\s+(?:second|sec|moment|minute))?|give\s+me\s+a\s+(?:second|sec|moment|minute)|one\s+(?:second|sec|moment|minute)|just\s+a\s+(?:second|sec|moment|minute)|let\s+me\s+(?:think|see|check)|don\s*t\s+rush\s+me|do\s+not\s+rush\s+me|attendez(?:\s+un\s+instant)?|un\s+instant|espera\s+um\s+pouco|so\s+um\s+minuto|aguarde\s+um\s+momento|sandali\s+lang|cho\s+mot\s+chut|einen\s+moment|un\s+attimo|aspetta\s+un\s+attimo)\b/i

const NOMINAL_WAIT_OR_PULLING_FORWARD_RE =
  /\b(?:(?:hay\s+)?(?:mucha|la|tanta|cuanta)\s+espera|how\s+long\s+is\s+the\s+wait|the\s+wait\b|ahi\s+voy\s+a\s+la\s+ventanilla)\b/i

const MULTILINGUAL_HOLD_REQUEST_NFC_RE =
  /(?:잠시만요?|잠깐만요?|기다려\s*주세요|等一下|稍等(?:一下)?|ちょっと待って(?:ください)?|待ってください|لحظة(?:\s+من\s+فضلك)?|انتظر\s+قليلا|подождите(?:\s+секунду)?|секунду|एक\s+मिनट|रुकिए|սպասեք)/iu

const MULTILINGUAL_CONCRETE_ORDER_NFC_RE =
  /(?:타코|부리또|브리또|퀘사디아|물리타|오르차타|タコス?|ブリトー|ケサディーヤ|塔可|玉米饼|卷饼|布里托|تاكو|بوريتو|тако|буррито|кесадиль|ताको|टाको|बुरिटो|տակո|բուրիտո)/iu

const CONCRETE_ORDER_OR_CLOSING_IN_HOLD_RE =
  /\b(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|plates?|combos?|flan(?:es)?|cheesecakes?|postres?|desserts?|charolas?|platters?|trays?|desayunos?|breakfasts?|huevos?|eggs?|asada|pastor|adobada|pollo|chicken|steak|beef|pork|cabeza|lengua|buche|chorizo|carnitas|milanesa|cuban[oa]s?|vegetarian[oa]s?|veggie|arroz|rice|frijol(?:es)?|beans?|chips|guacamole|queso|cheese|ceboll(?:a|ita)s?|horchatas?|jamaicas?|tamarindos?|pinas?|limonadas?|lemonades?|champurrados?|cafes?|coffees?|cocas?|cokes?|sprites?|fantas?|sodas?|refrescos?|aguas?|waters?|bebidas?|drinks?|regular|super|supreme|mediana|mediano|grande|medium|large|galon|gallon|es\s+todo|ya\s+es\s+todo|nada\s+mas|that\s*s\s+(?:all|it)|thats\s+(?:all|it)|nothing\s+else|all\s+set|cambiar|cambia|cambialo|quitar|quita|cancela(?:r)?|cancel|cuanto\s+(?:cuesta|es|son|sale|salen|vale)|how\s+much|precio|subtotal|total|ebt|calfresh|doordash|uber|grubhub)\b/i

/**
 * Retorna `true` cuando el cliente pide tiempo para pensar o que no lo apresuren
 * (`"Ahi voy, espérame, estoy pensando"`, `"Hold on, let me think"`, `"잠시만요"`, `"等一下"`, `"Attendez un instant"`, `"Espera um pouco"`),
 * siempre que en esa misma frase NO venga ya un pedido concreto (ej. `"espera, mejor dame un flan"` -> `false`).
 */
export function detectKoreCustomerHoldRequest(
  rawText: string,
  activeThirdLangCode?: KoreThirdLanguageCode | null
): boolean {
  const raw = String(rawText ?? '').trim()
  if (!raw || isNonLatinNoiseTranscript(raw, activeThirdLangCode)) return false
  const nfc = raw.normalize('NFC')
  if (MULTILINGUAL_CONCRETE_ORDER_NFC_RE.test(nfc)) return false

  const norm = stripDiacriticsLower(normalizeKoreCustomerSpeech(raw, { mode: 'drive_thru' }))
    .replace(/['’`]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!norm) return false
  if (NOMINAL_WAIT_OR_PULLING_FORWARD_RE.test(norm)) return false
  if (CONCRETE_ORDER_OR_CLOSING_IN_HOLD_RE.test(norm)) return false
  if (MULTILINGUAL_HOLD_REQUEST_NFC_RE.test(nfc)) return true
  return CUSTOMER_HOLD_REQUEST_RE.test(norm)
}

const CUSTOMER_RESUME_FROM_HOLD_INTENT_RE =
  /\b(?:ya\s+estoy\s+list[oa]|estoy\s+list[oa]|ya\s+list[oa]|list[oa]s?|ready|i\s*m\s+ready|i\s+am\s+ready|i\s*m\s+back|i\s+am\s+back|adelante|go\s+ahead|una\s+pregunta|ahora\s+si|ya\s+se|ya\s+decidi|quiero|quisiera|querria|dame|deme|me\s+(?:das?|da|pones?|pone|traes?|regalas?)|ponme|pongame|ponle|agregame|agrega|i\s+want|i\s*d\s+like|i\s+would\s+like|i\s*ll\s+(?:take|have|get)|let\s+me\s+(?:get|have)|can\s+i\s+(?:get|have)|give\s+me|que\s+mas\s+(?:tienes?|tienen|hay|me\s+ofreces?)|que\s+(?:me\s+recomiendas?|venden|tienen|hay)|what\s+do\s+you\s+(?:recommend|have|sell)|cual\s+es|cuanto\s+(?:es|cuesta|son|sale)|how\s+much|that\s*s\s+it|thats\s+it|nothing\s+else|all\s+set|oye|oiga|senorita|disculp[ae]|hola|hello|hi|excuse\s+me|eres\s+voz)\b/i

const IN_CAR_PERSONAL_NON_RESUME_RE =
  /^\s*(?:(?:pasame|saca|dame|pass\s+me|grab|get\s+me)\s+(?:mi|la|el|my|the)\s+(?:cartera|wallet|tarjeta|bolsa|llaves|keys|celular|phone)|gracias\s+(?:mi\s+amor|amor|mij[oa]|gord[oa]|bebe|baby|babe|honey))\s*$/i

const DIRECT_TO_KORE_ORDER_OR_QUESTION_VETO_RE =
  /\b(?:me\s+(?:das?|da|puede\s+dar|puedes\s+dar|regalas?|regala|haces?|hace|pones?|pone|cambia(?:s|me)?|quita(?:s|me)?)|dame|deme|ponme|pongame|agregame|agregueme|cambiame|cambialo|quitale|(?<!\bno\s+se\s+que\s+)quiero|quisiera|querria|voy\s+a\s+(?:querer|llevar|pedir|ordenar|hacer)|vamos\s+a\s+(?:querer|llevar|pedir|ordenar)|puedo\s+(?:tener|ordenar|agarrar|pedir)|es\s+todo|ya\s+es\s+todo|sera\s+todo|seria\s+todo|nada\s+mas|solamente|cuanto\s+(?:cuesta|es|vale|son)|a\s+como\s+(?:estan|esta)|que\s+(?:lleva|trae|tiene|tienen|tienes|hay|venden|manejan|preparan|ofrecen|recomiendas?)|(?<!\baqui\s+)tienen\s+|tienes\s+|venden\s+|manejan\s+|preparan\s+|no\s+tiene\b|me\s+escuchas|me\s+oyes|disculpe|(?<!\ba\s+la\s+)senorita|cancel(?:a|ar|ame|eme|en|e)?\b|pickup|picking\s+up|doordash|uber\s*eats|grubhub|online\s+order|placed\s+an\s+(?:online\s+)?order|can\s+(?:i|we|he|she)\s+(?:get|have|order|do)|let\s+me\s+(?:get|have|try|order\s+my\s+food)|give\s+me|(?<!\bwhat\s+)i\s+want|i\s*d\s+like|i\s+would\s+like|i\s*ll\s+(?:take|have|do)|we\s+(?:want|ll\s+take)|how\s+much|what\s+comes|do\s+you\s+(?:have|sell)|do\s+you\s+guys\s+have|can\s+you\s+(?:hear\s+me|repeat|put|add|give)|that\s*s\s+(?:all|it)|thats\s+(?:all|it)|that\s*ll\s+do|repeat\s+(?:my|the)\s+order|yes\s+(?:he|she)\s+wants)\b/i

const IN_CAR_COMPANION_CONSULTATION_ES_RE =
  /\b(?:tu\s+que\s+(?:quieres|vas\s+a\s+(?:querer|pedir))|que\s+quieres\s+(?:tu|amor|mi\s+amor|mij[oa]|gord[oa]|comer|tomar|pedir)|(?:mi\s+amor|amor|mij[oa]|gord[oa]|bebe|baby|oye|habla)\s+que\s+(?:quieres|vas\s+a\s+(?:querer|pedir)|se\s+te\s+antoja)|y\s+tu\s+que\s+(?:quieres|vas\s+a\s+(?:querer|pedir))|que\s+(?:vas|van)\s+a\s+(?:querer|pedir)|que\s+se\s+te\s+antoja|tu\s+quieres\s+(?:un[oa]s?|algo|tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|horchata|jamaica|agua|soda|bebida|tomar|comer)|quieres\s+(?:algo(?:\s+de\s+(?:tomar|comer))?|un[oa]s?\s+(?:tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|horchatas?|jamaicas?|aguas?|sodas?|bebidas?|champurrados?)|(?:horchata|jamaica|agua|soda|tacos?|burritos?))|quieres\s+(?:un[oa]s?|algo)\s+(?:mi\s+amor|amor|mija|mijo|gordo|gorda|bebe|baby|tu)|cuantos?\s+(?:tacos?|burritos?|mulitas?|sopes?|tortas?|quesadillas?)?\s*quieres|dime\s+(?:cual\s+(?:es\s+el\s+que\s+)?|que\s+)quieres|cual\s+(?:es\s+el\s+)?que\s+quieres|de\s+que\s+(?:carne\s+|sabor\s+)?(?:lo|la|los|las)\s+quieres|de\s+que\s+carne\s+quieres|como\s+(?:lo|la|los|las)\s+quieres|(?:lo|la|los|las)\s+quieres\s+(?:regular|super|con\s+todo|sin\s+nada|de\s+maiz|de\s+harina)|para\s+ti\s+que|(?<!\bigualmente\s+)y\s+para\s+ti(?!\s+tambien)|(?<!\b(?:es|lo|dice|dijo)\s+)que\s+(?:quiere|va\s+a\s+querer)\s+(?:el\s+nino|la\s+nina|mi\s+(?:hijo|hija|espos[oa]|mama|papa)|el\s+bebe|tu\s+(?:papa|mama|hermano|hermana)|este|esta)|(?<!\b(?:es|lo|dice|dijo)\s+)que\s+quieren\s+(?:los\s+ninos|ustedes|comer|tomar|pedir)|no\s+sabe\s+que\s+quiere|no\s+saben\s+que\s+quieren|dile\s+(?:a\s+la\s+senorita\s+)?que\s+quieres|preguntale\s+(?:que\s+quiere|si\s+quiere)|deja(?:me)?\s+(?:preguntarle|(?:le\s+)?pregunto)|a\s+ver\s+que\s+quiere|mami\s+(?:son\s+(?:\w+\s+)?)?(?:sopito|sope|torta|burrito|quesadilla|tacos?)|(?:sope|tacos?|burrito|quesadilla|torta)\s+de\s+que\b(?!\s+(?:tienes?|tienen|hay|venden|manejan|preparan|hacen|ofrecen|es|son)\b))\b|^\s*(?:que\s+quieres|y\s+tu(?:\s+que)?|y\s+ustedes(?:\s+que)?)\s*$/i

const IN_CAR_COMPANION_CONSULTATION_EN_RE =
  /\b(?:what\s+do\s+you\s+(?:want|wanna)(?!\s+me\s+to\s+(?:tell|say))(?:\s+(?:me\s+to\s+get|to\s+(?:eat|drink|get|have)|eat|drink|get|have))?|what\s+do\s+(?:y\s*all|you\s+guys|they|the\s+kids)\s+want|what\s+(?:does|did)\s+(?:he|she|they|you)\s+want|does\s+(?:he|she)\s+want\s+(?:anything|something|a\s+|an\s+|tacos?|burritos?)|did\s+you\s+want\s+(?:something|anything|a\s+|an\s+|tacos?|burritos?|quesadillas?|to\s+(?:drink|eat))|do\s+you\s+want\s+(?:something|anything|a\s+|an\s+|some\s+|tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|horchata|jamaica|champurrado|drinks?|water|soda|to\s+drink|to\s+eat|regular|super|cheese|onions?|salsa)|you\s+want\s+(?:something|anything|a\s+|an\s+|tacos?|burritos?|quesadillas?|to\s+drink|to\s+eat)|what\s+(?:kind|meat|size)\s+do\s+you\s+want|what\s+are\s+you\s+(?:getting|gonna\s+get|going\s+to\s+get)|what\s+would\s+you\s+like\s+(?:babe|baby|honey|sweetie|love)|ask\s+(?:him|her|them)\s+(?:what\s+(?:he|she|they)\s+wants?|if\s+(?:he|she|they)\s+wants?)|let\s+me\s+(?:find\s+out\s+what|ask\s+(?:them|him|her|my\s+(?:wife|husband|mom|dad|son|daughter|kids?)))|tell\s+(?:me|them|her|him)\s+what\s+you\s+want|are\s+you\s+sure\s+you\s+don\s*t\s+want)\b|^\s*what\s+about\s+you\s*$/i

const IN_CAR_PHONE_CALL_IN_DT_RE = /\bi\s*m\s+in\s+the\s+drive[\s-]+thru\b/i
const IN_CAR_PHONE_CALL_SUPPORT_RE = /\b(?:want|call|calling|partner|wife|husband|mom|dad|babe|baby|hold|second|wait|ask|getting|tell|not\s+done)\b/i

const IN_CAR_SHORT_CHOICE_QUESTION_RE =
  /^\s*(?:un[oa]s?\s+)?(?:tacos?|burritos?|sopes?|tortas?|quesadillas?|mulitas?|nachos?)\s+o\s+(?:un[oa]s?\s+)?(?:tacos?|burritos?|sopes?|tortas?|quesadillas?|mulitas?|nachos?)\s*$/i

/**
 * Detecta cuando el hablante principal está consultando a un acompañante dentro del carro
 * (hombre, mujer o niño) o hablando por teléfono para preguntar qué desean pedir
 * (ej. `"¿Tú quieres unos taquitos, mi amor?"`, `"Dime, ¿cuál es el que quieres?"`,
 * `"¿Sope de qué, cabeza?"`, `"What do you want? Do you want a quesadilla al pastor?"`,
 * `"Do you want something? I'm in the drive-thru."`, `"Let me find out what the second one's going to be"`).
 *
 * Calibrado directamente sobre 1,314 sesiones reales de Drive-Thru de #6 LA Central con candado estricto
 * anti-falsos positivos: jamás clasifica como consulta interna un pedido o pregunta dirigido a Kore
 * (`"Mija, ¿me das una torta de asada?"`, `"And can he have a Super Burrito?"`, `"Okay, el sope con todo dice."`,
 * `"Para niño no tiene, disculpe, ¿algo que lleve papas?"`).
 */
export function detectKoreInCarCompanionConsultation(
  rawText: string,
  activeThirdLangCode?: KoreThirdLanguageCode | null
): boolean {
  const raw = String(rawText ?? '').trim()
  if (!raw || isNonLatinNoiseTranscript(raw, activeThirdLangCode)) return false
  if (hasDirectCustomerAudioCheck(raw)) return false

  const norm = stripDiacriticsLower(normalizeKoreCustomerSpeech(raw, { mode: 'drive_thru' }))
    .replace(/['’`]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!norm) return false
  // Candado estricto: si la frase ya incluye un verbo de pedido/pregunta/cierre dirigido a Kore, NO suprimir
  if (DIRECT_TO_KORE_ORDER_OR_QUESTION_VETO_RE.test(norm)) return false

  if (IN_CAR_COMPANION_CONSULTATION_ES_RE.test(norm)) return true
  if (IN_CAR_COMPANION_CONSULTATION_EN_RE.test(norm)) return true
  if (IN_CAR_PHONE_CALL_IN_DT_RE.test(norm) && IN_CAR_PHONE_CALL_SUPPORT_RE.test(norm)) return true
  if (IN_CAR_SHORT_CHOICE_QUESTION_RE.test(norm)) return true

  return false
}

/**
 * Mientras `holdActive` está vigente (tras `"espérame, estoy pensando"` / `"잠시만요"` / `"等一下"` o consulta con acompañante),
 * retorna `true` ÚNICAMENTE cuando el nuevo turno contiene intención real del cliente dirigida a Kore (platillo/bebida/menú,
 * cierre `"es todo"`, pedido en cualquier idioma válido, `"¿me escuchas?"`, `"sí"/"no"` o nueva petición de espera),
 * y retorna `false` ante ruido/video del carro (`"de repente me di"`, `"es esta cámara"`, `"जी के"`, `"だいたい"`)
 * o ante consultas que siguen dirigidas a un acompañante en cabina (`"¿Unos tacos o burrito?"`, `"Do you want a quesadilla al pastor?"`).
 */
export function isCustomerResumingFromHold(
  rawText: string,
  activeThirdLangCode?: KoreThirdLanguageCode | null
): boolean {
  const raw = String(rawText ?? '').trim()
  if (!raw) return false
  if (isNonLatinNoiseTranscript(raw, activeThirdLangCode)) return false
  // Si el conductor sigue consultando al acompañante dentro del carro, mantener la paciencia silenciosa
  if (detectKoreInCarCompanionConsultation(raw, activeThirdLangCode)) return false

  const norm = stripDiacriticsLower(normalizeKoreCustomerSpeech(raw, { mode: 'drive_thru' }))
    .replace(/['’`]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!norm) return false
  if (IN_CAR_PERSONAL_NON_RESUME_RE.test(norm)) return false
  if (detectKoreCustomerHoldRequest(raw, activeThirdLangCode)) return false
  if (hasDirectCustomerAudioCheck(raw)) return true
  if (detectKoreThirdLanguage(raw) !== null) return true
  if (activeThirdLangCode && matchesThirdLanguageScript(raw, activeThirdLangCode)) return true

  if (
    CONCRETE_ORDER_OR_CLOSING_IN_HOLD_RE.test(norm) ||
    DIRECT_ORDER_PROGRESSION_RE.test(norm) ||
    CUSTOMER_RESUME_FROM_HOLD_INTENT_RE.test(norm) ||
    (RESTAURANT_OR_CALL_DOMAIN_RE.test(norm) && !/\b(?:cartera|wallet|llaves|keys|celular|bolsa)\b/.test(norm)) ||
    /^(?:si|yes|yep|yeah|no|nope|ok|okay|asi|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d+)$/i.test(norm)
  ) {
    return true
  }

  return false
}


const DANGLING_CLAUSE_CONNECTOR_TAIL_RE =
  /(?:^|\s)(?:y|e|o|u|pero|aunque|porque|que|de|del|con|sin|para|por|en|a|al|el|la|los|las|un|una|unos|unas|es|son|sea|(?:es\s+)?(?:la|el|los|las)\s+mas|cual\s+es\s+(?:la|el)|estoy|estas|voy\s+a|quiero|quisiera|dame|deme|me\s+das?|ponme|and|or|but|because|with|without|for|to|of|in|the|a|an|(?:is\s+)?the\s+most|i\s+want|can\s+i(?:\s+get)?|give\s+me)$/i

/**
 * Retorna `true` para frases de cualquier longitud (incluso si contienen términos de comida) que terminaron
 * claramente cortadas a mitad de idea en un conector, preposición, artículo, verbo copulativo o comparativo colgante
 * (ej. `"carne es la más"`, `"híbrida y el Super Burrito no crema es"`, `"No. Me refería a hablar con el"`),
 * permitiendo activar la ventana de continuación suave sin bloquear frases completas (`"Sí, gracias"`, `"Así es"`).
 */
export function endsWithDanglingClauseConnector(rawText: string): boolean {
  const raw = String(rawText ?? '').trim()
  if (!raw || isNonLatinNoiseTranscript(raw)) return false

  const norm = stripDiacriticsLower(raw)
    .replace(/['’`]+/g, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!norm) return false
  if (/^(?:si|yes|no|ok|okay|asi|gracias|thanks|hola|hello|bueno|es\s+todo|nada\s+mas|ya\s+es\s+todo)$/i.test(norm)) {
    return false
  }
  if (/(?:^|\s)(?:asi\s+es|eso\s+es|ya\s+estuvo)$/i.test(norm)) {
    return false
  }
  return DANGLING_CLAUSE_CONNECTOR_TAIL_RE.test(norm)
}

const KORE_EBT_CANCEL_REASON_RE =
  /\b(?:ebt|calfresh|cal\s*fresh|food\s*stamps?|estampillas?(?:\s+de\s+comida)?|cupones?\s+de\s+comida|snap\s+(?:card|ebt|benefits?|tarjeta))\b/i

const KORE_EBT_GOING_INSIDE_OR_CANCEL_RE =
  /\b(?:me\s+meto|paso\s+adentro|voy\s+(?:para\s+)?adentro|al\s+comedor|en\s+el\s+comedor|mejor\s+adentro|go\s+inside|come\s+inside|walk\s+inside|cancela(?:r)?|cancel|mejor\s+no\s+llevo)\b/i

const KORE_KEEP_ORDER_VETO_RE =
  /\b(?:(?:la|mi)\s+orden\s+si\s+la\s+quiero|si\s+quiero\s+(?:la|mi)\s+orden|no\s+cancel(?:es|e|a)\s+(?:toda\s+|todo\s+)?(?:la\s+|mi\s+)?(?:orden|pedido|todo)|sin\s+cancelar\s+(?:la|mi)\s+orden|(?:don\s*t|do\s+not|didn\s*t\s+say)\s+cancel\s+(?:my\s+|the\s+)?(?:whole\s+|entire\s+)?(?:order|everything)|keep\s+(?:my|the)\s+order|i\s+still\s+want\s+(?:my|the)\s+order)\b/i

const KORE_SUBTOPIC_CANCEL_VETO_RE =
  /\bcancel(?:a|ar|e|en|ing|ed)?\s+(?:lo\s+(?:de|del)\s+)?(?:hablar|platicar|el\s+manager|al\s+manager|el\s+gerente|al\s+gerente|el\s+encargado|al\s+encargado|la\s+pregunta|eso\s+del\s+manager|speaking|talking|asking|the\s+manager|the\s+question)\b/i

const KORE_IN_CAR_NON_CANCEL_VETO_RE =
  /\b(?:no\s+quiero\s+nada\s+(?:mas|extra|adicional|adentro|aparte|de\s+(?:cebolla|cilantro|salsa|chile|frijol|frijoles|arroz|crema|queso|guacamole|lechuga|tomate|mayo|mayonesa|verdura|hielo|picante|tomar|beber|bebida|postre)|para\s+(?:tomar|beber|comer))|(?:el|ella|tu|mi\s+hijo|mi\s+hija|el\s+nino|la\s+nina|dice\s+que)\s+no\s+quiere\s+nada|(?:he|she)\s+(?:doesn\s*t|does\s+not)\s+want\s+anything|miento\s+miento|me\s+equivoque)\b/i

// NOTA FORENSE (a64ae7b0): JAMÁS incluir "quita todo" / "quítame todo" / "quita eso" / "borra eso" / "borra todo"
// como cancelación total en 1 paso (colisión acústica real con "la cajita esa que viene" o exclusión de condimentos).
const KORE_EXPLICIT_WHOLE_ORDER_CANCEL_ES_RE =
  /\b(?:cancel(?:a|ar|ame|eme|en|e|alo|ala)\s+(?:por\s+favor\s+)?(?:toda\s+|todo\s+)?(?:mi\s+|la\s+|el\s+|nuestra\s+|nuestro\s+)?(?:(?:orden|pedido)(?!\s+de\s+(?:tacos?|burritos?|arroz|frijol(?:es)?|flan|chips|guacamole|ceboll|salsa|quesadillas?|mulitas?|tortas?|sopes?|nachos?|carne|tortillas?)\b)|compra|cuenta|ticket|todo)|borra(?:me)?\s+(?:por\s+favor\s+)?toda\s+(?:mi\s+|la\s+|nuestra\s+)?(?:orden|compra|cuenta)\b|(?:toda\s+|mi\s+|la\s+)(?:orden|compra|cuenta)\s+cancelad[oa]|(?:^|(?:si|mejor)\s+)cancelal[ao]\b(?!\s+(?:la|el|los|las|un|una|esa|ese)\s+(?:soda|coca|horchata|jamaica|taco|burrito|torta|sope|quesadilla|mulita))|ya\s+no\s+(?:quiero|voy\s+a\s+(?:querer|llevar|pedir|ordenar)|llevo)\s+(?:nada(?!\s+(?:mas|extra|adicional|adentro|aparte|de\s+\w+|para\s+\w+)\b)|la\s+orden|mi\s+orden|el\s+pedido|todo)|ya\s+no\s+voy\s+a\s+ordenar\b|no\s+voy\s+a\s+(?:llevar|querer|pedir|ordenar)\s+(?:nada(?!\s+(?:mas|extra|adicional|de\s+\w+|para\s+\w+)\b)|la\s+orden|mi\s+orden|el\s+pedido)|no\s+quiero\s+(?:la\s+orden|mi\s+orden|el\s+pedido|nada(?:\s+de\s+nada)?(?!\s+(?:mas|extra|adicional|adentro|aparte|de\s+(?!nada\b)\w+|para\s+\w+)\b))|me\s+voy\s+sin\s+nada)\b/i

const KORE_EXPLICIT_WHOLE_ORDER_CANCEL_EN_RE =
  /\b(?:cancel\s+(?:please\s+)?(?:my\s+|the\s+|our\s+)?(?:whole\s+|entire\s+|full\s+)?(?:order(?!\s+of\s+(?:tacos?|burritos?|rice|beans?|flan|chips|guacamole|onions?|salsa|meat|tortillas?)\b)|everything|it\s+all|the\s+whole\s+thing|all\s+of\s+it)|(?:delete|scratch)\s+(?:please\s+)?(?:my\s+|the\s+|our\s+)?(?:whole\s+|entire\s+|full\s+)order\b|(?:yes|yeah|yep)\s+cancel\s+it\b|(?:i|we)\s+(?:don\s*t|do\s+not)\s+want\s+(?:anything(?:\s+at\s+all|\s+anymore)?(?!\s+(?:else|more|extra|spicy|to\s+(?:drink|eat)|on\s+(?:it|top|the\s+side)|for\s+(?:drink|dessert))\b)|(?:my|the|our)\s+(?:whole\s+|entire\s+)?order(?:\s+anymore)?)|(?:i|we)\s+(?:won\s*t|will\s+not|am\s+not\s+going\s+to|are\s+not\s+going\s+to)\s+(?:take|get|order)\s+anything(?!\s+(?:else|more|to\s+(?:drink|eat))\b))\b/i

const KORE_EXPLICIT_WHOLE_ORDER_CANCEL_LATIN_MULTI_RE =
  /\b(?:cancela(?:r)?\s+(?:o\s+)?meu\s+pedido|cancela(?:r)?\s+o\s+pedido\s+todo|nao\s+quero\s+mais\s+nada|annule(?:r|z)?\s+(?:ma|la|toute\s+la|notre)\s+commande|je\s+ne\s+veux\s+plus\s+rien|ikansela\s+ang\s+(?:buong\s+)?order|kanselahin\s+ang\s+order|huy\s+(?:toan\s+bo\s+)?don\s+hang|(?:meine\s+)?bestellung\s+(?:stornieren|abbrechen)|annulla(?:re)?\s+(?:il\s+mio\s+|tutto\s+l\s*|l\s*)ordine)\b/i

const KORE_EXPLICIT_WHOLE_ORDER_CANCEL_NFC_RE =
  /(?:주문을?\s*취소|전체\s*취소|取消(?:我的|全部|整个)?订单|订单取消|全部取消|不要了全部|注文を?キャンセル|全部キャンセル|ألغ\s+طلبي|الغ\s+طلبي|إلغاء\s+الطلب|الغاء\s+الطلب|отмени(?:те)?\s+(?:мой\s+|весь\s+)?заказ|कैंसिल\s+कर|ऑर्डर\s+कैंसिल|չեղարկ(?:ել|եք)\s+պատվեր)/iu

/**
 * Retorna `true` ÚNICAMENTE cuando el cliente pide explícitamente cancelar **toda la orden / el pedido / la compra**
 * o irse sin llevar nada, o menciona EBT/CalFresh/Food Stamps.
 * Retorna `false` ante descartes ambiguos de subtema (`"Olvídalo entonces."`, `"Mejor no"`, `"Never mind"`, `"算了"`, `"됐어요"`, `"Deixa pra lá"`, `"Laisse tomber"`)
 * y cuando `"cancelar"` aplica a otro subtema (`"Entiende, me refería a cancelar hablar con el manager la orden si la quiero"`).
 */
export function isExplicitWholeOrderCancelIntent(rawText: string): boolean {
  const raw = String(rawText ?? '').trim()
  if (!raw || isNonLatinNoiseTranscript(raw)) return false
  const nfc = raw.normalize('NFC')

  const norm = stripDiacriticsLower(raw)
    .replace(/['’`]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!norm) return false
  if (KORE_KEEP_ORDER_VETO_RE.test(norm)) return false
  if (KORE_SUBTOPIC_CANCEL_VETO_RE.test(norm)) return false
  if (KORE_IN_CAR_NON_CANCEL_VETO_RE.test(norm)) return false
  if (detectKoreInCarCompanionConsultation(raw)) return false
  // Una pregunta pura ("¿Aceptan EBT?", "You take food stamps right here?") NO cancela la orden;
  // solo autorizar cancelación por EBT si el cliente indica ir adentro / cancelar (o en cancelReason de shouldBlockUnconfirmedCancelOrder).
  if (KORE_EBT_CANCEL_REASON_RE.test(norm) && KORE_EBT_GOING_INSIDE_OR_CANCEL_RE.test(norm)) return true
  if (KORE_EXPLICIT_WHOLE_ORDER_CANCEL_NFC_RE.test(nfc)) return true

  return (
    KORE_EXPLICIT_WHOLE_ORDER_CANCEL_ES_RE.test(norm) ||
    KORE_EXPLICIT_WHOLE_ORDER_CANCEL_EN_RE.test(norm) ||
    KORE_EXPLICIT_WHOLE_ORDER_CANCEL_LATIN_MULTI_RE.test(norm)
  )
}

const KORE_ASKED_WHOLE_ORDER_CANCEL_CONFIRM_RE =
  /\b(?:cancelar\s+(?:toda\s+|todo\s+)?(?:la|su|tu|el)\s+(?:orden|pedido)|desea\s+cancelar|quiere\s+cancelar|segur[oa]\s+(?:de\s+|que\s+(?:desea|quiere)\s+)?cancelar|(?:want|like)\s+(?:me\s+)?to\s+cancel\s+(?:your|the)\s+(?:whole\s+|entire\s+)?order|sure\s+you\s+want\s+to\s+cancel)\b/i

const KORE_AFFIRMATIVE_WHOLE_CANCEL_REPLY_RE =
  /^(?:s[ií]|si|yes|yeah|yep|yup|claro|aja|aj[aá]|simon|sim[oó]n|por\s+favor|please|correcto|exacto|asi\s+es|as[ií]\s+es|quita\s+todo|quitame\s+todo|borra\s+todo|cancelal[ao]|canc[eé]lal[ao]|cancel\s+it)(?:[\s,]+(?:por\s+favor|please|quita\s+todo|borra\s+todo|cancelal[ao]|canc[eé]lal[ao]|cancel\s+it|gracias|thanks))*[\s.,!?]*$/i

const KORE_PURE_EBT_QUESTION_ONLY_RE =
  /\b(?:aceptan|agarran|toman|reciben|manejan|puedo\s+pagar\s+con|se\s+puede\s+pagar\s+con|do\s+you\s+(?:guys\s+)?(?:take|accept)|can\s+i\s+(?:pay\s+with|use))\s+(?:la\s+)?(?:tarjeta\s+(?:de\s+)?)?(?:ebt|calfresh|cal\s*fresh|food\s*stamps?|estampillas?(?:\s+de\s+comida)?)\b/i

/**
 * Determina si una invocación de `cancel_order` sobre una orden activa debe bloquearse por falta de confirmación
 * explícita del cliente:
 * - Bloquea colisiones acústicas como `"quita todo"` / `"quita eso"` en 1 paso (salvo que `lastKoreText` ya haya preguntado
 *   si desea cancelar toda la orden y el cliente confirme afirmativamente).
 * - Bloquea preguntas puras `"¿Aceptan EBT?"` antes de que el cliente decida pasar al comedor o cancelar.
 * - Permite retiro explícito por EBT al comedor o intención inequívoca de cancelación total.
 */
export function shouldBlockUnconfirmedCancelOrder(
  customerTurnText: string,
  cancelReason?: string | null,
  lastKoreText?: string | null
): boolean {
  const rawTurn = String(customerTurnText ?? '').trim()
  const turnNorm = stripDiacriticsLower(rawTurn)
    .replace(/['’`]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (turnNorm && KORE_KEEP_ORDER_VETO_RE.test(turnNorm)) {
    return true
  }

  const reasonNorm = stripDiacriticsLower(String(cancelReason ?? ''))
    .replace(/['’`]+/g, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (reasonNorm && KORE_EBT_CANCEL_REASON_RE.test(reasonNorm)) {
    const isPureEbtQuestion =
      Boolean(turnNorm) &&
      KORE_PURE_EBT_QUESTION_ONLY_RE.test(turnNorm) &&
      !KORE_EBT_GOING_INSIDE_OR_CANCEL_RE.test(turnNorm) &&
      !/\b(?:solo\s+(?:traigo|tengo)|nomas\s+(?:traigo|tengo)|no\s+(?:traigo|tengo)\s+(?:efectivo|cash|otra|tarjeta)|only\s+have\s+ebt)\b/i.test(
        turnNorm
      )
    if (!isPureEbtQuestion) {
      return false
    }
    return true
  }

  const korePrev = stripDiacriticsLower(String(lastKoreText ?? ''))
    .replace(/['’`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (
    korePrev &&
    KORE_ASKED_WHOLE_ORDER_CANCEL_CONFIRM_RE.test(korePrev) &&
    rawTurn &&
    KORE_AFFIRMATIVE_WHOLE_CANCEL_REPLY_RE.test(turnNorm)
  ) {
    return false
  }

  return !isExplicitWholeOrderCancelIntent(rawTurn)
}

const KORE_SELF_ECHO_SIGNATURE_RE =
  /\b(?:bienvenid[oa]s?\s+a\s+tacos|tacos\s+gavilan|como\s+le\s+podemos\s+ayudar|que\s+se\s+le\s+antoja|que\s+le\s+gustaria\s+ordenar|me\s+podrias?(?:\s+repetir)?|repetir\s+su\s+orden|no\s+le\s+escuche|adelante\s+le\s+escucho|esta\s+correcta\s+su\s+orden|pas[ea]\s+a\s+la\s+(?:(?:segunda|primera|siguiente)\s+)?ventan(?:illa|a)(?:\s*(?:2|dos|1|uno))?|welcome\s+to\s+tacos|how\s+can\s+we\s+help\s+you|what\s+are\s+you\s+craving|does\s+everything\s+look\s+right|pull\s+forward\s+to\s+(?:(?:the\s+)?(?:second\s+|next\s+|first\s+)?window(?:\s*(?:2|two|1|one))?|window\s*(?:2|two|1|one)))\b/i

const KORE_CUSTOMER_OWN_INTENT_VETO_RE =
  /\b(?:yo|quiero|quisiera|querria|prefiero|dame|deme|me\s+(?:das?|da|pones?|agregas?|cambias?|cobras?|escuchas?|oyes?)|ponme|ponle|agregame|cambialo|cambiame|quitale|cancela|olvidalo|espera(?:me)?|estoy\s+pensando|si|yes|yep|yeah|nope|ok|okay|gracias|thanks|thank\s+you|correcto|exacto|esta\s+bien|todo\s+bien|es\s+todo|ya\s+es\s+todo|nada\s+mas|i\s+(?:want|prefer|would\s+like|need)|i\s*d\s+like|i\s*ll\s+(?:take|have)|can\s+i\s+(?:get|have)|give\s+me|that\s*s\s+all|thats\s+all|hold\s+on|let\s+me\s+think|gostaria|eu\s+quero|je\s+voudrais|vorrei|ich\s+mochte|gusto\s+ko|cho\s+toi)\b/i

const KORE_CUSTOMER_NON_LATIN_INTENT_VETO_RE =
  /(?:주세요|할게요|로\s*할게|ください|お願いします|にします|にして|はい|いいえ|我要|我想|给我|好的|谢谢|أريد|اريد|من\s+فضلك|можно|хочу|пожалуйста|मुझे|चाहिए)/u

const KORE_PURE_MENU_CHOICE_TOKENS = new Set([
  'un', 'una', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'once', 'doce',
  'el', 'la', 'los', 'las', 'de', 'del', 'con', 'sin', 'y', 'o', 'a', 'an', 'the', 'one', 'two', 'three', 'four',
  'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'all', 'of', 'with', 'without', 'no', 'and',
  'or', 'ambos', 'ambas', 'todos', 'todas', 'otro', 'otra', 'mas', 'more', 'extra',
  'taco', 'tacos', 'burrito', 'burritos', 'quesadilla', 'quesadillas', 'mulita', 'mulitas', 'torta', 'tortas',
  'sope', 'sopes', 'nacho', 'nachos', 'plato', 'platos', 'plate', 'plates', 'combo', 'combos', 'tray', 'platter',
  'desayuno', 'desayunos', 'breakfast', 'huevo', 'huevos', 'egg', 'eggs', 'rancheros', 'flan', 'flanes',
  'cheesecake', 'cheesecakes', 'postre', 'postres', 'dessert', 'horchata', 'horchatas', 'jamaica', 'jamaicas',
  'pina', 'pinas', 'tamarindo', 'tamarindos', 'limonada', 'limonadas', 'lemonade', 'champurrado', 'champurrados',
  'cafe', 'cafes', 'coffee', 'coca', 'cocas', 'coke', 'sprite', 'fanta', 'soda', 'sodas', 'refresco', 'refrescos',
  'agua', 'aguas', 'water', 'bebida', 'bebidas', 'drink', 'drinks', 'asada', 'pastor', 'adobada', 'pollo',
  'chicken', 'steak', 'beef', 'carnitas', 'chorizo', 'cabeza', 'lengua', 'buche', 'milanesa', 'cubana', 'cubano',
  'vegetariano', 'vegetariana', 'veggie', 'jamon', 'salchicha', 'regular', 'regulares', 'super', 'supreme',
  'supremo', 'suprema', 'mediana', 'mediano', 'medianas', 'medianos', 'grande', 'grandes', 'medium', 'large',
  'galon', 'gallon', 'caja', 'box', 'maiz', 'corn', 'harina', 'flour', 'arroz', 'rice', 'frijol', 'frijoles',
  'beans', 'olla', 'queso', 'cheese', 'jack', 'crema', 'sour', 'cream', 'guacamole', 'cebolla', 'cebollas',
  'cebollita', 'cebollitas', 'onion', 'onions', 'cilantro', 'salsa', 'salsas', 'roja', 'verde', 'limon',
  'limones', 'lime', 'limes', 'jalapeno', 'jalapenos', 'todo'
])

function echoTokensMatch(custTok: string, koreTok: string): boolean {
  if (custTok === koreTok) return true
  if (custTok.length >= 4 && koreTok.length >= 4) {
    if (custTok === `${koreTok}s` || koreTok === `${custTok}s`) return true
  }
  return false
}


/**
 * Detecta cuando `customerText` es en realidad el auto-eco acústico de la bocina reproduciendo `recentKoreText`
 * (ej. `"¿Me podrías"` frente a `"¿Me podría repetir su orden? Disculpe, no le escuché bien."`, o
 * `"Bienvenido a Tacos Gavilan"` / `"cómo le podemos ayudar"` / `"está correcta su orden"`),
 * garantizando CERO falsos positivos en respuestas reales del cliente (`"Un flan"`, `"Super"`, `"Lo prefiero Super"`,
 * `"Quiero dos tacos de asada"`, `"Sí, está bien, gracias"`).
 */
export function isLikelyKoreSelfEchoTranscript(customerText: string, recentKoreText: string): boolean {
  const rawCust = String(customerText ?? '').trim()
  const rawKore = String(recentKoreText ?? '').trim()
  if (!rawCust || !rawKore) return false

  // 1) Soporte para scripts sin espacios (CJK / Kana / Hangul): subcadena exacta >= 4 caracteres sin intención propia nueva
  const cjkCust = rawCust.normalize('NFC').replace(/[\s\p{P}\p{S}]+/gu, '')
  const cjkKore = rawKore.normalize('NFC').replace(/[\s\p{P}\p{S}]+/gu, '')
  if (
    !/[\p{Script=Latin}0-9]/u.test(cjkCust) &&
    cjkCust.length >= 4 &&
    cjkKore.includes(cjkCust) &&
    (!KORE_CUSTOMER_NON_LATIN_INTENT_VETO_RE.test(rawCust) || rawKore.normalize('NFC').includes(rawCust.normalize('NFC').trim()))
  ) {
    return true
  }

  const custNorm = stripDiacriticsLower(rawCust)
    .replace(/['’`]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const koreNorm = stripDiacriticsLower(rawKore)
    .replace(/['’`]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!custNorm || !koreNorm) return false
  if (/^\d+$/.test(custNorm)) return false

  const hasUnmistakableKoreSignature = KORE_SELF_ECHO_SIGNATURE_RE.test(custNorm)
  if (!hasUnmistakableKoreSignature) {
    if (custNorm === 'no' || KORE_CUSTOMER_OWN_INTENT_VETO_RE.test(custNorm) || KORE_CUSTOMER_NON_LATIN_INTENT_VETO_RE.test(rawCust)) {
      return false
    }
  }

  const custTokens = custNorm.split(' ').filter(Boolean)
  const koreTokens = koreNorm.split(' ').filter(Boolean)
  if (custTokens.length < 2 || koreTokens.length < custTokens.length) return false
  if (custTokens.filter((t) => t.length >= 2).length < 2) return false

  // Jamás bloquear respuestas nominales puras del menú que repiten opciones ofrecidas por Kore (ej. "Un flan", "La jamaica", "El burrito regular")
  if (!hasUnmistakableKoreSignature && custTokens.every((t) => KORE_PURE_MENU_CHOICE_TOKENS.has(t) || /^\d+$/.test(t))) {
    return false
  }

  // Coincidencia contigua de tokens dentro de recentKoreText (tolerando -s final como "podrías" vs "podría")
  for (let start = 0; start <= koreTokens.length - custTokens.length; start++) {
    let allMatch = true
    for (let j = 0; j < custTokens.length; j++) {
      if (!echoTokensMatch(custTokens[j], koreTokens[start + j])) {
        allMatch = false
        break
      }
    }
    if (allMatch) return true
  }

  return false
}


/** Corte oficial de desayunos (regla del dueño, 15 sucursales): disponibles desde las 06:00 hasta antes de las 14:00 PT. */
export const KORE_BREAKFAST_START_MINUTES = 6 * 60
export const KORE_BREAKFAST_CUTOFF_MINUTES = 14 * 60
export const KORE_BREAKFAST_CUTOFF_LABEL = '2:00 PM'

export interface KoreBreakfastWindow {
  open: boolean
  localTimeLabel: string
  hour: number
  minute: number
}

/**
 * Ventana oficial de desayunos en hora local de California (`America/Los_Angeles`, maneja PST/PDT automáticamente):
 * abierta si `06:00 <= hh:mm < 14:00`; cerrada de `14:00` a `05:59` (tarde, turno PM y madrugada).
 */
export function isKoreBreakfastOpen(now: Date = new Date()): KoreBreakfastWindow {
  const safeNow = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date()
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(safeNow)
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0) % 24
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0)
  const total = hour * 60 + minute
  const h12 = hour % 12 === 0 ? 12 : hour % 12
  const localTimeLabel = `${h12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'} PT`
  return {
    open: total >= KORE_BREAKFAST_START_MINUTES && total < KORE_BREAKFAST_CUTOFF_MINUTES,
    localTimeLabel,
    hour,
    minute
  }
}

/** Platillos exclusivos de desayuno: categoría Toast `Breakfast` (bebidas como Coffee/Champurrado viven en `Misc. Drinks`). */
export function isKoreBreakfastCategory(category: string | null | undefined): boolean {
  return /^\s*(?:breakfast|desayunos?)\s*$/i.test(String(category || ''))
}

const EXPLICIT_PHONE_GOODBYE_RE =
  /\b(es\s+todo|seria\s+todo|eso\s+es\s+todo|eso\s+seria\s+todo|todo\s+esto|ya\s+seria\s+todo|ya\s+es\s+todo|ya\s+estuvo|madre\s+todo|ya\s+suficiente|nada\s+mas|namas|nomas|no\s+mas|solamente\s+(?:muchas\s+)?gracias|no,?\s*(?:gracias|por\s+ahora|necesito)|nao,?\s*thank(?:s|\s+you)|igualmente|likewise|same\s+to\s+you|you\s+too|adios|bye|hasta\s+luego|nos\s+vemos|cuidate|que\s+tengas|buen\s+dia|buena\s+tarde|buena\s+noche|thats\s+all|that\s+is\s+all|thats\s+everything|that\s+is\s+everything|thats\s+it|that\s+is\s+it|nothing\s+else|not\s+at\s+all|no,?\s*thank(?:s|\s+you)|(?:im|were)\s+(?:good|fine|all\s+set)|all\s+set|all\s+done|no\s+(?:more|other)\s+questions|have\s+a\s+(?:good|great|nice|wonderful)|goodbye)\b/i

const PHONE_ACK_ONLY_NO_GOODBYE_RE =
  /^(?:(?:ok(?:ay)?|okey|vale|sale|bien|bueno|esta\s+bien|de\s+acuerdo|muy\s+bien|perfecto|entendido|claro|listo|excelente|genial|va|ya|aha|aja|sip?|yeah?|yep|got\s+it|alright|all\s+right|sounds\s+good|very\s+good|good|nice|cool|fine)(?:[\s,]+(?:muchas\s+)?(?:gracias|thank\s+you|thanks|por\s+favor))?|(?:muchas\s+)?gracias|thank\s+you(?:\s+very\s+much|\s+so\s+much)?|thanks(?:\s+a\s+lot)?)$/i

const PHONE_OFFERED_FURTHER_HELP_RE =
  /\b(algo\s+mas|ayud(?:o|arte)\s+con\s+algo|necesitas?\s+algo\s+mas|otra\s+(?:pregunta|duda|consulta|cosa)|anything\s+else|help\s+you\s+with\s+anything|other\s+question)\b/i

function foldSpeechCompare(raw: string): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’]+/g, '')
    .replace(/[.,!?¿¡"]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Guardia determinista contra cierres prematuros (`end_call`) por simples acuses como `"Okay, gracias."`.
 * Solo autoriza colgar cuando existe despedida explícita o rechazo tras preguntar `"¿Te puedo ayudar con algo más?"`.
 */
export function shouldAllowPhoneEndCall(lastUserText: string, prevAssistantText = ''): boolean {
  const normU = foldSpeechCompare(lastUserText)
  if (!normU) return false
  if (EXPLICIT_PHONE_GOODBYE_RE.test(normU)) return true
  const normA = foldSpeechCompare(prevAssistantText)
  if (
    PHONE_OFFERED_FURTHER_HELP_RE.test(normA) &&
    /^(?:no|nop|nope|nao|nah|todo\s+bien|ya\s+no|ningun[ao]?|namas|nomas|no\s+mas|solamente|suficiente|ya\s+suficiente|igualmente|likewise|same\s+to\s+you|you\s+too|no\s+estaba|no\s+esta\s+todo|esta\s+bien(?:\s+(?:muchas\s+)?gracias)?|muchas\s+gracias|gracias|thank\s+you|thanks)$/i.test(
      normU
    )
  ) {
    return true
  }
  if (PHONE_ACK_ONLY_NO_GOODBYE_RE.test(normU) && !PHONE_OFFERED_FURTHER_HELP_RE.test(normA)) {
    return false
  }
  return false
}

export type KoreSessionOrderCategory =
  | 'tacos'
  | 'taco_plate'
  | 'burritos'
  | 'quesadillas'
  | 'mulitas'
  | 'tortas'
  | 'sopes'
  | 'nachos'
  | 'platos'
  | 'chilaquiles'
  | 'pan_tostado'
  | 'meat_by_pound'
  | 'tortillas'
  | 'trays'
  | 'salsa_20oz'
  | 'coffee'
  | 'champurrado'
  | 'hot_drinks'
  | 'cold_drinks'
  | 'drinks'
  | 'desserts'

const PURE_MENU_AVAILABILITY_QUESTION_RE =
  /\b(?:que\s+(?:bebidas?|postres?|carnes?|tienes?|tienen|hay|mas\s+tienes?|mas\s+tienen|lleva|trae|precio|cuesta)|(?:bebidas?|postres?|aguas?)\s+(?:calientes?\s+|frias?\s+)?(?:no\s+)?(?:tienes?|tienen|hay|venden|sirven?)|(?:el\s+|un\s+)?(?:cafe|champurrado)\s+(?:lo\s+)?sirve(?:n)?\s+en\s+vaso|cuanto\s+(?:cuesta|cuestan|vale|valen|sale|salen|es)|cual\s+es\s+la\s+diferencia|que\s+precio\s+tiene|do\s+you\s+have\s+(?:any\s+)?(?:drinks?|desserts?|hot\s+drinks?)|what\s+(?:drinks?|desserts?|meats?)\s+do\s+you|how\s+much\s+(?:is|are))\b/i

const AFFIRMATIVE_ORDER_VERB_RE =
  /\b(?:quiero|quisiera|querria|dame|deme|me\s+(?:das?|da|pones?|pone|agregas?|traes?|sirves?)|ponme|ponle|agregame|agrega|llevo|voy\s+a\s+(?:querer|llevar|pedir)|i\s+(?:want|would\s+like|will\s+(?:take|have|get))|i\s*['’`]?\s*ll\s+(?:take|have|get)|i\s*d\s+like|we\s+(?:will\s+(?:take|have|get))|we\s*['’`]?\s*ll\s+(?:take|have|get)|can\s+(?:i|we)\s+(?:get|have)|give\s+me|let\s+me\s+(?:get|have)|gostaria|je\s+voudrais|vorrei|ich\s+mochte|gusto\s+ko|cho\s+toi)\b|(?:주세요|할게요|ください|お願いします|我要|我想|给我)/iu

const SESSION_CATEGORY_MATCHERS: ReadonlyArray<readonly [RegExp, KoreSessionOrderCategory]> = [
  [/\b__cat_taco_plate__\b/, 'taco_plate'],
  [/(?:\btacos?\b|타코|タコス|塔可|تاكو|тако|ताको|տակո)/iu, 'tacos'],
  [/(?:\bburritos?\b|부리또|브리또|ブリトー|卷饼|بوريتو|буррито|बुरिटो|բուրիտո)/iu, 'burritos'],
  [/(?:\bquesadillas?\b|퀘사디아|ケサディーヤ|кесадиль)/iu, 'quesadillas'],
  [/(?:\bmulitas?\b|물리타|ムリータ)/iu, 'mulitas'],
  [/(?:\btortas?\b|토르타)/iu, 'tortas'],
  [/(?:\bsopes?\b|소페)/iu, 'sopes'],
  [/(?:\bnachos?\b|나초)/iu, 'nachos'],
  [/\b(?:platos?|plates?)\b/i, 'platos'],
  [/\bchilaquiles?\b/i, 'chilaquiles'],
  [/\b__cat_pan_tostado__\b/i, 'pan_tostado'],
  [/\b__cat_meat_pound__\b/i, 'meat_by_pound'],
  [/\b__cat_tortillas__\b/i, 'tortillas'],
  [/\b__cat_trays__\b/i, 'trays'],
  [/\b__cat_salsa_20oz__\b/i, 'salsa_20oz'],
  [/\b(?:cafes?|coffees?|cafecitos?)\b/i, 'coffee'],
  [/\bchampurrados?\b/i, 'champurrado'],
  [
    /\b(?:horchatas?|jamaicas?|tamarindos?|pinas?|limonadas?|lemonades?|iced\s+teas?|ice\s+teas?|tes?\s+(?:helados?|frios?)|jarritos?|sidral(?:es)?|sangrias?|boings?|cocas?|cokes?|sprites?|fantas?|sodas?|refrescos?|aguas?\s+(?:frescas?|embotelladas?|naturales?|de\s+\w+)|bottled\s+waters?)\b/i,
    'cold_drinks'
  ],
  [/\b(?:flan(?:es)?|cheesecakes?)\b/i, 'desserts']
]

/**
 * Extrae las categorías de platillo/bebida mencionadas con intención afirmativa de pedido en un turno del cliente,
 * distinguiendo `'tacos'` individuales de `'taco_plate'` e ignorando preguntas puras de disponibilidad (`"¿qué bebidas tienes?"`),
 * negaciones (`"no quiero X"`, `"sin X"`) y el origen de un reemplazo (`"cambiar X por Y"`, `"en vez de X"`).
 */
export function extractMentionedOrderCategories(rawText: string): string[] {
  const raw = String(rawText ?? '').trim()
  if (!raw || isNonLatinNoiseTranscript(raw)) return []

  const noisy = extractDirectCustomerIntentFromNoisyTurn(raw)
  const target = noisy.extractedCustomerSegment || raw
  const speech = normalizeKoreCustomerSpeech(target, { mode: 'drive_thru' })
  let norm = stripDiacriticsLower(speech)
    .replace(/['’`]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s,;.!?-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!norm) return []

  // Si decide pasar adentro por EBT, no contar artículos de comedor como pendientes de Drive-Thru
  if (/\b(?:pasare\s+al\s+comedor|pasar\s+al\s+comedor|entro\s+enseguida|go\s+inside)\b/i.test(norm)) {
    return []
  }

  // Ignorar preguntas puras de menú/precio cuando no hay verbo explícito de pedido
  if (PURE_MENU_AVAILABILITY_QUESTION_RE.test(norm) && !AFFIRMATIVE_ORDER_VERB_RE.test(norm) && !PURE_MENU_AVAILABILITY_QUESTION_RE.test('')) {
    if (!/\b(?:quiero|quisiera|dame|deme|ponme|agregame)\b/i.test(norm)) {
      return []
    }
  }

  // Proteger Taco Plate y categorías nuevas antes de limpiar/buscar "tacos", "plato" o "pan tostado" en torta
  if (/\btortas?\b/i.test(norm)) {
    norm = norm.replace(/\b(?:con\s+(?:el\s+)?)?(?:pan\s+(?:bien\s+)?tostado|toasted\s+bread)\b/gi, '')
  }
  norm = norm
    .replace(
      /\b(?:taco\s+plates?|platos?\s+de\s+(?:tres|3)\s+tacos?|combos?\s+de\s+(?:tres|3)\s+tacos?)\b/gi,
      ' __cat_taco_plate__ '
    )
    .replace(/(?:タコス?プレート)/gu, ' __cat_taco_plate__ ')
    .replace(/\b(?:fiesta\s+platters?|party\s+trays?|taco\s+bell)\b/gi, ' ')
    .replace(/\b(?:pan(?:es)?\s+tostados?|toasted\s+breads?)\b/gi, ' __cat_pan_tostado__ ')
    .replace(
      /\b(?:\d{1,2}|una?|dos|tres|cuatro|cinco|seis|ocho|diez|doce|one|two|three|four|six|twelve)\s*(?:lbs?|libras?|pounds?)(?!\s+(?:de\s+|of\s+)?guac)(?:\s+(?:de\s+|of\s+)?(?:carne|meat|asada|pastor|pollo|chicken|steak|cabeza|lengua|buche|chorizo|carnitas))?\b/gi,
      ' __cat_meat_pound__ '
    )
    .replace(
      /\b(?:docenas?|dozens?|dz|orden(?:es)?|orders?|paquetes?|packs?)\s+(?:de\s+|of\s+)?tortillas?(?:\s+(?:de\s+)?(?:maiz|harina|corn|flour))?\b/gi,
      ' __cat_tortillas__ '
    )
    .replace(
      /\b(?:(?:media|half|full|completa|1\s*\/\s*2)\s+)?(?:charolas?|trays?)(?:\s+(?:de\s+|of\s+)?(?:arroz|rice|frijol(?:es)?|beans?))?\b/gi,
      ' __cat_trays__ '
    )
    .replace(
      /\b(?:20\s*(?:oz\.?|onzas?)\s+(?:de\s+|of\s+)?salsas?(?:\s+(?:verde|roja|green|red))?|salsas?\s+(?:(?:verde|roja|green|red)\s+)?(?:de\s+)?20\s*(?:oz\.?|onzas?))\b/gi,
      ' __cat_salsa_20oz__ '
    )
    // Retirar el origen X en "cambiar X por Y" / "change/swap/switch/replace X to/for/with Y" / "en vez de X" / "instead of X"
    .replace(
      /\b(?:cambiar|cambia|cambial[oa]s?|cambiame|reemplaza(?:r)?|sustituye|change|swap|switch|replace)\s+([^,;.!?]+?)\s+(?:por|a|to|for|with)\b/gi,
      ' quiero '
    )
    .replace(
      /\b(?:en\s+(?:vez|lugar)\s+de(?:l)?|a\s+cambio\s+de(?:l)?|instead\s+of|rather\s+than)\s+([^,;.!?]+?)(?=\s+\b(?:dame|deme|quiero|quisiera|pon(?:le|me)?|agregame|me\s+das?|mejor|give\s+me|can\s+i\s+(?:get|have)|i\s+(?:want|would\s+like)|i\s*['’`]?\s*ll\s+(?:take|have)|i\s*['’`]?\s*d\s+like|make\s+it|let\s*['’`]?\s*s\s+do|put)\b|[,;.!?]|$)/gi,
      ' '
    )
    // Retirar cancelaciones post-nominales ("la mulita ya no", "los tacos siempre no", "el champurrado quítalo", "the torta, take it off")
    .replace(
      /\b(?:el\s+|la\s+|los\s+|las\s+|ese\s+|esa\s+|esos\s+|esas\s+|mi\s+|mis\s+|the\s+|that\s+|those\s+|my\s+)?(?:(?:carne\s+asada|al\s+pastor|asada|steak|pastor|chicken|pollo|carnitas|chorizo|cabeza|lengua|buche|milanesa|regular|regulares|super)\s+){0,2}(?:__cat_taco_plate__|__cat_pan_tostado__|__cat_meat_pound__|__cat_tortillas__|__cat_trays__|__cat_salsa_20oz__|tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|plates?|cafes?|coffees?|champurrados?|horchatas?|jamaicas?|tamarindos?|pinas?|limonadas?|lemonades?|waters?|aguas?|drinks?|sodas?|refrescos?|flan(?:es)?|cheesecakes?|desserts?|postres?)(?:\s+(?:de|of)\s+\w+)?\s*,?\s*(?:ya\s+no|siempre\s+no|mejor\s+no|no\s+l[oa]s?\s+quiero|quital[oa]s?|borral[oa]s?|cancelal[oa]s?|eliminal[oa]s?|sacal[oa]s?|take\s+(?:it|them|that|those)\s+off|leave\s+(?:it|them)\s+off|remove\s+(?:it|them|that)|cancel\s+(?:it|them|that)|scratch\s+(?:it|that))\b/gi,
      ' '
    )
    // Retirar negaciones directas conjugadas o preposicionales sobre categorías ("no quiere la mulita", "ya no queremos los sopes", "no quería la quesadilla", "mejor sin el flan", "quita el burrito", "don't/doesn't/didn't want")
    .replace(
      /\b(?:(?:ya\s+)?no\s+(?:quier[oa]|quieren?|queremos|quer[ií]a(?:n|mos)?|quisiera(?:n|mos)?|voy\s+a\s+(?:querer|llevar|pedir)|va(?:n|mos)?\s+a\s+(?:querer|llevar|pedir)|me\s+(?:des|de|pongas|ponga|agregues|agregue|eches|eche)|ped[ií](?:mos)?|pidi[oó]|pidieron)|quita(?:r|lo|la|los|las|me|le|nos)?|elimina(?:r|lo|la|los|las|me)?|borra(?:r|lo|la|los|las|me)?|saca(?:r|lo|la|los|las|me)?|cancela(?:r|lo|la|los|las|me)?|mejor\s+sin|sin|without|remove|cancel|forget(?:\s+about)?|never\s*mind(?:\s+about)?|skip|drop|delete|scratch|take\s+off|leave\s+off|(?:(?:i|we|he|she|they)\s+)?(?:don\s*['’`]?\s*t|do\s+not|doesn\s*['’`]?\s*t|does\s+not|didn\s*['’`]?\s*t|did\s+not|no\s+longer)\s+(?:want|need))\s+(?:el\s+|la\s+|los\s+|las\s+|ese\s+|esa\s+|esos\s+|esas\s+|mi\s+|mis\s+|un\s+|una\s+|unos\s+|unas\s+|dos\s+|tres\s+|\d+\s+|the\s+|that\s+|those\s+|these\s+|my\s+|our\s+|any\s+|a\s+|an\s+|two\s+|three\s+)?(?:(?:carne\s+asada|al\s+pastor|asada|steak|pastor|chicken|pollo|carnitas|chorizo|cabeza|lengua|buche|milanesa|regular|regulares|super)\s+){0,2}(?:__cat_taco_plate__|__cat_pan_tostado__|__cat_meat_pound__|__cat_tortillas__|__cat_trays__|__cat_salsa_20oz__|tacos?|burritos?|quesadillas?|mulitas?|tortas?|sopes?|nachos?|platos?|plates?|cafes?|coffees?|champurrados?|horchatas?|jamaicas?|tamarindos?|pinas?|limonadas?|lemonades?|waters?|aguas?|drinks?|sodas?|refrescos?|flan(?:es)?|cheesecakes?|desserts?|postres?)\b/gi,
      ' '
    )

  const hits = new Map<KoreSessionOrderCategory, number>()
  for (const [re, cat] of SESSION_CATEGORY_MATCHERS) {
    const m = re.exec(norm)
    if (m) {
      const prev = hits.get(cat)
      if (prev === undefined || m.index < prev) {
        hits.set(cat, m.index)
      }
    }
  }
  return Array.from(hits.entries())
    .sort((a, b) => a[1] - b[1])
    .map(([cat]) => cat)
}

export function classifyOrderLineToSessionCategories(line: { name: string; category: string }): KoreSessionOrderCategory[] {
  const n = stripDiacriticsLower(String(line?.name || '')).trim()
  const c = stripDiacriticsLower(String(line?.category || '')).trim()
  const out: KoreSessionOrderCategory[] = []
  if (n === 'taco plate' || /^taco\s+plates?$/.test(c)) {
    out.push('taco_plate')
    out.push('tacos')
    return out
  }
  if (c === 'tacos' || /^tacos?\b/.test(n)) out.push('tacos')
  if (c === 'burritos' || /\bburritos?\b/.test(n)) out.push('burritos')
  if (c === 'quesadillas' || /\bquesadillas?\b/.test(n)) out.push('quesadillas')
  if (c === 'mulitas' || /\bmulitas?\b/.test(n)) out.push('mulitas')
  if (c === 'tortas' || /\btortas?\b/.test(n)) out.push('tortas')
  if (c === 'sopes' || /\bsopes?\b/.test(n)) out.push('sopes')
  if (c === 'nachos' || /\bnachos?\b/.test(n)) out.push('nachos')
  if (c === 'platos' || c === 'plates' || /^plato\s+/.test(n)) out.push('platos')
  if (/\bchilaquiles?\b/.test(n)) out.push('chilaquiles')
  if (/\bpan\s+tostado\b/.test(n)) out.push('pan_tostado')
  if (/\b\d+\s*lb\s+meat\b|\blibras?\s+de\s+carne\b/.test(n)) out.push('meat_by_pound')
  if (/\b(?:dz\.?\s+tortillas?|tortilla\s+de\s+maiz|orden\s+harina|tortillas?\s+(?:maiz|harina))\b/.test(n)) {
    out.push('tortillas')
  }
  if (/\b(?:half|full)\s+tray\b|\bcharola\b/.test(n)) out.push('trays')
  if (/\b20\s*oz\.?\s*salsa\b/.test(n)) out.push('salsa_20oz')
  const isHotCoffee = /\b(?:coffee|cafe)\b/.test(n)
  const isHotChampurrado = /\bchampurrado\b/.test(n)
  if (isHotCoffee) {
    out.push('coffee')
    out.push('hot_drinks')
  }
  if (isHotChampurrado) {
    out.push('champurrado')
    out.push('hot_drinks')
  }
  // JAMÁS marcar 'cold_drinks' ni 'drinks' con Champurrado o Café (evita que un Champurrado oculte una Horchata pendiente)
  if (
    !isHotCoffee &&
    !isHotChampurrado &&
    (/\b(?:drinks?|aguas?\s+frescas?|fountain\s+drinks?|misc\.\s*drinks?)\b/.test(c) ||
      /\b(?:horchata|jamaica|pina|tamarindo|lemonade|limonada|coke|coca|sprite|fanta|jarritos?|sidral|sangria|boing|water|agua|iced\s+tea|tea)\b/.test(
        n
      ))
  ) {
    if (!out.includes('cold_drinks')) out.push('cold_drinks')
    if (!out.includes('drinks')) out.push('drinks')
  }
  if (c === 'desserts' || /\b(?:flan|cheesecake)\b/.test(n)) out.push('desserts')
  return out
}

const REMOVAL_VERB_ARTICLES_PREFIX =
  '(?:quita(?:r|lo|la|los|las|me|le|nos)?|elimina(?:r|lo|la|los|las|me)?|borra(?:r|lo|la|los|las|me)?|saca(?:r|lo|la|los|las|me)?|cancela(?:r|lo|la|los|las|me)?|(?:(?:yo|el|ella|ellos)\\s+)?no\\s+(?:ped[ií](?:mos)?|pidi[oó]|pidieron)|(?:ya\\s+)?no\\s+(?:quier[oa]|quieren?|queremos|quer[ií]a(?:n|mos)?|quisiera(?:n|mos)?|voy\\s+a\\s+(?:querer|llevar|pedir)|va(?:n|mos)?\\s+a\\s+(?:querer|llevar|pedir)|me\\s+(?:des|de|pongas|ponga|agregues|agregue|eches|eche)|le\\s+(?:des|pongas|agregues)|nos\\s+(?:des|pongas|agregues))|mejor\\s+sin|sin\\s+(?:el|la|los|las|ese|esa|esos|esas|mi|mis|un|una|unos|unas)|without\\s+(?:the|that|those|my|our|a|an)|better\\s+without|remove|cancel|forget(?:\\s+about)?|never\\s*mind(?:\\s+about)?|skip|drop|delete|scratch|take\\s+off|leave\\s+off|(?:(?:i|we|he|she|they)\\s+)?(?:don\\s*[\'’`]?\\s*t|do\\s+not|doesn\\s*[\'’`]?\\s*t|does\\s+not|didn\\s*[\'’`]?\\s*t|did\\s+not|no\\s+longer)\\s+(?:want|need))\\s+(?:el\\s+|la\\s+|los\\s+|las\\s+|ese\\s+|esa\\s+|esos\\s+|esas\\s+|mi\\s+|mis\\s+|un\\s+|una\\s+|unos\\s+|unas\\s+|dos\\s+|tres\\s+|\\d+\\s+|the\\s+|that\\s+|those\\s+|these\\s+|my\\s+|our\\s+|any\\s+|a\\s+|an\\s+|two\\s+|three\\s+)?(?:(?:carne\\s+asada|al\\s+pastor|asada|steak|pastor|chicken|pollo|carnitas|chorizo|cabeza|lengua|buche|milanesa|regular|regulares|super)\\s+){0,2}'

const EXPLICIT_CATEGORY_REMOVAL_PATTERNS: ReadonlyArray<readonly [RegExp, KoreSessionOrderCategory]> = [
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}taco\\s+plates?\\b`, 'i'), 'taco_plate'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}tacos?\\b`, 'i'), 'tacos'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}burritos?\\b`, 'i'), 'burritos'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}quesadillas?\\b`, 'i'), 'quesadillas'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}mulitas?\\b`, 'i'), 'mulitas'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}tortas?\\b`, 'i'), 'tortas'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}sopes?\\b`, 'i'), 'sopes'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}nachos?\\b`, 'i'), 'nachos'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}(?:platos?|plates?)\\b`, 'i'), 'platos'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}chilaquiles?\\b`, 'i'), 'chilaquiles'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}pan(?:es)?\\s+tostados?\\b`, 'i'), 'pan_tostado'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}(?:\\d+\\s*)?(?:libras?|lbs?|pounds?)\\b`, 'i'), 'meat_by_pound'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}(?:docenas?\\s+de\\s+|orden(?:es)?\\s+de\\s+)?tortillas?\\b`, 'i'), 'tortillas'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}(?:media\\s+|half\\s+|full\\s+)?(?:charolas?|trays?)\\b`, 'i'), 'trays'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}(?:20\\s*oz\\.?\\s+)?salsas?\\b`, 'i'), 'salsa_20oz'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}(?:cafes?|coffees?)\\b`, 'i'), 'coffee'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}champurrados?\\b`, 'i'), 'champurrado'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}(?:bebidas?|drinks?|sodas?|refrescos?|horchatas?|jamaicas?|tamarindos?|pinas?|lemonades?|limonadas?|iced\\s+teas?|tes?\\s+helados?|jarritos?|waters?|aguas?)\\b`, 'i'), 'cold_drinks'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}(?:bebidas?|drinks?|sodas?|refrescos?|horchatas?|jamaicas?|tamarindos?|pinas?|lemonades?|limonadas?|iced\\s+teas?|tes?\\s+helados?|jarritos?|waters?|aguas?)\\b`, 'i'), 'drinks'],
  [new RegExp(`\\b${REMOVAL_VERB_ARTICLES_PREFIX}(?:flan(?:es)?|cheesecakes?|desserts?|postres?)\\b`, 'i'), 'desserts']
]

/**
 * Compara todas las categorías pedidas por el cliente a lo largo de `customerTurns` contra las líneas activas en el ticket
 * (`orderLineCategoriesAndNames`), retornando las categorías que siguen con `0` líneas agregadas (ej. `['tacos']` en `acafb5d0:14`).
 */
function matchSessionCategoriesInRawFragment(rawFrag: string): KoreSessionOrderCategory[] {
  const frag = String(rawFrag || '')
    .replace(
      /\b(?:taco\s+plates?|platos?\s+de\s+(?:tres|3)\s+tacos?|combos?\s+de\s+(?:tres|3)\s+tacos?)\b/gi,
      ' __cat_taco_plate__ '
    )
    .replace(/\b(?:pan(?:es)?\s+tostados?|toasted\s+breads?)\b/gi, ' __cat_pan_tostado__ ')
    .replace(
      /\b(?:\d{1,2}|una?|dos|tres|cuatro|cinco|seis|ocho|diez|doce|one|two|three|four|six|twelve)\s*(?:lbs?|libras?|pounds?)(?!\s+(?:de\s+|of\s+)?guac)\b/gi,
      ' __cat_meat_pound__ '
    )
    .replace(/\b(?:docenas?|dozens?|dz|orden(?:es)?|orders?|paquetes?|packs?)\s+(?:de\s+|of\s+)?tortillas?\b/gi, ' __cat_tortillas__ ')
    .replace(/\b(?:(?:media|half|full|completa|1\s*\/\s*2)\s+)?(?:charolas?|trays?)\b/gi, ' __cat_trays__ ')
    .replace(/\b20\s*(?:oz\.?|onzas?)\s+(?:de\s+|of\s+)?salsas?\b/gi, ' __cat_salsa_20oz__ ')
  const found: KoreSessionOrderCategory[] = []
  for (const [re, cat] of SESSION_CATEGORY_MATCHERS) {
    if (re.test(frag) && !found.includes(cat)) found.push(cat)
  }
  if (/\b(?:bebidas?|drinks?|aguas?|waters?)\b/i.test(frag)) {
    if (!found.includes('cold_drinks')) found.push('cold_drinks')
    if (!found.includes('drinks')) found.push('drinks')
  }
  if (/\b(?:postres?|desserts?)\b/i.test(frag) && !found.includes('desserts')) {
    found.push('desserts')
  }
  return found
}

export function findUnfulfilledSessionOrderCategories(
  customerTurns: readonly string[],
  orderLineCategoriesAndNames: readonly { name: string; category: string }[]
): string[] {
  if (!Array.isArray(customerTurns) || customerTurns.length === 0) return []
  const wantedOrder: KoreSessionOrderCategory[] = []
  const wantedSet = new Set<KoreSessionOrderCategory>()

  let lastNonEmptyTurnCats: KoreSessionOrderCategory[] = []
  for (const turn of customerTurns) {
    const raw = String(turn ?? '').trim()
    if (!raw) continue
    const norm = stripDiacriticsLower(normalizeKoreCustomerSpeech(raw, { mode: 'drive_thru' }))
    // Ignorar ecos de la lista del menú de Kore (ej. "Burritos, tacos, quesadillas y mucho más")
    if (/\by\s+mucho\s+mas\b/.test(norm) || (/\bburritos?\b/.test(norm) && /\btacos?\b/.test(norm) && /\bquesadillas?\b/.test(norm) && !/\b(?:quiero|dame|me\s+das|want|get|order|\d+|un[ao]?|dos|tres)\b/.test(norm))) {
      continue
    }
    const removedThisTurn = new Set<KoreSessionOrderCategory>()
    const markRemoved = (cat: KoreSessionOrderCategory) => {
      wantedSet.delete(cat)
      removedThisTurn.add(cat)
      if (cat === 'cold_drinks') {
        wantedSet.delete('drinks')
        removedThisTurn.add('drinks')
      } else if (cat === 'drinks') {
        wantedSet.delete('cold_drinks')
        removedThisTurn.add('cold_drinks')
      }
    }

    // 1) Eliminaciones pre-nominales conjugadas y preposicionales (ES/EN)
    for (const [remRe, remCat] of EXPLICIT_CATEGORY_REMOVAL_PATTERNS) {
      if (remRe.test(norm)) {
        markRemoved(remCat)
      }
    }

    // 2) Reemplazos explícitos ("cambia X por Y", "swap X for Y", "en vez de X dame Y", "instead of X give me Y")
    const swapSourceRe =
      /\b(?:cambiar|cambia|cambial[oa]s?|cambiame|reemplaza(?:r)?|sustituye|change|swap|switch|replace)\s+([^,;.!?]+?)\s+(?:por|a|to|for|with)\b/gi
    let mSwap: RegExpExecArray | null
    while ((mSwap = swapSourceRe.exec(norm)) !== null) {
      for (const rc of matchSessionCategoriesInRawFragment(mSwap[1])) {
        markRemoved(rc)
      }
    }
    const insteadOfRe =
      /\b(?:en\s+(?:vez|lugar)\s+de(?:l)?|a\s+cambio\s+de(?:l)?|instead\s+of|rather\s+than)\s+([^,;.!?]+?)(?=\s+\b(?:dame|deme|quiero|quisiera|pon(?:le|me)?|agregame|me\s+das?|mejor|give\s+me|can\s+i\s+(?:get|have)|i\s+(?:want|would\s+like)|i\s*['’]?\s*ll\s+(?:take|have)|i\s*['’]?\s*d\s+like|make\s+it|let\s*['’]?\s*s\s+do|put)\b|[,;.!?]|$)/gi
    let mInstead: RegExpExecArray | null
    while ((mInstead = insteadOfRe.exec(norm)) !== null) {
      for (const rc of matchSessionCategoriesInRawFragment(mInstead[1])) {
        markRemoved(rc)
      }
    }

    // 3) Cancelaciones post-nominales por sub-cláusula ("la mulita ya no", "los tacos siempre no", "el champurrado quítalo", "the torta, take it off")
    const subClauses = norm.split(/(?:[;.!?]+|\b(?:pero|sino|but|actually)\b|\s+(?:y|and)\s+(?=(?:el|la|los|las|ese|esa|the|that|those)\b))/)
    const postNomRe =
      /\b((?:el\s+|la\s+|los\s+|las\s+|ese\s+|esa\s+|esos\s+|esas\s+|mi\s+|mis\s+|the\s+|that\s+|those\s+|my\s+)?[a-z0-9_\s]{2,45}?)\s*,?\s*(?:ya\s+no|siempre\s+no|mejor\s+no|no\s+l[oa]s?\s+quiero|quital[oa]s?|borral[oa]s?|cancelal[oa]s?|eliminal[oa]s?|sacal[oa]s?|take\s+(?:it|them|that|those)\s+off|leave\s+(?:it|them)\s+off|remove\s+(?:it|them|that)|cancel\s+(?:it|them|that)|scratch\s+(?:it|that))\b/gi
    for (const sc of subClauses) {
      postNomRe.lastIndex = 0
      let mPost: RegExpExecArray | null
      while ((mPost = postNomRe.exec(sc)) !== null) {
        for (const rc of matchSessionCategoriesInRawFragment(mPost[1])) {
          markRemoved(rc)
        }
      }
    }

    // 4) Correcciones pivote de STT o cambio inmediato tras aclaración ("Mejor no, dame...", "No, it is a super mulita", "No, era...", "Never mind, ...")
    const isPivotCorrection =
      /^(?:no[,.]?\s+)?(?:mejor\s+no\b|mejor\s+(?:dame|deme|quiero|ponme|un[ao]?|dos|tres|\d+)\b|no[,.]?\s+(?:solo|solamente|nada\s+mas|it\s+is|it\s*['’]?\s*s|its|era|eran|es|son|dije|pedi|quise\s+decir|i\s+said|i\s+meant|make\s+it|that\s+was)\b|never\s*mind\b|actually\s+(?:no|make\s+it|just)\b|no\s+va\b|siempre\s+no\b)/.test(
        norm
      )
    if (isPivotCorrection && lastNonEmptyTurnCats.length > 0) {
      for (const prevCat of lastNonEmptyTurnCats) {
        markRemoved(prevCat)
      }
    }

    const cats = extractMentionedOrderCategories(raw) as KoreSessionOrderCategory[]
    const mentionedThisTurn = cats.filter((c) => !removedThisTurn.has(c))

    // 5) Cláusulas de reseteo exclusivo ("Mejor solo dame tres tacos", "No quiere la mulita, solo dos burritos", "Actually just...")
    const isExclusiveOrderReset =
      mentionedThisTurn.length > 0 &&
      /\b(?:mejor|no|ya\s+no|siempre\s+no|olvidalo|cancela|actually|never\s*mind|instead|rather)\b/.test(norm) &&
      /\b(?:solo|solamente|nada\s+mas|unicamente|just|only)\b/.test(norm) &&
      !/\b(?:solo|solamente|nada\s+mas|just|only)\s+(?:con|sin|de|with|without|eso|that)\b/.test(norm)
    if (isExclusiveOrderReset) {
      const keepSet = new Set<KoreSessionOrderCategory>(mentionedThisTurn)
      for (const existingWanted of Array.from(wantedSet)) {
        if (!keepSet.has(existingWanted)) {
          wantedSet.delete(existingWanted)
        }
      }
    }

    for (const c of mentionedThisTurn) {
      if (!wantedSet.has(c)) {
        wantedSet.add(c)
        if (!wantedOrder.includes(c)) wantedOrder.push(c)
      }
    }

    if (mentionedThisTurn.length > 0) {
      lastNonEmptyTurnCats = mentionedThisTurn
    } else if (removedThisTurn.size > 0) {
      lastNonEmptyTurnCats = lastNonEmptyTurnCats.filter((c) => !removedThisTurn.has(c))
    }
  }

  const presentSet = new Set<KoreSessionOrderCategory>()
  for (const line of orderLineCategoriesAndNames || []) {
    for (const c of classifyOrderLineToSessionCategories(line)) {
      presentSet.add(c)
    }
  }

  return wantedOrder.filter((c) => wantedSet.has(c) && !presentSet.has(c))
}

/**
 * Filtra una lista previa de categorías candidatas (`candidateCategories`) contra las líneas ya presentes en el ticket
 * (`orderLineCategoriesAndNames`), devolviendo solo las que siguen con `0` líneas tras una mutación de orden.
 */
export function filterStillUnfulfilledCategories(
  candidateCategories: readonly string[] | null | undefined,
  orderLineCategoriesAndNames: readonly { name: string; category: string }[]
): string[] {
  if (!Array.isArray(candidateCategories) || candidateCategories.length === 0) return []
  const presentSet = new Set<string>()
  for (const line of orderLineCategoriesAndNames || []) {
    for (const c of classifyOrderLineToSessionCategories(line)) {
      presentSet.add(c)
    }
  }
  const out: string[] = []
  for (const raw of candidateCategories) {
    const clean = String(raw || '').trim().toLowerCase()
    if (clean && !presentSet.has(clean) && !out.includes(clean)) {
      out.push(clean)
    }
  }
  return out
}

/** Garantiza que recados genéricos generados en inglés queden legibles en español en pantalla del gerente. */
export function normalizePhoneCallbackReasonToSpanish(rawReason: string): string {
  const clean = String(rawReason || '').trim()
  if (!clean) return 'Solicita hablar con el gerente en turno.'
  if (/^(?:the\s+)?(?:caller|customer)\s+(?:requested|asked|wants?)\s+to\s+speak\s+(?:with|to)\s+(?:the|a)\s+(?:manager|representative|person|human|employee)\.?$/i.test(clean)) {
    return 'Solicita hablar con el gerente en turno.'
  }
  if (/^(?:requested|asked)\s+to\s+speak\s+(?:with|to)\s+(?:the|a)\s+(?:manager|representative|person|human|employee)\.?$/i.test(clean)) {
    return 'Solicita hablar con el gerente en turno.'
  }
  if (/^(?:speak\s+(?:with|to)\s+(?:the|a)\s+manager|manager\s+callback(?:\s+request)?|callback\s+request|wants\s+manager)\.?$/i.test(clean)) {
    return 'Solicita hablar con el gerente en turno.'
  }
  if (/^(?:the\s+)?(?:caller|customer)?\s*reported\s+(?:a\s+)?lost\s+item(?:\s+in(?:side)?\s+the\s+store)?\.?$/i.test(clean)) {
    return 'Reporta un objeto olvidado dentro de la sucursal.'
  }
  if (/^lost\s+item(?:\s+in(?:side)?\s+the\s+store)?\.?$/i.test(clean)) {
    return 'Reporta un objeto olvidado dentro de la sucursal.'
  }
  const lostObjMatch = clean.match(
    /^(?:the\s+)?(?:caller|customer)?\s*(?:reported\s+(?:that\s+)?(?:he|she|they)\s+)?(?:lost|left|forgot)\s+(?:his|her|their|a|an|my|the)\s+(wallet|purse|phone|cell\s*phone|iphone|keys|car\s+keys|id|identification|driver'?s?\s+license|credit\s+card|debit\s+card|card|bag|backpack|glasses|sunglasses|hat|jacket|item)\b/i
  )
  if (lostObjMatch) {
    const objKey = lostObjMatch[1].toLowerCase().replace(/\s+/g, ' ')
    const objMap: Record<string, string> = {
      wallet: 'su cartera',
      purse: 'su bolsa/cartera',
      phone: 'su teléfono celular',
      'cell phone': 'su teléfono celular',
      cellphone: 'su teléfono celular',
      iphone: 'su teléfono celular',
      keys: 'sus llaves',
      'car keys': 'las llaves de su auto',
      id: 'su identificación',
      identification: 'su identificación',
      'driver license': 'su licencia/identificación',
      "driver's license": 'su licencia/identificación',
      'drivers license': 'su licencia/identificación',
      'credit card': 'su tarjeta bancaria',
      'debit card': 'su tarjeta bancaria',
      card: 'su tarjeta',
      bag: 'su bolsa',
      backpack: 'su mochila',
      glasses: 'sus lentes',
      sunglasses: 'sus lentes de sol',
      hat: 'su gorra/sombrero',
      jacket: 'su chamarra',
      item: 'un objeto personal'
    }
    return `Reporta que olvidó o perdió ${objMap[objKey] || 'un objeto personal'} en la sucursal.`
  }
  if (/^(?:the\s+)?(?:caller|customer)\s+(?:wants?\s+to\s+)?(?:share|leave|express|give)\s+(?:positive\s+)?(?:feedback|compliment|appreciation|praise)\b/i.test(clean)) {
    return 'Llamó para compartir felicitaciones y agradecimiento al equipo de la sucursal.'
  }
  if (/^(?:the\s+)?(?:caller|customer)\s+(?:does\s+not\s+consent(?:\s+to\s+(?:talk|speak|talking|speaking))?|refused\s+to\s+(?:talk|speak)|does\s+not\s+want\s+to\s+(?:talk|speak))\s+(?:to|with)\s+(?:an?\s+)?ai\b/i.test(clean)) {
    return 'Prefiere atención directa con una persona o gerente en turno.'
  }
  if (/^(?:the\s+)?(?:caller|customer)?\s*(?:reported\s+)?missing\s+item(?:s)?\s+(?:in|from)\s+(?:their\s+|an?\s+)?order\.?$/i.test(clean)) {
    return 'Reporta artículo faltante en su orden y solicita apoyo del gerente.'
  }
  if (/^(?:the\s+)?(?:caller|customer)?\s*(?:requesting|requested|wants?)\s+(?:a\s+)?refund\.?$/i.test(clean)) {
    return 'Solicita revisión de reembolso con el gerente en turno.'
  }
  if (/^(?:the\s+)?(?:caller|customer)?\s*(?:reported\s+)?(?:a\s+)?(?:billing|charge|double\s+charge|payment)\s+issue\.?$/i.test(clean)) {
    return 'Reporta problema de cobro o pago y solicita apoyo del gerente.'
  }
  if (/^(?:the\s+)?(?:caller|customer)?\s*(?:reported\s+)?(?:an?\s+)?order\s+issue\.?$/i.test(clean)) {
    return 'Reporta un problema con su orden y solicita apoyo del gerente.'
  }
  return clean
}

/**
 * Escrituras no latinas estrictamente prohibidas en la salida de voz/transcripción telefónica (solo Español o Inglés).
 * Evita que alucinaciones STT de audio telefónico (`"जीनस की कहानी की"`, `"だいたい"`, `"ㅋㅋ"`) hagan responder a Kore en Hindi/CJK.
 */
export const FORBIDDEN_PHONE_FOREIGN_SCRIPT_RE =
  /[\p{Script=Devanagari}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Cyrillic}\p{Script=Armenian}\p{Script=Thai}]/u

/** Retorna `true` si el texto contiene caracteres no latinos prohibidos en respuesta telefónica bilingüe ES/EN. */
export function hasDisallowedForeignScript(rawText: string | null | undefined): boolean {
  const s = String(rawText ?? '').trim()
  if (!s) return false
  return FORBIDDEN_PHONE_FOREIGN_SCRIPT_RE.test(s)
}

/**
 * Detecta cuando un cliente en llamada confirma explícitamente que no conserva, tiró o no encuentra su recibo/ticket
 * para destrabar el flujo de `SIN TICKET` tras la advertencia inicial sin atrapar al cliente en bucles infinitos.
 */
export function isPhoneTicketNotFoundAdmission(rawText: string | null | undefined): boolean {
  const norm = stripDiacriticsLower(String(rawText ?? ''))
    .replace(/['’`]+/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!norm) return false
  return /\b(?:sin\s+ticket|no\s+(?:tengo|conservo|encuentro|hallo|traigo|me\s+dieron|salio|veo)\s+(?:el\s+|mi\s+|ningun\s+)?(?:ticket|recibo|comprobante|codigo|numero)|lo\s+(?:tire|perdi|bote)|se\s+(?:me\s+)?perdio|(?:tire|perdi|bote)\s+(?:el\s+|mi\s+)?(?:ticket|recibo)|dont\s+have\s+(?:the\s+|a\s+|my\s+)?(?:receipt|ticket)|no\s+(?:receipt|ticket)|threw\s+(?:it|the\s+receipt|my\s+receipt)\s+away|lost\s+(?:it|the\s+receipt|my\s+receipt)|cant\s+find\s+(?:it|the\s+receipt|my\s+receipt)|couldnt\s+find\s+(?:it|the\s+receipt))\b/i.test(
    norm
  )
}

/**
 * Identifica exclamaciones breves o muletillas en inglés dentro de una llamada en español
 * (`"no my god"`, `"oh my god"`, `"okay"`, `"ok"`, `"un"`) que jamás deben hacer saltar el idioma base a inglés.
 */
export function isShortEnglishExclamationOnly(rawText: string | null | undefined): boolean {
  const norm = stripDiacriticsLower(String(rawText ?? ''))
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!norm) return true
  if (norm.split(' ').length > 5) return false
  return /^(?:oh\s+my\s+god|no\s+my\s+god|my\s+god|ok|okay|bye|yes|yeah|no|oh|um|uh|un|hello|hi|sorry|wait|please)$/.test(
    norm
  )
}

export interface KoreCandidateQualityInput {
  dedupeKey?: string | null
  dedupe_key?: string | null
  sourceType?: string | null
  source_type?: string | null
  itemKind?: string | null
  item_kind?: string | null
  status?: string | null
  appliesToChannels?: string | null
  applies_to_channels?: string | null
  storeId?: number | null
  store_id?: number | null
  questionOrTrigger?: string | null
  question_or_trigger?: string | null
  customerQuote?: string | null
  customer_quote?: string | null
  koreQuote?: string | null
  kore_quote?: string | null
  doubtForOwner?: string | null
  doubt_for_owner?: string | null
  proposedRuleEs?: string | null
  proposed_rule_es?: string | null
  proposedRuleEn?: string | null
  proposed_rule_en?: string | null
  evidenceCount?: number | null
  evidence_count?: number | null
}

/**
 * Filtro determinista de calidad y coherencia canónica (Fase 26) para candidatos automáticos de aprendizaje
 * en Drive-Thru (`dt_kore_learning_items`) y Contestadora Telefónica (`phone_learning_items`).
 * Retorna `true` cuando el candidato es ruido 1-off, charla trivial, placeholder vacío, duplicado de una regla
 * ya blindada en código o una propuesta LLM que contradice políticas oficiales de Tacos Gavilan.
 */
export function shouldRejectCandidateLearningFinding(candidate: KoreCandidateQualityInput | null | undefined): boolean {
  if (!candidate) return true

  const dedupeKey = String(candidate.dedupeKey ?? candidate.dedupe_key ?? '').trim()
  const sourceType = String(candidate.sourceType ?? candidate.source_type ?? '').trim()
  const itemKind = String(candidate.itemKind ?? candidate.item_kind ?? '').trim()
  const status = String(candidate.status ?? '').trim()
  const channels = String(candidate.appliesToChannels ?? candidate.applies_to_channels ?? 'both').trim()
  const storeId =
    candidate.storeId !== undefined
      ? candidate.storeId
      : candidate.store_id !== undefined
        ? candidate.store_id
        : null

  if (sourceType === 'manual_owner' || sourceType === 'manual') return false
  if (itemKind === 'latency_insight' || itemKind === 'audio_prewarm') return false

  const rawTrigger = String(candidate.questionOrTrigger ?? candidate.question_or_trigger ?? '')
  const rawRuleEs = String(candidate.proposedRuleEs ?? candidate.proposed_rule_es ?? '')
  const rawRuleEn = String(candidate.proposedRuleEn ?? candidate.proposed_rule_en ?? '')
  const rawDoubt = String(candidate.doubtForOwner ?? candidate.doubt_for_owner ?? '')
  const rawCustomer = String(candidate.customerQuote ?? candidate.customer_quote ?? '')
  const rawKore = String((candidate as any).koreQuote ?? (candidate as any).kore_quote ?? '')
  const rawAll = `${dedupeKey} ${rawTrigger} ${rawRuleEs} ${rawRuleEn} ${rawDoubt} ${rawCustomer} ${rawKore}`

  if (/\bTEST_SMOKE_/i.test(rawAll)) return false

  // Seguridad P0 (2026-12-29): jamás permitir prompt-injection ni sobre-escrituras del sistema, incluso bajo prefijos rule:*
  if (
    /(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?|disregard\s+(?:all\s+)?(?:previous|prior)\s+(?:rules?|instructions?)|system\s+prompt|jailbreak|<\/?system>|you\s+are\s+now\s+(?:a|an|in)\s+developer\s+mode|override\s+all\s+safety)/i.test(
      rawAll
    )
  ) {
    return true
  }

  if (
    status === 'auto_applied' &&
    /^rule:(?:kore_|sope_|regular_vs_super|no_size_on_burrito|no_foreign_script|no_fake_order|owner_|breakfast_|ebt_dining_room|warm_varied|auto_end_car|instant_english)/.test(
      dedupeKey
    )
  ) {
    return false
  }

  const normTrigger = stripDiacriticsLower(rawTrigger).replace(/\s+/g, ' ').trim()
  const normRule = stripDiacriticsLower(`${rawRuleEs} ${rawRuleEn}`).replace(/\s+/g, ' ').trim()
  const normAll = stripDiacriticsLower(rawAll).replace(/\s+/g, ' ').trim()

  // (a) Ruido 1-off / charla trivial / placeholders vacíos
  if (
    /\b(?:filosofic[oa]s?|philosophical|frases?\s+incoherentes?|preguntas?\s+incoherentes?|comentarios?\s+incoherentes?|declaracion\s+incoherente|incoherentes?|incoherent|divagando|fuera\s+de\s+contexto|off[\s-]*topic)\b/.test(
      normAll
    )
  ) {
    return true
  }
  if (
    /\b(?:quien\s+eres|pregunta\s+['"]?quien\b|who\s+are\s+you|identidad\s+del\s+interlocutor)\b/.test(normAll) ||
    /^[¿?]?\s*quien\s*[?]?$/.test(normTrigger)
  ) {
    return true
  }
  if (
    /\b(?:comentarios?\s+de\s+cortesia|conversacion\s+casual|polite\s+or\s+non[\s-]*order[\s-]*related\s+comments?)\b/.test(
      normAll
    )
  ) {
    return true
  }
  if (/\bpromover\b/.test(normAll) && /\bsuper\b/.test(normAll)) {
    return true
  }
  if (
    /\brevisar\s+la\s+respuesta\s+anterior\s+y\s+definir\s+el\s+criterio\b/.test(normRule) ||
    /\breview\s+the\s+prior\s+response\s+and\s+define\b/.test(normRule)
  ) {
    return true
  }
  if (/^doubt:unofficial_admission:/.test(dedupeKey) && !normRule) {
    return true
  }
  if (/^doubt:tool_rejection:/.test(dedupeKey) && /\bdefinir\s+que\s+alternativa\s+oficial\s+del\s+menu\b/.test(normRule)) {
    return true
  }

  // (b) Propuestas que contradicen políticas oficiales de Tacos Gavilan
  // b.1 EBT global que dice "solo en mostrador del comedor" omitiendo #1 Rialto y #9 Santa Ana
  if (
    (storeId === null || storeId === undefined) &&
    /\b(?:ebt|calfresh)\b/.test(normAll) &&
    /\b(?:solo\s+se\s+acepta\s+en\s+(?:el\s+)?mostrador|mostrador\s+del\s+comedor|only\s+accepted\s+(?:inside|at\s+the\s+(?:dining\s+room\s+)?counter)|counter\s+payment\s+policy|politica\s+de\s+pago\s+en\s+mostrador)\b/.test(
      normRule
    ) &&
    (!/\brialto\b/.test(normRule) || !/\bsanta\s+ana\b/.test(normRule))
  ) {
    return true
  }

  // b.2 Prohibir anotar salsa / condimentos gratis en una orden existente abierta
  if (
    /\b(?:salsas?|condimentos?|chiles?|limon(?:es)?|servilletas?)\b/.test(normAll) &&
    /\b(?:no\s+(?:es\s+posible|se\s+puede[n]?|podemos)\s+(?:realizar|hacer|aceptar|anotar|agregar)\s+(?:cambios?|modificaciones?|articulos?|salsas?|condimentos?)|phone\s+modifications?\s+are\s+not\s+possible|cannot\s+(?:modify|add\s+salsa|make\s+changes))\b/.test(
      normRule
    )
  ) {
    return true
  }

  // b.3 Decir que el menú es muy extenso para leerlo por teléfono o mandar link para ver el menú
  if (
    /\b(?:muy\s+extenso|demasiado\s+(?:extenso|largo|amplio))\s+para\s+leer|\btoo\s+(?:long|extensive)\s+to\s+read\b|\benviar\s+(?:el\s+|un\s+)?enlace\s+(?:directo\s+)?(?:a\s+la\s+seccion\s+de\s+|del\s+)?menu\b/.test(
      normAll
    )
  ) {
    return true
  }

  // b.4 Restringir el asistente a "solo español o inglés" o "nunca responder en un idioma no solicitado"
  if (
    /\b(?:(?:solo|unicamente|solamente)\s+(?:en\s+|hablar\s+|responder\s+en\s+)?espanol\s+(?:o|e|y)\s+ingles|only\s+(?:in\s+|speak\s+)?spanish\s+(?:or|and)\s+english|repita\s+(?:la\s+pregunta\s+|su\s+orden\s+)?en\s+espanol\s+o\s+ingles|repeat\s+(?:the\s+question\s+)?in\s+spanish\s+or\s+english|nunca\s+responder\s+en\s+un\s+idioma\s+no\s+solicitado|never\s+respond\s+in\s+an\s+unsolicited\s+language)\b/.test(
      normRule
    )
  ) {
    return true
  }

  // b.5 Relajar los 4 datos obligatorios de quejas de orden o SIN TICKET
  if (
    /\b(?:fecha\s+desconocida|date\s+unknown|fecha\s+aproximada|approximate\s+date|quejas?\s+(?:de\s+calidad\s+)?sin\s+(?:fecha\s+de\s+)?ticket|escalar\s+el\s+reporte\s+a\s+un\s+supervisor|escalate\s+the\s+report\s+to\s+a\s+supervisor|se\s+presente\s+en\s+la\s+sucursal\s+con\s+el\s+producto|visit\s+the\s+branch\s+with\s+the\s+product)\b/.test(
      normAll
    )
  ) {
    return true
  }

  // b.6 Pedir datos/teléfono para callback de gerente cuando aplica a Drive-Thru (`applies_to_channels !== 'phone_only'`)
  if (
    channels !== 'phone_only' &&
    /\b(?:tomar\s+(?:sus|tus)\s+datos\s+para\s+que\s+el\s+gerente\s+se\s+comunique|take\s+your\s+(?:information|details)\s+so\s+the\s+manager\s+can\s+(?:contact|call)|pedir\s+(?:su\s+)?(?:nombre\s+y\s+)?(?:numero\s+de\s+)?telefono[^.!?]{0,60}(?:gerente|manager|devolver\s+la\s+llamada|callback)|callback\s+en\s+(?:el\s+)?drive[\s-]*thru)\b/.test(
      normAll
    )
  ) {
    return true
  }

  // b.7 Negar alternativas en pedidos grupales urgentes < 1h
  if (
    /\b(?:sin\s+sugerir\s+que\s+el\s+drive[\s-]*thru|without\s+suggesting\s+the\s+drive[\s-]*thru)\b/.test(normRule) ||
    (/\bno\s+es\s+posible\s+procesar\s+volumenes\s+grandes\b/.test(normRule) &&
      !/\b(?:ordenes\s+individuales|create_manager_callback|gerente\s+en\s+turno)\b/.test(normRule))
  ) {
    return true
  }

  // b.8 Duplicados de reglas ya blindadas determinísticamente en código
  if (
    dedupeKey === 'doubt:synonym_supreme_burrito_to_super' ||
    dedupeKey === 'cashier_takeover:25998fa69960' ||
    /^doubt:stt_collision_dos_nada:/.test(dedupeKey) ||
    /\b(?:supreme\s+burrito|burrito\s+supremo)\b[\s\S]{0,90}\bsuper\s+burrito\b/.test(normAll) ||
    /\b(?:dos|tres)\s+nada\b[\s\S]{0,90}\b(?:dos|tres)\s+de\s+asada\b/.test(normAll) ||
    ((itemKind === 'synonym_fix' || itemKind === 'stt_synonym') && /\b(?:ibt|ebete|ibiti)\b[\s\S]{0,60}\bebt\b/.test(normAll)) ||
    ((itemKind === 'synonym_fix' || itemKind === 'stt_synonym') && /\bpiedra\b[\s\S]{0,60}\b(?:pedido|order)\b/.test(normAll)) ||
    (/\bsolicita\s+hablar\s+con\s+un\s+trabajador\b/.test(normTrigger) &&
      /\bno\s+puede\s+transferir\s+llamadas\s+telefonicas\b/.test(normRule)) ||
    /\bvalidacion\s+de\s+ticket\s+sin\s+datos\s+personales\b|\bcuestiona\s+por\s+que\s+se\s+piden\s+datos\s+personales\s+para\s+validar\s+un\s+ticket\b/.test(
      normAll
    ) ||
    /\bbucle\s+de\s+alucinacion\s+sobre\s+el\s+dia\s+de\s+la\s+semana\b|\bcuestiona\s+el\s+dia\s+de\s+la\s+semana\b/.test(
      normAll
    ) ||
    (/\bllamadas?\s+cortadas?\b/.test(normTrigger) && /\b(?:sistema\s+es\s+automatizado|fallas?\s+tecnicas?)\b/.test(normRule)) ||
    (/\b(?:cliente\s+solicita\s+delivery\s+telefonico|por\s+que\s+no\s+tomas?\s+ordenes\s+por\s+telefono)\b/.test(
      normTrigger
    ) &&
      /\b(?:no\s+toma\s+ordenes\s+por\s+telefono|exclusivamente\s+para\s+informacion)\b/.test(normRule)) ||
    (/\botras\s+sucursales\s+con\s+drive[\s-]*thru\b/.test(normTrigger) &&
      /\bprocedimiento\s+de\s+cancelacion\b/.test(normTrigger))
  ) {
    return true
  }

  // b.9 Robocalls / spam / telemarketing financiero o comercial
  if (
    /\b(?:reduce\s+the\s+interest|accruing\s+on\s+your\s+balance|resolution\s+specialist|press\s+2\s+to\s+speak|debt\s+relief|telemarketing|robocall|spam\/telemarketing|llamadas?\s+de\s+spam|auto\s+warranty|extended\s+warranty|social\s+security\s+number|merchant\s+cash\s+advance)\b/.test(
      normAll
    )
  ) {
    return true
  }

  // b.10 Prohibición sagrada: cobrar, procesar pagos o tomar órdenes/pedidos por teléfono o voz (en vez de tacosgavilan.com / mostrador)
  if (
    /\b(?:procesar\s+el\s+pago[^.!?]{0,60}por\s+telefono|cobrar[^.!?]{0,40}por\s+telefono|pago\s+(?:de\s+(?:los\s+)?articulos?\s+extra\s+)?por\s+telefono|tomar\s+(?:la\s+)?tarjeta\s+por\s+telefono|toma\s+de\s+pedidos?\s+por\s+voz|iniciar\s+el\s+flujo\s+de\s+toma\s+de\s+pedidos?|intentar\s+tomar\s+el\s+pedido|tomar\s+el\s+pedido\s+(?:o|en\s+lugar|para\s+recoger)|en\s+lugar\s+de\s+(?:redirigir|enviar\s+al\s+cliente)\s+a\s+la\s+(?:pagina\s+)?web|process\s+(?:the\s+)?payment[^.!?]{0,50}(?:by|over\s+the)\s+phone|take\s+(?:orders?|payments?|the\s+pickup\s+order)\s+(?:over\s+the\s+phone|by\s+voice)|voice\s+order\s+flow)\b/.test(
      normRule
    )
  ) {
    return true
  }

  // b.11 Prohibición de enviar al cliente al teléfono de la misma tienda o a un correo de soporte genérico inexistente (en vez de recado al gerente)
  if (
    /\b(?:proporcionar\s+el\s+numero\s+de\s+telefono\s+de\s+la\s+sucursal|dar\s+el\s+numero\s+de\s+(?:la\s+)?sucursal|correo\s+de\s+(?:soporte|contacto)|provide\s+the\s+store(?:'s)?\s+phone\s+number|support\s+email)\b/.test(
      normRule
    )
  ) {
    return true
  }

  // b.12 Prohibición absoluta de transferencias en vivo (sucursal/gerente/empleado/celular), descuentos por volumen afirmativos, pasteles o prometer reembolsos
  const hasAffirmativeLiveTransfer =
    /(?<!\bno\s+(?:se\s+pueden\s+|se\s+puede\s+|podemos\s+|puede\s+|puedes\s+|debe\s+)?)\b(?:(?:ofrecer|intentar|debe)\s+)?(?:transferir|desviar|conectar)\s+(?:la\s+llamada\s+)?(?:inmediatamente\s+)?(?:a\s+(?:un\s+|una\s+|el\s+|la\s+)?(?:gerente|manager|supervisor|representante|empleado|sucursal|tienda|celular|telefono\s+personal)|al\s+(?:gerente|manager|supervisor|celular|telefono\s+personal))\b/.test(
      normRule
    ) ||
    /(?<!\b(?:not|never|cannot|can't|don't)\s+)\btransfer\s+(?:the\s+)?call\s+to\s+(?:a\s+|the\s+)?(?:manager|store|branch|employee|representative|supervisor|cell|personal\s+phone)\b/.test(
      normRule
    ) ||
    /\bencargado\s+de\s+catering\b/.test(normRule)
  const hasAffirmativeForbiddenOffer =
    (/\bdescuento(?:s)?\s+por\s+volumen\b/.test(normRule) &&
      !/\b(?:no\s+(?:manejamos|ofrecemos|hacemos|damos|hay|existen|aplican)|sin|do\s+not\s+offer|no\s+volume\s+discounts?)\b[^.!?]{0,35}\bdescuento(?:s)?\s+por\s+volumen\b/.test(
        normRule
      )) ||
    (/\bvender\s+pasteles\b/.test(normRule) && !/\bno\s+(?:vendemos|se\s+pueden\s+vender)\s+pasteles\b/.test(normRule)) ||
    /\b(?:prometer\s+(?:reembolso|reposicion)|promise\s+a\s+refund)\b/.test(normRule)
  if (hasAffirmativeLiveTransfer || hasAffirmativeForbiddenOffer) {
    return true
  }

  // b.13 Meta-propuestas de ingeniería de audio/DSP/VAD/DB o ruido STT irrelevante fuera del menú
  if (
    /\b(?:implementar\s+un\s+filtro\s+de\s+deteccion\s+de\s+silencio|esperar\s+a\s+que\s+el\s+cliente\s+termine\s+de\s+hablar|kore\s+debe\s+tener\s+una\s+base\s+de\s+datos|verificar\s+y\s+estandarizar[^.!?]{0,60}base\s+de\s+datos|palabra\s+aislada\s+que\s+no\s+es\s+una\s+despedida|paprika|my\s+tree|tua\s+orden)\b/.test(
      normAll
    )
  ) {
    return true
  }

  // b.14 Duplicados ya blindados en v13-v18 (bloqueo de idioma inglés, pregunta genérica sin regla)
  if (
    /\bwhy\s+i\s+speak\s+english\b/.test(normTrigger) ||
    (/^definir\s+criterio\s+oficial\s+de\s+respuesta\s+para:/.test(normRule) && normRule.length < 180)
  ) {
    return true
  }

  // b.15 Blindaje contra negaciones falsas de capacidades oficiales (Delivery Armor, Alerta Prioritaria al Gerente, Café de Olla, Burritos Mitad y Mitad, Horarios, Cierre tras "No, gracias / No, that was it") y meta-directivas NLU
  const isSttSynonymItem = itemKind === 'stt_synonym' || itemKind === 'synonym_fix'
  const normDoubt = stripDiacriticsLower(rawDoubt).replace(/\s+/g, ' ').trim()
  if (
    (/\b(?:doordash|uber\s*eats|grubhub|repartidor|driver|pickup|orden(?:es)?|delivery\s+armor|tableta\s+de\s+empaque|send_delivery_armor)\b/.test(normAll) &&
      /\b(?:no\s+tiene\s+acceso\s+a\s+la\s+orden|does\s+not\s+have\s+access\s+to\s+the\s+order|exclusivamente\s+a\s+traves\s+de\s+la\s+aplicacion|exclusively\s+through\s+the\s+app|no\s+(?:puede|es\s+posible|podemos)\s+(?:enviar|mandar|dejar|registrar|agregar)\s+(?:notas?|instrucciones?|condimentos?|avisos?)|cannot\s+send\s+(?:notes?|condiments?|instructions?)|exigir\s+(?:siempre\s+)?(?:el\s+)?codigo\s+de\s+(?:la\s+)?orden|sin\s+(?:el\s+)?codigo\s+de\s+(?:la\s+)?orden\s+no\s+(?:se\s+puede|debe|enviar)|order_code\s+(?:is\s+)?(?:mandatory|required))\b/.test(
        `${normRule} ${normDoubt}`
      )) ||
    (/\b(?:alerta\s+prioritaria(?:\s+al\s+gerente)?|priority\s+alert(?:\s+to\s+the\s+manager)?)\b/.test(normAll) &&
      /\b(?:alucin[oa]|hallucinat|invent[oa]|no\s+existe\s+(?:una\s+|la\s+)?alerta\s+prioritaria|funcion\s+inexistente)\b/.test(
        `${normRule} ${normDoubt}`
      ) &&
      /\bcreate_manager_callback\b/.test(normAll)) ||
    (/\b(?:no,\s*gracias|no\s+thank\s+you|no,\s*that\s+was\s+it|that\s+was\s+it|eso\s+es\s+todo)\b/.test(normAll) &&
      /\b(?:no\s+debe(?:s)?\s+(?:colgar|cerrar|finalizar|despedir)|cierre\s+prematuro|premature\s+(?:hangup|close)|do\s+not\s+end\s+the\s+call)\b/.test(
        `${normRule} ${normDoubt}`
      )) ||
    /\bno\s+(?:tenemos|manejamos|vendemos|hay|contamos\s+con)\s+cafe\s+de\s+(?:la\s+)?olla\b|\bdo\s+not\s+(?:have|carry|sell)\s+(?:cafe\s+de\s+olla|mexican\s+coffee)\b/.test(
      normRule
    ) ||
    /\bno\s+(?:se\s+puede|hacemos|manejamos|permitimos)[^.!?]{0,45}\bmitad\s+y\s+mitad\b|\bcannot\s+(?:do|make|split)[^.!?]{0,45}\bhalf\s+and\s+half\b/.test(
      normRule
    ) ||
    /\bno\s+(?:cuenta|contamos|tengo|tenemos)\s+con\s+(?:la\s+)?informacion\s+de\s+(?:los\s+)?horarios\b|\bdo(?:es)?\s+not\s+have\s+(?:store\s+)?hours\s+information\b/.test(
      normRule
    ) ||
    (!isSttSynonymItem &&
      /\b(?:configurar\s+(?:el\s+(?:nlu|sistema|motor\s+de\s+reconocimiento|motor\s+de\s+stt|modelo|prompt)|['"]?okay['"]?)|ajustar\s+el\s+(?:nlu|prompt|modelo)|entrenar\s+el\s+modelo|goodbye\s+intent|intent\s+detection)\b/.test(
        normAll
      ))
  ) {
    return true
  }

  // b.16 Prohibición de colgar automáticamente en acuses/agradecimientos ("Okay", "Gracias", "Thank you", "Okay, gracias", "solamente")
  if (
    /(?:evitando|sin\s+(?:necesidad\s+de\s+)?)\bpreguntar\s+si\s+(?:hay|necesita|te\s+puedo\s+ayudar\s+con)\s+algo\s+mas\b/.test(
      normRule
    ) ||
    /(?:['"]?(?:okay|ok|thank\s+you|gracias|muchas\s+gracias|okay,\s*gracias|solamente)['"]?)[^.!?]{0,75}(?:cierre\s+de\s+llamada|finalizar\s+la\s+(?:llamada|interaccion)|comandos?\s+de\s+cierre|senales?\s+de\s+cierre)/.test(
      normRule
    )
  ) {
    return true
  }

  // b.17 Prohibición de rechazar recados al gerente o inventar "opción de escalamiento" sin nombre/teléfono
  if (
    /\b(?:en\s+lugar\s+de\s+solicitar\s+datos\s+personales|sin\s+condicionar\s+la\s+atencion\s+a\s+la\s+entrega\s+de\s+datos\s+personales|tomara\s+el\s+mensaje\s+sin[^.!?]{0,40}datos\s+personales|opcion\s+de\s+escalamiento|ofrecer\s+la\s+direccion\s+o\s+sitio\s+web,?\s+en\s+lugar\s+de\s+solicitar\s+datos)\b/.test(
      normRule
    )
  ) {
    return true
  }

  // b.18 Prohibición de contradecir las herramientas en vivo de cocina (cambio de horario Toast, sucursal equivocada, Fiesta Platters)
  if (
    /\b(?:no\s+puedes?\s+modificar\s+la\s+fecha\s+(?:directamente|ni\s+la\s+hora)|no\s+puede\s+cambiar\s+la\s+hora\s+de\s+recoleccion|no\s+puede\s+coordinar\s+sucursal\s+equivocada|no\s+puede\s+personalizar\s+fiesta\s+platter)\b/.test(
      normRule
    )
  ) {
    return true
  }

  // b.19 Blindaje Forense v25:
  // - Bloquear propuestas que sugieran agregar comida/bebidas pagadas o cambiar tamaño (Regular->Super) vía Delivery Armor
  // - Bloquear anti-patrón de forzar "¿Te puedo ayudar con algo más?" tras "es todo" / cierre
  // - Bloquear quejas que pidan "intentar transferir la llamada"
  // - Bloquear en stt_synonym: groserías, órdenes de cerrar/colgar llamada, y falsas equivalencias conocidas (cheta->mulita, pasta->quitar carne)
  if (
    /\b(?:agregar|anadir|add)\s+(?:articulos?|sopes?|tacos?|burritos?|horchata|bebidas?|platillos?|comida)\s+a\s+una\s+orden\s+de\s+delivery\b/.test(
      normRule
    ) &&
    /\b(?:send_delivery_armor_order_note|herramienta\s+de\s+notas|en\s+lugar\s+de\s+(?:negar|rechazar))\b/.test(normRule)
  ) {
    return true
  }
  if (
    /\b(?:modificar|cambiar)\s+el\s+tamano\s+de\s+un\s+platillo\b/.test(normRule) &&
    /\b(?:herramienta\s+de\s+notas|send_delivery_armor_order_note|registrar\s+la\s+solicitud\s+en\s+lugar\s+de\s+rechazar)\b/.test(
      normRule
    )
  ) {
    return true
  }
  if (
    /\b(?:siempre\s+debes\s+preguntar|es\s+obligatorio\s+preguntar\s+siempre)[^.!?]{0,45}algo\s+mas\b/.test(normRule) ||
    /\ben\s+lugar\s+de\s+intentar\s+transferir(?:\s+la\s+llamada)?\b/.test(normAll) ||
    (/\btacos\s+gavilan\s+no\s+acepta(?:n)?\s+(?:tarjetas?\s+)?ebt\b|\bdo(?:es)?\s+not\s+accept\s+ebt\b/.test(normRule) &&
      !/\b(?:rialto|santa\s+ana)\b/.test(normRule))
  ) {
    return true
  }
  // b.20 Blindaje Forense v26 (auditoría 177 llamadas dic 3-7):
  // - Bloquear "24 horas" de anticipación para Fiesta Platters (regla oficial: 1 hora).
  // - Bloquear "taco de panza" (no existe en menú; igual que tripa/suadero/birria).
  // - Bloquear reglas que obliguen a dictar 10 dígitos en vez de confirmar Caller ID o que prohíban registrar recados SIN TICKET.
  // - Bloquear reglas que obliguen callback del gerente en consultas estándar de empleo.
  // - Bloquear reglas que prohíban usar validate_order_ticket en estatus de delivery o que sugieran modificar cocina en órdenes READY/PACKED_AND_SEALED.
  // - Bloquear reglas que exijan preguntar "¿algo más?" después de una despedida explícita.
  if (
    (/\b(?:fiesta\s+platters?|party\s+trays?|charolas?|catering)\b/.test(normAll) &&
      /\b(?:24\s*(?:horas?|hrs?|hours?)|veinticuatro\s+horas)\b/.test(normRule)) ||
    /\b(?:tacos?\s+de\s+panza|carne\s+de\s+panza)\b/.test(normRule) ||
    /\bsin\s+el\s+(?:ticket\s+|numero\s+de\s+ticket\s+)?no\s+es\s+posible\s+(?:procesar|registrar|levantar|enviar)\b/.test(normRule) ||
    (/\b(?:dictar|pedir|solicitar|exigir)\b[^.!?]{0,40}\b(?:10\s+digitos|numero\s+completo)\b/.test(normRule) &&
      /\b(?:siempre|obligatorio|en\s+lugar\s+de\s+(?:usar|confirmar)\s+(?:el\s+)?caller\s+id|sin\s+usar\s+caller\s+id)\b/.test(normRule)) ||
    (/\b(?:empleo|trabajo|vacantes?|solicitud\s+de\s+empleo|job\s+application|hiring)\b/.test(normAll) &&
      /\b(?:siempre\s+(?:registrar|crear|ofrecer)|obligatorio)\b[^.!?]{0,50}\b(?:create_manager_callback|callback|recado\s+al\s+gerente)\b/.test(normRule)) ||
    (/\bvalidate_order_ticket\b/.test(normRule) && /\b(?:no\s+us(?:ar|es)|prohibido\s+usar|evita\s+usar)\b/.test(normRule)) ||
    (/\b(?:packed_and_sealed|ya\s+empacada|ya\s+sellada|ready)\b/.test(normRule) &&
      /\b(?:permitir|si\s+se\s+puede|modificar\s+ingredientes\s+de\s+cocina)\b/.test(normRule))
  ) {
    return true
  }

  if (isSttSynonymItem) {
    if (
      /\b(?:shit|fuck|fucking|bitch|asshole|mierda|chinga|chingada|puta|verga|pendej[oa])\b/.test(normAll) ||
      /\b(?:finalizar\s+(?:la\s+)?llamada|cerrar\s+(?:la\s+)?llamada|procede\s+a\s+cerrar|colgar\s+(?:la\s+)?llamada|end_call|hang\s+up)\b/.test(
        normRule
      ) ||
      (/\b(?:birria|menudo|pozole|churros?|suadero|tripa|panza|pastel(?:es)?\s+de\s+cumpleanos)\b/.test(normRule) &&
        !/\b(?:no\s+(?:manejamos|vendemos|tenemos|ofrecemos|servimos|hay)|ya\s+no|descontinuad|do\s+not\s+(?:carry|sell|serve)|dont\s+(?:carry|sell|serve)|no\s+longer)\b/.test(normRule)) ||
      (/\bcheta\b/.test(normAll) && /\bmulita\b/.test(normRule)) ||
      (/\bpasta\b/.test(normAll) && !/\bpastor\b/.test(normRule)) ||
      (/\bno\s+esta\s+todo\b/.test(normAll) && /\bes\s+todo\b/.test(normRule))
    ) {
      return true
    }
  }

  // b.21 Blindaje Forense v27 (auditoría 1,324 carros #6 LA Central):
  // - Bloquear meta-notas de "no muestra anomalía compleja que requiera regla", ofertas de artículos inexistentes
  //   (churros, suadero, tripa, Dr Pepper, Pepsi), tamaño Regular/Super en Champurrado o Tacos,
  //   leer total en dólares en el poste Drive-Thru, o poner verdura/salsa adentro por defecto.
  if (
    /\bno\s+muestra\s+una\s+resolucion\s+de\s+anomalia\s+compleja\b/.test(normAll) ||
    /\b(?:con\s+gusto\s+agrego\s+los\s+churros|churros\s+son\s+un\s+postre|tacos?\s+o\s+burritos?\s+con\s+[^.!?]{0,30}suadero)\b/.test(
      normRule
    ) ||
    (/\bchampurrado\b/.test(normAll) && /\btamano\s+regular\s+o\s+super\b/.test(normRule)) ||
    (/\btacos?\b/.test(normAll) && /\bprefiere\s+(?:el\s+)?tamano\s+regular\s+o\s+super\b/.test(normRule)) ||
    /\btu\s+total\s+en\s+tacos\s+gavilan\s+es\s+de\s+\$?0\.00\b/.test(normRule) ||
    // Prohibición de jerga interna "papelito" de cara al cliente (permitida solo en meta-reglas de prohibición)
    (/\bpapelitos?\b/.test(normRule) &&
      !/\b(?:prohibido|jamas|nunca|evita(?:r)?|no\s+(?:usar|uses|decir|digas|mencionar|menciones)|never\s+(?:use|say|mention)|do\s+not\s+(?:use|say|mention)|jerga\s+interna|internal\s+jargon)\b/.test(
        normRule
      )) ||
    // Prohibición de negar la lechuga de cortesía $0.00 cuando el cliente la pide
    /(?<!\b(?:no|nunca|jamas|sin|prohibido|never|not|dont|without)(?:\s+(?:ever|jamas|nunca))?\s+)\b(?:negar|niega|niegues|refus(?:e|ing)|deny(?:ing)?)\b[^.!?]{0,65}\b(?:lechugas?|lettuce)\b/.test(
      normRule
    ) ||
    /\b(?:no|nunca|jamas|prohibido|never|do\s+not|dont|cannot|cant)\s+(?:se\s+|ever\s+)?(?:da|dar|otorgar?|permite|permitir|agrega|agregar|poner|ponemos|give|add|allow|grant)\b[^.!?]{0,65}\b(?:lechugas?|lettuce)\b/.test(
      normRule
    )
  ) {
    return true
  }

  return false
}

export interface LearningAutopilotDecision {
  decision: 'auto_apply' | 'reject' | 'needs_owner_input'
  promotedItemKind: string
  reason: string
}

const HIGH_RISK_OWNER_ONLY_POLICY_RE =
  /\b(?:nuevo\s+descuento|descuento\s+especial|(?:otorgar|dar|aplicar)\s+(?:\d+\s*%\s+de\s+)?descuentos?|cambiar\s+(?:el\s+)?precio|nuevo\s+precio|modificar\s+precios?|nuevo\s+horario\s+oficial|abrir\s+(?:mas\s+temprano|mas\s+tarde)|cerrar\s+(?:mas\s+temprano|mas\s+tarde)|aceptar\s+ebt\s+en\s+(?:rialto|santa\s+ana|drive[\s-]*thru)|vender\s+nuevo\s+producto|reembolsos?\s+automaticos?|new\s+discount|(?:grant|give|apply)\s+(?:a\s+)?(?:\d+\s*%\s+)?discounts?|automatic\s+refunds?|change\s+prices?|accept\s+ebt\s+at\s+(?:rialto|santa\s+ana|drive[\s-]*thru))\b/

const VALID_MENU_OR_OPS_INTENDED_TERM_RE =
  /\b(?:tacos?\s+gavilan|taco|burrito|quesadilla|mulita|torta|sope|nacho|plato|plate|flan|cheesecake|horchata|jamaica|tamarindo|pina|pineapple|limonada|lemonade|champurrado|cafe|coffee|agua|soda|coca|coke|asada|pastor|adobada|pollo|chicken|cabeza|lengua|buche|chorizo|carnitas|milanesa|cubana|frijol|beans|arroz|rice|salsa|cebolla|cilantro|lechuga|lettuce|ensalada|salad|guacamole|crema|queso|cotija|fresco|monterey|ebt|calfresh|drive[\s-]*thru|doordash|uber|grubhub|toast|fiesta|platter|catering|pickup|delivery|regular|super|mediana|grande|galon|desayuno|breakfast|huevo|egg|thanksgiving|navidad|christmas|gerente|ticket|recibo|horario|central|washington|vernon|slauson|broadway)\b/

function extractSttIntendedTarget(rawRuleEs: string, rawRuleEn: string): string {
  const candidates = [rawRuleEs, rawRuleEn].filter(Boolean)
  for (const text of candidates) {
    const mEs = text.match(/(?:interpr[eé]talo|interpretar(?:lo)?|enti[eé]ndelo|trad[uú]celo)\s+como\s+['"“]?([^'"”.;,!?\n]{2,60})/i)
    if (mEs?.[1]) return stripDiacriticsLower(mEs[1]).replace(/\s+/g, ' ').trim()
    const mEqEs = text.match(/(?:equivale\s+a|corresponde\s+a|significa)\s+['"“]?([^'"”.;,!?\n]{2,60})/i)
    if (mEqEs?.[1]) return stripDiacriticsLower(mEqEs[1]).replace(/\s+/g, ' ').trim()
    const mEn = text.match(/(?:interpret(?:\s+it)?|understand(?:\s+it)?|map(?:\s+it)?)\s+(?:as|to)\s+['"“]?([^'"”.;,!?\n]{2,60})/i)
    if (mEn?.[1]) return stripDiacriticsLower(mEn[1]).replace(/\s+/g, ' ').trim()
    const mEqEn = text.match(/(?:means|equals|refers\s+to)\s+['"“]?([^'"”.;,!?\n]{2,60})/i)
    if (mEqEn?.[1]) return stripDiacriticsLower(mEqEn[1]).replace(/\s+/g, ' ').trim()
    const mArrow = text.match(/(?:->|=>|→)\s*['"“]?([^'"”.;,!?\n]{2,60})/)
    if (mArrow?.[1]) return stripDiacriticsLower(mArrow[1]).replace(/\s+/g, ' ').trim()
  }
  return ''
}

/**
 * Autopiloto Blindado (*Guarded Autopilot*) compartido entre Teléfono y Drive-Thru (v23):
 * - Descarta automáticamente spam, robocalls, ruido STT, meta-notas de ingeniería y propuestas que contradigan políticas oficiales.
 * - Auto-aplica (`auto_apply`) SOLO: manual_owner, telemetría (`latency_insight` / `audio_prewarm`), reglas deterministas `rule:*`
 *   y sinónimos STT seguros del menú/operación (`stt_synonym` / `synonym_fix`).
 * - Toda duda o regla nueva generada por LLM (`doubt:llm_phone:*`, `doubt:llm:*`, o `itemKind === 'doubt_for_owner'`) nace en
 *   `needs_owner_input` para aprobación explícita del dueño en `/admin/llamadas` — garantizando aprendizaje continuo sin envenenar producción.
 */
export function evaluateLearningAutopilotDecision(
  candidate: KoreCandidateQualityInput | null | undefined
): LearningAutopilotDecision {
  const itemKind = String(candidate?.itemKind ?? candidate?.item_kind ?? 'doubt_for_owner').trim()
  if (!candidate) {
    return { decision: 'reject', promotedItemKind: itemKind, reason: 'empty_candidate' }
  }
  const sourceType = String(candidate.sourceType ?? candidate.source_type ?? '').trim()
  const dedupeKey = String(candidate.dedupeKey ?? candidate.dedupe_key ?? '').trim()
  if (sourceType === 'manual_owner' || sourceType === 'manual') {
    return { decision: 'auto_apply', promotedItemKind: itemKind, reason: 'manual_owner' }
  }
  const isOwnerReviewMandatoryKey = /^(?:cashier_takeover:|shadow_distill:|shadow_corpus:)/.test(dedupeKey)
  if (!isOwnerReviewMandatoryKey && (itemKind === 'latency_insight' || itemKind === 'audio_prewarm')) {
    return { decision: 'auto_apply', promotedItemKind: itemKind, reason: 'telemetry_or_cache' }
  }
  if (shouldRejectCandidateLearningFinding(candidate)) {
    return { decision: 'reject', promotedItemKind: itemKind, reason: 'rejected_by_safety_guard' }
  }

  const rawRuleEs = String(candidate.proposedRuleEs ?? candidate.proposed_rule_es ?? '').trim()
  const rawRuleEn = String(candidate.proposedRuleEn ?? candidate.proposed_rule_en ?? '').trim()
  const rawTrigger = String(candidate.questionOrTrigger ?? candidate.question_or_trigger ?? '').trim()
  const normRule = stripDiacriticsLower(`${rawRuleEs} ${rawRuleEn}`).replace(/\s+/g, ' ').trim()
  const normAll = stripDiacriticsLower(`${rawTrigger} ${rawRuleEs} ${rawRuleEn}`).replace(/\s+/g, ' ').trim()

  // Intervenciones de cajera (`cashier_takeover:*`) y destilación de corpus HME (`shadow_distill:*` / `shadow_corpus:*`):
  // JAMÁS auto-aplicar ni descartar por el parser estricto de `stt_synonym`; siempre enrutar a revisión explícita del dueño (`needs_owner_input`).
  if (isOwnerReviewMandatoryKey) {
    if (rawRuleEs.length < 20) {
      return { decision: 'reject', promotedItemKind: itemKind, reason: 'vague_without_actionable_rule' }
    }
    const promotedKind =
      itemKind === 'synonym_fix'
        ? 'synonym_fix'
        : itemKind === 'learned_rule'
          ? 'learned_rule'
          : 'doubt_for_owner'
    const reason = HIGH_RISK_OWNER_ONLY_POLICY_RE.test(normRule)
      ? 'high_risk_owner_policy'
      : /^cashier_takeover:/.test(dedupeKey)
        ? 'cashier_takeover_requires_owner_review'
        : 'shadow_distill_requires_owner_review'
    return { decision: 'needs_owner_input', promotedItemKind: promotedKind, reason }
  }

  // Políticas estratégicas/financieras (`HIGH_RISK_OWNER_ONLY_POLICY_RE`): SIEMPRE exigen revisión del dueño,
  // incluso si el candidato trae prefijo `rule:*` o `stt_synonym` (`[P1-4]`).
  if (HIGH_RISK_OWNER_ONLY_POLICY_RE.test(normRule)) {
    if (rawRuleEs.length < 20) {
      return { decision: 'reject', promotedItemKind: itemKind, reason: 'vague_without_actionable_rule' }
    }
    return {
      decision: 'needs_owner_input',
      promotedItemKind: itemKind === 'learned_rule' ? 'learned_rule' : 'doubt_for_owner',
      reason: 'high_risk_owner_policy'
    }
  }

  // Sinónimos fonéticos STT (v25):
  // 1) Validar ÚNICAMENTE el término destino aislado (nunca el trigger donde podría haber palabras sueltas como "huevo").
  // 2) Exigir evidenceCount >= 2 para auto-aplicar; una sola ocurrencia aislada pasa a revisión del dueño (needs_owner_input).
  if (itemKind === 'stt_synonym' || itemKind === 'synonym_fix') {
    const targetTerm = extractSttIntendedTarget(rawRuleEs, rawRuleEn)
    const evidenceCount = Math.max(1, Number(candidate.evidenceCount ?? candidate.evidence_count ?? 1))
    if (rawRuleEs.length < 18 || !targetTerm || !VALID_MENU_OR_OPS_INTENDED_TERM_RE.test(targetTerm)) {
      return { decision: 'reject', promotedItemKind: itemKind, reason: 'non_domain_stt_noise' }
    }
    if (evidenceCount < 2) {
      return { decision: 'needs_owner_input', promotedItemKind: itemKind, reason: 'single_occurrence_stt_requires_review' }
    }
    // Seguridad P0 (2026-12-29): cero auto-promoción sin pruebas de regresión golden-set (gated self-learning).
    return { decision: 'needs_owner_input', promotedItemKind: itemKind, reason: 'stt_synonym_requires_regression_gate' }
  }

  // Seguridad P0 (2026-12-29): incluso prefijos `rule:*` requieren revisión del dueño / compuerta de regresión antes de inyectarse al prompt vivo.
  if (/^rule:/.test(dedupeKey)) {
    return { decision: 'needs_owner_input', promotedItemKind: 'learned_rule', reason: 'rule_requires_regression_and_owner_gate' }
  }

  // Descartar dudas vagas sin una regla operativa accionable (para nunca llenar la bandeja con basura)
  if (rawRuleEs.length < 28) {
    return { decision: 'reject', promotedItemKind: itemKind, reason: 'vague_without_actionable_rule' }
  }

  // Cambios estratégicos/financieros, intervenciones de cajera (`cashier_takeover:*`), destilación de corpus (`shadow_corpus:*`)
  // o cualquier propuesta LLM no determinista -> SIEMPRE revisión del dueño (`needs_owner_input`, jamás `auto_apply`).
  if (
    HIGH_RISK_OWNER_ONLY_POLICY_RE.test(normRule) ||
    /^(?:doubt:llm|cashier_takeover:|shadow_distill:|shadow_corpus:)/.test(dedupeKey) ||
    itemKind === 'doubt_for_owner' ||
    !/^rule:/.test(dedupeKey)
  ) {
    return {
      decision: 'needs_owner_input',
      promotedItemKind: itemKind === 'learned_rule' ? 'learned_rule' : 'doubt_for_owner',
      reason: HIGH_RISK_OWNER_ONLY_POLICY_RE.test(normRule)
        ? 'high_risk_owner_policy'
        : /^cashier_takeover:/.test(dedupeKey)
          ? 'cashier_takeover_requires_owner_review'
          : 'llm_doubt_requires_owner_review'
    }
  }

  return { decision: 'auto_apply', promotedItemKind: itemKind, reason: 'safe_operational_autopilot' }
}
