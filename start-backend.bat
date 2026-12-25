@echo off
setlocal
cd /d "%~dp0" || exit /b 1
rem Only use this project's portable database.
set "DATABASE_URL="
set "PYTHONUTF8=1"
set "PY=.venv\Scripts\python.exe"
if not exist "%PY%" (
  python.exe -m venv .venv
  if errorlevel 1 goto failed
)
call start-db.bat
if errorlevel 1 goto failed
"%PY%" scripts\backend.py check
set "RESULT=%errorlevel%"
if "%RESULT%"=="10" exit /b 0
set "API_PORT="
if "%RESULT%"=="0" set "API_PORT=8000"
if "%RESULT%"=="11" set "API_PORT=8001"
if "%RESULT%"=="12" set "API_PORT=8002"
if "%RESULT%"=="13" set "API_PORT=8003"
if not defined API_PORT goto failed
"%PY%" backend\seed.py
if errorlevel 1 goto failed
"%PY%" scripts\backend_guard.py start
if errorlevel 1 goto failed
echo Backend is running in the background. Use stop-backend.bat to stop this project's managed API.
exit /b 0
:failed
echo Backend failed to start. Check Python 3.13, the database and the API port.
if /i not "%~1"=="from-launcher" pause
exit /b 1
