@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command ^
  "$root = Split-Path -Parent '%~dp0'.TrimEnd('\');" ^
  "$bootTime = try { (Get-CimInstance Win32_OperatingSystem -ErrorAction Stop).LastBootUpTime } catch { (Get-Date).AddMilliseconds(-[Environment]::TickCount) };" ^
  "$found = @();" ^
  "$botPidFile = Join-Path $root 'data\bot.pid';" ^
  "if (Test-Path $botPidFile) {" ^
  "  $bf = Get-Item $botPidFile;" ^
  "  $pidVal = 0;" ^
  "  [int]::TryParse((Get-Content $botPidFile -Raw).Trim(), [ref]$pidVal) | Out-Null;" ^
  "  if ($pidVal -gt 0 -and $bf.LastWriteTime -ge $bootTime.AddSeconds(-5)) {" ^
  "    $gp = Get-Process -Id $pidVal -ErrorAction SilentlyContinue;" ^
  "    if ($gp -and $gp.ProcessName -eq 'node') { $found += [pscustomobject]@{ Pid = $gp.Id; Source = 'data\bot.pid' } }" ^
  "  }" ^
  "}" ^
  "$wmi = Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'src[\\/]index\.js' };" ^
  "foreach ($p in $wmi) {" ^
  "  if (-not ($found | Where-Object { $_.Pid -eq $p.ProcessId })) { $found += [pscustomobject]@{ Pid = $p.ProcessId; Source = 'terminal' } }" ^
  "}" ^
  "if ($found.Count -gt 0) {" ^
  "  foreach ($f in $found) { Write-Host ('[RUNNING] Bot WA AKTIF di background! PID ' + $f.Pid + ' (' + $f.Source + ')') }" ^
  "} else {" ^
  "  Write-Host '[STOPPED] Bot WA sedang TIDAK berjalan.'" ^
  "}" ^
  "$watcherFile = Join-Path $root 'data\watcher.pid';" ^
  "if (Test-Path $watcherFile) {" ^
  "  $wf = Get-Item $watcherFile;" ^
  "  $wPid = 0;" ^
  "  [int]::TryParse((Get-Content $watcherFile -Raw).Trim(), [ref]$wPid) | Out-Null;" ^
  "  if ($wPid -gt 0 -and $wf.LastWriteTime -ge $bootTime.AddSeconds(-5)) {" ^
  "    $wp = Get-Process -Id $wPid -ErrorAction SilentlyContinue;" ^
  "    if ($wp -and $wp.ProcessName -match 'powershell|pwsh') { Write-Host ('[WATCHER] Auto-restart watcher AKTIF (PID ' + $wPid + ')') }" ^
  "  }" ^
  "}" ^
  "$task = Get-ScheduledTask -TaskName 'BotWaBimbinganAutoStart' -ErrorAction SilentlyContinue;" ^
  "if ($task) { Write-Host ('[AUTOSTART] Task Scheduler: ' + $task.State + ' (' + $task.TaskName + ')') } else { Write-Host '[AUTOSTART] Task Scheduler belum terpasang.' }" ^
  "$log = Join-Path $root 'logs\autostart.log';" ^
  "if (Test-Path $log) { Write-Host '--- 5 baris terakhir logs\autostart.log ---'; Get-Content $log -Tail 5 }" ^
  "$out = Join-Path $root 'logs\bot-stdout.log';" ^
  "if (Test-Path $out) { Write-Host '--- 6 baris terakhir logs\bot-stdout.log ---'; Get-Content $out -Tail 6 }"
