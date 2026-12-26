import * as THREE from 'three';
import { hashStringSeed, Mulberry32 } from '../core/prng';
import {
  BattleEntityMeta,
  BattleEvent,
  BattleEventType,
  BattleLog,
  BattleSnapshot,
  EntityFrameState,
  FactionId,
  GraphicsQuality,
  HullHitRecord,
  HullId,
  WeaponId,
} from '../core/types';

export type EntityPositionLookup = (entityId: string, out: THREE.Vector3) => boolean;

export interface VfxLiveShipState {
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  hp: number;
  shield: number;
  alive: boolean;
  cloaked?: boolean;
  hacked?: boolean;
}

export type EntityLiveStateLookup = (entityIndex: number) => VfxLiveShipState | null | undefined;

export interface VfxLightPulse {
  x: number;
  y: number;
  z: number;
  color: number;
  intensity: number;
  distance: number;
}

interface TimedEventEntry {
  event: BattleEvent;
  duration: number;
  seed: number;
  hullHit?: HullHitRecord;
}

interface TimedHullHitEntry {
  hit: HullHitRecord;
  duration: number;
  seed: number;
}

interface SnapshotBracket {
  snapA: BattleSnapshot;
  snapB: BattleSnapshot;
  snapPrev: BattleSnapshot;
  snapNext: BattleSnapshot;
  alpha: number;
}

interface ContrailTrack {
  entityIndex: number;
  meta: BattleEntityMeta;
  isDrone: boolean;
  windowSec: number;
  maxSegments: number;
  baseWidth: number;
  nozzleOffset: number;
  headColor: [number, number, number];
  tailColor: [number, number, number];
}

interface DamageShipTrack {
  entityIndex: number;
  meta: BattleEntityMeta;
  seed: number;
  maxBreaches: number;
  hullScale: number;
}

interface PoolWatermarks {
  bolt: number;
  beam: number;
  glow: number;
  fire: number;
  smoke: number;
  flare: number;
  ring: number;
  shield: number;
  debris: number;
  spark: number;
  ember: number;
}

const MAX_EVENT_DURATION = 6.6;
const MAX_HULL_HIT_DURATION = 0.85;
const MAX_LIGHT_PULSES = 8;
const MAX_LIGHT_CANDIDATES = 40;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * True physical blackbody thermal cooling curve T in [0..1]:
 *   1.00 -> white-hot #fff8e7
 *   0.80 -> solar yellow #ffcf5c
 *   0.56 -> molten orange #f97316
 *   0.34 -> deep crimson #b91c1c
 *   0.15 -> dark glowing soot #3d1412
 *   0.00 -> billowing charcoal smoke #1a1d24
 */
function sampleBlackbodyRGB(
  temp01: number,
  hdrBoost: number,
  out: [number, number, number],
): void {
  const t = clamp(temp01, 0, 1);
  let r: number;
  let g: number;
  let b: number;

  if (t >= 0.8) {
    const u = (t - 0.8) / 0.2;
    r = 1.0;
    g = 0.812 + (0.973 - 0.812) * u;
    b = 0.361 + (0.906 - 0.361) * u;
  } else if (t >= 0.56) {
    const u = (t - 0.56) / 0.24;
    r = 0.976 + (1.0 - 0.976) * u;
    g = 0.451 + (0.812 - 0.451) * u;
    b = 0.086 + (0.361 - 0.086) * u;
  } else if (t >= 0.34) {
    const u = (t - 0.34) / 0.22;
    r = 0.725 + (0.976 - 0.725) * u;
    g = 0.11 + (0.451 - 0.11) * u;
    b = 0.11 + (0.086 - 0.11) * u;
  } else if (t >= 0.15) {
    const u = (t - 0.15) / 0.19;
    r = 0.239 + (0.725 - 0.239) * u;
    g = 0.078 + (0.11 - 0.078) * u;
    b = 0.071 + (0.11 - 0.071) * u;
  } else {
    const u = t / 0.15;
    r = 0.102 + (0.239 - 0.102) * u;
    g = 0.114 + (0.078 - 0.114) * u;
    b = 0.141 + (0.071 - 0.141) * u;
  }

  out[0] = r * hdrBoost;
  out[1] = g * hdrBoost;
  out[2] = b * hdrBoost;
}

/** Converts normalized blackbody temperature [0..1] to 24-bit hex RGB for dynamic PointLights. */
function blackbodyHex(temp01: number): number {
  const rgb: [number, number, number] = [0, 0, 0];
  sampleBlackbodyRGB(temp01, 1.0, rgb);
  const r = Math.round(clamp(rgb[0], 0, 1) * 255);
  const g = Math.round(clamp(rgb[1], 0, 1) * 255);
  const b = Math.round(clamp(rgb[2], 0, 1) * 255);
  return (r << 16) | (g << 8) | b;
}

/** Converts linear/HDR RGB triple to 24-bit hex color for dynamic PointLights. */
function rgbToHex(r: number, g: number, b: number): number {
  const maxC = Math.max(1e-4, r, g, b);
  const scale = maxC > 1 ? 1 / maxC : 1;
  const rr = Math.round(clamp(r * scale, 0, 1) * 255);
  const gg = Math.round(clamp(g * scale, 0, 1) * 255);
  const bb = Math.round(clamp(b * scale, 0, 1) * 255);
  return (rr << 16) | (gg << 8) | bb;
}

/**
 * Fast deterministic 3D sin/cos spatial curl turbulence drift so volumetric clouds,
 * fire billows, torpedo exhaust, and embers swirl organically through 3D space.
 */
function applyCurlTurbulence(
  pos: THREE.Vector3,
  age: number,
  amplitude: number,
  freq: number,
  seedPhase: number,
): void {
  if (amplitude <= 1e-4) return;
  const fx = pos.x * freq + seedPhase;
  const fy = pos.y * freq + seedPhase * 1.37;
  const fz = pos.z * freq + seedPhase * 0.73;
  const t = age * 1.35;
  const dx = Math.sin(fy + t) * Math.cos(fz - t * 0.72) - 0.48 * Math.cos(fz * 1.31 + t * 0.58);
  const dy = Math.sin(fz + t * 0.86) * Math.cos(fx + t * 0.54) - 0.48 * Math.cos(fx * 1.23 - t * 0.76);
  const dz = Math.sin(fx - t * 0.91) * Math.cos(fy + t * 0.64) - 0.48 * Math.cos(fy * 1.27 + t * 0.52);
  pos.x += dx * amplitude;
  pos.y += dy * amplitude;
  pos.z += dz * amplitude;
}

/** Deterministic 2D hash-value noise for 256x256 procedural FBM particle textures. */
function hash2D(ix: number, iy: number, seed: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) | 0;
  n = Math.imul(n, 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function valueNoise2D(x: number, y: number, seed: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);

  const a = hash2D(xi, yi, seed);
  const b = hash2D(xi + 1, yi, seed);
  const c = hash2D(xi, yi + 1, seed);
  const d = hash2D(xi + 1, yi + 1, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

function fbm2D(x: number, y: number, seed: number, octaves: number): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1.0;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += valueNoise2D(x * freq, y * freq, seed + i * 97) * amp;
    norm += amp;
    freq *= 2.05;
    amp *= 0.5;
  }
  return sum / norm;
}

function ridged2D(x: number, y: number, seed: number, octaves: number): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1.0;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    const n = valueNoise2D(x * freq, y * freq, seed + i * 131);
    const r = 1 - Math.abs(n * 2 - 1);
    sum += r * r * amp;
    norm += amp;
    freq *= 2.1;
    amp *= 0.5;
  }
  return sum / norm;
}

/** Converts an RGBA Uint8Array into a CanvasTexture (browser) or DataTexture (headless fallback). */
function rgbaBufferToTexture(
  data: Uint8Array<ArrayBuffer>,
  width: number,
  height: number,
): THREE.Texture {
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const img = ctx.createImageData(width, height);
      img.data.set(data);
      ctx.putImageData(img, 0, 0);
      const tex = new THREE.CanvasTexture(canvas);
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.needsUpdate = true;
      return tex;
    }
  }
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

function getEventDuration(event: BattleEvent): number {
  switch (event.type) {
    case 'capital_destroyed':
      return 6.5;
    case 'ship_destroyed':
      return 2.6;
    case 'warp_in':
      return 0.55;
    case 'hack_pulse':
      return 0.95;
    case 'cloak_reveal':
      return 0.95;
    case 'flak_burst':
      return 1.55;
    case 'shield_hit':
      return 0.45;
    case 'drone_launch':
      return 1.05;
    case 'weapon_fire':
      return getWeaponDuration(event.weaponId);
    default:
      return 0;
  }
}

function getWeaponDuration(weaponId?: WeaponId): number {
  switch (weaponId) {
    case 'heavy_torpedo':
      return 1.48;
    case 'beam_lance':
      return 0.82;
    case 'rail_artillery':
      return 0.78;
    case 'disruptor_arc':
      return 0.48;
    case 'flak_battery':
      return 0.82;
    case 'plasma_cannon':
      return 0.54;
    case 'pulse_laser':
    case 'drone_bay':
    default:
      return 0.36;
  }
}

const VISUAL_EVENT_TYPES = new Set<BattleEventType>([
  'weapon_fire',
  'flak_burst',
  'shield_hit',
  'hack_pulse',
  'cloak_reveal',
  'warp_in',
  'drone_launch',
  'ship_destroyed',
  'capital_destroyed',
]);

function getFactionContrailPalette(
  factionId: FactionId,
  hullId: HullId,
): { head: [number, number, number]; tail: [number, number, number] } {
  switch (factionId) {
    case 'vaelori':
      // Luminous cyan-white thruster transitioning to Alkari gold-cyan ion ribbon
      return hullId === 'gunship'
        ? { head: [2.5, 2.2, 1.1], tail: [0.55, 1.85, 2.45] }
        : { head: [1.0, 2.35, 2.85], tail: [2.25, 1.65, 0.55] };
    case 'ironclad':
      // Warm industrial combustion amber-gold cooling into fiery orange
      return { head: [2.75, 2.0, 0.75], tail: [2.1, 0.82, 0.18] };
    case 'klyx':
    default:
      // Glowing bio-cybernetic emerald-teal ion ribbon
      return { head: [0.45, 2.65, 1.85], tail: [0.12, 1.55, 0.95] };
  }
}

function getHullBreachCount(hullId: HullId): number {
  switch (hullId) {
    case 'dreadnaught':
      return 6;
    case 'battleship':
    case 'factory':
      return 5;
    case 'cruiser':
    case 'artillery':
      return 3;
    case 'gunship':
      return 2;
    case 'striker':
    default:
      return 1;
  }
}

function getContrailBudget(quality: GraphicsQuality): number {
  if (quality === 'low') return 800;
  if (quality === 'medium') return 2200;
  return 4200;
}

/**
 * 256x256 Photorealistic Soft Optical Flare Texture:
 * Airy-disk incandescent core, Mie-scattering bloom halo, subtle warm-cool fringe,
 * and whisper-fine optical diffraction glints fading strictly to 0 before edges.
 */
function createSoftGlowTexture(): THREE.Texture {
  const size = 256;
  const data = new Uint8Array(size * size * 4);
  const half = (size - 1) * 0.5;

  for (let y = 0; y < size; y++) {
    const dy = (y - half) / half;
    const ady = Math.abs(dy);
    for (let x = 0; x < size; x++) {
      const dx = (x - half) / half;
      const adx = Math.abs(dx);
      const r2 = dx * dx + dy * dy;
      const r = Math.sqrt(r2);
      const idx = (y * size + x) * 4;

      if (r >= 0.98) {
        data[idx + 3] = 0;
        continue;
      }

      const core = Math.exp(-r2 * 24.0);
      const innerBloom = 0.68 * Math.exp(-r2 * 5.8);
      const outerHalo = 0.24 * Math.exp(-r * 3.1);
      // Ultra-delicate 4-point optical cross glint
      const glint =
        (Math.exp(-ady * ady * 190.0) * Math.exp(-adx * 4.5) +
          Math.exp(-adx * adx * 190.0) * Math.exp(-ady * 4.5)) *
        0.16;
      const edgeFade = smoothstep(0.97, 0.55, r);
      const alpha = clamp((core + innerBloom + outerHalo + glint) * edgeFade, 0, 1);

      const coreMix = clamp(core * 1.4, 0, 1);
      data[idx] = Math.round(240 + 15 * coreMix);
      data[idx + 1] = Math.round(234 + 21 * coreMix);
      data[idx + 2] = Math.round(226 + 29 * coreMix);
      data[idx + 3] = Math.round(alpha * 255);
    }
  }
  return rgbaBufferToTexture(data, size, size);
}

/**
 * 256x256 Multi-Octave Turbulent FBM Smoke & Plasma Cloud Texture:
 *  - R channel: 3D sculpted directional billowing relief (lit crests & shadowed folds)
 *  - G channel: internal optical core thickness (powers blackbody fire backlighting!)
 *  - B channel: high-frequency wispy filament turbulence
 *  - A channel: organic irregular cloud silhouette fading cleanly to 0 before borders
 */
function createSmokePuffTexture(): THREE.Texture {
  const size = 256;
  const data = new Uint8Array(size * size * 4);
  const half = (size - 1) * 0.5;
  const seed = 0x51a0c3e7;

  // Precompute height field for finite-difference normal shading (3D cauliflower volume!)
  const densityField = new Float32Array(size * size);
  const thickField = new Float32Array(size * size);
  const wispField = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const ny = (y - half) / half;
    for (let x = 0; x < size; x++) {
      const nx = (x - half) / half;
      const r = Math.hypot(nx, ny);
      const flat = y * size + x;
      if (r >= 0.99) continue;

      // Domain-warped 5-octave turbulent billowing cloud coordinates
      const warpX = (fbm2D(nx * 2.4 + 4.1, ny * 2.4 - 2.3, seed + 11, 3) - 0.5) * 0.85;
      const warpY = (fbm2D(nx * 2.4 - 3.7, ny * 2.4 + 5.2, seed + 37, 3) - 0.5) * 0.85;
      const wx = nx * 2.65 + warpX;
      const wy = ny * 2.65 + warpY;

      const fbm = fbm2D(wx + 8.0, wy + 8.0, seed, 5);
      const ridge = ridged2D(wx * 1.35 - 3.2, wy * 1.35 + 4.4, seed + 71, 4);
      const fine = fbm2D(wx * 3.1 + 1.5, wy * 3.1 - 1.9, seed + 113, 3);

      // Irregular billowing edge erosion so puffs never look circular in close-ups
      const edgeNoise = (fbm - 0.5) * 0.34 + (ridge - 0.5) * 0.16;
      const radial = smoothstep(0.94, 0.14, r - edgeNoise);
      const outerClamp = smoothstep(0.98, 0.72, r);

      const billow = clamp((fbm * 0.62 + ridge * 0.38) * 1.18, 0, 1);
      const alpha = clamp(radial * outerClamp * (0.45 + 0.72 * billow), 0, 1);

      // Deep core optical thickness concentrated in dense turbulent folds
      const coreRadial = smoothstep(0.76, 0.05, r - warpX * 0.18);
      const coreThick = clamp(coreRadial * (0.35 + 0.85 * ridge) * (0.45 + 0.55 * fbm), 0, 1);

      densityField[flat] = alpha;
      thickField[flat] = coreThick;
      wispField[flat] = fine;
    }
  }

  for (let y = 0; y < size; y++) {
    const y0 = Math.max(0, y - 2);
    const y1 = Math.min(size - 1, y + 2);
    for (let x = 0; x < size; x++) {
      const x0 = Math.max(0, x - 2);
      const x1 = Math.min(size - 1, x + 2);
      const flat = y * size + x;
      const alpha = densityField[flat];
      const idx = flat * 4;
      if (alpha <= 0.002) {
        data[idx] = 0;
        data[idx + 1] = 0;
        data[idx + 2] = 0;
        data[idx + 3] = 0;
        continue;
      }

      // Sculpted directional cloud relief via height gradient
      const gx = (densityField[y * size + x1] - densityField[y * size + x0]) * 2.4;
      const gy = (densityField[y1 * size + x] - densityField[y0 * size + x]) * 2.4;
      const topLeftLit = clamp(0.62 + (-gx * 0.68 - gy * 0.73) * 0.65 + (wispField[flat] - 0.5) * 0.22, 0.18, 1.0);
      const thickness = thickField[flat];
      const filament = clamp(0.45 + 0.55 * wispField[flat], 0, 1);

      data[idx] = Math.round(topLeftLit * 255);
      data[idx + 1] = Math.round(thickness * 255);
      data[idx + 2] = Math.round(filament * 255);
      data[idx + 3] = Math.round(alpha * 255);
    }
  }

  return rgbaBufferToTexture(data, size, size);
}

/**
 * 256x256 Razor High-Velocity Spark Streak Texture:
 * Blazing incandescent tip near +V (leading head) tapering smoothly to a razor-sharp
 * molten needle tail at -V for velocity-aligned GPU spall & shrapnel streaks.
 */
function createSparkStreakTexture(): THREE.Texture {
  const size = 256;
  const data = new Uint8Array(size * size * 4);
  const half = (size - 1) * 0.5;

  for (let y = 0; y < size; y++) {
    // v = 0 at tail, v = 1 at leading white-hot spark head
    const v = 1.0 - y / (size - 1);
    // Sharp tapered longitudinal intensity envelope (peaks near v = 0.84, razor fade to 0 at v = 0)
    const headPeak = Math.exp(-Math.pow((v - 0.84) / 0.11, 2));
    const tailFade = smoothstep(0.02, 0.78, v) * smoothstep(1.0, 0.92, v);
    const widthProfile = 0.055 + 0.13 * Math.pow(v, 0.75) * smoothstep(1.0, 0.88, v);

    for (let x = 0; x < size; x++) {
      const dx = Math.abs((x - half) / half);
      const idx = (y * size + x) * 4;
      if (dx >= 0.96 || v <= 0.01 || v >= 0.99) {
        data[idx + 3] = 0;
        continue;
      }

      const spine = Math.exp(-Math.pow(dx / Math.max(0.025, widthProfile * 0.42), 2));
      const sheath = 0.52 * Math.exp(-Math.pow(dx / Math.max(0.06, widthProfile * 1.45), 2));
      const headHalo = headPeak * Math.exp(-Math.pow(dx / 0.24, 2)) * 0.85;
      const edgeMask = smoothstep(0.95, 0.52, dx);

      const lum = clamp((spine * (0.35 + 0.85 * tailFade) + sheath * tailFade + headHalo) * edgeMask, 0, 1);
      const hotTip = clamp(headPeak * spine * 1.2 + spine * v * 0.45, 0, 1);

      data[idx] = 255;
      data[idx + 1] = Math.round(215 + 40 * hotTip);
      data[idx + 2] = Math.round(165 + 90 * hotTip);
      data[idx + 3] = Math.round(lum * 255);
    }
  }
  return rgbaBufferToTexture(data, size, size);
}

/**
 * 256x256 Plasma Ember Core Texture:
 * Irregular hot incandescent slag/ember crystal core with turbulent heat corona,
 * remaining crisp and organic even in extreme telephoto close-ups.
 */
function createPlasmaEmberTexture(): THREE.Texture {
  const size = 256;
  const data = new Uint8Array(size * size * 4);
  const half = (size - 1) * 0.5;
  const seed = 0x77b4e119;

  for (let y = 0; y < size; y++) {
    const dy = (y - half) / half;
    for (let x = 0; x < size; x++) {
      const dx = (x - half) / half;
      const r = Math.hypot(dx, dy);
      const idx = (y * size + x) * 4;
      if (r >= 0.97) {
        data[idx + 3] = 0;
        continue;
      }

      const ang = Math.atan2(dy, dx);
      const turb = fbm2D(dx * 3.8 + 5.2, dy * 3.8 - 2.7, seed, 4);
      const irregular = 0.82 + 0.36 * turb + 0.08 * Math.sin(ang * 5.0 + 1.1);
      const rWarp = r / irregular;

      const hotCore = Math.exp(-rWarp * rWarp * 28.0);
      const moltenBody = 0.82 * Math.exp(-rWarp * rWarp * 7.5);
      const corona = 0.34 * Math.exp(-rWarp * 3.4) * (0.65 + 0.55 * turb);
      const edgeFade = smoothstep(0.96, 0.55, r);
      const alpha = clamp((hotCore + moltenBody + corona) * edgeFade, 0, 1);

      const coreHeat = clamp(hotCore * 1.45 + moltenBody * 0.35, 0, 1);
      data[idx] = 255;
      data[idx + 1] = Math.round(200 + 55 * coreHeat);
      data[idx + 2] = Math.round(140 + 115 * coreHeat);
      data[idx + 3] = Math.round(alpha * 255);
    }
  }
  return rgbaBufferToTexture(data, size, size);
}

/** Procedural ultra-crisp horizontal Panavision anamorphic cinema lens flare streak (512x128). */
function createAnamorphicFlareTexture(): THREE.Texture {
  const width = 512;
  const height = 128;
  const data = new Uint8Array(width * height * 4);
  const hw = (width - 1) * 0.5;
  const hh = (height - 1) * 0.5;

  for (let y = 0; y < height; y++) {
    const ny = (y - hh) / hh;
    const ny2 = ny * ny;
    const vyWide = Math.exp(-ny2 * 24.0);
    const vyRazor = Math.exp(-ny2 * 135.0);
    const vEdge = smoothstep(0.98, 0.55, Math.abs(ny));
    for (let x = 0; x < width; x++) {
      const nx = (x - hw) / hw;
      const anx = Math.abs(nx);
      const idx = (y * width + x) * 4;
      if (anx >= 0.99 || vEdge <= 0.002) {
        data[idx + 3] = 0;
        continue;
      }

      const hEdge = smoothstep(0.99, 0.72, anx);
      const hBar = Math.exp(-anx * 2.95);
      const hCore = Math.exp(-anx * 6.8);
      const star = Math.exp(-(nx * nx * 58.0 + ny2 * 11.0));
      const val = clamp((vyRazor * hBar * 1.15 + vyWide * hCore * 0.58 + star * 0.92) * hEdge * vEdge, 0, 1);

      // Pinpoint warm-white center tapering into clean optical wing fringe
      const center = Math.exp(-anx * 4.5);
      data[idx] = Math.round(220 + 35 * center);
      data[idx + 1] = Math.round(236 + 19 * center);
      data[idx + 2] = 255;
      data[idx + 3] = Math.round(val * 255);
    }
  }
  return rgbaBufferToTexture(data, width, height);
}

/** Procedural transparent-interior hexagonal energy lattice texture for Fresnel shield hits & cloak ripples. */
function createShieldHexTexture(): THREE.Texture {
  const size = 128;
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.clearRect(0, 0, size, size);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.88)';
      ctx.lineWidth = 1.25;

      const r = 14;
      const dx = r * 1.5;
      const dy = r * Math.sqrt(3);
      for (let row = -1; row < size / dy + 2; row++) {
        for (let col = -1; col < size / dx + 2; col++) {
          const cx = col * dx;
          const cy = row * dy + (col % 2 === 0 ? 0 : dy * 0.5);
          ctx.beginPath();
          for (let k = 0; k < 6; k++) {
            const a = (k * Math.PI) / 3;
            const px = cx + Math.cos(a) * r;
            const py = cy + Math.sin(a) * r;
            if (k === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          ctx.closePath();
          ctx.stroke();
        }
      }

      const tex = new THREE.CanvasTexture(canvas);
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.needsUpdate = true;
      return tex;
    }
  }

  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const gx = Math.abs(((x % 16) / 16) * 2 - 1);
      const gy = Math.abs(((y % 16) / 16) * 2 - 1);
      const edge = Math.max(gx, gy) > 0.88 ? 220 : 0;
      const idx = (y * size + x) * 4;
      data[idx] = 255;
      data[idx + 1] = 255;
      data[idx + 2] = 255;
      data[idx + 3] = edge;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.needsUpdate = true;
  return tex;
}

/** Builds a crossed X-ribbon geometry along +Z (visible from all viewing angles). */
function createCrossedRibbonGeometry(): THREE.BufferGeometry {
  // Two orthogonal unit quads centered at origin, spanning Z in [-0.5, +0.5]
  const positions = new Float32Array([
    // Quad 1 (XZ plane, width along X)
    -0.5, 0, -0.5,
     0.5, 0, -0.5,
     0.5, 0,  0.5,
    -0.5, 0, -0.5,
     0.5, 0,  0.5,
    -0.5, 0,  0.5,
    // Quad 2 (YZ plane, width along Y)
    0, -0.5, -0.5,
    0,  0.5, -0.5,
    0,  0.5,  0.5,
    0, -0.5, -0.5,
    0,  0.5,  0.5,
    0, -0.5,  0.5,
  ]);
  const uvs = new Float32Array([
    0, 0,  1, 0,  1, 1,
    0, 0,  1, 1,  0, 1,
    0, 0,  1, 0,  1, 1,
    0, 0,  1, 1,  0, 1,
  ]);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  return geo;
}

/**
 * Instanced GPU camera-facing billboard ShaderMaterial with per-instance angular rotation
 * and alpha-soft camera-proximity depth fade so close-up flybys never pop or clip harshly.
 */
function createBillboardMaterial(
  texture: THREE.Texture,
  blending: THREE.Blending,
  useInstanceAlpha: boolean,
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uMap: { value: texture },
    },
    defines: useInstanceAlpha ? { USE_INSTANCE_ALPHA: 1 } : {},
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vDepthFade;
      #ifdef USE_INSTANCE_ALPHA
        attribute float aAlpha;
        varying float vAlpha;
      #endif

      void main() {
        vUv = uv;
        #ifdef USE_INSTANCING_COLOR
          vColor = instanceColor;
        #else
          vColor = vec3(1.0);
        #endif
        #ifdef USE_INSTANCE_ALPHA
          vAlpha = aAlpha;
        #endif

        #ifdef USE_INSTANCING
          vec4 mvCenter = viewMatrix * modelMatrix * vec4(instanceMatrix[3].xyz, 1.0);
          float camDist = -mvCenter.z;
          vDepthFade = smoothstep(0.9, 5.2, camDist);
          vec2 offset = instanceMatrix[0].xy * position.x + instanceMatrix[1].xy * position.y;
          mvCenter.xy += offset;
          gl_Position = projectionMatrix * mvCenter;
        #else
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
          vDepthFade = smoothstep(0.9, 5.2, -mvPos.z);
          gl_Position = projectionMatrix * mvPos;
        #endif
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMap;
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vDepthFade;
      #ifdef USE_INSTANCE_ALPHA
        varying float vAlpha;
      #endif

      void main() {
        vec4 tex = texture2D(uMap, vUv);
        if (tex.a < 0.008 || vDepthFade < 0.008) discard;
        #ifdef USE_INSTANCE_ALPHA
          float alpha = tex.a * vAlpha * vDepthFade;
          if (alpha < 0.008) discard;
          gl_FragColor = vec4(tex.rgb * vColor, alpha);
        #else
          float a = tex.a * vDepthFade;
          gl_FragColor = vec4(tex.rgb * vColor * a, a);
        #endif
      }
    `,
    transparent: true,
    depthWrite: false,
    blending,
    side: THREE.DoubleSide,
    toneMapped: blending === THREE.NormalBlending,
  });
}

/**
 * Volumetric Blackbody Backlit Smoke Cloud Shader (NormalBlending):
 * Uses 256x256 FBM cloud channels:
 *   - tex.r = 3D sculpted directional billowing lighting relief
 *   - tex.g = internal optical thickness (backlit from within by blackbody firelight via aHeat!)
 *   - tex.b = fine turbulent wisps
 *   - tex.a = irregular organic cloud silhouette
 * Includes smooth camera-proximity alpha-soft depth fade!
 */
function createVolumetricSmokeMaterial(smokeTex: THREE.Texture): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uMap: { value: smokeTex },
    },
    vertexShader: /* glsl */ `
      attribute float aAlpha;
      attribute float aHeat;
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vAlpha;
      varying float vHeat;
      varying float vDepthFade;

      void main() {
        vUv = uv;
        vAlpha = aAlpha;
        vHeat = aHeat;
        #ifdef USE_INSTANCING_COLOR
          vColor = instanceColor;
        #else
          vColor = vec3(0.102, 0.114, 0.141);
        #endif

        #ifdef USE_INSTANCING
          vec4 mvCenter = viewMatrix * modelMatrix * vec4(instanceMatrix[3].xyz, 1.0);
          float camDist = -mvCenter.z;
          vDepthFade = smoothstep(1.4, 8.2, camDist);
          vec2 offset = instanceMatrix[0].xy * position.x + instanceMatrix[1].xy * position.y;
          mvCenter.xy += offset;
          gl_Position = projectionMatrix * mvCenter;
        #else
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
          vDepthFade = smoothstep(1.4, 8.2, -mvPos.z);
          gl_Position = projectionMatrix * mvPos;
        #endif
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMap;
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vAlpha;
      varying float vHeat;
      varying float vDepthFade;

      vec3 blackbodyGlow(float t) {
        vec3 soot = vec3(0.24, 0.075, 0.068);
        vec3 crimson = vec3(0.76, 0.11, 0.09);
        vec3 orange = vec3(1.05, 0.46, 0.08);
        vec3 yellow = vec3(1.25, 0.88, 0.36);
        vec3 whiteHot = vec3(1.45, 1.38, 1.24);
        if (t < 0.32) return mix(soot, crimson, t / 0.32);
        if (t < 0.62) return mix(crimson, orange, (t - 0.32) / 0.30);
        if (t < 0.85) return mix(orange, yellow, (t - 0.62) / 0.23);
        return mix(yellow, whiteHot, clamp((t - 0.85) / 0.15, 0.0, 1.0));
      }

      void main() {
        vec4 tex = texture2D(uMap, vUv);
        float alpha = tex.a * vAlpha * vDepthFade;
        if (alpha < 0.008) discard;

        // 3D cauliflower self-shadowing & soft sunlit crest relief on billowing charcoal smoke
        float relief = 0.56 + 0.66 * tex.r;
        vec3 smokeCol = vColor * relief;

        // Internal fiery blackbody backlighting concentrated in dense optical crevices (tex.g)
        if (vHeat > 0.01) {
          float coreMask = smoothstep(0.18, 0.92, tex.g * (0.72 + 0.42 * tex.b));
          float glowTemp = clamp(vHeat * (0.45 + 0.72 * coreMask), 0.0, 1.0);
          vec3 fireCol = blackbodyGlow(glowTemp);
          smokeCol = mix(smokeCol, fireCol, clamp(vHeat * coreMask * 1.15, 0.0, 0.92));
        }

        gl_FragColor = vec4(smokeCol, alpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.NormalBlending,
    side: THREE.DoubleSide,
    toneMapped: true,
  });
}

/**
 * Volumetric Blackbody Fireball Cloud Shader (AdditiveBlending):
 * Uses 256x256 FBM cloud thickness & filaments so explosions exhibit turbulent incandescent
 * plasma tongues and glowing core pockets rather than flat circular stamps.
 */
function createVolumetricFireMaterial(smokeTex: THREE.Texture): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uMap: { value: smokeTex },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vDepthFade;

      void main() {
        vUv = uv;
        #ifdef USE_INSTANCING_COLOR
          vColor = instanceColor;
        #else
          vColor = vec3(1.0);
        #endif

        #ifdef USE_INSTANCING
          vec4 mvCenter = viewMatrix * modelMatrix * vec4(instanceMatrix[3].xyz, 1.0);
          float camDist = -mvCenter.z;
          vDepthFade = smoothstep(1.2, 6.8, camDist);
          vec2 offset = instanceMatrix[0].xy * position.x + instanceMatrix[1].xy * position.y;
          mvCenter.xy += offset;
          gl_Position = projectionMatrix * mvCenter;
        #else
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
          vDepthFade = smoothstep(1.2, 6.8, -mvPos.z);
          gl_Position = projectionMatrix * mvPos;
        #endif
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMap;
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vDepthFade;

      void main() {
        vec4 tex = texture2D(uMap, vUv);
        float alpha = tex.a * vDepthFade;
        if (alpha < 0.008) discard;

        // Turbulent incandescent plasma structure: bright inner core crevices + wispy outer tongues
        float plasma = (0.42 + 0.62 * tex.g) * (0.68 + 0.48 * tex.b);
        vec3 hotCoreTint = vec3(1.0, 0.94, 0.82);
        vec3 col = mix(vColor, vColor * 1.18 + hotCoreTint * 0.16 * length(vColor), smoothstep(0.55, 0.95, tex.g));
        gl_FragColor = vec4(col * plasma * alpha, alpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
}

/**
 * GPU Velocity-Aligned Razor Spark Streak Shader:
 * Encodes world center in instanceMatrix[3].xyz, velocity/axis * length in instanceMatrix[0].xyz,
 * and streak width in instanceMatrix[1].x so every molten spall spark, railgun fragment,
 * and slag droplet renders as a razor-sharp camera-facing streak from every viewing angle!
 */
function createSparkStreakMaterial(sparkTex: THREE.Texture): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uMap: { value: sparkTex },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vDepthFade;

      void main() {
        vUv = uv;
        #ifdef USE_INSTANCING_COLOR
          vColor = instanceColor;
        #else
          vColor = vec3(1.0);
        #endif

        #ifdef USE_INSTANCING
          mat4 mvMat = viewMatrix * modelMatrix;
          vec4 mvCenter = mvMat * vec4(instanceMatrix[3].xyz, 1.0);
          float camDist = -mvCenter.z;
          vDepthFade = smoothstep(0.6, 3.6, camDist);

          vec3 mvAxis = mat3(mvMat) * instanceMatrix[0].xyz;
          float width = max(0.02, instanceMatrix[1].x);
          float len2D = length(mvAxis.xy);
          vec2 dir2D = len2D > 0.0005 ? (mvAxis.xy / len2D) : vec2(0.0, 1.0);
          vec2 perp2D = vec2(-dir2D.y, dir2D.x);

          // Keep sparks visible as crisp incandescent points even when moving straight toward camera
          float streakLen = max(width * 1.65, len2D);
          mvCenter.xy += perp2D * (position.x * width) + dir2D * (position.y * streakLen);
          gl_Position = projectionMatrix * mvCenter;
        #else
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
          vDepthFade = smoothstep(0.6, 3.6, -mvPos.z);
          gl_Position = projectionMatrix * mvPos;
        #endif
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMap;
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vDepthFade;

      void main() {
        vec4 tex = texture2D(uMap, vUv);
        float a = tex.a * vDepthFade;
        if (a < 0.01) discard;
        // Incandescent white-hot leading tip cooling toward vColor along tail
        float tipHot = smoothstep(0.66, 0.92, vUv.y);
        vec3 col = mix(vColor, vColor * 1.25 + vec3(0.45, 0.36, 0.22), tipHot * 0.55);
        gl_FragColor = vec4(tex.rgb * col * a, a);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
}

/** Creates a volumetric Fresnel-edge cylinder shader for beams, rail trails & lightning. */
function createVolumetricBeamMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vColor;
      varying vec3 vViewNormal;
      varying vec3 vViewDir;

      void main() {
        vUv = uv;
        #ifdef USE_INSTANCING_COLOR
          vColor = instanceColor;
        #else
          vColor = vec3(1.0);
        #endif

        #ifdef USE_INSTANCING
          vec4 mvPos = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
          vViewNormal = normalize(mat3(modelViewMatrix) * mat3(instanceMatrix) * normal);
        #else
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
          vViewNormal = normalize(normalMatrix * normal);
        #endif

        vViewDir = normalize(-mvPos.xyz);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vColor;
      varying vec3 vViewNormal;
      varying vec3 vViewDir;

      void main() {
        float facing = abs(dot(normalize(vViewNormal), normalize(vViewDir)));
        float core = pow(clamp(facing, 0.0, 1.0), 1.35);
        float endFade = smoothstep(0.0, 0.035, vUv.y) * smoothstep(1.0, 0.965, vUv.y);
        float intensity = (0.28 + 0.92 * core) * endFade;
        gl_FragColor = vec4(vColor * intensity, intensity);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
}

/** Creates a glowing tapered ion-ribbon shader for curved engine contrails. */
function createContrailMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vColor;

      void main() {
        vUv = uv;
        #ifdef USE_INSTANCING_COLOR
          vColor = instanceColor;
        #else
          vColor = vec3(1.0);
        #endif

        #ifdef USE_INSTANCING
          vec4 mvPos = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
        #else
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        #endif
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vColor;

      void main() {
        float across = 1.0 - abs(vUv.x * 2.0 - 1.0);
        float profile = pow(clamp(across, 0.0, 1.0), 1.75);
        float ends = smoothstep(0.0, 0.14, vUv.y) * smoothstep(1.0, 0.86, vUv.y);
        float hotSpine = 1.0 + 0.85 * pow(clamp(across, 0.0, 1.0), 4.0);
        float strength = profile * ends;
        if (strength < 0.01) discard;
        gl_FragColor = vec4(vColor * strength * hotSpine, strength);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
}

/**
 * Directional Fresnel + Hexagonal Energy Ripple Shield Shader:
 * Keeps the sphere interior crystal-clear (`<= 0.04` outside the ripple) so ships inside
 * shields remain 100% legible, driven strictly by a crisp Fresnel rim (`pow(1 - |N·V|, 2.8)`),
 * delicate translucent hex grid lines, and a narrow localized expanding impact ripple ring.
 */
function createShieldPatchMaterial(hexTex: THREE.Texture): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uHexMap: { value: hexTex },
    },
    vertexShader: /* glsl */ `
      attribute float aPhase;
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vPhase;
      varying vec3 vViewNormal;
      varying vec3 vViewDir;

      void main() {
        vUv = uv;
        vPhase = aPhase;
        #ifdef USE_INSTANCING_COLOR
          vColor = instanceColor;
        #else
          vColor = vec3(1.0);
        #endif

        #ifdef USE_INSTANCING
          vec4 mvPos = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
          vViewNormal = normalize(mat3(modelViewMatrix) * mat3(instanceMatrix) * normal);
        #else
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
          vViewNormal = normalize(normalMatrix * normal);
        #endif
        vViewDir = normalize(-mvPos.xyz);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uHexMap;
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vPhase;
      varying vec3 vViewNormal;
      varying vec3 vViewDir;

      void main() {
        float distFromApex = 1.0 - vUv.y;
        float capEdgeFade = smoothstep(1.0, 0.36, distFromApex);
        float ndotv = abs(dot(normalize(vViewNormal), normalize(vViewDir)));
        float fresnel = pow(clamp(1.0 - ndotv, 0.0, 1.0), 2.8);

        float hex = texture2D(uHexMap, vec2(vUv.x * 4.2, distFromApex * 2.8 - vPhase * 0.35)).a;
        // Narrow localized impact ripple expanding cleanly from the hit point
        float rippleRing = exp(-pow((distFromApex - vPhase * 1.05) / 0.068, 2.0));
        float echoRing = exp(-pow((distFromApex - max(0.0, vPhase - 0.16) * 1.02) / 0.085, 2.0)) * 0.32;
        float contactPin = exp(-distFromApex * 14.0) * pow(1.0 - vPhase, 2.2) * 0.52;

        float envelope = pow(1.0 - vPhase, 1.15) * capEdgeFade;
        // Strictly transparent interior (<= 0.04 base): visibility only at Fresnel rim, hex lines & ripple ring
        float rimGlow = fresnel * (0.26 + 0.56 * hex);
        float rippleGlow = (rippleRing + echoRing) * (0.14 + 0.72 * hex);
        float interiorHint = 0.03 * hex;
        float alpha = clamp((rimGlow + rippleGlow + contactPin + interiorHint) * envelope, 0.0, 0.64);
        if (alpha < 0.01) discard;

        gl_FragColor = vec4(vColor * alpha, alpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: true,
  });
}

/**
 * Custom radial soft-gradient shockwave shader replacing solid geometric tori.
 * Renders a razor-thin bright incandescent leading edge with a soft transparent
 * inner heat-haze feather fading smoothly to alpha = 0 (strictly <= 0.42 opacity).
 */
function createShockwaveMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: /* glsl */ `
      attribute float aOpacity;
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vOpacity;

      void main() {
        vUv = uv;
        vOpacity = aOpacity;
        #ifdef USE_INSTANCING_COLOR
          vColor = instanceColor;
        #else
          vColor = vec3(1.0);
        #endif

        #ifdef USE_INSTANCING
          vec4 mvPos = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
        #else
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        #endif
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vOpacity;

      void main() {
        vec2 p = vUv * 2.0 - 1.0;
        float r = length(p);
        if (r > 1.0 || vOpacity <= 0.004) discard;

        float ang = atan(p.y, p.x);
        float turb =
          0.76 +
          0.14 * sin(ang * 7.0 + r * 9.0) +
          0.10 * cos(ang * 13.0 - r * 6.0);
        float outerCutoff = smoothstep(1.0, 0.935, r);

        // Razor-thin bright incandescent plasma leading edge (~2.2% radial thickness)
        float leadingEdge = exp(-pow((r - 0.905) / 0.022, 2.0));
        // Soft transparent heat-haze inner feather fading smoothly to 0 inward
        float innerFeather = smoothstep(0.46, 0.905, r) * smoothstep(0.96, 0.88, r) * 0.34;
        // Delicate wispy secondary harmonic ripple
        float trailRipple = exp(-pow((r - 0.77) / 0.036, 2.0)) * 0.20;

        float wave = (leadingEdge + innerFeather + trailRipple) * turb * outerCutoff;
        float alpha = clamp(wave * vOpacity, 0.0, 0.42);
        if (alpha < 0.005) discard;

        vec3 col = vColor * (0.72 + 0.68 * leadingEdge);
        gl_FragColor = vec4(col * alpha, alpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
}

export class VfxManager {
  public readonly group = new THREE.Group();

  // Pooled GPU instanced meshes (12 draw calls total for all battlefield VFX)
  private readonly boltPool: THREE.InstancedMesh;
  private readonly beamPool: THREE.InstancedMesh;
  private readonly contrailPool: THREE.InstancedMesh;
  private readonly glowSpritePool: THREE.InstancedMesh;
  private readonly firePuffPool: THREE.InstancedMesh;
  private readonly smokePuffPool: THREE.InstancedMesh;
  private readonly smokeAlphaAttr: THREE.InstancedBufferAttribute;
  private readonly smokeHeatAttr: THREE.InstancedBufferAttribute;
  private readonly flarePool: THREE.InstancedMesh;
  private readonly shieldPatchPool: THREE.InstancedMesh;
  private readonly shieldPhaseAttr: THREE.InstancedBufferAttribute;
  private readonly ringPool: THREE.InstancedMesh;
  private readonly ringOpacityAttr: THREE.InstancedBufferAttribute;
  private readonly debrisPool: THREE.InstancedMesh;
  private readonly sparkStreakPool: THREE.InstancedMesh;
  private readonly emberPool: THREE.InstancedMesh;

  private readonly maxBolts = 1100;
  private readonly maxBeams = 420;
  private readonly maxContrails = 4200;
  private readonly maxGlowSprites = 950;
  private readonly maxFirePuffs = 850;
  private readonly maxSmokePuffs = 950;
  private readonly maxFlares = 240;
  private readonly maxShieldPatches = 180;
  private readonly maxRings = 260;
  private readonly maxDebris = 520;
  private readonly maxSparkStreaks = 1400;
  private readonly maxEmbers = 750;

  private boltCount = 0;
  private beamCount = 0;
  private contrailCount = 0;
  private glowCount = 0;
  private fireCount = 0;
  private smokeCount = 0;
  private flareCount = 0;
  private shieldPatchCount = 0;
  private ringCount = 0;
  private debrisCount = 0;
  private sparkCount = 0;
  private emberCount = 0;

  private quality: GraphicsQuality = 'ultra';
  private qualityScale = 1.0;

  private entries: TimedEventEntry[] = [];
  private unmatchedHullHits: TimedHullHitEntry[] = [];
  private battleLog: BattleLog | null = null;
  private entityById = new Map<string, BattleEntityMeta>();
  private entityIndexById = new Map<string, number>();
  private contrailTracks: ContrailTrack[] = [];
  private damageTracks: DamageShipTrack[] = [];
  private attackerWarpIndices: number[] = [];
  private defenderWarpIndices: number[] = [];

  private lastUpdateTime = -1;
  private readonly eventWatermarks: PoolWatermarks = {
    bolt: 0,
    beam: 0,
    glow: 0,
    fire: 0,
    smoke: 0,
    flare: 0,
    ring: 0,
    shield: 0,
    debris: 0,
    spark: 0,
    ember: 0,
  };

  // Pre-allocated dynamic PointLight pulse candidate pool (zero per-frame heap churn)
  private readonly lightPulsePool: VfxLightPulse[] = [];
  private lightPulseCount = 0;
  private lightPulsesTime = -9999;

  // Pre-allocated snapshot bracket buffer for contrail sampling (zero per-frame alloc)
  private readonly trailBracketPool: SnapshotBracket[] = [];

  // Reusable scratch objects (zero per-frame allocations)
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpQuatA = new THREE.Quaternion();
  private readonly tmpQuatB = new THREE.Quaternion();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpPos2 = new THREE.Vector3();
  private readonly tmpPos3 = new THREE.Vector3();
  private readonly tmpStart = new THREE.Vector3();
  private readonly tmpEnd = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpNormal = new THREE.Vector3();
  private readonly tmpImpactDir = new THREE.Vector3();
  private readonly tmpTangent = new THREE.Vector3();
  private readonly tmpScale = new THREE.Vector3();
  private readonly tmpColor = new THREE.Color();
  private readonly tmpUp = new THREE.Vector3(0, 1, 0);
  private readonly tmpZ = new THREE.Vector3(0, 0, 1);
  private readonly tmpForward = new THREE.Vector3();
  private readonly tmpEuler = new THREE.Euler();
  private readonly tmpPerpA = new THREE.Vector3();
  private readonly tmpPerpB = new THREE.Vector3();
  private readonly tmpMid = new THREE.Vector3();
  private readonly tmpPrev = new THREE.Vector3();
  private readonly tmpNext = new THREE.Vector3();
  private readonly tmpCtrl1 = new THREE.Vector3();
  private readonly tmpCtrl2 = new THREE.Vector3();
  private readonly tmpOffset = new THREE.Vector3();
  private readonly tmpVentDir = new THREE.Vector3();
  private readonly tmpSpine = new THREE.Vector3();
  private readonly tmpHitPos = new THREE.Vector3();
  private readonly tmpExitPos = new THREE.Vector3();
  private readonly tmpRGB: [number, number, number] = [1, 1, 1];

  private readonly disposables: Array<{ dispose: () => void }> = [];

  constructor() {
    this.group.name = 'battle_vfx';

    for (let i = 0; i < MAX_LIGHT_CANDIDATES; i++) {
      this.lightPulsePool.push({ x: 0, y: 0, z: 0, color: 0xffffff, intensity: 0, distance: 60 });
    }

    // Generate 256x256 photorealistic procedural sprite textures once
    const softGlowTex = createSoftGlowTexture();
    const smokePuffTex = createSmokePuffTexture();
    const sparkStreakTex = createSparkStreakTexture();
    const plasmaEmberTex = createPlasmaEmberTexture();
    const flareStreakTex = createAnamorphicFlareTexture();
    const shieldHexTex = createShieldHexTexture();
    this.disposables.push(
      softGlowTex,
      smokePuffTex,
      sparkStreakTex,
      plasmaEmberTex,
      flareStreakTex,
      shieldHexTex,
    );

    // 1. Bolt pool (tapered elongated energy bolt / tracer / FTL spear along +Z)
    const boltGeo = new THREE.CylinderGeometry(0.14, 0.24, 1.0, 6);
    boltGeo.rotateX(Math.PI / 2);
    const boltMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.96,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    this.boltPool = this.makePool(boltGeo, boltMat, this.maxBolts, 4);

    // 2. Beam pool (volumetric Fresnel-falloff cylinder along +Z for beams, rail trails, arcs)
    const beamGeo = new THREE.CylinderGeometry(0.5, 0.5, 1.0, 10, 1, true);
    beamGeo.rotateX(Math.PI / 2);
    const beamMat = createVolumetricBeamMaterial();
    this.beamPool = this.makePool(beamGeo, beamMat, this.maxBeams, 4);

    // 3. Contrail pool (crossed X-ribbon InstancedMesh for curving fighter/gunship/drone trails)
    const contrailGeo = createCrossedRibbonGeometry();
    const contrailMat = createContrailMaterial();
    this.contrailPool = this.makePool(contrailGeo, contrailMat, this.maxContrails, 3);

    // 4. Glow sprite pool (GPU camera-facing soft optical flare billboards with depth fade)
    const glowGeo = new THREE.PlaneGeometry(1, 1);
    const glowMat = createBillboardMaterial(softGlowTex, THREE.AdditiveBlending, false);
    this.glowSpritePool = this.makePool(glowGeo, glowMat, this.maxGlowSprites, 6);

    // 5. Fireball puff pool (GPU camera-facing volumetric FBM plasma tongues with depth fade)
    const fireGeo = new THREE.PlaneGeometry(1, 1);
    const fireMat = createVolumetricFireMaterial(smokePuffTex);
    this.firePuffPool = this.makePool(fireGeo, fireMat, this.maxFirePuffs, 5);

    // 6. Dark smoke puff pool (NormalBlending 256x256 FBM cauliflower smoke with internal blackbody heat!)
    const smokeGeo = new THREE.PlaneGeometry(1, 1);
    this.smokeAlphaAttr = new THREE.InstancedBufferAttribute(
      new Float32Array(this.maxSmokePuffs),
      1,
    );
    this.smokeAlphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.smokeHeatAttr = new THREE.InstancedBufferAttribute(
      new Float32Array(this.maxSmokePuffs),
      1,
    );
    this.smokeHeatAttr.setUsage(THREE.DynamicDrawUsage);
    smokeGeo.setAttribute('aAlpha', this.smokeAlphaAttr);
    smokeGeo.setAttribute('aHeat', this.smokeHeatAttr);
    const smokeMat = createVolumetricSmokeMaterial(smokePuffTex);
    this.smokePuffPool = this.makePool(smokeGeo, smokeMat, this.maxSmokePuffs, 2);

    // 7. Anamorphic horizontal flare pool (sleek horizontal Panavision cinema flare bars)
    const flareGeo = new THREE.PlaneGeometry(1, 1);
    const flareMat = createBillboardMaterial(flareStreakTex, THREE.AdditiveBlending, false);
    this.flarePool = this.makePool(flareGeo, flareMat, this.maxFlares, 6);

    // 8. Directional shield ripple & cloak shimmer spherical-cap dome pool
    const shieldGeo = new THREE.SphereGeometry(1.0, 18, 12, 0, Math.PI * 2, 0, Math.PI * 0.46);
    shieldGeo.rotateX(Math.PI / 2); // Apex points along +Z toward incoming threat
    this.shieldPhaseAttr = new THREE.InstancedBufferAttribute(
      new Float32Array(this.maxShieldPatches),
      1,
    );
    this.shieldPhaseAttr.setUsage(THREE.DynamicDrawUsage);
    shieldGeo.setAttribute('aPhase', this.shieldPhaseAttr);
    const shieldMat = createShieldPatchMaterial(shieldHexTex);
    this.shieldPatchPool = this.makePool(shieldGeo, shieldMat, this.maxShieldPatches, 4);

    // 9. Translucent radial GLSL shockwave plane pool (zero solid geometric torus rings!)
    const ringGeo = new THREE.PlaneGeometry(2, 2);
    this.ringOpacityAttr = new THREE.InstancedBufferAttribute(
      new Float32Array(this.maxRings),
      1,
    );
    this.ringOpacityAttr.setUsage(THREE.DynamicDrawUsage);
    ringGeo.setAttribute('aOpacity', this.ringOpacityAttr);
    const ringMat = createShockwaveMaterial();
    this.ringPool = this.makePool(ringGeo, ringMat, this.maxRings, 4);

    // 10. Tumbling dark-metallic armor splinter pool (complements real 3D hull fracture!)
    const debrisGeo = new THREE.DodecahedronGeometry(0.42, 0);
    const debrisMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: 0x3b1204,
      emissiveIntensity: 0.16,
      metalness: 0.86,
      roughness: 0.28,
      flatShading: true,
    });
    this.debrisPool = this.makePool(debrisGeo, debrisMat, this.maxDebris, 1);

    // 11. GPU velocity-aligned razor spark streak pool (armor spall, slag fountains, shrapnel!)
    const sparkGeo = new THREE.PlaneGeometry(1, 1);
    const sparkMat = createSparkStreakMaterial(sparkStreakTex);
    this.sparkStreakPool = this.makePool(sparkGeo, sparkMat, this.maxSparkStreaks, 5);

    // 12. Plasma ember / molten slag core pool (twinkling embers, melt spots, muzzle cores)
    const emberGeo = new THREE.PlaneGeometry(1, 1);
    const emberMat = createBillboardMaterial(plasmaEmberTex, THREE.AdditiveBlending, false);
    this.emberPool = this.makePool(emberGeo, emberMat, this.maxEmbers, 5);

    this.group.add(
      this.debrisPool,
      this.smokePuffPool,
      this.contrailPool,
      this.boltPool,
      this.beamPool,
      this.ringPool,
      this.shieldPatchPool,
      this.firePuffPool,
      this.sparkStreakPool,
      this.emberPool,
      this.glowSpritePool,
      this.flarePool,
    );
  }

  private makePool(
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    maxCount: number,
    renderOrder: number,
  ): THREE.InstancedMesh {
    this.disposables.push(geo, mat);
    const mesh = new THREE.InstancedMesh(geo, mat, maxCount);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.renderOrder = renderOrder;
    mesh.count = 0;

    const c = new THREE.Color(1, 1, 1);
    for (let i = 0; i < maxCount; i++) {
      mesh.setColorAt(i, c);
    }
    if (mesh.instanceColor) {
      mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor.needsUpdate = true;
    }
    this.disposables.push(mesh);
    return mesh;
  }

  public setQuality(quality: GraphicsQuality): void {
    this.quality = quality;
    this.qualityScale = quality === 'low' ? 0.5 : quality === 'medium' ? 0.8 : 1.0;
  }

  /**
   * Convenience all-in-one loader for Wave B (`BattleViewport3D.loadBattle`).
   * Loads both combat events and full battle telemetry/snapshots/hullHits for contrails,
   * progressive hull damage fires, physical surface impact signatures & dynamic light pulses.
   */
  public loadBattle(log: BattleLog): void {
    this.loadEvents(log.events);
    this.loadBattleMeta(log);
  }

  /**
   * Loads battle events (100% backward compatible with v0.1.0 callers).
   */
  public loadEvents(events: BattleEvent[]): void {
    this.battleLog = null;
    this.entityById.clear();
    this.entityIndexById.clear();
    this.contrailTracks = [];
    this.damageTracks = [];
    this.attackerWarpIndices = [];
    this.defenderWarpIndices = [];
    this.unmatchedHullHits = [];

    this.entries = [];
    for (const ev of events) {
      if (!VISUAL_EVENT_TYPES.has(ev.type)) continue;
      const duration = getEventDuration(ev);
      if (duration <= 0) continue;
      this.entries.push({
        event: ev,
        duration,
        seed: hashStringSeed(ev.id),
      });
    }
    this.entries.sort((a, b) => a.event.time - b.event.time);
    this.reset();
  }

  /**
   * Loads battle entities, snapshots & optional `BattleLog.hullHits` for deterministic
   * curving contrails, progressive pre-death hull damage, per-ship warp-in streaks,
   * and exact weapon-specific physical hull impact signatures.
   */
  public loadBattleMeta(log: BattleLog): void {
    this.battleLog = log;
    this.entityById.clear();
    this.entityIndexById.clear();
    this.contrailTracks = [];
    this.damageTracks = [];
    this.attackerWarpIndices = [];
    this.defenderWarpIndices = [];
    this.unmatchedHullHits = [];

    const gunshipAndStrikerTracks: ContrailTrack[] = [];
    const attackerDroneTracks: ContrailTrack[] = [];
    const defenderDroneTracks: ContrailTrack[] = [];

    for (let i = 0; i < log.entities.length; i++) {
      const meta = log.entities[i];
      this.entityById.set(meta.id, meta);
      this.entityIndexById.set(meta.id, i);

      // Warp-in ships present at t = 0
      if (!meta.isDrone && meta.spawnTime <= 0.05) {
        if (meta.side === 'attacker') {
          this.attackerWarpIndices.push(i);
        } else {
          this.defenderWarpIndices.push(i);
        }
      }

      // Contrail-eligible ships: Strikers, Gunships & Drones
      if (meta.isDrone || meta.hullId === 'striker' || meta.hullId === 'gunship') {
        const palette = getFactionContrailPalette(meta.factionId, meta.hullId);
        const track: ContrailTrack = meta.isDrone
          ? {
              entityIndex: i,
              meta,
              isDrone: true,
              windowSec: 0.85,
              maxSegments: 5,
              baseWidth: 0.24,
              nozzleOffset: 0.65,
              headColor: palette.head,
              tailColor: palette.tail,
            }
          : meta.hullId === 'gunship'
            ? {
                entityIndex: i,
                meta,
                isDrone: false,
                windowSec: 1.35,
                maxSegments: 8,
                baseWidth: 0.56,
                nozzleOffset: 2.2,
                headColor: palette.head,
                tailColor: palette.tail,
              }
            : {
                entityIndex: i,
                meta,
                isDrone: false,
                windowSec: 1.15,
                maxSegments: 7,
                baseWidth: 0.38,
                nozzleOffset: 1.45,
                headColor: palette.head,
                tailColor: palette.tail,
              };

        if (!meta.isDrone) {
          gunshipAndStrikerTracks.push(track);
        } else if (meta.side === 'attacker') {
          attackerDroneTracks.push(track);
        } else {
          defenderDroneTracks.push(track);
        }
      }

      // Progressive hull damage emitters for all non-drone ships
      if (!meta.isDrone) {
        this.damageTracks.push({
          entityIndex: i,
          meta,
          seed: hashStringSeed(meta.id),
          maxBreaches: getHullBreachCount(meta.hullId),
          hullScale: Math.max(1.8, meta.radius),
        });
      }
    }

    // Prioritize Strikers & Gunships first, then interleave attacker/defender drones
    // so both fleets always get balanced swarm contrails under every quality cap.
    this.contrailTracks.push(...gunshipAndStrikerTracks);
    const maxDroneLen = Math.max(attackerDroneTracks.length, defenderDroneTracks.length);
    for (let i = 0; i < maxDroneLen; i++) {
      if (i < attackerDroneTracks.length) this.contrailTracks.push(attackerDroneTracks[i]);
      if (i < defenderDroneTracks.length) this.contrailTracks.push(defenderDroneTracks[i]);
    }

    // Link physical HullHitRecords (when present) to weapon_fire entries and track standalone armor hits
    this.linkHullHits(log.hullHits);
  }

  private linkHullHits(hullHits?: HullHitRecord[]): void {
    for (let i = 0; i < this.entries.length; i++) {
      this.entries[i].hullHit = undefined;
    }
    this.unmatchedHullHits = [];
    if (!hullHits || hullHits.length === 0) return;

    // Group hullHits by target entityId for O(1) lookup while pairing with weapon_fire events
    const hitsByTarget = new Map<string, Array<{ hit: HullHitRecord; used: boolean }>>();
    for (let i = 0; i < hullHits.length; i++) {
      const hit = hullHits[i];
      let bucket = hitsByTarget.get(hit.entityId);
      if (!bucket) {
        bucket = [];
        hitsByTarget.set(hit.entityId, bucket);
      }
      bucket.push({ hit, used: false });
    }

    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      const ev = entry.event;
      if (ev.type !== 'weapon_fire' || !ev.targetId) continue;
      const bucket = hitsByTarget.get(ev.targetId);
      if (!bucket) continue;

      let bestSlot: { hit: HullHitRecord; used: boolean } | null = null;
      let bestScore = Infinity;
      for (let j = 0; j < bucket.length; j++) {
        const slot = bucket[j];
        if (slot.used) continue;
        const dt = Math.abs(slot.hit.time - ev.time);
        if (dt > 0.16) continue;
        if (ev.weaponId && slot.hit.weaponId !== ev.weaponId) continue;
        const attackerPenalty =
          ev.actorId && slot.hit.attackerId && slot.hit.attackerId !== ev.actorId ? 0.5 : 0;
        const score = dt + attackerPenalty;
        if (score < bestScore) {
          bestScore = score;
          bestSlot = slot;
        }
      }

      if (bestSlot) {
        bestSlot.used = true;
        entry.hullHit = bestSlot.hit;
      }
    }

    // Preserve unmatched physical hull hits (e.g., AOE torpedo/flak splash or throttled drone hits)
    // so they still erupt with accurate surface-normal armor sparks on the exact struck hull plate!
    for (const bucket of hitsByTarget.values()) {
      for (let j = 0; j < bucket.length; j++) {
        const slot = bucket[j];
        if (slot.used || slot.hit.shieldAbsorbed) continue;
        const duration =
          slot.hit.weaponId === 'heavy_torpedo'
            ? 0.72
            : slot.hit.weaponId === 'rail_artillery'
              ? 0.62
              : slot.hit.weaponId === 'beam_lance'
                ? 0.65
                : 0.42;
        this.unmatchedHullHits.push({
          hit: slot.hit,
          duration,
          seed: hashStringSeed(slot.hit.id),
        });
      }
    }
    this.unmatchedHullHits.sort((a, b) => a.hit.time - b.hit.time);
  }

  public reset(): void {
    this.boltPool.count = 0;
    this.beamPool.count = 0;
    this.contrailPool.count = 0;
    this.glowSpritePool.count = 0;
    this.firePuffPool.count = 0;
    this.smokePuffPool.count = 0;
    this.flarePool.count = 0;
    this.shieldPatchPool.count = 0;
    this.ringPool.count = 0;
    this.debrisPool.count = 0;
    this.sparkStreakPool.count = 0;
    this.emberPool.count = 0;
    this.lightPulseCount = 0;
    this.lightPulsesTime = -9999;
    this.lastUpdateTime = -1;
  }

  public update(timeSec: number, getEntityPos?: EntityPositionLookup): void {
    this.boltCount = 0;
    this.beamCount = 0;
    this.contrailCount = 0;
    this.glowCount = 0;
    this.fireCount = 0;
    this.smokeCount = 0;
    this.flareCount = 0;
    this.shieldPatchCount = 0;
    this.ringCount = 0;
    this.debrisCount = 0;
    this.sparkCount = 0;
    this.emberCount = 0;
    this.lightPulseCount = 0;
    this.lastUpdateTime = timeSec;
    this.lightPulsesTime = timeSec;

    // 1. Render all active combat events in deterministic [timeSec - MAX_EVENT_DURATION, timeSec] window
    if (this.entries.length > 0) {
      const windowStart = timeSec - MAX_EVENT_DURATION;
      let lo = 0;
      let hi = this.entries.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (this.entries[mid].event.time < windowStart) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }

      for (let i = lo; i < this.entries.length; i++) {
        const entry = this.entries[i];
        const ev = entry.event;
        if (ev.time > timeSec) break;
        const age = timeSec - ev.time;
        if (age < 0 || age > entry.duration) continue;

        const u = age / entry.duration;
        this.renderEvent(entry, age, u, timeSec, getEntityPos);
      }
    }

    // 1b. Render standalone physical armor impacts from unmatched BattleLog.hullHits
    if (this.unmatchedHullHits.length > 0) {
      const hitStart = timeSec - MAX_HULL_HIT_DURATION;
      let lo = 0;
      let hi = this.unmatchedHullHits.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (this.unmatchedHullHits[mid].hit.time < hitStart) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }

      for (let i = lo; i < this.unmatchedHullHits.length; i++) {
        const hEntry = this.unmatchedHullHits[i];
        if (hEntry.hit.time > timeSec) break;
        const age = timeSec - hEntry.hit.time;
        if (age < 0 || age > hEntry.duration) continue;
        this.renderStandaloneHullHit(hEntry, age, age / hEntry.duration, timeSec);
      }
    }

    // Record watermarks after event VFX so optional updateDynamicShipFx() can replace
    // only the dynamic ship layer cleanly with zero double-rendering.
    this.saveEventWatermarks();

    // 2. If battleLog metadata/snapshots were loaded, automatically render curving contrails
    //    and progressive pre-death hull damage fires directly from snapshots!
    if (this.battleLog && this.battleLog.snapshots.length > 0) {
      this.renderEngineContrails(timeSec, getEntityPos, undefined);
      this.renderProgressiveDamageFx(timeSec, undefined);
    }

    this.flushPools();
  }

  /**
   * Returns up to 8 brightest currently active dynamic light pulses (explosions, beam strikes,
   * rail impacts, torpedo detonations, flak flashes) sorted by intensity descending so
   * `BattleViewport3D` can drive real dynamic `THREE.PointLight` illumination across ship armor.
   * Calibrated for `THREE.PointLight` with `decay = 1.2` (intensity ~4..45, distance ~38..220).
   */
  public getActiveLightPulses(timeSec: number): VfxLightPulse[] {
    if (Math.abs(timeSec - this.lightPulsesTime) > 1e-4) {
      this.collectLightPulsesStandalone(timeSec);
    }
    if (this.lightPulseCount === 0) return [];

    // Collect & sort active candidates descending by intensity, returning top 8
    const active = this.lightPulsePool.slice(0, this.lightPulseCount);
    active.sort((a, b) => b.intensity - a.intensity);
    const count = Math.min(MAX_LIGHT_PULSES, active.length);
    const out: VfxLightPulse[] = new Array(count);
    for (let i = 0; i < count; i++) {
      const src = active[i];
      out[i] = {
        x: src.x,
        y: src.y,
        z: src.z,
        color: src.color,
        intensity: src.intensity,
        distance: src.distance,
      };
    }
    return out;
  }

  private pushLightPulse(
    pos: THREE.Vector3,
    color: number,
    intensity: number,
    distance: number,
  ): void {
    if (intensity < 0.25 || distance <= 1) return;
    if (this.lightPulseCount < MAX_LIGHT_CANDIDATES) {
      const slot = this.lightPulsePool[this.lightPulseCount++];
      slot.x = pos.x;
      slot.y = pos.y;
      slot.z = pos.z;
      slot.color = color;
      slot.intensity = intensity;
      slot.distance = distance;
      return;
    }

    // Replace weakest slot if this pulse is brighter
    let minIdx = 0;
    let minVal = this.lightPulsePool[0].intensity;
    for (let i = 1; i < MAX_LIGHT_CANDIDATES; i++) {
      if (this.lightPulsePool[i].intensity < minVal) {
        minVal = this.lightPulsePool[i].intensity;
        minIdx = i;
      }
    }
    if (intensity > minVal) {
      const slot = this.lightPulsePool[minIdx];
      slot.x = pos.x;
      slot.y = pos.y;
      slot.z = pos.z;
      slot.color = color;
      slot.intensity = intensity;
      slot.distance = distance;
    }
  }

  /** Lightweight fallback when getActiveLightPulses(timeSec) is queried without a matching update() call. */
  private collectLightPulsesStandalone(timeSec: number): void {
    this.lightPulseCount = 0;
    this.lightPulsesTime = timeSec;
    if (this.entries.length === 0) return;

    const windowStart = timeSec - MAX_EVENT_DURATION;
    let lo = 0;
    let hi = this.entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.entries[mid].event.time < windowStart) lo = mid + 1;
      else hi = mid;
    }

    for (let i = lo; i < this.entries.length; i++) {
      const entry = this.entries[i];
      const ev = entry.event;
      if (ev.time > timeSec) break;
      const age = timeSec - ev.time;
      if (age < 0 || age > entry.duration) continue;
      const u = age / entry.duration;

      if (ev.type === 'capital_destroyed') {
        this.tmpPos.set(ev.position[0], ev.position[1], ev.position[2]);
        const shipRad = this.getEntityRadius(ev.actorId, 10.5);
        const scale = clamp(shipRad / 9.5, 0.9, 1.55);
        if (age < 0.72) {
          const p = 0.55 + 0.45 * Math.sin(age * 28 + entry.seed);
          this.pushLightPulse(this.tmpPos, blackbodyHex(0.74), 16.0 * scale * p, 145 * scale);
        } else if (age < 1.55) {
          const s2u = clamp((age - 0.36) / 1.19, 0, 1);
          const env = s2u < 0.14 ? s2u / 0.14 : Math.pow(1 - (s2u - 0.14) / 0.86, 1.6);
          this.pushLightPulse(this.tmpPos, blackbodyHex(0.95 - s2u * 0.42), 42.0 * scale * env, 215 * scale);
        } else if (age < 4.2) {
          const s3u = clamp((age - 0.45) / 3.75, 0, 1);
          const env = Math.pow(1 - s3u, 1.45);
          this.pushLightPulse(this.tmpPos, blackbodyHex(0.68 - s3u * 0.44), 24.0 * scale * env, 175 * scale);
        }
      } else if (ev.type === 'ship_destroyed') {
        this.tmpPos.set(ev.position[0], ev.position[1], ev.position[2]);
        const meta = ev.actorId ? this.entityById.get(ev.actorId) : undefined;
        const scale = meta?.isDrone ? 0.42 : meta ? clamp(meta.radius / 4.2, 0.65, 1.65) : 1.0;
        const env = u < 0.12 ? u / 0.12 : Math.pow(1 - (u - 0.12) / 0.88, 1.55);
        this.pushLightPulse(this.tmpPos, blackbodyHex(0.92 - u * 0.6), 19.0 * scale * env, 95 * scale);
      } else if (ev.type === 'flak_burst' && u < 0.42) {
        this.tmpPos.set(ev.position[0], ev.position[1], ev.position[2]);
        const ff = Math.pow(1 - u / 0.42, 1.35);
        this.pushLightPulse(this.tmpPos, blackbodyHex(0.78 - u * 0.6), 10.5 * ff, 68);
      } else if (ev.type === 'weapon_fire' && ev.targetPosition) {
        const w = ev.weaponId;
        if (w === 'beam_lance') {
          const env = u < 0.12 ? u / 0.12 : Math.pow(1 - (u - 0.12) / 0.88, 1.25);
          this.tmpPos.set(ev.targetPosition[0], ev.targetPosition[1], ev.targetPosition[2]);
          this.pushLightPulse(this.tmpPos, blackbodyHex(0.86), 13.5 * env, 74);
        } else if (w === 'rail_artillery' && u >= 0.16) {
          const iu = (u - 0.16) / 0.84;
          const ifx = Math.pow(1 - iu, 1.45);
          this.tmpPos.set(ev.targetPosition[0], ev.targetPosition[1], ev.targetPosition[2]);
          this.pushLightPulse(this.tmpPos, iu < 0.25 ? 0x9ae6ff : blackbodyHex(0.82 - iu * 0.45), 17.5 * ifx, 86);
        } else if (w === 'heavy_torpedo' && u >= 0.76) {
          const du = (u - 0.76) / 0.24;
          const fade = Math.pow(1 - du, 1.3);
          this.tmpPos.set(ev.targetPosition[0], ev.targetPosition[1], ev.targetPosition[2]);
          this.pushLightPulse(this.tmpPos, blackbodyHex(0.88 - du * 0.5), 22.5 * fade, 108);
        }
      }
    }
  }

  /**
   * Optional Wave B hook (`camera-postfx`) to feed live interpolated ship poses & HP directly
   * into curving engine contrails and progressive pre-death hull damage fires/smoke/sparks.
   * Safe to call right after `update()` on the same frame — replaces only the dynamic ship
   * FX layer using saved pool watermarks so nothing is double-rendered.
   */
  public updateDynamicShipFx(
    timeSec: number,
    entities: BattleEntityMeta[],
    getLiveState: EntityLiveStateLookup,
  ): void {
    if (Math.abs(timeSec - this.lastUpdateTime) < 1e-5) {
      this.restoreEventWatermarks();
      this.contrailCount = 0;
    }

    if (this.battleLog && this.battleLog.snapshots.length > 0) {
      this.renderEngineContrails(timeSec, undefined, getLiveState);
    }

    if (this.damageTracks.length > 0) {
      this.renderProgressiveDamageFx(timeSec, getLiveState);
    } else if (entities.length > 0) {
      this.renderProgressiveDamageFxFromEntities(timeSec, entities, getLiveState);
    }

    this.flushPools();
  }

  private saveEventWatermarks(): void {
    this.eventWatermarks.bolt = this.boltCount;
    this.eventWatermarks.beam = this.beamCount;
    this.eventWatermarks.glow = this.glowCount;
    this.eventWatermarks.fire = this.fireCount;
    this.eventWatermarks.smoke = this.smokeCount;
    this.eventWatermarks.flare = this.flareCount;
    this.eventWatermarks.ring = this.ringCount;
    this.eventWatermarks.shield = this.shieldPatchCount;
    this.eventWatermarks.debris = this.debrisCount;
    this.eventWatermarks.spark = this.sparkCount;
    this.eventWatermarks.ember = this.emberCount;
  }

  private restoreEventWatermarks(): void {
    this.boltCount = this.eventWatermarks.bolt;
    this.beamCount = this.eventWatermarks.beam;
    this.glowCount = this.eventWatermarks.glow;
    this.fireCount = this.eventWatermarks.fire;
    this.smokeCount = this.eventWatermarks.smoke;
    this.flareCount = this.eventWatermarks.flare;
    this.ringCount = this.eventWatermarks.ring;
    this.shieldPatchCount = this.eventWatermarks.shield;
    this.debrisCount = this.eventWatermarks.debris;
    this.sparkCount = this.eventWatermarks.spark;
    this.emberCount = this.eventWatermarks.ember;
  }

  private flushPools(): void {
    this.commitPool(this.boltPool, this.boltCount);
    this.commitPool(this.beamPool, this.beamCount);
    this.commitPool(this.contrailPool, this.contrailCount);
    this.commitPool(this.glowSpritePool, this.glowCount);
    this.commitPool(this.firePuffPool, this.fireCount);
    this.commitPool(this.smokePuffPool, this.smokeCount, this.smokeAlphaAttr, this.smokeHeatAttr);
    this.commitPool(this.flarePool, this.flareCount);
    this.commitPool(this.shieldPatchPool, this.shieldPatchCount, this.shieldPhaseAttr);
    this.commitPool(this.ringPool, this.ringCount, this.ringOpacityAttr);
    this.commitPool(this.debrisPool, this.debrisCount);
    this.commitPool(this.sparkStreakPool, this.sparkCount);
    this.commitPool(this.emberPool, this.emberCount);
  }

  private commitPool(
    mesh: THREE.InstancedMesh,
    count: number,
    extraAttr?: THREE.InstancedBufferAttribute,
    extraAttr2?: THREE.InstancedBufferAttribute,
  ): void {
    mesh.count = count;
    if (count > 0) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) {
        mesh.instanceColor.needsUpdate = true;
      }
      if (extraAttr) {
        extraAttr.needsUpdate = true;
      }
      if (extraAttr2) {
        extraAttr2.needsUpdate = true;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Low-level Pool Push Helpers (zero heap allocations)
  // ---------------------------------------------------------------------------

  private pushBolt(
    pos: THREE.Vector3,
    dir: THREE.Vector3,
    thickness: number,
    length: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const cap = Math.floor(this.maxBolts * this.qualityScale);
    if (this.boltCount >= cap || length <= 0.02 || thickness <= 0.01) return;
    this.tmpDir.copy(dir);
    if (this.tmpDir.lengthSq() < 1e-6) {
      this.tmpDir.set(0, 0, 1);
    } else {
      this.tmpDir.normalize();
    }
    this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);
    this.tmpScale.set(thickness, thickness, length);
    this.tmpMat.compose(pos, this.tmpQuat, this.tmpScale);
    this.boltPool.setMatrixAt(this.boltCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.boltPool.setColorAt(this.boltCount, this.tmpColor);
    this.boltCount++;
  }

  /**
   * Pushes a GPU velocity-aligned razor spark streak using the 256x256 spark texture.
   * Column 0 encodes `dir * length`, column 1.x encodes streak `thickness`, column 3 encodes `pos`.
   */
  private pushSparkStreak(
    pos: THREE.Vector3,
    dir: THREE.Vector3,
    thickness: number,
    length: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const cap = Math.floor(this.maxSparkStreaks * this.qualityScale);
    if (this.sparkCount >= cap || length <= 0.04 || thickness <= 0.01) return;
    const lenSq = dir.lengthSq();
    const invLen = lenSq > 1e-6 ? 1 / Math.sqrt(lenSq) : 0;
    const dx = invLen > 0 ? dir.x * invLen : 0;
    const dy = invLen > 0 ? dir.y * invLen : 1;
    const dz = invLen > 0 ? dir.z * invLen : 0;

    const e = this.tmpMat.elements;
    e[0] = dx * length;
    e[1] = dy * length;
    e[2] = dz * length;
    e[3] = 0;
    e[4] = thickness;
    e[5] = 0;
    e[6] = 0;
    e[7] = 0;
    e[8] = 0;
    e[9] = 0;
    e[10] = 1;
    e[11] = 0;
    e[12] = pos.x;
    e[13] = pos.y;
    e[14] = pos.z;
    e[15] = 1;

    this.sparkStreakPool.setMatrixAt(this.sparkCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.sparkStreakPool.setColorAt(this.sparkCount, this.tmpColor);
    this.sparkCount++;
  }

  /** Pushes a 256x256 incandescent plasma ember / molten slag droplet billboard with angular rotation. */
  private pushEmber(
    pos: THREE.Vector3,
    diameter: number,
    rotRad: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const cap = Math.floor(this.maxEmbers * this.qualityScale);
    if (this.emberCount >= cap || diameter <= 0.02) return;
    this.writeBillboardMatrix(pos, diameter, diameter, rotRad);
    this.emberPool.setMatrixAt(this.emberCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.emberPool.setColorAt(this.emberCount, this.tmpColor);
    this.emberCount++;
  }

  private pushBeamSegment(
    start: THREE.Vector3,
    end: THREE.Vector3,
    radius: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const cap = Math.floor(this.maxBeams * this.qualityScale);
    if (this.beamCount >= cap || radius <= 0.008) return;
    this.tmpDir.subVectors(end, start);
    const len = this.tmpDir.length();
    if (len < 0.04) return;
    this.tmpDir.multiplyScalar(1 / len);
    this.tmpMid.addVectors(start, end).multiplyScalar(0.5);
    this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);
    this.tmpScale.set(radius, radius, len);
    this.tmpMat.compose(this.tmpMid, this.tmpQuat, this.tmpScale);
    this.beamPool.setMatrixAt(this.beamCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.beamPool.setColorAt(this.beamCount, this.tmpColor);
    this.beamCount++;
  }

  private pushContrailSegment(
    start: THREE.Vector3,
    end: THREE.Vector3,
    width: number,
    r: number,
    g: number,
    b: number,
    budgetCap: number,
  ): void {
    if (this.contrailCount >= budgetCap || width <= 0.01) return;
    this.tmpDir.subVectors(end, start);
    const len = this.tmpDir.length();
    if (len < 0.04 || len > 42) return;
    this.tmpDir.multiplyScalar(1 / len);
    this.tmpMid.addVectors(start, end).multiplyScalar(0.5);
    this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);
    // Slight 1.16x overlap blends adjacent ribbon segments seamlessly around tight turns
    this.tmpScale.set(width, width, len * 1.16);
    this.tmpMat.compose(this.tmpMid, this.tmpQuat, this.tmpScale);
    this.contrailPool.setMatrixAt(this.contrailCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.contrailPool.setColorAt(this.contrailCount, this.tmpColor);
    this.contrailCount++;
  }

  private writeBillboardMatrix(
    pos: THREE.Vector3,
    width: number,
    height: number,
    rotRad: number,
  ): void {
    const c = rotRad === 0 ? 1 : Math.cos(rotRad);
    const s = rotRad === 0 ? 0 : Math.sin(rotRad);
    const e = this.tmpMat.elements;
    e[0] = width * c;
    e[1] = width * s;
    e[2] = 0;
    e[3] = 0;
    e[4] = -height * s;
    e[5] = height * c;
    e[6] = 0;
    e[7] = 0;
    e[8] = 0;
    e[9] = 0;
    e[10] = 1;
    e[11] = 0;
    e[12] = pos.x;
    e[13] = pos.y;
    e[14] = pos.z;
    e[15] = 1;
  }

  private pushGlowSprite(
    pos: THREE.Vector3,
    diameter: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const cap = Math.floor(this.maxGlowSprites * this.qualityScale);
    if (this.glowCount >= cap || diameter <= 0.02) return;
    this.writeBillboardMatrix(pos, diameter, diameter, 0);
    this.glowSpritePool.setMatrixAt(this.glowCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.glowSpritePool.setColorAt(this.glowCount, this.tmpColor);
    this.glowCount++;
  }

  private pushFirePuff(
    pos: THREE.Vector3,
    diameter: number,
    rotRad: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const cap = Math.floor(this.maxFirePuffs * this.qualityScale);
    if (this.fireCount >= cap || diameter <= 0.02) return;
    this.writeBillboardMatrix(pos, diameter, diameter, rotRad);
    this.firePuffPool.setMatrixAt(this.fireCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.firePuffPool.setColorAt(this.fireCount, this.tmpColor);
    this.fireCount++;
  }

  private pushSmokePuff(
    pos: THREE.Vector3,
    diameter: number,
    rotRad: number,
    r: number,
    g: number,
    b: number,
    alpha: number,
    heat = 0,
  ): void {
    const cap = Math.floor(this.maxSmokePuffs * this.qualityScale);
    if (this.smokeCount >= cap || diameter <= 0.02 || alpha <= 0.01) return;
    this.writeBillboardMatrix(pos, diameter, diameter, rotRad);
    this.smokePuffPool.setMatrixAt(this.smokeCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.smokePuffPool.setColorAt(this.smokeCount, this.tmpColor);
    this.smokeAlphaAttr.setX(this.smokeCount, clamp(alpha, 0, 1));
    this.smokeHeatAttr.setX(this.smokeCount, clamp(heat, 0, 1));
    this.smokeCount++;
  }

  private pushAnamorphicFlare(
    pos: THREE.Vector3,
    width: number,
    height: number,
    r: number,
    g: number,
    b: number,
    tiltRad = 0,
  ): void {
    const cap = Math.floor(this.maxFlares * this.qualityScale);
    if (this.flareCount >= cap || width <= 0.05 || height <= 0.02) return;
    this.writeBillboardMatrix(pos, width, height, tiltRad);
    this.flarePool.setMatrixAt(this.flareCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.flarePool.setColorAt(this.flareCount, this.tmpColor);
    this.flareCount++;
  }

  private pushShieldPatch(
    pos: THREE.Vector3,
    facingDir: THREE.Vector3,
    radius: number,
    phase: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const cap = Math.floor(this.maxShieldPatches * this.qualityScale);
    if (this.shieldPatchCount >= cap || radius <= 0.05) return;
    this.tmpDir.copy(facingDir);
    if (this.tmpDir.lengthSq() < 1e-6) {
      this.tmpDir.set(1, 0, 0);
    } else {
      this.tmpDir.normalize();
    }
    this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);
    this.tmpScale.setScalar(radius);
    this.tmpMat.compose(pos, this.tmpQuat, this.tmpScale);
    this.shieldPatchPool.setMatrixAt(this.shieldPatchCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.shieldPatchPool.setColorAt(this.shieldPatchCount, this.tmpColor);
    this.shieldPhaseAttr.setX(this.shieldPatchCount, clamp(phase, 0, 1));
    this.shieldPatchCount++;
  }

  private pushRing(
    pos: THREE.Vector3,
    quat: THREE.Quaternion,
    radius: number,
    opacity: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const cap = Math.floor(this.maxRings * this.qualityScale);
    const clampedOpacity = clamp(opacity, 0, 0.42);
    if (this.ringCount >= cap || radius <= 0.02 || clampedOpacity <= 0.005) return;
    this.tmpScale.set(radius, radius, 1);
    this.tmpMat.compose(pos, quat, this.tmpScale);
    this.ringPool.setMatrixAt(this.ringCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.ringPool.setColorAt(this.ringCount, this.tmpColor);
    this.ringOpacityAttr.setX(this.ringCount, clampedOpacity);
    this.ringCount++;
  }

  private pushDebris(
    pos: THREE.Vector3,
    rotX: number,
    rotY: number,
    rotZ: number,
    scaleX: number,
    scaleY: number,
    scaleZ: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const cap = Math.floor(this.maxDebris * this.qualityScale);
    if (this.debrisCount >= cap) return;
    this.tmpEuler.set(rotX, rotY, rotZ);
    this.tmpQuat.setFromEuler(this.tmpEuler);
    this.tmpScale.set(scaleX, scaleY, scaleZ);
    this.tmpMat.compose(pos, this.tmpQuat, this.tmpScale);
    this.debrisPool.setMatrixAt(this.debrisCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.debrisPool.setColorAt(this.debrisCount, this.tmpColor);
    this.debrisCount++;
  }

  /**
   * Resolves exact world-space hull impact coordinate and outward surface normal from a
   * `HullHitRecord` by transforming `localPos` and `localNormal` with the target ship's pose.
   */
  private resolveHullHitSurface(
    hit: HullHitRecord | undefined,
    sampleTime: number,
    fallbackPos: THREE.Vector3,
    fallbackIncomingDir: THREE.Vector3,
    outPos: THREE.Vector3,
    outNormal: THREE.Vector3,
    outImpactDir: THREE.Vector3,
  ): boolean {
    if (hit) {
      outImpactDir.set(hit.impactDirWorld[0], hit.impactDirWorld[1], hit.impactDirWorld[2]);
      if (outImpactDir.lengthSq() > 1e-6) {
        outImpactDir.normalize();
      } else {
        outImpactDir.copy(fallbackIncomingDir);
      }

      const entityIdx = this.entityIndexById.get(hit.entityId);
      if (entityIdx !== undefined && this.battleLog) {
        const poseTime = hit.isKillingBlow ? hit.time : sampleTime;
        const pose = this.sampleEntityPoseAtTime(poseTime, entityIdx, this.tmpPos3, this.tmpQuat);
        if (pose) {
          this.tmpOffset.set(hit.localPos[0], hit.localPos[1], hit.localPos[2]).applyQuaternion(this.tmpQuat);
          outPos.copy(this.tmpPos3).add(this.tmpOffset);
          outNormal.set(hit.localNormal[0], hit.localNormal[1], hit.localNormal[2]).applyQuaternion(this.tmpQuat);
          if (outNormal.lengthSq() > 1e-6) {
            outNormal.normalize();
          } else {
            outNormal.copy(outImpactDir).multiplyScalar(-1);
          }
          return true;
        }
      }
    }

    outPos.copy(fallbackPos);
    outImpactDir.copy(fallbackIncomingDir);
    outNormal.copy(fallbackIncomingDir).multiplyScalar(-1);
    return false;
  }

  // ---------------------------------------------------------------------------
  // Snapshot Sampling & Lookup Utilities (100% deterministic for any timeSec)
  // ---------------------------------------------------------------------------

  private findSnapshotBracket(t: number, out: SnapshotBracket): boolean {
    const snaps = this.battleLog?.snapshots;
    if (!snaps || snaps.length === 0) return false;
    const lastIdx = snaps.length - 1;

    let idxA = 0;
    let idxB = 0;
    if (t <= snaps[0].time) {
      idxA = 0;
      idxB = 0;
    } else if (t >= snaps[lastIdx].time) {
      idxA = lastIdx;
      idxB = lastIdx;
    } else {
      let lo = 0;
      let hi = lastIdx;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >>> 1;
        if (snaps[mid].time <= t) lo = mid;
        else hi = mid;
      }
      idxA = lo;
      idxB = hi;
    }

    const snapA = snaps[idxA];
    const snapB = snaps[idxB];
    const span = snapB.time - snapA.time;
    out.snapA = snapA;
    out.snapB = snapB;
    out.snapPrev = snaps[Math.max(0, idxA - 1)];
    out.snapNext = snaps[Math.min(lastIdx, idxB + 1)];
    out.alpha = span > 1e-5 ? clamp((t - snapA.time) / span, 0, 1) : 0;
    return true;
  }

  private getFrameForEntity(
    frames: EntityFrameState[],
    entityIndex: number,
  ): EntityFrameState | undefined {
    const direct = frames[entityIndex];
    if (direct && direct.entityIndex === entityIndex) return direct;
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].entityIndex === entityIndex) return frames[i];
    }
    return undefined;
  }

  /** Catmull-Rom spline interpolation across 4 snapshot frames for silky curving trails. */
  private sampleCatmullRomPosition(
    bracket: SnapshotBracket,
    entityIndex: number,
    out: THREE.Vector3,
  ): boolean {
    const fA = this.getFrameForEntity(bracket.snapA.entities, entityIndex);
    const fB = this.getFrameForEntity(bracket.snapB.entities, entityIndex);
    if (!fA && !fB) return false;
    const a = fA ?? fB!;
    const b = fB ?? fA!;
    if (!a.alive && !b.alive) return false;

    const u = bracket.alpha;
    const f0 = this.getFrameForEntity(bracket.snapPrev.entities, entityIndex);
    const f3 = this.getFrameForEntity(bracket.snapNext.entities, entityIndex);
    const p0 = f0 && f0.alive ? f0 : a;
    const p3 = f3 && f3.alive ? f3 : b;

    const u2 = u * u;
    const u3 = u2 * u;

    out.set(
      0.5 *
        (2 * a.x +
          (-p0.x + b.x) * u +
          (2 * p0.x - 5 * a.x + 4 * b.x - p3.x) * u2 +
          (-p0.x + 3 * a.x - 3 * b.x + p3.x) * u3),
      0.5 *
        (2 * a.y +
          (-p0.y + b.y) * u +
          (2 * p0.y - 5 * a.y + 4 * b.y - p3.y) * u2 +
          (-p0.y + 3 * a.y - 3 * b.y + p3.y) * u3),
      0.5 *
        (2 * a.z +
          (-p0.z + b.z) * u +
          (2 * p0.z - 5 * a.z + 4 * b.z - p3.z) * u2 +
          (-p0.z + 3 * a.z - 3 * b.z + p3.z) * u3),
    );
    return true;
  }

  private sampleEntityPoseAtTime(
    timeSec: number,
    entityIndex: number,
    outPos: THREE.Vector3,
    outQuat: THREE.Quaternion,
  ): { alive: boolean; hp: number; cloaked: boolean } | null {
    const bracket = this.ensureTrailBracket(0);
    if (!this.findSnapshotBracket(timeSec, bracket)) return null;
    const fA = this.getFrameForEntity(bracket.snapA.entities, entityIndex);
    const fB = this.getFrameForEntity(bracket.snapB.entities, entityIndex);
    if (!fA && !fB) return null;
    const a = fA ?? fB!;
    const b = fB ?? fA!;
    const alpha = bracket.alpha;

    outPos.set(
      a.x + (b.x - a.x) * alpha,
      a.y + (b.y - a.y) * alpha,
      a.z + (b.z - a.z) * alpha,
    );
    this.tmpQuatA.set(a.qx, a.qy, a.qz, a.qw);
    this.tmpQuatB.set(b.qx, b.qy, b.qz, b.qw);
    if (this.tmpQuatA.lengthSq() > 1e-4 && this.tmpQuatB.lengthSq() > 1e-4) {
      this.tmpQuatA.normalize();
      this.tmpQuatB.normalize();
      outQuat.slerpQuaternions(this.tmpQuatA, this.tmpQuatB, alpha);
    } else {
      outQuat.identity();
    }
    return {
      alive: alpha < 0.5 ? a.alive : b.alive,
      hp: a.hp + (b.hp - a.hp) * alpha,
      cloaked: alpha < 0.5 ? a.cloaked : b.cloaked,
    };
  }

  private ensureTrailBracket(slot: number): SnapshotBracket {
    while (this.trailBracketPool.length <= slot) {
      const dummy: BattleSnapshot = { time: 0, entities: [] };
      this.trailBracketPool.push({
        snapA: dummy,
        snapB: dummy,
        snapPrev: dummy,
        snapNext: dummy,
        alpha: 0,
      });
    }
    return this.trailBracketPool[slot];
  }

  private resolveEndpoints(
    ev: BattleEvent,
    liveTrack: boolean,
    getEntityPos?: EntityPositionLookup,
  ): boolean {
    let hasStart = false;
    if (liveTrack && ev.actorId && getEntityPos) {
      hasStart = getEntityPos(ev.actorId, this.tmpStart);
    }
    if (!hasStart) {
      this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    }

    let hasEnd = false;
    if (liveTrack && ev.targetId && getEntityPos) {
      hasEnd = getEntityPos(ev.targetId, this.tmpEnd);
    }
    if (!hasEnd && ev.targetPosition) {
      this.tmpEnd.set(ev.targetPosition[0], ev.targetPosition[1], ev.targetPosition[2]);
      hasEnd = true;
    }
    return hasEnd;
  }

  private getEntityRadius(entityId?: string, fallback = 3.5): number {
    if (!entityId) return fallback;
    const meta = this.entityById.get(entityId);
    return meta ? Math.max(1.2, meta.radius) : fallback;
  }

  private getEntityFaction(entityId?: string): FactionId | null {
    if (!entityId) return null;
    return this.entityById.get(entityId)?.factionId ?? null;
  }

  // ---------------------------------------------------------------------------
  // UPGRADE 2: Curving Volumetric Engine Contrails / Ion Ribbons
  // ---------------------------------------------------------------------------

  private renderEngineContrails(
    timeSec: number,
    getEntityPos?: EntityPositionLookup,
    getLiveState?: EntityLiveStateLookup,
  ): void {
    const log = this.battleLog;
    if (!log || log.snapshots.length < 2 || this.contrailTracks.length === 0) return;

    const budget = getContrailBudget(this.quality);
    if (budget <= 0) return;

    // Quality-scaled segment density per ship class
    const droneSegs = this.quality === 'low' ? 3 : this.quality === 'medium' ? 4 : 5;
    const fighterSegs = this.quality === 'low' ? 5 : this.quality === 'medium' ? 6 : 8;

    // Precompute snapshot brackets for the 3 distinct trail windows ONCE per frame!
    // Slot 0 = current timeSec
    // Slots 1..8 = gunship (1.35s, fighterSegs steps)
    // Slots 9..16 = striker (1.15s, fighterSegs steps)
    // Slots 17..21 = drone (0.85s, droneSegs steps)
    const nowBracket = this.ensureTrailBracket(0);
    if (!this.findSnapshotBracket(timeSec, nowBracket)) return;

    const gunshipOffset = 1;
    const strikerOffset = 1 + fighterSegs;
    const droneOffset = strikerOffset + fighterSegs;

    for (let s = 1; s <= fighterSegs; s++) {
      this.findSnapshotBracket(Math.max(0, timeSec - (s / fighterSegs) * 1.35), this.ensureTrailBracket(gunshipOffset + s - 1));
      this.findSnapshotBracket(Math.max(0, timeSec - (s / fighterSegs) * 1.15), this.ensureTrailBracket(strikerOffset + s - 1));
    }
    for (let s = 1; s <= droneSegs; s++) {
      this.findSnapshotBracket(Math.max(0, timeSec - (s / droneSegs) * 0.85), this.ensureTrailBracket(droneOffset + s - 1));
    }

    // Count active drones so if a mega-swarm exceeds budget we stride evenly across all drones
    let nonDroneSegmentsNeeded = 0;
    let activeDrones = 0;
    for (let i = 0; i < this.contrailTracks.length; i++) {
      const tr = this.contrailTracks[i];
      const meta = tr.meta;
      if (timeSec <= meta.spawnTime + 0.14) continue;
      if (meta.deathTime !== null && timeSec >= meta.deathTime) continue;
      if (tr.isDrone) activeDrones++;
      else nonDroneSegmentsNeeded += fighterSegs;
    }

    const remainingForDrones = Math.max(0, budget - nonDroneSegmentsNeeded);
    const maxDronesInBudget = Math.max(1, Math.floor(remainingForDrones / droneSegs));
    const droneStride = activeDrones > maxDronesInBudget ? activeDrones / maxDronesInBudget : 1;
    let droneCursor = 0;
    let nextDronePick = 0;

    for (let i = 0; i < this.contrailTracks.length; i++) {
      if (this.contrailCount >= budget) break;
      const tr = this.contrailTracks[i];
      const meta = tr.meta;

      if (timeSec <= meta.spawnTime + 0.14) continue;
      if (meta.deathTime !== null && timeSec >= meta.deathTime) continue;

      if (tr.isDrone) {
        if (droneCursor + 1e-4 < nextDronePick) {
          droneCursor++;
          continue;
        }
        droneCursor++;
        nextDronePick += droneStride;
      }

      // Determine exact current ship head pose & cloak state
      let isCloaked = false;
      let hasHead = false;
      let hasQuat = false;
      if (getLiveState) {
        const live = getLiveState(tr.entityIndex);
        if (!live || !live.alive) continue;
        if (live.cloaked) continue;
        this.tmpPrev.copy(live.pos);
        this.tmpQuat.copy(live.quat);
        hasHead = true;
        hasQuat = true;
      } else {
        const fA = this.getFrameForEntity(nowBracket.snapA.entities, tr.entityIndex);
        const fB = this.getFrameForEntity(nowBracket.snapB.entities, tr.entityIndex);
        if (!fA && !fB) continue;
        const a = fA ?? fB!;
        const b = fB ?? fA!;
        isCloaked = nowBracket.alpha < 0.5 ? a.cloaked : b.cloaked;
        if (isCloaked || (!a.alive && !b.alive)) continue;

        if (getEntityPos && getEntityPos(meta.id, this.tmpPrev)) {
          hasHead = true;
        } else {
          hasHead = this.sampleCatmullRomPosition(nowBracket, tr.entityIndex, this.tmpPrev);
        }

        this.tmpQuatA.set(a.qx, a.qy, a.qz, a.qw);
        this.tmpQuatB.set(b.qx, b.qy, b.qz, b.qw);
        if (this.tmpQuatA.lengthSq() > 1e-4 && this.tmpQuatB.lengthSq() > 1e-4) {
          this.tmpQuatA.normalize();
          this.tmpQuatB.normalize();
          this.tmpQuat.slerpQuaternions(this.tmpQuatA, this.tmpQuatB, nowBracket.alpha);
          hasQuat = true;
        }
      }

      if (!hasHead) continue;

      // Offset trail origin smoothly to the rear thruster nozzle (-Z in local ship frame)
      if (hasQuat) {
        this.tmpForward.set(0, 0, 1).applyQuaternion(this.tmpQuat);
        this.tmpPrev.addScaledVector(this.tmpForward, -tr.nozzleOffset);
      }

      const segCount = tr.isDrone ? droneSegs : fighterSegs;
      const bracketBase = tr.isDrone
        ? droneOffset
        : meta.hullId === 'gunship'
          ? gunshipOffset
          : strikerOffset;
      const trailAgeMax = Math.min(tr.windowSec, Math.max(0.08, timeSec - meta.spawnTime));

      const hr = tr.headColor[0];
      const hg = tr.headColor[1];
      const hb = tr.headColor[2];
      const trR = tr.tailColor[0];
      const trG = tr.tailColor[1];
      const trB = tr.tailColor[2];

      // Sample curving ribbon backward along historical snapshots
      for (let s = 1; s <= segCount; s++) {
        const sampleTime = timeSec - (s / segCount) * tr.windowSec;
        if (sampleTime < meta.spawnTime) break;

        const bracket = this.ensureTrailBracket(bracketBase + s - 1);
        if (!this.sampleCatmullRomPosition(bracket, tr.entityIndex, this.tmpNext)) break;

        // Taper width and color smoothly along ribbon length
        const uMid = (s - 0.5) / segCount;
        const spawnFade = clamp(trailAgeMax / tr.windowSec, 0.25, 1.0);
        const fade = Math.pow(1 - uMid, 1.4) * spawnFade * (tr.isDrone ? 0.82 : 0.95);
        const width = tr.baseWidth * (1 - uMid * 0.72);

        const r = (hr + (trR - hr) * uMid) * fade;
        const g = (hg + (trG - hg) * uMid) * fade;
        const b = (hb + (trB - hb) * uMid) * fade;

        this.pushContrailSegment(this.tmpPrev, this.tmpNext, width, r, g, b, budget);
        this.tmpPrev.copy(this.tmpNext);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // UPGRADE 7: Progressive Pre-Death Hull Damage Fires, Smoke & Sparks (< 50% HP)
  // ---------------------------------------------------------------------------

  private renderProgressiveDamageFx(
    timeSec: number,
    getLiveState?: EntityLiveStateLookup,
  ): void {
    const log = this.battleLog;
    if (!log || this.damageTracks.length === 0) return;

    const nowBracket = this.ensureTrailBracket(0);
    const hasSnapshots = !getLiveState && this.findSnapshotBracket(timeSec, nowBracket);
    if (!getLiveState && !hasSnapshots) return;

    for (let i = 0; i < this.damageTracks.length; i++) {
      const tr = this.damageTracks[i];
      const meta = tr.meta;
      if (timeSec < meta.spawnTime) continue;
      if (meta.deathTime !== null && timeSec >= meta.deathTime) continue;
      if (meta.maxHp <= 0) continue;

      let hp = meta.maxHp;
      let alive = false;
      let cloaked = false;

      if (getLiveState) {
        const live = getLiveState(tr.entityIndex);
        if (!live || !live.alive) continue;
        hp = live.hp;
        alive = live.alive;
        cloaked = Boolean(live.cloaked);
        this.tmpStart.copy(live.pos);
        this.tmpQuat.copy(live.quat);
      } else {
        const fA = this.getFrameForEntity(nowBracket.snapA.entities, tr.entityIndex);
        const fB = this.getFrameForEntity(nowBracket.snapB.entities, tr.entityIndex);
        if (!fA && !fB) continue;
        const a = fA ?? fB!;
        const b = fB ?? fA!;
        const alpha = nowBracket.alpha;
        alive = alpha < 0.5 ? a.alive : b.alive;
        cloaked = alpha < 0.5 ? a.cloaked : b.cloaked;
        if (!alive) continue;
        hp = a.hp + (b.hp - a.hp) * alpha;

        this.tmpStart.set(
          a.x + (b.x - a.x) * alpha,
          a.y + (b.y - a.y) * alpha,
          a.z + (b.z - a.z) * alpha,
        );
        this.tmpQuatA.set(a.qx, a.qy, a.qz, a.qw);
        this.tmpQuatB.set(b.qx, b.qy, b.qz, b.qw);
        if (this.tmpQuatA.lengthSq() > 1e-4 && this.tmpQuatB.lengthSq() > 1e-4) {
          this.tmpQuatA.normalize();
          this.tmpQuatB.normalize();
          this.tmpQuat.slerpQuaternions(this.tmpQuatA, this.tmpQuatB, alpha);
        } else {
          this.tmpQuat.identity();
        }
      }

      if (!alive || cloaked) continue;
      const hpRatio = hp / meta.maxHp;
      if (hpRatio >= 0.5) continue;

      this.emitShipHullDamageFx(
        timeSec,
        this.tmpStart,
        this.tmpQuat,
        hpRatio,
        tr.seed,
        tr.maxBreaches,
        tr.hullScale,
      );
    }
  }

  private renderProgressiveDamageFxFromEntities(
    timeSec: number,
    entities: BattleEntityMeta[],
    getLiveState: EntityLiveStateLookup,
  ): void {
    for (let i = 0; i < entities.length; i++) {
      const meta = entities[i];
      if (meta.isDrone || meta.maxHp <= 0) continue;
      if (timeSec < meta.spawnTime) continue;
      if (meta.deathTime !== null && timeSec >= meta.deathTime) continue;
      const live = getLiveState(i);
      if (!live || !live.alive || live.cloaked) continue;
      const hpRatio = live.hp / meta.maxHp;
      if (hpRatio >= 0.5) continue;

      this.emitShipHullDamageFx(
        timeSec,
        live.pos,
        live.quat,
        hpRatio,
        hashStringSeed(meta.id),
        getHullBreachCount(meta.hullId),
        Math.max(1.8, meta.radius),
      );
    }
  }

  private emitShipHullDamageFx(
    timeSec: number,
    shipPos: THREE.Vector3,
    shipQuat: THREE.Quaternion,
    hpRatio: number,
    entitySeed: number,
    maxBreaches: number,
    hullScale: number,
  ): void {
    const severity = clamp((0.5 - hpRatio) / 0.5, 0, 1);
    const qualityCap = this.quality === 'low' ? Math.max(1, Math.ceil(maxBreaches * 0.5)) : maxBreaches;
    const activeCount = Math.min(qualityCap, Math.max(1, Math.ceil(severity * maxBreaches)));

    // Ship forward axis in world space (models face +Z)
    this.tmpForward.set(0, 0, 1).applyQuaternion(shipQuat);

    const smokeSteps = this.quality === 'low' ? 2 : 3;

    for (let b = 0; b < activeCount; b++) {
      const bSeed = entitySeed ^ ((b + 1) * 0x9e3779b9);
      const rng = new Mulberry32(bSeed);

      // Deterministic hull breach point along spine, beam, and dorsal deck
      const lx = rng.range(-0.42, 0.42) * hullScale;
      const ly = rng.range(-0.18, 0.34) * hullScale;
      const lz = rng.range(-0.62, 0.62) * hullScale;
      const phaseSeed = rng.range(0, 100);
      const smokeSpinDir = rng.range(-1, 1) >= 0 ? 1 : -1;

      this.tmpOffset.set(lx, ly, lz).applyQuaternion(shipQuat);
      this.tmpPos.copy(shipPos).add(this.tmpOffset);

      // Outward vent direction (blend of breach normal and ship wake -forward)
      this.tmpVentDir.copy(this.tmpOffset);
      if (this.tmpVentDir.lengthSq() < 1e-4) {
        this.tmpVentDir.set(0, 1, 0);
      } else {
        this.tmpVentDir.normalize();
      }
      this.tmpVentDir.addScaledVector(this.tmpForward, -1.65).normalize();

      // 1. Flickering hull breach blackbody fireball + molten ember core
      const flicker =
        0.68 +
        0.2 * Math.sin(timeSec * 19.0 + phaseSeed) +
        0.14 * Math.cos(timeSec * 33.0 + phaseSeed * 1.7);
      const fireSize = hullScale * (0.28 + 0.24 * severity) * flicker;

      sampleBlackbodyRGB(0.62 + 0.22 * flicker, 1.55 * flicker, this.tmpRGB);
      this.pushFirePuff(
        this.tmpPos,
        fireSize * 1.6,
        timeSec * 1.45 * smokeSpinDir + phaseSeed,
        this.tmpRGB[0],
        this.tmpRGB[1],
        this.tmpRGB[2],
      );
      sampleBlackbodyRGB(0.88, 2.35 * flicker, this.tmpRGB);
      this.pushEmber(
        this.tmpPos,
        fireSize * 1.05,
        timeSec * 2.1 * smokeSpinDir + phaseSeed,
        this.tmpRGB[0],
        this.tmpRGB[1],
        this.tmpRGB[2],
      );

      // 2. Curling backlit dark charcoal smoke & glowing ember wake trail
      const driftDist = hullScale * (1.25 + 0.9 * severity);
      for (let k = 0; k < smokeSteps; k++) {
        const rawPhase = (timeSec * 0.72 + phaseSeed * 0.13 + k / smokeSteps) % 1.0;
        const p = rawPhase < 0 ? rawPhase + 1.0 : rawPhase;
        this.tmpPos2.copy(this.tmpPos).addScaledVector(this.tmpVentDir, p * driftDist);
        applyCurlTurbulence(this.tmpPos2, timeSec, p * hullScale * 0.22, 0.28, phaseSeed + k * 2.1);

        const puffSize = fireSize * (1.15 + p * 2.65);
        const alpha = Math.sin(p * Math.PI) * (0.52 + 0.28 * severity);
        const heat = Math.max(0, 1 - p * 2.4) * (0.55 + 0.45 * severity);
        this.pushSmokePuff(
          this.tmpPos2,
          puffSize,
          phaseSeed + p * 2.4 * smokeSpinDir,
          0.102,
          0.114,
          0.141,
          alpha,
          heat,
        );

        // Drifting glowing hot ember fleck riding the curling smoke plume
        if (k === 0 && severity > 0.22) {
          const emberFade = (1 - p) * (0.72 + 0.28 * Math.sin(timeSec * 27 + phaseSeed));
          sampleBlackbodyRGB(0.75 - p * 0.42, 2.45 * emberFade, this.tmpRGB);
          this.pushEmber(
            this.tmpPos2,
            Math.max(0.45, hullScale * 0.16) * emberFade,
            phaseSeed + timeSec * 3.0 * smokeSpinDir,
            this.tmpRGB[0],
            this.tmpRGB[1],
            this.tmpRGB[2],
          );
        }
      }

      // 3. Intermittent bright electrical short-circuit & molten sparks spraying from damaged conduit
      const sparkCycle = (timeSec * (1.6 + severity * 1.4) + phaseSeed * 0.37) % 1.0;
      const sc = sparkCycle < 0 ? sparkCycle + 1.0 : sparkCycle;
      if (sc < 0.28) {
        const su = sc / 0.28;
        const sf = 1 - su;
        const sparkTick = Math.floor(timeSec * (1.6 + severity * 1.4) + phaseSeed * 0.37);
        const sRng = new Mulberry32(bSeed ^ (sparkTick * 2654435761));
        const sparkCount = severity > 0.5 && this.quality !== 'low' ? 4 : 2;
        const isElectric = sRng.range(0, 1) > 0.48;
        for (let s = 0; s < sparkCount; s++) {
          this.tmpDir
            .copy(this.tmpVentDir)
            .add(
              this.tmpPerpA.set(
                sRng.range(-0.9, 0.9),
                sRng.range(-0.9, 0.9),
                sRng.range(-0.9, 0.9),
              ),
            )
            .normalize();
          const spd = hullScale * sRng.range(1.0, 2.4);
          this.tmpPos2.copy(this.tmpPos).addScaledVector(this.tmpDir, su * spd);
          if (isElectric) {
            this.pushSparkStreak(
              this.tmpPos2,
              this.tmpDir,
              Math.max(0.22, hullScale * 0.065),
              Math.max(1.2, hullScale * 0.42) * sf,
              0.85 * sf,
              2.35 * sf,
              2.95 * sf,
            );
          } else {
            sampleBlackbodyRGB(0.88 - su * 0.46, 2.75 * sf, this.tmpRGB);
            this.pushSparkStreak(
              this.tmpPos2,
              this.tmpDir,
              Math.max(0.22, hullScale * 0.065),
              Math.max(1.2, hullScale * 0.42) * sf,
              this.tmpRGB[0],
              this.tmpRGB[1],
              this.tmpRGB[2],
            );
          }
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Event Dispatcher & Standalone Physical HullHit Renderer
  // ---------------------------------------------------------------------------

  private renderEvent(
    entry: TimedEventEntry,
    age: number,
    u: number,
    timeSec: number,
    getEntityPos?: EntityPositionLookup,
  ): void {
    const ev = entry.event;

    switch (ev.type) {
      case 'weapon_fire':
        this.renderWeaponFire(entry, age, u, timeSec, getEntityPos);
        break;
      case 'flak_burst':
        this.renderFlakBurst(entry, age, u);
        break;
      case 'hack_pulse':
        this.renderHackPulse(entry, age, u, getEntityPos);
        break;
      case 'shield_hit':
        this.renderShieldHit(entry, u, getEntityPos);
        break;
      case 'ship_destroyed':
        this.renderShipExplosion(entry, age, u, false);
        break;
      case 'capital_destroyed':
        this.renderShipExplosion(entry, age, u, true);
        break;
      case 'warp_in':
        this.renderWarpIn(entry, u, getEntityPos);
        break;
      case 'cloak_reveal':
        this.renderCloakReveal(entry, u, getEntityPos);
        break;
      case 'drone_launch':
        this.renderDroneLaunch(ev, u, getEntityPos);
        break;
      default:
        break;
    }
  }

  /**
   * Renders physical hull-surface armor impact sparks & vapor for unmatched non-shield
   * `HullHitRecord` entries (e.g., AOE torpedo/flak splash or throttled drone strikes).
   */
  private renderStandaloneHullHit(
    hEntry: TimedHullHitEntry,
    age: number,
    u: number,
    timeSec: number,
  ): void {
    const hit = hEntry.hit;
    this.tmpStart.set(0, 0, 0);
    this.tmpDir.set(hit.impactDirWorld[0], hit.impactDirWorld[1], hit.impactDirWorld[2]);
    if (this.tmpDir.lengthSq() < 1e-6) this.tmpDir.set(1, 0, 0);
    else this.tmpDir.normalize();

    const resolved = this.resolveHullHitSurface(
      hit,
      timeSec,
      this.tmpStart,
      this.tmpDir,
      this.tmpHitPos,
      this.tmpNormal,
      this.tmpImpactDir,
    );
    if (!resolved) return;

    const fade = Math.pow(1 - u, 1.35);
    const rng = new Mulberry32(hEntry.seed);

    this.tmpPerpA.crossVectors(this.tmpNormal, this.tmpUp);
    if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(1, 0, 0);
    this.tmpPerpA.normalize();
    this.tmpPerpB.crossVectors(this.tmpNormal, this.tmpPerpA).normalize();

    // Hot surface spark impact flash
    if (u < 0.45) {
      const cf = 1 - u / 0.45;
      sampleBlackbodyRGB(0.95 - u * 0.65, 2.5 * cf, this.tmpRGB);
      this.pushEmber(this.tmpHitPos, 2.4 * cf, hEntry.seed + age * 4.0, this.tmpRGB[0], this.tmpRGB[1], this.tmpRGB[2]);
    }

    // Directional armor spall streaks erupting off exact surface normal
    const count = this.quality === 'low' ? 3 : 6;
    for (let s = 0; s < count; s++) {
      const a = rng.range(0, Math.PI * 2);
      const spread = rng.range(0.28, 1.05);
      this.tmpTangent
        .copy(this.tmpNormal)
        .addScaledVector(this.tmpPerpA, Math.cos(a) * spread)
        .addScaledVector(this.tmpPerpB, Math.sin(a) * spread)
        .normalize();
      const travel = u * rng.range(5.5, 14.0);
      this.tmpPos.copy(this.tmpHitPos).addScaledVector(this.tmpTangent, travel);
      sampleBlackbodyRGB(0.92 - u * 0.55, 2.75 * fade, this.tmpRGB);
      this.pushSparkStreak(
        this.tmpPos,
        this.tmpTangent,
        0.28 * (0.45 + 0.55 * fade),
        2.6 * fade,
        this.tmpRGB[0],
        this.tmpRGB[1],
        this.tmpRGB[2],
      );
    }
  }

  // ---------------------------------------------------------------------------
  // WEAPON-SPECIFIC PHYSICAL IMPACT SIGNATURES + BLACKBODY VOLUMETRIC FX
  // ---------------------------------------------------------------------------

  private evalCubicBezier(
    p0: THREE.Vector3,
    p1: THREE.Vector3,
    p2: THREE.Vector3,
    p3: THREE.Vector3,
    t: number,
    outPos: THREE.Vector3,
    outTan?: THREE.Vector3,
  ): void {
    const inv = 1 - t;
    const inv2 = inv * inv;
    const inv3 = inv2 * inv;
    const t2 = t * t;
    const t3 = t2 * t;

    outPos.set(
      inv3 * p0.x + 3 * inv2 * t * p1.x + 3 * inv * t2 * p2.x + t3 * p3.x,
      inv3 * p0.y + 3 * inv2 * t * p1.y + 3 * inv * t2 * p2.y + t3 * p3.y,
      inv3 * p0.z + 3 * inv2 * t * p1.z + 3 * inv * t2 * p2.z + t3 * p3.z,
    );

    if (outTan) {
      outTan.set(
        3 * inv2 * (p1.x - p0.x) + 6 * inv * t * (p2.x - p1.x) + 3 * t2 * (p3.x - p2.x),
        3 * inv2 * (p1.y - p0.y) + 6 * inv * t * (p2.y - p1.y) + 3 * t2 * (p3.y - p2.y),
        3 * inv2 * (p1.z - p0.z) + 6 * inv * t * (p2.z - p1.z) + 3 * t2 * (p3.z - p2.z),
      );
      if (outTan.lengthSq() > 1e-6) outTan.normalize();
    }
  }

  private renderWeaponFire(
    entry: TimedEventEntry,
    age: number,
    u: number,
    timeSec: number,
    getEntityPos?: EntityPositionLookup,
  ): void {
    const ev = entry.event;
    const hit = entry.hullHit;
    const weapon = ev.weaponId ?? 'pulse_laser';
    const isAttacker = ev.side !== 'defender';
    const faction = this.getEntityFaction(ev.actorId);

    switch (weapon) {
      // =========================================================================
      // BEAM LANCE: Concentrated white-hot beam + glowing surface melt spot +
      // continuous directional fountain of incandescent slag droplets & superheated
      // vapor streaming off exact localNormal!
      // =========================================================================
      case 'beam_lance': {
        if (!this.resolveEndpoints(ev, true, getEntityPos)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        const dist = this.tmpDir.length();
        if (dist < 0.2) return;
        this.tmpDir.multiplyScalar(1 / dist);

        // Anchor beam impact directly onto exact HullHitRecord surface point & outward normal
        const targetRad = this.getEntityRadius(ev.targetId, 3.0);
        const surfacePull = Math.min(dist * 0.35, targetRad * 0.62);
        this.tmpPos2.copy(this.tmpEnd).addScaledVector(this.tmpDir, -surfacePull);
        this.resolveHullHitSurface(
          hit,
          timeSec,
          this.tmpPos2,
          this.tmpDir,
          this.tmpHitPos,
          this.tmpNormal,
          this.tmpImpactDir,
        );

        const envelope = u < 0.12 ? u / 0.12 : Math.pow(1 - (u - 0.12) / 0.88, 1.25);
        const pulse = 0.88 + 0.12 * Math.sin(age * 52 + entry.seed);
        const outerR = (1.18 + 0.36 * envelope) * pulse * envelope;
        const midR = outerR * 0.56;
        const innerR = outerR * 0.24;

        // Faction-themed outer plasma sheath + blazing white-hot beam core
        let sr = 0.35;
        let sg = 1.65;
        let sb = 2.65;
        if (faction === 'vaelori') {
          sr = 2.55;
          sg = 1.78;
          sb = 0.38;
        } else if (faction === 'ironclad') {
          sr = 2.65;
          sg = 1.05;
          sb = 0.22;
        } else if (faction === 'klyx') {
          sr = 0.2;
          sg = 2.45;
          sb = 1.75;
        } else if (!isAttacker) {
          sr = 2.45;
          sg = 1.15;
          sb = 0.24;
        }

        // Layer 1: Wide translucent faction-colored outer plasma sheath
        this.pushBeamSegment(
          this.tmpStart,
          this.tmpHitPos,
          outerR,
          sr * 0.72 * envelope,
          sg * 0.72 * envelope,
          sb * 0.72 * envelope,
        );
        // Layer 2: Saturated plasma mantle
        this.pushBeamSegment(
          this.tmpStart,
          this.tmpHitPos,
          midR,
          sr * 1.15 * envelope,
          sg * 1.15 * envelope,
          sb * 1.15 * envelope,
        );
        // Layer 3: Blinding white-hot inner core
        this.pushBeamSegment(
          this.tmpStart,
          this.tmpHitPos,
          innerR,
          3.2 * envelope,
          3.2 * envelope,
          3.2 * envelope,
        );

        // Glowing muzzle flare + crisp horizontal anamorphic glint
        this.pushGlowSprite(
          this.tmpStart,
          4.4 * envelope * pulse,
          (sr * 0.55 + 1.35) * envelope,
          (sg * 0.55 + 1.35) * envelope,
          (sb * 0.55 + 1.35) * envelope,
        );
        if (envelope > 0.32) {
          this.pushAnamorphicFlare(
            this.tmpStart,
            13.5 * envelope,
            1.25 * envelope,
            sr * 0.85 * envelope,
            sg * 0.85 * envelope,
            sb * 0.85 * envelope,
          );
        }

        // Glowing thermal armor melt spot locked onto the struck hull surface!
        sampleBlackbodyRGB(0.96, 3.0 * envelope, this.tmpRGB);
        this.pushEmber(
          this.tmpHitPos,
          (3.8 + 1.2 * pulse) * envelope,
          age * 5.2 + entry.seed,
          this.tmpRGB[0],
          this.tmpRGB[1],
          this.tmpRGB[2],
        );
        this.pushGlowSprite(
          this.tmpHitPos,
          (5.6 + 1.5 * pulse) * envelope,
          2.95 * envelope,
          2.45 * envelope,
          1.72 * envelope,
        );
        this.pushAnamorphicFlare(
          this.tmpHitPos,
          20.0 * envelope,
          1.55 * envelope,
          2.75 * envelope,
          2.1 * envelope,
          1.2 * envelope,
        );

        // Dynamic PointLight pulse at the scorching beam strike point
        this.pushLightPulse(
          this.tmpHitPos,
          hit?.shieldAbsorbed ? rgbToHex(sr, sg, sb) : blackbodyHex(0.88),
          14.0 * envelope * pulse,
          76,
        );

        // Build orthogonal basis around exact outward surface normal (`localNormal` in world space)
        this.tmpPerpA.crossVectors(this.tmpNormal, this.tmpUp);
        if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(1, 0, 0);
        this.tmpPerpA.normalize();
        this.tmpPerpB.crossVectors(this.tmpNormal, this.tmpPerpA).normalize();

        // Superheated vapor & molten plasma plumes streaming off `worldNormal` with 3D curl drift
        const vaporSteps = this.quality === 'low' ? 2 : 4;
        const vRng = new Mulberry32(entry.seed ^ 0x91827364);
        for (let v = 0; v < vaporSteps; v++) {
          const vp = (age * 2.1 + v / vaporSteps) % 1.0;
          const vf = Math.sin(vp * Math.PI) * envelope;
          if (vf <= 0.04) continue;
          const vAng = vRng.range(0, Math.PI * 2);
          const vSpread = vRng.range(0.12, 0.46);
          this.tmpTangent
            .copy(this.tmpNormal)
            .addScaledVector(this.tmpPerpA, Math.cos(vAng) * vSpread)
            .addScaledVector(this.tmpPerpB, Math.sin(vAng) * vSpread)
            .normalize();
          this.tmpPos.copy(this.tmpHitPos).addScaledVector(this.tmpTangent, vp * vRng.range(5.5, 11.5));
          applyCurlTurbulence(this.tmpPos, age, vp * 1.4, 0.32, entry.seed + v * 3.1);

          const temp = clamp(0.92 - vp * 0.68, 0.15, 0.95);
          sampleBlackbodyRGB(temp, 1.35 * vf, this.tmpRGB);
          this.pushFirePuff(
            this.tmpPos,
            (2.2 + vp * 4.4) * (0.65 + 0.35 * envelope),
            entry.seed + age * 2.6 + v * 1.7,
            this.tmpRGB[0],
            this.tmpRGB[1],
            this.tmpRGB[2],
          );
          if (!hit?.shieldAbsorbed && v < 2) {
            this.pushSmokePuff(
              this.tmpPos,
              (3.2 + vp * 6.2) * envelope,
              entry.seed - age * 1.8 + v,
              0.102,
              0.114,
              0.141,
              0.54 * vf,
              clamp(1.0 - vp * 1.6, 0, 0.85),
            );
          }
        }

        // Continuous directional fountain of incandescent slag droplets & razor spark streaks off `localNormal`!
        const sparkCount = this.quality === 'low' ? 7 : this.quality === 'medium' ? 12 : 18;
        const sRng = new Mulberry32(entry.seed ^ 0x4f1bbcdc);
        for (let s = 0; s < sparkCount; s++) {
          const offsetPhase = sRng.range(0, 1);
          const streamSpeed = sRng.range(2.2, 4.1);
          const sp = (age * streamSpeed + offsetPhase) % 1.0;
          const sf = (1 - sp) * envelope;
          if (sf <= 0.05) continue;

          const angle = sRng.range(0, Math.PI * 2);
          const coneSpread = sRng.range(0.18, 0.88);
          this.tmpTangent
            .copy(this.tmpNormal)
            .addScaledVector(this.tmpPerpA, Math.cos(angle) * coneSpread)
            .addScaledVector(this.tmpPerpB, Math.sin(angle) * coneSpread)
            .normalize();

          const travel = sp * sRng.range(7.5, 19.0);
          this.tmpPos.copy(this.tmpHitPos).addScaledVector(this.tmpTangent, travel);
          applyCurlTurbulence(this.tmpPos, age, sp * 0.65, 0.36, entry.seed + s * 1.9);

          // Blackbody thermal cooling along droplet flight: white-hot -> solar yellow -> molten orange -> crimson
          sampleBlackbodyRGB(0.96 - sp * 0.64, 2.95 * sf, this.tmpRGB);
          this.pushSparkStreak(
            this.tmpPos,
            this.tmpTangent,
            0.34 * (0.45 + 0.55 * sf),
            3.4 * sf,
            this.tmpRGB[0],
            this.tmpRGB[1],
            this.tmpRGB[2],
          );

          // Incandescent molten slag droplet core on select streams
          if (s % 3 === 0) {
            this.pushEmber(
              this.tmpPos,
              0.85 * sf,
              entry.seed + sp * 6.0,
              this.tmpRGB[0],
              this.tmpRGB[1],
              this.tmpRGB[2],
            );
          }
        }
        break;
      }

      // =========================================================================
      // RAIL ARTILLERY: Bright muzzle recoil flash + razor hyper-velocity tracer +
      // DUAL-SIDE ARMOR SPALL JETS (entry backward off armor + exit punch-through
      // straight out the far side of the hull along `impactDirWorld`!)
      // =========================================================================
      case 'rail_artillery': {
        if (!this.resolveEndpoints(ev, false)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        const dist = this.tmpDir.length();
        if (dist < 0.2) return;
        this.tmpDir.multiplyScalar(1 / dist);

        // Resolve exact entry hit surface & incoming punch-through direction
        const targetRad = this.getEntityRadius(ev.targetId, 3.8);
        this.tmpPos2.copy(this.tmpEnd).addScaledVector(this.tmpDir, -Math.min(dist * 0.3, targetRad * 0.65));
        this.resolveHullHitSurface(
          hit,
          ev.time + entry.duration * 0.16,
          this.tmpPos2,
          this.tmpDir,
          this.tmpHitPos,
          this.tmpNormal,
          this.tmpImpactDir,
        );

        // Ultra-fast white-cyan hyper-velocity tracer slug reaches entry hull in first 18%
        const slugU = Math.min(1, u / 0.18);
        this.tmpPos.lerpVectors(this.tmpStart, this.tmpHitPos, slugU);

        if (u < 0.2) {
          const slugLen = Math.min(24, Math.max(9, dist * 0.32));
          this.pushBolt(this.tmpPos, this.tmpDir, 0.72, slugLen, 2.8, 3.2, 3.8);
          this.pushSparkStreak(this.tmpPos, this.tmpDir, 1.35, slugLen * 1.15, 2.2, 2.9, 3.6);
          this.pushGlowSprite(this.tmpPos, 4.4, 2.2, 2.9, 3.6);
        }

        // Trailing ionization Mach wake spanning start -> slug/hit point
        const streakFade = Math.pow(1 - u, 1.5);
        this.pushBeamSegment(
          this.tmpStart,
          this.tmpPos,
          0.52 * streakFade,
          0.42 * streakFade,
          1.85 * streakFade,
          2.95 * streakFade,
        );
        this.pushBeamSegment(
          this.tmpStart,
          this.tmpPos,
          0.16 * streakFade,
          2.8 * streakFade,
          3.0 * streakFade,
          3.2 * streakFade,
        );

        // Bright muzzle recoil flash + recoil shockwave + muzzle vent sparks + PointLight pulse
        if (u < 0.36) {
          const mu = u / 0.36;
          const mf = Math.pow(1 - mu, 1.25);
          this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);
          this.pushRing(
            this.tmpStart,
            this.tmpQuat,
            1.2 + mu * 4.8,
            0.34 * mf,
            0.45,
            1.4,
            1.95,
          );
          this.pushGlowSprite(this.tmpStart, (4.2 + mu * 3.0) * mf, 1.9 * mf, 2.65 * mf, 3.35 * mf);
          this.pushAnamorphicFlare(
            this.tmpStart,
            20 * mf,
            1.25 * mf,
            1.4 * mf,
            2.35 * mf,
            3.1 * mf,
          );
          this.pushLightPulse(this.tmpStart, 0x7ce6ff, 11.5 * mf, 58);

          // Muzzle recoil rail-venting sparks
          const mRng = new Mulberry32(entry.seed ^ 0x51a7);
          const mSparks = this.quality === 'low' ? 3 : 6;
          for (let ms = 0; ms < mSparks; ms++) {
            this.tmpTangent
              .copy(this.tmpDir)
              .multiplyScalar(mRng.range(0.5, 1.0))
              .add(this.tmpPerpA.set(mRng.range(-0.65, 0.65), mRng.range(-0.65, 0.65), mRng.range(-0.65, 0.65)))
              .normalize();
            this.tmpPos2.copy(this.tmpStart).addScaledVector(this.tmpTangent, mu * mRng.range(4, 11));
            this.pushSparkStreak(this.tmpPos2, this.tmpTangent, 0.24, 2.8 * mf, 1.7 * mf, 2.5 * mf, 3.2 * mf);
          }
        }

        // Supersonic Kinetic Punch-Through: DUAL-SIDE ARMOR SPALL JETS once slug hits!
        if (u >= 0.16) {
          const iu = (u - 0.16) / 0.84;
          const ifx = Math.pow(1 - iu, 1.38);

          // Entry armor impact shockwave, flash & dynamic PointLight pulse
          this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpNormal);
          this.pushRing(
            this.tmpHitPos,
            this.tmpQuat,
            1.4 + Math.pow(iu, 0.58) * 8.6,
            0.36 * ifx,
            0.7,
            1.5,
            2.0,
          );
          this.pushGlowSprite(this.tmpHitPos, (3.2 + iu * 4.6) * ifx, 2.35 * ifx, 2.4 * ifx, 2.25 * ifx);
          sampleBlackbodyRGB(0.95 - iu * 0.55, 2.8 * ifx, this.tmpRGB);
          this.pushEmber(this.tmpHitPos, (2.6 + iu * 2.2) * ifx, entry.seed + iu * 4.0, this.tmpRGB[0], this.tmpRGB[1], this.tmpRGB[2]);
          if (iu < 0.36) {
            const fl = 1 - iu / 0.36;
            this.pushAnamorphicFlare(
              this.tmpHitPos,
              30 * fl,
              1.45 * fl,
              1.75 * fl,
              2.35 * fl,
              2.95 * fl,
            );
          }

          this.pushLightPulse(
            this.tmpHitPos,
            iu < 0.22 ? 0x9cecff : blackbodyHex(0.86 - iu * 0.5),
            18.5 * ifx,
            92,
          );

          // Build tangent frame around entry normal for backward spall jet
          this.tmpPerpA.crossVectors(this.tmpNormal, this.tmpUp);
          if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(1, 0, 0);
          this.tmpPerpA.normalize();
          this.tmpPerpB.crossVectors(this.tmpNormal, this.tmpPerpA).normalize();

          // SIDE 1: Entry armor spall jet erupting BACKWARD off entry hull normal!
          const rng = new Mulberry32(entry.seed ^ 0x1337c0de);
          const entrySpallCount = this.quality === 'low' ? 6 : this.quality === 'medium' ? 10 : 14;
          for (let s = 0; s < entrySpallCount; s++) {
            const a = rng.range(0, Math.PI * 2);
            const spread = rng.range(0.18, 0.95);
            this.tmpTangent
              .copy(this.tmpNormal)
              .addScaledVector(this.tmpPerpA, Math.cos(a) * spread)
              .addScaledVector(this.tmpPerpB, Math.sin(a) * spread)
              .normalize();
            const spd = rng.range(11, 28);
            this.tmpPos2.copy(this.tmpHitPos).addScaledVector(this.tmpTangent, iu * spd);
            const isCyanIon = s % 4 === 0 && iu < 0.45;
            if (isCyanIon) {
              this.pushSparkStreak(this.tmpPos2, this.tmpTangent, 0.34, 4.2 * ifx, 1.6 * ifx, 2.55 * ifx, 3.2 * ifx);
            } else {
              sampleBlackbodyRGB(0.95 - iu * 0.62, 2.95 * ifx, this.tmpRGB);
              this.pushSparkStreak(
                this.tmpPos2,
                this.tmpTangent,
                0.36 * (0.45 + 0.55 * ifx),
                4.4 * ifx,
                this.tmpRGB[0],
                this.tmpRGB[1],
                this.tmpRGB[2],
              );
            }
          }

          // SIDE 2: Supersonic EXIT punch-through jet blowing straight out the FAR side of the hull!
          if (!hit?.shieldAbsorbed) {
            const hullThickness = Math.max(2.6, targetRad * 1.48);
            this.tmpExitPos.copy(this.tmpHitPos).addScaledVector(this.tmpImpactDir, hullThickness);

            // Exit blowout flash + brief superheated kinetic plume + dark armor vapor puff
            if (iu < 0.52) {
              const exF = Math.pow(1 - iu / 0.52, 1.3);
              sampleBlackbodyRGB(0.94 - iu * 0.5, 2.6 * exF, this.tmpRGB);
              this.pushGlowSprite(this.tmpExitPos, (3.2 + iu * 4.0) * exF, this.tmpRGB[0], this.tmpRGB[1], this.tmpRGB[2]);
              this.pushFirePuff(
                this.tmpPos2.copy(this.tmpExitPos).addScaledVector(this.tmpImpactDir, iu * 5.2),
                (2.8 + iu * 5.5) * exF,
                entry.seed + iu * 3.2,
                this.tmpRGB[0] * 0.65,
                this.tmpRGB[1] * 0.52,
                this.tmpRGB[2] * 0.35,
              );
            }
            this.tmpPos2.copy(this.tmpExitPos).addScaledVector(this.tmpImpactDir, iu * 8.5);
            applyCurlTurbulence(this.tmpPos2, age, iu * 1.2, 0.3, entry.seed ^ 0x9931);
            this.pushSmokePuff(
              this.tmpPos2,
              3.4 + iu * 6.8,
              entry.seed - iu * 2.1,
              0.102,
              0.114,
              0.141,
              0.56 * ifx,
              clamp(0.85 - iu * 1.5, 0, 0.85),
            );

            // Exit punch-through cone basis along +impactDirWorld
            this.tmpPerpA.crossVectors(this.tmpImpactDir, this.tmpUp);
            if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(1, 0, 0);
            this.tmpPerpA.normalize();
            this.tmpPerpB.crossVectors(this.tmpImpactDir, this.tmpPerpA).normalize();

            const exitRng = new Mulberry32(entry.seed ^ 0x77c0ffee);
            const exitSpallCount = this.quality === 'low' ? 6 : this.quality === 'medium' ? 11 : 16;
            for (let s = 0; s < exitSpallCount; s++) {
              const a = exitRng.range(0, Math.PI * 2);
              // Tight high-velocity forward exit cone punching straight out the back armor!
              const spread = exitRng.range(0.06, 0.52);
              this.tmpTangent
                .copy(this.tmpImpactDir)
                .addScaledVector(this.tmpPerpA, Math.cos(a) * spread)
                .addScaledVector(this.tmpPerpB, Math.sin(a) * spread)
                .normalize();
              const spd = exitRng.range(18, 42);
              this.tmpPos2.copy(this.tmpExitPos).addScaledVector(this.tmpTangent, iu * spd);
              sampleBlackbodyRGB(0.98 - iu * 0.58, 3.05 * ifx, this.tmpRGB);
              this.pushSparkStreak(
                this.tmpPos2,
                this.tmpTangent,
                0.38 * (0.45 + 0.55 * ifx),
                5.6 * ifx,
                this.tmpRGB[0],
                this.tmpRGB[1],
                this.tmpRGB[2],
              );
              if (s < 5) {
                this.pushEmber(
                  this.tmpPos2,
                  0.92 * ifx,
                  entry.seed + s + iu * 4.5,
                  this.tmpRGB[0],
                  this.tmpRGB[1],
                  this.tmpRGB[2],
                );
              }
            }
          }
        }
        break;
      }

      // =========================================================================
      // HEAVY TORPEDO: Swirling turbulent multi-puff exhaust plume along curved
      // Bezier arc + directional concave hull blast cone spraying embers & dark
      // curling smoke outward from exact surface normal!
      // =========================================================================
      case 'heavy_torpedo': {
        if (!this.resolveEndpoints(ev, false)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        const dist = this.tmpDir.length();
        if (dist < 0.2) return;
        this.tmpDir.multiplyScalar(1 / dist);

        // Resolve exact hull impact coordinate & outward surface normal
        const targetRad = this.getEntityRadius(ev.targetId, 3.8);
        this.tmpPos2.copy(this.tmpEnd).addScaledVector(this.tmpDir, -Math.min(dist * 0.25, targetRad * 0.58));
        this.resolveHullHitSurface(
          hit,
          ev.time + entry.duration * 0.76,
          this.tmpPos2,
          this.tmpDir,
          this.tmpHitPos,
          this.tmpNormal,
          this.tmpImpactDir,
        );

        // Build deterministic orthogonal launch basis
        this.tmpPerpA.crossVectors(this.tmpDir, this.tmpUp);
        if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(1, 0, 0);
        this.tmpPerpA.normalize();
        this.tmpPerpB.crossVectors(this.tmpDir, this.tmpPerpA).normalize();

        // Dramatic cubic Bezier arcing flight path curving right into `tmpHitPos`
        const rng = new Mulberry32(entry.seed);
        const flareAngle = rng.range(0, Math.PI * 2);
        const flareMag = Math.min(28, Math.max(9, dist * rng.range(0.18, 0.3)));
        const sideX = Math.cos(flareAngle) * flareMag;
        const sideY = Math.sin(flareAngle) * flareMag * 0.78;

        this.tmpCtrl1
          .copy(this.tmpStart)
          .addScaledVector(this.tmpDir, dist * 0.16)
          .addScaledVector(this.tmpPerpA, sideX)
          .addScaledVector(this.tmpPerpB, sideY);

        this.tmpCtrl2
          .copy(this.tmpStart)
          .addScaledVector(this.tmpDir, dist * 0.68)
          .addScaledVector(this.tmpPerpA, sideX * 0.52)
          .addScaledVector(this.tmpPerpB, sideY * 0.52);

        const impactU = 0.76;

        // Launch tube exhaust puff & flash
        if (u < 0.22) {
          const lu = u / 0.22;
          const lf = 1 - lu;
          this.tmpPos.copy(this.tmpStart);
          applyCurlTurbulence(this.tmpPos, age, lu * 1.1, 0.3, entry.seed);
          this.pushSmokePuff(
            this.tmpPos,
            2.4 + lu * 4.4,
            entry.seed + lu * 2.4,
            0.14,
            0.14,
            0.16,
            0.6 * lf,
            0.65 * lf,
          );
          this.pushGlowSprite(this.tmpStart, 3.4 * lf, 2.4 * lf, 1.45 * lf, 0.42 * lf);
        }

        if (u < impactU) {
          const flightU = u / impactU;
          const eased = flightU * 0.28 + flightU * flightU * 0.72;
          this.evalCubicBezier(
            this.tmpStart,
            this.tmpCtrl1,
            this.tmpCtrl2,
            this.tmpHitPos,
            eased,
            this.tmpPos,
            this.tmpTangent,
          );

          // Missile fuselage + blazing fiery warhead thruster + subtle moving thruster PointLight
          this.pushBolt(this.tmpPos, this.tmpTangent, 1.0, 4.2, 2.6, 1.55, 0.48);
          this.pushGlowSprite(this.tmpPos, 4.0, 2.65, 1.9, 0.78);
          this.pushEmber(this.tmpPos, 2.4, age * 8.0 + entry.seed, 2.8, 2.1, 0.9);
          this.pushLightPulse(this.tmpPos, 0xff8a2b, 5.2, 42);

          // Swirling turbulent multi-puff exhaust plume along curved Bezier arc (with 3D curl drift!)
          const trailSteps = this.quality === 'low' ? 7 : this.quality === 'medium' ? 11 : 15;
          this.tmpPrev.copy(this.tmpPos);
          for (let s = 1; s <= trailSteps; s++) {
            const tu = eased - s * 0.03;
            if (tu <= 0) break;
            this.evalCubicBezier(
              this.tmpStart,
              this.tmpCtrl1,
              this.tmpCtrl2,
              this.tmpHitPos,
              tu,
              this.tmpNext,
            );

            const frac = s / trailSteps;
            const invFrac = 1 - frac;

            // Hot amber ion motor ribbon for first 4 segments directly behind nozzle
            if (s <= 4) {
              const hot = 1 - (s - 1) / 4;
              this.pushBeamSegment(
                this.tmpPrev,
                this.tmpNext,
                0.38 * hot + 0.12,
                2.45 * hot,
                1.25 * hot,
                0.28 * hot,
              );
            }

            // Swirling turbulent smoke puffs displaced by 3D curl drift and rolling angularly!
            this.tmpPos2.copy(this.tmpNext);
            applyCurlTurbulence(this.tmpPos2, age, frac * 2.15, 0.26, entry.seed + s * 1.43);
            const puffSize = 1.65 + frac * 5.1;
            const heat = Math.max(0, 1 - frac * 2.15);
            const spinDir = s % 2 === 0 ? 1 : -1;
            this.pushSmokePuff(
              this.tmpPos2,
              puffSize,
              entry.seed + s * 1.35 + age * 1.35 * spinDir,
              0.102,
              0.114,
              0.141,
              0.62 * invFrac,
              heat * 0.92,
            );

            if (s <= 4) {
              sampleBlackbodyRGB(0.84 - frac * 0.55, 1.35 * invFrac, this.tmpRGB);
              this.pushFirePuff(
                this.tmpPos2,
                1.8 + s * 0.45,
                entry.seed - s * 1.1 + age * 1.8,
                this.tmpRGB[0],
                this.tmpRGB[1],
                this.tmpRGB[2],
              );
            }

            this.tmpPrev.copy(this.tmpNext);
          }
        } else {
          // Concave Hull Blast Cone spraying blackbody fire, embers & curling dark smoke off `worldNormal`!
          const du = (u - impactU) / (1 - impactU);
          const fade = Math.pow(1 - du, 1.28);

          // Fading curling terminal exhaust trail right behind impact
          const tailFadeSteps = this.quality === 'low' ? 3 : 6;
          for (let s = 1; s <= tailFadeSteps; s++) {
            const tu = Math.max(0, 1.0 - s * 0.045);
            this.evalCubicBezier(
              this.tmpStart,
              this.tmpCtrl1,
              this.tmpCtrl2,
              this.tmpHitPos,
              tu,
              this.tmpNext,
            );
            applyCurlTurbulence(this.tmpNext, age, (0.5 + du * 1.6), 0.25, entry.seed + s * 1.9);
            this.pushSmokePuff(
              this.tmpNext,
              2.6 + s * 0.72 + du * 2.6,
              entry.seed + s * 1.4 + du * 1.5,
              0.102,
              0.114,
              0.141,
              0.44 * fade * (1 - s / (tailFadeSteps + 1)),
              0.18 * fade,
            );
          }

          // Tight incandescent detonation flash + sleek narrow Panavision flare + strong PointLight pulse
          if (du < 0.44) {
            const cf = 1 - du / 0.44;
            sampleBlackbodyRGB(0.98 - du * 0.45, 2.75 * cf, this.tmpRGB);
            this.pushGlowSprite(this.tmpHitPos, (3.6 + du * 7.8) * cf, this.tmpRGB[0], this.tmpRGB[1], this.tmpRGB[2]);
            this.pushAnamorphicFlare(
              this.tmpHitPos,
              32 * cf,
              1.4 * cf,
              2.25 * cf,
              1.35 * cf,
              0.42 * cf,
            );
          }
          this.pushLightPulse(
            this.tmpHitPos,
            blackbodyHex(0.92 - du * 0.56),
            23.5 * fade,
            114,
          );

          // Build orthogonal blast cone basis around exact struck hull `worldNormal`!
          this.tmpPerpA.crossVectors(this.tmpNormal, this.tmpUp);
          if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(1, 0, 0);
          this.tmpPerpA.normalize();
          this.tmpPerpB.crossVectors(this.tmpNormal, this.tmpPerpA).normalize();

          // Directional concave hull blast plume (blackbody fire tongues + backlit curling charcoal smoke!)
          const blastRng = new Mulberry32(entry.seed ^ 0xbeef4242);
          const puffCount = this.quality === 'low' ? 5 : 8;
          for (let p = 0; p < puffCount; p++) {
            const ang = blastRng.range(0, Math.PI * 2);
            const cone = blastRng.range(0.18, 1.05);
            this.tmpTangent
              .copy(this.tmpNormal)
              .addScaledVector(this.tmpPerpA, Math.cos(ang) * cone)
              .addScaledVector(this.tmpPerpB, Math.sin(ang) * cone)
              .normalize();

            const distOut = (0.8 + Math.pow(du, 0.52) * blastRng.range(4.5, 11.5));
            this.tmpPos.copy(this.tmpHitPos).addScaledVector(this.tmpTangent, distOut);
            applyCurlTurbulence(this.tmpPos, age, du * 1.9, 0.28, entry.seed + p * 2.3);

            const spinRate = blastRng.range(-2.2, 2.2);
            const isInner = p < 3;
            const temp = clamp((isInner ? 0.94 : 0.72) - du * 0.68, 0.14, 0.96);
            sampleBlackbodyRGB(temp, (isInner ? 1.45 : 1.0) * fade, this.tmpRGB);
            this.pushFirePuff(
              this.tmpPos,
              (3.2 + Math.pow(du, 0.45) * 7.5) * blastRng.range(0.75, 1.25),
              blastRng.range(0, 6.28) + du * spinRate,
              this.tmpRGB[0],
              this.tmpRGB[1],
              this.tmpRGB[2],
            );

            if (p < 5) {
              this.pushSmokePuff(
                this.tmpPos,
                (5.2 + du * 10.8) * blastRng.range(0.8, 1.25),
                blastRng.range(0, 6.28) - du * spinRate * 0.75,
                0.102,
                0.114,
                0.141,
                0.76 * fade,
                clamp(0.9 - du * 1.35, 0, 0.9),
              );
            }
          }

          // Directional blast cone of molten razor sparks & glowing embers spraying outward off hull normal!
          const sparkCount = this.quality === 'low' ? 7 : 15;
          for (let s = 0; s < sparkCount; s++) {
            const ang = blastRng.range(0, Math.PI * 2);
            const cone = blastRng.range(0.15, 1.12);
            this.tmpTangent
              .copy(this.tmpNormal)
              .addScaledVector(this.tmpPerpA, Math.cos(ang) * cone)
              .addScaledVector(this.tmpPerpB, Math.sin(ang) * cone)
              .normalize();
            this.tmpPos.copy(this.tmpHitPos).addScaledVector(this.tmpTangent, du * blastRng.range(9, 25));
            sampleBlackbodyRGB(0.94 - du * 0.58, 2.9 * fade, this.tmpRGB);
            this.pushSparkStreak(
              this.tmpPos,
              this.tmpTangent,
              0.36 * (0.45 + 0.55 * fade),
              4.2 * fade,
              this.tmpRGB[0],
              this.tmpRGB[1],
              this.tmpRGB[2],
            );
            if (s < 6) {
              this.pushEmber(
                this.tmpPos,
                1.05 * fade,
                entry.seed + s * 1.7 + du * 4.0,
                this.tmpRGB[0],
                this.tmpRGB[1],
                this.tmpRGB[2],
              );
            }
          }
        }
        break;
      }

      case 'disruptor_arc': {
        if (!this.resolveEndpoints(ev, true, getEntityPos)) return;
        this.renderLightningArc(entry.seed, age, u, this.tmpStart, this.tmpEnd, 1.05, true);

        const targetRad = this.getEntityRadius(ev.targetId, 3.2);
        const fade = Math.pow(1 - u, 1.1);
        this.tmpEuler.set(age * 5.2 + entry.seed, age * 3.4, 0.5);
        this.tmpQuat.setFromEuler(this.tmpEuler);
        this.pushRing(
          this.tmpEnd,
          this.tmpQuat,
          targetRad * 0.72 + u * (targetRad * 0.95 + 2.0),
          0.3 * fade,
          0.18,
          1.45,
          1.35,
        );
        this.pushGlowSprite(this.tmpEnd, (targetRad * 1.1 + 2.2) * fade, 0.38 * fade, 1.9 * fade, 1.75 * fade);
        this.pushLightPulse(this.tmpEnd, 0x2df5d0, 8.0 * fade, 52);
        break;
      }

      // =========================================================================
      // FLAK BATTERY: Muzzle flash + tracer round + gritty BSG airburst cloud
      // =========================================================================
      case 'flak_battery': {
        if (!this.resolveEndpoints(ev, false)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        const dist = this.tmpDir.length();
        if (dist < 0.2) return;
        this.tmpDir.multiplyScalar(1 / dist);

        // Crisp autocannon muzzle flash at firing battery
        if (u < 0.2) {
          const mf = 1 - u / 0.2;
          sampleBlackbodyRGB(0.88, 2.4 * mf, this.tmpRGB);
          this.pushGlowSprite(this.tmpStart, 2.8 * mf, this.tmpRGB[0], this.tmpRGB[1], this.tmpRGB[2]);
          this.pushEmber(this.tmpStart, 1.8 * mf, entry.seed + age * 8.0, this.tmpRGB[0], this.tmpRGB[1], this.tmpRGB[2]);
        }

        if (u < 0.48) {
          const fu = u / 0.48;
          this.tmpPos.lerpVectors(this.tmpStart, this.tmpEnd, fu);
          this.pushBolt(this.tmpPos, this.tmpDir, 0.58, 4.6, 2.8, 1.72, 0.46);
          this.pushGlowSprite(this.tmpPos, 2.1, 2.55, 1.48, 0.36);
        } else {
          // Gritty BSG airburst puff: darker charcoal smoke internally backlit by amber shrapnel flash
          const bu = (u - 0.48) / 0.52;
          const fade = Math.pow(1 - bu, 1.18);
          const fRng = new Mulberry32(entry.seed ^ 0x44f1a4);
          const puffs = this.quality === 'low' ? 2 : 3;
          const internalHeat = Math.max(0, 1 - bu * 2.5);
          for (let p = 0; p < puffs; p++) {
            this.tmpPos.set(
              this.tmpEnd.x + fRng.range(-2.2, 2.2) * (0.4 + bu),
              this.tmpEnd.y + fRng.range(-2.2, 2.2) * (0.4 + bu),
              this.tmpEnd.z + fRng.range(-2.2, 2.2) * (0.4 + bu),
            );
            applyCurlTurbulence(this.tmpPos, age, bu * 1.45, 0.32, entry.seed + p * 2.1);
            this.pushSmokePuff(
              this.tmpPos,
              (4.0 + bu * 8.6) * fRng.range(0.82, 1.25),
              entry.seed + bu * fRng.range(-1.8, 1.8) + p * 2.1,
              0.082,
              0.088,
              0.106,
              0.78 * fade,
              internalHeat * 0.92,
            );
          }

          if (bu < 0.42) {
            const cf = 1 - bu / 0.42;
            sampleBlackbodyRGB(0.86 - bu * 0.7, 2.5 * cf, this.tmpRGB);
            this.pushFirePuff(this.tmpEnd, 3.6 + bu * 5.2, entry.seed + bu * 2.0, this.tmpRGB[0] * 0.78, this.tmpRGB[1] * 0.78, this.tmpRGB[2] * 0.78);
            this.pushGlowSprite(this.tmpEnd, 4.8 * cf, 2.85 * cf, 1.95 * cf, 0.72 * cf);
            this.pushLightPulse(this.tmpEnd, blackbodyHex(0.82 - bu * 0.5), 8.2 * cf, 56);
          }

          // Hot metallic shrapnel tracer fragments spraying outward
          const fragCount = this.quality === 'low' ? 3 : 6;
          for (let s = 0; s < fragCount; s++) {
            this.tmpTangent
              .set(fRng.range(-1, 1), fRng.range(-1, 1), fRng.range(-1, 1))
              .normalize();
            this.tmpPos.copy(this.tmpEnd).addScaledVector(this.tmpTangent, bu * fRng.range(6, 15));
            sampleBlackbodyRGB(0.86 - bu * 0.52, 2.65 * fade, this.tmpRGB);
            this.pushSparkStreak(
              this.tmpPos,
              this.tmpTangent,
              0.28,
              2.8 * fade,
              this.tmpRGB[0],
              this.tmpRGB[1],
              this.tmpRGB[2],
            );
          }
        }
        break;
      }

      // =========================================================================
      // PLASMA CANNON: Crisp muzzle glow flash + hot plasma bolt + directional
      // armor ricochet sparks at exact struck surface normal!
      // =========================================================================
      case 'plasma_cannon': {
        if (!this.resolveEndpoints(ev, false)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        const dist = this.tmpDir.length();
        if (dist < 0.15) return;
        this.tmpDir.multiplyScalar(1 / dist);

        let pr = isAttacker ? 0.45 : 2.65;
        let pg = isAttacker ? 2.25 : 1.05;
        let pb = isAttacker ? 2.75 : 0.25;
        if (faction === 'vaelori') {
          pr = 0.55;
          pg = 2.15;
          pb = 2.8;
        } else if (faction === 'ironclad') {
          pr = 2.7;
          pg = 1.15;
          pb = 0.25;
        } else if (faction === 'klyx') {
          pr = 0.28;
          pg = 2.55;
          pb = 1.65;
        }

        // Crisp faction-colored muzzle glow flash at firing ship!
        if (u < 0.24) {
          const mf = 1 - u / 0.24;
          this.pushGlowSprite(this.tmpStart, 3.6 * mf, (pr * 0.8 + 0.5) * mf, (pg * 0.8 + 0.5) * mf, (pb * 0.8 + 0.5) * mf);
          this.pushEmber(this.tmpStart, 2.0 * mf, entry.seed + age * 6.0, 2.7 * mf, 2.5 * mf, 2.2 * mf);
        }

        if (u < 0.76) {
          const fu = u / 0.76;
          this.tmpPos.lerpVectors(this.tmpStart, this.tmpEnd, fu);
          this.pushBolt(this.tmpPos, this.tmpDir, 0.92, 4.8, pr, pg, pb);
          this.pushBolt(this.tmpPos, this.tmpDir, 0.42, 4.2, 2.8, 2.8, 2.8);
          this.pushGlowSprite(this.tmpPos, 3.6, pr * 0.95, pg * 0.95, pb * 0.95);
        } else {
          // Exact surface impact + molten plasma splash + directional armor ricochet sparks
          const iu = (u - 0.76) / 0.24;
          const fade = 1 - iu;
          this.resolveHullHitSurface(
            hit,
            timeSec,
            this.tmpEnd,
            this.tmpDir,
            this.tmpHitPos,
            this.tmpNormal,
            this.tmpImpactDir,
          );

          this.pushFirePuff(this.tmpHitPos, 2.8 + iu * 4.8, entry.seed + iu * 2.2, pr * fade, pg * fade, pb * fade);
          this.pushGlowSprite(this.tmpHitPos, (3.4 + iu * 3.4) * fade, 2.7 * fade, 2.4 * fade, 2.0 * fade);
          this.pushLightPulse(this.tmpHitPos, rgbToHex(pr, pg, pb), 8.6 * fade, 52);

          this.tmpPerpA.crossVectors(this.tmpNormal, this.tmpUp);
          if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(1, 0, 0);
          this.tmpPerpA.normalize();
          this.tmpPerpB.crossVectors(this.tmpNormal, this.tmpPerpA).normalize();

          const rng = new Mulberry32(entry.seed ^ 0x3311aa);
          const count = this.quality === 'low' ? 4 : 8;
          for (let s = 0; s < count; s++) {
            const ang = rng.range(0, Math.PI * 2);
            const cone = rng.range(0.25, 1.05);
            this.tmpTangent
              .copy(this.tmpNormal)
              .addScaledVector(this.tmpPerpA, Math.cos(ang) * cone)
              .addScaledVector(this.tmpPerpB, Math.sin(ang) * cone)
              .normalize();
            this.tmpPos2.copy(this.tmpHitPos).addScaledVector(this.tmpTangent, iu * rng.range(5, 13));
            if (s % 2 === 0 && !hit?.shieldAbsorbed) {
              sampleBlackbodyRGB(0.9 - iu * 0.5, 2.8 * fade, this.tmpRGB);
              this.pushSparkStreak(this.tmpPos2, this.tmpTangent, 0.3, 2.9 * fade, this.tmpRGB[0], this.tmpRGB[1], this.tmpRGB[2]);
            } else {
              this.pushSparkStreak(this.tmpPos2, this.tmpTangent, 0.28, 2.6 * fade, pr * fade, pg * fade, pb * fade);
            }
          }
        }
        break;
      }

      // =========================================================================
      // PULSE LASER / DRONE BAY: Crisp muzzle glow flash at firing ship +
      // high-contrast bolt + hot directional armor ricochet sparks at hit point!
      // =========================================================================
      case 'pulse_laser':
      case 'drone_bay':
      default: {
        if (!this.resolveEndpoints(ev, false)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        const dist = this.tmpDir.length();
        if (dist < 0.15) return;
        this.tmpDir.multiplyScalar(1 / dist);

        let lr = isAttacker ? 0.55 : 2.65;
        let lg = isAttacker ? 2.05 : 1.18;
        let lb = isAttacker ? 2.8 : 0.28;
        if (faction === 'vaelori') {
          lr = 0.75;
          lg = 2.15;
          lb = 2.85;
        } else if (faction === 'ironclad') {
          lr = 2.7;
          lg = 1.25;
          lb = 0.28;
        } else if (faction === 'klyx') {
          lr = 0.25;
          lg = 2.5;
          lb = 1.65;
        }

        // Crisp muzzle glow flash at firing turret!
        if (u < 0.22) {
          const mf = 1 - u / 0.22;
          this.pushGlowSprite(this.tmpStart, 2.6 * mf, (lr * 0.8 + 0.5) * mf, (lg * 0.8 + 0.5) * mf, (lb * 0.8 + 0.5) * mf);
        }

        const flightEnd = 0.78;
        if (u < flightEnd) {
          const fu = u / flightEnd;
          this.tmpPos.lerpVectors(this.tmpStart, this.tmpEnd, fu);
          const boltLen = Math.min(8.2, Math.max(3.0, dist * 0.16));
          this.pushBolt(this.tmpPos, this.tmpDir, 0.48, boltLen, lr, lg, lb);
          this.pushBolt(this.tmpPos, this.tmpDir, 0.2, boltLen * 0.85, 2.8, 2.8, 2.8);
          this.pushGlowSprite(this.tmpPos, 1.85, lr * 0.75, lg * 0.75, lb * 0.75);
        } else {
          // Snappy hot impact pinpoint flash + directional armor ricochet sparks!
          const iu = (u - flightEnd) / (1 - flightEnd);
          const fade = 1 - iu;
          this.resolveHullHitSurface(
            hit,
            timeSec,
            this.tmpEnd,
            this.tmpDir,
            this.tmpHitPos,
            this.tmpNormal,
            this.tmpImpactDir,
          );

          this.pushGlowSprite(this.tmpHitPos, 2.9 * fade, 2.85 * fade, 2.35 * fade, 1.65 * fade);
          this.pushEmber(this.tmpHitPos, 1.6 * fade, entry.seed + iu * 4.0, 2.8 * fade, 2.1 * fade, 1.0 * fade);

          this.tmpPerpA.crossVectors(this.tmpNormal, this.tmpUp);
          if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(1, 0, 0);
          this.tmpPerpA.normalize();
          this.tmpPerpB.crossVectors(this.tmpNormal, this.tmpPerpA).normalize();

          const rng = new Mulberry32(entry.seed ^ 0x7711);
          const sparks = this.quality === 'low' ? 3 : 6;
          for (let s = 0; s < sparks; s++) {
            const ang = rng.range(0, Math.PI * 2);
            const cone = rng.range(0.32, 1.15);
            this.tmpTangent
              .copy(this.tmpNormal)
              .addScaledVector(this.tmpPerpA, Math.cos(ang) * cone)
              .addScaledVector(this.tmpPerpB, Math.sin(ang) * cone)
              .normalize();
            this.tmpPos2.copy(this.tmpHitPos).addScaledVector(this.tmpTangent, iu * rng.range(3.5, 9.5));
            sampleBlackbodyRGB(0.92 - iu * 0.5, 2.8 * fade, this.tmpRGB);
            this.pushSparkStreak(
              this.tmpPos2,
              this.tmpTangent,
              0.24,
              2.3 * fade,
              this.tmpRGB[0],
              this.tmpRGB[1],
              this.tmpRGB[2],
            );
          }
        }
        break;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // EMP ARCS: Delicate Razor-Thin Jagged High-Voltage Electric Filaments (#7dd3fc)
  // ---------------------------------------------------------------------------

  private renderLightningArc(
    seed: number,
    age: number,
    u: number,
    start: THREE.Vector3,
    end: THREE.Vector3,
    intensity: number,
    withForks: boolean,
  ): void {
    const jitterTick = Math.floor(age / 0.04);
    const rng = new Mulberry32(seed ^ (jitterTick * 2654435761));
    const segments = this.quality === 'low' ? 8 : 12;
    const fade = Math.pow(1 - u, 1.15) * clamp(intensity, 0.2, 1.0);

    this.tmpDir.subVectors(end, start);
    const dist = this.tmpDir.length();
    if (dist < 0.25) return;
    this.tmpDir.multiplyScalar(1 / dist);

    this.tmpPerpA.crossVectors(this.tmpDir, this.tmpUp);
    if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(1, 0, 0);
    this.tmpPerpA.normalize();
    this.tmpPerpB.crossVectors(this.tmpDir, this.tmpPerpA).normalize();

    const jitterAmp = Math.min(3.8, dist * 0.078);
    this.tmpPrev.copy(start);

    // Subtle electric blue-white (#7dd3fc) outer filament + razor ice-white inner core
    // Strictly <= 0.24 world radius and disciplined luminance so bloom stays crisp & hair-thin
    const outerRadius = clamp(0.18 * fade, 0.04, 0.24);
    const coreRadius = clamp(0.062 * fade, 0.02, 0.085);

    for (let s = 1; s <= segments; s++) {
      const t = s / segments;
      this.tmpNext.lerpVectors(start, end, t);
      if (s < segments) {
        const taper = Math.sin(t * Math.PI);
        this.tmpNext.addScaledVector(this.tmpPerpA, rng.range(-1, 1) * jitterAmp * taper);
        this.tmpNext.addScaledVector(this.tmpPerpB, rng.range(-1, 1) * jitterAmp * taper);
      }

      // Delicate electric sky-blue (#7dd3fc) halo
      this.pushBeamSegment(
        this.tmpPrev,
        this.tmpNext,
        outerRadius,
        0.34 * fade,
        0.64 * fade,
        0.86 * fade,
      );
      // Razor-thin high-voltage ice-white core filament
      this.pushBeamSegment(
        this.tmpPrev,
        this.tmpNext,
        coreRadius,
        0.88 * fade,
        1.12 * fade,
        1.32 * fade,
      );

      // Delicate crackling micro-fork off mid-bolt vertices
      if (withForks && this.quality !== 'low' && (s === 4 || s === 8) && rng.range(0, 1) > 0.4) {
        this.tmpPos2
          .copy(this.tmpNext)
          .addScaledVector(this.tmpDir, dist * 0.09)
          .addScaledVector(this.tmpPerpA, rng.range(-1, 1) * jitterAmp * 1.1)
          .addScaledVector(this.tmpPerpB, rng.range(-1, 1) * jitterAmp * 1.1);
        this.pushBeamSegment(
          this.tmpNext,
          this.tmpPos2,
          outerRadius * 0.48,
          0.32 * fade,
          0.62 * fade,
          0.84 * fade,
        );
      }

      this.tmpPrev.copy(this.tmpNext);
    }
  }

  // ---------------------------------------------------------------------------
  // GRITTY BSG FLAK AIRBURST WALL: Denser Dark Charcoal Smoke + Internal Amber Flash + Razor Shrapnel
  // ---------------------------------------------------------------------------

  private renderFlakBurst(entry: TimedEventEntry, age: number, u: number): void {
    const ev = entry.event;
    this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    const rng = new Mulberry32(entry.seed);

    // 1. Denser, darker turbulent charcoal smoke puffs internally illuminated by brief amber-orange flashes
    const smokeCount = this.quality === 'low' ? 6 : this.quality === 'medium' ? 9 : 12;
    const smokeEnv = u < 0.07 ? u / 0.07 : Math.pow(1 - (u - 0.07) / 0.93, 1.08);
    // Internal shrapnel flash illuminates dense crevices in first 34% before cooling to pure dark charcoal
    const internalFlash = Math.max(0, 1 - u * 2.95);

    for (let p = 0; p < smokeCount; p++) {
      const ang1 = rng.range(0, Math.PI * 2);
      const ang2 = rng.range(-0.9, 0.9);
      const offsetDist = rng.range(0.6, 7.2) * (0.42 + Math.pow(u, 0.5) * 0.9);
      this.tmpPos.set(
        this.tmpStart.x + Math.cos(ang1) * Math.cos(ang2) * offsetDist,
        this.tmpStart.y + Math.sin(ang2) * offsetDist,
        this.tmpStart.z + Math.sin(ang1) * Math.cos(ang2) * offsetDist,
      );
      applyCurlTurbulence(this.tmpPos, age, u * 2.2, 0.24, entry.seed + p * 1.7);

      const puffDia = rng.range(7.4, 15.2) * (0.42 + Math.pow(u, 0.42) * 0.95);
      const spin = rng.range(-1.1, 1.1) * age + rng.range(0, 6.28);
      const alpha = smokeEnv * rng.range(0.72, 0.94);

      // Deep BSG charcoal soot (#13161d) with fiery internal shrapnel backlight in dense inner lobes
      const lobeHeat = p < 6 ? internalFlash : internalFlash * 0.42;
      this.pushSmokePuff(this.tmpPos, puffDia, spin, 0.075, 0.082, 0.102, alpha, lobeHeat);
    }

    // 2. Brief amber-orange airburst core flash + volumetric plasma tongues + dynamic PointLight pulse
    if (u < 0.36) {
      const fu = u / 0.36;
      const ff = Math.pow(1 - fu, 1.35);
      sampleBlackbodyRGB(0.9 - fu * 0.55, 2.55 * ff, this.tmpRGB);
      this.pushGlowSprite(this.tmpStart, (4.4 + fu * 6.8) * ff, this.tmpRGB[0], this.tmpRGB[1], this.tmpRGB[2]);
      if (fu < 0.45) {
        const fl = 1 - fu / 0.45;
        this.pushAnamorphicFlare(this.tmpStart, 22 * fl, 1.25 * fl, 2.2 * fl, 1.25 * fl, 0.36 * fl);
      }
      this.pushLightPulse(this.tmpStart, blackbodyHex(0.84 - fu * 0.48), 11.5 * ff, 72);

      const firePuffs = this.quality === 'low' ? 3 : 5;
      for (let f = 0; f < firePuffs; f++) {
        this.tmpPos.set(
          this.tmpStart.x + rng.range(-3.6, 3.6) * (0.3 + fu),
          this.tmpStart.y + rng.range(-3.6, 3.6) * (0.3 + fu),
          this.tmpStart.z + rng.range(-3.6, 3.6) * (0.3 + fu),
        );
        const temp = clamp((f < 2 ? 0.88 : 0.62) - fu * 0.52, 0.18, 0.92);
        sampleBlackbodyRGB(temp, (f < 2 ? 1.35 : 0.92) * ff, this.tmpRGB);
        this.pushFirePuff(
          this.tmpPos,
          (3.8 + fu * 7.2) * rng.range(0.75, 1.25),
          rng.range(0, 6.28) + fu * 1.6,
          this.tmpRGB[0],
          this.tmpRGB[1],
          this.tmpRGB[2],
        );
      }
    }

    // 3. Hot metallic tracer shrapnel fragments & glowing flak embers
    if (u < 0.68) {
      const su = u / 0.68;
      const sf = Math.pow(1 - su, 1.22);
      const sparkCount = this.quality === 'low' ? 9 : this.quality === 'medium' ? 15 : 22;
      for (let i = 0; i < sparkCount; i++) {
        const theta = rng.range(0, Math.PI * 2);
        const phi = Math.acos(rng.range(-1, 1));
        this.tmpDir.set(
          Math.sin(phi) * Math.cos(theta),
          Math.cos(phi),
          Math.sin(phi) * Math.sin(theta),
        );
        const speed = rng.range(12, 31);
        this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpDir, su * speed);
        sampleBlackbodyRGB(0.92 - su * 0.56, 2.85 * sf, this.tmpRGB);
        this.pushSparkStreak(
          this.tmpPos,
          this.tmpDir,
          0.34 * (0.45 + 0.55 * sf),
          4.2 * sf,
          this.tmpRGB[0],
          this.tmpRGB[1],
          this.tmpRGB[2],
        );
        if (i < 7) {
          this.pushEmber(
            this.tmpPos,
            1.1 * sf,
            entry.seed + i + su * 5.0,
            this.tmpRGB[0],
            this.tmpRGB[1],
            this.tmpRGB[2],
          );
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // UPGRADE 6: Directional Fresnel Shield Ripples, Cloak Shimmer & EMP Hack Pulses
  // ---------------------------------------------------------------------------

  private renderHackPulse(
    entry: TimedEventEntry,
    age: number,
    u: number,
    getEntityPos?: EntityPositionLookup,
  ): void {
    const ev = entry.event;
    const hasEnd = this.resolveEndpoints(ev, true, getEntityPos);
    const center = hasEnd ? this.tmpEnd : this.tmpStart;
    const targetRad = this.getEntityRadius(ev.targetId, 4.2);

    // Snappy razor-thin high-voltage EMP arc bridge (first ~0.42s only!)
    if (hasEnd && u < 0.44) {
      this.renderLightningArc(entry.seed, age, u / 0.44, this.tmpStart, this.tmpEnd, 0.92, true);
    }

    // Subtle translucent EMP disruption wave plane + delicate hull-crawling electric sparks
    const fade = Math.pow(1 - u, 1.2);
    const pulse = 0.72 + 0.28 * Math.sin(age * 24.0);
    const ringCount = this.quality === 'low' ? 1 : 2;
    for (let r = 0; r < ringCount; r++) {
      this.tmpEuler.set(
        age * (2.6 + r * 1.7) + r * 1.1,
        age * (2.0 - r * 1.3),
        r * Math.PI * 0.42,
      );
      this.tmpQuat.setFromEuler(this.tmpEuler);
      const radius = targetRad * 0.85 + u * (targetRad * 0.95 + 3.0) + r * 1.2;
      this.pushRing(
        center,
        this.tmpQuat,
        radius,
        0.24 * fade * pulse,
        0.38,
        0.78,
        0.96,
      );
    }

    // Delicate razor crackling surface discharge filaments on the target ship
    const jitterTick = Math.floor(age / 0.055);
    const sRng = new Mulberry32(entry.seed ^ (jitterTick * 0x85ebca6b));
    const arcCount = this.quality === 'low' ? 2 : 4;
    for (let a = 0; a < arcCount; a++) {
      this.tmpDir
        .set(sRng.range(-1, 1), sRng.range(-1, 1), sRng.range(-1, 1))
        .normalize();
      this.tmpPos.copy(center).addScaledVector(this.tmpDir, targetRad * 0.88);
      this.tmpTangent
        .set(sRng.range(-1, 1), sRng.range(-1, 1), sRng.range(-1, 1))
        .normalize();
      this.pushSparkStreak(
        this.tmpPos,
        this.tmpTangent,
        0.16,
        targetRad * 0.48 * fade,
        0.52 * fade,
        0.88 * fade,
        1.15 * fade,
      );
    }
  }

  private renderShieldHit(
    entry: TimedEventEntry,
    u: number,
    getEntityPos?: EntityPositionLookup,
  ): void {
    const ev = entry.event;

    // Live-track struck ship center
    if (!(ev.targetId && getEntityPos && getEntityPos(ev.targetId, this.tmpEnd))) {
      this.tmpEnd.set(ev.position[0], ev.position[1], ev.position[2]);
    }

    // Resolve exact incoming direction from attacker -> struck ship
    let hasIncomingDir = false;
    if (ev.actorId && getEntityPos && getEntityPos(ev.actorId, this.tmpStart)) {
      this.tmpDir.subVectors(this.tmpStart, this.tmpEnd);
      if (this.tmpDir.lengthSq() > 1e-4) {
        this.tmpDir.normalize();
        hasIncomingDir = true;
      }
    }
    if (!hasIncomingDir) {
      const rng = new Mulberry32(entry.seed);
      this.tmpDir
        .set(ev.side === 'defender' ? -1 : 1, rng.range(-0.35, 0.35), rng.range(-0.45, 0.45))
        .normalize();
    }

    const shipRadius = this.getEntityRadius(ev.targetId, 3.6);
    const shieldRadius = shipRadius * 1.24;
    const faction = this.getEntityFaction(ev.targetId);

    // Disciplined translucent shield palette so bloom never blows the dome into a flat solid ball!
    let r = 0.28;
    let g = 0.78;
    let b = 1.05;
    if (faction === 'vaelori') {
      r = 0.72;
      g = 0.86;
      b = 1.02;
    } else if (faction === 'klyx') {
      r = 0.16;
      g = 0.92;
      b = 0.82;
    }

    const fade = Math.pow(1 - u, 1.25);

    // 1. Transparent-interior Fresnel hex ripple cap on exact incoming hemisphere!
    this.pushShieldPatch(
      this.tmpEnd,
      this.tmpDir,
      shieldRadius,
      u,
      r,
      g,
      b,
    );

    // 2. Crisp localized contact spark + narrow tangent ripple ring right at hit point
    this.tmpPos.copy(this.tmpEnd).addScaledVector(this.tmpDir, shieldRadius * 0.98);
    if (u < 0.45) {
      const cf = 1 - u / 0.45;
      this.pushGlowSprite(
        this.tmpPos,
        (shipRadius * 0.34 + 1.1) * cf,
        (r * 0.9 + 0.35) * cf,
        (g * 0.9 + 0.35) * cf,
        (b * 0.9 + 0.35) * cf,
      );
    }

    this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);
    this.pushRing(
      this.tmpPos,
      this.tmpQuat,
      shipRadius * (0.22 + u * 0.62),
      0.28 * fade,
      r * 1.15,
      g * 1.15,
      b * 1.15,
    );
    if (u < 0.5) {
      const lf = 1 - u / 0.5;
      this.pushLightPulse(this.tmpPos, rgbToHex(r, g, b), 5.2 * lf, 40 + shipRadius * 2.2);
    }
  }

  private renderCloakReveal(
    entry: TimedEventEntry,
    u: number,
    getEntityPos?: EntityPositionLookup,
  ): void {
    const ev = entry.event;
    if (!(ev.actorId && getEntityPos && getEntityPos(ev.actorId, this.tmpStart))) {
      this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    }

    const shipRad = this.getEntityRadius(ev.actorId, 3.2);

    // Resolve ship forward axis so refraction wave washes cleanly from prow to stern
    const entityIdx = ev.actorId ? this.entityIndexById.get(ev.actorId) : undefined;
    if (entityIdx !== undefined && this.battleLog) {
      const pose = this.sampleEntityPoseAtTime(ev.time + u * entry.duration, entityIdx, this.tmpPos2, this.tmpQuat);
      if (pose) {
        this.tmpForward.set(0, 0, 1).applyQuaternion(this.tmpQuat);
      } else {
        this.tmpForward.set(ev.side === 'defender' ? -1 : 1, 0, 0);
      }
    } else {
      this.tmpForward.set(ev.side === 'defender' ? -1 : 1, 0, 0);
    }

    const fade = Math.sin(u * Math.PI);
    const sweepOffset = (1 - 2 * u) * shipRad * 1.35;
    this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpForward, sweepOffset);

    // 1. Crisp shimmering hexagonal dome washing across the hull
    this.pushShieldPatch(
      this.tmpStart,
      this.tmpForward,
      shipRad * 1.35,
      u,
      0.55,
      1.85,
      2.5,
    );

    // 2. Single sleek translating refraction wave plane sweeping nose-to-tail across the ship
    this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpForward);
    const ringRad = shipRad * (0.85 + 0.5 * Math.sin(u * Math.PI));
    this.pushRing(
      this.tmpPos,
      this.tmpQuat,
      ringRad,
      0.34 * fade,
      0.55,
      1.55,
      2.1,
    );

    // 3. Refraction glint flare
    this.pushAnamorphicFlare(
      this.tmpPos,
      shipRad * 4.2 * fade,
      shipRad * 0.36 * fade,
      0.65 * fade,
      1.95 * fade,
      2.65 * fade,
    );
  }

  private renderDroneLaunch(
    ev: BattleEvent,
    u: number,
    getEntityPos?: EntityPositionLookup,
  ): void {
    if (!(ev.actorId && getEntityPos && getEntityPos(ev.actorId, this.tmpStart))) {
      this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    }
    const rad = this.getEntityRadius(ev.actorId, 8.5);
    const fade = Math.sin(u * Math.PI);
    this.tmpDir.set(ev.side === 'defender' ? -1 : 1, 0, 0);
    this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);

    this.pushRing(
      this.tmpStart,
      this.tmpQuat,
      rad * 0.65 + u * (rad * 0.85),
      0.28 * fade,
      0.16,
      1.55,
      1.25,
    );
    this.pushGlowSprite(this.tmpStart, rad * 1.45 * fade, 0.22 * fade, 1.85 * fade, 1.45 * fade);
  }

  // ---------------------------------------------------------------------------
  // UPGRADE 1: Authentic Hyperspace FTL Arrival Streaks (0.55s, NO rings/crosshairs!)
  // ---------------------------------------------------------------------------

  private renderWarpIn(
    entry: TimedEventEntry,
    u: number,
    getEntityPos?: EntityPositionLookup,
  ): void {
    const ev = entry.event;
    const isDefender = ev.side === 'defender';
    const collapse = Math.pow(1 - u, 1.55);
    // Crisp anamorphic flash peaks sharply near arrival (u ~ 0.08) then collapses over 0.55s
    const flareEnv = u < 0.1 ? u / 0.1 : Math.pow(1 - (u - 0.1) / 0.9, 1.85);

    // 1. Staggered per-ship FTL arrival event (emitted with actorId + arrival targetPosition)
    if (ev.actorId) {
      if (!(getEntityPos && getEntityPos(ev.actorId, this.tmpStart))) {
        this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
      }

      if (ev.targetPosition) {
        this.tmpDir.set(
          ev.targetPosition[0] - ev.position[0],
          ev.targetPosition[1] - ev.position[1],
          ev.targetPosition[2] - ev.position[2],
        );
        if (this.tmpDir.lengthSq() > 1e-4) {
          this.tmpDir.normalize();
        } else {
          this.tmpDir.set(isDefender ? -1 : 1, 0, 0);
        }
      } else {
        this.tmpDir.set(isDefender ? -1 : 1, 0, 0);
      }

      const scale = this.getEntityRadius(ev.actorId, 4.2);
      const spearLen = (28 + scale * 4.6) * collapse;
      const trailBack = spearLen * 0.52 + scale * 1.25 * collapse;
      this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpDir, -trailBack);

      // Core blazing blue-white FTL light spear + electric cobalt plasma wake
      this.pushBolt(
        this.tmpPos,
        this.tmpDir,
        (0.32 + scale * 0.1) * (0.35 + 0.65 * collapse),
        spearLen,
        1.9 * collapse,
        2.6 * collapse,
        3.35 * collapse,
      );
      this.pushBeamSegment(
        this.tmpStart,
        this.tmpPos2.copy(this.tmpStart).addScaledVector(this.tmpDir, -spearLen * 1.18),
        (0.48 + scale * 0.14) * collapse,
        0.45 * collapse,
        1.48 * collapse,
        3.0 * collapse,
      );

      // Flanking FTL slipstream spears for Cruisers, Capitals, and Factories
      if (scale >= 4.5 && this.quality !== 'low') {
        this.tmpPerpA.crossVectors(this.tmpDir, this.tmpUp);
        if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(0, 0, 1);
        this.tmpPerpA.normalize();

        for (const sideSign of [-1, 1]) {
          this.tmpPos2
            .copy(this.tmpPos)
            .addScaledVector(this.tmpPerpA, sideSign * scale * 0.65);
          this.pushBolt(
            this.tmpPos2,
            this.tmpDir,
            0.24 * collapse,
            spearLen * 0.74,
            0.9 * collapse,
            2.0 * collapse,
            3.1 * collapse,
          );
        }
      }

      // Brief bright horizontal anamorphic flash flare + arrival bloom collapsing over 0.55s
      const flareW = (20 + scale * 5.6) * flareEnv;
      const flareH = (1.7 + scale * 0.3) * flareEnv;
      this.pushAnamorphicFlare(
        this.tmpStart,
        flareW,
        flareH,
        1.6 * flareEnv,
        2.4 * flareEnv,
        3.25 * flareEnv,
      );
      this.pushGlowSprite(
        this.tmpStart,
        (3.5 + scale * 1.45) * flareEnv,
        1.45 * flareEnv,
        2.25 * flareEnv,
        3.05 * flareEnv,
      );
      if (flareEnv > 0.15) {
        this.pushLightPulse(this.tmpStart, 0x8ad4ff, (5.5 + scale * 0.75) * flareEnv, 65 + scale * 5);
      }
      return;
    }

    // 2. Fleet-level warp_in (legacy or single-fleet logs without actorId)
    const warpList = isDefender ? this.defenderWarpIndices : this.attackerWarpIndices;
    const snap0 = this.battleLog?.snapshots?.[0];

    if (warpList.length > 0 && snap0) {
      const maxShips = this.quality === 'low' ? 18 : this.quality === 'medium' ? 34 : 52;
      const stride = warpList.length > maxShips ? warpList.length / maxShips : 1;

      for (let k = 0; k < Math.min(warpList.length, maxShips); k++) {
        const entityIdx = warpList[Math.floor(k * stride)];
        const meta = this.battleLog!.entities[entityIdx];
        const frame = this.getFrameForEntity(snap0.entities, entityIdx);
        if (!frame) continue;

        this.tmpStart.set(frame.x, frame.y, frame.z);

        this.tmpQuat.set(frame.qx, frame.qy, frame.qz, frame.qw);
        if (this.tmpQuat.lengthSq() > 1e-4) {
          this.tmpQuat.normalize();
          this.tmpDir.set(0, 0, 1).applyQuaternion(this.tmpQuat).normalize();
        } else {
          this.tmpDir.set(isDefender ? -1 : 1, 0, 0);
        }

        const scale = Math.max(1.5, meta.radius);
        const spearLen = (26 + scale * 4.4) * collapse;
        const trailBack = spearLen * 0.52 + scale * 1.4 * collapse;
        this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpDir, -trailBack);

        this.pushBolt(
          this.tmpPos,
          this.tmpDir,
          (0.28 + scale * 0.095) * (0.35 + 0.65 * collapse),
          spearLen,
          1.85 * collapse,
          2.55 * collapse,
          3.3 * collapse,
        );
        this.pushBeamSegment(
          this.tmpStart,
          this.tmpPos2.copy(this.tmpStart).addScaledVector(this.tmpDir, -spearLen * 1.15),
          (0.45 + scale * 0.14) * collapse,
          0.45 * collapse,
          1.45 * collapse,
          2.95 * collapse,
        );

        if (scale >= 4.8 && this.quality !== 'low') {
          this.tmpPerpA.crossVectors(this.tmpDir, this.tmpUp);
          if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(0, 0, 1);
          this.tmpPerpA.normalize();

          for (const sideSign of [-1, 1]) {
            this.tmpPos2
              .copy(this.tmpPos)
              .addScaledVector(this.tmpPerpA, sideSign * scale * 0.62);
            this.pushBolt(
              this.tmpPos2,
              this.tmpDir,
              0.22 * collapse,
              spearLen * 0.72,
              0.85 * collapse,
              1.95 * collapse,
              3.0 * collapse,
            );
          }
        }

        if (scale >= 3.0 || k % 2 === 0) {
          const flareW = (18 + scale * 5.2) * flareEnv;
          const flareH = (1.6 + scale * 0.28) * flareEnv;
          this.pushAnamorphicFlare(
            this.tmpStart,
            flareW,
            flareH,
            1.55 * flareEnv,
            2.35 * flareEnv,
            3.2 * flareEnv,
          );
          this.pushGlowSprite(
            this.tmpStart,
            (3.2 + scale * 1.35) * flareEnv,
            1.4 * flareEnv,
            2.2 * flareEnv,
            3.0 * flareEnv,
          );
        }
      }
      return;
    }

    // 3. Fallback when only loadEvents() was called without battle metadata or actorId
    this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    this.tmpDir.set(isDefender ? -1 : 1, 0, 0);
    const rng = new Mulberry32(entry.seed);
    const spearCount = this.quality === 'low' ? 7 : 14;

    for (let i = 0; i < spearCount; i++) {
      const ox = rng.range(-18, 18);
      const oy = rng.range(-12, 12);
      const oz = rng.range(-36, 36);
      const len = rng.range(34, 64) * collapse;
      this.tmpPos.set(
        this.tmpStart.x + ox - this.tmpDir.x * (len * 0.55),
        this.tmpStart.y + oy,
        this.tmpStart.z + oz,
      );
      this.pushBolt(
        this.tmpPos,
        this.tmpDir,
        rng.range(0.45, 0.95) * (0.35 + 0.65 * collapse),
        len,
        1.7 * collapse,
        2.45 * collapse,
        3.2 * collapse,
      );
      if (i < 5) {
        this.tmpPos2.set(this.tmpStart.x + ox, this.tmpStart.y + oy, this.tmpStart.z + oz);
        this.pushAnamorphicFlare(
          this.tmpPos2,
          rng.range(24, 46) * flareEnv,
          rng.range(2.0, 3.4) * flareEnv,
          1.45 * flareEnv,
          2.3 * flareEnv,
          3.1 * flareEnv,
        );
      }
    }

    this.pushGlowSprite(this.tmpStart, 18 * flareEnv, 1.35 * flareEnv, 2.2 * flareEnv, 3.0 * flareEnv);
  }

  // ---------------------------------------------------------------------------
  // 3D HULL FRACTURE-COMPLEMENTARY EXPLOSIONS:
  // Windowed core + localized reactor vent jets + blackbody-backlit curling smoke +
  // dense razor armor spark showers + sleek Panavision flare + dynamic PointLights!
  // ---------------------------------------------------------------------------

  private renderShipExplosion(
    entry: TimedEventEntry,
    age: number,
    u: number,
    isCapital: boolean,
  ): void {
    const ev = entry.event;
    this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);

    if (isCapital) {
      this.renderCapitalExplosion(entry, age);
      return;
    }

    const meta = ev.actorId ? this.entityById.get(ev.actorId) : undefined;
    const isDrone = meta?.isDrone ?? false;
    const shipScale = isDrone
      ? 0.48
      : meta
        ? clamp(meta.radius / 4.2, 0.65, 1.65)
        : 1.0;

    const rng = new Mulberry32(entry.seed);

    // Dynamic PointLight pulse cooling swiftly from white-hot -> warm amber-orange -> crimson
    const lightEnv = age < 0.12 ? age / 0.12 : Math.pow(Math.max(0, 1 - (age - 0.12) / 2.2), 1.55);
    const lightTemp = age < 0.24 ? 0.94 - (age / 0.24) * 0.28 : clamp(0.66 - (age - 0.24) * 0.28, 0.2, 0.66);
    this.pushLightPulse(
      this.tmpStart,
      blackbodyHex(lightTemp),
      (isDrone ? 7.0 : 19.0 * shipScale) * lightEnv,
      isDrone ? 46 : 96 * shipScale,
    );

    // 1. VERY brief incandescent white-hot flash (0.0s .. 0.24s) cooling rapidly to amber by 0.35s
    if (age < 0.35) {
      const cu = age / 0.35;
      const cf = cu < 0.22 ? cu / 0.22 : Math.pow(1 - (cu - 0.22) / 0.78, 1.85);
      const flashTemp = age < 0.22 ? 0.95 - (age / 0.22) * 0.35 : 0.6 - ((age - 0.22) / 0.13) * 0.22;
      sampleBlackbodyRGB(flashTemp, 1.45 * cf, this.tmpRGB);
      this.pushGlowSprite(
        this.tmpStart,
        (3.8 * shipScale) * (0.45 + 0.55 * cf),
        this.tmpRGB[0],
        this.tmpRGB[1],
        this.tmpRGB[2],
      );
      if (!isDrone) {
        this.pushAnamorphicFlare(
          this.tmpStart,
          26 * shipScale * cf,
          0.95 * shipScale * cf,
          1.45 * cf,
          0.78 * cf,
          0.22 * cf,
        );
      }
    }

    // 2. Asymmetric directional warm amber-orange vent plumes (never white-clipping over fractured hull!)
    if (u < 0.72) {
      const fu = u / 0.72;
      const ff = Math.pow(1 - fu, 1.45);
      const ventCount = isDrone ? 2 : 3;
      const puffsPerVent = isDrone ? 1 : this.quality === 'low' ? 2 : 3;

      for (let v = 0; v < ventCount; v++) {
        const theta = rng.range(0, Math.PI * 2);
        const phi = Math.acos(rng.range(-0.85, 0.85));
        this.tmpVentDir.set(
          Math.sin(phi) * Math.cos(theta),
          Math.cos(phi),
          Math.sin(phi) * Math.sin(theta),
        );
        for (let k = 0; k < puffsPerVent; k++) {
          const lobeFrac = (k + 0.5) / puffsPerVent;
          const dist = (1.6 + Math.pow(fu, 0.5) * (3.6 + lobeFrac * 5.2)) * shipScale;
          this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpVentDir, dist);
          applyCurlTurbulence(this.tmpPos, age, fu * 1.65 * shipScale, 0.28, entry.seed + v * 3.1 + k);

          const dia = (2.4 + Math.pow(fu, 0.45) * 6.0) * shipScale * rng.range(0.75, 1.25);
          // Cool rapidly to warm molten orange (#ff8c24) -> deep crimson (#b83214)
          const temp = clamp((k === 0 ? 0.68 : 0.52) - fu * 0.42, 0.16, 0.72);
          sampleBlackbodyRGB(temp, (k === 0 ? 0.72 : 0.52) * ff, this.tmpRGB);
          this.pushFirePuff(
            this.tmpPos,
            dia,
            rng.range(0, 6.28) + age * rng.range(-1.8, 1.8),
            this.tmpRGB[0],
            this.tmpRGB[1],
            this.tmpRGB[2],
          );
        }
      }
    }

    // 3. Windowed billowing dark charcoal smoke plumes backlit internally by cooling firelight
    if (u > 0.04 && u < 0.94) {
      const su = (u - 0.04) / 0.9;
      const sf = Math.sin(Math.min(1, su * 3.8) * Math.PI * 0.5) * Math.pow(1 - su, 1.15);
      const smokeHeat = Math.max(0, 1 - su * 2.2);
      const smokePuffs = isDrone ? 2 : this.quality === 'low' ? 4 : 6;
      for (let s = 0; s < smokePuffs; s++) {
        const ang1 = (s / smokePuffs) * Math.PI * 2 + rng.range(-0.4, 0.4);
        const ang2 = rng.range(-0.85, 0.85);
        const sp = (2.2 + Math.pow(su, 0.52) * 6.4) * shipScale * rng.range(0.7, 1.25);
        this.tmpPos.set(
          this.tmpStart.x + Math.cos(ang1) * Math.cos(ang2) * sp,
          this.tmpStart.y + Math.sin(ang2) * sp,
          this.tmpStart.z + Math.sin(ang1) * Math.cos(ang2) * sp,
        );
        applyCurlTurbulence(this.tmpPos, age, su * 2.2 * shipScale, 0.24, entry.seed + s * 2.3);
        this.pushSmokePuff(
          this.tmpPos,
          (4.0 + su * 9.5) * shipScale * rng.range(0.78, 1.22),
          rng.range(0, 6.28) + age * rng.range(-1.2, 1.2),
          0.102,
          0.114,
          0.141,
          0.66 * sf,
          smokeHeat * (s < 3 ? 0.88 : 0.45),
        );
      }
    }

    // 4. Dense shower of spinning incandescent armor sparks, curling embers & dark-metallic splinters
    const debrisRng = new Mulberry32(entry.seed ^ 0xa5a5a5a5);
    const totalSparks = isDrone
      ? 6
      : this.quality === 'low'
        ? 10
        : this.quality === 'medium'
          ? 16
          : 22;
    const hotSplinter = Math.max(0, 1 - age / 0.85);
    const dragDist = age * (1 - 0.16 * u);

    for (let i = 0; i < totalSparks; i++) {
      const theta = debrisRng.range(0, Math.PI * 2);
      const phi = Math.acos(debrisRng.range(-1, 1));
      const speed = debrisRng.range(8.5, 25) * Math.max(0.75, shipScale);
      this.tmpDir.set(
        Math.sin(phi) * Math.cos(theta),
        Math.cos(phi),
        Math.sin(phi) * Math.sin(theta),
      );
      this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpDir, dragDist * speed);

      // Small dark-metallic armor hull splinters (catches specular PointLight without flat orange glow)
      if (i < (isDrone ? 2 : 6)) {
        const sz = debrisRng.range(0.14, 0.36) * shipScale * (1 - u * 0.45);
        const spin = debrisRng.range(2.6, 7.2);
        const warmTint = i === 0 ? hotSplinter * 0.28 : 0;
        this.pushDebris(
          this.tmpPos,
          age * spin + i,
          age * spin * 0.72 + i * 2,
          age * spin * 0.5,
          sz * 1.45,
          sz * 0.24,
          sz * 0.88,
          0.26 + warmTint,
          0.3 + warmTint * 0.35,
          0.36,
        );
      }

      // Fast velocity-aligned incandescent armor spark streaks cooling along blackbody curve!
      if (u < 0.62) {
        const su = u / 0.62;
        const sf = Math.pow(1 - su, 1.25);
        sampleBlackbodyRGB(0.86 - su * 0.54, 2.15 * sf, this.tmpRGB);
        this.pushSparkStreak(
          this.tmpPos,
          this.tmpDir,
          0.22 * shipScale * (0.45 + 0.55 * sf),
          4.2 * shipScale * sf,
          this.tmpRGB[0],
          this.tmpRGB[1],
          this.tmpRGB[2],
        );
      }

      // Swirling glowing slag embers twinkling outward
      if (u > 0.08 && u < 0.88 && i < 10) {
        const eu = (u - 0.08) / 0.8;
        const ef = Math.sin(eu * Math.PI) * (0.62 + 0.38 * Math.sin(age * 16 + i * 2.1));
        this.tmpPos2.copy(this.tmpPos);
        applyCurlTurbulence(this.tmpPos2, age, eu * 1.8 * shipScale, 0.3, entry.seed + i * 1.7);
        sampleBlackbodyRGB(0.82 - eu * 0.56, 2.05 * ef, this.tmpRGB);
        this.pushEmber(
          this.tmpPos2,
          0.85 * shipScale * ef,
          age * 3.5 + i,
          this.tmpRGB[0],
          this.tmpRGB[1],
          this.tmpRGB[2],
        );
      }
    }
  }

  /**
   * 4-Stage Fracture-Complementary Capital Ship Explosion (0.0s .. 6.5s):
   * Showcases `HullDamageSystem`'s real tumbling 3D structural hull sections
   * (`bow`, `core`, `port`, `starboard`, `bridge`, `engines`) with glowing molten bulkheads:
   *  - Brief white-hot ignition flash ONLY during `0.0s..0.24s`, dropping cleanly to warm
   *    amber-orange (`#ff8c24 -> #b83214`) by `0.35s` so `death+0.45s` and `death+0.90s`
   *    reveal the splitting 3D ship cleanly with zero blinding white center blob!
   *  - Thin, directional, tapered amber-orange reactor vent plumes (`0.12s..0.65s`, `<= 0.32*scale`
   *    radius, completely gone before `0.90s` — ZERO giant white cross-spikes!).
   *  - Rich backlit blackbody cauliflower smoke + crisp razor armor spark showers + dark metallic splinters!
   */
  private renderCapitalExplosion(entry: TimedEventEntry, age: number): void {
    const ev = entry.event;
    const rng = new Mulberry32(entry.seed);
    const shipRadius = this.getEntityRadius(ev.actorId, 10.5);
    const scale = clamp(shipRadius / 9.5, 0.9, 1.55);

    // Resolve capital ship's spine axis at death time so Stage 1 blasts cascade along the hull!
    const entityIdx = ev.actorId ? this.entityIndexById.get(ev.actorId) : undefined;
    if (entityIdx !== undefined && this.battleLog) {
      const pose = this.sampleEntityPoseAtTime(ev.time, entityIdx, this.tmpPos2, this.tmpQuat);
      if (pose) {
        this.tmpSpine.set(0, 0, 1).applyQuaternion(this.tmpQuat).normalize();
      } else {
        this.tmpSpine.set(ev.side === 'defender' ? -1 : 1, 0, 0);
      }
    } else {
      this.tmpSpine.set(ev.side === 'defender' ? -1 : 1, 0, 0);
    }

    this.tmpPerpA.crossVectors(this.tmpSpine, this.tmpUp);
    if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(0, 0, 1);
    this.tmpPerpA.normalize();
    this.tmpPerpB.crossVectors(this.tmpSpine, this.tmpPerpA).normalize();

    // -------------------------------------------------------------------------
    // STAGE 1 (0.0s .. 0.62s): Cascading directional hull-seam ruptures along spine
    // -------------------------------------------------------------------------
    if (age <= 0.64) {
      const subCount = this.quality === 'low' ? 4 : 6;
      for (let s = 0; s < subCount; s++) {
        const subStart = s * 0.055;
        const subDur = 0.3;
        const subU = (age - subStart) / subDur;
        if (subU < 0 || subU > 1) continue;

        const spineT = (s / (subCount - 1) - 0.5) * 2.0 * shipRadius * 1.15;
        const lat = rng.range(-0.42, 0.42) * shipRadius;
        const vert = rng.range(-0.3, 0.36) * shipRadius;
        this.tmpPos
          .copy(this.tmpStart)
          .addScaledVector(this.tmpSpine, spineT)
          .addScaledVector(this.tmpPerpA, lat)
          .addScaledVector(this.tmpPerpB, vert);

        this.tmpVentDir
          .copy(this.tmpPerpA)
          .multiplyScalar(lat >= 0 ? 0.75 : -0.75)
          .addScaledVector(this.tmpPerpB, vert >= 0 ? 0.65 : -0.65)
          .normalize();

        const sf = Math.sin(subU * Math.PI);
        const subSize = (3.4 + subU * 5.2) * scale;
        this.tmpPos2.copy(this.tmpPos).addScaledVector(this.tmpVentDir, (1.4 + subU * 4.8) * scale);
        applyCurlTurbulence(this.tmpPos2, age, subU * 1.4 * scale, 0.22, entry.seed + s * 2.7);

        this.pushSmokePuff(
          this.tmpPos2,
          subSize * 1.32,
          entry.seed - s * 1.4 + subU * 1.8,
          0.102,
          0.114,
          0.141,
          0.56 * sf,
          0.82 * (1 - subU * 0.65),
        );
        sampleBlackbodyRGB(0.68 - subU * 0.34, 0.72 * sf, this.tmpRGB);
        this.pushFirePuff(
          this.tmpPos2,
          subSize * 0.82,
          entry.seed + s * 1.7 + subU * 2.4,
          this.tmpRGB[0],
          this.tmpRGB[1],
          this.tmpRGB[2],
        );
        sampleBlackbodyRGB(0.78 - subU * 0.3, 1.35 * sf, this.tmpRGB);
        this.pushEmber(
          this.tmpPos,
          subSize * 0.45,
          entry.seed + subU * 5.0,
          this.tmpRGB[0],
          this.tmpRGB[1],
          this.tmpRGB[2],
        );
        if (subU < 0.4) {
          const fl = 1 - subU / 0.4;
          this.pushLightPulse(this.tmpPos, blackbodyHex(0.78 - subU * 0.35), 14.5 * scale * fl, 130 * scale);
        }
      }
    }

    // -------------------------------------------------------------------------
    // STAGE 2 (0.0s .. 0.78s): VERY brief white-hot core flash (0.0..0.24s)
    // cooling rapidly to warm amber-orange by 0.35s + sleek narrow Panavision flare
    // -------------------------------------------------------------------------
    if (age <= 0.78) {
      const flareEnv = age < 0.12 ? age / 0.12 : Math.pow(Math.max(0, 1 - (age - 0.12) / 0.66), 2.1);

      // Sleek razor-thin horizontal Panavision flare bar (peaks at 0.12s, gentle warm amber by 0.45s!)
      this.pushAnamorphicFlare(
        this.tmpStart,
        (96 * scale) * (0.42 + 0.58 * flareEnv),
        (1.35 * scale) * flareEnv,
        1.45 * flareEnv,
        0.72 * flareEnv,
        0.2 * flareEnv,
      );
      if (age < 0.32) {
        const coreBar = age < 0.1 ? age / 0.1 : Math.pow(1 - (age - 0.1) / 0.22, 1.8);
        this.pushAnamorphicFlare(
          this.tmpStart,
          (58 * scale) * (0.45 + 0.55 * coreBar),
          (0.68 * scale) * coreBar,
          1.85 * coreBar,
          1.45 * coreBar,
          0.78 * coreBar,
        );
      }

      // Brief white-hot flash ONLY in 0.0..0.24s, dropping smoothly to subtle warm amber ember by 0.35s
      if (age < 0.48) {
        const flashEnv = age < 0.09 ? age / 0.09 : Math.pow(1 - (age - 0.09) / 0.39, 2.2);
        const flashTemp =
          age < 0.24
            ? 0.98 - (age / 0.24) * 0.36
            : clamp(0.62 - ((age - 0.24) / 0.24) * 0.28, 0.3, 0.62);
        const flashBoost = (age < 0.24 ? 1.85 : 0.95) * flashEnv;
        sampleBlackbodyRGB(flashTemp, flashBoost, this.tmpRGB);
        this.pushGlowSprite(
          this.tmpStart,
          (7.2 * scale) * (0.42 + 0.58 * flashEnv),
          this.tmpRGB[0],
          this.tmpRGB[1],
          this.tmpRGB[2],
        );
      }

      // Peak dynamic PointLight illuminating all separating 3D hull sections & neighboring fleet!
      const pTemp = age < 0.24 ? 0.95 - (age / 0.24) * 0.32 : clamp(0.63 - (age - 0.24) * 0.35, 0.32, 0.63);
      this.pushLightPulse(
        this.tmpStart,
        blackbodyHex(pTemp),
        38.0 * scale * Math.max(0.28, flareEnv),
        220 * scale,
      );
    }

    // -------------------------------------------------------------------------
    // STAGE 3 (0.14s .. 5.8s): Thin directional tapered amber-orange reactor vent plumes
    // (0.14s..0.65s ONLY!) + windowed volumetric backlit blackbody smoke + subtle shockwave
    // -------------------------------------------------------------------------
    if (age >= 0.14 && age <= 4.1) {
      const s3u = clamp((age - 0.14) / 3.96, 0, 1);
      const ringFade = Math.pow(1 - s3u, 1.5);

      // Sustained fiery orange-crimson dynamic PointLight across tumbling 3D wreckage
      if (age > 0.72) {
        this.pushLightPulse(
          this.tmpStart,
          blackbodyHex(clamp(0.64 - s3u * 0.44, 0.18, 0.68)),
          22.0 * scale * Math.pow(1 - s3u, 1.35),
          175 * scale,
        );
      }

      // SINGLE tilted translucent GLSL shockwave plane (razor-thin plasma edge + soft inner haze)
      const baseEulerX = rng.range(-0.38, 0.38) + Math.PI * 0.44;
      const baseEulerY = rng.range(0, Math.PI);
      this.tmpEuler.set(baseEulerX, baseEulerY, 0);
      this.tmpQuat.setFromEuler(this.tmpEuler);
      this.pushRing(
        this.tmpStart,
        this.tmpQuat,
        (4.5 + Math.pow(s3u, 0.58) * 50.0) * scale,
        0.34 * ringFade,
        1.35,
        0.52,
        0.12,
      );

      // 3a. Thin, directional, tapered amber-orange reactor vent plumes (0.14s .. 0.65s ONLY!)
      const jetRng = new Mulberry32(entry.seed ^ 0x41ce9911);
      const jetCount = this.quality === 'low' ? 4 : 6;
      const jetFade = Math.pow(1 - s3u, 1.38);

      for (let j = 0; j < jetCount; j++) {
        const yaw = (j / jetCount) * Math.PI * 2 + jetRng.range(-0.35, 0.35);
        const pitch = jetRng.range(-0.68, 0.68);
        this.tmpVentDir
          .copy(this.tmpPerpA)
          .multiplyScalar(Math.cos(yaw) * Math.cos(pitch))
          .addScaledVector(this.tmpPerpB, Math.sin(yaw) * Math.cos(pitch))
          .addScaledVector(this.tmpSpine, Math.sin(pitch) * 0.75)
          .normalize();

        // Thin tapered amber-orange vent jet ONLY during 0.14s .. 0.65s (0.32x width, 0.42x intensity)
        if (age >= 0.14 && age <= 0.65) {
          const ju = (age - 0.14) / 0.51;
          const jf = Math.sin(ju * Math.PI) * (1 - ju * 0.35);
          const jetLen = (5.5 + ju * 12.5) * scale;
          const jetRad = (0.28 + ju * 0.14) * scale * jf; // strictly <= 0.36 * scale (thin!)
          this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpVentDir, (3.2 + ju * 2.5) * scale);
          this.tmpPos2.copy(this.tmpPos).addScaledVector(this.tmpVentDir, jetLen);
          // Warm amber-orange (#ff8c24 -> #b83214), never white-hot star-cross spikes!
          sampleBlackbodyRGB(0.64 - ju * 0.28, 0.68 * jf, this.tmpRGB);
          this.pushBeamSegment(
            this.tmpPos,
            this.tmpPos2,
            jetRad,
            this.tmpRGB[0],
            this.tmpRGB[1],
            this.tmpRGB[2],
          );
        }

        // Layered billowing warm-orange / crimson plasma puffs pushed well outside the splitting hull core!
        const lobes = this.quality === 'low' ? 2 : 3;
        for (let l = 0; l < lobes; l++) {
          const lf = (l + 1) / lobes;
          const dist = (5.6 + Math.pow(s3u, 0.54) * (9.5 + lf * 20.0)) * scale * jetRng.range(0.84, 1.16);
          this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpVentDir, dist);
          applyCurlTurbulence(this.tmpPos, age, s3u * 3.8 * scale, 0.14, entry.seed + j * 4.1 + l * 1.9);

          const dia = (5.6 + Math.pow(s3u, 0.46) * (11.5 + lf * 8.5)) * scale * jetRng.range(0.76, 1.24);
          const spin = jetRng.range(0, 6.28) + age * jetRng.range(-1.4, 1.4);
          const temp = clamp((l === 0 ? 0.64 : l === 1 ? 0.5 : 0.36) - s3u * 0.36, 0.14, 0.68);
          const boost = (l === 0 ? 0.62 : l === 1 ? 0.48 : 0.36) * jetFade;
          sampleBlackbodyRGB(temp, boost, this.tmpRGB);
          this.pushFirePuff(this.tmpPos, dia, spin, this.tmpRGB[0], this.tmpRGB[1], this.tmpRGB[2]);
        }
      }
    }

    // 3b. Windowed Volumetric Billowing Dark Charcoal Smoke backlit by glowing blackbody firelight (0.36s .. 5.8s)
    //     Preserves the rich photographic `v4_03` cauliflower smoke look while keeping early hull separation legible!
    if (age >= 0.36 && age <= 5.8) {
      const smU = clamp((age - 0.36) / 5.44, 0, 1);
      const smFade = Math.sin(Math.min(1, smU * 4.2) * Math.PI * 0.5) * Math.pow(1 - smU, 1.12);
      const smRng = new Mulberry32(entry.seed ^ 0x99887766);
      const smokeCount = this.quality === 'low' ? 9 : this.quality === 'medium' ? 13 : 18;
      const internalHeat = Math.max(0, 1 - smU * 2.15);

      for (let s = 0; s < smokeCount; s++) {
        const clusterAng = ((s % 5) / 5) * Math.PI * 2 + smRng.range(-0.42, 0.42);
        const phi = Math.acos(smRng.range(-0.88, 0.88));
        const minClear = 6.2 * scale;
        const dist = minClear + Math.pow(smU, 0.52) * smRng.range(7.5, 29.5) * scale;
        this.tmpPos.set(
          this.tmpStart.x + Math.sin(phi) * Math.cos(clusterAng) * dist,
          this.tmpStart.y + Math.cos(phi) * dist * 0.78,
          this.tmpStart.z + Math.sin(phi) * Math.sin(clusterAng) * dist,
        );
        applyCurlTurbulence(this.tmpPos, age, smU * 4.6 * scale, 0.12, entry.seed + s * 2.9);

        const dia = (10.2 + Math.pow(smU, 0.48) * 25.5) * scale * smRng.range(0.76, 1.28);
        const spin = smRng.range(0, 6.28) + age * smRng.range(-0.95, 0.95);
        const lobeHeat = s < 8 ? internalHeat * 0.94 : internalHeat * 0.42;
        this.pushSmokePuff(
          this.tmpPos,
          dia,
          spin,
          0.102,
          0.114,
          0.141,
          0.72 * smFade,
          lobeHeat,
        );
      }
    }

    // -------------------------------------------------------------------------
    // STAGE 4 (0.12s .. 6.5s): Crisp razor incandescent armor spark showers,
    // 3D-curl drifting plasma embers & small dark-metallic armor splinters
    // -------------------------------------------------------------------------
    if (age >= 0.12) {
      const dAge = age - 0.12;
      const dU = clamp(dAge / 6.38, 0, 1);
      const debrisRng = new Mulberry32(entry.seed ^ 0xa5a5a5a5);
      const debrisTotal =
        this.quality === 'low' ? 12 : this.quality === 'medium' ? 18 : 24;

      const hotRim = Math.max(0, 1 - dAge / 1.1);
      const dragAge = dAge * (1 - 0.22 * dU);

      for (let i = 0; i < debrisTotal; i++) {
        const theta = debrisRng.range(0, Math.PI * 2);
        const phi = Math.acos(debrisRng.range(-1, 1));
        const speed = debrisRng.range(11.0, 34.0) * scale;
        this.tmpDir.set(
          Math.sin(phi) * Math.cos(theta),
          Math.cos(phi),
          Math.sin(phi) * Math.sin(theta),
        );
        this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpDir, dragAge * speed);

        // Small jagged dark-metallic steel armor splinters (ZERO oversized matte orange cutouts!)
        const sizeBase = debrisRng.range(0.18, 0.54) * scale * (1 - dU * 0.35);
        const spin = debrisRng.range(1.8, 6.2);
        const isWarm = i % 5 === 0 ? hotRim * 0.26 : 0;
        this.pushDebris(
          this.tmpPos,
          dAge * spin + i,
          dAge * spin * 0.72 + i * 2.1,
          dAge * spin * 0.48,
          sizeBase * 1.48,
          sizeBase * 0.22,
          sizeBase * 0.92,
          0.25 + isWarm,
          0.29 + isWarm * 0.35,
          0.35,
        );

        // Delicate trailing smoke wisp behind fastest armor splinters
        if (dAge < 3.2 && i < (this.quality === 'low' ? 3 : 6)) {
          const tf = 1 - dAge / 3.2;
          this.tmpPos2.copy(this.tmpPos).addScaledVector(this.tmpDir, -2.2 * scale);
          applyCurlTurbulence(this.tmpPos2, age, dAge * 0.85 * scale, 0.22, entry.seed + i * 1.9);
          this.pushSmokePuff(
            this.tmpPos2,
            sizeBase * 4.5 + 1.2 * scale,
            -dAge * 1.4 + i,
            0.102,
            0.114,
            0.141,
            0.46 * tf,
            0.42 * tf,
          );
        }
      }

      // Crisp shower of razor velocity-aligned incandescent armor sparks (0.12s .. 2.75s)
      if (dAge < 2.65) {
        const spU = dAge / 2.65;
        const spRng = new Mulberry32(entry.seed ^ 0x71ab92cd);
        const sparkCount = this.quality === 'low' ? 18 : this.quality === 'medium' ? 30 : 44;
        for (let s = 0; s < sparkCount; s++) {
          const theta = spRng.range(0, Math.PI * 2);
          const phi = Math.acos(spRng.range(-1, 1));
          const speed = spRng.range(18, 54) * scale;
          const lifeScale = spRng.range(0.5, 1.0);
          const localU = spU / lifeScale;
          if (localU >= 1) continue;
          const sf = Math.pow(1 - localU, 1.32);
          this.tmpDir.set(
            Math.sin(phi) * Math.cos(theta),
            Math.cos(phi),
            Math.sin(phi) * Math.sin(theta),
          );
          const dist = 2.8 * scale + dAge * (1 - 0.24 * localU) * speed;
          this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpDir, dist);
          applyCurlTurbulence(this.tmpPos, age, localU * 1.4 * scale, 0.25, entry.seed + s * 1.31);

          // Blackbody cooling: crisp amber-gold -> molten orange -> deep crimson (no center white-out!)
          const temp = clamp((s % 4 === 0 ? 0.86 : 0.74) - localU * 0.5, 0.18, 0.88);
          sampleBlackbodyRGB(temp, 2.05 * sf, this.tmpRGB);
          this.pushSparkStreak(
            this.tmpPos,
            this.tmpDir,
            (s % 4 === 0 ? 0.22 : 0.28) * scale * (0.45 + 0.55 * sf),
            (s % 4 === 0 ? 6.8 : 5.2) * scale * sf,
            this.tmpRGB[0],
            this.tmpRGB[1],
            this.tmpRGB[2],
          );
        }
      }

      // Swirling incandescent plasma ember field (0.45s .. 6.5s) twinkling through the fractured wreckage!
      if (age >= 0.45) {
        const eAge = age - 0.45;
        const eU = clamp(eAge / 6.05, 0, 1);
        const emberFade = Math.sin(Math.min(1, eU * 5.0) * Math.PI * 0.5) * Math.pow(1 - eU, 1.06);
        const eRng = new Mulberry32(entry.seed ^ 0xfacefeed);
        const emberCount = this.quality === 'low' ? 22 : this.quality === 'medium' ? 36 : 54;

        for (let e = 0; e < emberCount; e++) {
          const theta = eRng.range(0, Math.PI * 2);
          const phi = Math.acos(eRng.range(-1, 1));
          const speed = eRng.range(4.5, 21.0) * scale;
          const swirl = eRng.range(0, 6.28);
          this.tmpDir.set(
            Math.sin(phi) * Math.cos(theta),
            Math.cos(phi),
            Math.sin(phi) * Math.sin(theta),
          );
          const dist = (eAge * (1 - 0.26 * eU)) * speed + 3.8 * scale;
          this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpDir, dist);
          applyCurlTurbulence(this.tmpPos, age, (0.8 + eU * 3.2) * scale, 0.2, entry.seed + swirl);

          const twinkle = 0.52 + 0.48 * Math.sin(eAge * eRng.range(7, 18) + swirl);
          const ef = emberFade * twinkle;
          const dia = eRng.range(0.58, 1.55) * scale * (0.5 + 0.5 * twinkle);
          const temp = clamp(0.86 - eU * 0.62, 0.22, 0.9);
          sampleBlackbodyRGB(temp, 2.25 * ef, this.tmpRGB);
          this.pushEmber(
            this.tmpPos,
            dia,
            swirl + eAge * eRng.range(-3.5, 3.5),
            this.tmpRGB[0],
            this.tmpRGB[1],
            this.tmpRGB[2],
          );
        }
      }
    }
  }

  public dispose(): void {
    this.entries = [];
    this.unmatchedHullHits = [];
    this.battleLog = null;
    this.entityById.clear();
    this.entityIndexById.clear();
    this.contrailTracks = [];
    this.damageTracks = [];
    this.attackerWarpIndices = [];
    this.defenderWarpIndices = [];
    this.trailBracketPool.length = 0;
    this.lightPulseCount = 0;

    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }
}
