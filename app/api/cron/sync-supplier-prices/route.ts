/**
 * @module app/api/cron/sync-supplier-prices/route
 * @description Cron job automatizado para sincronización periódica de precios de distribuidores (Viele & Sons).
 *   - Se ejecuta diariamente a las 6:00 AM PDT / PST (inicio de cada día laboral, los 7 días de la semana).
 *   - Conecta a la API del portal de Viele & Sons y extrae el catálogo de precios vigentes.
 *   - Compara los costos contra los insumos maestros en Supabase.
 *   - AUTO-APRUEBA los precios detectados en inventory_items.purchase_unit_cost porque el proveedor
 *     YA cobra esos precios en la siguiente orden (no es una propuesta sino un hecho).
 *   - Invalida el caché de Food Cost para recalcular con precios reales.
 *   - Despacha correo INFORMATIVO a directivos con el desglose de variaciones.
 *
 * @businessRules
 *   - Autentica con credenciales corporativas (VIELE_PORTAL_USER / VIELE_PORTAL_PASS).
 *   - Si diffAmount != 0, registra historial inmutable (source_type 'cron_sync') y auto-aprueba.
 *   - El correo es informativo, no requiere acción manual para aprobar precios.
 *   - Invalida caché de food_cost_daily_cache únicamente para `business_date >= calendarDateLA` (nunca borra días cerrados pasados porque los días cerrados usan `inventory_price_history`).
 *
 * @dataFlow
 *   Vercel Cron -> GET/POST -> syncVielePortalDirect -> Comparación -> supplier_price_history
 *   -> Auto-aprueba inventory_items -> Invalida food_cost_daily_cache (>= todayLA) -> Email informativo.
 *
 * @notes
 *   - Fallos de catálogo o de Order Guides generan respuesta de error y auditoría failed, no éxito parcial.
 *   - Seguro para ejecución desatendida en Vercel Serverless con Vercel Cron.
 *   - QuickBooks sync tiene blindaje is_bodega para NO pisar estos precios externos.
 *   - Blindaje Fail-Closed (`verifyStaffAuth`): exige `CRON_SECRET` o sesión `admin`/`supervisor`.
 *   - [2026-11-23] Guard contra glitches de portal `$0` (`newCasePrice <= 0`) para nunca registrar caídas falsas `-100%`, deduplicación con trigger `trigger_log_inventory_price`.
 *   - [2026-12-02] FIX CRÍTICO (Oleada 1): Eliminado el apagón diario de `05:44 PST` limitando la invalidación de `food_cost_daily_cache` a `business_date >= calendarDateLA` (jamás borrar 7-8 días cerrados). Corregido el desfase `-1/-2 días` antes del corte de las 6:00 AM usando `getLANowParts().calendarDate` para `effective_date` en `supplier_price_history`. Convención canónica confirmada: `previous_unit_cost` almacena el precio anterior por CAJA (`previous_case_price`) para compararse 1:1 con `case_price` en Radar de Precios.
 */
import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { syncVielePortalDirect } from '@/lib/vendor-scraper'
import { ESTIMATED_ANNUAL_VOLUMES, DEFAULT_ANNUAL_VOLUME } from '@/lib/constants/supplier-volumes'
import { sendSupplierPriceAlertEmail, PriceIncreaseItem } from '@/lib/supplier-price-email'
import { syncVielePurchasesCatalog, syncVieleOrderGuides } from '@/lib/viele-price-sync'
import { verifyStaffAuth } from '@/lib/auth-server'
import { addDaysIso, getLANowParts } from '@/lib/inventory/food-cost-sales-resolver'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

async function handleSync(request: NextRequest) {
  const auth = await verifyStaffAuth(request, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
  if (!auth.authorized) {
    return auth.response || NextResponse.json({ success: false, error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
  }

  const startTime = Date.now()
  console.log('[Cron:SyncSupplierPrices] 🚀 Iniciando sincronización de precios de proveedores...')

  try {
    // 1. Ejecutar sincronización directa con Viele & Sons
    const scrapeResult = await syncVielePortalDirect()

    if (!scrapeResult.success || scrapeResult.items.length === 0) {
      const errorMsg = scrapeResult.errorMessage || 'Error en sincronización con Viele & Sons: catálogo vacío o conexión fallida'
      console.error('[Cron:SyncSupplierPrices] ❌ Error en el scraper:', errorMsg)
      throw new Error(errorMsg)
    }

    const supabase = await getSupabaseAdminClient()

    // 2. Obtener ID del proveedor Viele
    const { data: supplier } = await supabase
      .from('suppliers')
      .select('id, name, supplier_code')
      .eq('supplier_code', 'VIELE')
      .single()

    const supplierId = supplier?.id
    if (!supplierId) {
      throw new Error('Proveedor VIELE no encontrado en base de datos')
    }

    // 3. Cargar mapeos existentes con inventory_items
    const { data: mappings } = await supabase
      .from('supplier_item_mappings')
      .select(`
        supplier_sku,
        supplier_description,
        pack_quantity,
        pack_unit,
        base_unit,
        master_item_id,
        inventory_items (
          id,
          name,
          purchase_unit_cost,
          quantity_per_unit,
          updated_at
        )
      `)
      .eq('supplier_id', supplierId)

    const mappingMap = new Map<string, any>()
    if (mappings) {
      mappings.forEach((m: any) => {
        mappingMap.set(m.supplier_sku.toUpperCase(), m)
      })
    }

    // 4. Obtener historial reciente del cron para evitar duplicados (idempotencia en fecha calendario LA;
    //    evita el desfase -1/-2 días cuando el cron corre a las 05:44 AM PST antes del corte de las 6:00 AM)
    const todayLA = getLANowParts().calendarDate
    const dedupeLookbackDate = addDaysIso(todayLA, -7)
    const { data: recentCronHistory } = await supabase
      .from('supplier_price_history')
      .select('supplier_sku, case_price')
      .eq('supplier_id', supplierId)
      .gte('effective_date', dedupeLookbackDate)

    const recentCronSet = new Set<string>()
    if (recentCronHistory) {
      recentCronHistory.forEach((h: any) => {
        const skuKey = String(h.supplier_sku || '').trim().toUpperCase()
        const priceNum = Number(h.case_price)
        if (skuKey && Number.isFinite(priceNum) && priceNum > 0) {
          recentCronSet.add(`${skuKey}|${priceNum.toFixed(2)}`)
        }
      })
    }

    // 5. Analizar variaciones (filtrando glitches de portal con precio <= $0)
    const validScrapedItems = scrapeResult.items.filter((item) => {
      const price = Number(item.casePrice)
      if (!Number.isFinite(price) || price <= 0) {
        console.warn(`[Cron:SyncSupplierPrices] ⚠️ Omitiendo SKU ${item.supplierSku} por precio inválido o $0 en portal (${item.casePrice})`)
        return false
      }
      return true
    })

    if (validScrapedItems.length === 0) {
      throw new Error('Portal Viele & Sons devolvió 0 artículos con precio válido (> $0)')
    }

    let totalIncreases = 0
    let totalDecreases = 0
    let totalUnchanged = 0
    let totalNew = 0
    let totalSkippedDuplicates = 0
    let netAnnualImpactUsd = 0
    const historyInserts: any[] = []
    const increasesForEmail: PriceIncreaseItem[] = []
    const decreasesForEmail: PriceIncreaseItem[] = []

    for (const parsed of validScrapedItems) {
      const mapping = mappingMap.get(parsed.supplierSku)
      const masterItem = mapping?.inventory_items
      const packQty = mapping?.pack_quantity || parsed.packQuantity || 1
      const newCasePrice = Number(parsed.casePrice)
      if (!Number.isFinite(newCasePrice) || newCasePrice <= 0) {
        continue
      }
      const newUnitCost = Number((newCasePrice / packQty).toFixed(4))

      let currentCasePrice = 0
      let currentUnitCost = 0
      let masterItemId = masterItem?.id || null

      if (masterItem) {
        currentCasePrice = Number(masterItem.purchase_unit_cost) || 0
        currentUnitCost = Number((currentCasePrice / (masterItem.quantity_per_unit || packQty)).toFixed(4))
      }

      const diffAmount = Number((newCasePrice - currentCasePrice).toFixed(2))
      const changePercent = currentCasePrice > 0 ? Number(((diffAmount / currentCasePrice) * 100).toFixed(2)) : 0

      if (!mapping || !masterItem || currentCasePrice <= 0) {
        totalNew++
      } else if (diffAmount > 0.009) {
        totalIncreases++
        const annualVol = ESTIMATED_ANNUAL_VOLUMES[parsed.supplierSku] || DEFAULT_ANNUAL_VOLUME
        const annualImpact = diffAmount * annualVol
        netAnnualImpactUsd += annualImpact

        increasesForEmail.push({
          supplierSku: parsed.supplierSku,
          description: mapping?.supplier_description || parsed.description || masterItem.name,
          packUnit: mapping?.pack_unit || parsed.packUnit,
          packQuantity: packQty,
          previousCasePrice: currentCasePrice,
          newCasePrice: newCasePrice,
          diffAmount,
          changePercent,
          annualVolume: annualVol,
          annualImpactUsd: Number(annualImpact.toFixed(2)),
          lastApprovedDate: masterItem.updated_at || undefined
        })

        // Idempotencia: no insertar si ya existe un registro cron reciente con el mismo SKU y precio
        const dedupeKey = `${parsed.supplierSku}|${newCasePrice.toFixed(2)}`
        if (recentCronSet.has(dedupeKey)) {
          totalSkippedDuplicates++
        } else {
          historyInserts.push({
            supplier_id: supplierId,
            supplier_sku: parsed.supplierSku,
            master_item_id: masterItemId,
            case_price: newCasePrice,
            unit_cost: newUnitCost,
            // Convención canónica Radar de Precios: previous_unit_cost almacena el precio anterior por CAJA
            previous_unit_cost: currentCasePrice,
            change_percent: changePercent,
            effective_date: todayLA,
            source_type: 'cron_sync',
            notes: `Detectado aumento de $${diffAmount.toFixed(2)} (+${changePercent}%) en cron diario.`,
            created_by: 'Cron System'
          })
          recentCronSet.add(dedupeKey)
        }
      } else if (diffAmount < -0.009) {
        totalDecreases++
        const annualVol = ESTIMATED_ANNUAL_VOLUMES[parsed.supplierSku] || DEFAULT_ANNUAL_VOLUME
        const annualImpact = diffAmount * annualVol
        netAnnualImpactUsd += annualImpact

        decreasesForEmail.push({
          supplierSku: parsed.supplierSku,
          description: mapping?.supplier_description || parsed.description || masterItem.name,
          packUnit: mapping?.pack_unit || parsed.packUnit,
          packQuantity: packQty,
          previousCasePrice: currentCasePrice,
          newCasePrice: newCasePrice,
          diffAmount,
          changePercent,
          annualVolume: annualVol,
          annualImpactUsd: Number(annualImpact.toFixed(2)),
          lastApprovedDate: masterItem.updated_at || undefined
        })

        const dedupeKey = `${parsed.supplierSku}|${newCasePrice.toFixed(2)}`
        if (recentCronSet.has(dedupeKey)) {
          totalSkippedDuplicates++
        } else {
          historyInserts.push({
            supplier_id: supplierId,
            supplier_sku: parsed.supplierSku,
            master_item_id: masterItemId,
            case_price: newCasePrice,
            unit_cost: newUnitCost,
            // Convención canónica Radar de Precios: previous_unit_cost almacena el precio anterior por CAJA
            previous_unit_cost: currentCasePrice,
            change_percent: changePercent,
            effective_date: todayLA,
            source_type: 'cron_sync',
            notes: `Detectada reducción de $${Math.abs(diffAmount).toFixed(2)} (${changePercent}%) en cron diario.`,
            created_by: 'Cron System'
          })
          recentCronSet.add(dedupeKey)
        }
      } else {
        totalUnchanged++
      }
    }

    // 6. Guardar historial si hubo variaciones NUEVAS (no duplicadas)
    if (historyInserts.length > 0) {
      const { error: insertErr } = await supabase.from('supplier_price_history').insert(historyInserts)
      if (insertErr) {
        console.error(`[Cron:SyncSupplierPrices] ⚠️ Error al insertar historial: ${insertErr.message}`)
      } else {
        console.log(`[Cron:SyncSupplierPrices] ✅ ${historyInserts.length} variaciones NUEVAS registradas (${totalSkippedDuplicates} duplicados omitidos).`)
      }
    } else if (totalSkippedDuplicates > 0) {
      console.log(`[Cron:SyncSupplierPrices] ℹ️ ${totalSkippedDuplicates} variaciones ya registradas previamente, sin duplicados insertados.`)
    }

    // 6.5. AUTO-APROBACIÓN: Actualizar inventory_items.purchase_unit_cost con el precio real de Viele.
    // REGLA DE NEGOCIO: Viele & Sons ya cobra estos precios en la siguiente orden,
    // no es una propuesta que requiere autorización. El correo es INFORMATIVO, no de aprobación.
    // Esto garantiza que Food Cost, recetas y reportes financieros reflejen la realidad.
    let autoApprovedCount = 0
    const nowIso = new Date().toISOString()
    const tenSecAgoIso = new Date(Date.now() - 10_000).toISOString()

    for (const parsed of validScrapedItems) {
      const mapping = mappingMap.get(parsed.supplierSku)
      const masterItem = mapping?.inventory_items
      if (!mapping || !masterItem?.id) continue

      const currentCasePrice = Number(masterItem.purchase_unit_cost) || 0
      const newCasePrice = Number(parsed.casePrice)
      if (!Number.isFinite(newCasePrice) || newCasePrice <= 0) continue
      const diff = Number((newCasePrice - currentCasePrice).toFixed(2))

      if (Math.abs(diff) > 0.009 && newCasePrice > 0) {
        const effectiveQtyPerUnit = Number(masterItem.quantity_per_unit) || Number(mapping.pack_quantity) || 1
        const { error: updateErr } = await supabase
          .from('inventory_items')
          .update({
            purchase_unit_cost: newCasePrice,
            updated_at: nowIso
          })
          .eq('id', masterItem.id)

        if (!updateErr) {
          autoApprovedCount++
          // `trigger_log_inventory_price` inserta automáticamente en `inventory_price_history`.
          // Verificamos idempotentemente que el registro exista sin crear filas duplicadas.
          const { data: recentHist } = await supabase
            .from('inventory_price_history')
            .select('id')
            .eq('inventory_item_id', masterItem.id)
            .eq('purchase_unit_cost', newCasePrice)
            .gte('effective_date', tenSecAgoIso)
            .limit(1)

          if (!recentHist || recentHist.length === 0) {
            await supabase.from('inventory_price_history').insert({
              inventory_item_id: masterItem.id,
              purchase_unit_cost: newCasePrice,
              quantity_per_unit: effectiveQtyPerUnit,
              effective_date: nowIso
            })
          }
        }
      }
    }

    if (autoApprovedCount > 0) {
      console.log(`[Cron:SyncSupplierPrices] ✅ Auto-aprobados ${autoApprovedCount} precios en inventory_items (reflejan costo real del proveedor).`)

      // Invalidar únicamente caché de Food Cost del día calendario LA en curso (`business_date >= todayLA`).
      // NUNCA borrar días cerrados pasados: el motor ya resuelve precios históricos vía `inventory_price_history`.
      const { error: cacheDelErr } = await supabase
        .from('food_cost_daily_cache')
        .delete()
        .gte('business_date', todayLA)

      if (cacheDelErr) {
        console.error(`[Cron:SyncSupplierPrices] ⚠️ Error invalidando food_cost_daily_cache (>= ${todayLA}):`, cacheDelErr.message)
      } else {
        console.log(`[Cron:SyncSupplierPrices] 🗑️ Caché de Food Cost invalidado únicamente para business_date >= ${todayLA} (días cerrados intactos).`)
      }
    }

    // 6.6. SINCRONIZACIÓN DEL MÓDULO DE COMPRAS (viele_items)
    // Conecta el catálogo de compras de sucursales con el Radar de Precios de Viele.
    console.log('[Cron:SyncSupplierPrices] 🛒 Sincronizando catálogo de compras de Viele (viele_items)...')
    const vielePurchasesSync = await syncVielePurchasesCatalog(validScrapedItems)
    if (!vielePurchasesSync.success) throw new Error(vielePurchasesSync.errorMessage || 'Falló sincronización del catálogo Viele')
    console.log(`[Cron:SyncSupplierPrices] 🛒 viele_items sincronizado: ${vielePurchasesSync.totalUpdated} precios actualizados, ${vielePurchasesSync.totalNew} productos nuevos.`)

    // 7. Enviar Alerta por Correo a Directivos ANTES de recorrer los Order Guides individuales,
    // garantizando que cualquier variación de precios ya auto-aprobada se notifique inmediatamente.
    let emailAlertSent = false
    let emailMessageId: string | undefined
    if (increasesForEmail.length > 0 || decreasesForEmail.length > 0) {
      console.log(`[Cron:SyncSupplierPrices] 📧 Enviando alerta de precios (${increasesForEmail.length} aumentos, ${decreasesForEmail.length} rebajas) a la directiva...`)
      const emailResult = await sendSupplierPriceAlertEmail({
        supplierName: 'Viele & Sons',
        supplierCode: 'VIELE',
        detectedAt: new Date(),
        sourceType: 'cron_auto',
        increases: increasesForEmail,
        decreases: decreasesForEmail,
        netAnnualImpactUsd
      })
      emailAlertSent = emailResult.success
      emailMessageId = emailResult.messageId
    }

    // 6.7. SINCRONIZACIÓN DE ORDER GUIDES POR TIENDA
    // Login a cada tienda, jala su Order Guide de V&S, y actualiza viele_store_sort_orders
    // Detecta items nuevos y los inserta en viele_items automáticamente
    console.log('[Cron:SyncSupplierPrices] 📋 Sincronizando Order Guides de todas las tiendas...')
    const orderGuideSync = await syncVieleOrderGuides()
    if (!orderGuideSync.success) throw new Error(`Falló sincronización de ${orderGuideSync.storesFailed} sucursales: ${orderGuideSync.details.filter(d => d.status === 'error').map(d => `${d.storeId}: ${d.error}`).join('; ')}`)
    console.log(`[Cron:SyncSupplierPrices] 📋 Order Guides sincronizados: ${orderGuideSync.storesSynced}/${orderGuideSync.storesSynced + orderGuideSync.storesFailed} tiendas, ${orderGuideSync.totalItemsSynced} items, ${orderGuideSync.newItemsDetected.length} nuevos.`)

    const durationMs = Date.now() - startTime

    // 8. REGISTRO DE AUDITORÍA PERMANENTE EN ACTIVITY_LOGS
    // Se registra SIEMPRE, incluso si hubo 0 cambios y no se enviaron correos,
    // para certificar que el cronjob y la consulta a Viele se ejecutaron exitosamente.
    try {
      await supabase.from('activity_logs').insert({
        action: 'cron_sync_supplier_prices',
        entity_type: 'suppliers',
        new_values: {
          supplier_code: 'VIELE',
          source_type: 'cron_auto',
          status: 'success',
          total_items_scraped: scrapeResult.totalItems,
          total_increases: totalIncreases,
          total_decreases: totalDecreases,
          total_unchanged: totalUnchanged,
          total_new: totalNew,
          net_annual_impact_usd: Number(netAnnualImpactUsd.toFixed(2)),
          auto_approved_count: autoApprovedCount,
          viele_purchases_updated: vielePurchasesSync.totalUpdated,
          viele_purchases_new: vielePurchasesSync.totalNew,
          viele_purchases_increases: vielePurchasesSync.totalIncreases,
          viele_purchases_decreases: vielePurchasesSync.totalDecreases,
          order_guide_stores_synced: orderGuideSync.storesSynced,
          order_guide_stores_failed: orderGuideSync.storesFailed,
          order_guide_new_items: orderGuideSync.newItemsDetected,
          email_sent: emailAlertSent,
          email_message_id: emailMessageId || null,
          duration_ms: durationMs,
          executed_at: new Date().toISOString()
        }
      })
    } catch (logErr) {
      console.warn('[Cron:SyncSupplierPrices] ⚠️ No se pudo registrar auditoría en activity_logs:', logErr)
    }

    console.log(`[Cron:SyncSupplierPrices] ✅ Sincronización completada en ${durationMs}ms: ${scrapeResult.totalItems} items (${totalIncreases} aumentos, ${totalDecreases} reducciones, ${totalUnchanged} sin cambio, ${autoApprovedCount} auto-aprobados, ${vielePurchasesSync.totalUpdated} viele_items actualizados). Email enviado: ${emailAlertSent}`)

    return NextResponse.json({
      success: true,
      supplierCode: 'VIELE',
      itemsScraped: scrapeResult.totalItems,
      totalIncreases,
      totalDecreases,
      totalUnchanged,
      totalNew,
      netAnnualImpactUsd: Number(netAnnualImpactUsd.toFixed(2)),
      historyRecordsCreated: historyInserts.length,
      autoApprovedCount,
      vielePurchasesSync: {
        totalScraped: vielePurchasesSync.totalScraped,
        totalUpdated: vielePurchasesSync.totalUpdated,
        totalIncreases: vielePurchasesSync.totalIncreases,
        totalDecreases: vielePurchasesSync.totalDecreases,
        totalNew: vielePurchasesSync.totalNew,
        newItemsList: vielePurchasesSync.newItemsList
      },
      orderGuideSync: {
        storesSynced: orderGuideSync.storesSynced,
        storesFailed: orderGuideSync.storesFailed,
        totalItemsSynced: orderGuideSync.totalItemsSynced,
        newItemsDetected: orderGuideSync.newItemsDetected,
        durationMs: orderGuideSync.durationMs
      },
      emailAlertSent,
      emailMessageId,
      durationMs
    })
  } catch (error: any) {
    console.error('[Cron:SyncSupplierPrices] ❌ Excepción no controlada:', error)

    // Registrar fallo en activity_logs para trazabilidad
    try {
      const supabase = await getSupabaseAdminClient()
      await supabase.from('activity_logs').insert({
        action: 'cron_sync_supplier_prices',
        entity_type: 'suppliers',
        new_values: {
          supplier_code: 'VIELE',
          source_type: 'cron_auto',
          status: 'failed',
          error_message: error?.message || 'Error desconocido en cron',
          duration_ms: Date.now() - startTime,
          executed_at: new Date().toISOString()
        }
      })
    } catch (_) {}

    return NextResponse.json({ success: false, error: error?.message || 'Error en el cron de precios' }, { status: 500 })
  }
}

export async function GET(request: NextRequest) {
  return handleSync(request)
}

export async function POST(request: NextRequest) {
  return handleSync(request)
}
