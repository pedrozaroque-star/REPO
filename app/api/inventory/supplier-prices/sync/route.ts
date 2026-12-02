/**
 * @module app/api/inventory/supplier-prices/sync/route
 * @description Endpoint de sincronización directa y bajo demanda para portales de proveedores.
 *   - Conecta de forma automatizada a la API REST del proveedor (Viele & Sons v3).
 *   - Extrae los precios actuales de catálogo sin intervención humana.
 *   - Realiza la comparación contra los costos vigentes en base de datos.
 *   - Calcula el semáforo de inflación y el impacto financiero anual en dólares ($ USD) para las 15 sucursales.
 *
 * @businessRules
 *   - Utiliza credenciales corporativas seguras configuradas en variables de entorno.
 *   - Normaliza automáticamente SKUs, empaques y precios de caja.
 *   - Permite a los directivos actualizar el Radar con un solo clic desde la interfaz.
 *
 * @dataFlow
 *   Frontend (Botón "Sincronizar Ahora") -> POST -> syncVielePortalDirect -> Comparación en BD -> Radar de Precios en tiempo real.
 *
 * @notes
 *   - Tiempo promedio de ejecución: 1.2 a 1.8 segundos.
 *   - No requiere copiar ni pegar ningún texto o archivo.
 *   - Protegido con `verifyStaffAuth` (`allowedRoles: ['admin', 'supervisor']`, `allowCron: true`).
 *   - [2026-12-02] FIX (Oleada 3): Agregado `maxDuration = 60` y rechazo/filtrado estricto de glitches de precio `<= $0`
 *     o no finitos antes de construir la comparativa del Radar de Precios (devuelve HTTP 400 si 0 artículos son válidos).
 */
import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { syncVielePortalDirect } from '@/lib/vendor-scraper'
import { ItemComparisonResult } from '../route'
import { ESTIMATED_ANNUAL_VOLUMES, DEFAULT_ANNUAL_VOLUME } from '@/lib/constants/supplier-volumes'
import { verifyStaffAuth } from '@/lib/auth-server'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function POST(request: NextRequest) {
  try {
    const auth = await verifyStaffAuth(request, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
    if (!auth.authorized) {
      return auth.response || NextResponse.json({ success: false, error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
    }

    const body = await request.json().catch(() => ({}))
    const { supplierCode = 'VIELE' } = body

    // 1. Ejecutar el scraper / conector directo del proveedor
    const scrapeResult = await syncVielePortalDirect()

    if (!scrapeResult.success || scrapeResult.items.length === 0) {
      return NextResponse.json({
        success: false,
        error: scrapeResult.errorMessage || 'No se pudieron sincronizar los artículos del portal del proveedor.'
      }, { status: 400 })
    }

    const supabase = await getSupabaseAdminClient()

    // 2. Obtener el proveedor de la BD
    const { data: supplier } = await supabase
      .from('suppliers')
      .select('id, name, supplier_code')
      .eq('supplier_code', supplierCode)
      .single()

    const targetSupplierId = supplier?.id

    // 3. Cargar mapeos existentes para este proveedor
    let existingMappings: any[] = []
    if (targetSupplierId) {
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
            sku,
            purchase_unit_cost,
            quantity_per_unit,
            unit_measure,
            inventory_categories (name)
          )
        `)
        .eq('supplier_id', targetSupplierId)
      
      existingMappings = mappings || []
    }

    const mappingMap = new Map<string, any>()
    existingMappings.forEach((m: any) => {
      mappingMap.set(m.supplier_sku.toUpperCase(), m)
    })

    // 4. Comparar cada artículo y calcular variaciones e impacto anual (filtrando precios <= $0 / no finitos)
    const comparisons: ItemComparisonResult[] = []
    const skippedInvalidPriceSkus: string[] = []
    let totalIncreases = 0
    let totalDecreases = 0
    let totalUnchanged = 0
    let totalNew = 0
    let netAnnualImpactUsd = 0

    for (const parsed of scrapeResult.items) {
      const newCasePrice = Number(parsed.casePrice)
      if (!Number.isFinite(newCasePrice) || newCasePrice <= 0) {
        skippedInvalidPriceSkus.push(parsed.supplierSku)
        console.warn(`[SupplierPricesSyncAPI] ⚠️ Omitiendo SKU ${parsed.supplierSku} por precio inválido <= $0 (${parsed.casePrice})`)
        continue
      }

      const mapping = mappingMap.get(parsed.supplierSku)
      const masterItem = mapping?.inventory_items

      const packQty = mapping?.pack_quantity || parsed.packQuantity || 1
      const packUnit = mapping?.pack_unit || parsed.packUnit || 'CS'
      const newUnitCost = Number((newCasePrice / packQty).toFixed(4))

      let currentCasePrice = 0
      let currentUnitCost = 0
      let masterItemId: string | null = null
      let masterItemName: string | null = null
      let masterItemCategory: string | null = null

      if (masterItem) {
        masterItemId = masterItem.id
        masterItemName = masterItem.name
        masterItemCategory = masterItem.inventory_categories?.name || 'General'
        currentCasePrice = Number(masterItem.purchase_unit_cost) || 0
        currentUnitCost = Number((currentCasePrice / (masterItem.quantity_per_unit || packQty)).toFixed(4))
      }

      let diffAmount = 0
      let changePercent = 0
      let status: ItemComparisonResult['status'] = 'unchanged'

      if (!mapping || !masterItem) {
        status = mapping ? 'unmapped' : 'new_sku'
        totalNew++
      } else if (currentCasePrice <= 0) {
        status = 'new_sku'
        totalNew++
      } else {
        diffAmount = Number((newCasePrice - currentCasePrice).toFixed(2))
        changePercent = Number(((diffAmount / currentCasePrice) * 100).toFixed(2))

        if (diffAmount > 0.009) {
          status = 'increased'
          totalIncreases++
        } else if (diffAmount < -0.009) {
          status = 'decreased'
          totalDecreases++
        } else {
          status = 'unchanged'
          totalUnchanged++
        }
      }

      const annualEstimatedCases = ESTIMATED_ANNUAL_VOLUMES[parsed.supplierSku] || DEFAULT_ANNUAL_VOLUME
      const annualImpactUsd = Number((diffAmount * annualEstimatedCases).toFixed(2))

      netAnnualImpactUsd += annualImpactUsd

      comparisons.push({
        supplierSku: parsed.supplierSku,
        description: parsed.description || mapping?.supplier_description || '',
        packUnit,
        packQuantity: packQty,
        newCasePrice,
        newUnitCost,
        currentCasePrice,
        currentUnitCost,
        diffAmount,
        changePercent,
        status,
        masterItemId,
        masterItemName,
        masterItemCategory,
        annualEstimatedCases,
        annualImpactUsd
      })
    }

    if (comparisons.length === 0) {
      return NextResponse.json({
        success: false,
        error: 'El portal del proveedor devolvió 0 artículos con precio válido (> $0).',
        skippedInvalidPricesCount: skippedInvalidPriceSkus.length,
      }, { status: 400 })
    }

    return NextResponse.json({
      success: true,
      supplierCode: 'VIELE',
      supplierName: supplier?.name || 'Viele & Sons',
      totalParsed: scrapeResult.totalItems,
      skippedInvalidPricesCount: skippedInvalidPriceSkus.length,
      ...(skippedInvalidPriceSkus.length > 0 ? { skippedInvalidPriceSkus } : {}),
      durationMs: scrapeResult.durationMs,
      syncedAt: new Date().toISOString(),
      summary: {
        totalItems: comparisons.length,
        totalIncreases,
        totalDecreases,
        totalUnchanged,
        totalNew,
        netAnnualImpactUsd: Number(netAnnualImpactUsd.toFixed(2))
      },
      items: comparisons
    })
  } catch (error: any) {
    console.error('[SupplierPricesSyncAPI] Error:', error)
    return NextResponse.json({ success: false, error: error?.message || 'Error en la sincronización' }, { status: 500 })
  }
}
