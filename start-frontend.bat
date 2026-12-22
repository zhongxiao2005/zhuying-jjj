@echo off
setlocal
cd /d "%~dp0frontend" || goto failed
set "APP_URL=http://127.0.0.1:5173/"
rem 0 = free, 10 = this project, anything else = unavailable or another service.
node.exe ..\scripts\wait-frontend.cjs check
if "%errorlevel%"=="10" goto verify
if errorlevel 1 goto failed
if not exist node_modules\.bin\vite.cmd (
  call npm.cmd ci --no-audit --no-fund
  if errorlevel 1 goto failed
)
rem Keep Vite in its own console so closing the launcher does not stop it.
start "WEBGIS - 5173 - Ctrl+C to stop" /min "%ComSpec%" /d /c "npm.cmd run dev"
if errorlevel 1 goto failed
:verify
node.exe ..\scripts\wait-frontend.cjs wait
if errorlevel 1 goto failed
if /i not "%BROWSER%"=="none" start "" "%APP_URL%"
exit /b 0
:failed
echo Unable to start. Check Node.js, npm and port 5173.
pause
exit /b 1
