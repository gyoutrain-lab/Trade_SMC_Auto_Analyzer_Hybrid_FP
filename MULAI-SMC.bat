@echo off
cd /d "%~dp0"
title SMC Launcher
REM Node.js portabel di folder "node" dipakai lebih dulu, sama seperti start-bridge.bat
if exist "%~dp0node\node.exe" set "PATH=%~dp0node;%PATH%"
where node.exe >nul 2>nul
if errorlevel 1 (
  echo Node.js tidak ditemukan. Harus ada file: "%~dp0node\node.exe"
  pause
  exit /b 1
)
node.exe mulai-smc.js %*
if errorlevel 1 pause
