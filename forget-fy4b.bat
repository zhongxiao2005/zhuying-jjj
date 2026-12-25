@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "PYTHONUTF8=1"
if not exist ".venv\Scripts\python.exe" (
  echo Please run start.bat first.
  pause
  exit /b 1
)
choice /C YN /N /M "Forget saved Zhuying FY4B credentials on this PC? [Y/N] "
if errorlevel 2 exit /b
if not errorlevel 1 exit /b
".venv\Scripts\python.exe" scripts\fy_observations.py forget
pause
