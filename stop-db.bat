@echo off
setlocal
cd /d "%~dp0" || exit /b 1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "scripts\portable-db.ps1" stop
exit /b %errorlevel%
