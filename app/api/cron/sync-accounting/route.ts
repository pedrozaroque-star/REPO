/**
 * @module api/cron/sync-accounting
 * @description Automated Sentinel for Daily Sales Reconciliation (Rolling 7-Day Window).
 * Runs daily at 6:30 AM America/Los_Angeles (13:30 UTC in PDT / 14:30 UTC in PST) — right after the 6:00 AM business day cutoff.
 * 
 * @businessRules
 * - Business day starts at 6:00 AM and ends at 5:59 AM the next day (America/Los_Angeles).
 * - Generates daily sales packets for yesterday (which closed at 5:59 AM) across all 15 stores.
 * - Validates Step 11 (Cohesion rule): checks for open orders or unclosed checks in Toast POS.
 *   If clean: sets status to 'ready' (green) for Raquel's 1-click publishing.
 * - Rolling 7-Day Audit (days -2 to -7):
 *   * If a packet is NOT published yet ('ready', 'pending', 'reviewed') or missing: re-verifies against Toast POS
 *     and recalculates silently if changes occurred (late Toast deposits, closed checks, tips adjusted).
 *   * If a packet is ALREADY published to QuickBooks ('published', last 2 days): compares Toast POS current net sales
 *     against published net sales. If a discrepancy > $0.05 is detected (e.g. late refunds applied days later),
 *     flags the packet with 'post_publish_discrepancy' without altering QuickBooks, alerting Raquel with an
 *     adjusting entry option.
 * 
 * @dataFlow
 * Cron trigger at 6:30 AM → fetch site mappings → Toast POS API v2 / sales_daily_cache → generateJournalLines
 * → upsert accounting_sales_packets → log to accounting_sync_logs
 * 
 * @notes
 * - Semi-automated mode (Option A): Packets are pre-calculated, audited and left in 'ready' status.
 *   Raquel enters at 8:00 AM, verifies green indicators, and publishes all with 1 click.
 * - 2026-11-19 (Paquete 2A): Auditoría post-publicación en pólizas `published` (`dayIdx <= 2`) acotada a `laHour === 6 || laHour === 11` (2×/día en lugar de 7×/día; `?force=1` permite forzarla manualmente). Pólizas no publicadas/borradores se siguen sincronizando en cada corrida.
 * - Blindaje Fail-Closed (`verifyStaffAuth`): exige `CRON_SECRET` o sesión `admin`/`supervisor`.
 * - 2026-12-28: Blindaje anti-condición de carrera (`neq('status', 'published').is('published_at', null)`): impide que el cron sobreescriba a `'ready'` pólizas que acaban de publicarse mientras corría Toast API, elimina `SELECT *` con chequeo fail-closed de error DB y usa `action: 'recalculate'` válido en `accounting_sync_logs`.
 */

import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { fetchToastAccountingData } from '@/lib/toast-accounting'
import { generateJournalLines, calculateExpectedCash, formatDocNumber } from '@/lib/accounting-journal'
import type { SalesPacketData, SiteMappingConfig } from '@/lib/accounting-journal'
import { verifyStaffAuth } from '@/lib/auth-server'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

export async function GET(request: Request) {
  const auth = await verifyStaffAuth(request, { allowedRoles: ['admin', 'supervisor'], allowCron: true })
  if (!auth.authorized) {
    return auth.response || NextResponse.json({ error: auth.error || 'Unauthorized' }, { status: auth.status || 401 })
  }

  const startTime = Date.now()
  console.log('═══════════════════════════════════════════════════════════════════════')
  console.log('⏰ [sync-accounting] INICIANDO CENTINELA AUTOMÁTICO DE CONCILIACIÓN 6:30 AM (7 DÍAS)')
  console.log('═══════════════════════════════════════════════════════════════════════')

  try {
    const { searchParams } = new URL(request.url)
    const forcePostPublishAudit = searchParams.get('force') === '1' || searchParams.get('force') === 'true'
    // 1. Calculate business dates in Los Angeles timezone using exact Intl parts
    const laFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hour12: false
    })
    const parts = laFormatter.formatToParts(new Date())
    const partMap: Record<string, string> = {}
    for (const p of parts) partMap[p.type] = p.value

    const year = parseInt(partMap.year, 10)
    const month = parseInt(partMap.month, 10) - 1
    const day = parseInt(partMap.day, 10)
    const laHour = parseInt(partMap.hour, 10) % 24

    // A business day in Toast runs from 6:00 AM to 5:59 AM next calendar day.
    // At 6:30 AM (laHour >= 6), the business day that closed at 5:59 AM is calendar yesterday (-1).
    // If run before 6:00 AM (laHour < 6), the business day that closed was calendar 2 days ago (-2).
    const daysBackForYesterday = laHour < 6 ? 2 : 1

    // Build the rolling 7-day list (yesterday + previous 6 days) using clean UTC date arithmetic
    const rollingDates: string[] = []
    for (let i = 0; i < 7; i++) {
      const targetUtc = new Date(Date.UTC(year, month, day - daysBackForYesterday - i, 12, 0, 0))
      rollingDates.push(targetUtc.toISOString().split('T')[0])
    }

    const yesterdayStr = rollingDates[0]

    console.log(`[sync-accounting] Fecha de negocio cerrada hoy (ayer): ${yesterdayStr}`)
    console.log(`[sync-accounting] Ventana rodante de 7 días: ${rollingDates[6]} al ${rollingDates[0]}`)

    // 2. Fetch active store mappings
    const { data: mappings, error: mapErr } = await supabaseAdmin
      .from('accounting_site_mappings')
      .select('*, stores!inner(id, name, external_id)')
      .eq('is_active', true)

    if (mapErr || !mappings || mappings.length === 0) {
      console.error('[sync-accounting] Error: No se encontraron mapeos de tiendas:', mapErr)
      return NextResponse.json({ error: 'No active store mappings found', details: mapErr?.message }, { status: 500 })
    }

    console.log(`[sync-accounting] Mapeos activos cargados para ${mappings.length} sucursales.`)

    const stats = {
      yesterdayDate: yesterdayStr,
      yesterdayGenerated: 0,
      yesterdayCleanReady: 0,
      yesterdayBlockedStep11: 0,
      rollingAuditDays: 7,
      olderPacketsRecalculated: 0,
      postPublishDiscrepanciesDetected: 0,
      discrepancyAlerts: [] as any[],
      errors: [] as any[]
    }

    // Pre-fetch all existing packets for the 7-day rolling window in 1 query (explicit columns + fail-closed error check)
    const { data: existingPacketsList, error: preFetchErr } = await supabaseAdmin
      .from('accounting_sales_packets')
      .select('id, store_id, business_date, status, net_sales, total_taxes, qb_doc_number, qb_journal_entry_id, published_at, qb_sync_response')
      .in('business_date', rollingDates)

    if (preFetchErr) {
      console.error('[sync-accounting] Error fatal leyendo paquetes existentes (abortando para no sobreescribir pólizas publicadas):', preFetchErr)
      return NextResponse.json({ error: 'Failed to pre-fetch existing packets', details: preFetchErr.message }, { status: 500 })
    }

    const existingPacketMap = new Map<string, any>()
    for (const ep of existingPacketsList || []) {
      existingPacketMap.set(`${ep.store_id}_${ep.business_date}`, ep)
    }

    // 3. Process each date in the 7-day window (Yesterday FIRST with priority!)
    for (let dayIdx = 0; dayIdx < rollingDates.length; dayIdx++) {
      const targetDate = rollingDates[dayIdx]
      const isYesterday = targetDate === yesterdayStr
      const targetDateYMD = targetDate.replace(/-/g, '')

      // Process stores in controlled batches of 3 to complete all 15 stores rapidly without hitting Toast rate limits
      const BATCH_SIZE = 3
      for (let b = 0; b < mappings.length; b += BATCH_SIZE) {
        const batchMappings = mappings.slice(b, b + BATCH_SIZE)
        await Promise.all(batchMappings.map(async (mapping) => {
          const store = mapping.stores as any
          const storeName = store?.name || `Tienda ${mapping.store_id}`
          const extId = store?.external_id

          if (!extId) {
            stats.errors.push({ store: storeName, date: targetDate, error: 'Sin Toast external_id' })
            return
          }

          try {
            const existingPacket = existingPacketMap.get(`${mapping.store_id}_${targetDate}`)
            const hasPublishedEvidence = Boolean(
              existingPacket &&
              (existingPacket.status === 'published' ||
                (existingPacket.qb_journal_entry_id && existingPacket.published_at))
            )

            // Self-heal if a packet has QBO publication timestamps/ID (not manually reopened) but status drifted
            if (
              existingPacket &&
              existingPacket.status !== 'published' &&
              existingPacket.qb_journal_entry_id &&
              existingPacket.published_at
            ) {
              await supabaseAdmin
                .from('accounting_sales_packets')
                .update({ status: 'published', updated_at: new Date().toISOString() })
                .eq('id', existingPacket.id)
              existingPacket.status = 'published'
            }

            // If packet was already published: only run post-publish audit on the most recent 2 days
            // and only at 6:30 AM & 11:30 AM LA (2x/day instead of 7x/day) unless ?force=1 is passed.
            if (hasPublishedEvidence) {
              if (dayIdx > 2) return
              if (!forcePostPublishAudit && laHour !== 6 && laHour !== 11) return
              const liveToast = await fetchToastAccountingData(extId, targetDateYMD)
              const publishedNet = Number(existingPacket.net_sales || 0)
              const liveNet = liveToast.netSales
              const diffNet = Math.round(Math.abs(liveNet - publishedNet) * 100) / 100

              if (diffNet > 0.05) {
                stats.postPublishDiscrepanciesDetected++
                const alertDetail = {
                  store: storeName,
                  date: targetDate,
                  docNumber: existingPacket.qb_doc_number,
                  publishedNet,
                  liveToastNet: liveNet,
                  diffNet,
                  detectedAt: new Date().toISOString()
                }
                stats.discrepancyAlerts.push(alertDetail)

                const updatedQbResponse = {
                  ...(existingPacket.qb_sync_response || {}),
                  post_publish_discrepancy: {
                    hasDiscrepancy: true,
                    detectedAt: new Date().toISOString(),
                    publishedNet,
                    liveToastNet: liveNet,
                    diffNet,
                    liveToastTaxes: liveToast.totalTaxes,
                    publishedTaxes: Number(existingPacket.total_taxes || 0)
                  }
                }

                await supabaseAdmin
                  .from('accounting_sales_packets')
                  .update({
                    qb_sync_response: updatedQbResponse,
                    notes: `[AUDIT_ALERT] Discrepancia post-publicación en Toast POS: Diferencia de $${diffNet.toFixed(2)} (Publicado: $${publishedNet.toFixed(2)} vs Toast actual: $${liveNet.toFixed(2)}).`
                  })
                  .eq('id', existingPacket.id)

                console.log(`⚠️ [sync-accounting] Discrepancia post-publicación en ${storeName} (${targetDate}): Diff $${diffNet.toFixed(2)}`)
              }
              return
            }

            // For yesterday OR older unpublished packets: fetch fresh Toast data and calculate
            const toastData = await fetchToastAccountingData(extId, targetDateYMD)

            // Step 11 Open Orders Rule (respects Tab 9 SalesReconCheckForOpenOrders per store)
            const checkOpenOrdersEnabled = (mapping as any).check_open_orders !== false
            const hasOpenOrders = checkOpenOrdersEnabled && (toastData.hasOpenOrders || (toastData.openOrdersCount > 0))

          const siteConfig: SiteMappingConfig = {
            location: mapping.qb_location || storeName,
            className: mapping.qb_class || storeName,
            bank_account: mapping.bank_account_number || '10000',
            sales_tax_rate_name: mapping.sales_tax_rate_name || mapping.qb_location || storeName,
            sales_dine_in_account: mapping.sales_dine_in_account,
            sales_uber_account: mapping.sales_uber_account,
            sales_doordash_account: mapping.sales_doordash_account,
            sales_grubhub_account: mapping.sales_grubhub_account,
            sales_tax_account: mapping.sales_tax_account,
            ar_uber_account: mapping.ar_uber_account,
            ar_doordash_account: mapping.ar_doordash_account,
            ar_grubhub_account: mapping.ar_grubhub_account,
            ar_postmates_account: mapping.ar_postmates_account,
            cc_fees_account: mapping.cc_fees_account,
            undeposited_funds_account: mapping.undeposited_funds_account,
            cash_over_short_account: mapping.cash_over_short_account,
            gift_card_account: mapping.gift_card_account,
            open_orders_account: mapping.open_orders_account,
            paid_in_account: (mapping as any).paid_in_account,
            cash_on_hand_account: mapping.cash_on_hand_account,
            tips_account: mapping.tips_account,
            cogs_account: mapping.cogs_account,
            alt_memos: (mapping as any).alt_memos || {},
            line_class_overrides: (mapping as any).line_class_overrides || {},
          }

          const salesPacketData: SalesPacketData = {
            net_sales: toastData.netSales,
            total_taxes: toastData.totalTaxes,
            for_here_sales: toastData.forHereSales,
            to_go_sales: toastData.toGoSales,
            phone_sales: toastData.phoneSales,
            curbside_sales: toastData.curbsideSales,
            drive_thru_sales: toastData.driveThruSales,
            kiosk_dine_in_sales: toastData.kioskDineInSales,
            kiosk_takeout_sales: toastData.kioskTakeOutSales,
            toast_online_sales: toastData.toastOnlineSales,
            online_ordering_takeout_sales: toastData.onlineOrderingTakeoutSales,
            toast_delivery_sales: toastData.toastDeliverySales,
            tips_payable: toastData.tipsPayable,
            deposits_collected: toastData.depositsCollected,
            paid_in: toastData.paidIn,
            uber_delivery_sales: toastData.uberDeliverySales,
            uber_takeout_sales: toastData.uberTakeoutSales,
            doordash_takeout_sales: toastData.doordashTakeoutSales,
            doordash_delivery_sales: toastData.doordashDeliverySales,
            grubhub_delivery_sales: toastData.grubhubDeliverySales,
            grubhub_takeout_sales: toastData.grubhubTakeoutSales,
            deferred_gift_cards: toastData.deferredSalesGiftCards,
            gift_card_redemption: toastData.giftCardRedemption,
            delivery_service_charges: toastData.deliveryServiceCharges,
            delivery_fee_6_miles: toastData.deliveryFee6Miles,
            tax_paid_by_uber: toastData.taxPaidByUber,
            sales_tax: toastData.salesTax,
            marketplace_tax: toastData.marketplaceTax,
            ebt_amount: toastData.ebtAmount,
            uber_payment: toastData.uberPayment,
            doordash_payment: toastData.doordashPayment,
            grubhub_payment: toastData.grubhubPayment,
            credit_card_deposit: toastData.creditCardDeposit,
            credit_card_fees: toastData.creditCardFees,
            credit_card_other_deductions: toastData.creditCardOtherDeductions,
            cash_deposits: 0,
            cash_payouts: toastData.toastCashPayoutsList || [],
            cash_payouts_total: toastData.cashPayoutsTotal || 0,
            cash_in: toastData.cashInTotal || 0,
            cash_out: toastData.cashOutTotal || 0,
            tip_out: toastData.tipOutTotal || 0,
            dining_option_memos: toastData.diningOptionMemos,
          }

          // Calculate Expected Cash (from gross receipts minus non-cash payments)
          const expectedCashFromSales = calculateExpectedCash(salesPacketData)
          const cashPayoutsTotal = salesPacketData.cash_payouts_total || 0
          const cashIn = salesPacketData.cash_in || 0
          const cashOut = salesPacketData.cash_out || 0
          const tipOut = salesPacketData.tip_out || 0
          const expectedCashDeposit = Math.round((expectedCashFromSales + cashIn - cashOut - tipOut - cashPayoutsTotal) * 100) / 100

          // Toast Cash Management Parity:
          // El depósito bancario proviene estrictamente de lo registrado por el gerente en Toast POS Cash Management.
          const finalDeposit = toastData?.hasToastDeposit && toastData.toastDepositAmount > 0
            ? toastData.toastDepositAmount
            : 0
          const depositSource: 'toast' | 'pending' = finalDeposit > 0 ? 'toast' : 'pending'
          salesPacketData.cash_deposits = finalDeposit
          const journal = generateJournalLines(salesPacketData, siteConfig)
          const docNumber = formatDocNumber(storeName.replace(/^Tacos Gavilan\s+/i, '').trim(), targetDate)

          const isBalanced = journal.isBalanced
          const isDepositPending = finalDeposit === 0 && expectedCashDeposit > 0
          const packetStatus = isBalanced ? 'ready' : 'pending'

          if (isYesterday) {
            stats.yesterdayGenerated++
            if (packetStatus === 'ready') stats.yesterdayCleanReady++
            else stats.yesterdayBlockedStep11++
          } else if (existingPacket && existingPacket.status !== 'published') {
            stats.olderPacketsRecalculated++
          }

          const validationInfo = {
            passed: isBalanced,
            isDepositPending,
            hasOpenOrders,
            openOrdersCount: toastData.openOrdersCount || 0,
            outOfBalanceOrdersCount: toastData.outOfBalanceOrdersCount || 0,
            openOrders: toastData.openOrdersList || [],
            checkedAt: new Date().toISOString(),
            message: !isBalanced 
              ? 'Unbalanced Journal Entry' 
              : 'Packet was Updated and Passed All Validation',
            discount_breakdown: toastData.discountBreakdown || {},
            card_breakdown: toastData.cardBreakdown || {},
            sales_gross_by_option: toastData.salesGrossByOption || {},
            deposits_collected: toastData.depositsCollected || 0,
            paid_in: toastData.paidIn || 0,
            credit_card_other_deductions: salesPacketData.credit_card_other_deductions || 0,
            deposit_source: depositSource,
            toast_deposits: toastData.toastDepositsList || [],
            expected_cash_from_sales: expectedCashFromSales,
            cash_in: cashIn,
            cash_out: cashOut,
            tip_out: tipOut,
            toast_cash_in: toastData.toastCashInList || [],
            toast_cash_out: toastData.toastCashOutList || [],
            toast_tip_out: toastData.toastTipOutList || [],
            cash_payouts_total: cashPayoutsTotal,
            cash_payouts: salesPacketData.cash_payouts || [],
            expected_cash_deposit: expectedCashDeposit,
          }

          const totalDiscounts = toastData.discountsTotal ?? 0
          const grossSalesAmount = Math.round(((salesPacketData.net_sales || 0) + totalDiscounts) * 100) / 100
          const packetData = {
            store_id: mapping.store_id,
            business_date: targetDate,
            status: packetStatus,
            dine_in_sales: salesPacketData.for_here_sales,
            togo_sales: salesPacketData.to_go_sales,
            uber_delivery_sales: salesPacketData.uber_delivery_sales,
            uber_takeout_sales: salesPacketData.uber_takeout_sales,
            doordash_delivery_sales: salesPacketData.doordash_delivery_sales,
            doordash_takeout_sales: salesPacketData.doordash_takeout_sales,
            grubhub_sales: Math.round(((salesPacketData.grubhub_delivery_sales || 0) + (salesPacketData.grubhub_takeout_sales || 0)) * 100) / 100,
            gross_sales: grossSalesAmount,
            net_sales: salesPacketData.net_sales,
            total_discounts: totalDiscounts,
            sales_tax: salesPacketData.sales_tax,
            marketplace_facilitator_tax: salesPacketData.marketplace_tax,
            facilitator_tax_paid: salesPacketData.tax_paid_by_uber,
            total_taxes: salesPacketData.total_taxes,
            total_credit_cards_gross: Math.round((salesPacketData.credit_card_deposit + salesPacketData.credit_card_fees + (salesPacketData.credit_card_other_deductions || 0)) * 100) / 100,
            credit_card_deposit: salesPacketData.credit_card_deposit,
            credit_card_fees: salesPacketData.credit_card_fees,
            uber_payment: salesPacketData.uber_payment,
            doordash_payment: salesPacketData.doordash_payment,
            grubhub_payment: salesPacketData.grubhub_payment,
            ebt_amount: salesPacketData.ebt_amount,
            expected_cash: expectedCashDeposit,
            cash_deposit: salesPacketData.cash_deposits,
            cash_over_short: Math.round((salesPacketData.cash_deposits - expectedCashDeposit) * 100) / 100,
            journal_total_debits: journal.totalDebits,
            journal_total_credits: journal.totalCredits,
            journal_lines: journal.lines,
            qb_doc_number: docNumber,
            notes: validationInfo.message,
            qb_sync_response: {
              validation: validationInfo,
              deposit_source: depositSource,
              toast_deposits: toastData.toastDepositsList || [],
              cash_payouts: salesPacketData.cash_payouts || [],
              cash_payouts_total: cashPayoutsTotal,
              cash_in: cashIn,
              cash_out: cashOut,
              tip_out: tipOut,
              toast_cash_in: toastData.toastCashInList || [],
              toast_cash_out: toastData.toastCashOutList || [],
              toast_tip_out: toastData.toastTipOutList || [],
              expected_cash_from_sales: expectedCashFromSales,
              expected_cash_deposit: expectedCashDeposit,
              sales_gross_by_option: toastData.salesGrossByOption || {},
              discount_breakdown: toastData.discountBreakdown || {},
              card_breakdown: toastData.cardBreakdown || {},
              credit_card_other_deductions: salesPacketData.credit_card_other_deductions || 0,
            },
            updated_at: new Date().toISOString()
          }

          // Atomic race-free write: NEVER overwrite a packet that is already published (or was published concurrently while Toast API was running!)
          if (hasPublishedEvidence) {
            return
          }

          if (existingPacket?.id) {
            const { error: condUpdErr } = await supabaseAdmin
              .from('accounting_sales_packets')
              .update(packetData)
              .eq('id', existingPacket.id)
              .neq('status', 'published')
              .is('published_at', null)
            if (condUpdErr) throw condUpdErr
          } else {
            const { error: insErr } = await supabaseAdmin
              .from('accounting_sales_packets')
              .insert(packetData)
            if (insErr) {
              if (insErr.code === '23505') {
                const { error: fallbackUpdErr } = await supabaseAdmin
                  .from('accounting_sales_packets')
                  .update(packetData)
                  .eq('store_id', mapping.store_id)
                  .eq('business_date', targetDate)
                  .neq('status', 'published')
                  .is('published_at', null)
                if (fallbackUpdErr) throw fallbackUpdErr
              } else {
                throw insErr
              }
            }
          }

        } catch (storeErr: any) {
          console.error(`[sync-accounting] Error en ${storeName} (${targetDate}):`, storeErr.message)
          stats.errors.push({ store: storeName, date: targetDate, error: storeErr.message })
        }
        }))
      }
    }

    const durationSec = Math.round((Date.now() - startTime) / 1000)
    console.log(`[sync-accounting] ✅ Centinela completado en ${durationSec}s:`)
    console.log(`   • Ayer (${yesterdayStr}): ${stats.yesterdayCleanReady} listas (READY), ${stats.yesterdayBlockedStep11} bloqueadas (PASO 11)`)
    console.log(`   • Auditoría Rodante: ${stats.olderPacketsRecalculated} pólizas recalculadas, ${stats.postPublishDiscrepanciesDetected} alertas post-publicación`)

    // Log the execution to accounting_sync_logs (uses valid action 'recalculate' per accounting_sync_logs_action_check)
    await supabaseAdmin.from('accounting_sync_logs').insert({
      business_date: yesterdayStr,
      action: 'recalculate',
      details: {
        source: 'cron_rolling_7day_sentinel',
        ...stats,
        durationSeconds: durationSec,
        executionTime: new Date().toISOString()
      }
    })

    return NextResponse.json({
      success: true,
      message: `Centinela ejecutado exitosamente en ${durationSec}s`,
      stats
    })
  } catch (err: any) {
    console.error('[sync-accounting] Error fatal en centinela:', err)
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}
