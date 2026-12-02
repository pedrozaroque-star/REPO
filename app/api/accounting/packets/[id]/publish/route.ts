/**
 * @module api/accounting/packets/[id]/publish
 * @description Publishes a packet's journal entry to QuickBooks Online.
 * POST: Builds a QBO JournalEntry from the packet's journal_lines, sends it via
 * the node-quickbooks SDK, and updates the packet status to 'published'.
 *
 * @businessRules
 * - Only packets with status 'ready' or 'reviewed' can be published.
 * - A packet that is already 'published' cannot be re-published (returns 409).
 * - Each journal line's account number is resolved to a QB internal ID from
 *   the accounting_gl_accounts table.
 * - The JournalEntry uses the packet's business_date as TxnDate and qb_doc_number as DocNumber.
 * - On success: status → 'published', stores qb_journal_entry_id and qb_sync_response.
 * - On failure: status remains unchanged, error is logged to accounting_sync_logs.
 *
 * @dataFlow
 * Frontend "Publish" button → POST this route → fetch packet → resolve GL accounts →
 * build QBO JournalEntry → createJournalEntry via SDK → update packet + log
 *
 * @notes
 * - The node-quickbooks SDK uses callback pattern; we wrap calls in Promise.
 * - The QuickBooks client is obtained via getQuickBooksClient() which handles
 *   token refresh automatically.
 * - AccountRef.value must be the QB internal account ID (not our account number).
 * - Duplicate guard (2026-10): before posting, QBO is queried for any JournalEntry with the
 *   same TxnDate + Department(Location); if found → 409 {duplicate:true}. Override with body {force:true}.
 *   Reason: Cohesion publishes as POS<date><STORE>#n, our DocNumber differs, so both could land in QBO.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { getQuickBooksClient, getAuthClient } from '@/lib/quickbooks'
import { getQBStoreRefs } from '@/lib/qb-classes-locations'
import type { JournalLine } from '@/lib/accounting-journal'

/** Publishable statuses — packets must be in one of these to proceed */
const PUBLISHABLE_STATUSES = ['ready', 'reviewed']

interface QBJournalEntryLine {
  Amount: number
  DetailType: 'JournalEntryLineDetail'
  Description?: string
  JournalEntryLineDetail: {
    PostingType: 'Debit' | 'Credit'
    AccountRef: { value: string; name: string }
    ClassRef?: { value: string; name: string }
    DepartmentRef?: { value: string; name: string }
    Entity?: { Type: string; EntityRef: { value: string; name: string } }
  }
}

interface QBJournalEntry {
  TxnDate: string
  DocNumber: string
  PrivateNote: string
  Line: QBJournalEntryLine[]
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await verifyStaffAuth(request, { allowedRoles: ['admin'], allowCron: false })
  if (!auth.authorized) return auth.response!

  const { id } = await params
  let body: { performed_by?: string } = {}

  try {
    body = await request.json().catch(() => ({})) as { performed_by?: string }

    // 1. Fetch the packet with store info
    const { data: packet, error: fetchErr } = await supabaseAdmin
      .from('accounting_sales_packets')
      .select('*, stores!inner(id, name)')
      .eq('id', id)
      .single()

    if (fetchErr || !packet) {
      const status = fetchErr?.code === 'PGRST116' ? 404 : 500
      return NextResponse.json(
        { error: status === 404 ? 'Packet not found' : fetchErr?.message },
        { status }
      )
    }

    // 2. Verify the packet is publishable
    if (packet.status === 'published') {
      return NextResponse.json(
        {
          error: 'Packet is already published',
          qb_journal_entry_id: packet.qb_journal_entry_id,
        },
        { status: 409 }
      )
    }

    if (!PUBLISHABLE_STATUSES.includes(packet.status)) {
      return NextResponse.json(
        { error: `Packet status '${packet.status}' is not publishable. Must be: ${PUBLISHABLE_STATUSES.join(', ')}` },
        { status: 400 }
      )
    }

    // Candado Estricto de Depósito en Toast POS:
    // No permitir publicar la póliza a QuickBooks hasta que el Depósito en Banco esté registrado en Toast POS Cash Management.
    const cashDeposit = Math.round((Number(packet.cash_deposit) || 0) * 100) / 100
    const expectedCash = Math.round((Number(packet.expected_cash) || 0) * 100) / 100
    if (cashDeposit <= 0 && expectedCash > 0) {
      return NextResponse.json(
        {
          error: 'No se puede publicar a QuickBooks: El Depósito en Banco ($0.00) aún está pendiente de capturarse en Toast POS por la sucursal. / Cannot publish to QuickBooks: Bank Deposit ($0.00) is still pending in Toast POS.',
          pendingDeposit: true,
        },
        { status: 422 }
      )
    }

    // Step 11 Cohesion Parity: Las órdenes abiertas se compensan contablemente en la cuenta 12049 (Deposit Sales Collected & Open Orders).
    // No se bloquea la publicación en QuickBooks Online; únicamente se exige que la póliza esté balanceada.

    const isUuid = (val?: string) => Boolean(val && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val))

    const journalLines: JournalLine[] = packet.journal_lines || []
    if (journalLines.length === 0) {
      return NextResponse.json(
        { error: 'Packet has no journal lines. Regenerate the packet first.' },
        { status: 400 }
      )
    }

    const debits = Math.round((Number(packet.journal_total_debits) || 0) * 100) / 100
    const credits = Math.round((Number(packet.journal_total_credits) || 0) * 100) / 100
    if (debits !== credits) {
      return NextResponse.json(
        { error: `Póliza desbalanceada ($${debits} != $${credits}). Recalcula la póliza antes de publicar a QuickBooks.` },
        { status: 422 }
      )
    }

    // 3. Fetch GL account mappings to resolve QB internal IDs
    const accountNumbers = Array.from(new Set(journalLines.map((l) => l.account)))
    const { data: glAccounts, error: glErr } = await supabaseAdmin
      .from('accounting_gl_accounts')
      .select('account_number, account_name, qb_account_id')
      .in('account_number', accountNumbers)

    if (glErr) {
      console.error('[Accounting] GL accounts lookup error:', glErr)
      return NextResponse.json(
        { error: 'Failed to look up GL accounts', details: glErr.message },
        { status: 500 }
      )
    }

    // Build a lookup map: account_number → { qbId, name }
    const accountMap = new Map<string, { qbId: string; name: string }>()
    for (const gl of glAccounts || []) {
      if (gl.qb_account_id) {
        accountMap.set(gl.account_number, {
          qbId: gl.qb_account_id,
          name: gl.account_name,
        })
      }
    }

    // Verify all accounts have QB IDs
    const missingAccounts = accountNumbers.filter((num) => !accountMap.has(num))
    if (missingAccounts.length > 0) {
      return NextResponse.json(
        {
          error: 'Some GL accounts are missing QuickBooks IDs. Sync accounts first.',
          missingAccounts,
        },
        { status: 400 }
      )
    }

    // 4. Build the QBO JournalEntry object
    const storeName = (packet.stores as { name: string })?.name || `Store ${packet.store_id}`
    const formattedDate = new Date(packet.business_date + 'T12:00:00').toLocaleDateString('en-US', {
      month: '2-digit',
      day: '2-digit',
      year: 'numeric',
    })

    // Resolve Class and Location with official numeric IDs
    const storeRefs = getQBStoreRefs(storeName)

    // Filter out zero amount lines to prevent QBO rejection
    const activeJournalLines = journalLines.filter((line) => ((line.debit || 0) > 0 || (line.credit || 0) > 0))

    const qbLines: QBJournalEntryLine[] = activeJournalLines.map((line) => {
      const acct = accountMap.get(line.account)!
      const amount = line.debit > 0 ? line.debit : line.credit
      const postingType: 'Debit' | 'Credit' = line.debit > 0 ? 'Debit' : 'Credit'

      const lineClassRefs = line.className ? getQBStoreRefs(line.className) : storeRefs
      const lineDetail: QBJournalEntryLine['JournalEntryLineDetail'] = {
        PostingType: postingType,
        AccountRef: {
          value: acct.qbId,
          name: `${line.account} - ${acct.name}`,
        },
        ClassRef: {
          value: lineClassRefs.classId || storeRefs.classId,
          name: lineClassRefs.className || storeRefs.className,
        },
        DepartmentRef: {
          value: storeRefs.locationId,
          name: storeRefs.locationName,
        },
      }

      // If this is line 13200 (Deposit To Bank / Undeposited Funds), attach the required Customer entity (e.g. AZUSA-COH)
      if (line.account === '13200' && storeRefs.cohCustomerId) {
        lineDetail.Entity = {
          Type: 'Customer',
          EntityRef: {
            value: storeRefs.cohCustomerId,
            name: storeRefs.cohCustomerName,
          },
        }
      }

      return {
        Amount: amount,
        DetailType: 'JournalEntryLineDetail' as const,
        Description: line.memo || line.sourceMemo,
        JournalEntryLineDetail: lineDetail,
      }
    })

    const journalEntry: QBJournalEntry = {
      TxnDate: packet.business_date,
      DocNumber: packet.qb_doc_number || '',
      PrivateNote: `Daily Sales - ${storeName} - ${formattedDate}`,
      Line: qbLines,
    }

    // 5. Query active integration token and publish via direct REST API / SDK
    const { data: integ } = await supabaseAdmin
      .from('integrations')
      .select('*')
      .eq('service_name', 'quickbooks')
      .single()

    if (!integ || !integ.access_token) {
      return NextResponse.json(
        { error: 'No active QuickBooks connection. Reconnect QuickBooks in settings.' },
        { status: 401 }
      )
    }

    let token = integ.access_token
    const realmId = integ.realm_id

    // Check token expiration and refresh if needed
    if (new Date(integ.expires_at) <= new Date()) {
      const authClient = getAuthClient()
      const refreshRes = await authClient.refreshUsingToken(integ.refresh_token)
      const newTokens = refreshRes.getJson()
      token = newTokens.access_token

      await supabaseAdmin.from('integrations').update({
        access_token: newTokens.access_token,
        refresh_token: newTokens.refresh_token,
        expires_at: new Date(Date.now() + newTokens.expires_in * 1000),
        updated_at: new Date().toISOString(),
      }).eq('id', integ.id)
    }

    // 5b. Duplicate guard (Cohesion coexistence): if QBO already has a JournalEntry for the
    // same TxnDate + Location (e.g. published by Cohesion as POS<date><STORE>#n), block with 409.
    // Pass { force: true } in the body to override (e.g. intentional adjustment).
    if (!(body as { force?: boolean }).force) {
      const dupQuery = encodeURIComponent(
        `select Id, DocNumber, TotalAmt, Line from JournalEntry where TxnDate = '${packet.business_date}' maxresults 500`
      )
      const dupRes = await fetch(
        `https://quickbooks.api.intuit.com/v3/company/${realmId}/query?query=${dupQuery}&minorversion=75`,
        { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } }
      )
      if (dupRes.ok) {
        const dupJson = await dupRes.json()
        const existing: any[] = dupJson?.QueryResponse?.JournalEntry || []
        const clash = existing.find((je) =>
          (je.Line || []).some(
            (l: any) => String(l?.JournalEntryLineDetail?.DepartmentRef?.value) === String(storeRefs.locationId)
          )
        )
        if (clash) {
          return NextResponse.json(
            {
              error: `QuickBooks ya tiene una póliza para ${storeName} el ${packet.business_date} (DocNumber ${clash.DocNumber}, Id ${clash.Id}, $${clash.TotalAmt}). Publicarla de nuevo la duplicaría. / QuickBooks already has an entry for this store and date.`,
              duplicate: true,
              existing: { id: clash.Id, docNumber: clash.DocNumber, total: clash.TotalAmt },
            },
            { status: 409 }
          )
        }
      }
    }

    // Send directly to QuickBooks Online REST API
    const qbRes = await fetch(
      `https://quickbooks.api.intuit.com/v3/company/${realmId}/journalentry?minorversion=75`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(journalEntry),
      }
    )

    if (!qbRes.ok) {
      const errorText = await qbRes.text()
      console.error('[Accounting] QuickBooks API Error:', qbRes.status, errorText)
      throw new Error(`QuickBooks API Error: ${errorText}`)
    }

    const qbData = await qbRes.json()
    const result = qbData.JournalEntry || qbData

    // 6. Update packet with QB response while preserving existing qb_sync_response breakdown metadata
    const qbEntryId = (result as { Id?: string })?.Id || null

    const { data: updated, error: updateErr } = await supabaseAdmin
      .from('accounting_sales_packets')
      .update({
        status: 'published',
        qb_journal_entry_id: qbEntryId,
        qb_sync_response: {
          ...(packet.qb_sync_response || {}),
          qbo_result: result,
        },
        published_at: new Date().toISOString(),
        published_by: isUuid(body.performed_by) ? body.performed_by : null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select()
      .single()

    if (updateErr) {
      console.error('[Accounting] Failed to update packet after publish:', updateErr)
      // The JE was created in QB — log the issue but still return success
    }

    // 7. Log success to accounting_sync_logs
    await supabaseAdmin.from('accounting_sync_logs').insert({
      packet_id: id,
      store_id: packet.store_id,
      business_date: packet.business_date,
      action: 'publish',
      performed_by: isUuid(body.performed_by) ? body.performed_by : null,
      details: {
        qb_journal_entry_id: qbEntryId,
        doc_number: packet.qb_doc_number,
        line_count: qbLines.length,
        user: body.performed_by || null,
      },
      qb_response: result,
    })

    return NextResponse.json({
      success: true,
      packet: updated || { id, status: 'published', qb_journal_entry_id: qbEntryId },
      qb_journal_entry_id: qbEntryId,
    })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unknown error'
    const details = err instanceof Error ? err.stack : String(err)
    console.error('[Accounting] Publish error:', details)

    // Log failure — id is available from the outer scope
    try {
      await supabaseAdmin.from('accounting_sync_logs').insert({
        packet_id: id,
        action: 'publish',
        error_message: message,
        details: { error: message, stack: details },
      })
    } catch {
      // Best-effort logging — don't mask the original error
    }

    return NextResponse.json({ error: message }, { status: 500 })
  }
}
