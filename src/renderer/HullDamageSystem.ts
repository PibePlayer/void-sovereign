import * as THREE from 'three';
import { hashStringSeed, Mulberry32 } from '../core/prng';
import {
  BattleEntityMeta,
  BattleLog,
  BattleSnapshot,
  EntityFrameState,
  FactionId,
  GraphicsQuality,
  HullHitRecord,
  HullId,
  ShipSectionId,
  WeaponId,
} from '../core/types';
import { ShipGeometryFactory, ShipSectionGeometry } from './ShipGeometryFactory';

export interface DynamicLightPulse {
  x: number;
  y: number;
  z: number;
  color: number;
  intensity: number;
  distance: number;
}

export interface LiveHeroPose {
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  hp: number;
  shield: number;
  alive: boolean;
  cloaked: boolean;
}

interface QualityBudget {
  maxCraters: number;
  maxBreachesPerShip: number;
  particleDensity: number;
  maxShardsPerWreck: number;
  smokeTrailSteps: number;
}

interface StoredHullHit {
  hit: HullHitRecord;
  entityIndex: number;
  seed: number;
  damageFrac: number;
  craterScale: number;
  rollAngle: number;
  snappedLocalPos: [number, number, number];
  snappedLocalNormal: [number, number, number];
}

interface HeroDamageTrack {
  entityIndex: number;
  meta: BattleEntityMeta;
  hits: StoredHullHit[];
  shieldCollapseTimes: number[];
  seed: number;
}

interface ChunkKinematics {
  section: ShipSectionGeometry;
  isHotCoreOrStruck: boolean;
  /** Local position of the exposed inward fracture face on this chunk */
  fractureFaceLocal: THREE.Vector3;
  /** Local outward normal of the exposed fracture face */
  fractureNormalLocal: THREE.Vector3;
  /** Initial world position at deathTime */
  p0: THREE.Vector3;
  /** Initial world orientation at deathTime */
  q0: THREE.Quaternion;
  /** Linear velocity in phase 0 (deathTime .. tRupture) */
  v0: THREE.Vector3;
  /** Angular velocity axis & speed in phase 0 */
  omega0Axis: THREE.Vector3;
  omega0Speed: number;
  /** Exact position at tRupture (precomputed for C0 continuity) */
  pRupture: THREE.Vector3;
  /** Exact orientation at tRupture (precomputed for C0 continuity) */
  qRupture: THREE.Quaternion;
  /** Linear velocity in phase 1 (after tRupture) */
  v1: THREE.Vector3;
  /** Angular velocity axis & speed in phase 1 */
  omega1Axis: THREE.Vector3;
  omega1Speed: number;
  /** Mesh group attached to wreckageGroup */
  chunkGroup: THREE.Group;
}

interface ShardKinematics {
  p0: THREE.Vector3;
  v0: THREE.Vector3;
  rotAxis: THREE.Vector3;
  rotSpeed: number;
  baseQuat: THREE.Quaternion;
  scaleX: number;
  scaleY: number;
  scaleZ: number;
  spawnTime: number;
  color: THREE.Color;
}

interface FractureShipPlan {
  entityId: string;
  entityIndex: number;
  meta: BattleEntityMeta;
  deathTime: number;
  weaponId: WeaponId;
  overkillRatio: number;
  thermalDecayScale: number;
  hasSecondaryRupture: boolean;
  ruptureDelay: number;
  tRupture: number;
  corePosAtDeath: THREE.Vector3;
  corePosAtRupture: THREE.Vector3;
  seed: number;
  chunks: ChunkKinematics[];
  coreChunkIndex: number;
  shards: ShardKinematics[];
  wreckGroup: THREE.Group;
  hotCapMat: THREE.MeshStandardMaterial;
  outerCapMat: THREE.MeshStandardMaterial;
}

interface CachedBreachLight {
  time: number;
  duration: number;
  x: number;
  y: number;
  z: number;
  color: number;
  peakIntensity: number;
  distance: number;
}

const WRECKAGE_LIFETIME = 28.0;
const WRECKAGE_FADE_WINDOW = 1.5;
const MAX_CRATERS_CAPACITY = 260;
const MAX_SMOKE_CAPACITY = 760;
const MAX_FIRE_CAPACITY = 760;
const MAX_STREAK_CAPACITY = 680;
const MAX_SHARD_CAPACITY = 380;
const MAX_DYNAMIC_LIGHTS = 8;

const Z_AXIS = new THREE.Vector3(0, 0, 1);
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const X_AXIS = new THREE.Vector3(1, 0, 0);

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function fract(v: number): number {
  return v - Math.floor(v);
}

function hashFloat(seed: number): number {
  const s = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function isHeroShipMeta(meta: BattleEntityMeta): boolean {
  return !meta.isDrone && meta.hullId !== 'striker';
}

function isCapitalOrCruiser(hullId: HullId): boolean {
  return (
    hullId === 'cruiser' ||
    hullId === 'artillery' ||
    hullId === 'battleship' ||
    hullId === 'dreadnaught' ||
    hullId === 'factory'
  );
}

function getQualityBudget(quality: GraphicsQuality): QualityBudget {
  if (quality === 'low') {
    return {
      maxCraters: 72,
      maxBreachesPerShip: 2,
      particleDensity: 0.45,
      maxShardsPerWreck: 6,
      smokeTrailSteps: 4,
    };
  }
  if (quality === 'medium') {
    return {
      maxCraters: 150,
      maxBreachesPerShip: 5,
      particleDensity: 0.72,
      maxShardsPerWreck: 12,
      smokeTrailSteps: 7,
    };
  }
  return {
    maxCraters: MAX_CRATERS_CAPACITY,
    maxBreachesPerShip: 9,
    particleDensity: 1.0,
    maxShardsPerWreck: 20,
    smokeTrailSteps: 10,
  };
}

// ============================================================================
// Procedural High-Res Crater, Flame/Smoke Cloud & Plasma Vent Streak Textures
// ============================================================================

function createCraterTextures(): {
  charTex: THREE.CanvasTexture;
  moltenTex: THREE.CanvasTexture;
} {
  const size = 256;
  const rng = new Mulberry32(0x3a91c4e7);

  const charCanvas = document.createElement('canvas');
  charCanvas.width = size;
  charCanvas.height = size;
  const cctx = charCanvas.getContext('2d');

  const moltenCanvas = document.createElement('canvas');
  moltenCanvas.width = size;
  moltenCanvas.height = size;
  const mctx = moltenCanvas.getContext('2d');

  const half = size * 0.5;

  if (cctx && mctx) {
    cctx.clearRect(0, 0, size, size);
    mctx.clearRect(0, 0, size, size);

    // 1. Irregular feathered blast soot halo
    const sootGrad = cctx.createRadialGradient(half, half, half * 0.12, half, half, half * 0.96);
    sootGrad.addColorStop(0, 'rgba(5,5,7,0.96)');
    sootGrad.addColorStop(0.36, 'rgba(11,10,12,0.88)');
    sootGrad.addColorStop(0.65, 'rgba(16,15,17,0.42)');
    sootGrad.addColorStop(1, 'rgba(16,15,17,0)');
    cctx.fillStyle = sootGrad;
    cctx.beginPath();
    cctx.arc(half, half, half * 0.96, 0, Math.PI * 2);
    cctx.fill();

    // Radial scorch blast rays streaking outward along armor plates
    for (let i = 0; i < 22; i++) {
      const ang = (i / 22) * Math.PI * 2 + rng.range(-0.14, 0.14);
      const len = half * rng.range(0.55, 0.94);
      const width = rng.range(4, 14);
      cctx.save();
      cctx.translate(half, half);
      cctx.rotate(ang);
      const rayGrad = cctx.createLinearGradient(0, 0, len, 0);
      rayGrad.addColorStop(0, 'rgba(6,6,8,0.65)');
      rayGrad.addColorStop(0.55, 'rgba(12,11,13,0.28)');
      rayGrad.addColorStop(1, 'rgba(12,11,13,0)');
      cctx.fillStyle = rayGrad;
      cctx.fillRect(0, -width * 0.5, len, width);
      cctx.restore();
    }

    // Irregular jagged torn armor crater rim (slightly lighter buckled steel lip)
    cctx.beginPath();
    const rimPts = 18;
    for (let i = 0; i <= rimPts; i++) {
      const ang = (i / rimPts) * Math.PI * 2;
      const r = half * rng.range(0.34, 0.52);
      const x = half + Math.cos(ang) * r;
      const y = half + Math.sin(ang) * r;
      if (i === 0) cctx.moveTo(x, y);
      else cctx.lineTo(x, y);
    }
    cctx.closePath();
    cctx.fillStyle = 'rgba(4,4,6,0.98)';
    cctx.fill();
    cctx.strokeStyle = 'rgba(64,58,54,0.65)';
    cctx.lineWidth = 3.2;
    cctx.stroke();

    // 2. Molten glowing slag core & incandescent radial spiderweb cracks
    const moltenGrad = mctx.createRadialGradient(half, half, 2, half, half, half * 0.62);
    moltenGrad.addColorStop(0, 'rgba(255,255,240,1.0)');
    moltenGrad.addColorStop(0.28, 'rgba(255,195,95,0.92)');
    moltenGrad.addColorStop(0.55, 'rgba(255,92,24,0.52)');
    moltenGrad.addColorStop(1, 'rgba(0,0,0,0)');
    mctx.fillStyle = moltenGrad;
    mctx.beginPath();
    mctx.arc(half, half, half * 0.62, 0, Math.PI * 2);
    mctx.fill();

    // Jagged glowing molten cracks radiating through buckled armor
    for (let c = 0; c < 11; c++) {
      const baseAng = (c / 11) * Math.PI * 2 + rng.range(-0.2, 0.2);
      let r = half * 0.12;
      let ang = baseAng;
      const maxR = half * rng.range(0.45, 0.78);
      mctx.beginPath();
      mctx.moveTo(half + Math.cos(ang) * r, half + Math.sin(ang) * r);
      const pts: [number, number][] = [[half + Math.cos(ang) * r, half + Math.sin(ang) * r]];
      while (r < maxR) {
        r += rng.range(10, 22);
        ang += rng.range(-0.28, 0.28);
        const px = half + Math.cos(ang) * r;
        const py = half + Math.sin(ang) * r;
        pts.push([px, py]);
        mctx.lineTo(px, py);
      }
      mctx.strokeStyle = 'rgba(255,115,28,0.72)';
      mctx.lineWidth = 4.2;
      mctx.stroke();

      mctx.beginPath();
      mctx.moveTo(pts[0][0], pts[0][1]);
      for (let k = 1; k < pts.length; k++) {
        mctx.lineTo(pts[k][0], pts[k][1]);
      }
      mctx.strokeStyle = 'rgba(255,248,218,0.95)';
      mctx.lineWidth = 1.6;
      mctx.stroke();
    }

    // Dark cool slag islands inside the molten pit for high-contrast realism
    for (let s = 0; s < 14; s++) {
      const ang = rng.range(0, Math.PI * 2);
      const rad = rng.range(8, half * 0.34);
      const px = half + Math.cos(ang) * rad;
      const py = half + Math.sin(ang) * rad;
      mctx.fillStyle = 'rgba(0,0,0,0.48)';
      mctx.beginPath();
      mctx.arc(px, py, rng.range(3, 9), 0, Math.PI * 2);
      mctx.fill();
    }
  }

  const charTex = new THREE.CanvasTexture(charCanvas);
  charTex.colorSpace = THREE.SRGBColorSpace;
  charTex.needsUpdate = true;

  const moltenTex = new THREE.CanvasTexture(moltenCanvas);
  moltenTex.colorSpace = THREE.SRGBColorSpace;
  moltenTex.needsUpdate = true;

  return { charTex, moltenTex };
}

/** Organic multi-lobe turbulent cloud puff texture for zero-G smoke & breach flames */
function createCloudPuffTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const img = ctx.createImageData(size, size);
    const data = img.data;
    const half = (size - 1) * 0.5;

    const valueNoise = (x: number, y: number): number => {
      const xi = Math.floor(x);
      const yi = Math.floor(y);
      const xf = x - xi;
      const yf = y - yi;
      const u = xf * xf * (3 - 2 * xf);
      const v = yf * yf * (3 - 2 * yf);
      const h = (ix: number, iy: number) => fract(Math.sin(ix * 127.1 + iy * 311.7) * 43758.5453);
      const a = h(xi, yi);
      const b = h(xi + 1, yi);
      const c = h(xi, yi + 1);
      const d = h(xi + 1, yi + 1);
      return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
    };

    for (let y = 0; y < size; y++) {
      const ny = (y - half) / half;
      for (let x = 0; x < size; x++) {
        const nx = (x - half) / half;
        const r = Math.hypot(nx, ny);
        const idx = (y * size + x) * 4;
        if (r >= 0.98) {
          data[idx + 3] = 0;
          continue;
        }
        const fbm =
          valueNoise(nx * 3.1 + 7.2, ny * 3.1 + 4.3) * 0.54 +
          valueNoise(nx * 6.4 + 13.7, ny * 6.4 + 9.1) * 0.3 +
          valueNoise(nx * 12.8 + 21.5, ny * 12.8 + 17.9) * 0.16;
        const radial = Math.pow(Math.max(0, 1 - r), 1.65);
        const density = clamp(radial * (0.58 + 0.78 * fbm), 0, 1);
        const shade = Math.round(210 + 45 * fbm);
        data[idx] = shade;
        data[idx + 1] = shade;
        data[idx + 2] = shade;
        data[idx + 3] = Math.round(density * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** Razor-sharp tapered streak texture for pressurized plasma vents, sparks & electric arcs */
function createVentStreakTexture(): THREE.CanvasTexture {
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
      // v = 0 at base (breach), v = 1 at tip
      const v = 1 - y / (h - 1);
      const baseRamp = Math.min(1, v / 0.12);
      const axial = Math.pow(Math.max(0, 1 - v), 1.45) * baseRamp;
      const pinchWidth = 0.34 + 0.55 * (1 - v);

      for (let x = 0; x < w; x++) {
        const u = Math.abs((x / (w - 1)) * 2 - 1);
        const radial = Math.exp(-Math.pow(u / Math.max(0.08, pinchWidth), 2) * 3.8);
        const a = clamp(axial * radial * 1.15, 0, 1);
        const idx = (y * w + x) * 4;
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
  tex.needsUpdate = true;
  return tex;
}

// ============================================================================
// GPU-Instanced Camera-Facing Billboard & Axis-Aligned Streak Pools
// ============================================================================

class InstancedBillboardPool {
  public readonly mesh: THREE.Mesh;
  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly posSizeArr: Float32Array;
  private readonly colorAlphaArr: Float32Array;
  private readonly rollArr: Float32Array;
  private readonly posSizeAttr: THREE.InstancedBufferAttribute;
  private readonly colorAlphaAttr: THREE.InstancedBufferAttribute;
  private readonly rollAttr: THREE.InstancedBufferAttribute;
  private readonly capacity: number;
  private count = 0;

  constructor(
    capacity: number,
    texture: THREE.Texture,
    additive: boolean,
    renderOrder: number,
    name: string,
  ) {
    this.capacity = capacity;
    const basePlane = new THREE.PlaneGeometry(1, 1);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = basePlane.index;
    geo.attributes.position = basePlane.attributes.position;
    geo.attributes.uv = basePlane.attributes.uv;
    geo.instanceCount = 0;

    this.posSizeArr = new Float32Array(capacity * 4);
    this.colorAlphaArr = new Float32Array(capacity * 4);
    this.rollArr = new Float32Array(capacity);

    this.posSizeAttr = new THREE.InstancedBufferAttribute(this.posSizeArr, 4);
    this.posSizeAttr.setUsage(THREE.DynamicDrawUsage);
    this.colorAlphaAttr = new THREE.InstancedBufferAttribute(this.colorAlphaArr, 4);
    this.colorAlphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.rollAttr = new THREE.InstancedBufferAttribute(this.rollArr, 1);
    this.rollAttr.setUsage(THREE.DynamicDrawUsage);

    geo.setAttribute('aPosSize', this.posSizeAttr);
    geo.setAttribute('aColorAlpha', this.colorAlphaAttr);
    geo.setAttribute('aRoll', this.rollAttr);
    this.geometry = geo;

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uMap: { value: texture },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aPosSize;
        attribute vec4 aColorAlpha;
        attribute float aRoll;
        varying vec2 vUv;
        varying vec4 vColorAlpha;
        void main() {
          vUv = uv;
          vColorAlpha = aColorAlpha;
          vec4 mvCenter = modelViewMatrix * vec4(aPosSize.xyz, 1.0);
          float c = cos(aRoll);
          float s = sin(aRoll);
          vec2 rot = vec2(position.x * c - position.y * s, position.x * s + position.y * c);
          mvCenter.xy += rot * aPosSize.w;
          gl_Position = projectionMatrix * mvCenter;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uMap;
        varying vec2 vUv;
        varying vec4 vColorAlpha;
        void main() {
          vec4 tex = texture2D(uMap, vUv);
          float alpha = tex.a * vColorAlpha.a;
          if (alpha < 0.004) discard;
          gl_FragColor = vec4(tex.rgb * vColorAlpha.rgb, alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
      toneMapped: !additive,
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = name;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = renderOrder;
  }

  public beginFrame(): void {
    this.count = 0;
  }

  public push(
    x: number,
    y: number,
    z: number,
    size: number,
    r: number,
    g: number,
    b: number,
    alpha: number,
    roll: number,
  ): void {
    if (this.count >= this.capacity || alpha <= 0.005 || size <= 0.005) return;
    const i4 = this.count * 4;
    this.posSizeArr[i4] = x;
    this.posSizeArr[i4 + 1] = y;
    this.posSizeArr[i4 + 2] = z;
    this.posSizeArr[i4 + 3] = size;

    this.colorAlphaArr[i4] = r;
    this.colorAlphaArr[i4 + 1] = g;
    this.colorAlphaArr[i4 + 2] = b;
    this.colorAlphaArr[i4 + 3] = alpha;

    this.rollArr[this.count] = roll;
    this.count++;
  }

  public commit(): void {
    this.geometry.instanceCount = this.count;
    this.mesh.visible = this.count > 0;
    if (this.count > 0) {
      this.posSizeAttr.needsUpdate = true;
      this.colorAlphaAttr.needsUpdate = true;
      this.rollAttr.needsUpdate = true;
    }
  }

  public dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}

class InstancedAxisStreakPool {
  public readonly mesh: THREE.Mesh;
  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly startArr: Float32Array;
  private readonly axisLenArr: Float32Array;
  private readonly widthAlphaArr: Float32Array;
  private readonly colorArr: Float32Array;
  private readonly startAttr: THREE.InstancedBufferAttribute;
  private readonly axisLenAttr: THREE.InstancedBufferAttribute;
  private readonly widthAlphaAttr: THREE.InstancedBufferAttribute;
  private readonly colorAttr: THREE.InstancedBufferAttribute;
  private readonly capacity: number;
  private count = 0;

  constructor(capacity: number, texture: THREE.Texture, renderOrder: number, name: string) {
    this.capacity = capacity;
    const basePlane = new THREE.PlaneGeometry(1, 1);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = basePlane.index;
    geo.attributes.position = basePlane.attributes.position;
    geo.attributes.uv = basePlane.attributes.uv;
    geo.instanceCount = 0;

    this.startArr = new Float32Array(capacity * 3);
    this.axisLenArr = new Float32Array(capacity * 4);
    this.widthAlphaArr = new Float32Array(capacity * 2);
    this.colorArr = new Float32Array(capacity * 3);

    this.startAttr = new THREE.InstancedBufferAttribute(this.startArr, 3);
    this.startAttr.setUsage(THREE.DynamicDrawUsage);
    this.axisLenAttr = new THREE.InstancedBufferAttribute(this.axisLenArr, 4);
    this.axisLenAttr.setUsage(THREE.DynamicDrawUsage);
    this.widthAlphaAttr = new THREE.InstancedBufferAttribute(this.widthAlphaArr, 2);
    this.widthAlphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.colorAttr = new THREE.InstancedBufferAttribute(this.colorArr, 3);
    this.colorAttr.setUsage(THREE.DynamicDrawUsage);

    geo.setAttribute('aStart', this.startAttr);
    geo.setAttribute('aAxisLen', this.axisLenAttr);
    geo.setAttribute('aWidthAlpha', this.widthAlphaAttr);
    geo.setAttribute('aColor', this.colorAttr);
    this.geometry = geo;

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uMap: { value: texture },
      },
      vertexShader: /* glsl */ `
        attribute vec3 aStart;
        attribute vec4 aAxisLen;
        attribute vec2 aWidthAlpha;
        attribute vec3 aColor;
        varying vec2 vUv;
        varying vec4 vColorAlpha;
        void main() {
          vUv = uv;
          vColorAlpha = vec4(aColor, aWidthAlpha.y);
          float along = position.y + 0.5;
          vec3 dir = normalize(aAxisLen.xyz);
          vec3 localPt = aStart + dir * (along * aAxisLen.w);
          vec3 worldPt = (modelMatrix * vec4(localPt, 1.0)).xyz;
          vec3 toCam = normalize(cameraPosition - worldPt);
          vec3 side = cross(toCam, dir);
          float sideLen = length(side);
          if (sideLen < 0.0001) {
            vec3 fallback = abs(dir.y) > 0.9 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
            side = normalize(cross(fallback, dir));
          } else {
            side /= sideLen;
          }
          worldPt += side * (position.x * aWidthAlpha.x);
          gl_Position = projectionMatrix * viewMatrix * vec4(worldPt, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uMap;
        varying vec2 vUv;
        varying vec4 vColorAlpha;
        void main() {
          vec4 tex = texture2D(uMap, vUv);
          float alpha = tex.a * vColorAlpha.a;
          if (alpha < 0.004) discard;
          gl_FragColor = vec4(tex.rgb * vColorAlpha.rgb, alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = name;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = renderOrder;
  }

  public beginFrame(): void {
    this.count = 0;
  }

  public push(
    sx: number,
    sy: number,
    sz: number,
    dx: number,
    dy: number,
    dz: number,
    length: number,
    width: number,
    r: number,
    g: number,
    b: number,
    alpha: number,
  ): void {
    if (this.count >= this.capacity || alpha <= 0.005 || length <= 0.005) return;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-5) return;

    const i3 = this.count * 3;
    const i4 = this.count * 4;
    const i2 = this.count * 2;

    this.startArr[i3] = sx;
    this.startArr[i3 + 1] = sy;
    this.startArr[i3 + 2] = sz;

    this.axisLenArr[i4] = dx / len;
    this.axisLenArr[i4 + 1] = dy / len;
    this.axisLenArr[i4 + 2] = dz / len;
    this.axisLenArr[i4 + 3] = length;

    this.widthAlphaArr[i2] = width;
    this.widthAlphaArr[i2 + 1] = alpha;

    this.colorArr[i3] = r;
    this.colorArr[i3 + 1] = g;
    this.colorArr[i3 + 2] = b;

    this.count++;
  }

  public commit(): void {
    this.geometry.instanceCount = this.count;
    this.mesh.visible = this.count > 0;
    if (this.count > 0) {
      this.startAttr.needsUpdate = true;
      this.axisLenAttr.needsUpdate = true;
      this.widthAlphaAttr.needsUpdate = true;
      this.colorAttr.needsUpdate = true;
    }
  }

  public dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}

// ============================================================================
// Snapshot Kinematics Helper (for accurate death pose & momentum inheritance)
// ============================================================================

function findSnapshotEntity(snap: BattleSnapshot, entityIndex: number): EntityFrameState | null {
  const direct = snap.entities[entityIndex];
  if (direct && direct.entityIndex === entityIndex) return direct;
  for (let i = 0; i < snap.entities.length; i++) {
    if (snap.entities[i].entityIndex === entityIndex) return snap.entities[i];
  }
  return null;
}

function sampleEntityDeathKinematics(
  snapshots: BattleSnapshot[],
  entityIndex: number,
  deathTime: number,
  fallbackPos: [number, number, number],
  killHit: HullHitRecord | null,
): {
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  vel: THREE.Vector3;
  angVel: THREE.Vector3;
} {
  const pos = new THREE.Vector3(fallbackPos[0], fallbackPos[1], fallbackPos[2]);
  const quat = new THREE.Quaternion();
  const vel = new THREE.Vector3();
  const angVel = new THREE.Vector3();

  if (snapshots.length === 0) {
    if (killHit?.targetVelocity) vel.set(...killHit.targetVelocity);
    if (killHit?.targetAngularVel) angVel.set(...killHit.targetAngularVel);
    return { pos, quat, vel, angVel };
  }

  // Find the last two alive snapshots for this entity at or before deathTime
  let lastAliveSnap: BattleSnapshot | null = null;
  let lastAliveState: EntityFrameState | null = null;
  let prevAliveSnap: BattleSnapshot | null = null;
  let prevAliveState: EntityFrameState | null = null;

  for (let i = 0; i < snapshots.length; i++) {
    const snap = snapshots[i];
    if (snap.time > deathTime + 0.08) break;
    const st = findSnapshotEntity(snap, entityIndex);
    if (st && st.alive) {
      prevAliveSnap = lastAliveSnap;
      prevAliveState = lastAliveState;
      lastAliveSnap = snap;
      lastAliveState = st;
    }
  }

  if (lastAliveState && lastAliveSnap) {
    pos.set(lastAliveState.x, lastAliveState.y, lastAliveState.z);
    quat.set(lastAliveState.qx, lastAliveState.qy, lastAliveState.qz, lastAliveState.qw).normalize();

    if (prevAliveState && prevAliveSnap && lastAliveSnap.time > prevAliveSnap.time + 1e-4) {
      const dt = lastAliveSnap.time - prevAliveSnap.time;
      vel.set(
        (lastAliveState.x - prevAliveState.x) / dt,
        (lastAliveState.y - prevAliveState.y) / dt,
        (lastAliveState.z - prevAliveState.z) / dt,
      );
      const qPrev = new THREE.Quaternion(
        prevAliveState.qx,
        prevAliveState.qy,
        prevAliveState.qz,
        prevAliveState.qw,
      ).normalize();
      const qDelta = quat.clone().multiply(qPrev.invert());
      if (qDelta.w < 0) {
        qDelta.set(-qDelta.x, -qDelta.y, -qDelta.z, -qDelta.w);
      }
      const angle = 2 * Math.acos(clamp(qDelta.w, -1, 1));
      const sinHalf = Math.sqrt(Math.max(0, 1 - qDelta.w * qDelta.w));
      if (sinHalf > 1e-4 && angle > 1e-4) {
        const rate = angle / dt;
        angVel.set((qDelta.x / sinHalf) * rate, (qDelta.y / sinHalf) * rate, (qDelta.z / sinHalf) * rate);
      }
    }

    // Override velocity/angularVel with exact simulator values if recorded on killHit
    if (killHit?.targetVelocity) {
      vel.set(killHit.targetVelocity[0], killHit.targetVelocity[1], killHit.targetVelocity[2]);
    }
    if (killHit?.targetAngularVel) {
      angVel.set(killHit.targetAngularVel[0], killHit.targetAngularVel[1], killHit.targetAngularVel[2]);
    }

    // Extrapolate smoothly from lastAliveSnap.time to exact deathTime so fracture spawns with zero pop!
    const extrapDt = clamp(deathTime - lastAliveSnap.time, 0, 0.35);
    if (extrapDt > 1e-4) {
      pos.addScaledVector(vel, extrapDt);
      const wSpeed = angVel.length();
      if (wSpeed > 1e-4) {
        const qStep = new THREE.Quaternion().setFromAxisAngle(
          angVel.clone().divideScalar(wSpeed),
          wSpeed * extrapDt,
        );
        quat.premultiply(qStep).normalize();
      }
    }
  } else {
    if (killHit?.targetVelocity) vel.set(...killHit.targetVelocity);
    if (killHit?.targetAngularVel) angVel.set(...killHit.targetAngularVel);
  }

  return { pos, quat, vel, angVel };
}

/** Smooth physical blackbody RGB color (HDR-capable) from normalized heat [0..1] */
function evaluateBlackbodyColor(heat: number, out: THREE.Color): void {
  const h = clamp(heat, 0, 1);
  if (h > 0.72) {
    const u = (h - 0.72) / 0.28;
    // Solar orange -> white-hot incandescent core
    out.setRGB(
      1.0 + 0.35 * u,
      0.56 + 0.52 * u,
      0.16 + 0.78 * u * u,
    );
  } else if (h > 0.36) {
    const u = (h - 0.36) / 0.36;
    // Deep crimson-orange -> bright molten orange
    out.setRGB(
      0.82 + 0.18 * u,
      0.16 + 0.4 * u,
      0.02 + 0.14 * u,
    );
  } else {
    const u = h / 0.36;
    // Charred cinder -> smoldering cherry-red ember
    out.setRGB(
      0.06 + 0.76 * u,
      0.01 + 0.15 * u * u,
      0.005 + 0.015 * u,
    );
  }
}

function getFactionVentColor(factionId: FactionId): [number, number, number] {
  if (factionId === 'vaelori') return [0.78, 1.35, 1.95];
  if (factionId === 'klyx') return [0.48, 1.65, 1.35];
  return [1.85, 1.25, 0.65];
}

// ============================================================================
// HullDamageSystem — Physically Accurate Localized Damage & 3D Hull Fracture
// ============================================================================

export class HullDamageSystem {
  public readonly group = new THREE.Group();

  private readonly shipFactory: ShipGeometryFactory;
  private budget: QualityBudget = getQualityBudget('ultra');

  // Shared procedural textures & pooled geometries/materials
  private readonly craterCharTex: THREE.CanvasTexture;
  private readonly craterMoltenTex: THREE.CanvasTexture;
  private readonly cloudPuffTex: THREE.CanvasTexture;
  private readonly ventStreakTex: THREE.CanvasTexture;

  private readonly craterPlaneGeo: THREE.PlaneGeometry;
  private readonly craterCharMat: THREE.MeshBasicMaterial;
  private readonly craterMoltenMat: THREE.MeshBasicMaterial;
  private readonly craterCharMesh: THREE.InstancedMesh;
  private readonly craterMoltenMesh: THREE.InstancedMesh;

  private readonly smokePool: InstancedBillboardPool;
  private readonly firePool: InstancedBillboardPool;
  private readonly streakPool: InstancedAxisStreakPool;

  private readonly shardGeo: THREE.BufferGeometry;
  private readonly shardMat: THREE.MeshStandardMaterial;
  private readonly shardMesh: THREE.InstancedMesh;

  private readonly wreckageRoot = new THREE.Group();

  // Battle-scoped state
  private heroTracks: HeroDamageTrack[] = [];
  private fracturePlans: FractureShipPlan[] = [];
  private fractureByEntityId = new Map<string, FractureShipPlan>();
  private cachedBreachLights: CachedBreachLight[] = [];

  // Zero-allocation scratch math objects
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpPos2 = new THREE.Vector3();
  private readonly tmpNorm = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpTangentA = new THREE.Vector3();
  private readonly tmpTangentB = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpQuat2 = new THREE.Quaternion();
  private readonly tmpScale = new THREE.Vector3();
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpColor = new THREE.Color();
  private readonly tmpBlackbody = new THREE.Color();

  constructor(shipFactory: ShipGeometryFactory) {
    this.shipFactory = shipFactory;
    this.group.name = 'hull_damage_system';
    this.wreckageRoot.name = 'fractured_wreckage_root';
    this.group.add(this.wreckageRoot);

    const craterTex = createCraterTextures();
    this.craterCharTex = craterTex.charTex;
    this.craterMoltenTex = craterTex.moltenTex;
    this.cloudPuffTex = createCloudPuffTexture();
    this.ventStreakTex = createVentStreakTexture();

    // 1. Surface-oriented localized hull scorch craters & molten armor breaches (2 draw calls total!)
    this.craterPlaneGeo = new THREE.PlaneGeometry(1, 1);

    this.craterCharMat = new THREE.MeshBasicMaterial({
      map: this.craterCharTex,
      transparent: true,
      opacity: 0.94,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      side: THREE.DoubleSide,
    });
    this.craterCharMesh = new THREE.InstancedMesh(
      this.craterPlaneGeo,
      this.craterCharMat,
      MAX_CRATERS_CAPACITY,
    );
    this.craterCharMesh.name = 'hull_craters_char';
    this.craterCharMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.craterCharMesh.frustumCulled = false;
    this.craterCharMesh.renderOrder = 2;
    this.craterCharMesh.count = 0;

    this.craterMoltenMat = new THREE.MeshBasicMaterial({
      map: this.craterMoltenTex,
      transparent: true,
      opacity: 1.0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.craterMoltenMesh = new THREE.InstancedMesh(
      this.craterPlaneGeo,
      this.craterMoltenMat,
      MAX_CRATERS_CAPACITY,
    );
    this.craterMoltenMesh.name = 'hull_craters_molten';
    this.craterMoltenMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.craterMoltenMesh.frustumCulled = false;
    this.craterMoltenMesh.renderOrder = 3;
    this.craterMoltenMesh.count = 0;

    const initWhite = new THREE.Color(1, 1, 1);
    for (let i = 0; i < MAX_CRATERS_CAPACITY; i++) {
      this.craterCharMesh.setColorAt(i, initWhite);
      this.craterMoltenMesh.setColorAt(i, initWhite);
    }

    this.group.add(this.craterCharMesh, this.craterMoltenMesh);

    // 2. GPU-instanced billboards (zero-G smoke clouds & flickering flames/embers)
    this.smokePool = new InstancedBillboardPool(
      MAX_SMOKE_CAPACITY,
      this.cloudPuffTex,
      false,
      4,
      'hull_breach_smoke',
    );
    this.firePool = new InstancedBillboardPool(
      MAX_FIRE_CAPACITY,
      this.cloudPuffTex,
      true,
      5,
      'hull_breach_fire',
    );
    // 3. GPU-instanced axis-aligned directional streaks (decompression jets, sparks, overload arcs)
    this.streakPool = new InstancedAxisStreakPool(
      MAX_STREAK_CAPACITY,
      this.ventStreakTex,
      6,
      'hull_breach_streaks',
    );
    this.group.add(this.smokePool.mesh, this.firePool.mesh, this.streakPool.mesh);

    // 4. Spinning 3D jagged dark-metallic torn armor hull plates catching starlight & explosion PointLights
    const shardShape = new THREE.Shape();
    shardShape.moveTo(-0.48, -0.26);
    shardShape.lineTo(0.18, -0.34);
    shardShape.lineTo(0.52, -0.05);
    shardShape.lineTo(0.28, 0.34);
    shardShape.lineTo(-0.22, 0.28);
    shardShape.lineTo(-0.52, 0.04);
    shardShape.closePath();
    this.shardGeo = new THREE.ExtrudeGeometry(shardShape, {
      depth: 0.1,
      bevelEnabled: true,
      bevelThickness: 0.025,
      bevelSize: 0.02,
      bevelSegments: 1,
      steps: 1,
    });
    this.shardGeo.center();
    this.shardMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#3a4658'),
      roughness: 0.34,
      metalness: 0.78,
      emissive: new THREE.Color('#441606'),
      emissiveIntensity: 0.14,
      flatShading: true,
    });
    this.shardMesh = new THREE.InstancedMesh(this.shardGeo, this.shardMat, MAX_SHARD_CAPACITY);
    this.shardMesh.name = 'hull_fracture_shards';
    this.shardMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.shardMesh.frustumCulled = false;
    this.shardMesh.count = 0;
    for (let i = 0; i < MAX_SHARD_CAPACITY; i++) {
      this.shardMesh.setColorAt(i, initWhite);
    }
    this.group.add(this.shardMesh);
  }

  public setQuality(quality: GraphicsQuality): void {
    this.budget = getQualityBudget(quality);
  }

  public loadBattle(log: BattleLog): void {
    this.reset();

    const entityIdToIndex = new Map<string, number>();
    for (let i = 0; i < log.entities.length; i++) {
      entityIdToIndex.set(log.entities[i].id, i);
    }

    // Collect HullHitRecords (or synthesize fallback hits if a synthetic test log omitted hullHits)
    const rawHits: HullHitRecord[] =
      log.hullHits && log.hullHits.length > 0 ? log.hullHits : this.synthesizeFallbackHullHits(log);

    // Cache temporary 3D hull meshes per (factionId, hullId) to raycast-snap every armor hit
    // directly onto the REAL 3D warship geometry so craters & breaches sit flush on armor plates!
    const hullRaycastMeshes = new Map<string, THREE.Mesh>();
    const raycastMat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
    const raycaster = new THREE.Raycaster();
    const rayOrigin = new THREE.Vector3();
    const rayDir = new THREE.Vector3();

    const getRaycastMesh = (factionId: FactionId, hullId: HullId): THREE.Mesh => {
      const key = `${factionId}:${hullId}`;
      let mesh = hullRaycastMeshes.get(key);
      if (!mesh) {
        const bundle = this.shipFactory.getGeometryBundle(factionId, hullId);
        mesh = new THREE.Mesh(bundle.mergedInstanced, raycastMat);
        mesh.updateMatrixWorld(true);
        hullRaycastMeshes.set(key, mesh);
      }
      return mesh;
    };

    const snapHitToHullSurface = (
      factionId: FactionId,
      hullId: HullId,
      radius: number,
      hit: HullHitRecord,
    ): { pos: [number, number, number]; normal: [number, number, number] } => {
      const mesh = getRaycastMesh(factionId, hullId);
      const nx = hit.localNormal[0];
      const ny = hit.localNormal[1];
      const nz = hit.localNormal[2];
      const nLen = Math.hypot(nx, ny, nz) || 1;
      const unx = nx / nLen;
      const uny = ny / nLen;
      const unz = nz / nLen;

      // Primary ray: start outside hit.localPos along +localNormal and cast inward toward armor
      const pullback = Math.max(1.2, radius * 0.75);
      rayOrigin.set(
        hit.localPos[0] + unx * pullback,
        hit.localPos[1] + uny * pullback,
        hit.localPos[2] + unz * pullback,
      );
      rayDir.set(-unx, -uny, -unz).normalize();
      raycaster.set(rayOrigin, rayDir);
      let hits3d = raycaster.intersectObject(mesh, false);

      // Fallback ray: cast from outside point straight toward ship center (0,0,0)
      if (hits3d.length === 0) {
        rayOrigin.set(hit.localPos[0] * 1.45, hit.localPos[1] * 1.45, hit.localPos[2] * 1.45);
        if (rayOrigin.lengthSq() < 0.04) rayOrigin.set(0, radius * 1.4, 0);
        rayDir.copy(rayOrigin).negate().normalize();
        raycaster.set(rayOrigin, rayDir);
        hits3d = raycaster.intersectObject(mesh, false);
      }

      if (hits3d.length > 0) {
        const first = hits3d[0];
        const pt = first.point;
        let fnx = unx;
        let fny = uny;
        let fnz = unz;
        if (first.face) {
          fnx = first.face.normal.x;
          fny = first.face.normal.y;
          fnz = first.face.normal.z;
          // Ensure normal points outward (opposing incoming rayDir)
          if (fnx * rayDir.x + fny * rayDir.y + fnz * rayDir.z > 0) {
            fnx = -fnx;
            fny = -fny;
            fnz = -fnz;
          }
          const fl = Math.hypot(fnx, fny, fnz) || 1;
          fnx /= fl;
          fny /= fl;
          fnz /= fl;
        }
        return { pos: [pt.x, pt.y, pt.z], normal: [fnx, fny, fnz] };
      }

      return { pos: [...hit.localPos], normal: [unx, uny, unz] };
    };

    // Group armor-penetrating hits per hero ship & track killing blows
    const armorHitsByEntity = new Map<number, StoredHullHit[]>();
    const killHitByEntity = new Map<number, HullHitRecord>();
    const shieldHitEntities = new Set<number>();

    for (let i = 0; i < rawHits.length; i++) {
      const hit = rawHits[i];
      const idx = entityIdToIndex.get(hit.entityId);
      if (idx === undefined) continue;
      const meta = log.entities[idx];
      if (!isHeroShipMeta(meta)) continue;

      if (hit.isKillingBlow) {
        killHitByEntity.set(idx, hit);
      }

      if (hit.shieldAbsorbed) {
        shieldHitEntities.add(idx);
        continue;
      }

      let list = armorHitsByEntity.get(idx);
      if (!list) {
        list = [];
        armorHitsByEntity.set(idx, list);
      }
      const seed = hashStringSeed(`${hit.id}:${i}`);
      const damageFrac = clamp(hit.damage / Math.max(1, meta.maxHp), 0.01, 1.5);
      const craterScale = clamp(
        meta.radius * (0.16 + 0.34 * Math.sqrt(damageFrac)),
        0.48,
        meta.radius * 0.42,
      );
      const snapped = snapHitToHullSurface(meta.factionId, meta.hullId, meta.radius, hit);
      list.push({
        hit,
        entityIndex: idx,
        seed,
        damageFrac,
        craterScale,
        rollAngle: hashFloat(seed * 0.137) * Math.PI * 2,
        snappedLocalPos: snapped.pos,
        snappedLocalNormal: snapped.normal,
      });
    }
    raycastMat.dispose();

    // Detect shield collapse timestamps per hero ship from snapshots (for 0.55s electrical overload!)
    const shieldCollapseByEntity = new Map<number, number[]>();
    const prevShieldByEntity = new Float32Array(log.entities.length).fill(-1);
    for (let s = 0; s < log.snapshots.length; s++) {
      const snap = log.snapshots[s];
      for (let e = 0; e < snap.entities.length; e++) {
        const st = snap.entities[e];
        const idx = st.entityIndex;
        const meta = log.entities[idx];
        if (!meta || !isHeroShipMeta(meta) || meta.maxShield <= 0) continue;

        const prev = prevShieldByEntity[idx];
        if (st.alive) {
          if (prev > 0.5 && st.shield <= 0.5) {
            let list = shieldCollapseByEntity.get(idx);
            if (!list) {
              list = [];
              shieldCollapseByEntity.set(idx, list);
            }
            list.push(snap.time);
          }
          prevShieldByEntity[idx] = st.shield;
        }
      }
    }

    // Build HeroDamageTrack for every hero ship
    for (let i = 0; i < log.entities.length; i++) {
      const meta = log.entities[i];
      if (!isHeroShipMeta(meta)) continue;

      const hits = armorHitsByEntity.get(i) ?? [];
      hits.sort((a, b) => a.hit.time - b.hit.time);
      const collapses = shieldCollapseByEntity.get(i) ?? [];
      if (hits.length > 0 || collapses.length > 0 || shieldHitEntities.has(i)) {
        this.heroTracks.push({
          entityIndex: i,
          meta,
          hits,
          shieldCollapseTimes: collapses,
          seed: hashStringSeed(`${meta.id}:${log.seed}`),
        });
      }
    }

    // Index death event positions for exact fallback coordinates
    const deathEventByEntityId = new Map<string, { pos: [number, number, number]; weaponId?: WeaponId }>();
    for (const ev of log.events) {
      if ((ev.type === 'ship_destroyed' || ev.type === 'capital_destroyed') && ev.targetId) {
        deathEventByEntityId.set(ev.targetId, { pos: ev.position, weaponId: ev.weaponId });
      }
    }

    // Precompute deterministic physical fracture trajectories for EVERY destroyed hero ship!
    for (let i = 0; i < log.entities.length; i++) {
      const meta = log.entities[i];
      if (!isHeroShipMeta(meta) || meta.deathTime === null) continue;

      const armorHits = armorHitsByEntity.get(i) ?? [];
      const killHit = killHitByEntity.get(i) ?? (armorHits.length > 0 ? armorHits[armorHits.length - 1].hit : null);
      const deathEv = deathEventByEntityId.get(meta.id);

      const plan = this.buildFracturePlan(
        log,
        meta,
        i,
        armorHits,
        killHit,
        deathEv?.pos ?? [0, 0, 0],
        deathEv?.weaponId ?? killHit?.weaponId ?? 'plasma_cannon',
      );
      if (plan) {
        this.fracturePlans.push(plan);
        this.fractureByEntityId.set(meta.id, plan);
        this.wreckageRoot.add(plan.wreckGroup);
      }
    }
  }

  private synthesizeFallbackHullHits(log: BattleLog): HullHitRecord[] {
    const synthetic: HullHitRecord[] = [];
    const idToIdx = new Map<string, number>();
    for (let i = 0; i < log.entities.length; i++) {
      idToIdx.set(log.entities[i].id, i);
    }

    for (let eIdx = 0; eIdx < log.events.length; eIdx++) {
      const ev = log.events[eIdx];
      if (!ev.targetId) continue;
      if (ev.type !== 'ship_destroyed' && ev.type !== 'capital_destroyed') continue;
      const idx = idToIdx.get(ev.targetId);
      if (idx === undefined) continue;
      const meta = log.entities[idx];
      if (!isHeroShipMeta(meta)) continue;

      const rng = new Mulberry32(hashStringSeed(`fallback:${ev.id}:${log.seed}`));
      const dir = new THREE.Vector3(rng.range(-1, 1), rng.range(-0.4, 0.4), rng.range(-1, 1));
      if (dir.lengthSq() < 1e-4) dir.set(1, 0, 0);
      dir.normalize();

      const localPos: [number, number, number] = [
        rng.range(-meta.radius * 0.4, meta.radius * 0.4),
        rng.range(-meta.radius * 0.2, meta.radius * 0.25),
        rng.range(-meta.radius * 0.45, meta.radius * 0.45),
      ];
      const nVec = new THREE.Vector3(...localPos).normalize();
      if (nVec.lengthSq() < 1e-4) nVec.set(0, 1, 0);

      synthetic.push({
        id: `syn_${ev.id}`,
        time: meta.deathTime ?? ev.time,
        entityId: meta.id,
        attackerId: ev.actorId,
        weaponId: ev.weaponId ?? 'heavy_torpedo',
        damage: meta.maxHp * 0.35,
        shieldAbsorbed: false,
        localPos,
        localNormal: [nVec.x, nVec.y, nVec.z],
        impactDirWorld: [dir.x, dir.y, dir.z],
        section: 'core',
        isKillingBlow: true,
        overkillRatio: ev.type === 'capital_destroyed' ? 0.45 : 0.2,
      });
    }
    return synthetic;
  }

  private buildFracturePlan(
    log: BattleLog,
    meta: BattleEntityMeta,
    entityIndex: number,
    armorHits: StoredHullHit[],
    killHit: HullHitRecord | null,
    fallbackPos: [number, number, number],
    fallbackWeapon: WeaponId,
  ): FractureShipPlan | null {
    const deathTime = meta.deathTime;
    if (deathTime === null) return null;

    const sections = this.shipFactory.getFractureSections(meta.factionId, meta.hullId);
    if (sections.length === 0) return null;

    const shipSeed = hashStringSeed(`fracture:${meta.id}:${log.seed}`);
    const rng = new Mulberry32(shipSeed);
    const weaponId: WeaponId = killHit?.weaponId ?? fallbackWeapon;
    const overkillRatio = clamp(killHit?.overkillRatio ?? 0.22, 0, 2.5);

    // Exact ship pose & zero-G linear/angular momentum at deathTime
    const kin = sampleEntityDeathKinematics(log.snapshots, entityIndex, deathTime, fallbackPos, killHit);
    const deathPos = kin.pos;
    const deathQuat = kin.quat;
    const shipVel = kin.vel;
    const shipAngVel = kin.angVel;

    // Kill impact local coordinate & world direction
    const hitLocal = killHit
      ? new THREE.Vector3(killHit.localPos[0], killHit.localPos[1], killHit.localPos[2])
      : new THREE.Vector3(
          rng.range(-meta.radius * 0.3, meta.radius * 0.3),
          rng.range(-meta.radius * 0.15, meta.radius * 0.2),
          rng.range(-meta.radius * 0.35, meta.radius * 0.35),
        );

    const impactDirWorld = killHit
      ? new THREE.Vector3(
          killHit.impactDirWorld[0],
          killHit.impactDirWorld[1],
          killHit.impactDirWorld[2],
        )
      : new THREE.Vector3(rng.range(-1, 1), rng.range(-0.3, 0.3), rng.range(-1, 1));
    if (impactDirWorld.lengthSq() < 1e-4) {
      impactDirWorld.set(1, 0, 0);
    }
    impactDirWorld.normalize();

    // Accumulated structural damage per section for overload-collapse breakup physics
    const sectionDamage: Record<ShipSectionId, number> = {
      bow: 0,
      core: 0,
      port: 0,
      starboard: 0,
      bridge: 0,
      engines: 0,
    };
    let maxSectionDamage = 1;
    for (const h of armorHits) {
      sectionDamage[h.hit.section] += h.hit.damage;
      if (sectionDamage[h.hit.section] > maxSectionDamage) {
        maxSectionDamage = sectionDamage[h.hit.section];
      }
    }

    // Beam-lance cleave plane normal (perpendicular to beam direction & ship dorsal axis)
    const shipUpWorld = Y_AXIS.clone().applyQuaternion(deathQuat).normalize();
    let cleaveNormal = new THREE.Vector3().crossVectors(impactDirWorld, shipUpWorld);
    if (cleaveNormal.lengthSq() < 0.04) {
      cleaveNormal.crossVectors(impactDirWorld, X_AXIS.clone().applyQuaternion(deathQuat));
    }
    cleaveNormal.normalize();

    const sizeSpeed = clamp(1.35 + Math.sqrt(meta.radius) * 0.92, 2.2, 4.9);
    const violence = 1.0 + 0.45 * overkillRatio;
    const isCapital = meta.hullId === 'battleship' || meta.hullId === 'dreadnaught' || meta.hullId === 'factory';
    const maxChunkSpin = isCapital ? 1.1 : 2.15;

    // Secondary reactor rupture timing (physically derived per ship — never identical!)
    const hasSecondaryRupture = isCapitalOrCruiser(meta.hullId) || overkillRatio > 0.25;
    const ruptureDelay = hasSecondaryRupture
      ? clamp(
          0.28 +
            (meta.radius / 14.0) * 0.36 +
            (1.0 - Math.min(1, overkillRatio)) * 0.14 +
            rng.range(-0.07, 0.09),
          0.28,
          0.82,
        )
      : 0;
    const tRupture = deathTime + ruptureDelay;

    const mats = this.shipFactory.getMaterials(meta.factionId, meta.side);
    const hullMaterials: [THREE.Material, THREE.Material, THREE.Material] = [
      mats.primary,
      mats.secondary,
      mats.emissive,
    ];
    const hotCapMat = this.shipFactory.createCoolingFractureMaterial();
    const outerCapMat = this.shipFactory.createCoolingFractureMaterial();

    const wreckGroup = new THREE.Group();
    wreckGroup.name = `wreck_${meta.id}`;
    wreckGroup.visible = false;

    const chunks: ChunkKinematics[] = [];
    let coreChunkIndex = -1;

    // Phase 0: initial breakup velocity & torque per real 3D hull section
    for (let sIdx = 0; sIdx < sections.length; sIdx++) {
      const sec = sections[sIdx];
      if (sec.sectionId === 'core') {
        coreChunkIndex = sIdx;
      }

      const comLocal = new THREE.Vector3(sec.com[0], sec.com[1], sec.com[2]);
      const rWorld = comLocal.clone().applyQuaternion(deathQuat);
      const p0 = deathPos.clone().add(rWorld);
      const q0 = deathQuat.clone();

      const relLocal = comLocal.clone().sub(hitLocal);
      const dist = Math.max(0.35, relLocal.length());
      const relWorld = relLocal.clone().applyQuaternion(deathQuat);
      const radWorld = relWorld.clone();
      if (radWorld.lengthSq() < 0.01) {
        radWorld.set(rng.range(-1, 1), rng.range(-0.5, 0.5), rng.range(-1, 1));
      }
      radWorld.normalize();

      const massFactor = 0.55 + 0.55 * sec.massWeight;
      const deltaV = new THREE.Vector3();

      if (weaponId === 'rail_artillery') {
        // High-momentum kinetic punch-through along slug path + asymmetric perpendicular shear
        const struckDirect =
          sec.sectionId === killHit?.section ||
          (sec.sectionId !== 'core' && dist < meta.radius * 0.46);
        if (struckDirect) {
          deltaV.copy(impactDirWorld).multiplyScalar((sizeSpeed * violence * 1.48) / massFactor);
          deltaV.addScaledVector(radWorld, (sizeSpeed * 0.35) / massFactor);
        } else {
          // Shear perpendicular to the hypervelocity rail slug track
          const alongSlug = radWorld.dot(impactDirWorld);
          const perp = radWorld.clone().addScaledVector(impactDirWorld, -alongSlug);
          if (perp.lengthSq() < 0.02) {
            perp.set(rng.range(-1, 1), rng.range(-1, 1), rng.range(-1, 1));
          }
          perp.normalize();
          deltaV
            .copy(perp)
            .multiplyScalar((sizeSpeed * violence * 0.85) / massFactor)
            .addScaledVector(impactDirWorld, (sizeSpeed * 0.24) / massFactor);
        }
      } else if (weaponId === 'heavy_torpedo') {
        // Violent radial blast shockwave expanding outward from hitLocal
        const radialMag =
          (sizeSpeed * violence * 1.28) / ((0.52 + dist / Math.max(1, meta.radius)) * massFactor);
        deltaV.copy(radWorld).multiplyScalar(radialMag);
        deltaV.addScaledVector(impactDirWorld, (sizeSpeed * 0.2) / massFactor);
      } else if (weaponId === 'beam_lance') {
        // Clean superheated thermal cleave along plane perpendicular to beam
        const sideSign = relWorld.dot(cleaveNormal) >= 0 ? 1 : -1;
        const cleaveMag = (sizeSpeed * (0.68 + 0.3 * overkillRatio)) / massFactor;
        deltaV.copy(cleaveNormal).multiplyScalar(sideSign * cleaveMag);
        deltaV.addScaledVector(radWorld, (sizeSpeed * 0.18) / massFactor);
      } else {
        // Accumulated-damage structural overload collapse (flak, laser, plasma, disruptor)
        const dmgWeight = 0.65 + 0.75 * (sectionDamage[sec.sectionId] / maxSectionDamage);
        const peelMag = (sizeSpeed * violence * 0.84 * dmgWeight) / massFactor;
        deltaV.copy(radWorld).multiplyScalar(peelMag);
        deltaV.addScaledVector(impactDirWorld, (sizeSpeed * 0.18) / massFactor);
      }

      // Heavy armored core reactor spine stays anchored with monumental inertia while outer sections peel away
      if (sec.sectionId === 'core') {
        deltaV.multiplyScalar(killHit?.section === 'core' ? 0.58 : 0.35);
      }

      // Slight organic non-generic structural asymmetry
      deltaV.x += rng.range(-0.42, 0.42);
      deltaV.y += rng.range(-0.35, 0.35);
      deltaV.z += rng.range(-0.42, 0.42);

      const v0 = shipVel.clone().add(deltaV);

      // Real 3D off-center torque: tau = cross(lever, blastForce) / inertia
      const lever = relWorld.clone();
      lever.x += rng.range(-0.35, 0.35) * sec.radius;
      lever.y += rng.range(-0.35, 0.35) * sec.radius;
      lever.z += rng.range(-0.35, 0.35) * sec.radius;
      const tau = new THREE.Vector3().crossVectors(lever, deltaV);
      const inertia = Math.max(0.45, sec.massWeight * Math.max(0.9, sec.radius) * Math.max(0.9, sec.radius));
      const omega0 = shipAngVel.clone().addScaledVector(tau, 0.95 / inertia);
      if (weaponId === 'beam_lance') {
        // Stately heavy cleaved roll
        omega0.multiplyScalar(0.55);
      }
      const w0Speed = clamp(omega0.length(), 0.14, maxChunkSpin);
      const omega0Axis =
        omega0.lengthSq() > 1e-5
          ? omega0.clone().normalize()
          : new THREE.Vector3(rng.range(-1, 1), rng.range(-1, 1), rng.range(-1, 1)).normalize();

      // Determine exposed inward fracture face location & normal in chunk-local space
      const comLen = comLocal.length();
      const fractureNormalLocal =
        sec.sectionId === 'core' || comLen < 0.08
          ? new THREE.Vector3(rng.range(-1, 1), rng.range(-0.4, 0.4), rng.range(-1, 1)).normalize()
          : comLocal.clone().negate().normalize();
      const fractureFaceLocal = fractureNormalLocal.clone().multiplyScalar(sec.radius * 0.38);

      const isHotCoreOrStruck =
        sec.sectionId === 'core' ||
        sec.sectionId === killHit?.section ||
        dist < meta.radius * 0.65;

      // Build actual 3D chunk mesh (faction PBR hull + glowing torn interior bulkhead cap!)
      const chunkGroup = new THREE.Group();
      chunkGroup.name = `chunk_${sec.sectionId}`;
      const hullMesh = new THREE.Mesh(sec.geometry, hullMaterials);
      const capMesh = new THREE.Mesh(
        sec.fractureCapGeometry,
        isHotCoreOrStruck ? hotCapMat : outerCapMat,
      );
      chunkGroup.add(hullMesh, capMesh);
      wreckGroup.add(chunkGroup);

      // Compute exact pose at tRupture (before applying phase 1 secondary rupture impulse)
      const pRupture = p0.clone().addScaledVector(v0, ruptureDelay);
      const qRupture = q0.clone();
      if (hasSecondaryRupture && ruptureDelay > 0) {
        const qStep = new THREE.Quaternion().setFromAxisAngle(omega0Axis, w0Speed * ruptureDelay);
        qRupture.premultiply(qStep).normalize();
      }

      chunks.push({
        section: sec,
        isHotCoreOrStruck,
        fractureFaceLocal,
        fractureNormalLocal,
        p0,
        q0,
        v0,
        omega0Axis,
        omega0Speed: w0Speed,
        pRupture,
        qRupture,
        v1: v0.clone(),
        omega1Axis: omega0Axis.clone(),
        omega1Speed: w0Speed,
        chunkGroup,
      });
    }

    // Core position at tRupture for piecewise analytical secondary reactor blast wave
    const corePosAtRupture = new THREE.Vector3();
    if (coreChunkIndex >= 0) {
      corePosAtRupture.copy(chunks[coreChunkIndex].pRupture);
    } else {
      for (const ch of chunks) corePosAtRupture.add(ch.pRupture);
      corePosAtRupture.divideScalar(Math.max(1, chunks.length));
    }

    // Phase 1: apply secondary core reactor rupture impulse radiating outward from corePosAtRupture!
    if (hasSecondaryRupture) {
      const ruptureStrength = sizeSpeed * (0.62 + 0.34 * overkillRatio);
      for (let c = 0; c < chunks.length; c++) {
        const ch = chunks[c];
        const fromCore = ch.pRupture.clone().sub(corePosAtRupture);
        const coreDist = fromCore.length();
        const blastDir =
          coreDist > 0.08
            ? fromCore.clone().divideScalar(coreDist)
            : new THREE.Vector3(rng.range(-1, 1), rng.range(-0.6, 0.6), rng.range(-1, 1)).normalize();

        const massFactor = 0.55 + 0.55 * ch.section.massWeight;
        const kickMag =
          (ruptureStrength * (c === coreChunkIndex ? 0.22 : 1.0)) /
          ((0.62 + coreDist / Math.max(1, meta.radius)) * massFactor);
        const dv2 = blastDir.clone().multiplyScalar(kickMag);
        ch.v1.copy(ch.v0).add(dv2);

        // Secondary tumble torque kick
        const omegaVec = ch.omega0Axis.clone().multiplyScalar(ch.omega0Speed);
        const kickAxis = new THREE.Vector3(rng.range(-1, 1), rng.range(-1, 1), rng.range(-1, 1)).normalize();
        omegaVec.addScaledVector(kickAxis, rng.range(0.2, 0.68) / massFactor);
        const w1Speed = clamp(omegaVec.length(), 0.16, maxChunkSpin * 1.15);
        ch.omega1Speed = w1Speed;
        ch.omega1Axis.copy(omegaVec.normalize());
      }
    }

    // Precompute deterministic spinning 3D micro-armor hull plates (primary fracture + secondary rupture!)
    const shardCount = 20;
    const shards: ShardKinematics[] = [];
    const baseShardCol =
      meta.factionId === 'vaelori'
        ? new THREE.Color('#c8b48c')
        : meta.factionId === 'klyx'
          ? new THREE.Color('#648d88')
          : new THREE.Color('#9aa6b4');

    for (let k = 0; k < shardCount; k++) {
      const fromRupture = hasSecondaryRupture && k >= 12;
      const origin = fromRupture ? corePosAtRupture.clone() : deathPos.clone();
      const offset = new THREE.Vector3(
        rng.range(-1, 1),
        rng.range(-0.8, 0.8),
        rng.range(-1, 1),
      ).normalize();
      origin.addScaledVector(offset, rng.range(0.12, 0.55) * meta.radius);

      const speed = rng.range(0.85, 2.5) * sizeSpeed * (fromRupture ? 1.15 : 1.0);
      const v0 = shipVel.clone().addScaledVector(offset, speed);
      if (weaponId === 'rail_artillery' && !fromRupture && k < 6) {
        v0.addScaledVector(impactDirWorld, sizeSpeed * 1.35);
      }

      const rotAxis = new THREE.Vector3(rng.range(-1, 1), rng.range(-1, 1), rng.range(-1, 1)).normalize();
      const baseScale = clamp(meta.radius * rng.range(0.028, 0.068), 0.14, 0.62);
      const shade = rng.range(0.45, 0.95);
      shards.push({
        p0: origin,
        v0,
        rotAxis,
        rotSpeed: rng.range(1.6, 6.4),
        baseQuat: new THREE.Quaternion().setFromEuler(
          new THREE.Euler(rng.range(0, 6.28), rng.range(0, 6.28), rng.range(0, 6.28)),
        ),
        scaleX: baseScale * rng.range(0.8, 1.55),
        scaleY: baseScale * rng.range(0.6, 1.2),
        scaleZ: baseScale * rng.range(0.45, 0.95),
        spawnTime: fromRupture ? tRupture : deathTime,
        color: baseShardCol.clone().multiplyScalar(shade),
      });
    }

    return {
      entityId: meta.id,
      entityIndex,
      meta,
      deathTime,
      weaponId,
      overkillRatio,
      thermalDecayScale: weaponId === 'beam_lance' ? 1.6 : 1.0,
      hasSecondaryRupture,
      ruptureDelay,
      tRupture,
      corePosAtDeath: deathPos.clone(),
      corePosAtRupture,
      seed: shipSeed,
      chunks,
      coreChunkIndex,
      shards,
      wreckGroup,
      hotCapMat,
      outerCapMat,
    };
  }

  /** Evaluates exact closed-form analytical position & orientation of a chunk at ANY timeSec >= deathTime */
  private evaluateChunkPose(
    plan: FractureShipPlan,
    ch: ChunkKinematics,
    timeSec: number,
    outPos: THREE.Vector3,
    outQuat: THREE.Quaternion,
  ): void {
    const dt = Math.max(0, timeSec - plan.deathTime);
    if (!plan.hasSecondaryRupture || dt <= plan.ruptureDelay) {
      outPos.copy(ch.p0).addScaledVector(ch.v0, dt);
      this.tmpQuat2.setFromAxisAngle(ch.omega0Axis, ch.omega0Speed * dt);
      outQuat.copy(this.tmpQuat2).multiply(ch.q0);
    } else {
      const dt2 = dt - plan.ruptureDelay;
      outPos.copy(ch.pRupture).addScaledVector(ch.v1, dt2);
      this.tmpQuat2.setFromAxisAngle(ch.omega1Axis, ch.omega1Speed * dt2);
      outQuat.copy(this.tmpQuat2).multiply(ch.qRupture);
    }
  }

  public update(
    timeSec: number,
    _entities: BattleEntityMeta[],
    getLivePose: (entityIndex: number) => LiveHeroPose | null | undefined,
  ): void {
    this.smokePool.beginFrame();
    this.firePool.beginFrame();
    this.streakPool.beginFrame();
    this.cachedBreachLights.length = 0;

    let craterCharCount = 0;
    let craterMoltenCount = 0;
    let shardCount = 0;

    const maxCraters = this.budget.maxCraters;
    const maxBreachesPerShip = this.budget.maxBreachesPerShip;
    const density = this.budget.particleDensity;

    // ========================================================================
    // LAYERS 1 & 2: Alive Hero Ships — Craters, Directional Breaches & Shield Overload
    // ========================================================================
    for (let t = 0; t < this.heroTracks.length; t++) {
      const track = this.heroTracks[t];
      const live = getLivePose(track.entityIndex);
      if (!live || !live.alive || live.cloaked) continue;

      const meta = track.meta;
      const ventRgb = getFactionVentColor(meta.factionId);

      // Shield collapse electrical overload flicker (0.55s window after shield hits 0!)
      for (let c = 0; c < track.shieldCollapseTimes.length; c++) {
        const age = timeSec - track.shieldCollapseTimes[c];
        if (age >= 0 && age <= 0.55) {
          this.emitShieldOverloadArcs(live, meta, age, track.seed + c * 97, density);
        }
      }

      // Collect all armor hits landed on this ship up to timeSec
      const hits = track.hits;
      let activeHitEnd = 0;
      while (activeHitEnd < hits.length && hits[activeHitEnd].hit.time <= timeSec) {
        activeHitEnd++;
      }
      if (activeHitEnd === 0) continue;

      // Render persistent scorch craters & cooling molten breaches (snapped flush onto real 3D armor!)
      const hpRatio = live.hp / Math.max(1, meta.maxHp);
      const isHeavilyDamaged = hpRatio < 0.72;
      const startIdx = Math.max(0, activeHitEnd - 24);
      for (let h = startIdx; h < activeHitEnd; h++) {
        const sh = hits[h];
        const hit = sh.hit;
        const age = timeSec - hit.time;
        if (age < 0) continue;

        // Exact raycast-snapped armor surface point & outward triangle normal
        this.tmpNorm.set(
          sh.snappedLocalNormal[0],
          sh.snappedLocalNormal[1],
          sh.snappedLocalNormal[2],
        );
        if (this.tmpNorm.lengthSq() < 1e-4) {
          this.tmpNorm.set(0, 1, 0);
        } else {
          this.tmpNorm.normalize();
        }

        const normalOffset = Math.max(0.035, meta.radius * 0.01);
        this.tmpPos
          .set(sh.snappedLocalPos[0], sh.snappedLocalPos[1], sh.snappedLocalPos[2])
          .addScaledVector(this.tmpNorm, normalOffset)
          .applyQuaternion(live.quat)
          .add(live.pos);

        this.tmpNorm.applyQuaternion(live.quat).normalize();

        // Surface-aligned decal orientation flush against the exact armor plate
        this.tmpQuat.setFromUnitVectors(Z_AXIS, this.tmpNorm);
        this.tmpQuat2.setFromAxisAngle(Z_AXIS, sh.rollAngle);
        this.tmpQuat.multiply(this.tmpQuat2);

        const stretchX = hit.weaponId === 'beam_lance' ? 1.55 : 1.0;
        const stretchY = hit.weaponId === 'beam_lance' ? 0.78 : 1.0;
        this.tmpScale.set(sh.craterScale * stretchX, sh.craterScale * stretchY, 1);
        this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);

        if (craterCharCount < maxCraters) {
          this.craterCharMesh.setMatrixAt(craterCharCount, this.tmpMat);
          this.tmpColor.setRGB(1, 1, 1);
          this.craterCharMesh.setColorAt(craterCharCount, this.tmpColor);
          craterCharCount++;
        }

        // Blackbody thermal cooling for molten slag interior:
        // 0..2.0s white-orange incandescent -> 2..14s cooling orange-red embers -> persistent smoldering core when hp < 72%
        const moltenWindow = isHeavilyDamaged ? 22.0 : 12.0;
        if (age < moltenWindow && craterMoltenCount < maxCraters) {
          let heat = 0;
          let glowMult = 1.0;
          if (age < 2.0) {
            const u = age / 2.0;
            heat = 1.0 - 0.25 * u;
            glowMult = 2.5 - 0.8 * u;
          } else {
            const u = (age - 2.0) / Math.max(1, moltenWindow - 2.0);
            const floorGlow = isHeavilyDamaged ? 0.42 : 0.0;
            heat = Math.max(isHeavilyDamaged ? 0.48 : 0.0, 0.75 * Math.pow(Math.max(0, 1 - u), 1.2));
            const flicker = 0.86 + 0.14 * Math.sin(timeSec * 9.5 + sh.seed);
            glowMult = Math.max(floorGlow, 1.55 * Math.pow(Math.max(0, 1 - u), 1.35)) * flicker;
          }

          if (glowMult > 0.04) {
            evaluateBlackbodyColor(heat, this.tmpBlackbody);
            this.tmpColor.setRGB(
              this.tmpBlackbody.r * glowMult,
              this.tmpBlackbody.g * glowMult,
              this.tmpBlackbody.b * glowMult,
            );
            this.craterMoltenMesh.setMatrixAt(craterMoltenCount, this.tmpMat);
            this.craterMoltenMesh.setColorAt(craterMoltenCount, this.tmpColor);
            craterMoltenCount++;
          }
        }

        // Fresh thermal dynamic light pulse for significant capital/cruiser armor hits
        if (age < 1.35 && (isCapitalOrCruiser(meta.hullId) || sh.damageFrac >= 0.08)) {
          const fade = Math.pow(Math.max(0, 1 - age / 1.35), 1.8);
          const lightCol =
            hit.weaponId === 'beam_lance'
              ? 0xffe4a8
              : hit.weaponId === 'disruptor_arc'
                ? 0x5eead4
                : 0xff9a3c;
          this.cachedBreachLights.push({
            time: hit.time,
            duration: 1.35,
            x: this.tmpPos.x + this.tmpNorm.x * meta.radius * 0.35,
            y: this.tmpPos.y + this.tmpNorm.y * meta.radius * 0.35,
            z: this.tmpPos.z + this.tmpNorm.z * meta.radius * 0.35,
            color: lightCol,
            peakIntensity: (8 + meta.radius * 1.45) * clamp(sh.damageFrac * 3.2, 0.55, 1.8) * fade,
            distance: clamp(18 + meta.radius * 3.6, 22, 68),
          });
        }
      }

      // Layer 2: Localized directional hull breaches venting fire, plasma/atmosphere, smoke & welding sparks
      const breachStride = Math.max(1, Math.ceil(activeHitEnd / maxBreachesPerShip));
      let emittedBreaches = 0;
      for (let h = activeHitEnd - 1; h >= 0 && emittedBreaches < maxBreachesPerShip; h -= breachStride) {
        const sh = hits[h];
        const age = timeSec - sh.hit.time;
        if (age < 0) continue;
        emittedBreaches++;

        this.tmpNorm.set(
          sh.snappedLocalNormal[0],
          sh.snappedLocalNormal[1],
          sh.snappedLocalNormal[2],
        );
        if (this.tmpNorm.lengthSq() < 1e-4) this.tmpNorm.set(0, 1, 0);
        else this.tmpNorm.normalize();

        this.tmpPos
          .set(sh.snappedLocalPos[0], sh.snappedLocalPos[1], sh.snappedLocalPos[2])
          .applyQuaternion(live.quat)
          .add(live.pos);
        this.tmpNorm.applyQuaternion(live.quat).normalize();

        this.emitDirectionalBreachPlume(
          this.tmpPos,
          this.tmpNorm,
          meta.radius,
          age,
          timeSec,
          sh.seed,
          ventRgb,
          density,
        );
      }
    }

    // ========================================================================
    // LAYER 3: Non-Generic Zero-G 3D Rigid-Body Hull Fracture & Burning Hulks
    // ========================================================================
    for (let p = 0; p < this.fracturePlans.length; p++) {
      const plan = this.fracturePlans[p];
      const age = timeSec - plan.deathTime;
      if (age < 0 || age > WRECKAGE_LIFETIME) {
        plan.wreckGroup.visible = false;
        continue;
      }

      plan.wreckGroup.visible = true;

      // Smooth fade-out scale only in final 1.5s of the 28s wreckage lifespan
      const lifeScale =
        age > WRECKAGE_LIFETIME - WRECKAGE_FADE_WINDOW
          ? Math.max(0.001, (WRECKAGE_LIFETIME - age) / WRECKAGE_FADE_WINDOW)
          : 1.0;

      // Animate blackbody cooling on exposed interior fracture bulkhead caps!
      const effectiveAge = age / plan.thermalDecayScale;
      const ruptureAge = plan.hasSecondaryRupture ? timeSec - plan.tRupture : -1;
      const ruptureFlash =
        ruptureAge >= 0 && ruptureAge < 1.35
          ? Math.pow(1 - ruptureAge / 1.35, 1.8)
          : 0;

      // Hot core / struck section cap material (crisp dark steel + glowing veined fissures!)
      const hotHeat = clamp(
        Math.exp(-effectiveAge * 0.14) * 0.94 + ruptureFlash * 0.45,
        0,
        1,
      );
      evaluateBlackbodyColor(hotHeat, this.tmpBlackbody);
      plan.hotCapMat.emissive.copy(this.tmpBlackbody);
      plan.hotCapMat.emissiveIntensity =
        (0.02 + 2.15 * Math.pow(hotHeat, 1.4)) * (0.94 + 0.06 * Math.sin(timeSec * 11 + plan.seed));

      // Outer structural section cap material (cools slightly faster)
      const outerHeat = clamp(
        Math.exp(-effectiveAge * 0.2) * 0.85 + ruptureFlash * 0.26,
        0,
        1,
      );
      evaluateBlackbodyColor(outerHeat, this.tmpBlackbody);
      plan.outerCapMat.emissive.copy(this.tmpBlackbody);
      plan.outerCapMat.emissiveIntensity = 0.015 + 1.55 * Math.pow(outerHeat, 1.5);

      // Update every 3D structural chunk's exact analytical zero-G pose + fracture-face fire/smoke/embers
      for (let c = 0; c < plan.chunks.length; c++) {
        const ch = plan.chunks[c];
        this.evaluateChunkPose(plan, ch, timeSec, this.tmpPos, this.tmpQuat);
        ch.chunkGroup.position.copy(this.tmpPos);
        ch.chunkGroup.quaternion.copy(this.tmpQuat);
        ch.chunkGroup.scale.setScalar(lifeScale);

        // Emit zero-G corkscrew smoke ribbons, fire plumes, and incandescent embers from torn fracture faces!
        if (age < 24.0) {
          this.emitChunkFractureTrails(plan, ch, c, timeSec, age, density);
        }
      }

      // Secondary core rupture burst sparks & flash plume right around tRupture!
      if (plan.hasSecondaryRupture && ruptureAge >= 0 && ruptureAge < 2.2) {
        this.emitSecondaryRuptureBurst(plan, ruptureAge, density);
      }

      // Update spinning 3D micro-armor shards
      const maxShards = Math.min(plan.shards.length, this.budget.maxShardsPerWreck);
      for (let k = 0; k < maxShards && shardCount < MAX_SHARD_CAPACITY; k++) {
        const sh = plan.shards[k];
        const sAge = timeSec - sh.spawnTime;
        if (sAge < 0 || sAge > 18.0) continue;

        const shardFade = sAge > 16.0 ? Math.max(0.01, (18.0 - sAge) / 2.0) : 1.0;
        this.tmpPos.copy(sh.p0).addScaledVector(sh.v0, sAge);
        this.tmpQuat.setFromAxisAngle(sh.rotAxis, sh.rotSpeed * sAge).multiply(sh.baseQuat);
        this.tmpScale.set(sh.scaleX * shardFade, sh.scaleY * shardFade, sh.scaleZ * shardFade);
        this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
        this.shardMesh.setMatrixAt(shardCount, this.tmpMat);
        this.shardMesh.setColorAt(shardCount, sh.color);
        shardCount++;
      }
    }

    // Commit instanced mesh buffers
    this.craterCharMesh.count = craterCharCount;
    this.craterCharMesh.visible = craterCharCount > 0;
    if (craterCharCount > 0) {
      this.craterCharMesh.instanceMatrix.needsUpdate = true;
      if (this.craterCharMesh.instanceColor) this.craterCharMesh.instanceColor.needsUpdate = true;
    }

    this.craterMoltenMesh.count = craterMoltenCount;
    this.craterMoltenMesh.visible = craterMoltenCount > 0;
    if (craterMoltenCount > 0) {
      this.craterMoltenMesh.instanceMatrix.needsUpdate = true;
      if (this.craterMoltenMesh.instanceColor) this.craterMoltenMesh.instanceColor.needsUpdate = true;
    }

    this.shardMesh.count = shardCount;
    this.shardMesh.visible = shardCount > 0;
    if (shardCount > 0) {
      this.shardMesh.instanceMatrix.needsUpdate = true;
      if (this.shardMesh.instanceColor) this.shardMesh.instanceColor.needsUpdate = true;
    }

    this.smokePool.commit();
    this.firePool.commit();
    this.streakPool.commit();
  }

  private emitDirectionalBreachPlume(
    origin: THREE.Vector3,
    normal: THREE.Vector3,
    hullRadius: number,
    age: number,
    timeSec: number,
    seed: number,
    ventRgb: [number, number, number],
    density: number,
  ): void {
    // Build orthonormal basis around breach surface normal for lateral turbulence
    const refUp = Math.abs(normal.y) > 0.88 ? X_AXIS : Y_AXIS;
    this.tmpTangentA.crossVectors(refUp, normal).normalize();
    this.tmpTangentB.crossVectors(normal, this.tmpTangentA).normalize();

    const scale = clamp(hullRadius * 0.145, 0.36, 1.48);
    const activeDecay = age < 16.0 ? 1.0 : Math.max(0.32, Math.exp(-(age - 16.0) * 0.07));

    // 1. Flickering Breach Fire Tongues erupting along surface normal right out of the scorched crater
    const fireCount = Math.max(1, Math.round(3 * density));
    for (let i = 0; i < fireCount; i++) {
      const cycle = 0.68 + 0.34 * hashFloat(seed + i * 19.3);
      const phase = fract((timeSec + hashFloat(seed + i * 7.1) * 3.0) / cycle);
      const dist = scale * (0.12 + phase * 1.55);
      const swirl = Math.sin(timeSec * 6.5 + seed + i * 2.1) * scale * 0.18 * phase;
      const swirl2 = Math.cos(timeSec * 5.2 + seed * 1.3 + i) * scale * 0.18 * phase;

      const px = origin.x + normal.x * dist + this.tmpTangentA.x * swirl + this.tmpTangentB.x * swirl2;
      const py = origin.y + normal.y * dist + this.tmpTangentA.y * swirl + this.tmpTangentB.y * swirl2;
      const pz = origin.z + normal.z * dist + this.tmpTangentA.z * swirl + this.tmpTangentB.z * swirl2;

      const heat = clamp(1.0 - phase * 0.78, 0.12, 1.0);
      evaluateBlackbodyColor(heat, this.tmpBlackbody);
      const alpha = Math.sin(phase * Math.PI) * 0.82 * activeDecay;
      const puffSize = scale * (0.48 + phase * 0.75);
      this.firePool.push(
        px,
        py,
        pz,
        puffSize,
        this.tmpBlackbody.r * 1.5,
        this.tmpBlackbody.g * 1.38,
        this.tmpBlackbody.b * 1.12,
        alpha,
        seed + phase * 2.4 + i,
      );
    }

    // 2. Pressurized Atmosphere / Plasma Decompression Jet (strongest during first 9s after puncture!)
    if (age < 11.0) {
      const jetDecay = Math.pow(Math.max(0, 1 - age / 11.0), 0.75);
      const jetFlicker = 0.74 + 0.26 * Math.sin(timeSec * 29.0 + seed * 3.7);
      const jetLen = scale * (2.4 + 1.4 * jetFlicker) * jetDecay;
      const jetWidth = scale * (0.42 + 0.16 * jetFlicker);
      this.streakPool.push(
        origin.x,
        origin.y,
        origin.z,
        normal.x,
        normal.y,
        normal.z,
        jetLen,
        jetWidth,
        ventRgb[0] * 1.15,
        ventRgb[1] * 1.15,
        ventRgb[2] * 1.15,
        0.72 * jetDecay * jetFlicker,
      );
    }

    // 3. Dark Zero-G Billowing Smoke Puffs drifting out along normal
    const smokeCount = Math.max(1, Math.round(3 * density));
    for (let i = 0; i < smokeCount; i++) {
      const cycle = 1.65 + 0.55 * hashFloat(seed + i * 31.7);
      const phase = fract((timeSec + hashFloat(seed + i * 11.9) * 5.0) / cycle);
      const dist = scale * (0.55 + phase * 4.2);
      const curlA = Math.sin(timeSec * 1.9 + seed + i * 1.7) * scale * 0.55 * phase;
      const curlB = Math.cos(timeSec * 1.6 + seed * 0.8 + i * 2.3) * scale * 0.55 * phase;

      const px = origin.x + normal.x * dist + this.tmpTangentA.x * curlA + this.tmpTangentB.x * curlB;
      const py = origin.y + normal.y * dist + this.tmpTangentA.y * curlA + this.tmpTangentB.y * curlB;
      const pz = origin.z + normal.z * dist + this.tmpTangentA.z * curlA + this.tmpTangentB.z * curlB;

      // Subtle warm fire-backlighting near breach cooling to dark charcoal
      const warm = Math.max(0, 1 - phase * 2.8);
      const alpha = Math.sin(phase * Math.PI) * 0.54 * activeDecay;
      const puffSize = scale * (0.85 + phase * 2.15);
      this.smokePool.push(
        px,
        py,
        pz,
        puffSize,
        0.11 + 0.24 * warm,
        0.11 + 0.1 * warm,
        0.13 + 0.03 * warm,
        alpha,
        seed * 0.5 + phase * 1.9 + i * 1.1,
      );
    }

    // 4. Erratic Arc-Welding Sparks shooting in a tight cone around normal
    const sparkBurstGate = Math.sin(timeSec * 7.8 + seed * 1.9) * Math.cos(timeSec * 13.4 + seed);
    if (sparkBurstGate > -0.15) {
      const sparkCount = Math.max(1, Math.round(3 * density));
      for (let i = 0; i < sparkCount; i++) {
        const cycle = 0.42 + 0.26 * hashFloat(seed + i * 43.1);
        const slot = Math.floor(timeSec / cycle);
        const phase = fract(timeSec / cycle);
        const sSeed = seed + slot * 17.3 + i * 53.7;

        const spreadA = (hashFloat(sSeed) - 0.5) * 1.15;
        const spreadB = (hashFloat(sSeed + 3.1) - 0.5) * 1.15;
        this.tmpDir
          .copy(normal)
          .addScaledVector(this.tmpTangentA, spreadA)
          .addScaledVector(this.tmpTangentB, spreadB)
          .normalize();

        const dist = scale * (0.2 + phase * 3.8);
        const sx = origin.x + this.tmpDir.x * dist;
        const sy = origin.y + this.tmpDir.y * dist;
        const sz = origin.z + this.tmpDir.z * dist;

        const isElectricArc = hashFloat(sSeed + 9.2) > 0.65;
        const fade = (1 - phase) * (1 - phase) * activeDecay;
        this.streakPool.push(
          sx,
          sy,
          sz,
          this.tmpDir.x,
          this.tmpDir.y,
          this.tmpDir.z,
          scale * (0.65 + 0.75 * (1 - phase)),
          scale * 0.14,
          isElectricArc ? 0.75 : 2.35,
          isElectricArc ? 1.65 : 1.55,
          isElectricArc ? 2.55 : 0.65,
          0.92 * fade,
        );
      }
    }
  }

  /** Brief 0.55s crackling electrical overload across the hull when shields collapse! */
  private emitShieldOverloadArcs(
    live: LiveHeroPose,
    meta: BattleEntityMeta,
    age: number,
    seed: number,
    density: number,
  ): void {
    const envelope = Math.sin((age / 0.55) * Math.PI);
    const arcCount = Math.max(5, Math.round(16 * density));
    const step = Math.floor(age * 26);

    for (let i = 0; i < arcCount; i++) {
      const s = seed + step * 31.7 + i * 19.1;
      const theta = hashFloat(s) * Math.PI * 2;
      const phi = Math.acos(clamp(hashFloat(s + 2.3) * 2 - 1, -1, 1));
      const r = meta.radius * (0.62 + 0.32 * hashFloat(s + 4.7));

      this.tmpPos
        .set(
          Math.sin(phi) * Math.cos(theta) * r * 0.85,
          Math.cos(phi) * r * 0.55,
          Math.sin(phi) * Math.sin(theta) * r * 1.1,
        )
        .applyQuaternion(live.quat)
        .add(live.pos);

      this.tmpDir
        .set(hashFloat(s + 6.1) - 0.5, hashFloat(s + 8.3) - 0.5, hashFloat(s + 10.7) - 0.5)
        .normalize();

      const len = meta.radius * (0.28 + 0.35 * hashFloat(s + 12.1));
      const isWhiteHot = hashFloat(s + 14.3) > 0.62;
      this.streakPool.push(
        this.tmpPos.x,
        this.tmpPos.y,
        this.tmpPos.z,
        this.tmpDir.x,
        this.tmpDir.y,
        this.tmpDir.z,
        len,
        Math.max(0.12, meta.radius * 0.048),
        isWhiteHot ? 1.85 : 0.55,
        isWhiteHot ? 2.25 : 1.75,
        2.6,
        0.9 * envelope,
      );
    }
  }

  /**
   * Emits 100% scrubbable zero-G corkscrew smoke ribbons, clinging fire plumes, and
   * drifting incandescent embers straight off each tumbling section's exposed fracture face!
   */
  private emitChunkFractureTrails(
    plan: FractureShipPlan,
    ch: ChunkKinematics,
    chunkIdx: number,
    timeSec: number,
    age: number,
    density: number,
  ): void {
    const chunkScale = clamp(ch.section.radius * 0.55, 0.55, 4.2);
    const seed = plan.seed + chunkIdx * 173;

    // 1. Curved Zero-G Trailing Smoke Ribbon sampled along exact past analytical poses!
    const trailSteps = this.budget.smokeTrailSteps;
    const emitInterval = 0.24;
    const baseSlot = Math.floor(timeSec / emitInterval);
    const smokeLife = 3.2;

    for (let k = 0; k < trailSteps; k++) {
      const slot = baseSlot - k;
      const tEmit = slot * emitInterval;
      if (tEmit < plan.deathTime) break;
      const puffAge = timeSec - tEmit;
      if (puffAge < 0 || puffAge > smokeLife) continue;

      const u = puffAge / smokeLife;
      this.evaluateChunkPose(plan, ch, tEmit, this.tmpPos2, this.tmpQuat);
      // World position of the chunk's torn interior face at exact emission instant tEmit
      this.tmpNorm.copy(ch.fractureFaceLocal).applyQuaternion(this.tmpQuat);
      this.tmpPos2.add(this.tmpNorm);

      // Gentle outward zero-G drift from the torn face normal at emission
      this.tmpDir.copy(ch.fractureNormalLocal).applyQuaternion(this.tmpQuat).normalize();
      const drift = chunkScale * (0.25 + u * 1.45);
      const px = this.tmpPos2.x + this.tmpDir.x * drift;
      const py = this.tmpPos2.y + this.tmpDir.y * drift;
      const pz = this.tmpPos2.z + this.tmpDir.z * drift;

      const overallFade = age > 18.0 ? Math.max(0, (24.0 - age) / 6.0) : 1.0;
      const alpha = Math.sin(u * Math.PI) * 0.44 * overallFade;
      const heatGlow = Math.max(0, 1 - u * 2.6) * Math.max(0, 1 - age / 14.0);
      const size = chunkScale * (0.7 + u * 2.15);

      this.smokePool.push(
        px,
        py,
        pz,
        size,
        0.1 + 0.35 * heatGlow,
        0.1 + 0.14 * heatGlow,
        0.12 + 0.03 * heatGlow,
        alpha,
        slot * 0.7 + chunkIdx + u * 1.4,
      );
    }

    // 2. Clinging Localized Fire Plumes on Torn Bulkhead Faces (first 14s as compartments burn off!)
    if (age < 14.5) {
      const fireDecay = Math.pow(Math.max(0, 1 - age / 14.5), 0.9);
      const faceWorldPos = this.tmpPos2
        .copy(ch.fractureFaceLocal)
        .applyQuaternion(ch.chunkGroup.quaternion)
        .add(ch.chunkGroup.position);
      const faceWorldNorm = this.tmpDir
        .copy(ch.fractureNormalLocal)
        .applyQuaternion(ch.chunkGroup.quaternion)
        .normalize();

      const flameCount = Math.max(1, Math.round((ch.isHotCoreOrStruck ? 3 : 2) * density));
      for (let f = 0; f < flameCount; f++) {
        const cycle = 0.65 + 0.35 * hashFloat(seed + f * 23.7);
        const phase = fract((timeSec + hashFloat(seed + f * 9.3) * 4.0) / cycle);
        const dist = chunkScale * (0.12 + phase * 1.25);

        const px = faceWorldPos.x + faceWorldNorm.x * dist;
        const py = faceWorldPos.y + faceWorldNorm.y * dist;
        const pz = faceWorldPos.z + faceWorldNorm.z * dist;

        const heat = clamp((1.0 - phase * 0.72) * (0.65 + 0.35 * fireDecay), 0.1, 1.0);
        evaluateBlackbodyColor(heat, this.tmpBlackbody);
        const alpha = Math.sin(phase * Math.PI) * 0.82 * fireDecay;
        this.firePool.push(
          px,
          py,
          pz,
          chunkScale * (0.55 + phase * 0.85),
          this.tmpBlackbody.r * 1.65,
          this.tmpBlackbody.g * 1.45,
          this.tmpBlackbody.b * 1.2,
          alpha,
          seed + phase * 2.8 + f,
        );
      }

      // 3. Drifting Incandescent Embers peeled off torn bulkhead edges
      const emberCount = Math.max(1, Math.round(3 * density));
      for (let e = 0; e < emberCount; e++) {
        const cycle = 1.4 + 0.8 * hashFloat(seed + e * 41.3);
        const slot = Math.floor(timeSec / cycle);
        const phase = fract(timeSec / cycle);
        const eSeed = seed + slot * 29.1 + e * 67.3;

        const dx = hashFloat(eSeed) - 0.5 + faceWorldNorm.x * 0.55;
        const dy = hashFloat(eSeed + 1.7) - 0.5 + faceWorldNorm.y * 0.55;
        const dz = hashFloat(eSeed + 3.9) - 0.5 + faceWorldNorm.z * 0.55;
        const dLen = Math.max(0.01, Math.hypot(dx, dy, dz));
        const travel = chunkScale * (0.4 + phase * 3.6);

        const px = faceWorldPos.x + (dx / dLen) * travel;
        const py = faceWorldPos.y + (dy / dLen) * travel;
        const pz = faceWorldPos.z + (dz / dLen) * travel;

        const emberHeat = clamp(0.95 - phase * 0.65, 0.2, 1.0);
        evaluateBlackbodyColor(emberHeat, this.tmpBlackbody);
        const fade = (1 - phase) * fireDecay;
        this.firePool.push(
          px,
          py,
          pz,
          chunkScale * (0.18 + 0.14 * (1 - phase)),
          this.tmpBlackbody.r * 2.2,
          this.tmpBlackbody.g * 1.9,
          this.tmpBlackbody.b * 1.4,
          0.92 * fade,
          eSeed,
        );
      }
    }
  }

  /** Secondary reactor core rupture visual burst radiating from corePosAtRupture */
  private emitSecondaryRuptureBurst(
    plan: FractureShipPlan,
    ruptureAge: number,
    density: number,
  ): void {
    const u = clamp(ruptureAge / 2.2, 0, 1);
    const origin = plan.corePosAtRupture;
    const radius = plan.meta.radius;

    // Hot incandescent plasma tongues shooting out between separating hull halves
    const jetCount = Math.max(4, Math.round(12 * density));
    for (let i = 0; i < jetCount; i++) {
      const s = plan.seed + 9001 + i * 37.3;
      const theta = hashFloat(s) * Math.PI * 2;
      const phi = Math.acos(clamp(hashFloat(s + 1.9) * 2 - 1, -1, 1));
      const dx = Math.sin(phi) * Math.cos(theta);
      const dy = Math.cos(phi);
      const dz = Math.sin(phi) * Math.sin(theta);

      const speed = radius * (1.2 + 1.6 * hashFloat(s + 4.1));
      const dist = speed * Math.pow(u, 0.72);
      const fade = Math.pow(Math.max(0, 1 - u), 1.4);

      this.streakPool.push(
        origin.x + dx * dist * 0.35,
        origin.y + dy * dist * 0.35,
        origin.z + dz * dist * 0.35,
        dx,
        dy,
        dz,
        radius * (0.45 + 1.15 * u) * fade + 0.2,
        radius * (0.14 + 0.1 * (1 - u)),
        2.6,
        1.85 - 0.8 * u,
        0.95 - 0.7 * u,
        0.92 * fade,
      );
    }

    // Backlit expanding core fireball puffs (kept transparent enough to NEVER hide the breaking 3D chunks!)
    const puffCount = Math.max(3, Math.round(7 * density));
    for (let i = 0; i < puffCount; i++) {
      const s = plan.seed + 4201 + i * 23.1;
      const dx = hashFloat(s) - 0.5;
      const dy = hashFloat(s + 2.7) - 0.5;
      const dz = hashFloat(s + 5.3) - 0.5;
      const dLen = Math.max(0.01, Math.hypot(dx, dy, dz));
      const spread = radius * (0.35 + u * 1.85);
      const heat = clamp(1.0 - u * 0.85, 0.1, 1.0);
      evaluateBlackbodyColor(heat, this.tmpBlackbody);
      const alpha = Math.pow(Math.max(0, 1 - u), 1.5) * 0.62;

      this.firePool.push(
        origin.x + (dx / dLen) * spread,
        origin.y + (dy / dLen) * spread,
        origin.z + (dz / dLen) * spread,
        radius * (0.45 + u * 1.15),
        this.tmpBlackbody.r * 1.7,
        this.tmpBlackbody.g * 1.45,
        this.tmpBlackbody.b * 1.15,
        alpha,
        s + u * 1.8,
      );
    }
  }

  /**
   * Returns world position of the fractured core wreckage for a dead hero ship at timeSec
   * so slowmo_kill and aftermath cameras track the ACTUAL breaking hull!
   */
  public getWreckageCentroid(entityId: string, timeSec: number, out: THREE.Vector3): boolean {
    const plan = this.fractureByEntityId.get(entityId);
    if (!plan) return false;
    const age = timeSec - plan.deathTime;
    if (age < 0 || age > WRECKAGE_LIFETIME) return false;

    if (plan.coreChunkIndex >= 0) {
      this.evaluateChunkPose(plan, plan.chunks[plan.coreChunkIndex], timeSec, out, this.tmpQuat);
      return true;
    }

    // Mass-weighted centroid across all structural chunks
    out.set(0, 0, 0);
    let weightSum = 0;
    for (let c = 0; c < plan.chunks.length; c++) {
      const ch = plan.chunks[c];
      this.evaluateChunkPose(plan, ch, timeSec, this.tmpPos, this.tmpQuat);
      const w = ch.section.massWeight;
      out.addScaledVector(this.tmpPos, w);
      weightSum += w;
    }
    if (weightSum > 1e-5) {
      out.divideScalar(weightSum);
      return true;
    }
    return false;
  }

  /**
   * Returns active bright thermal/rupture point lights for dynamic illumination of nearby ship hulls,
   * sorted by intensity descending (capped at 8).
   */
  public getActiveDynamicLights(timeSec: number): DynamicLightPulse[] {
    const pulses: DynamicLightPulse[] = [];

    // 1. Fracturing ships: initial fracture flash, secondary core rupture flash, & smoldering glow
    for (let i = 0; i < this.fracturePlans.length; i++) {
      const plan = this.fracturePlans[i];
      const age = timeSec - plan.deathTime;
      if (age < 0 || age > 12.0) continue;

      const rad = plan.meta.radius;
      const isCap =
        plan.meta.hullId === 'battleship' ||
        plan.meta.hullId === 'dreadnaught' ||
        plan.meta.hullId === 'factory';

      // Evaluate current core position for accurate moving wreckage firelight
      if (plan.coreChunkIndex >= 0) {
        this.evaluateChunkPose(
          plan,
          plan.chunks[plan.coreChunkIndex],
          timeSec,
          this.tmpPos,
          this.tmpQuat,
        );
      } else {
        this.tmpPos.copy(plan.corePosAtDeath);
      }

      // Initial fracture flash (0..2.8s)
      if (age < 2.8) {
        const u = age / 2.8;
        const fade = Math.pow(1 - u, 1.65);
        const flicker = 0.9 + 0.1 * Math.sin(timeSec * 24 + plan.seed);
        pulses.push({
          x: this.tmpPos.x,
          y: this.tmpPos.y,
          z: this.tmpPos.z,
          color: u < 0.32 ? 0xffdfa8 : 0xff7824,
          intensity: (isCap ? 44 : 24) * (0.75 + 0.25 * (rad / 8.0)) * fade * flicker,
          distance: clamp(rad * 9.5, 32, 130),
        });
      } else if (age < 11.5 && isCapitalOrCruiser(plan.meta.hullId)) {
        // Smoldering molten hulk ambient firelight illuminating drifting chunks & nearby ships
        const fade = Math.pow(Math.max(0, 1 - (age - 2.8) / 8.7), 1.3);
        const flicker = 0.82 + 0.18 * Math.sin(timeSec * 10.5 + plan.seed);
        pulses.push({
          x: this.tmpPos.x,
          y: this.tmpPos.y,
          z: this.tmpPos.z,
          color: 0xff5a18,
          intensity: (isCap ? 11.5 : 6.5) * fade * flicker,
          distance: clamp(rad * 4.5, 22, 54),
        });
      }

      // Secondary reactor core rupture flash (0..2.2s after tRupture)
      if (plan.hasSecondaryRupture) {
        const rAge = timeSec - plan.tRupture;
        if (rAge >= 0 && rAge < 2.2) {
          const u = rAge / 2.2;
          const fade = Math.pow(1 - u, 1.7);
          pulses.push({
            x: plan.corePosAtRupture.x,
            y: plan.corePosAtRupture.y,
            z: plan.corePosAtRupture.z,
            color: u < 0.28 ? 0xfff2cc : 0xff7c26,
            intensity: (isCap ? 56 : 30) * (1 + 0.25 * plan.overkillRatio) * fade,
            distance: clamp(rad * 11.5, 40, 148),
          });
        }
      }
    }

    // 2. Fresh capital/cruiser hull breach lights captured during update()
    for (let i = 0; i < this.cachedBreachLights.length; i++) {
      const b = this.cachedBreachLights[i];
      if (b.peakIntensity > 0.5) {
        pulses.push({
          x: b.x,
          y: b.y,
          z: b.z,
          color: b.color,
          intensity: b.peakIntensity,
          distance: b.distance,
        });
      }
    }

    if (pulses.length > MAX_DYNAMIC_LIGHTS) {
      pulses.sort((a, b) => b.intensity - a.intensity);
      pulses.length = MAX_DYNAMIC_LIGHTS;
    } else if (pulses.length > 1) {
      pulses.sort((a, b) => b.intensity - a.intensity);
    }
    return pulses;
  }

  public reset(): void {
    for (const plan of this.fracturePlans) {
      this.wreckageRoot.remove(plan.wreckGroup);
      plan.hotCapMat.dispose();
      plan.outerCapMat.dispose();
    }
    this.fracturePlans = [];
    this.fractureByEntityId.clear();
    this.heroTracks = [];
    this.cachedBreachLights = [];

    this.craterCharMesh.count = 0;
    this.craterCharMesh.visible = false;
    this.craterMoltenMesh.count = 0;
    this.craterMoltenMesh.visible = false;
    this.shardMesh.count = 0;
    this.shardMesh.visible = false;

    this.smokePool.beginFrame();
    this.smokePool.commit();
    this.firePool.beginFrame();
    this.firePool.commit();
    this.streakPool.beginFrame();
    this.streakPool.commit();
  }

  public dispose(): void {
    this.reset();

    this.craterCharMesh.dispose();
    this.craterMoltenMesh.dispose();
    this.craterPlaneGeo.dispose();
    this.craterCharMat.dispose();
    this.craterMoltenMat.dispose();

    this.smokePool.dispose();
    this.firePool.dispose();
    this.streakPool.dispose();

    this.shardMesh.dispose();
    this.shardGeo.dispose();
    this.shardMat.dispose();

    this.craterCharTex.dispose();
    this.craterMoltenTex.dispose();
    this.cloudPuffTex.dispose();
    this.ventStreakTex.dispose();
  }
}
