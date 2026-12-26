import * as THREE from 'three';
import { Mulberry32 } from '../core/prng';
import { BattleSetup, GraphicsQuality } from '../core/types';

interface NebulaPalette {
  baseTop: [number, number, number];
  baseMid: [number, number, number];
  baseBot: [number, number, number];
  cloudCool: [number, number, number];
  cloudWarm: [number, number, number];
  dustHighlight: [number, number, number];
}

const NEBULA_PALETTES: readonly NebulaPalette[] = [
  // Deep #03060c void + Carina amber-gold & glacier-blue sweeping dust lanes
  {
    baseTop: [2, 4, 9],
    baseMid: [3, 6, 12],
    baseBot: [2, 4, 8],
    cloudCool: [20, 62, 118],
    cloudWarm: [158, 96, 42],
    dustHighlight: [108, 152, 198],
  },
  // Abyssal #03060c void + muted marine-teal & warm bronze filaments
  {
    baseTop: [2, 4, 8],
    baseMid: [3, 7, 12],
    baseBot: [2, 4, 8],
    cloudCool: [16, 84, 102],
    cloudWarm: [148, 98, 50],
    dustHighlight: [94, 158, 174],
  },
  // Deep #03060c cobalt void + glacier-cyan & distant ochre wisps
  {
    baseTop: [2, 5, 10],
    baseMid: [4, 7, 14],
    baseBot: [2, 4, 9],
    cloudCool: [34, 76, 134],
    cloudWarm: [142, 90, 48],
    dustHighlight: [118, 160, 204],
  },
  // Cold iron #03060c abyss + dusty ember ochre & deep cerulean currents
  {
    baseTop: [2, 4, 9],
    baseMid: [4, 6, 12],
    baseBot: [2, 4, 8],
    cloudCool: [26, 68, 108],
    cloudWarm: [154, 84, 44],
    dustHighlight: [122, 144, 170],
  },
];

/**
 * Fast, deterministic 3D unit-sphere value noise for 100% seamless equirectangular maps
 * (zero longitude seam, zero polar pinching).
 */
class Noise3D {
  private readonly perm = new Uint8Array(512);
  private readonly vals = new Float32Array(256);

  constructor(seed: number) {
    const rng = new Mulberry32(seed);
    const p = new Uint8Array(256);
    for (let i = 0; i < 256; i++) {
      p[i] = i;
      this.vals[i] = rng.next();
    }
    for (let i = 255; i > 0; i--) {
      const j = Math.floor(rng.next() * (i + 1));
      const tmp = p[i];
      p[i] = p[j];
      p[j] = tmp;
    }
    for (let i = 0; i < 512; i++) {
      this.perm[i] = p[i & 255];
    }
  }

  public sample(x: number, y: number, z: number): number {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const zi = Math.floor(z);
    const xf = x - xi;
    const yf = y - yi;
    const zf = z - zi;

    const u = xf * xf * (3 - 2 * xf);
    const v = yf * yf * (3 - 2 * yf);
    const w = zf * zf * (3 - 2 * zf);

    const X = xi & 255;
    const Y = yi & 255;
    const Z = zi & 255;
    const perm = this.perm;
    const vals = this.vals;

    const aa = perm[perm[X] + Y];
    const ab = perm[perm[X] + Y + 1];
    const ba = perm[perm[X + 1] + Y];
    const bb = perm[perm[X + 1] + Y + 1];

    const c000 = vals[perm[aa + Z]];
    const c100 = vals[perm[ba + Z]];
    const c010 = vals[perm[ab + Z]];
    const c110 = vals[perm[bb + Z]];
    const c001 = vals[perm[aa + Z + 1]];
    const c101 = vals[perm[ba + Z + 1]];
    const c011 = vals[perm[ab + Z + 1]];
    const c111 = vals[perm[bb + Z + 1]];

    const x00 = c000 + (c100 - c000) * u;
    const x10 = c010 + (c110 - c010) * u;
    const x01 = c001 + (c101 - c001) * u;
    const x11 = c011 + (c111 - c011) * u;

    const y0 = x00 + (x10 - x00) * v;
    const y1 = x01 + (x11 - x01) * v;
    return y0 + (y1 - y0) * w;
  }

  public fbm(x: number, y: number, z: number, octaves: number): number {
    let sum = 0;
    let amp = 0.5;
    let freq = 1.0;
    let norm = 0;
    for (let i = 0; i < octaves; i++) {
      sum += this.sample(x * freq, y * freq, z * freq) * amp;
      norm += amp;
      freq *= 2.04;
      amp *= 0.5;
    }
    return sum / norm;
  }

  public ridged(x: number, y: number, z: number, octaves: number): number {
    let sum = 0;
    let amp = 0.5;
    let freq = 1.0;
    let norm = 0;
    for (let i = 0; i < octaves; i++) {
      const n = this.sample(x * freq, y * freq, z * freq);
      const r = 1.0 - Math.abs(n * 2.0 - 1.0);
      sum += r * r * amp;
      norm += amp;
      freq *= 2.12;
      amp *= 0.5;
    }
    return sum / norm;
  }
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * Generates a crisp 64x64 radial circular star sprite with a luminous pinpoint core and
 * smooth exponential halo fading strictly to 0 alpha before quad edges (ZERO squares!).
 */
function createStarSpriteTexture(): THREE.CanvasTexture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const img = ctx.createImageData(size, size);
    const data = img.data;
    const half = (size - 1) * 0.5;

    for (let y = 0; y < size; y++) {
      const dy = (y - half) / half;
      for (let x = 0; x < size; x++) {
        const dx = (x - half) / half;
        const r = Math.hypot(dx, dy);
        const idx = (y * size + x) * 4;

        if (r >= 0.96) {
          data[idx] = 0;
          data[idx + 1] = 0;
          data[idx + 2] = 0;
          data[idx + 3] = 0;
          continue;
        }

        // Lifted pinpoint core + crisp smooth halo for ~25% higher astronomical visibility
        const core = Math.exp(-r * r * 20.0);
        const halo = 0.54 * Math.exp(-r * 4.5);
        const edgeFade = smoothstep(0.95, 0.56, r);
        const alpha = clamp01((core + halo) * edgeFade);
        const coreWhiteness = clamp01(core * 1.25);

        data[idx] = Math.round(224 + 31 * coreWhiteness);
        data[idx + 1] = Math.round(236 + 19 * coreWhiteness);
        data[idx + 2] = 255;
        data[idx + 3] = Math.round(alpha * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates a delicate 64x64 bright hero star sprite with a pinpoint core and
 * subtle soft 4-point cross-diffraction glint fading strictly to 0 before quad borders.
 */
function createHeroStarCrossSpriteTexture(): THREE.CanvasTexture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const img = ctx.createImageData(size, size);
    const data = img.data;
    const half = (size - 1) * 0.5;

    for (let y = 0; y < size; y++) {
      const dy = (y - half) / half;
      const ady = Math.abs(dy);
      for (let x = 0; x < size; x++) {
        const dx = (x - half) / half;
        const adx = Math.abs(dx);
        const r = Math.hypot(dx, dy);
        const idx = (y * size + x) * 4;

        if (r >= 0.96) {
          data[idx + 3] = 0;
          continue;
        }

        const core = Math.exp(-r * r * 32.0);
        const halo = 0.42 * Math.exp(-r * 5.2);
        // Delicate horizontal + vertical optical cross-diffraction spikes
        const spikeH = Math.exp(-ady * ady * 260.0) * Math.exp(-adx * 3.1) * 0.62;
        const spikeV = Math.exp(-adx * adx * 260.0) * Math.exp(-ady * 3.1) * 0.62;
        const edgeFade = smoothstep(0.95, 0.62, r);

        const alpha = clamp01((core + halo + spikeH + spikeV) * edgeFade);
        const white = clamp01(core * 1.2 + (spikeH + spikeV) * 0.4);

        data[idx] = Math.round(218 + 37 * white);
        data[idx + 1] = Math.round(234 + 21 * white);
        data[idx + 2] = 255;
        data[idx + 3] = Math.round(alpha * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** Soft circular dust mote sprite for 3D foreground space dust parallax */
function createSpaceDustSpriteTexture(): THREE.CanvasTexture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const img = ctx.createImageData(size, size);
    const data = img.data;
    const half = (size - 1) * 0.5;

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
        const a = Math.exp(-r * r * 6.5) * smoothstep(0.95, 0.45, r);
        data[idx] = 225;
        data[idx + 1] = 238;
        data[idx + 2] = 255;
        data[idx + 3] = Math.round(clamp01(a) * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Generates an ultra-soft 256x256 multi-octave turbulent nebula wisp texture
 * for peripheral 3D aerial-perspective haze sprites (strictly zero alpha before edges).
 */
function createNebulaWispTexture(seed: number): THREE.Texture {
  const size = 256;
  const noise = new Noise3D(seed ^ 0x7f4a7c15);
  const data = new Uint8Array(size * size * 4);
  const half = (size - 1) * 0.5;

  for (let y = 0; y < size; y++) {
    const dy = (y - half) / half;
    for (let x = 0; x < size; x++) {
      const dx = (x - half) / half;
      const r = Math.hypot(dx, dy);
      const idx = (y * size + x) * 4;
      if (r >= 0.96) {
        data[idx] = 0;
        data[idx + 1] = 0;
        data[idx + 2] = 0;
        data[idx + 3] = 0;
        continue;
      }

      // Domain-warped organic interstellar dust wisp
      const wx = dx * 2.2 + (noise.fbm(dx * 2.1 + 3.4, dy * 2.1 - 1.7, 0.5, 3) - 0.5) * 1.1;
      const wy = dy * 2.6 + (noise.fbm(dx * 2.1 - 4.1, dy * 2.1 + 2.8, 1.3, 3) - 0.5) * 1.1;
      const fbm = noise.fbm(wx, wy, 0.8, 4);
      const ridge = noise.ridged(wx * 1.35 + 2.2, wy * 1.35 - 1.1, 2.1, 3);
      const radial = Math.pow(smoothstep(0.94, 0.08, r), 1.65);
      const density = clamp01((fbm * 0.68 + ridge * 0.32 - 0.16) * 1.45) * radial;

      const shade = Math.round(190 + 65 * clamp01(ridge));
      data[idx] = shade;
      data[idx + 1] = Math.min(255, shade + 6);
      data[idx + 2] = 255;
      data[idx + 3] = Math.round(density * 255);
    }
  }

  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const img = ctx.createImageData(size, size);
      img.data.set(data);
      ctx.putImageData(img, 0, 0);
      const tex = new THREE.CanvasTexture(canvas);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.needsUpdate = true;
      return tex;
    }
  }

  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** Intense tight stellar core + subtle diffraction starburst spikes */
function createSunCoreTexture(): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const cx = size / 2;
    const grad = ctx.createRadialGradient(cx, cx, 0, cx, cx, cx);
    grad.addColorStop(0.0, 'rgba(255,255,250,1.0)');
    grad.addColorStop(0.08, 'rgba(255,246,222,0.96)');
    grad.addColorStop(0.22, 'rgba(255,222,168,0.52)');
    grad.addColorStop(0.48, 'rgba(155,204,255,0.14)');
    grad.addColorStop(0.8, 'rgba(72,126,205,0.03)');
    grad.addColorStop(1.0, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);

    // Delicate 6-point optical diffraction spikes
    ctx.save();
    ctx.translate(cx, cx);
    for (let i = 0; i < 3; i++) {
      ctx.save();
      ctx.rotate((i * Math.PI) / 3);
      const spk = ctx.createLinearGradient(-cx * 0.85, 0, cx * 0.85, 0);
      spk.addColorStop(0.0, 'rgba(180,220,255,0)');
      spk.addColorStop(0.36, 'rgba(220,238,255,0.12)');
      spk.addColorStop(0.5, 'rgba(255,250,235,0.55)');
      spk.addColorStop(0.64, 'rgba(220,238,255,0.12)');
      spk.addColorStop(1.0, 'rgba(180,220,255,0)');
      ctx.fillStyle = spk;
      ctx.fillRect(-cx * 0.85, -1.5, cx * 1.7, 3);
      ctx.restore();
    }
    ctx.restore();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** J.J. Abrams / Galactic Reign long horizontal anamorphic cyan-gold lens streak */
function createAnamorphicStreakTexture(): THREE.CanvasTexture {
  const w = 512;
  const h = 64;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const img = ctx.createImageData(w, h);
    const data = img.data;
    const hw = (w - 1) * 0.5;
    const hh = (h - 1) * 0.5;

    for (let y = 0; y < h; y++) {
      const ny = Math.abs((y - hh) / hh);
      const vertCore = Math.exp(-ny * ny * 38.0);
      const vertSoft = 0.35 * Math.exp(-ny * ny * 6.5);
      const vertEdge = smoothstep(0.98, 0.55, ny);

      for (let x = 0; x < w; x++) {
        const nx = Math.abs((x - hw) / hw);
        const horizCore = Math.exp(-nx * 2.4);
        const horizWide = 0.55 * Math.exp(-nx * 1.15);
        const horizEdge = smoothstep(0.99, 0.72, nx);

        const intensity = clamp01((vertCore * horizCore + vertSoft * horizWide) * vertEdge * horizEdge);
        const centerWarm = Math.exp(-nx * 5.2);

        // Warm white-gold center transitioning into classic cyan-ice anamorphic wings
        const r = Math.round(115 + 140 * centerWarm);
        const g = Math.round(198 + 54 * centerWarm);
        const b = Math.round(255 - 18 * centerWarm);

        const idx = (y * w + x) * 4;
        data[idx] = r;
        data[idx + 1] = g;
        data[idx + 2] = b;
        data[idx + 3] = Math.round(intensity * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Soft translucent optical iris bokeh ghost ring for lens flare rig */
function createIrisGhostTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const img = ctx.createImageData(size, size);
    const data = img.data;
    const half = (size - 1) * 0.5;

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
        const ring = Math.exp(-Math.pow((r - 0.68) / 0.14, 2)) * 0.65;
        const fill = smoothstep(0.88, 0.25, r) * 0.26;
        const alpha = clamp01((ring + fill) * smoothstep(0.95, 0.78, r));
        data[idx] = 175;
        data[idx + 1] = 222;
        data[idx + 2] = 255;
        data[idx + 3] = Math.round(alpha * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Generates a rich 1024x512 seamless equirectangular deep-space nebula skybox
 * with layered Prussian-blue/teal/Carina-gold volumetric gas clouds and dark dust lanes
 * (NO garish purple, NO magnified blocky skybox stars).
 */
function createNebulaSkyboxTexture(seed: number, _quality: GraphicsQuality): THREE.CanvasTexture {
  const rng = new Mulberry32(seed ^ 0x9e3779b9);
  const noise = new Noise3D(seed ^ 0x3c6ef372);
  const palette = rng.pick(NEBULA_PALETTES);

  const width = 1024;
  const height = 512;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const img = ctx.createImageData(width, height);
    const data = img.data;

    // Tilt the galactic plane slightly for dynamic diagonal framing
    const tilt = rng.range(-0.34, 0.34);
    const cosT = Math.cos(tilt);
    const sinT = Math.sin(tilt);
    const phaseLon = rng.range(0, Math.PI * 2);

    const cosPhi = new Float32Array(width);
    const sinPhi = new Float32Array(width);
    for (let x = 0; x < width; x++) {
      const phi = (x / width) * Math.PI * 2 + phaseLon;
      cosPhi[x] = Math.cos(phi);
      sinPhi[x] = Math.sin(phi);
    }

    for (let y = 0; y < height; y++) {
      const v = y / (height - 1);
      const theta = v * Math.PI;
      const sinTheta = Math.sin(theta);
      const cosTheta = Math.cos(theta);

      // Base deep space vertical gradient
      const bgMix = v < 0.5 ? v * 2 : (1 - v) * 2;
      const baseR =
        v < 0.5
          ? palette.baseTop[0] + (palette.baseMid[0] - palette.baseTop[0]) * bgMix
          : palette.baseBot[0] + (palette.baseMid[0] - palette.baseBot[0]) * bgMix;
      const baseG =
        v < 0.5
          ? palette.baseTop[1] + (palette.baseMid[1] - palette.baseTop[1]) * bgMix
          : palette.baseBot[1] + (palette.baseMid[1] - palette.baseBot[1]) * bgMix;
      const baseB =
        v < 0.5
          ? palette.baseTop[2] + (palette.baseMid[2] - palette.baseTop[2]) * bgMix
          : palette.baseBot[2] + (palette.baseMid[2] - palette.baseBot[2]) * bgMix;

      const rowOff = y * width * 4;

      for (let x = 0; x < width; x++) {
        const sx = sinTheta * cosPhi[x];
        const sy = cosTheta;
        const sz = sinTheta * sinPhi[x];

        // Tilted galactic plane normal distance
        const gy = sy * cosT - sx * sinT;
        const gx = sx * cosT + sy * sinT;
        const gz = sz;

        // Broad sweeping galactic belt + wide outer glow
        const planeBand = Math.exp(-gy * gy * 6.2);
        const wideSweep = Math.exp(-gy * gy * 1.65);

        // Anisotropic double-warped coordinates stretched smoothly along the galactic plane
        // so gas clouds form sweeping cosmic rivers instead of uniform medium-scale blobs
        const macroWarpA = noise.fbm(gx * 1.05 + 3.7, gy * 2.1 - 1.4, gz * 1.05 + 2.3, 3);
        const macroWarpB = noise.fbm(gx * 1.35 - 4.2, gy * 2.6 + 2.1, gz * 1.35 - 5.1, 3);
        const wx = gx * 1.25 + (macroWarpA - 0.5) * 1.85;
        const wy = gy * 3.8 + (macroWarpB - 0.5) * 1.25;
        const wz = gz * 1.25 + (macroWarpA - 0.5) * 1.85;

        const coolVeil =
          smoothstep(0.38, 0.82, noise.fbm(wx, wy * 0.85, wz, 4)) * (0.14 + 0.86 * wideSweep);
        const warmStream =
          smoothstep(0.46, 0.84, noise.fbm(wx * 1.18 + 9.4, wy * 1.15 - 2.1, wz * 1.18 - 6.8, 4)) *
          planeBand;
        // Delicate luminous filamentous ridges running along the sweeping dust river
        const filament =
          Math.pow(
            smoothstep(0.54, 0.9, noise.ridged(wx * 1.45 - 5.1, wy * 1.9, wz * 1.45 + 8.3, 4)),
            1.35,
          ) * planeBand;

        // Sweeping dark cosmic absorption dust lanes carving dramatic contrast through the plane
        const riftNoise = noise.fbm(wx * 1.7 + 2.1, wy * 2.3, wz * 1.7 - 3.3, 3);
        const darkRift = smoothstep(0.44, 0.66, riftNoise) * Math.exp(-gy * gy * 15.0);
        const transmit = 1.0 - darkRift * 0.84;

        let r =
          baseR +
          (palette.cloudCool[0] * coolVeil * 0.34 +
            palette.cloudWarm[0] * warmStream * 0.34 +
            palette.dustHighlight[0] * filament * 0.36) *
            transmit;
        let g =
          baseG +
          (palette.cloudCool[1] * coolVeil * 0.34 +
            palette.cloudWarm[1] * warmStream * 0.34 +
            palette.dustHighlight[1] * filament * 0.36) *
            transmit;
        let b =
          baseB +
          (palette.cloudCool[2] * coolVeil * 0.38 +
            palette.cloudWarm[2] * warmStream * 0.32 +
            palette.dustHighlight[2] * filament * 0.4) *
            transmit;

        // Subtle dark void clamping so deep space stays high-contrast
        r = Math.min(255, Math.max(0, r));
        g = Math.min(255, Math.max(0, g));
        b = Math.min(255, Math.max(0, b));

        const idx = rowOff + x * 4;
        data[idx] = r;
        data[idx + 1] = g;
        data[idx + 2] = b;
        data[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  return tex;
}

interface PlanetTextureSet {
  surfaceTex: THREE.CanvasTexture;
  bumpTex: THREE.CanvasTexture;
  roughnessTex: THREE.CanvasTexture;
  emissiveTex: THREE.CanvasTexture;
  cloudTex: THREE.CanvasTexture;
  isGasGiant: boolean;
  isVolcanic: boolean;
}

/**
 * Generates coordinated 1024x512 procedural equirectangular planetary PBR maps:
 * albedo, bumpMap, roughnessMap, night-side emissiveMap, and translucent storm cloudMap.
 */
function createPlanetTextureSet(planetColor: string, seed: number): PlanetTextureSet {
  const rng = new Mulberry32(seed ^ 0x517cc1b7);
  const noiseA = new Noise3D(seed ^ 0x6a09e667);
  const noiseB = new Noise3D(seed ^ 0xbb67ae85);
  const cloudNoise = new Noise3D(seed ^ 0xa54ff53a);

  const w = 1024;
  const h = 512;

  const baseCol = new THREE.Color(planetColor || '#3b82f6');
  const hsl = { h: 0, s: 0, l: 0 };
  baseCol.getHSL(hsl);

  const isGasGiant = rng.chance(0.32);
  // Warm reddish-orange worlds can exhibit volcanic night fissures; temperate/blue worlds get city grids
  const isVolcanic = !isGasGiant && (hsl.h < 0.1 || hsl.h > 0.92) && hsl.s > 0.35;

  const oceanDeep = baseCol.clone().multiplyScalar(0.24).lerp(new THREE.Color('#07172b'), 0.45);
  const oceanShallow = baseCol.clone().multiplyScalar(0.55).lerp(new THREE.Color('#0d4066'), 0.35);
  const landLow = isVolcanic
    ? new THREE.Color('#271d1b')
    : baseCol.clone().offsetHSL(0.08, -0.18, -0.08).lerp(new THREE.Color('#4d5e48'), 0.38);
  const landMid = isVolcanic
    ? new THREE.Color('#4a2d24')
    : baseCol.clone().offsetHSL(0.05, -0.22, 0.08).lerp(new THREE.Color('#7a6c54'), 0.45);
  const landPeak = isVolcanic
    ? new THREE.Color('#6b4d42')
    : baseCol.clone().lerp(new THREE.Color('#c8c2b4'), 0.58);
  const iceCol = new THREE.Color('#dce6f2');

  // Gas giant palette bands
  const bandA = baseCol.clone().lerp(new THREE.Color('#d8c6a8'), 0.34);
  const bandB = baseCol.clone().multiplyScalar(0.46);
  const bandC = baseCol.clone().offsetHSL(0.04, 0.08, 0.16);

  const surfaceCanvas = document.createElement('canvas');
  surfaceCanvas.width = w;
  surfaceCanvas.height = h;
  const sctx = surfaceCanvas.getContext('2d');

  const bumpCanvas = document.createElement('canvas');
  bumpCanvas.width = w;
  bumpCanvas.height = h;
  const bctx = bumpCanvas.getContext('2d');

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = w;
  roughCanvas.height = h;
  const rctx = roughCanvas.getContext('2d');

  const emissiveCanvas = document.createElement('canvas');
  emissiveCanvas.width = w;
  emissiveCanvas.height = h;
  const ectx = emissiveCanvas.getContext('2d');

  const cloudCanvas = document.createElement('canvas');
  cloudCanvas.width = w;
  cloudCanvas.height = h;
  const cctx = cloudCanvas.getContext('2d');

  if (sctx && bctx && rctx && ectx && cctx) {
    const sImg = sctx.createImageData(w, h);
    const bImg = bctx.createImageData(w, h);
    const rImg = rctx.createImageData(w, h);
    const eImg = ectx.createImageData(w, h);
    const cImg = cctx.createImageData(w, h);

    const sData = sImg.data;
    const bData = bImg.data;
    const rData = rImg.data;
    const eData = eImg.data;
    const cData = cImg.data;

    const cosPhi = new Float32Array(w);
    const sinPhi = new Float32Array(w);
    for (let x = 0; x < w; x++) {
      const phi = (x / w) * Math.PI * 2;
      cosPhi[x] = Math.cos(phi);
      sinPhi[x] = Math.sin(phi);
    }

    // Generate deterministic impact crater centers on rocky/terrestrial worlds
    const craterCount = isGasGiant ? 0 : 14;
    const craters: Array<{ x: number; y: number; z: number; radius: number }> = [];
    for (let i = 0; i < craterCount; i++) {
      const u = rng.range(-0.82, 0.82);
      const a = rng.range(0, Math.PI * 2);
      const sr = Math.sqrt(1 - u * u);
      craters.push({
        x: sr * Math.cos(a),
        y: u,
        z: sr * Math.sin(a),
        radius: rng.range(0.055, 0.145),
      });
    }

    // Gas giant storm oval center
    const stormU = rng.range(-0.42, 0.42);
    const stormPhi = rng.range(0, Math.PI * 2);
    const stormSr = Math.sqrt(1 - stormU * stormU);
    const stormX = stormSr * Math.cos(stormPhi);
    const stormY = stormU;
    const stormZ = stormSr * Math.sin(stormPhi);

    const seaLevel = isVolcanic ? 0.34 : rng.range(0.45, 0.56);

    for (let y = 0; y < h; y++) {
      const theta = ((y + 0.5) / h) * Math.PI;
      const sinTheta = Math.sin(theta);
      const cosTheta = Math.cos(theta);
      const absLat = Math.abs(cosTheta);
      const rowOff = y * w * 4;

      for (let x = 0; x < w; x++) {
        const nx = sinTheta * cosPhi[x];
        const ny = cosTheta;
        const nz = sinTheta * sinPhi[x];
        const idx = rowOff + x * 4;

        let albedoR = 0;
        let albedoG = 0;
        let albedoB = 0;
        let heightVal = 0.5;
        let roughVal = 0.85;
        let emR = 0;
        let emG = 0;
        let emB = 0;

        if (isGasGiant) {
          // Zonal shear jet streams + turbulent storm bands
          const turb = noiseA.fbm(nx * 3.8, ny * 5.2, nz * 3.8, 4);
          const fine = noiseB.fbm(nx * 9.5 + turb * 1.6, ny * 14.0, nz * 9.5 - turb * 1.6, 3);
          const latWarp = ny + (turb - 0.5) * 0.18 + (fine - 0.5) * 0.045;
          const bandWave = 0.5 + 0.5 * Math.sin(latWarp * 22.0 + turb * 3.4);
          const subBand = 0.5 + 0.5 * Math.cos(latWarp * 46.0 - fine * 2.5);

          // Mix zonal colors
          const t1 = clamp01(bandWave * 0.72 + subBand * 0.28);
          albedoR = bandB.r + (bandA.r - bandB.r) * t1;
          albedoG = bandB.g + (bandA.g - bandB.g) * t1;
          albedoB = bandB.b + (bandA.b - bandB.b) * t1;

          const accentMix = smoothstep(0.62, 0.92, subBand) * 0.42;
          albedoR += (bandC.r - albedoR) * accentMix;
          albedoG += (bandC.g - albedoG) * accentMix;
          albedoB += (bandC.b - albedoB) * accentMix;

          // Great anticyclonic storm oval
          const dLat = (ny - stormY) * 2.1;
          const dLon = Math.hypot(nx - stormX, nz - stormZ);
          const stormDist = Math.hypot(dLon, dLat);
          if (stormDist < 0.26) {
            const st = smoothstep(0.26, 0.04, stormDist);
            const swirl = 0.5 + 0.5 * Math.sin(stormDist * 42.0 + turb * 5.0);
            albedoR = albedoR * (1 - st * 0.7) + (0.88 * (0.75 + 0.25 * swirl)) * st * 0.7;
            albedoG = albedoG * (1 - st * 0.7) + (0.62 * (0.75 + 0.25 * swirl)) * st * 0.7;
            albedoB = albedoB * (1 - st * 0.7) + (0.44 * (0.75 + 0.25 * swirl)) * st * 0.7;
          }

          // Subtle polar darkening
          const polarDark = smoothstep(0.74, 0.98, absLat);
          albedoR *= 1 - polarDark * 0.32;
          albedoG *= 1 - polarDark * 0.26;
          albedoB *= 1 - polarDark * 0.14;

          heightVal = 0.45 + fine * 0.22 + bandWave * 0.16;
          roughVal = 0.68 + fine * 0.2;

          // Subtle deep atmospheric lightning / thermal bands on night side
          const stormSpark = smoothstep(0.78, 0.94, fine) * smoothstep(0.55, 0.82, turb) * (1 - polarDark);
          emR = stormSpark * 0.35;
          emG = stormSpark * 0.52;
          emB = stormSpark * 0.72;
        } else {
          // Terrestrial / Rocky planet: continents + ridged mountain chains + canyons + craters + ice caps
          const warp = noiseB.fbm(nx * 2.4 + 3.1, ny * 2.4 - 1.4, nz * 2.4 + 5.2, 3);
          const cont = noiseA.fbm(
            nx * 2.7 + (warp - 0.5) * 0.65,
            ny * 2.7 + (warp - 0.5) * 0.65,
            nz * 2.7 + (warp - 0.5) * 0.65,
            5,
          );
          const ridges = noiseB.ridged(nx * 5.8 - 2.2, ny * 5.8 + 1.8, nz * 5.8 + 4.1, 4);
          const detail = noiseA.sample(nx * 22.0, ny * 22.0, nz * 22.0);

          let elev = cont * 0.74 + ridges * 0.26;

          // Carve crisp crater rims & depressions onto land
          let craterRimBoost = 0;
          if (elev > seaLevel - 0.03) {
            for (let c = 0; c < craterCount; c++) {
              const cr = craters[c];
              const d = Math.hypot(nx - cr.x, ny - cr.y, nz - cr.z);
              if (d < cr.radius * 1.3) {
                const u = d / cr.radius;
                if (u < 0.82) {
                  // Bowl depression
                  elev -= (1 - (u / 0.82) * (u / 0.82)) * 0.14;
                } else {
                  // Raised impact rim
                  const rim = Math.exp(-Math.pow((u - 0.96) / 0.16, 2));
                  elev += rim * 0.095;
                  craterRimBoost += rim * 0.18;
                }
              }
            }
          }

          // Polar ice caps with organic coastline noise
          const polarLine = 0.79 + (cont - 0.5) * 0.14 + (detail - 0.5) * 0.04;
          const isIce = !isVolcanic && absLat > polarLine;

          if (isIce) {
            const iceBlend = smoothstep(polarLine, polarLine + 0.055, absLat);
            albedoR = landMid.r + (iceCol.r - landMid.r) * iceBlend;
            albedoG = landMid.g + (iceCol.g - landMid.g) * iceBlend;
            albedoB = landMid.b + (iceCol.b - landMid.b) * iceBlend;
            heightVal = 0.55 + ridges * 0.25 + detail * 0.08;
            roughVal = 0.34 + detail * 0.14;
          } else if (elev < seaLevel) {
            // Ocean or dark basalt basin
            const depth = clamp01((seaLevel - elev) / Math.max(0.05, seaLevel));
            const coast = smoothstep(0.22, 0.0, depth);
            albedoR = oceanDeep.r + (oceanShallow.r - oceanDeep.r) * coast;
            albedoG = oceanDeep.g + (oceanShallow.g - oceanDeep.g) * coast;
            albedoB = oceanDeep.b + (oceanShallow.b - oceanDeep.b) * coast;
            heightVal = 0.18 + coast * 0.06;
            roughVal = isVolcanic ? 0.65 : 0.22 + (1 - coast) * 0.08;
          } else {
            // Continental land, canyons, mountain ranges
            const landH = clamp01((elev - seaLevel) / Math.max(0.08, 1 - seaLevel));
            const mountain = smoothstep(0.38, 0.82, landH + ridges * 0.25);
            const aridity = clamp01(noiseB.sample(nx * 4.5 + 8.0, ny * 4.5, nz * 4.5) * 0.7 + (1 - absLat) * 0.35);

            albedoR = landLow.r + (landMid.r - landLow.r) * aridity;
            albedoG = landLow.g + (landMid.g - landLow.g) * aridity;
            albedoB = landLow.b + (landMid.b - landLow.b) * aridity;

            albedoR += (landPeak.r - albedoR) * mountain;
            albedoG += (landPeak.g - albedoG) * mountain;
            albedoB += (landPeak.b - albedoB) * mountain;

            // Subtle crisp micro-contrast along crater rims & ridges
            const contrast = (detail - 0.5) * 0.1 + craterRimBoost * 0.15;
            albedoR = clamp01(albedoR + contrast);
            albedoG = clamp01(albedoG + contrast);
            albedoB = clamp01(albedoB + contrast);

            heightVal = clamp01(0.32 + landH * 0.44 + ridges * 0.22 + craterRimBoost);
            roughVal = clamp01(0.78 + detail * 0.16 - mountain * 0.06);

            // Night-side city grids (temperate coasts/plains) or glowing volcanic fissures
            if (isVolcanic) {
              const fissure = smoothstep(0.76, 0.91, ridges) * smoothstep(0.35, 0.7, detail);
              if (fissure > 0.02) {
                emR = fissure * 1.0;
                emG = fissure * 0.36;
                emB = fissure * 0.08;
              }
            } else if (absLat < 0.68 && landH < 0.34) {
              const metroRegion = smoothstep(0.56, 0.76, noiseB.fbm(nx * 7.5 + 1.2, ny * 7.5, nz * 7.5 - 2.4, 3));
              const coastalBonus = smoothstep(0.28, 0.02, landH);
              const gridDot = smoothstep(0.68, 0.89, noiseA.sample(nx * 54.0, ny * 54.0, nz * 54.0));
              const cityGlow = metroRegion * (0.35 + 0.65 * coastalBonus) * gridDot;
              if (cityGlow > 0.02) {
                emR = cityGlow * 1.0;
                emG = cityGlow * 0.76;
                emB = cityGlow * 0.38;
              }
            }
          }
        }

        // Translucent swirling atmospheric cloud layer (domain-warped trade winds & cyclones)
        const cWarp = cloudNoise.fbm(nx * 3.1 + 9.2, ny * 3.8, nz * 3.1 - 4.7, 3);
        const cStretch = cloudNoise.fbm(
          nx * 4.2 + (cWarp - 0.5) * 1.65,
          ny * 7.4 + (cWarp - 0.5) * 0.9,
          nz * 4.2 + (cWarp - 0.5) * 1.65,
          4,
        );
        const cloudDensity = isGasGiant
          ? smoothstep(0.56, 0.84, cStretch) * 0.38
          : smoothstep(0.49, 0.79, cStretch) * (isVolcanic ? 0.42 : 0.88);

        sData[idx] = Math.round(clamp01(albedoR) * 255);
        sData[idx + 1] = Math.round(clamp01(albedoG) * 255);
        sData[idx + 2] = Math.round(clamp01(albedoB) * 255);
        sData[idx + 3] = 255;

        const bByte = Math.round(clamp01(heightVal) * 255);
        bData[idx] = bByte;
        bData[idx + 1] = bByte;
        bData[idx + 2] = bByte;
        bData[idx + 3] = 255;

        const rByte = Math.round(clamp01(roughVal) * 255);
        rData[idx] = rByte;
        rData[idx + 1] = rByte;
        rData[idx + 2] = rByte;
        rData[idx + 3] = 255;

        eData[idx] = Math.round(clamp01(emR) * 255);
        eData[idx + 1] = Math.round(clamp01(emG) * 255);
        eData[idx + 2] = Math.round(clamp01(emB) * 255);
        eData[idx + 3] = 255;

        cData[idx] = isVolcanic ? 210 : 242;
        cData[idx + 1] = isVolcanic ? 190 : 247;
        cData[idx + 2] = isVolcanic ? 175 : 255;
        cData[idx + 3] = Math.round(clamp01(cloudDensity) * 255);
      }
    }

    sctx.putImageData(sImg, 0, 0);
    bctx.putImageData(bImg, 0, 0);
    rctx.putImageData(rImg, 0, 0);
    ectx.putImageData(eImg, 0, 0);
    cctx.putImageData(cImg, 0, 0);
  }

  const surfaceTex = new THREE.CanvasTexture(surfaceCanvas);
  surfaceTex.colorSpace = THREE.SRGBColorSpace;
  surfaceTex.wrapS = THREE.RepeatWrapping;
  surfaceTex.anisotropy = 4;

  const bumpTex = new THREE.CanvasTexture(bumpCanvas);
  bumpTex.colorSpace = THREE.NoColorSpace;
  bumpTex.wrapS = THREE.RepeatWrapping;

  const roughnessTex = new THREE.CanvasTexture(roughCanvas);
  roughnessTex.colorSpace = THREE.NoColorSpace;
  roughnessTex.wrapS = THREE.RepeatWrapping;

  const emissiveTex = new THREE.CanvasTexture(emissiveCanvas);
  emissiveTex.colorSpace = THREE.SRGBColorSpace;
  emissiveTex.wrapS = THREE.RepeatWrapping;

  const cloudTex = new THREE.CanvasTexture(cloudCanvas);
  cloudTex.colorSpace = THREE.SRGBColorSpace;
  cloudTex.wrapS = THREE.RepeatWrapping;

  return { surfaceTex, bumpTex, roughnessTex, emissiveTex, cloudTex, isGasGiant, isVolcanic };
}

/** High-resolution multi-band planetary ring texture with Cassini/Encke divisions & fine ringlets */
function createPlanetaryRingTexture(planetColor: string, seed: number): THREE.CanvasTexture {
  const rng = new Mulberry32(seed ^ 0x2f6e2b1);
  const w = 1024;
  const h = 16;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const icy = new THREE.Color(planetColor).lerp(new THREE.Color('#cbd5e1'), 0.62);
    const warm = icy.clone().lerp(new THREE.Color('#e8c996'), 0.45);
    const darkDust = icy.clone().multiplyScalar(0.55);

    const gapAStart = rng.range(0.36, 0.44);
    const gapAEnd = gapAStart + rng.range(0.045, 0.07);
    const gapBStart = rng.range(0.68, 0.76);
    const gapBEnd = gapBStart + rng.range(0.022, 0.036);

    for (let x = 0; x < w; x++) {
      const u = x / (w - 1);
      const innerFade = smoothstep(0.0, 0.09, u);
      const outerFade = smoothstep(1.0, 0.86, u);
      const edgeFade = innerFade * outerFade;

      // Crisp orbital resonance gaps
      let gap = 1.0;
      if (u > gapAStart && u < gapAEnd) gap = 0.04;
      else if (u > gapBStart && u < gapBEnd) gap = 0.1;

      const macroBand = 0.58 + 0.42 * Math.sin(u * 26.0 + 0.7);
      const fineRinglet = 0.62 + 0.38 * Math.sin(u * 190.0 + Math.cos(u * 42.0) * 1.4);
      const microGrain = 0.85 + 0.15 * Math.sin(u * 520.0 + rng.range(-0.2, 0.2));

      const alpha = clamp01(edgeFade * gap * macroBand * fineRinglet * microGrain * 0.78);
      const col = new THREE.Color().copy(u < gapAStart ? warm : icy).lerp(darkDust, (1 - fineRinglet) * 0.45);

      ctx.fillStyle = `rgba(${Math.round(col.r * 255)},${Math.round(col.g * 255)},${Math.round(col.b * 255)},${alpha})`;
      ctx.fillRect(x, 0, 1, h);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

/**
 * Custom GLSL planetary ring shader with analytical sphere shadow cast by the planet
 * along uSunDir so the ring smoothly darkens behind the night hemisphere.
 */
function createPlanetaryRingMaterial(
  ringTex: THREE.Texture,
  sunDir: THREE.Vector3,
  planetCenter: THREE.Vector3,
  planetRadius: number,
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uMap: { value: ringTex },
      uSunDir: { value: sunDir.clone().normalize() },
      uPlanetCenter: { value: planetCenter.clone() },
      uPlanetRadius: { value: planetRadius },
    },
    vertexShader: `
      varying vec2 vUv;
      varying vec3 vWorldPos;
      void main() {
        vUv = uv;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      uniform sampler2D uMap;
      uniform vec3 uSunDir;
      uniform vec3 uPlanetCenter;
      uniform float uPlanetRadius;
      varying vec2 vUv;
      varying vec3 vWorldPos;

      void main() {
        vec4 texel = texture2D(uMap, vUv);
        if (texel.a < 0.01) discard;

        // Analytical planet-sphere shadow projection along uSunDir
        vec3 rel = vWorldPos - uPlanetCenter;
        float proj = dot(rel, uSunDir);
        float lit = 1.0;
        if (proj < 0.0) {
          vec3 closest = rel - uSunDir * proj;
          float perpDist = length(closest);
          lit = smoothstep(uPlanetRadius * 0.96, uPlanetRadius * 1.045, perpDist);
        }

        // Subtle forward-scatter glint when looking near the sunlit angle
        vec3 viewDir = normalize(cameraPosition - vWorldPos);
        float scatter = 0.88 + 0.28 * pow(max(0.0, dot(-viewDir, uSunDir)), 2.5);
        float shade = mix(0.055, scatter, lit);
        gl_FragColor = vec4(texel.rgb * shade, texel.a * mix(0.85, 1.0, lit));
      }
    `,
    transparent: true,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
}

/**
 * Sunlit-Only Atmospheric Scattering Shader:
 * Luminous blue/amber Rayleigh halo hugs ONLY the sunlit limb and fades cleanly to pure black
 * across the terminator (ZERO glow on the dark night side!).
 */
function createAtmosphereLimbMaterial(
  colorHex: string,
  sunDir: THREE.Vector3,
  isVolcanic: boolean,
): THREE.ShaderMaterial {
  const base = new THREE.Color(colorHex || '#38bdf8');
  const dayCol = isVolcanic
    ? base.clone().lerp(new THREE.Color('#ff9d52'), 0.55)
    : base.clone().lerp(new THREE.Color('#60c5ff'), 0.55);
  const terminatorCol = isVolcanic ? new THREE.Color('#ff5e2b') : new THREE.Color('#f59e56');

  return new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: dayCol },
      uTerminatorColor: { value: terminatorCol },
      uSunDir: { value: sunDir.clone().normalize() },
    },
    vertexShader: `
      varying vec3 vWorldNormal;
      varying vec3 vWorldPos;
      void main() {
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vWorldPos = worldPos.xyz;
        vWorldNormal = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: `
      uniform vec3 uColor;
      uniform vec3 uTerminatorColor;
      uniform vec3 uSunDir;
      varying vec3 vWorldNormal;
      varying vec3 vWorldPos;

      void main() {
        vec3 N = normalize(vWorldNormal);
        vec3 V = normalize(cameraPosition - vWorldPos);
        float ndotv = clamp(dot(N, V), 0.0, 1.0);
        float fresnel = pow(1.0 - ndotv, 3.6);

        float ndotl = dot(N, uSunDir);
        // Strictly sunlit limb scattering — vanishes completely across the dark terminator
        float sunMask = smoothstep(-0.25, 0.55, ndotl);
        float sunsetBand = smoothstep(-0.22, 0.08, ndotl) * (1.0 - smoothstep(0.08, 0.42, ndotl));

        vec3 scatterCol = mix(uColor, uTerminatorColor, sunsetBand * 0.58);
        float alpha = fresnel * sunMask * 1.18;
        gl_FragColor = vec4(scatterCol * (1.05 + 0.45 * sunMask), alpha);
      }
    `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.FrontSide,
  });
}

/**
 * Outer BackSide atmospheric corona halo that blooms gently off ONLY the sunlit crescent limb
 * into deep black space with zero hard geometric edge.
 */
function createAtmosphereOuterHaloMaterial(
  colorHex: string,
  sunDir: THREE.Vector3,
  isVolcanic: boolean,
): THREE.ShaderMaterial {
  const base = new THREE.Color(colorHex || '#38bdf8');
  const haloCol = isVolcanic
    ? base.clone().lerp(new THREE.Color('#ff8844'), 0.55)
    : base.clone().lerp(new THREE.Color('#4db8ff'), 0.62);

  return new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: haloCol },
      uSunDir: { value: sunDir.clone().normalize() },
    },
    vertexShader: `
      varying vec3 vWorldNormal;
      varying vec3 vWorldPos;
      void main() {
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vWorldPos = worldPos.xyz;
        vWorldNormal = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: `
      uniform vec3 uColor;
      uniform vec3 uSunDir;
      varying vec3 vWorldNormal;
      varying vec3 vWorldPos;

      void main() {
        vec3 N = normalize(vWorldNormal);
        vec3 V = normalize(cameraPosition - vWorldPos);
        // On BackSide sphere, dot(-N, V) fades cleanly to 0 at the outer silhouette edge
        float edgeFalloff = pow(clamp(dot(-N, V), 0.0, 1.0), 4.8);
        float sunMask = smoothstep(-0.25, 0.55, dot(N, uSunDir));
        float intensity = edgeFalloff * sunMask * 0.62;
        gl_FragColor = vec4(uColor, intensity);
      }
    `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.BackSide,
  });
}

interface IrisGhostEntry {
  sprite: THREE.Sprite;
  offsetFactor: number;
  baseScale: number;
  baseOpacity: number;
}

interface NebulaWispEntry {
  sprite: THREE.Sprite;
  baseY: number;
  baseOpacity: number;
  driftPhase: number;
  driftAmp: number;
  driftFreq: number;
  baseRot: number;
  rotSpeed: number;
}

export class SpaceEnvironment {
  public readonly group = new THREE.Group();
  private readonly disposables: Array<{ dispose: () => void }> = [];
  private planetMesh: THREE.Mesh | null = null;
  private cloudMesh: THREE.Mesh | null = null;
  private dustPoints: THREE.Points | null = null;
  private wispGroup: THREE.Group | null = null;
  private nebulaWisps: NebulaWispEntry[] = [];
  private envRenderTarget: THREE.WebGLRenderTarget | null = null;
  private attachedScene: THREE.Scene | null = null;

  // Sun & Anamorphic Lens Flare rig state
  private readonly sunDir = new THREE.Vector3(0.65, 0.35, -0.67).normalize();
  private readonly planetWorldPos = new THREE.Vector3(220, -110, -580);
  private planetRadius = 185;
  private sunCoreSprite: THREE.Sprite | null = null;
  private anamorphicStreakSprite: THREE.Sprite | null = null;
  private irisGhosts: IrisGhostEntry[] = [];
  private readonly tmpCamDir = new THREE.Vector3();
  private readonly tmpGhostPos = new THREE.Vector3();

  constructor() {
    this.group.name = 'space_environment';
  }

  public getSunDirection(out = new THREE.Vector3()): THREE.Vector3 {
    return out.copy(this.sunDir);
  }

  public getPlanetWorldPosition(out = new THREE.Vector3()): THREE.Vector3 {
    return out.copy(this.planetWorldPos);
  }

  public getPlanetRadius(): number {
    return this.planetRadius;
  }

  public build(
    scene: THREE.Scene,
    renderer: THREE.WebGLRenderer,
    setup: BattleSetup,
    quality: GraphicsQuality,
  ): void {
    this.dispose();
    this.attachedScene = scene;

    const rng = new Mulberry32(setup.nebulaSeed ^ setup.seed);
    const paletteRng = new Mulberry32(setup.nebulaSeed ^ 0x9e3779b9);
    const activePalette = paletteRng.pick(NEBULA_PALETTES);

    // 1. Seeded Deep-Space Volumetric Nebula Skybox (1024x512 seamless equirectangular)
    const skyTex = createNebulaSkyboxTexture(setup.nebulaSeed, quality);
    const skyGeo = new THREE.SphereGeometry(2400, 36, 24);
    const skyMat = new THREE.MeshBasicMaterial({
      map: skyTex,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    });
    const skyMesh = new THREE.Mesh(skyGeo, skyMat);
    skyMesh.name = 'nebula_skybox';
    this.group.add(skyMesh);
    this.disposables.push(skyTex, skyGeo, skyMat);

    // 2. Pinpoint Realistic 4-Tier Astronomical Starfield (ZERO blurry squares!)
    const starSprite = createStarSpriteTexture();
    const heroCrossSprite = createHeroStarCrossSpriteTexture();
    this.disposables.push(starSprite, heroCrossSprite);

    const qualityScale = quality === 'low' ? 0.58 : quality === 'medium' ? 0.82 : 1.0;
    const faintCount = Math.round(2400 * qualityScale);
    const medCount = Math.round(640 * qualityScale);
    const brightCount = Math.round(70 * qualityScale);
    const glintHeroCount = Math.round(40 * qualityScale);

    // Tier 1: Dense faint background pinpoint stars
    this.group.add(
      this.createStarLayer(rng, faintCount, 1450, 2100, 1.45, 0.38, 0.84, starSprite),
    );
    // Tier 2: Crisp medium stars (~25% brighter visibility)
    this.group.add(
      this.createStarLayer(rng, medCount, 1180, 1820, 3.05, 0.72, 1.0, starSprite),
    );
    // Tier 3: Bright stellar-temperature hero stars
    this.group.add(
      this.createStarLayer(rng, brightCount, 1040, 1680, 5.2, 0.92, 1.0, starSprite),
    );
    // Tier 4: Top ~40 brightest hero stars with delicate soft 4-point cross-diffraction glint
    this.group.add(
      this.createStarLayer(rng, glintHeroCount, 980, 1550, 11.5, 0.94, 1.0, heroCrossSprite),
    );

    // 3. 3D Foreground Space Dust Motes ([-260..260]) for instant 3D camera speed & depth
    const dustSprite = createSpaceDustSpriteTexture();
    this.disposables.push(dustSprite);
    const dustCount = quality === 'low' ? 240 : quality === 'medium' ? 460 : 720;
    this.dustPoints = this.createSpaceDustLayer(rng, dustCount, dustSprite);
    this.group.add(this.dustPoints);

    // 3b. Subtle 3D Volumetric Deep-Space Dust Wisps in arena periphery for sweeping aerial perspective
    this.buildVolumetricNebulaWisps(rng, setup.nebulaSeed, activePalette, quality);

    // 4. Orbital Planet Position + Key Star Positioned Behind/Beside Planet's Sunlit Edge
    const planetSide = rng.chance(0.5) ? 1 : -1;
    this.planetRadius = rng.range(172, 214);
    this.planetWorldPos.set(
      planetSide * rng.range(165, 275),
      rng.range(-148, -78),
      -rng.range(520, 650),
    );

    // Place the distant sun just past the planet's upper-outer limb so the planet shows
    // a dramatic glowing crescent terminator AND ships receive high-contrast raking starlight!
    this.sunDir
      .set(
        planetSide * rng.range(0.62, 0.84),
        rng.range(0.24, 0.42),
        -rng.range(0.42, 0.62),
      )
      .normalize();

    // 5. High-Contrast Filmic Lighting Rig calibrated for dynamic explosion PointLights
    // Crisp directional warm-white key star so sunlit hull armor gleams while shadow sides stay dramatic
    const keyLight = new THREE.DirectionalLight(0xfff3df, 2.85);
    keyLight.position.copy(this.sunDir).multiplyScalar(950);
    this.group.add(keyLight);

    // Refined cool planetary bounce fill on opposite flank so dark hull silhouettes still read crisply
    // while preserving deep shadow pockets that catch fiery orange/cyan bounce from nearby explosions
    const rimLight = new THREE.DirectionalLight(0x5da4f5, 0.38);
    rimLight.position.set(
      -this.sunDir.x * 680 + planetSide * 180,
      -260,
      -this.sunDir.z * 680 + 220,
    );
    this.group.add(rimLight);

    // Disciplined hemisphere ambient (~0.19) so shadowed armor flanks pop under dynamic combat PointLights
    const hemiLight = new THREE.HemisphereLight(0x6da6e6, 0x060a14, 0.19);
    this.group.add(hemiLight);

    // 6. J.J. Abrams / Galactic Reign Sun + Anamorphic Horizontal Lens Flare Rig
    this.buildSunAnamorphicRig();

    // 7. Photorealistic Orbital Planet Assembly
    const planetGroup = new THREE.Group();
    planetGroup.name = 'orbital_planet_group';
    planetGroup.position.copy(this.planetWorldPos);
    planetGroup.rotation.z = rng.range(-0.32, 0.32);

    const planetMaps = createPlanetTextureSet(setup.planetColor, setup.nebulaSeed);
    const planetGeo = new THREE.SphereGeometry(this.planetRadius, 64, 48);
    const planetMat = new THREE.MeshStandardMaterial({
      map: planetMaps.surfaceTex,
      bumpMap: planetMaps.bumpTex,
      bumpScale: planetMaps.isGasGiant ? 0.35 : 2.8,
      roughnessMap: planetMaps.roughnessTex,
      roughness: 1.0,
      metalness: 0.06,
      emissive: new THREE.Color('#ffffff'),
      emissiveMap: planetMaps.emissiveTex,
      emissiveIntensity: planetMaps.isVolcanic ? 1.15 : 0.92,
    });

    // Inject world-space terminator mask so city lights / volcanic fissures glow ONLY on the dark night side!
    const planetSunUniform = { value: this.sunDir.clone() };
    planetMat.onBeforeCompile = (shader) => {
      shader.uniforms.uPlanetSunDir = planetSunUniform;
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          '#include <common>\nvarying vec3 vPlanetWorldNormal;',
        )
        .replace(
          '#include <defaultnormal_vertex>',
          '#include <defaultnormal_vertex>\nvPlanetWorldNormal = normalize(mat3(modelMatrix) * objectNormal);',
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          '#include <common>\nuniform vec3 uPlanetSunDir;\nvarying vec3 vPlanetWorldNormal;',
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
          float nightSideMask = smoothstep(0.14, -0.22, dot(normalize(vPlanetWorldNormal), uPlanetSunDir));
          totalEmissiveRadiance *= nightSideMask;`,
        );
    };
    planetMat.customProgramCacheKey = () => 'planet_night_emissive_v1';

    this.planetMesh = new THREE.Mesh(planetGeo, planetMat);
    this.planetMesh.name = 'arena_planet';
    planetGroup.add(this.planetMesh);
    this.disposables.push(
      planetMaps.surfaceTex,
      planetMaps.bumpTex,
      planetMaps.roughnessTex,
      planetMaps.emissiveTex,
      planetGeo,
      planetMat,
    );

    // Translucent rotating atmospheric cloud deck (1.014x radius)
    const cloudGeo = new THREE.SphereGeometry(this.planetRadius * 1.014, 48, 36);
    const cloudMat = new THREE.MeshStandardMaterial({
      map: planetMaps.cloudTex,
      transparent: true,
      opacity: planetMaps.isGasGiant ? 0.45 : 0.78,
      roughness: 0.92,
      metalness: 0.0,
      depthWrite: false,
    });
    this.cloudMesh = new THREE.Mesh(cloudGeo, cloudMat);
    this.cloudMesh.name = 'planet_clouds';
    planetGroup.add(this.cloudMesh);
    this.disposables.push(planetMaps.cloudTex, cloudGeo, cloudMat);

    // Sunlit-Only Inner Atmospheric Scattering Rim (1.045x FrontSide)
    const atmoLimbGeo = new THREE.SphereGeometry(this.planetRadius * 1.045, 48, 36);
    const atmoLimbMat = createAtmosphereLimbMaterial(
      setup.planetColor,
      this.sunDir,
      planetMaps.isVolcanic,
    );
    const atmoLimbMesh = new THREE.Mesh(atmoLimbGeo, atmoLimbMat);
    atmoLimbMesh.name = 'planet_atmosphere_limb';
    planetGroup.add(atmoLimbMesh);
    this.disposables.push(atmoLimbGeo, atmoLimbMat);

    // Sunlit-Only Soft Outer Rayleigh Corona Halo (1.105x BackSide)
    const atmoHaloGeo = new THREE.SphereGeometry(this.planetRadius * 1.105, 48, 36);
    const atmoHaloMat = createAtmosphereOuterHaloMaterial(
      setup.planetColor,
      this.sunDir,
      planetMaps.isVolcanic,
    );
    const atmoHaloMesh = new THREE.Mesh(atmoHaloGeo, atmoHaloMat);
    atmoHaloMesh.name = 'planet_atmosphere_halo';
    planetGroup.add(atmoHaloMesh);
    this.disposables.push(atmoHaloGeo, atmoHaloMat);

    // Optional Crisp Multi-Band Planetary Rings (~60% chance) with Real Planet Shadow Casting
    if (rng.chance(0.6)) {
      const innerR = this.planetRadius * 1.32;
      const outerR = this.planetRadius * 2.14;
      const ringGeo = new THREE.RingGeometry(innerR, outerR, 96, 1);
      const posAttr = ringGeo.attributes.position;
      const uvAttr = ringGeo.attributes.uv;
      for (let i = 0; i < posAttr.count; i++) {
        const vx = posAttr.getX(i);
        const vy = posAttr.getY(i);
        const r = Math.hypot(vx, vy);
        const u = (r - innerR) / Math.max(0.01, outerR - innerR);
        uvAttr.setXY(i, u, 0.5);
      }
      const ringTex = createPlanetaryRingTexture(setup.planetColor, setup.nebulaSeed);
      const ringMat = createPlanetaryRingMaterial(
        ringTex,
        this.sunDir,
        this.planetWorldPos,
        this.planetRadius,
      );
      const ringMesh = new THREE.Mesh(ringGeo, ringMat);
      ringMesh.name = 'planet_rings';
      ringMesh.rotation.x = Math.PI * 0.44;
      ringMesh.rotation.y = rng.range(-0.22, 0.22);
      planetGroup.add(ringMesh);
      this.disposables.push(ringGeo, ringTex, ringMat);
    }

    this.group.add(planetGroup);
    scene.add(this.group);

    // 8. Procedural PMREM Environment Map for crisp metallic ship hull sheen (with dark void contrast)
    try {
      const pmrem = new THREE.PMREMGenerator(renderer);
      const envScene = new THREE.Scene();
      const envSphere = new THREE.Mesh(
        new THREE.SphereGeometry(20, 20, 14),
        new THREE.MeshBasicMaterial({
          map: skyTex,
          color: new THREE.Color('#5a6d87'),
          side: THREE.BackSide,
        }),
      );
      envScene.add(envSphere);

      const envSun = new THREE.Mesh(
        new THREE.SphereGeometry(2.2, 10, 10),
        new THREE.MeshBasicMaterial({ color: 0xfff3de }),
      );
      envSun.position.copy(this.sunDir).multiplyScalar(14);
      envScene.add(envSun);

      // Subtle cool bounce disc representing reflected planet light in metallic hull chrome
      const envPlanetBounce = new THREE.Mesh(
        new THREE.SphereGeometry(4.0, 10, 10),
        new THREE.MeshBasicMaterial({
          color: new THREE.Color(setup.planetColor || '#38bdf8').multiplyScalar(0.32),
        }),
      );
      envPlanetBounce.position.copy(this.planetWorldPos).normalize().multiplyScalar(15);
      envScene.add(envPlanetBounce);

      this.envRenderTarget = pmrem.fromScene(envScene, 0.04);
      scene.environment = this.envRenderTarget.texture;

      envSphere.geometry.dispose();
      (envSphere.material as THREE.Material).dispose();
      envSun.geometry.dispose();
      (envSun.material as THREE.Material).dispose();
      envPlanetBounce.geometry.dispose();
      (envPlanetBounce.material as THREE.Material).dispose();
      pmrem.dispose();
    } catch {
      scene.environment = null;
    }
  }

  private buildSunAnamorphicRig(): void {
    const sunWorldPos = this.sunDir.clone().multiplyScalar(1820);

    const sunCoreTex = createSunCoreTexture();
    const sunCoreMat = new THREE.SpriteMaterial({
      map: sunCoreTex,
      color: 0xfff5e4,
      transparent: true,
      opacity: 0.98,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    const sunCore = new THREE.Sprite(sunCoreMat);
    sunCore.name = 'sun_core_sprite';
    sunCore.position.copy(sunWorldPos);
    sunCore.scale.set(270, 270, 1);
    this.group.add(sunCore);
    this.sunCoreSprite = sunCore;
    this.disposables.push(sunCoreTex, sunCoreMat);

    // Long subtle horizontal cyan/gold anamorphic lens streak
    const streakTex = createAnamorphicStreakTexture();
    const streakMat = new THREE.SpriteMaterial({
      map: streakTex,
      color: 0xdff2ff,
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    const streak = new THREE.Sprite(streakMat);
    streak.name = 'sun_anamorphic_streak';
    streak.position.copy(sunWorldPos);
    streak.scale.set(1380, 92, 1);
    this.group.add(streak);
    this.anamorphicStreakSprite = streak;
    this.disposables.push(streakTex, streakMat);

    // Soft secondary optical iris bokeh ghosts
    const irisTex = createIrisGhostTexture();
    this.disposables.push(irisTex);
    const ghostSpecs: Array<{
      offsetFactor: number;
      scale: number;
      opacity: number;
      color: number;
    }> = [
      { offsetFactor: 0.74, scale: 120, opacity: 0.16, color: 0x8ad4ff },
      { offsetFactor: 0.52, scale: 76, opacity: 0.12, color: 0xffd79c },
      { offsetFactor: 0.34, scale: 165, opacity: 0.08, color: 0x62b4ff },
    ];

    this.irisGhosts = [];
    for (const spec of ghostSpecs) {
      const mat = new THREE.SpriteMaterial({
        map: irisTex,
        color: spec.color,
        transparent: true,
        opacity: spec.opacity,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      });
      const sp = new THREE.Sprite(mat);
      sp.position.copy(sunWorldPos).multiplyScalar(spec.offsetFactor);
      sp.scale.set(spec.scale, spec.scale, 1);
      this.group.add(sp);
      this.disposables.push(mat);
      this.irisGhosts.push({
        sprite: sp,
        offsetFactor: spec.offsetFactor,
        baseScale: spec.scale,
        baseOpacity: spec.opacity,
      });
    }
  }

  private createStarLayer(
    rng: Mulberry32,
    count: number,
    minRadius: number,
    maxRadius: number,
    size: number,
    minBrightness: number,
    maxBrightness: number,
    sprite: THREE.Texture,
  ): THREE.Points {
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);

    // Realistic astronomical stellar temperatures (O/B pale blue-white, A pure white, G warm gold, K soft amber)
    const spectral = [
      new THREE.Color('#d2e6ff'),
      new THREE.Color('#b6d6ff'),
      new THREE.Color('#ffffff'),
      new THREE.Color('#fff9ee'),
      new THREE.Color('#ffe4b5'),
      new THREE.Color('#ffc98a'),
    ];

    for (let i = 0; i < count; i++) {
      const u = rng.range(-1, 1);
      const theta = rng.range(0, Math.PI * 2);
      const sqrtTerm = Math.sqrt(Math.max(0, 1 - u * u));
      const r = rng.range(minRadius, maxRadius);

      positions[i * 3] = r * sqrtTerm * Math.cos(theta);
      positions[i * 3 + 1] = r * u;
      positions[i * 3 + 2] = r * sqrtTerm * Math.sin(theta);

      const c = rng.pick(spectral);
      const brightness = rng.range(minBrightness, maxBrightness);
      colors[i * 3] = c.r * brightness;
      colors[i * 3 + 1] = c.g * brightness;
      colors[i * 3 + 2] = c.b * brightness;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    const mat = new THREE.PointsMaterial({
      size,
      map: sprite,
      alphaTest: 0.01,
      vertexColors: true,
      transparent: true,
      opacity: 1.0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      sizeAttenuation: false,
    });

    this.disposables.push(geo, mat);
    return new THREE.Points(geo, mat);
  }

  private createSpaceDustLayer(
    rng: Mulberry32,
    count: number,
    sprite: THREE.Texture,
  ): THREE.Points {
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const dustTints = [
      new THREE.Color('#b6d4f2'),
      new THREE.Color('#8cb5d8'),
      new THREE.Color('#d8cdb8'),
      new THREE.Color('#9ab2cc'),
    ];

    for (let i = 0; i < count; i++) {
      positions[i * 3] = rng.range(-260, 260);
      positions[i * 3 + 1] = rng.range(-130, 130);
      positions[i * 3 + 2] = rng.range(-260, 260);

      const c = rng.pick(dustTints);
      const b = rng.range(0.35, 0.85);
      colors[i * 3] = c.r * b;
      colors[i * 3 + 1] = c.g * b;
      colors[i * 3 + 2] = c.b * b;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    const mat = new THREE.PointsMaterial({
      size: 1.85,
      map: sprite,
      alphaTest: 0.01,
      vertexColors: true,
      transparent: true,
      opacity: 0.34,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      sizeAttenuation: true,
    });

    this.disposables.push(geo, mat);
    const pts = new THREE.Points(geo, mat);
    pts.name = 'space_dust_motes';
    return pts;
  }

  /**
   * Builds subtle 3D volumetric deep-space dust wisps (ultra-soft low-opacity drifting
   * nebula haze sprites far in the arena periphery) for cinematic aerial perspective
   * and 3D parallax cueing during sweeping camera pans.
   */
  private buildVolumetricNebulaWisps(
    rng: Mulberry32,
    nebulaSeed: number,
    palette: NebulaPalette,
    quality: GraphicsQuality,
  ): void {
    const wispTexA = createNebulaWispTexture(nebulaSeed ^ 0x1a2b3c4d);
    const wispTexB = createNebulaWispTexture(nebulaSeed ^ 0x5e6f7a8b);
    this.disposables.push(wispTexA, wispTexB);

    const wispGroup = new THREE.Group();
    wispGroup.name = 'space_nebula_wisps';
    const wispCount = quality === 'low' ? 12 : quality === 'medium' ? 20 : 28;

    const coolCol = new THREE.Color(
      palette.cloudCool[0] / 255,
      palette.cloudCool[1] / 255,
      palette.cloudCool[2] / 255,
    ).lerp(new THREE.Color('#6db4f0'), 0.28);
    const warmCol = new THREE.Color(
      palette.cloudWarm[0] / 255,
      palette.cloudWarm[1] / 255,
      palette.cloudWarm[2] / 255,
    ).lerp(new THREE.Color('#d8a060'), 0.22);
    const highCol = new THREE.Color(
      palette.dustHighlight[0] / 255,
      palette.dustHighlight[1] / 255,
      palette.dustHighlight[2] / 255,
    );

    this.nebulaWisps = [];
    for (let i = 0; i < wispCount; i++) {
      // Place wisps in a wide peripheral shell around the battle arena (380..820 units out)
      // leaving the combat core crystal clear while creating lush parallax on sweeping pans
      const angle = (i / wispCount) * Math.PI * 2 + rng.range(-0.22, 0.22);
      const radius = rng.range(380, 820);
      const elev = rng.range(-230, 230);
      const x = Math.cos(angle) * radius;
      const y = elev;
      const z = Math.sin(angle) * radius;

      const tint =
        i % 3 === 0 ? coolCol : i % 3 === 1 ? highCol : warmCol;
      const baseOpacity = rng.range(0.026, 0.058);
      const baseRot = rng.range(0, Math.PI * 2);

      const mat = new THREE.SpriteMaterial({
        map: i % 2 === 0 ? wispTexA : wispTexB,
        color: tint,
        transparent: true,
        opacity: baseOpacity,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        fog: false,
        rotation: baseRot,
      });

      const sprite = new THREE.Sprite(mat);
      const width = rng.range(240, 480);
      const height = width * rng.range(0.55, 0.92);
      sprite.position.set(x, y, z);
      sprite.scale.set(width, height, 1);
      sprite.renderOrder = -2;
      wispGroup.add(sprite);
      this.disposables.push(mat);

      this.nebulaWisps.push({
        sprite,
        baseY: y,
        baseOpacity,
        driftPhase: rng.range(0, Math.PI * 2),
        driftAmp: rng.range(4.0, 12.0),
        driftFreq: rng.range(0.04, 0.095),
        baseRot,
        rotSpeed: rng.range(-0.008, 0.008),
      });
    }

    this.wispGroup = wispGroup;
    this.group.add(wispGroup);
  }

  /**
   * Advances planet rotation, cloud drift, space dust motion, and subtle sun anamorphic lens flare modulation.
   * Accepts an optional `camera` (Wave B hook) for angle-aware anamorphic streak intensity & optical iris ghost tracking.
   */
  public update(timeSec: number, camera?: THREE.Camera): void {
    if (this.planetMesh) {
      this.planetMesh.rotation.y = timeSec * 0.0055;
    }
    if (this.cloudMesh) {
      this.cloudMesh.rotation.y = timeSec * 0.0098;
    }
    if (this.dustPoints) {
      this.dustPoints.rotation.y = timeSec * 0.004;
      this.dustPoints.position.y = Math.sin(timeSec * 0.12) * 2.5;
    }
    if (this.wispGroup) {
      this.wispGroup.rotation.y = timeSec * 0.0018;
      for (let i = 0; i < this.nebulaWisps.length; i++) {
        const w = this.nebulaWisps[i];
        w.sprite.position.y = w.baseY + Math.sin(timeSec * w.driftFreq + w.driftPhase) * w.driftAmp;
        const mat = w.sprite.material as THREE.SpriteMaterial;
        mat.rotation = w.baseRot + timeSec * w.rotSpeed;
        mat.opacity = w.baseOpacity * (0.88 + 0.12 * Math.sin(timeSec * 0.18 + w.driftPhase));
      }
    }

    const shimmer = 0.92 + 0.08 * Math.sin(timeSec * 2.4) + 0.04 * Math.sin(timeSec * 6.1);

    let viewAlign = 0.85;
    if (camera) {
      camera.getWorldDirection(this.tmpCamDir);
      const dotSun = this.tmpCamDir.dot(this.sunDir);
      viewAlign = smoothstep(-0.05, 0.92, dotSun);
    }

    if (this.sunCoreSprite) {
      const s = 260 * (0.97 + 0.05 * shimmer);
      this.sunCoreSprite.scale.set(s, s, 1);
      (this.sunCoreSprite.material as THREE.SpriteMaterial).opacity = 0.95 * shimmer;
    }

    if (this.anamorphicStreakSprite) {
      const widthScale = 1280 + 220 * viewAlign * shimmer;
      const heightScale = 82 + 18 * viewAlign;
      this.anamorphicStreakSprite.scale.set(widthScale, heightScale, 1);
      (this.anamorphicStreakSprite.material as THREE.SpriteMaterial).opacity =
        (0.32 + 0.52 * viewAlign) * shimmer;
    }

    if (this.irisGhosts.length > 0) {
      for (let i = 0; i < this.irisGhosts.length; i++) {
        const g = this.irisGhosts[i];
        const mat = g.sprite.material as THREE.SpriteMaterial;
        mat.opacity = g.baseOpacity * viewAlign * shimmer;
        if (camera) {
          // Shift optical iris ghosts smoothly along the axis connecting the sun to camera forward line
          this.tmpGhostPos
            .copy(this.sunDir)
            .lerp(this.tmpCamDir, 1.0 - g.offsetFactor)
            .normalize()
            .multiplyScalar(1400);
          g.sprite.position.copy(this.tmpGhostPos);
        }
      }
    }
  }

  public dispose(): void {
    if (this.attachedScene) {
      this.attachedScene.remove(this.group);
      if (this.envRenderTarget && this.attachedScene.environment === this.envRenderTarget.texture) {
        this.attachedScene.environment = null;
      }
      this.attachedScene = null;
    }

    while (this.group.children.length > 0) {
      this.group.remove(this.group.children[0]);
    }

    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;

    if (this.envRenderTarget) {
      this.envRenderTarget.dispose();
      this.envRenderTarget = null;
    }
    this.planetMesh = null;
    this.cloudMesh = null;
    this.dustPoints = null;
    this.wispGroup = null;
    this.nebulaWisps = [];
    this.sunCoreSprite = null;
    this.anamorphicStreakSprite = null;
    this.irisGhosts = [];
  }
}
