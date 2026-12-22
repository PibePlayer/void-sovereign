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

interface TimedEventEntry {
  event: BattleEvent;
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
}

const MAX_EVENT_DURATION = 6.6;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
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
      return 1.55;
    case 'cloak_reveal':
      return 0.95;
    case 'flak_burst':
      return 1.45;
    case 'shield_hit':
      return 0.48;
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
      return 1.42;
    case 'beam_lance':
      return 0.78;
    case 'rail_artillery':
      return 0.72;
    case 'disruptor_arc':
      return 0.65;
    case 'flak_battery':
      return 0.76;
    case 'plasma_cannon':
      return 0.52;
    case 'pulse_laser':
    case 'drone_bay':
    default:
      return 0.34;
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

/** Procedural soft radial glow texture (CanvasTexture with DataTexture fallback). */
function createSoftGlowTexture(): THREE.Texture {
  const size = 128;
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const half = size * 0.5;
      const grad = ctx.createRadialGradient(half, half, 0, half, half, half);
      grad.addColorStop(0.0, 'rgba(255, 255, 255, 1.0)');
      grad.addColorStop(0.16, 'rgba(255, 252, 240, 0.92)');
      grad.addColorStop(0.38, 'rgba(255, 235, 200, 0.45)');
      grad.addColorStop(0.68, 'rgba(255, 210, 170, 0.12)');
      grad.addColorStop(1.0, 'rgba(255, 200, 150, 0.0)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, size, size);
      const tex = new THREE.CanvasTexture(canvas);
      tex.needsUpdate = true;
      return tex;
    }
  }

  const data = new Uint8Array(size * size * 4);
  const half = size * 0.5;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x + 0.5 - half) / half;
      const dy = (y + 0.5 - half) / half;
      const r2 = dx * dx + dy * dy;
      const g = r2 >= 1 ? 0 : Math.exp(-r2 * 5.2) * (1 - r2);
      const v = Math.round(clamp(g, 0, 1) * 255);
      const idx = (y * size + x) * 4;
      data[idx] = 255;
      data[idx + 1] = 255;
      data[idx + 2] = 255;
      data[idx + 3] = v;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.needsUpdate = true;
  return tex;
}

/** Procedural painterly multi-octave turbulent smoke/fireball puff texture. */
function createSmokePuffTexture(): THREE.Texture {
  const size = 128;
  const rng = new Mulberry32(0x51a0c3e7);

  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.clearRect(0, 0, size, size);
      const half = size * 0.5;

      // Subtle turbulent core foundation
      const baseGrad = ctx.createRadialGradient(half, half, 0, half, half, half * 0.72);
      baseGrad.addColorStop(0.0, 'rgba(248, 245, 242, 0.52)');
      baseGrad.addColorStop(0.48, 'rgba(205, 200, 202, 0.24)');
      baseGrad.addColorStop(1.0, 'rgba(155, 155, 165, 0.0)');
      ctx.fillStyle = baseGrad;
      ctx.fillRect(0, 0, size, size);

      // 24 multi-octave asymmetric billowing lobes for photographic smoke/fire cloud detail
      for (let i = 0; i < 24; i++) {
        const tier = i < 8 ? 0 : i < 16 ? 1 : 2;
        const angle = (i / (tier === 0 ? 8 : 8)) * Math.PI * 2 + rng.range(-0.34, 0.34);
        const dist =
          (tier === 0 ? rng.range(0.06, 0.28) : tier === 1 ? rng.range(0.18, 0.44) : rng.range(0.1, 0.52)) *
          half;
        const cx = half + Math.cos(angle) * dist;
        const cy = half + Math.sin(angle) * dist;
        const rad =
          (tier === 0 ? rng.range(0.28, 0.44) : tier === 1 ? rng.range(0.18, 0.32) : rng.range(0.1, 0.2)) *
          half;
        const shade = Math.round(tier === 2 ? rng.range(215, 255) : rng.range(168, 245));
        const alpha = tier === 0 ? rng.range(0.26, 0.44) : rng.range(0.18, 0.36);
        const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, rad);
        g.addColorStop(0.0, `rgba(${shade}, ${shade}, ${Math.min(255, shade + 4)}, ${alpha})`);
        g.addColorStop(0.45, `rgba(${shade}, ${shade}, ${shade}, ${alpha * 0.52})`);
        g.addColorStop(1.0, `rgba(${shade}, ${shade}, ${shade}, 0.0)`);
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(cx, cy, rad, 0, Math.PI * 2);
        ctx.fill();
      }

      // Carve subtle organic wisps along the outer perimeter so puffs never read as smooth circles
      ctx.globalCompositeOperation = 'destination-out';
      for (let c = 0; c < 10; c++) {
        const a = (c / 10) * Math.PI * 2 + rng.range(-0.25, 0.25);
        const d = rng.range(0.56, 0.84) * half;
        const cx = half + Math.cos(a) * d;
        const cy = half + Math.sin(a) * d;
        const rad = rng.range(0.16, 0.28) * half;
        const carve = ctx.createRadialGradient(cx, cy, 0, cx, cy, rad);
        carve.addColorStop(0.0, 'rgba(0,0,0,0.42)');
        carve.addColorStop(1.0, 'rgba(0,0,0,0.0)');
        ctx.fillStyle = carve;
        ctx.beginPath();
        ctx.arc(cx, cy, rad, 0, Math.PI * 2);
        ctx.fill();
      }

      // Soft circular mask to guarantee zero hard box clipping at edges
      ctx.globalCompositeOperation = 'destination-in';
      const mask = ctx.createRadialGradient(half, half, half * 0.28, half, half, half);
      mask.addColorStop(0.0, 'rgba(255,255,255,1.0)');
      mask.addColorStop(0.68, 'rgba(255,255,255,0.72)');
      mask.addColorStop(1.0, 'rgba(255,255,255,0.0)');
      ctx.fillStyle = mask;
      ctx.fillRect(0, 0, size, size);

      const tex = new THREE.CanvasTexture(canvas);
      tex.needsUpdate = true;
      return tex;
    }
  }

  // Pure DataTexture fallback
  const data = new Uint8Array(size * size * 4);
  const half = size * 0.5;
  const lobes: Array<{ x: number; y: number; r: number; w: number }> = [];
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2 + rng.range(-0.2, 0.2);
    const d = rng.range(0.08, 0.34);
    lobes.push({ x: Math.cos(a) * d, y: Math.sin(a) * d, r: rng.range(0.28, 0.45), w: rng.range(0.35, 0.65) });
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5 - half) / half;
      const ny = (y + 0.5 - half) / half;
      const dist = Math.hypot(nx, ny);
      let acc = Math.max(0, 1 - dist * 1.15) * 0.6;
      for (const l of lobes) {
        const d = Math.hypot(nx - l.x, ny - l.y) / l.r;
        if (d < 1) {
          const f = 1 - d * d;
          acc += f * f * l.w * 0.45;
        }
      }
      const edgeMask = clamp(1 - Math.max(0, (dist - 0.55) / 0.45), 0, 1);
      const aVal = Math.round(clamp(acc * edgeMask, 0, 1) * 255);
      const idx = (y * size + x) * 4;
      data[idx] = 240;
      data[idx + 1] = 240;
      data[idx + 2] = 245;
      data[idx + 3] = aVal;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.needsUpdate = true;
  return tex;
}

/** Procedural crisp horizontal anamorphic cinema lens flare streak texture. */
function createAnamorphicFlareTexture(): THREE.Texture {
  const width = 256;
  const height = 64;

  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.clearRect(0, 0, width, height);
      const cx = width * 0.5;
      const cy = height * 0.5;

      // Razor horizontal anamorphic bar
      for (let y = 0; y < height; y++) {
        const ny = (y + 0.5 - cy) / cy;
        const vy = Math.exp(-ny * ny * 18.0);
        const coreY = Math.exp(-ny * ny * 72.0);
        if (vy < 0.004) continue;
        const grad = ctx.createLinearGradient(0, y, width, y);
        const aEdge = 0;
        const aMid = clamp(vy * 0.52 + coreY * 0.35, 0, 1);
        const aPeak = clamp(vy * 0.75 + coreY * 0.95, 0, 1);
        grad.addColorStop(0.0, `rgba(255,255,255,${aEdge})`);
        grad.addColorStop(0.18, `rgba(220,240,255,${aMid * 0.32})`);
        grad.addColorStop(0.38, `rgba(245,250,255,${aMid})`);
        grad.addColorStop(0.5, `rgba(255,255,255,${aPeak})`);
        grad.addColorStop(0.62, `rgba(245,250,255,${aMid})`);
        grad.addColorStop(0.82, `rgba(220,240,255,${aMid * 0.32})`);
        grad.addColorStop(1.0, `rgba(255,255,255,${aEdge})`);
        ctx.fillStyle = grad;
        ctx.fillRect(0, y, width, 1);
      }

      // Luminous central star bloom
      const star = ctx.createRadialGradient(cx, cy, 0, cx, cy, height * 0.52);
      star.addColorStop(0.0, 'rgba(255, 255, 255, 1.0)');
      star.addColorStop(0.3, 'rgba(255, 250, 240, 0.72)');
      star.addColorStop(0.7, 'rgba(220, 238, 255, 0.16)');
      star.addColorStop(1.0, 'rgba(200, 230, 255, 0.0)');
      ctx.globalCompositeOperation = 'lighter';
      ctx.fillStyle = star;
      ctx.fillRect(cx - height * 0.6, 0, height * 1.2, height);

      const tex = new THREE.CanvasTexture(canvas);
      tex.needsUpdate = true;
      return tex;
    }
  }

  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const ny = (y + 0.5 - height * 0.5) / (height * 0.5);
    const vy = Math.exp(-ny * ny * 22.0);
    for (let x = 0; x < width; x++) {
      const nx = (x + 0.5 - width * 0.5) / (width * 0.5);
      const hx = Math.exp(-Math.abs(nx) * 3.8) * (1 - nx * nx);
      const star = Math.exp(-(nx * nx * 18 + ny * ny * 6));
      const val = clamp(vy * hx * 1.25 + star * 0.9, 0, 1);
      const idx = (y * width + x) * 4;
      data[idx] = 255;
      data[idx + 1] = 255;
      data[idx + 2] = 255;
      data[idx + 3] = Math.round(val * 255);
    }
  }
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
  tex.needsUpdate = true;
  return tex;
}

/** Procedural hexagonal energy lattice texture for directional shield hits & cloak ripples. */
function createShieldHexTexture(): THREE.Texture {
  const size = 128;
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
      ctx.fillRect(0, 0, size, size);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.88)';
      ctx.lineWidth = 1.6;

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
      const edge = Math.max(gx, gy) > 0.84 ? 225 : 42;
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

/** Creates an instanced GPU camera-facing billboard ShaderMaterial. */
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
          vec2 offset = instanceMatrix[0].xy * position.x + instanceMatrix[1].xy * position.y;
          mvCenter.xy += offset;
          gl_Position = projectionMatrix * mvCenter;
        #else
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        #endif
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMap;
      varying vec2 vUv;
      varying vec3 vColor;
      #ifdef USE_INSTANCE_ALPHA
        varying float vAlpha;
      #endif

      void main() {
        vec4 tex = texture2D(uMap, vUv);
        if (tex.a < 0.008) discard;
        #ifdef USE_INSTANCE_ALPHA
          float alpha = tex.a * vAlpha;
          if (alpha < 0.008) discard;
          gl_FragColor = vec4(tex.rgb * vColor, alpha);
        #else
          gl_FragColor = vec4(tex.rgb * vColor * tex.a, tex.a);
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

/** Creates a directional hexagonal ripple dome shader for shield hits & cloak shimmer. */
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
        #else
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        #endif
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uHexMap;
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vPhase;

      void main() {
        float distFromApex = 1.0 - vUv.y;
        float rimFade = smoothstep(1.0, 0.42, distFromApex);
        float rippleWave = exp(-pow((distFromApex - vPhase * 1.15) * 6.8, 2.0));
        float secondaryWave = exp(-pow((distFromApex - max(0.0, vPhase - 0.18) * 1.1) * 8.5, 2.0)) * 0.45;
        float impactHotspot = exp(-distFromApex * 4.2) * pow(1.0 - vPhase, 1.4);
        float hex = texture2D(uHexMap, vec2(vUv.x * 3.5, distFromApex * 2.4 - vPhase * 0.4)).a;
        float envelope = (1.0 - vPhase) * rimFade;
        float energy = (impactHotspot * 1.35 + (rippleWave + secondaryWave) * (0.45 + 1.15 * hex) + 0.18 * hex) * envelope;
        if (energy < 0.01) discard;
        gl_FragColor = vec4(vColor * energy, clamp(energy, 0.0, 1.0));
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

  // Pooled GPU instanced meshes (10 draw calls total for all battlefield VFX)
  private readonly boltPool: THREE.InstancedMesh;
  private readonly beamPool: THREE.InstancedMesh;
  private readonly contrailPool: THREE.InstancedMesh;
  private readonly glowSpritePool: THREE.InstancedMesh;
  private readonly firePuffPool: THREE.InstancedMesh;
  private readonly smokePuffPool: THREE.InstancedMesh;
  private readonly smokeAlphaAttr: THREE.InstancedBufferAttribute;
  private readonly flarePool: THREE.InstancedMesh;
  private readonly shieldPatchPool: THREE.InstancedMesh;
  private readonly shieldPhaseAttr: THREE.InstancedBufferAttribute;
  private readonly ringPool: THREE.InstancedMesh;
  private readonly ringOpacityAttr: THREE.InstancedBufferAttribute;
  private readonly debrisPool: THREE.InstancedMesh;

  private readonly maxBolts = 1100;
  private readonly maxBeams = 420;
  private readonly maxContrails = 4200;
  private readonly maxGlowSprites = 950;
  private readonly maxFirePuffs = 750;
  private readonly maxSmokePuffs = 850;
  private readonly maxFlares = 220;
  private readonly maxShieldPatches = 180;
  private readonly maxRings = 260;
  private readonly maxDebris = 520;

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

  private quality: GraphicsQuality = 'ultra';
  private qualityScale = 1.0;

  private entries: TimedEventEntry[] = [];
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
  };

  // Pre-allocated snapshot bracket buffer for contrail sampling (zero per-frame alloc)
  private readonly trailBracketPool: SnapshotBracket[] = [];

  // Reusable scratch objects (zero per-frame allocations)
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpQuatA = new THREE.Quaternion();
  private readonly tmpQuatB = new THREE.Quaternion();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpPos2 = new THREE.Vector3();
  private readonly tmpStart = new THREE.Vector3();
  private readonly tmpEnd = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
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

  private readonly disposables: Array<{ dispose: () => void }> = [];

  constructor() {
    this.group.name = 'battle_vfx';

    // Generate procedural soft radial & volumetric textures once
    const softGlowTex = createSoftGlowTexture();
    const smokePuffTex = createSmokePuffTexture();
    const flareStreakTex = createAnamorphicFlareTexture();
    const shieldHexTex = createShieldHexTexture();
    this.disposables.push(softGlowTex, smokePuffTex, flareStreakTex, shieldHexTex);

    // 1. Bolt pool (tapered elongated energy bolt / spark / shrapnel / FTL spear along +Z)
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

    // 4. Glow sprite pool (GPU camera-facing soft radial glow billboards)
    const glowGeo = new THREE.PlaneGeometry(1, 1);
    const glowMat = createBillboardMaterial(softGlowTex, THREE.AdditiveBlending, false);
    this.glowSpritePool = this.makePool(glowGeo, glowMat, this.maxGlowSprites, 6);

    // 5. Fireball puff pool (GPU camera-facing volumetric billowing additive fire puffs)
    const fireGeo = new THREE.PlaneGeometry(1, 1);
    const fireMat = createBillboardMaterial(smokePuffTex, THREE.AdditiveBlending, false);
    this.firePuffPool = this.makePool(fireGeo, fireMat, this.maxFirePuffs, 5);

    // 6. Dark smoke puff pool (GPU camera-facing NormalBlending volumetric charcoal smoke)
    const smokeGeo = new THREE.PlaneGeometry(1, 1);
    this.smokeAlphaAttr = new THREE.InstancedBufferAttribute(
      new Float32Array(this.maxSmokePuffs),
      1,
    );
    this.smokeAlphaAttr.setUsage(THREE.DynamicDrawUsage);
    smokeGeo.setAttribute('aAlpha', this.smokeAlphaAttr);
    const smokeMat = createBillboardMaterial(smokePuffTex, THREE.NormalBlending, true);
    this.smokePuffPool = this.makePool(smokeGeo, smokeMat, this.maxSmokePuffs, 2);

    // 7. Anamorphic horizontal flare pool (screen-space horizontal cinema flare bars)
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

    // 10. Tumbling burning metallic hull debris pool
    const debrisGeo = new THREE.DodecahedronGeometry(0.55, 0);
    const debrisMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: 0xff4e14,
      emissiveIntensity: 0.76,
      metalness: 0.78,
      roughness: 0.34,
      flatShading: true,
    });
    this.debrisPool = this.makePool(debrisGeo, debrisMat, this.maxDebris, 1);

    this.group.add(
      this.debrisPool,
      this.smokePuffPool,
      this.contrailPool,
      this.boltPool,
      this.beamPool,
      this.ringPool,
      this.shieldPatchPool,
      this.firePuffPool,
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
   * Loads both combat events and full battle telemetry/snapshots for contrails,
   * progressive hull damage fires, per-ship hyperspace streaks & faction VFX.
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
   * Loads battle entities & snapshots for deterministic curving engine contrails,
   * progressive pre-death hull damage fires/smoke/sparks, per-ship warp-in FTL streaks,
   * and faction/hull-aware weapon & explosion scaling.
   */
  public loadBattleMeta(log: BattleLog): void {
    this.battleLog = log;
    this.entityById.clear();
    this.entityIndexById.clear();
    this.contrailTracks = [];
    this.damageTracks = [];
    this.attackerWarpIndices = [];
    this.defenderWarpIndices = [];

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
    this.lastUpdateTime = timeSec;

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
        this.renderEvent(entry, age, u, getEntityPos);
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
  }

  private flushPools(): void {
    this.commitPool(this.boltPool, this.boltCount);
    this.commitPool(this.beamPool, this.beamCount);
    this.commitPool(this.contrailPool, this.contrailCount);
    this.commitPool(this.glowSpritePool, this.glowCount);
    this.commitPool(this.firePuffPool, this.fireCount);
    this.commitPool(this.smokePuffPool, this.smokeCount, this.smokeAlphaAttr);
    this.commitPool(this.flarePool, this.flareCount);
    this.commitPool(this.shieldPatchPool, this.shieldPatchCount, this.shieldPhaseAttr);
    this.commitPool(this.ringPool, this.ringCount, this.ringOpacityAttr);
    this.commitPool(this.debrisPool, this.debrisCount);
  }

  private commitPool(
    mesh: THREE.InstancedMesh,
    count: number,
    extraAttr?: THREE.InstancedBufferAttribute,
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
  ): void {
    const cap = Math.floor(this.maxSmokePuffs * this.qualityScale);
    if (this.smokeCount >= cap || diameter <= 0.02 || alpha <= 0.01) return;
    this.writeBillboardMatrix(pos, diameter, diameter, rotRad);
    this.smokePuffPool.setMatrixAt(this.smokeCount, this.tmpMat);
    this.tmpColor.setRGB(r, g, b);
    this.smokePuffPool.setColorAt(this.smokeCount, this.tmpColor);
    this.smokeAlphaAttr.setX(this.smokeCount, clamp(alpha, 0, 1));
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

      // 1. Flickering hull breach fireball + hot core
      const flicker =
        0.66 +
        0.22 * Math.sin(timeSec * 19.0 + phaseSeed) +
        0.16 * Math.cos(timeSec * 33.0 + phaseSeed * 1.7);
      const fireSize = hullScale * (0.28 + 0.24 * severity) * flicker;

      this.pushFirePuff(
        this.tmpPos,
        fireSize * 1.65,
        timeSec * 1.4 * smokeSpinDir + phaseSeed,
        2.35 * flicker,
        0.95 * flicker,
        0.18 * flicker,
      );
      this.pushGlowSprite(
        this.tmpPos,
        fireSize * 1.05,
        2.7 * flicker,
        2.05 * flicker,
        0.82 * flicker,
      );

      // 2. Drifting dark charcoal smoke & glowing ember wake trail
      const driftDist = hullScale * (1.2 + 0.85 * severity);
      for (let k = 0; k < smokeSteps; k++) {
        const rawPhase = (timeSec * 0.72 + phaseSeed * 0.13 + k / smokeSteps) % 1.0;
        const p = rawPhase < 0 ? rawPhase + 1.0 : rawPhase;
        this.tmpPos2.copy(this.tmpPos).addScaledVector(this.tmpVentDir, p * driftDist);
        const puffSize = fireSize * (1.1 + p * 2.5);
        const alpha = Math.sin(p * Math.PI) * (0.48 + 0.28 * severity);
        // Slightly warm fire-underlit near breach, cooling to dark soot charcoal
        const heat = Math.max(0, 1 - p * 3.2);
        this.pushSmokePuff(
          this.tmpPos2,
          puffSize,
          phaseSeed + p * 2.2 * smokeSpinDir,
          0.1 + 0.35 * heat,
          0.1 + 0.14 * heat,
          0.12 + 0.04 * heat,
          alpha,
        );

        // Drifting glowing hot ember fleck riding the smoke plume
        if (k === 0 && severity > 0.25) {
          const emberFade = (1 - p) * (0.7 + 0.3 * Math.sin(timeSec * 27 + phaseSeed));
          this.tmpPos2.y += Math.sin(p * 6.0 + phaseSeed) * hullScale * 0.12;
          this.pushGlowSprite(
            this.tmpPos2,
            Math.max(0.45, hullScale * 0.14) * emberFade,
            2.6 * emberFade,
            1.35 * emberFade,
            0.3 * emberFade,
          );
        }
      }

      // 3. Intermittent bright electrical short-circuit sparks spraying from damaged conduit
      const sparkCycle = (timeSec * (1.6 + severity * 1.4) + phaseSeed * 0.37) % 1.0;
      const sc = sparkCycle < 0 ? sparkCycle + 1.0 : sparkCycle;
      if (sc < 0.26) {
        const su = sc / 0.26;
        const sf = 1 - su;
        const sparkTick = Math.floor(timeSec * (1.6 + severity * 1.4) + phaseSeed * 0.37);
        const sRng = new Mulberry32(bSeed ^ (sparkTick * 2654435761));
        const sparkCount = severity > 0.55 && this.quality !== 'low' ? 3 : 2;
        const isElectric = sRng.range(0, 1) > 0.45;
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
          const spd = hullScale * sRng.range(0.9, 2.2);
          this.tmpPos2.copy(this.tmpPos).addScaledVector(this.tmpDir, su * spd);
          if (isElectric) {
            this.pushBolt(
              this.tmpPos2,
              this.tmpDir,
              Math.max(0.16, hullScale * 0.045),
              Math.max(0.9, hullScale * 0.28) * sf,
              0.85 * sf,
              2.35 * sf,
              2.9 * sf,
            );
          } else {
            this.pushBolt(
              this.tmpPos2,
              this.tmpDir,
              Math.max(0.16, hullScale * 0.045),
              Math.max(0.9, hullScale * 0.28) * sf,
              2.8 * sf,
              1.95 * sf,
              0.65 * sf,
            );
          }
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Event Dispatcher
  // ---------------------------------------------------------------------------

  private renderEvent(
    entry: TimedEventEntry,
    age: number,
    u: number,
    getEntityPos?: EntityPositionLookup,
  ): void {
    const ev = entry.event;

    switch (ev.type) {
      case 'weapon_fire':
        this.renderWeaponFire(entry, age, u, getEntityPos);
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

  // ---------------------------------------------------------------------------
  // UPGRADE 3 & 4: Curving Torpedoes, Multi-Layer Beams, Rail Slugs, Lasers & Plasma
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
    getEntityPos?: EntityPositionLookup,
  ): void {
    const ev = entry.event;
    const weapon = ev.weaponId ?? 'pulse_laser';
    const isAttacker = ev.side !== 'defender';
    const faction = this.getEntityFaction(ev.actorId);

    switch (weapon) {
      case 'beam_lance': {
        if (!this.resolveEndpoints(ev, true, getEntityPos)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        const dist = this.tmpDir.length();
        if (dist < 0.2) return;
        this.tmpDir.multiplyScalar(1 / dist);

        // Anchor beam impact right onto the struck hull surface
        const targetRad = this.getEntityRadius(ev.targetId, 3.0);
        const surfacePull = Math.min(dist * 0.35, targetRad * 0.62);
        this.tmpPos2.copy(this.tmpEnd).addScaledVector(this.tmpDir, -surfacePull);

        const envelope = u < 0.12 ? u / 0.12 : Math.pow(1 - (u - 0.12) / 0.88, 1.25);
        const pulse = 0.88 + 0.12 * Math.sin(age * 52 + entry.seed);
        const outerR = (1.18 + 0.36 * envelope) * pulse * envelope;
        const midR = outerR * 0.58;
        const innerR = outerR * 0.25;

        // Faction-themed outer plasma sheath + blazing white-hot beam core
        let sr = 0.35;
        let sg = 1.65;
        let sb = 2.65;
        if (faction === 'vaelori') {
          // Iconic Alkari solar-gold & radiant amber beam lance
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
          this.tmpPos2,
          outerR,
          sr * 0.72 * envelope,
          sg * 0.72 * envelope,
          sb * 0.72 * envelope,
        );
        // Layer 2: Saturated plasma mantle
        this.pushBeamSegment(
          this.tmpStart,
          this.tmpPos2,
          midR,
          sr * 1.15 * envelope,
          sg * 1.15 * envelope,
          sb * 1.15 * envelope,
        );
        // Layer 3: Blinding white-hot inner core
        this.pushBeamSegment(
          this.tmpStart,
          this.tmpPos2,
          innerR,
          3.1 * envelope,
          3.1 * envelope,
          3.1 * envelope,
        );

        // Glowing muzzle flare + subtle horizontal anamorphic glint
        this.pushGlowSprite(
          this.tmpStart,
          4.2 * envelope * pulse,
          (sr * 0.55 + 1.3) * envelope,
          (sg * 0.55 + 1.3) * envelope,
          (sb * 0.55 + 1.3) * envelope,
        );
        if (envelope > 0.35) {
          this.pushAnamorphicFlare(
            this.tmpStart,
            12.5 * envelope,
            1.4 * envelope,
            sr * 0.85 * envelope,
            sg * 0.85 * envelope,
            sb * 0.85 * envelope,
          );
        }

        // Scorching hull impact hotspot + slag flame puff + anamorphic flare
        this.pushGlowSprite(
          this.tmpPos2,
          (5.4 + 1.4 * pulse) * envelope,
          2.9 * envelope,
          2.45 * envelope,
          1.75 * envelope,
        );
        this.pushFirePuff(
          this.tmpPos2,
          4.6 * envelope,
          age * 3.8 + entry.seed,
          2.5 * envelope,
          1.25 * envelope,
          0.28 * envelope,
        );
        this.pushAnamorphicFlare(
          this.tmpPos2,
          18.0 * envelope,
          1.85 * envelope,
          2.7 * envelope,
          2.1 * envelope,
          1.25 * envelope,
        );

        // Directional molten spark fountain spraying outward from exact hull impact point!
        this.tmpPerpA.crossVectors(this.tmpDir, this.tmpUp);
        if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(1, 0, 0);
        this.tmpPerpA.normalize();
        this.tmpPerpB.crossVectors(this.tmpDir, this.tmpPerpA).normalize();

        const sparkCount = this.quality === 'low' ? 6 : this.quality === 'medium' ? 10 : 14;
        const sRng = new Mulberry32(entry.seed ^ 0x4f1bbcdc);
        for (let s = 0; s < sparkCount; s++) {
          const offsetPhase = sRng.range(0, 1);
          const streamSpeed = sRng.range(2.2, 3.8);
          const sp = (age * streamSpeed + offsetPhase) % 1.0;
          const sf = (1 - sp) * envelope;
          if (sf <= 0.05) continue;

          const angle = sRng.range(0, Math.PI * 2);
          const coneSpread = sRng.range(0.32, 0.95);
          // Spray backward/outward off the struck hull (-tmpDir + radial spread)
          this.tmpTangent
            .copy(this.tmpDir)
            .multiplyScalar(-1.0)
            .addScaledVector(this.tmpPerpA, Math.cos(angle) * coneSpread)
            .addScaledVector(this.tmpPerpB, Math.sin(angle) * coneSpread)
            .normalize();

          const travel = sp * sRng.range(7.0, 16.5);
          this.tmpPos.copy(this.tmpPos2).addScaledVector(this.tmpTangent, travel);
          this.pushBolt(
            this.tmpPos,
            this.tmpTangent,
            0.26 * (0.4 + 0.6 * sf),
            2.6 * sf,
            2.9 * sf,
            (1.65 + 0.8 * sf) * sf,
            0.48 * sf,
          );
        }
        break;
      }

      case 'rail_artillery': {
        if (!this.resolveEndpoints(ev, false)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        const dist = this.tmpDir.length();
        if (dist < 0.2) return;
        this.tmpDir.multiplyScalar(1 / dist);

        // Ultra-fast white-cyan hyper-velocity tracer slug reaches target in first 18%
        const slugU = Math.min(1, u / 0.18);
        this.tmpPos.lerpVectors(this.tmpStart, this.tmpEnd, slugU);

        if (u < 0.2) {
          const slugLen = Math.min(22, Math.max(8, dist * 0.3));
          this.pushBolt(this.tmpPos, this.tmpDir, 0.85, slugLen, 2.8, 3.1, 3.6);
          this.pushGlowSprite(this.tmpPos, 4.2, 2.4, 2.9, 3.4);
        }

        // Trailing ionization streak spanning start -> current slug position (then full path)
        const streakFade = Math.pow(1 - u, 1.55);
        this.pushBeamSegment(
          this.tmpStart,
          this.tmpPos,
          0.55 * streakFade,
          0.45 * streakFade,
          1.85 * streakFade,
          2.85 * streakFade,
        );
        this.pushBeamSegment(
          this.tmpStart,
          this.tmpPos,
          0.18 * streakFade,
          2.7 * streakFade,
          2.9 * streakFade,
          3.1 * streakFade,
        );

        // Muzzle recoil shock-wave + crisp anamorphic muzzle flash
        if (u < 0.38) {
          const mu = u / 0.38;
          const mf = 1 - mu;
          this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);
          this.pushRing(
            this.tmpStart,
            this.tmpQuat,
            1.2 + mu * 4.4,
            0.32 * mf,
            0.45,
            1.35,
            1.85,
          );
          this.pushAnamorphicFlare(
            this.tmpStart,
            16 * mf,
            1.35 * mf,
            1.4 * mf,
            2.3 * mf,
            2.9 * mf,
          );
        }

        // Delicate kinetic impact shock-wave + flash + metal spall sparks once slug hits
        if (u >= 0.16) {
          const iu = (u - 0.16) / 0.84;
          const ifx = Math.pow(1 - iu, 1.45);
          this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);
          this.pushRing(
            this.tmpEnd,
            this.tmpQuat,
            1.4 + Math.pow(iu, 0.62) * 8.2,
            0.36 * ifx,
            0.65,
            1.45,
            1.9,
          );
          this.pushGlowSprite(this.tmpEnd, (2.8 + iu * 4.8) * ifx, 2.3 * ifx, 2.35 * ifx, 2.2 * ifx);
          if (iu < 0.38) {
            const fl = 1 - iu / 0.38;
            this.pushAnamorphicFlare(
              this.tmpEnd,
              26 * fl,
              1.65 * fl,
              1.7 * fl,
              2.35 * fl,
              2.85 * fl,
            );
          }

          // Kinetic spall sparks
          const rng = new Mulberry32(entry.seed ^ 0x1337c0de);
          const spallCount = this.quality === 'low' ? 5 : 10;
          for (let s = 0; s < spallCount; s++) {
            this.tmpTangent
              .copy(this.tmpDir)
              .multiplyScalar(-rng.range(0.3, 1.0))
              .add(this.tmpPerpA.set(rng.range(-1, 1), rng.range(-1, 1), rng.range(-1, 1)))
              .normalize();
            const spd = rng.range(10, 25);
            this.tmpPos2.copy(this.tmpEnd).addScaledVector(this.tmpTangent, iu * spd);
            this.pushBolt(
              this.tmpPos2,
              this.tmpTangent,
              0.26,
              3.2 * ifx,
              2.1 * ifx,
              2.5 * ifx,
              2.9 * ifx,
            );
          }
        }
        break;
      }

      case 'heavy_torpedo': {
        if (!this.resolveEndpoints(ev, false)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        const dist = this.tmpDir.length();
        if (dist < 0.2) return;
        this.tmpDir.multiplyScalar(1 / dist);

        // Build deterministic orthogonal launch basis
        this.tmpPerpA.crossVectors(this.tmpDir, this.tmpUp);
        if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(1, 0, 0);
        this.tmpPerpA.normalize();
        this.tmpPerpB.crossVectors(this.tmpDir, this.tmpPerpA).normalize();

        // Dramatic cubic Bezier arcing flight path (flares outward before curving into target!)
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

        // Brief launch thruster puff at launcher tube
        if (u < 0.2) {
          const lu = u / 0.2;
          const lf = 1 - lu;
          this.pushSmokePuff(
            this.tmpStart,
            2.2 + lu * 3.8,
            entry.seed + lu * 2.0,
            0.35,
            0.32,
            0.3,
            0.55 * lf,
          );
          this.pushGlowSprite(this.tmpStart, 3.0 * lf, 2.2 * lf, 1.35 * lf, 0.38 * lf);
        }

        if (u < impactU) {
          const flightU = u / impactU;
          // Rocket motor acceleration curve: flare-out boost -> blistering terminal dive
          const eased = flightU * 0.28 + flightU * flightU * 0.72;
          this.evalCubicBezier(
            this.tmpStart,
            this.tmpCtrl1,
            this.tmpCtrl2,
            this.tmpEnd,
            eased,
            this.tmpPos,
            this.tmpTangent,
          );

          // Missile fuselage + blazing fiery warhead/thruster sprite
          this.pushBolt(this.tmpPos, this.tmpTangent, 1.05, 4.2, 2.5, 1.45, 0.42);
          this.pushGlowSprite(this.tmpPos, 3.8, 2.5, 1.85, 0.75);

          // Segmented burning amber ion tail + billowing dark-amber smoky exhaust trail along Bezier curve
          const trailSteps = this.quality === 'low' ? 6 : this.quality === 'medium' ? 10 : 13;
          this.tmpPrev.copy(this.tmpPos);
          for (let s = 1; s <= trailSteps; s++) {
            const tu = eased - s * 0.032;
            if (tu <= 0) break;
            this.evalCubicBezier(
              this.tmpStart,
              this.tmpCtrl1,
              this.tmpCtrl2,
              this.tmpEnd,
              tu,
              this.tmpNext,
            );

            const frac = s / trailSteps;
            const invFrac = 1 - frac;

            // Hot amber ion motor ribbon for first 4 segments directly behind warhead
            if (s <= 4) {
              const hot = 1 - (s - 1) / 4;
              this.pushBeamSegment(
                this.tmpPrev,
                this.tmpNext,
                0.4 * hot + 0.12,
                2.3 * hot,
                1.15 * hot,
                0.26 * hot,
              );
            }

            // Billowing smoky exhaust puffs expanding along the curved path
            const puffSize = 1.6 + frac * 4.5;
            const heat = Math.max(0, 1 - frac * 2.4);
            this.pushSmokePuff(
              this.tmpNext,
              puffSize,
              entry.seed + s * 1.15 + age * 0.9,
              0.16 + 0.36 * heat,
              0.15 + 0.16 * heat,
              0.17 + 0.05 * heat,
              0.56 * invFrac,
            );

            if (s <= 3) {
              this.pushFirePuff(
                this.tmpNext,
                1.7 + s * 0.42,
                entry.seed - s * 0.9,
                1.35 * invFrac,
                0.55 * invFrac,
                0.1 * invFrac,
              );
            }

            this.tmpPrev.copy(this.tmpNext);
          }
        } else {
          // Dramatic fiery torpedo hull impact blast (volumetric fire + charcoal smoke + molten sparks)
          const du = (u - impactU) / (1 - impactU);
          const fade = Math.pow(1 - du, 1.3);

          // Fading terminal smoke trail right behind impact
          const tailFadeSteps = this.quality === 'low' ? 3 : 6;
          for (let s = 1; s <= tailFadeSteps; s++) {
            const tu = Math.max(0, 1.0 - s * 0.045);
            this.evalCubicBezier(
              this.tmpStart,
              this.tmpCtrl1,
              this.tmpCtrl2,
              this.tmpEnd,
              tu,
              this.tmpNext,
            );
            this.pushSmokePuff(
              this.tmpNext,
              2.6 + s * 0.65 + du * 2.2,
              entry.seed + s * 1.3,
              0.14,
              0.13,
              0.15,
              0.42 * fade * (1 - s / (tailFadeSteps + 1)),
            );
          }

          // Tight incandescent core flash + sleek narrow horizontal anamorphic impact glint
          if (du < 0.42) {
            const cf = 1 - du / 0.42;
            this.pushGlowSprite(this.tmpEnd, (3.8 + du * 8.5) * cf, 2.4 * cf, 1.85 * cf, 0.95 * cf);
            this.pushAnamorphicFlare(
              this.tmpEnd,
              28 * cf,
              1.65 * cf,
              2.1 * cf,
              1.25 * cf,
              0.42 * cf,
            );
          }

          // Rich layered crimson-orange fireball + dark charcoal blast smoke
          const blastRng = new Mulberry32(entry.seed ^ 0xbeef4242);
          const puffCount = this.quality === 'low' ? 4 : 6;
          for (let p = 0; p < puffCount; p++) {
            const spread = (0.4 + Math.pow(du, 0.55) * 5.2) * blastRng.range(0.5, 1.25);
            this.tmpPos.set(
              this.tmpEnd.x + blastRng.range(-1, 1) * spread,
              this.tmpEnd.y + blastRng.range(-1, 1) * spread,
              this.tmpEnd.z + blastRng.range(-1, 1) * spread,
            );
            const isCore = p < 2;
            this.pushFirePuff(
              this.tmpPos,
              (3.4 + Math.pow(du, 0.45) * 7.8) * blastRng.range(0.75, 1.25),
              blastRng.range(0, 6.28) + du * 1.5,
              (isCore ? 1.35 : 0.95) * fade,
              (isCore ? 0.58 : 0.28) * fade * fade,
              (isCore ? 0.14 : 0.04) * fade * fade,
            );
            if (p < 4) {
              this.pushSmokePuff(
                this.tmpPos,
                5.4 + du * 10.5,
                blastRng.range(0, 6.28) - du,
                0.09,
                0.085,
                0.1,
                0.72 * fade,
              );
            }
          }

          // Dense molten impact sparks (no solid geometric ring)
          const sparkCount = this.quality === 'low' ? 6 : 12;
          for (let s = 0; s < sparkCount; s++) {
            this.tmpDir
              .set(blastRng.range(-1, 1), blastRng.range(-1, 1), blastRng.range(-1, 1))
              .normalize();
            this.tmpPos.copy(this.tmpEnd).addScaledVector(this.tmpDir, du * blastRng.range(8, 22));
            this.pushBolt(
              this.tmpPos,
              this.tmpDir,
              0.28,
              3.4 * fade,
              2.5 * fade,
              1.35 * fade,
              0.3 * fade,
            );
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
        break;
      }

      case 'flak_battery': {
        if (!this.resolveEndpoints(ev, false)) return;
        this.tmpDir.subVectors(this.tmpEnd, this.tmpStart);
        const dist = this.tmpDir.length();
        if (dist < 0.2) return;
        this.tmpDir.multiplyScalar(1 / dist);

        if (u < 0.5) {
          const fu = u / 0.5;
          this.tmpPos.lerpVectors(this.tmpStart, this.tmpEnd, fu);
          this.pushBolt(this.tmpPos, this.tmpDir, 0.62, 4.4, 2.75, 1.65, 0.42);
          this.pushGlowSprite(this.tmpPos, 2.0, 2.5, 1.45, 0.35);
        } else {
          // Compact secondary flak airburst puff matching the gritty flak curtain
          const bu = (u - 0.5) / 0.5;
          const fade = Math.pow(1 - bu, 1.25);
          this.pushSmokePuff(
            this.tmpEnd,
            3.6 + bu * 7.8,
            entry.seed + bu * 1.1,
            0.13 + 0.22 * (1 - bu),
            0.12 + 0.1 * (1 - bu),
            0.13,
            0.66 * fade,
          );
          if (bu < 0.45) {
            const cf = 1 - bu / 0.45;
            this.pushFirePuff(this.tmpEnd, 3.5 + bu * 5.0, entry.seed, 2.5 * cf, 1.35 * cf, 0.3 * cf);
            this.pushGlowSprite(this.tmpEnd, 5.0 * cf, 2.9 * cf, 2.1 * cf, 0.9 * cf);
          }
        }
        break;
      }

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

        if (u < 0.78) {
          const fu = u / 0.78;
          this.tmpPos.lerpVectors(this.tmpStart, this.tmpEnd, fu);
          // High-contrast hot white inner core + saturated plasma envelope + volumetric halo
          this.pushBolt(this.tmpPos, this.tmpDir, 0.92, 4.8, pr, pg, pb);
          this.pushBolt(this.tmpPos, this.tmpDir, 0.42, 4.2, 2.8, 2.8, 2.8);
          this.pushGlowSprite(this.tmpPos, 3.6, pr * 0.95, pg * 0.95, pb * 0.95);
        } else {
          // Molten plasma splash + hot hit-sparks
          const iu = (u - 0.78) / 0.22;
          const fade = 1 - iu;
          this.pushFirePuff(this.tmpEnd, 2.8 + iu * 4.8, entry.seed + iu, pr * fade, pg * fade, pb * fade);
          this.pushGlowSprite(this.tmpEnd, (3.2 + iu * 3.5) * fade, 2.7 * fade, 2.4 * fade, 2.0 * fade);

          const rng = new Mulberry32(entry.seed ^ 0x3311aa);
          const count = this.quality === 'low' ? 3 : 6;
          for (let s = 0; s < count; s++) {
            this.tmpTangent
              .copy(this.tmpDir)
              .multiplyScalar(-0.6)
              .add(this.tmpPerpA.set(rng.range(-1, 1), rng.range(-1, 1), rng.range(-1, 1)))
              .normalize();
            this.tmpPos2.copy(this.tmpEnd).addScaledVector(this.tmpTangent, iu * rng.range(4, 11));
            this.pushBolt(this.tmpPos2, this.tmpTangent, 0.24, 2.2 * fade, pr * fade, pg * fade, pb * fade);
          }
        }
        break;
      }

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

        const flightEnd = 0.8;
        if (u < flightEnd) {
          const fu = u / flightEnd;
          this.tmpPos.lerpVectors(this.tmpStart, this.tmpEnd, fu);
          const boltLen = Math.min(8.2, Math.max(3.0, dist * 0.16));
          // Crisp high-contrast elongated bolt + hot white core + subtle glow halo
          this.pushBolt(this.tmpPos, this.tmpDir, 0.48, boltLen, lr, lg, lb);
          this.pushBolt(this.tmpPos, this.tmpDir, 0.2, boltLen * 0.85, 2.8, 2.8, 2.8);
          this.pushGlowSprite(this.tmpPos, 1.85, lr * 0.75, lg * 0.75, lb * 0.75);
        } else {
          // Snappy hot impact pinpoint flash + hit-sparks
          const iu = (u - flightEnd) / (1 - flightEnd);
          const fade = 1 - iu;
          this.pushGlowSprite(this.tmpEnd, 2.8 * fade, 2.8 * fade, 2.3 * fade, 1.7 * fade);
          const rng = new Mulberry32(entry.seed ^ 0x7711);
          const sparks = this.quality === 'low' ? 2 : 4;
          for (let s = 0; s < sparks; s++) {
            this.tmpTangent
              .copy(this.tmpDir)
              .multiplyScalar(-0.7)
              .add(this.tmpPerpA.set(rng.range(-1, 1), rng.range(-1, 1), rng.range(-1, 1)))
              .normalize();
            this.tmpPos2.copy(this.tmpEnd).addScaledVector(this.tmpTangent, iu * rng.range(3, 8));
            this.pushBolt(
              this.tmpPos2,
              this.tmpTangent,
              0.18,
              1.8 * fade,
              2.8 * fade,
              2.0 * fade,
              0.9 * fade,
            );
          }
        }
        break;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // UPGRADE 6 (EMP Arcs): Multi-branch Crackling Jagged Cyan-Emerald Lightning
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
    const jitterTick = Math.floor(age / 0.045);
    const rng = new Mulberry32(seed ^ (jitterTick * 2654435761));
    const segments = 7;
    const fade = (1 - u * 0.82) * intensity;

    this.tmpDir.subVectors(end, start);
    const dist = this.tmpDir.length();
    if (dist < 0.25) return;
    this.tmpDir.multiplyScalar(1 / dist);

    this.tmpPerpA.crossVectors(this.tmpDir, this.tmpUp);
    if (this.tmpPerpA.lengthSq() < 0.01) this.tmpPerpA.set(1, 0, 0);
    this.tmpPerpA.normalize();
    this.tmpPerpB.crossVectors(this.tmpDir, this.tmpPerpA).normalize();

    const jitterAmp = Math.min(5.2, dist * 0.095);
    this.tmpPrev.copy(start);

    for (let s = 1; s <= segments; s++) {
      const t = s / segments;
      this.tmpNext.lerpVectors(start, end, t);
      if (s < segments) {
        const taper = Math.sin(t * Math.PI);
        this.tmpNext.addScaledVector(this.tmpPerpA, rng.range(-1, 1) * jitterAmp * taper);
        this.tmpNext.addScaledVector(this.tmpPerpB, rng.range(-1, 1) * jitterAmp * taper);
      }

      // Outer cyan-emerald plasma halo + razor white-cyan electric filament
      this.pushBeamSegment(
        this.tmpPrev,
        this.tmpNext,
        0.52 * fade,
        0.16 * fade,
        2.35 * fade,
        1.95 * fade,
      );
      this.pushBeamSegment(
        this.tmpPrev,
        this.tmpNext,
        0.18 * fade,
        1.9 * fade,
        2.95 * fade,
        2.85 * fade,
      );

      // Crackling secondary lightning fork off mid-bolt vertices
      if (withForks && this.quality !== 'low' && (s === 3 || s === 5) && rng.range(0, 1) > 0.35) {
        this.tmpPos2
          .copy(this.tmpNext)
          .addScaledVector(this.tmpDir, dist * 0.14)
          .addScaledVector(this.tmpPerpA, rng.range(-1, 1) * jitterAmp * 1.15)
          .addScaledVector(this.tmpPerpB, rng.range(-1, 1) * jitterAmp * 1.15);
        this.pushBeamSegment(
          this.tmpNext,
          this.tmpPos2,
          0.22 * fade,
          0.25 * fade,
          2.2 * fade,
          2.05 * fade,
        );
      }

      this.tmpPrev.copy(this.tmpNext);
    }
  }

  // ---------------------------------------------------------------------------
  // UPGRADE 5: Dense Battlestar/Sundog Flak Curtains (Dark Charcoal Smoke + Airburst)
  // ---------------------------------------------------------------------------

  private renderFlakBurst(entry: TimedEventEntry, age: number, u: number): void {
    const ev = entry.event;
    this.tmpStart.set(ev.position[0], ev.position[1], ev.position[2]);
    const rng = new Mulberry32(entry.seed);

    // 1. Multi-puff overlapping dark charcoal smoke cloud (gritty BSG flak curtain!)
    const smokeCount = this.quality === 'low' ? 5 : this.quality === 'medium' ? 8 : 10;
    const smokeEnv = u < 0.08 ? u / 0.08 : Math.pow(1 - (u - 0.08) / 0.92, 1.12);
    const underlight = Math.max(0, 1 - u * 4.2);

    for (let p = 0; p < smokeCount; p++) {
      const ang1 = rng.range(0, Math.PI * 2);
      const ang2 = rng.range(-0.9, 0.9);
      const offsetDist = rng.range(0.6, 6.8) * (0.45 + Math.pow(u, 0.5) * 0.88);
      this.tmpPos.set(
        this.tmpStart.x + Math.cos(ang1) * Math.cos(ang2) * offsetDist,
        this.tmpStart.y + Math.sin(ang2) * offsetDist,
        this.tmpStart.z + Math.sin(ang1) * Math.cos(ang2) * offsetDist,
      );
      const puffDia = rng.range(7.0, 14.5) * (0.42 + Math.pow(u, 0.42) * 0.95);
      const spin = rng.range(-1, 1) * 0.7 * age + rng.range(0, 6.28);
      const alpha = smokeEnv * rng.range(0.64, 0.88);

      // Deep gunmetal charcoal briefly underlit warm amber by the airburst detonation
      const cr = 0.068 + 0.28 * underlight;
      const cg = 0.068 + 0.12 * underlight;
      const cb = 0.082 + 0.03 * underlight;
      this.pushSmokePuff(this.tmpPos, puffDia, spin, cr, cg, cb, alpha);
    }

    // 2. Bright amber-orange airburst core flash + layered fiery volumetric puffs (no solid ring!)
    if (u < 0.36) {
      const fu = u / 0.36;
      const ff = Math.pow(1 - fu, 1.35);
      this.pushGlowSprite(this.tmpStart, (4.8 + fu * 7.2) * ff, 2.5 * ff, 1.75 * ff, 0.65 * ff);
      if (fu < 0.5) {
        const fl = 1 - fu / 0.5;
        this.pushAnamorphicFlare(this.tmpStart, 20 * fl, 1.5 * fl, 2.1 * fl, 1.2 * fl, 0.36 * fl);
      }

      const firePuffs = this.quality === 'low' ? 3 : 5;
      for (let f = 0; f < firePuffs; f++) {
        this.tmpPos.set(
          this.tmpStart.x + rng.range(-3.6, 3.6) * (0.3 + fu),
          this.tmpStart.y + rng.range(-3.6, 3.6) * (0.3 + fu),
          this.tmpStart.z + rng.range(-3.6, 3.6) * (0.3 + fu),
        );
        const isInner = f < 2;
        this.pushFirePuff(
          this.tmpPos,
          (4.0 + fu * 7.5) * rng.range(0.75, 1.25),
          rng.range(0, 6.28) + fu,
          (isInner ? 1.35 : 0.92) * ff,
          (isInner ? 0.58 : 0.28) * ff,
          (isInner ? 0.12 : 0.03) * ff,
        );
      }
    }

    // 3. Dense outward hot shrapnel streaks + glowing flak embers
    if (u < 0.64) {
      const su = u / 0.64;
      const sf = Math.pow(1 - su, 1.25);
      const sparkCount = this.quality === 'low' ? 8 : this.quality === 'medium' ? 13 : 18;
      for (let i = 0; i < sparkCount; i++) {
        const theta = rng.range(0, Math.PI * 2);
        const phi = Math.acos(rng.range(-1, 1));
        this.tmpDir.set(
          Math.sin(phi) * Math.cos(theta),
          Math.cos(phi),
          Math.sin(phi) * Math.sin(theta),
        );
        const speed = rng.range(11, 28);
        this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpDir, su * speed);
        this.pushBolt(
          this.tmpPos,
          this.tmpDir,
          0.3,
          3.5 * sf,
          2.6 * sf,
          1.42 * sf,
          0.3 * sf,
        );
        if (i < 6) {
          this.pushGlowSprite(this.tmpPos, 1.15 * sf, 2.5 * sf, 1.35 * sf, 0.35 * sf);
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // UPGRADE 6: Directional Shield Ripples, Cloak Shimmer & EMP Hack Pulses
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

    if (hasEnd && u < 0.68) {
      this.renderLightningArc(entry.seed, age, u / 0.68, this.tmpStart, this.tmpEnd, 1.25, true);
    }

    // Delicate translucent EMP disruption wave planes + hull-crawling electric sparks
    const fade = Math.pow(1 - u, 1.1);
    const pulse = 0.72 + 0.28 * Math.sin(age * 24.0);
    const ringCount = this.quality === 'low' ? 1 : 2;
    for (let r = 0; r < ringCount; r++) {
      this.tmpEuler.set(
        age * (2.6 + r * 1.7) + r * 1.1,
        age * (2.0 - r * 1.3),
        r * Math.PI * 0.42,
      );
      this.tmpQuat.setFromEuler(this.tmpEuler);
      const radius = targetRad * 0.85 + u * (targetRad * 1.05 + 3.5) + r * 1.4;
      this.pushRing(
        center,
        this.tmpQuat,
        radius,
        0.3 * fade * pulse,
        0.16,
        1.55,
        1.35,
      );
    }

    // Crackling surface discharge arcs on the target ship
    const jitterTick = Math.floor(age / 0.06);
    const sRng = new Mulberry32(entry.seed ^ (jitterTick * 0x85ebca6b));
    const arcCount = this.quality === 'low' ? 2 : 4;
    for (let a = 0; a < arcCount; a++) {
      this.tmpDir
        .set(sRng.range(-1, 1), sRng.range(-1, 1), sRng.range(-1, 1))
        .normalize();
      this.tmpPos.copy(center).addScaledVector(this.tmpDir, targetRad * 0.85);
      this.tmpTangent
        .set(sRng.range(-1, 1), sRng.range(-1, 1), sRng.range(-1, 1))
        .normalize();
      this.pushBolt(
        this.tmpPos,
        this.tmpTangent,
        0.24,
        targetRad * 0.65 * fade,
        0.4 * fade,
        2.55 * fade,
        2.35 * fade,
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
      // Fallback: incoming from opposing battle side with slight deterministic scatter
      const rng = new Mulberry32(entry.seed);
      this.tmpDir
        .set(ev.side === 'defender' ? -1 : 1, rng.range(-0.35, 0.35), rng.range(-0.45, 0.45))
        .normalize();
    }

    const shipRadius = this.getEntityRadius(ev.targetId, 3.6);
    const shieldRadius = shipRadius * 1.32;
    const faction = this.getEntityFaction(ev.targetId);

    // Faction-tuned translucent cyan/gold shield palette
    let r = 0.45;
    let g = 1.65;
    let b = 2.4;
    if (faction === 'vaelori') {
      r = 1.45;
      g = 1.85;
      b = 2.3;
    } else if (faction === 'klyx') {
      r = 0.22;
      g = 1.95;
      b = 1.8;
    }

    const fade = Math.pow(1 - u, 1.15);

    // 1. Directional curved spherical-cap hex ripple patch on exact incoming hemisphere!
    this.pushShieldPatch(
      this.tmpEnd,
      this.tmpDir,
      shieldRadius,
      u,
      r * 1.15,
      g * 1.15,
      b * 1.15,
    );

    // 2. Surface impact flare + delicate tangent ripple wave right on the shield contact point
    this.tmpPos.copy(this.tmpEnd).addScaledVector(this.tmpDir, shieldRadius * 0.98);
    this.pushGlowSprite(
      this.tmpPos,
      (shipRadius * 0.78 + 1.8) * fade,
      (r + 0.7) * fade,
      (g + 0.55) * fade,
      (b + 0.35) * fade,
    );

    this.tmpQuat.setFromUnitVectors(this.tmpZ, this.tmpDir);
    this.pushRing(
      this.tmpPos,
      this.tmpQuat,
      shipRadius * (0.28 + u * 0.72),
      0.32 * fade,
      r,
      g,
      b,
    );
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
  // UPGRADE 8: Cascading Multi-Stage Capital Explosions (6.5s) & Ship Destruction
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

    // Standard Ship / Drone Destruction (no solid rings — layered crimson/orange fireball + smoke + dense molten sparks/debris)
    const meta = ev.actorId ? this.entityById.get(ev.actorId) : undefined;
    const isDrone = meta?.isDrone ?? false;
    const shipScale = isDrone
      ? 0.48
      : meta
        ? clamp(meta.radius / 4.2, 0.65, 1.65)
        : 1.0;

    const rng = new Mulberry32(entry.seed);

    // 1. Snappy incandescent core flash + sleek narrow horizontal anamorphic glint
    if (u < 0.22) {
      const cu = u / 0.22;
      const cf = Math.sin(cu * Math.PI);
      this.pushGlowSprite(
        this.tmpStart,
        (7.5 * shipScale) * (0.4 + 0.75 * cf),
        2.6 * cf,
        2.05 * cf,
        1.15 * cf,
      );
      if (!isDrone) {
        this.pushAnamorphicFlare(
          this.tmpStart,
          28 * shipScale * cf,
          1.45 * shipScale * cf,
          2.2 * cf,
          1.35 * cf,
          0.48 * cf,
        );
      }
    }

    // 2. Layered crimson / blazing orange / hot gold volumetric billowing fireball
    if (u < 0.7) {
      const fu = u / 0.7;
      const ff = Math.pow(1 - fu, 1.45);
      const puffCount = isDrone ? 3 : this.quality === 'low' ? 5 : 7;
      for (let p = 0; p < puffCount; p++) {
        const sp = Math.pow(fu, 0.5) * 4.8 * shipScale;
        this.tmpPos.set(
          this.tmpStart.x + rng.range(-1, 1) * sp,
          this.tmpStart.y + rng.range(-1, 1) * sp,
          this.tmpStart.z + rng.range(-1, 1) * sp,
        );
        const dia = (3.4 + Math.pow(fu, 0.45) * 7.8) * shipScale * rng.range(0.75, 1.3);
        const isCore = p === 0 && fu < 0.55;
        const isMid = p > 0 && p <= 3;
        const r = (isCore ? 1.55 : isMid ? 1.05 : 0.72) * ff;
        const g = (isCore ? 0.92 : isMid ? 0.36 : 0.14) * ff * (1 - fu * 0.45);
        const b = (isCore ? 0.28 : isMid ? 0.05 : 0.02) * ff * ff;
        this.pushFirePuff(
          this.tmpPos,
          dia,
          rng.range(0, 6.28) + fu * 1.4,
          r,
          g,
          b,
        );
      }
    }

    // 3. Rich billowing dark charcoal smoke cloud framing the fireball
    if (u > 0.04 && u < 0.92) {
      const su = (u - 0.04) / 0.88;
      const sf = Math.sin(Math.min(1, su * 3.8) * Math.PI * 0.5) * Math.pow(1 - su, 1.15);
      const underlight = Math.max(0, 1 - su * 3.5);
      const smokePuffs = isDrone ? 2 : this.quality === 'low' ? 3 : 5;
      for (let s = 0; s < smokePuffs; s++) {
        const sp = su * 5.8 * shipScale;
        this.tmpPos.set(
          this.tmpStart.x + rng.range(-1, 1) * sp,
          this.tmpStart.y + rng.range(-1, 1) * sp,
          this.tmpStart.z + rng.range(-1, 1) * sp,
        );
        this.pushSmokePuff(
          this.tmpPos,
          (4.8 + su * 11.2) * shipScale * rng.range(0.8, 1.25),
          rng.range(0, 6.28) - su * 1.2,
          0.065 + 0.24 * underlight,
          0.065 + 0.09 * underlight,
          0.08 + 0.02 * underlight,
          0.76 * sf,
        );
      }
    }

    // 4. Dense fast flying molten sparks, embers & tumbling charred metallic hull debris
    const debrisRng = new Mulberry32(entry.seed ^ 0xa5a5a5a5);
    const totalChunks = isDrone
      ? 4
      : this.quality === 'low'
        ? 7
        : this.quality === 'medium'
          ? 10
          : 13;
    const cool = Math.max(0.14, 1 - u * 0.88);
    const dragDist = age * (1 - 0.16 * u);

    for (let i = 0; i < totalChunks; i++) {
      const theta = debrisRng.range(0, Math.PI * 2);
      const phi = Math.acos(debrisRng.range(-1, 1));
      const speed = debrisRng.range(7.5, 22) * Math.max(0.75, shipScale);
      this.tmpDir.set(
        Math.sin(phi) * Math.cos(theta),
        Math.cos(phi),
        Math.sin(phi) * Math.sin(theta),
      );
      this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpDir, dragDist * speed);

      const sz = debrisRng.range(0.32, 0.92) * shipScale * (1 - u * 0.55);
      const spin = debrisRng.range(2.2, 6.6);
      this.pushDebris(
        this.tmpPos,
        age * spin + i,
        age * spin * 0.72 + i * 2,
        age * spin * 0.5,
        sz * 1.55,
        sz * 0.34,
        sz,
        0.25 + 1.25 * cool,
        0.22 + 0.45 * cool * cool,
        0.24 + 0.08 * cool * cool,
      );

      // Fast directional molten spark streaks
      if (u < 0.52) {
        const sf = 1 - u / 0.52;
        this.pushBolt(
          this.tmpPos,
          this.tmpDir,
          0.24 * shipScale,
          3.8 * shipScale * sf,
          2.6 * sf,
          1.45 * sf,
          0.35 * sf,
        );
      }
      // Drifting glowing ember flecks
      if (u > 0.12 && u < 0.85 && i < 6) {
        const ef = Math.sin(((u - 0.12) / 0.73) * Math.PI);
        this.pushGlowSprite(
          this.tmpPos,
          0.85 * shipScale * ef,
          2.4 * ef,
          1.15 * ef,
          0.24 * ef,
        );
      }
    }
  }

  /**
   * 4-Stage Film-Quality Cascading Capital Ship Explosion (0.0s .. 6.5s):
   *  - Stage 1 (0.0..0.68s): 4–6 cascading secondary hull ruptures along spine + core ignition
   *  - Stage 2 (0.36..1.45s): Sleek narrow horizontal Panavision anamorphic flare bar + tight white-gold core flash
   *  - Stage 3 (0.45..3.8s): SINGLE tilted translucent GLSL shockwave plane (alpha <= 0.40) + multi-temperature crimson/orange/white-hot volumetric fireball + billowing dark charcoal smoke
   *  - Stage 4 (0.42..6.5s): 30+ tumbling charred metallic hull debris chunks + dense molten spark fountain + twinkling drifting ember field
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
    // STAGE 1 (0.0s .. 0.72s): 6 Cascading secondary hull blasts along spine + core ignition
    // -------------------------------------------------------------------------
    if (age <= 0.74) {
      const subCount = this.quality === 'low' ? 4 : 6;
      for (let s = 0; s < subCount; s++) {
        const subStart = s * 0.072;
        const subDur = 0.36;
        const subU = (age - subStart) / subDur;
        if (subU < 0 || subU > 1) continue;

        // Walk along the ship's spine from bow superstructure -> reactor core -> stern
        const spineT = (s / (subCount - 1) - 0.5) * 2.0 * shipRadius * 1.15;
        const lat = rng.range(-0.4, 0.4) * shipRadius;
        const vert = rng.range(-0.3, 0.35) * shipRadius;
        this.tmpPos
          .copy(this.tmpStart)
          .addScaledVector(this.tmpSpine, spineT)
          .addScaledVector(this.tmpPerpA, lat)
          .addScaledVector(this.tmpPerpB, vert);

        const sf = Math.sin(subU * Math.PI);
        const subSize = (5.0 + subU * 8.2) * scale;
        this.pushSmokePuff(
          this.tmpPos,
          subSize * 1.35,
          entry.seed - s * 1.4,
          0.08 + 0.22 * sf,
          0.07 + 0.08 * sf,
          0.09,
          0.68 * sf,
        );
        this.pushFirePuff(
          this.tmpPos,
          subSize,
          entry.seed + s * 1.7 + subU * 2.0,
          1.25 * sf,
          0.46 * sf,
          0.08 * sf,
        );
        this.pushGlowSprite(
          this.tmpPos,
          subSize * 0.65,
          2.3 * sf,
          1.75 * sf,
          0.85 * sf,
        );
        if (subU < 0.48) {
          const fl = 1 - subU / 0.48;
          this.pushAnamorphicFlare(
            this.tmpPos,
            24 * scale * fl,
            1.35 * scale * fl,
            2.1 * fl,
            1.35 * fl,
            0.48 * fl,
          );
        }
      }

      // Building white-gold reactor core ignition right before main rupture at 0.45s
      if (age <= 0.6) {
        const igU = age / 0.6;
        const igIntensity = Math.pow(igU, 1.4);
        this.pushGlowSprite(
          this.tmpStart,
          (6 + igIntensity * 18) * scale,
          2.5 * igIntensity,
          2.05 * igIntensity,
          1.25 * igIntensity,
        );
      }
    }

    // -------------------------------------------------------------------------
    // STAGE 2 (0.36s .. 1.45s): Sleek narrow horizontal Panavision anamorphic flare + tight core flash
    // -------------------------------------------------------------------------
    if (age >= 0.36 && age <= 1.48) {
      const s2u = clamp((age - 0.36) / 1.12, 0, 1);
      const env = s2u < 0.14 ? s2u / 0.14 : Math.pow(1 - (s2u - 0.14) / 0.86, 1.85);

      // Sleek narrow horizontal Panavision anamorphic explosion flare bar (warm amber-gold)
      this.pushAnamorphicFlare(
        this.tmpStart,
        (118 * scale) * (0.42 + 0.68 * env),
        (2.7 * scale) * env,
        2.05 * env,
        1.18 * env,
        0.42 * env,
      );
      // Razor-thin hot white-gold inner core streak
      this.pushAnamorphicFlare(
        this.tmpStart,
        (72 * scale) * (0.45 + 0.62 * env),
        (1.15 * scale) * env,
        2.6 * env,
        2.15 * env,
        1.35 * env,
      );

      // Tight incandescent white-gold core flash (decays quickly so crimson/orange fire dominates!)
      if (s2u < 0.65) {
        const coreEnv = s2u < 0.15 ? s2u / 0.15 : Math.pow(1 - (s2u - 0.15) / 0.5, 1.65);
        this.pushGlowSprite(
          this.tmpStart,
          (22 * scale) * (0.45 + 0.6 * coreEnv),
          2.7 * coreEnv,
          2.2 * coreEnv,
          1.35 * coreEnv,
        );
      }
    }

    // -------------------------------------------------------------------------
    // STAGE 3 (0.45s .. 3.8s): SINGLE tilted translucent GLSL shockwave plane + layered volumetric fireball
    // -------------------------------------------------------------------------
    if (age >= 0.45 && age <= 3.85) {
      const s3u = clamp((age - 0.45) / 3.4, 0, 1);
      const ringFade = Math.pow(1 - s3u, 1.45);

      // SINGLE tilted translucent shockwave plane ONLY (razor-thin plasma edge + soft heat-haze inner feather)
      const baseEulerX = rng.range(-0.38, 0.38) + Math.PI * 0.44;
      const baseEulerY = rng.range(0, Math.PI);
      this.tmpEuler.set(baseEulerX, baseEulerY, 0);
      this.tmpQuat.setFromEuler(this.tmpEuler);
      this.pushRing(
        this.tmpStart,
        this.tmpQuat,
        (4.0 + Math.pow(s3u, 0.6) * 48.0) * scale,
        0.4 * ringFade,
        1.45,
        0.58,
        0.14,
      );

      // Multi-temperature layered volumetric fireball (deep crimson outer -> blazing orange mid -> hot gold core)
      // Calibrated additive RGB keeps saturated fiery orange/crimson structure instead of clipping white!
      const fbRng = new Mulberry32(entry.seed ^ 0x55aa55aa);
      const firePuffCount = this.quality === 'low' ? 10 : this.quality === 'medium' ? 15 : 20;
      const fireFade = Math.pow(1 - s3u, 1.42);

      for (let p = 0; p < firePuffCount; p++) {
        const theta = fbRng.range(0, Math.PI * 2);
        const phi = Math.acos(fbRng.range(-1, 1));
        const isCore = p < 3;
        const isMid = p >= 3 && p < 11;
        const radialSpd = (isCore ? fbRng.range(1.5, 6.5) : isMid ? fbRng.range(6.0, 16.5) : fbRng.range(12.0, 24.5)) * scale;
        const dist = Math.pow(s3u, 0.54) * radialSpd;
        this.tmpPos.set(
          this.tmpStart.x + Math.sin(phi) * Math.cos(theta) * dist,
          this.tmpStart.y + Math.cos(phi) * dist * 0.76,
          this.tmpStart.z + Math.sin(phi) * Math.sin(theta) * dist,
        );
        const dia =
          (isCore ? 8.5 + Math.pow(s3u, 0.42) * 14.0 : 10.5 + Math.pow(s3u, 0.46) * 23.0) *
          scale *
          fbRng.range(0.72, 1.32);
        const spin = fbRng.range(0, 6.28) + s3u * fbRng.range(-1.8, 1.8);

        if (isCore) {
          const coreCool = Math.max(0, 1 - s3u * 1.45);
          if (coreCool > 0.02) {
            this.pushFirePuff(
              this.tmpPos,
              dia,
              spin,
              1.35 * coreCool,
              0.82 * coreCool * coreCool,
              0.24 * coreCool * coreCool,
            );
          }
        } else if (isMid) {
          // Blazing fiery orange-amber plasma billows
          this.pushFirePuff(
            this.tmpPos,
            dia,
            spin,
            0.88 * fireFade,
            0.32 * fireFade * (1 - s3u * 0.45),
            0.04 * fireFade * (1 - s3u),
          );
        } else {
          // Rich outer deep-crimson / furnace-red flame tongues
          this.pushFirePuff(
            this.tmpPos,
            dia * 1.08,
            spin,
            0.64 * fireFade,
            0.13 * fireFade * (1 - s3u * 0.6),
            0.02 * fireFade,
          );
        }
      }
    }

    // Billowing dark charcoal smoke clouds wrapping & silhouetting the burning inferno (0.52s .. 5.8s)
    if (age >= 0.52 && age <= 5.8) {
      const smU = clamp((age - 0.52) / 5.28, 0, 1);
      const smFade = Math.sin(Math.min(1, smU * 4.5) * Math.PI * 0.5) * Math.pow(1 - smU, 1.12);
      const smRng = new Mulberry32(entry.seed ^ 0x99887766);
      const smokeCount = this.quality === 'low' ? 8 : this.quality === 'medium' ? 12 : 16;
      const fireUnderlight = Math.max(0, 1 - smU * 2.6);

      for (let s = 0; s < smokeCount; s++) {
        const theta = smRng.range(0, Math.PI * 2);
        const phi = Math.acos(smRng.range(-1, 1));
        const dist = Math.pow(smU, 0.52) * smRng.range(7.5, 29.0) * scale;
        this.tmpPos.set(
          this.tmpStart.x + Math.sin(phi) * Math.cos(theta) * dist,
          this.tmpStart.y + Math.cos(phi) * dist * 0.75,
          this.tmpStart.z + Math.sin(phi) * Math.sin(theta) * dist,
        );
        const dia = (14.5 + Math.pow(smU, 0.48) * 33.0) * scale * smRng.range(0.76, 1.32);
        const spin = smRng.range(0, 6.28) + smU * smRng.range(-1.2, 1.2);
        const under = s < 5 ? fireUnderlight : fireUnderlight * 0.35;
        this.pushSmokePuff(
          this.tmpPos,
          dia,
          spin,
          0.055 + 0.26 * under,
          0.055 + 0.095 * under,
          0.068 + 0.02 * under,
          0.84 * smFade,
        );
      }
    }

    // -------------------------------------------------------------------------
    // STAGE 4 (0.42s .. 6.5s): 30+ tumbling charred metallic hull debris + dense molten spark fountain + embers
    // -------------------------------------------------------------------------
    if (age >= 0.42) {
      const dAge = age - 0.42;
      const dU = clamp(dAge / 6.08, 0, 1);
      const debrisRng = new Mulberry32(entry.seed ^ 0xa5a5a5a5);
      const debrisTotal =
        this.quality === 'low' ? 20 : this.quality === 'medium' ? 28 : 36;

      const cool = Math.max(0.1, 1 - dU * 0.9);
      const dragAge = dAge * (1 - 0.22 * dU);

      for (let i = 0; i < debrisTotal; i++) {
        const theta = debrisRng.range(0, Math.PI * 2);
        const phi = Math.acos(debrisRng.range(-1, 1));
        const speed = debrisRng.range(8.5, 30.0) * scale;
        this.tmpDir.set(
          Math.sin(phi) * Math.cos(theta),
          Math.cos(phi),
          Math.sin(phi) * Math.sin(theta),
        );
        this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpDir, dragAge * speed);

        const sizeBase = debrisRng.range(0.65, 2.55) * scale * (1 - dU * 0.42);
        const spin = debrisRng.range(1.2, 4.9);
        // Charred dark iron plates with molten orange glow cooling over time
        this.pushDebris(
          this.tmpPos,
          dAge * spin + i,
          dAge * spin * 0.72 + i * 2.1,
          dAge * spin * 0.48,
          sizeBase * 1.7,
          sizeBase * 0.32,
          sizeBase * 1.05,
          0.26 + 1.35 * cool,
          0.24 + 0.48 * cool * cool,
          0.28 + 0.08 * cool * cool,
        );

        // Trailing dark-orange burn & smoke wisp behind largest burning hull chunks
        if (dAge < 3.4 && i < (this.quality === 'low' ? 4 : 8)) {
          const tf = 1 - dAge / 3.4;
          this.tmpPos2.copy(this.tmpPos).addScaledVector(this.tmpDir, -2.8 * scale);
          this.pushFirePuff(
            this.tmpPos2,
            sizeBase * 2.2,
            dAge * 2.2 + i,
            0.95 * tf,
            0.34 * tf,
            0.05 * tf,
          );
          if (i < 4) {
            this.pushSmokePuff(
              this.tmpPos2,
              sizeBase * 3.4,
              -dAge * 1.4 + i,
              0.07,
              0.07,
              0.085,
              0.55 * tf,
            );
          }
        }
      }

      // Dense glowing molten spark fountain blasting outward from the shattered reactor (0.42s .. 2.65s)
      if (dAge < 2.25) {
        const spU = dAge / 2.25;
        const spRng = new Mulberry32(entry.seed ^ 0x71ab92cd);
        const sparkCount = this.quality === 'low' ? 14 : this.quality === 'medium' ? 24 : 36;
        for (let s = 0; s < sparkCount; s++) {
          const theta = spRng.range(0, Math.PI * 2);
          const phi = Math.acos(spRng.range(-1, 1));
          const speed = spRng.range(16, 46) * scale;
          const lifeScale = spRng.range(0.55, 1.0);
          const localU = spU / lifeScale;
          if (localU >= 1) continue;
          const sf = Math.pow(1 - localU, 1.35);
          this.tmpDir.set(
            Math.sin(phi) * Math.cos(theta),
            Math.cos(phi),
            Math.sin(phi) * Math.sin(theta),
          );
          const dist = dAge * (1 - 0.25 * localU) * speed;
          this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpDir, dist);
          const isHotWhite = s % 4 === 0;
          this.pushBolt(
            this.tmpPos,
            this.tmpDir,
            (isHotWhite ? 0.34 : 0.42) * scale,
            (isHotWhite ? 8.2 : 6.4) * scale * sf,
            (isHotWhite ? 2.75 : 2.55) * sf,
            (isHotWhite ? 2.15 : 1.25) * sf,
            (isHotWhite ? 1.05 : 0.26) * sf,
          );
        }
      }

      // Glowing drifting ember field (0.65s .. 6.5s) twinkling through the wreckage cloud!
      if (age >= 0.65) {
        const eAge = age - 0.65;
        const eU = clamp(eAge / 5.85, 0, 1);
        const emberFade = Math.sin(Math.min(1, eU * 5.0) * Math.PI * 0.5) * Math.pow(1 - eU, 1.08);
        const eRng = new Mulberry32(entry.seed ^ 0xfacefeed);
        const emberCount = this.quality === 'low' ? 18 : this.quality === 'medium' ? 30 : 44;

        for (let e = 0; e < emberCount; e++) {
          const theta = eRng.range(0, Math.PI * 2);
          const phi = Math.acos(eRng.range(-1, 1));
          const speed = eRng.range(4.0, 18.5) * scale;
          const swirl = eRng.range(0, 6.28);
          this.tmpDir.set(
            Math.sin(phi) * Math.cos(theta),
            Math.cos(phi),
            Math.sin(phi) * Math.sin(theta),
          );
          const dist = (eAge * (1 - 0.28 * eU)) * speed + 2.8 * scale;
          this.tmpPos.copy(this.tmpStart).addScaledVector(this.tmpDir, dist);
          this.tmpPos.y += Math.sin(eAge * 2.4 + swirl) * 1.5 * scale;

          const twinkle = 0.52 + 0.48 * Math.sin(eAge * eRng.range(7, 17) + swirl);
          const ef = emberFade * twinkle;
          const dia = eRng.range(0.55, 1.55) * scale * (0.5 + 0.5 * twinkle);
          this.pushGlowSprite(this.tmpPos, dia, 2.55 * ef, 1.18 * ef, 0.22 * ef);
        }
      }
    }
  }

  public dispose(): void {
    this.entries = [];
    this.battleLog = null;
    this.entityById.clear();
    this.entityIndexById.clear();
    this.contrailTracks = [];
    this.damageTracks = [];
    this.attackerWarpIndices = [];
    this.defenderWarpIndices = [];
    this.trailBracketPool.length = 0;

    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }
}
