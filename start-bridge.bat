@echo off
chcp 65001 >nul
title SMC MT5 Bridge
cd /d "%~dp0"
REM Node.js portabel (tanpa instalasi): bila ada folder "node" berisi node.exe di samping file ini, pakai itu.
if exist "%~dp0node\node.exe" set "PATH=%~dp0node;%PATH%"

where node >nul 2>nul
if errorlevel 1 (
  echo [GAGAL] Node.js belum terpasang. Pasang dari https://nodejs.org ^(pilih LTS^) lalu jalankan file ini lagi.
  start https://nodejs.org
  pause
  exit /b 1
)

if not exist "mt5-bridge.js" (
  echo [GAGAL] mt5-bridge.js tidak ada di folder ini: %~dp0
  pause
  exit /b 1
)

if not defined PORT set PORT=8765
REM Akses dari HP lewat Wi-Fi: jalankan "start-bridge.bat hp" (atau klik start-bridge-hp.bat).
REM Atau hapus REM di baris berikut agar selalu mode HP:
REM set HOST=0.0.0.0
if /i "%~1"=="hp" set HOST=0.0.0.0
if defined HOST echo [INFO] Mode LAN aktif ^(HOST=%HOST%^). Dari HP buka alamat http://192.168.x.x:%PORT%/?k=... yang dicetak bridge. Izinkan Node.js di Windows Firewall bila diminta.

REM Buka aplikasi otomatis di PC ini ^(sekali saja, bukan tiap restart^). Butuh index.html di folder yang sama.
if exist "index.html" (
  start "" cmd /c "timeout /t 3 /nobreak >nul & start http://127.0.0.1:%PORT%/"
) else (
  echo [INFO] index.html tidak ada di folder ini, jadi aplikasi tidak dibuka otomatis. Buka dari hosting Anda.
)

:loop
echo.
echo === SMC MT5 Bridge  ^(%DATE% %TIME%^) ===
node mt5-bridge.js
set EC=%errorlevel%
if "%EC%"=="98" (
  echo.
  echo [BERHENTI] Port %PORT% dipakai program lain. Tutup bridge lama lalu jalankan ulang.
  pause
  exit /b 98
)
if "%EC%"=="97" (
  echo.
  echo [BERHENTI] Port/host tidak diizinkan. Ubah PORT atau HOST di file ini.
  pause
  exit /b 97
)
echo.
echo [!] Bridge berhenti ^(kode %EC%^). Mulai ulang otomatis dalam 3 detik. Tutup jendela ini untuk berhenti.
timeout /t 3 /nobreak >nul
goto loop