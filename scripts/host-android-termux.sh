#!/usr/bin/env bash
# ============================================================================
# Void Sovereign — Direct Self-Hosting Launcher for Android (Termux)
# Runs 100% natively ON your Android phone with zero PC required!
#
# Quick setup in Termux (from F-Droid or GitHub Releases):
#   pkg update -y && pkg install -y git nodejs-lts
#   git clone https://github.com/PibePlayer/void-sovereign.git
#   cd void-sovereign
#   bash scripts/host-android-termux.sh
# ============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${ROOT_DIR}"

echo "===================================================================="
echo "  VOID SOVEREIGN — HOST DIRECTO EN ANDROID (TERMUX)"
echo "===================================================================="

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "[ERROR] Node.js y npm no están instalados en Termux."
  echo "Ejecuta primero:"
  echo "  pkg update -y && pkg install -y nodejs-lts"
  exit 1
fi

echo "[1/3] Node.js $(node -v) | npm $(npm -v)"

# Crucial on ARM64 Android: never try to download Windows/Linux Electron binaries!
export ELECTRON_SKIP_BINARY_DOWNLOAD=1
export npm_config_audit=false
export npm_config_fund=false

if [ ! -d "node_modules" ] || [ ! -d "node_modules/vite" ]; then
  echo "[2/3] Instalando dependencias web en Android (omitiendo binarios Electron)..."
  npm install --no-audit --no-fund
else
  echo "[2/3] Dependencias ya instaladas (node_modules listo)."
fi

echo "[3/3] Iniciando servidor local + PWA móvil..."
exec node scripts/serve-mobile.mjs --open "$@"
