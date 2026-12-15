@echo off
setlocal enabledelayedexpansion

title Void Sovereign - Windows Installer Builder
cd /d "%~dp0"

echo ============================================================
echo   VOID SOVEREIGN - Compilador de Instalador Windows (.exe)
echo ============================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js no esta instalado o no se encuentra en PATH.
    echo Descarga e instala Node.js 22 LTS desde: https://nodejs.org/
    pause
    exit /b 1
)

echo [1/3] Instalando dependencias (npm install)...
call npm install
if errorlevel 1 (
    echo [ERROR] Fallo npm install.
    pause
    exit /b 1
)

echo.
echo [2/3] Ejecutando suite de pruebas (npm test)...
call npm test
if errorlevel 1 (
    echo [ERROR] Fallaron las pruebas unitarias. Compilacion cancelada.
    pause
    exit /b 1
)

echo.
echo [3/3] Generando instalador y paquete portable de Windows (npm run dist:win)...
call npm run dist:win
if errorlevel 1 (
    echo [ERROR] Fallo la generacion del paquete Windows.
    pause
    exit /b 1
)

echo.
echo ============================================================
echo   COMPILACION COMPLETADA CON EXITO
echo ============================================================
echo Archivos generados en: %CD%\release\
echo.
for %%f in ("release\*.exe" "release\*.zip") do (
    echo   -^> %CD%\%%f
)
echo.
pause
endlocal
