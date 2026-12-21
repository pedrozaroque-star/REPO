/**
 * @module services/kore-native/engine/env
 * @description Bootstrap temprano de variables de entorno y DNS IPv4-first para `TEG-KoreNative v1.2`.
 *   DEBE importarse como primera línea en `index.ts` y `order-brain.ts` para garantizar que
 *   `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` y `GEMINI_API_KEY` existan en `process.env`
 *   ANTES de que se evalúe `lib/supabase.ts` (vía `lib/drive-thru-kore.ts`).
 */

import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'

dns.setDefaultResultOrder('ipv4first')

function loadEnvFileIfPresent(filePath: string): void {
  if (!fs.existsSync(filePath)) return
  try {
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/)
    for (const raw of lines) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const idx = line.indexOf('=')
      if (idx <= 0) continue
      const key = line.slice(0, idx).trim()
      const val = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '')
      if (!process.env[key]) process.env[key] = val
    }
  } catch {
    // Ignorar errores de lectura de archivos opcionales
  }
}

export function ensureKoreNativeEnvLoaded(baseDir = process.cwd()): void {
  loadEnvFileIfPresent(path.join(baseDir, '.env'))
  loadEnvFileIfPresent(path.join(baseDir, 'services', 'kore-native', '.env'))
  loadEnvFileIfPresent(path.join(baseDir, '.env.local'))
}

// Ejecutar inmediatamente al cargar el módulo
ensureKoreNativeEnvLoaded()
