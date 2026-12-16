import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { FACTIONS, HULLS } from '../core/data/catalog';
import { BattleSide, FactionId, HullId, SpecialId, SubsystemId, WeaponId } from '../core/types';
import {
  createFactionPbrTextures,
  createHexShieldMaterial,
  createHullBreachDecalMaterial,
  createThrusterPlumeMaterial,
  FactionPbrTextures,
} from './ProceduralTextureFactory';

export type ShipModelKind = HullId | 'drone';

export interface ShipMaterialSet {
  primary: THREE.MeshStandardMaterial;
  secondary: THREE.MeshStandardMaterial;
  emissive: THREE.MeshStandardMaterial;
  cloaked: THREE.MeshStandardMaterial;
  hacked: THREE.MeshStandardMaterial;
  charred: THREE.MeshStandardMaterial;
  moltenBreakup: THREE.MeshStandardMaterial;
  shield: THREE.MeshBasicMaterial;
}

export interface ShipGeometryBundle {
  /** Merged single geometry with 3 material groups: [0]=primary, [1]=secondary, [2]=emissive */
  mergedInstanced: THREE.BufferGeometry;
  primary: THREE.BufferGeometry;
  secondary: THREE.BufferGeometry;
  emissive: THREE.BufferGeometry;
  /** 4 pre-split structural hulk chunks [bow, aft, port, starboard] for capital breakup animations */
  breakupChunks: THREE.BufferGeometry[];
  boundingRadius: number;
  halfExtents: THREE.Vector3;
}

export interface SubsystemVisualModule {
  id: SubsystemId;
  group: THREE.Group;
  meshes: THREE.Mesh[];
  emissiveMeshes: THREE.Mesh[];
  localAnchor: THREE.Vector3;
  state: 'intact' | 'damaged' | 'destroyed';
}

export interface BreachDecalSlot {
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
  active: boolean;
  hitTime: number;
  localPos: THREE.Vector3;
  localNormal: THREE.Vector3;
}

export interface HeroShipRig {
  group: THREE.Group;
  hullGroup: THREE.Group;
  primaryMesh: THREE.Mesh;
  secondaryMesh: THREE.Mesh;
  emissiveMesh: THREE.Mesh;
  shieldMesh: THREE.Mesh;
  shieldMaterial: THREE.ShaderMaterial;
  thrusterPlumes: Array<{ mesh: THREE.Mesh; material: THREE.ShaderMaterial; baseScaleZ: number }>;
  turretPivots: THREE.Group[];
  muzzleLocalPositions: THREE.Vector3[];
  subsystems: Record<SubsystemId, SubsystemVisualModule>;
  breachDecals: BreachDecalSlot[];
  breakupGroup: THREE.Group;
  breakupMeshes: Array<{
    mesh: THREE.Mesh;
    driftDir: THREE.Vector3;
    rotAxis: THREE.Vector3;
    rotSpeed: number;
  }>;
  halfExtents: THREE.Vector3;
  disposables: Array<{ dispose: () => void }>;
}

interface PartCollector {
  primary: THREE.BufferGeometry[];
  secondary: THREE.BufferGeometry[];
  emissive: THREE.BufferGeometry[];
}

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
  // Remove any extra attributes that could break mergeGeometries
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
    const fallback = normalizeGeometry(new THREE.BoxGeometry(0.01, 0.01, 0.01));
    return fallback;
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
    bevelSize: bevel * 0.85,
    bevelSegments: 2,
    steps: 1,
  });
  geo.center();
  return geo;
}

/**
 * Generates seamless uniform world-space triplanar/box-projected UVs so procedural PBR
 * hull plating, rivets, normal maps, and deck windows never stretch across bevels.
 */
function applyBoxProjectedUVs(geo: THREE.BufferGeometry, tileSize: number): void {
  const pos = geo.getAttribute('position');
  const norm = geo.getAttribute('normal');
  if (!pos || !norm) return;
  const invTile = 1 / Math.max(0.25, tileSize);
  const uvs = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const ax = Math.abs(norm.getX(i));
    const ay = Math.abs(norm.getY(i));
    const az = Math.abs(norm.getZ(i));
    if (ax >= ay && ax >= az) {
      uvs[i * 2] = z * invTile;
      uvs[i * 2 + 1] = y * invTile;
    } else if (ay >= az) {
      uvs[i * 2] = x * invTile;
      uvs[i * 2 + 1] = z * invTile;
    } else {
      uvs[i * 2] = x * invTile;
      uvs[i * 2 + 1] = y * invTile;
    }
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
}

/**
 * Splits a merged non-indexed hull geometry into 4 structural chunks (bow, aft, port, starboard)
 * for dramatic multi-piece capital ship breakup explosions.
 */
function sliceHullIntoChunks(geo: THREE.BufferGeometry): THREE.BufferGeometry[] {
  const pos = geo.getAttribute('position');
  const norm = geo.getAttribute('normal');
  const uv = geo.getAttribute('uv');
  const bucketsPos: number[][] = [[], [], [], []];
  const bucketsNorm: number[][] = [[], [], [], []];
  const bucketsUv: number[][] = [[], [], [], []];

  const triCount = Math.floor(pos.count / 3);
  for (let t = 0; t < triCount; t++) {
    const i0 = t * 3;
    const i1 = i0 + 1;
    const i2 = i0 + 2;
    const cx = (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3;
    const cz = (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3;

    let bIdx: number;
    if (Math.abs(cz) >= Math.abs(cx)) {
      bIdx = cz >= 0 ? 0 : 1; // bow : aft
    } else {
      bIdx = cx < 0 ? 2 : 3; // port : starboard
    }

    const bp = bucketsPos[bIdx];
    const bn = bucketsNorm[bIdx];
    const bu = bucketsUv[bIdx];
    for (const vi of [i0, i1, i2]) {
      bp.push(pos.getX(vi), pos.getY(vi), pos.getZ(vi));
      bn.push(norm.getX(vi), norm.getY(vi), norm.getZ(vi));
      bu.push(uv ? uv.getX(vi) : 0, uv ? uv.getY(vi) : 0);
    }
  }

  return bucketsPos.map((bp, idx) => {
    const chunk = new THREE.BufferGeometry();
    if (bp.length === 0) {
      return normalizeGeometry(new THREE.OctahedronGeometry(0.4, 1));
    }
    chunk.setAttribute('position', new THREE.Float32BufferAttribute(bp, 3));
    chunk.setAttribute('normal', new THREE.Float32BufferAttribute(bucketsNorm[idx], 3));
    chunk.setAttribute('uv', new THREE.Float32BufferAttribute(bucketsUv[idx], 2));
    chunk.computeBoundingSphere();
    return chunk;
  });
}

/**
 * Adds high-polygon architectural superstructure greebles, layered armor ribs, bridge towers,
 * thruster cowlings, sensor arrays, and recessed hangar/reactor strips scaled to hull class.
 */
function enrichShipDetail(c: PartCollector, faction: FactionId, kind: ShipModelKind): void {
  if (kind === 'drone') return;

  const isHeavy = kind === 'cruiser' || kind === 'artillery';
  const isCapital = kind === 'battleship' || kind === 'dreadnaught' || kind === 'factory';
  const isGunship = kind === 'gunship';

  if (kind === 'striker') {
    // Sleek cockpit frame, dorsal intake spine & micro wingtip emitters
    addPart(c.secondary, new THREE.CylinderGeometry(0.24, 0.34, 1.35, 14), [0, 0.22, -0.15], [Math.PI / 2, 0, 0]);
    addMirrored(c.primary, () => new THREE.CylinderGeometry(0.14, 0.2, 0.65, 12), [0.38, 0, -1.2], [Math.PI / 2, 0, 0]);
    return;
  }

  // Estimate current hull bounds so greebles sit snugly on actual hull silhouettes
  const temp = mergeBucket(c.primary.map((g) => g.clone()));
  temp.computeBoundingBox();
  const box = temp.boundingBox ?? new THREE.Box3(new THREE.Vector3(-2, -1, -3), new THREE.Vector3(2, 1, 3));
  const size = new THREE.Vector3();
  box.getSize(size);
  const center = new THREE.Vector3();
  box.getCenter(center);
  temp.dispose();

  const hw = Math.max(0.8, size.x * 0.5);
  const hh = Math.max(0.5, size.y * 0.5);
  const hl = Math.max(1.5, size.z * 0.5);

  const ribCount = isCapital ? 7 : isHeavy ? 5 : isGunship ? 3 : 2;
  const segs = isCapital ? 20 : 14;

  // 1. Layered structural armor ribs & deck bulkheads along hull spine
  for (let i = 0; i < ribCount; i++) {
    const t = ribCount > 1 ? i / (ribCount - 1) : 0.5;
    const z = center.z + (t - 0.5) * hl * 1.25;
    const taper = 1.0 - Math.abs(t - 0.45) * 0.55;
    const ribW = hw * (faction === 'ironclad' ? 0.82 : 0.62) * taper;
    const ribH = hh * 0.24;
    const ribD = hl * 0.085;

    if (faction === 'vaelori') {
      // Curved golden rib arches + recessed cyan conduit strip
      addPart(
        c.primary,
        new THREE.TorusGeometry(Math.max(0.35, ribW * 0.52), Math.max(0.08, ribH * 0.34), 8, segs, Math.PI),
        [0, center.y + hh * 0.16, z],
        [0, 0, 0],
        [1.0, 0.62, 1.0],
      );
      if (i % 2 === 0) {
        addPart(
          c.emissive,
          new THREE.BoxGeometry(ribW * 0.72, Math.max(0.05, ribH * 0.2), ribD * 0.35),
          [0, center.y + hh * 0.46, z],
        );
      }
    } else if (faction === 'ironclad') {
      // Heavy chamfered naval armor ribs + lateral heat-sink fins
      addPart(
        c.secondary,
        new THREE.BoxGeometry(ribW * 1.12, ribH * 1.15, ribD * 1.3),
        [0, center.y + hh * 0.38, z],
      );
      addMirrored(
        c.primary,
        () => new THREE.BoxGeometry(ribD * 0.9, ribH * 1.65, ribD * 1.1),
        [ribW * 0.58, center.y + hh * 0.05, z],
        [0, 0, 0.24],
      );
      if (isCapital && i % 2 === 1) {
        addMirrored(
          c.emissive,
          () => new THREE.BoxGeometry(ribD * 0.22, ribH * 0.32, ribD * 0.7),
          [ribW * 0.66, center.y + hh * 0.12, z],
        );
      }
    } else {
      // Klyx chitinous dorsal spine plates + bioluminescent nodes
      addPart(
        c.primary,
        new THREE.ConeGeometry(Math.max(0.28, ribW * 0.34), Math.max(0.35, hh * 0.65), 6),
        [0, center.y + hh * 0.52, z],
        [-0.32, 0, 0],
      );
      addMirrored(
        c.secondary,
        () => new THREE.OctahedronGeometry(Math.max(0.2, ribD * 0.85), 1),
        [ribW * 0.55, center.y + hh * 0.15, z],
      );
      if (i % 2 === 0) {
        addMirrored(
          c.emissive,
          () => new THREE.SphereGeometry(Math.max(0.1, ribD * 0.34), 10, 8),
          [ribW * 0.62, center.y + hh * 0.22, z],
        );
      }
    }
  }

  // 2. Sculpted Multi-Tier Command Bridge Tower & Sensor Arrays (Cruisers, Capitals)
  if (isHeavy || isCapital) {
    const bz = center.z - hl * 0.18;
    const by = center.y + hh * 0.62;
    const bScale = isCapital ? 1.0 : 0.68;

    // Lower bridge citadel
    addPart(
      c.secondary,
      new THREE.CylinderGeometry(hw * 0.16 * bScale, hw * 0.28 * bScale, hh * 0.55 * bScale, faction === 'ironclad' ? 8 : 16),
      [0, by, bz],
    );
    // Upper armored command deck
    addPart(
      c.primary,
      new THREE.BoxGeometry(hw * 0.42 * bScale, hh * 0.24 * bScale, hl * 0.14 * bScale),
      [0, by + hh * 0.32 * bScale, bz + hl * 0.02],
    );
    // Illuminated bridge visor strip
    addPart(
      c.emissive,
      new THREE.BoxGeometry(hw * 0.34 * bScale, hh * 0.08 * bScale, hl * 0.05 * bScale),
      [0, by + hh * 0.32 * bScale, bz + hl * 0.095 * bScale],
    );
    // Twin comms / fire-control sensor masts
    addMirrored(
      c.secondary,
      () => new THREE.CylinderGeometry(0.04 * bScale, 0.1 * bScale, hh * 0.72 * bScale, 8),
      [hw * 0.14 * bScale, by + hh * 0.62 * bScale, bz - hl * 0.02],
    );
    // Top radar / tachyon dish
    addPart(
      c.primary,
      new THREE.TorusGeometry(hw * 0.1 * bScale, 0.045 * bScale, 8, 16),
      [0, by + hh * 0.74 * bScale, bz - hl * 0.03],
      [Math.PI * 0.35, 0, 0],
    );
  }

  // 3. Sculpted Aft Engine Cowling Bells (High-segment Lathe-style thruster nozzles)
  const nozzleCount = isCapital ? 3 : isHeavy ? 2 : 1;
  const nozzleR = Math.max(0.28, Math.min(hw, hh) * (isCapital ? 0.32 : 0.38));
  const aftZ = box.min.z + hl * 0.06;
  const profile = [
    new THREE.Vector2(nozzleR * 0.58, 0),
    new THREE.Vector2(nozzleR * 0.96, nozzleR * 0.55),
    new THREE.Vector2(nozzleR * 0.85, nozzleR * 1.15),
    new THREE.Vector2(nozzleR * 1.04, nozzleR * 1.35),
    new THREE.Vector2(nozzleR * 0.76, nozzleR * 1.35),
  ];

  const makeNozzle = (nx: number, ny: number, scale = 1) => {
    const bell = new THREE.LatheGeometry(profile, segs);
    bell.rotateX(-Math.PI / 2);
    addPart(c.secondary, bell, [nx, ny, aftZ], undefined, [scale, scale, scale]);
    addPart(
      c.emissive,
      new THREE.CylinderGeometry(nozzleR * 0.62 * scale, nozzleR * 0.42 * scale, nozzleR * 0.4 * scale, segs),
      [nx, ny, aftZ - nozzleR * 0.35 * scale],
      [Math.PI / 2, 0, 0],
    );
  };

  if (nozzleCount === 1) {
    makeNozzle(0, center.y, 1.0);
  } else if (nozzleCount === 2) {
    makeNozzle(hw * 0.38, center.y, 0.92);
    makeNozzle(-hw * 0.38, center.y, 0.92);
  } else {
    makeNozzle(0, center.y + hh * 0.08, 1.08);
    makeNozzle(hw * 0.44, center.y - hh * 0.06, 0.86);
    makeNozzle(-hw * 0.44, center.y - hh * 0.06, 0.86);
  }

  // 4. Lateral Hangar / Venting Bays & Armor Plating Details on Capitals
  if (isCapital) {
    for (const sideSign of [-1, 1]) {
      // Recessed glowing hangar bay frame
      addPart(
        c.secondary,
        new THREE.BoxGeometry(hw * 0.16, hh * 0.32, hl * 0.34),
        [sideSign * hw * 0.68, center.y - hh * 0.1, center.z + hl * 0.06],
      );
      addPart(
        c.emissive,
        new THREE.BoxGeometry(hw * 0.06, hh * 0.16, hl * 0.24),
        [sideSign * hw * 0.75, center.y - hh * 0.1, center.z + hl * 0.06],
      );
    }
  }
}

/**
 * Procedurally constructs distinct silhouettes for all 3 factions x (7 hulls + drone).
 * All models face +Z (nose forward), +Y dorsal, +/-X wingspan.
 */
function buildShipParts(faction: FactionId, kind: ShipModelKind): PartCollector {
  const c: PartCollector = { primary: [], secondary: [], emissive: [] };

  if (faction === 'vaelori') {
    buildVaeloriShip(c, kind);
  } else if (faction === 'ironclad') {
    buildIroncladShip(c, kind);
  } else {
    buildKlyxShip(c, kind);
  }

  enrichShipDetail(c, faction, kind);
  return c;
}

function buildVaeloriShip(c: PartCollector, kind: ShipModelKind): void {
  switch (kind) {
    case 'drone': {
      // Sleek golden dart with glowing cyan crystal core
      addPart(c.primary, new THREE.ConeGeometry(0.32, 1.45, 4), [0, 0, 0.15], [Math.PI / 2, Math.PI / 4, 0]);
      addMirrored(
        c.secondary,
        () => new THREE.BoxGeometry(0.55, 0.08, 0.72),
        [0.42, 0, -0.22],
        [0, -0.38, -0.14],
      );
      addPart(c.emissive, new THREE.OctahedronGeometry(0.2, 0), [0, 0.05, -0.22]);
      addPart(c.emissive, new THREE.ConeGeometry(0.16, 0.45, 6), [0, 0, -0.68], [-Math.PI / 2, 0, 0]);
      break;
    }

    case 'striker': {
      // Swept crescent starfighter with needle prow and twin cyan wing arcs
      addPart(c.primary, new THREE.ConeGeometry(0.55, 3.3, 6), [0, 0, 0.55], [Math.PI / 2, 0, 0]);
      addPart(c.secondary, new THREE.CylinderGeometry(0.45, 0.62, 1.5, 6), [0, 0.06, -0.55], [Math.PI / 2, 0, 0]);
      // Swept forward crescent blades
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, -0.8],
              [1.95, 0.7],
              [1.75, 1.25],
              [0.35, 0.45],
              [0, 0.1],
            ],
            0.14,
            0.03,
          ),
        [1.05, 0, 0.05],
        [Math.PI / 2, 0, 0],
      );
      addMirrored(
        c.secondary,
        () => new THREE.BoxGeometry(0.22, 0.35, 1.55),
        [0.82, 0.08, -0.25],
        [0, 0.12, 0],
      );
      // Canopy + engine glow + cyan wing inlays
      addPart(c.emissive, new THREE.OctahedronGeometry(0.32, 0), [0, 0.28, 0.15], [0, 0, 0], [0.75, 0.55, 1.8]);
      addMirrored(c.emissive, () => new THREE.BoxGeometry(0.08, 0.1, 1.3), [1.35, 0.04, 0.25], [0, -0.45, 0]);
      addMirrored(c.emissive, () => new THREE.CylinderGeometry(0.16, 0.24, 0.42, 8), [0.36, 0, -1.45], [Math.PI / 2, 0, 0]);
      break;
    }

    case 'gunship': {
      // Twin-hull catamaran corvette with central cyan arc emitter
      addMirrored(c.primary, () => new THREE.ConeGeometry(0.68, 4.6, 6), [1.25, 0, 0.85], [Math.PI / 2, 0, 0]);
      addMirrored(c.secondary, () => new THREE.BoxGeometry(0.95, 0.62, 2.9), [1.25, 0.05, -0.85]);
      // Central ivory bridge bridge-wing
      addPart(c.secondary, new THREE.BoxGeometry(2.6, 0.45, 1.9), [0, 0.15, -0.4]);
      addPart(c.primary, new THREE.ConeGeometry(0.7, 2.2, 5), [0, 0.38, 0.45], [Math.PI / 2, 0, 0]);
      // Swept outer fins
      addMirrored(
        c.primary,
        () => new THREE.BoxGeometry(1.55, 0.16, 1.75),
        [2.3, 0.18, -0.8],
        [0, -0.35, 0.22],
      );
      // Central cyan focus ring & core
      addPart(c.emissive, new THREE.TorusGeometry(0.62, 0.11, 8, 18), [0, 0.05, 1.15]);
      addPart(c.emissive, new THREE.OctahedronGeometry(0.45, 1), [0, 0.08, 0.9]);
      addMirrored(c.emissive, () => new THREE.CylinderGeometry(0.32, 0.42, 0.55, 8), [1.25, 0, -2.45], [Math.PI / 2, 0, 0]);
      break;
    }

    case 'cruiser': {
      // Gilded spear-hull with curved wing arcs, dorsal spire & glowing keel crystal
      addPart(c.primary, new THREE.ConeGeometry(1.55, 8.8, 6), [0, 0, 2.0], [Math.PI / 2, 0, 0]);
      addPart(c.secondary, new THREE.CylinderGeometry(1.35, 1.75, 5.2, 6), [0, 0.12, -2.1], [Math.PI / 2, 0, 0]);
      // Graceful curved flank nacelles
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, -2.5],
              [3.2, -0.6],
              [3.6, 1.8],
              [2.6, 2.6],
              [1.2, 0.5],
              [0, 0.8],
            ],
            0.35,
            0.06,
          ),
        [2.35, 0, -0.75],
        [Math.PI / 2, 0, 0],
      );
      // Dorsal gilded cathedral spire
      addPart(c.secondary, new THREE.ConeGeometry(0.85, 3.0, 5), [0, 1.55, -1.6], [-0.25, 0, 0]);
      addPart(c.primary, new THREE.BoxGeometry(0.35, 1.8, 3.8), [0, 0.95, -1.2]);
      // Glowing keel crystal + wing strips + engine triad
      addPart(c.emissive, new THREE.OctahedronGeometry(0.85, 0), [0, -0.45, 0.65], [0, 0, 0], [0.7, 0.6, 2.2]);
      addPart(c.emissive, new THREE.TorusGeometry(1.55, 0.14, 8, 22), [0, 0.1, -1.55]);
      addMirrored(c.emissive, () => new THREE.BoxGeometry(0.18, 0.22, 3.4), [2.5, 0.1, -0.6], [0, -0.18, 0]);
      addPart(c.emissive, new THREE.CylinderGeometry(0.62, 0.85, 0.8, 10), [0, 0, -4.95], [Math.PI / 2, 0, 0]);
      addMirrored(c.emissive, () => new THREE.CylinderGeometry(0.38, 0.5, 0.7, 8), [1.3, 0, -4.75], [Math.PI / 2, 0, 0]);
      break;
    }

    case 'artillery': {
      // Ultra-long tuning-fork lance spire with floating concentric accelerator rings
      addMirrored(c.primary, () => new THREE.BoxGeometry(0.62, 0.72, 10.6), [1.1, 0, 1.2]);
      addMirrored(c.secondary, () => new THREE.ConeGeometry(0.48, 3.0, 4), [1.1, 0, 7.6], [Math.PI / 2, Math.PI / 4, 0]);
      // Rear generator hull
      addPart(c.secondary, new THREE.CylinderGeometry(1.55, 1.9, 4.4, 8), [0, 0, -3.4], [Math.PI / 2, 0, 0]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(2.6, 0.24, 2.8), [2.3, 0.2, -3.5], [0, -0.3, 0.18]);
      // Three glowing concentric accelerator rings around central plasma spine
      addPart(c.emissive, new THREE.CylinderGeometry(0.24, 0.24, 10.2, 8), [0, 0, 1.6], [Math.PI / 2, 0, 0]);
      addPart(c.emissive, new THREE.TorusGeometry(1.15, 0.14, 8, 20), [0, 0, 4.6]);
      addPart(c.emissive, new THREE.TorusGeometry(1.32, 0.15, 8, 20), [0, 0, 1.6]);
      addPart(c.emissive, new THREE.TorusGeometry(1.48, 0.16, 8, 20), [0, 0, -1.2]);
      addPart(c.emissive, new THREE.CylinderGeometry(0.75, 1.05, 0.9, 10), [0, 0, -5.85], [Math.PI / 2, 0, 0]);
      break;
    }

    case 'battleship': {
      // Majestic multi-tiered cathedral vessel with triple swept crescent wings & dual prows
      addPart(c.secondary, new THREE.CylinderGeometry(2.2, 2.9, 11.2, 8), [0, 0, -1.4], [Math.PI / 2, 0, 0]);
      addMirrored(c.primary, () => new THREE.ConeGeometry(1.4, 9.2, 6), [1.65, 0, 5.2], [Math.PI / 2, 0, 0]);
      addPart(c.primary, new THREE.BoxGeometry(3.4, 1.4, 8.0), [0, 0.35, 0.8]);
      // Swept crescent main wings
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, -4.5],
              [5.8, -1.6],
              [6.4, 2.4],
              [4.9, 4.2],
              [2.6, 1.2],
              [0, 1.6],
            ],
            0.55,
            0.09,
          ),
        [4.1, 0, -0.8],
        [Math.PI / 2, 0, 0],
      );
      // Secondary dorsal & ventral stabilizer fins
      addMirrored(c.secondary, () => new THREE.BoxGeometry(3.8, 0.3, 4.2), [3.6, 1.4, -3.2], [0, -0.25, 0.32]);
      // Dorsal citadel spire
      addPart(c.secondary, new THREE.ConeGeometry(1.5, 5.2, 6), [0, 2.8, -2.2], [-0.18, 0, 0]);
      addPart(c.primary, new THREE.BoxGeometry(1.2, 2.4, 5.6), [0, 1.75, -1.8]);
      // Glowing cyan singularity core, halo ring, forward conduits & engines
      addPart(c.emissive, new THREE.OctahedronGeometry(1.55, 1), [0, 0.15, 3.6]);
      addPart(c.emissive, new THREE.TorusGeometry(2.6, 0.22, 10, 24), [0, 0.25, 1.8]);
      addMirrored(c.emissive, () => new THREE.BoxGeometry(0.3, 0.32, 6.8), [4.5, 0.2, -0.6], [0, -0.15, 0]);
      addPart(c.emissive, new THREE.CylinderGeometry(1.1, 1.4, 1.2, 12), [0, 0, -7.4], [Math.PI / 2, 0, 0]);
      addMirrored(c.emissive, () => new THREE.CylinderGeometry(0.68, 0.9, 1.1, 10), [2.3, 0, -7.0], [Math.PI / 2, 0, 0]);
      break;
    }

    case 'dreadnaught': {
      // Awe-inspiring Vaelori Solar Titan: gilded twin-prow monolith + concentric floating halo rings
      addPart(c.secondary, new THREE.CylinderGeometry(3.2, 4.3, 17.0, 8), [0, 0, -2.5], [Math.PI / 2, 0, 0]);
      addMirrored(c.primary, () => new THREE.ConeGeometry(2.2, 14.5, 6), [2.75, 0, 8.0], [Math.PI / 2, 0, 0]);
      addMirrored(c.secondary, () => new THREE.BoxGeometry(1.9, 2.2, 11.5), [2.7, 0.15, 1.5]);
      // Giant swept solar-sail wings
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, -6.5],
              [9.4, -2.5],
              [10.2, 3.4],
              [7.8, 6.2],
              [4.2, 1.8],
              [0, 2.4],
            ],
            0.85,
            0.14,
          ),
        [6.4, 0, -1.2],
        [Math.PI / 2, 0, 0],
      );
      // Upper & lower sweeping vane arcs
      addMirrored(c.secondary, () => new THREE.BoxGeometry(7.2, 0.48, 6.2), [5.8, 2.5, -4.5], [0, -0.22, 0.34]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(5.6, 0.42, 4.8), [4.9, -2.1, -4.0], [0, -0.22, -0.3]);
      // Towering golden command cathedral spire
      addPart(c.primary, new THREE.ConeGeometry(2.1, 8.2, 6), [0, 4.6, -4.0], [-0.15, 0, 0]);
      addPart(c.secondary, new THREE.BoxGeometry(2.4, 3.4, 8.8), [0, 2.6, -3.0]);
      // Concentric halo rings + incandescent cyan singularity core
      addPart(c.emissive, new THREE.IcosahedronGeometry(2.3, 1), [0, 0.2, 5.2]);
      addPart(c.primary, new THREE.TorusGeometry(4.9, 0.42, 10, 32), [0, 0.2, 4.2]);
      addPart(c.emissive, new THREE.TorusGeometry(4.1, 0.26, 10, 28), [0, 0.2, 4.2]);
      addPart(c.emissive, new THREE.TorusGeometry(5.8, 0.24, 10, 32), [0, 0.2, -1.5], [0.22, 0, 0]);
      addMirrored(c.emissive, () => new THREE.BoxGeometry(0.42, 0.45, 11.2), [6.8, 0.35, -0.8], [0, -0.14, 0]);
      // Massive engine triad
      addPart(c.emissive, new THREE.CylinderGeometry(1.75, 2.25, 1.8, 12), [0, 0, -11.6], [Math.PI / 2, 0, 0]);
      addMirrored(c.emissive, () => new THREE.CylinderGeometry(1.15, 1.5, 1.6, 10), [3.6, 0, -11.0], [Math.PI / 2, 0, 0]);
      addMirrored(c.emissive, () => new THREE.CylinderGeometry(0.75, 1.0, 1.4, 10), [6.2, 0.4, -8.5], [Math.PI / 2, 0, 0]);
      break;
    }

    case 'factory': {
      // Gilded astral ring-carrier with central launch aperture
      addPart(c.primary, new THREE.TorusGeometry(5.6, 1.15, 10, 28), [0, 0, 0.5], [Math.PI / 2, 0, 0]);
      addPart(c.secondary, new THREE.TorusGeometry(4.2, 0.65, 8, 24), [0, 0.85, 0.5], [Math.PI / 2, 0, 0]);
      addPart(c.primary, new THREE.BoxGeometry(3.2, 1.8, 13.5), [0, 0, -0.5]);
      addMirrored(c.secondary, () => new THREE.ConeGeometry(1.3, 6.2, 6), [4.6, 0, 2.4], [Math.PI / 2, 0, 0]);
      addPart(c.emissive, new THREE.TorusGeometry(3.1, 0.3, 8, 24), [0, 0, 0.5], [Math.PI / 2, 0, 0]);
      addPart(c.emissive, new THREE.OctahedronGeometry(1.85, 1), [0, 0, 0.5]);
      addMirrored(c.emissive, () => new THREE.CylinderGeometry(0.85, 1.15, 1.4, 10), [2.4, 0, -7.4], [Math.PI / 2, 0, 0]);
      break;
    }
  }
}

function buildIroncladShip(c: PartCollector, kind: ShipModelKind): void {
  switch (kind) {
    case 'drone': {
      // Stubby armored micro-gun-pod with twin thrusters
      addPart(c.secondary, new THREE.BoxGeometry(0.65, 0.34, 1.15), [0, 0, 0]);
      addPart(c.primary, new THREE.BoxGeometry(1.05, 0.2, 0.55), [0, 0, -0.15]);
      addMirrored(c.primary, () => new THREE.CylinderGeometry(0.06, 0.06, 0.65, 6), [0.22, 0, 0.62], [Math.PI / 2, 0, 0]);
      addMirrored(c.emissive, () => new THREE.BoxGeometry(0.18, 0.16, 0.22), [0.22, 0, -0.65]);
      break;
    }

    case 'striker': {
      // Rugged angular twin-boom interceptor with cockpit & stub wings
      addPart(c.secondary, new THREE.BoxGeometry(0.95, 0.55, 2.85), [0, 0, 0.1]);
      addPart(c.primary, new THREE.BoxGeometry(1.25, 0.35, 1.45), [0, 0.18, -0.25]);
      // Forward armored wedge nose
      addPart(c.secondary, new THREE.CylinderGeometry(0.2, 0.65, 1.25, 4), [0, -0.02, 1.75], [Math.PI / 2, Math.PI / 4, 0]);
      // Angular stub wings + gun booms
      addMirrored(c.primary, () => new THREE.BoxGeometry(1.35, 0.18, 1.15), [1.15, -0.04, -0.2], [0, -0.22, -0.08]);
      addMirrored(c.secondary, () => new THREE.BoxGeometry(0.28, 0.36, 2.15), [1.65, 0, 0.25]);
      addMirrored(c.primary, () => new THREE.CylinderGeometry(0.08, 0.08, 1.0, 6), [1.65, 0, 1.45], [Math.PI / 2, 0, 0]);
      // Cockpit amber visor & twin thrusters
      addPart(c.emissive, new THREE.BoxGeometry(0.55, 0.22, 0.72), [0, 0.38, 0.35]);
      addMirrored(c.emissive, () => new THREE.CylinderGeometry(0.22, 0.28, 0.35, 8), [0.36, 0, -1.48], [Math.PI / 2, 0, 0]);
      break;
    }

    case 'gunship': {
      // Chunky armored flak corvette with quad turret sponsons & heavy nacelles
      addPart(c.secondary, new THREE.BoxGeometry(2.3, 1.15, 4.6), [0, 0, 0]);
      addPart(c.primary, new THREE.BoxGeometry(2.65, 0.65, 2.6), [0, 0.35, -0.35]);
      // Armored prow bumper
      addPart(c.primary, new THREE.BoxGeometry(2.0, 0.9, 1.05), [0, -0.05, 2.45]);
      // Side flak sponsons with twin barrels
      addMirrored(c.secondary, () => new THREE.BoxGeometry(1.15, 0.75, 2.65), [1.85, 0, -0.3]);
      addMirrored(c.primary, () => new THREE.CylinderGeometry(0.14, 0.16, 1.85, 6), [2.1, 0.16, 1.3], [Math.PI / 2, 0, 0]);
      addMirrored(c.primary, () => new THREE.CylinderGeometry(0.14, 0.16, 1.85, 6), [1.7, 0.16, 1.3], [Math.PI / 2, 0, 0]);
      // Dorsal bridge + glowing amber sensor slit & quad engines
      addPart(c.secondary, new THREE.BoxGeometry(1.15, 0.65, 1.35), [0, 0.92, -0.65]);
      addPart(c.emissive, new THREE.BoxGeometry(0.95, 0.22, 0.2), [0, 0.96, 0.08]);
      addMirrored(c.emissive, () => new THREE.CylinderGeometry(0.36, 0.44, 0.55, 8), [0.68, 0, -2.5], [Math.PI / 2, 0, 0]);
      addMirrored(c.emissive, () => new THREE.CylinderGeometry(0.3, 0.36, 0.5, 8), [1.85, 0, -1.8], [Math.PI / 2, 0, 0]);
      break;
    }

    case 'cruiser': {
      // Industrial hammerhead cruiser with armored prow ram, tiered bridge, and broadside batteries
      addPart(c.secondary, new THREE.BoxGeometry(3.2, 1.85, 9.6), [0, 0, -0.2]);
      // Hammerhead armored prow
      addPart(c.primary, new THREE.BoxGeometry(5.1, 1.55, 2.4), [0, 0, 4.35]);
      addPart(c.secondary, new THREE.BoxGeometry(4.4, 1.9, 1.5), [0, 0, 3.25]);
      // Side armored engine/weapon blisters
      addMirrored(c.primary, () => new THREE.BoxGeometry(1.35, 1.25, 5.4), [2.25, 0, -1.5]);
      addMirrored(c.secondary, () => new THREE.BoxGeometry(1.1, 0.95, 3.2), [2.5, 0, -3.5]);
      // Tiered command tower + dual dorsal turrets
      addPart(c.secondary, new THREE.BoxGeometry(1.75, 1.4, 2.8), [0, 1.45, -1.8]);
      addPart(c.primary, new THREE.BoxGeometry(1.25, 0.75, 1.65), [0, 2.25, -2.0]);
      addPart(c.primary, new THREE.BoxGeometry(0.95, 0.45, 1.1), [0, 1.12, 1.6]);
      addMirrored(c.secondary, () => new THREE.CylinderGeometry(0.14, 0.14, 1.9, 6), [0.25, 1.15, 2.6], [Math.PI / 2, 0, 0]);
      // Emissive bridge window + side furnace vents + quad rear thrusters
      addPart(c.emissive, new THREE.BoxGeometry(1.1, 0.24, 0.22), [0, 2.28, -1.12]);
      addMirrored(c.emissive, () => new THREE.BoxGeometry(0.16, 0.35, 2.8), [2.95, 0.1, -1.5]);
      addMirrored(c.emissive, () => new THREE.CylinderGeometry(0.56, 0.7, 0.75, 8), [0.95, 0.25, -5.3], [Math.PI / 2, 0, 0]);
      addMirrored(c.emissive, () => new THREE.CylinderGeometry(0.45, 0.56, 0.7, 8), [2.35, -0.1, -5.25], [Math.PI / 2, 0, 0]);
      break;
    }

    case 'artillery': {
      // Massive twin-railgun siege frigate — two gigantic cantilevered barrels + braced trusses
      addPart(c.secondary, new THREE.BoxGeometry(3.4, 2.1, 5.2), [0, 0, -3.2]);
      addPart(c.primary, new THREE.BoxGeometry(4.4, 1.4, 3.2), [0, 0.2, -3.4]);
      // Twin cantilevered heavy rail barrels
      addMirrored(c.secondary, () => new THREE.BoxGeometry(0.92, 1.05, 10.8), [1.25, 0.1, 2.4]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(1.12, 0.42, 8.6), [1.25, 0.65, 1.9]);
      // Cross-bracing clamps along the rail barrels
      addPart(c.primary, new THREE.BoxGeometry(3.1, 0.55, 0.85), [0, 0.1, 1.2]);
      addPart(c.primary, new THREE.BoxGeometry(3.1, 0.55, 0.85), [0, 0.1, 4.6]);
      // Glowing cyan-amber capacitor coils along barrels + heavy recoil engine bank
      addMirrored(c.emissive, () => new THREE.BoxGeometry(0.24, 0.28, 8.4), [1.25, 0.1, 3.0]);
      addPart(c.emissive, new THREE.BoxGeometry(1.2, 0.28, 0.25), [0, 1.15, -1.65]);
      addMirrored(c.emissive, () => new THREE.CylinderGeometry(0.72, 0.9, 0.95, 8), [1.15, 0, -6.15], [Math.PI / 2, 0, 0]);
      break;
    }

    case 'battleship': {
      // Colossal armored fortress hull with stepped superstructure & triple dorsal turret batteries
      addPart(c.secondary, new THREE.BoxGeometry(5.6, 3.0, 14.5), [0, 0, -0.4]);
      addPart(c.primary, new THREE.BoxGeometry(6.6, 1.9, 9.4), [0, 0.15, 0.2]);
      // Heavy sloped prow armor
      addPart(c.secondary, new THREE.CylinderGeometry(2.1, 3.8, 4.2, 4), [0, 0, 8.2], [Math.PI / 2, Math.PI / 4, 0]);
      // Side armored bastion pods
      addMirrored(c.primary, () => new THREE.BoxGeometry(2.4, 2.2, 8.8), [4.1, -0.1, -1.8]);
      addMirrored(c.secondary, () => new THREE.BoxGeometry(1.9, 1.6, 5.2), [4.5, 0.1, -4.2]);
      // Fortress command superstructure
      addPart(c.secondary, new THREE.BoxGeometry(3.0, 2.5, 4.8), [0, 2.4, -3.2]);
      addPart(c.primary, new THREE.BoxGeometry(2.2, 1.4, 2.6), [0, 3.9, -3.6]);
      // Triple dorsal turret blocks with twin heavy barrels
      for (const zOff of [4.2, 1.2, -0.9]) {
        addPart(c.primary, new THREE.BoxGeometry(1.6, 0.72, 1.75), [0, 1.8, zOff]);
        addMirrored(
          c.secondary,
          () => new THREE.CylinderGeometry(0.18, 0.2, 2.6, 6),
          [0.42, 1.88, zOff + 1.5],
          [Math.PI / 2, 0, 0],
        );
      }
      // Glowing bridge slit, heat radiators, and 6-nozzle engine bank
      addPart(c.emissive, new THREE.BoxGeometry(1.95, 0.35, 0.25), [0, 4.0, -2.25]);
      addMirrored(c.emissive, () => new THREE.BoxGeometry(0.24, 0.55, 5.5), [5.35, 0.1, -1.8]);
      for (const xOff of [-1.8, 0, 1.8]) {
        addPart(c.emissive, new THREE.CylinderGeometry(0.68, 0.85, 1.0, 10), [xOff, 0.45, -8.0], [Math.PI / 2, 0, 0]);
        addPart(c.emissive, new THREE.CylinderGeometry(0.62, 0.78, 1.0, 10), [xOff, -0.65, -8.0], [Math.PI / 2, 0, 0]);
      }
      break;
    }

    case 'dreadnaught': {
      // Supreme Ironclad Fortress Titan: wedge-armored juggernaut with spinal super-railgun trough & 8 thrusters
      addPart(c.secondary, new THREE.BoxGeometry(8.6, 4.4, 21.0), [0, 0, -1.5]);
      // Twin massive forward armored prow blades flanking central spinal super-railgun channel
      addMirrored(c.primary, () => new THREE.BoxGeometry(3.4, 3.4, 14.5), [3.1, 0, 7.2]);
      addMirrored(c.secondary, () => new THREE.CylinderGeometry(1.2, 2.5, 4.6, 4), [3.1, 0, 16.0], [Math.PI / 2, Math.PI / 4, 0]);
      // Massive side wing-bastions
      addMirrored(c.secondary, () => new THREE.BoxGeometry(4.8, 3.2, 13.5), [6.4, -0.2, -2.5]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(5.8, 2.0, 9.6), [7.2, 0.1, -3.4]);
      // Citadel tower
      addPart(c.secondary, new THREE.BoxGeometry(4.6, 3.8, 7.6), [0, 3.7, -4.8]);
      addPart(c.primary, new THREE.BoxGeometry(3.4, 2.2, 4.6), [0, 5.8, -5.4]);
      // Dorsal heavy turrets on side bastions
      addMirrored(c.primary, () => new THREE.BoxGeometry(2.1, 1.0, 2.4), [6.8, 2.0, 0.8]);
      addMirrored(c.secondary, () => new THREE.CylinderGeometry(0.24, 0.28, 3.8, 6), [6.8, 2.15, 3.2], [Math.PI / 2, 0, 0]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(2.1, 1.0, 2.4), [6.8, 2.0, -4.4]);
      addMirrored(c.secondary, () => new THREE.CylinderGeometry(0.24, 0.28, 3.8, 6), [6.8, 2.15, -2.0], [Math.PI / 2, 0, 0]);
      // Spinal glowing super-railgun conduit + citadel visor + flank furnace vents + 8 thrusters
      addPart(c.emissive, new THREE.BoxGeometry(1.1, 1.15, 16.5), [0, 0.15, 6.2]);
      addPart(c.emissive, new THREE.BoxGeometry(3.0, 0.52, 0.35), [0, 6.0, -3.0]);
      addMirrored(c.emissive, () => new THREE.BoxGeometry(0.35, 0.85, 8.2), [10.15, 0.1, -3.4]);
      for (const xOff of [-3.2, -1.1, 1.1, 3.2]) {
        addPart(c.emissive, new THREE.CylinderGeometry(0.88, 1.15, 1.4, 10), [xOff, 0.9, -12.6], [Math.PI / 2, 0, 0]);
        addPart(c.emissive, new THREE.CylinderGeometry(0.82, 1.08, 1.4, 10), [xOff, -0.95, -12.6], [Math.PI / 2, 0, 0]);
      }
      break;
    }

    case 'factory': {
      // Industrial drydock carrier with dual launch bays
      addPart(c.secondary, new THREE.BoxGeometry(7.2, 3.6, 15.5), [0, 0, 0]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(2.6, 4.2, 16.5), [4.6, 0, 0.8]);
      addPart(c.primary, new THREE.BoxGeometry(8.5, 1.1, 5.5), [0, 2.2, -2.5]);
      addPart(c.emissive, new THREE.BoxGeometry(3.6, 2.0, 0.5), [0, 0, 7.7]);
      addMirrored(c.emissive, () => new THREE.CylinderGeometry(1.0, 1.25, 1.4, 10), [2.4, 0, -8.3], [Math.PI / 2, 0, 0]);
      break;
    }
  }
}

function buildKlyxShip(c: PartCollector, kind: ShipModelKind): void {
  switch (kind) {
    case 'drone': {
      // Faceted obsidian-emerald locust/tick with twin micro-mandibles
      addPart(c.secondary, new THREE.OctahedronGeometry(0.42, 0), [0, 0, -0.05], [0, 0, 0], [0.9, 0.55, 1.45]);
      addMirrored(c.primary, () => new THREE.ConeGeometry(0.14, 0.72, 4), [0.28, 0, 0.55], [Math.PI / 2, 0, -0.25]);
      addPart(c.emissive, new THREE.OctahedronGeometry(0.22, 0), [0, 0.14, 0.05]);
      break;
    }

    case 'striker': {
      // Mantis swept-blade interceptor with pincer prows & glowing dorsal spine
      addPart(c.secondary, new THREE.OctahedronGeometry(0.75, 0), [0, 0, -0.1], [0, 0, 0], [0.85, 0.52, 2.25]);
      // Swept forward scythe-mandibles
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, -0.7],
              [1.55, 0.3],
              [1.25, 1.55],
              [0.65, 1.35],
              [0.85, 0.5],
              [0, 0.25],
            ],
            0.18,
            0.04,
          ),
        [0.9, 0, 0.45],
        [Math.PI / 2, 0, 0],
      );
      addPart(c.emissive, new THREE.OctahedronGeometry(0.32, 0), [0, 0.25, 0.15], [0, 0, 0], [0.7, 0.6, 2.2]);
      addPart(c.emissive, new THREE.ConeGeometry(0.25, 0.65, 5), [0, 0, -1.75], [-Math.PI / 2, 0, 0]);
      break;
    }

    case 'gunship': {
      // Wide carapace beetle-corvette with triple mandible prongs & glowing vents
      addPart(c.secondary, new THREE.IcosahedronGeometry(1.55, 0), [0, 0, -0.2], [0, 0, 0], [1.15, 0.58, 1.65]);
      addPart(c.primary, new THREE.OctahedronGeometry(1.25, 0), [0, 0.35, -0.45], [0, 0, 0], [1.1, 0.45, 1.45]);
      // Curved forward mandible pincers
      addMirrored(c.primary, () => new THREE.ConeGeometry(0.45, 2.8, 5), [1.35, 0, 2.05], [Math.PI / 2, 0, 0.28]);
      addPart(c.primary, new THREE.ConeGeometry(0.38, 2.2, 5), [0, -0.1, 2.3], [Math.PI / 2, 0, 0]);
      // Bioluminescent emerald pods & rear vent
      addMirrored(c.emissive, () => new THREE.OctahedronGeometry(0.38, 0), [1.15, 0.22, -0.35], [0, 0, 0], [0.7, 0.6, 1.8]);
      addPart(c.emissive, new THREE.OctahedronGeometry(0.55, 0), [0, 0.05, 1.0]);
      addPart(c.emissive, new THREE.ConeGeometry(0.55, 1.0, 6), [0, 0, -2.85], [-Math.PI / 2, 0, 0]);
      break;
    }

    case 'cruiser': {
      // Segmented insectoid cruiser with layered dorsal chitin ridges & sweeping scythe claws
      for (let seg = 0; seg < 4; seg++) {
        const z = 2.2 - seg * 2.1;
        const s = 1.0 - seg * 0.1;
        addPart(
          c.secondary,
          new THREE.OctahedronGeometry(1.55 * s, 0),
          [0, 0, z],
          [0, 0, 0],
          [1.15, 0.62, 1.25],
        );
        addPart(
          c.primary,
          new THREE.OctahedronGeometry(1.1 * s, 0),
          [0, 0.62 * s, z - 0.15],
          [0, 0, 0],
          [0.95, 0.45, 0.95],
        );
      }
      // Forward curved scythe mandibles
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, 0],
              [2.6, 0.8],
              [3.1, 4.0],
              [1.8, 5.2],
              [1.9, 3.1],
              [1.1, 1.4],
            ],
            0.48,
            0.08,
          ),
        [1.9, 0, 2.4],
        [Math.PI / 2, 0, 0],
      );
      // Bioluminescent dorsal reactor nodes
      for (const z of [1.8, -0.3, -2.4]) {
        addPart(c.emissive, new THREE.OctahedronGeometry(0.45, 0), [0, 0.92, z]);
      }
      addMirrored(c.emissive, () => new THREE.OctahedronGeometry(0.52, 0), [1.75, 0, 0.2], [0, 0, 0], [0.6, 0.5, 2.4]);
      addPart(c.emissive, new THREE.ConeGeometry(0.95, 1.8, 6), [0, 0, -5.6], [-Math.PI / 2, 0, 0]);
      break;
    }

    case 'artillery': {
      // Elongated bio-plasma spine cannon with splayed petal-mandibles cradling a pulsing emerald orb
      addPart(c.secondary, new THREE.CylinderGeometry(1.15, 1.85, 8.8, 6), [0, 0, -1.6], [Math.PI / 2, 0, 0]);
      addPart(c.primary, new THREE.OctahedronGeometry(2.1, 0), [0, 0.2, -3.2], [0, 0, 0], [1.25, 0.72, 1.75]);
      // Four radial splayed mandible petals around forward plasma orb
      for (let i = 0; i < 4; i++) {
        const angle = (i * Math.PI) / 2 + Math.PI / 4;
        const rx = Math.cos(angle) * 1.45;
        const ry = Math.sin(angle) * 1.45;
        addPart(
          c.primary,
          new THREE.ConeGeometry(0.52, 5.4, 4),
          [rx, ry, 4.4],
          [Math.PI / 2, 0, angle],
        );
      }
      // Central emerald bio-plasma core + energy veins
      addPart(c.emissive, new THREE.IcosahedronGeometry(1.15, 1), [0, 0, 4.3]);
      addPart(c.emissive, new THREE.CylinderGeometry(0.28, 0.36, 7.6, 6), [0, 0, 0.5], [Math.PI / 2, 0, 0]);
      addPart(c.emissive, new THREE.ConeGeometry(1.05, 1.7, 6), [0, 0, -6.5], [-Math.PI / 2, 0, 0]);
      break;
    }

    case 'battleship': {
      // Armored hive leviathan with faceted carapace ridges & massive twin forward claws
      for (let seg = 0; seg < 5; seg++) {
        const z = 4.2 - seg * 2.8;
        const s = 1.05 - Math.abs(seg - 1.5) * 0.14;
        addPart(c.secondary, new THREE.IcosahedronGeometry(2.6 * s, 0), [0, 0, z], [0, 0, 0], [1.2, 0.65, 1.15]);
        addPart(c.primary, new THREE.OctahedronGeometry(1.9 * s, 0), [0, 1.1 * s, z], [0, 0, 0], [1.05, 0.55, 0.95]);
      }
      // Massive twin crab-like pincer claws
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, -1.0],
              [4.2, 0.8],
              [5.4, 5.8],
              [3.1, 8.2],
              [3.3, 4.6],
              [1.8, 1.8],
            ],
            0.85,
            0.12,
          ),
        [3.1, 0, 4.2],
        [Math.PI / 2, 0, 0],
      );
      // Swept carapace flank fins
      addMirrored(c.secondary, () => new THREE.BoxGeometry(4.4, 0.55, 5.2), [4.2, 0.35, -3.0], [0, -0.32, 0.22]);
      // Bioluminescent core & dorsal spine glow
      addPart(c.emissive, new THREE.IcosahedronGeometry(1.65, 1), [0, 0.25, 5.4]);
      for (const z of [2.5, -0.5, -3.5]) {
        addPart(c.emissive, new THREE.OctahedronGeometry(0.72, 0), [0, 1.65, z]);
      }
      addMirrored(c.emissive, () => new THREE.OctahedronGeometry(0.85, 0), [3.1, 0, -0.8], [0, 0, 0], [0.65, 0.55, 3.2]);
      addPart(c.emissive, new THREE.ConeGeometry(1.55, 2.6, 8), [0, 0, -9.2], [-Math.PI / 2, 0, 0]);
      break;
    }

    case 'dreadnaught': {
      // Apex Klyx Hive Leviathan: colossal segmented carapace, giant curved mega-mandibles & 4 wings
      for (let seg = 0; seg < 6; seg++) {
        const z = 7.0 - seg * 3.8;
        const s = 1.15 - Math.abs(seg - 2) * 0.14;
        addPart(c.secondary, new THREE.IcosahedronGeometry(3.8 * s, 0), [0, 0, z], [0, 0, 0], [1.28, 0.68, 1.15]);
        addPart(c.primary, new THREE.OctahedronGeometry(2.8 * s, 0), [0, 1.65 * s, z], [0, 0, 0], [1.1, 0.6, 0.95]);
      }
      // Colossal forward twin mega-mandibles
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, -1.5],
              [6.8, 1.5],
              [8.4, 9.2],
              [4.5, 13.0],
              [5.1, 7.2],
              [2.6, 2.8],
            ],
            1.35,
            0.18,
          ),
        [4.8, 0, 6.4],
        [Math.PI / 2, 0, 0],
      );
      // Four sweeping faceted carapace wings
      addMirrored(c.secondary, () => new THREE.BoxGeometry(8.5, 0.72, 6.4), [7.2, 1.4, -2.5], [0, -0.28, 0.28]);
      addMirrored(c.primary, () => new THREE.BoxGeometry(6.8, 0.65, 5.2), [6.4, -1.5, -5.0], [0, -0.25, -0.26]);
      // Incandescent hive-singularity core & dorsal venom-teal energy spine
      addPart(c.emissive, new THREE.IcosahedronGeometry(2.6, 1), [0, 0.35, 9.2]);
      addPart(c.emissive, new THREE.TorusGeometry(4.2, 0.35, 8, 24), [0, 0.35, 8.6]);
      for (const z of [5.2, 1.4, -2.4, -6.2]) {
        addPart(c.emissive, new THREE.OctahedronGeometry(1.05, 0), [0, 2.6, z]);
      }
      addMirrored(c.emissive, () => new THREE.OctahedronGeometry(1.2, 0), [4.8, 0.2, -1.5], [0, 0, 0], [0.6, 0.55, 4.8]);
      addPart(c.emissive, new THREE.ConeGeometry(2.35, 3.8, 8), [0, 0, -14.2], [-Math.PI / 2, 0, 0]);
      addMirrored(c.emissive, () => new THREE.ConeGeometry(1.2, 2.5, 6), [4.2, 0, -12.6], [-Math.PI / 2, 0, 0]);
      break;
    }

    case 'factory': {
      // Cavernous Klyx Drone Factory: wide ribbed hive-maw with glowing emerald incubation pods
      addPart(c.secondary, new THREE.IcosahedronGeometry(4.6, 0), [0, 0, -1.8], [0, 0, 0], [1.25, 0.78, 1.75]);
      // Protective curved outer carapace ribs framing the drone launch bay
      addMirrored(
        c.primary,
        () =>
          createExtrudedFin(
            [
              [0, -6.0],
              [5.4, -4.5],
              [6.8, 1.5],
              [5.0, 7.6],
              [2.6, 7.8],
              [3.8, 1.8],
              [2.2, -3.5],
            ],
            1.4,
            0.16,
          ),
        [4.2, 0, 0.4],
        [Math.PI / 2, 0, 0],
      );
      // Dorsal hive crest
      addPart(c.primary, new THREE.OctahedronGeometry(3.2, 0), [0, 2.6, -1.4], [0, 0, 0], [1.2, 0.65, 1.9]);
      // Glowing emerald drone incubation pods along flanks & central launch maw
      for (const z of [3.2, 0.4, -2.4]) {
        addMirrored(c.emissive, () => new THREE.IcosahedronGeometry(0.95, 0), [4.1, 1.15, z]);
        addMirrored(c.emissive, () => new THREE.IcosahedronGeometry(0.85, 0), [4.1, -1.1, z]);
      }
      addPart(c.emissive, new THREE.TorusGeometry(2.6, 0.36, 8, 22), [0, 0, 5.4]);
      addPart(c.emissive, new THREE.OctahedronGeometry(2.0, 1), [0, 0, 3.6]);
      addPart(c.emissive, new THREE.ConeGeometry(1.9, 3.0, 8), [0, 0, -10.0], [-Math.PI / 2, 0, 0]);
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
  private readonly pbrTextureCache = new Map<FactionId, FactionPbrTextures>();
  private readonly shieldGeometry: THREE.SphereGeometry;
  private readonly decalPlaneGeometry: THREE.PlaneGeometry;
  private readonly plumeConeGeometry: THREE.CylinderGeometry;
  private maxAnisotropy = 8;
  private textureResolution = 512;

  constructor(maxAnisotropy = 8, textureResolution = 512) {
    this.maxAnisotropy = maxAnisotropy;
    this.textureResolution = textureResolution;
    this.shieldGeometry = new THREE.SphereGeometry(1.0, 32, 24);
    this.decalPlaneGeometry = new THREE.PlaneGeometry(1.0, 1.0);
    // Open exhaust cone extending along -Z from origin
    this.plumeConeGeometry = new THREE.CylinderGeometry(0.14, 0.85, 1.0, 14, 1, true);
    this.plumeConeGeometry.translate(0, -0.5, 0);
    this.plumeConeGeometry.rotateX(Math.PI / 2);
  }

  public configureRendererCapabilities(maxAnisotropy: number, ultraTextures: boolean): void {
    this.maxAnisotropy = Math.min(8, Math.max(1, maxAnisotropy));
    this.textureResolution = ultraTextures ? 1024 : 512;
  }

  private getPbrTextures(factionId: FactionId): FactionPbrTextures {
    const existing = this.pbrTextureCache.get(factionId);
    if (existing) return existing;
    const set = createFactionPbrTextures(factionId, this.textureResolution, this.maxAnisotropy);
    this.pbrTextureCache.set(factionId, set);
    return set;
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

    // Scale uniformly to match catalog radius cleanly
    const targetRadius = kind === 'drone' ? 1.15 : HULLS[kind].radius;
    const tempMerged = mergeGeometries([primary, secondary, emissive], true);
    if (!tempMerged) {
      throw new Error(`Failed to merge ship geometries for ${key}`);
    }
    tempMerged.computeBoundingSphere();
    const rawRadius = tempMerged.boundingSphere?.radius || 1;
    const scaleFactor = targetRadius / Math.max(0.01, rawRadius);

    primary.scale(scaleFactor, scaleFactor, scaleFactor);
    secondary.scale(scaleFactor, scaleFactor, scaleFactor);
    emissive.scale(scaleFactor, scaleFactor, scaleFactor);
    tempMerged.scale(scaleFactor, scaleFactor, scaleFactor);

    // World-space box-projected UVs for crisp, stretch-free procedural PBR armor plating
    const tileScale = Math.max(2.2, targetRadius * 0.62);
    applyBoxProjectedUVs(primary, tileScale);
    applyBoxProjectedUVs(secondary, tileScale * 0.85);
    applyBoxProjectedUVs(tempMerged, tileScale);

    primary.computeBoundingSphere();
    secondary.computeBoundingSphere();
    emissive.computeBoundingSphere();
    tempMerged.computeBoundingSphere();
    tempMerged.computeBoundingBox();

    const halfExtents = new THREE.Vector3(targetRadius, targetRadius * 0.55, targetRadius);
    if (tempMerged.boundingBox) {
      tempMerged.boundingBox.getSize(halfExtents).multiplyScalar(0.5);
      halfExtents.x = Math.max(targetRadius * 0.35, halfExtents.x);
      halfExtents.y = Math.max(targetRadius * 0.28, halfExtents.y);
      halfExtents.z = Math.max(targetRadius * 0.45, halfExtents.z);
    }

    // Pre-slice hull into 4 structural breakup chunks for non-drones
    const breakupChunks = kind === 'drone' ? [] : sliceHullIntoChunks(primary);

    const bundle: ShipGeometryBundle = {
      mergedInstanced: tempMerged,
      primary,
      secondary,
      emissive,
      breakupChunks,
      boundingRadius: targetRadius,
      halfExtents,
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
    const pbr = this.getPbrTextures(factionId);
    const primaryColor = new THREE.Color(f.primaryColor);
    const secondaryColor = new THREE.Color(f.secondaryColor);
    const accentColor = new THREE.Color(f.accentColor);

    // Subtle hue/brightness shift on defender so mirror matches (e.g. Vaelori vs Vaelori) stay readable
    if (side === 'defender') {
      primaryColor.offsetHSL(0.025, 0.04, -0.05);
      secondaryColor.offsetHSL(-0.015, 0.02, -0.04);
    }

    const isKlyx = factionId === 'klyx';
    const isIronclad = factionId === 'ironclad';

    const primary = new THREE.MeshStandardMaterial({
      color: primaryColor,
      map: pbr.albedo,
      normalMap: pbr.normal,
      normalScale: new THREE.Vector2(isIronclad ? 1.15 : 0.9, isIronclad ? 1.15 : 0.9),
      roughnessMap: pbr.roughness,
      emissive: new THREE.Color('#ffffff'),
      emissiveMap: pbr.emissive,
      emissiveIntensity: 1.45,
      metalness: isIronclad ? 0.82 : isKlyx ? 0.56 : 0.78,
      roughness: isIronclad ? 0.52 : isKlyx ? 0.56 : 0.42,
      flatShading: false,
    });

    const secondary = new THREE.MeshStandardMaterial({
      color: secondaryColor,
      map: pbr.albedo,
      normalMap: pbr.normal,
      normalScale: new THREE.Vector2(0.85, 0.85),
      roughnessMap: pbr.roughness,
      metalness: isIronclad ? 0.74 : isKlyx ? 0.45 : 0.48,
      roughness: isIronclad ? 0.58 : isKlyx ? 0.62 : 0.46,
      flatShading: false,
    });

    const emissive = new THREE.MeshStandardMaterial({
      color: accentColor,
      emissive: accentColor,
      emissiveIntensity: 2.55,
      metalness: 0.1,
      roughness: 0.2,
      toneMapped: false,
    });

    const cloaked = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#67e8f9'),
      emissive: new THREE.Color('#22d3ee'),
      emissiveIntensity: 0.95,
      metalness: 0.2,
      roughness: 0.15,
      transparent: true,
      opacity: 0.24,
      depthWrite: false,
    });

    const hacked = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#0f172a'),
      emissive: new THREE.Color('#2dd4bf'),
      emissiveIntensity: 2.6,
      metalness: 0.4,
      roughness: 0.25,
      toneMapped: false,
    });

    const charred = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#14161a'),
      normalMap: pbr.normal,
      emissive: new THREE.Color('#ff4d12'),
      emissiveIntensity: 0.42,
      metalness: 0.35,
      roughness: 0.92,
    });

    const moltenBreakup = new THREE.MeshStandardMaterial({
      color: primaryColor.clone().multiplyScalar(0.32),
      map: pbr.albedo,
      normalMap: pbr.normal,
      emissive: new THREE.Color('#ff5e1a'),
      emissiveIntensity: 1.55,
      metalness: 0.55,
      roughness: 0.72,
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
      charred,
      moltenBreakup,
      shield,
    };

    this.materialCache.set(key, set);
    return set;
  }

  /**
   * Builds a fully articulated modular Hero Ship Rig with:
   * - High-poly PBR hull + pre-sliced 4-piece capital breakup chunks
   * - 4 distinct damageable/destroyable subsystem assemblies (engines, weapons, shields, special)
   * - Articulated weapon-specific turrets & exact muzzle offsets
   * - Animated GLSL plasma thruster plumes
   * - Triplanar Hex-Ripple Energy Shield ellipsoid
   * - Pooled molten hull breach / scorch crater decals
   */
  public createHeroShipRig(
    factionId: FactionId,
    hullId: HullId,
    side: BattleSide,
    weaponId: WeaponId,
    specialId: SpecialId,
    entitySeed: number,
  ): HeroShipRig {
    const bundle = this.getGeometryBundle(factionId, hullId);
    const mats = this.getMaterials(factionId, side);
    const disposables: Array<{ dispose: () => void }> = [];
    const ext = bundle.halfExtents;
    const rad = bundle.boundingRadius;
    const isCapital = hullId === 'battleship' || hullId === 'dreadnaught' || hullId === 'factory';
    const isHeavy = hullId === 'cruiser' || hullId === 'artillery';

    const group = new THREE.Group();
    group.name = `ship_${factionId}_${hullId}`;

    // 1. Intact Core Hull Group
    const hullGroup = new THREE.Group();
    hullGroup.name = 'hull_intact';
    const primaryMesh = new THREE.Mesh(bundle.primary, mats.primary);
    primaryMesh.name = 'hull_primary';
    primaryMesh.castShadow = isCapital || isHeavy;
    primaryMesh.receiveShadow = true;

    const secondaryMesh = new THREE.Mesh(bundle.secondary, mats.secondary);
    secondaryMesh.name = 'hull_secondary';
    secondaryMesh.castShadow = isCapital || isHeavy;
    secondaryMesh.receiveShadow = true;

    const emissiveMesh = new THREE.Mesh(bundle.emissive, mats.emissive);
    emissiveMesh.name = 'hull_emissive';

    hullGroup.add(primaryMesh, secondaryMesh, emissiveMesh);
    group.add(hullGroup);

    // 2. Subsystem: ENGINES (Aft nozzle rings + animated GLSL thruster plumes)
    const enginesGroup = new THREE.Group();
    enginesGroup.name = 'sub_engines';
    const engineAnchor = new THREE.Vector3(0, 0, -ext.z * 0.92);
    const engineMeshes: THREE.Mesh[] = [];
    const engineEmissiveMeshes: THREE.Mesh[] = [];
    const thrusterPlumes: HeroShipRig['thrusterPlumes'] = [];

    const plumeColor =
      factionId === 'vaelori' ? '#38bdf8' : factionId === 'ironclad' ? '#fb923c' : '#2dd4bf';
    const plumeOffsets: Array<[number, number, number]> = isCapital
      ? [
          [0, ext.y * 0.06, 1.05],
          [ext.x * 0.42, -ext.y * 0.05, 0.85],
          [-ext.x * 0.42, -ext.y * 0.05, 0.85],
        ]
      : isHeavy
        ? [
            [ext.x * 0.34, 0, 0.9],
            [-ext.x * 0.34, 0, 0.9],
          ]
        : [[0, 0, 0.85]];

    for (const [px, py, pScale] of plumeOffsets) {
      const ringGeo = new THREE.TorusGeometry(rad * 0.14 * pScale, rad * 0.03 * pScale, 8, 16);
      disposables.push(ringGeo);
      const ringMesh = new THREE.Mesh(ringGeo, mats.secondary);
      ringMesh.position.set(px, py, -ext.z * 0.9);
      enginesGroup.add(ringMesh);
      engineMeshes.push(ringMesh);

      const plumeMat = createThrusterPlumeMaterial(plumeColor);
      disposables.push(plumeMat);
      const plumeMesh = new THREE.Mesh(this.plumeConeGeometry, plumeMat);
      const plumeRad = rad * 0.14 * pScale;
      const plumeLen = rad * (isCapital ? 0.88 : 0.72) * pScale;
      plumeMesh.position.set(px, py, -ext.z * 0.94);
      plumeMesh.scale.set(plumeRad, plumeRad, plumeLen);
      enginesGroup.add(plumeMesh);
      thrusterPlumes.push({ mesh: plumeMesh, material: plumeMat, baseScaleZ: plumeLen });
    }
    hullGroup.add(enginesGroup);

    // 3. Subsystem: WEAPONS (Weapon-specific articulated turrets + exact muzzle offsets)
    const weaponsGroup = new THREE.Group();
    weaponsGroup.name = 'sub_weapons';
    const weaponAnchor = new THREE.Vector3(0, ext.y * 0.56, ext.z * 0.25);
    const weaponMeshes: THREE.Mesh[] = [];
    const weaponEmissiveMeshes: THREE.Mesh[] = [];
    const turretPivots: THREE.Group[] = [];
    const muzzleLocalPositions: THREE.Vector3[] = [];

    const turretPlacements: Array<[number, number, number, number]> = isCapital
      ? [
          [0, ext.y * 0.58, ext.z * 0.36, 1.0],
          [ext.x * 0.42, ext.y * 0.34, ext.z * 0.12, 0.78],
          [-ext.x * 0.42, ext.y * 0.34, ext.z * 0.12, 0.78],
        ]
      : isHeavy
        ? [
            [0, ext.y * 0.54, ext.z * 0.32, 0.86],
            [0, -ext.y * 0.46, ext.z * 0.24, 0.72],
          ]
        : [[0, ext.y * 0.48, ext.z * 0.28, 0.72]];

    const tUnit = Math.max(0.45, rad * 0.15);

    for (const [tx, ty, tz, tScale] of turretPlacements) {
      const pivot = new THREE.Group();
      pivot.position.set(tx, ty, tz);
      const s = tUnit * tScale;

      // Armored turret base collar
      const baseGeo = new THREE.CylinderGeometry(s * 0.68, s * 0.92, s * 0.48, 12);
      disposables.push(baseGeo);
      const baseMesh = new THREE.Mesh(baseGeo, mats.secondary);
      pivot.add(baseMesh);
      weaponMeshes.push(baseMesh);

      // Weapon-specific barrel/emitter housing
      let muzzleZ = s * 1.8;
      if (weaponId === 'beam_lance') {
        const lensGeo = new THREE.CylinderGeometry(s * 0.32, s * 0.52, s * 1.85, 14);
        lensGeo.rotateX(Math.PI / 2);
        const coreGeo = new THREE.SphereGeometry(s * 0.36, 12, 10);
        disposables.push(lensGeo, coreGeo);
        const housing = new THREE.Mesh(lensGeo, mats.primary);
        housing.position.set(0, s * 0.18, s * 0.75);
        const emitter = new THREE.Mesh(coreGeo, mats.emissive);
        emitter.position.set(0, s * 0.18, s * 1.65);
        pivot.add(housing, emitter);
        weaponMeshes.push(housing);
        weaponEmissiveMeshes.push(emitter);
        muzzleZ = s * 1.9;
      } else if (weaponId === 'rail_artillery') {
        const railGeo = new THREE.BoxGeometry(s * 0.24, s * 0.28, s * 2.9);
        const coilGeo = new THREE.BoxGeometry(s * 0.14, s * 0.16, s * 2.4);
        disposables.push(railGeo, coilGeo);
        const r1 = new THREE.Mesh(railGeo, mats.primary);
        r1.position.set(s * 0.26, s * 0.2, s * 1.15);
        const r2 = new THREE.Mesh(railGeo, mats.primary);
        r2.position.set(-s * 0.26, s * 0.2, s * 1.15);
        const coil = new THREE.Mesh(coilGeo, mats.emissive);
        coil.position.set(0, s * 0.2, s * 1.1);
        pivot.add(r1, r2, coil);
        weaponMeshes.push(r1, r2);
        weaponEmissiveMeshes.push(coil);
        muzzleZ = s * 2.6;
      } else if (weaponId === 'heavy_torpedo') {
        const podGeo = new THREE.BoxGeometry(s * 1.3, s * 0.75, s * 1.45);
        const portGeo = new THREE.CylinderGeometry(s * 0.18, s * 0.18, s * 0.25, 10);
        portGeo.rotateX(Math.PI / 2);
        disposables.push(podGeo, portGeo);
        const pod = new THREE.Mesh(podGeo, mats.primary);
        pod.position.set(0, s * 0.34, s * 0.3);
        pivot.add(pod);
        weaponMeshes.push(pod);
        for (const ox of [-s * 0.32, s * 0.32]) {
          const port = new THREE.Mesh(portGeo, mats.emissive);
          port.position.set(ox, s * 0.36, s * 1.02);
          pivot.add(port);
          weaponEmissiveMeshes.push(port);
        }
        muzzleZ = s * 1.25;
      } else if (weaponId === 'flak_battery') {
        const drumGeo = new THREE.BoxGeometry(s * 1.05, s * 0.52, s * 0.95);
        const barrelGeo = new THREE.CylinderGeometry(s * 0.08, s * 0.1, s * 1.55, 8);
        barrelGeo.rotateX(Math.PI / 2);
        disposables.push(drumGeo, barrelGeo);
        const drum = new THREE.Mesh(drumGeo, mats.primary);
        drum.position.set(0, s * 0.26, s * 0.15);
        pivot.add(drum);
        weaponMeshes.push(drum);
        for (const ox of [-s * 0.3, -s * 0.1, s * 0.1, s * 0.3]) {
          const b = new THREE.Mesh(barrelGeo, mats.secondary);
          b.position.set(ox, s * 0.3, s * 0.95);
          pivot.add(b);
          weaponMeshes.push(b);
        }
        muzzleZ = s * 1.75;
      } else if (weaponId === 'disruptor_arc') {
        const spireGeo = new THREE.ConeGeometry(s * 0.26, s * 1.65, 8);
        spireGeo.rotateX(Math.PI / 2);
        const ringGeo = new THREE.TorusGeometry(s * 0.42, s * 0.07, 8, 16);
        disposables.push(spireGeo, ringGeo);
        const spire = new THREE.Mesh(spireGeo, mats.primary);
        spire.position.set(0, s * 0.22, s * 0.7);
        const ring = new THREE.Mesh(ringGeo, mats.emissive);
        ring.position.set(0, s * 0.22, s * 1.15);
        pivot.add(spire, ring);
        weaponMeshes.push(spire);
        weaponEmissiveMeshes.push(ring);
        muzzleZ = s * 1.65;
      } else {
        // pulse_laser / plasma_cannon / drone_bay
        const housingGeo = new THREE.BoxGeometry(s * 0.9, s * 0.46, s * 0.95);
        const barrelGeo = new THREE.CylinderGeometry(s * 0.11, s * 0.14, s * 1.5, 10);
        barrelGeo.rotateX(Math.PI / 2);
        const tipGeo = new THREE.SphereGeometry(s * 0.13, 8, 8);
        disposables.push(housingGeo, barrelGeo, tipGeo);
        const housing = new THREE.Mesh(housingGeo, mats.primary);
        housing.position.set(0, s * 0.24, s * 0.18);
        pivot.add(housing);
        weaponMeshes.push(housing);
        for (const ox of [-s * 0.24, s * 0.24]) {
          const b = new THREE.Mesh(barrelGeo, mats.secondary);
          b.position.set(ox, s * 0.26, s * 0.95);
          const tip = new THREE.Mesh(tipGeo, mats.emissive);
          tip.position.set(ox, s * 0.26, s * 1.7);
          pivot.add(b, tip);
          weaponMeshes.push(b);
          weaponEmissiveMeshes.push(tip);
        }
        muzzleZ = s * 1.75;
      }

      weaponsGroup.add(pivot);
      turretPivots.push(pivot);
      muzzleLocalPositions.push(new THREE.Vector3(tx, ty + s * 0.24, tz + muzzleZ));
    }
    hullGroup.add(weaponsGroup);

    // 4. Subsystem: SHIELD GENERATOR (Dorsal glowing dome + field emitter ring)
    const shieldsGroup = new THREE.Group();
    shieldsGroup.name = 'sub_shields';
    const shieldAnchor = new THREE.Vector3(0, ext.y * 0.66, -ext.z * 0.08);
    const shieldMeshes: THREE.Mesh[] = [];
    const shieldEmissiveMeshes: THREE.Mesh[] = [];

    const sDomeR = Math.max(0.32, rad * 0.13);
    const domeBaseGeo = new THREE.CylinderGeometry(sDomeR * 1.15, sDomeR * 1.38, sDomeR * 0.45, 14);
    const domeSphereGeo = new THREE.SphereGeometry(sDomeR * 0.85, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.65);
    disposables.push(domeBaseGeo, domeSphereGeo);
    const domeBase = new THREE.Mesh(domeBaseGeo, mats.secondary);
    domeBase.position.copy(shieldAnchor);
    const domeCore = new THREE.Mesh(domeSphereGeo, mats.emissive);
    domeCore.position.set(shieldAnchor.x, shieldAnchor.y + sDomeR * 0.12, shieldAnchor.z);
    shieldsGroup.add(domeBase, domeCore);
    shieldMeshes.push(domeBase);
    shieldEmissiveMeshes.push(domeCore);
    hullGroup.add(shieldsGroup);

    // 5. Subsystem: SPECIAL MODULE POD (Visually reflects equipped specialId)
    const specialGroup = new THREE.Group();
    specialGroup.name = 'sub_special';
    const specialAnchor = new THREE.Vector3(0, -ext.y * 0.58, -ext.z * 0.12);
    const specialMeshes: THREE.Mesh[] = [];
    const specialEmissiveMeshes: THREE.Mesh[] = [];

    const spUnit = Math.max(0.32, rad * 0.14);
    if (specialId === 'dispersion_matrix') {
      const prismGeo = new THREE.OctahedronGeometry(spUnit * 1.05, 0);
      const haloGeo = new THREE.TorusGeometry(spUnit * 1.45, spUnit * 0.14, 8, 18);
      haloGeo.rotateX(Math.PI / 2);
      disposables.push(prismGeo, haloGeo);
      const prism = new THREE.Mesh(prismGeo, mats.emissive);
      prism.position.copy(specialAnchor);
      const halo = new THREE.Mesh(haloGeo, mats.primary);
      halo.position.copy(specialAnchor);
      specialGroup.add(prism, halo);
      specialEmissiveMeshes.push(prism);
      specialMeshes.push(halo);
    } else if (specialId === 'cloaking_device') {
      const vaneGeo = new THREE.BoxGeometry(spUnit * 2.2, spUnit * 0.18, spUnit * 1.15);
      const coreGeo = new THREE.CylinderGeometry(spUnit * 0.35, spUnit * 0.35, spUnit * 1.1, 10);
      coreGeo.rotateX(Math.PI / 2);
      disposables.push(vaneGeo, coreGeo);
      const vane = new THREE.Mesh(vaneGeo, mats.primary);
      vane.position.copy(specialAnchor);
      const core = new THREE.Mesh(coreGeo, mats.emissive);
      core.position.copy(specialAnchor);
      specialGroup.add(vane, core);
      specialMeshes.push(vane);
      specialEmissiveMeshes.push(core);
    } else if (specialId === 'hack_suite') {
      const mastGeo = new THREE.CylinderGeometry(spUnit * 0.14, spUnit * 0.36, spUnit * 2.2, 10);
      const dishGeo = new THREE.TorusGeometry(spUnit * 0.9, spUnit * 0.12, 8, 16);
      disposables.push(mastGeo, dishGeo);
      const mast = new THREE.Mesh(mastGeo, mats.secondary);
      mast.position.set(specialAnchor.x, specialAnchor.y - spUnit * 0.5, specialAnchor.z);
      const dish = new THREE.Mesh(dishGeo, mats.emissive);
      dish.position.set(specialAnchor.x, specialAnchor.y - spUnit * 1.35, specialAnchor.z);
      specialGroup.add(mast, dish);
      specialMeshes.push(mast);
      specialEmissiveMeshes.push(dish);
    } else if (specialId === 'reactive_armor') {
      const slabGeo = new THREE.BoxGeometry(spUnit * 0.48, spUnit * 1.15, spUnit * 2.8);
      disposables.push(slabGeo);
      const leftSlab = new THREE.Mesh(slabGeo, mats.primary);
      leftSlab.position.set(-ext.x * 0.78, 0, ext.z * 0.05);
      const rightSlab = new THREE.Mesh(slabGeo, mats.primary);
      rightSlab.position.set(ext.x * 0.78, 0, ext.z * 0.05);
      specialGroup.add(leftSlab, rightSlab);
      specialMeshes.push(leftSlab, rightSlab);
    } else {
      // point_defense / overdrive_thrusters / none (standard ventral sensor/aux pod)
      const podGeo = new THREE.CylinderGeometry(spUnit * 0.7, spUnit * 0.9, spUnit * 0.65, 12);
      const eyeGeo = new THREE.SphereGeometry(spUnit * 0.38, 10, 8);
      disposables.push(podGeo, eyeGeo);
      const pod = new THREE.Mesh(podGeo, mats.secondary);
      pod.position.copy(specialAnchor);
      const eye = new THREE.Mesh(eyeGeo, mats.emissive);
      eye.position.set(specialAnchor.x, specialAnchor.y - spUnit * 0.28, specialAnchor.z);
      specialGroup.add(pod, eye);
      specialMeshes.push(pod);
      specialEmissiveMeshes.push(eye);
    }
    hullGroup.add(specialGroup);

    // 6. Ellipsoid Triplanar Hex-Ripple Energy Shield
    const shieldColorHex = side === 'attacker' ? '#38bdf8' : '#fb923c';
    const shieldMaterial = createHexShieldMaterial(shieldColorHex);
    disposables.push(shieldMaterial);
    const shieldMesh = new THREE.Mesh(this.shieldGeometry, shieldMaterial);
    shieldMesh.name = 'shield_bubble';
    shieldMesh.scale.set(ext.x * 1.16, ext.y * 1.24, ext.z * 1.14);
    shieldMesh.visible = false;
    group.add(shieldMesh);

    // 7. Pooled Molten Hull Breach / Scorch Crater Decals
    const maxDecals = isCapital ? 14 : isHeavy ? 8 : 4;
    const breachDecals: BreachDecalSlot[] = [];
    for (let d = 0; d < maxDecals; d++) {
      const decalMat = createHullBreachDecalMaterial((entitySeed * 0.13 + d * 1.73) % 100);
      disposables.push(decalMat);
      const decalMesh = new THREE.Mesh(this.decalPlaneGeometry, decalMat);
      decalMesh.visible = false;
      decalMesh.renderOrder = 2;
      hullGroup.add(decalMesh);
      breachDecals.push({
        mesh: decalMesh,
        material: decalMat,
        active: false,
        hitTime: -999,
        localPos: new THREE.Vector3(),
        localNormal: new THREE.Vector3(0, 1, 0),
      });
    }

    // 8. Pre-split 4-Section Hull Breakup Group (hidden until death)
    const breakupGroup = new THREE.Group();
    breakupGroup.name = 'hull_breakup';
    breakupGroup.visible = false;
    const chunkDirs = [
      new THREE.Vector3(0.15, 0.22, 0.96).normalize(), // bow
      new THREE.Vector3(-0.18, -0.15, -0.97).normalize(), // aft
      new THREE.Vector3(-0.94, 0.28, 0.18).normalize(), // port
      new THREE.Vector3(0.95, -0.22, -0.15).normalize(), // starboard
    ];
    const rotAxes = [
      new THREE.Vector3(0.8, 0.4, 0.2).normalize(),
      new THREE.Vector3(-0.5, 0.7, 0.4).normalize(),
      new THREE.Vector3(0.2, -0.6, 0.75).normalize(),
      new THREE.Vector3(-0.3, -0.8, -0.5).normalize(),
    ];
    const breakupMeshes: HeroShipRig['breakupMeshes'] = [];
    for (let cIdx = 0; cIdx < bundle.breakupChunks.length; cIdx++) {
      const cm = new THREE.Mesh(bundle.breakupChunks[cIdx], mats.moltenBreakup);
      breakupGroup.add(cm);
      breakupMeshes.push({
        mesh: cm,
        driftDir: chunkDirs[cIdx % chunkDirs.length],
        rotAxis: rotAxes[cIdx % rotAxes.length],
        rotSpeed: 0.35 + ((entitySeed + cIdx * 7) % 5) * 0.14,
      });
    }
    group.add(breakupGroup);

    const subsystems: Record<SubsystemId, SubsystemVisualModule> = {
      engines: {
        id: 'engines',
        group: enginesGroup,
        meshes: engineMeshes,
        emissiveMeshes: engineEmissiveMeshes,
        localAnchor: engineAnchor,
        state: 'intact',
      },
      weapons: {
        id: 'weapons',
        group: weaponsGroup,
        meshes: weaponMeshes,
        emissiveMeshes: weaponEmissiveMeshes,
        localAnchor: weaponAnchor,
        state: 'intact',
      },
      shields: {
        id: 'shields',
        group: shieldsGroup,
        meshes: shieldMeshes,
        emissiveMeshes: shieldEmissiveMeshes,
        localAnchor: shieldAnchor,
        state: 'intact',
      },
      special: {
        id: 'special',
        group: specialGroup,
        meshes: specialMeshes,
        emissiveMeshes: specialEmissiveMeshes,
        localAnchor: specialAnchor,
        state: 'intact',
      },
    };

    return {
      group,
      hullGroup,
      primaryMesh,
      secondaryMesh,
      emissiveMesh,
      shieldMesh,
      shieldMaterial,
      thrusterPlumes,
      turretPivots,
      muzzleLocalPositions,
      subsystems,
      breachDecals,
      breakupGroup,
      breakupMeshes,
      halfExtents: ext.clone(),
      disposables,
    };
  }

  /**
   * Builds an InstancedMesh batch for high-count units (drones & strikers) with multi-material PBR + emissive.
   */
  public createInstancedBatch(
    factionId: FactionId,
    kind: 'drone' | 'striker',
    side: BattleSide,
    count: number,
  ): THREE.InstancedMesh {
    const bundle = this.getGeometryBundle(factionId, kind);
    const mats = this.getMaterials(factionId, side);

    const mesh = new THREE.InstancedMesh(
      bundle.mergedInstanced,
      [mats.primary, mats.secondary, mats.emissive],
      Math.max(1, count),
    );
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;

    // Initialize instance colors to white so material colors shine cleanly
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
      for (const ch of bundle.breakupChunks) ch.dispose();
    }
    this.geometryCache.clear();

    for (const set of this.materialCache.values()) {
      set.primary.dispose();
      set.secondary.dispose();
      set.emissive.dispose();
      set.cloaked.dispose();
      set.hacked.dispose();
      set.charred.dispose();
      set.moltenBreakup.dispose();
      set.shield.dispose();
    }
    this.materialCache.clear();

    for (const pbr of this.pbrTextureCache.values()) {
      pbr.dispose();
    }
    this.pbrTextureCache.clear();

    this.shieldGeometry.dispose();
    this.decalPlaneGeometry.dispose();
    this.plumeConeGeometry.dispose();
  }
}
