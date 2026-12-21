# Instalador Profesional 24/7 Windows 11 para TEG-KoreNative v1.1 (Sin Edge)
# Ejecutar como Administrador en el Mini PC de Drive-Thru (ej. #6 LA Central DESKTOP-93C0BMK)
#
# Características de blindaje v1.1:
# - Cero rutas hardcodeadas: resuelve automáticamente el directorio del proyecto desde `$PSScriptRoot`.
# - Evita el bloqueo de micrófono WASAPI en Session 0 (`SYSTEM`): usa por defecto `InteractiveUser` (usuario
#   de autologon del Mini PC) + espera explícita a que `Audiosrv` esté `Running`, o soporte opcional `NSSM`.
# - Habilita explícitamente la clave de privacidad de micrófono de Windows 11 para apps de escritorio (`NonPackaged`).
# - Endurece permisos NTFS en `$InstallDir` (solo `Administrators`, `SYSTEM` y el usuario del servicio).
# - Rotación diaria real de logs DENTRO del bucle `while` + purga automática de logs > 14 días.
# - Lanza `node.exe` directamente (sin `npx.cmd` ni árboles de 6 procesos) y limpia procesos huérfanos
#   `TegKoreAudioIO.exe` que retengan `COM3` antes de cada reinicio.
#
# Uso:
#   .\install-windows-service.ps1 -Mode shadow-only -StoreId 6 -StoreCode LACENTRAL
#   .\install-windows-service.ps1 -Mode live -StoreId 6 -StoreCode LACENTRAL -Lanes "1" -ComPort COM3

param(
  [ValidateSet('shadow-only', 'live')]
  [string]$Mode = 'shadow-only',
  [int]$StoreId = 6,
  [string]$StoreCode = 'LACENTRAL',
  [string]$Lanes = '1',
  [string]$CtsLanes = '',
  [string]$ComPort = 'COM3',
  [string]$DeviceFilter = 'USB Audio CODEC',
  [switch]$InvertCts,
  [switch]$InvertDsr,
  [switch]$InvertDcd,
  [string]$GreetingWavPath = '',
  [string]$InstallDir = 'C:\ProgramData\TacosGavilan\KoreNative',
  [string]$AppDir = '',
  [ValidateSet('InteractiveUser', 'NSSM')]
  [string]$RunnerMode = 'InteractiveUser',
  [string]$ServiceUser = $env:USERNAME,
  [string]$NssmPath = 'C:\ProgramData\TacosGavilan\tools\nssm.exe'
)

$ErrorActionPreference = 'Stop'

# 1. Resolver AppDir dinámicamente (jamás hardcodear C:\Users\pedro\...)
if ([string]::IsNullOrWhiteSpace($AppDir)) {
  $AppDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
}
if (-not (Test-Path (Join-Path $AppDir 'services\kore-native\engine\index.ts'))) {
  throw "AppDir inválido: no se encontró services\kore-native\engine\index.ts en '$AppDir'"
}

$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw "node.exe no está en PATH. Instala Node.js LTS (>=20) antes de instalar TEG-KoreNative."
}
$nodeExe = $nodeCmd.Source
$tsxCli = Join-Path $AppDir 'node_modules\tsx\dist\cli.mjs'
if (-not (Test-Path $tsxCli)) {
  throw "No se encontró '$tsxCli'. Ejecuta 'npm install' en '$AppDir' primero."
}

$logDir = Join-Path $InstallDir 'logs'
New-Item -ItemType Directory -Force -Path $InstallDir, $logDir | Out-Null

# 2. Habilitar acceso a micrófono WASAPI para aplicaciones Win32/NonPackaged en Windows 11
try {
  $micReg = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone'
  if (Test-Path $micReg) {
    Set-ItemProperty -Path $micReg -Name 'Value' -Value 'Allow' -ErrorAction SilentlyContinue
  }
  $nonPkgReg = Join-Path $micReg 'NonPackaged'
  if (-not (Test-Path $nonPkgReg)) {
    New-Item -Path $nonPkgReg -Force -ErrorAction SilentlyContinue | Out-Null
  }
  Set-ItemProperty -Path $nonPkgReg -Name 'Value' -Value 'Allow' -ErrorAction SilentlyContinue
} catch {
  Write-Warning "No se pudo actualizar ConsentStore\microphone (verifica permisos Admin): $_"
}

# 3. Endurecer ACLs NTFS en InstallDir (cierra riesgo de elevación local de privilegios)
try {
  $acl = New-Object System.Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false) # Deshabilitar herencia insegura de Users
  $rules = @(
    New-Object System.Security.AccessControl.FileSystemAccessRule('BUILTIN\Administrators', 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'),
    New-Object System.Security.AccessControl.FileSystemAccessRule('NT AUTHORITY\SYSTEM', 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
  )
  if (-not [string]::IsNullOrWhiteSpace($ServiceUser) -and $ServiceUser -ne 'SYSTEM') {
    $rules += New-Object System.Security.AccessControl.FileSystemAccessRule($ServiceUser, 'Modify', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
  }
  foreach ($r in $rules) { $acl.AddAccessRule($r) }
  Set-Acl -Path $InstallDir -AclObject $acl
} catch {
  Write-Warning "No se pudieron endurecer ACLs NTFS en '$InstallDir': $_"
}

# 4. Construir argumentos de TEG-KoreNative v1.1
$modeFlag = if ($Mode -eq 'live') { '--live' } else { '--shadow-only' }
$extraFlags = New-Object System.Collections.Generic.List[string]
if (-not [string]::IsNullOrWhiteSpace($CtsLanes)) { $extraFlags.Add("--cts-lanes $CtsLanes") }
if ($InvertCts) { $extraFlags.Add('--invert-cts') }
if ($InvertDsr) { $extraFlags.Add('--invert-dsr') }
if ($InvertDcd) { $extraFlags.Add('--invert-dcd') }
if (-not [string]::IsNullOrWhiteSpace($GreetingWavPath)) { $extraFlags.Add("--greeting-wav `"$GreetingWavPath`"") }
$extraFlagsStr = ($extraFlags -join ' ')

$runnerScript = Join-Path $InstallDir 'run-kore-native.ps1'

@"
`$ErrorActionPreference = 'Continue'
`$logDir = '$logDir'
`$appDir = '$AppDir'
`$nodeExe = '$nodeExe'
`$tsxCli = '$tsxCli'
Set-Location `$appDir

# Esperar hasta 30 s a que Windows Audio (Audiosrv) esté activo tras reinicio del Mini PC
for (`$w = 0; `$w -lt 15; `$w++) {
  `$svc = Get-Service -Name 'Audiosrv' -ErrorAction SilentlyContinue
  if (`$svc -and `$svc.Status -eq 'Running') { break }
  Start-Sleep -Seconds 2
}

while (`$true) {
  # Rotación diaria real DENTRO del bucle + purga de logs mayores a 14 días
  `$today = Get-Date -Format 'yyyy-MM-dd'
  `$logFile = Join-Path `$logDir "kore-native-`$today.log"
  Get-ChildItem -Path `$logDir -Filter 'kore-native-*.log' -ErrorAction SilentlyContinue |
    Where-Object { `$_.LastWriteTime -lt (Get-Date).AddDays(-14) } |
    Remove-Item -Force -ErrorAction SilentlyContinue

  # Limpiar cualquier TegKoreAudioIO.exe huérfano que retenga COM3 o WASAPI antes de arrancar
  Get-Process -Name 'TegKoreAudioIO' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

  Add-Content -Path `$logFile -Value ("[" + (Get-Date -Format 's') + "] Starting TEG-KoreNative v1.1 ($modeFlag store=$StoreId lanes=$Lanes com=$ComPort)")
  & `$nodeExe `$tsxCli services/kore-native/engine/index.ts $modeFlag --store $StoreId --store-code $StoreCode --lanes $Lanes --com $ComPort --device "$DeviceFilter" $extraFlagsStr *>> `$logFile
  `$code = `$LASTEXITCODE
  Add-Content -Path `$logFile -Value ("[" + (Get-Date -Format 's') + "] Process exited with code `$code. Restarting in 2s...")
  Start-Sleep -Seconds 2
}
"@ | Set-Content -Path $runnerScript -Encoding UTF8

$taskName = 'TEG-KoreNative'

if ($RunnerMode -eq 'NSSM') {
  if (-not (Test-Path $NssmPath)) {
    throw "NSSM no encontrado en '$NssmPath'. Descárgalo o usa -RunnerMode InteractiveUser."
  }
  & $NssmPath stop $taskName 2>$null | Out-Null
  & $NssmPath remove $taskName confirm 2>$null | Out-Null
  & $NssmPath install $taskName 'powershell.exe' "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runnerScript`""
  & $NssmPath set $taskName AppDirectory $AppDir
  & $NssmPath set $taskName DependOnService Audiosrv
  & $NssmPath set $taskName AppRestartDelay 2000
  & $NssmPath set $taskName Start SERVICE_AUTO_START
  Write-Output "INSTALLED_NSSM_SERVICE=$taskName MODE=$Mode RUNNER=$runnerScript APPDIR=$AppDir"
} else {
  # InteractiveUser (Session 1 con acceso garantizado a micrófono WASAPI en Windows 11)
  $act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runnerScript`"" -WorkingDirectory $AppDir
  $trig = New-ScheduledTaskTrigger -AtLogOn -User $ServiceUser
  $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
  $prin = New-ScheduledTaskPrincipal -UserId $ServiceUser -LogonType Interactive -RunLevel Highest
  Register-ScheduledTask -TaskName $taskName -Action $act -Trigger $trig -Settings $set -Principal $prin -Force | Out-Null
  Write-Output "INSTALLED_TASK=$taskName USER=$ServiceUser MODE=$Mode RUNNER=$runnerScript APPDIR=$AppDir"
}
