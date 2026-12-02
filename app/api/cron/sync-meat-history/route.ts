/**
 * @module sync-meat-history
 * @description Cron job que sincroniza el consumo histórico de carnes y preparaciones desde Toast API en bloques de 30 minutos.
 * @businessRules
 *   - Día laboral Gavilán: 6:00 AM a 5:59 AM del siguiente día (America/Los_Angeles).
 *   - Ventana sin ventas: Se omite 4:15–5:59 AM LA y 6:30–6:59 AM LA (`?force=1` permite override manual).
 *   - Cierre final de ayer: Entre 6:00–6:29 AM LA se ejecuta UNA sola pasada `[dateStrYest]` cubriendo lotes 0, 1 y 2.
 *   - Proteínas rastreadas: ASADA, PASTOR, POLLO, CARNITAS, CABEZA, LENGUA, BUCHE, CHORIZO, CAFE, CHAMPURRADO, AGUACATE, GUACAMOLE, FRIJOL MOLIDO, ARROZ.
 *   - Yield formula: rawLbs = (soldQty * portionQty in lbs) / yieldPct.
 * @dataFlow Toast API /ordersBulk -> recipe lookup & yield -> diff-based UPSERT + selective DELETE -> meat_consumption_history table.
 * @notes
 *   - Se ejecutan lotes por minuto LA para balancear consumo de API Toast sin timeouts.
 *   - 2026-11-19 (Paquete 2A): Salto en horas muertas (`4:15–5:59 AM` y `6:30–6:59 AM LA`), pasada única `[dateStrYest]` en `6:00–6:29 AM LA`, proyecciones slim en `inventory_items`/`recipes`, y reemplazo de `DELETE+INSERT` ciego por `UPSERT` por diferencias + `DELETE` selectivo de cubetas anuladas (Caveat A: maneja órdenes anuladas en Toast con 0% drift eliminando >95% de dead tuples).
 *   - 2026-12-02 (Oleada 1 — FIX CRÍTICO): (1) Eliminada inflación cuadrática `qty²` en modificadores hijos (Toast `ordersBulk` ya pre-escala `m.quantity` por la cantidad del padre, igual que `lib/toast-pmix.ts:363-366`); (2) Corregido doble conteo `150%` en `Half <Proteína>`: resta `50%` de la proteína base antes de sumar `50%` de la proteína sustituta con pesos calibrados de `lib/inventory/scoop-weights.ts`; (3) Acumulación de modificadores negativos (ej. `Poco Arroz`, `No Frijol`) con clamp final `>= 0` por cubeta en lugar de descartarlos con `rawLbs > 0`.
 *   - Blindaje Fail-Closed (`verifyStaffAuth`): exige `CRON_SECRET` o sesión `admin`/`supervisor`.
 */
import { NextResponse } from 'next/server'
import { getSupabaseAdminClient } from '@/lib/supabase'
import { verifyStaffAuth } from '@/lib/auth-server'
import {
    CALIBRATED_PROTEIN_SPECS,
    getProteinScoopSpec,
    resolveProteinKeyFromAny,
} from '@/lib/inventory/scoop-weights'

export const dynamic = 'force-dynamic'
export const maxDuration = 300 // 5 minutes max on Vercel Pro

const PRIMARY_MEAT_TYPES = new Set([
    'ASADA',
    'PASTOR',
    'POLLO',
    'CARNITAS',
    'CABEZA',
    'LENGUA',
    'BUCHE',
    'CHORIZO',
])

const HALF_MEAT_MOD_TO_PROTEIN: Record<string, string> = {
    'ed889228-98e7-4c49-bc46-8e0718ec1fcf': 'ASADA',    // Half Asada (In Store)
    'b52ffce5-cc66-4930-bb96-70891c41643e': 'BUCHE',    // Half Buche (In Store)
    'ac491d8e-07a9-4d1d-b8dc-9b4bbe2c0ed3': 'CABEZA',   // Half Cabeza (In Store)
    '443938bb-ec20-4a64-9fa3-91d4f89de0a5': 'CARNITAS', // Half Carnitas (In Store)
    '6d1bfd79-8c97-4c81-8e03-729fa08ecc75': 'CHORIZO',  // Half Chorizo (In Store)
    'fbe42d67-a0f8-481f-bb28-e1717075c290': 'LENGUA',   // Half Lengua (In Store)
    '8717b04b-62c0-4276-96e9-d86430b32b64': 'PASTOR',   // Half Pastor (In Store)
    '37c0cb59-fa76-4b81-b327-cd96784d9f78': 'POLLO',    // Half Pollo (In Store)
}

function resolveHalfMeatModifierType(mod: any): string | null {
    const guid = typeof mod?.item?.guid === 'string' ? mod.item.guid.trim().toLowerCase() : ''
    if (guid && guid in HALF_MEAT_MOD_TO_PROTEIN) {
        return HALF_MEAT_MOD_TO_PROTEIN[guid]
    }
    const displayName = typeof mod?.displayName === 'string' ? mod.displayName.trim() : ''
    if (displayName && /^(?:half|mitad(?:\s+de)?)\s+/i.test(displayName)) {
        const key = resolveProteinKeyFromAny(displayName)
        if (key) return key.toUpperCase()
    }
    return null
}

function recipeRowToRawLbs(
    portionQty: number,
    unit: string,
    yieldPctRaw: number,
    recipeType: string,
    meatType: string,
    soldQty: number
): number {
    if (!Number.isFinite(portionQty) || !Number.isFinite(soldQty) || portionQty === 0 || soldQty === 0) {
        return 0
    }
    const normalizedUnit = String(unit || '').trim().toLowerCase()
    const total = soldQty * portionQty
    let lbs = 0
    if (normalizedUnit === 'oz') lbs = total / 16
    else if (normalizedUnit === 'lb' || normalizedUnit === 'lbs') lbs = total
    else if (normalizedUnit === 'g') lbs = total * 0.00220462
    else if (normalizedUnit === 'kg') lbs = total * 2.20462
    else if (meatType === 'CAFE' || meatType === 'CHAMPURRADO') lbs = total

    const safeYield = Number.isFinite(yieldPctRaw) && yieldPctRaw > 0 ? yieldPctRaw / 100 : 1
    return recipeType === 'raw' ? lbs : lbs / safeYield
}

const TOAST_API_HOST = process.env.TOAST_API_HOST || 'https://ws-api.toasttab.com'
const CLIENT_ID = process.env.TOAST_CLIENT_ID
const CLIENT_SECRET = process.env.TOAST_CLIENT_SECRET

async function getToastToken() {
    try {
        const res = await fetch(`${TOAST_API_HOST}/authentication/v1/authentication/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                clientId: CLIENT_ID,
                clientSecret: CLIENT_SECRET,
                userAccessType: 'TOAST_MACHINE_CLIENT'
            }),
            signal: AbortSignal.timeout(20_000)
        })
        if (!res.ok) return null
        const data = await res.json() as any
        return data?.token?.accessToken || null
    } catch (e) {
        console.error("Error Obteniendo Token:", e)
        return null
    }
}

function get30MinBucket(isoDateStr: string): string {
    const dateObj = new Date(isoDateStr)
    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles',
        hour: 'numeric',
        minute: 'numeric',
        hour12: false
    });
    
    let timeParts = formatter.format(dateObj).split(':')
    let h = parseInt(timeParts[0], 10)
    let m = parseInt(timeParts[1], 10)
    
    if (h === 24) h = 0;
    m = m >= 30 ? 30 : 0
    
    const hStr = h.toString().padStart(2, '0')
    const mStr = m.toString().padStart(2, '0')
    return `${hStr}:${mStr}:00`
}

export async function GET(request: Request) {
    try {
        const auth = await verifyStaffAuth(request, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
        if (!auth.authorized) {
            return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
        }

        const searchParams = new URL(request.url).searchParams
        const forceRun = searchParams.get('force') === '1' || searchParams.get('force') === 'true'
        const batchParam = searchParams.get('batch')

        const now = new Date()
        const laParts = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Los_Angeles',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        }).formatToParts(now)
        const getPart = (type: string) => laParts.find(p => p.type === type)?.value || '0'
        const laYear = parseInt(getPart('year'), 10)
        const laMonth = parseInt(getPart('month'), 10)
        const laDay = parseInt(getPart('day'), 10)
        const rawLaHour = parseInt(getPart('hour'), 10)
        const laHour = rawLaHour === 24 ? 0 : rawLaHour
        const laMinute = parseInt(getPart('minute'), 10)

        // Ventana muerta: 4:15–5:59 AM LA (tiendas cerradas) y 6:30–6:59 AM LA (post cierre final de ayer)
        if (!forceRun) {
            if ((laHour === 4 && laMinute >= 15) || laHour === 5) {
                console.log(`⏳ [CRON MEAT] Omitido en horas muertas (4:15-5:59 AM LA). Hora LA: ${laHour}:${String(laMinute).padStart(2, '0')}`)
                return NextResponse.json({
                    success: true,
                    skipped: true,
                    message: 'Skipped: Dead hours (4:15 AM - 5:59 AM LA)'
                })
            }
            if (laHour === 6 && laMinute >= 30) {
                console.log(`⏳ [CRON MEAT] Omitido en ventana post-cierre (6:30-6:59 AM LA). Hora LA: ${laHour}:${String(laMinute).padStart(2, '0')}`)
                return NextResponse.json({
                    success: true,
                    skipped: true,
                    message: 'Skipped: Post-closeout dead hours (6:30 AM - 6:59 AM LA)'
                })
            }
            if (laHour >= 1 && laHour <= 3 && laMinute >= 30) {
                return NextResponse.json({
                    success: true,
                    skipped: true,
                    message: 'Skipped: Late-night hourly throttle (1:00 AM - 3:59 AM LA)'
                })
            }
        }

        const runStartedAt = Date.now()
        const RUN_TIME_BUDGET_MS = 240_000
        const supabase = await getSupabaseAdminClient()

        console.log("🚀 [CRON] Iniciando Sync Meat History...")
        let token = await getToastToken()
        let tokenTime = Date.now()
        let tokenRefreshInFlight: Promise<string | null> | null = null
        const refreshTokenSafe = async (): Promise<string | null> => {
            if (!tokenRefreshInFlight) {
                tokenRefreshInFlight = getToastToken().finally(() => {
                    tokenRefreshInFlight = null
                })
            }
            const refreshed = await tokenRefreshInFlight
            if (refreshed) {
                token = refreshed
                tokenTime = Date.now()
            }
            return refreshed
        }
        if (!token) throw new Error("No Toast Token")

        const fetchAll = async (table: string, cols: string) => {
            const out: any[] = []
            for (let offset = 0; offset < 50000; offset += 1000) {
                const { data, error } = await supabase.from(table).select(cols).order('id', { ascending: true }).range(offset, offset + 999)
                if (error) throw new Error(`${table}: ${error.message}`)
                if (!data || data.length === 0) break
                out.push(...data)
                if (data.length < 1000) break
            }
            return out
        }

        const [inventoryData, recipesData, { data: stores }] = await Promise.all([
            fetchAll('inventory_items', 'id, name, yield_percent'),
            fetchAll('recipes', 'id, toast_menu_item_guid, inventory_item_id, quantity, unit, type'),
            supabase.from('stores').select('id, name, external_id').eq('is_active', true),
        ])

        if (!inventoryData || !recipesData || !stores) throw new Error("Error obteniendo datos base de Supabase")

        // @businessRule: Proteínas e insumos rastreados en historial de consumo.
        // ASADA, PASTOR, POLLO, CABEZA, LENGUA requieren pace en parrilla.
        // BUCHE, CHORIZO, CARNITAS se cocinan al momento pero se registran en historial.
        // CAFE, CHAMPURRADO, AGUACATE, GUACAMOLE, FRIJOL MOLIDO, ARROZ son preparaciones de cocina trasera.
        const targetProteins = ['ASADA', 'PASTOR', 'POLLO', 'CARNITAS', 'CABEZA', 'LENGUA', 'BUCHE', 'CHORIZO', 'CAFE', 'CHAMPURRADO', 'AGUACATE', 'GUACAMOLE', 'FRIJOL MOLIDO', 'ARROZ']
        const meatItems = inventoryData.filter(i => {
            const name = (i.name || '').toUpperCase()
            return targetProteins.some(p => name.includes(p)) && !name.includes('SALSA')
        })
        
        const recipeLookup = new Map<string, any[]>()
        const itemLookup = new Map<string, any>()
        
        meatItems.forEach(i => itemLookup.set(i.id, i))

        // Mapa de rendimiento vivo (DB -> fallback calibrado) por proteína para sustituciones Half Meat
        const yieldByMeatType = new Map<string, number>()
        for (const [key, spec] of Object.entries(CALIBRATED_PROTEIN_SPECS)) {
            const dbItem = itemLookup.get(spec.inventoryItemId)
            const dbYield = Number(dbItem?.yield_percent)
            yieldByMeatType.set(
                key.toUpperCase(),
                Number.isFinite(dbYield) && dbYield > 0 ? dbYield : spec.yieldPct
            )
        }
        
        recipesData.forEach(r => {
            if (itemLookup.has(r.inventory_item_id)) {
                const iData = itemLookup.get(r.inventory_item_id)
                let meatType = 'OTRO'
                targetProteins.forEach(tp => {
                    if ((iData.name || '').toUpperCase().includes(tp)) meatType = tp
                })
                const list = recipeLookup.get(r.toast_menu_item_guid) || []
                list.push({ ...r, yield_percent: iData.yield_percent || 100, meat_type: meatType })
                recipeLookup.set(r.toast_menu_item_guid, list)
            }
        })

        // Sort stores consistently to ensure stable batching
        const sortedStores = stores.sort((a, b) => a.id - b.id)

        // Parse query parameter ?batch=0/1/2 or determine dynamically by current LA minute
        let batch = batchParam !== null ? parseInt(batchParam, 10) : null
        
        if (batch === null || isNaN(batch)) {
            batch = Math.floor((laMinute % 30) / 10) // 0-9m -> 0, 10-19m -> 1, 20-29m -> 2
        }

        // Calculate store batch slices dynamically
        const batchSize = Math.ceil(sortedStores.length / 3)
        const startIdx = batch * batchSize
        const endIdx = Math.min(startIdx + batchSize, sortedStores.length)
        const storesToProcess = sortedStores.slice(startIdx, endIdx)

        console.log(`📦 [CRON] Procesando Batch ${batch} (tiendas ${startIdx + 1} a ${endIdx} de ${sortedStores.length})`)

        // Regla Gavilán: El día cierra a las 6:00 AM (LA Time)
        const businessDayUtc = new Date(Date.UTC(laYear, laMonth - 1, laDay))
        if (laHour < 6) { businessDayUtc.setUTCDate(businessDayUtc.getUTCDate() - 1) }
        
        const laYesterdayUtc = new Date(businessDayUtc.getTime())
        laYesterdayUtc.setUTCDate(laYesterdayUtc.getUTCDate() - 1)
        
        const formatUtcYmd = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
        const dateStrYest = formatUtcYmd(laYesterdayUtc)
        const dateStrToday = formatUtcYmd(businessDayUtc)
        
        // Optimización: En 6:00–6:29 AM LA corremos UNA sola pasada final de ayer [dateStrYest] (lotes 0,1,2)
        const targetDates = (laHour === 6 && laMinute < 30)
            ? [dateStrYest]
            : (laHour === 6 && forceRun)
            ? [dateStrYest, dateStrToday]
            : [dateStrToday]
        console.log(`📅 [CRON] Procesando intraday... Fechas: ${targetDates.join(', ')} (Hora LA: ${laHour}:${String(laMinute).padStart(2, '0')})`)

        const results: any[] = []

        const limit = 3; 
        let activePromises = 0;
        const queue: (() => void)[] = [];

        const acquire = () => new Promise<void>((resolve) => {
            if (activePromises < limit) {
                activePromises++;
                resolve();
            } else {
                queue.push(resolve);
            }
        });

        const release = () => {
            activePromises--;
            if (queue.length > 0) {
                const next = queue.shift();
                if (next) {
                    activePromises++;
                    next();
                }
            }
        };
        const processStore = async (store: any) => {
            if (!store.external_id) return
            
            for (const targetDateStr of targetDates) {
                const businessDate = targetDateStr.replace(/-/g, '')
                
                const buckets = new Map<string, number>()
                
                let page = 1
                let hasMore = true
                let maxRetries = 5
                let auth401Retries = 0
                const MAX_401_RETRIES = 2
                const MAX_ORDER_PAGES = 100
                let fetchIncomplete = false
                
                while (hasMore && page <= MAX_ORDER_PAGES) {
                    if (Date.now() - runStartedAt > RUN_TIME_BUDGET_MS) {
                        fetchIncomplete = true
                        break
                    }
                    if (Date.now() - tokenTime > 1000 * 60 * 45) {
                        const refreshed = await refreshTokenSafe()
                        if (!refreshed) {
                            fetchIncomplete = true
                            break
                        }
                    }

                let res;
                try {
                    res = await fetch(`${TOAST_API_HOST}/orders/v2/ordersBulk?businessDate=${businessDate}&pageSize=100&page=${page}`, {
                        headers: { 'Authorization': `Bearer ${token}`, 'Toast-Restaurant-External-ID': store.external_id },
                        signal: AbortSignal.timeout(45_000)
                    })
                } catch (err: any) {
                    console.error(`Error Red en ${store.name}: ${err.message}`);
                    fetchIncomplete = true
                    break;
                }
                
                if (res.status === 401) {
                    if (auth401Retries >= MAX_401_RETRIES) {
                        console.error(`[CRON MEAT] 401 persistente en ${store.name}; abortando para evitar loop infinito.`)
                        fetchIncomplete = true
                        break
                    }
                    auth401Retries++
                    const refreshed = await refreshTokenSafe()
                    if (!refreshed) {
                        fetchIncomplete = true
                        break
                    }
                    await new Promise(r => setTimeout(r, 1500 * auth401Retries))
                    continue; 
                }

                if (res.status === 429) {
                    if (maxRetries > 0) {
                        maxRetries--;
                        const waitTime = (6 - maxRetries) * 3000 + Math.random() * 2000;
                        await new Promise(r => setTimeout(r, waitTime));
                        continue;
                    } else {
                        fetchIncomplete = true
                        break;
                    }
                }
                
                if (!res.ok) {
                    fetchIncomplete = true
                    break
                }
                
                maxRetries = 3
                    
                const entries = await res.json() as any[]
                if (!Array.isArray(entries) || entries.length === 0) {
                    hasMore = false
                    continue
                }
                
                entries.forEach((order) => {
                    if (order.voided || !order.openedDate) return
                    
                    const openedIso = order.openedDate
                    const bucketTime = get30MinBucket(openedIso)

                    const addToBucket = (meatType: string, rawLbsDelta: number) => {
                        if (!Number.isFinite(rawLbsDelta) || rawLbsDelta === 0) return
                        const bKey = `${bucketTime}|${meatType}`
                        buckets.set(bKey, (buckets.get(bKey) || 0) + rawLbsDelta)
                    }
                    
                    if (order.checks) {
                        order.checks.forEach((check: any) => {
                            if (check.voided || !check.selections) return
                            
                            const processSel = (sel: any) => {
                                if (!sel || sel.voided) return
                                // Toast YA pre-escala `m.quantity` en modificadores hijos por la cantidad del padre
                                // (ver lib/toast-pmix.ts:363-366). NO multiplicar por parentQty para evitar inflación qty².
                                const currentQty = sel.quantity !== undefined && sel.quantity !== null ? Number(sel.quantity) : 1
                                if (!Number.isFinite(currentQty) || currentQty <= 0) return
                                const effectiveQty = currentQty
                                
                                const guid = sel.item?.guid
                                const rDataList = guid ? (recipeLookup.get(guid) || []) : []
                                if (rDataList.length > 0) {
                                    for (const rData of rDataList) {
                                        const rawLbs = recipeRowToRawLbs(
                                            Number(rData.quantity || 0),
                                            rData.unit,
                                            Number(rData.yield_percent || 100),
                                            String(rData.type || ''),
                                            rData.meat_type,
                                            effectiveQty
                                        )
                                        // Permitir modificadores negativos (ej. Poco Arroz, No Frijol); el clamp >= 0 se aplica al final por cubeta
                                        addToBucket(rData.meat_type, rawLbs)
                                    }
                                }
                                
                                if (sel.modifiers && Array.isArray(sel.modifiers) && sel.modifiers.length > 0) {
                                    const primaryMeatRecipe = rDataList.find((r) => PRIMARY_MEAT_TYPES.has(r.meat_type))
                                    const handledHalfMods = new Set<any>()

                                    if (primaryMeatRecipe) {
                                        const halfMods: Array<{ mod: any; subMeatType: string; modQty: number }> = []
                                        for (const m of sel.modifiers) {
                                            if (!m || m.voided) continue
                                            const subMeatType = resolveHalfMeatModifierType(m)
                                            if (!subMeatType) continue
                                            const mQty = m.quantity !== undefined && m.quantity !== null ? Number(m.quantity) : 1
                                            if (!Number.isFinite(mQty) || mQty <= 0) continue
                                            halfMods.push({ mod: m, subMeatType, modQty: mQty })
                                            handledHalfMods.add(m)
                                        }

                                        if (halfMods.length > 0) {
                                            const totalHalfModQty = halfMods.reduce((sum, h) => sum + h.modQty, 0)
                                            // Restar 50% de la proteína base por cada Half Meat (acotado al 100% del platillo padre)
                                            const portionsToRemove = Math.min(effectiveQty, totalHalfModQty * 0.5)
                                            const removeBaseRawLbs = recipeRowToRawLbs(
                                                Number(primaryMeatRecipe.quantity || 0),
                                                primaryMeatRecipe.unit,
                                                Number(primaryMeatRecipe.yield_percent || 100),
                                                String(primaryMeatRecipe.type || ''),
                                                primaryMeatRecipe.meat_type,
                                                portionsToRemove
                                            )
                                            addToBucket(primaryMeatRecipe.meat_type, -removeBaseRawLbs)

                                            // Escala calibrada de la segunda proteína idéntica a app/api/inventory/food-cost/route.ts
                                            const primarySpec = getProteinScoopSpec(primaryMeatRecipe.inventory_item_id || primaryMeatRecipe.meat_type)
                                            const primaryUnit = String(primaryMeatRecipe.unit || '').trim().toLowerCase()
                                            const isPrimaryLb = primaryUnit === 'lb' || primaryUnit === 'lbs'
                                            const primaryQtyOz = isPrimaryLb
                                                ? Number(primaryMeatRecipe.quantity || 0) * 16
                                                : Number(primaryMeatRecipe.quantity || 0)
                                            const isWeighedLbDish = primaryQtyOz > primarySpec.meatOnlyOz * 1.25
                                            const isSmallScoopDish = primaryQtyOz <= Math.max(primarySpec.tacoOz * 1.4, 2.0)
                                            const isDoubleLargeDish = !isWeighedLbDish && primaryQtyOz >= primarySpec.burritoOz * 1.75
                                            const addScale = totalHalfModQty * 0.5 > effectiveQty ? effectiveQty / (totalHalfModQty * 0.5) : 1

                                            for (const { subMeatType, modQty } of halfMods) {
                                                const subKey = subMeatType.toLowerCase() as keyof typeof CALIBRATED_PROTEIN_SPECS
                                                const subSpec = CALIBRATED_PROTEIN_SPECS[subKey] || getProteinScoopSpec(subMeatType)
                                                const subHalfQty = isWeighedLbDish
                                                    ? Number(primaryMeatRecipe.quantity || 0) * 0.5
                                                    : (() => {
                                                        const subBaseOz = isSmallScoopDish
                                                            ? subSpec.tacoOz
                                                            : isDoubleLargeDish
                                                                ? subSpec.meatOnlyOz
                                                                : subSpec.burritoOz
                                                        return isPrimaryLb ? (subBaseOz * 0.5) / 16 : subBaseOz * 0.5
                                                    })()
                                                const subYieldPct = yieldByMeatType.get(subMeatType) || subSpec.yieldPct || 100
                                                // `subSpec` (tacoOz/burritoOz/meatOnlyOz) siempre representa onzas COCIDAS;
                                                // solo hereda `primaryMeatRecipe.type` en platillos pesados por libra (`isWeighedLbDish`).
                                                const subRecipeType = isWeighedLbDish ? String(primaryMeatRecipe.type || '') : 'cooked'
                                                const addSubRawLbs = recipeRowToRawLbs(
                                                    subHalfQty,
                                                    primaryMeatRecipe.unit,
                                                    subYieldPct,
                                                    subRecipeType,
                                                    subMeatType,
                                                    modQty * addScale
                                                )
                                                addToBucket(subMeatType, addSubRawLbs)
                                            }
                                        }
                                    }

                                    sel.modifiers.forEach((m: any) => {
                                        if (handledHalfMods.has(m)) {
                                            if (m?.modifiers && Array.isArray(m.modifiers)) {
                                                m.modifiers.forEach((sub: any) => processSel(sub))
                                            }
                                            return
                                        }
                                        processSel(m)
                                    })
                                }
                            }
                            
                            check.selections.forEach((sel: any) => processSel(sel))
                        })
                    }
                })
                
                if (entries.length < 100) hasMore = false
                else page++
            } // End of Pagination While Loop

            if (fetchIncomplete) {
                console.warn(`⚠️ [CRON MEAT] Paginación incompleta en ${store.name} (${targetDateStr}); se omiten mutaciones para evitar borrar cubetas válidas.`)
                continue
            }

            // Clamp final >= 0 por cubeta tras acumular modificadores negativos (nunca persistir negativos ni ceros)
            for (const [bKey, val] of Array.from(buckets.entries())) {
                if (!Number.isFinite(val) || val <= 1e-6) {
                    buckets.delete(bKey)
                }
            }

            // Diff-based UPSERT + selective DELETE (Caveat A: maneja órdenes anuladas en Toast sin dead-tuple bloat)
            const normInterval = (t: string) => (t && t.length === 5 ? `${t}:00` : String(t || ''))
            const { data: existingRows, error: existingErr } = await supabase
                .from('meat_consumption_history')
                .select('id, interval_start, meat_type, raw_lbs')
                .eq('store_id', store.id)
                .eq('business_date', targetDateStr)

            if (existingErr) {
                console.error(`Error leyendo meat_consumption_history existente (${store.name} ${targetDateStr}):`, existingErr.message)
                continue
            }

            const existingMap = new Map<string, { id: string; raw_lbs: number }>()
            for (const row of existingRows || []) {
                const k = `${normInterval(row.interval_start)}|${row.meat_type}`
                existingMap.set(k, { id: row.id, raw_lbs: Number(row.raw_lbs || 0) })
            }

            const toUpsert: Array<{
                store_id: number
                business_date: string
                interval_start: string
                meat_type: string
                raw_lbs: number
            }> = []
            for (const [key, raw_lbs] of buckets.entries()) {
                const sepIdx = key.indexOf('|')
                const interval_start = key.slice(0, sepIdx)
                const meat_type = key.slice(sepIdx + 1)
                const prev = existingMap.get(key)
                if (!prev || Math.abs(raw_lbs - prev.raw_lbs) > 1e-4) {
                    toUpsert.push({
                        store_id: store.id,
                        business_date: targetDateStr,
                        interval_start,
                        meat_type,
                        raw_lbs,
                    })
                }
            }

            const idsToDelete: string[] = []
            for (const [key, prev] of existingMap.entries()) {
                if (!buckets.has(key)) {
                    idsToDelete.push(prev.id)
                }
            }

            let writeFailed = false
            if (toUpsert.length > 0) {
                const { error: upsertErr } = await supabase
                    .from('meat_consumption_history')
                    .upsert(toUpsert, { onConflict: 'store_id,business_date,interval_start,meat_type' })
                if (upsertErr) {
                    writeFailed = true
                    console.error(`Error upserting meat_consumption_history (${store.name}):`, upsertErr.message)
                }
            }

            if (idsToDelete.length > 0) {
                const DELETE_CHUNK_SIZE = 150
                for (let i = 0; i < idsToDelete.length; i += DELETE_CHUNK_SIZE) {
                    const chunk = idsToDelete.slice(i, i + DELETE_CHUNK_SIZE)
                    const { error: delErr } = await supabase
                        .from('meat_consumption_history')
                        .delete()
                        .in('id', chunk)
                    if (delErr) {
                        writeFailed = true
                        console.error(`Error deleting vanished meat_consumption_history rows (${store.name}):`, delErr.message)
                        break
                    }
                }
            }

            if (!writeFailed) {
                results.push({
                    store: store.name,
                    date: targetDateStr,
                    upserted: toUpsert.length,
                    deleted: idsToDelete.length,
                    unchanged: buckets.size - toUpsert.length,
                })
            }
        } // End of For targetDates Loop
        }

        const promises = storesToProcess.map(async (store) => {
            if (!store.external_id) return;
            
            await acquire();
            try {
                await processStore(store);
            } finally {
                release();
            }
        });
        
        await Promise.all(promises)

        console.log("✅ [CRON] Terminado.")
        return NextResponse.json({ success: true, processed_dates: targetDates, details: results })

    } catch (error: any) {
        console.error(`💥 [CRON] Error crítico total:`, error)
        return NextResponse.json({ error: error.message }, { status: 500 })
    }
}
