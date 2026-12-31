param(
  [switch]$AtBoot
)

$ErrorActionPreference = 'Stop'
$taskName = 'BotWaBimbinganAutoStart'
$scriptDir = $PSScriptRoot
$vbsPath = Join-Path $scriptDir 'autostart-hidden.vbs'
$startupDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
$startupLinkPath = Join-Path $startupDir 'BotWaBimbinganAutoStart.lnk'

if (-not (Test-Path $vbsPath)) {
  Write-Error "File tidak ditemukan: $vbsPath"
  exit 1
}

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)

if ($AtBoot -and -not $isAdmin) {
  Write-Error 'Mode -AtBoot (jalan sebelum login Windows) membutuhkan Run as Administrator. Klik kanan scripts\install-autostart-boot-admin.cmd -> Run as administrator.'
  exit 1
}

# Bersihkan shortcut Startup lama agar tidak dobel dengan Task Scheduler
if (Test-Path $startupLinkPath) {
  Remove-Item $startupLinkPath -Force -ErrorAction SilentlyContinue
}

$taskRegistered = $false
try {
  $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$vbsPath`" 15"
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
    -MultipleInstances IgnoreNew

  if ($AtBoot) {
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType S4U -RunLevel Limited
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Auto-start Bot WA Bimbingan & AI Agent saat laptop menyala (sebelum login).' -Force | Out-Null
    Write-Host "[OK] Windows Task Scheduler '$taskName' terpasang (Trigger: AT STARTUP / sebelum login Windows)!"
  } else {
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description 'Auto-start Bot WA Bimbingan & AI Agent otomatis saat login Windows.' -Force | Out-Null
    Write-Host "[OK] Windows Task Scheduler '$taskName' terpasang (Trigger: AT LOGON user $env:USERNAME)!"
  }
  $taskRegistered = $true
} catch {
  Write-Warning "Task Scheduler gagal ($($_.Exception.Message)). Memakai fallback Startup Folder Windows..."
}

if (-not $taskRegistered) {
  $ws = New-Object -ComObject WScript.Shell
  $lnk = $ws.CreateShortcut($startupLinkPath)
  $lnk.TargetPath = 'wscript.exe'
  $lnk.Arguments = "`"$vbsPath`" 15"
  $lnk.WorkingDirectory = (Split-Path -Parent $scriptDir)
  $lnk.Description = 'Auto-start Bot WA Bimbingan & AI Agent'
  $lnk.Save()
  Write-Host "[OK] Shortcut auto-start terpasang di Startup Folder: $startupLinkPath"
}
