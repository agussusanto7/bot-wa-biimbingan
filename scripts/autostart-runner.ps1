param(
  [int]$BootDelaySeconds = 15,
  [int]$MaxNetworkWaitSeconds = 90
)

$ErrorActionPreference = 'Continue'
$projectRoot = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $projectRoot 'data'
$logsDir = Join-Path $projectRoot 'logs'
$watcherPidPath = Join-Path $dataDir 'watcher.pid'
$botPidPath = Join-Path $dataDir 'bot.pid'
$runnerLog = Join-Path $logsDir 'autostart.log'

if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Path $dataDir -Force | Out-Null }
if (-not (Test-Path $logsDir)) { New-Item -ItemType Directory -Path $logsDir -Force | Out-Null }

function Write-RunnerLog([string]$msg) {
  $ts = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  Add-Content -Path $runnerLog -Value "[$ts] [RUNNER] $msg" -Encoding UTF8
}

function Trim-LogIfLarge {
  if (Test-Path $runnerLog) {
    $info = Get-Item $runnerLog
    if ($info.Length -gt 5MB) {
      $tail = Get-Content $runnerLog -Tail 2000
      Set-Content -Path $runnerLog -Value $tail -Encoding UTF8
    }
  }
}

function Get-SystemBootTime {
  try {
    return (Get-CimInstance Win32_OperatingSystem -ErrorAction Stop).LastBootUpTime
  } catch {
    return (Get-Date).AddMilliseconds(-[Environment]::TickCount)
  }
}

# 1) Proteksi anti-dobel level Kernel Windows (Named Mutex) — 100% kebal bug PID reuse setelah mati lampu/reboot!
$mutexCreated = $false
$watcherMutex = $null
try {
  $watcherMutex = New-Object System.Threading.Mutex($true, 'Global\BotWaBimbinganAutoStartWatcher', [ref]$mutexCreated)
} catch [System.UnauthorizedAccessException] {
  # Mutex Global sudah dibuat oleh instance watcher lain (mis. sesi Admin/Session 0)
  $mutexCreated = $false
} catch {
  $watcherMutex = New-Object System.Threading.Mutex($true, 'Local\BotWaBimbinganAutoStartWatcher', [ref]$mutexCreated)
}

if (-not $mutexCreated) {
  Write-RunnerLog 'Watcher aktif lain terdeteksi (Kernel Mutex). Membatalkan start ganda.'
  if ($watcherMutex) { $watcherMutex.Dispose() }
  exit 0
}

# 2) Cek juga apakah proses node bot sudah berjalan secara manual di boot saat ini (bukan PID basi bekas mati lampu!)
$bootTime = Get-SystemBootTime
if (Test-Path $botPidPath) {
  $botFile = Get-Item $botPidPath -ErrorAction SilentlyContinue
  $oldBotPid = 0
  [int]::TryParse((Get-Content $botPidPath -Raw -ErrorAction SilentlyContinue).Trim(), [ref]$oldBotPid) | Out-Null
  if ($oldBotPid -gt 0 -and $botFile -and $botFile.LastWriteTime -ge $bootTime.AddSeconds(-5)) {
    $existingBot = Get-Process -Id $oldBotPid -ErrorAction SilentlyContinue
    if ($existingBot -and $existingBot.ProcessName -eq 'node') {
      Write-RunnerLog "Bot WA sudah berjalan (node PID $oldBotPid). Tidak menjalankan instance kedua."
      try { $watcherMutex.ReleaseMutex() } catch {}
      $watcherMutex.Dispose()
      exit 0
    }
  } else {
    Write-RunnerLog "Membersihkan bot.pid basi dari sebelum reboot (PID $oldBotPid)."
    Remove-Item $botPidPath -Force -ErrorAction SilentlyContinue
  }
}

Set-Content -Path $watcherPidPath -Value $PID -Encoding ASCII
Set-Location $projectRoot

# Cari executable Node.js secara otomatis (user install maupun system install)
$nodeCandidates = @(
  (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),
  (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
  'C:\Program Files\nodejs\node.exe'
)
$nodeExe = $null
foreach ($c in $nodeCandidates) {
  if ($c -and (Test-Path $c)) { $nodeExe = $c; break }
}
if (-not $nodeExe) {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { $nodeExe = $cmd.Source }
}
if (-not $nodeExe) {
  Write-RunnerLog 'ERROR: node.exe tidak ditemukan! Pastikan Node.js sudah terinstall.'
  Remove-Item $watcherPidPath -Force -ErrorAction SilentlyContinue
  try { $watcherMutex.ReleaseMutex() } catch {}
  $watcherMutex.Dispose()
  exit 1
}

try {
  Trim-LogIfLarge
  Write-RunnerLog "=== AUTOSTART WATCHER DIMULAI (PID $PID) | Node: $nodeExe ==="

  if ($BootDelaySeconds -gt 0) {
    Write-RunnerLog "Menunggu jeda booting ${BootDelaySeconds} detik..."
    Start-Sleep -Seconds $BootDelaySeconds
  }

  # Tunggu koneksi internet / Wi-Fi siap setelah laptop menyala
  $waited = 0
  $networkReady = $false
  while ($waited -lt $MaxNetworkWaitSeconds) {
    try {
      [System.Net.Dns]::GetHostAddresses('web.whatsapp.com') | Out-Null
      Write-RunnerLog 'Koneksi internet & DNS web.whatsapp.com siap.'
      $networkReady = $true
      break
    } catch {
      Start-Sleep -Seconds 3
      $waited += 3
    }
  }
  if (-not $networkReady) {
    Write-RunnerLog "DNS web.whatsapp.com belum siap setelah ${MaxNetworkWaitSeconds}s; tetap menjalankan bot agar auto-reconnect aktif saat Wi-Fi menyambung."
  }

  $consecutiveFastCrashes = 0
  while ($true) {
    Trim-LogIfLarge
    $startedAt = Get-Date
    Write-RunnerLog 'Menjalankan bot WA (node src/index.js)...'

    $proc = Start-Process -FilePath $nodeExe `
      -ArgumentList 'src/index.js' `
      -WorkingDirectory $projectRoot `
      -NoNewWindow `
      -PassThru `
      -RedirectStandardOutput (Join-Path $logsDir 'bot-stdout.log') `
      -RedirectStandardError (Join-Path $logsDir 'bot-stderr.log')

    $proc.WaitForExit()
    $exitCode = $proc.ExitCode
    $ranSec = [math]::Round(((Get-Date) - $startedAt).TotalSeconds, 1)
    Write-RunnerLog "Bot berhenti dengan exitCode=$exitCode setelah ${ranSec}s."

    # Exit 0 = stop manual bersih, Exit 42 = sudah ada instance lain jalan -> berhenti tanpa loop!
    if ($exitCode -eq 0 -or $exitCode -eq 42) {
      Write-RunnerLog 'Berhenti bersih (tanpa auto-restart).'
      break
    }

    if ($ranSec -lt 20) {
      $consecutiveFastCrashes++
    } else {
      $consecutiveFastCrashes = 0
    }

    $backoffSec = [math]::Min(60, 8 * [math]::Max(1, $consecutiveFastCrashes))
    Write-RunnerLog "Bot crash tak terduga. Mencoba menyalakan ulang dalam ${backoffSec} detik..."
    Start-Sleep -Seconds $backoffSec
  }
} finally {
  if (Test-Path $watcherPidPath) {
    $cur = (Get-Content $watcherPidPath -Raw -ErrorAction SilentlyContinue).Trim()
    if ($cur -eq "$PID") {
      Remove-Item $watcherPidPath -Force -ErrorAction SilentlyContinue
    }
  }
  if ($watcherMutex) {
    try { $watcherMutex.ReleaseMutex() } catch {}
    $watcherMutex.Dispose()
  }
}
