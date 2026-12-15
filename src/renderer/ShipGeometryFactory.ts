import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { FACTIONS, HULLS } from '../core/data/catalog';
import { BattleSide, FactionId, HullId } from '../core/types';

export type ShipModelKind = HullId | 'drone';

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
    bevelSize: bevel * 0.8,
    bevelSegments: 1,
    steps: 1,
  });
  geo.center();
  return geo;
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
  private readonly shieldGeometry: THREE.SphereGeometry;

  constructor() {
    this.shieldGeometry = new THREE.SphereGeometry(1.18, 18, 14);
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

    primary.computeBoundingSphere();
    secondary.computeBoundingSphere();
    emissive.computeBoundingSphere();
    tempMerged.computeBoundingSphere();

    const bundle: ShipGeometryBundle = {
      mergedInstanced: tempMerged,
      primary,
      secondary,
      emissive,
      boundingRadius: targetRadius,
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
      metalness: isIronclad ? 0.78 : isKlyx ? 0.52 : 0.74,
      roughness: isIronclad ? 0.36 : isKlyx ? 0.44 : 0.26,
      flatShading: isKlyx,
    });

    const secondary = new THREE.MeshStandardMaterial({
      color: secondaryColor,
      metalness: isIronclad ? 0.68 : isKlyx ? 0.38 : 0.32,
      roughness: isIronclad ? 0.46 : isKlyx ? 0.56 : 0.34,
      flatShading: isKlyx,
    });

    const emissive = new THREE.MeshStandardMaterial({
      color: accentColor,
      emissive: accentColor,
      emissiveIntensity: 2.35,
      metalness: 0.1,
      roughness: 0.2,
      toneMapped: false,
    });

    const cloaked = new THREE.MeshStandardMaterial({
      color: new THREE.Color('#67e8f9'),
      emissive: new THREE.Color('#22d3ee'),
      emissiveIntensity: 0.85,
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
   * Builds a multi-mesh Hero Ship Group (for gunships, cruisers, artillery, battleships, dreadnaughts, factories).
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

    // Subtle shield dome for visual shield-hit shimmer (scaled to bounding radius, hidden by default)
    const shieldMat = mats.shield.clone();
    const shieldMesh = new THREE.Mesh(this.shieldGeometry, shieldMat);
    shieldMesh.name = 'shield_bubble';
    shieldMesh.scale.setScalar(bundle.boundingRadius);
    shieldMesh.visible = false;
    group.add(shieldMesh);

    return group;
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

    this.shieldGeometry.dispose();
  }
}
