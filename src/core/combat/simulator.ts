import { FACTIONS, HULLS, SPECIALS, WEAPONS } from '../data/catalog';
import { Mulberry32 } from '../prng';
import {
  BattleEntityMeta,
  BattleEvent,
  BattleEventType,
  BattleFleetSpec,
  BattleLog,
  BattleSetup,
  BattleSide,
  BattleSnapshot,
  BattleStatsSummary,
  EntityFrameState,
  FleetUnitStack,
  HullClassTag,
  HullHitRecord,
  HullId,
  ShipBlueprint,
  ShipSectionId,
  SideBattleStats,
  WeaponId,
} from '../types';

export const SIM_TICK_DT = 0.2;
export const SIM_TICK_RATE = 5;
export const MAX_BATTLE_DURATION = 105;
const MAX_DRONE_ENTITIES_PER_SIDE = 380;

// Calibrated combat pacing constants for 45–90s tactical engagements
const SPEED_SCALE = 0.48;
const COOLDOWN_SCALE = 1.25;
const DAMAGE_SCALE = 0.44;
const DISPERSION_CAP_SCALE = 0.55;
const AFTERMATH_GLIDE_SEC = 4.0;

// Drone baseline stats (per individual logical drone)
const DRONE_BASE_HP = 7.5;
const DRONE_BASE_SHIELD = 2.5;
const DRONE_BASE_SPEED = 48;
const DRONE_TURN_RATE = 4.2;
const DRONE_EVASION = 0.48;
const DRONE_RADIUS = 1.15;
const DRONE_WEAPON_MULT = 0.14;

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface Quat {
  x: number;
  y: number;
  z: number;
  w: number;
}

interface PlannedDroneWave {
  launchTime: number;
  squadronSizes: number[];
}

interface SimEntity {
  index: number;
  meta: BattleEntityMeta;
  hullClass: HullClassTag;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  fx: number;
  fy: number;
  fz: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  hp: number;
  shield: number;
  maxSpeed: number;
  turnRate: number;
  evasion: number;
  weaponMultiplier: number;
  weaponCooldown: number;
  cooldownTimer: number;
  targetIndex: number | null;
  retargetTimer: number;
  cloaked: boolean;
  cloakRemaining: number;
  hacked: boolean;
  hackRemaining: number;
  hackCooldownTimer: number;
  lastDamagedTime: number;
  lastShieldHitEventTime: number;
  alive: boolean;
  active: boolean;
  orbitPhase: number;
  orbitSign: number;
  strafeY: number;
  rollRad: number;
  evasiveRollTimer: number;
  evasiveRollElapsed: number;
  evasiveRollDuration: number;
  evasiveRollDir: number;
  evasiveCooldown: number;
  crippleTime: number;
  listSign: number;
  echelonY: number;
  diveFreq: number;
  diveAmp: number;
  warpEmitted: boolean;
  plannedWaves: PlannedDroneWave[];
  droneLaunchEventEmitted: boolean;
  totalPlannedDrones: number;
  droneShotCounter: number;
  sectionDamage: Record<ShipSectionId, number>;
  hullHitCount: number;
  shieldHitCount: number;
  armorHitCount: number;
  lastRecordedHitTime: number;
  angVelX: number;
  angVelY: number;
  angVelZ: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function distSq(a: Vec3, b: Vec3): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return dx * dx + dy * dy + dz * dz;
}

function createEmptySectionDamage(): Record<ShipSectionId, number> {
  return {
    bow: 0,
    core: 0,
    port: 0,
    starboard: 0,
    bridge: 0,
    engines: 0,
  };
}

/**
 * Rotates world-space vector (vx, vy, vz) into an entity's local frame using conjugate(q).
 */
function rotateByConjugateQuat(
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  vx: number,
  vy: number,
  vz: number,
): [number, number, number] {
  const cx = -qx;
  const cy = -qy;
  const cz = -qz;
  const cw = qw;
  const tx = 2 * (cy * vz - cz * vy);
  const ty = 2 * (cz * vx - cx * vz);
  const tz = 2 * (cx * vy - cy * vx);
  return [
    vx + cw * tx + (cy * tz - cz * ty),
    vy + cw * ty + (cz * tx - cx * tz),
    vz + cw * tz + (cx * ty - cy * tx),
  ];
}

/**
 * Computes local-frame angular velocity [pitchRate, yawRate, rollRate] (rad/s)
 * from previous and current unit quaternions over step dt.
 */
function computeLocalAngularVelocity(
  pqx: number,
  pqy: number,
  pqz: number,
  pqw: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  dt: number,
): [number, number, number] {
  // dq = conjugate(prevQ) * q
  let dqx = -pqx * qw + pqw * qx - pqy * qz + pqz * qy;
  let dqy = -pqy * qw + pqw * qy - pqz * qx + pqx * qz;
  let dqz = -pqz * qw + pqw * qz - pqx * qy + pqy * qx;
  let dqw = pqw * qw + pqx * qx + pqy * qy + pqz * qz;
  if (dqw < 0) {
    dqx = -dqx;
    dqy = -dqy;
    dqz = -dqz;
    dqw = -dqw;
  }
  const sinHalf = Math.hypot(dqx, dqy, dqz);
  if (sinHalf < 1e-6 || dt <= 1e-6) {
    return [0, 0, 0];
  }
  const angle = 2 * Math.atan2(sinHalf, clamp(dqw, -1, 1));
  const scale = angle / (sinHalf * dt);
  return [dqx * scale, dqy * scale, dqz * scale];
}

/**
 * Oriented 3D hull ellipsoid half-extents (rx, ry, rz) in local ship coordinates:
 * +Z nose (elongated), +Y dorsal (sleeker), +X port/starboard (wider for wings/factories).
 */
function getHullEllipsoidExtents(hullId: HullId, radius: number): [number, number, number] {
  const r = Math.max(0.5, radius);
  switch (hullId) {
    case 'factory':
      return [r * 0.92, r * 0.56, r * 1.08];
    case 'striker':
      return [r * 0.86, r * 0.36, r * 1.16];
    case 'gunship':
      return [r * 0.8, r * 0.42, r * 1.15];
    case 'artillery':
      return [r * 0.62, r * 0.42, r * 1.28];
    case 'dreadnaught':
      return [r * 0.74, r * 0.46, r * 1.24];
    case 'battleship':
      return [r * 0.72, r * 0.45, r * 1.2];
    case 'cruiser':
    default:
      return [r * 0.72, r * 0.44, r * 1.18];
  }
}

function classifyShipSection(nx: number, ny: number, nz: number): ShipSectionId {
  if (nz > 0.36) return 'bow';
  if (nz < -0.36) return 'engines';
  if (ny > 0.42) return 'bridge';
  if (nx < -0.28) return 'port';
  if (nx > 0.28) return 'starboard';
  return 'core';
}

interface HullImpactGeometry {
  localPos: [number, number, number];
  localNormal: [number, number, number];
  impactDirWorld: [number, number, number];
  section: ShipSectionId;
}

/**
 * Computes exact incoming impact direction, ellipsoid surface intersection in target local frame,
 * outward surface normal, and struck hull section.
 */
function computeHullImpactGeometry(
  attacker: SimEntity,
  target: SimEntity,
  weaponId: WeaponId,
  impactRng: Mulberry32,
): HullImpactGeometry {
  let dx = target.x - attacker.x;
  let dy = target.y - attacker.y;
  let dz = target.z - attacker.z;
  let len = Math.hypot(dx, dy, dz);
  if (len < 1e-4) {
    dx = -target.fx;
    dy = -target.fy;
    dz = -target.fz;
    len = Math.hypot(dx, dy, dz) || 1;
  }
  let ix = dx / len;
  let iy = dy / len;
  let iz = dz / len;

  // Slight physical weapon spread for flak bursts and sweeping beams
  if (weaponId === 'flak_battery' || weaponId === 'beam_lance') {
    const spread = weaponId === 'flak_battery' ? 0.18 : 0.07;
    ix += impactRng.range(-spread, spread);
    iy += impactRng.range(-spread, spread);
    iz += impactRng.range(-spread, spread);
    const sLen = Math.hypot(ix, iy, iz) || 1;
    ix /= sLen;
    iy /= sLen;
    iz /= sLen;
  }

  // Incoming ray origin direction in target local frame (-impactDirWorld rotated by conjugate(quat))
  const [ux, uy, uz] = rotateByConjugateQuat(
    target.qx,
    target.qy,
    target.qz,
    target.qw,
    -ix,
    -iy,
    -iz,
  );

  const [rx, ry, rz] = getHullEllipsoidExtents(target.meta.hullId, target.meta.radius);

  // Transform incoming ray direction into normalized ellipsoid space (unit sphere)
  const sux = ux / rx;
  const suy = uy / ry;
  const suz = uz / rz;
  const suLen = Math.hypot(sux, suy, suz) || 1;
  const nuX = sux / suLen;
  const nuY = suy / suLen;
  const nuZ = suz / suLen;

  // Orthonormal tangent basis (t1, t2) perpendicular to nu on the unit sphere
  let refX = 0;
  let refY = 1;
  let refZ = 0;
  if (Math.abs(nuY) > 0.92) {
    refX = 1;
    refY = 0;
    refZ = 0;
  }
  let t1x = refY * nuZ - refZ * nuY;
  let t1y = refZ * nuX - refX * nuZ;
  let t1z = refX * nuY - refY * nuX;
  const t1Len = Math.hypot(t1x, t1y, t1z) || 1;
  t1x /= t1Len;
  t1y /= t1Len;
  t1z /= t1Len;

  const t2x = nuY * t1z - nuZ * t1y;
  const t2y = nuZ * t1x - nuX * t1z;
  const t2z = nuX * t1y - nuY * t1x;

  // Deterministic lateral impact scatter across the target's exposed hull silhouette
  const maxScatter =
    weaponId === 'flak_battery'
      ? 0.72
      : weaponId === 'beam_lance' || weaponId === 'rail_artillery'
        ? 0.48
        : 0.6;
  const scatterR = Math.sqrt(impactRng.next()) * maxScatter;
  const scatterAng = impactRng.range(0, Math.PI * 2);
  const a1 = Math.cos(scatterAng) * scatterR;
  const a2 = Math.sin(scatterAng) * scatterR;
  const frontDepth = Math.sqrt(Math.max(0.04, 1 - a1 * a1 - a2 * a2));

  // Exact point on unit sphere facing the incoming ray
  const px = nuX * frontDepth + t1x * a1 + t2x * a2;
  const py = nuY * frontDepth + t1y * a1 + t2y * a2;
  const pz = nuZ * frontDepth + t1z * a1 + t2z * a2;

  // Map back to local ellipsoid surface
  const localX = px * rx;
  const localY = py * ry;
  const localZ = pz * rz;

  // Exact outward ellipsoid surface normal: normalize(px / rx, py / ry, pz / rz)
  let gnx = px / rx;
  let gny = py / ry;
  let gnz = pz / rz;
  const gnLen = Math.hypot(gnx, gny, gnz) || 1;
  gnx /= gnLen;
  gny /= gnLen;
  gnz /= gnLen;

  const section = classifyShipSection(px, py, pz);

  return {
    localPos: [round3(localX), round3(localY), round3(localZ)],
    localNormal: [round4(gnx), round4(gny), round4(gnz)],
    impactDirWorld: [round4(ix), round4(iy), round4(iz)],
    section,
  };
}

/**
 * Computes a unit quaternion rotating local +Z (0, 0, 1) to align with
 * normalized forward vector (fx, fy, fz), rolled around the forward axis by rollRad.
 */
function forwardToQuaternion(fx: number, fy: number, fz: number, rollRad = 0): Quat {
  const len = Math.hypot(fx, fy, fz);
  let zx = 0;
  let zy = 0;
  let zz = 1;
  if (len > 1e-6) {
    zx = fx / len;
    zy = fy / len;
    zz = fz / len;
  }

  // World up fallback when pointing straight up/down
  let upX = 0;
  let upY = 1;
  let upZ = 0;
  if (Math.abs(zy) > 0.995) {
    upX = 1;
    upY = 0;
    upZ = 0;
  }

  // right = normalize(up x forward)
  let rx = upY * zz - upZ * zy;
  let ry = upZ * zx - upX * zz;
  let rz = upX * zy - upY * zx;
  const rLen = Math.hypot(rx, ry, rz);
  if (rLen > 1e-6) {
    rx /= rLen;
    ry /= rLen;
    rz /= rLen;
  } else {
    rx = 1;
    ry = 0;
    rz = 0;
  }

  // trueUp = forward x right
  let ux = zy * rz - zz * ry;
  let uy = zz * rx - zx * rz;
  let uz = zx * ry - zy * rx;

  // Apply bank/roll rotation around local forward axis (+Z)
  if (Math.abs(rollRad) > 1e-5) {
    const c = Math.cos(rollRad);
    const s = Math.sin(rollRad);
    const r2x = rx * c + ux * s;
    const r2y = ry * c + uy * s;
    const r2z = rz * c + uz * s;
    const u2x = -rx * s + ux * c;
    const u2y = -ry * s + uy * c;
    const u2z = -rz * s + uz * c;
    rx = r2x;
    ry = r2y;
    rz = r2z;
    ux = u2x;
    uy = u2y;
    uz = u2z;
  }

  // Rotation matrix columns: [right, trueUp, forward]
  const m00 = rx;
  const m01 = ux;
  const m02 = zx;
  const m10 = ry;
  const m11 = uy;
  const m12 = zy;
  const m20 = rz;
  const m21 = uz;
  const m22 = zz;

  const trace = m00 + m11 + m22;
  let qx: number;
  let qy: number;
  let qz: number;
  let qw: number;

  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    qw = 0.25 / s;
    qx = (m21 - m12) * s;
    qy = (m02 - m20) * s;
    qz = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m00 - m11 - m22);
    qw = (m21 - m12) / s;
    qx = 0.25 * s;
    qy = (m01 + m10) / s;
    qz = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m00 - m22);
    qw = (m02 - m20) / s;
    qx = (m01 + m10) / s;
    qy = 0.25 * s;
    qz = (m12 + m21) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m00 - m11);
    qw = (m10 - m01) / s;
    qx = (m02 + m20) / s;
    qy = (m12 + m21) / s;
    qz = 0.25 * s;
  }

  const qLen = Math.hypot(qx, qy, qz, qw) || 1;
  return {
    x: qx / qLen,
    y: qy / qLen,
    z: qz / qLen,
    w: qw / qLen,
  };
}

/**
 * Staggered FTL arrival wave windows per hull class (snapped to tick steps):
 * - Vanguard (Strikers / Gunships): 0.2..0.8s (within 0.15..0.9s)
 * - Line & Siege (Cruisers / Artillery): 0.8..1.6s
 * - Capital Titans (Factories / Battleships / Dreadnaughts): 1.4..2.6s
 */
function getWarpWaveWindow(hullId: HullId): [number, number] {
  switch (hullId) {
    case 'striker':
      return [0.2, 0.8];
    case 'gunship':
      return [0.4, 0.8];
    case 'cruiser':
      return [0.8, 1.4];
    case 'artillery':
      return [1.0, 1.6];
    case 'factory':
      return [1.4, 1.8];
    case 'battleship':
      return [1.6, 2.2];
    case 'dreadnaught':
      return [2.0, 2.6];
  }
}

function getFormationBandX(hullId: HullId): [number, number] {
  switch (hullId) {
    case 'artillery':
    case 'factory':
      return [198, 220];
    case 'dreadnaught':
    case 'battleship':
      return [178, 198];
    case 'cruiser':
      return [162, 178];
    case 'gunship':
      return [148, 162];
    case 'striker':
      return [140, 158];
  }
}

function getFormationSpreadYZ(hullId: HullId): { maxY: number; maxZ: number } {
  switch (hullId) {
    case 'striker':
      return { maxY: 42, maxZ: 95 };
    case 'gunship':
      return { maxY: 32, maxZ: 78 };
    case 'cruiser':
      return { maxY: 26, maxZ: 68 };
    case 'battleship':
    case 'dreadnaught':
      return { maxY: 28, maxZ: 54 };
    case 'artillery':
    case 'factory':
      return { maxY: 28, maxZ: 72 };
  }
}

function isCapitalHull(hullId: HullId): boolean {
  return hullId === 'battleship' || hullId === 'dreadnaught' || hullId === 'factory';
}

function isListableHull(hullId: HullId): boolean {
  return (
    hullId === 'cruiser' ||
    hullId === 'battleship' ||
    hullId === 'dreadnaught' ||
    hullId === 'factory'
  );
}

function getRawDroneCount(bp: ShipBlueprint): number {
  const hull = HULLS[bp.hullId];
  const faction = FACTIONS[bp.factionId];
  if (bp.hullId === 'factory') {
    const baseCap = hull.droneCapacity;
    const weaponFactor = bp.weaponId === 'drone_bay' ? 1.0 : 0.75;
    return Math.max(1, Math.round(baseCap * weaponFactor * faction.droneSwarmMultiplier));
  }
  if (bp.weaponId === 'drone_bay') {
    return Math.max(1, Math.round(45 * faction.droneSwarmMultiplier));
  }
  return 0;
}

function formatDeathReason(weaponId: WeaponId, isDrone: boolean, wasHacked: boolean): string {
  let base: string;
  if (isDrone) {
    base = 'Overwhelmed by Drone Swarm';
  } else {
    switch (weaponId) {
      case 'flak_battery':
        base = 'Pulverized by Flak Battery AoE';
        break;
      case 'heavy_torpedo':
        base = 'Shattered by Heavy Torpedo';
        break;
      case 'rail_artillery':
        base = 'Pierced by Rail Artillery';
        break;
      case 'beam_lance':
        base = 'Sliced by Beam Lance';
        break;
      case 'disruptor_arc':
        base = 'Overloaded by Disruptor Arc';
        break;
      case 'plasma_cannon':
        base = 'Incinerated by Plasma Cannon';
        break;
      case 'drone_bay':
        base = 'Overwhelmed by Drone Swarm';
        break;
      case 'pulse_laser':
        base = 'Focused down by Pulse Laser';
        break;
    }
  }
  return wasHacked ? `${base} (while hacked)` : base;
}

function computeHitChance(targetEvasion: number, trackingBonus: number): number {
  if (trackingBonus >= 0) {
    const netEvasion = Math.max(0, targetEvasion - trackingBonus);
    return clamp(0.96 - netEvasion, 0.12, 0.98);
  }
  const negTrack = Math.abs(trackingBonus);
  const evasionPenalty = targetEvasion * (1 + negTrack * 2.6);
  return clamp(0.95 - evasionPenalty - negTrack * 0.15, 0.1, 0.96);
}

function makeFrameState(e: SimEntity): EntityFrameState {
  return {
    entityIndex: e.index,
    x: round2(e.x),
    y: round2(e.y),
    z: round2(e.z),
    qx: Math.round(e.qx * 10000) / 10000,
    qy: Math.round(e.qy * 10000) / 10000,
    qz: Math.round(e.qz * 10000) / 10000,
    qw: Math.round(e.qw * 10000) / 10000,
    hp: round2(Math.max(0, e.hp)),
    shield: round2(Math.max(0, e.shield)),
    targetId: e.alive && e.targetIndex !== null ? null : null, // filled with entity id when taking snapshot
    cloaked: e.alive ? e.cloaked : false,
    hacked: e.alive ? e.hacked : false,
    alive: e.alive && e.active,
  };
}

function spawnFleetEntities(
  fleet: BattleFleetSpec,
  entities: SimEntity[],
  rng: Mulberry32,
): { centroid: [number, number, number]; shipCount: number } {
  const bpMap = new Map<string, ShipBlueprint>();
  for (const bp of fleet.blueprints) {
    bpMap.set(bp.id, bp);
  }

  const sideSign = fleet.side === 'attacker' ? -1 : 1;
  const forwardX = fleet.side === 'attacker' ? 1 : -1;
  const faction = FACTIONS[fleet.factionId];

  // Expand stacks and sort by hull class so formations lay out predictably
  const expanded: ShipBlueprint[] = [];
  for (const stack of fleet.stacks) {
    const bp = bpMap.get(stack.blueprintId);
    if (!bp || stack.count <= 0) continue;
    for (let i = 0; i < stack.count; i++) {
      expanded.push(bp);
    }
  }

  // Group by hullId to spread units evenly within each formation band
  const byHull = new Map<HullId, ShipBlueprint[]>();
  for (const bp of expanded) {
    const list = byHull.get(bp.hullId);
    if (list) {
      list.push(bp);
    } else {
      byHull.set(bp.hullId, [bp]);
    }
  }

  let sumX = 0;
  let sumY = 0;
  let sumZ = 0;
  let spawnedCount = 0;
  const carriers: { entity: SimEntity; rawDrones: number }[] = [];

  for (const [hullId, list] of byHull.entries()) {
    const [xMin, xMax] = getFormationBandX(hullId);
    const { maxY, maxZ } = getFormationSpreadYZ(hullId);
    const [wMin, wMax] = getWarpWaveWindow(hullId);
    const count = list.length;

    for (let i = 0; i < count; i++) {
      const bp = list[i];
      const hull = HULLS[bp.hullId];
      const weapon = WEAPONS[bp.weaponId];
      const special = SPECIALS[bp.specialId];

      // Distribute across Z and commanding high/low Y echelons with deterministic jitter
      const frac = count === 1 ? 0.5 : i / (count - 1);
      const baseZ = (frac * 2 - 1) * maxZ * 0.85;

      let echelonY: number;
      if (isCapitalHull(bp.hullId)) {
        // Staggered high/low commanding capital echelons (high/low alternating, mid for 3rd)
        if (count === 1) {
          echelonY = (fleet.side === 'attacker' ? 1 : -1) * rng.range(12, 20);
        } else {
          const pattern = i % 3 === 0 ? 1 : i % 3 === 1 ? -1 : 0;
          echelonY =
            pattern === 0
              ? rng.range(-6, 6)
              : pattern * rng.range(18, 28);
        }
      } else {
        const layer = (i % 3) - 1;
        echelonY = layer * (maxY * 0.52);
      }

      const xMag = rng.range(xMin, xMax);
      const x = sideSign * xMag;
      const y = clamp(echelonY + rng.range(-maxY * 0.28, maxY * 0.28), -45, 45);
      const z = clamp(baseZ + rng.range(-10, 10), -95, 95);

      const maxHp = round2(hull.baseHp * faction.hpMultiplier * (1 + special.hpBonusPct));
      const maxShield = round2(
        hull.baseShield * faction.shieldMultiplier * (1 + special.shieldBonusPct),
      );
      const maxSpeed =
        hull.speed * faction.speedMultiplier * (1 + special.speedBonusPct) * SPEED_SCALE;
      const evasion = clamp(hull.evasion + special.evasionBonus, 0, 0.82);

      // Staggered FTL warp-in arrival time snapped cleanly to simulation tick steps
      const rawSpawn =
        count === 1
          ? wMin + rng.range(0, Math.min(0.2, wMax - wMin))
          : wMin + frac * (wMax - wMin) + rng.range(-0.1, 0.1);
      const snappedSpawn = round2(
        clamp(Math.round(rawSpawn / SIM_TICK_DT) * SIM_TICK_DT, wMin, wMax),
      );

      const q = forwardToQuaternion(forwardX, 0, 0, 0);
      const index = entities.length;
      const id = `${fleet.side}-ship-${index}`;

      const hasCloak = special.id === 'cloaking_device' && special.cloakDurationSec > 0;
      const meta: BattleEntityMeta = {
        id,
        side: fleet.side,
        factionId: fleet.factionId,
        blueprintId: bp.id,
        blueprintName: bp.name,
        hullId: bp.hullId,
        weaponId: bp.weaponId,
        specialId: bp.specialId,
        isDrone: false,
        squadronSize: 1,
        maxHp,
        maxShield,
        cost: bp.totalCost,
        radius: hull.radius,
        spawnTime: snappedSpawn,
        deathTime: null,
        killedById: null,
        killedByName: null,
        deathReason: null,
        totalDamageDealt: 0,
        kills: 0,
      };

      const diveAmp =
        bp.hullId === 'striker'
          ? rng.range(32, 54)
          : bp.hullId === 'gunship'
            ? rng.range(18, 28)
            : rng.range(6, 12);
      const diveFreq =
        bp.hullId === 'striker'
          ? rng.range(0.55, 0.92)
          : bp.hullId === 'gunship'
            ? rng.range(0.45, 0.72)
            : rng.range(0.22, 0.35);

      const entity: SimEntity = {
        index,
        meta,
        hullClass: hull.hullClass,
        x,
        y,
        z,
        vx: forwardX * maxSpeed * 0.9,
        vy: 0,
        vz: 0,
        fx: forwardX,
        fy: 0,
        fz: 0,
        qx: q.x,
        qy: q.y,
        qz: q.z,
        qw: q.w,
        hp: maxHp,
        shield: maxShield,
        maxSpeed,
        turnRate: hull.turnRate,
        evasion,
        weaponMultiplier: hull.weaponMultiplier,
        weaponCooldown: weapon.cooldown * COOLDOWN_SCALE,
        cooldownTimer: rng.range(0, weapon.cooldown * COOLDOWN_SCALE * 0.6),
        targetIndex: null,
        retargetTimer: rng.range(0, 0.8),
        cloaked: hasCloak,
        cloakRemaining: hasCloak ? special.cloakDurationSec : 0,
        hacked: false,
        hackRemaining: 0,
        hackCooldownTimer: special.hackCooldownSec > 0 ? rng.range(3.2, 6.2) : 0,
        lastDamagedTime: -999,
        lastShieldHitEventTime: -999,
        alive: true,
        active: snappedSpawn <= 0,
        orbitPhase: rng.range(0, Math.PI * 2),
        orbitSign: rng.chance(0.5) ? 1 : -1,
        strafeY: rng.range(-1, 1),
        rollRad: 0,
        evasiveRollTimer: 0,
        evasiveRollElapsed: 0,
        evasiveRollDuration: 1.0,
        evasiveRollDir: rng.chance(0.5) ? 1 : -1,
        evasiveCooldown: rng.range(1.2, 3.6),
        crippleTime: 0,
        listSign: rng.chance(0.5) ? 1 : -1,
        echelonY: clamp(echelonY, -36, 36),
        diveFreq,
        diveAmp,
        warpEmitted: false,
        plannedWaves: [],
        droneLaunchEventEmitted: false,
        totalPlannedDrones: 0,
        droneShotCounter: 0,
        sectionDamage: createEmptySectionDamage(),
        hullHitCount: 0,
        shieldHitCount: 0,
        armorHitCount: 0,
        lastRecordedHitTime: -999,
        angVelX: 0,
        angVelY: 0,
        angVelZ: 0,
      };

      entities.push(entity);
      sumX += x;
      sumY += y;
      sumZ += z;
      spawnedCount++;

      const rawDrones = getRawDroneCount(bp);
      if (rawDrones > 0) {
        carriers.push({ entity, rawDrones });
      }
    }
  }

  // Plan drone waves and squadron condensation per side (cap at MAX_DRONE_ENTITIES_PER_SIDE)
  if (carriers.length > 0) {
    const totalRawDrones = carriers.reduce((acc, c) => acc + c.rawDrones, 0);
    const condense = totalRawDrones > MAX_DRONE_ENTITIES_PER_SIDE;

    let remainingEntityBudget = MAX_DRONE_ENTITIES_PER_SIDE;
    for (let ci = 0; ci < carriers.length; ci++) {
      const { entity, rawDrones } = carriers[ci];
      entity.totalPlannedDrones = rawDrones;

      let entityCount: number;
      if (!condense) {
        entityCount = rawDrones;
      } else {
        const remainingCarriers = carriers.length - ci;
        if (remainingCarriers === 1) {
          entityCount = Math.max(1, Math.min(rawDrones, remainingEntityBudget));
        } else {
          const share = Math.floor((rawDrones / totalRawDrones) * MAX_DRONE_ENTITIES_PER_SIDE);
          entityCount = Math.max(1, Math.min(rawDrones, Math.min(share, remainingEntityBudget - (remainingCarriers - 1))));
        }
        remainingEntityBudget -= entityCount;
      }

      // Split rawDrones evenly across entityCount squadron entities so sum === rawDrones
      const baseSize = Math.floor(rawDrones / entityCount);
      const remainder = rawDrones % entityCount;
      const allSizes: number[] = [];
      for (let k = 0; k < entityCount; k++) {
        allSizes.push(k < remainder ? baseSize + 1 : baseSize);
      }

      // Distribute into 3 waves across t = [1.8s .. 3.4s], strictly after parent factory warp-in
      const waveCount = Math.min(3, allSizes.length);
      const minAfterWarp = round2(Math.max(1.8, entity.meta.spawnTime + 0.4));
      const waveOffset = Math.floor(rng.range(0, 2)) * SIM_TICK_DT; // 0 or 0.2s stagger
      const waveTimes = [
        round2(clamp(minAfterWarp + waveOffset, 1.6, 2.4)),
        round2(clamp(minAfterWarp + 0.6 + waveOffset, 2.2, 3.0)),
        round2(clamp(minAfterWarp + 1.2 + waveOffset, 2.8, 3.4)),
      ];
      for (let w = 0; w < waveCount; w++) {
        entity.plannedWaves.push({
          launchTime: clamp(waveTimes[w], 1.6, 3.4),
          squadronSizes: [],
        });
      }
      for (let k = 0; k < allSizes.length; k++) {
        entity.plannedWaves[k % waveCount].squadronSizes.push(allSizes[k]);
      }
    }
  }

  const centroid: [number, number, number] =
    spawnedCount > 0
      ? [round2(sumX / spawnedCount), round2(sumY / spawnedCount), round2(sumZ / spawnedCount)]
      : [sideSign * 180, 0, 0];

  return { centroid, shipCount: spawnedCount };
}

function selectTarget(
  actor: SimEntity,
  enemies: SimEntity[],
  rng: Mulberry32,
): SimEntity | null {
  const weapon = WEAPONS[actor.meta.weaponId];
  let bestTarget: SimEntity | null = null;
  let bestScore = -Infinity;

  for (let i = 0; i < enemies.length; i++) {
    const candidate = enemies[i];
    if (!candidate.alive || !candidate.active) continue;

    const d2 = distSq(actor, candidate);
    const dist = Math.sqrt(d2);

    // Cloaked units are undetectable beyond 55 units
    if (candidate.cloaked && dist > 55) continue;

    // Base score favors proximity
    let score = -dist * 0.9;

    // Bonus if already inside weapon range
    if (dist <= weapon.range) {
      score += 45;
    }

    // Role & hard-counter targeting priorities
    if (actor.meta.weaponId === 'flak_battery') {
      if (candidate.meta.isDrone) score += 165;
      else if (candidate.meta.hullId === 'striker') score += 140;
      else if (candidate.meta.hullId === 'gunship') score += 40;
      else score -= 35;
    } else if (
      actor.meta.weaponId === 'rail_artillery' ||
      actor.meta.weaponId === 'heavy_torpedo' ||
      actor.meta.weaponId === 'beam_lance'
    ) {
      if (candidate.meta.hullId === 'dreadnaught') score += 125;
      else if (candidate.meta.hullId === 'battleship') score += 110;
      else if (candidate.meta.hullId === 'factory') score += 105;
      else if (candidate.meta.hullId === 'cruiser') score += 75;
      else if (candidate.meta.hullId === 'artillery') score += 65;
      else if (candidate.meta.isDrone) score -= 110;
      else if (candidate.meta.hullId === 'striker') score -= 75;
    } else if (actor.meta.isDrone) {
      if (candidate.meta.hullId === 'dreadnaught' || candidate.meta.hullId === 'battleship') {
        score += 65;
      } else if (candidate.meta.hullId === 'artillery' || candidate.meta.hullId === 'factory') {
        score += 55;
      } else if (candidate.meta.hullId === 'cruiser') {
        score += 35;
      }
    } else if (actor.meta.hullId === 'striker') {
      if (candidate.meta.hullId === 'artillery') score += 120;
      else if (candidate.meta.hullId === 'factory') score += 105;
      else if (candidate.meta.hullId === 'battleship' || candidate.meta.hullId === 'dreadnaught') {
        score += 80;
      } else if (candidate.meta.hullId === 'gunship') {
        score -= 20;
      }
    } else if (actor.meta.weaponId === 'disruptor_arc') {
      if (candidate.hacked) score += 70;
      if (candidate.shield > 20) score += 45;
    }

    // Slight preference to stay on current target to reduce erratic switching
    if (actor.targetIndex === candidate.index) {
      score += 18;
    }

    // Focus damaged ships slightly to finish kills cleanly
    const hpRatio = candidate.hp / Math.max(1, candidate.meta.maxHp);
    if (hpRatio < 0.5) {
      score += (0.5 - hpRatio) * 35;
    }

    // Small deterministic jitter to distribute fire across identical stacks
    score += rng.range(-6, 6);

    if (score > bestScore) {
      bestScore = score;
      bestTarget = candidate;
    }
  }

  return bestTarget;
}

function getPreferredRange(entity: SimEntity): number {
  if (entity.meta.isDrone) return 24;
  if (entity.cloaked) return 38;
  const weapon = WEAPONS[entity.meta.weaponId];
  switch (entity.meta.hullId) {
    case 'artillery':
      return weapon.range * 0.84;
    case 'factory':
      return 128;
    case 'dreadnaught':
    case 'battleship':
      return weapon.range * 0.7;
    case 'cruiser':
      return weapon.range * 0.65;
    case 'gunship':
      return weapon.range * 0.58;
    case 'striker':
      return 34;
  }
}

export function simulateBattle(setup: BattleSetup): BattleLog {
  const rng = new Mulberry32(setup.seed);
  const impactRng = new Mulberry32((setup.seed ^ 0x9e3779b9) >>> 0);
  const entities: SimEntity[] = [];
  const events: BattleEvent[] = [];
  const snapshots: BattleSnapshot[] = [];
  const hullHits: HullHitRecord[] = [];
  let eventSeq = 0;
  let hitSeq = 0;

  const pushEvent = (
    time: number,
    type: BattleEventType,
    data: Omit<BattleEvent, 'id' | 'time' | 'type'>,
  ): void => {
    events.push({
      id: `evt-${++eventSeq}`,
      time: round2(time),
      type,
      ...data,
    });
  };

  // Spawn initial fleets
  const atkSpawn = spawnFleetEntities(setup.attacker, entities, rng);
  const defSpawn = spawnFleetEntities(setup.defender, entities, rng);

  const isDegenerateEmpty = atkSpawn.shipCount === 0 || defSpawn.shipCount === 0;
  if (isDegenerateEmpty) {
    for (const e of entities) {
      e.active = true;
      e.meta.spawnTime = 0;
      e.warpEmitted = true;
    }
    if (atkSpawn.shipCount > 0) {
      pushEvent(0, 'warp_in', {
        position: atkSpawn.centroid,
        targetPosition: [atkSpawn.centroid[0] + 35, atkSpawn.centroid[1], atkSpawn.centroid[2]],
        side: 'attacker',
        label: `${setup.attacker.playerName} arrives at ${setup.planetName}`,
      });
    }
    if (defSpawn.shipCount > 0) {
      pushEvent(0, 'warp_in', {
        position: defSpawn.centroid,
        targetPosition: [defSpawn.centroid[0] - 35, defSpawn.centroid[1], defSpawn.centroid[2]],
        side: 'defender',
        label: `${setup.defender.playerName} forms defensive perimeter`,
      });
    }
  }

  // Track sides separately for fast iteration
  const attackerList: SimEntity[] = [];
  const defenderList: SimEntity[] = [];
  for (const e of entities) {
    if (e.meta.side === 'attacker') {
      attackerList.push(e);
    } else {
      defenderList.push(e);
    }
  }

  let firstContactEmitted = false;
  let combatEndedAt: number | null = null;

  const recordSnapshot = (time: number): void => {
    const frames: EntityFrameState[] = new Array(entities.length);
    for (let i = 0; i < entities.length; i++) {
      const e = entities[i];
      const frame = makeFrameState(e);
      if (e.alive && e.active && e.targetIndex !== null) {
        const tgt = entities[e.targetIndex];
        if (tgt && tgt.alive && tgt.active) {
          frame.targetId = tgt.meta.id;
        }
      }
      frames[i] = frame;
    }
    snapshots.push({
      time: round2(time),
      entities: frames,
    });
  };

  const applyDamage = (
    attacker: SimEntity,
    target: SimEntity,
    rawDamage: number,
    weaponId: WeaponId,
    isAoeSplash: boolean,
    time: number,
  ): void => {
    if (!target.alive || !target.active || rawDamage <= 0) return;

    const weapon = WEAPONS[weaponId];
    const targetSpecial = SPECIALS[target.meta.specialId];

    // Point Defense intercepts torpedoes and drones (and partially close striker fire)
    if (targetSpecial.pointDefenseRate > 0) {
      let interceptChance = 0;
      if (weaponId === 'heavy_torpedo' || attacker.meta.isDrone) {
        interceptChance = targetSpecial.pointDefenseRate;
      } else if (attacker.meta.hullId === 'striker') {
        interceptChance = targetSpecial.pointDefenseRate * 0.35;
      }
      if (interceptChance > 0 && rng.chance(interceptChance)) {
        return;
      }
    }

    let dmg = rawDamage;

    // Anti-capital vs anti-swarm hull scaling
    if (target.hullClass === 'capital') {
      dmg *= weapon.antiCapitalBonus;
    } else if (target.hullClass === 'carrier') {
      dmg *= weaponId === 'flak_battery' ? 0.95 : weapon.antiCapitalBonus;
    } else if (target.hullClass === 'heavy') {
      dmg *= 1 + (weapon.antiCapitalBonus - 1) * 0.45;
    } else if (weaponId === 'flak_battery' && (target.meta.isDrone || target.hullClass === 'light')) {
      dmg *= 1.45;
    }

    // Disruptor Arc bonus vs hacked targets
    if (weaponId === 'disruptor_arc' && target.hacked) {
      dmg *= 1.3;
    }

    // Reactive Armor mitigates light rapid weapons (pulse lasers, drones)
    if (
      targetSpecial.id === 'reactive_armor' &&
      (weaponId === 'pulse_laser' || attacker.meta.isDrone || dmg < 11)
    ) {
      dmg *= 0.72;
    }

    // Dispersion Matrix caps individual hit damage (temporarily disabled while hacked)
    if (targetSpecial.damageCapPerHit !== null && !target.hacked) {
      const cap = targetSpecial.damageCapPerHit * DISPERSION_CAP_SCALE;
      if (dmg > cap) {
        dmg = cap;
      }
    }

    // Preserve single-target anti-swarm balance against condensed drone squadrons
    if (!isAoeSplash && target.meta.isDrone && target.meta.squadronSize > 1) {
      const singleDroneEhp =
        (target.meta.maxHp + target.meta.maxShield) / target.meta.squadronSize;
      if (dmg > singleDroneEhp) {
        dmg = singleDroneEhp;
      }
    }

    // Capture pre-hit armor/shield pools for overkill & shield-collapse detection
    const hpBefore = target.hp;
    const shieldBefore = target.shield;

    // Shield absorption & shield penetration
    const hpDirect = dmg * weapon.shieldPenetration;
    let shieldPoolDmg = dmg - hpDirect;
    if (weaponId === 'disruptor_arc' && target.shield > 0) {
      shieldPoolDmg *= 1.35;
    }

    let totalApplied = 0;
    let shieldAbsorbed = 0;

    if (target.shield > 0 && shieldPoolDmg > 0) {
      if (target.shield >= shieldPoolDmg) {
        target.shield -= shieldPoolDmg;
        shieldAbsorbed = shieldPoolDmg;
        totalApplied += shieldPoolDmg;
        shieldPoolDmg = 0;
      } else {
        shieldAbsorbed = target.shield;
        totalApplied += target.shield;
        shieldPoolDmg -= target.shield;
        target.shield = 0;
      }
    }

    const hullDmg = hpDirect + shieldPoolDmg;
    const actualHullDmg = Math.min(target.hp, hullDmg);
    target.hp -= hullDmg;
    totalApplied += actualHullDmg;

    const isKillingBlow = target.hp <= 0;
    const wasShieldCollapse = shieldBefore > 0 && target.shield <= 0;
    const hitShieldAbsorbed =
      shieldAbsorbed > 0 && !wasShieldCollapse && !isKillingBlow && shieldAbsorbed > hullDmg;

    // Localized 3D ellipsoid impact geometry & structural section stress
    const impact = computeHullImpactGeometry(attacker, target, weaponId, impactRng);
    if (actualHullDmg > 0) {
      target.sectionDamage[impact.section] += actualHullDmg;
    }

    // Record HullHitRecord:
    // - Always record killing blows on all ships (including drones)
    // - For non-drones: always record shield collapses + up to ~40 meaningful armor/shield strikes
    let shouldRecordHit = isKillingBlow;
    if (!shouldRecordHit && !target.meta.isDrone) {
      if (wasShieldCollapse) {
        shouldRecordHit = true;
      } else if (target.hullHitCount < 40) {
        const withinBucket = hitShieldAbsorbed
          ? target.shieldHitCount < 14
          : target.armorHitCount < 28;
        if (withinBucket) {
          const totalHitDmg = shieldAbsorbed + hullDmg;
          const isSignificant =
            totalHitDmg >= target.meta.maxHp * 0.025 ||
            weaponId === 'heavy_torpedo' ||
            weaponId === 'rail_artillery' ||
            weaponId === 'beam_lance';
          if (isSignificant || time - target.lastRecordedHitTime >= 0.4) {
            shouldRecordHit = true;
          }
        }
      }
    }

    if (shouldRecordHit) {
      target.hullHitCount++;
      if (hitShieldAbsorbed) {
        target.shieldHitCount++;
      } else {
        target.armorHitCount++;
      }
      target.lastRecordedHitTime = time;

      const overkillRatio = isKillingBlow
        ? round4(Math.max(0, (hullDmg - hpBefore) / Math.max(1, target.meta.maxHp)))
        : 0;

      const hitRecord: HullHitRecord = {
        id: `hit-${++hitSeq}`,
        time: round2(time),
        entityId: target.meta.id,
        attackerId: attacker.meta.id,
        weaponId,
        damage: round2(shieldAbsorbed + hullDmg),
        shieldAbsorbed: hitShieldAbsorbed,
        localPos: impact.localPos,
        localNormal: impact.localNormal,
        impactDirWorld: impact.impactDirWorld,
        section: impact.section,
        isKillingBlow,
        overkillRatio,
      };
      if (isKillingBlow) {
        hitRecord.targetVelocity = [round2(target.vx), round2(target.vy), round2(target.vz)];
        hitRecord.targetAngularVel = [
          round4(target.angVelX),
          round4(target.angVelY),
          round4(target.angVelZ),
        ];
      }
      hullHits.push(hitRecord);
    }

    target.lastDamagedTime = time;
    attacker.meta.totalDamageDealt = round2(attacker.meta.totalDamageDealt + totalApplied);

    if (
      shieldAbsorbed > 3 &&
      !target.meta.isDrone &&
      time - target.lastShieldHitEventTime >= 0.6
    ) {
      target.lastShieldHitEventTime = time;
      pushEvent(time, 'shield_hit', {
        actorId: attacker.meta.id,
        targetId: target.meta.id,
        position: [round2(target.x), round2(target.y), round2(target.z)],
        weaponId,
        damage: round2(shieldAbsorbed),
        side: target.meta.side,
      });
    }

    if (isKillingBlow) {
      const wasHacked = target.hacked;
      target.hp = 0;
      target.shield = 0;
      target.alive = false;
      target.cloaked = false;
      target.hacked = false;
      target.meta.deathTime = round2(time);
      target.meta.killedById = attacker.meta.id;
      target.meta.killedByName = attacker.meta.blueprintName;
      target.meta.deathReason = formatDeathReason(weaponId, attacker.meta.isDrone, wasHacked);
      attacker.meta.kills += target.meta.squadronSize;

      const isCap = !target.meta.isDrone && isCapitalHull(target.meta.hullId);
      pushEvent(time, isCap ? 'capital_destroyed' : 'ship_destroyed', {
        actorId: target.meta.id,
        targetId: attacker.meta.id,
        position: [round2(target.x), round2(target.y), round2(target.z)],
        weaponId,
        side: target.meta.side,
        label: isCap
          ? `${target.meta.blueprintName} destroyed by ${attacker.meta.blueprintName}`
          : `${target.meta.blueprintName} destroyed`,
      });
    }
  };

  const spawnDroneWave = (carrier: SimEntity, wave: PlannedDroneWave, time: number): void => {
    const faction = FACTIONS[carrier.meta.factionId];
    const sideList = carrier.meta.side === 'attacker' ? attackerList : defenderList;
    const forwardX = carrier.meta.side === 'attacker' ? 1 : -1;

    if (!carrier.droneLaunchEventEmitted) {
      carrier.droneLaunchEventEmitted = true;
      pushEvent(time, 'drone_launch', {
        actorId: carrier.meta.id,
        position: [round2(carrier.x), round2(carrier.y), round2(carrier.z)],
        weaponId: 'drone_bay',
        side: carrier.meta.side,
        label: `${carrier.meta.blueprintName} launches ${carrier.totalPlannedDrones} autonomous drones`,
      });
    }

    for (let i = 0; i < wave.squadronSizes.length; i++) {
      const sqSize = wave.squadronSizes[i];
      const index = entities.length;
      const id = `${carrier.meta.side}-drone-${index}`;

      const maxHp = round2(DRONE_BASE_HP * faction.hpMultiplier * sqSize);
      const maxShield = round2(DRONE_BASE_SHIELD * faction.shieldMultiplier * sqSize);
      const maxSpeed = DRONE_BASE_SPEED * faction.speedMultiplier * SPEED_SCALE;

      const angle = rng.range(0, Math.PI * 2);
      const elev = rng.range(-0.6, 0.6);
      const offsetDist = carrier.meta.radius + rng.range(2.5, 9.0);
      const dx = carrier.x + forwardX * rng.range(2, 8) + Math.cos(angle) * offsetDist * 0.4;
      const dy = clamp(carrier.y + Math.sin(elev) * offsetDist, -50, 50);
      const dz = clamp(carrier.z + Math.sin(angle) * offsetDist, -100, 100);

      const q = forwardToQuaternion(forwardX, 0, 0);
      const droneWeapon = WEAPONS.drone_bay;

      const meta: BattleEntityMeta = {
        id,
        side: carrier.meta.side,
        factionId: carrier.meta.factionId,
        blueprintId: `${carrier.meta.blueprintId}-drone`,
        blueprintName: sqSize > 1 ? `Swarm Wing (x${sqSize})` : 'Swarm Drone',
        hullId: 'striker',
        weaponId: 'drone_bay',
        specialId: 'none',
        isDrone: true,
        squadronSize: sqSize,
        maxHp,
        maxShield,
        cost: 0,
        radius: DRONE_RADIUS * (sqSize > 1 ? 1.25 : 1.0),
        spawnTime: round2(time),
        deathTime: null,
        killedById: null,
        killedByName: null,
        deathReason: null,
        totalDamageDealt: 0,
        kills: 0,
      };

      const drone: SimEntity = {
        index,
        meta,
        hullClass: 'light',
        x: dx,
        y: dy,
        z: dz,
        vx: forwardX * maxSpeed * 0.9,
        vy: rng.range(-3, 3),
        vz: rng.range(-4, 4),
        fx: forwardX,
        fy: 0,
        fz: 0,
        qx: q.x,
        qy: q.y,
        qz: q.z,
        qw: q.w,
        hp: maxHp,
        shield: maxShield,
        maxSpeed,
        turnRate: DRONE_TURN_RATE,
        evasion: DRONE_EVASION,
        weaponMultiplier: DRONE_WEAPON_MULT,
        weaponCooldown: droneWeapon.cooldown * COOLDOWN_SCALE,
        cooldownTimer: rng.range(0, droneWeapon.cooldown * COOLDOWN_SCALE),
        targetIndex: null,
        retargetTimer: rng.range(0, 0.5),
        cloaked: false,
        cloakRemaining: 0,
        hacked: false,
        hackRemaining: 0,
        hackCooldownTimer: 0,
        lastDamagedTime: -999,
        lastShieldHitEventTime: -999,
        alive: true,
        active: true,
        orbitPhase: rng.range(0, Math.PI * 2),
        orbitSign: rng.chance(0.5) ? 1 : -1,
        strafeY: rng.range(-1, 1),
        rollRad: 0,
        evasiveRollTimer: 0,
        evasiveRollElapsed: 0,
        evasiveRollDuration: 0.8,
        evasiveRollDir: rng.chance(0.5) ? 1 : -1,
        evasiveCooldown: rng.range(1.4, 4.0),
        crippleTime: 0,
        listSign: rng.chance(0.5) ? 1 : -1,
        echelonY: dy,
        diveFreq: rng.range(0.85, 1.45),
        diveAmp: rng.range(30, 55),
        warpEmitted: true,
        plannedWaves: [],
        droneLaunchEventEmitted: true,
        totalPlannedDrones: 0,
        droneShotCounter: 0,
        sectionDamage: createEmptySectionDamage(),
        hullHitCount: 0,
        shieldHitCount: 0,
        armorHitCount: 0,
        lastRecordedHitTime: -999,
        angVelX: 0,
        angVelY: 0,
        angVelZ: 0,
      };

      entities.push(drone);
      sideList.push(drone);

      // Backfill prior snapshots so snapshot.entities stays aligned 1:1 with BattleLog.entities
      for (let s = 0; s < snapshots.length; s++) {
        const parentFrame = snapshots[s].entities[carrier.index];
        snapshots[s].entities.push({
          entityIndex: index,
          x: parentFrame ? parentFrame.x : round2(carrier.x),
          y: parentFrame ? parentFrame.y : round2(carrier.y),
          z: parentFrame ? parentFrame.z : round2(carrier.z),
          qx: q.x,
          qy: q.y,
          qz: q.z,
          qw: q.w,
          hp: 0,
          shield: 0,
          targetId: null,
          cloaked: false,
          hacked: false,
          alive: false,
        });
      }
    }
  };

  // Snapshot t = 0
  recordSnapshot(0);

  // Handle degenerate empty-fleet edge case
  let currentTime = 0;
  const maxSteps = Math.round(MAX_BATTLE_DURATION / SIM_TICK_DT);

  // Track striker warp flash throttling so dense fighter wings don't flood VFX pools
  let atkStrikerWarpCount = 0;
  let defStrikerWarpCount = 0;
  const atkStrikerTotal = attackerList.filter((e) => e.meta.hullId === 'striker').length;
  const defStrikerTotal = defenderList.filter((e) => e.meta.hullId === 'striker').length;
  const atkStrikerWarpStep = atkStrikerTotal > 14 ? 2 : 1;
  const defStrikerWarpStep = defStrikerTotal > 14 ? 2 : 1;

  if (isDegenerateEmpty) {
    currentTime = SIM_TICK_DT;
    recordSnapshot(currentTime);
    combatEndedAt = 0;
  } else {
    for (let step = 1; step <= maxSteps; step++) {
      currentTime = round2(step * SIM_TICK_DT);

      // 0. Staggered cinematic FTL warp-in wave activation (0.2s .. 2.6s)
      if (currentTime <= 3.0) {
        for (let i = 0; i < entities.length; i++) {
          const e = entities[i];
          if (!e.alive || e.active || e.meta.isDrone) continue;
          if (currentTime >= e.meta.spawnTime - 1e-6) {
            e.active = true;
            // Arrival impulse surging out of hyperspace
            e.vx = e.fx * e.maxSpeed * 1.18;
            e.vy = 0;
            e.vz = 0;

            if (!e.warpEmitted) {
              e.warpEmitted = true;
              let shouldEmit = true;
              if (e.meta.hullId === 'striker') {
                if (e.meta.side === 'attacker') {
                  shouldEmit = atkStrikerWarpCount % atkStrikerWarpStep === 0;
                  atkStrikerWarpCount++;
                } else {
                  shouldEmit = defStrikerWarpCount % defStrikerWarpStep === 0;
                  defStrikerWarpCount++;
                }
              }
              if (shouldEmit) {
                const fwdScale = isCapitalHull(e.meta.hullId) ? 45 : 32;
                pushEvent(currentTime, 'warp_in', {
                  actorId: e.meta.id,
                  position: [round2(e.x), round2(e.y), round2(e.z)],
                  targetPosition: [
                    round2(e.x + e.fx * fwdScale),
                    round2(e.y + e.fy * fwdScale),
                    round2(e.z + e.fz * fwdScale),
                  ],
                  side: e.meta.side,
                  label: `${e.meta.blueprintName} flashes out of FTL`,
                });
              }
            }
          }
        }
      }

      // 1. Launch scheduled drone waves from alive carriers
      const initialCountAtTickStart = entities.length;
      for (let i = 0; i < initialCountAtTickStart; i++) {
        const e = entities[i];
        if (!e.alive || !e.active || e.plannedWaves.length === 0) continue;
        while (e.plannedWaves.length > 0 && currentTime >= e.plannedWaves[0].launchTime - 1e-6) {
          const wave = e.plannedWaves.shift()!;
          spawnDroneWave(e, wave, currentTime);
        }
      }

      // Count alive entities per side (including pending warp-in waves so a side never loses before arriving)
      let atkAlive = 0;
      let defAlive = 0;
      for (let i = 0; i < attackerList.length; i++) {
        if (attackerList[i].alive) atkAlive++;
      }
      for (let i = 0; i < defenderList.length; i++) {
        if (defenderList[i].alive) defAlive++;
      }

      if (combatEndedAt === null && (atkAlive === 0 || defAlive === 0)) {
        combatEndedAt = currentTime;
      }

      // Build lightweight incoming-threat counts for evasive fighter jinks & barrel-rolls
      const targetedByCount = new Uint16Array(entities.length);
      for (let i = 0; i < entities.length; i++) {
        const e = entities[i];
        if (e.alive && e.active && e.targetIndex !== null && e.targetIndex < targetedByCount.length) {
          targetedByCount[e.targetIndex]++;
        }
      }

      // 2. Update timers, cloaks, hacking, shield regen, 3D flight dynamics, banking & listing
      for (let i = 0; i < entities.length; i++) {
        const e = entities[i];
        if (!e.alive || !e.active) continue;

        const enemies = e.meta.side === 'attacker' ? defenderList : attackerList;
        const allies = e.meta.side === 'attacker' ? attackerList : defenderList;

        // Hack expiration
        if (e.hacked) {
          e.hackRemaining -= SIM_TICK_DT;
          if (e.hackRemaining <= 0) {
            e.hacked = false;
            e.hackRemaining = 0;
          }
        }

        // Cloak expiration or proximity reveal (<= 48 units)
        if (e.cloaked) {
          e.cloakRemaining -= SIM_TICK_DT;
          let revealReason: string | null = null;
          if (e.cloakRemaining <= 0) {
            revealReason = 'Cloak capacitor depleted';
          } else {
            for (let j = 0; j < enemies.length; j++) {
              const en = enemies[j];
              if (!en.alive || !en.active) continue;
              if (distSq(e, en) <= 48 * 48) {
                revealReason = 'Proximity sensor breach';
                break;
              }
            }
          }
          if (revealReason !== null) {
            e.cloaked = false;
            e.cloakRemaining = 0;
            pushEvent(currentTime, 'cloak_reveal', {
              actorId: e.meta.id,
              position: [round2(e.x), round2(e.y), round2(e.z)],
              side: e.meta.side,
              label: `${e.meta.blueprintName} decloaks (${revealReason})`,
            });
          }
        }

        // Light shield regen when out of fire and not hacked
        if (
          !e.hacked &&
          e.meta.maxShield > 0 &&
          e.shield < e.meta.maxShield &&
          currentTime - e.lastDamagedTime >= 5.0
        ) {
          e.shield = Math.min(
            e.meta.maxShield,
            e.shield + e.meta.maxShield * 0.015 * SIM_TICK_DT,
          );
        }

        // Target selection
        e.retargetTimer -= SIM_TICK_DT;
        let target: SimEntity | null =
          e.targetIndex !== null ? entities[e.targetIndex] : null;
        if (
          !target ||
          !target.alive ||
          !target.active ||
          (target.cloaked && distSq(e, target) > 55 * 55) ||
          e.retargetTimer <= 0
        ) {
          target = selectTarget(e, enemies, rng);
          e.targetIndex = target ? target.index : null;
          e.retargetTimer = e.meta.isDrone ? rng.range(0.8, 1.6) : rng.range(1.0, 2.0);
        }

        // Save previous heading for lateral angular-velocity banking computation
        const prevFx = e.fx;
        const prevFy = e.fy;
        const prevFz = e.fz;

        const isAgile = e.meta.isDrone || e.meta.hullId === 'striker';
        const isGunship = !e.meta.isDrone && e.meta.hullId === 'gunship';
        const isCap = !e.meta.isDrone && isCapitalHull(e.meta.hullId);
        const canList = !e.meta.isDrone && isListableHull(e.meta.hullId);
        const hpRatio = e.hp / Math.max(1, e.meta.maxHp);
        const isCrippled = canList && hpRatio < 0.22;

        if (isCrippled) {
          e.crippleTime += SIM_TICK_DT;
        }
        const crippleProgress = isCrippled
          ? clamp(Math.max((0.22 - hpRatio) / 0.22, e.crippleTime / 2.5), 0, 1)
          : 0;

        // Desired velocity / dynamic 3D steering
        let desiredX: number;
        let desiredY: number;
        let desiredZ: number;

        if (target) {
          const dx = target.x - e.x;
          const dy = target.y - e.y;
          const dz = target.z - e.z;
          const dist = Math.hypot(dx, dy, dz) || 1;
          const prefRange = getPreferredRange(e);
          const weaponRange = WEAPONS[e.meta.weaponId].range;

          // Unit vector toward target
          const nx = dx / dist;
          const ny = dy / dist;
          const nz = dz / dist;

          // Tangent vector in XZ plane for orbiting/strafing/broadsides
          const tx = -nz * e.orbitSign;
          const tz = nx * e.orbitSign;

          if (isAgile) {
            // Sweeping 3D sinusoidal diving/climbing attack passes (Y amplitude ±30–55 around target)
            const ampScale = e.cloaked
              ? 0.42
              : dist > weaponRange * 0.78
                ? 0.55
                : 1.0;
            const diveWave = Math.sin(currentTime * e.diveFreq + e.orbitPhase);
            const diveTargetY = clamp(target.y + diveWave * e.diveAmp * ampScale, -72, 72);
            const vertPull = clamp((diveTargetY - e.y) / 26, -0.95, 0.95);

            // Evasive barrel-rolls & lateral jinks when targeted or hit
            if (e.evasiveCooldown > 0) {
              e.evasiveCooldown = Math.max(0, e.evasiveCooldown - SIM_TICK_DT);
            }
            const underFire =
              currentTime - e.lastDamagedTime <= 0.6 ||
              (targetedByCount[e.index] > 0 && dist < 95);
            if (e.evasiveRollTimer <= 0 && e.evasiveCooldown <= 0 && underFire && !e.cloaked) {
              const jinkChance = e.meta.isDrone ? 0.16 : 0.28;
              if (rng.chance(jinkChance)) {
                e.evasiveRollDuration = e.meta.isDrone ? 0.8 : 1.0;
                e.evasiveRollTimer = e.evasiveRollDuration;
                e.evasiveRollElapsed = 0;
                e.evasiveRollDir = rng.chance(0.5) ? 1 : -1;
                e.evasiveCooldown = rng.range(3.0, 5.6);
                if (rng.chance(0.5)) {
                  e.orbitSign = -e.orbitSign;
                }
              }
            }

            if (dist > prefRange * 1.18) {
              const weave = e.cloaked ? 0.2 : 0.42;
              desiredX = nx + tx * weave;
              desiredY = ny * 0.4 + vertPull * 0.72;
              desiredZ = nz + tz * weave;
            } else {
              // Swoop over & under capital targets with dynamic radial pass waves
              const passWave = Math.cos(currentTime * e.diveFreq * 0.82 + e.orbitPhase);
              const radialPull =
                clamp((dist - prefRange) / Math.max(10, prefRange), -0.45, 0.52) +
                passWave * 0.24;
              desiredX = tx * 0.96 + nx * radialPull;
              desiredY = vertPull * 0.88 + passWave * 0.18;
              desiredZ = tz * 0.96 + nz * radialPull;
            }

            // Sharp lateral & vertical evasive jink impulse during barrel-roll
            if (e.evasiveRollTimer > 0) {
              const jinkStrength = e.meta.isDrone ? 0.45 : 0.62;
              desiredX += tx * e.evasiveRollDir * jinkStrength;
              desiredY += e.evasiveRollDir * 0.32;
              desiredZ += tz * e.evasiveRollDir * jinkStrength;
            }
          } else if (isGunship) {
            const diveWave = Math.sin(currentTime * e.diveFreq + e.orbitPhase);
            const diveTargetY = clamp(target.y + diveWave * e.diveAmp, -56, 56);
            const vertPull = clamp((diveTargetY - e.y) / 30, -0.72, 0.72);
            if (dist > prefRange * 1.15) {
              desiredX = nx + tx * 0.28;
              desiredY = ny * 0.4 + vertPull * 0.52;
              desiredZ = nz + tz * 0.28;
            } else {
              const radialPull = clamp((dist - prefRange) / Math.max(10, prefRange), -0.4, 0.5);
              desiredX = tx * 0.92 + nx * radialPull;
              desiredY = vertPull * 0.65;
              desiredZ = tz * 0.92 + nz * radialPull;
            }
          } else {
            // Cruisers, Artillery, Battleships, Dreadnaughts, Factories:
            // Hold commanding high/low battle echelons and angle for dramatic broadsides
            const targetEchelonY =
              e.echelonY + Math.sin(currentTime * e.diveFreq + e.orbitPhase) * 5.0;
            const echelonPull = clamp((targetEchelonY - e.y) / 34, -0.32, 0.32);

            if (dist > prefRange * 1.15) {
              const weave = isCap ? 0.12 : 0.18;
              desiredX = nx + tx * weave;
              desiredY = echelonPull;
              desiredZ = nz + tz * weave;
            } else if (dist < prefRange * 0.65 && e.meta.hullId === 'artillery') {
              // Artillery kites back slightly while holding high/low firing echelon
              desiredX = -nx * 0.6 + tx * 0.75;
              desiredY = echelonPull;
              desiredZ = -nz * 0.6 + tz * 0.75;
            } else {
              // Broadside presentation angle so massive capital flanks rake across the battle line
              const radialPull = clamp((dist - prefRange) / Math.max(12, prefRange), -0.36, 0.45);
              const broadsideTangent = isCap ? 0.82 : 0.88;
              desiredX = tx * broadsideTangent + nx * radialPull;
              desiredY = echelonPull;
              desiredZ = tz * broadsideTangent + nz * radialPull;
            }
          }
        } else {
          // Victory glide forward
          const dirX = e.meta.side === 'attacker' ? 1 : -1;
          desiredX = dirX;
          desiredY = Math.sin(currentTime * 0.5 + e.orbitPhase) * 0.12;
          desiredZ = Math.cos(currentTime * 0.4 + e.orbitPhase) * 0.2;
        }

        // Crippled capital ships pitch nose-down as attitude thrusters fail
        if (isCrippled) {
          desiredY -= 0.34 * crippleProgress;
        }

        // Soft separation from nearby large allies (skip for drones for O(N) performance)
        if (!e.meta.isDrone) {
          let sepX = 0;
          let sepY = 0;
          let sepZ = 0;
          const minSep = e.meta.radius * 3.2;
          const minSepSq = minSep * minSep;
          for (let j = 0; j < allies.length; j++) {
            const ally = allies[j];
            if (ally.index === e.index || !ally.alive || !ally.active || ally.meta.isDrone) {
              continue;
            }
            const sx = e.x - ally.x;
            const sy = e.y - ally.y;
            const sz = e.z - ally.z;
            const d2 = sx * sx + sy * sy + sz * sz;
            if (d2 > 1e-4 && d2 < minSepSq) {
              const d = Math.sqrt(d2);
              const push = (minSep - d) / minSep;
              sepX += (sx / d) * push * 0.9;
              sepY += (sy / d) * push * 0.9;
              sepZ += (sz / d) * push * 0.9;
            }
          }
          desiredX += sepX;
          desiredY += sepY;
          desiredZ += sepZ;
        }

        // Per-section structural damage effects:
        // Heavy 'engines' armor damage (> 30% maxHp) reduces thrust up to 35% and causes intermittent yaw wobble
        const engineDmgRatio = e.sectionDamage.engines / Math.max(1, e.meta.maxHp);
        const engSeverity =
          engineDmgRatio > 0.3 ? clamp((engineDmgRatio - 0.3) / 0.35, 0, 1) : 0;
        if (engSeverity > 0) {
          const yawWobble =
            Math.sin(currentTime * 3.7 + e.orbitPhase) *
            Math.sin(currentTime * 1.3 + e.index * 0.7) *
            0.26 *
            engSeverity;
          desiredX += -e.fz * yawWobble;
          desiredZ += e.fx * yawWobble;
        }

        // Soft arena containment
        if (Math.abs(e.x) > 250) desiredX -= Math.sign(e.x) * 0.6;
        if (Math.abs(e.y) > 78) desiredY -= Math.sign(e.y) * 0.6;
        if (Math.abs(e.z) > 140) desiredZ -= Math.sign(e.z) * 0.6;

        // Normalize desired direction
        const dLen = Math.hypot(desiredX, desiredY, desiredZ) || 1;
        desiredX /= dLen;
        desiredY /= dLen;
        desiredZ /= dLen;

        // Smooth heading turn using turnRate
        const turnAlpha = clamp(
          e.turnRate * SIM_TICK_DT * (isCrippled ? 0.35 : 0.65),
          0.06,
          0.85,
        );
        e.fx = e.fx + (desiredX - e.fx) * turnAlpha;
        e.fy = e.fy + (desiredY - e.fy) * turnAlpha;
        e.fz = e.fz + (desiredZ - e.fz) * turnAlpha;
        const fLen = Math.hypot(e.fx, e.fy, e.fz) || 1;
        e.fx /= fLen;
        e.fy /= fLen;
        e.fz /= fLen;

        // Integrate velocity and position
        let speedMult = e.hacked ? 0.65 : 1.0;
        if (engSeverity > 0) {
          speedMult *= 1 - 0.35 * engSeverity;
        }
        if (isCrippled) {
          speedMult *= 1 - 0.45 * crippleProgress;
        }
        const targetSpeed = e.maxSpeed * speedMult;
        e.vx = e.vx * 0.6 + e.fx * targetSpeed * 0.4;
        e.vy = e.vy * 0.6 + e.fy * targetSpeed * 0.4;
        e.vz = e.vz * 0.6 + e.fz * targetSpeed * 0.4;

        e.x += e.vx * SIM_TICK_DT;
        e.y += e.vy * SIM_TICK_DT;
        e.z += e.vz * SIM_TICK_DT;

        // Compute signed lateral angular turn rate for true 3D aerodynamic-style space banking
        let upX = 0;
        let upY = 1;
        let upZ = 0;
        if (Math.abs(prevFy) > 0.995) {
          upX = 1;
          upY = 0;
          upZ = 0;
        }
        let lx = upY * prevFz - upZ * prevFy;
        let ly = upZ * prevFx - upX * prevFz;
        let lz = upX * prevFy - upY * prevFx;
        const lLen = Math.hypot(lx, ly, lz);
        if (lLen > 1e-6) {
          lx /= lLen;
          ly /= lLen;
          lz /= lLen;
        }
        const latDelta = (e.fx - prevFx) * lx + (e.fy - prevFy) * ly + (e.fz - prevFz) * lz;
        const latRate = latDelta / SIM_TICK_DT;

        // Heavy asymmetric port vs starboard armor damage induces roll bias toward crippled wing
        const portDmgRatio = e.sectionDamage.port / Math.max(1, e.meta.maxHp);
        const stbdDmgRatio = e.sectionDamage.starboard / Math.max(1, e.meta.maxHp);
        const wingAsym = stbdDmgRatio - portDmgRatio;
        const wingRollBias =
          Math.abs(wingAsym) > 0.06 ? clamp(-wingAsym * 0.85, -0.45, 0.45) : 0;

        if (isCrippled) {
          // Dramatic slow hull roll list for dying Cruisers / Battleships / Dreadnaughts / Factories
          const maxListDeg =
            e.meta.hullId === 'dreadnaught'
              ? 42
              : e.meta.hullId === 'battleship'
                ? 46
                : 52;
          const maxListRad = (maxListDeg * Math.PI) / 180;
          const shudder = Math.sin(currentTime * 6.0 + e.orbitPhase) * 0.045;
          const effectiveListSign =
            Math.abs(wingAsym) > 0.1 ? (wingAsym > 0 ? -1 : 1) : e.listSign;
          const targetRoll =
            effectiveListSign * maxListRad * (0.25 + 0.75 * crippleProgress) + shudder;
          e.rollRad += (targetRoll - e.rollRad) * 0.24;
        } else if (e.evasiveRollTimer > 0 && isAgile) {
          // Active evasive barrel-roll (Strikers: 360° smooth roll; Drones: snappy ±58° bank jink)
          e.evasiveRollElapsed += SIM_TICK_DT;
          e.evasiveRollTimer = Math.max(0, e.evasiveRollTimer - SIM_TICK_DT);
          const uRoll = clamp(e.evasiveRollElapsed / Math.max(0.2, e.evasiveRollDuration), 0, 1);
          if (e.meta.isDrone) {
            e.rollRad = e.evasiveRollDir * Math.sin(uRoll * Math.PI) * 1.0123;
          } else {
            e.rollRad = e.evasiveRollDir * uRoll * Math.PI * 2;
            if (e.evasiveRollTimer <= 0) {
              // Wrap seamlessly back to 0 so post-roll smoothing never unwinds backward
              e.rollRad = 0;
            }
          }
        } else if (isAgile) {
          // Fighters & drones visibly bank up to ±58° (1.0123 rad) into turns
          const targetRoll = clamp(-latRate * 1.65 + wingRollBias, -1.0123, 1.0123);
          e.rollRad += (targetRoll - e.rollRad) * 0.44;
        } else if (isGunship) {
          // Gunships bank dynamically up to ±44° (0.768 rad)
          const targetRoll = clamp(-latRate * 1.4 + wingRollBias, -0.768, 0.768);
          e.rollRad += (targetRoll - e.rollRad) * 0.36;
        } else if (e.meta.hullId === 'cruiser' || e.meta.hullId === 'artillery') {
          const targetRoll = clamp(-latRate * 0.9 + wingRollBias, -0.52, 0.52);
          e.rollRad += (targetRoll - e.rollRad) * 0.22;
        } else {
          // Healthy capitals roll subtly (±8°) as they swing broadsides, plus wing damage list
          const targetRoll = clamp(-latRate * 0.65 + wingRollBias, -0.48, 0.48);
          e.rollRad += (targetRoll - e.rollRad) * 0.18;
        }

        const prevQx = e.qx;
        const prevQy = e.qy;
        const prevQz = e.qz;
        const prevQw = e.qw;
        const q = forwardToQuaternion(e.fx, e.fy, e.fz, e.rollRad);
        e.qx = q.x;
        e.qy = q.y;
        e.qz = q.z;
        e.qw = q.w;
        const [wx, wy, wz] = computeLocalAngularVelocity(
          prevQx,
          prevQy,
          prevQz,
          prevQw,
          q.x,
          q.y,
          q.z,
          q.w,
          SIM_TICK_DT,
        );
        e.angVelX = wx;
        e.angVelY = wy;
        e.angVelZ = wz;
      }

      // 3. Special abilities (Hack Suite) & Weapon Firing
      if (combatEndedAt === null) {
        for (let i = 0; i < entities.length; i++) {
          const e = entities[i];
          if (!e.alive || !e.active) continue;

          const enemies = e.meta.side === 'attacker' ? defenderList : attackerList;
          const special = SPECIALS[e.meta.specialId];

          // Cyber Hack Suite EMP pulse
          if (special.hackCooldownSec > 0 && !e.hacked) {
            e.hackCooldownTimer -= SIM_TICK_DT;
            if (e.hackCooldownTimer <= 0) {
              let hackTarget: SimEntity | null = null;
              let bestVal = -1;
              for (let j = 0; j < enemies.length; j++) {
                const cand = enemies[j];
                if (!cand.alive || !cand.active || cand.meta.isDrone || cand.hacked) continue;
                const d2 = distSq(e, cand);
                if (d2 > 155 * 155) continue;
                if (cand.cloaked && d2 > 55 * 55) continue;
                const val = cand.meta.cost + (cand.meta.specialId === 'dispersion_matrix' ? 120 : 0);
                if (val > bestVal) {
                  bestVal = val;
                  hackTarget = cand;
                }
              }
              if (hackTarget) {
                hackTarget.hacked = true;
                hackTarget.hackRemaining = 4.2;
                hackTarget.shield = round2(hackTarget.shield * 0.5);
                e.hackCooldownTimer = special.hackCooldownSec;
                pushEvent(currentTime, 'hack_pulse', {
                  actorId: e.meta.id,
                  targetId: hackTarget.meta.id,
                  position: [round2(e.x), round2(e.y), round2(e.z)],
                  targetPosition: [
                    round2(hackTarget.x),
                    round2(hackTarget.y),
                    round2(hackTarget.z),
                  ],
                  side: e.meta.side,
                  label: `${e.meta.blueprintName} EMP-hacks ${hackTarget.meta.blueprintName}`,
                });
              } else {
                e.hackCooldownTimer = 1.0;
              }
            }
          }

          // Weapon cooldown (halved fire rate while hacked)
          const cdRate = e.hacked ? 0.5 : 1.0;
          e.cooldownTimer -= SIM_TICK_DT * cdRate;
          if (e.cooldownTimer > 0) continue;

          if (e.targetIndex === null) continue;
          const target = entities[e.targetIndex];
          if (!target || !target.alive || !target.active) continue;

          const weapon = WEAPONS[e.meta.weaponId];
          const dist = Math.sqrt(distSq(e, target));
          if (dist > weapon.range) continue;

          // Cloaked units hold fire until inside close ambush range (<= 54) to avoid wasting stealth early
          if (e.cloaked && dist > 54) continue;

          // Firing breaks cloak
          if (e.cloaked) {
            e.cloaked = false;
            e.cloakRemaining = 0;
            pushEvent(currentTime, 'cloak_reveal', {
              actorId: e.meta.id,
              position: [round2(e.x), round2(e.y), round2(e.z)],
              side: e.meta.side,
              label: `${e.meta.blueprintName} opens fire from cloak`,
            });
          }

          e.cooldownTimer = e.weaponCooldown;

          if (!firstContactEmitted) {
            firstContactEmitted = true;
            pushEvent(currentTime, 'first_contact', {
              actorId: e.meta.id,
              targetId: target.meta.id,
              position: [round2(e.x), round2(e.y), round2(e.z)],
              targetPosition: [round2(target.x), round2(target.y), round2(target.z)],
              weaponId: e.meta.weaponId,
              side: e.meta.side,
              label: `First Contact: ${e.meta.blueprintName} engages ${target.meta.blueprintName}`,
            });
          }

          // Scale squadron firepower proportionally to remaining live drones in the squadron
          let liveSquadScale = 1;
          if (e.meta.isDrone && e.meta.squadronSize > 1) {
            const liveRatio = clamp(e.hp / Math.max(1, e.meta.maxHp), 0, 1);
            liveSquadScale = Math.max(1, Math.ceil(liveRatio * e.meta.squadronSize));
          }

          const baseShotDamage =
            weapon.damage * e.weaponMultiplier * DAMAGE_SCALE * liveSquadScale;

          // Emit weapon_fire event (throttled for drones to keep event count lean)
          let emitFire = !e.meta.isDrone;
          if (e.meta.isDrone) {
            e.droneShotCounter++;
            emitFire = e.droneShotCounter % 5 === 1;
          }
          if (emitFire) {
            pushEvent(currentTime, 'weapon_fire', {
              actorId: e.meta.id,
              targetId: target.meta.id,
              position: [round2(e.x), round2(e.y), round2(e.z)],
              targetPosition: [round2(target.x), round2(target.y), round2(target.z)],
              weaponId: e.meta.weaponId,
              damage: round2(baseShotDamage),
              side: e.meta.side,
            });
          }

          if (weapon.aoeRadius > 0 && weapon.aoeMaxTargets > 1) {
            // AoE weapon (Flak Battery or Disruptor Arc chain)
            const burstCenter: Vec3 = { x: target.x, y: target.y, z: target.z };
            const r2 = weapon.aoeRadius * weapon.aoeRadius;

            if (e.meta.weaponId === 'flak_battery') {
              pushEvent(currentTime, 'flak_burst', {
                actorId: e.meta.id,
                targetId: target.meta.id,
                position: [round2(burstCenter.x), round2(burstCenter.y), round2(burstCenter.z)],
                targetPosition: [
                  round2(burstCenter.x),
                  round2(burstCenter.y),
                  round2(burstCenter.z),
                ],
                weaponId: 'flak_battery',
                damage: round2(baseShotDamage),
                side: e.meta.side,
              });
            }

            // Collect clustered targets inside aoeRadius, prioritizing primary target, drones, strikers
            const inRadius: { ent: SimEntity; d2: number; prio: number }[] = [];
            for (let j = 0; j < enemies.length; j++) {
              const cand = enemies[j];
              if (!cand.alive || !cand.active) continue;
              const cd2 = distSq(burstCenter, cand);
              if (cd2 <= r2) {
                let prio = 0;
                if (cand.index === target.index) prio = 3;
                else if (cand.meta.isDrone) prio = 2;
                else if (cand.meta.hullId === 'striker') prio = 1;
                inRadius.push({ ent: cand, d2: cd2, prio });
              }
            }
            inRadius.sort((a, b) => b.prio - a.prio || a.d2 - b.d2);

            let logicalTargetBudget = weapon.aoeMaxTargets;
            for (let k = 0; k < inRadius.length && logicalTargetBudget > 0; k++) {
              const hitTarget = inRadius[k].ent;
              const hitChance = computeHitChance(hitTarget.evasion, weapon.trackingBonus);
              const unitsConsumed = Math.min(hitTarget.meta.squadronSize, logicalTargetBudget);
              logicalTargetBudget -= unitsConsumed;

              if (rng.chance(hitChance)) {
                const chainMult =
                  e.meta.weaponId === 'disruptor_arc' && hitTarget.index !== target.index
                    ? 0.65
                    : 1.0;
                // Scale AoE damage across logical drones inside a condensed squadron
                const squadHitDmg = baseShotDamage * chainMult * unitsConsumed;
                applyDamage(e, hitTarget, squadHitDmg, e.meta.weaponId, true, currentTime);
              }
            }
          } else {
            // Single-target weapon
            const hitChance = computeHitChance(target.evasion, weapon.trackingBonus);
            if (rng.chance(hitChance)) {
              applyDamage(e, target, baseShotDamage, e.meta.weaponId, false, currentTime);
            }
          }
        }
      }

      // Record snapshot for this tick
      recordSnapshot(currentTime);

      // Stop after aftermath glide once one side is defeated
      if (combatEndedAt !== null && currentTime >= combatEndedAt + AFTERMATH_GLIDE_SEC - 1e-6) {
        break;
      }
    }
  }

  // Compute summary stats
  const computeSideStats = (side: BattleSide, list: SimEntity[]): SideBattleStats => {
    let initialShips = 0;
    let survivingShips = 0;
    let initialCost = 0;
    let survivingCost = 0;
    let dronesLaunched = 0;
    let damageDealt = 0;
    const stackCounts = new Map<string, number>();

    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (e.meta.side !== side) continue;
      damageDealt += e.meta.totalDamageDealt;

      if (e.meta.isDrone) {
        dronesLaunched += e.meta.squadronSize;
        initialShips += e.meta.squadronSize;
        if (e.alive && e.active) {
          const liveDrones =
            e.meta.squadronSize > 1
              ? Math.max(1, Math.ceil((e.hp / Math.max(1, e.meta.maxHp)) * e.meta.squadronSize))
              : 1;
          survivingShips += liveDrones;
        }
      } else {
        initialShips += 1;
        initialCost += e.meta.cost;
        if (e.alive && e.active) {
          survivingShips += 1;
          survivingCost += e.meta.cost;
          stackCounts.set(
            e.meta.blueprintId,
            (stackCounts.get(e.meta.blueprintId) ?? 0) + 1,
          );
        }
      }
    }

    const survivingStacks: FleetUnitStack[] = [];
    for (const [blueprintId, count] of stackCounts.entries()) {
      survivingStacks.push({ blueprintId, count });
    }

    return {
      initialShips,
      survivingShips,
      initialCost,
      survivingCost,
      dronesLaunched,
      damageDealt: round2(damageDealt),
      survivingStacks,
    };
  };

  const attackerStats = computeSideStats('attacker', attackerList);
  const defenderStats = computeSideStats('defender', defenderList);

  // Determine winner
  let winner: 'attacker' | 'defender' | 'draw';
  if (attackerStats.survivingShips > 0 && defenderStats.survivingShips === 0) {
    winner = 'attacker';
  } else if (defenderStats.survivingShips > 0 && attackerStats.survivingShips === 0) {
    winner = 'defender';
  } else if (attackerStats.survivingShips === 0 && defenderStats.survivingShips === 0) {
    winner = 'draw';
  } else {
    // Max-duration timeout tie-breaker by remaining fleet cost ratio, then remaining cost
    const atkRatio =
      attackerStats.initialCost > 0
        ? attackerStats.survivingCost / attackerStats.initialCost
        : 0;
    const defRatio =
      defenderStats.initialCost > 0
        ? defenderStats.survivingCost / defenderStats.initialCost
        : 0;
    if (atkRatio > defRatio + 0.05) {
      winner = 'attacker';
    } else if (defRatio > atkRatio + 0.05) {
      winner = 'defender';
    } else if (attackerStats.survivingCost > defenderStats.survivingCost) {
      winner = 'attacker';
    } else if (defenderStats.survivingCost > attackerStats.survivingCost) {
      winner = 'defender';
    } else {
      winner = 'draw';
    }
  }

  // Compute battle end centroid from surviving ships (or origin)
  let endX = 0;
  let endY = 0;
  let endZ = 0;
  let endCount = 0;
  for (let i = 0; i < entities.length; i++) {
    const e = entities[i];
    if (e.alive && e.active && !e.meta.isDrone) {
      endX += e.x;
      endY += e.y;
      endZ += e.z;
      endCount++;
    }
  }
  const endPos: [number, number, number] =
    endCount > 0 ? [round2(endX / endCount), round2(endY / endCount), round2(endZ / endCount)] : [0, 0, 0];

  pushEvent(currentTime, 'battle_end', {
    position: endPos,
    side: winner === 'draw' ? undefined : winner,
    label:
      winner === 'attacker'
        ? `${setup.attacker.playerName} secures ${setup.planetName}`
        : winner === 'defender'
          ? `${setup.defender.playerName} defends ${setup.planetName}`
          : `Mutual annihilation over ${setup.planetName}`,
  });

  // MVP calculation (prefer non-drone ships; fall back to drones if none)
  let mvp: BattleEntityMeta | null = null;
  let bestMvpScore = -1;
  for (let i = 0; i < entities.length; i++) {
    const m = entities[i].meta;
    if (m.isDrone) continue;
    const score = m.totalDamageDealt + m.kills * 35;
    if (score > bestMvpScore) {
      bestMvpScore = score;
      mvp = m;
    }
  }
  if (!mvp && entities.length > 0) {
    for (let i = 0; i < entities.length; i++) {
      const m = entities[i].meta;
      const score = m.totalDamageDealt + m.kills * 35;
      if (score > bestMvpScore) {
        bestMvpScore = score;
        mvp = m;
      }
    }
  }

  const summary: BattleStatsSummary = {
    attacker: attackerStats,
    defender: defenderStats,
    mvpEntityId: mvp ? mvp.id : null,
    mvpName: mvp ? mvp.blueprintName : null,
    mvpDamage: mvp ? round2(mvp.totalDamageDealt) : 0,
    mvpKills: mvp ? mvp.kills : 0,
  };

  return {
    id: setup.id,
    seed: setup.seed,
    setup,
    duration: round2(currentTime),
    tickRate: SIM_TICK_RATE,
    winner,
    entities: entities.map((e) => e.meta),
    snapshots,
    events,
    hullHits,
    summary,
  };
}
