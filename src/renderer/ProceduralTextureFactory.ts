import * as THREE from 'three';
import { Mulberry32 } from '../core/prng';
import { FactionId } from '../core/types';

export interface FactionPbrTextures {
  albedo: THREE.CanvasTexture;
  normal: THREE.DataTexture;
  roughness: THREE.CanvasTexture;
  emissive: THREE.CanvasTexture;
  dispose: () => void;
}

export interface VfxSpriteTextures {
  softParticle: THREE.CanvasTexture;
  smokePuff: THREE.CanvasTexture;
  flare: THREE.CanvasTexture;
  spark: THREE.CanvasTexture;
  dispose: () => void;
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

/**
 * Generates seamless toroidal Sobel normal map from a Float32 heightmap [0..1].
 */
function buildSeamlessNormalMap(height: Float32Array, size: number, strength: number): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  const mask = size - 1;
  const idx = (x: number, y: number) => ((y & mask) * size) + (x & mask);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const tl = height[idx(x - 1, y - 1)];
      const t = height[idx(x, y - 1)];
      const tr = height[idx(x + 1, y - 1)];
      const l = height[idx(x - 1, y)];
      const r = height[idx(x + 1, y)];
      const bl = height[idx(x - 1, y + 1)];
      const b = height[idx(x, y + 1)];
      const br = height[idx(x + 1, y + 1)];

      const gx = (tr + 2 * r + br) - (tl + 2 * l + bl);
      const gy = (bl + 2 * b + br) - (tl + 2 * t + tr);

      const nx = -gx * strength;
      const ny = gy * strength;
      const nz = 1.0;
      const inv = 1 / Math.hypot(nx, ny, nz);

      const off = (y * size + x) * 4;
      data[off] = clampByte((nx * inv * 0.5 + 0.5) * 255);
      data[off + 1] = clampByte((ny * inv * 0.5 + 0.5) * 255);
      data[off + 2] = clampByte((nz * inv * 0.5 + 0.5) * 255);
      data[off + 3] = 255;
    }
  }

  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates seamless faction-specific PBR starship hull maps (albedo, normal, roughness, emissive deck windows).
 */
export function createFactionPbrTextures(
  faction: FactionId,
  resolution = 512,
  maxAnisotropy = 8,
): FactionPbrTextures {
  const size = resolution >= 1024 ? 1024 : 512;
  const seed = faction === 'vaelori' ? 0x1a2b3c4d : faction === 'ironclad' ? 0x5e6f7a8b : 0x9c8d7e6f;
  const rng = new Mulberry32(seed);

  const height = new Float32Array(size * size);
  height.fill(0.5);

  const albedoCanvas = document.createElement('canvas');
  albedoCanvas.width = size;
  albedoCanvas.height = size;
  const actx = albedoCanvas.getContext('2d')!;

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const rctx = roughCanvas.getContext('2d')!;

  const emissiveCanvas = document.createElement('canvas');
  emissiveCanvas.width = size;
  emissiveCanvas.height = size;
  const ectx = emissiveCanvas.getContext('2d')!;

  // Base fill
  actx.fillStyle = '#d4d8de';
  actx.fillRect(0, 0, size, size);
  rctx.fillStyle = faction === 'vaelori' ? '#4e4e4e' : faction === 'ironclad' ? '#686868' : '#7a7a7a';
  rctx.fillRect(0, 0, size, size);
  ectx.fillStyle = '#000000';
  ectx.fillRect(0, 0, size, size);

  if (faction === 'klyx') {
    // Organic-cybernetic toroidal hexagonal bio-chitin plating
    const cols = 10;
    const rows = 10;
    const cellW = size / cols;
    const cellH = size / rows;

    for (let gy = -1; gy <= rows + 1; gy++) {
      for (let gx = -1; gx <= cols + 1; gx++) {
        const cx = (gx + (gy & 1 ? 0.5 : 0)) * cellW;
        const cy = gy * cellH;
        const shade = rng.int(175, 232);
        const rough = rng.int(85, 165);
        const plateH = rng.range(0.45, 0.72);
        const rad = cellW * 0.53;

        const drawHex = (ctx: CanvasRenderingContext2D, fill: string, stroke: string, lw: number) => {
          ctx.beginPath();
          for (let k = 0; k < 6; k++) {
            const ang = (k / 6) * Math.PI * 2 + Math.PI / 6;
            const px = cx + Math.cos(ang) * rad;
            const py = cy + Math.sin(ang) * rad;
            if (k === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          ctx.closePath();
          ctx.fillStyle = fill;
          ctx.fill();
          ctx.lineWidth = lw;
          ctx.strokeStyle = stroke;
          ctx.stroke();
        };

        drawHex(actx, `rgb(${shade - 10},${shade + 4},${shade})`, '#1d2730', Math.max(2, size * 0.006));
        drawHex(rctx, `rgb(${rough},${rough},${rough})`, '#d8d8d8', Math.max(2, size * 0.006));

        // Write into heightmap within bounding box
        const minX = Math.max(0, Math.floor(cx - rad - 2));
        const maxX = Math.min(size - 1, Math.ceil(cx + rad + 2));
        const minY = Math.max(0, Math.floor(cy - rad - 2));
        const maxY = Math.min(size - 1, Math.ceil(cy + rad + 2));
        for (let py = minY; py <= maxY; py++) {
          for (let px = minX; px <= maxX; px++) {
            const dx = Math.abs(px - cx);
            const dy = Math.abs(py - cy);
            const hexDist = Math.max(dx * 0.866025 + dy * 0.5, dy) / (rad * 0.866025);
            if (hexDist <= 1.0) {
              const bevel = hexDist > 0.86 ? 0.14 : plateH - hexDist * 0.08;
              height[py * size + px] = bevel;
            }
          }
        }

        // Occasional emerald neural conduit vents
        if (rng.chance(0.24)) {
          ectx.strokeStyle = rng.chance(0.5) ? '#2dd4bf' : '#10b981';
          ectx.lineWidth = Math.max(1, size * 0.003);
          ectx.beginPath();
          ectx.arc(cx, cy, rad * 0.35, 0, Math.PI * 2);
          ectx.stroke();
        }
      }
    }
  } else {
    // Recursive BSP starship armor panel layout (Vaelori ornate sleek vs Ironclad heavy naval riveted)
    interface PanelRect {
      x: number;
      y: number;
      w: number;
      h: number;
      depth: number;
    }

    const panels: PanelRect[] = [];
    const split = (x: number, y: number, w: number, h: number, depth: number) => {
      const minSize = size * (faction === 'ironclad' ? 0.075 : 0.09);
      if (depth >= 4 || (w < minSize * 1.8 && h < minSize * 1.8)) {
        panels.push({ x, y, w, h, depth });
        return;
      }
      const horiz = w < h ? true : h < w ? false : rng.chance(0.5);
      const ratio = rng.range(0.32, 0.68);
      if (horiz && h > minSize * 1.6) {
        const h1 = Math.floor(h * ratio);
        split(x, y, w, h1, depth + 1);
        split(x, y + h1, w, h - h1, depth + 1);
      } else if (w > minSize * 1.6) {
        const w1 = Math.floor(w * ratio);
        split(x, y, w1, h, depth + 1);
        split(x + w1, y, w - w1, h, depth + 1);
      } else {
        panels.push({ x, y, w, h, depth });
      }
    };

    // Start with a 2x2 symmetric grid so edges tile seamlessly
    const half = size / 2;
    split(0, 0, half, half, 0);
    split(half, 0, half, half, 0);
    split(0, half, half, half, 0);
    split(half, half, half, half, 0);

    const seamPx = Math.max(2, Math.round(size * 0.0045));

    for (const p of panels) {
      const baseTone = faction === 'vaelori' ? rng.int(196, 245) : rng.int(162, 224);
      const warmShift = faction === 'vaelori' ? 6 : 2;
      const roughVal = faction === 'vaelori' ? rng.int(48, 118) : rng.int(72, 162);
      const plateH = rng.range(0.42, 0.72);

      // Albedo panel with subtle brushed sheen gradient
      const grad = actx.createLinearGradient(p.x, p.y, p.x + p.w, p.y + p.h);
      grad.addColorStop(0, `rgb(${Math.min(255, baseTone + warmShift)},${baseTone},${Math.max(0, baseTone - warmShift)})`);
      grad.addColorStop(1, `rgb(${Math.max(0, baseTone - 16)},${Math.max(0, baseTone - 18)},${Math.max(0, baseTone - 20)})`);
      actx.fillStyle = grad;
      actx.fillRect(p.x, p.y, p.w, p.h);

      // Edge highlight + dark seam AO
      actx.strokeStyle = 'rgba(255,255,255,0.16)';
      actx.lineWidth = 1;
      actx.strokeRect(p.x + seamPx, p.y + seamPx, Math.max(1, p.w - seamPx * 2), Math.max(1, p.h - seamPx * 2));
      actx.strokeStyle = 'rgba(18,22,28,0.78)';
      actx.lineWidth = seamPx;
      actx.strokeRect(p.x, p.y, p.w, p.h);

      // Roughness map panel + high-roughness recessed seams
      rctx.fillStyle = `rgb(${roughVal},${roughVal},${roughVal})`;
      rctx.fillRect(p.x, p.y, p.w, p.h);
      rctx.strokeStyle = '#dcdcdc';
      rctx.lineWidth = seamPx;
      rctx.strokeRect(p.x, p.y, p.w, p.h);

      // Write heightmap
      const x0 = Math.max(0, Math.floor(p.x));
      const y0 = Math.max(0, Math.floor(p.y));
      const x1 = Math.min(size - 1, Math.floor(p.x + p.w));
      const y1 = Math.min(size - 1, Math.floor(p.y + p.h));
      for (let py = y0; py <= y1; py++) {
        const edgeY = py - y0 < seamPx || y1 - py < seamPx;
        for (let px = x0; px <= x1; px++) {
          const edgeX = px - x0 < seamPx || x1 - px < seamPx;
          height[py * size + px] = edgeX || edgeY ? 0.12 : plateH;
        }
      }

      // Ironclad corner rivets & louvre vents
      if (faction === 'ironclad' && p.w > size * 0.08 && p.h > size * 0.08) {
        const inset = seamPx + 4;
        const corners = [
          [x0 + inset, y0 + inset],
          [x1 - inset, y0 + inset],
          [x0 + inset, y1 - inset],
          [x1 - inset, y1 - inset],
        ];
        actx.fillStyle = 'rgba(30,36,44,0.55)';
        for (const [rx, ry] of corners) {
          actx.fillRect(rx - 1, ry - 1, 2, 2);
          if (rx >= 0 && rx < size && ry >= 0 && ry < size) {
            height[ry * size + rx] = Math.min(1, plateH + 0.18);
          }
        }
        // Occasional radiator louvres
        if (rng.chance(0.28)) {
          const slats = rng.int(3, 6);
          const lx = x0 + Math.floor(p.w * 0.22);
          const lw = Math.floor(p.w * 0.56);
          for (let s = 0; s < slats; s++) {
            const ly = y0 + Math.floor(p.h * (0.25 + (s / slats) * 0.5));
            actx.fillStyle = 'rgba(15,20,28,0.65)';
            actx.fillRect(lx, ly, lw, 2);
            for (let px = lx; px < lx + lw && px < size; px++) {
              if (ly >= 0 && ly < size) height[ly * size + px] = 0.18;
            }
          }
        }
      }

      // Micro deck viewport windows (gives colossal capital-ship sense of scale)
      if (p.w > size * 0.09 && p.h > size * 0.07 && rng.chance(0.26)) {
        const winCount = rng.int(4, 11);
        const winW = Math.max(2, Math.round(size * 0.005));
        const winH = Math.max(1, Math.round(size * 0.0028));
        const rowY = y0 + Math.round(p.h * rng.range(0.28, 0.72));
        const startX = x0 + Math.round(p.w * 0.14);
        const stepX = Math.max(winW + 2, Math.floor((p.w * 0.72) / winCount));

        for (let w = 0; w < winCount; w++) {
          if (rng.chance(0.28)) continue; // dark/unlit cabins
          const wx = startX + w * stepX;
          if (wx + winW >= x1 - seamPx - 2) break;
          ectx.fillStyle =
            faction === 'vaelori'
              ? rng.chance(0.65)
                ? '#7dd3fc'
                : '#fef08a'
              : rng.chance(0.75)
                ? '#fde68a'
                : '#bae6fd';
          ectx.fillRect(wx, rowY, winW, winH);
        }
      }

      // Vaelori glowing filigree trim line
      if (faction === 'vaelori' && rng.chance(0.18) && p.w > size * 0.1) {
        ectx.fillStyle = '#38bdf8';
        ectx.fillRect(x0 + seamPx + 2, y0 + Math.floor(p.h * 0.5), Math.max(2, p.w - seamPx * 2 - 4), 1);
      }
    }
  }

  // Subtle directional micro-grime / brushed steel grain
  actx.globalAlpha = 0.07;
  for (let i = 0; i < size * 2; i++) {
    const gx = rng.range(0, size);
    const gy = rng.range(0, size);
    const gl = rng.range(8, 38);
    actx.fillStyle = rng.chance(0.5) ? '#ffffff' : '#000000';
    actx.fillRect(gx, gy, gl, 1);
  }
  actx.globalAlpha = 1;

  const albedo = new THREE.CanvasTexture(albedoCanvas);
  albedo.colorSpace = THREE.SRGBColorSpace;
  albedo.wrapS = THREE.RepeatWrapping;
  albedo.wrapT = THREE.RepeatWrapping;
  albedo.anisotropy = maxAnisotropy;

  const roughness = new THREE.CanvasTexture(roughCanvas);
  roughness.colorSpace = THREE.NoColorSpace;
  roughness.wrapS = THREE.RepeatWrapping;
  roughness.wrapT = THREE.RepeatWrapping;
  roughness.anisotropy = maxAnisotropy;

  const emissive = new THREE.CanvasTexture(emissiveCanvas);
  emissive.colorSpace = THREE.SRGBColorSpace;
  emissive.wrapS = THREE.RepeatWrapping;
  emissive.wrapT = THREE.RepeatWrapping;
  emissive.anisotropy = maxAnisotropy;

  const normal = buildSeamlessNormalMap(height, size, faction === 'ironclad' ? 3.2 : 2.5);
  normal.anisotropy = maxAnisotropy;

  return {
    albedo,
    normal,
    roughness,
    emissive,
    dispose: () => {
      albedo.dispose();
      normal.dispose();
      roughness.dispose();
      emissive.dispose();
    },
  };
}

/**
 * Generates procedural soft particle / smoke / anamorphic flare / spark sprite textures for VFX.
 */
export function createVfxSpriteTextures(): VfxSpriteTextures {
  const makeCanvas = (size: number, draw: (ctx: CanvasRenderingContext2D, s: number) => void) => {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d');
    if (ctx) draw(ctx, size);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  };

  const softParticle = makeCanvas(128, (ctx, s) => {
    const h = s / 2;
    const g = ctx.createRadialGradient(h, h, 0, h, h, h);
    g.addColorStop(0.0, 'rgba(255,255,255,1)');
    g.addColorStop(0.25, 'rgba(255,245,230,0.88)');
    g.addColorStop(0.55, 'rgba(255,190,120,0.34)');
    g.addColorStop(1.0, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, s, s);
  });

  const smokePuff = makeCanvas(128, (ctx, s) => {
    const rng = new Mulberry32(42077);
    const h = s / 2;
    for (let i = 0; i < 16; i++) {
      const ang = rng.range(0, Math.PI * 2);
      const dist = rng.range(0, h * 0.36);
      const px = h + Math.cos(ang) * dist;
      const py = h + Math.sin(ang) * dist;
      const r = rng.range(h * 0.28, h * 0.54);
      const g = ctx.createRadialGradient(px, py, 0, px, py, r);
      g.addColorStop(0.0, 'rgba(220,225,235,0.22)');
      g.addColorStop(0.55, 'rgba(140,148,162,0.11)');
      g.addColorStop(1.0, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fill();
    }
  });

  const flare = makeCanvas(256, (ctx, s) => {
    const h = s / 2;
    const g = ctx.createRadialGradient(h, h, 0, h, h, h);
    g.addColorStop(0.0, 'rgba(255,255,255,1)');
    g.addColorStop(0.14, 'rgba(255,250,240,0.92)');
    g.addColorStop(0.36, 'rgba(200,228,255,0.34)');
    g.addColorStop(0.7, 'rgba(120,175,255,0.08)');
    g.addColorStop(1.0, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, s, s);

    // Anamorphic horizontal streak
    const streak = ctx.createLinearGradient(0, h, s, h);
    streak.addColorStop(0.0, 'rgba(255,255,255,0)');
    streak.addColorStop(0.35, 'rgba(255,255,255,0.35)');
    streak.addColorStop(0.5, 'rgba(255,255,255,0.95)');
    streak.addColorStop(0.65, 'rgba(255,255,255,0.35)');
    streak.addColorStop(1.0, 'rgba(255,255,255,0)');
    ctx.fillStyle = streak;
    ctx.fillRect(0, h - 6, s, 12);
  });

  const spark = makeCanvas(64, (ctx, s) => {
    const h = s / 2;
    const g = ctx.createRadialGradient(h, h, 0, h, h, h);
    g.addColorStop(0.0, 'rgba(255,255,255,1)');
    g.addColorStop(0.35, 'rgba(255,215,130,0.85)');
    g.addColorStop(1.0, 'rgba(255,90,10,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, s, s);
  });

  return {
    softParticle,
    smokePuff,
    flare,
    spark,
    dispose: () => {
      softParticle.dispose();
      smokePuff.dispose();
      flare.dispose();
      spark.dispose();
    },
  };
}

/**
 * Hexagonal Energy Shield ShaderMaterial with up to 6 simultaneous localized impact ripples.
 */
export const MAX_SHIELD_HITS = 6;

export function createHexShieldMaterial(colorHex: string): THREE.ShaderMaterial {
  const hitPos: THREE.Vector3[] = [];
  const hitAge: number[] = [];
  for (let i = 0; i < MAX_SHIELD_HITS; i++) {
    hitPos.push(new THREE.Vector3(0, 0, 1));
    hitAge.push(-1);
  }

  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uShieldRatio: { value: 1 },
      uShieldColor: { value: new THREE.Color(colorHex) },
      uHitPos: { value: hitPos },
      uHitAge: { value: hitAge },
    },
    vertexShader: /* glsl */ `
      varying vec3 vLocalPos;
      varying vec3 vNormalView;
      varying vec3 vViewDir;
      void main() {
        vLocalPos = position;
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        vNormalView = normalize(normalMatrix * normal);
        vViewDir = normalize(-mvPos.xyz);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      #define MAX_HITS 6
      uniform float uTime;
      uniform float uShieldRatio;
      uniform vec3 uShieldColor;
      uniform vec3 uHitPos[MAX_HITS];
      uniform float uHitAge[MAX_HITS];
      varying vec3 vLocalPos;
      varying vec3 vNormalView;
      varying vec3 vViewDir;

      float hexEdge(vec2 p) {
        vec2 r = vec2(1.0, 1.7320508);
        vec2 h = r * 0.5;
        vec2 a = mod(p, r) - h;
        vec2 b = mod(p - h, r) - h;
        vec2 gv = dot(a, a) < dot(b, b) ? a : b;
        vec2 q = abs(gv);
        float d = max(dot(q, normalize(vec2(1.0, 1.7320508))), q.x);
        return 0.5 - d;
      }

      float triplanarHex(vec3 p, float scale) {
        vec3 w = pow(abs(normalize(p)), vec3(4.0));
        w /= max(0.0001, w.x + w.y + w.z);
        return hexEdge(p.yz * scale) * w.x
             + hexEdge(p.xz * scale) * w.y
             + hexEdge(p.xy * scale) * w.z;
      }

      void main() {
        vec3 nPos = normalize(vLocalPos);
        float fresnel = pow(1.0 - abs(dot(normalize(vNormalView), normalize(vViewDir))), 2.5);
        float hexD = triplanarHex(nPos, 11.5);
        float hexLine = smoothstep(0.075, 0.015, hexD);

        float rippleSum = 0.0;
        float flashSum = 0.0;
        for (int i = 0; i < MAX_HITS; i++) {
          float age = uHitAge[i];
          if (age >= 0.0 && age < 1.35) {
            float d = distance(nPos, normalize(uHitPos[i]));
            float waveRadius = age * 1.55;
            float ring = exp(-pow((d - waveRadius) / 0.15, 2.0)) * exp(-age * 2.2);
            float core = exp(-d * 6.5) * exp(-age * 4.5);
            rippleSum += ring;
            flashSum += core;
          }
        }

        float lowFlicker = uShieldRatio < 0.28 ? (0.62 + 0.38 * sin(uTime * 36.0)) : 1.0;
        float hexReveal = clamp(rippleSum * 1.55 + flashSum * 1.35 + fresnel * 0.14 * (rippleSum + flashSum), 0.0, 1.0);
        float intensity = (hexLine * hexReveal * 2.3 + rippleSum * 0.7 + flashSum * 2.5 + fresnel * 0.25 * rippleSum) * lowFlicker;

        if (intensity < 0.012) discard;
        vec3 hotCol = mix(uShieldColor, vec3(1.0, 0.98, 1.0), clamp(flashSum * 0.8, 0.0, 1.0));
        gl_FragColor = vec4(hotCol * intensity * 1.65, clamp(intensity, 0.0, 0.92));
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.FrontSide,
    toneMapped: false,
  });
}

/**
 * Molten Hull Breach & Charred Scorch Crater Decal ShaderMaterial.
 * Transitions deterministically by uAge from white-orange HDR molten slag -> glowing ember cracks -> blackened armor scar.
 */
export function createHullBreachDecalMaterial(seed: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uAge: { value: 0 },
      uSeed: { value: seed },
      uTime: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uAge;
      uniform float uSeed;
      uniform float uTime;
      varying vec2 vUv;

      float hash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
      }
      float noise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
          mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
          f.y
        );
      }
      float fbm(vec2 p) {
        return 0.55 * noise(p) + 0.30 * noise(p * 2.17 + 3.1) + 0.15 * noise(p * 4.43 - 1.9);
      }

      void main() {
        vec2 centered = vUv * 2.0 - 1.0;
        float n1 = fbm(vUv * 6.5 + vec2(uSeed * 13.7, uSeed * 7.3));
        float n2 = fbm(vUv * 14.0 - vec2(uSeed * 5.1, uSeed * 11.2));
        float r = length(centered) + (n1 - 0.5) * 0.38;

        if (r > 0.96) discard;

        // Outer charred soot + jagged hull breach ring
        float sootMask = smoothstep(0.95, 0.42, r);
        float craterMask = smoothstep(0.56, 0.22, r);
        float crackMask = smoothstep(0.68, 0.25, r) * smoothstep(0.46, 0.72, n2);

        // Cooling heat curve: white-hot immediately -> molten orange -> glowing red ember
        float heat = exp(-max(0.0, uAge) * 0.22);
        float emberPulse = 0.72 + 0.28 * sin(uTime * 5.5 + uSeed * 19.0);
        float residualEmber = max(heat, 0.26 * emberPulse);

        vec3 sootColor = vec3(0.025, 0.024, 0.03);
        vec3 moltenHot = vec3(3.8, 2.4, 0.95);
        vec3 moltenMid = vec3(2.4, 0.58, 0.07);
        vec3 emberCold = vec3(0.95, 0.16, 0.02);

        vec3 glowCol = mix(emberCold, moltenMid, smoothstep(0.15, 0.6, residualEmber));
        glowCol = mix(glowCol, moltenHot, smoothstep(0.62, 0.98, heat));

        float glowStrength = clamp((craterMask * 0.85 + crackMask * 1.15) * residualEmber, 0.0, 1.5);
        vec3 finalCol = mix(sootColor, glowCol, clamp(glowStrength, 0.0, 1.0)) + glowCol * max(0.0, glowStrength - 0.55) * 1.3;
        float alpha = clamp(sootMask * 0.92 + glowStrength * 0.35, 0.0, 0.96);

        gl_FragColor = vec4(finalCol, alpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
}

/**
 * Animated Plasma Engine Thruster Plume ShaderMaterial.
 */
export function createThrusterPlumeMaterial(colorHex: string): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uIntensity: { value: 1.0 },
      uColor: { value: new THREE.Color(colorHex) },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vNormalView;
      varying vec3 vViewDir;
      void main() {
        vUv = uv;
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        vNormalView = normalize(normalMatrix * normal);
        vViewDir = normalize(-mvPos.xyz);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uIntensity;
      uniform vec3 uColor;
      varying vec2 vUv;
      varying vec3 vNormalView;
      varying vec3 vViewDir;

      void main() {
        // vUv.y = 1 at nozzle root, 0 at exhaust tip
        float axial = pow(clamp(vUv.y, 0.0, 1.0), 1.55);
        float edge = pow(abs(dot(normalize(vNormalView), normalize(vViewDir))), 1.15);
        float flicker = 0.84 + 0.16 * sin(uTime * 34.0 + vUv.y * 18.0);
        float core = pow(axial, 2.4) * pow(edge, 1.8);
        vec3 col = (uColor * 1.45 + vec3(1.0, 0.97, 0.92) * core * 2.2) * axial * edge * flicker * uIntensity;
        float alpha = clamp(axial * edge * 0.85 * uIntensity, 0.0, 0.95);
        if (alpha < 0.01) discard;
        gl_FragColor = vec4(col, alpha);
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
 * Volumetric FBM Plasma Beam ShaderMaterial for Beam Lances and high-energy rays.
 */
export function createVolumetricBeamMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uIntensity: { value: 1.0 },
      uCoreColor: { value: new THREE.Color(1.0, 0.97, 0.92) },
      uOuterColor: { value: new THREE.Color(0.25, 0.72, 1.0) },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vNormalView;
      varying vec3 vViewDir;
      void main() {
        vUv = uv;
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        vNormalView = normalize(normalMatrix * normal);
        vViewDir = normalize(-mvPos.xyz);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uIntensity;
      uniform vec3 uCoreColor;
      uniform vec3 uOuterColor;
      varying vec2 vUv;
      varying vec3 vNormalView;
      varying vec3 vViewDir;

      float hash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
      }
      float noise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
          mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
          f.y
        );
      }
      float fbm(vec2 p) {
        return 0.55 * noise(p) + 0.30 * noise(p * 2.13 + 4.2) + 0.15 * noise(p * 4.41 - 1.7);
      }

      void main() {
        float edge = abs(dot(normalize(vNormalView), normalize(vViewDir)));
        float coreMask = pow(edge, 4.2);
        float coronaMask = pow(edge, 1.25);

        float flow1 = fbm(vec2(vUv.x * 5.0, vUv.y * 16.0 - uTime * 13.0));
        float flow2 = sin(vUv.y * 36.0 - uTime * 26.0 + flow1 * 4.5) * 0.5 + 0.5;
        float plasma = mix(0.62, 1.48, flow1 * 0.68 + flow2 * 0.32);

        float endFade = smoothstep(0.0, 0.035, vUv.y) * smoothstep(1.0, 0.965, vUv.y);
        float endpoints = exp(-vUv.y * 16.0) * 1.5 + exp(-(1.0 - vUv.y) * 14.0) * 2.1;

        vec3 col = uOuterColor * coronaMask * plasma * (1.65 + endpoints)
                 + uCoreColor * coreMask * (3.5 + endpoints * 1.4);
        float alpha = clamp((coronaMask * 0.85 + coreMask) * endFade * uIntensity, 0.0, 1.0);
        if (alpha < 0.01) discard;
        gl_FragColor = vec4(col * uIntensity, alpha);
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
 * Volumetric FBM Blackbody Explosion Fireball ShaderMaterial for capital detonations.
 */
export function createExplosionFireballMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uProgress: { value: 0 },
      uSeed: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vNormalLocal;
      varying vec3 vNormalView;
      varying vec3 vViewDir;
      varying vec3 vPos;
      void main() {
        vNormalLocal = normalize(normal);
        vPos = position;
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        vNormalView = normalize(normalMatrix * normal);
        vViewDir = normalize(-mvPos.xyz);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uProgress;
      uniform float uSeed;
      varying vec3 vNormalLocal;
      varying vec3 vNormalView;
      varying vec3 vViewDir;
      varying vec3 vPos;

      float hash(vec3 p) {
        return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453);
      }
      float noise3(vec3 p) {
        vec3 i = floor(p);
        vec3 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        float n000 = hash(i);
        float n100 = hash(i + vec3(1,0,0));
        float n010 = hash(i + vec3(0,1,0));
        float n110 = hash(i + vec3(1,1,0));
        float n001 = hash(i + vec3(0,0,1));
        float n101 = hash(i + vec3(1,0,1));
        float n011 = hash(i + vec3(0,1,1));
        float n111 = hash(i + vec3(1,1,1));
        return mix(
          mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y),
          mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y),
          f.z
        );
      }

      void main() {
        float viewDot = abs(dot(normalize(vNormalView), normalize(vViewDir)));
        vec3 p = normalize(vPos) * 3.8 + vec3(uSeed * 5.0, uTime * 1.4, -uTime * 0.9);
        float n = 0.6 * noise3(p) + 0.4 * noise3(p * 2.3 + 4.1);

        // Blackbody cooling: white-yellow -> fiery orange -> crimson ember -> dark smoke
        float temp = clamp((1.0 - uProgress) * 1.25 + (n - 0.45) * 0.75, 0.0, 1.3);
        vec3 col = mix(vec3(0.18, 0.03, 0.01), vec3(2.2, 0.45, 0.05), smoothstep(0.12, 0.55, temp));
        col = mix(col, vec3(3.8, 2.3, 0.85), smoothstep(0.55, 0.95, temp));
        col = mix(col, vec3(4.8, 4.4, 3.8), smoothstep(0.95, 1.25, temp));

        float rimSoft = pow(viewDot, 1.35);
        float dissolve = smoothstep(uProgress * 0.92, uProgress * 0.92 + 0.25, n + viewDot * 0.35);
        float fade = (1.0 - smoothstep(0.58, 1.0, uProgress)) * rimSoft * dissolve;

        if (fade < 0.01) discard;
        gl_FragColor = vec4(col * fade * 1.4, clamp(fade * 0.95, 0.0, 0.95));
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
}
