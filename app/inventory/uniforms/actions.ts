'use server';

/**
 * @module uniformsActions
 * @description Server actions para la gestión de inventario, venta de uniformes y sincronización acumulativa con Caja Fuerte.
 * @businessRules 
 * - stores.id es un valor numérico (int), no UUID.
 * - Los supervisores/admins ven todas las tiendas; los gerentes solo las asignadas.
 * - Un empleado nuevo recibe: 6 playeras, 1 gorra, 1 chamarra.
 * - Las transacciones de daño/intercambio deducen inventario pero no tienen costo ($0).
 * - Las ventas parciales se permiten si no hay suficiente stock.
 * - Sincronización Caja Fuerte <-> Uniformes: El saldo de uniformes en Caja Fuerte (totalInSafe) es acumulativo:
 *   totalInSafe = último conteo en safe_counts.uniforms_amount + ventas activas (employee_sale / customer_sale) posteriores a safe_counts.counted_at.
 * @dataFlow Cliente -> Server Actions -> Supabase Admin Client -> Base de Datos
 * @notes No se usan mocks, todo interactúa con la base de datos real.
 */

import { cookies, headers } from 'next/headers';
import { verifyAuthTokenAsync, getCronSecret, type DecodedToken } from '@/lib/auth-server';
import { getSupabaseAdminClient } from '@/lib/supabase';
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display';
import { getBusinessDate, getDefaultMinStock, parseUniformCategoryAndSize, type UniformCategory, type UniformSize, type UniformsSafeBalance } from './utils';

async function requireUniformsStaffAuth(explicitToken?: string): Promise<DecodedToken | { id: string; email: string; role: string }> {
  const cronSecret = getCronSecret();

  let headerAuth: string | null = null;
  let headerCron: string | null = null;
  let headerCookie = '';
  try {
    const hdrs = await headers();
    headerAuth = hdrs.get('authorization') || hdrs.get('Authorization');
    headerCron = hdrs.get('x-cron-auth') || headerAuth;
    headerCookie = hdrs.get('cookie') || hdrs.get('Cookie') || '';
  } catch {
    // Outside Next.js request store
  }

  if (cronSecret && headerCron && (headerCron === `Bearer ${cronSecret}` || headerCron === cronSecret)) {
    return { id: 'cron', email: 'cron@tacosgavilan.com', role: 'admin' };
  }

  const candidates: string[] = [];
  if (explicitToken && typeof explicitToken === 'string' && explicitToken.trim()) {
    const clean = explicitToken.startsWith('Bearer ') ? explicitToken.slice(7).trim() : explicitToken.trim();
    if (clean) candidates.push(clean);
  }
  if (headerAuth?.startsWith('Bearer ')) {
    const bearer = headerAuth.slice(7).trim();
    if (bearer && !candidates.includes(bearer)) candidates.push(bearer);
  }
  try {
    const cookieStore = await cookies();
    const cookieToken = cookieStore.get('teg_token')?.value?.trim();
    if (cookieToken && !candidates.includes(cookieToken)) candidates.push(cookieToken);
  } catch {
    // Outside Next.js request store
  }
  if (headerCookie) {
    const match = headerCookie.match(/(?:^|;\s*)teg_token=([^;]+)/);
    if (match?.[1]) {
      const parsed = decodeURIComponent(match[1].trim());
      if (parsed && !candidates.includes(parsed)) candidates.push(parsed);
    }
  }

  for (const token of candidates) {
    if (cronSecret && token === cronSecret) {
      return { id: 'cron', email: 'cron@tacosgavilan.com', role: 'admin' };
    }
    const user = await verifyAuthTokenAsync(token);
    if (user) {
      const role = (user.role || user.user_role || '').toLowerCase();
      if (user.user_type === 'employee' || role === 'employee' || role === 'planificador') {
        throw new Error('No autorizado: Credenciales sin acceso al módulo de uniformes');
      }
      return user;
    }
  }

  throw new Error('No autorizado: Sesión de personal requerida');
}

export async function fetchStoresForUser(userRole: string, userStoreIds: string[]): Promise<{id: number, name: string}[]> {
  const authed = await requireUniformsStaffAuth();
  const effectiveRole = (authed.role || '').toLowerCase();
  const supabase = await getSupabaseAdminClient();
  if (effectiveRole === 'admin' || effectiveRole === 'administrador' || effectiveRole === 'supervisor') {
    const { data, error } = await supabase
      .from('stores')
      .select('id, name')
      .eq('is_active', true)
      .order('name');
    if (error) throw new Error(error.message);
    return sortStoresAlphabetically(
      (data || []).map((s: any) => ({ id: s.id, name: formatStoreDisplayName(s.name) })),
      (s) => s.name
    );
  } else {
    const numericStoreIds = (userStoreIds || [])
      .map((id: string) => parseInt(id, 10))
      .filter((id: number) => !isNaN(id));

    if (numericStoreIds.length === 0) return [];

    const { data, error } = await supabase
      .from('stores')
      .select('id, name')
      .in('id', numericStoreIds)
      .eq('is_active', true)
      .order('name');
    if (error) throw new Error(error.message);
    return sortStoresAlphabetically(
      (data || []).map((s: any) => ({ id: s.id, name: formatStoreDisplayName(s.name) })),
      (s) => s.name
    );
  }
}

export async function fetchUniformsPricing(): Promise<any[]> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();
  const { data, error } = await supabase
    .from('uniforms_pricing')
    .select('*')
    .order('item_category');
  if (error) throw new Error(error.message);
  return data || [];
}

export async function updateUniformPricing(
  id: string, 
  updates: { sale_price?: number, provider_name?: string, provider_cost?: number, notes?: string }, 
  userEmail: string
): Promise<void> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();
  const sanitizedUpdates: Record<string, any> = { ...updates };
  if (updates.sale_price !== undefined) sanitizedUpdates.sale_price = Math.max(0, Number(updates.sale_price) || 0);
  if (updates.provider_cost !== undefined) sanitizedUpdates.provider_cost = Math.max(0, Number(updates.provider_cost) || 0);

  const { error } = await supabase
    .from('uniforms_pricing')
    .update({
      ...sanitizedUpdates,
      updated_by: userEmail,
      updated_at: new Date().toISOString()
    })
    .eq('id', id);
  if (error) throw new Error(error.message);
}

export async function fetchUniformsStock(storeId: number): Promise<any[]> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();
  const { data: stock, error: sErr } = await supabase
    .from('uniforms_inventory_stock')
    .select('*')
    .eq('store_id', storeId);
  if (sErr) throw new Error(sErr.message);

  const { data: pricing, error: pErr } = await supabase
    .from('uniforms_pricing')
    .select('*');
  if (pErr) throw new Error(pErr.message);

  const pricingMap = new Map((pricing || []).map((p: any) => [p.item_category, p]));

  return (stock || []).map((item: any) => {
    const p = pricingMap.get(item.item_category);
    const defaultMin = getDefaultMinStock(item.item_category, item.size);
    return {
      ...item,
      min_stock: (item.min_stock !== null && item.min_stock !== undefined) ? item.min_stock : defaultMin,
      display_name_es: p?.display_name_es || item.item_category,
      display_name_en: p?.display_name_en || item.item_category,
      sale_price: p?.sale_price || 0
    };
  });
}

export async function saveInitialCount(
  storeId: number, 
  counts: Array<{item_category: string, size: string, quantity: number}>, 
  userEmail: string
): Promise<{success: boolean}> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();
  const businessDate = getBusinessDate();
  
  for (const count of counts) {
    const { data: existingStock, error: fetchErr } = await supabase
      .from('uniforms_inventory_stock')
      .select('quantity_on_hand, min_stock')
      .eq('store_id', storeId)
      .eq('item_category', count.item_category)
      .eq('size', count.size)
      .maybeSingle();

    if (fetchErr) throw new Error(fetchErr.message);

    const prevQty = Number(existingStock?.quantity_on_hand ?? 0);
    const minStock = (existingStock?.min_stock !== null && existingStock?.min_stock !== undefined)
      ? Number(existingStock.min_stock)
      : getDefaultMinStock(count.item_category as UniformCategory, count.size as UniformSize);
    const targetQty = Math.max(0, Number(count.quantity) || 0);

    const { error: upsertErr } = await supabase
      .from('uniforms_inventory_stock')
      .upsert({
        store_id: storeId,
        item_category: count.item_category,
        size: count.size,
        quantity_on_hand: targetQty,
        min_stock: minStock,
        updated_at: new Date().toISOString()
      }, { onConflict: 'store_id, item_category, size' });

    if (upsertErr) throw new Error(upsertErr.message);

    const { error: txErr } = await supabase
      .from('uniforms_transactions')
      .insert({
        store_id: storeId,
        item_category: count.item_category,
        size: count.size,
        transaction_type: 'initial_count',
        quantity: targetQty,
        previous_stock: prevQty,
        new_stock: targetQty,
        unit_price: 0,
        total_amount: 0,
        business_date: businessDate,
        created_by: userEmail,
        created_at: new Date().toISOString()
      });

    if (txErr) throw new Error(txErr.message);
  }
  return { success: true };
}

export async function resetInitialCount(storeId: number, userEmail: string): Promise<{success: boolean}> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();
  const businessDate = getBusinessDate();

  const { error: delErr } = await supabase
    .from('uniforms_inventory_stock')
    .delete()
    .eq('store_id', storeId);

  if (delErr) throw new Error(delErr.message);

  const { error: txErr } = await supabase
    .from('uniforms_transactions')
    .insert({
      store_id: storeId,
      item_category: 'shirt_red',
      size: 'ONE_SIZE',
      transaction_type: 'initial_count_reset',
      quantity: 0,
      previous_stock: 0,
      new_stock: 0,
      unit_price: 0,
      total_amount: 0,
      reason: 'Reset initial count requested by user',
      business_date: businessDate,
      created_by: userEmail,
      created_at: new Date().toISOString()
    });

  if (txErr) throw new Error(txErr.message);

  return { success: true };
}

export async function saveManualAudit(
  storeId: number, 
  adjustments: Array<{item_category: string, size: string, newQty: number, reason: string}>, 
  userEmail: string
): Promise<{success: boolean}> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();
  const businessDate = getBusinessDate();

  for (const adj of adjustments) {
    const { data: existingStock, error: fetchErr } = await supabase
      .from('uniforms_inventory_stock')
      .select('quantity_on_hand, min_stock')
      .eq('store_id', storeId)
      .eq('item_category', adj.item_category)
      .eq('size', adj.size)
      .maybeSingle();

    if (fetchErr) throw new Error(fetchErr.message);

    const prevQty = Number(existingStock?.quantity_on_hand ?? 0);
    const minStock = (existingStock?.min_stock !== null && existingStock?.min_stock !== undefined)
      ? Number(existingStock.min_stock)
      : getDefaultMinStock(adj.item_category as UniformCategory, adj.size as UniformSize);
    const targetQty = Math.max(0, Number(adj.newQty) || 0);
    const qtyDiff = targetQty - prevQty;

    const { error: upsertErr } = await supabase
      .from('uniforms_inventory_stock')
      .upsert({
        store_id: storeId,
        item_category: adj.item_category,
        size: adj.size,
        quantity_on_hand: targetQty,
        min_stock: minStock,
        updated_at: new Date().toISOString()
      }, { onConflict: 'store_id, item_category, size' });

    if (upsertErr) throw new Error(upsertErr.message);

    const { error: txErr } = await supabase
      .from('uniforms_transactions')
      .insert({
        store_id: storeId,
        item_category: adj.item_category,
        size: adj.size,
        transaction_type: 'manual_audit',
        quantity: qtyDiff,
        previous_stock: prevQty,
        new_stock: targetQty,
        unit_price: 0,
        total_amount: 0,
        reason: adj.reason,
        business_date: businessDate,
        created_by: userEmail,
        created_at: new Date().toISOString()
      });

    if (txErr) throw new Error(txErr.message);
  }
  return { success: true };
}

export async function updateSingleUniformStock(payload: {
  storeId: number,
  item_category: string,
  size: string,
  newQty: number,
  reason: string,
  userEmail: string
}): Promise<{success: boolean}> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();
  const businessDate = getBusinessDate();

  const { data: existingStock, error: fetchErr } = await supabase
    .from('uniforms_inventory_stock')
    .select('quantity_on_hand, min_stock')
    .eq('store_id', payload.storeId)
    .eq('item_category', payload.item_category)
    .eq('size', payload.size)
    .maybeSingle();

  if (fetchErr) throw new Error(fetchErr.message);

  const prevQty = Number(existingStock?.quantity_on_hand ?? 0);
  const minStock = (existingStock?.min_stock !== null && existingStock?.min_stock !== undefined)
    ? Number(existingStock.min_stock)
    : getDefaultMinStock(payload.item_category as UniformCategory, payload.size as UniformSize);
  const targetQty = Math.max(0, Number(payload.newQty) || 0);
  const qtyDiff = targetQty - prevQty;

  const { error: upsertErr } = await supabase
    .from('uniforms_inventory_stock')
    .upsert({
      store_id: payload.storeId,
      item_category: payload.item_category,
      size: payload.size,
      quantity_on_hand: targetQty,
      min_stock: minStock,
      updated_at: new Date().toISOString()
    }, { onConflict: 'store_id, item_category, size' });

  if (upsertErr) throw new Error(upsertErr.message);

  const { error: txErr } = await supabase
    .from('uniforms_transactions')
    .insert({
      store_id: payload.storeId,
      item_category: payload.item_category,
      size: payload.size,
      transaction_type: 'manual_audit',
      quantity: qtyDiff,
      previous_stock: prevQty,
      new_stock: targetQty,
      unit_price: 0,
      total_amount: 0,
      reason: payload.reason || 'Ajuste individual de stock por supervisor',
      business_date: businessDate,
      created_by: payload.userEmail,
      created_at: new Date().toISOString()
    });

  if (txErr) throw new Error(txErr.message);

  return { success: true };
}

export async function recordUniformSale(payload: { 
  storeId: number, 
  item_category: string, 
  size: string, 
  quantity: number, 
  employeeToastGuid?: string, 
  employeeName: string, 
  employeeJobTitle?: string,
  transactionType?: 'employee_sale' | 'customer_sale' | 'manager_free',
  notes?: string,
  businessDate?: string, 
  userEmail: string 
}): Promise<{success: boolean, processedQty: number, warning?: string}> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();
  const bDate = payload.businessDate || getBusinessDate();
  let txType = payload.transactionType || 'employee_sale';

  const { data: pricing } = await supabase
    .from('uniforms_pricing')
    .select('sale_price, is_free_for_roles')
    .eq('item_category', payload.item_category)
    .single();

  if (!pricing) throw new Error('Pricing not found');
  
  let unitPrice = Number(pricing.sale_price) || 0;

  // Verify is_free_for_roles: if employee has an exempt role, make it $0 and record as manager_free
  if (txType === 'manager_free') {
    unitPrice = 0;
  } else if (txType !== 'customer_sale' && pricing.is_free_for_roles && Array.isArray(pricing.is_free_for_roles) && pricing.is_free_for_roles.length > 0) {
    const jobLower = (payload.employeeJobTitle || '').toLowerCase().trim();
    const isFree = pricing.is_free_for_roles.some((role: string) => {
      const rLower = role.toLowerCase().trim();
      return rLower.length > 0 && jobLower.includes(rLower);
    });

    if (isFree) {
      unitPrice = 0;
      txType = 'manager_free';
    }
  }

  if (txType === 'employee_sale' && unitPrice === 0) {
    txType = 'manager_free';
  }

  const { data: stock, error: sErr } = await supabase
    .from('uniforms_inventory_stock')
    .select('quantity_on_hand, min_stock')
    .eq('store_id', payload.storeId)
    .eq('item_category', payload.item_category)
    .eq('size', payload.size)
    .maybeSingle();

  if (sErr) throw new Error(sErr.message);

  const prevQty = Number(stock?.quantity_on_hand ?? 0);
  const minStock = (stock?.min_stock !== null && stock?.min_stock !== undefined)
    ? Number(stock.min_stock)
    : getDefaultMinStock(payload.item_category as UniformCategory, payload.size as UniformSize);

  if (prevQty <= 0) {
    return { success: false, processedQty: 0, warning: 'No stock available' };
  }

  let processedQty = Math.max(1, Number(payload.quantity) || 1);
  let warning = undefined;
  if (prevQty < processedQty) {
    processedQty = prevQty;
    warning = 'Partial delivery due to insufficient stock';
  }

  const newQty = prevQty - processedQty;
  const totalAmount = Math.round((unitPrice * processedQty) * 100) / 100;

  const { error: stockErr } = await supabase
    .from('uniforms_inventory_stock')
    .upsert({
      store_id: payload.storeId,
      item_category: payload.item_category,
      size: payload.size,
      quantity_on_hand: newQty,
      min_stock: minStock,
      updated_at: new Date().toISOString()
    }, { onConflict: 'store_id, item_category, size' });

  if (stockErr) throw new Error(stockErr.message);

  const { error: txErr } = await supabase
    .from('uniforms_transactions')
    .insert({
      store_id: payload.storeId,
      item_category: payload.item_category,
      size: payload.size,
      transaction_type: txType,
      quantity: -processedQty,
      previous_stock: prevQty,
      new_stock: newQty,
      unit_price: unitPrice,
      total_amount: totalAmount,
      employee_toast_guid: payload.employeeToastGuid,
      employee_name: payload.employeeName,
      reason: payload.notes || null,
      business_date: bDate,
      created_by: payload.userEmail,
      created_at: new Date().toISOString()
    });

  if (txErr) throw new Error(txErr.message);

  return { success: true, processedQty, warning };
}

export async function recordNewHirePackage(payload: { 
  storeId: number, 
  employeeName: string, 
  employeeToastGuid?: string, 
  items?: Array<{ item_category: UniformCategory, size: UniformSize, quantity: number }>,
  sizes?: { shirt: string, cap: string, jacket: string }, 
  businessDate?: string, 
  userEmail: string 
}): Promise<{results: Array<{item: string, requested: number, delivered: number, warning?: string}>}> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();
  const bDate = payload.businessDate || getBusinessDate();
  const packageItems: Array<{ item: UniformCategory, size: UniformSize, requested: number }> = payload.items 
    ? payload.items.map(i => ({ item: i.item_category, size: i.size, requested: Number(i.quantity) || 0 }))
    : [
        { item: 'shirt_red' as UniformCategory, size: (payload.sizes?.shirt || 'M') as UniformSize, requested: 6 },
        { item: 'cap_red' as UniformCategory, size: (payload.sizes?.cap || 'ONE_SIZE') as UniformSize, requested: 1 },
        { item: 'jacket_red' as UniformCategory, size: (payload.sizes?.jacket || 'M') as UniformSize, requested: 1 }
      ];

  const results: Array<{item: string, requested: number, delivered: number, warning?: string}> = [];

  for (const packItem of packageItems) {
    if (packItem.requested <= 0) continue;

    const { data: stock, error: sErr } = await supabase
      .from('uniforms_inventory_stock')
      .select('quantity_on_hand, min_stock')
      .eq('store_id', payload.storeId)
      .eq('item_category', packItem.item)
      .eq('size', packItem.size)
      .maybeSingle();
    
    if (sErr) throw new Error(sErr.message);

    const prevQty = Number(stock?.quantity_on_hand ?? 0);
    const minStock = (stock?.min_stock !== null && stock?.min_stock !== undefined)
      ? Number(stock.min_stock)
      : getDefaultMinStock(packItem.item as UniformCategory, packItem.size as UniformSize);

    let delivered = Math.max(0, Number(packItem.requested) || 0);
    let warning = undefined;
    
    if (prevQty <= 0) {
      delivered = 0;
      warning = 'No stock available';
    } else if (prevQty < delivered) {
      delivered = prevQty;
      warning = 'Partial delivery due to insufficient stock';
    }

    if (delivered > 0) {
      const newQty = prevQty - delivered;
      
      const { error: stockErr } = await supabase
        .from('uniforms_inventory_stock')
        .upsert({
          store_id: payload.storeId,
          item_category: packItem.item,
          size: packItem.size,
          quantity_on_hand: newQty,
          min_stock: minStock,
          updated_at: new Date().toISOString()
        }, { onConflict: 'store_id, item_category, size' });

      if (stockErr) throw new Error(stockErr.message);

      const { error: txErr } = await supabase
        .from('uniforms_transactions')
        .insert({
          store_id: payload.storeId,
          item_category: packItem.item,
          size: packItem.size,
          transaction_type: 'new_hire_package',
          quantity: -delivered,
          previous_stock: prevQty,
          new_stock: newQty,
          unit_price: 0,
          total_amount: 0,
          employee_toast_guid: payload.employeeToastGuid,
          employee_name: payload.employeeName,
          business_date: bDate,
          created_by: payload.userEmail,
          created_at: new Date().toISOString()
        });

      if (txErr) throw new Error(txErr.message);
    }

    results.push({ item: packItem.item, requested: packItem.requested, delivered, warning });
  }

  return { results };
}

export async function recordDamageExchange(payload: { 
  storeId: number, 
  item_category: string, 
  size: string, 
  quantity?: number,
  employeeName: string, 
  employeeToastGuid?: string,
  reason: string, 
  businessDate?: string, 
  userEmail: string 
}): Promise<{success: boolean, warning?: string}> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();
  const bDate = payload.businessDate || getBusinessDate();
  const qtyToDeduct = Math.max(1, Number(payload.quantity) || 1);

  const { data: stock } = await supabase
    .from('uniforms_inventory_stock')
    .select('quantity_on_hand, min_stock')
    .eq('store_id', payload.storeId)
    .eq('item_category', payload.item_category)
    .eq('size', payload.size)
    .maybeSingle();

  const prevQty = Number(stock?.quantity_on_hand ?? 0);
  const minStock = (stock?.min_stock !== null && stock?.min_stock !== undefined)
    ? stock.min_stock
    : getDefaultMinStock(payload.item_category as UniformCategory, payload.size as UniformSize);
  const newQty = prevQty - qtyToDeduct;

  // Upsert to uniforms_inventory_stock to ensure the record exists and updates stock
  const { error: stockErr } = await supabase
    .from('uniforms_inventory_stock')
    .upsert({
      store_id: payload.storeId,
      item_category: payload.item_category,
      size: payload.size,
      quantity_on_hand: newQty,
      min_stock: minStock,
      updated_at: new Date().toISOString()
    }, { onConflict: 'store_id, item_category, size' });

  if (stockErr) throw new Error(stockErr.message);

  const { error: txErr } = await supabase
    .from('uniforms_transactions')
    .insert({
      store_id: payload.storeId,
      item_category: payload.item_category,
      size: payload.size,
      transaction_type: 'damage_exchange',
      quantity: -qtyToDeduct,
      previous_stock: prevQty,
      new_stock: newQty,
      unit_price: 0,
      total_amount: 0,
      employee_toast_guid: payload.employeeToastGuid || null,
      employee_name: payload.employeeName,
      reason: payload.reason,
      business_date: bDate,
      created_by: payload.userEmail,
      created_at: new Date().toISOString()
    });

  if (txErr) throw new Error(txErr.message);

  let warning: string | undefined = undefined;
  if (prevQty < qtyToDeduct) {
    warning = `Cambio por daño registrado. Nota: El inventario quedó en ${newQty} piezas (existencia previa en sistema: ${prevQty}).`;
  }

  return { success: true, warning };
}

export async function confirmOrderReception(payload: { 
  storeId: number, 
  orderId?: string,
  estimateNum?: string,
  items: Array<{item_category: string, size: string, receivedQty: number}>, 
  notes?: string, 
  userEmail: string 
}): Promise<{success: boolean}> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();
  const businessDate = getBusinessDate();

  for (const item of payload.items) {
    const { data: stock, error: sErr } = await supabase
      .from('uniforms_inventory_stock')
      .select('quantity_on_hand, min_stock')
      .eq('store_id', payload.storeId)
      .eq('item_category', item.item_category)
      .eq('size', item.size)
      .maybeSingle();

    if (sErr) throw new Error(sErr.message);

    const prevQty = Number(stock?.quantity_on_hand ?? 0);
    const minStock = (stock?.min_stock !== null && stock?.min_stock !== undefined)
      ? Number(stock.min_stock)
      : getDefaultMinStock(item.item_category as UniformCategory, item.size as UniformSize);
    const receivedQty = Math.max(0, Number(item.receivedQty) || 0);
    const newQty = prevQty + receivedQty;

    const { error: upsertErr } = await supabase
      .from('uniforms_inventory_stock')
      .upsert({
        store_id: payload.storeId,
        item_category: item.item_category,
        size: item.size,
        quantity_on_hand: newQty,
        min_stock: minStock,
        updated_at: new Date().toISOString()
      }, { onConflict: 'store_id, item_category, size' });

    if (upsertErr) throw new Error(upsertErr.message);

    const isValidUuid = payload.orderId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.orderId) && payload.orderId !== '00000000-0000-0000-0000-000000000000';

    const { error: txErr } = await supabase
      .from('uniforms_transactions')
      .insert({
        store_id: payload.storeId,
        item_category: item.item_category,
        size: item.size,
        transaction_type: 'reception',
        quantity: receivedQty,
        previous_stock: prevQty,
        new_stock: newQty,
        unit_price: 0,
        total_amount: 0,
        reference_order_id: isValidUuid ? payload.orderId : null,
        reason: payload.notes || null,
        business_date: businessDate,
        created_by: payload.userEmail,
        created_at: new Date().toISOString()
      });

    if (txErr) throw new Error(txErr.message);
  }

  // Update order status in inventory_orders to 'received' to prevent duplicate reception
  if (payload.orderId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.orderId) && payload.orderId !== '00000000-0000-0000-0000-000000000000') {
    const { error: ordErr } = await supabase
      .from('inventory_orders')
      .update({ status: 'received', updated_at: new Date().toISOString() })
      .eq('id', payload.orderId);
    if (ordErr) throw new Error(ordErr.message);
  } else if (payload.estimateNum && payload.estimateNum.trim()) {
    const safeEst = payload.estimateNum.trim().replace(/[^a-zA-Z0-9\-_]/g, '');
    if (safeEst) {
      const { error: ordErr } = await supabase
        .from('inventory_orders')
        .update({ status: 'received', updated_at: new Date().toISOString() })
        .eq('store_id', payload.storeId)
        .eq('order_type', 'uniforms')
        .or(`qb_estimate_number.ilike.%${safeEst}%,qb_estimate_id.ilike.%${safeEst}%`);
      if (ordErr) throw new Error(ordErr.message);
    }
  }

  return { success: true };
}

export async function fetchTransactionHistory(
  storeId: number, 
  filters?: { startDate?: string, endDate?: string, type?: string }
): Promise<any[]> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();
  let query = supabase
    .from('uniforms_transactions')
    .select('*')
    .eq('store_id', storeId)
    .order('created_at', { ascending: false });

  if (filters?.startDate) {
    query = query.gte('business_date', filters.startDate);
  }
  if (filters?.endDate) {
    query = query.lte('business_date', filters.endDate);
  }
  if (filters?.type) {
    query = query.eq('transaction_type', filters.type);
  }

  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return data || [];
}

export async function fetchEmployeeKardex(searchQuery: string): Promise<any[]> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();
  const clean = searchQuery.trim().replace(/[%'(),]/g, '');
  if (!clean) return [];

  const { data, error } = await supabase
    .from('uniforms_transactions')
    .select('*')
    .or(`employee_toast_guid.eq.${clean},employee_name.ilike.%${clean}%`)
    .order('created_at', { ascending: false });
  if (error) throw new Error(error.message);
  return data || [];
}

export async function fetchExecutiveDashboard(): Promise<{
  stores: Array<{id: number, name: string, totalItems: number, totalValue: number, hasInitialCount: boolean, lastAuditDate: string | null}>, 
  globalMetrics: {totalStock: number, totalSalesAmount: number, damageExchanges: number, pendingReceptions: number}
}> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();
  
  const { data: stores, error: sErr } = await supabase.from('stores').select('id, name').eq('is_active', true);
  if (sErr) throw new Error(sErr.message);

  const { data: stockData, error: stErr } = await supabase.from('uniforms_inventory_stock').select('*').limit(10000);
  if (stErr) throw new Error(stErr.message);

  const { data: pricingData, error: pErr } = await supabase.from('uniforms_pricing').select('*');
  if (pErr) throw new Error(pErr.message);

  const { data: txData, error: tErr } = await supabase
    .from('uniforms_transactions')
    .select('store_id, transaction_type, total_amount, reason, created_at')
    .limit(10000);
  if (tErr) throw new Error(tErr.message);

  const { count: pendingOrdersCount } = await supabase
    .from('inventory_orders')
    .select('*', { count: 'exact', head: true })
    .eq('order_type', 'uniforms')
    .eq('status', 'pending');

  const pricingMap = new Map((pricingData || []).map((p: any) => [p.item_category, p]));

  let globalTotalStock = 0;
  let globalTotalSalesAmount = 0;
  let globalDamageExchanges = 0;

  const storesData = (stores || []).map((store: any) => {
    const storeStock = (stockData || []).filter((s: any) => s.store_id === store.id);
    const storeTx = (txData || []).filter((tx: any) => tx.store_id === store.id && !(tx.reason && tx.reason.includes('[ANULADO')));

    const totalItems = storeStock.reduce((sum: number, item: any) => sum + (Number(item.quantity_on_hand) || 0), 0);
    const totalValue = storeStock.reduce((sum: number, item: any) => {
      const p = pricingMap.get(item.item_category);
      return sum + ((Number(item.quantity_on_hand) || 0) * (Number(p?.sale_price) || 0));
    }, 0);
    
    const hasInitialCount = storeTx.some((tx: any) => tx.transaction_type === 'initial_count');
    const manualAudits = storeTx
      .filter((tx: any) => tx.transaction_type === 'manual_audit')
      .sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    const lastAuditDate = manualAudits.length > 0 ? manualAudits[0].created_at : null;

    globalTotalStock += totalItems;
    globalTotalSalesAmount += storeTx
      .filter((tx: any) => tx.transaction_type === 'employee_sale' || tx.transaction_type === 'customer_sale')
      .reduce((sum: number, tx: any) => sum + (Number(tx.total_amount) || 0), 0);
    globalDamageExchanges += storeTx.filter((tx: any) => tx.transaction_type === 'damage_exchange').length;

    return {
      id: store.id,
      name: store.name,
      totalItems,
      totalValue,
      hasInitialCount,
      lastAuditDate
    };
  });

  return {
    stores: storesData,
    globalMetrics: {
      totalStock: globalTotalStock,
      totalSalesAmount: globalTotalSalesAmount,
      damageExchanges: globalDamageExchanges,
      pendingReceptions: pendingOrdersCount || 0
    }
  };
}

/**
 * Calcula el saldo acumulativo exacto de dinero de uniformes en la Caja Fuerte para una tienda:
 * totalInSafe = último conteo en safe_counts.uniforms_amount + ventas activas (employee_sale / customer_sale) posteriores a safe_counts.counted_at.
 */
export async function fetchUniformsSafeBalance(storeId: number, businessDate?: string, authToken?: string): Promise<UniformsSafeBalance> {
  await requireUniformsStaffAuth(authToken);
  const supabase = await getSupabaseAdminClient();
  const targetBusinessDate = businessDate || getBusinessDate();

  // 1. Obtener el último conteo de Caja Fuerte registrado para esta tienda
  const { data: latestSafeCount, error: safeErr } = await supabase
    .from('safe_counts')
    .select('id, uniforms_amount, counted_at, created_at, business_date')
    .eq('store_id', storeId)
    .order('counted_at', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (safeErr) throw new Error(safeErr.message);

  const lastSafeCountId = latestSafeCount?.id ? String(latestSafeCount.id) : null;
  const lastSafeCountAmount = Math.round((Number(latestSafeCount?.uniforms_amount ?? 0)) * 100) / 100;
  const lastSafeCountDate: string | null = latestSafeCount?.counted_at || latestSafeCount?.created_at || null;
  const lastSafeCountShift: string | null = latestSafeCount?.business_date || null;

  // 2. Obtener todas las ventas de uniformes (employee_sale y customer_sale) de la tienda
  const { data: salesTx, error: txErr } = await supabase
    .from('uniforms_transactions')
    .select('id, item_category, size, transaction_type, quantity, total_amount, employee_name, reason, business_date, created_at')
    .eq('store_id', storeId)
    .in('transaction_type', ['employee_sale', 'customer_sale'])
    .order('created_at', { ascending: false })
    .limit(5000);

  if (txErr) throw new Error(txErr.message);

  const activeSales = (salesTx || []).filter((tx: any) => {
    const isVoided = Boolean(tx.reason && String(tx.reason).includes('[ANULADO'));
    const amount = Number(tx.total_amount) || 0;
    return !isVoided && amount > 0;
  });

  const lastCountTimestamp = lastSafeCountDate ? new Date(lastSafeCountDate).getTime() : null;

  const salesSinceCount = activeSales.filter((tx: any) => {
    if (lastCountTimestamp === null || isNaN(lastCountTimestamp)) return true;
    const txTime = new Date(tx.created_at).getTime();
    return !isNaN(txTime) && txTime > lastCountTimestamp;
  });

  const todaySales = activeSales.filter((tx: any) => tx.business_date === targetBusinessDate);

  const accumulatedSalesSinceCount = Math.round(
    salesSinceCount.reduce((sum: number, tx: any) => sum + (Number(tx.total_amount) || 0), 0) * 100
  ) / 100;

  const salesCountSinceCount = salesSinceCount.reduce(
    (sum: number, tx: any) => sum + Math.abs(Number(tx.quantity) || 0),
    0
  );

  const todaySalesAmount = Math.round(
    todaySales.reduce((sum: number, tx: any) => sum + (Number(tx.total_amount) || 0), 0) * 100
  ) / 100;

  const todaySalesCount = todaySales.reduce(
    (sum: number, tx: any) => sum + Math.abs(Number(tx.quantity) || 0),
    0
  );

  const totalInSafe = Math.round((lastSafeCountAmount + accumulatedSalesSinceCount) * 100) / 100;

  const breakdown = salesSinceCount.map((tx: any) => ({
    category: String(tx.item_category),
    size: String(tx.size),
    type: String(tx.transaction_type),
    quantity: Math.abs(Number(tx.quantity) || 0),
    amount: Math.round((Number(tx.total_amount) || 0) * 100) / 100,
    employeeName: tx.employee_name || null,
    createdAt: String(tx.created_at),
    businessDate: String(tx.business_date),
  }));

  return {
    storeId,
    businessDate: targetBusinessDate,
    lastSafeCountId,
    lastSafeCountAmount,
    lastSafeCountDate,
    lastSafeCountShift,
    accumulatedSalesSinceCount,
    salesCountSinceCount,
    todaySalesAmount,
    todaySalesCount,
    totalInSafe,
    breakdown,
  };
}

export async function fetchDailySalesTotal(storeId: number, businessDate: string, authToken?: string): Promise<number> {
  await requireUniformsStaffAuth(authToken);
  const balance = await fetchUniformsSafeBalance(storeId, businessDate, authToken);
  return balance.totalInSafe;
}

export async function fetchQBEstimateForReception(storeId: number, searchEstimate: string): Promise<{
  found: boolean,
  orderId?: string,
  orderNumber?: string,
  orderStatus?: string,
  isAlreadyReceived?: boolean,
  orderDate?: string,
  items: Array<{
    id: string,
    category: string,
    size: string,
    orderedQty: number,
    receivedQty: number,
    isMissing: boolean,
    notes: string
  }>,
  message?: string
}> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();
  const trimmed = searchEstimate.trim();

  if (!trimmed) {
    return { found: false, items: [], message: 'Ingresa un número de estimate u orden' };
  }

  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed);
  const safeEst = trimmed.replace(/[%'(),]/g, '');

  // Strictly filter by storeId AND order_type = 'uniforms'
  let orderQuery = supabase
    .from('inventory_orders')
    .select('*, inventory_order_lines(*)')
    .eq('store_id', storeId)
    .eq('order_type', 'uniforms');

  if (isUuid) {
    orderQuery = orderQuery.eq('id', trimmed);
  } else {
    orderQuery = orderQuery.or(`qb_estimate_number.ilike.%${safeEst}%,qb_estimate_id.ilike.%${safeEst}%`);
  }

  const { data: orders } = await orderQuery.limit(1);

  if (!orders || orders.length === 0) {
    // Check if the estimate exists for another store to give clear guidance
    let otherQuery = supabase
      .from('inventory_orders')
      .select('id, store_id, qb_estimate_number, qb_estimate_id, stores(name)')
      .eq('order_type', 'uniforms');
    if (isUuid) {
      otherQuery = otherQuery.eq('id', trimmed);
    } else {
      otherQuery = otherQuery.or(`qb_estimate_number.ilike.%${safeEst}%,qb_estimate_id.ilike.%${safeEst}%`);
    }
    const { data: otherOrders } = await otherQuery.limit(1);
    if (otherOrders && otherOrders.length > 0) {
      const o = otherOrders[0];
      const storeName = formatStoreDisplayName((o as any).stores?.name || o.store_id) || 'otra sucursal';
      return {
        found: false,
        items: [],
        message: `El Estimate #${trimmed} fue generado para la sucursal "${storeName}" (no para la tienda seleccionada).`
      };
    }

    return { 
      found: false, 
      items: [], 
      message: `No se encontró una orden de uniformes registrada como "${trimmed}" para la tienda seleccionada.` 
    };
  }

  const order = orders[0];
  const lines = order.inventory_order_lines || [];

  const itemIds = lines.map((l: any) => l.inventory_item_id).filter(Boolean);
  const { data: invItems } = await supabase
    .from('inventory_items')
    .select('id, name')
    .in('id', itemIds.length > 0 ? itemIds : ['00000000-0000-0000-0000-000000000000']);

  const invItemMap = new Map((invItems || []).map((i: any) => [i.id, i.name]));

  const mappedItems = lines
    .map((l: any, idx: number) => {
      const itemName = invItemMap.get(l.inventory_item_id) || `Item #${idx + 1}`;
      const qty = l.final_qty !== null && l.final_qty !== undefined
        ? Number(l.final_qty)
        : (l.adjusted_qty !== null && l.adjusted_qty !== undefined ? Number(l.adjusted_qty) : Number(l.calculated_qty ?? 0));
      
      const parsed = parseUniformCategoryAndSize(itemName);

      return {
        id: String(l.id || idx + 1),
        category: (parsed.category || 'shirt_red') as string,
        size: parsed.size as string,
        orderedQty: qty,
        receivedQty: qty,
        isMissing: false,
        notes: ''
      };
    })
    .filter((item: any) => item.orderedQty > 0);

  const isAlreadyReceived = order.status === 'received';

  return {
    found: true,
    orderId: order.id,
    orderNumber: order.qb_estimate_number || order.qb_estimate_id || order.id,
    orderStatus: order.status,
    isAlreadyReceived,
    orderDate: order.created_at,
    items: mappedItems,
    message: isAlreadyReceived ? '⚠️ Esta orden ya fue confirmada y recibida en el inventario anteriormente.' : undefined
  };
}

export async function fetchRecentStoreEstimates(storeId: number): Promise<Array<{
  id: string,
  qb_estimate_number: string,
  qb_estimate_id: string,
  created_at: string,
  status: string
}>> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();
  const { data: orders, error } = await supabase
    .from('inventory_orders')
    .select('id, qb_estimate_number, qb_estimate_id, created_at, status')
    .eq('store_id', storeId)
    .eq('order_type', 'uniforms')
    .order('created_at', { ascending: false })
    .limit(10);

  if (error) throw new Error(error.message);

  return (orders || []).map((o: any) => ({
    id: o.id,
    qb_estimate_number: o.qb_estimate_number || o.qb_estimate_id || o.id.substring(0, 8),
    qb_estimate_id: o.qb_estimate_id || '',
    created_at: o.created_at,
    status: o.status || 'pending'
  }));
}

export async function fetchEmployeesForStore(storeId?: number): Promise<Array<{
  id: string,
  name: string,
  toast_guid: string,
  job_title?: string
}>> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();

  let targetToastGuid: string | null = null;
  if (storeId) {
    const { data: store } = await supabase
      .from('stores')
      .select('external_id')
      .eq('id', storeId)
      .single();
    if (store?.external_id) {
      targetToastGuid = store.external_id;
    }
  }

  const { data: jobs } = await supabase.from('toast_jobs').select('*');
  const jobMap = new Map((jobs || []).map((j: any) => [j.guid, (j.title || j.name || '').toLowerCase()]));

  const { data: emps, error } = await supabase
    .from('toast_employees')
    .select('id, toast_guid, first_name, last_name, chosen_name, store_ids, job_references, deleted')
    .eq('deleted', false);

  if (error) throw new Error(error.message);

  // ALLOWLIST: Solo puestos de piso de tienda que portan uniforme
  const ALLOWED_JOB_KEYWORDS = ['cook', 'taquero', 'prep', 'preparador', 'cashier', 'shift leader', 'asst manager', 'asst. manager', 'manager'];
  const SYSTEM_NAMES = ['default online ordering'];

  const filtered = (emps || []).filter((e: any) => {
    // 1. Filtro por tienda
    if (targetToastGuid) {
      if (!e.store_ids) return false;
      const hasStore = Array.isArray(e.store_ids) 
        ? e.store_ids.includes(targetToastGuid)
        : String(e.store_ids).includes(targetToastGuid);
      if (!hasStore) return false;
    }

    // 2. Excluir cuentas de sistema
    const fullName = `${e.chosen_name || e.first_name || ''} ${e.last_name || ''}`.trim().toLowerCase();
    if (SYSTEM_NAMES.some(name => fullName === name)) return false;

    // 3. Solo incluir empleados con AL MENOS un puesto de piso de tienda
    if (e.job_references && Array.isArray(e.job_references) && e.job_references.length > 0) {
      const titles = e.job_references.map((ref: any) => jobMap.get(ref.guid) || '').filter(Boolean);
      if (titles.length > 0) {
        const hasAllowedJob = titles.some((t: string) => ALLOWED_JOB_KEYWORDS.some(k => t.includes(k)));
        return hasAllowedJob;
      }
    }

    // Sin job_references -> no se puede validar, excluir por seguridad
    return false;
  });

  const formatted = filtered.map((e: any) => {
    const firstName = e.chosen_name || e.first_name || '';
    const lastName = e.last_name || '';
    const name = `${firstName} ${lastName}`.trim() || 'Empleado Sin Nombre';
    const titles = (e.job_references && Array.isArray(e.job_references))
      ? e.job_references.map((ref: any) => jobMap.get(ref.guid) || '').filter(Boolean)
      : [];
    return {
      id: String(e.id),
      name,
      toast_guid: e.toast_guid || '',
      job_title: titles.join(', ') || ''
    };
  });

  const uniqueMap = new Map<string, typeof formatted[0]>();
  formatted.forEach(emp => {
    const key = emp.toast_guid || emp.id || emp.name;
    if (!uniqueMap.has(key)) {
      uniqueMap.set(key, emp);
    }
  });

  return Array.from(uniqueMap.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export async function updateUniformTransactionDetails(payload: {
  transactionId: string,
  employeeName?: string,
  reason?: string,
  userEmail: string
}): Promise<{ success: boolean }> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();

  const { data: existingTx, error: fetchErr } = await supabase
    .from('uniforms_transactions')
    .select('id, reason')
    .eq('id', payload.transactionId)
    .single();

  if (fetchErr || !existingTx) {
    throw new Error('Transaction not found');
  }

  if (existingTx.reason && String(existingTx.reason).includes('[ANULADO')) {
    throw new Error('No se puede editar una transacción anulada');
  }

  const updateData: Record<string, any> = {};
  if (payload.employeeName !== undefined) updateData.employee_name = payload.employeeName.trim();
  if (payload.reason !== undefined) {
    updateData.reason = payload.reason.trim().replace(/\[ANULADO/gi, '');
  }

  if (Object.keys(updateData).length === 0) {
    return { success: true };
  }

  const { error } = await supabase
    .from('uniforms_transactions')
    .update(updateData)
    .eq('id', payload.transactionId);

  if (error) throw new Error(error.message);
  return { success: true };
}

export async function voidUniformTransaction(payload: {
  transactionId: string,
  reason: string,
  userEmail: string
}): Promise<{ success: boolean, warning?: string }> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();

  const { data: tx, error: fetchErr } = await supabase
    .from('uniforms_transactions')
    .select('*')
    .eq('id', payload.transactionId)
    .single();

  if (fetchErr || !tx) {
    throw new Error('Transaction not found');
  }

  if (tx.reason && String(tx.reason).includes('[ANULADO')) {
    return { success: false, warning: 'La transacción ya está anulada' };
  }

  const { data: stock, error: sErr } = await supabase
    .from('uniforms_inventory_stock')
    .select('quantity_on_hand, min_stock')
    .eq('store_id', tx.store_id)
    .eq('item_category', tx.item_category)
    .eq('size', tx.size)
    .maybeSingle();

  if (sErr) throw new Error(sErr.message);

  const prevStock = Number(stock?.quantity_on_hand ?? 0);
  const minStock = (stock?.min_stock !== null && stock?.min_stock !== undefined)
    ? Number(stock.min_stock)
    : getDefaultMinStock(tx.item_category as UniformCategory, tx.size as UniformSize);
  const reverseDelta = -Number(tx.quantity);
  const newStock = Math.max(0, prevStock + reverseDelta);

  const { error: stockErr } = await supabase
    .from('uniforms_inventory_stock')
    .upsert({
      store_id: tx.store_id,
      item_category: tx.item_category,
      size: tx.size,
      quantity_on_hand: newStock,
      min_stock: minStock,
      updated_at: new Date().toISOString()
    }, { onConflict: 'store_id, item_category, size' });

  if (stockErr) throw new Error(stockErr.message);

  // Si la transacción anulada era una venta en efectivo (employee_sale / customer_sale) que ocurrió
  // ANTES o DURANTE el último conteo de Caja Fuerte de esta tienda, su efectivo ya había quedado
  // consolidado en safe_counts.uniforms_amount. Al anularla, descontamos ese monto de la base del
  // último conteo para que el saldo en Caja Fuerte refleje la devolución inmediatamente.
  const oldAmount = Math.round((Number(tx.total_amount) || 0) * 100) / 100;
  if (oldAmount > 0 && (tx.transaction_type === 'employee_sale' || tx.transaction_type === 'customer_sale')) {
    const { data: latestSafeCount } = await supabase
      .from('safe_counts')
      .select('id, uniforms_amount, counted_at, created_at')
      .eq('store_id', tx.store_id)
      .order('counted_at', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (latestSafeCount) {
      const countTime = new Date(latestSafeCount.counted_at || latestSafeCount.created_at).getTime();
      const txTime = new Date(tx.created_at).getTime();
      if (!isNaN(countTime) && !isNaN(txTime) && txTime <= countTime) {
        const currentSafeUniforms = Number(latestSafeCount.uniforms_amount) || 0;
        const adjustedSafeUniforms = Math.max(0, Math.round((currentSafeUniforms - oldAmount) * 100) / 100);
        await supabase
          .from('safe_counts')
          .update({ uniforms_amount: adjustedSafeUniforms })
          .eq('id', latestSafeCount.id);
      }
    }
  }

  const voidTag = `[ANULADO por ${payload.userEmail}]: ${payload.reason.trim()}`;
  const updatedReason = tx.reason ? `${voidTag} (Original: ${tx.reason})` : voidTag;

  const { error: txErr } = await supabase
    .from('uniforms_transactions')
    .update({
      reason: updatedReason,
      total_amount: 0,
    })
    .eq('id', payload.transactionId);

  if (txErr) throw new Error(txErr.message);

  return { success: true };
}

export async function updateUniformMinStock(
  storeId: number, 
  updates: Array<{ item_category: UniformCategory, size: UniformSize, min_stock: number }>,
  userEmail: string
): Promise<{ success: boolean }> {
  await requireUniformsStaffAuth();
  const supabase = await getSupabaseAdminClient();

  // Fetch all active stores so min stock configuration applies globally across all locations
  const { data: stores, error: sErr } = await supabase
    .from('stores')
    .select('id')
    .eq('is_active', true);
  if (sErr) throw new Error(sErr.message);

  const activeStoreIds = stores && stores.length > 0 ? stores.map((s: any) => s.id) : [storeId];

  for (const sId of activeStoreIds) {
    for (const item of updates) {
      const { data: existing } = await supabase
        .from('uniforms_inventory_stock')
        .select('quantity_on_hand')
        .eq('store_id', sId)
        .eq('item_category', item.item_category)
        .eq('size', item.size)
        .maybeSingle();

      const currentQty = Number(existing?.quantity_on_hand ?? 0);

      const { error: stockErr } = await supabase
        .from('uniforms_inventory_stock')
        .upsert({
          store_id: sId,
          item_category: item.item_category,
          size: item.size,
          quantity_on_hand: currentQty,
          min_stock: Math.max(0, Number(item.min_stock) || 0),
          updated_at: new Date().toISOString()
        }, { onConflict: 'store_id, item_category, size' });

      if (stockErr) throw new Error(stockErr.message);
    }
  }

  return { success: true };
}
