/**
 * @module api/remote-control/devices/[id]/photo
 * @description Sube, reemplaza o elimina la foto física de un dispositivo (PC, Tableta Android o TV)
 *              del Centro de Control Remoto de Sucursales en Supabase Storage (`remote-device-photos`).
 *
 * @businessRules
 * - Acceso exclusivo para administradores activos (`requireActiveAdmin`).
 * - Acepta solo imágenes `image/jpeg`, `image/png` o `image/webp` con tope estricto de 6 MB.
 * - Elimina automáticamente la foto anterior en Storage al reemplazar o borrar para cuidar el Spend Cap de 8 GB.
 *
 * @dataFlow
 * - UI `/admin/control-remoto` -> POST/DELETE `/api/remote-control/devices/[id]/photo` -> Supabase Storage (`remote-device-photos`) + `remote_fleet_devices.photo_url`.
 */

import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { requireActiveAdmin, stripDeviceSecrets } from '@/lib/remote-control-server'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BUCKET_NAME = 'remote-device-photos'
const MAX_BYTES = 6 * 1024 * 1024 // 6 MB
const ALLOWED_MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
}

function hasValidImageSignature(buf: Buffer, ext: string): boolean {
  if (buf.length < 12) return false
  if (ext === 'jpg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
  }
  if (ext === 'png') {
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
  }
  if (ext === 'webp') {
    return (
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    )
  }
  return false
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> | { id: string } }
) {
  const auth = await requireActiveAdmin(request)
  if (!auth.authorized) return auth.response!

  try {
    const resolved = await Promise.resolve(context.params)
    const id = String(resolved?.id || '').trim()
    if (!UUID_REGEX.test(id)) {
      return NextResponse.json({ error: 'ID de dispositivo inválido' }, { status: 400 })
    }

    const { data: device, error: findErr } = await supabaseAdmin
      .from('remote_fleet_devices')
      .select('id, store_code, photo_storage_path')
      .eq('id', id)
      .maybeSingle()

    if (findErr) throw findErr
    if (!device) {
      return NextResponse.json({ error: 'Dispositivo no encontrado' }, { status: 404 })
    }

    const formData = await request.formData()
    const file = formData.get('file')
    if (!(file instanceof File)) {
      return NextResponse.json({ error: 'Debes adjuntar una imagen válida (JPG, PNG o WEBP).' }, { status: 400 })
    }

    const mime = String(file.type || '').toLowerCase()
    const ext = ALLOWED_MIME_EXT[mime]
    if (!ext) {
      return NextResponse.json(
        { error: 'Formato no soportado. Usa JPG, PNG o WEBP.' },
        { status: 400 }
      )
    }

    if (file.size <= 0 || file.size > MAX_BYTES) {
      return NextResponse.json(
        { error: 'La foto excede el límite permitido de 6 MB.' },
        { status: 400 }
      )
    }

    const safeStore = String(device.store_code || 'STORE').replace(/[^A-Z0-9_-]/gi, '').toUpperCase()
    const storagePath = `${safeStore}/${device.id}-${Date.now()}.${ext}`
    const buffer = Buffer.from(await file.arrayBuffer())

    if (!hasValidImageSignature(buffer, ext)) {
      return NextResponse.json(
        { error: 'El archivo no coincide con una imagen JPG, PNG o WEBP válida.' },
        { status: 400 }
      )
    }

    const { error: uploadErr } = await supabaseAdmin.storage
      .from(BUCKET_NAME)
      .upload(storagePath, buffer, {
        contentType: mime,
        upsert: true,
        cacheControl: '31536000',
      })

    if (uploadErr) throw uploadErr

    const { data: pubData } = supabaseAdmin.storage
      .from(BUCKET_NAME)
      .getPublicUrl(storagePath)
    const publicUrl = pubData.publicUrl

    const { data: updated, error: updErr } = await supabaseAdmin
      .from('remote_fleet_devices')
      .update({
        photo_url: publicUrl,
        photo_storage_path: storagePath,
        updated_at: new Date().toISOString(),
      })
      .eq('id', device.id)
      .select('*')
      .single()

    if (updErr) {
      // Revertir objeto recién subido si falló el guardado en DB
      await supabaseAdmin.storage.from(BUCKET_NAME).remove([storagePath]).catch(() => {})
      throw updErr
    }

    // Limpiar foto previa solo después de confirmar actualización en DB
    if (device.photo_storage_path && device.photo_storage_path !== storagePath) {
      await supabaseAdmin.storage
        .from(BUCKET_NAME)
        .remove([device.photo_storage_path])
        .catch(() => {})
    }

    return NextResponse.json({
      success: true,
      photoUrl: publicUrl,
      device: stripDeviceSecrets(updated),
    })
  } catch (err: any) {
    console.error('❌ [api/remote-control/devices/[id]/photo POST] Error:', err)
    return NextResponse.json(
      { error: err?.message || 'Error subiendo foto del dispositivo' },
      { status: 500 }
    )
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> | { id: string } }
) {
  const auth = await requireActiveAdmin(request)
  if (!auth.authorized) return auth.response!

  try {
    const resolved = await Promise.resolve(context.params)
    const id = String(resolved?.id || '').trim()
    if (!UUID_REGEX.test(id)) {
      return NextResponse.json({ error: 'ID de dispositivo inválido' }, { status: 400 })
    }

    const { data: device, error: findErr } = await supabaseAdmin
      .from('remote_fleet_devices')
      .select('id, photo_storage_path')
      .eq('id', id)
      .maybeSingle()

    if (findErr) throw findErr
    if (!device) {
      return NextResponse.json({ error: 'Dispositivo no encontrado' }, { status: 404 })
    }

    if (device.photo_storage_path) {
      await supabaseAdmin.storage
        .from(BUCKET_NAME)
        .remove([device.photo_storage_path])
        .catch(() => {})
    }

    const { data: updated, error: updErr } = await supabaseAdmin
      .from('remote_fleet_devices')
      .update({
        photo_url: null,
        photo_storage_path: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', device.id)
      .select('*')
      .single()

    if (updErr) throw updErr

    return NextResponse.json({
      success: true,
      device: stripDeviceSecrets(updated),
    })
  } catch (err: any) {
    console.error('❌ [api/remote-control/devices/[id]/photo DELETE] Error:', err)
    return NextResponse.json(
      { error: err?.message || 'Error eliminando foto del dispositivo' },
      { status: 500 }
    )
  }
}
