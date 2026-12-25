@echo off
setlocal
cd /d "%~dp0.." || exit /b 1
set "BROWSER=none"
set "DATABASE_URL="
set "PYTHONUTF8=1"
set "PY=.venv\Scripts\python.exe"
if /i "%~1"=="stop" goto stop
if /i not "%~1"=="start" exit /b 1
call start-backend.bat from-launcher
set "BACKEND_RESULT=%errorlevel%"
call start-frontend.bat from-launcher
if errorlevel 1 exit /b 1
if not "%BACKEND_RESULT%"=="0" exit /b 2
exit /b 0
:stop
set "FAILED=0"
node.exe scripts\frontend-control.cjs stop
if errorlevel 1 set "FAILED=1"
if not exist "%PY%" goto no_python
"%PY%" scripts\backend_guard.py stop
if errorlevel 1 exit /b 1
if exist ".tools\weather\fy4b" (
  "%PY%" scripts\fy_observations.py shutdown
  if errorlevel 1 set "FAILED=1"
)
goto db
:no_python
if exist ".tools\backend\v*.json" exit /b 1
:db
call stop-db.bat
if errorlevel 1 exit /b 1
exit /b %FAILED%
