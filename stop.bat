@echo off
setlocal
cd /d "%~dp0" || exit /b 1
if /i "%BROWSER%"=="none" goto silent
powershell.exe -NoProfile -NonInteractive -Command "$i=New-Object Diagnostics.ProcessStartInfo; $i.FileName='powershell.exe'; $i.UseShellExecute=$false; $i.CreateNoWindow=$true; $i.Arguments='-NoProfile -STA -ExecutionPolicy Bypass -File scripts\control.ps1 -StopOnly'; [Diagnostics.Process]::Start($i) | Out-Null"
exit /b %errorlevel%
:silent
powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File scripts\control.ps1 -StopOnly
exit /b %errorlevel%
