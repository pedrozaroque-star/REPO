/**
 * @module lib/vendor-scraper
 * @description Motor universal de sincronización automatizada de portales y APIs de proveedores.
 *   - Autenticación HTTP directa con manejo de cookies de sesión deduplicadas.
 *   - Ingesta estructurada desde endpoints REST JSON de distribuidores (Viele & Sons API v3).
 *   - Normalización directa a ParsedSupplierItem sin necesidad de parsing manual de portapapeles.
 *   - Soporta doble motor: Fetch nativo con timeout y motor de ejecución curl de alta resiliencia.
 *
 * @businessRules
 *   - Autentica con credenciales corporativas almacenadas de forma segura en variables de entorno
 *     (VIELE_PORTAL_USER / VIELE_PORTAL_PASS con respaldo automático a VIELE_STORE_ACCOUNTS_JSON).
 *   - Extrae el catálogo activo con precios vigentes por caja (Price), SKU (ItemID), descripción y unidad (UnitOfMeasure).
 *   - Infiere la cantidad de piezas/unidades por caja a través de inferPackQuantity.
 *   - Diseñado para ser extensible a futuros proveedores broadline (Sysco, US Foods, Restaurant Depot).
 *
 * @dataFlow
 *   Viele & Sons Web/API -> vendor-scraper -> ParsedSupplierItem[] -> /api/inventory/supplier-prices/sync -> Radar de Inflación.
 *
 * @notes
 *   - Reemplaza el flujo manual de copiar y pegar por una sincronización 100% automática en < 2 segundos.
 *   - Extrae directamente JSON estructurado de la API interna v3 de Viele & Sons.
 *   - [2026-10-26] Fix crítico: Respaldo automático de credenciales desde VIELE_STORE_ACCOUNTS_JSON (Sucursal #14 Lynwood)
 *     cuando VIELE_PORTAL_USER / VIELE_PORTAL_PASS no están definidas por separado, y deduplicación de cookies en Fetch.
 *   - [2026-11-23] Pasado `sku` (`d.ItemID`) como 3er argumento a `inferPackQuantity(packUnit, description, sku)` para
 *     garantizar resolución exacta 87/87 contra `VIELE_CATALOG_87` en sincronización directa API v3.
 *   - [2026-12-02] FIX (Oleada 4): Agregado barrido suplementario secuencial no-bloqueante para SKUs exclusivos de sucursales
 *     (`PFSMVI` en tienda #3 y `PFXLVIBLK` en tienda #13) cuando faltan en el Order Guide principal (#14 Lynwood), elevando
 *     cobertura a 89/89 SKUs activos sin alterar precios primarios ni fallar si una cuenta suplementaria no está disponible.
 *     Añadido timeout explícito de proceso (`30_000ms`) en llamadas `execFileAsync`.
 */
import { ParsedSupplierItem, cleanPriceNumber, inferPackQuantity } from './supplier-price-parser'
import { execFile } from 'child_process'
import { promisify } from 'util'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

const execFileAsync = promisify(execFile)

export interface VendorSyncResult {
  success: boolean
  supplierCode: string
  totalItems: number
  items: ParsedSupplierItem[]
  durationMs: number
  errorMessage?: string
}

interface VieleApiResponse {
  data?: {
    header?: Record<string, any>
    detail?: Array<{
      OrderEntryDetailKey?: string
      OrderEntryKey?: string
      DisplayOrder?: string
      LineType?: string
      ItemID?: string
      Description?: string
      UnitOfMeasure?: string
      Quantity?: string
      Price?: string
      ExtendedAmt?: string
      Comment?: string
      Timestamp?: string
    }>
  }
}

/**
 * Motor de sincronización vía curl (ultra-rápido, sin problemas de IPv6/DNS locales)
 */
async function syncVieleViaCurl(user: string, pass: string): Promise<VieleApiResponse> {
  const tmpDir = os.tmpdir()
  const cookieFile = path.join(tmpDir, `viele_cookie_${Date.now()}_${Math.random().toString(36).substring(2)}.txt`)

  try {
    const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl'

    // 1. Initial GET para cookies de sesión
    await execFileAsync(curlBin, [
      '-s',
      '-c', cookieFile,
      'https://shop.vieleandsons.com/login/',
      '--connect-timeout', '10',
      '--max-time', '15',
      '-o', process.platform === 'win32' ? 'NUL' : '/dev/null'
    ], { timeout: 25_000 })

    // 2. POST Login con credenciales
    const postData = `UserID=${encodeURIComponent(user)}&Password=${encodeURIComponent(pass)}&RememberMe=RememberMe&submit=User+Login`
    await execFileAsync(curlBin, [
      '-s',
      '-b', cookieFile,
      '-c', cookieFile,
      '-X', 'POST',
      'https://shop.vieleandsons.com/login/',
      '-H', 'Referer: https://shop.vieleandsons.com/login/',
      '-H', 'Origin: https://shop.vieleandsons.com',
      '-H', 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
      '-H', 'Content-Type: application/x-www-form-urlencoded',
      '-d', postData,
      '--connect-timeout', '10',
      '--max-time', '20',
      '-o', process.platform === 'win32' ? 'NUL' : '/dev/null'
    ], { timeout: 30_000 })

    // 3. GET API v3 Order Guide JSON (87 items de Tacos Gavilan)
    const { stdout } = await execFileAsync(curlBin, [
      '-s',
      '-b', cookieFile,
      'https://shop.vieleandsons.com/api/v3/order_guide',
      '-H', 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
      '-H', 'Accept: application/json, text/javascript, */*; q=0.01',
      '-H', 'X-Requested-With: XMLHttpRequest',
      '-H', 'Referer: https://shop.vieleandsons.com/orderguide_new/',
      '--connect-timeout', '10',
      '--max-time', '25'
    ], { timeout: 30_000 })

    if (!stdout || !stdout.trim().startsWith('{')) {
      throw new Error('La respuesta de Viele no es un JSON válido o la sesión no se autenticó.')
    }

    return JSON.parse(stdout) as VieleApiResponse
  } finally {
    try {
      if (fs.existsSync(cookieFile)) {
        fs.unlinkSync(cookieFile)
      }
    } catch {}
  }
}

/**
 * Motor de sincronización vía Fetch nativo
 */
async function syncVieleViaFetch(user: string, pass: string): Promise<VieleApiResponse> {
  const LOGIN_URL = 'https://shop.vieleandsons.com/login/'
  const DATA_API_URL = 'https://shop.vieleandsons.com/api/v3/order_guide'

  const cookieMap = new Map<string, string>()
  const mergeSetCookies = (headers: Headers) => {
    const rawList = headers.getSetCookie?.() || []
    if (rawList.length === 0) {
      const single = headers.get('set-cookie')
      if (single) rawList.push(single)
    }
    for (const c of rawList) {
      const pair = c.split(';')[0]?.trim()
      if (!pair) continue
      const eqIdx = pair.indexOf('=')
      if (eqIdx > 0) {
        cookieMap.set(pair.slice(0, eqIdx).trim(), pair.slice(eqIdx + 1).trim())
      }
    }
  }
  const getCookieHeader = () =>
    Array.from(cookieMap.entries()).map(([k, v]) => `${k}=${v}`).join('; ')

  // Paso 1: GET sesión
  const initialRes = await fetch(LOGIN_URL, {
    method: 'GET',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    },
    signal: AbortSignal.timeout(10000)
  })

  mergeSetCookies(initialRes.headers)

  // Paso 2: POST login
  const formParams = new URLSearchParams({
    UserID: user,
    Password: pass,
    RememberMe: 'RememberMe',
    submit: 'User Login',
  })

  const loginRes = await fetch(LOGIN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
      'Referer': LOGIN_URL,
      'Origin': 'https://shop.vieleandsons.com',
      'Cookie': getCookieHeader(),
    },
    body: formParams.toString(),
    redirect: 'manual',
    signal: AbortSignal.timeout(12000)
  })

  mergeSetCookies(loginRes.headers)
  const cookieJar = getCookieHeader()

  // Paso 3: GET API JSON
  const apiRes = await fetch(DATA_API_URL, {
    method: 'GET',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
      'Accept': 'application/json, text/javascript, */*; q=0.01',
      'X-Requested-With': 'XMLHttpRequest',
      'Referer': 'https://shop.vieleandsons.com/orderguide_new/',
      'Cookie': cookieJar,
    },
    signal: AbortSignal.timeout(15000)
  })

  if (!apiRes.ok) {
    throw new Error(`Viele API respondió HTTP ${apiRes.status}`)
  }

  return (await apiRes.json()) as VieleApiResponse
}

/**
 * SKUs activos exclusivos de sucursales que no aparecen en el Order Guide de la cuenta principal (#14 Lynwood).
 * Si faltan tras el escaneo principal, se consultan secuencialmente sus cuentas de tienda en `VIELE_STORE_ACCOUNTS_JSON`
 * de forma estrictamente no-bloqueante para alcanzar 89/89 SKUs sin afectar jamás el catálogo principal.
 */
const SUPPLEMENTAL_STORE_SKUS: ReadonlyArray<{ sku: string; storeId: string }> = [
  { sku: 'PFSMVI', storeId: '3' },
  { sku: 'PFXLVIBLK', storeId: '13' },
]

function parseVieleStoreAccountsVault(): Record<string, { email?: string; password?: string }> {
  const rawJson = process.env.VIELE_STORE_ACCOUNTS_JSON
  if (!rawJson) return {}
  try {
    const cleaned = rawJson.trim().replace(/^['"]|['"]$/g, '')
    const parsed = JSON.parse(cleaned) as Record<string, { email?: string; password?: string }>
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (err) {
    console.warn('[VendorScraper] No se pudo parsear VIELE_STORE_ACCOUNTS_JSON:', err)
    return {}
  }
}

/**
 * Resuelve las credenciales del portal de Viele & Sons con respaldo automático:
 * 1) Parámetros explícitos (username / password)
 * 2) Variables dedicadas VIELE_PORTAL_USER / VIELE_PORTAL_PASS
 * 3) Bóveda multi-sucursal VIELE_STORE_ACCOUNTS_JSON (priorizando Sucursal #14 Lynwood o primera cuenta activa)
 */
function resolveVielePortalCredentials(username?: string, password?: string): { user?: string; pass?: string } {
  const directUser = (username || process.env.VIELE_PORTAL_USER || '').trim()
  const directPass = (password || process.env.VIELE_PORTAL_PASS || '').trim()
  if (directUser && directPass) {
    return { user: directUser, pass: directPass }
  }

  const parsed = parseVieleStoreAccountsVault()
  const preferred = parsed?.['14'] || Object.values(parsed).find(acc => acc?.email && acc?.password)
  if (preferred?.email?.trim() && preferred?.password) {
    return { user: preferred.email.trim(), pass: preferred.password }
  }

  return { user: directUser || undefined, pass: directPass || undefined }
}

function normalizeVieleDetails(
  details: NonNullable<NonNullable<VieleApiResponse['data']>['detail']>,
  startIndex: number = 1
): ParsedSupplierItem[] {
  return details
    .filter(d => d.ItemID && d.ItemID.trim().length > 0)
    .map((d, idx) => {
      const sku = (d.ItemID || '').trim().toUpperCase()
      const description = (d.Description || '').trim()
      const packUnit = (d.UnitOfMeasure || 'CS').trim().toUpperCase()
      const casePrice = cleanPriceNumber(d.Price)
      const packQuantity = inferPackQuantity(packUnit, description, sku)
      const comment = (d.Comment || '').trim()

      return {
        rawLineIndex: startIndex + idx,
        supplierSku: sku,
        description,
        packUnit,
        packQuantity,
        casePrice,
        comment: comment || undefined,
      }
    })
}

async function fetchVieleOrderGuideWithFallback(user: string, pass: string): Promise<{ data: VieleApiResponse | null; error: string | null }> {
  let lastError: string | null = null
  try {
    const jsonData = await syncVieleViaCurl(user, pass)
    return { data: jsonData, error: null }
  } catch (err1: any) {
    lastError = err1?.message || 'Error en curl'
    try {
      const jsonData = await syncVieleViaFetch(user, pass)
      return { data: jsonData, error: null }
    } catch (err2: any) {
      return { data: null, error: `${lastError} | Fetch: ${err2?.message || 'Error en fetch'}` }
    }
  }
}

/**
 * Función principal: Extrae el catálogo completo de Viele & Sons con fallback de motores
 * y cobertura suplementaria secuencial para SKUs exclusivos de sucursales (`PFSMVI`, `PFXLVIBLK`).
 */
export async function syncVielePortalDirect(
  username?: string,
  password?: string
): Promise<VendorSyncResult> {
  const startTime = Date.now()
  const hasExplicitCredentials = Boolean(username?.trim() && password?.trim())
  const { user, pass } = resolveVielePortalCredentials(username, password)
  if (!user || !pass) {
    return {
      success: false, items: [], totalItems: 0,
      supplierCode: 'VIELE',
      durationMs: Date.now() - startTime,
      errorMessage: 'Credenciales de Viele & Sons no configuradas. Set VIELE_PORTAL_USER y VIELE_PORTAL_PASS (o VIELE_STORE_ACCOUNTS_JSON) en variables de entorno.'
    }
  }

  // Intento principal (Curl -> fallback Fetch nativo)
  const primaryFetch = await fetchVieleOrderGuideWithFallback(user, pass)
  if (!primaryFetch.data) {
    return {
      success: false,
      supplierCode: 'VIELE',
      totalItems: 0,
      items: [],
      durationMs: Date.now() - startTime,
      errorMessage: primaryFetch.error || 'No se pudo conectar con el portal de Viele & Sons.',
    }
  }

  const details = primaryFetch.data?.data?.detail || []
  if (!Array.isArray(details) || details.length === 0) {
    return {
      success: false,
      supplierCode: 'VIELE',
      totalItems: 0,
      items: [],
      durationMs: Date.now() - startTime,
      errorMessage: 'La respuesta de Viele no contiene artículos en el detalle de la orden.',
    }
  }

  // Normalizar catálogo principal a ParsedSupplierItem[] preservando orden y precios primarios
  const parsedItems = normalizeVieleDetails(details, 1)
  const seenSkus = new Set<string>(parsedItems.map(i => i.supplierSku))

  // Cobertura suplementaria secuencial y no-bloqueante para SKUs ausentes del Order Guide principal (ej. PFSMVI #3, PFXLVIBLK #13)
  if (!hasExplicitCredentials) {
    const missingSupplementalStoreIds = Array.from(
      new Set(
        SUPPLEMENTAL_STORE_SKUS
          .filter(entry => !seenSkus.has(entry.sku))
          .map(entry => entry.storeId)
      )
    )

    if (missingSupplementalStoreIds.length > 0) {
      const vault = parseVieleStoreAccountsVault()
      for (const storeId of missingSupplementalStoreIds) {
        const acc = vault[storeId]
        const supEmail = acc?.email?.trim()
        const supPass = acc?.password
        if (!supEmail || !supPass) continue
        if (supEmail.toLowerCase() === user.toLowerCase()) continue

        try {
          const supRes = await fetchVieleOrderGuideWithFallback(supEmail, supPass)
          const supDetails = supRes.data?.data?.detail || []
          if (!Array.isArray(supDetails) || supDetails.length === 0) {
            console.warn(`[VendorScraper] ⚠️ Escaneo suplementario tienda #${storeId} sin detalle (${supRes.error || 'vacío'})`)
            continue
          }

          const supItems = normalizeVieleDetails(supDetails, parsedItems.length + 1)
          let addedCount = 0
          for (const item of supItems) {
            if (seenSkus.has(item.supplierSku)) continue
            if (!Number.isFinite(item.casePrice) || item.casePrice <= 0) continue
            seenSkus.add(item.supplierSku)
            parsedItems.push({ ...item, rawLineIndex: parsedItems.length + 1 })
            addedCount++
          }
          if (addedCount > 0) {
            console.log(`[VendorScraper] ➕ Agregados ${addedCount} SKU(s) suplementarios desde tienda #${storeId} (total: ${parsedItems.length})`)
          }
        } catch (supErr: any) {
          console.warn(`[VendorScraper] ⚠️ Falló escaneo suplementario tienda #${storeId} (no bloqueante):`, supErr?.message || supErr)
        }
      }
    }
  }

  return {
    success: true,
    supplierCode: 'VIELE',
    totalItems: parsedItems.length,
    items: parsedItems,
    durationMs: Date.now() - startTime,
  }
}
