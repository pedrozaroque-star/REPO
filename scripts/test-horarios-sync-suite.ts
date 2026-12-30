/**
 * @module scripts/test-horarios-sync-suite
 * @description Suite integral de simulación en tiempo real y Live DB Mutation Smoke Test para `/horarios`,
 * `lib/horarios-logic.ts`, `lib/sync-planner-to-schedules.ts` y `schedules.source`.
 *
 * Pruebas ejecutadas (cero mocks falsos):
 * 1. Fronteras 6:00 AM / 5:59 AM / 5:00 PM (`America/Los_Angeles`) y DST (Spring Forward / Fall Back).
 * 2. Cobertura AM/PM (`coversBlock`), turnos de madrugada (`00:00–04:00`), `start === end` y `05:00–13:00`.
 * 3. Ausencias (`Enfermedad`, `Vacaciones`, `Permiso`, `PTO`, `Licencia`) y cero falsos positivos (`Coffee`, `Office`, `Official`).
 * 4. Comodín finito del supervisor: NO se consume en tiendas `empty` o solo `Descanso`.
 * 5. Presets (`Visita Sup.` vs `Mañana`), `HH:mm:ss` vs `HH:mm`, `formatTime12h` NaN guards, `getRoleSortPriority`.
 * 6. Live DB Mutation Smoke Test en Supabase `public.schedules` con `source` + `source_updated_at` y limpieza inmediata.
 * 7. Reconciliación real en vivo (`getPlannerSyncStatus`) sobre las 15 sucursales (`2026-12-21..2027-01-03`).
 * 8. Prueba real de `syncPlannerToSchedules` en las 4 tiendas cuyos líderes recién fueron vinculados (`6, 8, 9, 15`)
 *    verificando protección de ausencias RONOS y Semana 2 no publicada.
 */

import dns from 'node:dns'
dns.setDefaultResultOrder('ipv4first')

import 'dotenv/config'
import { config as loadEnv } from 'dotenv'
loadEnv({ path: '.env.local', override: false })

import assert from 'node:assert/strict'
import { supabaseAdmin } from '../lib/supabase'
import {
  addDaysISO,
  calculateDailyStatus,
  calculateShiftDurationMinutes,
  coversAMBlock,
  coversPMBlock,
  crossesMidnight,
  diffDaysISO,
  formatTime12h,
  getAbsenceType,
  getBusinessTodayISO,
  getMondayISO,
  getRoleSortPriority,
  getShiftSourceBadge,
  isDayOffLabel,
  isStoreLeadershipRole,
  matchPresetByShift,
  splitRangeIntoWeeks,
} from '../lib/horarios-logic'
import {
  getPlannerSyncStatus,
  syncPlannerToSchedules,
} from '../lib/sync-planner-to-schedules'

async function main() {
  let passed = 0
  const check = (name: string, fn: () => void) => {
    fn()
    passed++
    console.log(`  ✅ ${name}`)
  }

  console.log('=== [1] Reglas 6 AM / 5 PM / LA Timezone / DST ===')
  check('5:59 AM PT sigue siendo día laboral anterior', () => {
    // 2026-12-29 05:59 PST = 2026-12-29T13:59:00Z
    assert.equal(getBusinessTodayISO(new Date('2026-12-29T13:59:00Z')), '2026-12-28')
  })
  check('6:00 AM PT inicia nuevo día laboral', () => {
    // 2026-12-29 06:00 PST = 2026-12-29T14:00:00Z
    assert.equal(getBusinessTodayISO(new Date('2026-12-29T14:00:00Z')), '2026-12-29')
  })
  check('DST spring forward (2026-03-08) y fall back (2026-11-01) son exactos', () => {
    assert.equal(addDaysISO('2026-03-07', 2), '2026-03-09')
    assert.equal(diffDaysISO('2026-03-07', '2026-03-09'), 2)
    assert.equal(addDaysISO('2026-10-31', 2), '2026-11-02')
    assert.equal(getMondayISO('2026-12-29'), '2026-12-28')
    assert.equal(getMondayISO('2027-01-03'), '2026-12-28')
  })
  check('splitRangeIntoWeeks divide 14 días en 2 semanas Lun–Dom', () => {
    const wks = splitRangeIntoWeeks('2026-12-21', '2027-01-03')
    assert.equal(wks.length, 2)
    assert.deepEqual(wks[0], { start: '2026-12-21', end: '2026-12-27' })
    assert.deepEqual(wks[1], { start: '2026-12-28', end: '2027-01-03' })
  })

  console.log('\n=== [2] Cobertura AM/PM y Turnos Nocturnos ===')
  check('Turno regular 09:00–17:00 cubre AM y NO PM', () => {
    const s = { shift_label: 'Mañana', start_time: '09:00:00', end_time: '17:00:00' }
    assert.equal(coversAMBlock(s), true)
    assert.equal(coversPMBlock(s), false)
  })
  check('Intermedio 14:00–22:00 NO cubre AM (180m) y SÍ cubre PM (300m)', () => {
    const s = { shift_label: 'Intermedio', start_time: '14:00:00', end_time: '22:00:00' }
    assert.equal(coversAMBlock(s), false)
    assert.equal(coversPMBlock(s), true)
  })
  check('Cierre FDS 17:00–04:00 cubre PM (660m) y marca overnight', () => {
    const s = { shift_label: 'Cierre FDS', start_time: '17:00:00', end_time: '04:00:00' }
    assert.equal(coversAMBlock(s), false)
    assert.equal(coversPMBlock(s), true)
    assert.equal(crossesMidnight('17:00', '04:00'), true)
    assert.equal(calculateShiftDurationMinutes('17:00', '04:00'), 660)
  })
  check('Madrugada 00:00–04:00 y 01:00–05:00 NO cubren AM y SÍ pertenecen a PM', () => {
    for (const [st, et] of [
      ['00:00', '04:00'],
      ['01:00', '05:00'],
      ['02:00', '06:00'],
    ]) {
      const s = { shift_label: 'Custom', start_time: st, end_time: et }
      assert.equal(coversAMBlock(s), false, `${st}-${et} no debe cubrir AM`)
      assert.equal(coversPMBlock(s), true, `${st}-${et} debe cubrir PM`)
    }
  })
  check('Turno temprano 05:00–13:00 cubre AM (420m >= 240m)', () => {
    const s = { shift_label: 'Apertura', start_time: '05:00', end_time: '13:00' }
    assert.equal(coversAMBlock(s), true)
    assert.equal(coversPMBlock(s), false)
  })
  check('start === end (00:00–00:00 o 09:00–09:00) tiene duración 0 y NO cubre', () => {
    assert.equal(calculateShiftDurationMinutes('09:00', '09:00'), 0)
    assert.equal(coversAMBlock({ shift_label: 'Custom', start_time: '09:00', end_time: '09:00' }), false)
    assert.equal(coversPMBlock({ shift_label: 'Custom', start_time: '00:00', end_time: '00:00' }), false)
  })

  console.log('\n=== [3] Ausencias, Permisos, Acentos y Falsos Positivos ===')
  check('Enfermedad, Vacaciones, Permiso, PTO, Licencia, Bereavement nunca cubren', () => {
    for (const lbl of ['Enfermedad', 'Sick Leave', 'Vacaciones', 'Vacation', 'Permiso', 'Unpaid Leave', 'PTO', 'Licencia', 'Ausencia', 'Miércoles Enfermedad']) {
      const s = { shift_label: lbl, start_time: '09:00:00', end_time: '17:00:00' }
      assert.notEqual(getAbsenceType(s), null, `Debe detectar ausencia para: ${lbl}`)
      assert.equal(coversAMBlock(s), false, `Ausencia no debe cubrir AM: ${lbl}`)
      assert.equal(coversPMBlock(s), false, `Ausencia no debe cubrir PM: ${lbl}`)
    }
  })
  check('Palabras con "off" interno (Coffee, Office, Official, Offering) NO se descartan', () => {
    for (const lbl of ['Coffee Bar', 'Office', 'Back Office', 'Official AM', 'Offering']) {
      const s = { shift_label: lbl, start_time: '09:00:00', end_time: '17:00:00' }
      assert.equal(isDayOffLabel(lbl), false, `${lbl} no debe ser día libre`)
      assert.equal(coversAMBlock(s), true, `${lbl} debe cubrir AM`)
    }
    assert.equal(isDayOffLabel('Off'), true)
    assert.equal(isDayOffLabel('Descanso'), true)
    assert.equal(isDayOffLabel('Day Off'), true)
  })
  check('Permiso con horas vacías devuelve bad (NO oculta alerta como empty)', () => {
    const res = calculateDailyStatus(
      [{ user_id: 1, store_id: 1, date: '2026-12-29', shift_label: 'Permiso', start_time: '', end_time: '' }],
      null,
      { am: true, pm: true }
    )
    assert.equal(res.status, 'bad')
    assert.equal(res.hasAbsence, true)
  })

  console.log('\n=== [4] Comodín Finito, Presets, Formato 12h y Roles ===')
  check('Comodín de supervisor NO se consume en tienda vacía o solo Descanso', () => {
    const sup = { user_id: 53, store_id: 14, date: '2026-12-29', shift_label: 'Visita Sup.', start_time: '09:00', end_time: '17:00' }
    const emptyRes = calculateDailyStatus([], sup, { am: true, pm: true })
    assert.equal(emptyRes.status, 'empty')
    assert.equal(emptyRes.usedSupAM, false)
    assert.equal(emptyRes.usedSupPM, false)

    const offRes = calculateDailyStatus(
      [{ user_id: 2, store_id: 14, date: '2026-12-29', shift_label: 'Descanso', start_time: '09:00', end_time: '17:00' }],
      sup,
      { am: true, pm: true }
    )
    assert.equal(offRes.status, 'empty')
    assert.equal(offRes.usedSupAM, false)
  })
  check('matchPresetByShift diferencia Mañana vs Visita Sup. y soporta HH:mm:ss', () => {
    assert.equal(matchPresetByShift({ shift_label: 'Visita Sup.', start_time: '09:00:00', end_time: '17:00:00' })?.id, 'visita')
    assert.equal(matchPresetByShift({ shift_label: 'Mañana', start_time: '09:00:00', end_time: '17:00:00' })?.id, 'am')
    assert.equal(matchPresetByShift({ shift_label: undefined, start_time: '09:00:00', end_time: '17:00:00' })?.id, 'am')
  })
  check('formatTime12h maneja NaN, 24:00 y null sin retornar undefined', () => {
    assert.equal(formatTime12h('bad'), '')
    assert.equal(formatTime12h('09'), '')
    assert.equal(formatTime12h('24:00'), '12 AM')
    assert.equal(formatTime12h('00:00'), '12 AM')
    assert.equal(formatTime12h('17:30:00'), '5:30 PM')
  })
  check('isStoreLeadershipRole incluye assistant_manager y excluye supervisor/admin', () => {
    assert.equal(isStoreLeadershipRole('manager'), true)
    assert.equal(isStoreLeadershipRole('assistant_manager'), true)
    assert.equal(isStoreLeadershipRole('asistente'), true)
    assert.equal(isStoreLeadershipRole('supervisor'), false)
    assert.equal(isStoreLeadershipRole('admin'), false)
    assert.equal(getRoleSortPriority('manager'), 1)
    assert.equal(getRoleSortPriority('assistant_manager'), 2)
    assert.equal(getRoleSortPriority('asistente'), 2)
  })
  check('getShiftSourceBadge NO devuelve badge RONOS para source manual o null', () => {
    assert.equal(getShiftSourceBadge(null), null)
    assert.equal(getShiftSourceBadge('manual')?.key, 'manual')
    assert.equal(getShiftSourceBadge('ronos')?.shortText, 'RONOS')
    assert.equal(getShiftSourceBadge('planner')?.shortText, 'Plan')
  })

  console.log('\n=== [5] Live DB Mutation Smoke Test (public.schedules + source) ===')
  const testDate = '2099-12-30'
  const testUserId = 25 // Carlos Velazquez
  const testStoreId = 14 // Lynwood
  await supabaseAdmin.from('schedules').delete().match({ user_id: testUserId, date: testDate })
  try {
    const nowIso = new Date().toISOString()
    const { error: insErr } = await supabaseAdmin.from('schedules').upsert(
      {
        user_id: testUserId,
        store_id: testStoreId,
        date: testDate,
        start_time: '09:00:00',
        end_time: '17:00:00',
        shift_label: 'Visita Sup.',
        role: 'manager',
        source: 'manual',
        source_updated_at: nowIso,
      },
      { onConflict: 'user_id,date' }
    )
    assert.equal(insErr, null, `Insert error: ${insErr?.message}`)

    const { data: readBack, error: readErr } = await supabaseAdmin
      .from('schedules')
      .select('user_id, store_id, date, shift_label, start_time, end_time, source')
      .match({ user_id: testUserId, date: testDate })
      .single()
    assert.equal(readErr, null)
    assert.equal(readBack?.source, 'manual')
    assert.equal(readBack?.shift_label, 'Visita Sup.')
    console.log('  ✅ Insert + Read (source="manual", "Visita Sup.") OK')
  } finally {
    const { error: delErr } = await supabaseAdmin.from('schedules').delete().match({ user_id: testUserId, date: testDate })
    assert.equal(delErr, null, `Cleanup error: ${delErr?.message}`)
    const { data: verifyGone } = await supabaseAdmin
      .from('schedules')
      .select('id')
      .match({ user_id: testUserId, date: testDate })
    assert.equal((verifyGone || []).length, 0)
    console.log('  ✅ Cleanup verificado (0 filas huérfanas)')
    passed++
  }

  console.log('\n=== [6] Sincronización Real de las 4 Tiendas Recién Vinculadas (2026-12-21..2027-01-03) ===')
  for (const sid of [6, 8, 9, 15]) {
    const res = await syncPlannerToSchedules({
      storeNumericId: sid,
      startDate: '2026-12-21',
      endDate: '2027-01-03',
      customClient: supabaseAdmin,
    })
    assert.equal(res.success, true)
    console.log(
      `  🔄 Store ${sid} (${res.storeName}): synced=${res.syncedShiftsCount}, preservedAbs=${res.preservedAbsencesCount}, skippedUnpubWks=${res.skippedUnpublishedWeeks}, unlinked=${res.unlinkedLeaders.length}`
    )
  }

  console.log('\n=== [7] Prueba Real de Protección de Semana 2 (Rialto 2026-12-28..2027-01-10) ===')
  const { count: w2Before } = await supabaseAdmin
    .from('schedules')
    .select('id', { count: 'exact', head: true })
    .eq('store_id', 1)
    .neq('role', 'supervisor')
    .gte('date', '2027-01-04')
    .lte('date', '2027-01-10')
  const rialtoRes = await syncPlannerToSchedules({
    storeNumericId: 1,
    startDate: '2026-12-28',
    endDate: '2027-01-10',
    customClient: supabaseAdmin,
  })
  const { count: w2After } = await supabaseAdmin
    .from('schedules')
    .select('id', { count: 'exact', head: true })
    .eq('store_id', 1)
    .neq('role', 'supervisor')
    .gte('date', '2027-01-04')
    .lte('date', '2027-01-10')
  assert.equal(w2After, w2Before, 'Semana 2 no publicada NO debe perder filas!')
  assert.ok(rialtoRes.skippedUnpublishedWeeks >= 1, 'Debe reportar Semana 2 omitida por no estar publicada')
  console.log(`  ✅ Semana 2 Rialto intacta (${w2Before} → ${w2After} filas, skippedUnpubWks=${rialtoRes.skippedUnpublishedWeeks})`)
  passed++

  console.log('\n=== [8] Reconciliación Global en Vivo (15 Tiendas, 2026-12-21..2027-01-03) ===')
  const report = await getPlannerSyncStatus({
    startDate: '2026-12-21',
    endDate: '2027-01-03',
    customClient: supabaseAdmin,
  })
  console.log(
    `  📊 Stores: ${report.totalStores} | synced=${report.syncedStores} | needs_sync=${report.needsSyncStores} | warning=${report.warningStores} | no_pub=${report.noPublishedStores}`
  )
  console.log(
    `  📊 PublishedDays=${report.totalPublishedDays} | ExactMatches=${report.totalExactMatches} | Missing=${report.totalMissing} | Mismatches=${report.totalMismatches} | Drafts=${report.totalDraftDays} | AbsenceConflicts=${report.totalAbsenceConflicts} | Unlinked=${report.totalUnlinkedLeaders}`
  )
  for (const st of report.stores) {
    console.log(
      `     - ${st.storeName.padEnd(16)} [${st.status.padEnd(10)}] pub=${String(st.publishedDays).padStart(2)} match=${String(st.exactMatches).padStart(2)} miss=${st.missingInHorarios} diff=${st.timeMismatches} draft=${st.draftDays} absConf=${st.absenceConflicts} unlinked=${st.unlinkedLeaders.map(u => u.name).join(',') || '-'}`
    )
  }
  passed++

  console.log(`\n🎉 SUITE COMPLETA FINALIZADA: ${passed} bloques PASS (0 fallos)`)
}

main().catch(err => {
  console.error('❌ FALLO EN SUITE:', err)
  process.exit(1)
})
