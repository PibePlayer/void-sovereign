@echo off
setlocal EnableExtensions
title Void Sovereign - Host para Android / Mobile
cd /d "%~dp0"

echo ====================================================================
echo   VOID SOVEREIGN — TESTEAR EN ANDROID (WI-FI LAN / USB ADB / QR)
echo ====================================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] No se encontro Node.js en el PATH.
  echo Instala Node.js LTS desde https://nodejs.org/ y vuelve a intentarlo.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [1/2] Instalando dependencias...
  call npm install
  if errorlevel 1 (
    echo [ERROR] Fallo npm install.
    pause
    exit /b 1
  )
)

echo [2/2] Levantando servidor optimizado con QR para Android...
echo       (Si Windows Firewall pregunta, permite acceso en Redes Privadas)
echo.

if /I "%~1"=="--dev" (
  node scripts\serve-mobile.mjs --dev --adb
) else (
  node scripts\serve-mobile.mjs --adb %*
)

if errorlevel 1 (
  echo.
  echo [ERROR] El servidor termino con error.
  pause
)
