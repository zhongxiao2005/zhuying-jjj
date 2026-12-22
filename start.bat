@echo off
setlocal
cd /d "%~dp0" || exit /b 1
call start-backend.bat from-launcher
set "BACKEND_RESULT=%errorlevel%"
if not "%BACKEND_RESULT%"=="0" echo Backend unavailable. Trying the map in offline mode.
call start-frontend.bat
if errorlevel 1 exit /b 1
exit /b %BACKEND_RESULT%
