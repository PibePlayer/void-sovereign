@echo off
setlocal enabledelayedexpansion

title Void Sovereign - Launcher (Windows)
cd /d "%~dp0"

echo ============================================================
echo   VOID SOVEREIGN - Desktop Launcher (Windows)
echo ============================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js no esta instalado o no se encuentra en PATH.
    echo Descarga e instala Node.js 22 LTS desde: https://nodejs.org/
    echo.
    pause
    exit /b 1
)

for /f "tokens=*" %%v in ('node -v') do set NODE_VER=%%v
echo [OK] Node.js detectado: %NODE_VER%

if not exist "node_modules" (
    echo.
    echo [INFO] Instalando dependencias por primera vez ^(npm install^)...
    call npm install
    if errorlevel 1 (
        echo [ERROR] Fallo npm install. Revisa tu conexion a internet.
        pause
        exit /b 1
    )
)

call :ensure_electron

echo.
echo [INFO] Compilando e iniciando Void Sovereign en ventana de escritorio...
call npm run electron:start
if errorlevel 1 (
    echo.
    echo [AVISO] No se pudo iniciar la ventana Electron.
    echo [INFO] Iniciando modo navegador local en http://localhost:5173 ...
    echo         Abre http://localhost:5173 en tu navegador.
    echo.
    call npm run dev
)

endlocal
exit /b 0

:ensure_electron
if not exist "node_modules\electron\install.js" exit /b 0
if exist "node_modules\electron\dist\electron.exe" exit /b 0

echo [INFO] Completando descarga del binario de Electron para Windows...
node "node_modules\electron\install.js"
if exist "node_modules\electron\dist\electron.exe" exit /b 0

echo [INFO] Extrayendo binario de Electron desde cache local...
if not exist "node_modules\electron\dist" mkdir "node_modules\electron\dist"
for /f "tokens=*" %%v in ('node -p "require('./node_modules/electron/package.json').version"') do set ELECTRON_VER=%%v
for /r "%LOCALAPPDATA%\electron\Cache" %%z in (electron-v%ELECTRON_VER%-win32-*.zip) do (
    if exist "%%z" (
        tar -xf "%%z" -C "node_modules\electron\dist"
        if exist "node_modules\electron\dist\electron.exe" (
            <nul set /p "=electron.exe">"node_modules\electron\path.txt"
            exit /b 0
        )
    )
)
exit /b 0
