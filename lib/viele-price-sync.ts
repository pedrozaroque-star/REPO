/**
 * @module lib/viele-price-sync
 * @description Motor de sincronización e inteligencia de precios entre el catálogo de compras
 *              de Viele & Sons (viele_items) y el Radar de Precios de Proveedores (supplier_price_history).
 *
 * @businessRules
 * - Marca oficial: Tacos Gavilan (estrictamente).
 * - Detección de variaciones de precios: si el precio por caja cambia en más de $0.009,
 *   se actualiza unit_price, se preserva previous_price, se calcula price_change_percent,
 *   y se asigna price_status ('increased' | 'decreased').
 * - Detección de nuevos artículos: cualquier producto nuevo que Viele agregue a su Order Guide
 *   se inserta automáticamente en viele_items con status 'new', imagen y categoría inferida.
 * - Sincronización con el Radar de Precios: se registra en supplier_price_history y se
 *   mantienen sincronizados los mapeos en supplier_item_mappings.
 * - Reconciliación automática de SKUs reemplazados: Si Viele & Sons cambia una clave
 *   (ej: EL4LID -> KDL76PP, EF4CLEA -> IC4FLCL), el motor migra automáticamente los niveles PAR
 *   de cada sucursal (viele_store_pars) y el orden de visualización (viele_store_sort_orders),
 *   desactivando el código obsoleto en viele_items para mantener 1:1 el catálogo oficial.
 * - Idempotencia: no duplica registros históricos si el precio no ha variado.
 *
 * @dataFlow
 * - Invocado por:
 *   1) /api/cron/sync-supplier-prices (Cron job diario lunes a viernes 6:00 AM PST).
 *   2) /api/viele/sync-prices (Sincronización bajo demanda con un clic en UI de compras).
 * - Destinos: Supabase viele_items, supplier_price_history, supplier_item_mappings, viele_store_pars, viele_store_sort_orders.
 *
 * @notes
 * - Errores de lectura/escritura se propagan; no reemplazar posiciones a partir de una lectura fallida.
 * - [2026-09-21] AUDITORÍA & ESTABILIDAD: syncVieleOrderGuides preserva estrictamente el orden personalizado (Drag & Drop)
 *   de cada sucursal al sincronizar, anexando productos nuevos al final con incremento determinista de posición.
 *   Los errores en inserción de PARs o de orden ahora marcan la sucursal con estatus 'error' en vez de reportar éxito falso.
 * - Respeta las reglas de no mutar columnas generadas en PostgreSQL.
 * - Las variaciones detectadas alimentan los semáforos de compras e informes ejecutivos.
 * - 2026-09-07 Fix: EL4LID migrado automáticamente a KDL76PP preservando PAR y orden.
 * - [2026-11-30] Hardening Wave 2: check estricto de `{ error }` en queries/writes de `supplier_item_mappings` e
 *   `inventory_items`, cascada de `purchase_unit_cost` antes de actualizar `viele_items.unit_price`, skip limpio de
 *   glitches `$0`/no finitos, preservación de `pack_quantity`/`pack_unit`/`base_unit` curados, deduplicación por SKU
 *   en `inventory_items`, clasificación segura de `baseUnit` para accesorios químicos (`QT10`, `POURSC`, `AEASFR`, `AEDISP`),
 *   `cleanPriceNumber` y `AbortSignal.timeout(15_000)` + guardado seguro `EROFS` en descarga de imágenes.
 * - [2026-12-02] FIX (Oleada 3): `syncVielePurchasesCatalog` ahora registra variaciones de precio en `supplier_price_history`
 *   con deduplicación de 7 días (sin duplicar entradas creadas por `cron_sync`), usando fecha calendario LA (`getLANowParts().calendarDate`),
 *   proyección escalar explícita en `viele_items`, `unit_cost = newPrice / packQty` real y convención canónica consistente para
 *   `previous_unit_cost` (almacena precio anterior por CAJA, 1:1 con `case_price`, `sync-supplier-prices`, `approve` y UI Radar).
 */

import fs from 'fs';
import path from 'path';
import { getSupabaseAdminClient } from '@/lib/supabase';
import { ParsedSupplierItem, cleanPriceNumber } from './supplier-price-parser';
import { isVieleSoda, isVieleChemical } from './viele-catalog-data';
import { parseVieleNonnegativeInteger } from './viele-catalog-validation';
import { loginViele, fetchVieleOrderGuide } from './viele-api';
import { getVieleStoreAccount, getVieleStoreAccounts, getMissingVieleStoreCredentialStoreIds } from './viele-credentials-server';
import { addDaysIso, getLANowParts } from './inventory/food-cost-sales-resolver';

/**
 * Diccionario oficial de reemplazos de SKUs de Viele & Sons.
 * Mapea códigos descontinuados/reemplazados a sus nuevos SKUs activos.
 */
export const VIELE_SKU_REPLACEMENTS: Record<string, { newCode: string; name: string }> = {
  'EL4LID': { newCode: 'KDL76PP', name: 'Karat - Flat Lid, Fits 4 oz Food Container, PP Plastic' },
  'EF4CLEA': { newCode: 'IC4FLCL', name: 'Infinite Chemical - Enzyme Floor Cleaner, 4/1 gal' },
};

/**
 * SKUs descontinuados por Viele & Sons que no deben estar activos
 */
export const VIELE_DISCONTINUED_SKUS = ['BDRPE'];

export interface VieleSyncSummary {
  success: boolean;
  totalScraped: number;
  totalUpdated: number;
  totalIncreases: number;
  totalDecreases: number;
  totalUnchanged: number;
  totalNew: number;
  newItemsList: string[];
  changedItemsList: Array<{
    itemCode: string;
    description: string;
    previousPrice: number;
    newPrice: number;
    changePercent: number;
    status: 'increased' | 'decreased';
  }>;
  durationMs: number;
  errorMessage?: string;
}

/**
 * Accesorios químicos que NO se miden por galón aunque pertenezcan a categoría de limpieza/químicos.
 */
const NON_GALLON_CHEMICAL_SKUS = new Set(['QT10', 'POURSC', 'AEASFR', 'AEDISP']);

/**
 * Infiere la unidad base (`gal` vs `pza`) para nuevos artículos de Viele & Sons.
 * Default `'pza'` salvo sodas BIB o químicos explícitamente líquidos/galón.
 */
function inferVieleBaseUnit(
  itemCode: string,
  description: string,
  packUnit: string,
  isSoda: boolean,
  isChemical: boolean
): 'gal' | 'pza' {
  if (isSoda) return 'gal';
  const upperCode = (itemCode || '').trim().toUpperCase();
  if (NON_GALLON_CHEMICAL_SKUS.has(upperCode)) return 'pza';

  if (isChemical) {
    const combined = `${description || ''} ${packUnit || ''}`.toLowerCase();
    const isNonLiquidAccessory = /\b(?:aerosol|dispenser|screen|paper|strip|roll|tablet|powder|pad|bag|bags)\b/i.test(combined);
    const isExplicitLiquidOrGallon = /\b(?:gal|gallons?|galones?|pail|jug|liquid|bleach)\b/i.test(combined);
    if (isExplicitLiquidOrGallon && !isNonLiquidAccessory) {
      return 'gal';
    }
  }

  return 'pza';
}

/**
 * Infiere la categoría del artículo para viele_items basándose en su descripción y código
 */
export function inferVieleCategory(description: string, itemCode: string): string {
  if (isVieleSoda(itemCode)) return 'Sodas (Bag-in-Box)';
  if (isVieleChemical(itemCode)) return 'Limpieza y Químicos';

  const desc = (description || '').toLowerCase();
  if (desc.includes('cup') || desc.includes('lid') || desc.includes('vaso') || desc.includes('tapa')) {
    return 'Vasos y Tapas';
  }
  if (desc.includes('bag') || desc.includes('bolsa') || desc.includes('seal2go')) {
    return 'Bolsas y Empaques';
  }
  if (desc.includes('foil') || desc.includes('aluminio') || desc.includes('pan') || desc.includes('steam')) {
    return 'Aluminio y Charolas';
  }
  if (desc.includes('napkin') || desc.includes('towel') || desc.includes('servilleta') || desc.includes('toalla')) {
    return 'Papel y Servilletas';
  }
  if (desc.includes('fork') || desc.includes('knife') || desc.includes('spoon') || desc.includes('cutlery') || desc.includes('straw') || desc.includes('toothpick')) {
    return 'Cubiertos y Desechables';
  }
  if (desc.includes('glove') || desc.includes('guante')) {
    return 'Seguridad e Higiene';
  }
  if (desc.includes('salt') || desc.includes('sugar') || desc.includes('creamer') || desc.includes('sweetener')) {
    return 'Condimentos y Especias';
  }

  return 'Insumos Generales';
}

/**
 * Sincroniza el catálogo de compras viele_items contra los artículos analizados del scraper de Viele
 */
export async function syncVielePurchasesCatalog(
  scrapedItems: ParsedSupplierItem[]
): Promise<VieleSyncSummary> {
  const startTime = Date.now();
  const supabase = await getSupabaseAdminClient();

  try {
    // 1. Obtener ID del proveedor VIELE
    const { data: supplier } = await supabase
      .from('suppliers')
      .select('id')
      .eq('supplier_code', 'VIELE')
      .single().throwOnError();

    const supplierId = supplier?.id;

    // 2. Obtener catálogo actual de viele_items (proyección escalar explícita)
    const { data: existingItems, error: itemsErr } = await supabase
      .from('viele_items')
      .select('item_code, description, uom, unit_price, category, sort_order, is_active, previous_price, price_change_percent, price_status');

    if (itemsErr) {
      throw new Error(`Error al leer viele_items: ${itemsErr.message}`);
    }

    // 2b. Obtener historial reciente en `supplier_price_history` (últimos 7 días calendario LA) para deduplicación
    //     cruzada con `cron_sync` y ejecuciones repetidas de `POST /api/viele/sync-prices`.
    const calendarDateLA = getLANowParts().calendarDate;
    const dedupeLookbackDate = addDaysIso(calendarDateLA, -7);
    const recentHistorySet = new Set<string>();
    if (supplierId) {
      const { data: recentHist, error: recentHistErr } = await supabase
        .from('supplier_price_history')
        .select('supplier_sku, case_price')
        .eq('supplier_id', supplierId)
        .gte('effective_date', dedupeLookbackDate);

      if (recentHistErr) {
        throw new Error(`Error al leer supplier_price_history reciente: ${recentHistErr.message}`);
      }
      for (const h of recentHist || []) {
        const skuKey = String(h.supplier_sku || '').trim().toUpperCase();
        const priceNum = Number(h.case_price);
        if (skuKey && Number.isFinite(priceNum) && priceNum > 0) {
          recentHistorySet.add(`${skuKey}|${priceNum.toFixed(2)}`);
        }
      }
    }

    const itemsMap = new Map<string, any>();
    let maxSortOrder = 0;
    (existingItems || []).forEach(item => {
      itemsMap.set(item.item_code.trim().toUpperCase(), item);
      if (item.sort_order && item.sort_order > maxSortOrder) {
        maxSortOrder = item.sort_order;
      }
    });

    const nowIso = new Date().toISOString();
    let totalUpdated = 0;
    let totalIncreases = 0;
    let totalDecreases = 0;
    let totalUnchanged = 0;
    let totalNew = 0;
    const newItemsList: string[] = [];
    const supplierHistoryInserts: Array<{
      supplier_id: string;
      supplier_sku: string;
      master_item_id: string | null;
      case_price: number;
      unit_cost: number;
      previous_unit_cost: number | null;
      change_percent: number;
      effective_date: string;
      source_type: string;
      notes: string;
      created_by: string;
    }> = [];
    const changedItemsList: Array<{
      itemCode: string;
      description: string;
      previousPrice: number;
      newPrice: number;
      changePercent: number;
      status: 'increased' | 'decreased';
    }> = [];

    // 3. Procesar cada artículo extraído del Order Guide de Viele
    for (const scraped of scrapedItems) {
      const code = (scraped.supplierSku || '').trim().toUpperCase();
      if (!code) continue;

      const newPrice = scraped.casePrice;
      if (!Number.isFinite(newPrice) || newPrice <= 0) {
        console.warn(`[VielePriceSync] ⚠️ Saltando ${code} por precio inválido o $0 (${String(newPrice)}) para evitar corrupción en catálogo/inventario.`);
        continue;
      }
      const existing = itemsMap.get(code);

      if (!existing) {
        // PRODUCTO NUEVO DETECTADO EN VIELE
        totalNew++;
        maxSortOrder++;
        newItemsList.push(code);

        const isSoda = isVieleSoda(code);
        const isChemical = isVieleChemical(code);
        const category = inferVieleCategory(scraped.description, code);

        const newItemPayload = {
          item_code: code,
          description: scraped.description,
          uom: scraped.packUnit || 'CS',
          unit_price: newPrice,
          category,
          image_file: `/images/viele/${code}.jpg`,
          sort_order: maxSortOrder,
          is_active: true,
          is_soda: isSoda,
          is_chemical: isChemical,
          is_taxable: false,
          previous_price: null,
          price_change_percent: null,
          price_changed_at: nowIso,
          price_status: 'new',
          last_scanned_at: nowIso
        };

        const { error: insertErr } = await supabase
          .from('viele_items')
          .insert([newItemPayload]);

        if (insertErr) {
          throw new Error(`Error al insertar ${code}: ${insertErr.message}`);
        }
        itemsMap.set(code, newItemPayload);
        console.log(`[VielePriceSync] ✨ Nuevo producto registrado en viele_items: ${code} - ${scraped.description} ($${newPrice})`);

        // Crear/vincular también en inventory_items + supplier_item_mappings para que quede visible en Recetas y Food Cost
        if (supplierId) {
          const packQty = Number.isFinite(scraped.packQuantity) && scraped.packQuantity > 0 ? scraped.packQuantity : 1;
          const packUnit = scraped.packUnit || 'CS';
          const baseUnit = inferVieleBaseUnit(code, scraped.description, packUnit, isSoda, isChemical);

          const { data: existingMap, error: existingMapErr } = await supabase
            .from('supplier_item_mappings')
            .select('id, master_item_id, pack_quantity, pack_unit, base_unit')
            .eq('supplier_id', supplierId)
            .eq('supplier_sku', code)
            .maybeSingle();

          if (existingMapErr) {
            throw new Error(`Error al consultar supplier_item_mappings para ${code}: ${existingMapErr.message}`);
          }

          let masterItemId: string | null = existingMap?.master_item_id || null;

          if (!masterItemId) {
            // Verificar si ya existe un inventory_items con el mismo SKU antes de insertar duplicado
            const { data: existingInv, error: existingInvErr } = await supabase
              .from('inventory_items')
              .select('id')
              .eq('sku', code)
              .order('id', { ascending: true })
              .limit(1)
              .maybeSingle();

            if (existingInvErr) {
              throw new Error(`Error al buscar inventory_items existente por SKU ${code}: ${existingInvErr.message}`);
            }

            if (existingInv?.id) {
              masterItemId = existingInv.id;
            } else {
              const { data: createdInv, error: createInvErr } = await supabase
                .from('inventory_items')
                .insert({
                  sku: code,
                  name: scraped.description || code,
                  purchase_unit_cost: newPrice,
                  quantity_per_unit: packQty,
                  unit_type: packUnit,
                  unit_measure: baseUnit,
                  is_bodega: false,
                  yield_percent: 100,
                })
                .select('id')
                .single();

              if (createInvErr || !createdInv?.id) {
                throw new Error(`Error al crear inventory_items para ${code}: ${createInvErr?.message || 'sin ID retornado'}`);
              }
              masterItemId = createdInv.id;
            }
          }

          if (existingMap) {
            // Preservar pack_quantity / pack_unit / base_unit curados positivos en conflictos existentes;
            // solo vincular master_item_id si estaba nulo (y rellenar campos faltantes).
            const mapPatch: Record<string, any> = {};
            if (!existingMap.master_item_id && masterItemId) {
              mapPatch.master_item_id = masterItemId;
            }
            if (!(Number(existingMap.pack_quantity) > 0)) {
              mapPatch.pack_quantity = packQty;
            }
            if (!existingMap.pack_unit) {
              mapPatch.pack_unit = packUnit;
            }
            if (!existingMap.base_unit) {
              mapPatch.base_unit = baseUnit;
            }
            if (Object.keys(mapPatch).length > 0) {
              const { error: patchMapErr } = await supabase
                .from('supplier_item_mappings')
                .update(mapPatch)
                .eq('id', existingMap.id);
              if (patchMapErr) {
                throw new Error(`Error al actualizar supplier_item_mappings para ${code}: ${patchMapErr.message}`);
              }
            }
          } else {
            const { error: insertMapErr } = await supabase
              .from('supplier_item_mappings')
              .insert({
                supplier_id: supplierId,
                supplier_sku: code,
                supplier_description: scraped.description,
                master_item_id: masterItemId,
                pack_quantity: packQty,
                pack_unit: packUnit,
                base_unit: baseUnit,
                is_primary: true
              });
            if (insertMapErr) {
              throw new Error(`Error al insertar supplier_item_mappings para ${code}: ${insertMapErr.message}`);
            }
          }
        }
      } else {
        // PRODUCTO EXISTENTE: VERIFICAR VARIACIÓN DE PRECIO
        const currentPrice = Number(existing.unit_price) || 0;
        const diff = Number((newPrice - currentPrice).toFixed(2));

        if (Math.abs(diff) > 0.009 && newPrice > 0) {
          // VARIACIÓN DETECTADA
          const changePercent = currentPrice > 0 
            ? Number(((diff / currentPrice) * 100).toFixed(2)) 
            : 0;
          const status: 'increased' | 'decreased' = diff > 0 ? 'increased' : 'decreased';

          if (diff > 0) totalIncreases++;
          else totalDecreases++;
          totalUpdated++;

          changedItemsList.push({
            itemCode: code,
            description: existing.description || scraped.description,
            previousPrice: currentPrice,
            newPrice,
            changePercent,
            status
          });

          // 1. Cascada a `inventory_items.purchase_unit_cost` ANTES de actualizar `viele_items.unit_price`.
          //    Si la lectura del mapeo o la escritura en inventory_items falla, lanzamos error antes de marcar
          //    viele_items como actualizado para que ningún fallo transitorio deje Food Cost obsoleto permanentemente.
          let resolvedMasterItemId: string | null = null;
          let resolvedPackQty = Number.isFinite(scraped.packQuantity) && scraped.packQuantity > 0 ? scraped.packQuantity : 1;

          if (supplierId) {
            const { data: mapRow, error: mapErr } = await supabase
              .from('supplier_item_mappings')
              .select('master_item_id, pack_quantity')
              .eq('supplier_id', supplierId)
              .eq('supplier_sku', code)
              .maybeSingle();

            if (mapErr) {
              throw new Error(`Error al consultar supplier_item_mappings para ${code}: ${mapErr.message}`);
            }

            if (Number(mapRow?.pack_quantity) > 0) {
              resolvedPackQty = Number(mapRow!.pack_quantity);
            }

            if (mapRow?.master_item_id) {
              resolvedMasterItemId = mapRow.master_item_id;
              const { error: invUpdateErr } = await supabase
                .from('inventory_items')
                .update({ purchase_unit_cost: newPrice, updated_at: nowIso })
                .eq('id', mapRow.master_item_id);

              if (invUpdateErr) {
                throw new Error(`Error al actualizar purchase_unit_cost en inventory_items para ${code}: ${invUpdateErr.message}`);
              }
            }
          }

          // 2. Actualizar `viele_items.unit_price` solo tras confirmar cascada exitosa
          const { error: updateErr } = await supabase
            .from('viele_items')
            .update({
              unit_price: newPrice,
              previous_price: currentPrice,
              price_change_percent: changePercent,
              price_changed_at: nowIso,
              price_status: status,
              last_scanned_at: nowIso,
              updated_at: nowIso
            })
            .eq('item_code', code);

          if (updateErr) {
            throw new Error(`Error al actualizar ${code}: ${updateErr.message}`);
          }

          // 3. Registrar variación en `supplier_price_history` con deduplicación (7 días calendario LA)
          if (supplierId) {
            const dedupeKey = `${code}|${newPrice.toFixed(2)}`;
            if (!recentHistorySet.has(dedupeKey)) {
              recentHistorySet.add(dedupeKey);
              const newUnitCost = Number((newPrice / resolvedPackQty).toFixed(4));
              supplierHistoryInserts.push({
                supplier_id: supplierId,
                supplier_sku: code,
                master_item_id: resolvedMasterItemId,
                case_price: newPrice,
                unit_cost: newUnitCost,
                // Convención canónica Radar de Precios (consistente con sync-supplier-prices, approve y UI):
                // `previous_unit_cost` almacena el precio anterior por CAJA para compararse 1:1 con `case_price`.
                previous_unit_cost: currentPrice > 0 ? currentPrice : null,
                change_percent: changePercent,
                effective_date: calendarDateLA,
                source_type: 'viele_sync',
                notes: `Sincronización Viele & Sons: $${currentPrice.toFixed(2)} → $${newPrice.toFixed(2)} (${diff > 0 ? '+' : ''}${changePercent}%).`,
                created_by: 'Viele Price Sync',
              });
            }
          }

          itemsMap.set(code, { ...existing, unit_price: newPrice });
        } else {
          // PRECIO SIN CAMBIO
          totalUnchanged++;
          // Actualizar solo marca de tiempo de escaneo
          await supabase
            .from('viele_items')
            .update({
              last_scanned_at: nowIso
            })
            .eq('item_code', code).throwOnError();
        }
      }
    }

    // 3b. Persistir variaciones nuevas en `supplier_price_history` (sin duplicar entradas previas de cron_sync/viele_sync)
    if (supplierHistoryInserts.length > 0) {
      const { error: historyInsertErr } = await supabase
        .from('supplier_price_history')
        .insert(supplierHistoryInserts);

      if (historyInsertErr) {
        throw new Error(`Error al insertar variaciones en supplier_price_history: ${historyInsertErr.message}`);
      }
      console.log(`[VielePriceSync] 📝 Registradas ${supplierHistoryInserts.length} variaciones nuevas en supplier_price_history.`);
    }

    // 4. Reconciliación automática de SKUs reemplazados y descontinuados
    for (const [oldCode, replacement] of Object.entries(VIELE_SKU_REPLACEMENTS)) {
      const newCode = replacement.newCode;

      // a) Migrar viele_store_pars si aún quedan tiendas con el código viejo
      const { data: oldPars } = await supabase
        .from('viele_store_pars')
        .select('id, store_id, par_quantity')
        .eq('item_code', oldCode).throwOnError();

      if (oldPars && oldPars.length > 0) {
        const { data: newPars } = await supabase
          .from('viele_store_pars')
          .select('id, store_id')
          .eq('item_code', newCode).throwOnError();

        const newParsStoreIds = new Set((newPars || []).map(p => p.store_id));

        for (const oldPar of oldPars) {
          if (newParsStoreIds.has(oldPar.store_id)) {
            await supabase.from('viele_store_pars').delete().eq('id', oldPar.id).throwOnError();
          } else {
            await supabase
              .from('viele_store_pars')
              .update({ item_code: newCode })
              .eq('id', oldPar.id).throwOnError();
          }
        }
        console.log(`[VielePriceSync] 🔄 Migrados ${oldPars.length} registros de PAR: ${oldCode} -> ${newCode}`);
      }

      // b) Migrar viele_store_sort_orders
      const { data: oldSorts } = await supabase
        .from('viele_store_sort_orders')
        .select('store_id, sort_order')
        .eq('item_code', oldCode).throwOnError();

      if (oldSorts && oldSorts.length > 0) {
        for (const s of oldSorts) {
          const { data: existingNewSort } = await supabase
            .from('viele_store_sort_orders')
            .select('store_id')
            .eq('store_id', s.store_id)
            .eq('item_code', newCode)
            .maybeSingle().throwOnError();

          if (existingNewSort) {
            await supabase
              .from('viele_store_sort_orders')
              .delete()
              .eq('store_id', s.store_id)
              .eq('item_code', oldCode).throwOnError();
          } else {
            await supabase
              .from('viele_store_sort_orders')
              .update({ item_code: newCode })
              .eq('store_id', s.store_id)
              .eq('item_code', oldCode).throwOnError();
          }
        }
      }

      // c) Desactivar SKU obsoleto en viele_items
      await supabase
        .from('viele_items')
        .update({ is_active: false })
        .eq('item_code', oldCode).throwOnError();
    }

    // 5. Desactivar artículos descontinuados confirmados
    for (const discCode of VIELE_DISCONTINUED_SKUS) {
      await supabase
        .from('viele_items')
        .update({ is_active: false })
        .eq('item_code', discCode).throwOnError();
    }

    const durationMs = Date.now() - startTime;
    console.log(`[VielePriceSync] ✅ Sincronización de catálogo compras completada en ${durationMs}ms: ${scrapedItems.length} escaneados, ${totalIncreases} aumentos, ${totalDecreases} rebajas, ${totalNew} nuevos, ${totalUnchanged} sin cambio.`);

    return {
      success: true,
      totalScraped: scrapedItems.length,
      totalUpdated,
      totalIncreases,
      totalDecreases,
      totalUnchanged,
      totalNew,
      newItemsList,
      changedItemsList,
      durationMs
    };
  } catch (err: any) {
    console.error('[VielePriceSync] ❌ Error fatal en syncVielePurchasesCatalog:', err);
    return {
      success: false,
      totalScraped: scrapedItems.length,
      totalUpdated: 0,
      totalIncreases: 0,
      totalDecreases: 0,
      totalUnchanged: 0,
      totalNew: 0,
      newItemsList: [],
      changedItemsList: [],
      durationMs: Date.now() - startTime,
      errorMessage: err.message
    };
  }
}

/**
 * Resultado de la sincronización de Order Guides por tienda
 */
export interface OrderGuideSyncResult {
  success: boolean;
  storesSynced: number;
  storesFailed: number;
  totalItemsSynced: number;
  newItemsDetected: string[];
  durationMs: number;
  details: Array<{ storeId: number; storeName: string; items: number; status: 'ok' | 'error'; error?: string }>;
}

/**
 * Sincroniza el Order Guide de Viele & Sons para TODAS las tiendas.
 * - Login real a cada cuenta de tienda en V&S
 * - Extrae la lista completa del Order Guide con su posición (DisplayOrder)
 * - Conserva posiciones locales, anexa SKU nuevos y retira únicamente SKU ausentes del guide completo.
 * - Si detecta un item nuevo que no existe en viele_items, lo inserta automáticamente
 */
export async function syncVieleOrderGuides(): Promise<OrderGuideSyncResult> {
  const startTime = Date.now();
  const supabase = await getSupabaseAdminClient();
  const details: OrderGuideSyncResult['details'] = [];
  const allNewItems: string[] = [];
  let totalItemsSynced = 0;
  const missingCredentialStoreIds = getMissingVieleStoreCredentialStoreIds();

  // Una sincronización de las 15 tiendas nunca debe reportar éxito parcial por una
  // configuración incompleta: evita que un secreto omitido parezca un catálogo actualizado.
  if (missingCredentialStoreIds.length > 0) {
    return {
      success: false,
      storesSynced: 0,
      storesFailed: missingCredentialStoreIds.length,
      totalItemsSynced: 0,
      newItemsDetected: [],
      durationMs: Date.now() - startTime,
      details: missingCredentialStoreIds.map(storeId => ({
        storeId,
        storeName: `Tienda #${storeId}`,
        items: 0,
        status: 'error' as const,
        error: 'Credencial de Viele no configurada en el entorno del servidor'
      }))
    };
  }

  // Obtener catálogo existente para detectar items nuevos
  const { data: existingItems } = await supabase
    .from('viele_items')
    .select('item_code').throwOnError();
  const existingCodes = new Set((existingItems || []).map(i => i.item_code.trim().toUpperCase()));

  // Obtener max sort_order actual para asignar a items nuevos
  const { data: maxSortData } = await supabase
    .from('viele_items')
    .select('sort_order')
    .order('sort_order', { ascending: false })
    .limit(1).throwOnError();
  let maxSortOrder = maxSortData?.[0]?.sort_order || 0;

  const storeIds = getVieleStoreAccounts().map(account => account.storeId);

  for (const storeId of storeIds) {
    const account = getVieleStoreAccount(storeId);
    if (!account) continue;

    try {
      // 1. Login a la tienda
      const loginRes = await loginViele(account.email, account.password);
      if (!loginRes.success) {
        details.push({ storeId, storeName: account.storeName, items: 0, status: 'error', error: `Login falló: ${loginRes.error}` });
        continue;
      }

      // 2. Jalar Order Guide
      const guideRes = await fetchVieleOrderGuide(loginRes.cookieHeader);
      if (!guideRes.success || !guideRes.items || guideRes.items.length === 0) {
        details.push({ storeId, storeName: account.storeName, items: 0, status: 'error', error: `Order Guide vacío: ${guideRes.error || 'sin items'}` });
        continue;
      }

      const guideItems = guideRes.items;
      const guideCodes = guideItems.map(item => (item.ItemID || '').trim().toUpperCase());
      if (guideCodes.some(code => !code) || new Set(guideCodes).size !== guideCodes.length) {
        throw new Error('Order Guide contiene SKU vacíos o duplicados; membresía preservada.');
      }

      // Obtener PARs existentes de esta tienda para sincronizar productos nuevos en viele_store_pars
      const { data: existingStorePars } = await supabase
        .from('viele_store_pars')
        .select('item_code')
        .eq('store_id', storeId).throwOnError();
      const existingParCodes = new Set((existingStorePars || []).map(p => p.item_code.trim().toUpperCase()));
      const missingParInserts: Array<{ store_id: number; item_code: string; par_quantity: number; updated_at: string }> = [];

      // Obtener ordenamiento previo existente en la tienda para preservar Drag & Drop personalizado
      const { data: existingStoreSort } = await supabase
        .from('viele_store_sort_orders')
        .select('item_code, sort_order')
        .eq('store_id', storeId)
        .order('sort_order', { ascending: true }).throwOnError();

      const hasPreviousSort = Boolean(existingStoreSort && existingStoreSort.length > 0);
      const existingSortMap = new Map<string, number>(
        (existingStoreSort || []).map(s => [s.item_code.trim().toUpperCase(), s.sort_order])
      );
      let nextCustomSortOrder = (existingStoreSort || []).reduce((max, s) => Math.max(max, s.sort_order), 0);

      // 3. Preparar upserts para viele_store_sort_orders
      const sortUpserts: Array<{ store_id: number; item_code: string; sort_order: number; updated_at: string }> = [];
      const nowIso = new Date().toISOString();

      for (let i = 0; i < guideItems.length; i++) {
        const item = guideItems[i];
        const itemCode = (item.ItemID || '').trim().toUpperCase();
        if (!itemCode) continue;

        let position: number;
        if (hasPreviousSort) {
          // Si el producto ya tenía una posición asignada por la tienda, se respeta estrictamente
          if (existingSortMap.has(itemCode)) {
            position = existingSortMap.get(itemCode)!;
          } else {
            // Si es un producto nuevo que la tienda no tenía, se anexa al final
            nextCustomSortOrder++;
            position = nextCustomSortOrder;
          }
        } else {
          // Si la tienda nunca ha personalizado su orden, se usa la posición oficial de V&S Order Guide
          position = parseInt(item.DisplayOrder) || (i + 1);
        }

        sortUpserts.push({
          store_id: storeId,
          item_code: itemCode,
          sort_order: position,
          updated_at: nowIso
        });

        // Asegurar que el item exista en viele_store_pars para esta tienda
        if (!existingParCodes.has(itemCode)) {
          const remotePar = item.Par === '' || item.Par == null ? 0 : parseVieleNonnegativeInteger(item.Par);
          if (remotePar === null) throw new Error(`PAR oficial inválido para ${itemCode}`);
          missingParInserts.push({
            store_id: storeId,
            item_code: itemCode,
            par_quantity: remotePar,
            updated_at: nowIso
          });
          existingParCodes.add(itemCode);
        }

        // 4. Detectar items nuevos que no existen en viele_items
        if (!existingCodes.has(itemCode)) {
          maxSortOrder++;
          const isSoda = isVieleSoda(itemCode);
          const isChemical = isVieleChemical(itemCode);
          const category = inferVieleCategory(item.Description || '', itemCode);
          const parsedPrice = cleanPriceNumber(item.Price);
          const price = parsedPrice > 0 ? parsedPrice : 0;

          const { error: insertErr } = await supabase
            .from('viele_items')
            .insert([{
              item_code: itemCode,
              description: (item.Description || '').trim(),
              uom: (item.UnitOfMeasure || 'CS').toUpperCase(),
              unit_price: price,
              category,
              image_file: `/images/viele/${itemCode}.jpg`,
              sort_order: maxSortOrder,
              is_active: true,
              is_soda: isSoda,
              is_chemical: isChemical,
              is_taxable: false,
              price_status: 'new',
              last_scanned_at: nowIso
            }]);

          if (insertErr) throw new Error(`Error al insertar ${itemCode}: ${insertErr.message}`);
          {
            existingCodes.add(itemCode);
            allNewItems.push(itemCode);
            console.log(`[OrderGuideSync] ✨ Nuevo item detectado en ${account.storeName}: ${itemCode} - ${item.Description}`);

            // Descargar imagen oficial desde CDN de Viele & Sons si está disponible
            if (item.ImageFile) {
              try {
                const safeRemoteFile = path.basename(String(item.ImageFile).trim());
                const safeLocalCode = itemCode.replace(/[^A-Z0-9_-]/gi, '');
                if (safeRemoteFile && safeLocalCode) {
                  const imgUrl = `https://shop.vieleandsons.com/catalog/items/${encodeURIComponent(safeRemoteFile)}`;
                  const imgRes = await fetch(imgUrl, {
                    headers: { Cookie: loginRes.cookieHeader },
                    signal: AbortSignal.timeout(15_000),
                  });
                  if (imgRes.ok) {
                    const imgBuf = Buffer.from(await imgRes.arrayBuffer());
                    const imgDir = path.join(process.cwd(), 'public', 'images', 'viele');
                    try {
                      if (!fs.existsSync(imgDir)) fs.mkdirSync(imgDir, { recursive: true });
                      fs.writeFileSync(path.join(imgDir, `${safeLocalCode}.jpg`), imgBuf);
                      console.log(`[OrderGuideSync] 🖼️ Imagen oficial descargada para ${safeLocalCode} desde Viele CDN`);
                    } catch (fsErr: any) {
                      if (fsErr?.code === 'EROFS' || fsErr?.code === 'EACCES' || fsErr?.code === 'EPERM') {
                        console.warn(`[OrderGuideSync] ℹ️ Sistema de archivos de solo lectura (${fsErr.code}); omitiendo guardado local de imagen para ${safeLocalCode}`);
                      } else {
                        throw fsErr;
                      }
                    }
                  }
                }
              } catch (imgErr: any) {
                console.warn(`[OrderGuideSync] ⚠️ No se pudo descargar imagen para ${itemCode}:`, imgErr?.message || imgErr);
              }
            }
          }
        }
      }

      // 5. Sincronizar sort orders de esta tienda preservando membresía y orden personalizado
      let sortSyncFailed = false;
      if (sortUpserts.length > 0) {
        // Upsert atómico por (store_id, item_code) sin borrar todo indiscriminadamente
        const { error: upsertErr } = await supabase
          .from('viele_store_sort_orders')
          .upsert(sortUpserts, { onConflict: 'store_id,item_code' });

        if (upsertErr) {
          console.warn(`[OrderGuideSync] ⚠️ Error en upsert de sort orders para ${account.storeName}:`, upsertErr.message);
          sortSyncFailed = true;
          details.push({ storeId, storeName: account.storeName, items: sortUpserts.length, status: 'error', error: `Sort error: ${upsertErr.message}` });
        } else {
          // Limpiar productos que hayan sido retirados permanentemente del Order Guide de Viele & Sons
          const activeCodes = new Set(guideItems.map(g => (g.ItemID || '').trim().toUpperCase()));
          const obsoleteCodes = (existingStoreSort || [])
            .filter(s => !activeCodes.has(s.item_code.trim().toUpperCase()))
            .map(s => s.item_code);

          if (obsoleteCodes.length > 0) {
            await supabase
              .from('viele_store_sort_orders')
              .delete()
              .eq('store_id', storeId)
              .in('item_code', obsoleteCodes).throwOnError();
            console.log(`[OrderGuideSync] 🧹 Removidos ${obsoleteCodes.length} items obsoletos de viele_store_sort_orders para ${account.storeName}`);
          }
        }
      }

      // 6. Si hay items nuevos en el Order Guide sin registro en viele_store_pars, insertarlos
      let parSyncFailed = false;
      if (missingParInserts.length > 0) {
        const { error: parErr } = await supabase
          .from('viele_store_pars')
          .insert(missingParInserts);

        if (parErr) {
          console.warn(`[OrderGuideSync] ⚠️ Error insertando PARs para ${account.storeName}:`, parErr.message);
          parSyncFailed = true;
        } else {
          console.log(`[OrderGuideSync] 📌 ${missingParInserts.length} nuevos productos vinculados en viele_store_pars para ${account.storeName}`);
        }
      }

      if (!sortSyncFailed) {
        if (parSyncFailed) {
          details.push({ storeId, storeName: account.storeName, items: sortUpserts.length, status: 'error', error: 'Error insertando PARs faltantes' });
        } else {
          totalItemsSynced += sortUpserts.length;
          details.push({ storeId, storeName: account.storeName, items: sortUpserts.length, status: 'ok' });
        }
      }
    } catch (err: any) {
      console.error(`[OrderGuideSync] ❌ Error en ${account.storeName}:`, err.message);
      details.push({ storeId, storeName: account.storeName, items: 0, status: 'error', error: err.message });
    }
  }

  const durationMs = Date.now() - startTime;
  const storesSynced = details.filter(d => d.status === 'ok').length;
  const storesFailed = details.filter(d => d.status === 'error').length;

  console.log(`[OrderGuideSync] ✅ Completado en ${durationMs}ms: ${storesSynced}/${storeIds.length} tiendas, ${totalItemsSynced} items, ${allNewItems.length} nuevos.`);

  return {
    success: storesFailed === 0,
    storesSynced,
    storesFailed,
    totalItemsSynced,
    newItemsDetected: allNewItems,
    durationMs,
    details
  };
}
