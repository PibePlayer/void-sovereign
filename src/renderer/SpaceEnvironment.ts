import * as THREE from 'three';
import { Mulberry32 } from '../core/prng';
import { BattleSetup, GraphicsQuality } from '../core/types';

interface NebulaPalette {
  baseTop: string;
  baseMid: string;
  baseBot: string;
  cloudA: [number, number, number];
  cloudB: [number, number, number];
  dustWarm: [number, number, number];
}

const NEBULA_PALETTES: readonly NebulaPalette[] = [
  // Deep Prussian void + Carina amber-gold & icy cyan wisps
  {
    baseTop: '#040812',
    baseMid: '#091326',
    baseBot: '#04070e',
    cloudA: [28, 78, 138],
    cloudB: [186, 114, 52],
    dustWarm: [120, 74, 42],
  },
  // Abyssal teal-slate + muted bronze dust
  {
    baseTop: '#040a10',
    baseMid: '#071a24',
    baseBot: '#03080d',
    cloudA: [20, 108, 122],
    cloudB: [164, 118, 68],
    dustWarm: [78, 92, 118],
  },
  // Midnight cobalt + pale glacier blue & distant ochre
  {
    baseTop: '#050914',
    baseMid: '#0b162a',
    baseBot: '#050811',
    cloudA: [56, 104, 168],
    cloudB: [148, 96, 62],
    dustWarm: [90, 128, 170],
  },
  // Cold iron void + dusty ember & cerulean haze
  {
    baseTop: '#06080f',
    baseMid: '#0e1320',
    baseBot: '#05070c',
    cloudA: [42, 86, 128],
    cloudB: [172, 92, 54],
    dustWarm: [130, 86, 60],
  },
];

function createStarSpriteTexture(): THREE.CanvasTexture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const cx = size / 2;
    const grad = ctx.createRadialGradient(cx, cx, 0, cx, cx, cx);
    grad.addColorStop(0.0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.22, 'rgba(235,245,255,0.85)');
    grad.addColorStop(0.55, 'rgba(180,210,255,0.22)');
    grad.addColorStop(1.0, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createSunFlareTexture(): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const cx = size / 2;
    const grad = ctx.createRadialGradient(cx, cx, 0, cx, cx, cx);
    grad.addColorStop(0.0, 'rgba(255,252,240,1)');
    grad.addColorStop(0.12, 'rgba(255,236,198,0.85)');
    grad.addColorStop(0.35, 'rgba(180,212,255,0.28)');
    grad.addColorStop(0.7, 'rgba(90,140,210,0.06)');
    grad.addColorStop(1.0, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);

    // Subtle anamorphic horizontal lens streak
    const streak = ctx.createLinearGradient(0, cx, size, cx);
    streak.addColorStop(0.0, 'rgba(140,195,255,0)');
    streak.addColorStop(0.35, 'rgba(195,225,255,0.18)');
    streak.addColorStop(0.5, 'rgba(255,248,230,0.55)');
    streak.addColorStop(0.65, 'rgba(195,225,255,0.18)');
    streak.addColorStop(1.0, 'rgba(140,195,255,0)');
    ctx.fillStyle = streak;
    ctx.fillRect(0, cx - 5, size, 10);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createNebulaSkyboxTexture(seed: number, quality: GraphicsQuality): THREE.CanvasTexture {
  const rng = new Mulberry32(seed ^ 0x9e3779b9);
  const width = quality === 'ultra' ? 2048 : 1024;
  const height = width / 2;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const palette = rng.pick(NEBULA_PALETTES);

    // Base deep-space vertical gradient
    const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
    bgGrad.addColorStop(0, palette.baseTop);
    bgGrad.addColorStop(0.48, palette.baseMid);
    bgGrad.addColorStop(1, palette.baseBot);
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, width, height);

    // Diagonal galactic dust band
    ctx.save();
    const tilt = rng.range(-0.28, 0.28);
    ctx.translate(width * 0.5, height * 0.5);
    ctx.rotate(tilt);
    ctx.translate(-width * 0.5, -height * 0.5);

    const bandY = height * rng.range(0.42, 0.58);
    const bandH = height * 0.28;
    const bandGrad = ctx.createLinearGradient(0, bandY - bandH, 0, bandY + bandH);
    const [da, db, dc] = palette.cloudA;
    const [wa, wb, wc] = palette.dustWarm;
    bandGrad.addColorStop(0, 'rgba(0,0,0,0)');
    bandGrad.addColorStop(0.32, `rgba(${da},${db},${dc},0.16)`);
    bandGrad.addColorStop(0.5, `rgba(${wa},${wb},${wc},0.22)`);
    bandGrad.addColorStop(0.68, `rgba(${da},${db},${dc},0.14)`);
    bandGrad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = bandGrad;
    ctx.fillRect(-width * 0.25, bandY - bandH, width * 1.5, bandH * 2);

    // Layered soft volumetric nebula wisps (wrapped horizontally for seamless sphere seam)
    const puffCount = quality === 'low' ? 38 : 68;
    for (let i = 0; i < puffCount; i++) {
      const px = rng.range(0, width);
      const py = bandY + rng.range(-bandH * 1.35, bandH * 1.35);
      const radius = rng.range(width * 0.04, width * 0.17);
      const col = i % 3 === 0 ? palette.cloudB : i % 3 === 1 ? palette.cloudA : palette.dustWarm;
      const alpha = rng.range(0.035, 0.12);

      for (const offsetX of [-width, 0, width]) {
        const cx = px + offsetX;
        if (cx + radius < 0 || cx - radius > width) continue;
        const g = ctx.createRadialGradient(cx, py, 0, cx, py, radius);
        g.addColorStop(0, `rgba(${col[0]},${col[1]},${col[2]},${alpha})`);
        g.addColorStop(0.55, `rgba(${col[0]},${col[1]},${col[2]},${alpha * 0.35})`);
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(cx, py, radius, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Dark absorption dust rifts inside the galactic plane for astronomical depth
    for (let i = 0; i < 22; i++) {
      const rx = rng.range(0, width);
      const ry = bandY + rng.range(-bandH * 0.35, bandH * 0.35);
      const rad = rng.range(width * 0.025, width * 0.09);
      const g = ctx.createRadialGradient(rx, ry, 0, rx, ry, rad);
      g.addColorStop(0, 'rgba(3,5,10,0.48)');
      g.addColorStop(0.6, 'rgba(3,5,10,0.16)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(rx, ry, rad, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // Dense background starfield baked onto skybox
    const starCount = quality === 'ultra' ? 2800 : 1500;
    const starColors = ['#ffffff', '#dbeafe', '#fef3c7', '#bfdbfe', '#fde68a', '#e2e8f0'];
    for (let i = 0; i < starCount; i++) {
      const sx = rng.range(0, width);
      const sy = rng.range(0, height);
      const size = rng.chance(0.06) ? rng.range(1.4, 2.3) : rng.range(0.5, 1.3);
      const alpha = rng.range(0.28, 0.92);
      ctx.fillStyle = rng.pick(starColors);
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.arc(sx, sy, size, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

function createPlanetSurfaceTexture(planetColor: string, seed: number): {
  surfaceTex: THREE.CanvasTexture;
  cloudTex: THREE.CanvasTexture;
} {
  const rng = new Mulberry32(seed ^ 0x517cc1b7);
  const w = 1024;
  const h = 512;

  const baseCol = new THREE.Color(planetColor || '#3b82f6');
  const darkCol = baseCol.clone().multiplyScalar(0.32);
  const lightCol = baseCol.clone().lerp(new THREE.Color('#e2e8f0'), 0.35);
  const highlandCol = baseCol.clone().offsetHSL(0.06, -0.1, 0.14);

  const surfaceCanvas = document.createElement('canvas');
  surfaceCanvas.width = w;
  surfaceCanvas.height = h;
  const sctx = surfaceCanvas.getContext('2d');

  if (sctx) {
    // Ocean / deep base gradient with polar caps
    const latGrad = sctx.createLinearGradient(0, 0, 0, h);
    latGrad.addColorStop(0.0, '#cbd5e1');
    latGrad.addColorStop(0.08, `#${lightCol.getHexString()}`);
    latGrad.addColorStop(0.22, `#${darkCol.getHexString()}`);
    latGrad.addColorStop(0.5, `#${baseCol.getHexString()}`);
    latGrad.addColorStop(0.78, `#${darkCol.getHexString()}`);
    latGrad.addColorStop(0.92, `#${lightCol.getHexString()}`);
    latGrad.addColorStop(1.0, '#cbd5e1');
    sctx.fillStyle = latGrad;
    sctx.fillRect(0, 0, w, h);

    // Continents or gas-giant bands
    const isGasGiant = rng.chance(0.4);
    if (isGasGiant) {
      const bands = rng.int(14, 24);
      for (let i = 0; i < bands; i++) {
        const y = (i / bands) * h + rng.range(-10, 10);
        const bh = rng.range(12, 34);
        const bandColor = i % 2 === 0 ? lightCol : highlandCol;
        const g = sctx.createLinearGradient(0, y - bh, 0, y + bh);
        g.addColorStop(0, 'rgba(0,0,0,0)');
        g.addColorStop(0.5, `rgba(${Math.round(bandColor.r * 255)},${Math.round(bandColor.g * 255)},${Math.round(bandColor.b * 255)},${rng.range(0.18, 0.42)})`);
        g.addColorStop(1, 'rgba(0,0,0,0)');
        sctx.fillStyle = g;
        sctx.fillRect(0, y - bh, w, bh * 2);
      }
      // Great storm oval
      const sx = rng.range(w * 0.25, w * 0.75);
      const sy = rng.range(h * 0.3, h * 0.7);
      sctx.save();
      sctx.translate(sx, sy);
      sctx.scale(1.9, 1);
      const sg = sctx.createRadialGradient(0, 0, 2, 0, 0, 42);
      sg.addColorStop(0, 'rgba(255,220,185,0.5)');
      sg.addColorStop(0.6, 'rgba(180,105,65,0.28)');
      sg.addColorStop(1, 'rgba(0,0,0,0)');
      sctx.fillStyle = sg;
      sctx.beginPath();
      sctx.arc(0, 0, 42, 0, Math.PI * 2);
      sctx.fill();
      sctx.restore();
    } else {
      // Continental landmasses & craters (seamlessly wrapped across X)
      for (let i = 0; i < 65; i++) {
        const cx = rng.range(0, w);
        const cy = rng.range(h * 0.12, h * 0.88);
        const rx = rng.range(24, 96);
        const ry = rx * rng.range(0.45, 0.9);
        const col = i % 3 === 0 ? highlandCol : i % 3 === 1 ? lightCol : darkCol;
        const alpha = rng.range(0.18, 0.45);
        for (const ox of [-w, 0, w]) {
          if (cx + ox + rx < 0 || cx + ox - rx > w) continue;
          const g = sctx.createRadialGradient(cx + ox, cy, rx * 0.1, cx + ox, cy, rx);
          g.addColorStop(0, `rgba(${Math.round(col.r * 255)},${Math.round(col.g * 255)},${Math.round(col.b * 255)},${alpha})`);
          g.addColorStop(0.7, `rgba(${Math.round(col.r * 255)},${Math.round(col.g * 255)},${Math.round(col.b * 255)},${alpha * 0.5})`);
          g.addColorStop(1, 'rgba(0,0,0,0)');
          sctx.save();
          sctx.translate(cx + ox, cy);
          sctx.scale(1, ry / rx);
          sctx.fillStyle = g;
          sctx.beginPath();
          sctx.arc(0, 0, rx, 0, Math.PI * 2);
          sctx.fill();
          sctx.restore();
        }
      }
    }
  }

  // Cloud layer canvas
  const cloudCanvas = document.createElement('canvas');
  cloudCanvas.width = w;
  cloudCanvas.height = h;
  const cctx = cloudCanvas.getContext('2d');
  if (cctx) {
    cctx.clearRect(0, 0, w, h);
    for (let i = 0; i < 95; i++) {
      const cx = rng.range(0, w);
      const cy = rng.range(h * 0.08, h * 0.92);
      const rx = rng.range(22, 110);
      const ry = rng.range(6, 24);
      const alpha = rng.range(0.08, 0.26);
      for (const ox of [-w, 0, w]) {
        if (cx + ox + rx < 0 || cx + ox - rx > w) continue;
        cctx.save();
        cctx.translate(cx + ox, cy);
        cctx.scale(1, ry / rx);
        const g = cctx.createRadialGradient(0, 0, 0, 0, 0, rx);
        g.addColorStop(0, `rgba(240,248,255,${alpha})`);
        g.addColorStop(0.6, `rgba(220,235,250,${alpha * 0.45})`);
        g.addColorStop(1, 'rgba(255,255,255,0)');
        cctx.fillStyle = g;
        cctx.beginPath();
        cctx.arc(0, 0, rx, 0, Math.PI * 2);
        cctx.fill();
        cctx.restore();
      }
    }
  }

  const surfaceTex = new THREE.CanvasTexture(surfaceCanvas);
  surfaceTex.colorSpace = THREE.SRGBColorSpace;
  surfaceTex.wrapS = THREE.RepeatWrapping;

  const cloudTex = new THREE.CanvasTexture(cloudCanvas);
  cloudTex.colorSpace = THREE.SRGBColorSpace;
  cloudTex.wrapS = THREE.RepeatWrapping;

  return { surfaceTex, cloudTex };
}

function createPlanetaryRingTexture(planetColor: string, seed: number): THREE.CanvasTexture {
  const rng = new Mulberry32(seed ^ 0x2f6e2b1);
  const w = 512;
  const h = 32;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const base = new THREE.Color(planetColor).lerp(new THREE.Color('#cbd5e1'), 0.55);
    const warm = base.clone().lerp(new THREE.Color('#fde68a'), 0.35);

    for (let x = 0; x < w; x++) {
      const u = x / w;
      const edgeFade = Math.sin(u * Math.PI);
      const gap = (u > 0.42 && u < 0.48) || (u > 0.72 && u < 0.75) ? 0.12 : 1.0;
      const wave = 0.55 + 0.45 * Math.sin(u * 48 + rng.range(-0.3, 0.3));
      const alpha = edgeFade * gap * wave * 0.48;
      const col = u < 0.5 ? base : warm;
      ctx.fillStyle = `rgba(${Math.round(col.r * 255)},${Math.round(col.g * 255)},${Math.round(col.b * 255)},${alpha})`;
      ctx.fillRect(x, 0, 1, h);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createAtmosphereMaterial(
  colorHex: string,
  sunDir: THREE.Vector3,
): THREE.ShaderMaterial {
  const atmoCol = new THREE.Color(colorHex || '#38bdf8').lerp(new THREE.Color('#7dd3fc'), 0.45);
  return new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: atmoCol },
      uSunDir: { value: sunDir.clone().normalize() },
    },
    vertexShader: `
      varying vec3 vNormalWorld;
      varying vec3 vWorldPos;
      void main() {
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vWorldPos = worldPos.xyz;
        vNormalWorld = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: `
      uniform vec3 uColor;
      uniform vec3 uSunDir;
      varying vec3 vNormalWorld;
      varying vec3 vWorldPos;
      void main() {
        vec3 viewDir = normalize(cameraPosition - vWorldPos);
        float ndotv = max(0.0, dot(normalize(vNormalWorld), viewDir));
        float fresnel = pow(1.0 - ndotv, 3.2);
        float sunTerm = smoothstep(-0.35, 0.55, dot(normalize(vNormalWorld), uSunDir));
        float intensity = fresnel * (0.28 + 0.95 * sunTerm);
        gl_FragColor = vec4(uColor * (1.1 + 0.6 * sunTerm), intensity * 0.85);
      }
    `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.FrontSide,
  });
}

export class SpaceEnvironment {
  public readonly group = new THREE.Group();
  private readonly disposables: Array<{ dispose: () => void }> = [];
  private planetMesh: THREE.Mesh | null = null;
  private cloudMesh: THREE.Mesh | null = null;
  private envRenderTarget: THREE.WebGLRenderTarget | null = null;
  private attachedScene: THREE.Scene | null = null;

  constructor() {
    this.group.name = 'space_environment';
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

    // 1. Seeded Nebula Skybox Sphere
    const skyTex = createNebulaSkyboxTexture(setup.nebulaSeed, quality);
    const skyGeo = new THREE.SphereGeometry(2200, 32, 24);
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

    // 2. Multi-Depth Parallax Starfields (THREE.Points)
    const starSprite = createStarSpriteTexture();
    this.disposables.push(starSprite);

    const nearCount = quality === 'low' ? 750 : quality === 'medium' ? 1400 : 2200;
    const farCount = quality === 'low' ? 900 : quality === 'medium' ? 1700 : 2800;

    this.group.add(this.createStarLayer(rng, nearCount, 580, 1220, 4.2, starSprite));
    this.group.add(this.createStarLayer(rng, farCount, 1250, 1900, 2.7, starSprite));

    // 3. Key Star Direction & Dramatic Lighting Rig
    const sunAzimuth = rng.range(0.55, 1.35) * (rng.chance(0.5) ? 1 : -1);
    const sunDir = new THREE.Vector3(
      Math.cos(sunAzimuth),
      rng.range(0.28, 0.52),
      Math.sin(sunAzimuth),
    ).normalize();

    const keyLight = new THREE.DirectionalLight(0xfff4e0, 3.15);
    keyLight.position.copy(sunDir).multiplyScalar(420);
    if (quality === 'ultra') {
      keyLight.castShadow = true;
      keyLight.shadow.mapSize.set(2048, 2048);
      keyLight.shadow.camera.near = 60;
      keyLight.shadow.camera.far = 960;
      keyLight.shadow.camera.left = -260;
      keyLight.shadow.camera.right = 260;
      keyLight.shadow.camera.top = 190;
      keyLight.shadow.camera.bottom = -190;
      keyLight.shadow.bias = -0.0004;
      keyLight.shadow.normalBias = 0.045;
    }
    this.group.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x7cc4ff, 1.35);
    rimLight.position.copy(sunDir).multiplyScalar(-750);
    rimLight.position.y = -240;
    this.group.add(rimLight);

    const fillLight = new THREE.DirectionalLight(0xffb470, 0.52);
    fillLight.position.set(-sunDir.z * 500, 180, sunDir.x * 500);
    this.group.add(fillLight);

    const hemiLight = new THREE.HemisphereLight(0x9ac5f4, 0x131b2b, 0.65);
    this.group.add(hemiLight);

    // Distant Star Flare Sprite
    const flareTex = createSunFlareTexture();
    const flareMat = new THREE.SpriteMaterial({
      map: flareTex,
      color: 0xfff3dc,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const flareSprite = new THREE.Sprite(flareMat);
    flareSprite.position.copy(sunDir).multiplyScalar(1750);
    flareSprite.scale.set(420, 420, 1);
    this.group.add(flareSprite);
    this.disposables.push(flareTex, flareMat);

    // 4. Dramatic 3D Planet Off to One Side of the Battle Arena
    const planetSide = rng.chance(0.5) ? 1 : -1;
    const planetPos = new THREE.Vector3(
      planetSide * rng.range(160, 290),
      rng.range(-155, -80),
      -rng.range(520, 660),
    );
    const planetRadius = rng.range(165, 210);

    const planetGroup = new THREE.Group();
    planetGroup.position.copy(planetPos);
    planetGroup.rotation.z = rng.range(-0.35, 0.35);

    const { surfaceTex, cloudTex } = createPlanetSurfaceTexture(setup.planetColor, setup.nebulaSeed);
    const planetGeo = new THREE.SphereGeometry(planetRadius, 48, 36);
    const planetMat = new THREE.MeshStandardMaterial({
      map: surfaceTex,
      roughness: 0.82,
      metalness: 0.08,
    });
    this.planetMesh = new THREE.Mesh(planetGeo, planetMat);
    this.planetMesh.name = 'arena_planet';
    planetGroup.add(this.planetMesh);
    this.disposables.push(surfaceTex, planetGeo, planetMat);

    const cloudGeo = new THREE.SphereGeometry(planetRadius * 1.014, 40, 30);
    const cloudMat = new THREE.MeshStandardMaterial({
      map: cloudTex,
      transparent: true,
      opacity: 0.72,
      roughness: 0.9,
      metalness: 0,
      depthWrite: false,
    });
    this.cloudMesh = new THREE.Mesh(cloudGeo, cloudMat);
    planetGroup.add(this.cloudMesh);
    this.disposables.push(cloudTex, cloudGeo, cloudMat);

    // Atmospheric Fresnel Rim Shader Shell
    const atmoGeo = new THREE.SphereGeometry(planetRadius * 1.055, 40, 30);
    const atmoMat = createAtmosphereMaterial(setup.planetColor, sunDir);
    const atmoMesh = new THREE.Mesh(atmoGeo, atmoMat);
    planetGroup.add(atmoMesh);
    this.disposables.push(atmoGeo, atmoMat);

    // Optional Subtle Planetary Ring (~60% chance)
    if (rng.chance(0.6)) {
      const innerR = planetRadius * 1.32;
      const outerR = planetRadius * 2.08;
      const ringGeo = new THREE.RingGeometry(innerR, outerR, 72, 1);
      // Remap UVs radially so 1D radial texture wraps cleanly around the ring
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
      const ringMat = new THREE.MeshBasicMaterial({
        map: ringTex,
        transparent: true,
        opacity: 0.72,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const ringMesh = new THREE.Mesh(ringGeo, ringMat);
      ringMesh.rotation.x = Math.PI * 0.44;
      ringMesh.rotation.y = rng.range(-0.22, 0.22);
      planetGroup.add(ringMesh);
      this.disposables.push(ringGeo, ringTex, ringMat);
    }

    this.group.add(planetGroup);
    scene.add(this.group);

    // 5. True HDR Procedural Space IBL (PMREMGenerator) for movie-grade metallic specular highlights
    try {
      const pmrem = new THREE.PMREMGenerator(renderer);
      const envScene = new THREE.Scene();
      const envDisposables: Array<{ dispose: () => void }> = [];

      const envSphereGeo = new THREE.SphereGeometry(24, 20, 14);
      const envSphereMat = new THREE.MeshBasicMaterial({ map: skyTex, side: THREE.BackSide });
      envScene.add(new THREE.Mesh(envSphereGeo, envSphereMat));
      envDisposables.push(envSphereGeo, envSphereMat);

      // High-dynamic-range key star disk (>1.0 luminance creates sharp metallic edge glints)
      const hdrSunCol = new THREE.Color().setRGB(16.0, 13.8, 10.5);
      const envSunGeo = new THREE.SphereGeometry(2.8, 12, 12);
      const envSunMat = new THREE.MeshBasicMaterial({ color: hdrSunCol, toneMapped: false });
      const envSun = new THREE.Mesh(envSunGeo, envSunMat);
      envSun.position.copy(sunDir).multiplyScalar(16);
      envScene.add(envSun);
      envDisposables.push(envSunGeo, envSunMat);

      // Colored HDR nebula bounce panels for rich rim reflections on shadowed hull armor
      const coolBounceGeo = new THREE.PlaneGeometry(18, 12);
      const coolBounceMat = new THREE.MeshBasicMaterial({
        color: new THREE.Color().setRGB(0.85, 1.55, 2.75),
        side: THREE.DoubleSide,
        toneMapped: false,
      });
      const coolBounce = new THREE.Mesh(coolBounceGeo, coolBounceMat);
      coolBounce.position.copy(sunDir).multiplyScalar(-15);
      coolBounce.lookAt(0, 0, 0);
      envScene.add(coolBounce);
      envDisposables.push(coolBounceGeo, coolBounceMat);

      const warmBounceGeo = new THREE.PlaneGeometry(14, 9);
      const warmBounceMat = new THREE.MeshBasicMaterial({
        color: new THREE.Color().setRGB(2.1, 1.15, 0.55),
        side: THREE.DoubleSide,
        toneMapped: false,
      });
      const warmBounce = new THREE.Mesh(warmBounceGeo, warmBounceMat);
      warmBounce.position.set(-sunDir.z * 14, -5, sunDir.x * 14);
      warmBounce.lookAt(0, 0, 0);
      envScene.add(warmBounce);
      envDisposables.push(warmBounceGeo, warmBounceMat);

      this.envRenderTarget = pmrem.fromScene(envScene, 0.025);
      scene.environment = this.envRenderTarget.texture;
      scene.environmentIntensity = 0.95;

      for (const d of envDisposables) d.dispose();
      pmrem.dispose();
    } catch {
      // Software WebGL fallback: lighting rig still illuminates PBR materials cleanly
      scene.environment = null;
    }
  }

  private createStarLayer(
    rng: Mulberry32,
    count: number,
    minRadius: number,
    maxRadius: number,
    size: number,
    sprite: THREE.Texture,
  ): THREE.Points {
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const spectral = [
      new THREE.Color('#ffffff'),
      new THREE.Color('#cde6ff'),
      new THREE.Color('#fff2d6'),
      new THREE.Color('#9ec5ff'),
      new THREE.Color('#ffd9a0'),
    ];

    for (let i = 0; i < count; i++) {
      // Uniform spherical shell distribution
      const u = rng.range(-1, 1);
      const theta = rng.range(0, Math.PI * 2);
      const sqrtTerm = Math.sqrt(Math.max(0, 1 - u * u));
      const r = rng.range(minRadius, maxRadius);

      positions[i * 3] = r * sqrtTerm * Math.cos(theta);
      positions[i * 3 + 1] = r * u;
      positions[i * 3 + 2] = r * sqrtTerm * Math.sin(theta);

      const c = rng.pick(spectral);
      const brightness = rng.range(0.55, 1.0);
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
      vertexColors: true,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      sizeAttenuation: true,
    });

    this.disposables.push(geo, mat);
    return new THREE.Points(geo, mat);
  }

  public update(timeSec: number): void {
    if (this.planetMesh) {
      this.planetMesh.rotation.y = timeSec * 0.006;
    }
    if (this.cloudMesh) {
      this.cloudMesh.rotation.y = timeSec * 0.0095;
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
  }
}
