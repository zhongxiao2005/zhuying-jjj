@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "PYTHONUTF8=1"
if not exist ".venv\Scripts\python.exe" (
  echo Please run start.bat first.
  pause
  exit /b 1
)
".venv\Scripts\python.exe" scripts\fy_observations.py configure
if errorlevel 1 pause
