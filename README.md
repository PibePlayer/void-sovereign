# Void Sovereign

**Void Sovereign** es un juego de estrategia espacial 4X por turnos simultáneos (*WEGO*) para **Windows**, diseñado como sucesor espiritual 1:1 en mecánicas de *Galactic Reign* (2013), pero con **generación cinematográfica 3D 100% local a 60 FPS** (sin servidores de renderizado en la nube), escáner táctico interactivo (**Battle Scan**) y exportación directa de batallas en video `.webm`.

---

## Mecánicas Principales

- **Turnos simultáneos (WEGO):** Ambos jugadores planifican movimientos, colonizaciones, bombardeos, investigación y refuerzos en secreto. Al enviar ambos turnos, las órdenes se ejecutan en paralelo con detección de **colisiones frontales en ruta** (A→B vs B→A) y combates en planetas disputados.
- **Límite estricto de 4 flotas:** Cada imperio comanda un máximo de 4 flotas independientes (no se pueden dividir ni transferir naves entre flotas). Si una flota es destruida, entra en enfriamiento de reaparición en una colonia aliada.
- **Economía sin acumulación (*Non-Banking*):** Los créditos se calculan cada turno según tus colonias y bonificaciones por controlar **Sectores completos**. Los créditos no gastados se pierden al cerrar el turno, incentivando decisiones tácticas constantes.
- **Victoria por 25 Puntos de Victoria (VP):** Mantener al menos una flota en órbita sobre un **Planeta Artefacto** otorga `+1 VP` por turno (sin necesidad de colonizarlo). También puedes ganar eliminando todas las colonias y flotas enemigas.
- **Árbol tecnológico horizontal y matriz de contraataques:** No existen mejoras lineales simples; cada tecnología habilita herramientas de contraataque en 1 turno:
  - *Flak Battery* (detonación de área anti-drones y cazas *Strikers*).
  - *Dispersion Matrix* (limita el daño máximo por impacto, neutralizando *Heavy Torpedoes*, *Rail Artillery* y *Beam Lance*).
  - *Cloaking Device* (invisibilidad a largo alcance para flanquear artillería).
  - *Point Defense* (intercepción de torpedos y drones).
  - *Hack Suite* (pulsos EMP que interrumpen escudos y disparo enemigo).
- **3 Facciones Asimétricas:**
  - **Vaelori Ascendancy:** Escudos avanzados, rayos *Beam Lance*, matriz de dispersión y estética dorada/marfil.
  - **Ironclad Directorate:** Cascos acorazados, artillería *Rail*, torpedos pesados, defensa puntual y acero industrial.
  - **Klyx Hive:** Enjambres masivos de drones autónomos desde naves *Factory*, arcos disruptores y caparazón orgánico.
- **Cine 3D local a 60 FPS + Battle Scan + Exportación `.webm`:**
  - Simulación determinista por semilla (`Mulberry32`) con director de cámara cinematográfico en 3 actos y cámara lenta automática en destrucciones de naves capitales.
  - **Battle Scan:** Pausa o inspecciona cualquier batalla en tiempo real con cámara libre, superposición táctica de objetivos, vida/escudos, daño infligido y bajas por nave.
  - **Exportación `.webm`:** Graba el combate directamente desde el motor WebGL y guárdalo en tu disco de Windows.
- **Audio Procedural Independiente:** Sintetizador Web Audio sin dependencias externas, banda sonora espacial adaptativa (`menu` / `strategy` / `battle`) y controles separados de volumen **Master**, **Música** y **SFX** con limitador de polifonía.
- **Academia (12 Desafíos) e IA Táctica:** Aprende la matriz de contraataques con calificación de 1 a 3 estrellas o enfréntate a una IA que analiza la inteligencia de combates previos para diseñar flotas de respuesta.

---

## Requisitos en Windows

- **Windows 10 / 11 (64-bit)** con GPU compatible con WebGL.
- **Node.js 22 LTS** (solo necesario si ejecutas o compilas desde código fuente; no requerido para el instalador `.exe`).

---

## Ejecución Rápida en Windows

### Opción 1: Lanzador automático (recomendado)
Haz doble clic en **`run-windows.bat`** o ejecútalo desde la terminal:

```bat
run-windows.bat
```

El script verifica Node.js, instala dependencias si faltan, prepara Electron y abre **Void Sovereign** en una ventana nativa de escritorio (`F11` alterna pantalla completa). Si Electron no puede iniciar, abre automáticamente el modo navegador en `http://localhost:5173`.

### Opción 2: Comandos manuales

```bash
npm install
npm run electron:start   # Compila y abre la app de escritorio Electron
```

Para desarrollo con recarga en caliente:

```bash
npm run electron:dev     # Vite + ventana Electron en vivo
# o solo navegador:
npm run dev
```

---

## Compilar Instalador de Windows (`.exe` y `.zip`)

### Localmente en Windows
Ejecuta **`build-windows.bat`** (instala dependencias, corre `npm test` y empaqueta con `electron-builder`):

```bat
build-windows.bat
```

O manualmente:

```bash
npm install
npm test
npm run dist:win
```

Los instaladores generados aparecerán en la carpeta `release\`:
- `release\VoidSovereign-0.1.0-win-x64.exe` (instalador NSIS)
- `release\VoidSovereign-0.1.0-win-x64.zip` (versión portable)

### Compilación automática con GitHub Actions
El repositorio incluye `.github/workflows/build-windows.yml`, que se ejecuta automáticamente en cada `push` a `main`, etiqueta `v*` o ejecución manual (`workflow_dispatch`) sobre `windows-latest`:
1. Instala dependencias con `npm ci`.
2. Ejecuta `npm test` y `npm run build`.
3. Genera los paquetes con `npx electron-builder --win --publish never`.
4. Publica `release/*.exe` y `release/*.zip` como artefacto descargable **`void-sovereign-windows`**.

---

## Testear en Android y Compatibilidad Mobile (Host Directo, QR / Wi-Fi / USB y PWA)

Void Sovereign cuenta con **compatibilidad completa para dispositivos móviles y Android** (controles multi-touch 3D con órbita de 1 dedo y zoom/paneo de 2 dedos, mapa galáctico táctil con pestañas inferiores y pinch-zoom, Battle Scan con hoja deslizable, botón de pantalla completa horizontal, calidad/DPR adaptativos para GPUs móviles y soporte **PWA instalable**).

### Opción 1: Hostear DIRECTAMENTE en tu Android (sin PC, usando Termux)
Puedes clonar, compilar y hostear el juego localmente dentro del propio celular Android usando **Termux** (instalado desde F-Droid o GitHub Releases):

```bash
pkg update -y && pkg install -y git nodejs-lts
git clone https://github.com/PibePlayer/void-sovereign.git
cd void-sovereign
bash scripts/host-android-termux.sh
```

- El script exporta automáticamente `ELECTRON_SKIP_BINARY_DOWNLOAD=1` para instalar solo las dependencias web en ARM64 sin descargar binarios de escritorio.
- Compila la versión optimizada (`dist/`), levanta el servidor HTTP local con compresión gzip en `http://127.0.0.1:4173` (y en tu red Wi-Fi LAN con código QR) y abre Chrome automáticamente.
- En **Chrome Android**, abre el menú **`⋮` → "Instalar aplicación" / "Agregar a pantalla principal"** para ejecutar **Void Sovereign** a pantalla completa como app nativa (con caché offline mediante Service Worker).

### Opción 2: Hostear desde tu PC Windows para probar en Android (Wi-Fi QR o Cable USB)
Haz doble clic en **`host-mobile.bat`** (o ejecuta `npm run host:android` / `npm run host:mobile` en terminal):

```bat
host-mobile.bat          :: Sirve versión optimizada de producción + QR en terminal + ADB USB
host-mobile.bat --dev    :: Modo desarrollo en vivo (Vite HMR) accesible desde Android
```

- **Por Wi-Fi:** Escanea el **código QR** que aparece en la terminal con la cámara de tu Android (asegúrate de estar en la misma red Wi-Fi y permitir Node.js en redes privadas del Firewall de Windows).
- **Por cable USB (sin Wi-Fi ni Firewall):** Con depuración USB activa, `host-mobile.bat` ejecuta automáticamente `adb reverse tcp:4173 tcp:4173` para que puedas abrir `http://localhost:4173` directo en Chrome del celular.

---

## Multijugador Asíncrono LAN / Online (`server:async`)

Void Sovereign incluye un servidor WebSocket ligero en Node.js (`server/async-server.ts`) para partidas 1v1 asíncronas entre dos PCs con Windows en red local o Internet:

```bash
npm run server:async
```

Por defecto escucha en el puerto **`8787`** (`ws://0.0.0.0:8787`) e imprime las direcciones IP de tu red LAN. Puedes personalizar el puerto con la variable `PORT`:

```bat
set PORT=9000
npm run server:async
```

### Flujo de mensajes WebSocket
1. **Jugador 1 crea sala:** `{ "type": "CREATE_MATCH", "mapId": "twin_crucible", "playerName": "Cmdr 1", "factionId": "vaelori" }` → recibe `MATCH_CREATED` con `roomCode`.
2. **Jugador 2 se une:** `{ "type": "JOIN_MATCH", "roomCode": "XXXXXX", "playerName": "Cmdr 2", "factionId": "klyx" }` → ambos reciben `MATCH_STARTED` con niebla de guerra aplicada.
3. **Envío simultáneo de turnos:** Cada jugador envía `{ "type": "SUBMIT_TURN", "roomCode": "XXXXXX", "playerId": "p1", "submission": { ... } }`.
4. **Resolución automática:** En cuanto ambos turnos llegan, el servidor ejecuta `resolveTurn(...)` y envía `TURN_RESOLVED` con el nuevo estado y las batallas generadas.
5. **Reconexión asíncrona:** Usa `REJOIN_MATCH` para retomar una partida abierta en cualquier momento.

---

## Pruebas y Verificación

```bash
npm test          # Ejecuta toda la suite de pruebas con Vitest
npm run build     # Verifica TypeScript (tsc --noEmit) y compila el bundle Vite
```
