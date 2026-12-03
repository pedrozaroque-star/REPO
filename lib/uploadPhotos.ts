/**
 * @module lib/uploadPhotos
 * @description Utilidad centralizada de compresión única WebP y subida de fotos/videos de evidencia
 *              hacia Supabase Storage para checklists e inspecciones de Tacos Gavilan.
 * @businessRules
 * - Comprime imágenes en una sola pasada a WebP (~350 KB, máx 1280px) para evitar doble compresión y ahorrar ancho de banda móvil.
 * - Impone tope máximo de 25 MB para videos (rechaza archivos más pesados antes de subirlos).
 * - Propaga errores reales al llamador en lugar de silenciarlos retornando un arreglo vacío.
 * @dataFlow
 * - `DynamicQuestion` / `InspectionForm` / `ChecklistReviewModal` -> `uploadPhotos()` -> Supabase Storage (`checklist-photos`) -> URLs públicas.
 * @notes
 * - [2026-12-03] Eliminado error swallowing (`catch` silencioso) y consolidada la compresión en un solo paso.
 */

import { getSupabaseClient, supabase } from '@/lib/supabase'
import imageCompression from 'browser-image-compression'

export const MAX_VIDEO_SIZE_MB = 25
export const MAX_VIDEO_SIZE_BYTES = MAX_VIDEO_SIZE_MB * 1024 * 1024

export const uploadPhotos = async (
  files: File[],
  bucket: string, // Ej: 'checklist-photos'
  folder: string  // Ej: 'inspection'
): Promise<string[]> => {
  if (!Array.isArray(files) || files.length === 0) return []

  // Validar tamaño de videos antes de iniciar cualquier subida
  for (const file of files) {
    if (file.type.startsWith('video/') && file.size > MAX_VIDEO_SIZE_BYTES) {
      const sizeMb = (file.size / (1024 * 1024)).toFixed(1)
      throw new Error(
        `El video "${file.name}" pesa ${sizeMb} MB y supera el límite de ${MAX_VIDEO_SIZE_MB} MB.`
      )
    }
  }

  let client = supabase
  try {
    client = await getSupabaseClient()
  } catch {
    // Fallback al singleton si no hay sesión asíncrona disponible
  }

  const urls: string[] = []
  const errors: string[] = []

  for (const file of files) {
    try {
      const rawExt = (file.name.split('.').pop() || 'jpg').replace(/[^a-zA-Z0-9]/g, '').toLowerCase()
      const fileExt = rawExt || (file.type.startsWith('video/') ? 'mp4' : 'jpg')
      const cleanFileName = `${folder}/${Date.now()}-${Math.random().toString(36).slice(2, 9)}.${fileExt}`

      let finalFileName = cleanFileName
      let fileToUpload: File = file

      // Una sola pasada de compresión WebP exclusivamente para imágenes
      if (file.type.startsWith('image/')) {
        const options = {
          maxSizeMB: 0.35,
          maxWidthOrHeight: 1280,
          useWebWorker: true,
          fileType: 'image/webp',
          initialQuality: 0.72,
        }

        try {
          fileToUpload = await imageCompression(file, options)
          if (fileToUpload.type === 'image/webp') {
            finalFileName = cleanFileName.replace(/\.[^/.]+$/, '.webp')
          }
        } catch (compressionErr) {
          console.warn('[uploadPhotos] Compression failed, uploading original:', compressionErr)
        }
      }

      const { error: uploadError } = await client.storage
        .from(bucket)
        .upload(finalFileName, fileToUpload, {
          contentType: fileToUpload.type || file.type || 'application/octet-stream',
          cacheControl: '3600',
          upsert: false,
        })

      if (uploadError) throw uploadError

      const { data } = client.storage.from(bucket).getPublicUrl(finalFileName)
      if (!data?.publicUrl) {
        throw new Error('No se pudo obtener la URL pública de la evidencia subida.')
      }

      urls.push(data.publicUrl)
    } catch (error: any) {
      const msg = error?.message || 'Error desconocido al subir archivo'
      console.error('[uploadPhotos] Error subiendo evidencia:', msg)
      errors.push(msg)
    }
  }

  if (errors.length > 0 && urls.length === 0) {
    throw new Error(errors[0])
  }

  if (errors.length > 0) {
    console.warn(`[uploadPhotos] ${errors.length} archivo(s) fallaron:`, errors)
  }

  return urls
}
