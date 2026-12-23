# ==============================================================================
# backup-minipc-aux.ps1 — Respaldo SOLO LECTURA de auxiliares Drive-Thru Mini PC
# Proyecto: Tacos Gavilan (TEG-KoreNative v1.6.0)
# Propósito: Exportar scripts/puentes que aún viven solo en la Mini PC
#   (`dt-shadow-recorder`, `dt-shadow-uploader`, `TEG-DT-RelayBridge`) y los XML
#   de Scheduled Tasks relacionadas hacia una carpeta limpia lista para revisar
#   y versionar en Git.
#
# REGLAS DE SEGURIDAD:
# - 100% SOLO LECTURA sobre los archivos de origen y Scheduled Tasks.
# - NO detiene procesos, NO modifica registro, NO toca servicios activos.
# - EXCLUYE estrictamente secretos (.env*, *secret*, *token*, *key*, *.pfx,
#   *.pem, *.cred, *password*, node_modules, logs, WAVs, clips, binarios grandes).
# - NO ejecutar automáticamente sin autorización explícita de Carlos.
#
# Uso en la Mini PC (PowerShell):
#   powershell -ExecutionPolicy Bypass -File .\backup-minipc-aux.ps1
#   powershell -ExecutionPolicy Bypass -File .\backup-minipc-aux.ps1 -OutRoot "C:\Temp\teg-aux-export"
# ==============================================================================

[CmdletBinding()]
param(
  [string]$OutRoot = (Join-Path $env:TEMP ("teg-minipc-aux-backup-" + (Get-Date -Format 'yyyyMMdd-HHmmss'))),
  [string[]]$SearchRoots = @(
    'C:\ProgramData\TEG-RemoteAgent',
    'C:\ProgramData\TacosGavilan'
  ),
  [string[]]$IncludeDirPatterns = @(
    'dt-shadow*',
    '*RelayBridge*',
    '*relay-bridge*',
    '*dt-relay*'
  ),
  [string[]]$TaskNamePatterns = @(
    'TEG-KoreNative*',
    'TEG-MiniPC-*',
    'TEG-Remote-Agent*',
    'TEG-DriveThru-*',
    'TEG-DT-*'
  ),
  [long]$MaxFileBytes = 5242880 # 5 MB máximo por archivo fuente
)

$ErrorActionPreference = 'Stop'

# Extensiones permitidas (solo código fuente, configs no secretas, scripts y XML/docs)
$AllowedExtensions = @(
  '.ps1', '.psm1', '.psd1', '.bat', '.cmd', '.cs', '.csproj', '.sln',
  '.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.xml', '.config',
  '.md', '.txt', '.yml', '.yaml', '.ini'
)

# Patrones estrictos de exclusión (secretos, credenciales, caches, binarios, audios)
$ExcludedNameRegex = '(?i)(^\.env(\.|$)|secret|credential|password|passwd|apikey|api[-_]?key|service[-_]?role|bearer|private[-_]?key|id_rsa|\.(pfx|p12|pem|key|cer|crt|kdbx|wav|mp3|flac|pcm|pcm24k|exe|dll|pdb|zip|7z|bak(\.|$)|log)$)'
$ExcludedDirRegex  = '(?i)(\\|/)(node_modules|bin|obj|logs?|cache|clips|recordings?|audio[-_]?vault|tmp|temp|deploy[-_]?tmp|\.git)(\\|/|$)'

function Test-SafeTextFile {
  param([System.IO.FileInfo]$File)
  if ($File.Length -gt $MaxFileBytes) { return $false }
  if ($ExcludedDirRegex -and ($File.FullName -match $ExcludedDirRegex)) { return $false }
  if ($File.Name -match $ExcludedNameRegex) { return $false }
  $ext = $File.Extension.ToLowerInvariant()
  if ($AllowedExtensions -notcontains $ext) { return $false }
  return $true
}

function Test-ContainsLikelySecret {
  param([string]$Path)
  # Escaneo conservador solo para marcar advertencia en manifiesto (no altera origen)
  try {
    $raw = Get-Content -Path $Path -Raw -ErrorAction Stop
    if ([string]::IsNullOrEmpty($raw)) { return $false }
    if ($raw -match '(?i)(AIza[0-9A-Za-z\-_]{20,}|sb_secret_[0-9A-Za-z\-_]{12,}|eyJhbGciOi[0-9A-Za-z\-_]{20,}|SUPABASE_SERVICE_ROLE_KEY\s*=\s*[''"]?[A-Za-z0-9._\-]{16,}|GEMINI_API_KEY\s*=\s*[''"]?[A-Za-z0-9._\-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)') {
      return $true
    }
  } catch {
    return $false
  }
  return $false
}

New-Item -ItemType Directory -Force -Path $OutRoot | Out-Null
$filesOut = Join-Path $OutRoot 'files'
$tasksOut = Join-Path $OutRoot 'scheduled-tasks'
New-Item -ItemType Directory -Force -Path $filesOut, $tasksOut | Out-Null

$copied = New-Object System.Collections.Generic.List[object]
$skipped = New-Object System.Collections.Generic.List[object]
$flaggedSecrets = New-Object System.Collections.Generic.List[string]
$exportedTasks = New-Object System.Collections.Generic.List[object]

# 1. Respaldo solo lectura de carpetas auxiliares objetivo
foreach ($root in $SearchRoots) {
  if (-not (Test-Path $root)) { continue }
  $candidateDirs = New-Object System.Collections.Generic.HashSet[string]([StringComparer]::OrdinalIgnoreCase)

  foreach ($pat in $IncludeDirPatterns) {
    Get-ChildItem -Path $root -Directory -Recurse -Depth 3 -Filter $pat -ErrorAction SilentlyContinue |
      ForEach-Object { [void]$candidateDirs.Add($_.FullName) }
  }

  # Capturar scripts sueltos *shadow* o *relay* en la raíz del agente (excluyendo .env y logs)
  Get-ChildItem -Path $root -File -Depth 1 -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '(?i)(shadow|relay|kore[-_]?native|start[-_]?kore)' } |
    ForEach-Object {
      $f = $_
      if (-not (Test-SafeTextFile -File $f)) {
        $skipped.Add([pscustomobject]@{ source = $f.FullName; reason = 'excluded_pattern_or_size' })
        return
      }
      if (Test-ContainsLikelySecret -Path $f.FullName) {
        $flaggedSecrets.Add($f.FullName)
        $skipped.Add([pscustomobject]@{ source = $f.FullName; reason = 'likely_secret_detected_skipped' })
        return
      }
      $rel = $f.FullName.Substring($root.Length).TrimStart('\')
      $rootTag = (Split-Path -Leaf $root) -replace '[^A-Za-z0-9\-_]', '_'
      $dst = Join-Path (Join-Path $filesOut $rootTag) $rel
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
      Copy-Item -Path $f.FullName -Destination $dst -Force
      $hash = (Get-FileHash -Algorithm SHA256 -Path $dst).Hash
      $copied.Add([pscustomobject]@{ source = $f.FullName; dest = $dst; bytes = $f.Length; sha256 = $hash })
    }

  foreach ($dir in $candidateDirs) {
    if ($dir -match $ExcludedDirRegex) { continue }
    Get-ChildItem -Path $dir -File -Recurse -ErrorAction SilentlyContinue | ForEach-Object {
      $f = $_
      if (-not (Test-SafeTextFile -File $f)) {
        $skipped.Add([pscustomobject]@{ source = $f.FullName; reason = 'excluded_pattern_or_size' })
        return
      }
      if (Test-ContainsLikelySecret -Path $f.FullName) {
        $flaggedSecrets.Add($f.FullName)
        $skipped.Add([pscustomobject]@{ source = $f.FullName; reason = 'likely_secret_detected_skipped' })
        return
      }
      $rel = $f.FullName.Substring($root.Length).TrimStart('\')
      $rootTag = (Split-Path -Leaf $root) -replace '[^A-Za-z0-9\-_]', '_'
      $dst = Join-Path (Join-Path $filesOut $rootTag) $rel
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
      Copy-Item -Path $f.FullName -Destination $dst -Force
      $hash = (Get-FileHash -Algorithm SHA256 -Path $dst).Hash
      $copied.Add([pscustomobject]@{ source = $f.FullName; dest = $dst; bytes = $f.Length; sha256 = $hash })
    }
  }
}

# 2. Exportación solo lectura de Scheduled Tasks en XML (sin contraseñas)
$seenTasks = New-Object System.Collections.Generic.HashSet[string]([StringComparer]::OrdinalIgnoreCase)
foreach ($pat in $TaskNamePatterns) {
  Get-ScheduledTask -TaskName $pat -ErrorAction SilentlyContinue | ForEach-Object {
    $t = $_
    $fullKey = "$($t.TaskPath)$($t.TaskName)"
    if (-not $seenTasks.Add($fullKey)) { return }
    try {
      $xml = Export-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath
      # Redacción defensiva por si hubiera cualquier token/key literal en argumentos
      $xmlRedacted = $xml -replace '(?i)(--?(?:api[-_]?key|token|secret|password)\s+[=:]?\s*)\S+', '$1[REDACTED]'
      $safeName = ($t.TaskName -replace '[^A-Za-z0-9\-_\.]', '_') + '.xml'
      $xmlPath = Join-Path $tasksOut $safeName
      Set-Content -Path $xmlPath -Value $xmlRedacted -Encoding UTF8
      $exportedTasks.Add([pscustomobject]@{
        taskPath = $t.TaskPath
        taskName = $t.TaskName
        state    = [string]$t.State
        xmlFile  = $xmlPath
      })
    } catch {
      $skipped.Add([pscustomobject]@{ source = $fullKey; reason = "task_export_error: $($_.Exception.Message)" })
    }
  }
}

# 3. Manifiesto auditable en JSON (sin valores de secretos)
$manifest = [pscustomobject]@{
  generatedAt     = (Get-Date).ToUniversalTime().ToString('o')
  computerName    = $env:COMPUTERNAME
  outRoot         = $OutRoot
  readOnlyMode    = $true
  copiedCount     = $copied.Count
  skippedCount    = $skipped.Count
  flaggedSecrets  = $flaggedSecrets
  tasksExported   = $exportedTasks
  copiedFiles     = $copied
  skippedEntries  = $skipped
}
$manifestPath = Join-Path $OutRoot 'MANIFEST.json'
$manifest | ConvertTo-Json -Depth 6 | Set-Content -Path $manifestPath -Encoding UTF8

Write-Output "BACKUP_OK: $OutRoot"
Write-Output "FILES_COPIED=$($copied.Count) TASKS_EXPORTED=$($exportedTasks.Count) SKIPPED=$($skipped.Count) FLAGGED_SECRETS_SKIPPED=$($flaggedSecrets.Count)"
Write-Output "MANIFEST=$manifestPath"
