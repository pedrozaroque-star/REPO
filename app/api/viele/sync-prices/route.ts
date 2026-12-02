/**
 * @module api/viele/sync-prices
 * @description Endpoint para sincronización bajo demanda de precios de Viele & Sons desde la UI.
 *              Ejecuta el scraper en vivo contra shop.vieleandsons.com, detecta variaciones
 *              y actualiza el catálogo de compras viele_items y el Radar de Precios.
 *
 * @businessRules
 * - Marca oficial: Tacos Gavilan
 * - Solo accesible para administradores o invocaciones cron autorizadas.
 * - Detecta variaciones de precio (aumentos/rebajas) y nuevos SKUs.
 * - Actualiza timestamp last_scanned_at en todos los productos escaneados.
 *
 * @dataFlow
 * - Frontend (/admin/compras/viele) -> POST /api/viele/sync-prices
 * - syncVielePortalDirect -> syncVielePurchasesCatalog -> Supabase (viele_items, supplier_price_history)
 *
 * @notes
 * - [2026-11-30] Hardening Wave 2: filtra glitches `casePrice <= 0` / no finitos antes de sincronizar,
 *   invalida `food_cost_daily_cache` también cuando `totalNew > 0` y verifica explícitamente `{ error }` en el delete.
 */

import { NextResponse } from 'next/server';
import { syncVielePortalDirect } from '@/lib/vendor-scraper';
import { syncVielePurchasesCatalog } from '@/lib/viele-price-sync';
import { verifyVieleAuth } from '@/lib/viele-auth';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: Request) {
  const startTime = Date.now();

  try {
    // 1. Verificación de autenticación y autorización (Admin o Cron)
    const auth = await verifyVieleAuth(req, { allowCron: true });
    if (!auth.authorized) {
      return NextResponse.json({ success: false, error: auth.error }, { status: auth.status || 401 });
    }
    if (!auth.isCron && auth.role !== 'admin') {
      return NextResponse.json({ success: false, error: 'Acceso denegado: solo administradores pueden sincronizar precios.' }, { status: 403 });
    }

    // 2. Scraping en vivo desde Viele & Sons
    const scrapeResult = await syncVielePortalDirect();

    if (!scrapeResult.success || scrapeResult.items.length === 0) {
      return NextResponse.json({
        success: false,
        error: scrapeResult.errorMessage || 'No se pudieron extraer los artículos de Viele & Sons.'
      }, { status: 500 });
    }

    // Filtrar glitches del portal ($0 o precios no finitos) antes de sincronizar catálogo/inventario
    const validItems = scrapeResult.items.filter(
      (item) => Number.isFinite(item.casePrice) && item.casePrice > 0
    );
    const skippedInvalidCount = scrapeResult.items.length - validItems.length;
    if (skippedInvalidCount > 0) {
      console.warn(`[Api:VieleSyncPrices] ⚠️ Omitidos ${skippedInvalidCount} artículos con casePrice <= 0 o no finito.`);
    }
    if (validItems.length === 0) {
      return NextResponse.json({
        success: false,
        error: 'No se encontraron artículos con precio válido (> $0) en Viele & Sons.'
      }, { status: 500 });
    }

    // 3. Sincronizar catálogo de compras y radar de precios
    const syncSummary = await syncVielePurchasesCatalog(validItems);

    if (!syncSummary.success) {
      return NextResponse.json({
        success: false,
        error: syncSummary.errorMessage || 'Error al actualizar base de datos.'
      }, { status: 500 });
    }

    // Invalidar caché de food cost de los últimos 7 días LA si hubo cambios de precio o artículos nuevos
    let cacheInvalidated = false;
    let cacheInvalidationError: string | null = null;
    if (syncSummary.totalUpdated > 0 || syncSummary.totalNew > 0) {
      try {
        const { getSupabaseAdminClient } = await import('@/lib/supabase');
        const { addDaysIso, getBusinessDateLA } = await import('@/lib/inventory/food-cost-sales-resolver');
        const sb = await getSupabaseAdminClient();
        const { error: delErr } = await sb
          .from('food_cost_daily_cache')
          .delete()
          .gte('business_date', addDaysIso(getBusinessDateLA(), -7));
        if (delErr) {
          cacheInvalidationError = delErr.message;
          console.error('[Api:VieleSyncPrices] ❌ Error invalidando food_cost_daily_cache:', delErr.message);
        } else {
          cacheInvalidated = true;
        }
      } catch (cacheErr: any) {
        cacheInvalidationError = cacheErr?.message || String(cacheErr);
        console.error('[Api:VieleSyncPrices] ❌ Cache invalidation error:', cacheInvalidationError);
      }
    }

    return NextResponse.json({
      success: true,
      data: {
        totalScraped: syncSummary.totalScraped,
        totalUpdated: syncSummary.totalUpdated,
        totalIncreases: syncSummary.totalIncreases,
        totalDecreases: syncSummary.totalDecreases,
        totalUnchanged: syncSummary.totalUnchanged,
        totalNew: syncSummary.totalNew,
        newItemsList: syncSummary.newItemsList,
        changedItemsList: syncSummary.changedItemsList,
        cacheInvalidated,
        ...(cacheInvalidationError ? { cacheInvalidationError } : {}),
        durationMs: Date.now() - startTime
      }
    });
  } catch (err: any) {
    console.error('[Api:VieleSyncPrices] ❌ Error:', err);
    return NextResponse.json({
      success: false,
      error: err.message || 'Error interno al sincronizar precios.'
    }, { status: 500 });
  }
}
