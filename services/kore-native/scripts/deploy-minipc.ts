/**
 * @module services/kore-native/scripts/deploy-minipc
 * @description Script seguro, reutilizable y versionado en Git para desplegar bundles de `TEG-KoreNative`
 *   en las Mini PCs de Drive-Thru (`remote_fleet_devices.device_role = 'drivethru_audio_pc'`).
 *
 * @businessRules
 * - **Orden seguro obligatorio (cero estados corruptos):**
 *   1. Verifica espacio libre en NVMe `C:` (`>= --min-disk-gb`, por defecto `5 GB`).
 *   2. Descarga el bundle temporal y valida su `SHA256` **ANTES** de tocar `desired_config` ni detener procesos.
 *   3. Espera *idle gate* (hasta `90 s` sin sesión activa en el log reciente, salvo `--force`).
 *   4. Crea respaldo con timestamp (`kore-native.bundle.cjs.bak.<ts>`, retiene los últimos `3`).
 *   5. Reinicia `TEG-KoreNative` y valida salud real (`node=1`, `audioio=1`, `RELAY ok=true`, sin `FATAL` en log)
 *      durante hasta `45 s`.
 *   6. Si cualquier chequeo de salud falla, ejecuta **rollback automático al `.bak`** y termina con código `!= 0`.
 *   7. Solo actualiza `remote_fleet_devices.desired_config` **DESPUÉS** de confirmar despliegue exitoso.
 * - **Protección de servidores (`server-db-protection.md`):** `dns.setDefaultResultOrder('ipv4first')`,
 *   `AbortSignal.timeout(15_000)` en el cliente Supabase, limpieza garantizada de `deploy-tmp/` en `finally`.
 * - **NO ejecutar automáticamente desde agentes sin autorización explícita de Carlos.**
 *
 * @dataFlow
 * - Bundle local `.cjs` -> Storage `order-ready-tts/deploy-tmp/` (URL firmada 10 min) -> `remote_fleet_commands`
 *   (`run_powershell`) en la Mini PC -> verificación de salud / rollback -> `desired_config` -> borrado temporal.
 *
 * @notes
 * - Uso: `npx tsx services/kore-native/scripts/deploy-minipc.ts --version 1.5.9 --bundle path/to/bundle.cjs [--sha256 HEX] [--store LACENTRAL] [--output-gain 0.72] [--min-disk-gb 5] [--force] [--dry-run]`
 */

import '../engine/env'
import crypto from 'node:crypto'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { createTimeoutSupabaseClient } from '../engine/tablet-sync'

dns.setDefaultResultOrder('ipv4first')

const STORAGE_BUCKET = 'order-ready-tts'
const DEFAULT_MIN_DISK_GB = 5
const DEFAULT_IDLE_WAIT_SEC = 90
const DEFAULT_HEALTH_WAIT_SEC = 90
const DEFAULT_CMD_TIMEOUT_MS = 420_000
const MAX_BACKUPS_TO_KEEP = 3

interface DeployCliArgs {
  version: string
  bundlePath: string
  expectedSha256: string | null
  audioIoExePath: string | null
  storeCode: string
  deviceId: string | null
  outputGain: number | null
  mode: 'live' | 'shadow-only' | null
  minDiskGb: number
  idleWaitSec: number
  force: boolean
  dryRun: boolean
}

function parseArgs(argv: string[]): DeployCliArgs {
  let version = ''
  let bundlePath = ''
  let expectedSha256: string | null = null
  let audioIoExePath: string | null = null
  let storeCode = 'LACENTRAL'
  let deviceId: string | null = null
  let outputGain: number | null = null
  let mode: 'live' | 'shadow-only' | null = null
  let minDiskGb = DEFAULT_MIN_DISK_GB
  let idleWaitSec = DEFAULT_IDLE_WAIT_SEC
  let force = false
  let dryRun = false

  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--version':
        version = String(argv[++i] || '').trim().replace(/^v/i, '')
        break
      case '--bundle':
        bundlePath = path.resolve(String(argv[++i] || '').trim())
        break
      case '--sha256':
        expectedSha256 = String(argv[++i] || '').trim().toUpperCase() || null
        break
      case '--audio-io-exe':
        audioIoExePath = path.resolve(String(argv[++i] || '').trim()) || null
        break
      case '--store':
        storeCode = String(argv[++i] || 'LACENTRAL').trim().toUpperCase()
        break
      case '--device-id':
        deviceId = String(argv[++i] || '').trim() || null
        break
      case '--output-gain': {
        const g = Number(argv[++i])
        if (!Number.isFinite(g) || g < 0.15 || g > 1.0) {
          throw new Error(`Invalid --output-gain (${g}). Allowed range: 0.15..1.0`)
        }
        outputGain = Number(g.toFixed(2))
        break
      }
      case '--mode': {
        const m = String(argv[++i] || '').trim()
        if (m !== 'live' && m !== 'shadow-only') {
          throw new Error(`Invalid --mode '${m}'. Use 'live' or 'shadow-only'.`)
        }
        mode = m
        break
      }
      case '--min-disk-gb': {
        const gb = Number(argv[++i])
        if (!Number.isFinite(gb) || gb < 1) throw new Error(`Invalid --min-disk-gb (${gb}).`)
        minDiskGb = gb
        break
      }
      case '--idle-wait-sec': {
        const s = Number(argv[++i])
        if (!Number.isFinite(s) || s < 0 || s > 600) throw new Error(`Invalid --idle-wait-sec (${s}).`)
        idleWaitSec = Math.round(s)
        break
      }
      case '--force':
        force = true
        break
      case '--dry-run':
        dryRun = true
        break
    }
  }

  if (!version || !/^[0-9A-Za-z._-]+$/.test(version)) {
    throw new Error('Required: --version <semver>, e.g. --version 1.5.9')
  }
  if (!bundlePath || !fs.existsSync(bundlePath)) {
    throw new Error(`Required: --bundle <existing .cjs path> (got: '${bundlePath || '(empty)'}')`)
  }
  if (audioIoExePath && !fs.existsSync(audioIoExePath)) {
    throw new Error(`Invalid --audio-io-exe (file not found): '${audioIoExePath}'`)
  }
  if (expectedSha256 && !/^[0-9A-F]{64}$/.test(expectedSha256)) {
    throw new Error(`Invalid --sha256 format (expected 64 hex chars): ${expectedSha256}`)
  }

  return {
    version,
    bundlePath,
    expectedSha256,
    audioIoExePath,
    storeCode,
    deviceId,
    outputGain,
    mode,
    minDiskGb,
    idleWaitSec,
    force,
    dryRun,
  }
}

export function buildMiniPcDeployPowerShellScript(params: {
  version: string
  signedUrl: string
  expectedSha256: string
  audioIoSignedUrl?: string | null
  audioIoExpectedSha256?: string | null
  audioIoIsZip?: boolean
  minDiskGb: number
  idleWaitSec: number
  force: boolean
  healthWaitSec?: number
}): string {
  const healthWaitSec = params.healthWaitSec ?? DEFAULT_HEALTH_WAIT_SEC
  const safeVersion = params.version.replace(/[^0-9A-Za-z._-]/g, '')
  const safeUrl = params.signedUrl.replace(/'/g, "''")
  const safeSha = params.expectedSha256.toUpperCase().replace(/[^0-9A-F]/g, '')
  const hasExe = Boolean(params.audioIoSignedUrl && params.audioIoExpectedSha256)
  const isExeZip = Boolean(params.audioIoIsZip)
  const safeExeUrl = hasExe ? String(params.audioIoSignedUrl).replace(/'/g, "''") : ''
  const safeExeSha = hasExe ? String(params.audioIoExpectedSha256).toUpperCase().replace(/[^0-9A-F]/g, '') : ''

  return `
$ErrorActionPreference = 'Stop'
$base = 'C:\\ProgramData\\TacosGavilan\\KoreNative'
$tmp = Join-Path $base 'kore-native-v${safeVersion}.tmp.cjs'
$dst = Join-Path $base 'kore-native.bundle.cjs'
$logsDir = Join-Path $base 'logs'
$ts = Get-Date -Format 'yyyyMMdd_HHmmss'
$bak = Join-Path $base "kore-native.bundle.cjs.bak.$ts"
$deployExe = $${hasExe ? 'true' : 'false'}
$exeIsZip = $${isExeZip ? 'true' : 'false'}
$exeDownloadTmp = Join-Path $base '${isExeZip ? `TegKoreAudioIO-v${safeVersion}.tmp.zip` : `TegKoreAudioIO-v${safeVersion}.tmp.exe`}'
$exeExtractDir = Join-Path $base 'audioio-extract-v${safeVersion}'
$exeTmp = Join-Path $base 'TegKoreAudioIO-v${safeVersion}.tmp.exe'
$exeDst = $null
$exeBak = $null
$expectedVersion = '${safeVersion}'
$minDiskGb = ${params.minDiskGb}
$idleWaitSec = ${params.force ? 0 : params.idleWaitSec}
$healthWaitSec = ${healthWaitSec}
$forceDeploy = $${params.force ? 'true' : 'false'}

function Test-LaneIdle {
  param([string]$LogsDir)
  $latest = Get-ChildItem -Path $LogsDir -Filter 'kore-native-*.log' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if (-not $latest) { return $true }
  $tail = Get-Content -Path $latest.FullName -Tail 400 -ErrorAction SilentlyContinue
  if (-not $tail) { return $true }
  $lastArr = -1
  $lastDep = -1
  for ($i = 0; $i -lt $tail.Count; $i++) {
    if ($tail[$i] -match '=== CAR ARRIVED') { $lastArr = $i }
    if ($tail[$i] -match '=== CAR DEPARTED|Saved session id=|Skipped saving empty drive-by') { $lastDep = $i }
  }
  if ($lastArr -gt $lastDep) { return $false }
  return $true
}

function Invoke-KoreRestartAndCheck {
  param([string]$LogsDir, [int]$WaitSec, [string]$ExpectVer)
  $startMarker = Get-Date
  Start-ScheduledTask -TaskName 'TEG-KoreNative'
  $deadline = (Get-Date).AddSeconds($WaitSec)
  $nodeCount = 0
  $audioCount = 0
  $relayOk = $false
  $fatalSeen = $false
  $versionSeen = [string]::IsNullOrWhiteSpace($ExpectVer)
  $relayInfo = 'unreachable'

  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 3
    $nodeCount = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -EA SilentlyContinue |
      Where-Object { $_.CommandLine -match 'kore-native' }).Count
    $audioCount = @(Get-Process -Name 'TegKoreAudioIO' -ErrorAction SilentlyContinue).Count
    try {
      $r = Invoke-RestMethod -Uri 'http://127.0.0.1:47291/status' -TimeoutSec 3
      $relayOk = ($r.ok -eq $true)
      $relayInfo = ($r | ConvertTo-Json -Compress)
    } catch {
      $relayOk = $false
      $relayInfo = "err:$($_.Exception.Message)"
    }
    $latest = Get-ChildItem -Path $LogsDir -Filter 'kore-native-*.log' -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($latest) {
      $recent = Get-Content -Path $latest.FullName -Tail 80 -ErrorAction SilentlyContinue
      $fatalSeen = [bool]($recent | Where-Object { $_ -match '\\[KoreNative\\] FATAL:|SyntaxError:|Cannot find module' })
      if (-not $versionSeen -and -not [string]::IsNullOrWhiteSpace($ExpectVer)) {
        $verEsc = [regex]::Escape("Starting TEG-KoreNative v$ExpectVer")
        $versionSeen = [bool]($recent | Where-Object { $_ -match $verEsc })
      }
    }
    if ($fatalSeen) { break }
    if ($nodeCount -eq 1 -and $audioCount -eq 1 -and $relayOk -and $versionSeen) {
      Start-Sleep -Seconds 3
      $nodeCount2 = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -EA SilentlyContinue |
        Where-Object { $_.CommandLine -match 'kore-native' }).Count
      if ($nodeCount2 -eq 1) {
        return @{ ok = $true; node = $nodeCount2; audio = $audioCount; relayOk = $relayOk; relay = $relayInfo; fatal = $false; versionOk = $versionSeen }
      }
    }
  }
  return @{ ok = $false; node = $nodeCount; audio = $audioCount; relayOk = $relayOk; relay = $relayInfo; fatal = $fatalSeen; versionOk = $versionSeen }
}

function Stop-KoreProcesses {
  Stop-ScheduledTask -TaskName 'TEG-KoreNative' -ErrorAction SilentlyContinue
  Stop-Service -Name 'TEG-KoreNative' -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe'" -EA SilentlyContinue |
    Where-Object { $_.CommandLine -match 'run-kore-native' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" -EA SilentlyContinue |
    Where-Object { $_.CommandLine -match 'kore-native' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Get-Process -Name 'TegKoreAudioIO' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
}

# 1. Verificar espacio libre en disco NVMe C:
$drive = Get-PSDrive -Name C -ErrorAction Stop
$freeGb = [math]::Round($drive.Free / 1GB, 2)
Write-Output "DISK_FREE_GB: $freeGb (min required: $minDiskGb)"
if ($freeGb -lt $minDiskGb) {
  throw "DISK_TOO_LOW: C: has $freeGb GB free (< $minDiskGb GB). Aborting before touching service."
}

# 2. Descargar bundle temporal (+ TegKoreAudioIO.exe opcional) y verificar SHA256 ANTES de detener nada
& curl.exe -sSL --fail --retry 2 --max-time 60 -o $tmp '${safeUrl}'
if ($LASTEXITCODE -ne 0 -or !(Test-Path $tmp)) {
  throw "DOWNLOAD_FAILED: curl.exe exit=$LASTEXITCODE"
}
$actualHash = (Get-FileHash -Algorithm SHA256 -Path $tmp).Hash.ToUpper()
if ($actualHash -ne '${safeSha}') {
  Remove-Item -Force $tmp -ErrorAction SilentlyContinue
  throw "SHA256_MISMATCH: expected=${safeSha} actual=$actualHash"
}
Write-Output "SHA256_OK: $actualHash ($((Get-Item $tmp).Length) bytes)"

if ($deployExe) {
  $runningExe = (Get-Process -Name 'TegKoreAudioIO' -ErrorAction SilentlyContinue | Select-Object -First 1).Path
  if ($runningExe -and (Test-Path $runningExe)) {
    $exeDst = $runningExe
  } elseif (Test-Path (Join-Path $base 'audio-io\\TegKoreAudioIO.exe')) {
    $exeDst = Join-Path $base 'audio-io\\TegKoreAudioIO.exe'
  } elseif (Test-Path (Join-Path $base 'TegKoreAudioIO.exe')) {
    $exeDst = Join-Path $base 'TegKoreAudioIO.exe'
  } else {
    Remove-Item -Force $tmp -ErrorAction SilentlyContinue
    throw "AUDIO_IO_PATH_NOT_FOUND: could not locate existing TegKoreAudioIO.exe"
  }
  $exeBak = "$exeDst.bak.$ts"
  Write-Output "AUDIO_IO_TARGET: $exeDst"
  & curl.exe -sSL --fail --retry 2 --max-time 120 -o $exeDownloadTmp '${safeExeUrl}'
  if ($LASTEXITCODE -ne 0 -or !(Test-Path $exeDownloadTmp)) {
    Remove-Item -Force $tmp -ErrorAction SilentlyContinue
    throw "AUDIO_IO_DOWNLOAD_FAILED: curl.exe exit=$LASTEXITCODE"
  }
  $actualExeHash = (Get-FileHash -Algorithm SHA256 -Path $exeDownloadTmp).Hash.ToUpper()
  if ($actualExeHash -ne '${safeExeSha}') {
    Remove-Item -Force $tmp,$exeDownloadTmp -ErrorAction SilentlyContinue
    throw "AUDIO_IO_SHA256_MISMATCH: expected=${safeExeSha} actual=$actualExeHash"
  }
  Write-Output "AUDIO_IO_SHA256_OK: $actualExeHash ($((Get-Item $exeDownloadTmp).Length) bytes)"
  if ($exeIsZip) {
    if (Test-Path $exeExtractDir) { Remove-Item -Recurse -Force $exeExtractDir -ErrorAction SilentlyContinue }
    Expand-Archive -Path $exeDownloadTmp -DestinationPath $exeExtractDir -Force
    $extractedExe = Get-ChildItem -Path $exeExtractDir -Filter 'TegKoreAudioIO.exe' -Recurse | Select-Object -First 1
    if (-not $extractedExe) {
      Remove-Item -Force $tmp,$exeDownloadTmp -ErrorAction SilentlyContinue
      Remove-Item -Recurse -Force $exeExtractDir -ErrorAction SilentlyContinue
      throw "AUDIO_IO_ZIP_MISSING_EXE: TegKoreAudioIO.exe not found inside archive"
    }
    Copy-Item -Force $extractedExe.FullName $exeTmp
    Remove-Item -Force $exeDownloadTmp -ErrorAction SilentlyContinue
    Write-Output "AUDIO_IO_EXTRACTED_OK: $((Get-Item $exeTmp).Length) bytes"
  }
}

# 3. Esperar idle gate (sin auto activo) salvo --force
if (-not $forceDeploy -and $idleWaitSec -gt 0) {
  $idleDeadline = (Get-Date).AddSeconds($idleWaitSec)
  while (-not (Test-LaneIdle -LogsDir $logsDir)) {
    if ((Get-Date) -ge $idleDeadline) {
      Remove-Item -Force $tmp,$exeTmp -ErrorAction SilentlyContinue
      throw "IDLE_GATE_TIMEOUT: active vehicle still in lane after ${params.idleWaitSec}s (use --force only if emergency)."
    }
    Write-Output "IDLE_GATE_WAIT: active car detected, waiting 3s..."
    Start-Sleep -Seconds 3
  }
  Write-Output "IDLE_GATE_OK: lane idle"
} else {
  Write-Output "IDLE_GATE_SKIPPED: force=$forceDeploy"
}

# 4. Detener procesos y crear backup .bak con timestamp (retiene ultimos ${MAX_BACKUPS_TO_KEEP})
Stop-KoreProcesses
$hadPrevBundle = Test-Path $dst
if ($hadPrevBundle) {
  Copy-Item -Path $dst -Destination $bak -Force
  Write-Output "BACKUP_OK: $bak"
  Get-ChildItem -Path $base -Filter 'kore-native.bundle.cjs.bak.*' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending |
    Select-Object -Skip ${MAX_BACKUPS_TO_KEEP} |
    Remove-Item -Force -ErrorAction SilentlyContinue
} else {
  Write-Output "BACKUP_SKIPPED: no previous bundle at $dst"
}
$hadPrevExe = $false
if ($deployExe -and (Test-Path $exeDst)) {
  $hadPrevExe = $true
  Copy-Item -Path $exeDst -Destination $exeBak -Force
  Write-Output "AUDIO_IO_BACKUP_OK: $exeBak"
  $exeDir = Split-Path -Parent $exeDst
  Get-ChildItem -Path $exeDir -Filter 'TegKoreAudioIO.exe.bak.*' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending |
    Select-Object -Skip ${MAX_BACKUPS_TO_KEEP} |
    Remove-Item -Force -ErrorAction SilentlyContinue
}

# 5. Promover bundle nuevo (+ exe opcional), arrancar y verificar salud real + versión (auto-rollback si falla)
Move-Item -Force $tmp $dst
if ($deployExe) {
  Move-Item -Force $exeTmp $exeDst
  if ($exeIsZip -and (Test-Path $exeExtractDir)) {
    $exeOutDir = Split-Path -Parent $exeDst
    Get-ChildItem -Path $exeExtractDir -File -Recurse | Where-Object { $_.Name -ne 'TegKoreAudioIO.exe' } | ForEach-Object {
      Copy-Item -Force $_.FullName (Join-Path $exeOutDir $_.Name)
    }
    Remove-Item -Recurse -Force $exeExtractDir -ErrorAction SilentlyContinue
  }
  Write-Output "AUDIO_IO_REPLACED_OK: $exeDst"
}
$health = Invoke-KoreRestartAndCheck -LogsDir $logsDir -WaitSec $healthWaitSec -ExpectVer $expectedVersion
Write-Output "HEALTH: ok=$($health.ok) node=$($health.node) audioio=$($health.audio) relayOk=$($health.relayOk) versionOk=$($health.versionOk) fatal=$($health.fatal) relay=$($health.relay)"

$sr = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -EA SilentlyContinue | Where-Object { $_.CommandLine -match 'dt-shadow-recorder' }).Count
$su = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -EA SilentlyContinue | Where-Object { $_.CommandLine -match 'dt-shadow-uploader' }).Count
$e = @(Get-Process -Name 'msedge' -ErrorAction SilentlyContinue).Count
Write-Output "PROCS: node=$($health.node) audioio=$($health.audio) edge=$e shadow_rec=$sr shadow_up=$su"

if (-not $health.ok) {
  Write-Output "ROLLBACK_TRIGGERED: restoring previous bundle/exe..."
  Stop-KoreProcesses
  if ($hadPrevBundle -and (Test-Path $bak)) {
    Copy-Item -Path $bak -Destination $dst -Force
  }
  if ($deployExe -and $hadPrevExe -and (Test-Path $exeBak)) {
    Copy-Item -Path $exeBak -Destination $exeDst -Force
  }
  $rbHealth = Invoke-KoreRestartAndCheck -LogsDir $logsDir -WaitSec $healthWaitSec -ExpectVer ''
  Write-Output "ROLLBACK_RESULT: ok=$($rbHealth.ok) node=$($rbHealth.node) audioio=$($rbHealth.audio) relayOk=$($rbHealth.relayOk)"
  throw "DEPLOY_HEALTH_FAILED: node=$($health.node) audioio=$($health.audio) relayOk=$($health.relayOk) versionOk=$($health.versionOk) fatal=$($health.fatal)"
}

$latestLog = Get-ChildItem -Path $logsDir -Filter 'kore-native-*.log' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($latestLog) {
  Write-Output "=== LOG: $($latestLog.Name) ==="
  Get-Content -Path $latestLog.FullName -Tail 22
}
`.trim()
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const buf = fs.readFileSync(args.bundlePath)
  const sha = crypto.createHash('sha256').update(buf).digest('hex').toUpperCase()
  if (args.expectedSha256 && sha !== args.expectedSha256) {
    throw new Error(`Local bundle SHA256 mismatch: expected=${args.expectedSha256} actual=${sha}`)
  }

  const exeBuf = args.audioIoExePath ? fs.readFileSync(args.audioIoExePath) : null
  const exeSha = exeBuf ? crypto.createHash('sha256').update(exeBuf).digest('hex').toUpperCase() : null
  const exeIsZip = Boolean(args.audioIoExePath && /\.zip$/i.test(args.audioIoExePath))

  console.log(
    `[Deploy v${args.version}] bundle=${path.basename(args.bundlePath)} (${(buf.length / 1024 / 1024).toFixed(2)} MB) sha256=${sha.slice(0, 16)}...` +
      (exeBuf && exeSha ? ` audioIo=${path.basename(args.audioIoExePath!)} (${(exeBuf.length / 1024 / 1024).toFixed(2)} MB) sha256=${exeSha.slice(0, 16)}...` : '') +
      ` store=${args.storeCode} dryRun=${args.dryRun}`
  )

  if (args.dryRun) {
    const previewPs = buildMiniPcDeployPowerShellScript({
      version: args.version,
      signedUrl: 'https://example.invalid/signed-bundle.cjs',
      expectedSha256: sha,
      audioIoSignedUrl: exeSha ? 'https://example.invalid/signed-audioio.exe' : null,
      audioIoExpectedSha256: exeSha,
      audioIoIsZip: exeIsZip,
      minDiskGb: args.minDiskGb,
      idleWaitSec: args.idleWaitSec,
      force: args.force,
    })
    console.log('[DRY-RUN] Generated PowerShell script length:', previewPs.length, 'chars. Exiting cleanly without touching Supabase.')
    return
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ''
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  if (!supabaseUrl || !supabaseServiceKey) {
    throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY')
  }

  const sb = createTimeoutSupabaseClient(supabaseUrl, supabaseServiceKey, 20_000)
  const sbStorage = createTimeoutSupabaseClient(supabaseUrl, supabaseServiceKey, 90_000)

  let devQuery = sb
    .from('remote_fleet_devices')
    .select('id, store_code, device_type, display_name, last_heartbeat_at, desired_config')
    .eq('device_role', 'drivethru_audio_pc')
    .eq('enrollment_status', 'enrolled')
    .limit(1)
  devQuery = args.deviceId ? devQuery.eq('id', args.deviceId) : devQuery.ilike('store_code', args.storeCode)

  const { data: dev, error: devErr } = await devQuery.single()
  if (devErr || !dev) {
    throw new Error(`Mini PC device lookup failed: ${devErr?.message || 'not found'}`)
  }
  const hbAgeSec = dev.last_heartbeat_at ? Math.round((Date.now() - Date.parse(dev.last_heartbeat_at)) / 1000) : 9999
  console.log(`[1/5] Target: ${dev.display_name} (${dev.store_code}) | heartbeat ${hbAgeSec}s ago`)

  const tmpKeys: string[] = []
  const storageKey = `deploy-tmp/kore-native-v${args.version}-${Date.now()}.bundle.cjs`
  console.log(`[2/5] Uploading temporary bundle to ${STORAGE_BUCKET}/${storageKey}...`)
  const up = await sbStorage.storage.from(STORAGE_BUCKET).upload(storageKey, buf, {
    contentType: 'application/javascript',
    upsert: true,
  })
  if (up.error) throw new Error(`Storage upload failed: ${up.error.message}`)
  tmpKeys.push(storageKey)

  try {
    let audioIoSignedUrl: string | null = null
    if (exeBuf && exeSha) {
      const exeKey = `deploy-tmp/TegKoreAudioIO-v${args.version}-${Date.now()}.${exeIsZip ? 'zip' : 'exe'}`
      console.log(`[2b/5] Uploading temporary ${exeIsZip ? 'TegKoreAudioIO.zip' : 'TegKoreAudioIO.exe'} to ${STORAGE_BUCKET}/${exeKey}...`)
      const exeUp = await sb.storage.from(STORAGE_BUCKET).upload(exeKey, exeBuf, {
        contentType: exeIsZip ? 'application/zip' : 'application/octet-stream',
        upsert: true,
      })
      if (exeUp.error) throw new Error(`AudioIO Storage upload failed: ${exeUp.error.message}`)
      tmpKeys.push(exeKey)
      const exeSigned = await sb.storage.from(STORAGE_BUCKET).createSignedUrl(exeKey, 900)
      if (exeSigned.error || !exeSigned.data?.signedUrl) {
        throw new Error(`AudioIO signed URL failed: ${exeSigned.error?.message || 'empty'}`)
      }
      audioIoSignedUrl = exeSigned.data.signedUrl
    }

    const signed = await sb.storage.from(STORAGE_BUCKET).createSignedUrl(storageKey, 900)
    if (signed.error || !signed.data?.signedUrl) {
      throw new Error(`Signed URL failed: ${signed.error?.message || 'empty'}`)
    }

    const psScript = buildMiniPcDeployPowerShellScript({
      version: args.version,
      signedUrl: signed.data.signedUrl,
      expectedSha256: sha,
      audioIoSignedUrl,
      audioIoExpectedSha256: exeSha,
      audioIoIsZip: exeIsZip,
      minDiskGb: args.minDiskGb,
      idleWaitSec: args.idleWaitSec,
      force: args.force,
    })

    const { data: cmd, error: cmdErr } = await sb
      .from('remote_fleet_commands')
      .insert({
        device_id: dev.id,
        store_code: dev.store_code,
        device_type: dev.device_type || 'windows_pc',
        command_type: 'run_powershell',
        payload: { script: psScript },
        status: 'pending',
        requested_by_name: `TEG-KoreNative Safe Deploy v${args.version}`,
        expires_at: new Date(Date.now() + 12 * 60 * 1000).toISOString(),
      })
      .select('id, status')
      .single()
    if (cmdErr || !cmd) throw new Error(`Enqueue command failed: ${cmdErr?.message || 'empty'}`)
    console.log(`[3/5] Enqueued remote_fleet_commands id=${cmd.id} -> polling...`)

    const deadline = Date.now() + DEFAULT_CMD_TIMEOUT_MS
    let finalRow: {
      status: string
      result_exit_code: number | null
      result_output: string | null
      error_message: string | null
    } | null = null
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 3_000))
      const { data: poll } = await sb
        .from('remote_fleet_commands')
        .select('status, result_exit_code, result_output, error_message')
        .eq('id', cmd.id)
        .single()
      if (!poll) continue
      if (['succeeded', 'failed', 'timed_out'].includes(poll.status)) {
        finalRow = poll
        break
      }
    }

    if (!finalRow) throw new Error('Timed out waiting for Mini PC command completion')
    console.log(`[4/5] Mini PC result: status=${finalRow.status} exit=${finalRow.result_exit_code}`)
    if (finalRow.error_message) console.log(`ERROR_MSG: ${finalRow.error_message}`)
    console.log('--- MINI PC OUTPUT ---')
    console.log(finalRow.result_output || '(empty)')
    console.log('--- END OUTPUT ---')

    if (finalRow.status !== 'succeeded' || finalRow.result_exit_code !== 0) {
      throw new Error(`Deploy failed on Mini PC (status=${finalRow.status}, exit=${finalRow.result_exit_code})`)
    }

    // Actualizar desired_config ÚNICAMENTE después de verificar que la Mini PC arrancó sana
    const nowIso = new Date().toISOString()
    const prevCfg = (dev.desired_config && typeof dev.desired_config === 'object' ? dev.desired_config : {}) as Record<string, unknown>
    const nextCfg: Record<string, unknown> = {
      ...prevCfg,
      koreNativeVersion: args.version,
      kore_native_version: args.version,
      koreNativeUpdatedAt: nowIso,
      koreNativeUpdatedBy: `deploy-minipc.ts (v${args.version})`,
      ...(exeSha ? { koreAudioIoSha256: exeSha, koreAudioIoUpdatedAt: nowIso } : {}),
      ...(args.mode ? { koreNativeMode: args.mode } : {}),
      ...(args.outputGain !== null ? { koreOutputGain: args.outputGain } : {}),
    }
    const { error: cfgErr } = await sb
      .from('remote_fleet_devices')
      .update({ desired_config: nextCfg, updated_at: nowIso })
      .eq('id', dev.id)
    if (cfgErr) {
      console.warn(`[5/5] WARNING: Deploy succeeded, but desired_config update failed: ${cfgErr.message}`)
      process.exitCode = 1
      return
    }
    console.log(`[5/5] desired_config updated AFTER verified healthy boot (v${args.version}).`)
  } finally {
    const rm = await sb.storage.from(STORAGE_BUCKET).remove(tmpKeys)
    console.log(`Cleanup temp Storage (${tmpKeys.join(', ')}): ${rm.error ? rm.error.message : 'DELETED_OK'}`)
  }
}

const isDirectEntry = (() => {
  try {
    return typeof process.argv[1] === 'string' && process.argv[1].endsWith('deploy-minipc.ts')
  } catch {
    return false
  }
})()

if (isDirectEntry) {
  main().catch((e: unknown) => {
    console.error('DEPLOY FATAL:', e instanceof Error ? e.message : String(e))
    process.exit(1)
  })
}
