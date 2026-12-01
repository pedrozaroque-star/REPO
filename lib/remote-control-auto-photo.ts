/**
 * @module lib/remote-control-auto-photo
 * @description Resolvedor 100% automático de fotografías reales de hardware obtenidas desde internet
 *              y cacheadas de forma permanente en Supabase Storage (`remote-device-photos/models/`).
 *
 * @businessRules
 * - Cero intervención manual: ninguna foto se sube desde disco duro ni es editable por usuario.
 * - Busca primero en caché de memoria y en Supabase Storage (`models/<slug>.*`) para responder en 0 ms
 *   sin repetir búsquedas web cuando múltiples sucursales comparten el mismo modelo.
 * - Cuando aparece un modelo físico nuevo (ej. `Dell OptiPlex 3080`, `HP ProOne 400`, `SM-X210`),
 *   busca automáticamente la fotografía oficial del producto en internet, valida su firma binaria
 *   (JPG/PNG/WEBP, 10 KB – 3 MB), la guarda en Supabase Storage y devuelve su URL pública permanente.
 * - Protegido con `AbortSignal.timeout` estricto (6 s) y bloqueo de sitios con marca de agua; si la
 *   búsqueda falla, cae de forma segura a la foto real verificada de esa categoría de equipo.
 *
 * @dataFlow
 * - `heartbeat` / `web-bridge` / `tv-bridge` / `devices` -> `resolveAutoInternetDevicePhoto()` ->
 *   Supabase Storage (`remote-device-photos/models/<slug>.<ext>`) -> `remote_fleet_devices.photo_url`.
 */

import { supabaseAdmin } from '@/lib/supabase'
import type { RemoteDeviceType, RemoteLanDeviceCategory } from '@/lib/remote-control'

const BUCKET_NAME = 'remote-device-photos'
const MODELS_PREFIX = 'models'
const SEARCH_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const BLOCKED_IMAGE_HOST_RE =
  /shutterstock|istockphoto|alamy|gettyimages|dreamstime|123rf|depositphotos|vecteezy|freepik|pinterest|aplus-media|watermark/i

// Caché en memoria por instancia serverless (evita re-listar Storage en cada heartbeat)
const resolvedUrlCache = new Map<string, { url: string; expiresAt: number }>()
const inFlightLookups = new Map<string, Promise<string>>()
const CACHE_TTL_MS = 12 * 60 * 60 * 1000 // 12h

function getPublicBaseUrl(): string {
  const supaUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://ywwwdcvgfculqmcfkihq.supabase.co').replace(/\/+$/, '')
  return `${supaUrl}/storage/v1/object/public/${BUCKET_NAME}/${MODELS_PREFIX}`
}

function slugifyModel(raw: string): string {
  return raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\(android\s*[0-9.]+\)/gi, '')
    .replace(/\(tizen\s*[0-9.]+\)/gi, '')
    .replace(/\(chromeos\)/gi, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

/**
 * Clasifica un dispositivo a un slug canónico conocido o genera uno determinístico
 * para cualquier modelo físico nuevo reportado por WMI o Client Hints.
 */
export function resolveCanonicalModelKey(input: {
  deviceType: RemoteDeviceType | RemoteLanDeviceCategory
  brand?: string | null
  model?: string | null
}): { slug: string; searchQuery: string; fallbackFile: string; isGenericFallback: boolean } {
  const brand = String(input.brand || '').trim()
  const model = String(input.model || '').trim()
  const hay = `${brand} ${model}`.toLowerCase()

  if (input.deviceType === 'printer') {
    const cleanModel = model.replace(/network printer/i, '').trim()
    const combined =
      brand && !cleanModel.toLowerCase().includes(brand.toLowerCase())
        ? `${brand} ${cleanModel}`.trim()
        : cleanModel || brand || 'Epson thermal receipt printer'
    const slug = slugifyModel(`printer-${combined}`) || 'printer-epson'
    return {
      slug,
      searchQuery: `${combined} printer product photo white background`,
      fallbackFile: 'windows-pc.webp',
      isGenericFallback: false,
    }
  }

  if (input.deviceType === 'toast_pos') {
    const isMeraki = /meraki/i.test(hay)
    return {
      slug: isMeraki ? 'cisco-meraki-gateway' : 'toast-pos-terminal',
      searchQuery: isMeraki
        ? 'Cisco Meraki MX security appliance router product photo white background'
        : 'Toast POS restaurant touchscreen terminal product photo white background',
      fallbackFile: 'windows-pc.webp',
      isGenericFallback: false,
    }
  }

  // Modelos conocidos de la flota Tacos Gavilan (ya pre-verificados y cacheados en Storage)
  if (/lenovo.*a100|a100.*f0j6|\bf0j6/i.test(hay)) {
    return {
      slug: 'lenovo-a100',
      searchQuery: 'Lenovo A100 All-in-One Desktop PC official product',
      fallbackFile: 'lenovo-a100.webp',
      isGenericFallback: false,
    }
  }
  if (/meswao|\bb3\b/i.test(hay)) {
    return {
      slug: 'meswao-b3',
      searchQuery: 'MESWAO B3 15.6 inch Android tablet official product',
      fallbackFile: 'meswao-b3.png',
      isGenericFallback: false,
    }
  }
  if (/kt1028/i.test(hay)) {
    return {
      slug: 'kt1028-tablet',
      searchQuery: '10.1 inch Android tablet black front product white background',
      fallbackFile: 'kt1028-tablet.jpg',
      isGenericFallback: false,
    }
  }
  if (/chromebook|chromeos|chrome os/i.test(hay)) {
    return {
      slug: 'chromebook',
      searchQuery: 'Chromebook laptop front product white background',
      fallbackFile: 'chromebook.webp',
      isGenericFallback: false,
    }
  }
  if (input.deviceType === 'tv_display' && (/samsung|tizen/i.test(hay) || !model)) {
    return {
      slug: 'samsung-tv',
      searchQuery: 'Samsung Crystal UHD Smart TV front view white background',
      fallbackFile: 'samsung-tv.webp',
      isGenericFallback: !model,
    }
  }

  // Modelo genérico o aún sin detectar -> fallback real por categoría
  const isBrowserGeneric =
    !model ||
    /^(windows 10\/11 browser|linux desktop browser|android tablet|smart tv)$/i.test(model)

  if (isBrowserGeneric) {
    if (input.deviceType === 'tv_display') {
      return {
        slug: 'samsung-tv',
        searchQuery: 'Commercial Smart TV signage front view',
        fallbackFile: 'samsung-tv.webp',
        isGenericFallback: true,
      }
    }
    if (input.deviceType === 'android_tablet') {
      return {
        slug: 'kt1028-tablet',
        searchQuery: 'Android tablet front product white background',
        fallbackFile: 'kt1028-tablet.jpg',
        isGenericFallback: true,
      }
    }
    return {
      slug: 'windows-pc',
      searchQuery: 'Windows All-in-One office desktop PC product',
      fallbackFile: 'windows-pc.webp',
      isGenericFallback: true,
    }
  }

  // Modelo físico NUEVO detectado (ej. Dell OptiPlex 3080, HP ProOne 400, SM-X210, LG webOS)
  const cleanModelForQuery = model.replace(/\(android[^)]*\)/gi, '').replace(/\(tizen[^)]*\)/gi, '').trim()
  const combined =
    brand && !cleanModelForQuery.toLowerCase().includes(brand.toLowerCase())
      ? `${brand} ${cleanModelForQuery}`
      : cleanModelForQuery
  const slug = slugifyModel(combined) || 'windows-pc'

  const categoryHint =
    input.deviceType === 'tv_display'
      ? 'Smart TV product white background'
      : input.deviceType === 'android_tablet'
        ? 'tablet product white background'
        : 'PC computer product white background'

  const fallbackFile =
    input.deviceType === 'tv_display'
      ? 'samsung-tv.webp'
      : input.deviceType === 'android_tablet'
        ? 'kt1028-tablet.jpg'
        : 'windows-pc.webp'

  return {
    slug,
    searchQuery: `${combined} ${categoryHint}`.trim(),
    fallbackFile,
    isGenericFallback: false,
  }
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
}

async function searchInternetProductImages(query: string): Promise<string[]> {
  try {
    const url = `https://www.bing.com/images/search?q=${encodeURIComponent(query)}&qft=+filterui:imagesize-large+filterui:photo-photo&form=IRFLTR`
    const res = await fetch(url, {
      headers: {
        'User-Agent': SEARCH_UA,
        'Accept-Language': 'en-US,en;q=0.9',
        Accept: 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(6_000),
    })
    if (!res.ok) return []
    const html = await res.text()
    const urls: string[] = []
    const re = /m="(\{[^"]*?murl[^"]*?\})"/g
    let m: RegExpExecArray | null
    while ((m = re.exec(html)) !== null && urls.length < 8) {
      try {
        const obj = JSON.parse(decodeHtmlEntities(m[1]))
        const murl = typeof obj?.murl === 'string' ? obj.murl : ''
        if (murl.startsWith('https://') && !BLOCKED_IMAGE_HOST_RE.test(murl)) {
          urls.push(murl)
        }
      } catch {
        // ignore invalid json
      }
    }
    return urls
  } catch {
    return []
  }
}

async function downloadValidImage(
  url: string
): Promise<{ buf: Buffer; ext: 'jpg' | 'png' | 'webp'; mime: string } | null> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': SEARCH_UA,
        Accept: 'image/webp,image/png,image/jpeg,*/*;q=0.8',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(6_000),
    })
    if (!res.ok) return null
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length < 10_000 || buf.length > 3 * 1024 * 1024) return null

    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return { buf, ext: 'jpg', mime: 'image/jpeg' }
    }
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { buf, ext: 'png', mime: 'image/png' }
    }
    if (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return { buf, ext: 'webp', mime: 'image/webp' }
    }
    return null
  } catch {
    return null
  }
}

async function lookupOrFetchAndCache(input: {
  slug: string
  searchQuery: string
  fallbackFile: string
  isGenericFallback: boolean
}): Promise<string> {
  const baseUrl = getPublicBaseUrl()
  const fallbackUrl = `${baseUrl}/${input.fallbackFile}`

  // 1. Verificar si ya existe en Supabase Storage (`models/<slug>.*`)
  try {
    const { data: listed } = await supabaseAdmin.storage
      .from(BUCKET_NAME)
      .list(MODELS_PREFIX, { search: input.slug, limit: 10 })

    const exact = (listed || []).find((f) => {
      const base = f.name.replace(/\.(jpg|jpeg|png|webp)$/i, '').toLowerCase()
      return base === input.slug.toLowerCase()
    })
    if (exact) {
      const existingUrl = `${baseUrl}/${exact.name}`
      resolvedUrlCache.set(input.slug, { url: existingUrl, expiresAt: Date.now() + CACHE_TTL_MS })
      return existingUrl
    }
  } catch {
    // Continuar hacia búsqueda/fallback
  }

  // Si es categoría genérica sin archivo específico, devolver fallback verificado
  if (input.isGenericFallback) {
    resolvedUrlCache.set(input.slug, { url: fallbackUrl, expiresAt: Date.now() + CACHE_TTL_MS })
    return fallbackUrl
  }

  // 2. Modelo físico NUEVO: buscar automáticamente en internet y cachear en Supabase Storage
  try {
    const candidates = await searchInternetProductImages(input.searchQuery)
    for (const candidateUrl of candidates.slice(0, 5)) {
      const img = await downloadValidImage(candidateUrl)
      if (!img) continue

      const storagePath = `${MODELS_PREFIX}/${input.slug}.${img.ext}`
      const { error: upErr } = await supabaseAdmin.storage
        .from(BUCKET_NAME)
        .upload(storagePath, img.buf, {
          contentType: img.mime,
          upsert: true,
          cacheControl: '31536000',
        })

      if (!upErr) {
        const finalUrl = `${baseUrl}/${input.slug}.${img.ext}`
        resolvedUrlCache.set(input.slug, { url: finalUrl, expiresAt: Date.now() + CACHE_TTL_MS })
        return finalUrl
      }
    }
  } catch {
    // Fallback seguro si internet falla
  }

  resolvedUrlCache.set(input.slug, { url: fallbackUrl, expiresAt: Date.now() + 30 * 60_000 })
  return fallbackUrl
}

/**
 * Devuelve la URL pública permanente de la foto real de internet del modelo detectado,
 * descargándola y guardándola automáticamente en Supabase Storage si es la primera vez que se ve.
 */
export async function resolveAutoInternetDevicePhoto(input: {
  deviceType: RemoteDeviceType | RemoteLanDeviceCategory
  brand?: string | null
  model?: string | null
}): Promise<string> {
  const key = resolveCanonicalModelKey(input)

  const cached = resolvedUrlCache.get(key.slug)
  if (cached && cached.expiresAt > Date.now()) {
    return cached.url
  }

  const pending = inFlightLookups.get(key.slug)
  if (pending) return pending

  const promise = lookupOrFetchAndCache(key).finally(() => {
    inFlightLookups.delete(key.slug)
  })
  inFlightLookups.set(key.slug, promise)
  return promise
}
