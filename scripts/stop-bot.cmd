@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command ^
  "$root = Split-Path -Parent '%~dp0'.TrimEnd('\');" ^
  "$bootTime = try { (Get-CimInstance Win32_OperatingSystem -ErrorAction Stop).LastBootUpTime } catch { (Get-Date).AddMilliseconds(-[Environment]::TickCount) };" ^
  "$stopped = $false; $needAdmin = $false;" ^
  "$targets = @(@{ File = 'data\watcher.pid'; Match = 'powershell|pwsh' }, @{ File = 'data\bot.pid'; Match = '^node$' });" ^
  "foreach ($t in $targets) {" ^
  "  $p = Join-Path $root $t.File;" ^
  "  if (Test-Path $p) {" ^
  "    $fi = Get-Item $p -ErrorAction SilentlyContinue;" ^
  "    $pidVal = 0;" ^
  "    [int]::TryParse((Get-Content $p -Raw -ErrorAction SilentlyContinue).Trim(), [ref]$pidVal) | Out-Null;" ^
  "    $gp = if ($pidVal -gt 0 -and $fi -and $fi.LastWriteTime -ge $bootTime.AddSeconds(-5)) { Get-Process -Id $pidVal -ErrorAction SilentlyContinue } else { $null };" ^
  "    if ($gp -and $gp.ProcessName -match $t.Match) {" ^
  "      try {" ^
  "        Stop-Process -Id $pidVal -Force -ErrorAction Stop;" ^
  "        Write-Host ('[OK] Menghentikan ' + $t.File + ' (PID ' + $pidVal + ')');" ^
  "        $stopped = $true;" ^
  "        Remove-Item $p -Force -ErrorAction SilentlyContinue;" ^
  "      } catch {" ^
  "        Write-Warning ('[PERLU ADMIN] Gagal menghentikan ' + $t.File + ' (PID ' + $pidVal + '): ' + $_.Exception.Message);" ^
  "        $needAdmin = $true;" ^
  "      }" ^
  "    } else {" ^
  "      Remove-Item $p -Force -ErrorAction SilentlyContinue;" ^
  "    }" ^
  "  }" ^
  "}" ^
  "Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'src[\\/]index\.js' } | ForEach-Object {" ^
  "  Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue;" ^
  "  Write-Host ('[OK] Menghentikan proses bot WA (PID ' + $_.ProcessId + ')');" ^
  "  $stopped = $true;" ^
  "};" ^
  "if ($needAdmin) { Write-Host 'Tip: Klik kanan scripts\stop-bot.cmd -> Run as administrator untuk mematikan bot mode AtStartup (Session 0).' }" ^
  "elseif (-not $stopped) { Write-Host '[INFO] Tidak ada proses bot WA yang sedang berjalan.' }"
