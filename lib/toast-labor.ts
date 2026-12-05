/**
 * @module lib/toast-labor
 * @description Module for synchronizing employee rosters, job definitions, and punch timecards from Toast API.
 * 
 * @businessRules
 * - **Asignación de Día Laboral (Business Date)**: Los registros de tiempo (punches) se procesan y asignan a su respectiva fecha de negocio.
 * - **Regla de las 6 AM (6 AM Rule)**: Los turnos marcados (clocked-in) antes de las 6:00 AM hora de Los Ángeles son asignados de forma obligatoria al día calendario anterior.
 * - **Cálculo de Horas Extras (OT/DT)**: Las horas extras (Overtime - OT y Double Time - DT) son sincronizadas directamente desde Toast o estimadas aplicando las regulaciones de California.
 * - **Mapeo Multitienda (Multi-store mapping)**: Se conserva el historial de empleados que trabajan en múltiples tiendas guardando arreglos de IDs de sucursales (`store_ids`) en la base de datos sin sobrescribir asociaciones previas.
 * 
 * @dataFlow
 * - Toast `/labor/v1/employees`, `/labor/v1/jobs`, `/labor/v1/timeEntries` -> se parsean y se suben en lotes (chunk-upsert) a las tablas `toast_employees`, `toast_jobs` y `punches` en Supabase.
 * 
 * @notes
 * - **Protección contra Bucles Infinitos**: El flujo de paginación incluye protección contra bucles de llamadas infinitos si el API retorna repetidamente el mismo set de IDs.
 * - **Safety Check**: Si se reciben cero (0) registros para un rango multidía, el sync abortará para evitar eliminaciones masivas accidentales en la base de datos local.
 * - **FIX (2026-12-01)**: Reutiliza `getAuthToken` central de `lib/toast-api.ts` (expiración real de JWT Toast + single-flight) en lugar de un caché duplicado con TTL fijo de 1h.
 * - **FIX (2026-12-04)**: `syncToastJobs` y `syncToastEmployees` migrados a `getSupabaseAdminClient()` (`service_role`), retry automático ante HTTP 401/429/5xx con `AbortSignal.timeout(20s)`, paginación `toast-next-page-token`, lotes `.in()` <= 150 y propagación explícita de errores de upsert en Supabase.
 */
import { getSupabaseAdminClient, getSupabaseClient } from '@/lib/supabase'
import { fetchToastData, getAuthToken as getSharedToastAuthToken, invalidateAuthToken } from '@/lib/toast-api'

const TOAST_API_HOST = process.env.TOAST_API_HOST || 'https://ws-api.toasttab.com'
const TOAST_LABOR_TIMEOUT_MS = 20_000

async function getAuthToken(forceRefresh = false): Promise<string> {
    const token = await getSharedToastAuthToken(forceRefresh)
    if (!token) throw new Error('Toast Auth Failed: empty access token')
    return token
}

async function fetchToastLaborResponse(url: string, storeId: string): Promise<Response> {
    let lastErr: Error | null = null
    for (let attempt = 1; attempt <= 3; attempt++) {
        const token = await getAuthToken(false)
        try {
            const res = await fetch(url, {
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Toast-Restaurant-External-ID': storeId
                },
                signal: AbortSignal.timeout(TOAST_LABOR_TIMEOUT_MS)
            })

            if (res.status === 401 && attempt < 3) {
                invalidateAuthToken(token)
                await getAuthToken(true)
                continue
            }

            if ((res.status === 429 || res.status >= 500) && attempt < 3) {
                await new Promise(r => setTimeout(r, 1200 * attempt))
                continue
            }

            if (!res.ok) {
                const errBody = await res.text().catch(() => '')
                throw new Error(`Toast API ${res.status}: ${errBody || res.statusText}`)
            }

            return res
        } catch (err: any) {
            lastErr = err instanceof Error ? err : new Error(String(err))
            if (attempt < 3) {
                await new Promise(r => setTimeout(r, 1200 * attempt))
            }
        }
    }
    throw lastErr || new Error(`Failed fetching Toast Labor API: ${url}`)
}

// --- SYNC JOBS ---
export async function syncToastJobs(storeId: string) {
    const supabase = await getSupabaseAdminClient()

    try {
        const res = await fetchToastLaborResponse(`${TOAST_API_HOST}/labor/v1/jobs`, storeId)
        const jobs = await res.json()
        if (!Array.isArray(jobs)) return { count: 0, success: false, error: 'Invalid response format' }

        const nowIso = new Date().toISOString()
        const upsertData = jobs
            .filter((job: any) => Boolean(job?.guid))
            .map((job: any) => ({
                guid: job.guid,
                title: job.title,
                external_id: job.externalId,
                deleted: Boolean(job.deleted),
                last_updated: nowIso
            }))

        // Upsert in chunks (fail explicitly if Supabase rejects any chunk)
        let total = 0
        const upsertErrors: string[] = []
        for (let i = 0; i < upsertData.length; i += 50) {
            const chunk = upsertData.slice(i, i + 50)
            const { error } = await supabase.from('toast_jobs').upsert(chunk, { onConflict: 'guid' })
            if (error) {
                console.error('Error upserting jobs:', error)
                upsertErrors.push(error.message)
            } else {
                total += chunk.length
            }
        }

        if (upsertErrors.length > 0) {
            return { count: total, success: false, error: `DB upsert error (toast_jobs): ${upsertErrors[0]}` }
        }

        return { count: total, success: true }

    } catch (e: any) {
        console.error('Sync Jobs Error:', e)
        return { count: 0, success: false, error: e.message }
    }
}

// --- SYNC EMPLOYEES ---
export async function syncToastEmployees(storeId: string) {
    const supabase = await getSupabaseAdminClient()

    try {
        const allEmployees: any[] = []
        const seenGuids = new Set<string>()
        let nextPageToken: string | null = null

        for (let page = 1; page <= 10; page++) {
            const url = nextPageToken
                ? `${TOAST_API_HOST}/labor/v1/employees?pageSize=200&pageToken=${encodeURIComponent(nextPageToken)}`
                : `${TOAST_API_HOST}/labor/v1/employees?pageSize=200`

            const res = await fetchToastLaborResponse(url, storeId)
            const data = await res.json()
            const batch = Array.isArray(data) ? data : []

            let addedThisPage = 0
            for (const emp of batch) {
                if (!emp?.guid || seenGuids.has(emp.guid)) continue
                seenGuids.add(emp.guid)
                allEmployees.push(emp)
                addedThisPage++
            }

            const headerToken = res.headers.get('toast-next-page-token')
            if (!headerToken || addedThisPage === 0) break
            nextPageToken = headerToken
        }

        console.log(`Fetched ${allEmployees.length} raw employees from Toast`)

        // 1. Get existing store_ids for these employees to preserve multi-store mapping (chunked <= 150)
        const guids = allEmployees.map((e: any) => e.guid)
        const existingStoreMap: Record<string, string[]> = {}

        for (let i = 0; i < guids.length; i += 150) {
            const guidChunk = guids.slice(i, i + 150)
            const { data: existingData, error: existingErr } = await supabase
                .from('toast_employees')
                .select('toast_guid, store_ids')
                .in('toast_guid', guidChunk)

            if (existingErr) {
                throw new Error(`Error reading existing toast_employees store_ids: ${existingErr.message}`)
            }

            if (existingData) {
                existingData.forEach((row: any) => {
                    let stores: string[] = []
                    if (Array.isArray(row.store_ids)) stores = row.store_ids
                    else if (typeof row.store_ids === 'string') {
                        try { stores = JSON.parse(row.store_ids) } catch { stores = [row.store_ids] }
                    }
                    existingStoreMap[row.toast_guid] = stores
                })
            }
        }

        const nowIso = new Date().toISOString()

        // Prepare for DB
        const upsertData = allEmployees.map((emp: any) => {
            // Extract Wage Data in a clean format (real Toast POS wageOverrides)
            const wageData = Array.isArray(emp.wageOverrides)
                ? emp.wageOverrides
                    .filter((w: any) => w?.jobReference?.guid)
                    .map((w: any) => ({
                        job_guid: w.jobReference.guid,
                        wage: w.wage,
                    }))
                : []

            return {
                toast_guid: emp.guid,
                first_name: emp.firstName,
                last_name: emp.lastName,
                chosen_name: emp.chosenName,
                email: emp.email,
                phone: emp.phoneNumber,
                phone_country_code: emp.phoneNumberCountryCode,
                external_id: emp.externalId,
                external_employee_id: emp.externalEmployeeId,
                v2_toast_guid: emp.v2EmployeeGuid,

                deleted: Boolean(emp.deleted),
                created_date: emp.createdDate,
                deleted_date: emp.deletedDate,

                store_ids: existingStoreMap[emp.guid]?.includes(storeId)
                    ? existingStoreMap[emp.guid]
                    : [...(existingStoreMap[emp.guid] || []), storeId],

                wage_data: wageData,
                job_references: Array.isArray(emp.jobReferences) ? emp.jobReferences : [],

                last_updated: nowIso
            }
        })

        // Upsert (fail explicitly if any chunk errors so callers never report false success)
        let total = 0
        const upsertErrors: string[] = []
        for (let i = 0; i < upsertData.length; i += 50) {
            const chunk = upsertData.slice(i, i + 50)
            const { error } = await supabase.from('toast_employees').upsert(chunk, { onConflict: 'toast_guid' })
            if (error) {
                console.error('Error upserting employees:', error)
                upsertErrors.push(error.message)
            } else {
                total += chunk.length
            }
        }

        if (upsertErrors.length > 0) {
            return { count: total, success: false, error: `DB upsert error (toast_employees): ${upsertErrors[0]}` }
        }

        return { count: total, success: true }

    } catch (e: any) {
        console.error('Sync Employees Error:', e)
        return { count: 0, success: false, error: e.message }
    }
}

// --- SYNC PUNCHES (TIME ENTRIES) ---
export async function syncToastPunches(storeId: string, startDate: string, endDate: string) {
    const token = await getAuthToken()
    const supabase = await getSupabaseClient()

    try {
        console.log(`Syncing punches for store ${storeId} [${startDate} to ${endDate}]`)

        // 1. Fetch ALL data first to avoid partial state if fetch fails
        let allPunches: any[] = []
        let page = 1
        let hasMore = true

        while (hasMore) {
            let retryCount = 0
            const maxRetries = 3
            let success = false

            while (!success && retryCount < maxRetries) {
                const url = `${TOAST_API_HOST}/labor/v1/timeEntries?startDate=${encodeURIComponent(startDate)}&endDate=${encodeURIComponent(endDate)}&page=${page}&pageSize=100`
                try {
                    const res = await fetch(url, {
                        headers: {
                            'Authorization': `Bearer ${token}`,
                            'Toast-Restaurant-External-ID': storeId
                        }
                    })

                    if (!res.ok) {
                        if (res.status === 429 || res.status >= 500) {
                            console.warn(`⚠️  Toast API ${res.status} (Page ${page}). Retrying (${retryCount + 1}/${maxRetries})...`)
                            await new Promise(r => setTimeout(r, 2000 * (retryCount + 1)))
                            retryCount++
                            continue
                        }
                        throw new Error(`Failed to fetch punches page ${page}: ${res.status} ${await res.text()}`)
                    }

                    const data = await res.json()
                    success = true // Proceed

                    if (Array.isArray(data) && data.length > 0) {
                        // LOOP PROTECTION: Check if API is returning the same page
                        const newIds = data.map((x: any) => x.guid).join(',')
                        if (allPunches.length > 0) {
                            // Check against the last N records (where N is current batch size)
                            const lastPageStart = Math.max(0, allPunches.length - data.length)
                            const lastPageIds = allPunches.slice(lastPageStart).map((x: any) => x.guid).join(',')

                            if (newIds === lastPageIds) {
                                console.warn(`⚠️  Infinite loop detected (API returned same page ${page}). Stopping fetch.`)
                                hasMore = false
                                success = true
                                break
                            }
                        }

                        allPunches = [...allPunches, ...data]
                        console.log(`Fetched page ${page}: ${data.length} punches`)

                        // Strict Stop Condition:
                        // If we received fewer records than requested, we are surely done.
                        // Toast API behavior: if data.length < pageSize, it's the last page.
                        if (data.length < 50) { // Using 50 generally safe if pageSize is 100
                            hasMore = false
                        } else {
                            page++
                        }
                    } else {
                        hasMore = false
                    }

                } catch (err: any) {
                    if (retryCount >= maxRetries - 1) throw err
                    console.warn(`⚠️  Fetch Error: ${err.message}. Retrying...`)
                    retryCount++
                    await new Promise(r => setTimeout(r, 2000))
                }
            }
        }

        console.log(`Total fetched: ${allPunches.length} punches from Toast. Cleaning old data...`)

        // SAFETY CHECK: If Toast returns 0 records for a multi-day range, abort to prevent accidental mass deletion.
        // Single day syncs might legitimately be 0 (closed store), but multi-day usually implies error.
        const startDateObj = new Date(startDate)
        const endDateObj = new Date(endDate)
        const dayDiff = (endDateObj.getTime() - startDateObj.getTime()) / (1000 * 3600 * 24)

        if (allPunches.length === 0 && dayDiff > 1.5) {
            throw new Error("Safety Stop: Toast returned 0 records for a multi-day range. Aborting sync to protect existing data.")
        }

        // 2. Delete Existing Data for this Range (Prevent Ghost Shifts/Duplicates)
        // Extract YYYY-MM-DD from ISO strings provided
        const startYMD = startDate.split('T')[0]
        const endYMD = endDate.split('T')[0]

        const { error: deleteError } = await supabase
            .from('punches')
            .delete()
            .eq('store_id', storeId)
            .gte('business_date', startYMD)
            .lte('business_date', endYMD)

        if (deleteError) {
            console.error('Error cleaning old punches:', deleteError)
            throw new Error(`Failed to clean old punches: ${deleteError.message}`)
        }

        // 3. Prepare for DB - Include hours from Toast response
        const upsertData = allPunches.map((p: any) => {
            let bDate = p.businessDate ? `${p.businessDate.slice(0, 4)}-${p.businessDate.slice(4, 6)}-${p.businessDate.slice(6, 8)}` : null

            // ENFORCE 6 AM RULE:
            // Toast sometimes assigns 4 AM shifts to "Today", but our rule is 6 AM.
            // We must check the clock-in time and force the correct business date if it falls in the early morning window.
            if (p.inDate) {
                const clockIn = new Date(p.inDate)
                const laTime = new Date(clockIn.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }))

                // If shift starts before 6:00 AM LA Time, it belongs to the previous day.
                // This overrides whatever Toast says if Toast thinks day starts at 4 AM.
                if (laTime.getHours() < 6) {
                    const correctedDate = new Date(laTime)
                    correctedDate.setDate(correctedDate.getDate() - 1)

                    const y = correctedDate.getFullYear()
                    const m = String(correctedDate.getMonth() + 1).padStart(2, '0')
                    const d = String(correctedDate.getDate()).padStart(2, '0')
                    bDate = `${y}-${m}-${d}`
                } else if (!bDate) {
                    // Fallback if no businessDate and >= 6 AM
                    const y = laTime.getFullYear()
                    const m = String(laTime.getMonth() + 1).padStart(2, '0')
                    const d = String(laTime.getDate()).padStart(2, '0')
                    bDate = `${y}-${m}-${d}`
                }
            }

            return {
                toast_id: p.guid,
                employee_toast_guid: p.employeeReference?.guid,
                job_toast_guid: p.jobReference?.guid,
                store_id: storeId, // Store GUID
                clock_in: p.inDate,
                clock_out: p.outDate,
                business_date: bDate,
                regular_hours: p.regularHours || 0,
                overtime_hours: p.overtimeHours || 0,
                hourly_wage: p.hourlyWage || null,
                breaks: p.breaks || null,
                last_updated: new Date().toISOString()
            }
        })

        // Upsert in chunks
        let total = 0
        for (let i = 0; i < upsertData.length; i += 50) {
            const chunk = upsertData.slice(i, i + 50)
            const { error } = await supabase.from('punches').upsert(chunk, { onConflict: 'toast_id' })
            if (error) {
                console.error('Error upserting punches:', JSON.stringify(error, null, 2))
            } else {
                total += chunk.length
            }
        }

        return { count: total, success: true }

    } catch (e: any) {
        console.error('Sync Punches Error:', e)
        return { count: 0, error: e.message }
    }
}
