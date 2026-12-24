@echo off
cd /d "%~dp0"
title Packing Video Station
echo ====================================================
echo   PACKING VIDEO STATION (Windows)
echo ====================================================

if not exist "node_modules" (
  echo Dang cai dat thu vien lan dau...
  call npm.cmd install
)

start "" cmd /c "timeout /t 2 >nul & start http://localhost:3456"
node --no-warnings src/server.js
pause
