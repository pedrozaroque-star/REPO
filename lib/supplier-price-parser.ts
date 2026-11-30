/**
 * @module lib/supplier-price-parser
 * @description Motor universal de análisis e ingesta de listas de precios y tablas de proveedores.
 *   Soporta pegado directo de portapapeles (texto tabulado / HTML de Viele & Sons Order Entry),
 *   archivos CSV, TSV y formatos estructurados de proveedores (Sysco, US Foods, Restaurant Depot).
 *
 * @businessRules
 *   - Auto-detecta delimitadores: tabulador (\t), coma (,), punto y coma (;), pipe (|).
 *   - Limpia caracteres monetarios ($ USD, comas de miles) y espacios irregulares.
 *   - Reconoce variaciones de nombres de columnas en inglés y español.
 *   - Extrae el SKU del proveedor, descripción, unidad de empaque y precio por caja.
 *   - Calcula el costo unitario base dividiendo el precio de caja entre la cantidad de empaque.
 *
 * @dataFlow
 *   Entrada: Texto plano o tabla HTML copiada del navegador / CSV
 *   Salida: ParsedSupplierItem[] normalizado para el comparador de precios y el radar de inflación.
 *
 * @notes
 *   - Diseñado específicamente para resolver la falta de precios en el CSV de Viele & Sons,
 *     permitiendo capturar en 0.1s la tabla visible de shop.vieleandsons.com/orderentry/.
 *   - [2026-11-20] FIX CRÍTICO: Excluidos descriptores fraccionales (`1/2 Size`, `1/3 Pan`, `1/4`, `1/6`, `1/9`, `2/3`)
 *     en `inferPackQuantity` para evitar inflación `50x` cuando el conteo real viene en `"100 count"` / `"200 count"`.
 *   - [2026-11-23] Corregida precedencia en `inferPackQuantity`: búsqueda exacta por SKU en `VIELE_CATALOG_87` y
 *     `KNOWN_SKU_PACK_MAP` + `bareSlashMatch` (`10/100`, `20/250`) ANTES de `countMatch` y `csMatch` (`10CS`/`20CS`),
 *     eliminando los errores `100x–1000x` en `6STIR`, `PFLAVI`, `PFMEVI`, `PFXLVI`, `PFLAVIBLK`, `LDGLGE`, `TSCO` y
 *     corrigiendo `EL4OZ` a `1000` (paridad 87/87 = 100% con `viele-catalog-87.ts`).
 *   - [2026-11-30] Hardening Wave 2: `countMatch`/`slashCaseMatch` antes de `bottleMatch`, exclusión explícita de
 *     `Fits 12/16 oz`, soporte plural `gallons`, `Number.isFinite` en `cleanPriceNumber`, validación estricta de celda
 *     monetaria `/^\$?[\d,]+(?:\.\d{1,4})?$/` excluyendo SKU/índice en fallbacks de precio `0`, split CSV preservando
 *     celdas vacías `,,`, y Strategy 3 (`parseKnownMasterItems`) cortando DESPUÉS del SKU con centavos `\.\d{2}` +
 *     cobertura de `KNOWN_SKU_PACK_MAP`.
 */

import { VIELE_CATALOG_87 } from './seeds/viele-catalog-87'

export interface ParsedSupplierItem {
  rawLineIndex: number
  supplierSku: string
  description: string
  packUnit: string
  packQuantity: number
  casePrice: number
  comment?: string
}

export interface ParseResult {
  success: boolean
  totalParsed: number
  items: ParsedSupplierItem[]
  errors: string[]
  detectedFormat: 'vertical_web_table' | 'tab_separated_table' | 'csv' | 'custom_text' | 'unknown'
}

/**
 * Limpia y convierte un string de precio a número (ej. "$118.32" -> 118.32)
 */
export function cleanPriceNumber(val: any): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0
  if (!val) return 0
  const str = String(val).replace(/[$€£\s,]/g, '').trim()
  const num = parseFloat(str)
  return Number.isFinite(num) ? num : 0
}

/**
 * Regex estricto para validar celdas de precio/moneda y evitar que SKUs alfanuméricos ("412W")
 * o texto descriptivo sean interpretados como precio por parseFloat.
 */
const STRICT_PRICE_CELL_REGEX = /^\$?[\d,]+(?:\.\d{1,4})?$/

function isStrictPriceCell(val?: string): boolean {
  if (!val) return false
  return STRICT_PRICE_CELL_REGEX.test(val.trim())
}

/**
 * Divide una línea CSV respetando comillas RFC-4180 y preservando celdas vacías (`,,`)
 * para que las columnas nunca se desplacen hacia la izquierda.
 */
function splitCsvLine(line: string): string[] {
  const cols: string[] = []
  let current = ''
  let inQuotes = false

  for (let idx = 0; idx < line.length; idx++) {
    const ch = line[idx]
    if (ch === '"') {
      if (inQuotes && line[idx + 1] === '"') {
        current += '"'
        idx++
      } else {
        inQuotes = !inQuotes
      }
    } else if (ch === ',' && !inQuotes) {
      cols.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  cols.push(current.trim())
  return cols
}

/**
 * Verifica si un string es numérico
 */
function isNumeric(val: string): boolean {
  if (!val) return false
  return /^-?\d+(?:\.\d+)?$/.test(val.replace(/[\$,]/g, '').trim())
}

/**
 * Verifica si un string es un número entero positivo
 */
function isInteger(val: string): boolean {
  if (!val) return false
  return /^\d+$/.test(val.trim())
}

/**
 * Verifica si un string representa una unidad de empaque común
 */
function isUnitToken(val: string): boolean {
  if (!val) return false
  const v = val.trim().toUpperCase()
  return /^(?:EACH|EA|CS|\d+CS|PAIL|PKG|BOX|BAG|ROLL|CASE|BOTTLE|TUB|CAN|JUG|GAL|LB|OZ|CT|\d+\/\d+\s*(?:COUNT|CT|CS|PK|PZA)|\d+\s*(?:COUNT|CT|PCS|PZA))$/i.test(v)
}

/**
 * Verifica si un string puede ser un SKU válido y no una palabra común o botón
 */
function isPotentialSku(val: string): boolean {
  if (!val) return false
  const v = val.trim()
  if (v.length < 2 || v.length > 25) return false
  if (/\s{2,}/.test(v)) return false

  const forbiddenWords = [
    'ITEM', 'CODE', 'DESCRIPTION', 'QTY', 'UNIT', 'PRICE', 'EXT', 'AMT',
    'COMMENT', 'SEARCH', 'ACCEPT', 'CANCEL', 'RENUMBER', 'TOTAL', 'SHOP',
    'HOME', 'ABOUT', 'CONTACT', 'ORDER', 'GUIDE', 'ENTRY', 'SPECIAL', 'PRINT',
    'USER', 'CART', 'ACCOUNT', 'CLEAR', 'CHECKOUT', 'ITEMS', 'WHEN', 'YOU',
    'HAVE', 'NOTE', 'THAT', 'EMAIL', 'FIND', 'EXPRESS', 'WELCOME', 'SIGN',
    'TERMS', 'PRIVACY', 'POLICY', 'OFFICE', 'LOCATION', 'COPYRIGHT'
  ]

  if (forbiddenWords.includes(v.toUpperCase())) return false
  // Alfanumérico con guiones o barras
  return /^[A-Z0-9][A-Z0-9\-\.\/]{1,20}$/i.test(v)
}

/**
 * Limpia comentarios que puedan contener palabras de botones o footer
 */
function cleanCommentText(rawComment?: string): string {
  if (!rawComment) return ''
  const c = rawComment.trim()
  const lower = c.toLowerCase()
  if (
    lower.includes('renumber') ||
    lower.includes('clear all') ||
    lower.includes('checkout') ||
    lower.includes('viele & sons') ||
    lower.includes('copyright') ||
    lower.includes('update to shopping')
  ) {
    return ''
  }
  return c
}

const KNOWN_SKU_PACK_MAP: Record<string, number> = {
  EP9PR: 500,
  EL4OZ: 1000,
  EL4LID: 1000,
  KDL76PP: 1000,
  ELDP32: 500,
  ELDP24: 500,
  ELDP16: 1000,
  ELDP22: 1000,
  '1175YLPR': 1800,
  '117SYLPR': 1800,
  '12PR': 1000,
  '108SPOON': 144,
  '10SPOON': 144,
  '10WRTO': 12000,
  '6STIR': 10000,
  '2BT1000': 12,
  '2611000': 12,
  '2HOHA': 300,
  '2HOMA': 300,
  '4HOHADO': 250,
  '4HOMA': 300,
  '44OZ': 1000,
  PFLAVI: 1000,
  PFMEVI: 1000,
  PFSMVI: 1000,
  PFXLVI: 1000,
  PFLAVIBLK: 1000,
  PFXLVIBLK: 1000,
  EF4CLEA: 4,
  BDRPE: 5,
  LDGLGE: 5000,
  TSCO: 5000,
}

/**
 * Intenta inferir la cantidad de piezas por caja a partir del SKU maestro, texto de la unidad o descripción
 * Ej: "1000 count", "12/1000 count", "24/300 count", "4/1 gal", "5 gal BIB", "10/100", "20/250".
 * Ignora fracciones culinarias/dimensiones como "1/2 Size", "1/3 Pan", "1/4", "1/6", "1/9", "2/3", "8-1/2".
 */
export function inferPackQuantity(unitStr: string, descStr?: string, skuStr?: string): number {
  // 0. Prioridad absoluta: SKU exacto en catálogo maestro oficial de Viele & Sons o mapa conocido
  if (skuStr) {
    const cleanSku = skuStr.trim().toUpperCase()
    const catMatch = VIELE_CATALOG_87.find(c => c.sku.toUpperCase() === cleanSku)
    if (catMatch && catMatch.packQuantity > 0) {
      return catMatch.packQuantity
    }
    if (cleanSku in KNOWN_SKU_PACK_MAP) {
      return KNOWN_SKU_PACK_MAP[cleanSku]
    }
  }

  let combined = `${unitStr || ''} ${descStr || ''}`.toLowerCase().trim()
  // Limpiar comas en números de miles como 2,500
  combined = combined.replace(/(\d+),(\d{3})\b/g, '$1$2')

  // Eliminar descriptores de compatibilidad ("Fits 12/16 oz") y fracciones de charolas/insertos/pliegues/pulgadas
  const sanitizedForPacks = combined
    .replace(/\bfits\s+\d+(?:\s*(?:\/|-|to|&)\s*\d+)*\s*(?:oz|fl\.?\s*oz|ounce|ounces)?\b/gi, ' ')
    .replace(/\b\d+\s*-\s*\d+\s*\/\s*\d+\b/gi, ' ')
    .replace(/\b(?:1\s*\/\s*(?:2|3|4|6|8|9|12|16)|2\s*\/\s*3|3\s*\/\s*(?:4|8))\s*(?:size|pan|pans|lid|lids|hotel|insert|inserts|deep|shallow|medium|fold|folded|in\.?|inch(?:es)?|")?(?!\s*(?:gal|gallons?|galones?|oz|fl\.?\s*oz|ounce|ounces|lb|lbs|count|ct|cs|pk|pza|pzas|pcs)\b)/gi, ' ')
    .replace(/\b\d+\s*\/\s*\d+\s*(?:size|pan|pans|lid|lids|hotel|insert|inserts|deep|shallow|medium|fold|folded|in\.?|inch(?:es)?|")/gi, ' ')

  // 1. Sub-empaque explícito con unidad de conteo/volumen: 12/1000 count, 4/1 gal, 4/1 gallons, 24/300 count, 6/500 count
  const explicitSlashMatch = sanitizedForPacks.match(/(\d+)\s*\/\s*(\d+)\s*(?:count|ct|cs|pk|pza|pzas|pcs|pieces|gal|gallons?|galones?|rolls|sheets|gloves|napkins|bags|totes)\b/i)
  if (explicitSlashMatch) {
    const p1 = parseInt(explicitSlashMatch[1], 10)
    const p2 = parseInt(explicitSlashMatch[2], 10)
    if (!isNaN(p1) && !isNaN(p2) && p1 > 0 && p2 > 0) {
      return p1 * p2
    }
  }

  // 2. Conteo explícito con diagonal de caja/empaque ("2500/cs", "500/cs", "12/box") o palabra de conteo
  //    ("1000 count", "1000 ct", "1000 pcs") ANTES de bottleMatch para que tapas/vasos jamás se lean por sus oz.
  //    NOTA: Excluye "10CS"/"20CS" sin diagonal para que jamás eclipse sub-empaques ni SKUs maestros.
  const slashCaseMatch = sanitizedForPacks.match(/(?:^|[^\d/])(\d+)\s*\/\s*(?:cs|case|box)\b/i)
  if (slashCaseMatch) {
    const p = parseInt(slashCaseMatch[1], 10)
    if (!isNaN(p) && p > 0) return p
  }

  const countMatch = sanitizedForPacks.match(/(?:^|[^\d/])(\d+)\s*(?:\/)?\s*(?:count|ct|pcs|pieces|pza|pzas|sheets|gloves|napkins|bags|rolls)\b/i)
  if (countMatch) {
    const p = parseInt(countMatch[1], 10)
    if (!isNaN(p) && p > 0) return p
  }

  // 3. Formato tipo botellas / líquidos: 12/32 OZ -> 12 unidades (excluyendo explícitamente "fits 12/16 oz")
  const bottleMatch = sanitizedForPacks.match(/(?<!\bfits\s+)(\d+)\s*\/\s*(\d+)\s*(?:oz|fl\.?\s*oz|ounce|ounces|lb|lbs)\b/i)
  if (bottleMatch) {
    const p1 = parseInt(bottleMatch[1], 10)
    if (!isNaN(p1) && p1 > 0) return p1
  }

  // 3b. Latas institucionales foodservice (#10 Cans / #5 Cans): "6/#10 Cans", "6/#10" -> 6 latas
  const numberCanMatch = sanitizedForPacks.match(/(\d+)\s*\/\s*#\s*\d+\b/i)
  if (numberCanMatch) {
    const p1 = parseInt(numberCanMatch[1], 10)
    if (!isNaN(p1) && p1 > 0) return p1
  }

  // 4. Sub-empaque sin palabra "count" (ej. "24/250", "20/250", "10/100", "10/500")
  const bareSlashMatch = sanitizedForPacks.match(/\b(\d+)\s*\/\s*(\d+)\b/i)
  if (bareSlashMatch) {
    const p1 = parseInt(bareSlashMatch[1], 10)
    const p2 = parseInt(bareSlashMatch[2], 10)
    if (!isNaN(p1) && !isNaN(p2) && p1 >= 2 && p2 >= 6) {
      return p1 * p2
    }
  }

  // 5. Galones / BIB: 5 gal, 5 gallons, 4 gal, 3 gal, 10 gal
  const galMatch = sanitizedForPacks.match(/(\d+)\s*(?:gal|gallons?|galones?|bib)\b/i)
  if (galMatch) {
    const p = parseInt(galMatch[1], 10)
    if (!isNaN(p) && p > 0) return p
  }

  // 6. Fallback para SKUs conocidos incrustados como token completo en unidad/descripción
  const upperCombined = `${skuStr || ''} ${unitStr || ''} ${descStr || ''}`.toUpperCase()
  for (const [sku, qty] of Object.entries(KNOWN_SKU_PACK_MAP)) {
    const escaped = sku.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`(?:^|[^A-Z0-9-])${escaped}(?:$|[^A-Z0-9-])`).test(upperCombined)) {
      return qty
    }
  }

  // 7. Unidades genéricas de caja sin sub-empaque: 10CS, 12CS, 4CS, 6CS, 20CS, 24CS, 3CS
  const csMatch = unitStr?.match(/^(\d+)CS$/i)
  if (csMatch) {
    const p = parseInt(csMatch[1], 10)
    if (!isNaN(p) && p > 0) return p
  }

  return 1
}

/**
 * PARSER ESTRATEGIA 1: Tabla Web Vertical (Cell-per-line copiada con Ctrl+A desde navegador)
 */
function parseVerticalWebTable(rawLines: string[]): ParsedSupplierItem[] {
  const items: ParsedSupplierItem[] = []
  let i = 0

  while (i < rawLines.length) {
    const line = rawLines[i]?.trim()
    if (!line) {
      i++
      continue
    }

    const lower = line.toLowerCase()
    if (lower.includes('viele & sons, inc') || lower.includes('copyright 20') || lower.includes('terms of use')) {
      break
    }

    // Patrón 1: Con número de índice consecutivo: "1", "2", "3", ...
    if (isInteger(line) && parseInt(line, 10) >= 1 && parseInt(line, 10) <= 2000) {
      if (i + 1 < rawLines.length) {
        const potentialSku = rawLines[i + 1].trim()
        if (isPotentialSku(potentialSku)) {
          const sku = potentialSku
          const desc = rawLines[i + 2]?.trim() || ''

          let offset = 3
          let unit = 'CS'
          let price = 0
          let comment = ''

          // Qty (ej: "0", "1")
          if (i + offset < rawLines.length && isInteger(rawLines[i + offset])) {
            offset++
          }

          // Unit (ej: "EACH", "12CS", "CS", "PAIL")
          if (i + offset < rawLines.length && (isUnitToken(rawLines[i + offset]) || !isNumeric(rawLines[i + offset]))) {
            unit = rawLines[i + offset].trim()
            offset++
          }

          // Price (ej: "118.32", "$20.24")
          if (i + offset < rawLines.length && isNumeric(rawLines[i + offset])) {
            price = cleanPriceNumber(rawLines[i + offset])
            offset++
          }

          // Ext Amt (ej: "0.00")
          if (i + offset < rawLines.length && isNumeric(rawLines[i + offset])) {
            offset++
          }

          // Comment (opcional)
          if (i + offset < rawLines.length && !isInteger(rawLines[i + offset]) && !isPotentialSku(rawLines[i + offset])) {
            comment = cleanCommentText(rawLines[i + offset])
            offset++
          }

          if (sku && (desc || price > 0)) {
            const packQty = inferPackQuantity(unit, desc, sku)
            items.push({
              rawLineIndex: i + 1,
              supplierSku: sku.toUpperCase(),
              description: desc,
              packUnit: unit.toUpperCase() || 'CS',
              packQuantity: packQty,
              casePrice: price,
              comment: cleanCommentText(comment)
            })
            i += offset
            continue
          }
        }
      }
    }

    // Patrón 2: Sin número de índice, pero SKU -> Desc -> Qty -> Unit -> Price
    if (isPotentialSku(line) && i + 1 < rawLines.length) {
      const sku = line
      const desc = rawLines[i + 1].trim()
      let offset = 2
      let unit = 'CS'
      let price = 0

      if (!isNumeric(desc)) {
        if (i + offset < rawLines.length && isInteger(rawLines[i + offset])) {
          offset++
        }
        if (i + offset < rawLines.length && (isUnitToken(rawLines[i + offset]) || !isNumeric(rawLines[i + offset]))) {
          unit = rawLines[i + offset].trim()
          offset++
        }
        if (i + offset < rawLines.length && isNumeric(rawLines[i + offset])) {
          price = cleanPriceNumber(rawLines[i + offset])
          offset++
        }
        if (i + offset < rawLines.length && isNumeric(rawLines[i + offset])) {
          offset++
        }

        if (price > 0) {
          const packQty = inferPackQuantity(unit, desc, sku)
          items.push({
            rawLineIndex: i + 1,
            supplierSku: sku.toUpperCase(),
            description: desc,
            packUnit: unit.toUpperCase() || 'CS',
            packQuantity: packQty,
            casePrice: price
          })
          i += offset
          continue
        }
      }
    }

    i++
  }

  return items
}

/**
 * PARSER ESTRATEGIA 2: Tabla Horizontal (Tab-separated, CSV o Delimitada en la misma línea)
 */
function parseHorizontalTable(rawLines: string[], detectedFormat: 'tab_separated_table' | 'csv' | 'custom_text'): ParsedSupplierItem[] {
  const items: ParsedSupplierItem[] = []

  let headerIndex = -1
  let colSku = -1
  let colDesc = -1
  let colPrice = -1
  let colUnit = -1
  let colComment = -1
  let colQty = -1
  let colRowIdx = -1

  // Buscar fila de encabezados REAL de la tabla
  for (let i = 0; i < Math.min(rawLines.length, 30); i++) {
    const line = rawLines[i].toLowerCase()

    // Ignorar formularios superiores como "Item Quantity Unit Price Total"
    if (line.includes('express entry') || line.includes('item quantity unit') || line.includes('shopping cart')) {
      continue
    }

    const cols = (
      detectedFormat === 'tab_separated_table'
        ? line.split('\t')
        : detectedFormat === 'csv'
          ? splitCsvLine(line)
          : line.split(/\s{2,}|\s*\|\s*/)
    ).map(c => c.replace(/^["']|["']$/g, '').trim())

    let foundSku = -1
    let foundDesc = -1
    let foundPrice = -1
    let foundUnit = -1
    let foundComment = -1
    let foundQty = -1
    let foundRowIdx = -1

    cols.forEach((c, idx) => {
      const lower = c.toLowerCase()
      if (lower === '#' || lower === 'line' || lower === 'no.' || lower === 'row' || lower === 'index') {
        foundRowIdx = idx
      }
      if (lower === 'item code' || lower === 'sku' || lower === 'código' || lower === 'item#' || lower === 'item number') {
        foundSku = idx
      }
      if (lower.includes('description') || lower.includes('descripción') || lower.includes('articulo') || lower.includes('producto')) {
        foundDesc = idx
      }
      if (lower === 'qty' || lower === 'quantity' || lower === 'cantidad') {
        foundQty = idx
      }
      if (lower === 'price' || lower === 'precio' || lower === 'cost' || lower.includes('case price') || lower.includes('unit price')) {
        foundPrice = idx
      }
      if (lower === 'unit' || lower.includes('unidad') || lower === 'uom' || lower.includes('pack')) {
        foundUnit = idx
      }
      if (lower.includes('comment') || lower.includes('comentario') || lower.includes('nota')) {
        foundComment = idx
      }
    })

    if (foundSku !== -1 && (foundPrice !== -1 || foundDesc !== -1)) {
      headerIndex = i
      colSku = foundSku
      colDesc = foundDesc
      colPrice = foundPrice
      colUnit = foundUnit
      colComment = foundComment
      colQty = foundQty
      colRowIdx = foundRowIdx
      break
    }
  }

  const startRow = headerIndex >= 0 ? headerIndex + 1 : 0

  for (let i = startRow; i < rawLines.length; i++) {
    const line = rawLines[i]
    if (!line) continue

    const lower = line.toLowerCase()
    if (lower.includes('update to shopping') || lower.includes('copyright') || lower.includes('items on the form') || lower.includes('express entry') || lower.includes('viele & sons, inc')) {
      continue
    }

    let cols: string[] = []
    if (detectedFormat === 'tab_separated_table') {
      cols = line.split('\t').map(c => c.trim())
    } else if (detectedFormat === 'csv') {
      cols = splitCsvLine(line)
    } else {
      cols = line.split(/\s{2,}|\s*\|\s*/).map(c => c.trim())
    }

    if (cols.length < 2) continue

    // Ignorar si es la propia fila de header repetida
    if (cols.some(c => c.toLowerCase() === 'item code' || c.toLowerCase() === 'ext amt')) continue

    let sku = ''
    let desc = ''
    let price = 0
    let unit = 'CS'
    let comment = ''
    const ignoredPriceCols = new Set<number>()

    // Caso A: Formato estándar Viele & Sons Web / Tab:
    // [Index (1..86), SKU (BCLCO), Description (...), Qty (0), Unit (EACH/CS), Price (118.32), ExtAmt (0.00), Comment?]
    if (cols.length >= 6 && /^\d+$/.test(cols[0]) && isPotentialSku(cols[1])) {
      sku = cols[1]
      desc = cols[2]
      unit = cols[4] || 'CS'
      price = isStrictPriceCell(cols[5]) ? cleanPriceNumber(cols[5]) : 0
      comment = cols[7] || ''
      ignoredPriceCols.add(0)
      ignoredPriceCols.add(1)
      ignoredPriceCols.add(2)
      ignoredPriceCols.add(3)
      ignoredPriceCols.add(4)
      ignoredPriceCols.add(7)
    }
    // Caso B: Con encabezados mapeados válidos
    else if (colSku !== -1 && cols[colSku] && isPotentialSku(cols[colSku])) {
      sku = cols[colSku]
      desc = colDesc !== -1 && cols[colDesc] ? cols[colDesc] : ''
      price = colPrice !== -1 && isStrictPriceCell(cols[colPrice]) ? cleanPriceNumber(cols[colPrice]) : 0
      unit = colUnit !== -1 && cols[colUnit] ? cols[colUnit] : 'CS'
      comment = colComment !== -1 && cols[colComment] ? cols[colComment] : ''

      ignoredPriceCols.add(colSku)
      if (colDesc !== -1) ignoredPriceCols.add(colDesc)
      if (colUnit !== -1) ignoredPriceCols.add(colUnit)
      if (colComment !== -1) ignoredPriceCols.add(colComment)
      if (colQty !== -1) ignoredPriceCols.add(colQty)
      if (colRowIdx !== -1) ignoredPriceCols.add(colRowIdx)
      if (colSku > 0 && /^\d+$/.test(cols[0])) ignoredPriceCols.add(0)

      // Si el precio tomado es 0 pero hay una columna estrictamente monetaria/numérica real en la fila:
      if (price === 0) {
        for (let colIdx = 0; colIdx < cols.length; colIdx++) {
          if (ignoredPriceCols.has(colIdx)) continue
          if (colIdx === 0 && /^\d+$/.test(cols[0])) continue
          if (!isStrictPriceCell(cols[colIdx])) continue
          const p = cleanPriceNumber(cols[colIdx])
          if (p > 0.05) {
            price = p
            break
          }
        }
      }
    }
    // Caso C: Primera columna es SKU
    else if (isPotentialSku(cols[0])) {
      sku = cols[0]
      desc = cols[1] || ''
      ignoredPriceCols.add(0)
      ignoredPriceCols.add(1)
      if (cols.length >= 5) {
        unit = cols[3] || 'CS'
        ignoredPriceCols.add(2)
        ignoredPriceCols.add(3)
        price = isStrictPriceCell(cols[4]) ? cleanPriceNumber(cols[4]) : 0
      } else if (cols.length === 4) {
        unit = cols[2] || 'CS'
        ignoredPriceCols.add(2)
        price = isStrictPriceCell(cols[3]) ? cleanPriceNumber(cols[3]) : 0
      } else if (cols.length === 3) {
        price = isStrictPriceCell(cols[2]) ? cleanPriceNumber(cols[2]) : 0
      }
    }

    // Validación y corrección de precio si se tomó 0 (solo aceptando celdas estrictamente numéricas/monetarias)
    if (sku && isPotentialSku(sku)) {
      if (price === 0) {
        for (let colIdx = cols.length - 1; colIdx >= 0; colIdx--) {
          if (ignoredPriceCols.has(colIdx)) continue
          if (colIdx === 0 && /^\d+$/.test(cols[0])) continue
          if (!isStrictPriceCell(cols[colIdx])) continue
          const p = cleanPriceNumber(cols[colIdx])
          if (p > 0.05) {
            price = p
            break
          }
        }
      }

      if (desc || price > 0) {
        const packQty = inferPackQuantity(unit, desc, sku)
        items.push({
          rawLineIndex: i + 1,
          supplierSku: sku.toUpperCase(),
          description: desc,
          packUnit: unit.toUpperCase() || 'CS',
          packQuantity: packQty,
          casePrice: price,
          comment: cleanCommentText(comment)
        })
      }
    }
  }

  return items
}

/**
 * PARSER ESTRATEGIA 3: Reconocedor Semántico de SKUs Maestros
 * Si el texto contiene fragmentos, tablas con saltos irregulares o selecciones parciales,
 * busca todos los SKUs conocidos del catálogo y extrae sus precios y unidades adyacentes.
 */
function parseKnownMasterItems(rawText: string): ParsedSupplierItem[] {
  const items: ParsedSupplierItem[] = []
  const seenSkus = new Set<string>()

  const candidates: Array<{
    sku: string
    description: string
    packUnit: string
    packQuantity: number
    recentPrice: number
  }> = []

  for (const catItem of VIELE_CATALOG_87) {
    const sku = catItem.sku.toUpperCase()
    seenSkus.add(sku)
    candidates.push({
      sku: catItem.sku,
      description: catItem.description,
      packUnit: catItem.packUnit || 'CS',
      packQuantity: catItem.packQuantity,
      recentPrice: catItem.recentPrice
    })
  }

  for (const [knownSku, packQty] of Object.entries(KNOWN_SKU_PACK_MAP)) {
    const skuUpper = knownSku.toUpperCase()
    if (seenSkus.has(skuUpper)) continue
    seenSkus.add(skuUpper)
    candidates.push({
      sku: skuUpper,
      description: skuUpper,
      packUnit: 'CS',
      packQuantity: packQty,
      recentPrice: 0
    })
  }

  for (let idx = 0; idx < candidates.length; idx++) {
    const catItem = candidates[idx]
    const sku = catItem.sku.toUpperCase()

    // Buscar SKU como palabra delimitada usando lookahead final para poder cortar justo DESPUÉS del SKU
    const regex = new RegExp(`(?:^|[\\s\\t\\n>#])(${sku.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?=[\\s\\t\\n<,]|$|\\.)`, 'i')
    const match = regex.exec(rawText)

    if (match) {
      const afterSkuPos = match.index + match[0].length
      const windowSnippet = rawText.slice(afterSkuPos, Math.min(rawText.length, afterSkuPos + 350))

      // Exigir centavos decimales (\.\d{2}) y excluir dimensiones tipo 12.53x6.5 o 10.25"
      const priceRegex = /(?<![\dxX.])(?:\$\s*)?(\d{1,3}(?:,\d{3})*\.\d{2}|\d{1,5}\.\d{2})(?![\dxX"'.\w])/g
      let price = catItem.recentPrice
      let matchedPriceIndex = -1

      let pm: RegExpExecArray | null
      while ((pm = priceRegex.exec(windowSnippet)) !== null) {
        const num = cleanPriceNumber(pm[1])
        if (num > 0.05) {
          price = num
          matchedPriceIndex = pm.index
          break
        }
      }

      // Buscar unidad: priorizar el token inmediatamente anterior al precio detectado para evitar leer "5 gal" en la descripción
      let unit = catItem.packUnit || 'CS'
      const unitTokenRegex = /\b(EACH|EA|\d+CS|CS|PAIL|PKG|BOX|BAG|ROLL|CASE|BOTTLE|TUB|CAN|JUG|GAL|LB|OZ|CT)\b/gi
      const unitSearchSlice = matchedPriceIndex > 0
        ? windowSnippet.slice(Math.max(0, matchedPriceIndex - 24), matchedPriceIndex)
        : windowSnippet
      const unitMatches = Array.from(unitSearchSlice.matchAll(unitTokenRegex))
      if (unitMatches.length > 0) {
        unit = unitMatches[unitMatches.length - 1][1].toUpperCase()
      }

      items.push({
        rawLineIndex: idx + 1,
        supplierSku: catItem.sku,
        description: catItem.description,
        packUnit: unit,
        packQuantity: catItem.packQuantity || inferPackQuantity(unit, catItem.description, catItem.sku),
        casePrice: price,
        comment: ''
      })
    }
  }

  return items
}

/**
 * Parser principal para procesar texto pegado desde el portapapeles o archivo
 */
export function parseSupplierInput(rawText: string): ParseResult {
  const result: ParseResult = {
    success: true,
    totalParsed: 0,
    items: [],
    errors: [],
    detectedFormat: 'unknown'
  }

  if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
    result.success = false
    result.errors.push('El texto ingresado está vacío')
    return result
  }

  // Limpiar HTML si el usuario pegó rich HTML o tags
  let cleanedText = rawText
  if (cleanedText.includes('<td') || cleanedText.includes('<tr') || cleanedText.includes('<div') || cleanedText.includes('<table')) {
    cleanedText = cleanedText
      .replace(/<\/tr>/gi, '\n')
      .replace(/<\/td>/gi, '\t')
      .replace(/<\/th>/gi, '\t')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
  }

  const rawLines = cleanedText.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0)
  if (rawLines.length === 0) {
    result.success = false
    result.errors.push('No se encontraron líneas válidas para procesar')
    return result
  }

  // 1. Detección de formato para estrategia horizontal
  const sample = rawLines.slice(0, 15).join('\n')
  const hasTabs = sample.includes('\t')
  const hasCommas = sample.includes(',')

  let detectedFormat: 'tab_separated_table' | 'csv' | 'custom_text' = 'custom_text'
  if (hasTabs) {
    detectedFormat = 'tab_separated_table'
  } else if (hasCommas) {
    detectedFormat = 'csv'
  }

  // 2. Ejecutar todas las estrategias de extracción en paralelo
  const verticalItems = parseVerticalWebTable(rawLines)
  const horizontalItems = parseHorizontalTable(rawLines, detectedFormat)
  const knownItems = parseKnownMasterItems(cleanedText)

  // 3. Seleccionar la mejor estrategia que mayor cantidad de productos haya extraído
  let bestItems: ParsedSupplierItem[] = []
  let bestFormat: ParseResult['detectedFormat'] = 'unknown'

  if (verticalItems.length >= horizontalItems.length && verticalItems.length >= knownItems.length && verticalItems.length > 0) {
    bestItems = verticalItems
    bestFormat = 'vertical_web_table'
  } else if (horizontalItems.length >= knownItems.length && horizontalItems.length > 0) {
    bestItems = horizontalItems
    bestFormat = detectedFormat
  } else if (knownItems.length > 0) {
    bestItems = knownItems
    bestFormat = 'custom_text'
  }

  if (bestItems.length > 0) {
    result.items = bestItems
    result.totalParsed = bestItems.length
    result.detectedFormat = bestFormat
    return result
  }

  // Si no se extrajeron items
  result.totalParsed = 0
  result.success = false
  result.errors.push('No se pudieron extraer artículos con formato de SKU y precio válido')

  return result
}


