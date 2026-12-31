@echo off
REM Klik kanan file ini -> "Run as administrator" untuk memasang auto-start SEBELUM login Windows (At Startup).
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-autostart.ps1" -AtBoot
echo.
pause
