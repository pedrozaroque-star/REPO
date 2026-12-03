/**
 * @module api/miles/submissions/route
 * @description API endpoint to fetch the audited history log of HR payroll submissions.
 * @businessRules
 * - Acceso autorizado: `admin`, `administrador`, `supervisor`, `regional_manager` (`allowCron: false`).
 * - Solo administradores reciben el historial corporativo de envíos a RRHH; no-admins reciben lista vacía.
 * - Ordered by `created_at` descending (most recent first, limit 200, proyección escalar explícita).
 * @dataFlow Client GET request -> `verifyStaffAuth` -> Supabase (`mileage_hr_submissions`) -> Response JSON.
 */

import { NextRequest, NextResponse } from 'next/server'
import { verifyStaffAuth } from '@/lib/auth-server'
import { supabaseAdmin } from '@/lib/supabase'
import { MILES_ALLOWED_ROLES, isMilesAdminRole, normalizeMilesMailbox } from '@/lib/miles-sync-engine'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const SUBMISSION_COLUMNS =
  'id, period_start, period_end, submitted_by_id, sender_email, sender_name, recipient_email, total_supervisors, total_miles, total_reimbursement, email_status, created_at'

export async function GET(req: NextRequest) {
  const auth = await verifyStaffAuth(req, { allowedRoles: MILES_ALLOWED_ROLES, allowCron: false })
  if (!auth.authorized || !auth.user) return auth.response!

  if (!isMilesAdminRole(auth.user)) {
    return NextResponse.json({ success: true, submissions: [] })
  }

  try {
    const supabase = supabaseAdmin

    const { data: submissions, error } = await supabase
      .from('mileage_hr_submissions')
      .select(SUBMISSION_COLUMNS)
      .order('created_at', { ascending: false })
      .limit(200)

    if (error) {
      console.error('Error querying mileage_hr_submissions:', error.message)
      return NextResponse.json({ success: false, error: error.message, submissions: [] }, { status: 500 })
    }

    const normalizedSubmissions = (submissions || []).map((sub: any) => ({
      ...sub,
      sender_email: normalizeMilesMailbox(sub.sender_email) || sub.sender_email || '',
      recipient_email: normalizeMilesMailbox(sub.recipient_email) || sub.recipient_email || '',
    }))

    return NextResponse.json({ success: true, submissions: normalizedSubmissions })
  } catch (err: any) {
    console.error('Error in GET /api/miles/submissions:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}
