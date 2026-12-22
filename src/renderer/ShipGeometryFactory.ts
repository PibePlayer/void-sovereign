import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { FACTIONS, HULLS } from '../core/data/catalog';
import { Mulberry32 } from '../core/prng';
import { BattleSide, FactionId, HullId } from '../core/types';

export type ShipModelKind = HullId | 'drone';

export interface ThrusterMount {
  pos: [number, number, number];
  radius: number;
  length: number;
}

export interface NavLightMount {
  pos: [number, number, number];
  kind: 'port' | 'starboard' | 'beacon';
  size: number;
}

export interface ShipMaterialSet {
  primary: THREE.MeshStandardMaterial;
  secondary: THREE.MeshStandardMaterial;
  emissive: THREE.MeshStandardMaterial;
  cloaked: THREE.MeshStandardMaterial;
  hacked: THREE.MeshStandardMaterial;
  shield: THREE.MeshBasicMaterial;
}

export interface ShipGeometryBundle {
  /** Merged single geometry with 3 material groups: [0]=primary, [1]=secondary, [2]=emissive */
  mergedInstanced: THREE.BufferGeometry;
  primary: THREE.BufferGeometry;
  secondary: THREE.BufferGeometry;
  emissive: THREE.BufferGeometry;
  boundingRadius: number;
  thrusters: ThrusterMount[];
  navLights: NavLightMount[];
}

export interface InstancedShipAssets {
  geometry: THREE.BufferGeometry;
  materials: [
    THREE.MeshStandardMaterial,
    THREE.MeshStandardMaterial,
    THREE.MeshStandardMaterial,
  ];
  boundingRadius: number;
}

interface PartCollector {
  primary: THREE.BufferGeometry[];
  secondary: THREE.BufferGeometry[];
  emissive: THREE.BufferGeometry[];
  thrusters: ThrusterMount[];
  navLights: NavLightMount[];
}

interface HullPbrTextureSet {
  primaryAlbedo: THREE.CanvasTexture;
  primaryBump: THREE.CanvasTexture;
  primaryRoughness: THREE.CanvasTexture;
  primaryEmissive: THREE.CanvasTexture;
  secondaryAlbedo: THREE.CanvasTexture;
  secondaryBump: THREE.CanvasTexture;
  secondaryRoughness: THREE.CanvasTexture;
  secondaryEmissive: THREE.CanvasTexture;
}

// ============================================================================
// Procedural 512x512 Sci-Fi Warship Hull PBR Texture Generator (Per Faction)
// ============================================================================

function configureRepeatTexture(
  canvas: HTMLCanvasElement,
  isColor: boolean,
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

function createHullLayerMaps(
  faction: FactionId,
  layer: 'primary' | 'secondary',
): {
  albedo: THREE.CanvasTexture;
  bump: THREE.CanvasTexture;
  roughness: THREE.CanvasTexture;
  emissive: THREE.CanvasTexture;
} {
  const size = 512;
  const seed =
    (faction === 'vaelori' ? 0x1a7f37 : faction === 'ironclad' ? 0x9b4d12 : 0x0e7490) ^
    (layer === 'primary' ? 0x51a2c3 : 0xd4e5f6);
  const rng = new Mulberry32(seed);

  const albedoCanvas = document.createElement('canvas');
  albedoCanvas.width = size;
  albedoCanvas.height = size;
  const actx = albedoCanvas.getContext('2d');

  const bumpCanvas = document.createElement('canvas');
  bumpCanvas.width = size;
  bumpCanvas.height = size;
  const bctx = bumpCanvas.getContext('2d');

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const rctx = roughCanvas.getContext('2d');

  const emissiveCanvas = document.createElement('canvas');
  emissiveCanvas.width = size;
  emissiveCanvas.height = size;
  const ectx = emissiveCanvas.getContext('2d');

  if (actx && bctx && rctx && ectx) {
    const f = FACTIONS[faction];
    const baseHex = layer === 'primary' ? f.primaryColor : f.secondaryColor;
    const accentHex = f.accentColor;
    const baseCol = new THREE.Color(baseHex);
    const accentCol = new THREE.Color(accentHex);

    // Rich satin base albedo (slightly restrained so sunlit wings never blow out to flat white glare)
    const plateBase = baseCol.clone().multiplyScalar(layer === 'primary' ? 0.78 : 0.74);
    const plateDark = plateBase.clone().multiplyScalar(0.68);
    const plateLight = plateBase.clone().lerp(new THREE.Color('#ffffff'), 0.14);

    const toRgb = (c: THREE.Color, a = 1) =>
      `rgba(${Math.round(c.r * 255)},${Math.round(c.g * 255)},${Math.round(c.b * 255)},${a})`;

    // Base fill
    actx.fillStyle = toRgb(plateBase);
    actx.fillRect(0, 0, size, size);

    // Mid-height base bump (128)
    bctx.fillStyle = '#808080';
    bctx.fillRect(0, 0, size, size);

    // Brushed-metal roughness calibrated cleanly into 0.36..0.58 (bytes 92..148)
    const baseRough =
      faction === 'vaelori'
        ? layer === 'primary'
          ? 110 // ~0.43 satin gold
          : 128 // ~0.50 satin ceramic
        : faction === 'ironclad'
          ? layer === 'primary'
            ? 122 // ~0.48 forged naval steel
            : 138 // ~0.54 heavy gunmetal
          : layer === 'primary'
            ? 106 // ~0.42 chitin sheen
            : 126; // ~0.49 dark carapace
    rctx.fillStyle = `rgb(${baseRough},${baseRough},${baseRough})`;
    rctx.fillRect(0, 0, size, size);

    // Pitch-black emissive background so hulls NEVER wash out under UnrealBloom!
    ectx.fillStyle = '#000000';
    ectx.fillRect(0, 0, size, size);

    // 1. Varied Asymmetric Aerospace Hull Strakes & Staggered Micro-Plates (NO uniform checkerboard!)
    const seamAlpha = faction === 'vaelori' ? 0.24 : faction === 'ironclad' ? 0.34 : 0.3;
    const seamBump = faction === 'vaelori' ? '#5e5e5e' : '#4a4a4a';
    const seamRough = faction === 'vaelori' ? '#a8a8a8' : '#b8b8b8';

    // Partition 512px vertically into organic varied aerospace hull strake bands
    const bandHeights: number[] = [];
    let yCursor = 0;
    while (yCursor < size) {
      const rem = size - yCursor;
      const bh = rem <= 68 ? rem : Math.floor(rng.range(26, 78));
      bandHeights.push(bh);
      yCursor += bh;
    }

    let curY = 0;
    for (let bi = 0; bi < bandHeights.length; bi++) {
      const bh = bandHeights[bi];
      // Stagger horizontal plate origins per strake so vertical seams never form a checkerboard grid
      let xCursor = 0;
      const platesInBand: number[] = [];
      const firstShift = Math.floor(rng.range(18, 64));
      platesInBand.push(firstShift);
      xCursor += firstShift;
      while (xCursor < size) {
        const rem = size - xCursor;
        const pw = rem <= 84 ? rem : Math.floor(rng.range(42, 148));
        platesInBand.push(pw);
        xCursor += pw;
      }

      let curX = 0;
      for (let pi = 0; pi < platesInBand.length; pi++) {
        const pw = platesInBand[pi];
        const toneShift = rng.range(-0.1, 0.1);
        const pCol = plateBase
          .clone()
          .lerp(toneShift > 0 ? plateLight : plateDark, Math.abs(toneShift) * 2.1);

        // Plate albedo fill
        actx.fillStyle = toRgb(pCol);
        actx.fillRect(curX + 1, curY + 1, pw - 2, bh - 2);

        // Delicate directional brushed-metal specular bevel (1px hairline)
        actx.fillStyle = 'rgba(255,255,255,0.045)';
        actx.fillRect(curX + 1, curY + 1, pw - 2, 1);
        actx.fillStyle = 'rgba(0,0,0,0.1)';
        actx.fillRect(curX + 1, curY + bh - 2, pw - 2, 1);

        // Soft hairline aerospace panel seam
        actx.strokeStyle = `rgba(10,14,20,${seamAlpha})`;
        actx.lineWidth = 1;
        actx.strokeRect(curX + 0.5, curY + 0.5, pw - 1, bh - 1);

        // Subtle plate height variation + crisp narrow micro-seam in bump map
        const bVal = Math.round(128 + toneShift * 54);
        bctx.fillStyle = `rgb(${bVal},${bVal},${bVal})`;
        bctx.fillRect(curX + 1, curY + 1, pw - 2, bh - 2);
        bctx.strokeStyle = seamBump;
        bctx.lineWidth = 1.25;
        bctx.strokeRect(curX + 0.5, curY + 0.5, pw - 1, bh - 1);

        // Roughness variation strictly within brushed satin range (0.36..0.58 => bytes 92..148)
        const rVal = Math.max(92, Math.min(148, Math.round(baseRough + rng.range(-18, 20))));
        rctx.fillStyle = `rgb(${rVal},${rVal},${rVal})`;
        rctx.fillRect(curX + 1, curY + 1, pw - 2, bh - 2);
        rctx.strokeStyle = seamRough;
        rctx.lineWidth = 1.25;
        rctx.strokeRect(curX + 0.5, curY + 0.5, pw - 1, bh - 1);

        // Occasional finer asymmetric maintenance hatch inset on larger plates
        if (pw >= 72 && bh >= 34 && rng.chance(0.36)) {
          const hw = Math.floor(pw * rng.range(0.28, 0.46));
          const hh = Math.floor(bh * rng.range(0.38, 0.56));
          const hx = curX + Math.floor(rng.range(8, pw - hw - 8));
          const hy = curY + Math.floor(rng.range(5, bh - hh - 5));
          const hCol = pCol.clone().multiplyScalar(0.93);
          actx.fillStyle = toRgb(hCol);
          actx.fillRect(hx, hy, hw, hh);
          actx.strokeStyle = `rgba(10,14,20,${seamAlpha * 0.85})`;
          actx.lineWidth = 1;
          actx.strokeRect(hx + 0.5, hy + 0.5, hw - 1, hh - 1);
          bctx.strokeStyle = seamBump;
          bctx.lineWidth = 1;
          bctx.strokeRect(hx + 0.5, hy + 0.5, hw - 1, hh - 1);
        }

        // Subtle faction micro-detail
        if (faction === 'ironclad' && pw >= 52 && bh >= 30 && rng.chance(0.55)) {
          const rInset = 5;
          const corners: [number, number][] = [
            [curX + rInset, curY + rInset],
            [curX + pw - rInset, curY + rInset],
            [curX + rInset, curY + bh - rInset],
            [curX + pw - rInset, curY + bh - rInset],
          ];
          for (const [rx, ry] of corners) {
            actx.fillStyle = 'rgba(12,16,22,0.34)';
            actx.fillRect(rx - 1, ry - 1, 2, 2);
            bctx.fillStyle = '#c8c8c8';
            bctx.fillRect(rx - 1, ry - 1, 2, 2);
          }
        } else if (faction === 'vaelori' && pw >= 68 && bh >= 32 && rng.chance(0.24)) {
          // Subtle longitudinal aerospace filigree rib
          actx.strokeStyle = toRgb(plateLight, 0.22);
          actx.lineWidth = 1;
          actx.beginPath();
          actx.moveTo(curX + 6, curY + bh * 0.5);
          actx.lineTo(curX + pw - 6, curY + bh * 0.5);
          actx.stroke();
          bctx.strokeStyle = '#a4a4a4';
          bctx.lineWidth = 1;
          bctx.beginPath();
          bctx.moveTo(curX + 6, curY + bh * 0.5);
          bctx.lineTo(curX + pw - 6, curY + bh * 0.5);
          bctx.stroke();
        } else if (faction === 'klyx' && rng.chance(0.45)) {
          // Subtle diagonal chitin facet rib
          actx.strokeStyle = 'rgba(8,22,26,0.34)';
          actx.lineWidth = 1.25;
          actx.beginPath();
          actx.moveTo(curX + 2, curY + bh - 2);
          actx.lineTo(curX + pw - 2, curY + 2);
          actx.stroke();
          bctx.strokeStyle = '#a6a6a6';
          bctx.lineWidth = 1.25;
          bctx.beginPath();
          bctx.moveTo(curX + 3, curY + bh - 3);
          bctx.lineTo(curX + pw - 3, curY + 3);
          bctx.stroke();
        }

        curX += pw;
      }
      curY += bh;
    }

    // 2. Fine brushed-metal anisotropic micro-grain & subtle atmospheric weathering streaks
    for (let i = 0; i < 280; i++) {
      const gx = rng.range(0, size);
      const gy = rng.range(0, size);
      const gw = rng.range(24, 140);
      const gh = rng.range(1, 2.5);
      const dark = rng.chance(0.55);
      actx.fillStyle = dark ? 'rgba(6,8,12,0.055)' : 'rgba(255,255,255,0.035)';
      actx.fillRect(gx, gy, gw, gh);
      rctx.fillStyle = dark ? 'rgba(152,152,152,0.16)' : 'rgba(96,96,96,0.14)';
      rctx.fillRect(gx, gy, gw, gh);
    }

    // Subtle longitudinal thermal/exhaust weathering streaks
    const grimeCount = faction === 'ironclad' ? 24 : 12;
    for (let i = 0; i < grimeCount; i++) {
      const sx = rng.range(0, size);
      const sy = rng.range(0, size);
      const len = rng.range(32, 120);
      const thickness = rng.range(3, 10);
      const grad = actx.createLinearGradient(sx, sy, sx + len, sy);
      grad.addColorStop(0, 'rgba(8,10,14,0.22)');
      grad.addColorStop(0.5, 'rgba(12,14,18,0.08)');
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      actx.fillStyle = grad;
      actx.fillRect(sx, sy, len, thickness);

      rctx.fillStyle = 'rgba(164,164,164,0.18)';
      rctx.fillRect(sx, sy, len * 0.7, thickness);
    }

    // 3. Faction Naval Accent Stripe & Recessed Radiator Vents
    if (layer === 'primary') {
      const stripeY = faction === 'ironclad' ? 174 : 214;
      const stripeH = faction === 'ironclad' ? 18 : 10;
      const stripeCol =
        faction === 'vaelori'
          ? new THREE.Color('#c89d4c')
          : faction === 'ironclad'
            ? new THREE.Color('#d95b16')
            : new THREE.Color('#0f9e8e');
      actx.fillStyle = toRgb(stripeCol, 0.62);
      actx.fillRect(0, stripeY, size, stripeH);
      actx.fillStyle = 'rgba(0,0,0,0.28)';
      actx.fillRect(0, stripeY - 1, size, 1);
      actx.fillRect(0, stripeY + stripeH, size, 1);

      // Hairline recessed energy conduit on primary armor (restrained so it never blooms out)
      if (faction === 'vaelori' || faction === 'klyx') {
        ectx.fillStyle = faction === 'vaelori' ? '#2da8e6' : '#14b8a6';
        ectx.globalAlpha = 0.42;
        ectx.fillRect(0, stripeY + Math.floor(stripeH * 0.5), size, 1);
        ectx.globalAlpha = 1;
      }
    }

    // Recessed louvered mechanical vents
    const ventCount = 8;
    for (let i = 0; i < ventCount; i++) {
      const vx = Math.floor(rng.range(16, size - 60));
      const vy = Math.floor(rng.range(16, size - 32));
      const vw = Math.floor(rng.range(24, 52));
      const vh = Math.floor(rng.range(12, 20));

      actx.fillStyle = 'rgba(8,11,16,0.78)';
      actx.fillRect(vx, vy, vw, vh);
      bctx.fillStyle = '#323232';
      bctx.fillRect(vx, vy, vw, vh);
      rctx.fillStyle = '#9a9a9a';
      rctx.fillRect(vx, vy, vw, vh);

      for (let lx = vx + 3; lx < vx + vw - 2; lx += 5) {
        actx.fillStyle = 'rgba(130,145,165,0.22)';
        actx.fillRect(lx, vy + 2, 2, vh - 4);
        bctx.fillStyle = '#909090';
        bctx.fillRect(lx, vy + 2, 2, vh - 4);
      }

      if (rng.chance(0.32)) {
        ectx.fillStyle = toRgb(accentCol, 0.56);
        ectx.fillRect(vx + 3, vy + Math.floor(vh * 0.42), vw - 6, 2);
      }
    }

    // 4. Tiny Crisp Rows of Lit Bridge & Deck Windows (Secondary superstructure & subtle primary decks)
    const deckBandCount = layer === 'secondary' ? 9 : 3;
    const winPalette =
      faction === 'vaelori'
        ? ['#e0f2fe', '#fef3c7', '#7dd3fc']
        : faction === 'ironclad'
          ? ['#fef08a', '#fed7aa', '#fde68a']
          : ['#5eead4', '#99f6e4', '#2dd4bf'];

    for (let b = 0; b < deckBandCount; b++) {
      const bandY = Math.floor(((b + 0.5) / deckBandCount) * size + rng.range(-10, 10));
      const startX = Math.floor(rng.range(8, size * 0.45));
      const runLen = Math.floor(rng.range(42, 168));
      const winW = 3;
      const winH = 2;
      const step = 6;

      for (let wx = startX; wx < startX + runLen && wx < size - 6; wx += step) {
        if (rng.chance(0.34)) continue;
        const col = rng.pick(winPalette);
        const lum = rng.range(0.5, 0.92);
        ectx.globalAlpha = lum;
        ectx.fillStyle = col;
        ectx.fillRect(wx, bandY, winW, winH);

        actx.fillStyle = 'rgba(8,12,20,0.68)';
        actx.fillRect(wx - 1, bandY - 1, winW + 2, winH + 2);
        bctx.fillStyle = '#383838';
        bctx.fillRect(wx, bandY, winW, winH);
      }
    }
    ectx.globalAlpha = 1;
  }

  return {
    albedo: configureRepeatTexture(albedoCanvas, true),
    bump: configureRepeatTexture(bumpCanvas, false),
    roughness: configureRepeatTexture(roughCanvas, false),
    emissive: configureRepeatTexture(emissiveCanvas, true),
  };
}

/** Smoothly tapering axial + radial additive plasma gradient texture for engine thruster plumes */
function createThrusterPlumeTexture(): THREE.CanvasTexture {
  const w = 64;
  const h = 128;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const img = ctx.createImageData(w, h);
    const data = img.data;
    for (let y = 0; y < h; y++) {
      // LatheGeometry UV: v=1 at nozzle (z=0 -> canvas y=0), v=0 at tip (z=-1 -> canvas y=h-1)
      const axial = y / (h - 1);
      // Soft ramp right out of nozzle + smooth continuous exponential taper to tip
      const nozzleRamp = Math.min(1, axial / 0.05);
      const axialFade = Math.pow(Math.max(0, 1 - axial), 2.35) * (0.65 + 0.35 * nozzleRamp);
      const hotCore = Math.exp(-axial * 4.4);

      for (let x = 0; x < w; x++) {
        const u = x / (w - 1);
        const ripple = 0.93 + 0.07 * Math.sin(u * Math.PI * 6);
        const alpha = Math.min(1, Math.max(0, axialFade * ripple));
        const idx = (y * w + x) * 4;
        data[idx] = Math.round(165 + 90 * hotCore);
        data[idx + 1] = Math.round(205 + 50 * hotCore);
        data[idx + 2] = 255;
        data[idx + 3] = Math.round(alpha * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

/** Crisp glowing circular pinpoint sprite for port/starboard/beacon navigation running lights */
function createNavLightSpriteTexture(): THREE.CanvasTexture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const half = (size - 1) * 0.5;
    const img = ctx.createImageData(size, size);
    const data = img.data;
    for (let y = 0; y < size; y++) {
      const dy = (y - half) / half;
      for (let x = 0; x < size; x++) {
        const dx = (x - half) / half;
        const r = Math.hypot(dx, dy);
        const idx = (y * size + x) * 4;
        if (r >= 0.96) {
          data[idx + 3] = 0;
          continue;
        }
        const core = Math.exp(-r * r * 24.0);
        const glow = 0.5 * Math.exp(-r * 4.2);
        const edge = Math.max(0, Math.min(1, (0.95 - r) / 0.35));
        const a = Math.min(1, (core + glow) * edge);
        data[idx] = 255;
        data[idx + 1] = 255;
        data[idx + 2] = 255;
        data[idx + 3] = Math.round(a * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Shared smoothly curved parabolic thruster plume geometry extending backward from z=0 (nozzle)
 * to z=-1 (tip) so core-to-plume transitions look aerodynamic and photographic rather than rigid cones.
 */
function createThrusterPlumeGeometry(): THREE.BufferGeometry {
  // Profile along Y from y=-1.0 (tip, v=0) to y=0.0 (nozzle, v=1)
  const profile: THREE.Vector2[] = [
    new THREE.Vector2(0.015, -1.0),
    new THREE.Vector2(0.14, -0.82),
    new THREE.Vector2(0.34, -0.62),
    new THREE.Vector2(0.58, -0.42),
    new THREE.Vector2(0.82, -0.22),
    new THREE.Vector2(0.96, -0.09),
    new THREE.Vector2(0.92, 0.0),
  ];
  const geo = new THREE.LatheGeometry(profile, 14);
  // Rotate +PI/2 around X: y=0 stays at z=0 (nozzle), y=-1.0 maps to z=-1.0 (rear tip)!
  geo.rotateX(Math.PI / 2);
  return geo;
}

// ============================================================================
// Geometry Assembly & Triplanar UV Mapping Helpers
// ============================================================================

function normalizeGeometry(raw: THREE.BufferGeometry): THREE.BufferGeometry {
  const g = raw.index ? raw.toNonIndexed() : raw.clone();
  if (!g.getAttribute('normal')) {
    g.computeVertexNormals();
  }
  const pos = g.getAttribute('position');
  if (!g.getAttribute('uv')) {
    const uvs = new Float32Array(pos.count * 2);
    g.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  }
  for (const attrName of Object.keys(g.attributes)) {
    if (attrName !== 'position' && attrName !== 'normal' && attrName !== 'uv') {
      g.deleteAttribute(attrName);
    }
  }
  raw.dispose();
  return g;
}

function mergeBucket(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  if (parts.length === 0) {
    return normalizeGeometry(new THREE.BoxGeometry(0.01, 0.01, 0.01));
  }
  const normalized = parts.map((p) => normalizeGeometry(p));
  const merged = mergeGeometries(normalized, false);
  for (const n of normalized) {
    n.dispose();
  }
  if (!merged) {
    return normalizeGeometry(new THREE.BoxGeometry(0.1, 0.1, 0.1));
  }
  return merged;
}

/**
 * Applies distortion-free triplanar box-projection UVs across every procedural box, cone,
 * cylinder, extruded fin, and faceted hull part so sci-fi armor panels & deck window rows
 * wrap cleanly at uniform aspect ratio across all warships!
 */
function applyTriplanarHullUVs(geo: THREE.BufferGeometry, tileScale: number): void {
  const pos = geo.getAttribute('position');
  const norm = geo.getAttribute('normal');
  if (!pos || !norm) return;

  const uvs = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const nx = Math.abs(norm.getX(i));
    const ny = Math.abs(norm.getY(i));
    const nz = Math.abs(norm.getZ(i));

    if (ny >= nx && ny >= nz) {
      // Dorsal / ventral deck faces
      uvs[i * 2] = x * tileScale;
      uvs[i * 2 + 1] = z * tileScale;
    } else if (nx >= ny && nx >= nz) {
      // Port / starboard hull flanks (horizontal rows along Z!)
      uvs[i * 2] = z * tileScale;
      uvs[i * 2 + 1] = y * tileScale;
    } else {
      // Prow / stern bulkheads
      uvs[i * 2] = x * tileScale;
      uvs[i * 2 + 1] = y * tileScale;
    }
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
}

function getTileScaleForKind(kind: ShipModelKind): number {
  switch (kind) {
    case 'drone':
      return 0.55;
    case 'striker':
      return 0.36;
    case 'gunship':
      return 0.25;
    case 'cruiser':
      return 0.18;
    case 'artillery':
      return 0.17;
    case 'battleship':
      return 0.135;
    case 'factory':
      return 0.125;
    case 'dreadnaught':
      return 0.105;
  }
}

function addPart(
  bucket: THREE.BufferGeometry[],
  geo: THREE.BufferGeometry,
  pos?: [number, number, number],
  rot?: [number, number, number],
  scale?: [number, number, number],
): void {
  const mat = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  if (rot) {
    q.setFromEuler(new THREE.Euler(rot[0], rot[1], rot[2], 'XYZ'));
  }
  const p = pos ? new THREE.Vector3(pos[0], pos[1], pos[2]) : new THREE.Vector3();
  const s = scale ? new THREE.Vector3(scale[0], scale[1], scale[2]) : new THREE.Vector3(1, 1, 1);
  mat.compose(p, q, s);
  geo.applyMatrix4(mat);
  bucket.push(geo);
}

/** Adds symmetrical +/-X mirrored geometry parts */
function addMirrored(
  bucket: THREE.BufferGeometry[],
  createGeo: () => THREE.BufferGeometry,
  pos: [number, number, number],
  rot?: [number, number, number],
  scale?: [number, number, number],
): void {
  addPart(bucket, createGeo(), [pos[0], pos[1], pos[2]], rot, scale);
  const mirrorRot: [number, number, number] | undefined = rot
    ? [rot[0], -rot[1], -rot[2]]
    : undefined;
  addPart(bucket, createGeo(), [-pos[0], pos[1], pos[2]], mirrorRot, scale);
}

/** Adds a detailed armored gun turret (barbette + housing + twin barrels) on dorsal or ventral hull */
function addGunTurret(
  c: PartCollector,
  pos: [number, number, number],
  scale: number,
  ventral = false,
): void {
  const sign = ventral ? -1 : 1;
  // Armored turret ring barbette
  addPart(
    c.secondary,
    new THREE.CylinderGeometry(0.42 * scale, 0.52 * scale, 0.22 * scale, 8),
    [pos[0], pos[1] + sign * 0.08 * scale, pos[2]],
  );
  // Turret armored housing
  addPart(
    c.primary,
    new THREE.BoxGeometry(0.66 * scale, 0.3 * scale, 0.78 * scale),
    [pos[0], pos[1] + sign * 0.28 * scale, pos[2] - 0.04 * scale],
  );
  // Twin gun barrels pointing forward (+Z)
  for (const bx of [-0.16 * scale, 0.16 * scale]) {
    addPart(
      c.secondary,
      new THREE.CylinderGeometry(0.065 * scale, 0.085 * scale, 1.15 * scale, 6),
      [pos[0] + bx, pos[1] + sign * 0.3 * scale, pos[2] + 0.68 * scale],
      [Math.PI / 2, 0, 0],
    );
  }
}

/** Adds a crisp sensor/communications mast spire for military warship scale */
function addSensorMast(
  c: PartCollector,
  pos: [number, number, number],
  height: number,
  ventral = false,
): void {
  const sign = ventral ? -1 : 1;
  addPart(
    c.secondary,
    new THREE.CylinderGeometry(0.045, 0.14, height, 6),
    [pos[0], pos[1] + sign * height * 0.5, pos[2]],
  );
  // Crossbar antenna array
  addPart(
    c.primary,
    new THREE.BoxGeometry(height * 0.42, 0.07, 0.08),
    [pos[0], pos[1] + sign * height * 0.72, pos[2]],
  );
  addPart(
    c.emissive,
    new THREE.OctahedronGeometry(0.11, 0),
    [pos[0], pos[1] + sign * (height + 0.06), pos[2]],
  );
}

/**
 * Adds a mechanically cowled rear engine nacelle nozzle + glowing core AND registers
 * the thruster mount for dynamic additive plasma plumes on Hero Ships!
 */
function addThrusterNozzle(
  c: PartCollector,
  pos: [number, number, number],
  radius: number,
  cowlingLen: number,
  plumeLen: number,
): void {
  // Outer armored exhaust cowling ring
  addPart(
    c.secondary,
    new THREE.CylinderGeometry(radius * 1.18, radius * 1.32, cowlingLen, 10),
    [pos[0], pos[1], pos[2] + cowlingLen * 0.32],
    [Math.PI / 2, 0, 0],
  );
  // Glowing plasma nozzle core
  addPart(
    c.emissive,
    new THREE.CylinderGeometry(radius * 0.88, radius * 0.72, cowlingLen * 0.55, 10),
    [pos[0], pos[1], pos[2] - cowlingLen * 0.08],
    [Math.PI / 2, 0, 0],
  );
  c.thrusters.push({
    pos: [pos[0], pos[1], pos[2] - cowlingLen * 0.25],
    radius: radius * 0.92,
    length: plumeLen,
  });
}

function addMirroredThrusterNozzle(
  c: PartCollector,
  pos: [number, number, number],
  radius: number,
  cowlingLen: number,
  plumeLen: number,
): void {
  addThrusterNozzle(c, [pos[0], pos[1], pos[2]], radius, cowlingLen, plumeLen);
  addThrusterNozzle(c, [-pos[0], pos[1], pos[2]], radius, cowlingLen, plumeLen);
}

function addMirroredWingNavLights(
  c: PartCollector,
  pos: [number, number, number],
  size: number,
): void {
  // Port (-X) red, Starboard (+X) green
  c.navLights.push({ pos: [-Math.abs(pos[0]), pos[1], pos[2]], kind: 'port', size });
  c.navLights.push({ pos: [Math.abs(pos[0]), pos[1], pos[2]], kind: 'starboard', size });
}

/**
 * Builds a sleek Vaelori metallic gold & ivory structural armor arch/collar anchored to the hull
 * with ONLY a razor-thin recessed cyan energy inlay strip (replaces toy-like pure-emissive halo donuts!).
 */
function addVaeloriArmorArch(
  c: PartCollector,
  pos: [number, number, number],
  radius: number,
  thickness: number,
  rot?: [number, number, number],
): void {
  // Primary gilded outer structural collar arch
  addPart(
    c.primary,
    new THREE.TorusGeometry(radius, thickness, 8, 28),
    pos,
    rot,
    [1.08, 0.88, 1.0],
  );
  // Ivory inner armored bevel frame
  addPart(
    c.secondary,
    new THREE.TorusGeometry(radius - thickness * 0.72, thickness * 0.56, 6, 24),
    pos,
    rot,
    [1.06, 0.86, 1.0],
  );
  // Lateral armored pylon struts anchoring the arch cleanly into the hull
  addMirrored(
    c.secondary,
    () => new THREE.BoxGeometry(radius * 0.52, thickness * 1.4, thickness * 2.1),
    [pos[0] + radius * 0.78, pos[1], pos[2]],
  );
  // Razor-thin recessed cyan energy conduit tucked inside the armored collar
  addPart(
    c.emissive,
    new THREE.TorusGeometry(radius - thickness * 0.96, Math.max(0.035, thickness * 0.16), 6, 24),
    pos,
    rot,
    [1.05, 0.85, 1.0],
  );
}

function createExtrudedFin(
  points: [number, number][],
  depth: number,
  bevel = 0.06,
): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i++) {
    shape.lineTo(points[i][0], points[i][1]);
  }
  shape.closePath();
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: bevel > 0,
    bevelThickness: bevel,
    bevelSize: bevel * 0.8,
    bevelSegments: 1,
    steps: 1,
  });
  geo.center();
  return geo;
}

// ============================================================================
// Procedural Warship Builders (All 3 Factions x 7 Hulls + Drone)
// All models face +Z (nose forward), +Y dorsal, +/-X wingspan.
// ============================================================================

function buildShipParts(faction: FactionId, kind: ShipModelKind): PartCollector {
  const c: PartCollector = {
    primary: [],
    secondary: [],
    emissive: [],
    thrusters: [],
    navLights: [],
  };

  if (faction === 'vaelori') {
    buildVaeloriShip(c, kind);
  } else if (faction === 'ironclad') {
    buildIroncladShip(c, kind);
  } else {
    buildKlyxShip(c, kind);
  }

  return c;
}

function buildVaeloriShip(c: PartCollector, kind: ShipModelKind): void {
  switch (kind) {
    case 'drone': {
      // Sleek golden dart with glowing cyan crystal core & engine trail cone
      addPart(c.primary, new THREE.ConeGeometry(0.32, 1.5, 4), [0, 0, 0.18], [Math.PI / 2, Math.PI / 4, 0]);
      addMirrored(
        c.secondary,
        () => new THREE.BoxGeometry(0.58, 0.08, 0.78),
        [0.44, 0, -0.22],
        [0, -0.38, -0.14],
      );
      addPart(c.secondary, new THREE.BoxGeometry(0.08, 0.28, 0.5), [0, 0.14, -0.32]);
      addPart(c.emissive, new THREE.OctahedronGeometry(0.16, 0), [0, 0.05, -0.22]);
      addPart(c.emissive, new THREE.ConeGeometry(0.15, 0.5, 6), [0, 0, -0.72], [-Math.PI / 2, 0, 0]);
      break;
    }

    case 'striker': {
      // Swept crescent starfighter with needle prow, twin wingtip cannons & recessed cyan wing strips
      addPart(c.primary, new THREE.ConeGeometry(0.54, 3.4, 6), [0, 0, 0.6], [Math.PI / 2, 0, 0]);
      addPart(c.secondary, new THREE.CylinderGeometry(0.44, 0.64, 1.65, 6), [0, 0.06, -0.58], [Math.PI / 2, 0, 0]);
      // Swept forward crescent blades
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, -0.85],
              [2.05, 0.72],
              [1.82, 1.32],
              [0.35, 0.45],
              [0, 0.1],
            ],
            0.14,
            0.03,
          ),
        [1.08, 0, 0.05],
        [Math.PI / 2, 0, 0],
      );
      addMirrored(
        c.secondary,
        () => new THREE.BoxGeometry(0.22, 0.34, 1.62),
        [0.84, 0.08, -0.25],
        [0, 0.12, 0],
      );
      // Dorsal stabilizer & wingtip micro-blasters
      addPart(c.primary, new THREE.BoxGeometry(0.1, 0.48, 1.25), [0, 0.38, -0.72]);
      addMirrored(c.secondary, () => new THREE.CylinderGeometry(0.04, 0.06, 0.85, 6), [1.95, 0, 0.92], [Math.PI / 2, 0, 0]);
      // Canopy + twin engine glow + slim cyan wing inlays
      addPart(c.emissive, new THREE.OctahedronGeometry(0.26, 0), [0, 0.27, 0.18], [0, 0, 0], [0.7, 0.48, 1.65]);
      addMirrored(c.emissive, () => new THREE.BoxGeometry(0.05, 0.06, 1.15), [1.36, 0.05, 0.28], [0, -0.45, 0]);
      addMirrored(c.emissive, () => new THREE.ConeGeometry(0.18, 0.64, 8), [0.38, 0, -1.65], [-Math.PI / 2, 0, 0]);
      break;
    }

    case 'gunship': {
      // Twin-hull catamaran corvette with armored dorsal turret, gilded forward collar arch & swept fins
      addMirrored(c.primary, () => new THREE.ConeGeometry(0.68, 4.8, 6), [1.28, 0, 0.9], [Math.PI / 2, 0, 0]);
      addMirrored(c.secondary, () => new THREE.BoxGeometry(0.98, 0.66, 3.05), [1.28, 0.05, -0.88]);
      addPart(c.secondary, new THREE.BoxGeometry(2.75, 0.48, 2.05), [0, 0.16, -0.42]);
      addPart(c.primary, new THREE.ConeGeometry(0.72, 2.35, 5), [0, 0.44, 0.42], [Math.PI / 2, 0, 0]);
      // Swept outer wings + ventral keel fin
      addMirrored(
        c.primary,
        () => new THREE.BoxGeometry(1.65, 0.16, 1.85),
        [2.38, 0.18, -0.82],
        [0, -0.35, 0.22],
      );
      addPart(c.primary, new THREE.BoxGeometry(0.18, 0.72, 2.1), [0, -0.42, -0.65]);
      // Dorsal dual turret
      addGunTurret(c, [0, 0.48, -0.85], 0.82, false);
      // Armored gold/ivory focus collar with slim recessed cyan core
      addVaeloriArmorArch(c, [0, 0.05, 1.12], 0.64, 0.14);
      addPart(c.emissive, new THREE.OctahedronGeometry(0.3, 1), [0, 0.06, 0.95]);
      addMirroredThrusterNozzle(c, [1.28, 0, -2.52], 0.4, 0.65, 2.6);
      addMirroredWingNavLights(c, [3.15, 0.35, -1.1], 0.55);
      break;
    }

    case 'cruiser': {
      // Gilded spear-hull cruiser with curved wing arcs, armored structural collar, cathedral bridge & turrets
      addPart(c.primary, new THREE.ConeGeometry(1.58, 9.2, 6), [0, 0, 2.1], [Math.PI / 2, 0, 0]);
      addPart(c.secondary, new THREE.CylinderGeometry(1.4, 1.82, 5.6, 6), [0, 0.12, -2.15], [Math.PI / 2, 0, 0]);
      addPart(c.secondary, new THREE.BoxGeometry(2.2, 0.95, 5.2), [0, 0.35, 0.4]);
      // Graceful curved flank nacelles
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, -2.6],
              [3.4, -0.6],
              [3.8, 1.9],
              [2.7, 2.75],
              [1.25, 0.55],
              [0, 0.85],
            ],
            0.38,
            0.06,
          ),
        [2.4, 0, -0.75],
        [Math.PI / 2, 0, 0],
      );
      // Outrigger armored engine nacelles on wings
      addMirrored(c.secondary, () => new THREE.CylinderGeometry(0.45, 0.56, 3.6, 8), [2.95, 0.02, -2.6], [Math.PI / 2, 0, 0]);
      // Dorsal gilded cathedral command bridge + sensor mast + ventral keel fin
      addPart(c.secondary, new THREE.BoxGeometry(1.35, 1.05, 3.2), [0, 1.35, -1.65]);
      addPart(c.primary, new THREE.ConeGeometry(0.88, 3.2, 5), [0, 2.1, -2.1], [-0.24, 0, 0]);
      addPart(c.primary, new THREE.BoxGeometry(0.32, 1.7, 4.0), [0, -0.95, -1.4]);
      addSensorMast(c, [0, 2.8, -2.4], 1.45);
      // Armored structural mid-hull arch collar (gold/ivory with slim recessed cyan strip)
      addVaeloriArmorArch(c, [0, 0.1, -1.4], 1.82, 0.24);
      // Dorsal & ventral turrets
      addGunTurret(c, [0, 1.05, 1.45], 1.0, false);
      addGunTurret(c, [0, -0.82, 1.2], 0.92, true);
      // Bridge slit + recessed keel core + hairline wing conduits + engine triad
      addPart(c.emissive, new THREE.BoxGeometry(0.88, 0.18, 0.2), [0, 1.65, -0.02]);
      addPart(c.emissive, new THREE.OctahedronGeometry(0.52, 0), [0, -0.45, 0.65], [0, 0, 0], [0.65, 0.5, 1.8]);
      addMirrored(c.emissive, () => new THREE.BoxGeometry(0.09, 0.12, 3.1), [2.55, 0.14, -0.55], [0, -0.18, 0]);
      addThrusterNozzle(c, [0, 0, -5.05], 0.78, 0.9, 4.4);
      addMirroredThrusterNozzle(c, [1.38, 0, -4.85], 0.48, 0.8, 3.3);
      addMirroredThrusterNozzle(c, [2.95, 0.02, -4.45], 0.36, 0.7, 2.7);
      addMirroredWingNavLights(c, [4.25, 0.22, 0.4], 0.65);
      c.navLights.push({ pos: [0, 4.35, -2.4], kind: 'beacon', size: 0.55 });
      break;
    }

    case 'artillery': {
      // Ultra-long tuning-fork lance spire with armored gold/ivory accelerator collars & bridge tower
      addMirrored(c.primary, () => new THREE.BoxGeometry(0.68, 0.78, 11.2), [1.14, 0, 1.25]);
      addMirrored(c.secondary, () => new THREE.ConeGeometry(0.52, 3.2, 4), [1.14, 0, 7.9], [Math.PI / 2, Math.PI / 4, 0]);
      // Side armored capacitor ribs along lance tines
      for (const zOff of [4.8, 2.2, -0.4]) {
        addMirrored(c.secondary, () => new THREE.BoxGeometry(0.95, 0.42, 0.9), [1.45, 0, zOff]);
      }
      // Rear generator hull + command bridge + sensor mast
      addPart(c.secondary, new THREE.CylinderGeometry(1.65, 2.0, 4.8, 8), [0, 0, -3.55], [Math.PI / 2, 0, 0]);
      addPart(c.primary, new THREE.BoxGeometry(1.4, 1.15, 2.9), [0, 1.45, -3.4]);
      addSensorMast(c, [0, 2.05, -4.1], 1.5);
      addMirrored(c.primary, () => new THREE.BoxGeometry(2.85, 0.24, 3.1), [2.5, 0.22, -3.6], [0, -0.3, 0.18]);
      addMirrored(c.secondary, () => new THREE.BoxGeometry(2.1, 0.2, 2.4), [2.1, -0.5, -3.8], [0, -0.25, -0.25]);
      addGunTurret(c, [0, -1.35, -2.8], 0.9, true);
      // Armored metallic accelerator collars with slim recessed cyan energy rails
      addVaeloriArmorArch(c, [0, 0, 4.9], 1.18, 0.2);
      addVaeloriArmorArch(c, [0, 0, 1.8], 1.34, 0.22);
      addVaeloriArmorArch(c, [0, 0, -1.1], 1.48, 0.24);
      addPart(c.emissive, new THREE.CylinderGeometry(0.14, 0.14, 10.6, 8), [0, 0, 1.7], [Math.PI / 2, 0, 0]);
      addPart(c.emissive, new THREE.BoxGeometry(0.92, 0.18, 0.2), [0, 1.65, -1.92]);
      addThrusterNozzle(c, [0, 0, -6.05], 0.95, 1.0, 4.8);
      addMirroredThrusterNozzle(c, [1.75, 0.12, -5.55], 0.45, 0.75, 3.2);
      addMirroredWingNavLights(c, [3.85, 0.55, -4.2], 0.65);
      c.navLights.push({ pos: [0, 3.65, -4.1], kind: 'beacon', size: 0.55 });
      break;
    }

    case 'battleship': {
      // Majestic multi-tiered cathedral vessel with triple swept crescent wings, armored hull arch & dual prows
      addPart(c.secondary, new THREE.CylinderGeometry(2.3, 3.05, 11.8, 8), [0, 0, -1.4], [Math.PI / 2, 0, 0]);
      addMirrored(c.primary, () => new THREE.ConeGeometry(1.45, 9.6, 6), [1.72, 0, 5.4], [Math.PI / 2, 0, 0]);
      addPart(c.primary, new THREE.BoxGeometry(3.6, 1.5, 8.4), [0, 0.38, 0.8]);
      addPart(c.secondary, new THREE.BoxGeometry(2.8, 1.25, 9.2), [0, -0.55, 0.2]);
      // Swept crescent main wings + wingtip engine nacelles
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, -4.6],
              [6.0, -1.6],
              [6.7, 2.5],
              [5.1, 4.4],
              [2.7, 1.25],
              [0, 1.65],
            ],
            0.58,
            0.09,
          ),
        [4.25, 0, -0.8],
        [Math.PI / 2, 0, 0],
      );
      addMirrored(c.secondary, () => new THREE.CylinderGeometry(0.72, 0.9, 5.4, 8), [5.1, -0.1, -3.4], [Math.PI / 2, 0, 0]);
      // Secondary dorsal & ventral stabilizer fins
      addMirrored(c.secondary, () => new THREE.BoxGeometry(4.0, 0.32, 4.5), [3.8, 1.5, -3.3], [0, -0.25, 0.32]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(3.2, 0.26, 3.6), [3.2, -1.35, -3.0], [0, -0.22, -0.3]);
      // Armored dorsal citadel command superstructure + twin sensor masts
      addPart(c.secondary, new THREE.BoxGeometry(2.2, 1.8, 5.8), [0, 1.85, -1.9]);
      addPart(c.primary, new THREE.BoxGeometry(1.6, 1.35, 3.6), [0, 2.95, -2.5]);
      addPart(c.secondary, new THREE.ConeGeometry(1.45, 4.6, 6), [0, 4.2, -3.1], [-0.18, 0, 0]);
      addSensorMast(c, [0.55, 4.2, -3.6], 2.2);
      addSensorMast(c, [-0.55, 4.2, -3.6], 2.2);
      // Sleek gilded/ivory armored forward arch collar
      addVaeloriArmorArch(c, [0, 0.2, 2.0], 2.85, 0.36);
      // Dorsal & ventral turret batteries
      addGunTurret(c, [0, 1.25, 3.2], 1.25, false);
      addGunTurret(c, [1.75, 1.05, 1.6], 1.0, false);
      addGunTurret(c, [-1.75, 1.05, 1.6], 1.0, false);
      addGunTurret(c, [0, -1.2, 2.2], 1.15, true);
      addGunTurret(c, [0, -1.45, -1.8], 1.15, true);
      // Armored forward reactor housing + slim recessed cyan conduits + engines
      addPart(c.primary, new THREE.OctahedronGeometry(1.55, 1), [0, 0.15, 3.7], [0, 0, 0], [1.0, 0.85, 1.15]);
      addPart(c.emissive, new THREE.OctahedronGeometry(0.88, 1), [0, 0.15, 4.15]);
      addPart(c.emissive, new THREE.BoxGeometry(1.4, 0.24, 0.22), [0, 3.1, -0.68]);
      addMirrored(c.emissive, () => new THREE.BoxGeometry(0.14, 0.18, 6.4), [4.65, 0.26, -0.6], [0, -0.15, 0]);
      addThrusterNozzle(c, [0, 0, -7.5], 1.28, 1.35, 6.8);
      addMirroredThrusterNozzle(c, [2.45, 0, -7.1], 0.8, 1.15, 5.2);
      addMirroredThrusterNozzle(c, [5.1, -0.1, -6.2], 0.62, 0.95, 4.4);
      addMirroredWingNavLights(c, [7.6, 0.35, 0.8], 0.9);
      c.navLights.push({ pos: [0, 6.5, -3.4], kind: 'beacon', size: 0.78 });
      break;
    }

    case 'dreadnaught': {
      // Awe-inspiring Vaelori Solar Titan: gilded twin-prow monolith + armored gold/ivory structural arches + broadside decks
      addPart(c.secondary, new THREE.CylinderGeometry(3.35, 4.5, 17.6, 8), [0, 0, -2.5], [Math.PI / 2, 0, 0]);
      addMirrored(c.primary, () => new THREE.ConeGeometry(2.3, 15.0, 6), [2.85, 0, 8.2], [Math.PI / 2, 0, 0]);
      addMirrored(c.secondary, () => new THREE.BoxGeometry(2.05, 2.35, 12.2), [2.8, 0.15, 1.6]);
      addPart(c.secondary, new THREE.BoxGeometry(4.4, 2.2, 14.0), [0, -0.65, -0.4]);
      // Giant swept solar-sail wings + massive wing nacelles
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, -6.8],
              [9.8, -2.6],
              [10.8, 3.6],
              [8.2, 6.6],
              [4.4, 1.9],
              [0, 2.5],
            ],
            0.9,
            0.14,
          ),
        [6.6, 0, -1.2],
        [Math.PI / 2, 0, 0],
      );
      addMirrored(c.secondary, () => new THREE.CylinderGeometry(1.05, 1.35, 8.4, 8), [7.2, 0.15, -4.6], [Math.PI / 2, 0, 0]);
      // Upper & lower sweeping armored vane fins
      addMirrored(c.secondary, () => new THREE.BoxGeometry(7.6, 0.52, 6.5), [6.0, 2.65, -4.6], [0, -0.22, 0.34]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(6.0, 0.45, 5.1), [5.1, -2.2, -4.1], [0, -0.22, -0.3]);
      // Towering multi-tier golden command cathedral spire + dual sensor masts
      addPart(c.secondary, new THREE.BoxGeometry(3.2, 2.6, 9.6), [0, 2.75, -3.1]);
      addPart(c.primary, new THREE.BoxGeometry(2.4, 2.1, 6.2), [0, 4.4, -3.9]);
      addPart(c.primary, new THREE.ConeGeometry(2.2, 7.8, 6), [0, 6.4, -4.4], [-0.14, 0, 0]);
      addSensorMast(c, [0.95, 6.4, -4.8], 3.2);
      addSensorMast(c, [-0.95, 6.4, -4.8], 3.2);
      addSensorMast(c, [0, -2.5, -2.0], 2.8, true);
      // Heavy dorsal & ventral turret broadsides
      addGunTurret(c, [2.8, 1.45, 5.2], 1.45, false);
      addGunTurret(c, [-2.8, 1.45, 5.2], 1.45, false);
      addGunTurret(c, [2.8, 1.45, 0.8], 1.45, false);
      addGunTurret(c, [-2.8, 1.45, 0.8], 1.45, false);
      addGunTurret(c, [0, -1.9, 4.0], 1.5, true);
      addGunTurret(c, [0, -2.2, -2.8], 1.5, true);
      // Sleek gilded/ivory armored structural hull arches with razor-thin recessed cyan inlay strips
      addVaeloriArmorArch(c, [0, 0.2, 4.3], 4.65, 0.52);
      addVaeloriArmorArch(c, [0, 0.25, -1.2], 5.45, 0.48, [0.16, 0, 0]);
      // Armored forward singularity housing + recessed cyan core + bridge visor + slim wing strips
      addPart(c.primary, new THREE.OctahedronGeometry(2.35, 1), [0, 0.2, 5.2], [0, 0, 0], [1.0, 0.82, 1.2]);
      addPart(c.emissive, new THREE.OctahedronGeometry(1.25, 1), [0, 0.2, 5.8]);
      addPart(c.emissive, new THREE.BoxGeometry(2.05, 0.32, 0.28), [0, 4.65, -0.78]);
      addMirrored(c.emissive, () => new THREE.BoxGeometry(0.18, 0.22, 10.8), [7.0, 0.42, -0.8], [0, -0.14, 0]);
      // Massive 5-nozzle engine bank
      addThrusterNozzle(c, [0, 0, -11.7], 2.0, 1.9, 10.5);
      addMirroredThrusterNozzle(c, [3.75, 0, -11.1], 1.32, 1.6, 8.0);
      addMirroredThrusterNozzle(c, [7.2, 0.15, -8.9], 0.92, 1.35, 6.2);
      addMirroredWingNavLights(c, [12.0, 0.45, 1.6], 1.25);
      c.navLights.push({ pos: [0, 10.4, -4.6], kind: 'beacon', size: 1.05 });
      break;
    }

    case 'factory': {
      // Gilded astral ring-carrier with central launch aperture, armored aperture rim & defense turrets
      addPart(c.primary, new THREE.TorusGeometry(5.8, 1.2, 10, 28), [0, 0, 0.5], [Math.PI / 2, 0, 0]);
      addPart(c.secondary, new THREE.TorusGeometry(4.3, 0.68, 8, 24), [0, 0.88, 0.5], [Math.PI / 2, 0, 0]);
      addPart(c.primary, new THREE.BoxGeometry(3.4, 1.95, 14.0), [0, 0, -0.5]);
      addMirrored(c.secondary, () => new THREE.ConeGeometry(1.38, 6.5, 6), [4.75, 0, 2.5], [Math.PI / 2, 0, 0]);
      addPart(c.secondary, new THREE.BoxGeometry(2.4, 1.85, 4.4), [0, 1.85, -3.2]);
      addSensorMast(c, [0, 2.8, -3.8], 2.4);
      addGunTurret(c, [4.6, 0.95, 0.5], 1.1, false);
      addGunTurret(c, [-4.6, 0.95, 0.5], 1.1, false);
      addPart(c.emissive, new THREE.BoxGeometry(1.75, 0.28, 0.24), [0, 2.0, -0.98]);
      // Thin recessed aperture launch-bay energy ring + inner core
      addPart(c.secondary, new THREE.TorusGeometry(3.45, 0.34, 8, 24), [0, 0, 0.5], [Math.PI / 2, 0, 0]);
      addPart(c.emissive, new THREE.TorusGeometry(3.15, 0.11, 8, 24), [0, 0, 0.5], [Math.PI / 2, 0, 0]);
      addPart(c.emissive, new THREE.OctahedronGeometry(1.25, 1), [0, 0, 0.5]);
      addMirroredThrusterNozzle(c, [2.45, 0, -7.55], 1.05, 1.35, 6.4);
      addThrusterNozzle(c, [0, 0, -7.7], 1.2, 1.4, 7.2);
      addMirroredWingNavLights(c, [6.9, 0.25, 0.5], 1.0);
      c.navLights.push({ pos: [0, 5.3, -3.8], kind: 'beacon', size: 0.85 });
      break;
    }
  }
}

function buildIroncladShip(c: PartCollector, kind: ShipModelKind): void {
  switch (kind) {
    case 'drone': {
      // Stubby armored micro-gun-pod with twin autocannons & fiery amber thrusters
      addPart(c.secondary, new THREE.BoxGeometry(0.68, 0.36, 1.18), [0, 0, 0]);
      addPart(c.primary, new THREE.BoxGeometry(1.12, 0.22, 0.58), [0, 0, -0.15]);
      addMirrored(c.primary, () => new THREE.CylinderGeometry(0.06, 0.06, 0.68, 6), [0.24, 0, 0.64], [Math.PI / 2, 0, 0]);
      addMirrored(c.emissive, () => new THREE.ConeGeometry(0.14, 0.42, 6), [0.22, 0, -0.78], [-Math.PI / 2, 0, 0]);
      break;
    }

    case 'striker': {
      // Rugged angular twin-boom heavy interceptor with armored cockpit, intake scoops & stub wings
      addPart(c.secondary, new THREE.BoxGeometry(0.98, 0.58, 2.95), [0, 0, 0.1]);
      addPart(c.primary, new THREE.BoxGeometry(1.3, 0.38, 1.5), [0, 0.19, -0.25]);
      addPart(c.secondary, new THREE.CylinderGeometry(0.22, 0.68, 1.32, 4), [0, -0.02, 1.8], [Math.PI / 2, Math.PI / 4, 0]);
      // Angular stub wings + gun booms + twin dorsal tailfins
      addMirrored(c.primary, () => new THREE.BoxGeometry(1.42, 0.18, 1.2), [1.18, -0.04, -0.2], [0, -0.22, -0.08]);
      addMirrored(c.secondary, () => new THREE.BoxGeometry(0.3, 0.38, 2.25), [1.68, 0, 0.25]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(0.1, 0.42, 0.95), [0.75, 0.36, -0.95], [0, 0, -0.18]);
      addMirrored(c.primary, () => new THREE.CylinderGeometry(0.08, 0.08, 1.08, 6), [1.68, 0, 1.5], [Math.PI / 2, 0, 0]);
      // Cockpit amber visor & fiery twin thruster cones
      addPart(c.emissive, new THREE.BoxGeometry(0.56, 0.22, 0.74), [0, 0.39, 0.36]);
      addMirrored(c.emissive, () => new THREE.ConeGeometry(0.24, 0.65, 8), [0.38, 0, -1.72], [-Math.PI / 2, 0, 0]);
      break;
    }

    case 'gunship': {
      // Chunky armored flak corvette with quad turret sponsons, dorsal/ventral flak turrets & heavy nacelles
      addPart(c.secondary, new THREE.BoxGeometry(2.38, 1.2, 4.75), [0, 0, 0]);
      addPart(c.primary, new THREE.BoxGeometry(2.72, 0.68, 2.7), [0, 0.36, -0.35]);
      addPart(c.primary, new THREE.BoxGeometry(2.08, 0.94, 1.12), [0, -0.05, 2.52]);
      // Side flak sponsons with twin barrels
      addMirrored(c.secondary, () => new THREE.BoxGeometry(1.2, 0.78, 2.75), [1.9, 0, -0.3]);
      addMirrored(c.primary, () => new THREE.CylinderGeometry(0.14, 0.16, 1.9, 6), [2.15, 0.16, 1.35], [Math.PI / 2, 0, 0]);
      addMirrored(c.primary, () => new THREE.CylinderGeometry(0.14, 0.16, 1.9, 6), [1.72, 0.16, 1.35], [Math.PI / 2, 0, 0]);
      // Dorsal bridge + dorsal turret + sensor stub
      addPart(c.secondary, new THREE.BoxGeometry(1.22, 0.68, 1.45), [0, 0.95, -0.78]);
      addGunTurret(c, [0, 0.72, 1.15], 0.85, false);
      addSensorMast(c, [0, 1.3, -1.1], 0.95);
      addPart(c.emissive, new THREE.BoxGeometry(0.98, 0.22, 0.2), [0, 0.98, -0.02]);
      addMirroredThrusterNozzle(c, [0.7, 0, -2.55], 0.42, 0.62, 2.7);
      addMirroredThrusterNozzle(c, [1.9, 0, -1.85], 0.34, 0.55, 2.2);
      addMirroredWingNavLights(c, [2.6, 0.25, -0.2], 0.52);
      break;
    }

    case 'cruiser': {
      // Industrial hammerhead cruiser with armored prow ram, tiered command tower, sensor mast & broadside batteries
      addPart(c.secondary, new THREE.BoxGeometry(3.3, 1.92, 9.8), [0, 0, -0.2]);
      // Hammerhead armored prow
      addPart(c.primary, new THREE.BoxGeometry(5.25, 1.62, 2.48), [0, 0, 4.4]);
      addPart(c.secondary, new THREE.BoxGeometry(4.5, 1.98, 1.55), [0, 0, 3.28]);
      // Side armored engine/weapon blisters + lower armored keel
      addMirrored(c.primary, () => new THREE.BoxGeometry(1.42, 1.3, 5.6), [2.32, 0, -1.5]);
      addMirrored(c.secondary, () => new THREE.BoxGeometry(1.15, 0.98, 3.35), [2.58, 0, -3.55]);
      addPart(c.primary, new THREE.BoxGeometry(1.6, 0.7, 7.6), [0, -1.18, 0.1]);
      // Tiered armored command tower + sensor mast
      addPart(c.secondary, new THREE.BoxGeometry(1.85, 1.48, 3.0), [0, 1.5, -1.85]);
      addPart(c.primary, new THREE.BoxGeometry(1.38, 0.82, 1.85), [0, 2.35, -2.05]);
      addSensorMast(c, [0, 2.75, -2.55], 1.55);
      // Dorsal & ventral turrets
      addGunTurret(c, [0, 1.02, 1.65], 1.15, false);
      addGunTurret(c, [0, 1.02, 3.95], 1.0, false);
      addGunTurret(c, [0, -1.42, 1.8], 1.05, true);
      // Emissive bridge window + furnace vents + quad cowled rear thrusters
      addPart(c.emissive, new THREE.BoxGeometry(1.16, 0.24, 0.22), [0, 2.38, -1.1]);
      addMirrored(c.emissive, () => new THREE.BoxGeometry(0.16, 0.38, 2.9), [3.05, 0.1, -1.5]);
      addMirroredThrusterNozzle(c, [0.98, 0.26, -5.35], 0.64, 0.82, 4.2);
      addMirroredThrusterNozzle(c, [2.42, -0.1, -5.3], 0.5, 0.78, 3.5);
      addMirroredWingNavLights(c, [2.85, 0.45, 4.4], 0.65);
      c.navLights.push({ pos: [0, 4.4, -2.55], kind: 'beacon', size: 0.55 });
      break;
    }

    case 'artillery': {
      // Massive twin-railgun siege frigate — two gigantic cantilevered barrels, armored bracing & target-lock mast
      addPart(c.secondary, new THREE.BoxGeometry(3.5, 2.2, 5.4), [0, 0, -3.25]);
      addPart(c.primary, new THREE.BoxGeometry(4.6, 1.48, 3.4), [0, 0.2, -3.45]);
      addPart(c.secondary, new THREE.BoxGeometry(1.8, 1.15, 2.4), [0, 1.45, -3.35]);
      addSensorMast(c, [0.45, 2.05, -3.95], 1.65);
      addSensorMast(c, [-0.45, 2.05, -3.95], 1.25);
      // Twin cantilevered heavy rail barrels + recoil fins
      addMirrored(c.secondary, () => new THREE.BoxGeometry(0.96, 1.1, 11.2), [1.28, 0.1, 2.5]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(1.18, 0.44, 8.9), [1.28, 0.68, 2.0]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(1.25, 0.28, 2.6), [2.5, -0.35, -3.6], [0, -0.2, -0.25]);
      // Cross-bracing clamps along the rail barrels
      addPart(c.primary, new THREE.BoxGeometry(3.2, 0.58, 0.9), [0, 0.1, 1.2]);
      addPart(c.primary, new THREE.BoxGeometry(3.2, 0.58, 0.9), [0, 0.1, 4.8]);
      addGunTurret(c, [0, -1.15, -2.6], 0.95, true);
      // Glowing amber-orange capacitor coils + bridge visor + heavy recoil thrusters
      addMirrored(c.emissive, () => new THREE.BoxGeometry(0.24, 0.3, 8.7), [1.28, 0.1, 3.1]);
      addPart(c.emissive, new THREE.BoxGeometry(1.25, 0.28, 0.25), [0, 1.52, -2.12]);
      addMirroredThrusterNozzle(c, [1.18, 0, -6.2], 0.84, 0.95, 4.9);
      addMirroredWingNavLights(c, [2.45, 0.35, -3.5], 0.65);
      c.navLights.push({ pos: [0.45, 3.8, -3.95], kind: 'beacon', size: 0.55 });
      break;
    }

    case 'battleship': {
      // Colossal armored fortress hull with stepped superstructure, broadside casemates & triple dorsal + dual ventral turrets
      addPart(c.secondary, new THREE.BoxGeometry(5.8, 3.1, 15.0), [0, 0, -0.4]);
      addPart(c.primary, new THREE.BoxGeometry(6.8, 1.98, 9.8), [0, 0.15, 0.2]);
      // Heavy sloped prow ram armor
      addPart(c.secondary, new THREE.CylinderGeometry(2.15, 3.9, 4.4, 4), [0, 0, 8.4], [Math.PI / 2, Math.PI / 4, 0]);
      addPart(c.primary, new THREE.BoxGeometry(3.2, 1.2, 10.6), [0, -1.8, 0.5]);
      // Side armored bastion pods + stabilizer fins
      addMirrored(c.primary, () => new THREE.BoxGeometry(2.5, 2.3, 9.2), [4.2, -0.1, -1.8]);
      addMirrored(c.secondary, () => new THREE.BoxGeometry(2.0, 1.65, 5.4), [4.65, 0.1, -4.3]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(2.2, 0.35, 3.8), [5.8, -0.5, -4.6], [0, -0.22, -0.24]);
      // Stepped fortress command superstructure + armored bridge brow + dual sensor masts
      addPart(c.secondary, new THREE.BoxGeometry(3.2, 2.6, 5.1), [0, 2.5, -3.2]);
      addPart(c.primary, new THREE.BoxGeometry(2.4, 1.5, 2.9), [0, 4.05, -3.6]);
      addPart(c.secondary, new THREE.BoxGeometry(2.75, 0.35, 1.4), [0, 4.65, -2.9]);
      addSensorMast(c, [0.75, 4.8, -4.2], 2.25);
      addSensorMast(c, [-0.75, 4.8, -4.2], 2.25);
      // Triple dorsal turret batteries + dual ventral heavy turrets
      for (const zOff of [4.6, 1.6, -0.8]) {
        addGunTurret(c, [0, 1.68, zOff], 1.45, false);
      }
      addGunTurret(c, [0, -2.2, 3.4], 1.35, true);
      addGunTurret(c, [0, -2.2, -1.4], 1.35, true);
      // Glowing bridge slit, heat radiators, and 6-nozzle cowled engine bank
      addPart(c.emissive, new THREE.BoxGeometry(2.05, 0.36, 0.25), [0, 4.12, -2.12]);
      addMirrored(c.emissive, () => new THREE.BoxGeometry(0.24, 0.58, 5.8), [5.5, 0.1, -1.8]);
      for (const xOff of [-1.85, 0, 1.85]) {
        addThrusterNozzle(c, [xOff, 0.5, -8.1], 0.76, 1.05, 5.6);
        addThrusterNozzle(c, [xOff, -0.68, -8.1], 0.7, 1.05, 5.4);
      }
      addMirroredWingNavLights(c, [6.7, -0.4, -4.4], 0.85);
      c.navLights.push({ pos: [0.75, 7.15, -4.2], kind: 'beacon', size: 0.78 });
      break;
    }

    case 'dreadnaught': {
      // Supreme Ironclad Fortress Titan: wedge-armored juggernaut with spinal super-railgun trough, citadel & 8 thrusters
      addPart(c.secondary, new THREE.BoxGeometry(8.9, 4.6, 21.6), [0, 0, -1.5]);
      // Twin massive forward armored prow blades flanking central spinal super-railgun channel
      addMirrored(c.primary, () => new THREE.BoxGeometry(3.55, 3.55, 15.0), [3.2, 0, 7.4]);
      addMirrored(c.secondary, () => new THREE.CylinderGeometry(1.25, 2.6, 4.8, 4), [3.2, 0, 16.4], [Math.PI / 2, Math.PI / 4, 0]);
      // Massive side wing-bastions + armor fins
      addMirrored(c.secondary, () => new THREE.BoxGeometry(5.0, 3.35, 14.0), [6.6, -0.2, -2.5]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(6.0, 2.1, 10.0), [7.4, 0.1, -3.4]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(3.4, 0.55, 6.2), [10.6, -0.65, -5.0], [0, -0.25, -0.22]);
      // Towering armored citadel + multi-antenna command mast
      addPart(c.secondary, new THREE.BoxGeometry(4.8, 4.0, 8.0), [0, 3.85, -4.8]);
      addPart(c.primary, new THREE.BoxGeometry(3.6, 2.35, 4.9), [0, 6.0, -5.4]);
      addPart(c.secondary, new THREE.BoxGeometry(4.2, 0.55, 2.2), [0, 7.0, -4.4]);
      addSensorMast(c, [1.25, 7.2, -6.2], 3.3);
      addSensorMast(c, [-1.25, 7.2, -6.2], 3.3);
      addSensorMast(c, [0, -2.5, -2.5], 2.8, true);
      // Heavy dorsal & ventral turret batteries on bastions & keel
      addGunTurret(c, [6.9, 1.65, 1.0], 1.75, false);
      addGunTurret(c, [-6.9, 1.65, 1.0], 1.75, false);
      addGunTurret(c, [6.9, 1.65, -4.4], 1.75, false);
      addGunTurret(c, [-6.9, 1.65, -4.4], 1.75, false);
      addGunTurret(c, [3.2, 1.85, 8.2], 1.5, false);
      addGunTurret(c, [-3.2, 1.85, 8.2], 1.5, false);
      addGunTurret(c, [0, -2.4, 4.6], 1.65, true);
      addGunTurret(c, [0, -2.4, -4.2], 1.65, true);
      // Spinal glowing super-railgun conduit + citadel visor + flank furnace vents + 8 thrusters
      addPart(c.emissive, new THREE.BoxGeometry(1.15, 1.2, 17.0), [0, 0.15, 6.4]);
      addPart(c.emissive, new THREE.BoxGeometry(3.15, 0.54, 0.35), [0, 6.2, -2.9]);
      addMirrored(c.emissive, () => new THREE.BoxGeometry(0.36, 0.88, 8.5), [10.45, 0.1, -3.4]);
      for (const xOff of [-3.3, -1.1, 1.1, 3.3]) {
        addThrusterNozzle(c, [xOff, 0.95, -12.7], 0.98, 1.45, 8.8);
        addThrusterNozzle(c, [xOff, -1.0, -12.7], 0.92, 1.45, 8.4);
      }
      addMirroredWingNavLights(c, [12.1, -0.5, -5.2], 1.2);
      c.navLights.push({ pos: [1.25, 10.6, -6.2], kind: 'beacon', size: 1.0 });
      break;
    }

    case 'factory': {
      // Industrial drydock carrier with dual launch bays, dorsal gantry bridge & point-defense turrets
      addPart(c.secondary, new THREE.BoxGeometry(7.4, 3.8, 16.0), [0, 0, 0]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(2.75, 4.4, 17.0), [4.75, 0, 0.8]);
      addPart(c.primary, new THREE.BoxGeometry(8.8, 1.2, 5.8), [0, 2.35, -2.6]);
      addPart(c.secondary, new THREE.BoxGeometry(3.6, 1.9, 3.8), [0, 3.4, -3.2]);
      addSensorMast(c, [1.1, 4.35, -3.8], 2.5);
      addSensorMast(c, [-1.1, 4.35, -3.8], 2.5);
      addGunTurret(c, [4.75, 2.3, 4.8], 1.3, false);
      addGunTurret(c, [-4.75, 2.3, 4.8], 1.3, false);
      addPart(c.emissive, new THREE.BoxGeometry(3.0, 0.42, 0.28), [0, 3.55, -1.25]);
      addPart(c.emissive, new THREE.BoxGeometry(3.8, 2.1, 0.5), [0, 0, 7.95]);
      addMirroredThrusterNozzle(c, [2.5, 0.5, -8.4], 1.05, 1.35, 6.8);
      addMirroredThrusterNozzle(c, [2.5, -0.7, -8.4], 0.95, 1.35, 6.4);
      addMirroredWingNavLights(c, [6.2, 1.8, 8.8], 1.0);
      c.navLights.push({ pos: [1.1, 6.95, -3.8], kind: 'beacon', size: 0.85 });
      break;
    }
  }
}

function buildKlyxShip(c: PartCollector, kind: ShipModelKind): void {
  switch (kind) {
    case 'drone': {
      // Faceted obsidian-emerald locust/tick with twin micro-mandibles & bio-vent tail
      addPart(c.secondary, new THREE.OctahedronGeometry(0.44, 0), [0, 0, -0.05], [0, 0, 0], [0.92, 0.56, 1.5]);
      addMirrored(c.primary, () => new THREE.ConeGeometry(0.14, 0.76, 4), [0.28, 0, 0.58], [Math.PI / 2, 0, -0.25]);
      addPart(c.emissive, new THREE.OctahedronGeometry(0.22, 0), [0, 0.14, 0.05]);
      addPart(c.emissive, new THREE.ConeGeometry(0.14, 0.45, 5), [0, 0, -0.78], [-Math.PI / 2, 0, 0]);
      break;
    }

    case 'striker': {
      // Mantis swept-blade interceptor with pincer prows, dorsal chitin spine & glowing bio-tail
      addPart(c.secondary, new THREE.OctahedronGeometry(0.76, 0), [0, 0, -0.1], [0, 0, 0], [0.88, 0.54, 2.3]);
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, -0.72],
              [1.62, 0.32],
              [1.3, 1.62],
              [0.66, 1.4],
              [0.88, 0.52],
              [0, 0.26],
            ],
            0.18,
            0.04,
          ),
        [0.92, 0, 0.45],
        [Math.PI / 2, 0, 0],
      );
      addPart(c.primary, new THREE.BoxGeometry(0.14, 0.45, 1.4), [0, 0.34, -0.55]);
      addPart(c.emissive, new THREE.OctahedronGeometry(0.32, 0), [0, 0.25, 0.15], [0, 0, 0], [0.7, 0.6, 2.2]);
      addPart(c.emissive, new THREE.ConeGeometry(0.28, 0.76, 5), [0, 0, -1.85], [-Math.PI / 2, 0, 0]);
      break;
    }

    case 'gunship': {
      // Wide carapace beetle-corvette with triple mandible prongs, bio-turret pod & glowing vents
      addPart(c.secondary, new THREE.IcosahedronGeometry(1.58, 0), [0, 0, -0.2], [0, 0, 0], [1.18, 0.6, 1.7]);
      addPart(c.primary, new THREE.OctahedronGeometry(1.28, 0), [0, 0.38, -0.45], [0, 0, 0], [1.12, 0.48, 1.5]);
      addMirrored(c.primary, () => new THREE.ConeGeometry(0.46, 2.9, 5), [1.38, 0, 2.1], [Math.PI / 2, 0, 0.28]);
      addPart(c.primary, new THREE.ConeGeometry(0.4, 2.3, 5), [0, -0.1, 2.35], [Math.PI / 2, 0, 0]);
      addGunTurret(c, [0, 0.72, -0.2], 0.85, false);
      addMirrored(c.emissive, () => new THREE.OctahedronGeometry(0.38, 0), [1.18, 0.22, -0.35], [0, 0, 0], [0.7, 0.6, 1.8]);
      addPart(c.emissive, new THREE.OctahedronGeometry(0.55, 0), [0, 0.05, 1.05]);
      addThrusterNozzle(c, [0, 0, -2.85], 0.56, 0.68, 3.0);
      addMirroredWingNavLights(c, [1.85, 0.15, 0.2], 0.52);
      break;
    }

    case 'cruiser': {
      // Segmented insectoid cruiser with layered dorsal chitin ridges, dorsal/ventral bio-turrets & sweeping scythe claws
      for (let seg = 0; seg < 4; seg++) {
        const z = 2.25 - seg * 2.15;
        const s = 1.02 - seg * 0.1;
        addPart(
          c.secondary,
          new THREE.OctahedronGeometry(1.58 * s, 0),
          [0, 0, z],
          [0, 0, 0],
          [1.18, 0.64, 1.28],
        );
        addPart(
          c.primary,
          new THREE.OctahedronGeometry(1.14 * s, 0),
          [0, 0.64 * s, z - 0.15],
          [0, 0, 0],
          [0.98, 0.48, 0.98],
        );
      }
      // Forward curved scythe mandibles + swept rear carapace fins
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, 0],
              [2.7, 0.82],
              [3.2, 4.15],
              [1.85, 5.4],
              [1.95, 3.2],
              [1.15, 1.45],
            ],
            0.5,
            0.08,
          ),
        [1.95, 0, 2.45],
        [Math.PI / 2, 0, 0],
      );
      addMirrored(c.secondary, () => new THREE.BoxGeometry(2.4, 0.34, 2.8), [2.4, 0.2, -3.2], [0, -0.35, 0.25]);
      addSensorMast(c, [0, 1.35, -1.6], 1.45);
      addGunTurret(c, [0, 1.05, 0.9], 1.0, false);
      addGunTurret(c, [0, -0.95, 0.4], 0.95, true);
      // Bioluminescent dorsal reactor nodes & engine triad
      for (const z of [1.85, -0.3, -2.45]) {
        addPart(c.emissive, new THREE.OctahedronGeometry(0.46, 0), [0, 0.96, z]);
      }
      addMirrored(c.emissive, () => new THREE.OctahedronGeometry(0.54, 0), [1.8, 0, 0.2], [0, 0, 0], [0.6, 0.5, 2.45]);
      addThrusterNozzle(c, [0, 0, -5.65], 0.88, 0.9, 4.5);
      addMirroredThrusterNozzle(c, [1.55, 0, -5.1], 0.46, 0.72, 3.2);
      addMirroredWingNavLights(c, [3.5, 0.25, 3.6], 0.65);
      c.navLights.push({ pos: [0, 2.9, -1.6], kind: 'beacon', size: 0.55 });
      break;
    }

    case 'artillery': {
      // Elongated bio-plasma spine cannon with splayed petal-mandibles cradling a pulsing emerald orb
      addPart(c.secondary, new THREE.CylinderGeometry(1.18, 1.92, 9.2, 6), [0, 0, -1.65], [Math.PI / 2, 0, 0]);
      addPart(c.primary, new THREE.OctahedronGeometry(2.18, 0), [0, 0.24, -3.25], [0, 0, 0], [1.28, 0.75, 1.8]);
      addSensorMast(c, [0, 1.8, -3.6], 1.65);
      addMirrored(c.secondary, () => new THREE.BoxGeometry(2.3, 0.3, 2.9), [2.4, 0.15, -3.8], [0, -0.32, 0.2]);
      // Four radial splayed mandible petals around forward plasma orb
      for (let i = 0; i < 4; i++) {
        const angle = (i * Math.PI) / 2 + Math.PI / 4;
        const rx = Math.cos(angle) * 1.48;
        const ry = Math.sin(angle) * 1.48;
        addPart(
          c.primary,
          new THREE.ConeGeometry(0.54, 5.6, 4),
          [rx, ry, 4.55],
          [Math.PI / 2, 0, angle],
        );
      }
      addGunTurret(c, [0, -1.45, -2.5], 0.9, true);
      // Central emerald bio-plasma core + energy veins + rear thruster
      addPart(c.emissive, new THREE.IcosahedronGeometry(1.18, 1), [0, 0, 4.45]);
      addPart(c.emissive, new THREE.CylinderGeometry(0.28, 0.36, 7.9, 6), [0, 0, 0.55], [Math.PI / 2, 0, 0]);
      addThrusterNozzle(c, [0, 0, -6.55], 0.98, 1.0, 5.0);
      addMirroredThrusterNozzle(c, [1.8, 0.1, -5.6], 0.45, 0.75, 3.2);
      addMirroredWingNavLights(c, [3.4, 0.35, -4.2], 0.65);
      c.navLights.push({ pos: [0, 3.55, -3.6], kind: 'beacon', size: 0.55 });
      break;
    }

    case 'battleship': {
      // Armored hive leviathan with faceted carapace ridges, massive twin forward claws & bio-batteries
      for (let seg = 0; seg < 5; seg++) {
        const z = 4.3 - seg * 2.85;
        const s = 1.06 - Math.abs(seg - 1.5) * 0.14;
        addPart(c.secondary, new THREE.IcosahedronGeometry(2.65 * s, 0), [0, 0, z], [0, 0, 0], [1.22, 0.68, 1.18]);
        addPart(c.primary, new THREE.OctahedronGeometry(1.95 * s, 0), [0, 1.15 * s, z], [0, 0, 0], [1.08, 0.58, 0.98]);
      }
      // Massive twin crab-like pincer claws
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, -1.0],
              [4.35, 0.82],
              [5.55, 6.0],
              [3.2, 8.5],
              [3.4, 4.75],
              [1.85, 1.85],
            ],
            0.88,
            0.12,
          ),
        [3.15, 0, 4.3],
        [Math.PI / 2, 0, 0],
      );
      // Swept carapace flank fins + ventral stabilizers
      addMirrored(c.secondary, () => new THREE.BoxGeometry(4.6, 0.58, 5.4), [4.35, 0.4, -3.05], [0, -0.32, 0.22]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(3.4, 0.45, 4.2), [3.8, -0.95, -3.6], [0, -0.28, -0.24]);
      addSensorMast(c, [0.7, 2.35, -1.8], 2.1);
      addSensorMast(c, [-0.7, 2.35, -1.8], 2.1);
      // Dorsal & ventral turrets
      addGunTurret(c, [2.2, 1.15, 1.2], 1.2, false);
      addGunTurret(c, [-2.2, 1.15, 1.2], 1.2, false);
      addGunTurret(c, [0, -1.55, 1.6], 1.25, true);
      addGunTurret(c, [0, -1.6, -2.8], 1.2, true);
      // Bioluminescent core, dorsal spine glow & thruster cluster
      addPart(c.emissive, new THREE.IcosahedronGeometry(1.7, 1), [0, 0.25, 5.5]);
      for (const z of [2.6, -0.5, -3.55]) {
        addPart(c.emissive, new THREE.OctahedronGeometry(0.74, 0), [0, 1.72, z]);
      }
      addMirrored(c.emissive, () => new THREE.OctahedronGeometry(0.88, 0), [3.2, 0, -0.8], [0, 0, 0], [0.65, 0.55, 3.3]);
      addThrusterNozzle(c, [0, 0, -9.25], 1.38, 1.35, 7.2);
      addMirroredThrusterNozzle(c, [2.65, 0, -8.2], 0.82, 1.1, 5.4);
      addMirroredWingNavLights(c, [6.5, 0.5, -3.2], 0.9);
      c.navLights.push({ pos: [0.7, 4.55, -1.8], kind: 'beacon', size: 0.78 });
      break;
    }

    case 'dreadnaught': {
      // Apex Klyx Hive Leviathan: colossal segmented carapace, giant curved mega-mandibles & 4 wings
      for (let seg = 0; seg < 6; seg++) {
        const z = 7.2 - seg * 3.9;
        const s = 1.16 - Math.abs(seg - 2) * 0.14;
        addPart(c.secondary, new THREE.IcosahedronGeometry(3.9 * s, 0), [0, 0, z], [0, 0, 0], [1.3, 0.7, 1.18]);
        addPart(c.primary, new THREE.OctahedronGeometry(2.9 * s, 0), [0, 1.72 * s, z], [0, 0, 0], [1.12, 0.62, 0.98]);
      }
      // Colossal forward twin mega-mandibles
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, -1.5],
              [7.0, 1.55],
              [8.7, 9.5],
              [4.65, 13.4],
              [5.25, 7.4],
              [2.7, 2.9],
            ],
            1.4,
            0.18,
          ),
        [4.95, 0, 6.5],
        [Math.PI / 2, 0, 0],
      );
      // Four sweeping faceted carapace wings
      addMirrored(c.secondary, () => new THREE.BoxGeometry(8.8, 0.75, 6.6), [7.4, 1.48, -2.5], [0, -0.28, 0.28]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(7.1, 0.68, 5.4), [6.6, -1.55, -5.1], [0, -0.25, -0.26]);
      addSensorMast(c, [1.2, 3.8, -2.4], 3.1);
      addSensorMast(c, [-1.2, 3.8, -2.4], 3.1);
      // Heavy dorsal & ventral carapace turrets
      addGunTurret(c, [3.6, 2.0, 2.2], 1.6, false);
      addGunTurret(c, [-3.6, 2.0, 2.2], 1.6, false);
      addGunTurret(c, [3.8, 1.8, -3.4], 1.55, false);
      addGunTurret(c, [-3.8, 1.8, -3.4], 1.55, false);
      addGunTurret(c, [0, -2.4, 3.2], 1.65, true);
      addGunTurret(c, [0, -2.4, -4.5], 1.65, true);
      // Incandescent hive-singularity core & dorsal venom-teal energy spine
      addPart(c.emissive, new THREE.IcosahedronGeometry(2.7, 1), [0, 0.35, 9.4]);
      addPart(c.emissive, new THREE.TorusGeometry(4.35, 0.36, 8, 24), [0, 0.35, 8.8]);
      for (const z of [5.3, 1.4, -2.4, -6.3]) {
        addPart(c.emissive, new THREE.OctahedronGeometry(1.08, 0), [0, 2.7, z]);
      }
      addMirrored(c.emissive, () => new THREE.OctahedronGeometry(1.25, 0), [4.95, 0.2, -1.5], [0, 0, 0], [0.6, 0.55, 5.0]);
      addThrusterNozzle(c, [0, 0, -14.3], 2.15, 1.9, 11.2);
      addMirroredThrusterNozzle(c, [4.35, 0, -12.7], 1.25, 1.55, 8.2);
      addMirroredThrusterNozzle(c, [7.6, 1.1, -6.2], 0.82, 1.2, 5.8);
      addMirroredWingNavLights(c, [11.4, 2.1, -2.6], 1.25);
      c.navLights.push({ pos: [1.2, 7.0, -2.4], kind: 'beacon', size: 1.0 });
      break;
    }

    case 'factory': {
      // Cavernous Klyx Drone Factory: wide ribbed hive-maw with glowing emerald incubation pods & defense turrets
      addPart(c.secondary, new THREE.IcosahedronGeometry(4.75, 0), [0, 0, -1.8], [0, 0, 0], [1.28, 0.8, 1.8]);
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, -6.2],
              [5.6, -4.6],
              [7.0, 1.55],
              [5.15, 7.8],
              [2.7, 8.0],
              [3.9, 1.85],
              [2.25, -3.6],
            ],
            1.45,
            0.16,
          ),
        [4.3, 0, 0.4],
        [Math.PI / 2, 0, 0],
      );
      addPart(c.primary, new THREE.OctahedronGeometry(3.3, 0), [0, 2.7, -1.4], [0, 0, 0], [1.22, 0.68, 1.95]);
      addSensorMast(c, [0, 4.4, -2.0], 2.5);
      addGunTurret(c, [4.5, 1.95, 2.2], 1.25, false);
      addGunTurret(c, [-4.5, 1.95, 2.2], 1.25, false);
      // Glowing emerald drone incubation pods along flanks & central launch maw
      for (const z of [3.3, 0.4, -2.4]) {
        addMirrored(c.emissive, () => new THREE.IcosahedronGeometry(0.98, 0), [4.2, 1.18, z]);
        addMirrored(c.emissive, () => new THREE.IcosahedronGeometry(0.88, 0), [4.2, -1.12, z]);
      }
      addPart(c.emissive, new THREE.TorusGeometry(2.68, 0.36, 8, 22), [0, 0, 5.55]);
      addPart(c.emissive, new THREE.OctahedronGeometry(2.05, 1), [0, 0, 3.7]);
      addThrusterNozzle(c, [0, 0, -10.1], 1.8, 1.65, 9.2);
      addMirroredThrusterNozzle(c, [3.3, 0, -8.5], 1.05, 1.3, 6.2);
      addMirroredWingNavLights(c, [7.6, 0.3, 1.5], 1.05);
      c.navLights.push({ pos: [0, 7.0, -2.0], kind: 'beacon', size: 0.9 });
      break;
    }
  }
}

export function getShipBoundingRadius(hullId: HullId, isDrone: boolean): number {
  if (isDrone) {
    return 1.15;
  }
  return HULLS[hullId].radius;
}

export class ShipGeometryFactory {
  private readonly geometryCache = new Map<string, ShipGeometryBundle>();
  private readonly materialCache = new Map<string, ShipMaterialSet>();
  private readonly hullTextureCache = new Map<FactionId, HullPbrTextureSet>();
  private readonly thrusterOuterMatCache = new Map<FactionId, THREE.MeshBasicMaterial>();
  private readonly shieldGeometry: THREE.SphereGeometry;
  private readonly thrusterPlumeGeometry: THREE.BufferGeometry;
  private readonly thrusterPlumeTexture: THREE.CanvasTexture;
  private readonly thrusterCoreMaterial: THREE.MeshBasicMaterial;
  private readonly navLightTexture: THREE.CanvasTexture;
  private readonly navLightMaterials: Record<'port' | 'starboard' | 'beacon', THREE.SpriteMaterial>;

  constructor() {
    this.shieldGeometry = new THREE.SphereGeometry(1.18, 20, 16);
    this.thrusterPlumeGeometry = createThrusterPlumeGeometry();
    this.thrusterPlumeTexture = createThrusterPlumeTexture();
    this.thrusterCoreMaterial = new THREE.MeshBasicMaterial({
      map: this.thrusterPlumeTexture,
      color: new THREE.Color('#eef8ff'),
      transparent: true,
      opacity: 0.78,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    this.navLightTexture = createNavLightSpriteTexture();
    this.navLightMaterials = {
      port: new THREE.SpriteMaterial({
        map: this.navLightTexture,
        color: new THREE.Color('#ff3b30'),
        transparent: true,
        opacity: 0.92,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
      starboard: new THREE.SpriteMaterial({
        map: this.navLightTexture,
        color: new THREE.Color('#34d399'),
        transparent: true,
        opacity: 0.92,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
      beacon: new THREE.SpriteMaterial({
        map: this.navLightTexture,
        color: new THREE.Color('#7dd3fc'),
        transparent: true,
        opacity: 0.85,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    };
  }

  private getHullTextures(factionId: FactionId): HullPbrTextureSet {
    const existing = this.hullTextureCache.get(factionId);
    if (existing) {
      return existing;
    }

    const pMaps = createHullLayerMaps(factionId, 'primary');
    const sMaps = createHullLayerMaps(factionId, 'secondary');
    const pack: HullPbrTextureSet = {
      primaryAlbedo: pMaps.albedo,
      primaryBump: pMaps.bump,
      primaryRoughness: pMaps.roughness,
      primaryEmissive: pMaps.emissive,
      secondaryAlbedo: sMaps.albedo,
      secondaryBump: sMaps.bump,
      secondaryRoughness: sMaps.roughness,
      secondaryEmissive: sMaps.emissive,
    };
    this.hullTextureCache.set(factionId, pack);
    return pack;
  }

  private getThrusterOuterMaterial(factionId: FactionId): THREE.MeshBasicMaterial {
    const existing = this.thrusterOuterMatCache.get(factionId);
    if (existing) {
      return existing;
    }
    const color =
      factionId === 'vaelori'
        ? new THREE.Color('#38bdf8')
        : factionId === 'ironclad'
          ? new THREE.Color('#fb923c')
          : new THREE.Color('#2dd4bf');

    const mat = new THREE.MeshBasicMaterial({
      map: this.thrusterPlumeTexture,
      color,
      transparent: true,
      opacity: 0.58,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.thrusterOuterMatCache.set(factionId, mat);
    return mat;
  }

  public getGeometryBundle(factionId: FactionId, kind: ShipModelKind): ShipGeometryBundle {
    const key = `${factionId}:${kind}`;
    const existing = this.geometryCache.get(key);
    if (existing) {
      return existing;
    }

    const parts = buildShipParts(factionId, kind);
    const primary = mergeBucket(parts.primary);
    const secondary = mergeBucket(parts.secondary);
    const emissive = mergeBucket(parts.emissive);

    // Compute exact bounding sphere radius before uniform scaling
    const targetRadius = kind === 'drone' ? 1.15 : HULLS[kind].radius;
    const preBox = new THREE.Box3();
    primary.computeBoundingBox();
    secondary.computeBoundingBox();
    emissive.computeBoundingBox();
    if (primary.boundingBox) preBox.union(primary.boundingBox);
    if (secondary.boundingBox) preBox.union(secondary.boundingBox);
    if (emissive.boundingBox) preBox.union(emissive.boundingBox);
    const preSphere = new THREE.Sphere();
    preBox.getBoundingSphere(preSphere);
    const rawRadius = preSphere.radius || 1;
    const scaleFactor = targetRadius / Math.max(0.01, rawRadius);

    primary.scale(scaleFactor, scaleFactor, scaleFactor);
    secondary.scale(scaleFactor, scaleFactor, scaleFactor);
    emissive.scale(scaleFactor, scaleFactor, scaleFactor);

    // Apply distortion-free triplanar sci-fi hull paneling UVs across scaled warship meshes
    const tileScale = getTileScaleForKind(kind);
    applyTriplanarHullUVs(primary, tileScale);
    applyTriplanarHullUVs(secondary, tileScale);

    // Scale recorded thruster mounts & nav lights to match exact final ship coordinates
    const thrusters: ThrusterMount[] = parts.thrusters.map((t) => ({
      pos: [t.pos[0] * scaleFactor, t.pos[1] * scaleFactor, t.pos[2] * scaleFactor],
      radius: t.radius * scaleFactor,
      length: t.length * scaleFactor,
    }));
    const navLights: NavLightMount[] = parts.navLights.map((n) => ({
      pos: [n.pos[0] * scaleFactor, n.pos[1] * scaleFactor, n.pos[2] * scaleFactor],
      kind: n.kind,
      size: n.size * scaleFactor,
    }));

    const mergedInstanced = mergeGeometries([primary, secondary, emissive], true);
    if (!mergedInstanced) {
      throw new Error(`Failed to merge ship geometries for ${key}`);
    }

    primary.computeBoundingSphere();
    secondary.computeBoundingSphere();
    emissive.computeBoundingSphere();
    mergedInstanced.computeBoundingSphere();

    const bundle: ShipGeometryBundle = {
      mergedInstanced,
      primary,
      secondary,
      emissive,
      boundingRadius: targetRadius,
      thrusters,
      navLights,
    };

    this.geometryCache.set(key, bundle);
    return bundle;
  }

  public getMaterials(factionId: FactionId, side: BattleSide): ShipMaterialSet {
    const key = `${factionId}:${side}`;
    const existing = this.materialCache.get(key);
    if (existing) {
      return existing;
    }

    const f = FACTIONS[factionId];
    const tex = this.getHullTextures(factionId);
    const accentColor = new THREE.Color(f.accentColor);

    // Albedo map already encodes rich faction colors; apply crisp neutral white on attacker
    // and subtle cool-steel shift on defender so mirror matches stay instantly readable
    const primaryTint =
      side === 'defender' ? new THREE.Color('#dde7f7') : new THREE.Color('#ffffff');
    const secondaryTint =
      side === 'defender' ? new THREE.Color('#d2dced') : new THREE.Color('#ffffff');

    const isKlyx = factionId === 'klyx';
    const isIronclad = factionId === 'ironclad';
    const isVaelori = factionId === 'vaelori';

    // Film-miniature brushed-metal PBR calibration (reduces broad flat wing specular glare!)
    const primary = new THREE.MeshStandardMaterial({
      color: primaryTint,
      map: tex.primaryAlbedo,
      bumpMap: tex.primaryBump,
      bumpScale: isIronclad ? 0.17 : 0.12,
      roughnessMap: tex.primaryRoughness,
      roughness: 1.0,
      metalness: isIronclad ? 0.66 : isKlyx ? 0.48 : 0.56,
      emissive: new THREE.Color('#ffffff'),
      emissiveMap: tex.primaryEmissive,
      emissiveIntensity: 0.68,
      flatShading: isKlyx,
    });

    const secondary = new THREE.MeshStandardMaterial({
      color: secondaryTint,
      map: tex.secondaryAlbedo,
      bumpMap: tex.secondaryBump,
      bumpScale: isIronclad ? 0.19 : 0.13,
      roughnessMap: tex.secondaryRoughness,
      roughness: 1.0,
      metalness: isIronclad ? 0.56 : isKlyx ? 0.36 : 0.28,
      emissive: new THREE.Color('#ffffff'),
      emissiveMap: tex.secondaryEmissive,
      emissiveIntensity: 0.85,
      flatShading: isKlyx,
    });

    // Restrained calibrated emissive (<= 0.9 on Vaelori so recessed hull strips look like real
    // integrated ship conduits rather than blown-out neon bloom blobs!)
    const emissive = new THREE.MeshStandardMaterial({
      color: accentColor,
      emissive: accentColor,
      emissiveIntensity: isVaelori ? 0.88 : 1.15,
      metalness: 0.15,
      roughness: 0.26,
      toneMapped: true,
    });

    // Ghostly dark translucent refractive stealth glass with subtle grazing cyan Fresnel rim
    const cloaked = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#0b1c2c'),
      emissive: new THREE.Color('#22d3ee'),
      emissiveIntensity: 0.28,
      metalness: 0.68,
      roughness: 0.14,
      transparent: true,
      opacity: 0.2,
      depthWrite: false,
    });
    cloaked.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        float cloakFresnel = pow(1.0 - clamp(abs(dot(normalize(normal), normalize(vViewPosition))), 0.0, 1.0), 2.5);
        totalEmissiveRadiance *= (0.14 + 0.86 * cloakFresnel);`,
      );
    };
    cloaked.customProgramCacheKey = () => 'stealth_cloak_glass_v1';

    const hacked = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#0f172a'),
      emissive: new THREE.Color('#2dd4bf'),
      emissiveIntensity: 2.15,
      metalness: 0.4,
      roughness: 0.25,
      toneMapped: false,
    });

    const shield = new THREE.MeshBasicMaterial({
      color: side === 'attacker' ? new THREE.Color('#38bdf8') : new THREE.Color('#fb923c'),
      transparent: true,
      opacity: 0.0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.FrontSide,
    });

    const set: ShipMaterialSet = {
      primary,
      secondary,
      emissive,
      cloaked,
      hacked,
      shield,
    };

    this.materialCache.set(key, set);
    return set;
  }

  /**
   * Returns cached multi-part merged geometry & textured PBR material triplet for high-count
   * InstancedMesh batches (drones & strikers) so 1,000+ ships stay under 60 draw calls.
   */
  public getInstancedAssets(
    factionId: FactionId,
    kind: 'drone' | 'striker',
    side: BattleSide,
  ): InstancedShipAssets {
    const bundle = this.getGeometryBundle(factionId, kind);
    const mats = this.getMaterials(factionId, side);
    return {
      geometry: bundle.mergedInstanced,
      materials: [mats.primary, mats.secondary, mats.emissive],
      boundingRadius: bundle.boundingRadius,
    };
  }

  /**
   * Builds a multi-mesh Hero Ship Group (gunships, cruisers, artillery, battleships, dreadnaughts, factories)
   * complete with PBR hull paneling, additive engine thruster plumes (userData.isThrusterPlume = true),
   * navigation running lights, and per-ship shield bubble.
   */
  public createHeroShip(factionId: FactionId, hullId: HullId, side: BattleSide): THREE.Group {
    const bundle = this.getGeometryBundle(factionId, hullId);
    const mats = this.getMaterials(factionId, side);

    const group = new THREE.Group();
    group.name = `ship_${factionId}_${hullId}`;

    const primaryMesh = new THREE.Mesh(bundle.primary, mats.primary);
    primaryMesh.name = 'hull_primary';
    const secondaryMesh = new THREE.Mesh(bundle.secondary, mats.secondary);
    secondaryMesh.name = 'hull_secondary';
    const emissiveMesh = new THREE.Mesh(bundle.emissive, mats.emissive);
    emissiveMesh.name = 'hull_emissive';

    group.add(primaryMesh, secondaryMesh, emissiveMesh);

    // Layered Engine Thruster Glow Plumes at rear (-Z) nozzles using shared cached geo/materials
    if (bundle.thrusters.length > 0) {
      const outerPlumeMat = this.getThrusterOuterMaterial(factionId);
      for (let i = 0; i < bundle.thrusters.length; i++) {
        const t = bundle.thrusters[i];

        const outerCone = new THREE.Mesh(this.thrusterPlumeGeometry, outerPlumeMat);
        outerCone.name = `thruster_plume_outer_${i}`;
        outerCone.position.set(t.pos[0], t.pos[1], t.pos[2]);
        outerCone.scale.set(t.radius, t.radius, t.length);
        outerCone.userData.isThrusterPlume = true;
        outerCone.userData.baseScaleX = t.radius;
        outerCone.userData.baseScaleY = t.radius;
        outerCone.userData.baseScaleZ = t.length;
        outerCone.userData.phase = i * 1.37;
        group.add(outerCone);

        const coreCone = new THREE.Mesh(this.thrusterPlumeGeometry, this.thrusterCoreMaterial);
        coreCone.name = `thruster_plume_core_${i}`;
        coreCone.position.set(t.pos[0], t.pos[1], t.pos[2]);
        coreCone.scale.set(t.radius * 0.56, t.radius * 0.56, t.length * 0.58);
        coreCone.userData.isThrusterPlume = true;
        coreCone.userData.baseScaleX = t.radius * 0.56;
        coreCone.userData.baseScaleY = t.radius * 0.56;
        coreCone.userData.baseScaleZ = t.length * 0.58;
        coreCone.userData.phase = i * 1.37 + 0.6;
        group.add(coreCone);
      }
    }

    // Crisp Port / Starboard / Dorsal Beacon Navigation Running Lights (shared cached SpriteMaterials)
    if (bundle.navLights.length > 0) {
      for (let i = 0; i < bundle.navLights.length; i++) {
        const nl = bundle.navLights[i];
        const sp = new THREE.Sprite(this.navLightMaterials[nl.kind]);
        sp.name = `nav_light_${nl.kind}_${i}`;
        sp.position.set(nl.pos[0], nl.pos[1], nl.pos[2]);
        sp.scale.set(nl.size, nl.size, 1);
        sp.userData.isNavLight = true;
        sp.userData.navKind = nl.kind;
        sp.userData.baseSize = nl.size;
        sp.userData.phase = i * 0.9;
        group.add(sp);
      }
    }

    // Subtle shield dome for visual shield-hit shimmer (cloned per ship so opacity updates independently)
    const shieldMat = mats.shield.clone();
    const shieldMesh = new THREE.Mesh(this.shieldGeometry, shieldMat);
    shieldMesh.name = 'shield_bubble';
    shieldMesh.scale.setScalar(bundle.boundingRadius);
    shieldMesh.visible = false;
    group.add(shieldMesh);

    return group;
  }

  /**
   * Optional Wave B helper for BattleViewport3D: dynamically pulses engine thruster plumes
   * and navigation beacon strobes on a Hero Ship Group with zero heap allocation!
   */
  public updateHeroShipThrusters(
    group: THREE.Group,
    timeSec: number,
    throttle = 1.0,
    cloaked = false,
  ): void {
    const children = group.children;
    const clampedThrottle = Math.max(0.15, Math.min(1.85, throttle));

    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child.userData.isThrusterPlume) {
        if (cloaked) {
          child.visible = false;
          continue;
        }
        child.visible = true;
        const phase = (child.userData.phase as number) || 0;
        const flicker =
          0.88 + 0.14 * Math.sin(timeSec * 22.0 + phase) + 0.06 * Math.cos(timeSec * 37.0 + phase * 1.7);
        const bx = (child.userData.baseScaleX as number) || 1;
        const by = (child.userData.baseScaleY as number) || 1;
        const bz = (child.userData.baseScaleZ as number) || 1;
        child.scale.set(bx * (0.94 + 0.08 * flicker), by * (0.94 + 0.08 * flicker), bz * clampedThrottle * flicker);
      } else if (child.userData.isNavLight) {
        if (cloaked) {
          child.visible = false;
          continue;
        }
        const kind = child.userData.navKind as 'port' | 'starboard' | 'beacon';
        if (kind === 'beacon') {
          const phase = (child.userData.phase as number) || 0;
          const pulse = Math.sin(timeSec * 3.8 + phase);
          child.visible = pulse > 0.35;
        } else {
          child.visible = true;
        }
      }
    }
  }

  /**
   * Builds an InstancedMesh batch for high-count units (drones & strikers) with textured PBR + emissive.
   */
  public createInstancedBatch(
    factionId: FactionId,
    kind: 'drone' | 'striker',
    side: BattleSide,
    count: number,
  ): THREE.InstancedMesh {
    const assets = this.getInstancedAssets(factionId, kind, side);

    const mesh = new THREE.InstancedMesh(
      assets.geometry,
      assets.materials,
      Math.max(1, count),
    );
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;

    const white = new THREE.Color(1, 1, 1);
    for (let i = 0; i < Math.max(1, count); i++) {
      mesh.setColorAt(i, white);
    }
    if (mesh.instanceColor) {
      mesh.instanceColor.needsUpdate = true;
    }

    return mesh;
  }

  public dispose(): void {
    for (const bundle of this.geometryCache.values()) {
      bundle.mergedInstanced.dispose();
      bundle.primary.dispose();
      bundle.secondary.dispose();
      bundle.emissive.dispose();
    }
    this.geometryCache.clear();

    for (const set of this.materialCache.values()) {
      set.primary.dispose();
      set.secondary.dispose();
      set.emissive.dispose();
      set.cloaked.dispose();
      set.hacked.dispose();
      set.shield.dispose();
    }
    this.materialCache.clear();

    for (const texPack of this.hullTextureCache.values()) {
      texPack.primaryAlbedo.dispose();
      texPack.primaryBump.dispose();
      texPack.primaryRoughness.dispose();
      texPack.primaryEmissive.dispose();
      texPack.secondaryAlbedo.dispose();
      texPack.secondaryBump.dispose();
      texPack.secondaryRoughness.dispose();
      texPack.secondaryEmissive.dispose();
    }
    this.hullTextureCache.clear();

    for (const mat of this.thrusterOuterMatCache.values()) {
      mat.dispose();
    }
    this.thrusterOuterMatCache.clear();

    this.thrusterCoreMaterial.dispose();
    this.thrusterPlumeTexture.dispose();
    this.thrusterPlumeGeometry.dispose();

    this.navLightMaterials.port.dispose();
    this.navLightMaterials.starboard.dispose();
    this.navLightMaterials.beacon.dispose();
    this.navLightTexture.dispose();

    this.shieldGeometry.dispose();
  }
}
