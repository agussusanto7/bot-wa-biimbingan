$ErrorActionPreference = 'Continue'
$taskName = 'BotWaBimbinganAutoStart'
$startupLinkPath = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\BotWaBimbinganAutoStart.lnk'

$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
  Write-Host "[OK] Task Scheduler '$taskName' dihapus."
} else {
  Write-Host "[INFO] Task Scheduler '$taskName' tidak ditemukan."
}

if (Test-Path $startupLinkPath) {
  Remove-Item $startupLinkPath -Force
  Write-Host "[OK] Shortcut Startup Folder dihapus."
}
