# Instalador Profesional 24/7 Windows 11 para TEG-KoreNative v1.2 (Sin Edge)
# Ejecutar como Administrador en el Mini PC de Drive-Thru (ej. #6 LA Central DESKTOP-93C0BMK)
#
# Características de blindaje v1.2:
# - Cero rutas hardcodeadas: resuelve automáticamente el directorio del proyecto o paquete standalone.
# - Evita el bloqueo de micrófono WASAPI en Session 0: habilita `ConsentStore\microphone\NonPackaged` en
#   HKLM y HKCU, soporta `InteractiveUser` (con triggers `AtLogOn` + `AtStartup` +20 s) o `NSSM` directo sin doble bucle.
# - Principio de mínimo privilegio NTFS: `$ServiceUser` tiene `ReadAndExecute` sobre `$InstallDir` y `Modify`
#   únicamente en `logs\` y `cache\` (cierra elevación local de privilegios).
# - Log 100% UTF-8 puro (sin `*>>` UTF-16LE que rompe JSON/Postgres con bytes NUL) + rotación diaria real y purga > 14 días.
# - Soporta `-ComPort ""` -> `--no-com`, lanza directamente `node.exe --env-file=.env --dns-result-order=ipv4first`
#   contra `kore-native.bundle.cjs` (standalone) o `node --import tsx` (desarrollo), y limpia procesos `TegKoreAudioIO.exe` huérfanos.

param(
  [ValidateSet('shadow-only', 'live')]
  [string]$Mode = 'shadow-only',
  [int]$StoreId = 6,
  [string]$StoreCode = 'LACENTRAL',
  [string]$Lanes = '1',
  [string]$CtsLanes = '',
  [string]$ComPort = 'COM3',
  [string]$DeviceFilter = 'USB Audio CODEC',
  [switch]$BroadcastShadow,
  [switch]$InvertCts,
  [switch]$InvertDsr,
  [switch]$InvertDcd,
  [string]$GreetingWavPath = '',
  [string]$InstallDir = 'C:\ProgramData\TacosGavilan\KoreNative',
  [string]$AppDir = '',
  [ValidateSet('InteractiveUser', 'NSSM')]
  [string]$RunnerMode = 'InteractiveUser',
  [string]$ServiceUser = $env:USERNAME,
  [string]$ServicePassword = '',
  [string]$NssmPath = 'C:\ProgramData\TacosGavilan\tools\nssm.exe'
)

$ErrorActionPreference = 'Stop'

# 1. Resolver modo standalone (kore-native.bundle.cjs en InstallDir) vs repo de desarrollo
$standaloneBundle = Join-Path $InstallDir 'kore-native.bundle.cjs'
$useStandalone = Test-Path $standaloneBundle

if (-not $useStandalone) {
  if ([string]::IsNullOrWhiteSpace($AppDir)) {
    $AppDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
  }
  if (-not (Test-Path (Join-Path $AppDir 'services\kore-native\engine\index.ts'))) {
    throw "AppDir inválido: no se encontró kore-native.bundle.cjs ni services\kore-native\engine\index.ts en '$AppDir'"
  }
} else {
  $AppDir = $InstallDir
}

$localNode = Join-Path $InstallDir 'node.exe'
if (Test-Path $localNode) {
  $nodeExe = $localNode
} else {
  $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $nodeCmd) { throw "node.exe no encontrado en '$InstallDir' ni en PATH." }
  $nodeExe = $nodeCmd.Source
}

$logDir = Join-Path $InstallDir 'logs'
$cacheDir = Join-Path $InstallDir 'cache\clips'
New-Item -ItemType Directory -Force -Path $InstallDir, $logDir, $cacheDir | Out-Null

# 2. Habilitar acceso a micrófono WASAPI para aplicaciones Win32/NonPackaged en Windows 11 (HKLM + HKCU)
foreach ($root in @('HKLM:', 'HKCU:')) {
  try {
    $micReg = "$root\SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone"
    if (Test-Path $micReg) {
      Set-ItemProperty -Path $micReg -Name 'Value' -Value 'Allow' -ErrorAction SilentlyContinue
    }
    $nonPkgReg = Join-Path $micReg 'NonPackaged'
    if (-not (Test-Path $nonPkgReg)) {
      New-Item -Path $nonPkgReg -Force -ErrorAction SilentlyContinue | Out-Null
    }
    Set-ItemProperty -Path $nonPkgReg -Name 'Value' -Value 'Allow' -ErrorAction SilentlyContinue
  } catch {
    Write-Warning "No se pudo actualizar $root ConsentStore\microphone: $_"
  }
}

# 3. Endurecer ACLs NTFS (mínimo privilegio: ServiceUser = ReadAndExecute en InstallDir, Modify solo en logs y cache)
try {
  $baseAcl = New-Object System.Security.AccessControl.DirectorySecurity
  $baseAcl.SetAccessRuleProtection($true, $false)
  $baseAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule('BUILTIN\Administrators', 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
  $baseAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule('NT AUTHORITY\SYSTEM', 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
  if (-not [string]::IsNullOrWhiteSpace($ServiceUser) -and $ServiceUser -ne 'SYSTEM') {
    $baseAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($ServiceUser, 'ReadAndExecute', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
  }
  Set-Acl -Path $InstallDir -AclObject $baseAcl

  if (-not [string]::IsNullOrWhiteSpace($ServiceUser) -and $ServiceUser -ne 'SYSTEM') {
    foreach ($rwDir in @($logDir, (Join-Path $InstallDir 'cache'))) {
      $rwAcl = Get-Acl -Path $rwDir
      $rwAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($ServiceUser, 'Modify', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
      Set-Acl -Path $rwDir -AclObject $rwAcl
    }
  }
} catch {
  Write-Warning "No se pudieron endurecer ACLs NTFS en '$InstallDir': $_"
}

# 4. Construir argumentos CLI exactos (incluyendo -ComPort "" -> --no-com)
$cliArgs = New-Object System.Collections.Generic.List[string]
if (Test-Path (Join-Path $AppDir '.env')) {
  $cliArgs.Add('--env-file=.env')
}
$cliArgs.Add('--dns-result-order=ipv4first')
if ($useStandalone) {
  $cliArgs.Add('kore-native.bundle.cjs')
} else {
  $cliArgs.Add('--import')
  $cliArgs.Add('tsx')
  $cliArgs.Add('services/kore-native/engine/index.ts')
}
$cliArgs.Add($(if ($Mode -eq 'live') { '--live' } else { '--shadow-only' }))
if ($BroadcastShadow -and $Mode -eq 'shadow-only') { $cliArgs.Add('--broadcast-shadow') }
$cliArgs.Add('--store'); $cliArgs.Add([string]$StoreId)
$cliArgs.Add('--store-code'); $cliArgs.Add($StoreCode)
$cliArgs.Add('--lanes'); $cliArgs.Add($Lanes)
if (-not [string]::IsNullOrWhiteSpace($CtsLanes)) { $cliArgs.Add('--cts-lanes'); $cliArgs.Add($CtsLanes) }
if ([string]::IsNullOrWhiteSpace($ComPort)) {
  $cliArgs.Add('--no-com')
} else {
  $cliArgs.Add('--com'); $cliArgs.Add($ComPort)
}
$cliArgs.Add('--device'); $cliArgs.Add($DeviceFilter)
if ($InvertCts) { $cliArgs.Add('--invert-cts') }
if ($InvertDsr) { $cliArgs.Add('--invert-dsr') }
if ($InvertDcd) { $cliArgs.Add('--invert-dcd') }
if (-not [string]::IsNullOrWhiteSpace($GreetingWavPath)) { $cliArgs.Add('--greeting-wav'); $cliArgs.Add($GreetingWavPath) }

$taskName = 'TEG-KoreNative'

if ($RunnerMode -eq 'NSSM') {
  if (-not (Test-Path $NssmPath)) {
    throw "NSSM no encontrado en '$NssmPath'. Descárgalo o usa -RunnerMode InteractiveUser."
  }
  $argString = ($cliArgs | ForEach-Object { if ($_ -match '\s') { "`"$_`"" } else { $_ } }) -join ' '
  & $NssmPath stop $taskName 2>$null | Out-Null
  & $NssmPath remove $taskName confirm 2>$null | Out-Null
  # Lanzar node.exe directamente bajo NSSM (sin doble bucle PowerShell; NSSM gestiona reinicios y rotación UTF-8)
  & $NssmPath install $taskName $nodeExe $argString
  & $NssmPath set $taskName AppDirectory $AppDir
  & $NssmPath set $taskName DependOnService Audiosrv
  & $NssmPath set $taskName AppRestartDelay 2000
  & $NssmPath set $taskName AppStdout (Join-Path $logDir 'kore-native-service.log')
  & $NssmPath set $taskName AppStderr (Join-Path $logDir 'kore-native-service.log')
  & $NssmPath set $taskName AppRotateFiles 1
  & $NssmPath set $taskName AppRotateOnline 1
  & $NssmPath set $taskName AppRotateBytes 10485760
  if (-not [string]::IsNullOrWhiteSpace($ServiceUser) -and -not [string]::IsNullOrWhiteSpace($ServicePassword)) {
    & $NssmPath set $taskName ObjectName $ServiceUser $ServicePassword
  }
  & $NssmPath set $taskName Start SERVICE_AUTO_START
  Write-Output "INSTALLED_NSSM_SERVICE=$taskName MODE=$Mode APPDIR=$AppDir"
} else {
  $escapedArgsLiteral = ($cliArgs | ForEach-Object { "'" + ($_ -replace "'", "''") + "'" }) -join ', '
  $runnerScript = Join-Path $InstallDir 'run-kore-native.ps1'

@"
`$ErrorActionPreference = 'Continue'
`$logDir = '$logDir'
`$appDir = '$AppDir'
`$nodeExe = '$nodeExe'
`$nodeArgs = @($escapedArgsLiteral)
Set-Location `$appDir

for (`$w = 0; `$w -lt 15; `$w++) {
  `$svc = Get-Service -Name 'Audiosrv' -ErrorAction SilentlyContinue
  if (`$svc -and `$svc.Status -eq 'Running') { break }
  Start-Sleep -Seconds 2
}

while (`$true) {
  Get-ChildItem -Path `$logDir -Filter 'kore-native-*.log' -ErrorAction SilentlyContinue |
    Where-Object { `$_.LastWriteTime -lt (Get-Date).AddDays(-14) } |
    Remove-Item -Force -ErrorAction SilentlyContinue

  Get-Process -Name 'TegKoreAudioIO' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

  `$todayStart = Get-Date -Format 'yyyy-MM-dd'
  `$startLog = Join-Path `$logDir "kore-native-`$todayStart.log"
  Add-Content -Path `$startLog -Encoding UTF8 -Value ("[" + (Get-Date -Format 's') + "] Starting TEG-KoreNative v1.2 (mode=$Mode store=$StoreId lanes=$Lanes)")

  # Escribir cada línea en UTF-8 puro rotando el archivo automáticamente al cruzar medianoche
  & `$nodeExe @nodeArgs 2>&1 | ForEach-Object {
    `$dayLog = Join-Path `$logDir ("kore-native-" + (Get-Date -Format 'yyyy-MM-dd') + ".log")
    Add-Content -Path `$dayLog -Encoding UTF8 -Value ([string]`$_)
  }
  `$code = `$LASTEXITCODE
  `$endLog = Join-Path `$logDir ("kore-native-" + (Get-Date -Format 'yyyy-MM-dd') + ".log")
  Add-Content -Path `$endLog -Encoding UTF8 -Value ("[" + (Get-Date -Format 's') + "] Process exited with code `$code. Restarting in 2s...")
  Start-Sleep -Seconds 2
}
"@ | Set-Content -Path $runnerScript -Encoding UTF8

  $act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runnerScript`"" -WorkingDirectory $AppDir
  $trigLogon = New-ScheduledTaskTrigger -AtLogOn -User $ServiceUser
  $trigBoot = New-ScheduledTaskTrigger -AtStartup
  $trigBoot.Delay = 'PT20S'
  $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
  $prin = New-ScheduledTaskPrincipal -UserId $ServiceUser -LogonType Interactive -RunLevel Highest
  Register-ScheduledTask -TaskName $taskName -Action $act -Trigger @($trigLogon, $trigBoot) -Settings $set -Principal $prin -Force | Out-Null
  Write-Output "INSTALLED_TASK=$taskName USER=$ServiceUser MODE=$Mode RUNNER=$runnerScript APPDIR=$AppDir"
}
