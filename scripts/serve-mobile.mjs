#!/usr/bin/env node
/**
 * Void Sovereign — Direct Android & Mobile Hosting Server + Terminal QR Launcher
 * Zero external npm dependencies; runs identically on Android (Termux), Windows, Linux, and macOS.
 *
 * Usage:
 *   node scripts/serve-mobile.mjs                # Serve built dist/ on 0.0.0.0:4173 (builds if missing)
 *   node scripts/serve-mobile.mjs --dev          # Run Vite HMR dev server on 0.0.0.0:5173
 *   node scripts/serve-mobile.mjs --rebuild      # Force fresh `npm run build` before serving
 *   node scripts/serve-mobile.mjs --port 8080    # Custom port
 *   node scripts/serve-mobile.mjs --adb          # Attempt `adb reverse tcp:<port> tcp:<port>` for USB Android
 *   node scripts/serve-mobile.mjs --open         # Open browser automatically (uses termux-open-url on Android)
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

// ---------------------------------------------------------------------------
// Minimal Pure-JS QR Code Generator (Byte Mode, Error Correction Level L, v1-v6)
// Standard ISO/IEC 18004 — handles URLs up to 134 bytes cleanly in terminal!
// ---------------------------------------------------------------------------
const QR_GF_EXP = new Uint8Array(512);
const QR_GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    QR_GF_EXP[i] = x;
    QR_GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) QR_GF_EXP[i] = QR_GF_EXP[i - 255];
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return QR_GF_EXP[QR_GF_LOG[a] + QR_GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], QR_GF_EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecCount - 1; j++) rem[j] = rem[j + 1];
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return Array.from(rem);
}

// Level L specs for versions 1..6 (single RS block for v1..v5, 2 blocks for v6)
const QR_VERSIONS_L = [
  null,
  { size: 21, dataCodewords: 19, ecPerBlock: 7, blocks: 1, align: [] },
  { size: 25, dataCodewords: 34, ecPerBlock: 10, blocks: 1, align: [6, 18] },
  { size: 29, dataCodewords: 55, ecPerBlock: 15, blocks: 1, align: [6, 22] },
  { size: 33, dataCodewords: 80, ecPerBlock: 20, blocks: 1, align: [6, 26] },
  { size: 37, dataCodewords: 108, ecPerBlock: 26, blocks: 1, align: [6, 30] },
  { size: 41, dataCodewords: 136, ecPerBlock: 18, blocks: 2, align: [6, 34] },
];

function createQrMatrix(text) {
  const bytes = Array.from(Buffer.from(text, 'utf8'));
  let version = 1;
  while (version < QR_VERSIONS_L.length) {
    // 4 bits mode + 8 bits length + data bytes*8 <= dataCodewords*8
    const maxBytes = QR_VERSIONS_L[version].dataCodewords - 2;
    if (bytes.length <= maxBytes) break;
    version++;
  }
  if (version >= QR_VERSIONS_L.length) return null;

  const spec = QR_VERSIONS_L[version];
  const size = spec.size;

  // Encode bits (Byte mode 0100)
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);

  const totalDataBits = spec.dataCodewords * 8;
  pushBits(0, Math.min(4, totalDataBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCw = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    dataCw.push(v);
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (dataCw.length < spec.dataCodewords) {
    dataCw.push(padBytes[padIdx % 2]);
    padIdx++;
  }

  // Split into RS blocks & interleave
  const blockLen = Math.floor(spec.dataCodewords / spec.blocks);
  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < spec.blocks; b++) {
    const slice = dataCw.slice(b * blockLen, (b + 1) * blockLen);
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEcc(slice, spec.ecPerBlock));
  }

  const codewords = [];
  for (let i = 0; i < blockLen; i++) {
    for (let b = 0; b < spec.blocks; b++) codewords.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (let b = 0; b < spec.blocks; b++) codewords.push(ecBlocks[b][i]);
  }

  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  const setModule = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    reserved[r][c] = 1;
  };

  const drawFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inOuter &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setModule(r, c, dark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setModule(6, i, i % 2 === 0);
    setModule(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  for (const ar of spec.align) {
    for (const ac of spec.align) {
      if (reserved[ar][ac]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark =
            Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
          setModule(ar + dr, ac + dc, dark);
        }
      }
    }
  }

  // Reserve format info strips + dark module
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      reserved[8][i] = 1;
      reserved[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = 1;
    reserved[size - 1 - i][8] = 1;
  }
  setModule(size - 8, 8, true);

  // Place data bits (zigzag upward/downward right-to-left) with mask 0 ((r + c) % 2 === 0)
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let i = 0; i < size; i++) {
      const r = upward ? size - 1 - i : i;
      for (let dx = 0; dx < 2; dx++) {
        const c = col - dx;
        if (reserved[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        // Mask pattern 0: (r + c) % 2 === 0
        if ((r + c) % 2 === 0) bit ^= 1;
        modules[r][c] = bit;
      }
    }
    upward = !upward;
  }

  // Format info for Error Correction L (01) + Mask 0 (000) => 15-bit BCH + XOR 0x5412 = 0x77c4
  const fmtBits = 0x77c4;
  for (let i = 0; i < 15; i++) {
    const bit = (fmtBits >>> i) & 1;
    if (i < 6) modules[i][8] = bit;
    else if (i < 8) modules[i + 1][8] = bit;
    else modules[size - 15 + i][8] = bit;

    if (i < 8) modules[8][size - 1 - i] = bit;
    else if (i < 9) modules[8][15 - i] = bit;
    else modules[8][14 - i] = bit;
  }

  return modules;
}

function renderQrTerminal(url) {
  const mat = createQrMatrix(url);
  if (!mat) return null;
  const size = mat.length;
  const quiet = 2;
  const full = size + quiet * 2;
  const isDark = (r, c) => {
    const mr = r - quiet;
    const mc = c - quiet;
    if (mr < 0 || mr >= size || mc < 0 || mc >= size) return false;
    return mat[mr][mc] === 1;
  };

  // Invert dark/light for dark terminals: white border (light = █) and black QR modules (dark = space)
  // Using Unicode half-blocks so QR stays square & compact!
  const lines = [];
  for (let r = 0; r < full; r += 2) {
    let row = '  ';
    for (let c = 0; c < full; c++) {
      const topLight = !isDark(r, c);
      const botLight = r + 1 < full ? !isDark(r + 1, c) : true;
      if (topLight && botLight) row += '█';
      else if (topLight && !botLight) row += '▀';
      else if (!topLight && botLight) row += '▄';
      else row += ' ';
    }
    lines.push(row);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Network & Environment Helpers
// ---------------------------------------------------------------------------
function isTermuxAndroid() {
  return Boolean(
    process.env.TERMUX_VERSION ||
      (process.env.PREFIX && process.env.PREFIX.includes('com.termux')) ||
      process.platform === 'android',
  );
}

function getLanIpv4Addresses() {
  const nets = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      const lower = name.toLowerCase();
      let priority = 2;
      if (/wlan|wi-?fi|en0|eth/.test(lower)) priority = 0;
      else if (/docker|veth|br-|vbox|vmnet|wsl|tailscale|tun|zt/.test(lower)) priority = 4;
      else if (addr.address.startsWith('192.168.') || addr.address.startsWith('10.')) priority = 1;
      candidates.push({ name, address: addr.address, priority });
    }
  }
  candidates.sort((a, b) => a.priority - b.priority);
  return candidates;
}

function tryAdbReverse(port) {
  const res = spawnSync('adb', ['devices'], { encoding: 'utf8', timeout: 3000 });
  if (res.error || res.status !== 0) return { ok: false, reason: 'adb_missing' };
  const lines = (res.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('List of devices') && l.endsWith('\tdevice'));
  if (lines.length === 0) return { ok: false, reason: 'no_device' };

  const rev = spawnSync('adb', ['reverse', `tcp:${port}`, `tcp:${port}`], {
    encoding: 'utf8',
    timeout: 4000,
  });
  if (rev.status === 0) {
    return { ok: true, count: lines.length };
  }
  return { ok: false, reason: rev.stderr?.trim() || 'reverse_failed' };
}

function tryOpenBrowser(url) {
  if (isTermuxAndroid()) {
    const child = spawn('termux-open-url', [url], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
    return;
  }
  if (process.platform === 'win32') {
    const child = spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } else if (process.platform === 'darwin') {
    const child = spawn('open', [url], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } else {
    const child = spawn('xdg-open', [url], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  }
}

function printBanner({ port, mode, lanAddrs, adbStatus }) {
  const android = isTermuxAndroid();
  const primaryLan = lanAddrs[0]?.address ?? null;
  const localUrl = `http://127.0.0.1:${port}`;
  const lanUrl = primaryLan ? `http://${primaryLan}:${port}` : null;
  const qrTarget = lanUrl ?? localUrl;

  console.log('');
  console.log('====================================================================');
  console.log('  VOID SOVEREIGN — SERVIDOR ANDROID / MOBILE');
  console.log('====================================================================');
  console.log(`  Modo       : ${mode === 'dev' ? 'Desarrollo (Vite HMR)' : 'Producción Optimizada (dist/)'}`);
  console.log(`  Entorno    : ${android ? 'Android (Termux — Host Local Directo)' : `${os.platform()} (${os.arch()})`}`);
  console.log(`  Local      : ${localUrl}`);
  if (lanAddrs.length > 0) {
    for (const item of lanAddrs) {
      console.log(`  Red Wi-Fi  : http://${item.address}:${port}  (${item.name})`);
    }
  } else {
    console.log('  Red Wi-Fi  : (sin interfaz LAN detectada; usa Local o USB ADB)');
  }
  if (adbStatus?.ok) {
    console.log(`  USB ADB    : ACTIVO (${adbStatus.count} Android) -> abre http://localhost:${port} en Chrome`);
  }
  console.log('--------------------------------------------------------------------');
  if (android) {
    console.log('  EN ESTE MISMO ANDROID:');
    console.log(`    1. Abre Chrome y entra a: ${localUrl}`);
    console.log('    2. Menú (⋮) -> "Instalar aplicación" / "Agregar a pantalla principal"');
    console.log('       para jugarlo a pantalla completa como app nativa.');
    if (lanUrl) {
      console.log(`    3. Otros celulares en el mismo Wi-Fi pueden entrar a: ${lanUrl}`);
    }
  } else {
    console.log('  CONECTA TU ANDROID:');
    console.log(`    • Por Wi-Fi: escanea el QR de abajo o abre ${qrTarget}`);
    console.log(`    • Por USB  : ejecuta "adb reverse tcp:${port} tcp:${port}" y abre http://localhost:${port}`);
    console.log('    • Tip PWA  : en Chrome Android -> Menú (⋮) -> "Instalar aplicación"');
  }
  console.log('--------------------------------------------------------------------');

  const qr = renderQrTerminal(qrTarget);
  if (qr) {
    console.log(`  QR para abrir ${qrTarget}:`);
    console.log('');
    console.log(qr);
    console.log('');
  }
  console.log('  Presiona Ctrl+C para detener el servidor.');
  console.log('====================================================================');
  console.log('');
}

// ---------------------------------------------------------------------------
// Static Production HTTP Server (Zero dependencies — ideal for Android Termux)
// ---------------------------------------------------------------------------
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg', '.txt']);

function startStaticServer(port, host) {
  const server = http.createServer((req, res) => {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('Method Not Allowed');
      return;
    }

    const reqUrl = (req.url || '/').split('?')[0];
    let decodedPath = '/';
    try {
      decodedPath = decodeURIComponent(reqUrl);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }

    let relPath = decodedPath.replace(/^\/+/, '');
    if (!relPath) relPath = 'index.html';

    let filePath = path.resolve(DIST_DIR, relPath);
    // Strict traversal guard
    if (!filePath.startsWith(DIST_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      const indexCandidate = path.join(filePath, 'index.html');
      if (fs.existsSync(indexCandidate)) {
        filePath = indexCandidate;
      } else {
        filePath = path.join(DIST_DIR, 'index.html');
      }
    }

    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const isImmutable = filePath.includes(`${path.sep}assets${path.sep}`);
    const cacheHeader = isImmutable
      ? 'public, max-age=31536000, immutable'
      : 'no-cache, must-revalidate';

    const headers = {
      'Content-Type': mime,
      'Cache-Control': cacheHeader,
      'X-Content-Type-Options': 'nosniff',
    };

    if (method === 'HEAD') {
      res.writeHead(200, headers);
      res.end();
      return;
    }

    const acceptEnc = String(req.headers['accept-encoding'] || '');
    const useGzip = COMPRESSIBLE_EXTS.has(ext) && acceptEnc.includes('gzip');

    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
      }
      res.end('Internal Server Error');
    });

    if (useGzip) {
      headers['Content-Encoding'] = 'gzip';
      headers['Vary'] = 'Accept-Encoding';
      res.writeHead(200, headers);
      stream.pipe(zlib.createGzip({ level: 6 })).pipe(res);
    } else {
      res.writeHead(200, headers);
      stream.pipe(res);
    }
  });

  server.listen(port, host);
  return server;
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const args = {
    dev: false,
    rebuild: false,
    adb: false,
    open: false,
    port: null,
    host: '0.0.0.0',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dev') args.dev = true;
    else if (a === '--rebuild') args.rebuild = true;
    else if (a === '--adb') args.adb = true;
    else if (a === '--open') args.open = true;
    else if (a === '--port' && argv[i + 1]) {
      args.port = Number(argv[++i]);
    } else if (a.startsWith('--port=')) {
      args.port = Number(a.slice('--port='.length));
    } else if (a === '--host' && argv[i + 1]) {
      args.host = argv[++i];
    }
  }
  if (!args.port || !Number.isFinite(args.port)) {
    args.port = args.dev ? 5173 : 4173;
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const lanAddrs = getLanIpv4Addresses();
  const adbStatus = args.adb || !isTermuxAndroid() ? tryAdbReverse(args.port) : null;

  if (args.dev) {
    printBanner({ port: args.port, mode: 'dev', lanAddrs, adbStatus });
    const npmCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    const child = spawn(npmCmd, ['vite', '--host', args.host, '--port', String(args.port)], {
      cwd: ROOT_DIR,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (args.open) {
      setTimeout(() => tryOpenBrowser(`http://127.0.0.1:${args.port}`), 1500);
    }
    child.on('exit', (code) => process.exit(code ?? 0));
    return;
  }

  // Production build check (for Android Termux / fast mobile preview)
  if (args.rebuild || !fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    console.log('[Void Sovereign] Compilando versión optimizada para móvil (dist/)...');
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const build = spawnSync(npmCmd, ['run', 'build'], {
      cwd: ROOT_DIR,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (build.status !== 0) {
      console.error('[Void Sovereign] Error al compilar dist/. Revisa los mensajes anteriores.');
      process.exit(build.status ?? 1);
    }
  }

  const server = startStaticServer(args.port, args.host);
  server.on('listening', () => {
    printBanner({ port: args.port, mode: 'prod', lanAddrs, adbStatus });
    if (args.open) {
      tryOpenBrowser(`http://127.0.0.1:${args.port}`);
    }
  });
  server.on('error', (err) => {
    console.error(`[Void Sovereign] No se pudo iniciar el servidor en ${args.host}:${args.port}:`, err.message);
    process.exit(1);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
